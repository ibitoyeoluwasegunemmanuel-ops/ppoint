# PPOINT Developer API Platform

PPOINT is an independent address infrastructure platform. External companies,
government agencies, and developers integrate through their own PPOINT account
and API key. HANDLY or any other consumer is an external API customer, not part
of this codebase.

## 1. Architecture

```text
External platform (server)
  │  X-API-Key: pk_live_...
  ▼
/api/v1/*  ──► API key auth ──► plan scopes ──► per-minute rate limit
  │                               │
  │                               ├─► monthly quota
  │                               └─► request log + usage counter
  ▼
P-Point services (AddressService, routeService, confidence)
  │
  ├─► memory mode (USE_IN_MEMORY_DB=true, local or Vercel bridge)
  └─► PostgreSQL + PostGIS (USE_IN_MEMORY_DB=false)

Developer portal  /developers   (React)
  └─► /api/developers/*         (session auth: Bearer dev_...)

Admin dashboard   /admin        (React)
  └─► /api/admin/*              (session auth: Bearer adm_...)
```

## 2. API keys

- Keys use the format `pk_live_<48 hex>` or `pk_test_<48 hex>`.
- A key is shown once at creation or rotation.
- Only a SHA-256 hash is stored. The key list returns prefix, last 4 characters,
  environment, scopes, status, and last-used time.
- Keys are bound to one developer account. Each developer can hold up to 10
  active keys.
- Revoked keys stop immediately. Rotation revokes the old key and creates a new
  key with the same metadata.
- Key scopes follow the plan by default. After a plan change, active keys take
  the new plan scopes.

## 3. Plans, scopes, and limits

| Plan | Monthly requests | Requests per minute | Scopes |
| --- | --- | --- | --- |
| Starter | 10,000 | 60 | `addresses:read`, `routes:read`, `usage:read` |
| Growth | 100,000 | 300 | `addresses:read`, `addresses:write`, `routes:read`, `logistics:read`, `bulk:read`, `usage:read` |
| Logistics | 250,000 | 600 | `addresses:read`, `routes:read`, `logistics:read`, `bulk:read`, `usage:read` |
| Enterprise | Unlimited | 3,000 | `*` |

Admins can edit limits and scopes, create custom plans, and deactivate plans.

### Account lifecycle

1. Developer registers. Account status is `pending_payment`.
2. Developer logs in and submits payment proof with a plan, method, and transfer
   reference.
3. Admin reviews the payment. `approved` sets the account to `active`, applies
   the plan, and updates key scopes.
4. API calls work only while the developer status is `active`.
5. Admin can set status to `suspended` or `disabled`. Those statuses block keys
   and revoke developer sessions.

### Error codes

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 401 | `missing_api_key` | No `X-API-Key` or Bearer `pk_` key was sent. |
| 401 | `invalid_api_key` | Key is unknown or revoked. |
| 403 | `account_inactive` | Developer account is not active. |
| 403 | `insufficient_scope` | Key does not include the endpoint scope. |
| 429 | `rate_limit_exceeded` | Per-minute plan limit reached. See `Retry-After`. |
| 429 | `monthly_quota_exceeded` | Monthly plan quota reached. |

Every API response includes `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and
`X-RateLimit-Reset`.

## 4. Endpoints (`/api/v1`)

| Method | Path | Scope | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | public | Service health. |
| GET | `/` | public | Endpoint discovery. |
| GET | `/me` | any valid key | Developer, plan, key, and usage. |
| GET | `/usage` | `usage:read` | Monthly quota, analytics, recent logs. |
| GET | `/addresses/:code` | `addresses:read` | Resolve a P-Point code. |
| GET | `/confidence/:code` | `addresses:read` | Address confidence score. |
| POST | `/addresses` | `addresses:write` | Generate or enrich a P-Point from latitude and longitude. |
| POST | `/bulk/resolve` | `bulk:read` | Resolve up to 50 codes. |
| POST | `/route` | `routes:read` | Route distance, duration, geometry, and steps. |
| POST | `/logistics/verify` | `logistics:read` | Delivery verification and navigation URL. |

Example:

```bash
curl "https://ppoint.online/api/v1/addresses/PPT-NG-LAG-IKD-1234" \
  -H "X-API-Key: pk_live_YOUR_KEY"
