import { inMemoryStore } from './inMemoryStore.js';
import {
  createApiKey,
  createResetToken,
  createSessionToken,
  getApiKeyEnvironment,
  hashApiKey,
  hashPassword,
  maskApiKey,
  needsPasswordRehash,
  verifyPassword,
} from '../utils/security.js';
import { sendPasswordResetEmail } from '../services/emailService.js';
import { consumeRateLimit } from '../services/rateLimitService.js';

const currentMonth = () => new Date().toISOString().slice(0, 7);
const now = () => new Date().toISOString();
const HOUR_MS = 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 12 * HOUR_MS;
const DEVELOPER_SESSION_TTL_MS = 7 * 24 * HOUR_MS;
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_USAGE_LOGS = 5000;
const ALL_SCOPES = ['addresses:read', 'addresses:write', 'routes:read', 'logistics:read', 'bulk:read', 'usage:read'];

const passwordResetTokens = [];
const adminSessions = new Map();
const developerSessions = new Map();
const developers = [];
const apiKeys = [];
const apiUsage = [];
const apiRequestLogs = [];
const payments = [];
const subscriptions = [];
const enterpriseRequests = [];
const developerPasswordResetTokens = [];

let nextDeveloperId = 1;
let nextUsageId = 1;
let nextApiKeyId = 1;
let nextRequestLogId = 1;
let nextPaymentId = 1;
let nextSubscriptionId = 1;
let nextEnterpriseRequestId = 1;

const rolePermissions = {
  'Super Admin': ['overview', 'addresses', 'moderation', 'businesses', 'agents', 'developers', 'usage', 'plans', 'payments', 'regions', 'registry', 'dispatch', 'settings'],
  'Admin': ['overview', 'addresses', 'moderation', 'businesses', 'agents', 'regions', 'registry', 'dispatch'],
  'Manager': ['overview', 'addresses', 'moderation', 'businesses', 'agents', 'regions', 'registry', 'dispatch'],
  'Field Officer': ['addresses', 'agents', 'regions', 'dispatch'],
};

export const DEFAULT_PLANS = [
  {
    id: 1,
    name: 'Starter Plan',
    slug: 'starter',
    description: 'For early stage apps that need verified address lookup and generation.',
    price_ngn: 30000,
    price_usd: 19,
    request_limit: 10000,
    rate_limit_per_minute: 60,
    scopes: ['addresses:read', 'routes:read', 'usage:read'],
    is_active: true,
  },
  {
    id: 2,
    name: 'Growth Plan',
    slug: 'growth',
    description: 'For scaling products across multiple cities and operational teams.',
    price_ngn: 150000,
    price_usd: 99,
    request_limit: 100000,
    rate_limit_per_minute: 300,
    scopes: ['addresses:read', 'addresses:write', 'routes:read', 'logistics:read', 'bulk:read', 'usage:read'],
    is_active: true,
  },
  {
    id: 3,
    name: 'Enterprise Plan',
    slug: 'enterprise',
    description: 'For national platforms, government rails, and deep logistics operations.',
    price_ngn: 750000,
    price_usd: 499,
    request_limit: null,
    rate_limit_per_minute: 3000,
    scopes: ['*'],
    is_active: true,
  },
  {
    id: 4,
    name: 'Logistics API Plan',
    slug: 'logistics',
    description: 'For delivery and routing systems that need bulk verification and navigation support.',
    price_ngn: 300000,
    price_usd: 200,
    request_limit: 250000,
    rate_limit_per_minute: 600,
    scopes: ['addresses:read', 'routes:read', 'logistics:read', 'bulk:read', 'usage:read'],
    is_active: true,
  },
];

const plans = DEFAULT_PLANS.map((plan) => ({ ...plan, scopes: [...plan.scopes] }));

export const DEFAULT_SETTINGS = {
  platform_name: 'PPOINT Africa',
  domain: 'ppoint.africa',
  api_base_url: 'https://api.ppoint.africa/api',
  api_rate_limit: 100,
  address_settings: {
    require_building_name: true,
    show_landmark: true,
    show_street_description: true,
    show_phone_number: true,
    enable_house_number: true,
    enable_district: true,
    quick_create_target_seconds: 5,
  },
  qr_enabled: true,
  payment_methods: {
    bank_transfer_ng: true,
    flutterwave: false,
    paystack: false,
  },
  bank_transfer_details: {
    bank_name: 'PPOINT Bank',
    account_name: 'PPOINT Africa Ltd',
    account_number: '0123456789',
  },
  support_contacts: {
    support_email: 'support@ppoinnt.africa',
    business_email: 'business@ppoinnt.africa',
    support_phone_number: '+234-800-PPOINNT',
    emergency_contact_number: '+234-800-EMERGENCY',
  },
  map_api_keys: {
    public_map_key: 'openstreetmap',
    routing_key: '',
  },
  currency_settings: {
    default_currency: 'USD',
    nigeria_currency: 'NGN',
    exchange_note: 'Admin editable pricing by currency',
  },
};

const settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));

const buildAdminUsers = () => {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '').trim();

  if (!email || !password) {
    return [];
  }

  return [{
    id: 1,
    email,
    full_name: String(process.env.ADMIN_FULL_NAME || 'Platform Owner').trim() || 'Platform Owner',
    role: String(process.env.ADMIN_ROLE || 'Super Admin').trim() || 'Super Admin',
    password_hash: hashPassword(password),
    created_at: now(),
  }];
};

const adminUsers = buildAdminUsers();

const createHttpError = (message, status, code) => {
  const error = new Error(message);
  error.status = status;
  if (code) {
    error.code = code;
  }
  return error;
};

const getPlanBySlug = (slug) => plans.find((plan) => plan.slug === slug && plan.is_active);
const getPlanById = (id) => plans.find((plan) => plan.id === Number(id));
const formatDeveloperCode = (developerId) => `DEV-${String(developerId).padStart(5, '0')}`;
const formatResetResponse = (message, extras = {}) => ({ status: 'success', success: true, message, ...extras });
const resolvePlanLimit = (plan) => plan?.request_limit ?? null;

const planScopes = (plan) => (Array.isArray(plan?.scopes) && plan.scopes.length ? plan.scopes : ['addresses:read', 'routes:read', 'usage:read']);
const hasScope = (scopes, scope) => {
  if (!scope) {
    return true;
  }
  return scopes.includes('*') || scopes.includes(scope);
};

