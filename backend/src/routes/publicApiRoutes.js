/**
 * PPOINT public API (v1) for external platforms.
 * Authentication: X-API-Key header (or Authorization: Bearer pk_...).
 * Every request is authorized against the developer's plan, rate limit,
 * monthly quota, and API key scopes. Every request is logged for usage.
 */
import express from 'express';
import AddressService from '../services/addressService.js';
import { requireApiKey } from '../middleware/apiKeyAuth.js';
import { calculateAddressConfidence } from '../services/addressConfidenceService.js';
import { calculateRoute } from '../services/routeService.js';
import { platformService } from '../data/platformService.js';

const router = express.Router();

const API_ENDPOINTS = [
  { method: 'GET', path: '/api/v1/me', scope: 'any', description: 'Developer, plan, key, and current usage.' },
  { method: 'GET', path: '/api/v1/addresses/:code', scope: 'addresses:read', description: 'Resolve a P-Point code to coordinates and address details.' },
  { method: 'POST', path: '/api/v1/addresses', scope: 'addresses:write', description: 'Generate or enrich a P-Point for latitude and longitude.' },
  { method: 'GET', path: '/api/v1/confidence/:code', scope: 'addresses:read', description: 'Calculate the confidence score for a P-Point.' },
  { method: 'POST', path: '/api/v1/bulk/resolve', scope: 'bulk:read', description: 'Resolve up to 50 P-Point codes in one request.' },
  { method: 'POST', path: '/api/v1/route', scope: 'routes:read', description: 'Calculate route distance, duration, geometry, and steps.' },
  { method: 'POST', path: '/api/v1/logistics/verify', scope: 'logistics:read', description: 'Verify a P-Point for delivery and return a navigation link.' },
  { method: 'GET', path: '/api/v1/usage', scope: 'usage:read', description: 'Usage analytics and recent request logs.' },
];

const ok = (res, data, message = 'OK', status = 200) => res.status(status).json({
  status: 'success',
  success: true,
  message,
  data,
});

const fail = (res, status, code, message) => res.status(status).json({
  status: 'error',
  success: false,
  code,
  message,
});

const toPublicAddress = (address, code) => {
  const resolvedCode = address.ppoint_code || address.code || code;
  return {
    ppooint_code: resolvedCode,
    ppoint_code: resolvedCode,
    latitude: Number(address.latitude),
    longitude: Number(address.longitude),
    coordinates: `${Number(address.latitude)},${Number(address.longitude)}`,
    place_type: address.place_type || null,
    display_place_type: address.display_place_type || address.custom_place_type || address.place_type || null,
    building_name: address.building_name || null,
    landmark: address.landmark || null,
    street_name: address.street_name || null,
    house_number: address.house_number || null,
    community_name: address.community_name || null,
    district: address.district || null,
    street_description: address.street_description || address.description || null,
    city: address.city || null,
    state: address.state || null,
    country: address.country || null,
    phone_number: address.phone_number || null,
    confidence_score: Number(address.confidence_score || 0),
    entrance_label: address.entrance_label || null,
    entrance_latitude: address.entrance_latitude === null || address.entrance_latitude === undefined ? null : Number(address.entrance_latitude),
    entrance_longitude: address.entrance_longitude === null || address.entrance_longitude === undefined ? null : Number(address.entrance_longitude),
    navigation_points: Array.isArray(address.navigation_points) ? address.navigation_points : [],
    map_link: `https://maps.google.com/?q=${Number(address.latitude)},${Number(address.longitude)}`,
    share_url: `${process.env.PUBLIC_APP_URL || 'https://ppoint.online'}/p/${resolvedCode}`,
  };
};

const isValidLatitude = (value) => Number.isFinite(value) && value >= -90 && value <= 90;
const isValidLongitude = (value) => Number.isFinite(value) && value >= -180 && value <= 180;
const cleanString = (value, maxLength) => {
  if (value === undefined || value === null) {
    return undefined;
  }
  return String(value).trim().slice(0, maxLength);
};

router.get('/health', (req, res) => {
  res.json({ status: 'ok', api_version: 'v1', timestamp: new Date().toISOString() });
});

