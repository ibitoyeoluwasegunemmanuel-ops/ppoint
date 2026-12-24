/**
 * Redis-backed distributed rate-limit tests.
 * Runs only when a redis-server binary is available (REDIS_SERVER_BIN, PATH,
 * or /tmp build path). Starts a private Redis server on a random port.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createClient } from 'redis';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');

const findRedisServer = async () => {
  const candidates = [
    process.env.REDIS_SERVER_BIN,
    '/usr/bin/redis-server',
    '/usr/local/bin/redis-server',
    '/tmp/phase4tools/redis-7.2.5/src/redis-server',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
};

const getFreePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const waitForOutput = (child, marker, timeoutMs = 15000) => new Promise((resolve, reject) => {
  let buffer = '';
  const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${marker}`)), timeoutMs);
  const onData = (chunk) => {
    buffer += chunk.toString();
    if (buffer.includes(marker)) {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      resolve(buffer);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', (chunk) => { buffer += chunk.toString(); });
  child.once('exit', (code) => {
    clearTimeout(timer);
    reject(new Error(`Process exited before ${marker} (code ${code}): ${buffer}`));
  });
});

let redisServerBin = null;
let redisProcess = null;
let redisPort = null;
let redisUrl = null;
let redisClient = null;
let inProcessServer = null;
let baseUrl = null;
let childA = null;
let childB = null;
let portA = null;
let portB = null;
let poolEnd = null;
let closeRateLimit = null;

const request = async (targetBaseUrl, urlPath, { method = 'GET', token, apiKey, body } = {}) => {
  const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['X-API-Key'] = apiKey;
  const response = await fetch(`${targetBaseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, headers: response.headers, body: payload };
};

before(async () => {
  redisServerBin = await findRedisServer();
  assert.ok(redisServerBin, 'redis-server binary not found. Set REDIS_SERVER_BIN or install Redis.');

  redisPort = await getFreePort();
  redisUrl = `redis://127.0.0.1:${redisPort}`;
  redisProcess = spawn(redisServerBin, ['--port', String(redisPort), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const waitForPort = (targetPort, timeoutMs = 10000) => new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const attempt = () => {
      const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error('Redis port did not open in time'));
        } else {
          setTimeout(attempt, 100);
        }
      });
    };
    attempt();
  });
  await waitForPort(redisPort);

  redisClient = createClient({ url: redisUrl, socket: { reconnectStrategy: false } });
  await redisClient.connect();
  await redisClient.flushDb();

  process.env.NODE_ENV = 'test';
  process.env.USE_IN_MEMORY_DB = 'true';
  process.env.INIT_DB_ON_START = 'false';
  process.env.REDIS_URL = redisUrl;
  process.env.ADMIN_EMAIL = 'rl-main@test.local';
  process.env.ADMIN_PASSWORD = 'RedisTestPass123!';
  process.env.PUBLIC_APP_URL = 'http://127.0.0.1';

  const { default: app } = await import('../src/app.js');
  const rateModule = await import('../src/services/rateLimitService.js');
  closeRateLimit = rateModule.closeRateLimit;
  poolEnd = null;

  inProcessServer = http.createServer(app);
  await new Promise((resolve) => inProcessServer.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${inProcessServer.address().port}`;

  portA = await getFreePort();
  portB = await getFreePort();
  const helper = path.join(__dirname, 'helpers/rateLimitServer.mjs');
  const childEnv = {
    ...process.env,
    NODE_ENV: 'test',
    USE_IN_MEMORY_DB: 'true',
    INIT_DB_ON_START: 'false',
    REDIS_URL: redisUrl,
    ADMIN_EMAIL: 'rl-child@test.local',
    ADMIN_PASSWORD: 'RedisChildPass123!',
    PORT: String(portA),
  };
  childA = spawn(process.execPath, [helper], { cwd: backendDir, env: { ...childEnv, PORT: String(portA) }, stdio: ['ignore', 'pipe', 'pipe'] });
  childB = spawn(process.execPath, [helper], { cwd: backendDir, env: { ...childEnv, PORT: String(portB) }, stdio: ['ignore', 'pipe', 'pipe'] });
  await Promise.all([waitForOutput(childA, 'READY'), waitForOutput(childB, 'READY')]);
});

after(async () => {
  if (childA) childA.kill('SIGTERM');
  if (childB) childB.kill('SIGTERM');
  if (inProcessServer) await new Promise((resolve) => inProcessServer.close(resolve));
  if (poolEnd) await poolEnd().catch(() => {});
  if (closeRateLimit) await closeRateLimit().catch(() => {});
  if (redisClient && redisClient.isOpen) await redisClient.quit().catch(() => {});
  if (redisProcess) redisProcess.kill('SIGTERM');
});

test('Redis distributed rate limiting', async (t) => {
  await t.test('fixed-window counter is atomic under concurrent requests', async () => {
    const { consumeRateLimit } = await import('../src/services/rateLimitService.js');
    const windowKey = `concurrency-${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: 40 }, () => consumeRateLimit({ key: windowKey, limit: 12, windowMs: 60000 }))
    );
    assert.equal(results.every((item) => item.backend === 'redis'), true, 'all results must use Redis');
    assert.equal(results.filter((item) => item.allowed).length, 12);
    assert.equal(results.filter((item) => !item.allowed).length, 28);
    assert.equal(Math.max(...results.map((item) => item.count)), 40);
  });

  await t.test('two separate app instances share the admin login limit', async () => {
    const urlA = `http://127.0.0.1:${portA}`;
    const urlB = `http://127.0.0.1:${portB}`;
    const attempts = await Promise.all(
      Array.from({ length: 24 }, (_, index) => request(index % 2 === 0 ? urlA : urlB, '/api/admin/auth/login', {
        method: 'POST',
        body: { email: 'rl-child@test.local', password: 'wrong-password' },
      }))
    );
    const unauthorized = attempts.filter((item) => item.status === 401).length;
    const limited = attempts.filter((item) => item.status === 429).length;
    assert.equal(unauthorized, 10, 'exactly the shared limit of 10 login attempts may pass');
    assert.equal(limited, 14, 'all other attempts across both instances must be limited');

    const blockedA = await request(urlA, '/api/admin/auth/login', { method: 'POST', body: { email: 'rl-child@test.local', password: 'wrong-password' } });
    const blockedB = await request(urlB, '/api/admin/auth/login', { method: 'POST', body: { email: 'rl-child@test.local', password: 'wrong-password' } });
    for (const blocked of [blockedA, blockedB]) {
      assert.equal(blocked.status, 429);
      assert.equal(blocked.body.code, 'rate_limit_exceeded');
      assert.equal(blocked.headers.get('ratelimit-limit'), '10');
      assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    }
  });

  await t.test('developer API plan rate limit and monthly quota are preserved', async () => {
    const register = await request(baseUrl, '/api/developers/register', {
      method: 'POST',
      body: {
        companyName: 'Redis Limit Ltd',
        website: 'https://redis-limit.example',
        email: 'rl-dev@test.local',
        password: 'RedisDevPass123!',
        planSlug: 'starter',
        billingCountry: 'NG',
      },
    });
    assert.equal(register.status, 201, JSON.stringify(register.body));
    const developerToken = (await request(baseUrl, '/api/developers/login', {
      method: 'POST',
      body: { email: 'rl-dev@test.local', password: 'RedisDevPass123!' },
    })).body.data.token;
    const adminToken = (await request(baseUrl, '/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
    })).body.token;

    // Custom plan: 2 requests per minute, monthly quota 4.
    const plan = await request(baseUrl, '/api/admin/plans', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'Redis Burst Plan',
        slug: 'redis-burst',
        price_ngn: 100,
        price_usd: 1,
        requestLimit: 4,
        rateLimitPerMinute: 2,
        scopes: ['addresses:read', 'usage:read'],
      },
    });
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    const apiKey = register.body.data.api_key;
    const payment = await request(baseUrl, '/api/developers/payments', {
      method: 'POST',
      token: developerToken,
      body: { planSlug: 'redis-burst', paymentMethod: 'bank_transfer', proofReference: 'REDIS-REF-1' },
    });
    assert.equal(payment.status, 201, JSON.stringify(payment.body));
    const review = await request(baseUrl, `/api/admin/payments/${payment.body.data.id}/review`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'approved' },
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));

    // Two concurrent calls pass the per-minute rate limit; the other three are limited.
    const burst = await Promise.all(
      Array.from({ length: 5 }, () => request(baseUrl, '/api/v1/me', { apiKey }))
    );
    assert.equal(burst.filter((item) => item.status === 200).length, 2, 'per-minute plan limit must allow exactly 2 requests');
    const rateLimited = burst.filter((item) => item.status === 429);
    assert.equal(rateLimited.length, 3);
    assert.ok(rateLimited.every((item) => item.body.code === 'rate_limit_exceeded'));
    assert.equal(rateLimited[0].headers.get('ratelimit-limit'), '2');

    // Usage counter only counts allowed requests (2), not the rejected ones.
    const dashboard = await request(baseUrl, '/api/developers/dashboard', { token: developerToken });
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
    assert.equal(dashboard.body.data.usage.request_count, 2);

    // Raise the per-minute rate limit and reset its Redis window so the monthly quota can be checked separately.
    const raiseRateLimit = await request(baseUrl, `/api/admin/plans/${plan.body.data.id}`, {
      method: 'PATCH',
      token: adminToken,
      body: { rateLimitPerMinute: 10 },
    });
    assert.equal(raiseRateLimit.status, 200, JSON.stringify(raiseRateLimit.body));
    await redisClient.del(await redisClient.keys('ppoint:rl:apikey:*'));
    const more = await Promise.all(
      Array.from({ length: 3 }, () => request(baseUrl, '/api/v1/me', { apiKey }))
    );
    // Monthly quota is 4, current usage is 3 after two rate-limited calls? Only allowed calls increment.
    // The remaining quota is 2, so exactly 2 succeed and the third reports the monthly quota.
    assert.equal(more.filter((item) => item.status === 200).length, 2, 'monthly quota must allow the remaining 2 requests');
    const quotaHit = more.find((item) => item.status === 429 && item.body.code === 'monthly_quota_exceeded');
    assert.ok(quotaHit, 'monthly quota error must be preserved');
  });
});
