import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

const emailService = await import('../src/services/emailService.js');

const TRACKED_KEYS = [
  'NODE_ENV',
  'EMAIL_DELIVERY_MODE',
  'EMAIL_FROM',
  'RESEND_API_KEY',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'SMTP_PASS',
  'SMTP_SECURE',
  'EMAIL_WEBHOOK_URL',
];

const saved = new Map(TRACKED_KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

const restoreEnv = () => {
  for (const [key, value] of saved.entries()) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  globalThis.fetch = realFetch;
};

afterEach(restoreEnv);

const setEnv = (values) => {
  for (const key of TRACKED_KEYS) {
    delete process.env[key];
  }
  process.env.NODE_ENV = 'production';
  for (const [key, value] of Object.entries(values)) {
    process.env[key] = value;
  }
};

test('production email provider configuration', async (t) => {
  await t.test('Resend is the primary provider and reads credentials from env only', async () => {
    setEnv({
      RESEND_API_KEY: 're_test_placeholder',
      EMAIL_FROM: 'PPOINT <no-reply@ppoint.online>',
      SMTP_HOST: 'smtp.example.test',
      SMTP_USER: 'smtp-user',
      SMTP_PASSWORD: 'smtp-placeholder',
    });
    assert.equal(emailService.getEmailDeliveryMode(), 'resend');
    assert.equal(emailService.isEmailDeliveryConfigured(), true);

    let captured = null;
    globalThis.fetch = async (url, options) => {
      captured = { url: String(url), options };
      return { ok: true, json: async () => ({ id: 'resend-message-1' }) };
    };

    const result = await emailService.sendEmail({
      to: 'reset-recipient@example.test',
      subject: 'Reset your PPOINT password',
      text: 'Reset link: https://ppoint.online/admin?resetToken=placeholder',
    });

    assert.equal(result.provider, 'resend');
    assert.equal(result.messageId, 'resend-message-1');
    assert.equal(captured.url, 'https://api.resend.com/emails');
    assert.equal(captured.options.method, 'POST');
    assert.equal(captured.options.headers.Authorization, 'Bearer re_test_placeholder');
    const payload = JSON.parse(captured.options.body);
    assert.equal(payload.from, 'PPOINT <no-reply@ppoint.online>');
    assert.deepEqual(payload.to, ['reset-recipient@example.test']);
    assert.equal(payload.subject, 'Reset your PPOINT password');
  });

  await t.test('SMTP_PASSWORD is primary and SMTP_PASS remains a backward-compatible alias', () => {
    setEnv({
      EMAIL_FROM: 'PPOINT <no-reply@ppoint.online>',
      SMTP_HOST: 'smtp.example.test',
      SMTP_PORT: '587',
      SMTP_USER: 'smtp-user',
      SMTP_PASSWORD: 'primary-placeholder',
      SMTP_PASS: 'legacy-placeholder',
    });
    assert.equal(emailService.getEmailDeliveryMode(), 'smtp');
    let config = emailService.getSmtpConfig();
    assert.equal(config.auth.user, 'smtp-user');
    assert.equal(config.auth.pass, 'primary-placeholder');

    delete process.env.SMTP_PASSWORD;
    config = emailService.getSmtpConfig();
    assert.equal(config.auth.pass, 'legacy-placeholder');
  });

  await t.test('production cannot start with only the test outbox configured', async () => {
    setEnv({ EMAIL_DELIVERY_MODE: 'outbox' });
    assert.equal(emailService.getEmailDeliveryMode(), 'none');
    assert.equal(emailService.isEmailDeliveryConfigured(), false);

    await assert.rejects(
      () => emailService.sendEmail({ to: 'a@example.test', subject: 'Test', text: 'Test' }),
      (error) => error.code === 'EMAIL_NOT_CONFIGURED'
    );
  });

  await t.test('test mode uses the in-memory outbox when no provider is configured', async () => {
    setEnv({ NODE_ENV: 'test' });
    assert.equal(emailService.getEmailDeliveryMode(), 'outbox');
    const result = await emailService.sendEmail({ to: 'a@example.test', subject: 'Test', text: 'Test' });
    assert.equal(result.provider, 'outbox');
  });
});
