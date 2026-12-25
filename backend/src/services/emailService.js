/**
 * Email delivery for transactional messages.
 * Providers (first configured wins):
 *   1. Resend HTTP API (RESEND_API_KEY + EMAIL_FROM)
 *   2. SMTP (SMTP_HOST + EMAIL_FROM, optional SMTP_PORT/SMTP_USER/SMTP_PASSWORD/SMTP_SECURE)
 *      SMTP_PASS is accepted only as a backward-compatible alias for SMTP_PASSWORD.
 *   3. Signed delivery webhook (EMAIL_WEBHOOK_URL, optional EMAIL_WEBHOOK_SECRET)
 *   4. Outbox sink for automated tests and explicit local development
 *      (NODE_ENV=test or EMAIL_DELIVERY_MODE=outbox)
 * Message bodies contain reset links, so this module never logs them.
 */
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';

const testOutbox = [];
const MAX_OUTBOX_ITEMS = 100;
let smtpTransport = null;

export const getEmailDeliveryMode = () => {
  if (process.env.RESEND_API_KEY && process.env.EMAIL_FROM) {
    return 'resend';
  }
  if (process.env.SMTP_HOST && process.env.EMAIL_FROM) {
    return 'smtp';
  }
  if (process.env.EMAIL_WEBHOOK_URL) {
    return 'webhook';
  }
  if (process.env.NODE_ENV !== 'production' && (process.env.NODE_ENV === 'test' || process.env.EMAIL_DELIVERY_MODE === 'outbox')) {
    return 'outbox';
  }
  return 'none';
};

export const isEmailDeliveryConfigured = () => getEmailDeliveryMode() !== 'none';

export const getTestOutbox = () => testOutbox.map((item) => ({ ...item }));

export const clearTestOutbox = () => {
  testOutbox.length = 0;
};

export const getSmtpConfig = () => ({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: process.env.SMTP_SECURE === 'true' || Number(process.env.SMTP_PORT || 587) === 465,
  // SMTP_PASSWORD is the documented primary variable. SMTP_PASS is a legacy alias.
  auth: process.env.SMTP_USER
    ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD || process.env.SMTP_PASS || '' }
    : undefined,
});

const getSmtpTransport = () => {
  if (!smtpTransport) {
    smtpTransport = nodemailer.createTransport(getSmtpConfig());
  }
  return smtpTransport;
};

const postWebhook = async ({ to, subject, text, html }) => {
  const url = process.env.EMAIL_WEBHOOK_URL;
  const payload = JSON.stringify({
    to,
    from: process.env.EMAIL_FROM || 'PPOINT <no-reply@ppoint.africa>',
    subject,
    text,
    html,
    purpose: 'password_reset',
    created_at: new Date().toISOString(),
  });
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.EMAIL_WEBHOOK_SECRET) {
    headers['X-PPOINT-Signature'] = `sha256=${crypto.createHmac('sha256', process.env.EMAIL_WEBHOOK_SECRET).update(payload).digest('hex')}`;
  }
  const response = await fetch(url, { method: 'POST', headers, body: payload });
  if (!response.ok) {
    throw new Error(`Email webhook failed with status ${response.status}`);
  }
  return { provider: 'webhook', messageId: response.headers.get('x-message-id') || null };
};

export const sendEmail = async ({ to, subject, text, html }) => {
  if (!to || !subject || !text) {
    throw new Error('Email recipient, subject, and text are required');
  }

  const mode = getEmailDeliveryMode();

  if (mode === 'outbox') {
    testOutbox.push({ to, subject, text, html: html || null, created_at: new Date().toISOString() });
    if (testOutbox.length > MAX_OUTBOX_ITEMS) {
      testOutbox.splice(0, testOutbox.length - MAX_OUTBOX_ITEMS);
    }
    return { provider: 'outbox', messageId: `outbox-${Date.now()}` };
  }

  if (mode === 'resend') {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: [to],
        subject,
        text,
        html: html || undefined,
      }),
    });
    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(`Resend email failed with status ${response.status}${errorBody ? `: ${errorBody.slice(0, 200)}` : ''}`);
    }
    const data = await response.json().catch(() => ({}));
    return { provider: 'resend', messageId: data.id || null };
  }

  if (mode === 'smtp') {
    const info = await getSmtpTransport().sendMail({
      from: process.env.EMAIL_FROM,
      to,
      subject,
      text,
      html: html || undefined,
    });
    return { provider: 'smtp', messageId: info.messageId || null };
  }

  if (mode === 'webhook') {
    return postWebhook({ to, subject, text, html });
  }

  const error = new Error('Email delivery is not configured');
  error.code = 'EMAIL_NOT_CONFIGURED';
  throw error;
};

const escapeHtml = (value) => String(value || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

export const buildPasswordResetUrl = (accountType, token) => {
  const baseUrl = String(process.env.PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  const path = accountType === 'admin' ? '/admin' : '/developers';
  return `${baseUrl}${path}?resetToken=${encodeURIComponent(token)}`;
};

export const sendPasswordResetEmail = async ({ to, token, accountType = 'developer', expiresInMinutes = 30 }) => {
  const resetUrl = buildPasswordResetUrl(accountType, token);
  const label = accountType === 'admin' ? 'PPOINT admin' : 'PPOINT developer';
  const subject = `Reset your ${label} password`;
  const text = [
    `Hello,`,
    ``,
    `A password reset was requested for your ${label} account.`,
    `Open this link to set a new password:`,
    resetUrl,
    ``,
    `This link expires in ${expiresInMinutes} minutes and can be used once.`,
    `If you did not request this, ignore this email. Your password did not change.`,
  ].join('\n');
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#1c1917;max-width:560px;margin:0 auto">
      <h2 style="margin:0 0 12px">Reset your ${escapeHtml(label)} password</h2>
      <p>A password reset was requested for your ${escapeHtml(label)} account.</p>
      <p><a href="${escapeHtml(resetUrl)}" style="display:inline-block;padding:12px 18px;background:#f5b301;color:#0a0b0d;text-decoration:none;border-radius:10px;font-weight:700">Set a new password</a></p>
      <p style="font-size:13px;color:#57534e">This link expires in ${Number(expiresInMinutes)} minutes and can be used once. If you did not request this, ignore this email. Your password did not change.</p>
    </div>
  `.trim();

  const result = await sendEmail({ to, subject, text, html });
  return { provider: result.provider, messageId: result.messageId, expiresInMinutes };
};
