/**
 * Developer tools mounted at /api/developers/enhanced.
 * All endpoints read real account data. No mock responses.
 */
import express from 'express';
import { requireDeveloperSessionAuth } from '../middleware/developerAuth.js';
import { platformService } from '../data/platformService.js';

const router = express.Router();

const ok = (res, data, message = 'OK', status = 200) => res.status(status).json({ status: 'success', success: true, message, data });

const API_ENDPOINTS = [
  {
    method: 'GET',
    path: '/api/v1/addresses/:code',
    scope: 'addresses:read',
    description: 'Resolve a P-Point code to coordinates, entrance, and address details.',
  },
  {
    method: 'POST',
    path: '/api/v1/addresses',
    scope: 'addresses:write',
    description: 'Generate or enrich a P-Point from latitude and longitude.',
  },
  {
    method: 'POST',
    path: '/api/v1/bulk/resolve',
    scope: 'bulk:read',
    description: 'Resolve up to 50 P-Point codes in one call.',
  },
  {
    method: 'POST',
    path: '/api/v1/route',
    scope: 'routes:read',
    description: 'Calculate distance, duration, geometry, and steps between two points.',
  },
  {
    method: 'POST',
    path: '/api/v1/logistics/verify',
    scope: 'logistics:read',
    description: 'Verify a P-Point for a delivery workflow and get a navigation URL.',
  },
  {
    method: 'GET',
    path: '/api/v1/usage',
    scope: 'usage:read',
    description: 'Read your request count, quota, and recent usage logs.',
  },
];

router.use(requireDeveloperSessionAuth);

router.get('/docs/endpoints', (req, res) => {
  ok(res, {
    api_version: 'v1',
    base_url: `${process.env.PUBLIC_APP_URL || 'https://ppoint.online'}/api/v1`,
    authentication: {
      header: 'X-API-Key',
      alternative: 'Authorization: Bearer pk_live_...',
      note: 'Keys are shown once at creation. Only a SHA-256 hash is stored.',
    },
    endpoints: API_ENDPOINTS,
  });
});

router.get('/docs/sdk/:language', (req, res) => {
  const language = String(req.params.language || 'javascript').toLowerCase();
  const baseUrl = `${process.env.PUBLIC_APP_URL || 'https://ppoint.online'}/api/v1`;

  const examples = {
    javascript: `const response = await fetch('${baseUrl}/addresses/PPT-NG-LAG-IKD-1234', {\n  headers: { 'X-API-Key': 'pk_live_YOUR_KEY' },\n});\nconst payload = await response.json();\nconsole.log(payload.data.latitude, payload.data.longitude);`,
    python: `import requests\n\nresponse = requests.get(\n    '${baseUrl}/addresses/PPT-NG-LAG-IKD-1234',\n    headers={'X-API-Key': 'pk_live_YOUR_KEY'},\n    timeout=10,\n)\nprint(response.json()['data']['latitude'])`,
    curl: `curl "${baseUrl}/addresses/PPT-NG-LAG-IKD-1234" \\\n  -H "X-API-Key: pk_live_YOUR_KEY"`,
  };

  ok(res, {
    language,
    code: examples[language] || examples.curl,
    api_version: 'v1',
  });
});

router.get('/api-keys', async (req, res) => {
  try {
    ok(res, await platformService.listDeveloperApiKeys(req.developer.id));
  } catch (error) {
    res.status(error.status || 500).json({ status: 'error', success: false, error: error.message, message: error.message });
  }
});

router.post('/api-keys/rotate', async (req, res) => {
  try {
    const keyId = req.body?.keyId || req.body?.key_id;
    const rotated = keyId
      ? await platformService.rotateDeveloperApiKey(req.developer.id, keyId)
      : await platformService.regenerateDeveloperApiKey(req.developer.id);
    ok(res, rotated, 'API key rotated successfully');
  } catch (error) {
    res.status(error.status || 400).json({ status: 'error', success: false, error: error.message, message: error.message });
  }
});

router.get('/usage/analytics', async (req, res) => {
  try {
    const days = Number(req.query.days) || 30;
    const [usage, analytics] = await Promise.all([
      platformService.getDeveloperUsage(req.developer.id),
      platformService.getUsageAnalytics(req.developer.id, { days }),
    ]);
    ok(res, { usage, analytics });
  } catch (error) {
    res.status(error.status || 500).json({ status: 'error', success: false, error: error.message, message: error.message });
  }
});

export default router;
