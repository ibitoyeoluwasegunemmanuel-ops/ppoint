import express from 'express';
import pool from '../db/pool.js';
import { platformService } from '../data/platformService.js';
import { distributedRateLimit } from '../services/rateLimitService.js';
import { inMemoryStore } from '../data/inMemoryStore.js';
import { adminAuth, requireAdminPermission } from '../middleware/adminAuth.js';
import Address from '../models/Address.js';
import { runAutoBuildingDetection } from '../services/autoBuildingDetectionService.js';

const router = express.Router();

const ok = (res, data, message = 'OK', status = 200, extras = {}) => res.status(status).json({
  status: 'success',
  success: true,
  message,
  data,
  ...extras,
});

const fail = (res, status, message, code = null) => res.status(status).json({
  status: 'error',
  success: false,
  error: message,
  message,
  ...(code ? { code } : {}),
});

const loginLimiter = distributedRateLimit({
  name: 'admin-login',
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => `${req.ip || req.socket?.remoteAddress || 'unknown'}:${String(req.body?.email || '').trim().toLowerCase()}`,
  message: 'Too many login attempts. Try again later.',
});

const authResetLimiter = distributedRateLimit({
  name: 'admin-password-reset',
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: 'Too many password reset attempts. Try again later.',
});

const escapeCsv = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;

// ─── Public admin auth routes ────────────────────────────────────────────────

router.post('/auth/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return fail(res, 400, 'Email and password are required');
    }

    const admin = await platformService.authenticateAdmin(email, password);
    if (!admin) {
      return fail(res, 401, 'Invalid admin email or password');
    }

    const token = await platformService.createAdminSession(admin.id);
    const profile = await platformService.getAdminBySession(token);
    return res.json({
      status: 'success',
      success: true,
      message: 'Admin login successful',
      token,
      user: profile,
      data: { token, admin: profile },
    });
  } catch (error) {
    console.error('Admin login failed:', error.message);
    return fail(res, 500, 'Admin login failed');
  }
});

router.post('/auth/forgot-password', authResetLimiter, async (req, res) => {
  try {
    res.json(await platformService.createPasswordResetToken(req.body?.email));
  } catch (error) {
    fail(res, error.status || 400, error.message);
  }
});

router.post('/auth/reset-password', authResetLimiter, async (req, res) => {
  try {
    res.json(await platformService.resetPassword(req.body?.token, req.body?.password));
  } catch (error) {
    fail(res, error.status || 400, error.message);
  }
});

router.post('/auth/logout', adminAuth, async (req, res, next) => {
  try {
    await platformService.revokeAdminSession(req.adminToken);
    ok(res, {}, 'Admin logged out');
  } catch (error) {
    next(error);
  }
});

router.get('/auth/me', adminAuth, (req, res) => {
  ok(res, req.admin, 'Admin profile loaded');
});

// ─── Everything below requires a valid admin session ─────────────────────────

router.use(adminAuth);

const requireScope = (permission) => (req, res, next) => {
  const current = req.admin;
  if (!current) {
    return fail(res, 401, 'Unauthorized admin session');
  }
  return requireAdminPermission(permission)(req, res, next);
};

