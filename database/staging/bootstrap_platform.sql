-- ISOLATED STAGING BOOTSTRAP ONLY. Do not run on production.
-- The full production schema is database/schema.sql (requires PostGIS).
-- This file creates only the base tables needed to run and test the API
-- platform migration (database/migrations/001_api_platform.sql) in an
-- isolated PostgreSQL staging database without PostGIS.

CREATE TABLE IF NOT EXISTS countries (
    id SERIAL PRIMARY KEY,
    continent_id INTEGER,
    country_name VARCHAR(100) NOT NULL,
    country_code VARCHAR(8) NOT NULL UNIQUE,
    name VARCHAR(100),
    code VARCHAR(8),
    is_active BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS addresses (
    id SERIAL PRIMARY KEY,
    code VARCHAR(32) NOT NULL UNIQUE,
    ppoint_code VARCHAR(32) UNIQUE,
    city_code VARCHAR(64),
    area_id INTEGER,
    latitude DECIMAL(10, 8) NOT NULL,
    longitude DECIMAL(11, 8) NOT NULL,
    country VARCHAR(100) NOT NULL,
    state VARCHAR(100) NOT NULL,
    city VARCHAR(100),
    district VARCHAR(120),
    community_name VARCHAR(160),
    building_name VARCHAR(180),
    house_number VARCHAR(40),
    street_name VARCHAR(180),
    building_polygon_id VARCHAR(64),
    landmark VARCHAR(255),
    street_description TEXT,
    description TEXT,
    phone_number VARCHAR(40),
    entrance_label VARCHAR(80),
    entrance_latitude DECIMAL(10, 8),
    entrance_longitude DECIMAL(11, 8),
    confidence_score INTEGER DEFAULT 0,
    auto_generated_flag BOOLEAN DEFAULT false,
    place_type VARCHAR(64),
    custom_place_type VARCHAR(120),
    address_metadata JSONB DEFAULT '{}'::jsonb,
    address_type VARCHAR(40) DEFAULT 'community',
    created_by VARCHAR(120) DEFAULT 'Community',
    created_source VARCHAR(40) DEFAULT 'community',
    moderation_status VARCHAR(40) DEFAULT 'active',
    reviewed_by VARCHAR(120),
    reviewed_at TIMESTAMP,
    is_active BOOLEAN DEFAULT true,
    verification_count INTEGER DEFAULT 0,
    community_rating DECIMAL(3, 2) DEFAULT 0,
    creator_name VARCHAR(120),
    profile_id INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS businesses (
    id SERIAL PRIMARY KEY,
    business_name VARCHAR(180) NOT NULL,
    business_category VARCHAR(120) NOT NULL,
    contact_phone VARCHAR(40) NOT NULL,
    email VARCHAR(180) NOT NULL,
    ppoint_code VARCHAR(32) NOT NULL,
    website VARCHAR(255),
    business_description TEXT NOT NULL,
    opening_hours VARCHAR(160) NOT NULL,
    status VARCHAR(40) NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS field_agents (
    id SERIAL PRIMARY KEY,
    full_name VARCHAR(180) NOT NULL,
    phone_number VARCHAR(40) NOT NULL,
    email VARCHAR(180),
    country VARCHAR(120) NOT NULL,
    state VARCHAR(120) NOT NULL,
    city VARCHAR(120) NOT NULL,
    territory VARCHAR(180) NOT NULL,
    status VARCHAR(40) NOT NULL DEFAULT 'active',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_users (
    id SERIAL PRIMARY KEY,
    full_name VARCHAR(120) NOT NULL,
    email VARCHAR(180) NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS subscription_plans (
    id SERIAL PRIMARY KEY,
    name VARCHAR(80) NOT NULL,
    slug VARCHAR(40) NOT NULL UNIQUE,
    description TEXT,
    price_ngn DECIMAL(12, 2) DEFAULT 0,
    price_usd DECIMAL(12, 2) DEFAULT 0,
    request_limit INTEGER NOT NULL,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS developers (
    id SERIAL PRIMARY KEY,
    company_name VARCHAR(160) NOT NULL,
    website VARCHAR(255),
    email VARCHAR(180) NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    api_key VARCHAR(80) UNIQUE,
    plan VARCHAR(40) NOT NULL DEFAULT 'free',
    status VARCHAR(40) NOT NULL DEFAULT 'pending_payment',
    billing_country VARCHAR(8) DEFAULT 'NG',
    billing_currency VARCHAR(8) DEFAULT 'NGN',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS api_usage (
    id SERIAL PRIMARY KEY,
    developer_id INTEGER REFERENCES developers(id) ON DELETE CASCADE,
    request_count INTEGER DEFAULT 0,
    month VARCHAR(7) NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(developer_id, month)
);

CREATE TABLE IF NOT EXISTS payments (
    id SERIAL PRIMARY KEY,
    developer_id INTEGER REFERENCES developers(id) ON DELETE CASCADE,
    plan_slug VARCHAR(40) NOT NULL,
    payment_method VARCHAR(40) NOT NULL,
    amount DECIMAL(12, 2) NOT NULL,
    currency VARCHAR(8) NOT NULL,
    proof_name VARCHAR(255),
    proof_data TEXT,
    proof_reference VARCHAR(255),
    status VARCHAR(40) NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS platform_settings (
    id SERIAL PRIMARY KEY,
    platform_name VARCHAR(160) NOT NULL DEFAULT 'PPOINT Africa',
    domain VARCHAR(255) NOT NULL DEFAULT 'ppoint.africa',
    api_base_url VARCHAR(255) DEFAULT 'https://api.ppoint.africa/api',
    api_rate_limit INTEGER NOT NULL DEFAULT 100,
    qr_enabled BOOLEAN DEFAULT true,
    payment_methods JSONB DEFAULT '{}'::jsonb,
    bank_transfer_details JSONB DEFAULT '{}'::jsonb,
    support_contacts JSONB DEFAULT '{}'::jsonb,
    map_api_keys JSONB DEFAULT '{}'::jsonb,
    currency_settings JSONB DEFAULT '{}'::jsonb,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS national_addresses (
    id SERIAL PRIMARY KEY,
    ppoint_code VARCHAR(32) NOT NULL UNIQUE,
    country VARCHAR(100) NOT NULL,
    state VARCHAR(100) NOT NULL,
    city VARCHAR(100) NOT NULL,
    district VARCHAR(120),
    street_or_landmark TEXT,
    latitude DECIMAL(10, 8) NOT NULL,
    longitude DECIMAL(11, 8) NOT NULL,
    building_name VARCHAR(180),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    verified_status VARCHAR(40) DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS staff_accounts (
    id SERIAL PRIMARY KEY,
    full_name VARCHAR(120) NOT NULL,
    email VARCHAR(180) NOT NULL UNIQUE,
    role VARCHAR(40) NOT NULL CHECK (role IN ('Super Admin', 'Regional Manager', 'City Admin', 'Field Officer')),
    region_level VARCHAR(20) NOT NULL CHECK (region_level IN ('continent', 'country', 'state', 'city', 'area')),
    region_id INTEGER,
    is_enabled BOOLEAN DEFAULT true,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
