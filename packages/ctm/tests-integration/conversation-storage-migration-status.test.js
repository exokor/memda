'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  buildConversationMigrationStatus,
  readConversationMigrationJournal,
} = require('../lib/conversation-storage-migration-status');

test('status journal reads asynchronously and treats a missing journal as pending', async (t) => {
  const controlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-status-'));
  t.after(() => fs.rmSync(controlDir, { recursive: true, force: true }));
  assert.deepEqual(await readConversationMigrationJournal({ controlDir }), {
    state: 'pending', phase: 'not_started', active: false,
  });
  fs.writeFileSync(path.join(controlDir, 'conversation-storage-v2-migration.json'), JSON.stringify({
    state: 'running', phase: 'compact', active: true,
  }));
  assert.deepEqual(await readConversationMigrationJournal({ controlDir }), {
    state: 'running', phase: 'compact', active: true,
  });
});

test('status projection exposes progress and storage evidence without filesystem paths or payload text', () => {
  const projected = buildConversationMigrationStatus({
    state: 'failed',
    phase: 'shadow',
    active: false,
    startedAt: '2026-08-11T00:00:00Z',
    updatedAt: '2026-08-11T00:01:00Z',
    databases: {
      ctm: { path: '/private/user/path.db', beforeBytes: 1000, afterBytes: 400, accepted: 3, rejected: 2, ambiguous: 1, cursor: 9, verification: { ok: true } },
    },
    cleanBackups: { ctm: { path: '/private/backup.db', bytes: 400, verified: true } },
    retiredLegacyBackups: ['/private/old.db'],
    recoveryArtifacts: [{ artifactId: 'opaque', path: '/private/recovery.gz', eventCount: 4 }],
    cleanupPending: [{ path: '/private/pending.db', code: 'EACCES' }],
    error: { code: 'conversation_migration_shadow_failed', message: 'SECRET_TOOL_PAYLOAD' },
  });
  assert.deepEqual(projected.databases.ctm, {
    beforeBytes: 1000,
    afterBytes: 400,
    reclaimedBytes: 600,
    accepted: 3,
    rejected: 2,
    ambiguous: 1,
    cursor: 9,
    verified: true,
  });
  assert.deepEqual(projected.cleanBackups.ctm, { bytes: 400, verified: true });
  assert.equal(projected.retiredLegacyBackupCount, 1);
  assert.equal(projected.recoveryArtifactCount, 1);
  assert.equal(projected.recoveryEventCount, 4);
  assert.equal(projected.cleanupPendingCount, 1);
  assert.equal(projected.errorCode, 'conversation_migration_shadow_failed');
  assert.doesNotMatch(JSON.stringify(projected), /private|SECRET_TOOL_PAYLOAD/);
});

// The status projection exposes a
// journal `pendingReconcile` request (reason/attempts/error/mismatch counters) but never a
// filesystem path field -- `requestedAt` (an internal journal-only field) and any `path`/
// `journalPath`/`controlDir` key must be dropped, same treatment as `databases.*.path`
// above.
test('status projection exposes pendingReconcile without filesystem paths', () => {
  const withPending = buildConversationMigrationStatus({
    state: 'complete', phase: 'complete', active: false,
    pendingReconcile: {
      requestedAt: '2026-09-15T00:00:00Z',
      reason: 'canonical_projection_mismatch',
      mismatch: { missing: 2, changed: 1, staleCtmOrigin: 0 },
      attempts: 1,
      lastAttemptAt: '2026-09-15T00:05:00Z',
      lastError: 'shadow verification failed',
      journalPath: '/private/should/not/leak/conversation-storage-v2-migration.json',
    },
  });
  assert.deepEqual(withPending.pendingReconcile, {
    reason: 'canonical_projection_mismatch',
    attempts: 1,
    lastAttemptAt: '2026-09-15T00:05:00Z',
    lastError: 'shadow verification failed',
    mismatch: { missing: 2, changed: 1, staleCtmOrigin: 0 },
  });
  assert.doesNotMatch(JSON.stringify(withPending), /private|journalPath|requestedAt/);
  assert.equal(buildConversationMigrationStatus({ state: 'complete' }).pendingReconcile, null);
});

test('server, auth policy, and setup UI expose the read-only migration status contract', () => {
  const root = path.resolve(__dirname, '..');
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const bridge = fs.readFileSync(path.join(root, 'lib', 'api', 'memda-bridge.js'), 'utf8');
  const auth = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'auth-rules.js')));
  const index = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const setup = fs.readFileSync(path.join(root, 'public', 'js', 'setup.js'), 'utf8');
  const route = '/api/storage/conversation-migration/status';
  assert.match(bridge, new RegExp(route.replace(/\//g, '\\/')));
  assert.match(bridge, /memdaHistoryV2/);
  assert.match(bridge, /summarizeMemdaHistoryCutoverV2/);
  assert.match(bridge, /runCtmDbWorkerOp\('summarizeMemdaHistoryCutoverV2'/);
  assert.match(bridge, /blocked: Math\.max\(0, Number\(supervisorStatus\.blocked/);
  assert.match(bridge,
    /lastResult\?\.errorCode\s*\|\| supervisorStatus\.lastResult\?\.result\?\.errorCode/,
    'typed wait diagnostics must be visible through the aggregate status projection');
  assert.match(auth, new RegExp(route.replace(/\//g, '\\/')));
  assert.match(index, /setup-conversation-migration-status/);
  assert.match(setup, /loadConversationMigrationStatus/);
  assert.match(setup, new RegExp(route.replace(/\//g, '\\/')));
});

test('isolated dev launcher uses the same migration-gated service entry as production', () => {
  const repo = path.resolve(__dirname, '..', '..', '..');
  const dev = fs.readFileSync(path.join(repo, 'tools', 'dev.sh'), 'utf8');
  const service = fs.readFileSync(path.join(repo, 'packages', 'ctm', 'bin', 'conversation-storage-service-entry-lib.js'), 'utf8');
  assert.match(dev, /packages\/ctm\/bin\/ctm-service-entry\.js &/);
  assert.doesNotMatch(dev, /conversation-storage-auto-migration\.js/);
  assert.doesNotMatch(dev, /packages\/ctm\/server\.js &/);
  assert.match(service, /CTM_DEV_INSTANCE/);
});
