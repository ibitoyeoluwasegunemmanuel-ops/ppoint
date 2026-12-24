import express from 'express';
import { platformService } from '../data/platformService.js';
import { requireDeveloperSessionAuth } from '../middleware/developerAuth.js';
import { distributedRateLimit } from '../services/rateLimitService.js';

const router = express.Router();

const registerLimiter = distributedRateLimit({ name: 'developer-register', limit: 5, windowMs: 60 * 60 * 1000, message: 'Too many account registrations. Try again later.' });
const loginLimiter = distributedRateLimit({ name: 'developer-login', limit: 10, windowMs: 15 * 60 * 1000, message: 'Too many login attempts. Try again later.' });
const resetLimiter = distributedRateLimit({ name: 'developer-password-reset', limit: 10, windowMs: 15 * 60 * 1000, message: 'Too many password reset attempts. Try again later.' });

const normalizeRegisterPayload = (body) => ({
  companyName: body.companyName || body.company_name,
  website: body.website,
  email: body.email,
  password: body.password,
  planSlug: body.planSlug || body.plan || body.plan_slug,
  billingCountry: body.billingCountry || body.country || body.billing_country,
});

const successResponse = (message, data = {}, extras = {}) => ({ status: 'success', success: true, message, data, ...extras });
const errorResponse = (message) => ({ status: 'error', success: false, message });

