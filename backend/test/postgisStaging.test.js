/**
 * Isolated PostGIS staging test.
 * Starts a private PostgreSQL 16 + PostGIS 3 cluster, applies the full
 * database/schema.sql and every migration, then tests address generation,
 * spatial queries, geometry, entrance locations, distance, spatial indexes,
 * address lookup, bulk resolution, routing, agent applications, government
 * portal, developer/admin flows, and subscription usage.
 *
 * Requires PostgreSQL binaries with PostGIS. Set POSTGIS_PG_BIN to the bin
 * directory (default: /tmp/phase4tools/pgpostgis/bin). The cluster uses a
 * temporary data directory and random port; it never touches production.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');
const repoDir = path.resolve(backendDir, '..');
const dataDir = path.join(backendDir, `.tmp-postgis-${process.pid}`);
const socketDir = path.join(backendDir, `.tmp-postgis-sock-${process.pid}`);
const logFile = path.join(dataDir, 'postgres.log');
const pgBin = process.env.POSTGIS_PG_BIN || '/tmp/phase4tools/pgpostgis/bin';
const pgLib = path.resolve(pgBin, '..', 'lib');

const getFreePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

let port;
let connectionString;
let adminPool;
let pool;
let server;
let baseUrl;
let realFetch;
let adminToken;
let developerEmail;
let developerPassword;
let developerApiKey;
let generatedCode;
let generatedAddressId;

const request = async (urlPath, { method = 'GET', token, apiKey, body } = {}) => {
  const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['X-API-Key'] = apiKey;
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, headers: response.headers, body: payload };
};

before(async () => {
  try {
    await fs.access(path.join(pgBin, 'initdb'));
    await fs.access(path.join(pgBin, 'pg_ctl'));
  } catch {
    throw new Error(`PostGIS PostgreSQL binaries not found in ${pgBin}. Set POSTGIS_PG_BIN.`);
  }

  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  await fs.mkdir(socketDir, { recursive: true });
  const toolEnv = {
    ...process.env,
    PATH: `${pgBin}:${process.env.PATH || ''}`,
    LD_LIBRARY_PATH: `${pgLib}:${process.env.LD_LIBRARY_PATH || ''}`,
  };
  const run = (command, args, label) => {
    const result = spawnSync(command, args, { env: toolEnv, encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`${label} failed (${result.status}): ${result.stderr || result.stdout}`);
    }
    return result.stdout;
  };

  run(path.join(pgBin, 'initdb'), ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'], 'initdb');
  port = await getFreePort();
  run(path.join(pgBin, 'pg_ctl'), ['-D', dataDir, '-l', logFile, '-o', `-p ${port} -k ${socketDir} -h 127.0.0.1`, '-w', 'start'], 'pg_ctl start');

  adminPool = new pg.Client({ connectionString: `postgres://postgres@127.0.0.1:${port}/postgres` });
  await adminPool.connect();
  await adminPool.query('CREATE DATABASE ppoint_postgis_staging');
  await adminPool.end();
  adminPool = null;

  connectionString = `postgres://postgres@127.0.0.1:${port}/ppoint_postgis_staging`;
  const setup = new pg.Client({ connectionString });
  await setup.connect();
  try {
    await setup.query('CREATE EXTENSION IF NOT EXISTS postgis');
    const schemaSql = await fs.readFile(path.join(repoDir, 'database/schema.sql'), 'utf8');
    await setup.query(schemaSql);
  } finally {
    await setup.end();
  }

  const { runMigrations } = await import('../src/scripts/migrateDatabase.js');
  const migrationResult = await runMigrations({ connectionString });
  assert.deepEqual(migrationResult.applied, ['001_api_platform.sql', '002_password_reset_hardening.sql', '003_landmarks.sql']);

  // Minimal geography fixture: Ikorodu city boundary polygon.
  const seed = new pg.Client({ connectionString });
  await seed.connect();
  try {
    await seed.query(`
      INSERT INTO continents (name, code) VALUES ('Africa', 'AF');
      INSERT INTO countries (continent_id, country_name, country_code, name, code, is_active)
      VALUES (1, 'Nigeria', 'NG', 'Nigeria', 'NG', true);
      INSERT INTO states (country_id, state_name, state_code, is_active)
      VALUES (1, 'Lagos', 'LAG', true);
      INSERT INTO cities (city_name, city_code, state_id, country_id, min_latitude, max_latitude, min_longitude, max_longitude, boundary, is_active)
      VALUES (
        'Ikorodu', 'IKD', 1, 1, 6.50, 6.70, 3.25, 3.45,
        ST_GeomFromText('POLYGON((3.25 6.50, 3.45 6.50, 3.45 6.70, 3.25 6.70, 3.25 6.50))', 4326),
        true
      );
    `);
  } finally {
    await seed.end();
  }

  process.env.NODE_ENV = 'test';
  process.env.USE_IN_MEMORY_DB = 'false';
  process.env.INIT_DB_ON_START = 'false';
  process.env.DATABASE_URL = connectionString;
  process.env.ADMIN_EMAIL = 'admin@postgis.local';
  process.env.ADMIN_PASSWORD = 'PostgisAdminPass123!';
  process.env.PUBLIC_APP_URL = 'http://127.0.0.1';
  delete process.env.REDIS_URL;

  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const target = String(url);
    if (target.includes('router.project-osrm.org')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 'Ok',
          routes: [{
            geometry: { coordinates: [[3.34889, 6.599475], [3.36, 6.61]] },
            distance: 1850,
            duration: 240,
            legs: [{
              steps: [{
                name: 'Ikorodu Road',
                distance: 200,
                duration: 30,
                maneuver: { type: 'depart', modifier: 'straight', location: [3.34889, 6.599475] },
              }],
            }],
          }],
        }),
      };
    }
    if (target.includes('overpass-api.de')) {
      return { ok: true, status: 200, json: async () => ({ elements: [] }) };
    }
    if (target.includes('nominatim') || target.includes('photon') || target.includes('mapbox') || target.includes('googleapis')) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    return realFetch(url, options);
  };

  const { default: app } = await import('../src/app.js');
  pool = (await import('../src/db/pool.js')).default;
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (realFetch) globalThis.fetch = realFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end().catch(() => {});
  try {
    const result = spawnSync(path.join(pgBin, 'pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop'], {
      env: { ...process.env, LD_LIBRARY_PATH: `${pgLib}:${process.env.LD_LIBRARY_PATH || ''}` },
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      spawnSync(path.join(pgBin, 'pg_ctl'), ['-D', dataDir, '-m', 'immediate', 'stop']);
    }
  } catch {
    // Ignore shutdown errors.
  }
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(socketDir, { recursive: true, force: true }).catch(() => {});
});

test('PostGIS staging integration', async (t) => {
  await t.test('PostGIS extension, geometry columns, and spatial indexes exist', async () => {
    const version = await pool.query('SELECT postgis_version() AS version');
    assert.match(version.rows[0].version, /^3\.\d+/);

    const columns = await pool.query(`
      SELECT f_table_name, f_geometry_column, type, srid
      FROM geometry_columns
      WHERE f_table_schema = 'public' AND f_table_name IN ('addresses', 'cities')
      ORDER BY f_table_name, f_geometry_column
    `);
    assert.ok(columns.rows.some((row) => row.f_table_name === 'addresses' && row.f_geometry_column === 'location' && Number(row.srid) === 4326));
    assert.ok(columns.rows.some((row) => row.f_table_name === 'cities' && row.f_geometry_column === 'boundary' && Number(row.srid) === 4326));

    const indexes = await pool.query(`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexdef ILIKE '%USING gist%'
    `);
    const names = indexes.rows.map((row) => row.indexname);
    assert.ok(names.includes('idx_addresses_location'), 'addresses GiST index must exist');
    assert.ok(names.includes('idx_cities_boundary'), 'cities GiST index must exist');

    // Spatial query on the city boundary uses ST_Contains.
    const city = await pool.query(`
      SELECT city_code FROM cities
      WHERE ST_Contains(boundary, ST_SetSRID(ST_MakePoint(3.34889, 6.599475), 4326))
    `);
    assert.equal(city.rows[0]?.city_code, 'IKD');
  });

  await t.test('developer account, payment approval, and admin session work on PostGIS database', async () => {
    adminToken = (await request('/api/admin/auth/login', {
      method: 'POST',
      body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
    })).body.token;
    assert.ok(adminToken);

    developerEmail = `postgis-${Date.now()}@test.local`;
    developerPassword = 'PostgisDevPass123!';
    const register = await request('/api/developers/register', {
      method: 'POST',
      body: {
        companyName: 'PostGIS Logistics Ltd',
        website: 'https://postgis.example',
        email: developerEmail,
        password: developerPassword,
        planSlug: 'growth',
        billingCountry: 'NG',
      },
    });
    assert.equal(register.status, 201, JSON.stringify(register.body));
    developerApiKey = register.body.data.api_key;
    const developerToken = (await request('/api/developers/login', {
      method: 'POST',
      body: { email: developerEmail, password: developerPassword },
    })).body.data.token;

    const payment = await request('/api/developers/payments', {
      method: 'POST',
      token: developerToken,
      body: { planSlug: 'growth', paymentMethod: 'bank_transfer', proofReference: 'POSTGIS-REF-1' },
    });
    assert.equal(payment.status, 201, JSON.stringify(payment.body));
    const review = await request(`/api/admin/payments/${payment.body.data.id}/review`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'approved' },
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
  });

  await t.test('address generation stores PostGIS geometry, coordinates, and entrance location', async () => {
    const create = await request('/api/v1/addresses', {
      method: 'POST',
      apiKey: developerApiKey,
      body: {
        latitude: 6.599475,
        longitude: 3.34889,
        building_name: 'PostGIS Test Building',
        landmark: 'PostGIS Landmark',
        street_name: 'Ikorodu Road',
        place_type: 'Business',
        entrance_label: 'Main gate',
        entrance_latitude: 6.59952,
        entrance_longitude: 3.34895,
      },
    });
    assert.equal(create.status, 201, JSON.stringify(create.body));
    generatedCode = create.body.data.ppoint_code;
    assert.match(generatedCode, /^PPT-NG-LAG-IKD-/);
    assert.equal(create.body.data.building_name, 'PostGIS Test Building');
    assert.equal(Number(create.body.data.entrance_latitude), 6.59952);

    const row = await pool.query(
      `SELECT id, ppoint_code, ST_AsText(location) AS location_text, ST_SRID(location) AS srid,
              ST_X(location) AS lng, ST_Y(location) AS lat,
              entrance_latitude, entrance_longitude, city_code
       FROM addresses WHERE ppoint_code = $1`,
      [generatedCode]
    );
    assert.equal(row.rows.length, 1);
    generatedAddressId = row.rows[0].id;
    assert.equal(Number(row.rows[0].srid), 4326);
    assert.match(row.rows[0].location_text, /^POINT\(3\.34889 6\.599475\)$/);
    assert.equal(Number(row.rows[0].lng), 3.34889);
    assert.equal(Number(row.rows[0].lat), 6.599475);
    assert.equal(Number(row.rows[0].entrance_latitude), 6.59952);
    assert.equal(Number(row.rows[0].entrance_longitude), 3.34895);
    assert.equal(row.rows[0].city_code, 'IKD');

    // Geometry distance and proximity query.
    const distance = await pool.query(
      `SELECT ST_Distance(location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS meters
       FROM addresses WHERE id = $3`,
      [3.34889, 6.599475, generatedAddressId]
    );
    assert.ok(Number(distance.rows[0].meters) < 1, 'same point distance must be under 1 meter');

    const farDistance = await pool.query(
      `SELECT ST_Distance(location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS meters
       FROM addresses WHERE id = $3`,
      [3.36, 6.61, generatedAddressId]
    );
    assert.ok(Number(farDistance.rows[0].meters) > 1000, 'distance to a far point must be over 1 km');

    const nearby = await pool.query(
      `SELECT ppoint_code FROM addresses
       WHERE ST_DWithin(location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
       ORDER BY ST_Distance(location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)`,
      [3.34890, 6.59948, 50]
    );
    assert.ok(nearby.rows.some((item) => item.ppoint_code === generatedCode));

    // Planner can use the GiST index for a spatial filter.
    await pool.query('SET enable_seqscan = off');
    const explain = await pool.query(
      'EXPLAIN SELECT * FROM addresses WHERE ST_DWithin(location::geography, ST_SetSRID(ST_MakePoint(3.34889, 6.599475), 4326)::geography, 100)'
    );
    const planText = explain.rows.map((item) => item['QUERY PLAN']).join('\n');
    assert.match(planText, /idx_addresses_location_geography|Index Scan|Bitmap Index Scan/i);
  });

  await t.test('nearby lookup returns the existing P-Point and updates details', async () => {
    const duplicate = await request('/api/v1/addresses', {
      method: 'POST',
      apiKey: developerApiKey,
      body: {
        latitude: 6.599476,
        longitude: 3.348891,
        building_name: 'PostGIS Test Building Updated',
        landmark: 'Updated Landmark',
      },
    });
    assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.data.is_existing, true);
    assert.equal(duplicate.body.data.ppoint_code, generatedCode);
    assert.equal(duplicate.body.data.building_name, 'PostGIS Test Building Updated');
    const count = await pool.query('SELECT COUNT(*)::int AS total FROM addresses');
    assert.equal(count.rows[0].total, 1, 'proximity check must not create a duplicate address');
  });

  await t.test('geographic regression keeps SRID 4326, longitude/latitude order, distances, and radius filtering', async () => {
    const row = await pool.query(
      `SELECT ST_SRID(location) AS srid, ST_IsValid(location) AS valid,
              ST_X(location) AS lng, ST_Y(location) AS lat
       FROM addresses WHERE id = $1`,
      [generatedAddressId]
    );
    assert.equal(Number(row.rows[0].srid), 4326);
    assert.equal(row.rows[0].valid, true);
    assert.ok(Math.abs(Number(row.rows[0].lng) - 3.34889) < 1e-6, 'longitude must stay in the X coordinate');
    assert.ok(Math.abs(Number(row.rows[0].lat) - 6.599475) < 1e-6, 'latitude must stay in the Y coordinate');

    const far = await pool.query(
      `SELECT ST_Distance(location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS meters
       FROM addresses WHERE id = $3`,
      [3.36, 6.61, generatedAddressId]
    );
    const farMeters = Number(far.rows[0].meters);
    assert.ok(farMeters > 1500 && farMeters < 2000, `expected about 1.7 km, got ${farMeters} m`);

    // A radius around a far point must exclude the stored address.
    const excluded = await pool.query(
      `SELECT COUNT(*)::int AS total FROM addresses
       WHERE ST_DWithin(location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)`,
      [3.36, 6.61, 100]
    );
    assert.equal(excluded.rows[0].total, 0);

    // A 50 m radius around the stored point must include exactly this address.
    const included = await pool.query(
      `SELECT COUNT(*)::int AS total FROM addresses
       WHERE ST_DWithin(location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)`,
      [3.34890, 6.59948, 50]
    );
    assert.equal(included.rows[0].total, 1);
  });

  await t.test('address resolution, public lookup, and bulk resolve work with PostGIS rows', async () => {
    const resolved = await request(`/api/v1/addresses/${generatedCode}`, { apiKey: developerApiKey });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    assert.equal(resolved.body.data.ppoint_code, generatedCode);
    assert.equal(resolved.body.data.building_name, 'PostGIS Test Building Updated');
    assert.equal(Number(resolved.body.data.latitude), 6.599475);
    assert.equal(Number(resolved.body.data.longitude), 3.34889);

    const publicLookup = await request(`/api/address/${generatedCode}`);
    assert.equal(publicLookup.status, 200, JSON.stringify(publicLookup.body));
    assert.equal(publicLookup.body.data.ppoint_code, generatedCode);

    const search = await request(`/api/address/search?q=${generatedCode}`);
    assert.equal(search.status, 200);
    assert.equal(search.body.data.ppoint_code, generatedCode);

    const bulk = await request('/api/v1/bulk/resolve', {
      method: 'POST',
      apiKey: developerApiKey,
      body: { codes: [generatedCode, 'PPT-NG-LAG-IKD-NOPE00'] },
    });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
    assert.equal(bulk.body.data.requested, 2);
    assert.equal(bulk.body.data.found, 1);
    assert.equal(bulk.body.data.results[0].address.ppoint_code, generatedCode);
    assert.equal(bulk.body.data.results[1].success, false);
  });

  await t.test('routing and navigation use the P-Point coordinates', async () => {
    const route = await request('/api/v1/route', {
      method: 'POST',
      apiKey: developerApiKey,
      body: { start_lat: 6.599475, start_lng: 3.34889, end_lat: 6.61, end_lng: 3.36, mode: 'driving-car' },
    });
    assert.equal(route.status, 200, JSON.stringify(route.body));
    assert.equal(route.body.data.distance, 1850);
    assert.equal(route.body.data.duration, 240);
    assert.equal(route.body.data.source, 'osrm');
    assert.ok(Array.isArray(route.body.data.polyline));
    assert.ok(Array.isArray(route.body.data.steps));
    assert.equal(route.body.data.steps[0].instruction, 'Head towards destination onto Ikorodu Road');

    const logistics = await request('/api/v1/logistics/verify', {
      method: 'POST',
      apiKey: developerApiKey,
      body: { code: generatedCode, destination_lat: 6.61, destination_lng: 3.36 },
    });
    assert.equal(logistics.status, 200, JSON.stringify(logistics.body));
    assert.equal(logistics.body.data.verified, true);
    assert.ok(logistics.body.data.navigation_url);
  });

  await t.test('agent applications, government portal, and admin dashboard use the PostGIS database', async () => {
    const application = await request('/api/agent-applications', {
      method: 'POST',
      body: {
        userId: null,
        name: 'PostGIS Field Agent',
        email: 'agent@postgis.local',
        phone: '+2348000000000',
        country: 'Nigeria',
        state: 'Lagos',
        experience: 4,
        references: 'Lagos Chamber of Commerce\nLocal Community Leader',
        documents: [],
      },
    });
    assert.equal(application.status, 201, JSON.stringify(application.body));

    const unauthenticated = await request('/api/agent-applications?status=pending');
    assert.equal(unauthenticated.status, 401);

    const applications = await request('/api/agent-applications?status=pending', { token: adminToken });
    assert.equal(applications.status, 200);
    assert.ok(JSON.stringify(applications.body).includes('PostGIS Field Agent'));

    const countries = await request('/api/government-portal/countries');
    assert.equal(countries.status, 200, JSON.stringify(countries.body));

    const stats = await request('/api/government-portal/stats');
    assert.equal(stats.status, 200, JSON.stringify(stats.body));

    const protectedGovernment = await request('/api/government/stats');
    assert.equal(protectedGovernment.status, 401, 'admin government routes must reject anonymous access');

    const overview = await request('/api/admin/overview', { token: adminToken });
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    assert.equal(overview.body.data.total_addresses, 1);
    assert.equal(overview.body.data.active_developers, 1);

    const adminAddresses = await request('/api/admin/addresses', { token: adminToken });
    assert.equal(adminAddresses.status, 200);
    assert.ok(adminAddresses.body.data.some((item) => item.ppoint_code === generatedCode));

    const mapData = await request('/api/admin/map-data', { token: adminToken });
    assert.equal(mapData.status, 200);
    assert.ok(mapData.body.data.some((item) => item.ppoint_code === generatedCode));

    const developerDashboard = await request('/api/developers/dashboard', {
      token: (await request('/api/developers/login', { method: 'POST', body: { email: developerEmail, password: developerPassword } })).body.data.token,
    });
    assert.equal(developerDashboard.status, 200);
    assert.ok(developerDashboard.body.data.usage.request_count >= 5, 'API usage must track PostGIS API calls');
    assert.ok(developerDashboard.body.data.analytics.total_requests >= 5);
  });
});