const cleanExpiredDeveloperResetTokens = () => {
  const activeEntries = developerPasswordResetTokens.filter((item) => item.expires_at >= Date.now());
  developerPasswordResetTokens.length = 0;
  developerPasswordResetTokens.push(...activeEntries);
};

const cleanExpiredAdminResetTokens = () => {
  const activeEntries = passwordResetTokens.filter((item) => item.expires_at >= Date.now());
  passwordResetTokens.length = 0;
  passwordResetTokens.push(...activeEntries);
};

const getDeveloperUsageRow = (developerId, month = currentMonth()) => {
  let row = apiUsage.find((item) => item.developer_id === Number(developerId) && item.month === month);

  if (!row) {
    row = { id: nextUsageId++, developer_id: Number(developerId), request_count: 0, month, updated_at: now() };
    apiUsage.push(row);
  }

  return row;
};

const getActiveKeysForDeveloper = (developerId) => apiKeys.filter(
  (item) => item.developer_id === Number(developerId) && item.status === 'active'
);

const sanitizeApiKey = (key) => ({
  id: key.id,
  name: key.name,
  key_prefix: key.prefix,
  key_last4: key.last4,
  masked_key: `${key.prefix}...${key.last4}`,
  environment: key.environment,
  scopes: key.scopes ? [...key.scopes] : null,
  status: key.status,
  created_at: key.created_at,
  last_used_at: key.last_used_at,
  revoked_at: key.revoked_at,
});

const sanitizeDeveloper = (developer) => {
  if (!developer) {
    return null;
  }

  const plan = plans.find((item) => item.slug === developer.plan_slug) || null;
  const usage = getDeveloperUsageRow(developer.id);
  const keys = getActiveKeysForDeveloper(developer.id);
  const primaryKey = keys[0] || null;
  const subscription = subscriptions.find((item) => item.developer_id === developer.id && ['active', 'pending'].includes(item.status)) || null;

  return {
    id: developer.id,
    developer_id: formatDeveloperCode(developer.id),
    company_name: developer.company_name,
    website: developer.website,
    email: developer.email,
    plan_slug: developer.plan_slug,
    plan_name: plan?.name || developer.plan_slug,
    request_limit: resolvePlanLimit(plan),
    rate_limit_per_minute: plan?.rate_limit_per_minute || 60,
    scopes: planScopes(plan),
    status: developer.status,
    billing_country: developer.billing_country,
    billing_currency: developer.billing_currency,
    api_key_masked: primaryKey ? `${primaryKey.prefix}...${primaryKey.last4}` : null,
    api_key: primaryKey ? maskApiKey(`${primaryKey.prefix}0000${primaryKey.last4}`) : null,
    active_api_key_count: keys.length,
    request_count: usage.request_count,
    remaining_requests: resolvePlanLimit(plan) === null ? 'Unlimited' : Math.max((plan?.request_limit || 0) - usage.request_count, 0),
    month: usage.month,
    created_at: developer.created_at,
    updated_at: developer.updated_at || developer.created_at,
    subscription_active: developer.status === 'active',
    subscription: subscription ? {
      plan_slug: subscription.plan_slug,
      status: subscription.status,
      billing_cycle: subscription.billing_cycle,
      amount: Number(subscription.amount || 0),
      currency: subscription.currency,
      current_period_start: subscription.current_period_start,
      current_period_end: subscription.current_period_end,
      next_billing_date: subscription.current_period_end,
    } : null,
  };
};

const sanitizePayment = (payment) => {
  const developer = developers.find((item) => item.id === payment.developer_id);
  const plan = plans.find((item) => item.slug === payment.plan_slug);

  return {
    ...payment,
    developer_company: developer?.company_name || null,
    developer_email: developer?.email || null,
    plan_name: plan?.name || payment.plan_slug,
  };
};

const sanitizeEnterpriseRequest = (request) => {
  const developer = developers.find((item) => item.id === request.developer_id);
  return {
    ...request,
    developer_company: developer?.company_name || null,
    developer_email: developer?.email || null,
    plan_slug: developer?.plan_slug || null,
    developer_status: developer?.status || null,
  };
};

const addMonths = (date, months) => {
  const next = new Date(date.getTime());
  next.setMonth(next.getMonth() + months);
  return next;
};

const syncDeveloperSubscription = (developer, plan, payment = null) => {
  const existing = subscriptions.find((item) => item.developer_id === developer.id && ['active', 'pending'].includes(item.status));
  const start = new Date();
  const periodEnd = addMonths(start, 1);
  const amount = developer.billing_currency === 'NGN' ? plan.price_ngn : plan.price_usd;

  if (existing) {
    Object.assign(existing, {
      plan_slug: plan.slug,
      status: payment ? 'pending' : 'active',
      amount: Number(payment?.amount ?? amount ?? 0),
      currency: payment?.currency || developer.billing_currency,
      current_period_start: payment ? existing.current_period_start : start.toISOString(),
      current_period_end: payment ? existing.current_period_end : periodEnd.toISOString(),
      updated_at: now(),
    });
    return existing;
  }

  const subscription = {
    id: nextSubscriptionId++,
    developer_id: developer.id,
    plan_slug: plan.slug,
    status: payment ? 'pending' : 'active',
    billing_cycle: 'monthly',
    amount: Number(payment?.amount ?? amount ?? 0),
    currency: payment?.currency || developer.billing_currency,
    current_period_start: start.toISOString(),
    current_period_end: payment ? null : periodEnd.toISOString(),
    cancelled_at: null,
    created_at: now(),
    updated_at: now(),
  };
  subscriptions.push(subscription);
  return subscription;
};

const applyPlanToKeys = (developerId, plan) => {
  const scopes = planScopes(plan);
  apiKeys
    .filter((item) => item.developer_id === Number(developerId) && item.status === 'active' && item.follow_plan !== false)
    .forEach((key) => {
      key.scopes = [...scopes];
    });
};

