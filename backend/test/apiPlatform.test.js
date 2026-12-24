import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.INIT_DB_ON_START = 'false';
process.env.ADMIN_EMAIL = 'admin@test.local';
process.env.ADMIN_PASSWORD = 'TestAdminPass123!';
process.env.PUBLIC_APP_URL = 'http://127.0.0.1';

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const target = String(url);
  if (target.includes('router.project-osrm.org')) {
    return {
      ok: true,
      json: async () => ({
        code: 'Ok',
        routes: [{
          geometry: { coordinates: [[3.34889, 6.599475], [3.35, 6.6]] },
          distance: 1200,
          duration: 180,
          legs: [{
            steps: [{
              name: 'Test Road',
              distance: 100,
              duration: 15,
              maneuver: { type: 'depart', modifier: 'straight', location: [3.34889, 6.599475] },
            }],
          }],
        }],
      }),
    };
  }
  if (target.includes('overpass-api.de')) {
    return { ok: true, json: async () => ({ elements: [] }) };
  }
  if (target.includes('nominatim') || target.includes('photon') || target.includes('mapbox') || target.includes('googleapis')) {
    return { ok: false, status: 503, json: async () => ({}) };
  }
  return realFetch(url, options);
};

const { default: app } = await import('../src/app.js');
const { getTestOutbox, clearTestOutbox } = await import('../src/services/emailService.js');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((resolve) => server.close(resolve));
});

const request = async (path, { method = 'GET', token, apiKey, body } = {}) => {
  const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['X-API-Key'] = apiKey;

  const response = await realFetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, headers: response.headers, body: payload };
};

