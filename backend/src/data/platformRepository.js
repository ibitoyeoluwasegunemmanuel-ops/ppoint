/**
 * PostgreSQL repository for the PPOINT platform data.
 * Covers admins, sessions, plans, settings, developers, API keys, usage,
 * request logs, payments, subscriptions, and enterprise requests.
 * All exported methods are async and return the same shapes as platformStore.
 */
import pool from '../db/pool.js';
import { DEFAULT_PLANS, DEFAULT_SETTINGS } from './platformStore.js';
import {
  createApiKey,
  createResetToken,
  createSessionToken,
  hashApiKey,
  hashPassword,
  needsPasswordRehash,
  verifyPassword,
} from '../utils/security.js';
import { sendPasswordResetEmail } from '../services/emailService.js';
import { consumeRateLimit } from '../services/rateLimitService.js';

const ROLE_PERMISSIONS = {
  'Super Admin': ['overview', 'addresses', 'moderation', 'businesses', 'agents', 'developers', 'usage', 'plans', 'payments', 'regions', 'registry', 'dispatch', 'settings'],
  'Admin': ['overview', 'addresses', 'moderation', 'businesses', 'agents', 'regions', 'registry', 'dispatch'],
  'Manager': ['overview', 'addresses', 'moderation', 'businesses', 'agents', 'regions', 'registry', 'dispatch'],
  'Field Officer': ['addresses', 'agents', 'regions', 'dispatch'],
};

const ALL_SCOPES = ['addresses:read', 'addresses:write', 'routes:read', 'logistics:read', 'bulk:read', 'usage:read'];
const RATE_WINDOW_MS = 60 * 1000;
const RESET_TOKEN_TTL_MINUTES = 30;
const RESET_TOKEN_PURPOSE = 'password_reset';

const httpError = (message, status, code) => {
  const error = new Error(message);
  error.status = status;
  if (code) {
    error.code = code;
  }
  return error;
};

const iso = (value) => (value instanceof Date ? value.toISOString() : value || null);
const currentMonth = () => new Date().toISOString().slice(0, 7);
const formatDeveloperCode = (developerId) => `DEV-${String(developerId).padStart(5, '0')}`;
const formatResetResponse = (message, extras = {}) => ({ status: 'success', success: true, message, ...extras });
const planScopes = (plan) => (Array.isArray(plan?.scopes) && plan.scopes.length ? plan.scopes : ['addresses:read', 'routes:read', 'usage:read']);
const hasScope = (scopes, scope) => {
  if (!scope) {
    return true;
  }
  return scopes.includes('*') || scopes.includes(scope);
};

const mapPlanRow = (row) => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  description: row.description || '',
  price_ngn: Number(row.price_ngn || 0),
  price_usd: Number(row.price_usd || 0),
  request_limit: row.request_limit === null || row.request_limit === undefined ? null : Number(row.request_limit),
  rate_limit_per_minute: Number(row.rate_limit_per_minute ?? 60),
  scopes: Array.isArray(row.scopes) ? row.scopes : [],
  is_active: Boolean(row.is_active),
});

const mapKeyRow = (row) => ({
  id: row.id,
  name: row.name,
  key_prefix: row.key_prefix,
  key_last4: row.key_last4,
  masked_key: `${row.key_prefix}...${row.key_last4}`,
  environment: row.environment,
  scopes: row.scopes ? [...row.scopes] : null,
  status: row.status,
  created_at: iso(row.created_at),
  last_used_at: iso(row.last_used_at),
  revoked_at: iso(row.revoked_at),
});

const sanitizeAdminRow = (row) => ({
  id: row.id,
  email: row.email,
  full_name: row.full_name,
  role: row.role || 'Super Admin',
  permissions: ROLE_PERMISSIONS[row.role || 'Super Admin'] || [],
  created_at: iso(row.created_at),
});

// ─── Initialization ──────────────────────────────────────────────────────────

const seedAdminFromEnv = async (client) => {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '').trim();
  if (!email || !password) {
    return;
  }

  const existing = await client.query('SELECT id FROM admin_users WHERE LOWER(email) = $1 LIMIT 1', [email]);
  if (!existing.rows[0]) {
    await client.query(
      `INSERT INTO admin_users (full_name, email, password_hash, role, is_enabled)
       VALUES ($1, $2, $3, $4, true)`,
      [String(process.env.ADMIN_FULL_NAME || 'Platform Owner').trim() || 'Platform Owner', email, hashPassword(password), String(process.env.ADMIN_ROLE || 'Super Admin').trim() || 'Super Admin']
    );
  }
  // Existing admin passwords are not overwritten from the environment, so a
  // completed password reset remains in force after a restart.
};

const seedPlans = async (client) => {
  for (const plan of DEFAULT_PLANS) {
    await client.query(
      `INSERT INTO subscription_plans (name, slug, description, price_ngn, price_usd, request_limit, rate_limit_per_minute, scopes, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       ON CONFLICT (slug) DO NOTHING`,
      [plan.name, plan.slug, plan.description, plan.price_ngn, plan.price_usd, plan.request_limit, plan.rate_limit_per_minute, JSON.stringify(plan.scopes), plan.is_active]
    );
  }
};

const seedSettings = async (client) => {
  const existing = await client.query('SELECT id FROM platform_settings WHERE id = 1');
  if (existing.rows[0]) {
    return;
  }

  await client.query(
    `INSERT INTO platform_settings (
      id, platform_name, domain, api_base_url, api_rate_limit, qr_enabled,
      payment_methods, bank_transfer_details, support_contacts, map_api_keys, currency_settings, address_settings
    ) VALUES (1, $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb)`,
    [
      DEFAULT_SETTINGS.platform_name,
      DEFAULT_SETTINGS.domain,
      DEFAULT_SETTINGS.api_base_url,
      DEFAULT_SETTINGS.api_rate_limit,
      DEFAULT_SETTINGS.qr_enabled,
      JSON.stringify(DEFAULT_SETTINGS.payment_methods),
      JSON.stringify(DEFAULT_SETTINGS.bank_transfer_details),
      JSON.stringify(DEFAULT_SETTINGS.support_contacts),
      JSON.stringify(DEFAULT_SETTINGS.map_api_keys),
      JSON.stringify(DEFAULT_SETTINGS.currency_settings),
      JSON.stringify(DEFAULT_SETTINGS.address_settings),
    ]
  );
};

const initialize = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await seedAdminFromEnv(client);
    await seedPlans(client);
    await seedSettings(client);
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }
};