```

## 5. Developer portal API (`/api/developers`)

Public:

- `GET /plans`
- `POST /register`
- `POST /login`
- `POST /forgot-password`
- `POST /reset-password`

Session protected (`Authorization: Bearer dev_...`):

- `POST /logout`
- `GET /dashboard`
- `PATCH /account`
- `GET /api-keys`, `POST /api-keys`, `DELETE /api-keys/:id`,
  `POST /api-keys/:id/rotate`, `POST /api-key/regenerate`
- `GET /usage`, `GET /usage/logs`
- `GET /subscription`, `POST /subscription/change`
- `GET /payments`, `POST /payments`
- `GET /enterprise-requests`, `POST /enterprise-request`
- `/api/developers/enhanced/docs/*`, `/api-keys`, `/api-keys/rotate`,
  `/usage/analytics`

## 6. Admin API (`/api/admin`)

Public auth routes:

- `POST /auth/login`, `POST /auth/forgot-password`, `POST /auth/reset-password`

Session protected (`Authorization: Bearer adm_...`):

- `GET /auth/me`, `POST /auth/logout`
- `GET /overview`, `GET /system-stats`, `GET /users`
- Addresses: `GET /addresses`, `GET /map-data`, `PATCH /addresses/:id/status`,
  `PATCH /addresses/:id`, `DELETE /addresses/:id`
- Moderation: `GET /moderation`
- Businesses: `GET /businesses`, `PATCH /businesses/:id/status`
- Agents: `GET /agents`
- Registry: `GET /registry`, `PATCH /registry/:id`, `GET /registry/export`
- Dispatch: `GET /dispatch`
- Building detection: `POST /building-detections/run` (body: `cityCode` or
  `latitude` + `longitude`, optional `radiusMeters`, `limit`; requires the
  `addresses` admin permission)
- Developers: `GET /developers`, `PATCH /developers/:id/status`,
  `PATCH /developers/:id/plan`, `POST /developers/:id/reset-usage`,
  `POST /developers/:id/reset-api-key`
- Usage: `GET /api-usage`, `GET /api-usage/analytics`
- Enterprise requests: `GET /enterprise-requests`, `PATCH /enterprise-requests/:id`
- Plans: `GET /plans`, `POST /plans`, `PATCH /plans/:id`, `DELETE /plans/:id`
- Payments: `GET /payments`, `PATCH /payments/:id`, `PATCH /payments/:id/review`
- Settings: `GET /settings`, `POST /settings`, `PATCH /settings`
- Staff: `GET /staff`, `POST /staff`

Admin login is created from `ADMIN_EMAIL` and `ADMIN_PASSWORD`. No default
password exists in code. Admin sessions expire after 12 hours.

## 7. Database migrations

Apply `database/schema.sql` (with PostGIS), then run all migrations:

- `001_api_platform.sql`: platform tables (`admin_users`, `subscription_plans`,
  `developer_api_keys`, `developer_subscriptions`, `api_request_logs`,
  `enterprise_requests`, `platform_settings`, sessions, reset tokens), payment
  reviewer columns, and default plans.
- `002_password_reset_hardening.sql`: reset token `purpose` and `used_at`
  columns plus lookup indexes for admin and developer reset tokens.
- `003_landmarks.sql`: `landmarks` table. When PostGIS is installed, it also
  adds the landmark location column and functional GiST indexes
  (`idx_addresses_location_geography`, `idx_landmarks_location_geography`) so
  `ST_DWithin(location::geography, ...)` can use an index.

Run migrations in this order:

1. Back up the target database.
2. Apply the base schema (or verify it is already present).
3. Set `DATABASE_URL` for the isolated staging database.
4. Run `npm run db:migrate` from `backend/`. The runner records each file in
   `schema_migrations` and skips files that are already applied.

Do not run migrations on production without approval and a backup.

For isolated staging without PostGIS, use
`database/staging/bootstrap_platform.sql` (base platform tables only), then run
`npm run db:migrate`. PostGIS object creation is skipped when the extension is
absent. Production and PostGIS staging must have PostGIS enabled.

## 8. Storage, rate limiting, and email

`platformService` chooses the storage backend:

- `USE_IN_MEMORY_DB=true`: in-memory store for tests and local development.
  Data is lost on process restart.
- `USE_IN_MEMORY_DB=false` (or no `USE_IN_MEMORY_DB` flag): PostgreSQL
  repository.

The PostgreSQL repository persists admin accounts, admin and developer
sessions (hashed tokens), developer accounts, API keys (SHA-256 hashes only),
subscriptions, usage counters, payments, enterprise requests, plans, settings,
reset tokens (hashed, single-use), and API request logs. On startup the app
creates the env admin if needed and seeds missing default plans and settings.
`ADMIN_PASSWORD` is bootstrap only and does not overwrite an existing admin
password.

Rate limits use Redis when `REDIS_URL` is set. A Lua script increments and
expires each fixed window atomically, so several app instances share the same
counters. Auth routes, developer APIs, public endpoints, and API-key plan
limits use this service. Without Redis, the app falls back to a per-process
map and logs a throttled warning.

Password reset tokens use prefixes `admrst_` and `devrst_`. Only the SHA-256
hash is stored, with `purpose='password_reset'`, expiry, and `used_at`. A new
request deletes older tokens for that account. Reset runs in a transaction,
locks the token, marks it used, deletes sibling tokens, and revokes all sessions
for that account. API responses are always generic and never include tokens.

Reset emails use `emailService.js`: Resend HTTP (`RESEND_API_KEY` +
`EMAIL_FROM`), SMTP via `nodemailer` (`SMTP_HOST` + `EMAIL_FROM`, with
`SMTP_USER` and `SMTP_PASSWORD`; `SMTP_PASS` is a legacy alias), or a signed
webhook (`EMAIL_WEBHOOK_URL`, optional `EMAIL_WEBHOOK_SECRET`). Tests use an
in-memory outbox (`EMAIL_DELIVERY_MODE=outbox`), which is disabled when
`NODE_ENV=production`. Production startup fails when no email provider is
configured. Tokens and email bodies are not logged.

## 9. Tests

```bash
cd backend
npm test                 # in-memory API platform tests
npm run test:db          # embedded PostgreSQL persistence + restart tests
npm run test:redis       # Redis distributed rate-limit tests
npm run test:postgis     # isolated PostGIS staging tests
```

`backend/test/apiPlatform.test.js`, `backend/test/passwordResetHardening.test.js`,
and `backend/test/emailConfig.test.js` cover admin and developer login,
password reset (generic response, email outbox, single-use, replay rejection,
token expiry, account binding, session revocation, cross-endpoint rejection),
production email provider selection, Resend request format, SMTP variable
precedence, and production outbox rejection. The suite also covers
registration, payment approval, plan scopes,
API key management, P-Point create/resolve, bulk resolve, route, logistics
verify, usage analytics, rate limiting, building detection, malformed JSON,
and protected routes.

`backend/test/postgresPersistence.test.js` starts an embedded PostgreSQL
cluster, applies the staging bootstrap and real migrations, tests password
reset, and starts a fresh Node process to verify persistence after restart.

`backend/test/redisRateLimit.test.js` starts a private Redis server and checks
atomic concurrency, two app instances sharing the admin login limit, and API
plan limits plus monthly quotas.

`backend/test/postgisStaging.test.js` starts a private PostgreSQL + PostGIS
cluster, applies `database/schema.sql` and migrations `001`–`003`, and tests
geometry SRID 4326, coordinates, entrance locations, distance, nearby
proximity, GiST index use, address lookup, bulk resolve, routing, agent
applications, government portal, admin dashboard, developer usage, and
password reset. Set `POSTGIS_PG_BIN` or pass `POSTGIS_PG_BIN=/path/to/postgres/bin`.
