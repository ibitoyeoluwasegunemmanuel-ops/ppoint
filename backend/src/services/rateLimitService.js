/**
 * Distributed fixed-window rate limiter used by the HTTP middleware and by
 * API-key plan limits. Uses Redis when REDIS_URL is set so multiple app
 * instances share counters. Falls back to an in-process counter only when
 * Redis is not configured or temporarily unavailable.
 */
import { createClient } from 'redis';

const WINDOW_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

let redisClient = null;
let connectingPromise = null;
let lastFallbackLogAt = 0;
const memoryWindows = new Map();

export const isRedisRateLimitConfigured = () => Boolean(process.env.REDIS_URL);

export const isRedisRateLimitReady = () => Boolean(redisClient && redisClient.isReady);

const logFallback = (error) => {
  const nowMs = Date.now();
  if (nowMs - lastFallbackLogAt > 60000) {
    lastFallbackLogAt = nowMs;
    console.error(`Rate limit Redis unavailable; using in-process fallback: ${error?.message || error}`);
  }
};

const getRedisClient = async () => {
  if (!process.env.REDIS_URL) {
    return null;
  }
  if (redisClient && redisClient.isReady) {
    return redisClient;
  }
  if (!connectingPromise) {
    const client = createClient({
      url: process.env.REDIS_URL,
      socket: {
        connectTimeout: 1500,
        reconnectStrategy: (retries) => (retries > 3 ? false : Math.min(retries * 100, 500)),
      },
    });
    client.on('error', (error) => logFallback(error));
    const previous = redisClient;
    if (previous) {
      previous.removeAllListeners('error');
      previous.disconnect().catch(() => {});
    }
    redisClient = client;
    connectingPromise = client.connect()
      .then(() => client)
      .catch((error) => {
        logFallback(error);
        return null;
      })
      .finally(() => {
        connectingPromise = null;
      });
  }
  return connectingPromise;
};

const consumeMemory = ({ key, limit, windowMs }) => {
  const nowMs = Date.now();
  const existing = memoryWindows.get(key);
  let window = existing && existing.resetAt > nowMs ? existing : { count: 0, resetAt: nowMs + windowMs };
  window.count += 1;
  memoryWindows.set(key, window);

  if (memoryWindows.size > 10000) {
    for (const [entryKey, entry] of memoryWindows.entries()) {
      if (entry.resetAt <= nowMs) {
        memoryWindows.delete(entryKey);
      }
    }
  }

  const allowed = window.count <= limit;
  const ttl = Math.max(1, window.resetAt - nowMs);
  return {
    allowed,
    count: window.count,
    limit,
    remaining: Math.max(0, limit - window.count),
    resetAt: window.resetAt,
    retryAfter: allowed ? 0 : Math.ceil(ttl / 1000),
    backend: 'memory',
  };
};

export const consumeRateLimit = async ({ key, limit, windowMs = 60000 }) => {
  const numericLimit = Number(limit);
  if (!Number.isFinite(numericLimit) || numericLimit <= 0) {
    throw new Error(`Invalid rate limit: ${limit}`);
  }
  const redisKey = `ppoint:rl:${key}`;

  const client = await getRedisClient();
  if (client && client.isReady) {
    try {
      const result = await client.eval(WINDOW_SCRIPT, {
        keys: [redisKey],
        arguments: [String(Math.ceil(windowMs))],
      });
      const count = Number(result?.[0] ?? 0);
      const ttl = Math.max(1, Number(result?.[1] ?? windowMs));
      const allowed = count <= numericLimit;
      return {
        allowed,
        count,
        limit: numericLimit,
        remaining: Math.max(0, numericLimit - count),
        resetAt: Date.now() + ttl,
        retryAfter: allowed ? 0 : Math.ceil(ttl / 1000),
        backend: 'redis',
      };
    } catch (error) {
      logFallback(error);
    }
  }

  return consumeMemory({ key, limit: numericLimit, windowMs });
};

export const resetMemoryRateLimits = () => {
  memoryWindows.clear();
};

export const closeRateLimit = async () => {
  const client = redisClient;
  redisClient = null;
  connectingPromise = null;
  if (client) {
    try {
      if (client.isOpen) {
        await client.quit();
      }
    } catch {
      try {
        client.disconnect();
      } catch {
        // Ignore shutdown errors.
      }
    }
  }
};

export const distributedRateLimit = ({
  name,
  limit,
  windowMs = 15 * 60 * 1000,
  keyGenerator,
  message = 'Too many requests. Try again later.',
  skip,
} = {}) => async (req, res, next) => {
  try {
    if (skip && skip(req)) {
      return next();
    }
    const identity = keyGenerator
      ? keyGenerator(req)
      : (req.ip || req.socket?.remoteAddress || 'unknown');
    const result = await consumeRateLimit({ key: `${name}:${identity}`, limit, windowMs });

    res.set('RateLimit-Limit', String(result.limit));
    res.set('RateLimit-Remaining', String(result.remaining));
    res.set('RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
    res.set('X-RateLimit-Limit', String(result.limit));
    res.set('X-RateLimit-Remaining', String(result.remaining));
    res.set('X-RateLimit-Reset', new Date(result.resetAt).toISOString());

    if (!result.allowed) {
      res.set('Retry-After', String(result.retryAfter || 1));
      return res.status(429).json({
        status: 'error',
        success: false,
        code: 'rate_limit_exceeded',
        error: message,
        message,
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};
