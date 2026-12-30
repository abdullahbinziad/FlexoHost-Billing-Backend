/**
 * Tests against a real MongoDB replica set (transactions need one):
 *   MONGODB_URI_TEST="mongodb://127.0.0.1:27017/?replicaSet=rs0" npm run test:integration
 * Every test file uses its own database and drops it afterwards. No server, gateway or mailbox is contacted.
 *
 * @type {import('jest').Config}
 */
module.exports = {
  ...require('./jest.config'),
  roots: ['<rootDir>/test/integration'],
  testMatch: ['**/*.test.ts'],
  setupFiles: ['<rootDir>/test/integration/helpers/env.ts'],
  testTimeout: 60000,
  collectCoverageFrom: undefined,
};