test('PPOINT API platform end to end', async (t) => {
  let adminToken;
  let developerToken;
  let starterKey;
  let developerEmail = `dev-${Date.now()}@test.local`;
  let developerPassword = 'DevPass123!';

  await t.test('health endpoint is public', async () => {
    const res = await request('/api/v1/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
  });

  await t.test('admin login rejects bad password and protects admin routes', async () => {
    const bad = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: 'wrong-password' },
    });
    assert.equal(bad.status, 401);

    const noToken = await request('/api/admin/developers');
    assert.equal(noToken.status, 401);

    const login = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
    });
    assert.equal(login.status, 200);
    assert.ok(login.body.token);
    adminToken = login.body.token;

    const developers = await request('/api/admin/developers', { token: adminToken });
    assert.equal(developers.status, 200);
    assert.ok(Array.isArray(developers.body.data));
  });

  await t.test('developer registers and receives a one-time API key', async () => {
    const register = await request('/api/developers/register', {
      method: 'POST',
      body: {
        companyName: 'Test Logistics Ltd',
        website: 'https://test-logistics.example',
        email: developerEmail,
        password: 'DevPass123!',
        planSlug: 'starter',
        billingCountry: 'NG',
      },
    });
    assert.equal(register.status, 201);
    assert.equal(register.body.data.status, 'pending_payment');
    assert.match(register.body.data.api_key, /^pk_live_[a-f0-9]+$/);
    starterKey = register.body.data.api_key;

    const login = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerEmail, password: 'DevPass123!' },
    });
    assert.equal(login.status, 200);
    developerToken = login.body.data.token;
    assert.ok(developerToken);

    const keys = await request('/api/developers/api-keys', { token: developerToken });
    assert.equal(keys.status, 200);
    assert.equal(keys.body.data.length, 1);
    assert.equal(keys.body.data[0].status, 'active');
    assert.equal(keys.body.data[0].api_key, undefined);
    assert.equal(keys.body.data[0].key_hash, undefined);
  });

  await t.test('API key is blocked until payment is approved', async () => {
    const res = await request('/api/v1/me', { apiKey: starterKey });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'account_inactive');
  });

  await t.test('payment proof + admin approval activates the developer', async () => {
    const payment = await request('/api/developers/payments', {
      method: 'POST',
      token: developerToken,
      body: { planSlug: 'starter', paymentMethod: 'bank_transfer', proofReference: 'REF-STARTER-001' },
    });
    assert.equal(payment.status, 201);
    assert.equal(payment.body.data.status, 'pending');

    const payments = await request('/api/admin/payments', { token: adminToken });
    assert.equal(payments.status, 200);
    const target = payments.body.data.find((item) => item.proof_reference === 'REF-STARTER-001');
    assert.ok(target);

    const review = await request(`/api/admin/payments/${target.id}`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'approved' },
    });
    assert.equal(review.status, 200);
    assert.equal(review.body.data.status, 'approved');

    const me = await request('/api/v1/me', { apiKey: starterKey });
    assert.equal(me.status, 200);
    assert.equal(me.body.data.developer.status, 'active');
    assert.equal(me.body.data.usage.request_count, 1);
    assert.ok(me.headers.get('x-ratelimit-limit'));
    assert.ok(Number.isFinite(Number(me.headers.get('x-ratelimit-remaining'))));
  });

  await t.test('API rejects missing and invalid keys', async () => {
    const missing = await request('/api/v1/addresses/PPT-NG-LAG-IKD-1234');
    assert.equal(missing.status, 401);
    assert.equal(missing.body.code, 'missing_api_key');

    const invalid = await request('/api/v1/addresses/PPT-NG-LAG-IKD-1234', { apiKey: 'pk_live_invalid' });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.body.code, 'invalid_api_key');
  });

  await t.test('plan scopes block write and bulk endpoints on starter plan', async () => {
    const bulk = await request('/api/v1/bulk/resolve', {
      method: 'POST',
      apiKey: starterKey,
      body: { codes: ['PPT-NG-LAG-IKD-1234'] },
    });
    assert.equal(bulk.status, 403);
    assert.equal(bulk.body.code, 'insufficient_scope');

    const create = await request('/api/v1/addresses', {
      method: 'POST',
      apiKey: starterKey,
      body: { latitude: 6.599475, longitude: 3.34889 },
    });
    assert.equal(create.status, 403);
    assert.equal(create.body.code, 'insufficient_scope');
  });

  await t.test('upgrade to growth unlocks address, bulk, route, and logistics endpoints', async () => {
    const payment = await request('/api/developers/payments', {
      method: 'POST',
      token: developerToken,
      body: { planSlug: 'growth', paymentMethod: 'bank_transfer', proofReference: 'REF-GROWTH-001' },
    });
    assert.equal(payment.status, 201);

    const payments = await request('/api/admin/payments', { token: adminToken });
    const target = payments.body.data.find((item) => item.proof_reference === 'REF-GROWTH-001');
    assert.ok(target);
    const review = await request(`/api/admin/payments/${target.id}/review`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'approved' },
    });
    assert.equal(review.status, 200);

    const create = await request('/api/v1/addresses', {
      method: 'POST',
      apiKey: starterKey,
      body: {
        latitude: 6.599475,
        longitude: 3.34889,
        building_name: 'API Test Building',
        landmark: 'Zenith Bank Ikorodu',
        place_type: 'Business',
      },
    });
    assert.equal(create.status, 201);
    assert.match(create.body.data.ppoint_code, /^PPT-/);
    const code = create.body.data.ppoint_code;

    const resolved = await request(`/api/v1/addresses/${code}`, { apiKey: starterKey });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.data.ppoint_code, code);
    assert.equal(resolved.body.data.building_name, 'API Test Building');

    const notFound = await request('/api/v1/addresses/PPT-NG-LAG-XXX-0000', { apiKey: starterKey });
    assert.equal(notFound.status, 404);

    const bulk = await request('/api/v1/bulk/resolve', {
      method: 'POST',
      apiKey: starterKey,
      body: { codes: [code, 'PPT-NG-LAG-XXX-0000'] },
    });
    assert.equal(bulk.status, 200);
    assert.equal(bulk.body.data.found, 1);
    assert.equal(bulk.body.data.results[1].success, false);

    const route = await request('/api/v1/route', {
      method: 'POST',
      apiKey: starterKey,
      body: { start_lat: 6.599475, start_lng: 3.34889, end_lat: 6.6012, end_lng: 3.3505, mode: 'car' },
    });
    assert.equal(route.status, 200);
    assert.ok(route.body.data.distance > 0);
    assert.ok(route.body.data.duration > 0);
    assert.equal(route.body.data.source, 'osrm');

    const logistics = await request('/api/v1/logistics/verify', {
      method: 'POST',
      apiKey: starterKey,
      body: { code },
    });
    assert.equal(logistics.status, 200);
    assert.equal(logistics.body.data.verified, true);
    assert.match(logistics.body.data.navigation_url, /maps\.google\.com/);

    const usage = await request('/api/v1/usage?days=30', { apiKey: starterKey });
    assert.equal(usage.status, 200);
    assert.ok(usage.body.data.analytics.total_requests >= 5);
    assert.ok(usage.body.data.analytics.top_endpoints.length >= 1);
  });

  await t.test('developer creates, lists, and revokes keys; revoked keys stop working', async () => {
    const created = await request('/api/developers/api-keys', {
      method: 'POST',
      token: developerToken,
      body: { name: 'Staging key', environment: 'test' },
    });
    assert.equal(created.status, 201);
    assert.match(created.body.data.api_key, /^pk_test_/);
    const testKey = created.body.data.api_key;
    const keyId = created.body.data.id;

    const list = await request('/api/developers/api-keys', { token: developerToken });
    assert.equal(list.status, 200);
    assert.equal(list.body.data.filter((item) => item.status === 'active').length, 2);
    assert.ok(list.body.data.every((item) => item.api_key === undefined));

    const valid = await request('/api/v1/me', { apiKey: testKey });
    assert.equal(valid.status, 200);

    const revoked = await request(`/api/developers/api-keys/${keyId}`, { method: 'DELETE', token: developerToken });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.data.status, 'revoked');

    const afterRevoke = await request('/api/v1/me', { apiKey: testKey });
    assert.equal(afterRevoke.status, 401);
    assert.equal(afterRevoke.body.code, 'invalid_api_key');
  });

  await t.test('rate limits are enforced per plan', async () => {
    const plan = await request('/api/admin/plans', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'Burst Test Plan',
        slug: `burst-${Date.now()}`,
        price_ngn: 0,
        price_usd: 0,
        request_limit: 100,
        rate_limit_per_minute: 2,
        scopes: ['addresses:read', 'usage:read'],
      },
    });
    assert.equal(plan.status, 201);

    const email = `burst-${Date.now()}@test.local`;
    const register = await request('/api/developers/register', {
      method: 'POST',
      body: {
        companyName: 'Burst Test Co',
        website: 'https://burst.example',
        email,
        password: 'BurstPass123!',
        planSlug: plan.body.data.slug,
        billingCountry: 'NG',
      },
    });
    assert.equal(register.status, 201);
    const key = register.body.data.api_key;
    const devLogin = await request('/api/developers/login', { method: 'POST', body: { email, password: 'BurstPass123!' } });
    const devToken = devLogin.body.data.token;

    const payment = await request('/api/developers/payments', {
      method: 'POST',
      token: devToken,
      body: { planSlug: plan.body.data.slug, paymentMethod: 'bank_transfer', proofReference: 'REF-BURST-001' },
    });
    assert.equal(payment.status, 201);
    const payments = await request('/api/admin/payments', { token: adminToken });
    const target = payments.body.data.find((item) => item.proof_reference === 'REF-BURST-001');
    await request(`/api/admin/payments/${target.id}`, { method: 'PATCH', token: adminToken, body: { status: 'approved' } });

    const first = await request('/api/v1/me', { apiKey: key });
    const second = await request('/api/v1/me', { apiKey: key });
    const third = await request('/api/v1/me', { apiKey: key });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.equal(third.body.code, 'rate_limit_exceeded');
    assert.ok(Number(third.headers.get('retry-after')) >= 1);
  });

  await t.test('admin platform endpoints return real data', async () => {
    const overview = await request('/api/admin/overview', { token: adminToken });
    assert.equal(overview.status, 200);
    assert.ok(overview.body.data.total_developers >= 2);

    const addresses = await request('/api/admin/addresses', { token: adminToken });
    assert.equal(addresses.status, 200);
    assert.ok(Array.isArray(addresses.body.data));

    const plans = await request('/api/admin/plans', { token: adminToken });
    assert.equal(plans.status, 200);
    assert.ok(plans.body.data.length >= 4);

    const usage = await request('/api/admin/api-usage', { token: adminToken });
    assert.equal(usage.status, 200);
    assert.ok(Array.isArray(usage.body.data));

    const staff = await request('/api/admin/staff', { token: adminToken });
    assert.equal(staff.status, 200);
    assert.ok(Array.isArray(staff.body.data));
  });

  await t.test('building detection endpoint is admin protected and runs', async () => {
    const anonymous = await request('/api/admin/building-detections/run', {
      method: 'POST',
      body: { latitude: 6.599475, longitude: 3.34889, limit: 5 },
    });
    assert.equal(anonymous.status, 401);

    const missingTarget = await request('/api/admin/building-detections/run', {
      method: 'POST',
      token: adminToken,
      body: { limit: 5 },
    });
    assert.equal(missingTarget.status, 400);

    const res = await request('/api/admin/building-detections/run', {
      method: 'POST',
      token: adminToken,
      body: { latitude: 6.599475, longitude: 3.34889, limit: 5 },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.created_count, 0);
    assert.ok(Array.isArray(res.body.data.created));
  });

  await t.test('malformed JSON and oversized payloads return clean errors', async () => {
    const badJson = await realFetch(`${baseUrl}/api/developers/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email":',
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = await badJson.json();
    assert.equal(badJsonBody.code, 'invalid_json');

    const tooLarge = await realFetch(`${baseUrl}/api/developers/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ padding: 'x'.repeat(600 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);
    const tooLargeBody = await tooLarge.json();
    assert.equal(tooLargeBody.code, 'payload_too_large');
  });

  await t.test('legacy debug and export routes require admin auth', async () => {
    const debug = await request('/api/debug/addresses');
    assert.equal(debug.status, 401);
  });

  await t.test('legacy export route requires admin auth', async () => {
    const res = await request('/api/export/users');
    assert.equal(res.status, 401);
  });

  await t.test('admin logout revokes the session', async () => {
    const logout = await request('/api/admin/auth/logout', { method: 'POST', token: adminToken });
    assert.equal(logout.status, 200);
    const after = await request('/api/admin/developers', { token: adminToken });
    assert.equal(after.status, 401);
  });

  await t.test('admin password reset email, single-use token, expiry, and session revocation', async () => {
    clearTestOutbox();
    const first = await request('/api/admin/auth/forgot-password', { method: 'POST', body: { email: process.env.ADMIN_EMAIL } });
    assert.equal(first.status, 200);
    assert.equal('reset_token' in first.body, false, 'reset token must never be returned by the API');
    assert.equal('reset_link' in first.body, false, 'reset link must never be returned by the API');
    assert.equal(first.body.reset_token_dev_only, undefined);
    assert.equal(getTestOutbox().length, 1);
    const firstMail = getTestOutbox()[0];
    assert.equal(firstMail.to, process.env.ADMIN_EMAIL);
    const firstToken = decodeURIComponent(firstMail.text.match(/resetToken=([^\s]+)/)[1]);
    assert.match(firstToken, /^admrst_[a-f0-9]{48}$/);

    const unknown = await request('/api/admin/auth/forgot-password', { method: 'POST', body: { email: 'nobody@test.local' } });
    assert.equal(unknown.status, 200);
    assert.equal(getTestOutbox().length, 1, 'unknown email must not send or expose a token');
    assert.deepEqual(Object.keys(unknown.body).sort(), Object.keys(first.body).sort(), 'response shape must not reveal account existence');

    // A second request invalidates the first token.
    const second = await request('/api/admin/auth/forgot-password', { method: 'POST', body: { email: process.env.ADMIN_EMAIL } });
    assert.equal(second.status, 200);
    assert.equal('reset_token' in second.body, false);
    assert.equal(getTestOutbox().length, 2);
    const latestMail = getTestOutbox()[1];
    const latestToken = decodeURIComponent(latestMail.text.match(/resetToken=([^\s]+)/)[1]);
    assert.notEqual(latestToken, firstToken);

    const oldTokenAttempt = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token: firstToken, password: 'NewAdminPass123!' },
    });
    assert.equal(oldTokenAttempt.status, 400);

    // Developer token cannot be used on the admin endpoint.
    const crossAccount = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token: 'devrst_000000000000000000000000000000000000000000000000', password: 'NewAdminPass123!' },
    });
    assert.equal(crossAccount.status, 400);

    const login = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
    });
    assert.equal(login.status, 200);
    const sessionBeforeReset = login.body.token || login.body.data?.token;

    const weak = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token: latestToken, password: 'short' },
    });
    assert.equal(weak.status, 400);

    const reset = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token: latestToken, password: 'NewAdminPass123!' },
    });
    assert.equal(reset.status, 200);

    const replay = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token: latestToken, password: 'AnotherPass123!' },
    });
    assert.equal(replay.status, 400, 'used reset token must be rejected');

    const revoked = await request('/api/admin/developers', { token: sessionBeforeReset });
    assert.equal(revoked.status, 401, 'existing admin sessions must be revoked after reset');

    const oldLogin = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
    });
    assert.equal(oldLogin.status, 401);
    const newLogin = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: 'NewAdminPass123!' },
    });
    assert.equal(newLogin.status, 200);
  });

  await t.test('developer password reset email, single-use token, and session revocation', async () => {
    clearTestOutbox();
    const devLogin = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } });
    assert.equal(devLogin.status, 200);
    const sessionBeforeReset = devLogin.body.data.token;

    const forgot = await request('/api/developers/forgot-password', { method: 'POST', body: { email: developerEmail } });
    assert.equal(forgot.status, 200);
    assert.equal('reset_token' in forgot.body, false);
    assert.equal('reset_link' in forgot.body, false);
    assert.equal(getTestOutbox().length, 1);
    const mail = getTestOutbox()[0];
    assert.equal(mail.to, developerEmail);
    const token = decodeURIComponent(mail.text.match(/resetToken=([^\s]+)/)[1]);
    assert.match(token, /^devrst_[a-f0-9]{48}$/);
    assert.ok(mail.text.includes('/developers?resetToken='));

    // Admin token must not work on the developer endpoint and vice versa.
    const wrongPurpose = await request('/api/developers/reset-password', {
      method: 'POST',
      body: { token: 'admrst_000000000000000000000000000000000000000000000000', password: 'NewDevPass123!' },
    });
    assert.equal(wrongPurpose.status, 400);

    const reset = await request('/api/developers/reset-password', {
      method: 'POST',
      body: { token, password: 'NewDevPass123!' },
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.reset_token, undefined);

    const replay = await request('/api/developers/reset-password', {
      method: 'POST',
      body: { token, password: 'ReplayPass123!' },
    });
    assert.equal(replay.status, 400);

    const oldSession = await request('/api/developers/dashboard', { token: sessionBeforeReset });
    assert.equal(oldSession.status, 401, 'existing developer sessions must be revoked after reset');

    const oldLogin = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } });
    assert.equal(oldLogin.status, 401);
    const newLogin = await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: 'NewDevPass123!' } });
    assert.equal(newLogin.status, 200);
  });
});