const createKeyRecord = (developer, { name = 'Default key', environment = 'live', scopes = null, followPlan = true } = {}) => {
  const normalizedEnvironment = environment === 'test' ? 'test' : 'live';
  const plaintextKey = createApiKey(normalizedEnvironment);
  const plan = plans.find((item) => item.slug === developer.plan_slug);
  const allowedScopes = planScopes(plan);
  let resolvedScopes = null;

  if (Array.isArray(scopes) && scopes.length) {
    const invalid = scopes.filter((scope) => !hasScope(allowedScopes, scope));
    if (invalid.length) {
      throw createHttpError(`Scope not allowed on the current plan: ${invalid.join(', ')}`, 400, 'invalid_scope');
    }
    resolvedScopes = [...new Set(scopes)];
  } else if (followPlan) {
    resolvedScopes = [...allowedScopes];
  }

  const record = {
    id: nextApiKeyId++,
    developer_id: developer.id,
    name: String(name || 'Default key').slice(0, 120),
    prefix: plaintextKey.slice(0, 12),
    last4: plaintextKey.slice(-4),
    key_hash: hashApiKey(plaintextKey),
    environment: normalizedEnvironment,
    scopes: resolvedScopes,
    follow_plan: followPlan,
    status: 'active',
    created_at: now(),
    last_used_at: null,
    revoked_at: null,
  };

  apiKeys.push(record);
  return { record, plaintextKey };
};

const recordRequestLog = (entry) => {
  const log = {
    id: nextRequestLogId++,
    developer_id: entry.developer_id || null,
    api_key_id: entry.api_key_id || null,
    key_prefix: entry.key_prefix || null,
    method: String(entry.method || 'GET').slice(0, 10).toUpperCase(),
    endpoint: String(entry.endpoint || '/').slice(0, 255),
    status_code: Number(entry.status_code || 0),
    latency_ms: entry.latency_ms === undefined || entry.latency_ms === null ? null : Math.max(0, Math.round(Number(entry.latency_ms))),
    ip_address: entry.ip_address ? String(entry.ip_address).slice(0, 64) : null,
    created_at: now(),
  };

  apiRequestLogs.push(log);
  if (apiRequestLogs.length > MAX_USAGE_LOGS) {
    apiRequestLogs.splice(0, apiRequestLogs.length - MAX_USAGE_LOGS);
  }
  return log;
};

const findApiKeyRecord = (apiKey) => {
  const keyHash = hashApiKey(apiKey);
  return apiKeys.find((item) => item.key_hash === keyHash) || null;
};

