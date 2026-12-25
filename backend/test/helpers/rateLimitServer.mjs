/**
 * Minimal app instance used by the distributed rate-limit test.
 * Two of these run as separate processes against one Redis server.
 */
import http from 'node:http';

const { default: app } = await import('../../src/app.js');
const { closeRateLimit } = await import('../../src/services/rateLimitService.js');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(Number(process.env.PORT), '127.0.0.1', resolve));
console.log('READY');

const shutdown = async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeRateLimit().catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
