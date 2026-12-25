/**
 * Restart verification helper for the PostgreSQL persistence test.
 * Runs in a fresh Node process against the already seeded staging database.
 */
import assert from 'node:assert/strict';
import http from 'node:http';

const { default: app } = await import('../../src/app.js');
const { default: pool } = await import('../../src/db/pool.js');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const request = async (path, { method = 'GET', token, apiKey, body } = {}) => {
  const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['X-API-Key'] = apiKey;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, body: payload };
};

try {
  const adminLogin = await request('/api/admin/auth/login', {
    method: 'POST',
    body: { email: process.env.ADMIN_EMAIL, password: process.env.EXPECTED_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200, `admin login failed: ${JSON.stringify(adminLogin.body)}`);
  const adminToken = adminLogin.body.token || adminLogin.body.data?.token;
  assert.ok(adminToken, 'admin token missing after restart');

  const developers = await request('/api/admin/developers', { token: adminToken });
  assert.equal(developers.status, 200);
  const developer = developers.body.data.find((item) => item.email === process.env.EXPECTED_DEVELOPER_EMAIL);
  assert.ok(developer, 'developer did not survive restart');
  assert.equal(developer.status, 'active');
  assert.equal(developer.plan_slug, 'growth');
  assert.equal(developer.company_name, 'Restart Test Ltd');
  assert.equal(developer.active_api_key_count >= 2, true, 'API keys did not survive restart');

  const payments = await request('/api/admin/payments', { token: adminToken });
  assert.equal(payments.status, 200);
  assert.ok(payments.body.data.some((item) => item.developer_email === process.env.EXPECTED_DEVELOPER_EMAIL && item.status === 'approved'), 'payment did not survive restart');

  const usage = await request('/api/admin/api-usage', { token: adminToken });
  assert.equal(usage.status, 200);
  const usageRow = usage.body.data.find((item) => item.developer_email === process.env.EXPECTED_DEVELOPER_EMAIL);
  assert.ok(usageRow, 'usage row missing after restart');
  assert.ok(usageRow.request_count >= 1, 'usage count lost after restart');

  const settings = await request('/api/admin/settings', { token: adminToken });
  assert.equal(settings.status, 200);
  assert.equal(settings.body.data.platform_name, 'PPOINT Staging Custom');
  assert.equal(settings.body.data.address_settings.default_city, 'Ikorodu');

  const plans = await request('/api/admin/plans', { token: adminToken });
  assert.equal(plans.status, 200);
  assert.ok(plans.body.data.some((plan) => plan.slug === 'staging-custom'), 'custom plan did not survive restart');
  const growthPlan = plans.body.data.find((plan) => plan.slug === 'growth');
  assert.ok(growthPlan, 'default plans missing after restart');
  assert.ok(growthPlan.scopes.includes('bulk:read'), 'plan scopes missing after restart');

  const enterprise = await request('/api/admin/enterprise-requests', { token: adminToken });
  assert.equal(enterprise.status, 200);
  assert.ok(enterprise.body.data.some((item) => item.contact_email === process.env.EXPECTED_DEVELOPER_EMAIL && item.status === 'pending'), 'enterprise request did not survive restart');

  const developerLogin = await request('/api/developers/login', {
    method: 'POST',
    body: { email: process.env.EXPECTED_DEVELOPER_EMAIL, password: process.env.EXPECTED_DEVELOPER_PASSWORD },
  });
  assert.equal(developerLogin.status, 200, `developer login failed after restart: ${JSON.stringify(developerLogin.body)}`);
  const developerToken = developerLogin.body.data?.token;
  assert.ok(developerToken, 'developer session token missing');
  assert.equal(developerLogin.body.data?.dashboard?.developer?.plan_slug, 'growth');

  const keys = await request('/api/developers/api-keys', { token: developerToken });
  assert.equal(keys.status, 200);
  assert.ok(keys.body.data.length >= 2, 'developer API key list lost after restart');
  assert.ok(keys.body.data.every((key) => !('key_hash' in key) && !('api_key' in key)), 'key list leaked secret fields');

  const me = await request('/api/v1/me', { apiKey: process.env.EXPECTED_API_KEY });
  assert.equal(me.status, 200, `API key rejected after restart: ${JSON.stringify(me.body)}`);
  assert.equal(me.body.data.plan.slug, 'growth');

  const apiUsage = await request('/api/v1/usage', { apiKey: process.env.EXPECTED_API_KEY });
  assert.equal(apiUsage.status, 200);
  assert.ok(apiUsage.body.data.request_count >= 1, 'API usage lost after restart');
  assert.ok(apiUsage.body.data.analytics.recent_logs.length >= 1, 'request logs lost after restart');

  const logout = await request('/api/admin/auth/logout', { method: 'POST', token: adminToken });
  assert.equal(logout.status, 200);
  const afterLogout = await request('/api/admin/overview', { token: adminToken });
  assert.equal(afterLogout.status, 401, 'admin session still valid after logout');

  console.log('RESTART_VERIFY_OK');
} finally {
  await new Promise((resolve) => server.close(resolve));
  await pool.end().catch(() => {});
}
