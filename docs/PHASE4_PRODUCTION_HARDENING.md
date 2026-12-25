# Phase 4 — Production Hardening Report

Date: 2026-12-24
Scope: PPOINT only. No HANDLY code was added.

## 1. Summary

Phase 4 added password reset email delivery, single-use reset tokens, Redis
distributed rate limiting, a real PostGIS 3.5 staging test, and a security
review with fixes. The full PostGIS staging test, Redis test, PostgreSQL
persistence test, in-memory API test, and frontend build pass in this
environment.

Production is **not yet declared ready**. Complete the staging and deployment
steps in section 7 first.

## 2. Password reset

- Reset tokens use `crypto.randomBytes`, with prefixes `admrst_` and `devrst_`.
- Only the SHA-256 hash is stored. Raw tokens never go to the database.
- Tokens are bound to one account and `purpose='password_reset'`.
- Tokens expire and are single-use. A reset locks the token row `FOR UPDATE`,
  marks `used_at`, deletes sibling tokens, and revokes all sessions for that
  account in one transaction.
- A new reset request deletes older tokens for that account.
- Admin and developer API responses are always generic. No environment returns
  reset tokens in a response.
- Email delivery is in `backend/src/services/emailService.js`:
  - Resend HTTP: `RESEND_API_KEY` and `EMAIL_FROM`.
  - SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`.
    `SMTP_PASS` is still accepted as a backward-compatible alias, but
    `SMTP_PASSWORD` is the primary documented variable.
  - Signed webhook hook: `EMAIL_WEBHOOK_URL` and optional `EMAIL_WEBHOOK_SECRET`.
  - Test/dev outbox: `EMAIL_DELIVERY_MODE=outbox` or `NODE_ENV=test`.
    Outbox mode is disabled when `NODE_ENV=production`, so production startup
    fails instead of silently skipping real email.
- Production startup fails when no email provider is configured. Failed email
  delivery deletes the new token so it cannot be used unseen.
- Token values and email bodies are not logged.
- `ADMIN_PASSWORD` is bootstrap only. It does not overwrite an existing admin
  password, so a completed reset persists across restarts.
- Frontend pages read `?resetToken=` from the reset link. The old token display
  was removed.

## 3. Shared Redis rate limiting

- `backend/src/services/rateLimitService.js` uses Redis fixed windows with one
  Lua script (`INCR` + `PEXPIRE`) so counters are atomic across instances.
- `express-rate-limit` was removed.
- Limits apply to admin login, admin password reset, developer login,
  registration, password reset, public endpoints, and API-key plan limits
  (`apikey:<keyId>`). Plan limits and monthly quotas are preserved.
- When `REDIS_URL` is absent or Redis is down, the service falls back to a
  per-process map and logs a throttled warning.
- `TRUST_PROXY` controls the Express `trust proxy` setting so client IP
  rate-limit keys are correct behind a load balancer.

## 4. PostGIS staging

Tested with a private PostgreSQL 16.10 + PostGIS 3.5 cluster:

- Applied the full `database/schema.sql` (49 tables) and migrations `001`,
  `002`, and `003`.
- Seeded the full Africa geography (54 countries, 1,096 states, 4,714 cities).
- Tested address generation, coordinates (`ST_X`/`ST_Y`), geometry type and
  SRID 4326, entrance coordinates, `ST_Distance`, nearby `ST_DWithin`
  deduplication, address lookup, bulk resolution, routing with an OSRM stub,
  logistics verify, agent applications, government portal, admin dashboard,
  developer usage, and payments.
- Confirmed PostGIS spatial SQL has index support. `Address.findNearby` and
  `Landmark.findNearby` use `location::geography`; the planner needs a
  functional GiST index. Added `idx_addresses_location_geography` and
  `idx_landmarks_location_geography` in migration `003` and verified the index
  with `EXPLAIN`.

PostGIS schema fixes:

- `database/schema.sql`: quoted the reserved column name `"references"` in
  `agent_applications` and its indexes, and fixed the duplicate `payments`
  table index to use `proof_reference`.
- Added `cube` and `earthdistance` extensions to `schema.sql` for the
  `ll_to_earth` emergency index.
- Added `landmarks` table via migration `003`; `Landmark.findNearby` failed
  without it in PostgreSQL mode and routing fell back to a straight-line
  estimate.
- Fixed `Address.create` and `Landmark.create` parameter casts that failed in
  PostgreSQL with `inconsistent types deduced for parameter $3`.

## 5. Security review

Checked: admin and developer auth, API keys, sessions, admin permissions, SQL,
CORS, validation, uploads, and sensitive data.

Fixes in this phase:

- **Admin auth leak fixed**: `adminBuildingRoutes.js` used `router.use(adminAuth)`
  while mounted at `/api`, so it required an admin token for every `/api/*`
  route mounted after it, including public agent applications. The middleware
  now applies to the four building admin routes only.
- **Agent application exposure fixed**: list, stats, single application, user
  applications, approve, reject, and mock generation now require admin auth.
  Public submission remains open.
- **Reset token exposure fixed** (see section 2): hashed at rest, single-use,
  never returned in responses, sessions revoked.
- **Spatial query DoS risk reduced**: functional GiST index added for
  `ST_DWithin(location::geography, ...)`.
- Verified: API keys are stored as SHA-256 hashes, session tokens are hashed,
  passwords use the existing password hashing helper, CORS uses an allowlist,
  JSON body size is limited to 512 KB, and sensitive repository queries use
  parameters.

Remaining security notes:

- Payment proof data is accepted in JSON (base64/text) up to 512 KB without
  MIME type or malware checks. Use object storage with signed uploads and file
  scanning before large-scale use.
- Legacy non-platform routes were not all part of the Phase 1–4 API platform
  tests. Review and add auth tests before exposing them publicly.
- No admin multi-factor authentication exists.
- No CSRF token is used; bearer tokens are stored in browser storage. Review
  the frontend storage model before adding cookie-based sessions.

## 6. Verification results

Commands run in `backend/` unless noted:

| Test | Command | Result |
| --- | --- | --- |
| In-memory API, reset hardening, and email config | `npm test` | 29 pass, 0 fail |
| PostgreSQL persistence + restart | `npm run test:db` | 8 pass, 0 fail |
| Redis distributed limits | `REDIS_SERVER_BIN=... npm run test:redis` | 4 pass, 0 fail |
| PostGIS staging + geographic regression | `POSTGIS_PG_BIN=/tmp/phase4tools/pgpostgis/bin npm run test:postgis` | 9 pass, 0 fail |
| Frontend build | `cd frontend && npm run build` | Pass |

Screenshots are in `docs/screenshots/phase4/` (desktop and mobile views for
admin and developer reset flows and dashboards).

## 7. Remaining issues and deployment steps

Remaining issues:

1. The GitHub CI workflow now installs Redis and PostGIS and runs `npm test`,
   `test:redis`, and `test:postgis`. The first CI run on the pull request still
   needs to be checked. Local Phase 4 runs used private Redis and PostGIS
   binaries.
2. Production needs a real email provider account and verified sender domain.
   No provider key is in the repository. Resend live delivery is not yet tested.
3. Production needs a Redis deployment (`REDIS_URL`). The memory fallback is
   only for development and single-instance operation.
4. Production database migrations must be approved, backed up, and run in a
   maintenance window. This work did not touch production data or run
   production migrations.
5. Admin password reset email delivery depends on the configured provider. Test
   one real reset email in staging before launch.
6. Legacy routes and payment upload handling need the follow-up review noted in
   section 5.

Recommended deployment steps:

1. Back up the production database and confirm a restore works.
2. Confirm PostGIS is enabled (`CREATE EXTENSION IF NOT EXISTS postgis;`) and
   run migrations `001`–`003` with `npm run db:migrate` after approval.
3. Create Redis and set `REDIS_URL`.
4. Create an email provider key (Resend or SMTP) and set `EMAIL_FROM`,
   `PUBLIC_APP_URL`, `FRONTEND_URL`, and the provider variables.
5. Set `TRUST_PROXY=1` (or the correct hop count) behind the load balancer.
6. Deploy the backend, confirm startup succeeds, then run a staging smoke test:
   admin login, developer registration, payment approval, address generation,
   address resolve, bulk resolve, route, and full admin + developer password
   reset with an email link.
7. Confirm reset tokens are single-use, sessions are revoked after reset, and
   rate limits are shared across two app instances.
8. Deploy the frontend and check `/developers` and `/admin` on desktop and
   mobile, including the `?resetToken=` reset link flow.
9. Monitor 5xx errors, 429 responses, email delivery failures, and Redis
   connection errors after release.

## 8. Resend production test requirements

Resend is the primary email provider. The code path is ready and tested with a
mocked HTTP response. Live delivery needs these settings in the staging or
production environment (never in Git):

- `RESEND_API_KEY`: Resend API key, stored as a secret in the hosting provider.
- `EMAIL_FROM`: sender on a domain verified in Resend, for example
  `PPOINT <no-reply@ppoint.online>`. Verify SPF and DKIM DNS records first.
- `PUBLIC_APP_URL`: public frontend origin used in reset links, for example
  `https://ppoint.online` or the staging frontend URL.
- `NODE_ENV=production` on production. Do not set `EMAIL_DELIVERY_MODE=outbox`.

When `RESEND_API_KEY` and `EMAIL_FROM` are set, Resend takes priority over SMTP
and webhook delivery. To test live delivery:

1. Save the secrets in the hosting environment. Do not print or commit them.
2. Request a reset for one real admin account and one real developer account.
3. Confirm both emails arrive from the verified sender.
4. Open each link, complete the reset, and try the link a second time. The
   second use must return `400`.
5. Confirm the old password fails and the new password succeeds.

No Resend key or verified sender exists in this environment yet, so live
Resend delivery remains unverified.