let initPromise = null;
export const initializePlatformStorage = () => {
  if (!initPromise) {
    initPromise = initialize().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
};
const ready = () => initializePlatformStorage();

// ─── Shared data helpers ─────────────────────────────────────────────────────

const fetchPlanBySlug = async (q, slug) => {
  const result = await q.query('SELECT * FROM subscription_plans WHERE slug = $1 LIMIT 1', [slug]);
  return result.rows[0] || null;
};

const fetchUsageRow = async (q, developerId, month = currentMonth()) => {
  const result = await q.query('SELECT * FROM api_usage WHERE developer_id = $1 AND month = $2 LIMIT 1', [Number(developerId), month]);
  return result.rows[0] || null;
};

const buildUsage = async (q, developerId, plan) => {
  const month = currentMonth();
  const row = await fetchUsageRow(q, developerId, month);
  const requestCount = Number(row?.request_count || 0);
  const limit = plan?.request_limit ?? null;

  return {
    id: row?.id ?? null,
    developer_id: Number(developerId),
    request_count: requestCount,
    month,
    updated_at: iso(row?.updated_at),
    request_limit: limit,
    rate_limit_per_minute: Number(plan?.rate_limit_per_minute || 60),
    remaining_requests: limit === null ? 'Unlimited' : Math.max(limit - requestCount, 0),
    usage_percent: limit ? Math.min(100, Math.round((requestCount / limit) * 100)) : 0,
  };
};

const fetchActiveKeys = async (q, developerId) => {
  const result = await q.query(
    "SELECT * FROM developer_api_keys WHERE developer_id = $1 AND status = 'active' ORDER BY id ASC",
    [Number(developerId)]
  );
  return result.rows;
};

const fetchSubscription = async (q, developerId) => {
  const result = await q.query(
    "SELECT * FROM developer_subscriptions WHERE developer_id = $1 AND status IN ('active', 'pending') ORDER BY id DESC LIMIT 1",
    [Number(developerId)]
  );
  return result.rows[0] || null;
};

const sanitizeDeveloper = async (q, developer) => {
  if (!developer) {
    return null;
  }

  const planRow = await fetchPlanBySlug(q, developer.plan);
  const plan = planRow ? mapPlanRow(planRow) : null;
  const usageRow = await fetchUsageRow(q, developer.id);
  const requestCount = Number(usageRow?.request_count || 0);
  const keys = await fetchActiveKeys(q, developer.id);
  const primaryKey = keys[0] || null;
  const subscription = await fetchSubscription(q, developer.id);
  const limit = plan?.request_limit ?? null;

  return {
    id: developer.id,
    developer_id: formatDeveloperCode(developer.id),
    company_name: developer.company_name,
    website: developer.website,
    email: developer.email,
    plan_slug: developer.plan,
    plan_name: plan?.name || developer.plan,
    request_limit: limit,
    rate_limit_per_minute: plan?.rate_limit_per_minute || 60,
    scopes: planScopes(plan),
    status: developer.status,
    billing_country: developer.billing_country,
    billing_currency: developer.billing_currency,
    api_key_masked: primaryKey ? `${primaryKey.key_prefix}...${primaryKey.key_last4}` : null,
    api_key: primaryKey ? `${primaryKey.key_prefix}...${primaryKey.key_last4}` : null,
    active_api_key_count: keys.length,
    request_count: requestCount,
    remaining_requests: limit === null ? 'Unlimited' : Math.max(limit - requestCount, 0),
    month: usageRow?.month || currentMonth(),
    created_at: iso(developer.created_at),
    updated_at: iso(developer.updated_at || developer.created_at),
    subscription_active: developer.status === 'active',
    subscription: subscription ? {
      plan_slug: subscription.plan_slug,
      status: subscription.status,
      billing_cycle: subscription.billing_cycle,
      amount: Number(subscription.amount || 0),
      currency: subscription.currency,
      current_period_start: iso(subscription.current_period_start),
      current_period_end: iso(subscription.current_period_end),
      next_billing_date: iso(subscription.current_period_end),
    } : null,
  };
};

const sanitizePayment = async (q, payment) => {
  const developerResult = await q.query('SELECT company_name, email FROM developers WHERE id = $1', [payment.developer_id]);
  const developer = developerResult.rows[0] || null;
  const planRow = await fetchPlanBySlug(q, payment.plan_slug);

  return {
    id: payment.id,
    developer_id: payment.developer_id,
    plan_slug: payment.plan_slug,
    payment_method: payment.payment_method,
    amount: Number(payment.amount || 0),
    currency: payment.currency,
    proof_name: payment.proof_name,
    proof_data: payment.proof_data,
    proof_reference: payment.proof_reference,
    status: payment.status,
    created_at: iso(payment.created_at),
    reviewed_at: iso(payment.reviewed_at),
    reviewed_by: payment.reviewed_by || null,
    developer_company: developer?.company_name || null,
    developer_email: developer?.email || null,
    plan_name: planRow?.name || payment.plan_slug,
  };
};

const sanitizeEnterpriseRequest = async (q, request) => {
  const developerResult = await q.query('SELECT company_name, email, plan, status FROM developers WHERE id = $1', [request.developer_id]);
  const developer = developerResult.rows[0] || null;

  return {
    id: request.id,
    developer_id: request.developer_id,
    company_name: request.company_name,
    contact_email: request.contact_email,
    expected_monthly_requests: Number(request.expected_monthly_requests || 0),
    use_case: request.use_case,
    status: request.status,
    admin_notes: request.admin_notes || null,
    created_at: iso(request.created_at),
    reviewed_at: iso(request.reviewed_at),
    reviewed_by: request.reviewed_by || null,
    developer_company: developer?.company_name || null,
    developer_email: developer?.email || null,
    plan_slug: developer?.plan || null,
    developer_status: developer?.status || null,
  };
};

const applyPlanToKeys = async (q, developerId, plan) => {
  await q.query(
    "UPDATE developer_api_keys SET scopes = $1 WHERE developer_id = $2 AND status = 'active' AND follow_plan = true",
    [planScopes(plan), Number(developerId)]
  );
};

const createKeyRecord = async (q, developer, { name = 'Default key', environment = 'live', scopes = null, followPlan = true } = {}) => {
  const normalizedEnvironment = environment === 'test' ? 'test' : 'live';
  const plaintextKey = createApiKey(normalizedEnvironment);
  const planRow = await fetchPlanBySlug(q, developer.plan);
  const plan = planRow ? mapPlanRow(planRow) : null;
  const allowedScopes = planScopes(plan);
  let resolvedScopes = null;

  if (Array.isArray(scopes) && scopes.length) {
    const invalid = scopes.filter((scope) => !hasScope(allowedScopes, scope));
    if (invalid.length) {
      throw httpError(`Scope not allowed on the current plan: ${invalid.join(', ')}`, 400, 'invalid_scope');
    }
    resolvedScopes = [...new Set(scopes)];
  } else if (followPlan) {
    resolvedScopes = [...allowedScopes];
  }

  const result = await q.query(
    `INSERT INTO developer_api_keys (developer_id, name, key_prefix, key_last4, key_hash, environment, scopes, follow_plan, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active')
     RETURNING *`,
    [
      developer.id,
      String(name || 'Default key').slice(0, 120),
      plaintextKey.slice(0, 12),
      plaintextKey.slice(-4),
      hashApiKey(plaintextKey),
      normalizedEnvironment,
      resolvedScopes,
      Boolean(followPlan),
    ]
  );

  return { record: result.rows[0], plaintextKey };
};

const syncPendingSubscription = async (q, developer, plan, payment = null) => {
  const existing = await fetchSubscription(q, developer.id);
  const amount = developer.billing_currency === 'NGN' ? plan.price_ngn : plan.price_usd;

  if (existing) {
    await q.query(
      `UPDATE developer_subscriptions
       SET plan_slug = $1, status = 'pending', amount = $2, currency = $3, current_period_end = NULL, updated_at = NOW()
       WHERE id = $4`,
      [plan.slug, Number(payment?.amount ?? amount ?? 0), payment?.currency || developer.billing_currency, existing.id]
    );
    return;
  }

  await q.query(
    `INSERT INTO developer_subscriptions (developer_id, plan_slug, status, billing_cycle, amount, currency, current_period_start, current_period_end)
     VALUES ($1, $2, 'pending', 'monthly', $3, $4, NOW(), NULL)`,
    [developer.id, plan.slug, Number(payment?.amount ?? amount ?? 0), payment?.currency || developer.billing_currency]
  );
};

const summarizeLogs = (logs, days = 30) => {
  const safeDays = Math.min(Math.max(Number(days) || 30, 1), 90);
  const total = logs.length;
  const failed = logs.filter((log) => Number(log.status_code) >= 400).length;
  const latencies = logs.map((log) => log.latency_ms).filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value))).map(Number);
  const endpointMap = new Map();
  const errorMap = new Map();
  const dailyMap = new Map();

  logs.forEach((log) => {
    const endpointEntry = endpointMap.get(log.endpoint) || { path: log.endpoint, requests: 0, errors: 0 };
    endpointEntry.requests += 1;
    if (Number(log.status_code) >= 400) endpointEntry.errors += 1;
    endpointMap.set(log.endpoint, endpointEntry);

    if (Number(log.status_code) >= 400) {
      const errorEntry = errorMap.get(log.status_code) || { code: log.status_code, count: 0 };
      errorEntry.count += 1;
      errorMap.set(log.status_code, errorEntry);
    }

    const day = log.created_at.slice(0, 10);
    const dayEntry = dailyMap.get(day) || { date: day, requests: 0, errors: 0 };
    dayEntry.requests += 1;
    if (Number(log.status_code) >= 400) dayEntry.errors += 1;
    dailyMap.set(day, dayEntry);
  });

  return {
    period_days: safeDays,
    total_requests: total,
    successful_requests: total - failed,
    failed_requests: failed,
    success_rate: total ? Number((((total - failed) / total) * 100).toFixed(1)) : 0,
    avg_response_time_ms: latencies.length ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length) : 0,
    unique_endpoints: endpointMap.size,
    top_endpoints: [...endpointMap.values()]
      .map((entry) => ({
        ...entry,
        success_rate: entry.requests ? Number((((entry.requests - entry.errors) / entry.requests) * 100).toFixed(1)) : 0,
      }))
      .sort((left, right) => right.requests - left.requests)
      .slice(0, 10),
    errors: [...errorMap.values()].sort((left, right) => right.count - left.count),
    daily: [...dailyMap.values()].sort((left, right) => left.date.localeCompare(right.date)),
    recent_logs: logs.slice(0, 25),
  };
};

