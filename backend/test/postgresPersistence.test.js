/**
 * Isolated PostgreSQL staging test for the API platform repository.
 * Starts an embedded PostgreSQL cluster, applies the staging bootstrap and
 * database/migrations through the real migration runner, runs API flows, then
 * starts a fresh Node process to prove data and sessions survive a restart.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import EmbeddedPostgres from 'embedded-postgres';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');
const repoDir = path.resolve(backendDir, '..');
const dataDir = path.join(backendDir, `.tmp-pgdata-${process.pid}`);
const dbName = 'ppoint_staging';

process.env.NODE_ENV = 'test';
process.env.INIT_DB_ON_START = 'false';

const getFreePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

let embedded;
let port;
let connectionString;
let server;
let baseUrl;
let pool;
let realFetch;
let adminToken;
let developerEmail;
let developerPassword;
let developerApiKey;
let emailModule;

const request = async (urlPath, { method = 'GET', token, apiKey, body } = {}) => {
  const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['X-API-Key'] = apiKey;
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, headers: response.headers, body: payload };
};

before(async () => {
  port = await getFreePort();
  embedded = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });

  await embedded.initialise();
  await embedded.start();
  await embedded.createDatabase(dbName);
  connectionString = `postgres://postgres:postgres@127.0.0.1:${port}/${dbName}`;

  // Apply the isolated staging bootstrap (non-PostGIS base tables).
  const bootstrapSql = await fs.readFile(path.join(repoDir, 'database/staging/bootstrap_platform.sql'), 'utf8');
  const setupClient = new pg.Client({ connectionString });
  await setupClient.connect();
  try {
    await setupClient.query(bootstrapSql);
  } finally {
    await setupClient.end();
  }

  // Apply database/migrations through the real migration runner.
  const { runMigrations } = await import('../src/scripts/migrateDatabase.js');
  const firstRun = await runMigrations({ connectionString });
  assert.deepEqual(firstRun.applied, ['001_api_platform.sql', '002_password_reset_hardening.sql', '003_landmarks.sql']);
  const secondRun = await runMigrations({ connectionString });
  assert.deepEqual(secondRun.applied, []);
  assert.deepEqual(secondRun.skipped, ['001_api_platform.sql', '002_password_reset_hardening.sql', '003_landmarks.sql']);

  // Environment must be set before importing the app (pool is created on import).
  process.env.USE_IN_MEMORY_DB = 'false';
  process.env.DATABASE_URL = connectionString;
  process.env.ADMIN_EMAIL = 'admin@staging.local';
  process.env.ADMIN_PASSWORD = 'StagingAdminPass123!';
  process.env.PUBLIC_APP_URL = 'http://127.0.0.1';

  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const target = String(url);
    if (target.includes('router.project-osrm.org') || target.includes('overpass-api.de') || target.includes('nominatim') || target.includes('photon')) {
      return { ok: true, status: 200, json: async () => ({ elements: [], routes: [] }) };
    }
    return realFetch(url, options);
  };

  const { default: app } = await import('../src/app.js');
  emailModule = await import('../src/services/emailService.js');
  pool = (await import('../src/db/pool.js')).default;
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (realFetch) globalThis.fetch = realFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end().catch(() => {});
  if (embedded) await embedded.stop().catch(() => {});
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
});

test('PostgreSQL staging platform persistence', async (t) => {
  await t.test('admin login seeds the env admin into PostgreSQL', async () => {
    const res = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    adminToken = res.body.token || res.body.data?.token;
    assert.ok(adminToken);
    assert.equal(res.body.user?.email, 'admin@staging.local');

    const sessions = await pool.query('SELECT token_hash FROM admin_sessions');
    assert.equal(sessions.rows.length, 1);
    assert.notEqual(sessions.rows[0].token_hash, adminToken, 'admin session token must be hashed at rest');
  });

  await t.test('developer registration, API key, and sessions are stored in PostgreSQL', async () => {
    developerEmail = `staging-${Date.now()}@test.local`;
    developerPassword = 'StagingDevPass123!';
    const res = await request('/api/developers/register', {
      method: 'POST',
      body: {
        companyName: 'Restart Test Ltd',
        website: 'https://restart.example',
        email: developerEmail,
        password: developerPassword,
        planSlug: 'starter',
        billingCountry: 'NG',
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    developerApiKey = res.body.data.api_key;
    assert.match(developerApiKey, /^pk_live_[a-f0-9]{48}$/);

    const keyRows = await pool.query('SELECT * FROM developer_api_keys WHERE developer_id = $1', [res.body.data.id]);
    assert.equal(keyRows.rows.length, 1);
    assert.notEqual(keyRows.rows[0].key_hash, developerApiKey);
    assert.equal(keyRows.rows[0].key_hash.length, 64);
    assert.ok(!JSON.stringify(keyRows.rows[0]).includes(developerApiKey), 'plaintext key must not be stored');

    const devRow = await pool.query('SELECT * FROM developers WHERE id = $1', [res.body.data.id]);
    assert.notEqual(devRow.rows[0].password_hash, developerPassword);
    assert.equal(devRow.rows[0].status, 'pending_payment');

    const subRows = await pool.query('SELECT * FROM developer_subscriptions WHERE developer_id = $1', [res.body.data.id]);
    assert.equal(subRows.rows.length, 1);
    assert.equal(subRows.rows[0].status, 'pending');

    const login = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const developerToken = login.body.data?.token;
    assert.ok(developerToken);
    const sessions = await pool.query('SELECT token_hash FROM developer_sessions');
    assert.equal(sessions.rows.length, 1);
    assert.notEqual(sessions.rows[0].token_hash, developerToken, 'developer session token must be hashed at rest');

    const blocked = await request('/api/v1/me', { apiKey: developerApiKey });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'account_inactive');
  });

  await t.test('payment proof + admin approval persist and activate the developer', async () => {
    const login = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } });
    const developerToken = login.body.data.token;

    const payment = await request('/api/developers/payments', {
      method: 'POST',
      token: developerToken,
      body: {
        planSlug: 'growth',
        paymentMethod: 'bank_transfer',
        proofName: 'receipt.txt',
        proofData: 'data:text/plain;base64,c3RhZ2luZw==',
        proofReference: 'STG-REF-001',
      },
    });
    assert.equal(payment.status, 201, JSON.stringify(payment.body));
    assert.equal(payment.body.data.status, 'pending');

    const paymentsList = await request('/api/admin/payments', { token: adminToken });
    assert.ok(paymentsList.body.data.some((item) => item.id === payment.body.data.id));

    const review = await request(`/api/admin/payments/${payment.body.data.id}/review`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'approved' },
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal(review.body.data.status, 'approved');
    assert.equal(review.body.data.reviewed_by, 'admin@staging.local');

    const subRows = await pool.query('SELECT * FROM developer_subscriptions WHERE developer_id = $1 AND status = $2', [review.body.data.developer_id, 'active']);
    assert.equal(subRows.rows.length, 1);
    assert.equal(subRows.rows[0].plan_slug, 'growth');
    assert.ok(subRows.rows[0].current_period_end > subRows.rows[0].current_period_start);
  });

  await t.test('API key usage, request logs, and key management persist', async () => {
    const me = await request('/api/v1/me', { apiKey: developerApiKey });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.data.plan.slug, 'growth');
    assert.equal(me.body.data.usage.request_count, 1);

    const usage = await request('/api/v1/usage?days=30', { apiKey: developerApiKey });
    assert.equal(usage.status, 200);
    assert.equal(usage.body.data.request_count, 2);
    assert.ok(usage.body.data.analytics.recent_logs.length >= 1);

    const login = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } });
    const developerToken = login.body.data.token;

    const createdKey = await request('/api/developers/api-keys', {
      method: 'POST',
      token: developerToken,
      body: { name: 'Server key', environment: 'test' },
    });
    assert.equal(createdKey.status, 201, JSON.stringify(createdKey.body));
    assert.match(createdKey.body.data.api_key, /^pk_test_[a-f0-9]{48}$/);
    assert.equal(createdKey.body.data.api_key.includes(createdKey.body.data.key_prefix), true);

    const keys = await request('/api/developers/api-keys', { token: developerToken });
    assert.equal(keys.status, 200);
    assert.equal(keys.body.data.length, 2);
    assert.ok(keys.body.data.every((key) => !('key_hash' in key) && !('api_key' in key)));

    const enterprise = await request('/api/developers/enterprise-request', {
      method: 'POST',
      token: developerToken,
      body: { expectedMonthlyRequests: 500000, useCase: 'Staging persistence check for delivery address resolution.' },
    });
    assert.equal(enterprise.status, 201, JSON.stringify(enterprise.body));
    assert.equal(enterprise.body.data.status, 'pending');
  });

  await t.test('admin settings, plans, and overview persist', async () => {
    const settings = await request('/api/admin/settings', {
      method: 'PATCH',
      token: adminToken,
      body: { platformName: 'PPOINT Staging Custom', addressSettings: { default_city: 'Ikorodu' } },
    });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    assert.equal(settings.body.data.platform_name, 'PPOINT Staging Custom');
    assert.equal(settings.body.data.address_settings.default_city, 'Ikorodu');

    const plan = await request('/api/admin/plans', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'Staging Custom Plan',
        slug: 'staging-custom',
        description: 'Temporary plan for staging persistence.',
        price_ngn: 5000,
        price_usd: 5,
        requestLimit: 25000,
        rateLimitPerMinute: 45,
        scopes: ['addresses:read', 'routes:read', 'usage:read'],
      },
    });
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    assert.equal(plan.body.data.slug, 'staging-custom');
    assert.equal(plan.body.data.rate_limit_per_minute, 45);

    const overview = await request('/api/admin/overview', { token: adminToken });
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    assert.equal(overview.body.data.active_developers, 1);
    assert.equal(overview.body.data.pending_enterprise_requests, 1);
    assert.equal(overview.body.data.active_api_keys, 2);
    assert.ok(overview.body.data.totalRevenue >= 15000, `expected approved revenue, got ${overview.body.data.totalRevenue}`);
  });

  await t.test('admin and developer password resets are emailed, single-use, hashed, and persist', async () => {
    emailModule.clearTestOutbox();

    // Admin reset flow.
    const adminForgot = await request('/api/admin/auth/forgot-password', { method: 'POST', body: { email: process.env.ADMIN_EMAIL } });
    assert.equal(adminForgot.status, 200, JSON.stringify(adminForgot.body));
    assert.equal('reset_token' in adminForgot.body, false);
    let outbox = emailModule.getTestOutbox();
    assert.equal(outbox.length, 1);
    const adminTokenFromMail = decodeURIComponent(outbox[0].text.match(/resetToken=([^\s]+)/)[1]);
    assert.match(adminTokenFromMail, /^admrst_[a-f0-9]{48}$/);

    const storedAdmin = await pool.query('SELECT * FROM admin_password_reset_tokens ORDER BY id DESC LIMIT 1');
    assert.equal(storedAdmin.rows[0].purpose, 'password_reset');
    assert.equal(storedAdmin.rows[0].used_at, null);
    assert.notEqual(storedAdmin.rows[0].token_hash, adminTokenFromMail, 'reset token must be hashed at rest');
    assert.equal(storedAdmin.rows[0].token_hash.length, 64);

    // A fresh admin session must be revoked by the reset.
    const adminLoginBefore = await request('/api/admin/auth/login', { method: 'POST', body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } });
    const adminSessionBefore = adminLoginBefore.body.token || adminLoginBefore.body.data?.token;
    const adminReset = await request('/api/admin/auth/reset-password', { method: 'POST', body: { token: adminTokenFromMail, password: 'NewAdminPass456!' } });
    assert.equal(adminReset.status, 200, JSON.stringify(adminReset.body));
    const adminReplay = await request('/api/admin/auth/reset-password', { method: 'POST', body: { token: adminTokenFromMail, password: 'ReplayAdminPass789!' } });
    assert.equal(adminReplay.status, 400);
    const revokedAdmin = await request('/api/admin/overview', { token: adminSessionBefore });
    assert.equal(revokedAdmin.status, 401);
    const storedAdminUsed = await pool.query('SELECT used_at FROM admin_password_reset_tokens ORDER BY id DESC LIMIT 1');
    assert.ok(storedAdminUsed.rows[0].used_at, 'reset token must be marked used');

    // Expired tokens are rejected even when the hash exists.
    const expiredToken = 'admrst_' + 'a'.repeat(48);
    const expiredHash = crypto.createHash('sha256').update(expiredToken).digest('hex');
    await pool.query(
      `INSERT INTO admin_password_reset_tokens (admin_id, token_hash, purpose, expires_at)
       SELECT id, $1, 'password_reset', NOW() - INTERVAL '1 minute' FROM admin_users LIMIT 1`,
      [expiredHash]
    );
    const expiredAttempt = await request('/api/admin/auth/reset-password', { method: 'POST', body: { token: expiredToken, password: 'ExpiredPass123!' } });
    assert.equal(expiredAttempt.status, 400, 'expired reset token must be rejected');
    await pool.query('DELETE FROM admin_password_reset_tokens WHERE token_hash = $1', [expiredHash]);
    const adminLoginOld = await request('/api/admin/auth/login', { method: 'POST', body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } });
    assert.equal(adminLoginOld.status, 401);
    const adminLoginNew = await request('/api/admin/auth/login', { method: 'POST', body: { email: process.env.ADMIN_EMAIL, password: 'NewAdminPass456!' } });
    assert.equal(adminLoginNew.status, 200, JSON.stringify(adminLoginNew.body));
    adminToken = adminLoginNew.body.token || adminLoginNew.body.data?.token;

    // Developer reset flow.
    const devLoginBefore = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } });
    const devSessionBefore = devLoginBefore.body.data.token;
    const devForgot = await request('/api/developers/forgot-password', { method: 'POST', body: { email: developerEmail } });
    assert.equal(devForgot.status, 200);
    assert.equal('reset_token' in devForgot.body, false);
    outbox = emailModule.getTestOutbox();
    assert.equal(outbox.length, 2);
    const devTokenFromMail = decodeURIComponent(outbox[1].text.match(/resetToken=([^\s]+)/)[1]);
    assert.match(devTokenFromMail, /^devrst_[a-f0-9]{48}$/);
    const devReset = await request('/api/developers/reset-password', { method: 'POST', body: { token: devTokenFromMail, password: 'NewDevPass456!' } });
    assert.equal(devReset.status, 200, JSON.stringify(devReset.body));
    const devReplay = await request('/api/developers/reset-password', { method: 'POST', body: { token: devTokenFromMail, password: 'ReplayDevPass789!' } });
    assert.equal(devReplay.status, 400);
    const revokedDev = await request('/api/developers/api-keys', { token: devSessionBefore });
    assert.equal(revokedDev.status, 401);
    const devLoginOld = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } });
    assert.equal(devLoginOld.status, 401);
    const devLoginNew = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: 'NewDevPass456!' } });
    assert.equal(devLoginNew.status, 200, JSON.stringify(devLoginNew.body));
    developerPassword = 'NewDevPass456!';
  });

  await t.test('data survives a server restart in a fresh process', async () => {
    await new Promise((resolve) => server.close(resolve));
    server = null;
    await pool.end();

    const helper = path.join(__dirname, 'helpers/verifyPersistence.mjs');
    const child = spawn(process.execPath, [helper], {
      cwd: backendDir,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        USE_IN_MEMORY_DB: 'false',
        INIT_DB_ON_START: 'false',
        DATABASE_URL: connectionString,
        ADMIN_EMAIL: process.env.ADMIN_EMAIL,
        ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
        EXPECTED_ADMIN_PASSWORD: 'NewAdminPass456!',
        EXPECTED_DEVELOPER_EMAIL: developerEmail,
        EXPECTED_DEVELOPER_PASSWORD: developerPassword,
        EXPECTED_API_KEY: developerApiKey,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exitCode, 0, `restart helper failed (${exitCode})\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    assert.match(stdout, /RESTART_VERIFY_OK/);
  });
});
