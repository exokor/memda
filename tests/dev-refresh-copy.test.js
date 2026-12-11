'use strict';

// tests/dev-refresh-copy.test.js — the conversation-storage-v2 journal copy a `tools/dev.sh
// --refresh` performs, and the defect it fixes (a refreshed dev instance read `pending` and
// re-ran the whole migration, writing a full clean/rollback journal per instance).
//
// The world is built entirely under a temp dir: a fake PROD CTM/Memda data dir holding a
// `complete` journal with PROD-absolute paths plus the backup artifacts, and a fake DEV dir. The
// module is required directly (no child process), so this is a unit test; the end-to-end run of
// the REAL dev.sh lives in tests-integration/dev-refresh-journal.test.js.
//
// Run via the root runner:
// node tools/with-test-slots.js -- node --test tests/dev-refresh-copy.test.js

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  copyConversationMigrationState,
  controlDirPath,
  journalPath,
  lockPath,
  rewriteProdPaths,
} = require('../tools/dev-refresh-copy.js');
const { resolveCtmDir, projectBinDir } = require('../packages/shared/repo-root.js');

const CTM_DIR = resolveCtmDir(__dirname);
const CTM_BIN = projectBinDir(CTM_DIR);
const {
  readAutomaticConversationMigrationStatus,
} = require(path.join(CTM_BIN, 'conversation-storage-auto-migration-lib.js'));
const {
  resolveAutomaticConversationMigrationOptions,
} = require(path.join(CTM_BIN, 'conversation-storage-service-entry-lib.js'));
const {
  readConversationMigrationJournal,
} = require(path.join(CTM_DIR, 'lib', 'conversation-storage-migration-status.js'));

const scratchRoots = [];
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-refresh-copy-'));
  scratchRoots.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratchRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function write(file, body, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode });
}

// A `complete` journal shaped like the real one, with PROD-absolute paths in every field a later
// dev boot reads or unlinks (databases[].path/rollbackBackup.path, cleanBackups[].path,
// cleanupPending[].path, legacyBackups.pending[].path).
function completeJournal(prodCtmDir, prodMemdaDir) {
  const backups = path.join(prodCtmDir, 'backups', 'conversation-storage-v2');
  return {
    schemaVersion: 1,
    migrationId: '11111111-2222-3333-4444-555555555555',
    state: 'complete',
    phase: 'complete',
    active: false,
    skipped: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:10:00.000Z',
    completedAt: '2026-01-01T00:10:00.000Z',
    databases: {
      ctm: {
        path: path.join(prodCtmDir, 'task-manager.db'),
        rollbackBackup: { path: path.join(backups, 'ctm-11111111-2222-3333-4444-555555555555.legacy-rollback.db'), bytes: 10 },
      },
      memda: { path: path.join(prodMemdaDir, 'memda-brain.db') },
    },
    cleanBackups: {
      ctm: { path: path.join(backups, 'ctm-11111111-2222-3333-4444-555555555555.clean.db'), bytes: 10, verified: true },
    },
    cleanupPending: [{ type: 'rollback_backup', database: 'ctm', path: path.join(backups, 'ctm-11111111-2222-3333-4444-555555555555.legacy-rollback.db'), code: 'cleanup_failed' }],
    legacyBackups: { pending: [{ path: path.join(prodCtmDir, 'backups', 'task-manager-2025.db'), bytes: 7 }], keptCount: 1, keptBytes: 7 },
    databaseGenerations: { ctm: { dev: '1', ino: '2', changeCounter: 3, schemaVersion: 25 } },
  };
}