const fetchLogs = async (q, developerId, days = 30) => {
  const safeDays = Math.min(Math.max(Number(days) || 30, 1), 90);
  const params = [];
  let where = `created_at >= NOW() - ($1 * INTERVAL '1 day')`;
  params.push(safeDays);
  if (developerId !== null && developerId !== undefined) {
    params.push(Number(developerId));
    where += ` AND developer_id = $${params.length}`;
  }
  const result = await q.query(
    `SELECT id, developer_id, api_key_id, key_prefix, method, endpoint, status_code, latency_ms, ip_address, created_at
     FROM api_request_logs WHERE ${where} ORDER BY id DESC LIMIT 5000`,
    params
  );
  return result.rows.map((row) => ({
    id: row.id,
    developer_id: row.developer_id,
    api_key_id: row.api_key_id,
    key_prefix: row.key_prefix || null,
    method: row.method,
    endpoint: row.endpoint,
    status_code: Number(row.status_code || 0),
    latency_ms: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
    ip_address: row.ip_address,
    created_at: iso(row.created_at),
  }));
};

// ─── Admin accounts, sessions, password reset ────────────────────────────────

const authenticateAdmin = async (email, password) => {
  await ready();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const result = await pool.query('SELECT * FROM admin_users WHERE LOWER(email) = $1 LIMIT 1', [normalizedEmail]);
  const admin = result.rows[0];
  if (!admin || admin.is_enabled === false) {
    return null;
  }
  if (!verifyPassword(password, admin.password_hash)) {
    return null;
  }
  if (needsPasswordRehash(admin.password_hash)) {
    const nextHash = hashPassword(password);
    await pool.query('UPDATE admin_users SET password_hash = $1 WHERE id = $2', [nextHash, admin.id]);
    admin.password_hash = nextHash;
  }
  return admin;
};

const createAdminSession = async (adminId) => {
  await ready();
  const token = createSessionToken('adm');
  await pool.query(
    "INSERT INTO admin_sessions (token_hash, admin_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '12 hours')",
    [hashApiKey(token), adminId]
  );
  return token;
};

const revokeAdminSession = async (token) => {
  if (!token) {
    return false;
  }
  await ready();
  const result = await pool.query('DELETE FROM admin_sessions WHERE token_hash = $1', [hashApiKey(token)]);
  return result.rowCount > 0;
};

const getAdminBySession = async (token) => {
  if (!token) {
    return null;
  }
  await ready();
  const result = await pool.query(
    `SELECT a.* FROM admin_sessions s
     JOIN admin_users a ON a.id = s.admin_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW() AND COALESCE(a.is_enabled, true) = true
     LIMIT 1`,
    [hashApiKey(token)]
  );
  return result.rows[0] ? sanitizeAdminRow(result.rows[0]) : null;
};

const createPasswordResetToken = async (email) => {
  await ready();
  const response = {
    success: true,
    message: 'If this email belongs to an admin account, password reset instructions have been emailed.',
    expires_in_minutes: RESET_TOKEN_TTL_MINUTES,
  };
  const result = await pool.query('SELECT id, email FROM admin_users WHERE LOWER(email) = $1 LIMIT 1', [String(email || '').trim().toLowerCase()]);
  const admin = result.rows[0];
  if (!admin) {
    return response;
  }

  const token = createResetToken('admrst');
  const tokenHash = hashApiKey(token);
  await pool.query('DELETE FROM admin_password_reset_tokens WHERE expires_at < NOW() OR used_at IS NOT NULL');
  await pool.query('DELETE FROM admin_password_reset_tokens WHERE admin_id = $1 AND purpose = $2', [admin.id, RESET_TOKEN_PURPOSE]);
  await pool.query(
    `INSERT INTO admin_password_reset_tokens (admin_id, token_hash, purpose, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '30 minutes')`,
    [admin.id, tokenHash, RESET_TOKEN_PURPOSE]
  );

  try {
    await sendPasswordResetEmail({ to: admin.email, token, accountType: 'admin', expiresInMinutes: RESET_TOKEN_TTL_MINUTES });
  } catch (error) {
    await pool.query('DELETE FROM admin_password_reset_tokens WHERE token_hash = $1', [tokenHash]);
    console.error('Admin password reset email delivery failed:', error.message);
  }
  return response;
};

