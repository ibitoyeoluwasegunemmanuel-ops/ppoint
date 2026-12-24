import { platformService } from '../data/platformService.js';
import { getBearerToken } from './adminAuth.js';

export const requireDeveloperSessionAuth = async (req, res, next) => {
  try {
    const token = getBearerToken(req.headers.authorization);
    const developer = token && !token.startsWith('pk_') ? await platformService.getDeveloperBySession(token) : null;

    if (!developer) {
      return res.status(401).json({ status: 'error', success: false, error: 'Unauthorized developer session' });
    }

    req.developer = developer;
    req.developerToken = token;
    return next();
  } catch (error) {
    return next(error);
  }
};

export const optionalDeveloperApiAuth = async (req, res, next) => {
  const token = getBearerToken(req.headers.authorization);
  if (!token || !token.startsWith('pk_')) {
    return next();
  }

  try {
    const data = await platformService.consumeApiUsage(token);
    req.apiDeveloper = data.developer;
    req.apiUsage = data.usage;
    return next();
  } catch (error) {
    return res.status(error.status || 401).json({ success: false, error: error.message, code: error.code });
  }
};
