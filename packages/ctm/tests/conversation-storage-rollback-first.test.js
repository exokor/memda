'use strict';
// Rollback-first: the `.legacy-rollback.db` copy is a TRUE pre-migration snapshot.
//
// The copy used to be written by the run's own `rollback_backup` phase, which sits after the
// backfill, after `rebuild_memda` and after the shadow verification -- so it could not bring
// back what the run itself had already deleted (the rebuild hard-deletes brain rows).
// bin/conversation-storage-rollback-first.js moves the copy to the first mutation
// and keeps it stable across a crash/resume. This file exercises that module directly against
// synthetic fixtures; tests-integration/conversation-storage-auto-migration.test.js asserts the
// same property through the real service, and that a restore of the copy re-runs the migration.
//
// Fixture ids are invented; everything here is exported to a public repo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const rollbackFirst = require('../bin/conversation-storage-rollback-first');
const migration = require('../../../tools/conversation-storage-v2-migration');
const { ROLLBACK_COPY_PATTERN } = require('../bin/conversation-storage-rollback-retention');

// Guard: never touch a real data home. Every fixture root must live under os.tmpdir().
function openFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = fs.realpathSync.native(os.tmpdir());
  const target = fs.realpathSync.native(dir);
  assert.ok(target === real || target.startsWith(real + path.sep),
    `fixture root ${target} must live under os.tmpdir() (${real})`);
  return dir;
}

// The caller's own opener (auto-migration-lib.js's `_withDb`): the module under test opens no
// database handle itself, so the fixture supplies one.
function withDb(spec, callback, readonly = false) {
  const db = new Database(spec.path, readonly ? { readonly: true, fileMustExist: true } : undefined);
  try { return callback(db); } finally { db.close(); }
}

// A stand-in for one `_databaseSpecs()` entry: the module only ever reads `.id`, `.kind` and
// `.path`.
function writeLegacyDatabase(filePath, rows) {
  const db = new Database(filePath);
  try {
    db.exec('CREATE TABLE legacy_rows (id INTEGER PRIMARY KEY, text TEXT);');
    const insert = db.prepare('INSERT INTO legacy_rows (id, text) VALUES (?, ?)');
    for (const [id, text] of rows) insert.run(id, text);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
}

function legacyRows(filePath) {
  const db = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT id, text FROM legacy_rows ORDER BY id').all().map((row) => [row.id, row.text]);
  } finally { db.close(); }
}

function tableNames(filePath) {
  const db = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
  } finally { db.close(); }
}

function freshState(migrationId = '00000000-0000-4000-8000-0000000000aa') {
  return { schemaVersion: 1, migrationId, databases: {}, cleanBackups: {} };
}

test('the copy is taken for every planned database and holds the PRE-mutation content', (t) => {
  const dir = openFixture(t, 'rollback-first-pre-');
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const ctmPath = path.join(dir, 'task-manager.db');
  const memdaPath = path.join(dir, 'memda-brain.db');
  writeLegacyDatabase(ctmPath, [[1, 'legacy prompt'], [2, 'legacy final']]);
  writeLegacyDatabase(memdaPath, [[1, 'native row']]);
  const state = freshState();
  const specs = [
    { id: 'ctm', kind: 'ctm', path: ctmPath },
    { id: 'memda', kind: 'memda', path: memdaPath },
  ];

  const taken = rollbackFirst.ensureRollbackCopies({ specs, state, backupDir, withDb, migration });

  assert.deepEqual(taken, ['ctm', 'memda'], 'a fresh run takes one copy per planned database');
  for (const spec of specs) {
    const record = state.databases[spec.id].rollbackBackup;
    // The record shape the retention sweep and the retire pass read is unchanged.
    assert.equal(record.path, rollbackFirst.rollbackCopyPath(backupDir, spec, state.migrationId));
    assert.equal(record.verified, true);
    assert.equal(record.bytes, fs.statSync(record.path).size);
    assert.equal(fs.statSync(record.path).mode & 0o777, 0o600, 'the copy is private');
    // ...and the file name is the one the boot-time expiry recognises.
    assert.match(path.basename(record.path), ROLLBACK_COPY_PATTERN);
    assert.deepEqual(legacyRows(record.path), legacyRows(spec.path), 'row-equal to the live database');
  }

  // "Pre-mutation" is the claim: mutate the live databases the way the backfill/rebuild would,
  // and the copies are unmoved.
  const mutate = new Database(ctmPath);
  try { mutate.exec("CREATE TABLE conversation_text_items_v2 (stable_key TEXT PRIMARY KEY, text TEXT); INSERT INTO conversation_text_items_v2 VALUES ('k1','backfilled')"); }
  finally { mutate.close(); }
  assert.equal(tableNames(state.databases.ctm.rollbackBackup.path).includes('conversation_text_items_v2'), false,
    'the snapshot predates the backfill table');
  assert.deepEqual(legacyRows(state.databases.ctm.rollbackBackup.path), [[1, 'legacy prompt'], [2, 'legacy final']]);

  // A second call (the run's `rollback_backup` phase) is a no-op: same paths, same bytes, and
  // nothing is re-taken.
  const before = specs.map((spec) => ({ ...state.databases[spec.id].rollbackBackup }));
  const again = rollbackFirst.ensureRollbackCopies({ specs, state, backupDir, withDb, migration });
  assert.deepEqual(again, [], 'a database that already has its copy is left alone');
  for (const [index, spec] of specs.entries()) {
    assert.deepEqual(state.databases[spec.id].rollbackBackup, before[index]);
  }
});