const resetPassword = async (token, newPassword) => {
  await ready();
  if (!newPassword || String(newPassword).length < 8) {
    throw httpError('New password must be at least 8 characters long', 400);
  }
  if (!token) {
    throw httpError('Reset token is invalid, expired, or already used', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, admin_id FROM admin_password_reset_tokens
       WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > NOW()
       FOR UPDATE`,
      [hashApiKey(token), RESET_TOKEN_PURPOSE]
    );
    const entry = result.rows[0];
    if (!entry) {
      throw httpError('Reset token is invalid, expired, or already used', 400);
    }

    await client.query('UPDATE admin_password_reset_tokens SET used_at = NOW() WHERE id = $1', [entry.id]);
    await client.query('DELETE FROM admin_password_reset_tokens WHERE admin_id = $1 AND id <> $2', [entry.admin_id, entry.id]);
    await client.query('UPDATE admin_users SET password_hash = $1 WHERE id = $2', [hashPassword(newPassword), entry.admin_id]);
    await client.query('DELETE FROM admin_sessions WHERE admin_id = $1', [entry.admin_id]);
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  return { success: true, message: 'Password reset successful' };
};

// ─── Plans, settings, public config ──────────────────────────────────────────

const getPlans = async () => {
  await ready();
  const result = await pool.query('SELECT * FROM subscription_plans ORDER BY id ASC');
  return result.rows.map(mapPlanRow);
};

const getPublicPlans = async () => {
  const plans = await getPlans();
  return plans
    .filter((plan) => plan.is_active)
    .map((plan) => ({
      id: plan.id,
      name: plan.name,
      slug: plan.slug,
      description: plan.description,
      price_ngn: plan.price_ngn,
      price_usd: plan.price_usd,
      limit: plan.request_limit,
      request_limit: plan.request_limit,
      rate_limit_per_minute: plan.rate_limit_per_minute,
      scopes: planScopes(plan),
    }));
};

const updatePlan = async (id, payload = {}) => {
  await ready();
  const existing = (await pool.query('SELECT * FROM subscription_plans WHERE id = $1', [Number(id)])).rows[0];
  if (!existing) {
    return null;
  }
  const current = mapPlanRow(existing);
  const nextRateLimit = payload.rateLimitPerMinute ?? payload.rate_limit_per_minute;
  const nextScopes = Array.isArray(payload.scopes) ? payload.scopes : undefined;
  const scopes = nextScopes
    ? [...new Set(nextScopes.filter((scope) => ALL_SCOPES.includes(scope) || scope === '*'))]
    : current.scopes;
  const next = {
    name: payload.name ?? current.name,
    description: payload.description ?? current.description,
    price_ngn: payload.priceNgn ?? payload.price_ngn ?? current.price_ngn,
    price_usd: payload.priceUsd ?? payload.price_usd ?? current.price_usd,
    request_limit: payload.requestLimit ?? payload.request_limit ?? current.request_limit,
    rate_limit_per_minute: nextRateLimit === undefined ? current.rate_limit_per_minute : Number(nextRateLimit),
    scopes,
    is_active: payload.isActive ?? payload.is_active ?? current.is_active,
  };

  const updated = await pool.query(
    `UPDATE subscription_plans
     SET name = $1, description = $2, price_ngn = $3, price_usd = $4, request_limit = $5,
         rate_limit_per_minute = $6, scopes = $7::jsonb, is_active = $8
     WHERE id = $9 RETURNING *`,
    [next.name, next.description, next.price_ngn, next.price_usd, next.request_limit, next.rate_limit_per_minute, JSON.stringify(next.scopes), next.is_active, Number(id)]
  );
  const plan = mapPlanRow(updated.rows[0]);

  const developerRows = await pool.query('SELECT id FROM developers WHERE plan = $1', [plan.slug]);
  for (const developer of developerRows.rows) {
    await applyPlanToKeys(pool, developer.id, plan);
  }

  return plan;
};

const createPlan = async (payload = {}) => {
  await ready();
  const slug = String(payload.slug || '').trim().toLowerCase();
  if (!payload.name || !slug) {
    throw httpError('Plan name and slug are required', 400);
  }
  if (!/^[a-z0-9-]+$/.test(slug)) {
    throw httpError('Plan slug can only contain lowercase letters, numbers, and hyphens', 400);
  }
  const existing = await fetchPlanBySlug(pool, slug);
  if (existing) {
    throw httpError('A plan with this slug already exists', 409);
  }
  const requestedScopes = Array.isArray(payload.scopes) ? payload.scopes : ['addresses:read', 'routes:read', 'usage:read'];
  const scopes = [...new Set(requestedScopes.filter((scope) => ALL_SCOPES.includes(scope) || scope === '*'))];
  if (!scopes.length) {
    throw httpError('At least one valid scope is required', 400);
  }

  const result = await pool.query(
    `INSERT INTO subscription_plans (name, slug, description, price_ngn, price_usd, request_limit, rate_limit_per_minute, scopes, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9) RETURNING *`,
    [
      String(payload.name).trim(),
      slug,
      payload.description || '',
      Number(payload.price_ngn ?? payload.priceNgn ?? 0),
      Number(payload.price_usd ?? payload.priceUsd ?? 0),
      payload.request_limit ?? payload.requestLimit ?? 0,
      Number(payload.rate_limit_per_minute ?? payload.rateLimitPerMinute ?? 60),
      JSON.stringify(scopes),
      payload.is_active ?? payload.isActive ?? true,
    ]
  );
  return mapPlanRow(result.rows[0]);
};

const deletePlan = async (id) => {
  await ready();
  const result = await pool.query('UPDATE subscription_plans SET is_active = false WHERE id = $1 RETURNING *', [Number(id)]);
  return result.rows[0] ? mapPlanRow(result.rows[0]) : null;
};

const getSettings = async () => {
  await ready();
  const row = (await pool.query('SELECT * FROM platform_settings WHERE id = 1')).rows[0];
  if (!row) {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }
  return {
    platform_name: row.platform_name,
    domain: row.domain,
    api_base_url: row.api_base_url,
    api_rate_limit: row.api_rate_limit,
    address_settings: row.address_settings || {},
    qr_enabled: row.qr_enabled,
    payment_methods: row.payment_methods || {},
    bank_transfer_details: row.bank_transfer_details || {},
    support_contacts: row.support_contacts || {},
    map_api_keys: row.map_api_keys || {},
    currency_settings: row.currency_settings || {},
  };
};

const getPublicPlatformConfig = async () => {
  const settings = await getSettings();
  return {
    platform_name: settings.platform_name,
    domain: settings.domain,
    api_base_url: settings.api_base_url,
    address_settings: { ...settings.address_settings },
    qr_enabled: settings.qr_enabled,
    support_contacts: { ...settings.support_contacts },
  };
};

const updateSettings = async (payload = {}) => {
  const current = await getSettings();
  const next = { ...current };
  next.platform_name = payload.platformName ?? payload.platform_name ?? next.platform_name;
  next.domain = payload.domain ?? next.domain;
  next.api_base_url = payload.apiBaseUrl ?? payload.api_base_url ?? next.api_base_url;
  next.api_rate_limit = payload.apiRateLimit ?? payload.api_rate_limit ?? next.api_rate_limit;
  next.qr_enabled = payload.qrEnabled ?? payload.qr_enabled ?? next.qr_enabled;
  const paymentMethods = payload.payment_methods ?? payload.paymentMethods;
  const addressSettings = payload.address_settings ?? payload.addressSettings;
  const bankTransferDetails = payload.bank_transfer_details ?? payload.bankTransferDetails;
  const supportContacts = payload.support_contacts ?? payload.supportContacts;
  const mapApiKeys = payload.map_api_keys ?? payload.mapApiKeys;
  const currencySettings = payload.currency_settings ?? payload.currencySettings;
  if (paymentMethods) next.payment_methods = { ...current.payment_methods, ...paymentMethods };
  if (addressSettings) next.address_settings = { ...current.address_settings, ...addressSettings };
  if (bankTransferDetails) next.bank_transfer_details = { ...current.bank_transfer_details, ...bankTransferDetails };
  if (supportContacts) next.support_contacts = { ...current.support_contacts, ...supportContacts };
  if (mapApiKeys) next.map_api_keys = { ...current.map_api_keys, ...mapApiKeys };
  if (currencySettings) next.currency_settings = { ...current.currency_settings, ...currencySettings };

  await pool.query(
    `UPDATE platform_settings
     SET platform_name = $1, domain = $2, api_base_url = $3, api_rate_limit = $4, qr_enabled = $5,
         payment_methods = $6::jsonb, bank_transfer_details = $7::jsonb, support_contacts = $8::jsonb,
         map_api_keys = $9::jsonb, currency_settings = $10::jsonb, address_settings = $11::jsonb, updated_at = NOW()
     WHERE id = 1`,
    [
      next.platform_name,
      next.domain,
      next.api_base_url,
      next.api_rate_limit,
      Boolean(next.qr_enabled),
      JSON.stringify(next.payment_methods || {}),
      JSON.stringify(next.bank_transfer_details || {}),
      JSON.stringify(next.support_contacts || {}),
      JSON.stringify(next.map_api_keys || {}),
      JSON.stringify(next.currency_settings || {}),
      JSON.stringify(next.address_settings || {}),
    ]
  );
  return getSettings();
};

// ─── Developers, registration, login, account ────────────────────────────────

const registerDeveloper = async ({ companyName, website, email, password, planSlug = 'starter', billingCountry = 'NG' }) => {
  await ready();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedWebsite = String(website || '').trim();

  if (!companyName || !normalizedWebsite || !normalizedEmail || !password || !billingCountry || !planSlug) {
    throw httpError('Company name, website, email, password, country, and plan are required', 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw httpError('A valid email address is required', 400);
  }
  if (String(password).length < 8) {
    throw httpError('Password must be at least 8 characters long', 400);
  }

  const countryCode = String(billingCountry).toUpperCase().slice(0, 8);
  const billingCurrency = countryCode === 'NG' ? 'NGN' : 'USD';

  const client = await pool.connect();
  let developer;
  let keyResult;
  let plan;
  try {
    await client.query('BEGIN');
    const duplicate = await client.query('SELECT id FROM developers WHERE LOWER(email) = $1 LIMIT 1', [normalizedEmail]);
    if (duplicate.rows[0]) {
      throw httpError('Email already exists', 409);
    }
    const planRow = await fetchPlanBySlug(client, planSlug);
    if (!planRow || !planRow.is_active) {
      throw httpError('Selected plan is not available', 400);
    }
    plan = mapPlanRow(planRow);

    const devResult = await client.query(
      `INSERT INTO developers (company_name, website, email, password_hash, plan, status, billing_country, billing_currency, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'pending_payment', $6, $7, NOW()) RETURNING *`,
      [String(companyName).trim(), normalizedWebsite, normalizedEmail, hashPassword(password), plan.slug, countryCode, billingCurrency]
    );
    developer = devResult.rows[0];
    await syncPendingSubscription(client, developer, plan, { amount: 0, currency: billingCurrency });
    keyResult = await createKeyRecord(client, developer, { name: 'Default key', environment: 'live' });
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  const sanitized = await sanitizeDeveloper(pool, developer);
  return {
    ...sanitized,
    api_key: keyResult.plaintextKey,
    api_key_warning: 'Store this key now. It is shown only once.',
    key_id: keyResult.record.id,
  };
};

const authenticateDeveloper = async (email, password) => {
  await ready();
  const result = await pool.query('SELECT * FROM developers WHERE LOWER(email) = $1 LIMIT 1', [String(email || '').trim().toLowerCase()]);
  const developer = result.rows[0];
  if (!developer || !verifyPassword(password, developer.password_hash)) {
    return null;
  }
  if (needsPasswordRehash(developer.password_hash)) {
    const nextHash = hashPassword(password);
    await pool.query('UPDATE developers SET password_hash = $1, updated_at = NOW() WHERE id = $2', [nextHash, developer.id]);
    developer.password_hash = nextHash;
  }
  await pool.query('UPDATE developers SET last_login_at = NOW() WHERE id = $1', [developer.id]);
  return developer;
};

const createDeveloperSession = async (developerId) => {
  await ready();
  const token = createSessionToken('dev');
  await pool.query(
    "INSERT INTO developer_sessions (token_hash, developer_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '7 days')",
    [hashApiKey(token), developerId]
  );
  return token;
};

const revokeDeveloperSession = async (token) => {
  if (!token) {
    return false;
  }
  await ready();
  const result = await pool.query('DELETE FROM developer_sessions WHERE token_hash = $1', [hashApiKey(token)]);
  return result.rowCount > 0;
};

const revokeDeveloperSessions = async (developerId) => {
  await ready();
  await pool.query('DELETE FROM developer_sessions WHERE developer_id = $1', [Number(developerId)]);
};

const getDeveloperBySession = async (token) => {
  if (!token) {
    return null;
  }
  await ready();
  const result = await pool.query(
    `SELECT d.* FROM developer_sessions s
     JOIN developers d ON d.id = s.developer_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW() LIMIT 1`,
    [hashApiKey(token)]
  );
  return result.rows[0] ? sanitizeDeveloper(pool, result.rows[0]) : null;
};

const getDeveloperDashboard = async (developerId) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(developerId)])).rows[0];
  if (!developer) {
    return null;
  }
  const planRow = await fetchPlanBySlug(pool, developer.plan);
  const plan = planRow ? mapPlanRow(planRow) : null;
  const sanitized = await sanitizeDeveloper(pool, developer);
  const usage = await buildUsage(pool, developer.id, plan);
  const subscription = await fetchSubscription(pool, developer.id);
  const keysResult = await pool.query('SELECT * FROM developer_api_keys WHERE developer_id = $1 ORDER BY id DESC', [developer.id]);
  const paymentsResult = await pool.query('SELECT * FROM payments WHERE developer_id = $1 ORDER BY created_at DESC', [developer.id]);
  const enterpriseResult = await pool.query('SELECT * FROM enterprise_requests WHERE developer_id = $1 ORDER BY created_at DESC', [developer.id]);
  const settings = await getSettings();
  const logs = await fetchLogs(pool, developer.id, 30);

  const payments = [];
  for (const payment of paymentsResult.rows) {
    payments.push(await sanitizePayment(pool, payment));
  }
  const enterpriseRequests = [];
  for (const request of enterpriseResult.rows) {
    enterpriseRequests.push(await sanitizeEnterpriseRequest(pool, request));
  }

  return {
    developer: sanitized,
    plan: plan ? { ...plan, scopes: planScopes(plan) } : null,
    subscription: subscription ? {
      id: subscription.id,
      developer_id: subscription.developer_id,
      plan_slug: subscription.plan_slug,
      status: subscription.status,
      billing_cycle: subscription.billing_cycle,
      amount: Number(subscription.amount || 0),
      currency: subscription.currency,
      current_period_start: iso(subscription.current_period_start),
      current_period_end: iso(subscription.current_period_end),
      next_billing_date: iso(subscription.current_period_end),
    } : null,
    usage,
    analytics: summarizeLogs(logs, 30),
    api_keys: keysResult.rows.map(mapKeyRow),
    payments,
    enterprise_requests: enterpriseRequests,
    payment_settings: {
      payment_methods: { ...settings.payment_methods },
      bank_transfer_details: { ...settings.bank_transfer_details },
      currency_settings: { ...settings.currency_settings },
    },
    support_contacts: { ...settings.support_contacts },
    api_base_url: `${process.env.PUBLIC_APP_URL || 'https://ppoint.online'}/api/v1`,
    documentation: {
      resolve_endpoint: 'GET /api/v1/addresses/:ppooint_code',
      create_endpoint: 'POST /api/v1/addresses',
      bulk_endpoint: 'POST /api/v1/bulk/resolve',
      route_endpoint: 'POST /api/v1/route',
      logistics_endpoint: 'POST /api/v1/logistics/verify',
      usage_endpoint: 'GET /api/v1/usage',
      response_example: {
        ppooint_code: 'PPT-NG-LAG-IKD-X4D9T',
        latitude: 6.599475,
        longitude: 3.34889,
        place_type: 'Shop',
        building_name: 'Zenith Bank Ikorodu',
        city: 'Ikorodu',
        state: 'Lagos',
        confidence_score: 95,
        entrance_latitude: 6.59948,
        entrance_longitude: 3.3489,
      },
    },
  };
};

const getDeveloperUsage = async (developerId) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(developerId)])).rows[0];
  const planRow = developer ? await fetchPlanBySlug(pool, developer.plan) : null;
  return buildUsage(pool, Number(developerId), planRow ? mapPlanRow(planRow) : null);
};

const createDeveloperPasswordReset = async (email) => {
  await ready();
  const response = formatResetResponse('If this email belongs to a developer account, password reset instructions have been emailed.');
  const result = await pool.query('SELECT id, email FROM developers WHERE LOWER(email) = $1 LIMIT 1', [String(email || '').trim().toLowerCase()]);
  const developer = result.rows[0];
  if (!developer) {
    return response;
  }
  const token = createResetToken('devrst');
  const tokenHash = hashApiKey(token);
  await pool.query('DELETE FROM developer_password_reset_tokens WHERE expires_at < NOW() OR used_at IS NOT NULL');
  await pool.query('DELETE FROM developer_password_reset_tokens WHERE developer_id = $1 AND purpose = $2', [developer.id, RESET_TOKEN_PURPOSE]);
  await pool.query(
    `INSERT INTO developer_password_reset_tokens (developer_id, token_hash, purpose, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '30 minutes')`,
    [developer.id, tokenHash, RESET_TOKEN_PURPOSE]
  );

  try {
    await sendPasswordResetEmail({ to: developer.email, token, accountType: 'developer', expiresInMinutes: RESET_TOKEN_TTL_MINUTES });
  } catch (error) {
    await pool.query('DELETE FROM developer_password_reset_tokens WHERE token_hash = $1', [tokenHash]);
    console.error('Developer password reset email delivery failed:', error.message);
  }
  return response;
};

const resetDeveloperPassword = async (token, password) => {
  await ready();
  if (!password || String(password).length < 8) {
    throw httpError('Password must be at least 8 characters long', 400);
  }
  if (!token) {
    throw httpError('Reset token is invalid, expired, or already used', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, developer_id FROM developer_password_reset_tokens
       WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > NOW()
       FOR UPDATE`,
      [hashApiKey(token), RESET_TOKEN_PURPOSE]
    );
    const entry = result.rows[0];
    if (!entry) {
      throw httpError('Reset token is invalid, expired, or already used', 400);
    }

    await client.query('UPDATE developer_password_reset_tokens SET used_at = NOW() WHERE id = $1', [entry.id]);
    await client.query('DELETE FROM developer_password_reset_tokens WHERE developer_id = $1 AND id <> $2', [entry.developer_id, entry.id]);
    await client.query('UPDATE developers SET password_hash = $1, updated_at = NOW() WHERE id = $2', [hashPassword(password), entry.developer_id]);
    await client.query('DELETE FROM developer_sessions WHERE developer_id = $1', [entry.developer_id]);
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  return formatResetResponse('Developer password reset successful');
};

const updateDeveloperAccount = async (id, payload = {}) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(id)])).rows[0];
  if (!developer) {
    return null;
  }
  if (!payload.companyName || !payload.website || !payload.email) {
    throw httpError('Company name, website, and email are required', 400);
  }
  const normalizedEmail = String(payload.email).trim().toLowerCase();
  const duplicate = await pool.query('SELECT id FROM developers WHERE LOWER(email) = $1 AND id <> $2 LIMIT 1', [normalizedEmail, developer.id]);
  if (duplicate.rows[0]) {
    throw httpError('Email already exists', 409);
  }
  if (payload.password && String(payload.password).length < 8) {
    throw httpError('Password must be at least 8 characters long', 400);
  }

  const passwordHash = payload.password ? hashPassword(payload.password) : developer.password_hash;
  const updated = await pool.query(
    'UPDATE developers SET company_name = $1, website = $2, email = $3, password_hash = $4, updated_at = NOW() WHERE id = $5 RETURNING *',
    [String(payload.companyName).trim(), String(payload.website).trim(), normalizedEmail, passwordHash, developer.id]
  );
  if (payload.password) {
    await pool.query('DELETE FROM developer_sessions WHERE developer_id = $1', [developer.id]);
  }
  return sanitizeDeveloper(pool, updated.rows[0]);
};

