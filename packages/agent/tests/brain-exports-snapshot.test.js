'use strict';

// brain.js exports — 12 keys named as unreferenced by
// the candidate list were re-verified by grep across packages/agent/, packages/ctm/, packages/shared/ and
// tests; 4 of the 12 turned out to have real external consumers (see the report's
// doc-vs-code deviation note) and were kept. The other 8 are deleted here. Separately, the
// __*ForTest / _* test-only seams are consolidated under one `__testing` key instead of being
// scattered top-level underscore-prefixed exports. This test pins both changes so a future
// edit to brain.js's exports has to touch this file deliberately, not by accident.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const brain = require(path.resolve(__dirname, '..', 'brain.js'));

// Genuinely dead export keys (no external consumer anywhere in the repo) — deleted.
const DELETED_KEYS = [
  'getOwnerWriteQueueStatus',
  'DEFAULT_BACKUP_DIR',
  'moveBackupsToDir',
  'dedupeMemorySourceRows',
  'listRuntimeWorkItems',
  'pruneSkillExecutions',
  'pruneInitiativeLog',
  '_applyMemdaDbPragmas',
];

// From the original 12: these 4 turned out to have real external consumers
// (tools/migrate.js, or dynamic dispatch through lib/brain-service.js's readBrain/writeBrain) and
// must NOT be deleted — kept as top-level exports.
const KEPT_FALSE_POSITIVES = [
  'BRAIN_DB_FILENAME', // tools/migrate.js: brain.BRAIN_DB_FILENAME
  '__migrationRunnerForCli', // tools/migrate.js: brain.__migrationRunnerForCli(dir)
  'searchChatMessages', // http/chat-api.js: readBrain('searchChatMessages', ...) dynamic dispatch
  'deleteChatMessages', // http/chat-api.js + workers/brain-owner-worker.js allowlist
];

// Test-only seams consolidated under __testing.
const TESTING_KEYS = [
  '_isProtectedDevContext',
  '__wp7RunMigration54ForTest',
  '__wp2RunMigration23ForTest',
  '__wp3RunMigration58ForTest',
  '__setMigrationForTest',
  '__resetMigrationsForTest',
  '__applyMigrationsForTest',
  '_sqliteWriteLockTimeoutMs',
  '_memdaDbBusyTimeoutMs',
  '_memdaDbMmapSize',
  '_memdaDbCacheSizeKib',
  '_memdaDbJournalSizeLimit',
];

test('brain exports: deleted keys are gone', () => {
  for (const key of DELETED_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(brain, key), false, `brain.${key} should be deleted`);
  }
});

test('brain exports: false-positive keys from the candidate list are kept (real external consumers)', () => {
  for (const key of KEPT_FALSE_POSITIVES) {
    assert.equal(Object.prototype.hasOwnProperty.call(brain, key), true, `brain.${key} must stay exported`);
  }
});

test('brain exports: __testing groups every test-only seam, nothing leaks at the top level', () => {
  assert.equal(typeof brain.__testing, 'object');
  for (const key of TESTING_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(brain.__testing, key), true, `brain.__testing.${key} missing`);
    assert.equal(Object.prototype.hasOwnProperty.call(brain, key), false, `brain.${key} should have moved under __testing`);
  }
});

test('brain exports: _ruleHostRedact stays top-level (production consumer: lib/restricted-host-sweep.js)', () => {
  assert.equal(typeof brain._ruleHostRedact, 'function');
});