function makeProd({ journal = true, state = 'complete' } = {}) {
  const root = scratch();
  const prodCtmDir = path.join(root, 'prod', 'ctm');
  const prodMemdaDir = path.join(root, 'prod', 'memda');
  fs.mkdirSync(prodCtmDir, { recursive: true });
  fs.mkdirSync(prodMemdaDir, { recursive: true });
 // The four snapshotted databases (content irrelevant here) and the big backup artifacts.
  for (const file of ['task-manager.db', 'core.db', 'telemetry.db']) write(path.join(prodCtmDir, file), 'SQLite format 3\0');
  write(path.join(prodMemdaDir, 'memda-brain.db'), 'SQLite format 3\0');
  write(path.join(prodCtmDir, 'backups', 'conversation-storage-v2', 'ctm-11111111-2222-3333-4444-555555555555.clean.db'), 'huge-clean');
  write(path.join(prodCtmDir, 'keys', 'provider.key'), 'secret');
  if (journal) {
    write(journalPath(prodCtmDir), `${JSON.stringify({ ...completeJournal(prodCtmDir, prodMemdaDir), state }, null, 2)}\n`);
 // The primary's run lock — never carried into a dev instance.
    write(lockPath(prodCtmDir), `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
  }
  return { root, prodCtmDir, prodMemdaDir, devDir: path.join(root, 'dev') };
}

function devStatus(devDir) {
 // Exactly the options the boot service builds (bin/conversation-storage-service-entry-lib.js),
 // so "does the migration see done" is asked the same way the boot asks it.
  return readAutomaticConversationMigrationStatus(resolveAutomaticConversationMigrationOptions({
    CTM_DATA_DIR: devDir,
    MEMDA_DATA_DIR: devDir,
  }));
}

test('a complete prod journal lands in the dev dir and the migration status helper reports done', async () => {
  const { prodCtmDir, prodMemdaDir, devDir } = makeProd();

  const result = copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir });

  assert.equal(result.copied, true);
  const dest = journalPath(devDir);
  assert.equal(dest, path.join(devDir, '.conversation-storage-v2', 'conversation-storage-v2-migration.json'));
  assert.ok(fs.existsSync(dest), 'the journal must land at <devDir>/.conversation-storage-v2/');

  const copied = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(copied.state, 'complete');
  assert.equal(copied.migrationId, '11111111-2222-3333-4444-555555555555');

 // No PROD path survives the copy: a later dev boot UNLINKS the paths its journal names
 // (_retryCleanupPending / sweepExpiredLegacyBackups), so a prod path here would delete the
 // primary's files.
  const text = fs.readFileSync(dest, 'utf8');
  assert.equal(text.includes(prodCtmDir), false, 'no prod CTM path may remain in the copied journal');
  assert.equal(text.includes(prodMemdaDir), false, 'no prod Memda path may remain in the copied journal');
  assert.equal(copied.databases.ctm.path, path.join(devDir, 'task-manager.db'));
  assert.equal(copied.cleanBackups.ctm.path, path.join(devDir, 'backups', 'conversation-storage-v2', 'ctm-11111111-2222-3333-4444-555555555555.clean.db'));

 // Both status helpers the repo boots with say "done".
  assert.equal(devStatus(devDir).state, 'complete');
  assert.equal((await readConversationMigrationJournal({ controlDir: controlDirPath(devDir) })).state, 'complete');

 // The big artifacts and the primary's lock are never carried.
  assert.equal(fs.existsSync(path.join(devDir, 'backups')), false, 'backup artifacts must not be copied');
  assert.equal(fs.existsSync(lockPath(devDir)), false, 'the run lock must not be copied');
});

test('prod has no journal: any stale dev journal/lock is removed', async () => {
  const { prodCtmDir, prodMemdaDir, devDir } = makeProd({ journal: false });
  write(journalPath(devDir), `${JSON.stringify({ state: 'complete', migrationId: 'stale' })}\n`);
  write(lockPath(devDir), '{}\n');

  const result = copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir });

  assert.equal(result.copied, false);
  assert.equal(result.reason, 'no_journal');
  assert.equal(fs.existsSync(journalPath(devDir)), false, 'a stale dev journal must be removed');
  assert.equal(fs.existsSync(lockPath(devDir)), false, 'a stale dev lock must be removed');
  assert.equal((await readConversationMigrationJournal({ controlDir: controlDirPath(devDir) })).state, 'pending');
});

test('a non-complete prod journal is not carried (a half-run is never resumed on dev copies)', async () => {
  const { prodCtmDir, prodMemdaDir, devDir } = makeProd({ state: 'running' });
  write(journalPath(devDir), `${JSON.stringify({ state: 'complete', migrationId: 'stale' })}\n`);

  const result = copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir });

  assert.equal(result.copied, false);
  assert.equal(result.reason, 'not_complete');
  assert.equal(result.state, 'running');
  assert.equal(fs.existsSync(journalPath(devDir)), false);
  assert.equal((await readConversationMigrationJournal({ controlDir: controlDirPath(devDir) })).state, 'pending');
});

test('a torn prod journal is "nothing to carry", not a refresh failure', () => {
  const { prodCtmDir, prodMemdaDir, devDir } = makeProd({ journal: false });
  write(journalPath(prodCtmDir), '{"state": "comp');

  const result = copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir });

  assert.equal(result.copied, false);
  assert.equal(result.reason, 'unreadable_journal');
  assert.equal(fs.existsSync(journalPath(devDir)), false);
});

test('the pre-fix refresh copy set alone leaves the migration reading pending (the defect)', () => {
  const { prodCtmDir, prodMemdaDir, devDir } = makeProd();
 // The pre-fix dev.sh --refresh: snapshot task-manager/core/telemetry/memda-brain and nothing else.
  fs.mkdirSync(devDir, { recursive: true });
  for (const file of ['task-manager.db', 'core.db', 'telemetry.db']) {
    fs.copyFileSync(path.join(prodCtmDir, file), path.join(devDir, file));
  }
  fs.copyFileSync(path.join(prodMemdaDir, 'memda-brain.db'), path.join(devDir, 'memda-brain.db'));

  assert.equal(devStatus(devDir).state, 'pending', 'without the journal the migration believes it never ran');
  assert.equal(devStatus(devDir).phase, 'not_started');

 // The fix carries the journal, and the same dir then reads done.
  copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir });
  assert.equal(devStatus(devDir).state, 'complete');
});

test('the dev dir may not alias a prod dir (a refresh must never delete the primary state)', () => {
  const { prodCtmDir, prodMemdaDir } = makeProd();
  assert.throws(
    () => copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir: prodCtmDir }),
    (error) => error.code === 'dev_refresh_same_dir',
  );
  assert.throws(
    () => copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir: path.join(prodCtmDir, 'nested') }),
    (error) => error.code === 'dev_refresh_same_dir',
  );
  assert.throws(() => copyConversationMigrationState({ prodCtmDir, devDir: '' }), TypeError);
  assert.throws(() => copyConversationMigrationState({ prodCtmDir: '', devDir: '/tmp/x' }), TypeError);
});

test('path rewriting only matches on a path boundary', () => {
  const counter = { count: 0 };
  const rules = [{ from: '/data/ctm', to: '/dev' }];
  const rewritten = rewriteProdPaths({
    exact: '/data/ctm',
    inside: '/data/ctm/task-manager.db',
    siblingPrefix: '/data/ctm-old/task-manager.db',
    unrelated: '/other/task-manager.db',
    nested: { list: ['/data/ctm/keys/provider.key'] },
  }, rules, counter);

  assert.equal(rewritten.exact, '/dev');
  assert.equal(rewritten.inside, '/dev/task-manager.db');
  assert.equal(rewritten.siblingPrefix, '/data/ctm-old/task-manager.db', 'a longer sibling name must not match');
  assert.equal(rewritten.unrelated, '/other/task-manager.db');
  assert.deepEqual(rewritten.nested.list, ['/dev/keys/provider.key']);
  assert.equal(counter.count, 3);
});
