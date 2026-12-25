import { platformService } from '../data/platformService.js';
import { getBearerToken } from './adminAuth.js';

export const extractApiKey = (req) => {
  const headerKey = req.headers['x-api-key'];
  if (headerKey) {
    return String(headerKey).trim();
  }
  const bearer = getBearerToken(req.headers.authorization);
  return bearer && bearer.startsWith('pk_') ? bearer : null;
};

export const requireApiKey = (scope) => async (req, res, next) => {
  const startedAt = process.hrtime.bigint();
  const apiKey = extractApiKey(req);

  if (!apiKey) {
    return res.status(401).json({
      status: 'error',
      success: false,
      code: 'missing_api_key',
      message: 'Send your API key in the X-API-Key header.',
    });
  }

  let context;
  try {
    context = await platformService.beginApiRequest({
      apiKey,
      scope,
      method: req.method,
      endpoint: `${req.baseUrl}${req.path}`,
      ip: req.ip,
    });
  } catch (error) {
    if (error.rateLimit) {
      res.set('X-RateLimit-Limit', String(error.rateLimit.limit));
      res.set('X-RateLimit-Remaining', String(error.rateLimit.remaining));
      res.set('X-RateLimit-Reset', error.rateLimit.resetAt);
      res.set('RateLimit-Limit', String(error.rateLimit.limit));
      res.set('RateLimit-Remaining', String(error.rateLimit.remaining));
      res.set('RateLimit-Reset', String(Math.ceil(new Date(error.rateLimit.resetAt).getTime() / 1000)));
    }
    if (error.retryAfter) {
      res.set('Retry-After', String(error.retryAfter));
    }
    return res.status(error.status || 401).json({
      status: 'error',
      success: false,
      code: error.code || 'unauthorized',
      message: error.message,
    });
  }

  req.api = context;
  res.set('X-RateLimit-Limit', String(context.rateLimit.limit));
  res.set('X-RateLimit-Remaining', String(context.rateLimit.remaining));
  res.set('X-RateLimit-Reset', context.rateLimit.resetAt);
  res.set('RateLimit-Limit', String(context.rateLimit.limit));
  res.set('RateLimit-Remaining', String(context.rateLimit.remaining));
  res.set('RateLimit-Reset', String(Math.ceil(new Date(context.rateLimit.resetAt).getTime() / 1000)));

  let finalized = false;
  const finalize = () => {
    if (finalized) {
      return;
    }
    finalized = true;
    const latencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    platformService.finishApiRequest(context.logId, { statusCode: res.statusCode, latencyMs }).catch(() => {});
  };
  res.on('finish', finalize);
  res.on('close', finalize);

  return next();
};
