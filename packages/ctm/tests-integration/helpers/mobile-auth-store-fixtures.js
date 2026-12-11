'use strict';

// Fixtures extracted from tests-integration/mobile-auth-store.test.js so the test
// file stays under the file-size cap. Moved verbatim; only require paths changed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../../db');
const authStore = require('../../lib/mobile-auth-store');
const ownerAuthStore = require('../../lib/owner-auth-store');
const { migrateToV39 } = require('../../lib/migrations/v39-microsoft-owner-auth');
const tempDb = require('../../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-auth-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  authStore.ensureMobileAuthSchema(db);
  return { db, dir };
}

function initOwnerAuthDb() {
  const fixture = initTempDb();
  migrateToV39({
    getDb: () => fixture.db,
    setSchemaVersion: (version) => fixture.db.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(String(version)),
    log: { log() {} },
  });
  return fixture;
}

const ownerConfig = (overrides = {}) => ({
  fingerprint: 'config-one',
  issuer: 'https://login.microsoftonline.com/tenant-a/v2.0',
  tenantId: 'tenant-a',
  clientId: 'client-a',
  instanceId: 'instance-a',
  origin: 'https://ctm.example.com',
  sessionAbsoluteMs: 5 * 60 * 1000,
  sessionIdleMs: 2 * 60 * 1000,
  now: 1_000_000,
  ...overrides,
});

const ownerIdentity = (overrides = {}) => ({
  issuer: 'https://login.microsoftonline.com/tenant-a/v2.0',
  subject: 'subject-a',
  tenantId: 'tenant-a',
  clientId: 'client-a',
  displayLabel: 'Owner Account',
  ...overrides,
});

function createClaimedOwnerTransaction(db, { now = 1_000_000, enrollmentId = null, suffix = 'one' } = {}) {
  const transaction = ownerAuthStore.createOidcTransaction(db, {
    state: `state-${suffix}`,
    nonce: `nonce-${suffix}`,
    codeVerifier: `verifier-${suffix}`,
    browserCookie: `browser-${suffix}`,
    enrollmentId,
    now,
  });
  const claimed = ownerAuthStore.claimOidcTransaction(db, {
    state: `state-${suffix}`,
    browserCookie: `browser-${suffix}`,
    now,
  });
  assert.equal(claimed.id, transaction.id);
  return transaction;
}

module.exports = {
  initTempDb,
  initOwnerAuthDb,
  ownerConfig,
  ownerIdentity,
  createClaimedOwnerTransaction,
};