const getUsageAnalytics = (developerId, { days = 30 } = {}) => {
  const safeDays = Math.min(Math.max(Number(days) || 30, 1), 90);
  const since = Date.now() - safeDays * 24 * HOUR_MS;
  const logs = apiRequestLogs.filter((log) => (
    (developerId === null || log.developer_id === Number(developerId))
    && new Date(log.created_at).getTime() >= since
  ));
  const total = logs.length;
  const failed = logs.filter((log) => log.status_code >= 400).length;
  const latencies = logs.map((log) => log.latency_ms).filter((value) => Number.isFinite(value));
  const endpointMap = new Map();
  const errorMap = new Map();
  const dailyMap = new Map();

  logs.forEach((log) => {
    const endpointEntry = endpointMap.get(log.endpoint) || { path: log.endpoint, requests: 0, errors: 0 };
    endpointEntry.requests += 1;
    if (log.status_code >= 400) endpointEntry.errors += 1;
    endpointMap.set(log.endpoint, endpointEntry);

    if (log.status_code >= 400) {
      const errorEntry = errorMap.get(log.status_code) || { code: log.status_code, count: 0 };
      errorEntry.count += 1;
      errorMap.set(log.status_code, errorEntry);
    }

    const day = log.created_at.slice(0, 10);
    const dayEntry = dailyMap.get(day) || { date: day, requests: 0, errors: 0 };
    dayEntry.requests += 1;
    if (log.status_code >= 400) dayEntry.errors += 1;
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
    recent_logs: [...logs].sort((left, right) => right.id - left.id).slice(0, 25),
  };
};

const ensureAdmin = () => {
  if (!adminUsers.some((item) => item.email.toLowerCase() === String(process.env.ADMIN_EMAIL || '').trim().toLowerCase()) && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    adminUsers.unshift(...buildAdminUsers());
  }
  return adminUsers[0] || null;
};

export const platformStore = {
  ensureDefaultAdmin() {
    return ensureAdmin();
  },

  getPublicPlans() {
    return plans
      .filter((plan) => plan.is_active)
      .map((plan) => ({
        id: plan.id,
        name: plan.name,
        slug: plan.slug,
        description: plan.description,
        price_ngn: Number(plan.price_ngn),
        price_usd: Number(plan.price_usd),
        limit: plan.request_limit,
        request_limit: plan.request_limit,
        rate_limit_per_minute: plan.rate_limit_per_minute,
        scopes: planScopes(plan),
      }));
  },

  getPlans() {
    return plans.map((plan) => ({ ...plan, scopes: planScopes(plan) }));
  },

  updatePlan(id, payload) {
    const plan = getPlanById(id);
    if (!plan) {
      return null;
    }

    const nextRateLimit = payload.rateLimitPerMinute ?? payload.rate_limit_per_minute;
    const nextScopes = Array.isArray(payload.scopes) ? payload.scopes : undefined;

    Object.assign(plan, {
      name: payload.name ?? plan.name,
      description: payload.description ?? plan.description,
      price_ngn: payload.priceNgn ?? payload.price_ngn ?? plan.price_ngn,
      price_usd: payload.priceUsd ?? payload.price_usd ?? plan.price_usd,
      request_limit: payload.requestLimit ?? payload.request_limit ?? plan.request_limit,
      rate_limit_per_minute: nextRateLimit === undefined ? plan.rate_limit_per_minute : Number(nextRateLimit),
      scopes: nextScopes ? [...new Set(nextScopes.filter((scope) => ALL_SCOPES.includes(scope) || scope === '*'))] : plan.scopes,
      is_active: payload.isActive ?? payload.is_active ?? plan.is_active,
    });

    developers
      .filter((developer) => developer.plan_slug === plan.slug)
      .forEach((developer) => applyPlanToKeys(developer.id, plan));

    return { ...plan, scopes: planScopes(plan) };
  },

  createPlan(payload) {
    const slug = String(payload.slug || '').trim().toLowerCase();
    if (!payload.name || !slug) {
      throw createHttpError('Plan name and slug are required', 400);
    }
    if (!/^[a-z0-9-]+$/.test(slug)) {
      throw createHttpError('Plan slug can only contain lowercase letters, numbers, and hyphens', 400);
    }
    if (plans.some((plan) => plan.slug === slug)) {
      throw createHttpError('A plan with this slug already exists', 409);
    }

    const requestedScopes = Array.isArray(payload.scopes) ? payload.scopes : ['addresses:read', 'routes:read', 'usage:read'];
    const scopes = [...new Set(requestedScopes.filter((scope) => ALL_SCOPES.includes(scope) || scope === '*'))];
    if (!scopes.length) {
      throw createHttpError('At least one valid scope is required', 400);
    }

    const nextPlanId = Math.max(...plans.map((plan) => plan.id), 0) + 1;
    const plan = {
      id: nextPlanId,
      name: String(payload.name).trim(),
      slug,
      description: payload.description || '',
      price_ngn: Number(payload.price_ngn ?? payload.priceNgn ?? 0),
      price_usd: Number(payload.price_usd ?? payload.priceUsd ?? 0),
      request_limit: payload.request_limit ?? payload.requestLimit ?? 0,
      rate_limit_per_minute: Number(payload.rate_limit_per_minute ?? payload.rateLimitPerMinute ?? 60),
      scopes,
      is_active: payload.is_active ?? payload.isActive ?? true,
    };

    plans.push(plan);
    return { ...plan, scopes: [...plan.scopes] };
  },

  deletePlan(id) {
    const plan = getPlanById(id);
    if (!plan) {
      return null;
    }

    plan.is_active = false;
    return { ...plan };
  },

  getSettings() {
    return JSON.parse(JSON.stringify(settings));
  },

  getPublicPlatformConfig() {
    return {
      platform_name: settings.platform_name,
      domain: settings.domain,
      api_base_url: settings.api_base_url,
      address_settings: { ...settings.address_settings },
      qr_enabled: settings.qr_enabled,
      support_contacts: { ...settings.support_contacts },
    };
  },

  updateSettings(payload) {
    Object.assign(settings, {
      platform_name: payload.platformName ?? payload.platform_name ?? settings.platform_name,
      domain: payload.domain ?? settings.domain,
      api_base_url: payload.apiBaseUrl ?? payload.api_base_url ?? settings.api_base_url,
      api_rate_limit: payload.apiRateLimit ?? payload.api_rate_limit ?? settings.api_rate_limit,
      qr_enabled: payload.qrEnabled ?? payload.qr_enabled ?? settings.qr_enabled,
    });

    if (payload.payment_methods) {
      settings.payment_methods = { ...settings.payment_methods, ...payload.payment_methods };
    }
    if (payload.address_settings) {
      settings.address_settings = { ...settings.address_settings, ...payload.address_settings };
    }
    if (payload.bank_transfer_details) {
      settings.bank_transfer_details = { ...settings.bank_transfer_details, ...payload.bank_transfer_details };
    }
    if (payload.support_contacts) {
      settings.support_contacts = { ...settings.support_contacts, ...payload.support_contacts };
    }
    if (payload.map_api_keys) {
      settings.map_api_keys = { ...settings.map_api_keys, ...payload.map_api_keys };
    }
    if (payload.currency_settings) {
      settings.currency_settings = { ...settings.currency_settings, ...payload.currency_settings };
    }

    return this.getSettings();
  },

  authenticateAdmin(email, password) {
    ensureAdmin();
    const admin = adminUsers.find((item) => item.email.toLowerCase() === String(email || '').trim().toLowerCase());

    if (!admin || !verifyPassword(password, admin.password_hash)) {
      return null;
    }

    if (needsPasswordRehash(admin.password_hash)) {
      admin.password_hash = hashPassword(password);
    }

    return admin;
  },

  createAdminSession(adminId) {
    const token = createSessionToken('adm');
    adminSessions.set(token, {
      admin_id: adminId,
      created_at: now(),
      expires_at: Date.now() + ADMIN_SESSION_TTL_MS,
    });
    return token;
  },

  revokeAdminSession(token) {
    return adminSessions.delete(token);
  },

  getAdminBySession(token) {
    if (!token) {
      return null;
    }
    const session = adminSessions.get(token);
    if (!session) {
      return null;
    }
    if (session.expires_at <= Date.now()) {
      adminSessions.delete(token);
      return null;
    }

    const admin = adminUsers.find((item) => item.id === session.admin_id);
    return admin ? {
      id: admin.id,
      email: admin.email,
      full_name: admin.full_name,
      role: admin.role,
      permissions: rolePermissions[admin.role] || [],
      created_at: admin.created_at,
    } : null;
  },

  async createPasswordResetToken(email) {
    cleanExpiredAdminResetTokens();
    const admin = adminUsers.find((item) => item.email.toLowerCase() === String(email || '').trim().toLowerCase());
    const response = { success: true, message: 'If this email belongs to an admin account, password reset instructions have been emailed.', expires_in_minutes: 30 };

    if (!admin) {
      return response;
    }

    const token = createResetToken('admrst');
    const tokenHash = hashApiKey(token);
    for (let index = passwordResetTokens.length - 1; index >= 0; index -= 1) {
      const entry = passwordResetTokens[index];
      if (entry.admin_id === admin.id || entry.expires_at < Date.now() || entry.used_at) {
        passwordResetTokens.splice(index, 1);
      }
    }
    passwordResetTokens.push({
      token_hash: tokenHash,
      admin_id: admin.id,
      purpose: 'password_reset',
      expires_at: Date.now() + RESET_TOKEN_TTL_MS,
      used_at: null,
      created_at: now(),
    });

    try {
      await sendPasswordResetEmail({ to: admin.email, token, accountType: 'admin', expiresInMinutes: 30 });
    } catch (error) {
      const index = passwordResetTokens.findIndex((item) => item.token_hash === tokenHash);
      if (index !== -1) passwordResetTokens.splice(index, 1);
      console.error('Admin password reset email delivery failed:', error.message);
    }
    return response;
  },

  async resetPassword(token, newPassword) {
    cleanExpiredAdminResetTokens();
    if (!newPassword || String(newPassword).length < 8) {
      throw createHttpError('New password must be at least 8 characters long', 400);
    }
    const tokenHash = hashApiKey(token);
    const entry = passwordResetTokens.find((item) => item.token_hash === tokenHash && item.purpose === 'password_reset' && !item.used_at && item.expires_at > Date.now());
    if (!entry) {
      throw createHttpError('Reset token is invalid, expired, or already used', 400);
    }

    const admin = adminUsers.find((item) => item.id === entry.admin_id);
    if (!admin) {
      throw createHttpError('Admin account no longer exists', 404);
    }

    entry.used_at = now();
    for (let index = passwordResetTokens.length - 1; index >= 0; index -= 1) {
      if (passwordResetTokens[index].admin_id === admin.id && passwordResetTokens[index] !== entry) {
        passwordResetTokens.splice(index, 1);
      }
    }
    admin.password_hash = hashPassword(newPassword);
    for (const [sessionToken, session] of adminSessions.entries()) {
      if (session.admin_id === admin.id) {
        adminSessions.delete(sessionToken);
      }
    }

    return { success: true, message: 'Password reset successful' };
  },

  registerDeveloper({ companyName, website, email, password, planSlug = 'starter', billingCountry = 'NG' }) {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const normalizedWebsite = String(website || '').trim();

    if (!companyName || !normalizedWebsite || !normalizedEmail || !password || !billingCountry || !planSlug) {
      throw createHttpError('Company name, website, email, password, country, and plan are required', 400);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      throw createHttpError('A valid email address is required', 400);
    }
    if (String(password).length < 8) {
      throw createHttpError('Password must be at least 8 characters long', 400);
    }
    if (developers.some((item) => item.email.toLowerCase() === normalizedEmail)) {
      throw createHttpError('Email already exists', 409);
    }

    const plan = getPlanBySlug(planSlug);
    if (!plan) {
      throw createHttpError('Selected plan is not available', 400);
    }

    const countryCode = String(billingCountry).toUpperCase().slice(0, 8);
    const billingCurrency = countryCode === 'NG' ? 'NGN' : 'USD';
    const developer = {
      id: nextDeveloperId++,
      company_name: String(companyName).trim(),
      website: normalizedWebsite,
      email: normalizedEmail,
      password_hash: hashPassword(password),
      plan_slug: plan.slug,
      status: 'pending_payment',
      billing_country: countryCode,
      billing_currency: billingCurrency,
      created_at: now(),
      updated_at: now(),
    };

    developers.push(developer);
    getDeveloperUsageRow(developer.id);
    syncDeveloperSubscription(developer, plan, { amount: 0, currency: billingCurrency });
    const { record, plaintextKey } = createKeyRecord(developer, { name: 'Default key', environment: 'live' });

    return {
      ...sanitizeDeveloper(developer),
      api_key: plaintextKey,
      api_key_warning: 'Store this key now. It is shown only once.',
      key_id: record.id,
    };
  },

  authenticateDeveloper(email, password) {
    const developer = developers.find((item) => item.email.toLowerCase() === String(email || '').trim().toLowerCase());
    if (!developer || !verifyPassword(password, developer.password_hash)) {
      return null;
    }

    if (needsPasswordRehash(developer.password_hash)) {
      developer.password_hash = hashPassword(password);
    }
    developer.updated_at = now();

    return developer;
  },

  createDeveloperSession(developerId) {
    const token = createSessionToken('dev');
    developerSessions.set(token, {
      developer_id: developerId,
      created_at: now(),
      expires_at: Date.now() + DEVELOPER_SESSION_TTL_MS,
    });
    return token;
  },

  revokeDeveloperSession(token) {
    return developerSessions.delete(token);
  },

  revokeDeveloperSessions(developerId) {
    for (const [token, session] of developerSessions.entries()) {
      if (session.developer_id === Number(developerId)) {
        developerSessions.delete(token);
      }
    }
  },

  getDeveloperBySession(token) {
    if (!token) {
      return null;
    }
    const session = developerSessions.get(token);
    if (!session) {
      return null;
    }
    if (session.expires_at <= Date.now()) {
      developerSessions.delete(token);
      return null;
    }

    const developer = developers.find((item) => item.id === session.developer_id);
    return sanitizeDeveloper(developer);
  },

  getDeveloperRecordByApiKey(apiKey) {
    const record = findApiKeyRecord(apiKey);
    if (!record || record.status !== 'active') {
      return null;
    }
    return developers.find((item) => item.id === record.developer_id) || null;
  },

  getDeveloperDashboard(developerId) {
    const developer = developers.find((item) => item.id === Number(developerId));
    if (!developer) {
      return null;
    }

    const plan = plans.find((item) => item.slug === developer.plan_slug) || null;
    const usage = this.getDeveloperUsage(developer.id);
    const subscription = subscriptions.find((item) => item.developer_id === developer.id && ['active', 'pending'].includes(item.status)) || null;

    return {
      developer: sanitizeDeveloper(developer),
      plan: plan ? { ...plan, scopes: planScopes(plan) } : null,
      subscription: subscription ? { ...subscription } : null,
      usage,
      analytics: getUsageAnalytics(developer.id),
      api_keys: apiKeys.filter((item) => item.developer_id === developer.id).map(sanitizeApiKey),
      payments: payments.filter((payment) => payment.developer_id === developer.id).map(sanitizePayment).sort((left, right) => right.created_at.localeCompare(left.created_at)),
      enterprise_requests: enterpriseRequests.filter((item) => item.developer_id === developer.id).map(sanitizeEnterpriseRequest),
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
  },

  getDeveloperUsage(developerId) {
    const usage = getDeveloperUsageRow(Number(developerId));
    const developer = developers.find((item) => item.id === Number(developerId));
    const plan = plans.find((item) => item.slug === developer?.plan_slug);
    const limit = resolvePlanLimit(plan);

    return {
      ...usage,
      request_limit: limit,
      rate_limit_per_minute: plan?.rate_limit_per_minute || 60,
      remaining_requests: limit === null ? 'Unlimited' : Math.max(limit - usage.request_count, 0),
      usage_percent: limit ? Math.min(100, Math.round((usage.request_count / limit) * 100)) : 0,
    };
  },

  async createDeveloperPasswordReset(email) {
    cleanExpiredDeveloperResetTokens();
    const developer = developers.find((item) => item.email.toLowerCase() === String(email || '').trim().toLowerCase());
    const response = formatResetResponse('If this email belongs to a developer account, password reset instructions have been emailed.');

    if (!developer) {
      return response;
    }

    const token = createResetToken('devrst');
    const tokenHash = hashApiKey(token);
    for (let index = developerPasswordResetTokens.length - 1; index >= 0; index -= 1) {
      const entry = developerPasswordResetTokens[index];
      if (entry.developer_id === developer.id || entry.expires_at < Date.now() || entry.used_at) {
        developerPasswordResetTokens.splice(index, 1);
      }
    }
    developerPasswordResetTokens.push({
      token_hash: tokenHash,
      developer_id: developer.id,
      purpose: 'password_reset',
      expires_at: Date.now() + RESET_TOKEN_TTL_MS,
      used_at: null,
      created_at: now(),
    });

    try {
      await sendPasswordResetEmail({ to: developer.email, token, accountType: 'developer', expiresInMinutes: 30 });
    } catch (error) {
      const index = developerPasswordResetTokens.findIndex((item) => item.token_hash === tokenHash);
      if (index !== -1) developerPasswordResetTokens.splice(index, 1);
      console.error('Developer password reset email delivery failed:', error.message);
    }
    return response;
  },

  async resetDeveloperPassword(token, password) {
    cleanExpiredDeveloperResetTokens();
    if (!password || String(password).length < 8) {
      throw createHttpError('Password must be at least 8 characters long', 400);
    }
    const tokenHash = hashApiKey(token);
    const resetEntry = developerPasswordResetTokens.find((item) => item.token_hash === tokenHash && item.purpose === 'password_reset' && !item.used_at && item.expires_at > Date.now());
    if (!resetEntry) {
      throw createHttpError('Reset token is invalid, expired, or already used', 400);
    }

    const developer = developers.find((item) => item.id === resetEntry.developer_id);
    if (!developer) {
      throw createHttpError('Developer not found', 404);
    }

    resetEntry.used_at = now();
    for (let index = developerPasswordResetTokens.length - 1; index >= 0; index -= 1) {
      if (developerPasswordResetTokens[index].developer_id === developer.id && developerPasswordResetTokens[index] !== resetEntry) {
        developerPasswordResetTokens.splice(index, 1);
      }
    }
    developer.password_hash = hashPassword(password);
    developer.updated_at = now();
    this.revokeDeveloperSessions(developer.id);

    return formatResetResponse('Developer password reset successful');
  },

  submitPaymentProof(developerId, { planSlug, paymentMethod, proofName, proofData, proofReference }) {
    const developer = developers.find((item) => item.id === Number(developerId));
    const plan = getPlanBySlug(planSlug || developer?.plan_slug);
    if (!developer || !plan) {
      throw createHttpError('Developer or plan not found', 404);
    }
    if (!paymentMethod || !proofReference) {
      throw createHttpError('paymentMethod and proofReference are required', 400);
    }
    if (proofData && String(proofData).length > 350 * 1024) {
      throw createHttpError('Proof file is too large', 413);
    }

    const amount = developer.billing_currency === 'NGN' ? plan.price_ngn : plan.price_usd;
    const payment = {
      id: nextPaymentId++,
      developer_id: developer.id,
      plan_slug: plan.slug,
      payment_method: String(paymentMethod).slice(0, 40),
      amount,
      currency: developer.billing_currency,
      proof_name: proofName ? String(proofName).slice(0, 255) : null,
      proof_data: proofData || null,
      proof_reference: String(proofReference).slice(0, 255),
      status: 'pending',
      created_at: now(),
      reviewed_at: null,
    };

    payments.push(payment);
    developer.status = 'pending_payment';
    developer.updated_at = now();
    syncDeveloperSubscription(developer, plan, payment);
    return sanitizePayment(payment);
  },

  listPayments() {
    return payments.map(sanitizePayment).sort((left, right) => right.created_at.localeCompare(left.created_at));
  },

  reviewPayment(paymentId, status, adminEmail = null) {
    if (!['approved', 'rejected'].includes(status)) {
      throw createHttpError('status must be approved or rejected', 400);
    }
    const payment = payments.find((item) => item.id === Number(paymentId));
    if (!payment) {
      return null;
    }

    payment.status = status;
    payment.reviewed_at = now();
    payment.reviewed_by = adminEmail || payment.reviewed_by || null;

    const developer = developers.find((item) => item.id === payment.developer_id);
    const plan = plans.find((item) => item.slug === payment.plan_slug);
    if (developer) {
      developer.updated_at = now();
      if (status === 'approved' && plan) {
        developer.status = 'active';
        developer.plan_slug = plan.slug;
        applyPlanToKeys(developer.id, plan);
        const subscription = subscriptions.find((item) => item.developer_id === developer.id && ['active', 'pending'].includes(item.status));
        const start = new Date();
        if (subscription) {
          Object.assign(subscription, {
            plan_slug: plan.slug,
            status: 'active',
            amount: Number(payment.amount || 0),
            currency: payment.currency,
            current_period_start: start.toISOString(),
            current_period_end: addMonths(start, 1).toISOString(),
            updated_at: now(),
          });
        } else {
          syncDeveloperSubscription(developer, plan);
        }
      }
      if (status === 'rejected') {
        developer.status = developer.status === 'active' && developer.plan_slug === plan?.slug ? 'active' : 'pending_payment';
        const subscription = subscriptions.find((item) => item.developer_id === developer.id && item.status === 'pending');
        if (subscription) {
          subscription.status = 'cancelled';
          subscription.cancelled_at = now();
          subscription.updated_at = now();
        }
      }
    }

    return sanitizePayment(payment);
  },

  listDevelopers() {
    return developers.map(sanitizeDeveloper).sort((left, right) => right.created_at.localeCompare(left.created_at));
  },

  setDeveloperStatus(id, status) {
    const allowedStatuses = ['active', 'pending_payment', 'suspended', 'disabled'];
    if (!allowedStatuses.includes(status)) {
      throw createHttpError(`status must be one of: ${allowedStatuses.join(', ')}`, 400);
    }
    const developer = developers.find((item) => item.id === Number(id));
    if (!developer) {
      return null;
    }

    developer.status = status;
    developer.updated_at = now();
    if (status === 'active' && !getActiveKeysForDeveloper(developer.id).length) {
      createKeyRecord(developer, { name: 'Default key' });
    }
    if (['suspended', 'disabled'].includes(status)) {
      this.revokeDeveloperSessions(developer.id);
    }

    return sanitizeDeveloper(developer);
  },

  resetDeveloperApiKey(id) {
    const developer = developers.find((item) => item.id === Number(id));
    if (!developer) {
      return null;
    }

    const primaryKey = getActiveKeysForDeveloper(developer.id)[0] || null;
    if (primaryKey) {
      primaryKey.status = 'revoked';
      primaryKey.revoked_at = now();
    }
    const { record, plaintextKey } = createKeyRecord(developer, {
      name: primaryKey?.name || 'Default key',
      environment: primaryKey?.environment || 'live',
    });

    return {
      ...sanitizeDeveloper(developer),
      api_key: plaintextKey,
      key_id: record.id,
      api_key_warning: 'Store this key now. It is shown only once.',
    };
  },

  updateDeveloperAccount(id, payload) {
    const developer = developers.find((item) => item.id === Number(id));
    if (!developer) {
      return null;
    }

    if (!payload.companyName || !payload.website || !payload.email) {
      throw createHttpError('Company name, website, and email are required', 400);
    }

    const normalizedEmail = String(payload.email).trim().toLowerCase();
    if (developers.some((item) => item.id !== developer.id && item.email.toLowerCase() === normalizedEmail)) {
      throw createHttpError('Email already exists', 409);
    }

    developer.company_name = String(payload.companyName).trim();
    developer.website = String(payload.website).trim();
    developer.email = normalizedEmail;

    if (payload.password) {
      if (String(payload.password).length < 8) {
        throw createHttpError('Password must be at least 8 characters long', 400);
      }
      developer.password_hash = hashPassword(payload.password);
      this.revokeDeveloperSessions(developer.id);
    }

    developer.updated_at = now();
    return sanitizeDeveloper(developer);
  },

  updateDeveloperPlan(id, planSlug) {
    const developer = developers.find((item) => item.id === Number(id));
    const plan = getPlanBySlug(planSlug);
    if (!developer || !plan) {
      return null;
    }

    developer.plan_slug = plan.slug;
    developer.updated_at = now();
    applyPlanToKeys(developer.id, plan);
    const subscription = subscriptions.find((item) => item.developer_id === developer.id && ['active', 'pending'].includes(item.status));
    if (subscription) {
      subscription.plan_slug = plan.slug;
      subscription.updated_at = now();
    }
    return sanitizeDeveloper(developer);
  },

  resetDeveloperUsage(id) {
    const developer = developers.find((item) => item.id === Number(id));
    if (!developer) {
      return null;
    }

    const usage = getDeveloperUsageRow(developer.id);
    usage.request_count = 0;
    usage.updated_at = now();
    return this.getDeveloperUsage(developer.id);
  },

  regenerateDeveloperApiKey(developerId) {
    return this.resetDeveloperApiKey(developerId);
  },

  createDeveloperApiKey(developerId, payload = {}) {
    const developer = developers.find((item) => item.id === Number(developerId));
    if (!developer) {
      throw createHttpError('Developer not found', 404);
    }
    if (getActiveKeysForDeveloper(developer.id).length >= 10) {
      throw createHttpError('Maximum number of active API keys reached', 409);
    }

    const { record, plaintextKey } = createKeyRecord(developer, payload);
    return {
      ...sanitizeApiKey(record),
      api_key: plaintextKey,
      api_key_warning: 'Store this key now. It is shown only once.',
    };
  },

  listDeveloperApiKeys(developerId) {
    return apiKeys
      .filter((item) => item.developer_id === Number(developerId))
      .map(sanitizeApiKey)
      .sort((left, right) => right.created_at.localeCompare(left.created_at));
  },

  revokeDeveloperApiKey(developerId, keyId) {
    const record = apiKeys.find((item) => item.id === Number(keyId) && item.developer_id === Number(developerId));
    if (!record) {
      throw createHttpError('API key not found', 404);
    }
    if (record.status === 'revoked') {
      return sanitizeApiKey(record);
    }

    record.status = 'revoked';
    record.revoked_at = now();
    return sanitizeApiKey(record);
  },

  rotateDeveloperApiKey(developerId, keyId) {
    const record = apiKeys.find((item) => item.id === Number(keyId) && item.developer_id === Number(developerId));
    if (!record) {
      throw createHttpError('API key not found', 404);
    }
    if (record.status !== 'active') {
      throw createHttpError('Revoked keys cannot be rotated. Create a new key instead.', 400);
    }

    const developer = developers.find((item) => item.id === Number(developerId));
    record.status = 'revoked';
    record.revoked_at = now();

    const { record: nextRecord, plaintextKey } = createKeyRecord(developer, {
      name: record.name,
      environment: record.environment,
      scopes: record.scopes,
      followPlan: record.follow_plan !== false,
    });

    return {
      ...sanitizeApiKey(nextRecord),
      api_key: plaintextKey,
      api_key_warning: 'Store this key now. It is shown only once.',
      replaced_key_id: record.id,
    };
  },

  async beginApiRequest({ apiKey, scope, method, endpoint, ip }) {
    const record = findApiKeyRecord(apiKey);
    if (!record || record.status !== 'active') {
      throw createHttpError('Invalid or revoked API key', 401, 'invalid_api_key');
    }

    const developer = developers.find((item) => item.id === record.developer_id);
    if (!developer) {
      throw createHttpError('Invalid API key', 401, 'invalid_api_key');
    }
    if (developer.status !== 'active') {
      throw createHttpError('Developer account is not active. Complete the subscription payment first.', 403, 'account_inactive');
    }

    const plan = plans.find((item) => item.slug === developer.plan_slug);
    if (!plan || !plan.is_active) {
      throw createHttpError('The current subscription plan is not available.', 403, 'plan_inactive');
    }

    const effectiveScopes = Array.isArray(record.scopes) && record.scopes.length ? record.scopes : planScopes(plan);
    if (!hasScope(effectiveScopes, scope)) {
      throw createHttpError(`API key does not have the required scope: ${scope}`, 403, 'insufficient_scope');
    }

    const limitPerMinute = Number(plan.rate_limit_per_minute || 60);
    const rate = await consumeRateLimit({ key: `apikey:${record.id}`, limit: limitPerMinute, windowMs: RATE_WINDOW_MS });
    if (!rate.allowed) {
      const error = createHttpError('Rate limit exceeded. Slow down and try again.', 429, 'rate_limit_exceeded');
      error.retryAfter = Math.max(1, rate.retryAfter || 1);
      error.rateLimit = { limit: limitPerMinute, remaining: 0, resetAt: new Date(rate.resetAt).toISOString() };
      throw error;
    }

    const usage = getDeveloperUsageRow(developer.id);
    if (plan.request_limit !== null && plan.request_limit !== undefined && usage.request_count >= plan.request_limit) {
      throw createHttpError('Monthly API request limit exceeded for this plan.', 429, 'monthly_quota_exceeded');
    }

    usage.request_count += 1;
    usage.updated_at = now();
    record.last_used_at = now();

    const log = recordRequestLog({
      developer_id: developer.id,
      api_key_id: record.id,
      key_prefix: record.prefix,
      method,
      endpoint,
      status_code: 0,
      ip_address: ip,
    });

    return {
      developer: sanitizeDeveloper(developer),
      key: sanitizeApiKey(record),
      plan: { ...plan, scopes: planScopes(plan) },
      usage: this.getDeveloperUsage(developer.id),
      logId: log.id,
      rateLimit: {
        limit: rate.limit,
        remaining: rate.remaining,
        resetAt: new Date(rate.resetAt).toISOString(),
      },
    };
  },

  finishApiRequest(logId, { statusCode, latencyMs }) {
    const log = apiRequestLogs.find((item) => item.id === Number(logId));
    if (!log) {
      return null;
    }
    log.status_code = Number(statusCode || 500);
    log.latency_ms = latencyMs === undefined || latencyMs === null ? null : Math.max(0, Math.round(Number(latencyMs)));
    return log;
  },

  async consumeApiUsage(apiKey) {
    const result = await this.beginApiRequest({ apiKey, scope: null, method: 'ANY', endpoint: '/api/legacy', ip: null });
    this.finishApiRequest(result.logId, { statusCode: 200, latencyMs: 0 });
    return { developer: result.developer, usage: result.usage };
  },

  getUsageAnalytics(developerId, options = {}) {
    return getUsageAnalytics(Number(developerId), options);
  },

  getAdminUsageAnalytics(options = {}) {
    return getUsageAnalytics(null, options);
  },

  listUsage() {
    return apiUsage.map((usage) => {
      const developer = developers.find((item) => item.id === usage.developer_id);
      const plan = plans.find((item) => item.slug === developer?.plan_slug);
      return {
        ...usage,
        developer_company: developer?.company_name || null,
        developer_email: developer?.email || null,
        plan_name: plan?.name || null,
        request_limit: resolvePlanLimit(plan),
        abnormal_usage: Boolean(plan?.request_limit && usage.request_count >= plan.request_limit * 0.8),
      };
    }).sort((left, right) => right.request_count - left.request_count);
  },

  submitEnterpriseRequest(developerId, payload = {}) {
    const developer = developers.find((item) => item.id === Number(developerId));
    if (!developer) {
      throw createHttpError('Developer not found', 404);
    }

    const expected = Number(payload.expectedMonthlyRequests ?? payload.expected_monthly_requests ?? 0);
    if (!Number.isFinite(expected) || expected < 0) {
      throw createHttpError('expectedMonthlyRequests must be a positive number', 400);
    }
    if (!payload.useCase && !payload.use_case) {
      throw createHttpError('useCase is required', 400);
    }

    const request = {
      id: nextEnterpriseRequestId++,
      developer_id: developer.id,
      company_name: developer.company_name,
      contact_email: developer.email,
      expected_monthly_requests: Math.round(expected),
      use_case: String(payload.useCase || payload.use_case).slice(0, 2000),
      status: 'pending',
      admin_notes: null,
      created_at: now(),
      reviewed_at: null,
    };
    enterpriseRequests.push(request);
    return sanitizeEnterpriseRequest(request);
  },

  listEnterpriseRequests() {
    return enterpriseRequests.map(sanitizeEnterpriseRequest).sort((left, right) => right.created_at.localeCompare(left.created_at));
  },

  reviewEnterpriseRequest(requestId, { status, adminNotes, adminEmail } = {}) {
    if (!['approved', 'rejected'].includes(status)) {
      throw createHttpError('status must be approved or rejected', 400);
    }
    const request = enterpriseRequests.find((item) => item.id === Number(requestId));
    if (!request) {
      return null;
    }

    request.status = status;
    request.admin_notes = adminNotes ? String(adminNotes).slice(0, 2000) : request.admin_notes;
    request.reviewed_at = now();
    request.reviewed_by = adminEmail || null;

    if (status === 'approved') {
      const developer = developers.find((item) => item.id === request.developer_id);
      if (developer) {
        developer.plan_slug = 'enterprise';
        developer.updated_at = now();
        const plan = plans.find((item) => item.slug === 'enterprise');
        if (plan) applyPlanToKeys(developer.id, plan);
      }
    }

    return sanitizeEnterpriseRequest(request);
  },

  getOverview() {
    const addresses = inMemoryStore.getAddresses({});
    const usage = this.listUsage() || [];
    const countries = inMemoryStore.getAdminCountries() || [];
    const businesses = inMemoryStore.listBusinesses() || [];
    const moderationQueues = inMemoryStore.getModerationQueues() || {};

    return {
      total_addresses: addresses.length,
      total_developers: developers.length,
      active_developers: developers.filter((item) => item.status === 'active').length,
      pending_developers: developers.filter((item) => item.status === 'pending_payment').length,
      active_api_keys: apiKeys.filter((item) => item.status === 'active').length,
      pending_enterprise_requests: enterpriseRequests.filter((item) => item.status === 'pending').length,
      total_businesses: businesses.length,
      total_countries: countries.length,
      active_countries: countries.filter((c) => c.is_active).length,
      verified_businesses: businesses.filter((item) => item.status === 'approved').length,
      pending_business_verification: (moderationQueues.pending_business_verification || []).length,
      reported_addresses: (moderationQueues.reported_addresses || []).length,
      suspicious_activity: (moderationQueues.suspicious_activity || []).length,
      low_confidence_addresses: (moderationQueues.low_confidence_addresses || []).length,
      unverified_buildings: (moderationQueues.unverified_buildings || []).length,
      pending_payments: payments.filter((item) => item.status === 'pending').length,
      monthly_api_requests: usage.reduce((sum, item) => sum + (item.request_count || 0), 0),
    };
  },
};
