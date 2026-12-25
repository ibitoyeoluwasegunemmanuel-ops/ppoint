-- PPOINT external API platform schema.
-- Safe to run on top of database/schema.sql.
-- This migration is additive. It does not drop or rewrite existing tables.

BEGIN;

-- Admin accounts: roles and enable flag.
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS role VARCHAR(40) NOT NULL DEFAULT 'Super Admin';
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS is_enabled BOOLEAN NOT NULL DEFAULT true;

-- Subscription plans: API rate limit and scopes.
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS rate_limit_per_minute INTEGER NOT NULL DEFAULT 60;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS scopes JSONB NOT NULL DEFAULT '["addresses:read","routes:read","usage:read"]'::jsonb;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS billing_cycle VARCHAR(16) NOT NULL DEFAULT 'monthly';
ALTER TABLE subscription_plans ALTER COLUMN request_limit DROP NOT NULL;

-- Developers: account lifecycle columns.
ALTER TABLE developers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE developers ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP;

-- Platform settings: address settings block.
ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS address_settings JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Payments: reviewer audit column.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS reviewed_by VARCHAR(180);

-- Session storage. Tokens are stored as SHA-256 hashes only.
CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash VARCHAR(128) PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin_id ON admin_sessions(admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions(expires_at);

CREATE TABLE IF NOT EXISTS developer_sessions (
    token_hash VARCHAR(128) PRIMARY KEY,
    developer_id INTEGER NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_developer_sessions_developer_id ON developer_sessions(developer_id);
CREATE INDEX IF NOT EXISTS idx_developer_sessions_expires_at ON developer_sessions(expires_at);

CREATE TABLE IF NOT EXISTS admin_password_reset_tokens (
    id SERIAL PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    token_hash VARCHAR(128) NOT NULL UNIQUE,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS developer_password_reset_tokens (
    id SERIAL PRIMARY KEY,
    developer_id INTEGER NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
    token_hash VARCHAR(128) NOT NULL UNIQUE,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Multiple API keys per developer. Keys are stored as SHA-256 hashes only.
CREATE TABLE IF NOT EXISTS developer_api_keys (
    id SERIAL PRIMARY KEY,
    developer_id INTEGER NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL DEFAULT 'Default key',
    key_prefix VARCHAR(24) NOT NULL,
    key_last4 VARCHAR(8) NOT NULL,
    key_hash VARCHAR(128) NOT NULL UNIQUE,
    environment VARCHAR(16) NOT NULL DEFAULT 'live' CHECK (environment IN ('live', 'test')),
    scopes TEXT[] DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    follow_plan BOOLEAN NOT NULL DEFAULT true,
    last_used_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    revoked_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_developer_api_keys_developer_id ON developer_api_keys(developer_id);
CREATE INDEX IF NOT EXISTS idx_developer_api_keys_key_hash ON developer_api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_developer_api_keys_status ON developer_api_keys(status);

-- Subscriptions: one current subscription per developer.
CREATE TABLE IF NOT EXISTS developer_subscriptions (
    id SERIAL PRIMARY KEY,
    developer_id INTEGER NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
    plan_slug VARCHAR(40) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'cancelled', 'suspended')),
    billing_cycle VARCHAR(16) NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly', 'annual')),
    amount DECIMAL(12, 2) NOT NULL DEFAULT 0,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    current_period_start TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    current_period_end TIMESTAMP,
    cancelled_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_developer_subscriptions_active
    ON developer_subscriptions(developer_id)
    WHERE status IN ('active', 'pending');

-- Request logs for usage analytics and audit.
CREATE TABLE IF NOT EXISTS api_request_logs (
    id BIGSERIAL PRIMARY KEY,
    developer_id INTEGER REFERENCES developers(id) ON DELETE SET NULL,
    api_key_id INTEGER REFERENCES developer_api_keys(id) ON DELETE SET NULL,
    key_prefix VARCHAR(24) NOT NULL DEFAULT '',
    method VARCHAR(10) NOT NULL,
    endpoint VARCHAR(255) NOT NULL,
    status_code INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER,
    ip_address VARCHAR(64),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_api_request_logs_developer_created
    ON api_request_logs(developer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_api_request_logs_created
    ON api_request_logs(created_at DESC);

-- Enterprise access requests.
CREATE TABLE IF NOT EXISTS enterprise_requests (
    id SERIAL PRIMARY KEY,
    developer_id INTEGER NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
    company_name VARCHAR(180) NOT NULL,
    contact_email VARCHAR(180) NOT NULL,
    expected_monthly_requests BIGINT NOT NULL DEFAULT 0,
    use_case TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    admin_notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_enterprise_requests_status ON enterprise_requests(status);
CREATE INDEX IF NOT EXISTS idx_enterprise_requests_developer ON enterprise_requests(developer_id);

-- Seed or update default plans so they match the API platform limits.
INSERT INTO subscription_plans (name, slug, description, price_ngn, price_usd, request_limit, rate_limit_per_minute, scopes, is_active)
VALUES
    ('Starter Plan', 'starter', 'For early stage apps that need verified address lookup and generation.', 30000, 19, 10000, 60, '["addresses:read","routes:read","usage:read"]'::jsonb, true),
    ('Growth Plan', 'growth', 'For scaling products across multiple cities and operational teams.', 150000, 99, 100000, 300, '["addresses:read","addresses:write","routes:read","logistics:read","bulk:read","usage:read"]'::jsonb, true),
    ('Logistics API Plan', 'logistics', 'For delivery and routing systems that need bulk verification and navigation support.', 300000, 200, 250000, 600, '["addresses:read","routes:read","logistics:read","bulk:read","usage:read"]'::jsonb, true),
    ('Enterprise Plan', 'enterprise', 'For national platforms, government rails, and deep logistics operations.', 750000, 499, NULL, 3000, '["*"]'::jsonb, true)
ON CONFLICT (slug) DO UPDATE SET
    rate_limit_per_minute = EXCLUDED.rate_limit_per_minute,
    scopes = EXCLUDED.scopes,
    description = EXCLUDED.description,
    price_ngn = EXCLUDED.price_ngn,
    price_usd = EXCLUDED.price_usd,
    request_limit = EXCLUDED.request_limit,
    is_active = EXCLUDED.is_active;

COMMIT;
