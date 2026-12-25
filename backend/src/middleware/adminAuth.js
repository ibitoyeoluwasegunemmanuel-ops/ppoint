import { platformService } from '../data/platformService.js';

export const getBearerToken = (authorizationHeader) => authorizationHeader?.replace(/^Bearer\s+/i, '').trim();

export const adminAuth = async (req, res, next) => {
  try {
    const token = getBearerToken(req.headers.authorization);
    const admin = token ? await platformService.getAdminBySession(token) : null;

    if (!admin) {
      return res.status(401).json({ status: 'error', success: false, error: 'Unauthorized admin session' });
    }

    req.admin = admin;
    req.adminToken = token;
    return next();
  } catch (error) {
    return next(error);
  }
};

export const requireAdminPermission = (permission) => (req, res, next) => {
  const permissions = Array.isArray(req.admin?.permissions) ? req.admin.permissions : [];
  if (!permissions.includes(permission)) {
    return res.status(403).json({ status: 'error', success: false, error: `Admin role does not have the ${permission} permission` });
  }
  return next();
};
