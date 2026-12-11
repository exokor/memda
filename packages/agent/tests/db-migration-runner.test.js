'use strict';

// (the live-data migration-authority design): schema-ahead is fail-closed.
//
// A database whose stored version is HIGHER than the code's targetVersion means
// a newer process already migrated it. Before this guard the runner silently did
// nothing (the for-loop `for (v = from+1; v <= targetVersion; v++)` never ran),
// so an old daemon happily kept writing against a schema it does not understand.
// Now apply() throws SchemaAheadError BEFORE any backup, and status() reports
// `ahead`.
//
// Unit tier: the runner takes any object with better-sqlite3's synchronous shape,
// so this drives a recording fake — no sqlite driver, no temp files, no live data.
// Real-handle behaviour under a concurrent owner is covered by
// tests-integration/brain-open-mode-storm.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createMigrationRunner,
  SchemaAheadError,
} = require('@memda/shared/db-migration-runner');

const QUIET_LOG = { warn() {}, error() {}, log() {} };

/** Minimal stand-in for a better-sqlite3 Database: records exec()'d SQL, answers
 * the one sqlite_master probe status() makes, and runs transactions inline. */
function fakeDb(name = '/tmp/does-not-exist/fake.db') {
  const execCalls = [];
  return {
    name,
    execCalls,
    exec(sql) { execCalls.push(String(sql)); },
    prepare() { return { get: () => ({ n: 1 }), all: () => [], run: () => {} }; },
    transaction(fn) { return (...args) => fn(...args); },
  };
}

/** A runner over a two-step ladder (targetVersion 2) plus the mutable version
 * store behind it, so assertions can read the stamp back directly. */
function makeRunnerWithStore(version, extra = {}) {
  const store = { value: version };
  const runner = createMigrationRunner({
    name: 'schema-ahead-fixture',
    migrations: {
      1: { label: 'one', up: (d) => d.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY)') },
      2: { label: 'two', up: (d) => d.exec('CREATE TABLE t2 (id INTEGER PRIMARY KEY)') },
    },
    baseline: (d) => d.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY)'),
    versionStore: { get: () => store.value, set: (_d, v) => { store.value = v; } },
    log: QUIET_LOG,
    ...extra,
  });
  return { runner, store };
}

test('SchemaAheadError is exported with the BRAIN_SCHEMA_AHEAD code', () => {
  assert.equal(typeof SchemaAheadError, 'function');
  const err = new SchemaAheadError({ version: 63, targetVersion: 62, name: 'memda-brain' });
  assert.equal(err.code, 'BRAIN_SCHEMA_AHEAD');
  assert.equal(err.name, 'SchemaAheadError');
  assert.equal(err.version, 63);
  assert.equal(err.targetVersion, 62);
});

test('apply() on a DB ahead of the code throws BRAIN_SCHEMA_AHEAD and never stamps', () => {
  const { runner, store } = makeRunnerWithStore(3); // targetVersion is 2
  const d = fakeDb();
  assert.throws(
    () => runner.apply(d, { isFresh: false }),
    (error) => {
      assert.equal(error.code, 'BRAIN_SCHEMA_AHEAD');
      assert.equal(error.version, 3);
      assert.equal(error.targetVersion, 2);
      return true;
    },
  );
  assert.equal(store.value, 3, 'the stamp must not move');
  assert.deepEqual(d.execCalls, [], 'no migration step may run');
});

test('apply() throws BEFORE taking a pre-migration backup', () => {
  const backupDir = path.join(os.tmpdir(), `memda-schema-ahead-backup-${process.pid}`);
  fs.rmSync(backupDir, { recursive: true, force: true });
  try {
    const { runner } = makeRunnerWithStore(9, { backup: { dir: backupDir, enabled: true } });
    const d = fakeDb();
    assert.throws(() => runner.apply(d, { isFresh: false }), { code: 'BRAIN_SCHEMA_AHEAD' });
    assert.equal(fs.existsSync(backupDir), false, 'the backup dir must not even be created');
    assert.deepEqual(d.execCalls, [], 'no VACUUM INTO may run on a schema-ahead refusal');
  } finally {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
});

test('a forced re-run of a rewound range on an ahead DB is still refused', () => {
  const { runner } = makeRunnerWithStore(5);
  assert.throws(
    () => runner.apply(fakeDb(), { isFresh: false, forceFromVersion: 1 }),
    { code: 'BRAIN_SCHEMA_AHEAD' },
  );
});

test('apply() on a DB at or below the target is unaffected', () => {
  const { runner, store } = makeRunnerWithStore(1);
  const result = runner.apply(fakeDb(), { isFresh: false });
  assert.deepEqual(result.applied, [2]);
  assert.equal(store.value, 2);
});

test('allowSchemaAhead lets a deliberate SUB-ladder run past its own max (CTM pre-v18 half)', () => {
  // CTM splits its ladder at the reserved v18 boundary: the pre-v18 runner's
  // targetVersion is 17 while settings.schema_version is already past it. That is
  // not a newer process's footprint, so it must not raise the refusal.
  const { runner, store } = makeRunnerWithStore(7, { allowSchemaAhead: true });
  const result = runner.apply(fakeDb(), { isFresh: false });
  assert.deepEqual(result.applied, [], 'no step below the stamp is replayed');
  assert.equal(store.value, 7, 'the stamp must not move backwards');
  assert.equal(runner.status(fakeDb()).ahead, true, 'status still reports the fact honestly');
});

test('status() reports ahead:true only when the DB is past the code target', () => {
  assert.equal(makeRunnerWithStore(3).runner.status(fakeDb()).ahead, true);
  assert.equal(makeRunnerWithStore(2).runner.status(fakeDb()).ahead, false);
  assert.equal(makeRunnerWithStore(1).runner.status(fakeDb()).ahead, false);
  const s = makeRunnerWithStore(3).runner.status(fakeDb());
  assert.equal(s.version, 3);
  assert.equal(s.targetVersion, 2);
});