test('a resumed run reuses the copy it already took, never a half-migrated snapshot', (t) => {
  const dir = openFixture(t, 'rollback-first-resume-');
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const ctmPath = path.join(dir, 'task-manager.db');
  writeLegacyDatabase(ctmPath, [[1, 'pre-migration']]);
  const state = freshState();
  const specs = [{ id: 'ctm', kind: 'ctm', path: ctmPath }];

  rollbackFirst.ensureRollbackCopies({ specs, state, backupDir, withDb, migration });
  const first = { ...state.databases.ctm.rollbackBackup };
  const firstMtime = fs.statSync(first.path).mtimeMs;

  // The run is interrupted mid-backfill: the live database is now half-migrated.
  const halfMigrated = new Database(ctmPath);
  try { halfMigrated.exec("CREATE TABLE conversation_text_items_v2 (stable_key TEXT PRIMARY KEY, text TEXT); INSERT INTO conversation_text_items_v2 VALUES ('k1','half-migrated')"); }
  finally { halfMigrated.close(); }

  // The resume: buildMigrationRunState reuses the run's migrationId, so the journal entry is
  // the same target, and the copy must NOT be re-taken from the mutated database.
  const resumed = freshState(state.migrationId);
  resumed.databases.ctm = state.databases.ctm;
  const taken = rollbackFirst.ensureRollbackCopies({ specs, state: resumed, backupDir, withDb, migration });

  assert.deepEqual(taken, [], 'a resumed run takes no new copy');
  assert.deepEqual(resumed.databases.ctm.rollbackBackup, first);
  assert.equal(fs.statSync(first.path).mtimeMs, firstMtime, 'the copy on disk is untouched');
  assert.deepEqual(legacyRows(first.path), [[1, 'pre-migration']], 'still the pre-migration snapshot');
});

test('an unrecorded copy at the target path is adopted after an integrity check, a corrupt one is refused', (t) => {
  const dir = openFixture(t, 'rollback-first-adopt-');
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const ctmPath = path.join(dir, 'task-manager.db');
  writeLegacyDatabase(ctmPath, [[1, 'live']]);
  const state = freshState();
  const specs = [{ id: 'ctm', kind: 'ctm', path: ctmPath }];
  const target = rollbackFirst.rollbackCopyPath(backupDir, specs[0], state.migrationId);

  // A leftover copy from an aborted attempt whose journal entry was lost: adopt it, do not
  // overwrite it (code that re-took it would silently replace a real snapshot).
  writeLegacyDatabase(target, [[1, 'leftover']]);
  const adopted = rollbackFirst.ensureRollbackCopies({ specs, state, backupDir, withDb, migration });
  assert.deepEqual(adopted, ['ctm']);
  assert.deepEqual(legacyRows(state.databases.ctm.rollbackBackup.path), [[1, 'leftover']]);

  // A corrupt file at the target is refused by name, never copied over.
  fs.writeFileSync(target, 'not a sqlite database at all');
  assert.throws(
    () => rollbackFirst.ensureRollbackCopies({ specs, state: freshState(), backupDir, withDb, migration }),
    (error) => {
      assert.equal(error.code, 'conversation_migration_backup_failed');
      assert.equal(error.database, 'ctm');
      return true;
    },
  );
});

test('rollbackCopyPath keeps the `<id>-<migrationId>.legacy-rollback.db` naming retention matches', () => {
  const spec = { id: 'ctm_core', kind: 'ctm', path: '/nowhere/core.db' };
  assert.equal(rollbackFirst.rollbackCopyPath('/b', spec, 'abc-123'),
    path.join('/b', 'ctm_core-abc-123.legacy-rollback.db'));
  assert.match('ctm_core-abc-123.legacy-rollback.db', ROLLBACK_COPY_PATTERN);
});
