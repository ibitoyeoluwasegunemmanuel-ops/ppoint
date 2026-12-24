# PPOINT

PPOINT is a digital addressing platform with a Node.js backend, React frontend, and PostgreSQL/PostGIS database.

## Project Structure

```text
ppoint/
├── .env.example
├── backend/
│   └── .env.example
├── database/
├── frontend/
│   ├── vercel.json
│   └── .env.example
├── render.yaml
└── docker-compose.yml
```

## Local Development

### Start database

```powershell
docker-compose up postgres
```

### Start backend

```powershell
cd backend
npm.cmd install
npm.cmd run dev
```

### Start frontend

```powershell
cd frontend
npm.cmd install
npm.cmd run dev
```

## Deployment Stack

This project is configured for a fully free deployment path using:

1. Vercel for the frontend
2. Render for the backend API
3. Supabase PostgreSQL for the database

For exact dashboard values, DNS records, and click-by-click setup, see [DEPLOY_FREE_STACK.md](DEPLOY_FREE_STACK.md).

## API Platform

PPOINT exposes an external API for other platforms, companies, and government agencies:

- Public integration API: `/api/v1` with hashed API keys (`X-API-Key`), plan scopes, per-minute rate limits, monthly quotas, and request logging.
- Developer portal: `/developers` for registration, API key management, usage analytics, billing, and docs.
- Admin platform routes: `/api/admin/*` for developer, plan, payment, usage, address, and staff management.

See [API_PLATFORM.md](API_PLATFORM.md) for architecture, endpoints, plans, and limits, and [docs/PHASE4_PRODUCTION_HARDENING.md](docs/PHASE4_PRODUCTION_HARDENING.md) for the Phase 4 report.

Apply `database/schema.sql` (with PostGIS), then `npm run db:migrate` in `backend/` to apply migrations `001`–`003`. Production migrations need approval and a backup.

Run backend tests with:

```bash
cd backend
npm test                 # in-memory API platform tests
npm run test:db          # PostgreSQL persistence and restart tests
npm run test:redis       # Redis distributed rate-limit tests (needs REDIS_SERVER_BIN or REDIS_URL)
npm run test:postgis     # isolated PostGIS staging tests (needs POSTGIS_PG_BIN)
```

## Environment Variables

- Backend deployment requires `DATABASE_URL`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD`. `ADMIN_PASSWORD` is bootstrap only; it does not overwrite an existing admin password after a reset.
- Set `REDIS_URL` for shared rate limiting across app instances. Without Redis, the app falls back to per-process limits and logs a warning.
- Set `EMAIL_FROM` and one email provider: `RESEND_API_KEY`, SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`; `SMTP_PASS` is a legacy alias), or a signed `EMAIL_WEBHOOK_URL`. Production startup fails when no provider is configured. Use `EMAIL_DELIVERY_MODE=outbox` only for tests.
- Set `PUBLIC_APP_URL` to the frontend URL used in password reset links. Reset tokens are sent by email only and are never returned in API responses.
- The admin login is created from `ADMIN_EMAIL` and `ADMIN_PASSWORD`. No default password ships with the code. If both are empty, admin login is disabled.
- Backend deployment should set `API_BASE_URL=https://api.ppoint.online` and `FRONTEND_URL=https://ppoint.online`.
- Hosted frontend builds can use same-origin `/api`; `VITE_API_BASE_URL` is optional unless you want to force a non-default API host.
- `MAP_API_KEY` and `JWT_SECRET` are not currently consumed by this repository's deployed frontend flow.

Use [.env.example](.env.example) as the base reference. Backend-specific placeholders also exist in [backend/.env.example](backend/.env.example), and frontend-specific placeholders exist in [frontend/.env.example](frontend/.env.example).

## GitHub

Repository remote:

```text
https://github.com/ibitoyeoluwasegunemmanuel-ops/ppoint.git
```

## Frontend Deployment: Vercel

The repository root is now Vercel-ready and can build the frontend without changing the project root directory. The root build script in [package.json](package.json) delegates to the Vite app in [frontend/package.json](frontend/package.json), then copies the final static site into the root [dist](dist) directory.

1. Build command: `npm run build`
2. Output directory: `dist`

Vercel config is defined in [vercel.json](vercel.json).

That config already contains:

1. `buildCommand: npm run build`
2. `outputDirectory: dist`
3. An SPA rewrite that falls back all routes to `index.html`

### Vercel steps

1. Import the GitHub repository into Vercel.
2. Keep the project root directory at the repository root, or set it to `frontend` if you prefer the older frontend-only setup.
3. Confirm build command is `npm run build`.
4. Confirm output directory is `dist`.
5. Set environment variables `ADMIN_EMAIL=admin@example.com` and `ADMIN_PASSWORD=replace-with-a-strong-admin-password`.
6. Set `DATABASE_URL` if you want durable persistence across serverless invocations.
7. `VITE_API_BASE_URL` can be omitted for same-origin `/api`, or set to `/api` explicitly.
8. Add custom domains `ppoint.online` and `www.ppoint.online`.

## Backend Deployment: Render

The backend is configured to start with `npm start` in [backend/package.json](backend/package.json), and Render config is defined in [render.yaml](render.yaml).

The server listens on `process.env.PORT` in [backend/src/app.js](backend/src/app.js).

### Render steps

1. Create a new Web Service or Blueprint in Render from the GitHub repository.
2. If using a Web Service, set the root directory to `backend`.
3. Build command: `npm ci`.
4. Start command: `npm start`.
5. Add these Render environment variables:
	1. `DATABASE_URL`
	2. `ADMIN_TOKEN`
	3. `ADMIN_EMAIL=admin@example.com`
	4. `ADMIN_PASSWORD=replace-with-a-strong-admin-password`
	5. `API_BASE_URL=https://api.ppoint.online`
	6. `FRONTEND_URL=https://ppoint.online`
	7. `NODE_ENV=production`
	8. `USE_IN_MEMORY_DB=false`
	9. `INIT_DB_ON_START=false`
	10. `GRID_SIZE=20`
	11. `PROXIMITY_RADIUS=15`
6. Add the custom domain `api.ppoint.online`.

## Database Deployment: Supabase

The backend reads the database connection from `process.env.DATABASE_URL` in [backend/src/config/database.js](backend/src/config/database.js).

Supabase connection string format:

```text
postgresql://postgres.PROJECT_REF:YOUR_PASSWORD@aws-0-REGION.pooler.supabase.com:6543/postgres?sslmode=require
```

### Supabase steps

1. Create a free Supabase project.
2. Enable the `postgis` extension in Supabase.
3. Open the SQL Editor and run [database/schema.sql](database/schema.sql).
4. Copy the Supabase connection string into `DATABASE_URL` on Render.

## Domain Configuration

Configure these production domains:

1. Frontend: `ppoint.online`
2. Frontend: `www.ppoint.online`
3. Backend API: `api.ppoint.online`

Point the frontend domains to Vercel and the API domain to Render using the DNS values shown in each platform dashboard.

## Scaling Notes

- Use Redis for shared rate limits (`REDIS_URL`) and for session management.
- Run `npm run test:postgis` in staging CI with PostgreSQL + PostGIS installed.
- Implement read replicas for the database.
- Use a CDN for static assets.

## Overview

This implementation includes the grid-based addressing flow, proximity detection, an admin dashboard, and a Docker-based deployment path for future expansion.