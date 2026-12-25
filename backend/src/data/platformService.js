/**
 * Platform data facade.
 * Uses the PostgreSQL repository when USE_IN_MEMORY_DB is not "true".
 * Uses the in-memory store for local tests and the existing in-memory mode.
 * Every method returns a Promise.
 */
import { inMemoryStore } from './inMemoryStore.js';
import { platformStore } from './platformStore.js';
import { platformRepository, initializePlatformStorage } from './platformRepository.js';

const METHODS = [
  'getPublicPlans',
  'getPlans',
  'updatePlan',
  'createPlan',
  'deletePlan',
  'getSettings',
  'getPublicPlatformConfig',
  'updateSettings',
  'authenticateAdmin',
  'createAdminSession',
  'revokeAdminSession',
  'getAdminBySession',
  'createPasswordResetToken',
  'resetPassword',
  'registerDeveloper',
  'authenticateDeveloper',
  'createDeveloperSession',
  'revokeDeveloperSession',
  'revokeDeveloperSessions',
  'getDeveloperBySession',
  'getDeveloperDashboard',
  'getDeveloperUsage',
  'createDeveloperPasswordReset',
  'resetDeveloperPassword',
  'submitPaymentProof',
  'listPayments',
  'reviewPayment',
  'listDevelopers',
  'setDeveloperStatus',
  'resetDeveloperApiKey',
  'updateDeveloperAccount',
  'updateDeveloperPlan',
  'resetDeveloperUsage',
  'regenerateDeveloperApiKey',
  'createDeveloperApiKey',
  'listDeveloperApiKeys',
  'revokeDeveloperApiKey',
  'rotateDeveloperApiKey',
  'getDeveloperRecordByApiKey',
  'beginApiRequest',
  'finishApiRequest',
  'consumeApiUsage',
  'getUsageAnalytics',
  'getAdminUsageAnalytics',
  'listUsage',
  'submitEnterpriseRequest',
  'listEnterpriseRequests',
  'reviewEnterpriseRequest',
  'getOverview',
];

const resolveBackend = () => (inMemoryStore.isEnabled() ? platformStore : platformRepository);

const service = {};

for (const method of METHODS) {
  service[method] = async (...args) => {
    const backend = resolveBackend();
    const handler = backend[method];
    if (typeof handler !== 'function') {
      throw new Error(`Platform method is not available: ${method}`);
    }
    return handler.apply(backend, args);
  };
}

service.initializePlatformStorage = async () => {
  if (!inMemoryStore.isEnabled()) {
    await initializePlatformStorage();
  }
};

export const platformService = service;
export default platformService;