router.get('/', (req, res) => {
  res.json({
    status: 'success',
    success: true,
    data: {
      name: 'PPOINT API',
      version: 'v1',
      base_url: `${process.env.PUBLIC_APP_URL || 'https://ppoint.online'}/api/v1`,
      authentication: 'Send X-API-Key: pk_live_... (or Authorization: Bearer pk_live_...).',
      scopes: {
        'addresses:read': 'Resolve and inspect P-Point addresses.',
        'addresses:write': 'Generate and enrich P-Point addresses.',
        'routes:read': 'Calculate routes, distance, and ETA.',
        'logistics:read': 'Verify P-Points for delivery workflows.',
        'bulk:read': 'Resolve many P-Point codes per request.',
        'usage:read': 'Read your own usage and request logs.',
      },
      endpoints: API_ENDPOINTS,
    },
  });
});

router.get('/me', requireApiKey(null), (req, res) => {
  ok(res, {
    developer: req.api.developer,
    key: req.api.key,
    plan: req.api.plan,
    usage: req.api.usage,
    rate_limit: req.api.rateLimit,
  }, 'API key is valid');
});

router.get('/usage', requireApiKey('usage:read'), async (req, res) => {
  try {
    const days = Number(req.query.days) || 30;
    const analytics = await platformService.getUsageAnalytics(req.api.developer.id, { days });
    ok(res, {
      period_month: req.api.usage.month,
      request_count: req.api.usage.request_count,
      request_limit: req.api.usage.request_limit,
      remaining_requests: req.api.usage.remaining_requests,
      rate_limit: req.api.rateLimit,
      analytics,
    }, 'Usage loaded');
  } catch (error) {
    fail(res, error.status || 500, error.code || 'usage_failed', error.message);
  }
});

router.get('/addresses/:code', requireApiKey('addresses:read'), async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{4,40}$/.test(code)) {
    return fail(res, 400, 'invalid_code', 'A valid P-Point code is required.');
  }

  try {
    const address = await AddressService.getAddressInfo(code);
    return ok(res, toPublicAddress(address, code), 'P-Point resolved');
  } catch {
    return fail(res, 404, 'not_found', `P-Point code not found: ${code}`);
  }
});

router.post('/addresses', requireApiKey('addresses:write'), async (req, res) => {
  const latitude = Number(req.body.latitude ?? req.body.lat);
  const longitude = Number(req.body.longitude ?? req.body.lng);

  if (!isValidLatitude(latitude) || !isValidLongitude(longitude)) {
    return fail(res, 400, 'invalid_coordinates', 'latitude (-90 to 90) and longitude (-180 to 180) are required.');
  }

  const entranceLatitudeRaw = req.body.entrance_latitude ?? req.body.entranceLatitude;
  const entranceLongitudeRaw = req.body.entrance_longitude ?? req.body.entranceLongitude;
  const entranceLatitude = entranceLatitudeRaw === undefined || entranceLatitudeRaw === null ? null : Number(entranceLatitudeRaw);
  const entranceLongitude = entranceLongitudeRaw === undefined || entranceLongitudeRaw === null ? null : Number(entranceLongitudeRaw);
  if ((entranceLatitude !== null && !isValidLatitude(entranceLatitude)) || (entranceLongitude !== null && !isValidLongitude(entranceLongitude))) {
    return fail(res, 400, 'invalid_entrance_coordinates', 'Entrance coordinates are not valid.');
  }

  try {
    const address = await AddressService.generateAddress(latitude, longitude, {
      placeType: cleanString(req.body.place_type ?? req.body.placeType, 64),
      customPlaceType: cleanString(req.body.custom_place_type ?? req.body.customPlaceType, 120),
      buildingName: cleanString(req.body.building_name ?? req.body.buildingName, 180),
      houseNumber: cleanString(req.body.house_number ?? req.body.houseNumber, 40),
      streetName: cleanString(req.body.street_name ?? req.body.streetName, 180),
      landmark: cleanString(req.body.landmark, 255),
      streetDescription: cleanString(req.body.street_description ?? req.body.description, 1000),
      description: cleanString(req.body.description, 1000),
      district: cleanString(req.body.district, 120),
      communityName: cleanString(req.body.community_name ?? req.body.communityName, 160),
      phoneNumber: cleanString(req.body.phone_number ?? req.body.phoneNumber, 40),
      entranceLabel: cleanString(req.body.entrance_label ?? req.body.entranceLabel, 80),
      entranceLatitude,
      entranceLongitude,
      gpsAccuracy: req.body.gps_accuracy !== undefined ? Number(req.body.gps_accuracy) : undefined,
      createdBy: `API: ${req.api.developer.company_name}`.slice(0, 120),
      createdSource: 'api',
      addressType: 'community',
      moderationStatus: 'active',
    });

    const payload = toPublicAddress(address, address.ppoint_code || address.code);
    return ok(res, { ...payload, is_existing: Boolean(address.isExisting) }, address.isExisting ? 'Existing P-Point returned' : 'P-Point generated', address.isExisting ? 200 : 201);
  } catch (error) {
    if (error.status === 409) {
      return fail(res, 409, 'conflict', error.message);
    }
    return fail(res, 400, 'address_generation_failed', error.message);
  }
});