router.get('/overview', requireScope('overview'), async (req, res) => {
  try {
    const [platform, payments] = await Promise.all([
      platformService.getOverview(),
      platformService.listPayments(),
    ]);
    const agents = inMemoryStore.isEnabled() && inMemoryStore.listAgents ? inMemoryStore.listAgents() : [];
    const totalRevenue = (payments || [])
      .filter((payment) => payment.status === 'approved')
      .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);

    ok(res, {
      ...platform,
      totalAgents: agents.length,
      totalRevenue,
    });
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

router.get('/system-stats', requireScope('overview'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      const [overview, payments] = await Promise.all([
        platformService.getOverview(),
        platformService.listPayments(),
      ]);
      return ok(res, {
        total_users: 0,
        approved_agents: (inMemoryStore.listAgents() || []).length,
        resolved_incidents: 0,
        total_revenue: (payments || []).filter((item) => item.status === 'approved').reduce((sum, item) => sum + Number(item.amount || 0), 0),
        total_addresses: overview.total_addresses,
        active_developers: overview.active_developers,
      });
    }

    const stats = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM user_profiles) as total_users,
        (SELECT COUNT(*) FROM agent_applications WHERE status = 'approved') as approved_agents,
        (SELECT COUNT(*) FROM emergency_incidents WHERE status = 'closed') as resolved_incidents,
        (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE status = 'completed') as total_revenue
    `);
    return ok(res, stats.rows[0]);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.get('/users', requireScope('overview'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      return ok(res, []);
    }
    const result = await pool.query('SELECT id, email, tier, status, created_at FROM user_profiles ORDER BY created_at DESC LIMIT 100');
    return ok(res, result.rows);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

// ─── Addresses, registry, moderation, businesses, agents ─────────────────────

const listAddressRecords = async (query = '') => {
  if (inMemoryStore.isEnabled()) {
    const records = query ? inMemoryStore.searchAddresses(query) : inMemoryStore.getAddresses({});
    return records.map((address) => ({ ...address, is_active: address.is_active !== false }));
  }
  const result = query
    ? await pool.query(`SELECT * FROM addresses WHERE COALESCE(ppoint_code, code) ILIKE $1 OR COALESCE(building_name, '') ILIKE $1 OR COALESCE(landmark, '') ILIKE $1 ORDER BY created_at DESC LIMIT 200`, [`%${query}%`])
    : await pool.query('SELECT * FROM addresses ORDER BY created_at DESC LIMIT 200');
  return result.rows;
};

router.get('/addresses', requireScope('addresses'), async (req, res) => {
  try {
    const records = await listAddressRecords(String(req.query.q || '').trim());
    ok(res, records);
  } catch (error) {
    fail(res, 500, error.message);
  }
});

router.get('/map-data', requireScope('addresses'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      return ok(res, inMemoryStore.getAdminMapData());
    }
    const result = await pool.query('SELECT id, ppoint_code, latitude, longitude, place_type, building_name, confidence_score, moderation_status FROM addresses WHERE latitude IS NOT NULL AND longitude IS NOT NULL LIMIT 500');
    return ok(res, result.rows);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.patch('/addresses/:id/status', requireScope('addresses'), async (req, res) => {
  try {
    const isActive = req.body?.isActive ?? req.body?.is_active;
    if (typeof isActive !== 'boolean') {
      return fail(res, 400, 'isActive boolean is required');
    }
    if (inMemoryStore.isEnabled()) {
      const updated = inMemoryStore.updateAddressStatus(req.params.id, isActive);
      if (!updated) return fail(res, 404, 'Address not found');
      return ok(res, updated, 'Address status updated');
    }
    const result = await pool.query('UPDATE addresses SET is_active = $1, moderation_status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 RETURNING *', [isActive, isActive ? 'active' : 'disabled', req.params.id]);
    if (!result.rows[0]) return fail(res, 404, 'Address not found');
    return ok(res, result.rows[0], 'Address status updated');
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

const mapAddressUpdatePayload = (body = {}) => {
  const mapped = {};
  const pairs = [
    ['building_name', body.buildingName ?? body.building_name],
    ['house_number', body.houseNumber ?? body.house_number],
    ['street_name', body.streetName ?? body.street_name],
    ['community_name', body.communityName ?? body.community_name],
    ['landmark', body.landmark],
    ['street_description', body.streetDescription ?? body.street_description],
    ['description', body.description],
    ['district', body.district],
    ['building_polygon_id', body.buildingPolygonId ?? body.building_polygon_id],
    ['phone_number', body.phoneNumber ?? body.phone_number],
    ['place_type', body.placeType ?? body.place_type],
    ['custom_place_type', body.customPlaceType ?? body.custom_place_type],
    ['entrance_label', body.entranceLabel ?? body.entrance_label],
    ['entrance_latitude', body.entranceLatitude ?? body.entrance_latitude],
    ['entrance_longitude', body.entranceLongitude ?? body.entrance_longitude],
    ['confidence_score', body.confidenceScore ?? body.confidence_score],
    ['moderation_status', body.moderationStatus ?? body.moderation_status],
    ['address_type', body.addressType ?? body.address_type],
  ];
  pairs.forEach(([key, value]) => {
    if (value !== undefined) {
      mapped[key] = value;
    }
  });
  return mapped;
};

router.patch('/addresses/:id', requireScope('addresses'), async (req, res) => {
  try {
    const updated = await Address.updateDetails(req.params.id, mapAddressUpdatePayload(req.body));
    if (!updated) return fail(res, 404, 'Address not found');
    ok(res, updated, 'Address updated');
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

router.delete('/addresses/:id', requireScope('addresses'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      const deleted = inMemoryStore.deleteAddress(req.params.id);
      if (!deleted) return fail(res, 404, 'Address not found');
      return ok(res, deleted, 'Address deleted');
    }
    const result = await pool.query('DELETE FROM addresses WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rows[0]) return fail(res, 404, 'Address not found');
    return ok(res, result.rows[0], 'Address deleted');
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.get('/moderation', requireScope('moderation'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      return ok(res, inMemoryStore.getModerationQueues());
    }
    const [reported, lowConfidence] = await Promise.all([
      pool.query("SELECT * FROM addresses WHERE moderation_status IN ('reported', 'flagged', 'suspicious') ORDER BY created_at DESC LIMIT 200"),
      pool.query('SELECT * FROM addresses WHERE confidence_score < 60 ORDER BY created_at DESC LIMIT 200'),
    ]);
    return ok(res, {
      reported_addresses: reported.rows.filter((item) => item.moderation_status === 'reported'),
      suspicious_activity: reported.rows.filter((item) => item.moderation_status !== 'reported'),
      low_confidence_addresses: lowConfidence.rows,
      unverified_buildings: [],
      pending_business_verification: [],
    });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.get('/businesses', requireScope('businesses'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      return ok(res, inMemoryStore.listBusinesses({ status: req.query.status, code: req.query.code }));
    }
    const result = await pool.query('SELECT * FROM businesses ORDER BY created_at DESC LIMIT 200');
    return ok(res, result.rows);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.patch('/businesses/:id/status', requireScope('businesses'), async (req, res) => {
  try {
    const status = String(req.body?.status || '').trim();
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      return fail(res, 400, 'status must be approved, rejected, or pending');
    }
    if (inMemoryStore.isEnabled()) {
      const updated = inMemoryStore.updateBusinessStatus(req.params.id, status);
      if (!updated) return fail(res, 404, 'Business not found');
      return ok(res, updated, 'Business status updated');
    }
    const result = await pool.query('UPDATE businesses SET status = $1, reviewed_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *', [status, req.params.id]);
    if (!result.rows[0]) return fail(res, 404, 'Business not found');
    return ok(res, result.rows[0], 'Business status updated');
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.get('/agents', requireScope('agents'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      return ok(res, inMemoryStore.listAgents());
    }
    const result = await pool.query('SELECT * FROM field_agents ORDER BY created_at DESC LIMIT 200');
    return ok(res, result.rows);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.get('/registry', requireScope('registry'), async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    if (inMemoryStore.isEnabled()) {
      return ok(res, inMemoryStore.getNationalAddresses(query));
    }
    const result = query
      ? await pool.query('SELECT * FROM national_addresses WHERE ppoint_code ILIKE $1 OR building_name ILIKE $1 OR city ILIKE $1 LIMIT 200', [`%${query}%`])
      : await pool.query('SELECT * FROM national_addresses ORDER BY created_at DESC LIMIT 200');
    return ok(res, result.rows);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.patch('/registry/:id', requireScope('registry'), async (req, res) => {
  try {
    const body = req.body || {};
    if (inMemoryStore.isEnabled()) {
      const updated = inMemoryStore.updateNationalAddress(req.params.id, {
        country: body.country,
        state: body.state,
        city: body.city,
        district: body.district,
        street_or_landmark: body.street_or_landmark ?? body.streetOrLandmark,
        latitude: body.latitude,
        longitude: body.longitude,
        building_name: body.building_name ?? body.buildingName,
        verified_status: body.verified_status ?? body.verifiedStatus,
      });
      if (!updated) return fail(res, 404, 'Registry record not found');
      return ok(res, updated, 'Registry record updated');
    }
    const result = await pool.query(
      `UPDATE national_addresses SET
        country = COALESCE($1, country), state = COALESCE($2, state), city = COALESCE($3, city),
        district = COALESCE($4, district), street_or_landmark = COALESCE($5, street_or_landmark),
        latitude = COALESCE($6, latitude), longitude = COALESCE($7, longitude),
        building_name = COALESCE($8, building_name), verified_status = COALESCE($9, verified_status)
       WHERE id = $10 RETURNING *`,
      [body.country ?? null, body.state ?? null, body.city ?? null, body.district ?? null, body.street_or_landmark ?? null, body.latitude ?? null, body.longitude ?? null, body.building_name ?? null, body.verified_status ?? null, req.params.id]
    );
    if (!result.rows[0]) return fail(res, 404, 'Registry record not found');
    return ok(res, result.rows[0], 'Registry record updated');
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.get('/registry/export', requireScope('registry'), async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    const records = inMemoryStore.isEnabled()
      ? inMemoryStore.getNationalAddresses(query)
      : (await pool.query('SELECT * FROM national_addresses ORDER BY created_at DESC LIMIT 5000')).rows;
    const header = ['ppoint_code', 'country', 'state', 'city', 'district', 'street_or_landmark', 'latitude', 'longitude', 'building_name', 'verified_status'];
    const lines = [header.join(',')].concat(records.map((record) => header.map((key) => escapeCsv(record[key])).join(',')));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="ppoint-registry.csv"');
    res.send(lines.join('\n'));
  } catch (error) {
    fail(res, 500, error.message);
  }
});

router.get('/dispatch', requireScope('dispatch'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      const dispatch = inMemoryStore.getDispatchOverview();
      return ok(res, {
        delivery_zones: (dispatch.delivery_zones || []).length,
        dispatch_agents: (dispatch.dispatch_agents || []).length,
        delivery_activity: (dispatch.delivery_activity || []).length,
        totals: dispatch.totals || {},
      });
    }
    const result = await pool.query('SELECT (SELECT COUNT(*) FROM field_agents) AS dispatch_agents, (SELECT COUNT(*) FROM addresses WHERE moderation_status = $1) AS delivery_activity', ['active']);
    const row = result.rows[0] || {};
    return ok(res, { delivery_zones: 0, dispatch_agents: Number(row.dispatch_agents || 0), delivery_activity: Number(row.delivery_activity || 0) });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

// ─── Developer platform: developers, plans, payments, usage, settings ────────

router.get('/developers', requireScope('developers'), async (req, res) => {
  try {
    ok(res, await platformService.listDevelopers());
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

router.patch('/developers/:id/status', requireScope('developers'), async (req, res) => {
  try {
    const updated = await platformService.setDeveloperStatus(req.params.id, String(req.body?.status || ''));
    if (!updated) return fail(res, 404, 'Developer not found');
    return ok(res, updated, 'Developer status updated');
  } catch (error) {
    return fail(res, error.status || 400, error.message);
  }
});

router.patch('/developers/:id/plan', requireScope('developers'), async (req, res) => {
  try {
    const planSlug = req.body?.planSlug || req.body?.plan_slug;
    const updated = await platformService.updateDeveloperPlan(req.params.id, planSlug);
    if (!updated) return fail(res, 404, 'Developer or plan not found');
    return ok(res, updated, 'Developer plan updated');
  } catch (error) {
    return fail(res, error.status || 400, error.message);
  }
});

router.post('/developers/:id/reset-usage', requireScope('developers'), async (req, res) => {
  try {
    const usage = await platformService.resetDeveloperUsage(req.params.id);
    if (!usage) return fail(res, 404, 'Developer not found');
    return ok(res, usage, 'Developer usage reset');
  } catch (error) {
    return fail(res, error.status || 500, error.message);
  }
});

router.post('/developers/:id/reset-api-key', requireScope('developers'), async (req, res) => {
  try {
    const updated = await platformService.resetDeveloperApiKey(req.params.id);
    if (!updated) return fail(res, 404, 'Developer not found');
    return ok(res, updated, 'API key rotated. The new key is shown once.');
  } catch (error) {
    return fail(res, error.status || 500, error.message);
  }
});

router.get('/api-usage', requireScope('usage'), async (req, res) => {
  try {
    ok(res, await platformService.listUsage());
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

router.get('/api-usage/analytics', requireScope('usage'), async (req, res) => {
  try {
    const days = Number(req.query.days) || 30;
    const [usage, analytics] = await Promise.all([
      platformService.listUsage(),
      platformService.getAdminUsageAnalytics({ days }),
    ]);
    ok(res, { usage, analytics });
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

router.get('/enterprise-requests', requireScope('developers'), async (req, res) => {
  try {
    ok(res, await platformService.listEnterpriseRequests());
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

router.patch('/enterprise-requests/:id', requireScope('developers'), async (req, res) => {
  try {
    const updated = await platformService.reviewEnterpriseRequest(req.params.id, {
      status: req.body?.status,
      adminNotes: req.body?.adminNotes ?? req.body?.admin_notes,
      adminEmail: req.admin.email,
    });
    if (!updated) return fail(res, 404, 'Enterprise request not found');
    return ok(res, updated, 'Enterprise request updated');
  } catch (error) {
    return fail(res, error.status || 400, error.message);
  }
});

router.get('/plans', requireScope('plans'), async (req, res) => {
  try {
    ok(res, await platformService.getPlans());
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

router.post('/plans', requireScope('plans'), async (req, res) => {
  try {
    const plan = await platformService.createPlan(req.body || {});
    res.status(201).json({ status: 'success', success: true, message: 'Plan created', data: plan });
  } catch (error) {
    fail(res, error.status || 400, error.message);
  }
});

router.patch('/plans/:id', requireScope('plans'), async (req, res) => {
  try {
    const plan = await platformService.updatePlan(req.params.id, req.body || {});
    if (!plan) return fail(res, 404, 'Plan not found');
    return ok(res, plan, 'Plan updated');
  } catch (error) {
    return fail(res, error.status || 400, error.message);
  }
});

router.delete('/plans/:id', requireScope('plans'), async (req, res) => {
  try {
    const plan = await platformService.deletePlan(req.params.id);
    if (!plan) return fail(res, 404, 'Plan not found');
    return ok(res, plan, 'Plan deactivated');
  } catch (error) {
    return fail(res, error.status || 500, error.message);
  }
});

router.get('/payments', requireScope('payments'), async (req, res) => {
  try {
    ok(res, await platformService.listPayments());
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

const reviewPaymentHandler = async (req, res) => {
  try {
    const payment = await platformService.reviewPayment(req.params.id, String(req.body?.status || ''), req.admin.email);
    if (!payment) return fail(res, 404, 'Payment not found');
    return ok(res, payment, 'Payment reviewed');
  } catch (error) {
    return fail(res, error.status || 400, error.message);
  }
};

router.patch('/payments/:id', requireScope('payments'), reviewPaymentHandler);
router.patch('/payments/:id/review', requireScope('payments'), reviewPaymentHandler);

router.get('/settings', requireScope('settings'), async (req, res) => {
  try {
    ok(res, await platformService.getSettings());
  } catch (error) {
    fail(res, error.status || 500, error.message);
  }
});

const updateSettingsHandler = async (req, res) => {
  try {
    ok(res, await platformService.updateSettings(req.body || {}), 'Settings saved');
  } catch (error) {
    fail(res, error.status || 400, error.message);
  }
};

router.post('/settings', requireScope('settings'), updateSettingsHandler);
router.patch('/settings', requireScope('settings'), updateSettingsHandler);

// Auto building detection: scans building candidates for a city or coordinate.
router.post('/building-detections/run', requireScope('addresses'), async (req, res) => {
  try {
    const body = req.body || {};
    const cityCode = body.cityCode ?? body.city_code;
    const latitude = body.latitude === undefined || body.latitude === null ? undefined : Number(body.latitude);
    const longitude = body.longitude === undefined || body.longitude === null ? undefined : Number(body.longitude);
    const radiusMeters = body.radiusMeters ?? body.radius_meters;
    const limit = body.limit;

    if (!cityCode && (latitude === undefined || longitude === undefined || Number.isNaN(latitude) || Number.isNaN(longitude))) {
      return fail(res, 400, 'cityCode or latitude/longitude is required');
    }

    const result = await runAutoBuildingDetection({
      cityCode,
      latitude,
      longitude,
      radiusMeters: radiusMeters === undefined ? undefined : Number(radiusMeters),
      limit: limit === undefined ? undefined : Number(limit),
      createdBy: `Admin ${req.admin.email}`,
    });
    return ok(res, result, 'Auto building detection completed', 201);
  } catch (error) {
    return fail(res, error.status || 500, error.message);
  }
});

// ─── Staff accounts ──────────────────────────────────────────────────────────

router.get('/staff', requireScope('settings'), async (req, res) => {
  try {
    if (inMemoryStore.isEnabled()) {
      return ok(res, inMemoryStore.getStaffAccounts());
    }
    const result = await pool.query('SELECT * FROM staff_accounts ORDER BY created_at DESC');
    return ok(res, result.rows);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

router.post('/staff', requireScope('settings'), async (req, res) => {
  try {
    const body = req.body || {};
    const fullName = body.fullName || body.full_name;
    const email = body.email;
    const role = body.role;
    const regionLevel = body.regionLevel || body.region_level || 'country';
    const regionId = body.regionId ?? body.region_id;
    const isEnabled = body.isEnabled ?? body.is_enabled ?? true;

    if (!fullName || !email || !role || !regionId) {
      return fail(res, 400, 'fullName, email, role, and regionId are required');
    }
    if (inMemoryStore.isEnabled()) {
      const staff = inMemoryStore.createStaffAccount({ fullName, email, role, regionLevel, regionId, isEnabled });
      return ok(res, staff, 'Staff account created', 201);
    }
    const result = await pool.query(
      'INSERT INTO staff_accounts (full_name, email, role, region_level, region_id, is_enabled) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [fullName, email, role, regionLevel, regionId, Boolean(isEnabled)]
    );
    return ok(res, result.rows[0], 'Staff account created', 201);
  } catch (error) {
    return fail(res, error.status || 400, error.message);
  }
});

export default router;
