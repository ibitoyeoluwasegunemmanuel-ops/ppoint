import bcrypt from 'bcrypt';
import crypto from 'crypto';

const BCRYPT_ROUNDS = 10;
const isBcryptHash = (value) => typeof value === 'string' && value.startsWith('$2');
const hashPasswordWithScrypt = (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
};

const verifyPasswordWithScrypt = (password, storedHash) => {
  if (!storedHash || !storedHash.includes(':')) {
    return false;
  }

  const [salt, hash] = storedHash.split(':');
  const computedHash = crypto.scryptSync(password, salt, 64).toString('hex');
  const storedBuffer = Buffer.from(hash, 'hex');
  const computedBuffer = Buffer.from(computedHash, 'hex');
  if (storedBuffer.length !== computedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(storedBuffer, computedBuffer);
};

export const hashPassword = (password) => {
  return bcrypt.hashSync(String(password), BCRYPT_ROUNDS);
};

export const verifyPassword = (password, storedHash) => {
  if (!storedHash) {
    return false;
  }

  if (isBcryptHash(storedHash)) {
    return bcrypt.compareSync(String(password), storedHash);
  }

  return verifyPasswordWithScrypt(password, storedHash);
};

export const needsPasswordRehash = (storedHash) => !isBcryptHash(storedHash);

export const createResetToken = (prefix = 'rst') => `${prefix}_${crypto.randomBytes(24).toString('hex')}`;

export const createSessionToken = (prefix = 'sess') => `${prefix}_${crypto.randomBytes(24).toString('hex')}`;

export const createApiKey = (environment = 'live') => {
  const normalizedEnvironment = environment === 'test' ? 'test' : 'live';
  return `pk_${normalizedEnvironment}_${crypto.randomBytes(24).toString('hex')}`;
};

export const hashApiKey = (apiKey) => crypto.createHash('sha256').update(String(apiKey || '')).digest('hex');

export const getApiKeyEnvironment = (apiKey) => (String(apiKey || '').startsWith('pk_test_') ? 'test' : 'live');

export const maskApiKey = (apiKey) => {
  if (!apiKey) {
    return null;
  }

  return `${apiKey.slice(0, 10)}...${apiKey.slice(-4)}`;
};