const listDevelopers = async () => {
  await ready();
  const result = await pool.query('SELECT * FROM developers ORDER BY created_at DESC, id DESC');
  const list = [];
  for (const developer of result.rows) {
    list.push(await sanitizeDeveloper(pool, developer));
  }
  return list;
};

const setDeveloperStatus = async (id, status) => {
  await ready();
  const allowedStatuses = ['active', 'pending_payment', 'suspended', 'disabled'];
  if (!allowedStatuses.includes(status)) {
    throw httpError(`status must be one of: ${allowedStatuses.join(', ')}`, 400);
  }
  const updated = await pool.query('UPDATE developers SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *', [status, Number(id)]);
  if (!updated.rows[0]) {
    return null;
  }
  if (['suspended', 'disabled'].includes(status)) {
    await pool.query('DELETE FROM developer_sessions WHERE developer_id = $1', [Number(id)]);
  }
  return sanitizeDeveloper(pool, updated.rows[0]);
};

const updateDeveloperPlan = async (id, planSlug) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(id)])).rows[0];
  const planRow = await fetchPlanBySlug(pool, planSlug);
  if (!developer || !planRow || !planRow.is_active) {
    return null;
  }
  const plan = mapPlanRow(planRow);
  await pool.query('UPDATE developers SET plan = $1, updated_at = NOW() WHERE id = $2', [plan.slug, developer.id]);
  await applyPlanToKeys(pool, developer.id, plan);
  await pool.query(
    "UPDATE developer_subscriptions SET plan_slug = $1, updated_at = NOW() WHERE developer_id = $2 AND status IN ('active', 'pending')",
    [plan.slug, developer.id]
  );
  return sanitizeDeveloper(pool, { ...developer, plan: plan.slug, updated_at: new Date() });
};