router.get('/plans', async (req, res) => {
  try {
    res.json(successResponse('Developer plans loaded', await platformService.getPublicPlans()));
  } catch (error) {
    res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/register', registerLimiter, async (req, res) => {
  try {
    const payload = normalizeRegisterPayload(req.body);
    if (!payload.companyName || !payload.website || !payload.email || !payload.password || !payload.billingCountry || !payload.planSlug) {
      return res.status(400).json({ ...errorResponse('Company name, website, email, password, country, and plan are required'), error: 'Company name, website, email, password, country, and plan are required' });
    }

    const developer = await platformService.registerDeveloper(payload);
    return res.status(201).json(successResponse('Developer account created', developer, { api_key: developer.api_key }));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const developer = await platformService.authenticateDeveloper(email, password);
    if (!developer) {
      return res.status(401).json({ ...errorResponse('Invalid developer email or password'), error: 'Invalid developer email or password' });
    }

    const token = await platformService.createDeveloperSession(developer.id);
    const dashboard = await platformService.getDeveloperDashboard(developer.id);
    return res.json(successResponse('Developer login successful', { token, dashboard }));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/forgot-password', resetLimiter, async (req, res) => {
  try {
    res.json(await platformService.createDeveloperPasswordReset(req.body?.email));
  } catch (error) {
    res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/reset-password', resetLimiter, async (req, res) => {
  try {
    res.json(await platformService.resetDeveloperPassword(req.body?.token, req.body?.password));
  } catch (error) {
    res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.use(requireDeveloperSessionAuth);

router.post('/logout', async (req, res) => {
  try {
    await platformService.revokeDeveloperSession(req.developerToken);
    return res.json(successResponse('Developer logged out'));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.get('/dashboard', async (req, res) => {
  try {
    const dashboard = await platformService.getDeveloperDashboard(req.developer.id);
    return res.json(successResponse('Developer dashboard loaded', dashboard));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.patch('/account', async (req, res) => {
  try {
    const developer = await platformService.updateDeveloperAccount(req.developer.id, {
      companyName: req.body.companyName || req.body.company_name,
      website: req.body.website,
      email: req.body.email,
      password: req.body.password,
    });
    return res.json(successResponse('Developer account updated successfully', developer));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.get('/api-keys', async (req, res) => {
  try {
    return res.json(successResponse('API keys loaded', await platformService.listDeveloperApiKeys(req.developer.id)));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/api-keys', async (req, res) => {
  try {
    const created = await platformService.createDeveloperApiKey(req.developer.id, {
      name: req.body?.name,
      environment: req.body?.environment,
      scopes: req.body?.scopes,
    });
    return res.status(201).json(successResponse('API key created', created));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.delete('/api-keys/:id', async (req, res) => {
  try {
    const revoked = await platformService.revokeDeveloperApiKey(req.developer.id, req.params.id);
    return res.json(successResponse('API key revoked', revoked));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/api-keys/:id/rotate', async (req, res) => {
  try {
    const rotated = await platformService.rotateDeveloperApiKey(req.developer.id, req.params.id);
    return res.json(successResponse('API key rotated successfully', rotated));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/api-key/regenerate', async (req, res) => {
  try {
    const rotated = await platformService.regenerateDeveloperApiKey(req.developer.id);
    return res.json(successResponse('API key rotated successfully', rotated));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.get('/usage', async (req, res) => {
  try {
    const days = Number(req.query.days) || 30;
    const [usage, analytics] = await Promise.all([
      platformService.getDeveloperUsage(req.developer.id),
      platformService.getUsageAnalytics(req.developer.id, { days }),
    ]);
    return res.json(successResponse('Usage loaded', { usage, analytics }));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.get('/usage/logs', async (req, res) => {
  try {
    const days = Number(req.query.days) || 30;
    const analytics = await platformService.getUsageAnalytics(req.developer.id, { days });
    return res.json(successResponse('Usage logs loaded', analytics.recent_logs));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.get('/subscription', async (req, res) => {
  try {
    const dashboard = await platformService.getDeveloperDashboard(req.developer.id);
    return res.json(successResponse('Subscription loaded', {
      developer: dashboard.developer,
      plan: dashboard.plan,
      subscription: dashboard.subscription,
      usage: dashboard.usage,
    }));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/subscription/change', async (req, res) => {
  try {
    const planSlug = String(req.body?.planSlug || req.body?.plan_slug || '').trim();
    const plan = (await platformService.getPublicPlans()).find((item) => item.slug === planSlug);
    if (!plan) {
      return res.status(400).json({ ...errorResponse('Plan not found'), error: 'Plan not found' });
    }

    return res.json(successResponse('Submit payment proof to activate this plan', {
      plan,
      next_step: 'POST /api/developers/payments with planSlug, paymentMethod, and proofReference. Your plan changes after admin approval.',
    }));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/payments', async (req, res) => {
  try {
    const data = await platformService.submitPaymentProof(req.developer.id, {
      planSlug: req.body?.planSlug || req.body?.plan_slug,
      paymentMethod: req.body?.paymentMethod || req.body?.payment_method,
      proofName: req.body?.proofName || req.body?.proof_name,
      proofData: req.body?.proofData || req.body?.proof_data,
      proofReference: req.body?.proofReference || req.body?.proof_reference,
    });
    return res.status(201).json(successResponse('Payment proof submitted successfully', data));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.get('/payments', async (req, res) => {
  try {
    const dashboard = await platformService.getDeveloperDashboard(req.developer.id);
    return res.json(successResponse('Developer payments loaded', dashboard?.payments || []));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.get('/enterprise-requests', async (req, res) => {
  try {
    const dashboard = await platformService.getDeveloperDashboard(req.developer.id);
    return res.json(successResponse('Enterprise requests loaded', dashboard?.enterprise_requests || []));
  } catch (error) {
    return res.status(error.status || 500).json({ ...errorResponse(error.message), error: error.message });
  }
});

router.post('/enterprise-request', async (req, res) => {
  try {
    const request = await platformService.submitEnterpriseRequest(req.developer.id, {
      expectedMonthlyRequests: req.body?.expectedMonthlyRequests ?? req.body?.expected_monthly_requests,
      useCase: req.body?.useCase ?? req.body?.use_case,
    });
    return res.status(201).json(successResponse('Enterprise access request submitted', request));
  } catch (error) {
    return res.status(error.status || 400).json({ ...errorResponse(error.message), error: error.message });
  }
});

export default router;
