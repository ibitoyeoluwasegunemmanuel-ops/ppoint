import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.INIT_DB_ON_START = 'false';
process.env.ADMIN_EMAIL = 'reset-admin@test.local';
process.env.ADMIN_PASSWORD = 'ResetAdminPass123!';
process.env.PUBLIC_APP_URL = 'http://127.0.0.1';

const { default: app } = await import('../src/app.js');
const { getTestOutbox, clearTestOutbox } = await import('../src/services/emailService.js');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const request = async (path, { method = 'GET', token, body } = {}) => {
  const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, body: payload };
};

const extractResetToken = (mail, prefix) => {
  assert.ok(mail, 'reset email must be delivered to the test outbox');
  const match = mail.text.match(/resetToken=([^\s]+)/);
  assert.ok(match, 'reset email must contain a reset link');
  const token = decodeURIComponent(match[1]);
  assert.match(token, new RegExp(`^${prefix}_[a-f0-9]{48}$`));
  return token;
};

const withExpiredClock = async (minutes, callback) => {
  const realNow = Date.now;
  Date.now = () => realNow() + minutes * 60 * 1000;
  try {
    return await callback();
  } finally {
    Date.now = realNow;
  }
};

test('password reset tokens: expiry, single use, account binding, and session revocation', async (t) => {
  let adminPassword = process.env.ADMIN_PASSWORD;

  const registerDeveloper = async (label, password) => {
    const email = `reset-${label}-${Date.now()}@test.local`;
    const register = await request('/api/developers/register', {
      method: 'POST',
      body: {
        companyName: `Reset ${label} Ltd`,
        website: `https://reset-${label}.example`,
        email,
        password,
        planSlug: 'starter',
        billingCountry: 'NG',
      },
    });
    assert.equal(register.status, 201, JSON.stringify(register.body));
    return { email, password, id: register.body.data.id };
  };

  await t.test('admin reset token expires after 30 minutes and keeps the old password', async () => {
    clearTestOutbox();
    const forgot = await request('/api/admin/auth/forgot-password', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL },
    });
    assert.equal(forgot.status, 200);
    assert.equal('reset_token' in forgot.body, false);
    const token = extractResetToken(getTestOutbox()[0], 'admrst');

    const expired = await withExpiredClock(31, () => request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token, password: 'ExpiredAdminPass123!' },
    }));
    assert.equal(expired.status, 400);
    assert.match(expired.body.error, /invalid, expired, or already used/i);

    const oldLogin = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: adminPassword },
    });
    assert.equal(oldLogin.status, 200);
    const newLogin = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: 'ExpiredAdminPass123!' },
    });
    assert.equal(newLogin.status, 401);
  });

  await t.test('admin reset token is single use and revokes existing admin sessions', async () => {
    clearTestOutbox();
    const forgot = await request('/api/admin/auth/forgot-password', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL },
    });
    assert.equal(forgot.status, 200);
    const token = extractResetToken(getTestOutbox()[0], 'admrst');

    const loginBefore = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: adminPassword },
    });
    assert.equal(loginBefore.status, 200);
    const sessionBefore = loginBefore.body.token || loginBefore.body.data?.token;
    assert.ok(sessionBefore);

    const reset = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token, password: 'ResetAdminNew123!' },
    });
    assert.equal(reset.status, 200);

    const replay = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token, password: 'ReplayAdminPass123!' },
    });
    assert.equal(replay.status, 400);

    const revoked = await request('/api/admin/developers', { token: sessionBefore });
    assert.equal(revoked.status, 401);

    const oldLogin = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: adminPassword },
    });
    assert.equal(oldLogin.status, 401);
    adminPassword = 'ResetAdminNew123!';
    const newLogin = await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: adminPassword },
    });
    assert.equal(newLogin.status, 200);

    // An admin reset token must not work on the developer endpoint.
    const wrongEndpoint = await request('/api/developers/reset-password', {
      method: 'POST',
      body: { token, password: 'CrossEndpointPass123!' },
    });
    assert.equal(wrongEndpoint.status, 400);
  });

  await t.test('developer reset token expires after 30 minutes and keeps the old password', async () => {
    const developer = await registerDeveloper('expiry', 'DevExpiryPass123!');
    clearTestOutbox();
    const forgot = await request('/api/developers/forgot-password', {
      method: 'POST',
      body: { email: developer.email },
    });
    assert.equal(forgot.status, 200);
    const token = extractResetToken(getTestOutbox()[0], 'devrst');

    const expired = await withExpiredClock(31, () => request('/api/developers/reset-password', {
      method: 'POST',
      body: { token, password: 'DevExpiredNew123!' },
    }));
    assert.equal(expired.status, 400);

    const oldLogin = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developer.email, password: developer.password },
    });
    assert.equal(oldLogin.status, 200);
    const newLogin = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developer.email, password: 'DevExpiredNew123!' },
    });
    assert.equal(newLogin.status, 401);
  });

  await t.test('developer reset is bound to one account, single use, and revokes only that account sessions', async () => {
    const developerA = await registerDeveloper('binding-a', 'DevABindPass123!');
    const developerB = await registerDeveloper('binding-b', 'DevBBindPass123!');

    const loginA = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerA.email, password: developerA.password },
    });
    const loginB = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerB.email, password: developerB.password },
    });
    assert.equal(loginA.status, 200);
    assert.equal(loginB.status, 200);
    const sessionA = loginA.body.data.token;
    const sessionB = loginB.body.data.token;

    clearTestOutbox();
    const forgotA = await request('/api/developers/forgot-password', {
      method: 'POST',
      body: { email: developerA.email },
    });
    assert.equal(forgotA.status, 200);
    assert.equal('reset_token' in forgotA.body, false);
    const tokenA = extractResetToken(getTestOutbox()[0], 'devrst');

    // Requesting a token for account B must not invalidate account A's token.
    const forgotB = await request('/api/developers/forgot-password', {
      method: 'POST',
      body: { email: developerB.email },
    });
    assert.equal(forgotB.status, 200);
    const tokenB = extractResetToken(getTestOutbox()[1], 'devrst');
    assert.notEqual(tokenA, tokenB);

    // A developer reset token must not work on the admin endpoint.
    const wrongEndpoint = await request('/api/admin/auth/reset-password', {
      method: 'POST',
      body: { token: tokenB, password: 'CrossEndpointPass123!' },
    });
    assert.equal(wrongEndpoint.status, 400);

    const resetA = await request('/api/developers/reset-password', {
      method: 'POST',
      body: { token: tokenA, password: 'DevANewPass123!' },
    });
    assert.equal(resetA.status, 200);

    const replayA = await request('/api/developers/reset-password', {
      method: 'POST',
      body: { token: tokenA, password: 'DevAReplayPass123!' },
    });
    assert.equal(replayA.status, 400);

    // Account A's sessions are revoked and its password changed.
    const revokedA = await request('/api/developers/api-keys', { token: sessionA });
    assert.equal(revokedA.status, 401);
    const oldLoginA = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerA.email, password: developerA.password },
    });
    assert.equal(oldLoginA.status, 401);
    const newLoginA = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerA.email, password: 'DevANewPass123!' },
    });
    assert.equal(newLoginA.status, 200);

    // Account B is unchanged and its session remains valid.
    const stillB = await request('/api/developers/api-keys', { token: sessionB });
    assert.equal(stillB.status, 200);
    const oldLoginB = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerB.email, password: developerB.password },
    });
    assert.equal(oldLoginB.status, 200);

    // Account B's token is still valid and resets only account B.
    const resetB = await request('/api/developers/reset-password', {
      method: 'POST',
      body: { token: tokenB, password: 'DevBNewPass123!' },
    });
    assert.equal(resetB.status, 200);
    const revokedB = await request('/api/developers/api-keys', { token: sessionB });
    assert.equal(revokedB.status, 401);
    const newLoginB = await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerB.email, password: 'DevBNewPass123!' },
    });
    assert.equal(newLoginB.status, 200);
  });
});