const resetDeveloperUsage = async (id) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(id)])).rows[0];
  if (!developer) {
    return null;
  }
  const month = currentMonth();
  await pool.query(
    `INSERT INTO api_usage (developer_id, request_count, month, updated_at) VALUES ($1, 0, $2, NOW())
     ON CONFLICT (developer_id, month) DO UPDATE SET request_count = 0, updated_at = NOW()`,
    [developer.id, month]
  );
  return getDeveloperUsage(developer.id);
};

// ─── API keys ────────────────────────────────────────────────────────────────

const createDeveloperApiKey = async (developerId, payload = {}) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(developerId)])).rows[0];
  if (!developer) {
    throw httpError('Developer not found', 404);
  }
  const activeKeys = await fetchActiveKeys(pool, developer.id);
  if (activeKeys.length >= 10) {
    throw httpError('Maximum number of active API keys reached', 409);
  }
  const { record, plaintextKey } = await createKeyRecord(pool, developer, payload);
  return {
    ...mapKeyRow(record),
    api_key: plaintextKey,
    api_key_warning: 'Store this key now. It is shown only once.',
  };
};

const listDeveloperApiKeys = async (developerId) => {
  await ready();
  const result = await pool.query('SELECT * FROM developer_api_keys WHERE developer_id = $1 ORDER BY created_at DESC, id DESC', [Number(developerId)]);
  return result.rows.map(mapKeyRow);
};

const revokeDeveloperApiKey = async (developerId, keyId) => {
  await ready();
  const result = await pool.query(
    "UPDATE developer_api_keys SET status = 'revoked', revoked_at = NOW() WHERE id = $1 AND developer_id = $2 RETURNING *",
    [Number(keyId), Number(developerId)]
  );
  if (!result.rows[0]) {
    throw httpError('API key not found', 404);
  }
  const key = mapKeyRow(result.rows[0]);
  // Revoked keys can keep the same revoked_at value if already revoked.
  return key;
};

const rotateDeveloperApiKey = async (developerId, keyId) => {
  await ready();
  const keyRow = (await pool.query('SELECT * FROM developer_api_keys WHERE id = $1 AND developer_id = $2', [Number(keyId), Number(developerId)])).rows[0];
  if (!keyRow) {
    throw httpError('API key not found', 404);
  }
  if (keyRow.status !== 'active') {
    throw httpError('Revoked keys cannot be rotated. Create a new key instead.', 400);
  }
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(developerId)])).rows[0];

  const client = await pool.connect();
  let nextRecord;
  let plaintextKey;
  try {
    await client.query('BEGIN');
    await client.query("UPDATE developer_api_keys SET status = 'revoked', revoked_at = NOW() WHERE id = $1", [keyRow.id]);
    const created = await createKeyRecord(client, developer, {
      name: keyRow.name,
      environment: keyRow.environment,
      scopes: keyRow.scopes,
      followPlan: keyRow.follow_plan !== false,
    });
    nextRecord = created.record;
    plaintextKey = created.plaintextKey;
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  return {
    ...mapKeyRow(nextRecord),
    api_key: plaintextKey,
    api_key_warning: 'Store this key now. It is shown only once.',
    replaced_key_id: keyRow.id,
  };
};

const resetDeveloperApiKey = async (id) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(id)])).rows[0];
  if (!developer) {
    return null;
  }
  const activeKeys = await fetchActiveKeys(pool, developer.id);
  const primaryKey = activeKeys[0] || null;

  const client = await pool.connect();
  let nextRecord;
  let plaintextKey;
  try {
    await client.query('BEGIN');
    if (primaryKey) {
      await client.query("UPDATE developer_api_keys SET status = 'revoked', revoked_at = NOW() WHERE id = $1", [primaryKey.id]);
      await client.query("UPDATE developer_api_keys SET status = 'revoked', revoked_at = NOW() WHERE developer_id = $1 AND status = 'active'", [developer.id]);
    }
    const created = await createKeyRecord(client, developer, {
      name: primaryKey?.name || 'Default key',
      environment: primaryKey?.environment || 'live',
    });
    nextRecord = created.record;
    plaintextKey = created.plaintextKey;
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  const sanitized = await sanitizeDeveloper(pool, developer);
  return {
    ...sanitized,
    api_key: plaintextKey,
    key_id: nextRecord.id,
    api_key_warning: 'Store this key now. It is shown only once.',
  };
};

const regenerateDeveloperApiKey = async (developerId) => resetDeveloperApiKey(developerId);

const getDeveloperRecordByApiKey = async (apiKey) => {
  await ready();
  const result = await pool.query(
    `SELECT d.* FROM developer_api_keys k JOIN developers d ON d.id = k.developer_id
     WHERE k.key_hash = $1 AND k.status = 'active' LIMIT 1`,
    [hashApiKey(apiKey)]
  );
  return result.rows[0] || null;
};

// ─── API request authorization, rate limit, usage logging ────────────────────