router.post('/bulk/resolve', requireApiKey('bulk:read'), async (req, res) => {
  const codes = Array.isArray(req.body.codes) ? req.body.codes : [];
  if (!codes.length) {
    return fail(res, 400, 'invalid_request', 'codes must be a non-empty array.');
  }
  if (codes.length > 50) {
    return fail(res, 400, 'too_many_codes', 'A maximum of 50 codes is allowed per request.');
  }

  const results = [];
  for (const rawCode of codes) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) {
      results.push({ input: rawCode, success: false, error: 'Invalid code' });
      continue;
    }
    try {
      const address = await AddressService.getAddressInfo(code);
      results.push({ input: rawCode, success: true, address: toPublicAddress(address, code) });
    } catch {
      results.push({ input: rawCode, success: false, error: 'Code not found' });
    }
  }

  return ok(res, {
    requested: codes.length,
    found: results.filter((item) => item.success).length,
    results,
  }, 'Bulk resolve completed');
});

router.post('/route', requireApiKey('routes:read'), async (req, res) => {
  const startLat = Number(req.body.start_lat ?? req.body.startLat);
  const startLng = Number(req.body.start_lng ?? req.body.startLng);
  const endLat = Number(req.body.end_lat ?? req.body.endLat);
  const endLng = Number(req.body.end_lng ?? req.body.endLng);
  const mode = cleanString(req.body.mode ?? req.body.transport_mode, 40) || 'driving-car';

  if (!isValidLatitude(startLat) || !isValidLongitude(startLng) || !isValidLatitude(endLat) || !isValidLongitude(endLng)) {
    return fail(res, 400, 'invalid_coordinates', 'start_lat, start_lng, end_lat, and end_lng are required and must be valid.');
  }

  try {
    const route = await calculateRoute({ startLat, startLng, endLat, endLng, mode });
    return ok(res, route, route.source === 'estimated' ? 'Estimated route returned' : 'Route calculated');
  } catch (error) {
    return fail(res, 500, 'route_failed', error.message);
  }
});

router.post('/logistics/verify', requireApiKey('logistics:read'), async (req, res) => {
  const code = String(req.body.code || req.body.ppoint_code || '').trim().toUpperCase();
  if (!code) {
    return fail(res, 400, 'invalid_code', 'A P-Point code is required.');
  }

  try {
    const address = await AddressService.getAddressInfo(code);
    return ok(res, {
      verified: true,
      code,
      navigation_url: `https://maps.google.com/?q=${Number(address.latitude)},${Number(address.longitude)}`,
      address: toPublicAddress(address, code),
    }, 'Logistics verification completed');
  } catch {
    return fail(res, 404, 'not_found', `P-Point code not found: ${code}`);
  }
});

router.get('/confidence/:code', requireApiKey('addresses:read'), async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  try {
    const address = await AddressService.getAddressInfo(code);
    const confidence = calculateAddressConfidence({
      gpsAccuracy: address.gps_accuracy || 10,
      buildingDetected: Boolean(address.building_polygon_id),
      roadProximity: address.road_proximity_distance || 15,
      entranceDetected: Boolean(address.entrance_latitude && address.entrance_longitude),
      geocodingProviders: address.geocoding_providers || [],
      communityName: address.community_name || '',
      streetName: address.street_name || '',
      landmarkProvided: Boolean(address.landmark),
      manualPin: true,
    });
    return ok(res, { ppooint_code: code, confidence }, 'Confidence calculated');
  } catch {
    return fail(res, 404, 'not_found', `P-Point code not found: ${code}`);
  }
});

router.use((req, res) => fail(res, 404, 'not_found', 'Unknown API endpoint. GET /api/v1 for the endpoint list.'));

export default router;