const beginApiRequest = async ({ apiKey, scope, method, endpoint, ip }) => {
  await ready();
  const keyHash = hashApiKey(apiKey);
  const nowMs = Date.now();
  const month = currentMonth();
  const client = await pool.connect();
  let committed;

  try {
    await client.query('BEGIN');
    const keyResult = await client.query('SELECT * FROM developer_api_keys WHERE key_hash = $1 FOR UPDATE', [keyHash]);
    const keyRow = keyResult.rows[0];
    if (!keyRow || keyRow.status !== 'active') {
      throw httpError('Invalid or revoked API key', 401, 'invalid_api_key');
    }

    const developerResult = await client.query('SELECT * FROM developers WHERE id = $1 FOR UPDATE', [keyRow.developer_id]);
    const developer = developerResult.rows[0];
    if (!developer) {
      throw httpError('Invalid API key', 401, 'invalid_api_key');
    }
    if (developer.status !== 'active') {
      throw httpError('Developer account is not active. Complete the subscription payment first.', 403, 'account_inactive');
    }

    const planRow = await fetchPlanBySlug(client, developer.plan);
    const plan = planRow ? mapPlanRow(planRow) : null;
    if (!plan || !plan.is_active) {
      throw httpError('The current subscription plan is not available.', 403, 'plan_inactive');
    }

    const effectiveScopes = Array.isArray(keyRow.scopes) && keyRow.scopes.length ? keyRow.scopes : planScopes(plan);
    if (!hasScope(effectiveScopes, scope)) {
      throw httpError(`API key does not have the required scope: ${scope}`, 403, 'insufficient_scope');
    }

    const limitPerMinute = Number(plan.rate_limit_per_minute || 60);
    const rate = await consumeRateLimit({ key: `apikey:${keyRow.id}`, limit: limitPerMinute, windowMs: RATE_WINDOW_MS });
    if (!rate.allowed) {
      const error = httpError('Rate limit exceeded. Slow down and try again.', 429, 'rate_limit_exceeded');
      error.retryAfter = Math.max(1, rate.retryAfter || 1);
      error.rateLimit = { limit: rate.limit, remaining: 0, resetAt: new Date(rate.resetAt).toISOString() };
      throw error;
    }

    const usageResult = await client.query('SELECT * FROM api_usage WHERE developer_id = $1 AND month = $2 FOR UPDATE', [developer.id, month]);
    const used = Number(usageResult.rows[0]?.request_count || 0);
    if (plan.request_limit !== null && plan.request_limit !== undefined && used >= plan.request_limit) {
      throw httpError('Monthly API request limit exceeded for this plan.', 429, 'monthly_quota_exceeded');
    }

    await client.query(
      `INSERT INTO api_usage (developer_id, request_count, month, updated_at) VALUES ($1, 1, $2, NOW())
       ON CONFLICT (developer_id, month) DO UPDATE SET request_count = api_usage.request_count + 1, updated_at = NOW()`,
      [developer.id, month]
    );
    await client.query('UPDATE developer_api_keys SET last_used_at = NOW() WHERE id = $1', [keyRow.id]);

    const logResult = await client.query(
      `INSERT INTO api_request_logs (developer_id, api_key_id, key_prefix, method, endpoint, status_code, ip_address)
       VALUES ($1, $2, $3, $4, $5, 0, $6) RETURNING id`,
      [
        developer.id,
        keyRow.id,
        keyRow.key_prefix,
        String(method || 'GET').slice(0, 10).toUpperCase(),
        String(endpoint || '/').slice(0, 255),
        ip ? String(ip).slice(0, 64) : null,
      ]
    );

    await client.query('COMMIT');
    committed = {
      developer,
      keyRow,
      plan,
      logId: logResult.rows[0].id,
      rateLimit: {
        limit: rate.limit,
        remaining: rate.remaining,
        resetAt: new Date(rate.resetAt).toISOString(),
      },
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  const developer = await sanitizeDeveloper(pool, committed.developer);
  const usage = await buildUsage(pool, committed.developer.id, committed.plan);

  return {
    developer,
    key: mapKeyRow(committed.keyRow),
    plan: { ...committed.plan, scopes: planScopes(committed.plan) },
    usage,
    logId: committed.logId,
    rateLimit: committed.rateLimit,
  };
};

const finishApiRequest = async (logId, { statusCode, latencyMs } = {}) => {
  await ready();
  await pool.query(
    'UPDATE api_request_logs SET status_code = $1, latency_ms = $2 WHERE id = $3',
    [Number(statusCode || 500), latencyMs === undefined || latencyMs === null ? null : Math.max(0, Math.round(Number(latencyMs))), Number(logId)]
  );
  return true;
};

const consumeApiUsage = async (apiKey) => {
  const result = await beginApiRequest({ apiKey, scope: null, method: 'ANY', endpoint: '/api/legacy', ip: null });
  await finishApiRequest(result.logId, { statusCode: 200, latencyMs: 0 });
  return { developer: result.developer, usage: result.usage };
};

const getUsageAnalytics = async (developerId, { days = 30 } = {}) => {
  await ready();
  const logs = await fetchLogs(pool, developerId, days);
  return summarizeLogs(logs, days);
};

const getAdminUsageAnalytics = async ({ days = 30 } = {}) => {
  await ready();
  const logs = await fetchLogs(pool, null, days);
  return summarizeLogs(logs, days);
};

const listUsage = async () => {
  await ready();
  const result = await pool.query(
    `SELECT u.*, d.company_name AS developer_company, d.email AS developer_email,
            p.name AS plan_name, p.request_limit
     FROM api_usage u
     LEFT JOIN developers d ON d.id = u.developer_id
     LEFT JOIN subscription_plans p ON p.slug = d.plan
     ORDER BY u.request_count DESC`
  );
  return result.rows.map((row) => {
    const limit = row.request_limit === null || row.request_limit === undefined ? null : Number(row.request_limit);
    return {
      id: row.id,
      developer_id: row.developer_id,
      request_count: Number(row.request_count || 0),
      month: row.month,
      updated_at: iso(row.updated_at),
      developer_company: row.developer_company || null,
      developer_email: row.developer_email || null,
      plan_name: row.plan_name || null,
      request_limit: limit,
      abnormal_usage: Boolean(limit && Number(row.request_count || 0) >= limit * 0.8),
    };
  });
};

// ─── Payments and subscriptions ──────────────────────────────────────────────

const submitPaymentProof = async (developerId, { planSlug, paymentMethod, proofName, proofData, proofReference } = {}) => {
  await ready();
  if (!paymentMethod || !proofReference) {
    throw httpError('paymentMethod and proofReference are required', 400);
  }
  if (proofData && String(proofData).length > 350 * 1024) {
    throw httpError('Proof file is too large', 413);
  }

  const client = await pool.connect();
  let paymentRow;
  try {
    await client.query('BEGIN');
    const devResult = await client.query('SELECT * FROM developers WHERE id = $1 FOR UPDATE', [Number(developerId)]);
    const developer = devResult.rows[0];
    const planRow = await fetchPlanBySlug(client, planSlug || developer?.plan);
    if (!developer || !planRow || !planRow.is_active) {
      throw httpError('Developer or plan not found', 404);
    }
    const plan = mapPlanRow(planRow);
    const amount = developer.billing_currency === 'NGN' ? plan.price_ngn : plan.price_usd;

    const payResult = await client.query(
      `INSERT INTO payments (developer_id, plan_slug, payment_method, amount, currency, proof_name, proof_data, proof_reference, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending') RETURNING *`,
      [
        developer.id,
        plan.slug,
        String(paymentMethod).slice(0, 40),
        amount,
        developer.billing_currency,
        proofName ? String(proofName).slice(0, 255) : null,
        proofData || null,
        String(proofReference).slice(0, 255),
      ]
    );
    paymentRow = payResult.rows[0];
    await client.query("UPDATE developers SET status = 'pending_payment', updated_at = NOW() WHERE id = $1", [developer.id]);
    await syncPendingSubscription(client, developer, plan, paymentRow);
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  return sanitizePayment(pool, paymentRow);
};

const listPayments = async () => {
  await ready();
  const result = await pool.query('SELECT * FROM payments ORDER BY created_at DESC, id DESC');
  const list = [];
  for (const payment of result.rows) {
    list.push(await sanitizePayment(pool, payment));
  }
  return list;
};

const reviewPayment = async (paymentId, status, adminEmail = null) => {
  await ready();
  if (!['approved', 'rejected'].includes(status)) {
    throw httpError('status must be approved or rejected', 400);
  }

  const client = await pool.connect();
  let paymentRow;
  try {
    await client.query('BEGIN');
    const payResult = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [Number(paymentId)]);
    if (!payResult.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    paymentRow = payResult.rows[0];
    const updated = await client.query(
      'UPDATE payments SET status = $1, reviewed_at = NOW(), reviewed_by = $2 WHERE id = $3 RETURNING *',
      [status, adminEmail || null, paymentRow.id]
    );
    paymentRow = updated.rows[0];

    const devResult = await client.query('SELECT * FROM developers WHERE id = $1 FOR UPDATE', [paymentRow.developer_id]);
    const developer = devResult.rows[0];
    const planRow = await fetchPlanBySlug(client, paymentRow.plan_slug);
    const plan = planRow ? mapPlanRow(planRow) : null;

    if (developer) {
      if (status === 'approved' && plan) {
        await client.query("UPDATE developers SET status = 'active', plan = $1, updated_at = NOW() WHERE id = $2", [plan.slug, developer.id]);
        await applyPlanToKeys(client, developer.id, plan);
        const subscription = await fetchSubscription(client, developer.id);
        if (subscription) {
          await client.query(
            `UPDATE developer_subscriptions
             SET plan_slug = $1, status = 'active', amount = $2, currency = $3,
                 current_period_start = NOW(), current_period_end = NOW() + INTERVAL '1 month', updated_at = NOW()
             WHERE id = $4`,
            [plan.slug, Number(paymentRow.amount || 0), paymentRow.currency, subscription.id]
          );
        } else {
          await client.query(
            `INSERT INTO developer_subscriptions (developer_id, plan_slug, status, billing_cycle, amount, currency, current_period_start, current_period_end)
             VALUES ($1, $2, 'active', 'monthly', $3, $4, NOW(), NOW() + INTERVAL '1 month')`,
            [developer.id, plan.slug, Number(paymentRow.amount || 0), paymentRow.currency]
          );
        }
      }
      if (status === 'rejected') {
        const nextStatus = developer.status === 'active' && developer.plan === plan?.slug ? 'active' : 'pending_payment';
        await client.query('UPDATE developers SET status = $1, updated_at = NOW() WHERE id = $2', [nextStatus, developer.id]);
        await client.query(
          "UPDATE developer_subscriptions SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW() WHERE developer_id = $1 AND status = 'pending'",
          [developer.id]
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  return sanitizePayment(pool, paymentRow);
};

// ─── Enterprise requests ─────────────────────────────────────────────────────

const submitEnterpriseRequest = async (developerId, payload = {}) => {
  await ready();
  const developer = (await pool.query('SELECT * FROM developers WHERE id = $1', [Number(developerId)])).rows[0];
  if (!developer) {
    throw httpError('Developer not found', 404);
  }
  const expected = Number(payload.expectedMonthlyRequests ?? payload.expected_monthly_requests ?? 0);
  if (!Number.isFinite(expected) || expected < 0) {
    throw httpError('expectedMonthlyRequests must be a positive number', 400);
  }
  if (!payload.useCase && !payload.use_case) {
    throw httpError('useCase is required', 400);
  }

  const result = await pool.query(
    `INSERT INTO enterprise_requests (developer_id, company_name, contact_email, expected_monthly_requests, use_case, status)
     VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING *`,
    [developer.id, developer.company_name, developer.email, Math.round(expected), String(payload.useCase || payload.use_case).slice(0, 2000)]
  );
  return sanitizeEnterpriseRequest(pool, result.rows[0]);
};

const listEnterpriseRequests = async () => {
  await ready();
  const result = await pool.query('SELECT * FROM enterprise_requests ORDER BY created_at DESC, id DESC');
  const list = [];
  for (const request of result.rows) {
    list.push(await sanitizeEnterpriseRequest(pool, request));
  }
  return list;
};

const reviewEnterpriseRequest = async (requestId, { status, adminNotes, adminEmail } = {}) => {
  await ready();
  if (!['approved', 'rejected'].includes(status)) {
    throw httpError('status must be approved or rejected', 400);
  }

  const client = await pool.connect();
  let row;
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE enterprise_requests
       SET status = $1, admin_notes = COALESCE($2, admin_notes), reviewed_at = NOW(), reviewed_by = $3
       WHERE id = $4 RETURNING *`,
      [status, adminNotes ? String(adminNotes).slice(0, 2000) : null, adminEmail || null, Number(requestId)]
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    row = result.rows[0];

    if (status === 'approved') {
      const planResult = await client.query('SELECT * FROM subscription_plans WHERE slug = $1 LIMIT 1', ['enterprise']);
      if (planResult.rows[0]) {
        const plan = mapPlanRow(planResult.rows[0]);
        await client.query("UPDATE developers SET plan = 'enterprise', updated_at = NOW() WHERE id = $1", [row.developer_id]);
        await applyPlanToKeys(client, row.developer_id, plan);
        await client.query(
          "UPDATE developer_subscriptions SET plan_slug = 'enterprise', updated_at = NOW() WHERE developer_id = $1 AND status IN ('active', 'pending')",
          [row.developer_id]
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    client.release();
  }

  return sanitizeEnterpriseRequest(pool, row);
};

// ─── Overview ────────────────────────────────────────────────────────────────

const getOverview = async () => {
  await ready();
  const [addresses, developers, keys, enterprise, businesses, countries, pendingPayments, monthly] = await Promise.all([
    pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE moderation_status = 'reported')::int AS reported,
        COUNT(*) FILTER (WHERE moderation_status IN ('flagged', 'suspicious'))::int AS suspicious,
        COUNT(*) FILTER (WHERE confidence_score < 60)::int AS low_confidence,
        COUNT(*) FILTER (WHERE auto_generated_flag = true AND moderation_status IN ('unverified', 'pending_detection'))::int AS unverified_buildings
      FROM addresses
    `),
    pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'active')::int AS active,
        COUNT(*) FILTER (WHERE status = 'pending_payment')::int AS pending
      FROM developers
    `),
    pool.query("SELECT COUNT(*)::int AS total FROM developer_api_keys WHERE status = 'active'"),
    pool.query("SELECT COUNT(*)::int AS total FROM enterprise_requests WHERE status = 'pending'"),
    pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'approved')::int AS verified,
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
      FROM businesses
    `),
    pool.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_active = true)::int AS active FROM countries'),
    pool.query("SELECT COUNT(*)::int AS total FROM payments WHERE status = 'pending'"),
    pool.query('SELECT COALESCE(SUM(request_count), 0)::int AS total FROM api_usage WHERE month = $1', [currentMonth()]),
  ]);

  const addressStats = addresses.rows[0] || {};
  const devStats = developers.rows[0] || {};
  const businessStats = businesses.rows[0] || {};
  const countryStats = countries.rows[0] || {};

  return {
    total_addresses: addressStats.total || 0,
    total_developers: devStats.total || 0,
    active_developers: devStats.active || 0,
    pending_developers: devStats.pending || 0,
    active_api_keys: keys.rows[0]?.total || 0,
    pending_enterprise_requests: enterprise.rows[0]?.total || 0,
    total_businesses: businessStats.total || 0,
    total_countries: countryStats.total || 0,
    active_countries: countryStats.active || 0,
    verified_businesses: businessStats.verified || 0,
    pending_business_verification: businessStats.pending || 0,
    reported_addresses: addressStats.reported || 0,
    suspicious_activity: addressStats.suspicious || 0,
    low_confidence_addresses: addressStats.low_confidence || 0,
    unverified_buildings: addressStats.unverified_buildings || 0,
    pending_payments: pendingPayments.rows[0]?.total || 0,
    monthly_api_requests: monthly.rows[0]?.total || 0,
  };
};

export const platformRepository = {
  initializePlatformStorage,
  getPublicPlans,
  getPlans,
  updatePlan,
  createPlan,
  deletePlan,
  getSettings,
  getPublicPlatformConfig,
  updateSettings,
  authenticateAdmin,
  createAdminSession,
  revokeAdminSession,
  getAdminBySession,
  createPasswordResetToken,
  resetPassword,
  registerDeveloper,
  authenticateDeveloper,
  createDeveloperSession,
  revokeDeveloperSession,
  revokeDeveloperSessions,
  getDeveloperBySession,
  getDeveloperDashboard,
  getDeveloperUsage,
  createDeveloperPasswordReset,
  resetDeveloperPassword,
  submitPaymentProof,
  listPayments,
  reviewPayment,
  listDevelopers,
  setDeveloperStatus,
  resetDeveloperApiKey,
  updateDeveloperAccount,
  updateDeveloperPlan,
  resetDeveloperUsage,
  regenerateDeveloperApiKey,
  createDeveloperApiKey,
  listDeveloperApiKeys,
  revokeDeveloperApiKey,
  rotateDeveloperApiKey,
  getDeveloperRecordByApiKey,
  beginApiRequest,
  finishApiRequest,
  consumeApiUsage,
  getUsageAnalytics,
  getAdminUsageAnalytics,
  listUsage,
  submitEnterpriseRequest,
  listEnterpriseRequests,
  reviewEnterpriseRequest,
  getOverview,
};

export default platformRepository;
