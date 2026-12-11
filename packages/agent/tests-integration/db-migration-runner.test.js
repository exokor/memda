'use strict';

// Unit tests for the shared migration-runner
// primitive (packages/shared/db-migration-runner.js, mirrored at packages/agent/shared/). The
// module is dependency-free (only better-sqlite3 at the call site), so it is
// tested from memda's tree for hermetic-runner coverage — it is not memda
// specific. Every DB here is in-memory or a fresh temp-dir file; never touches
// ~/.memda/data or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  createMigrationRunner,
  pragmaVersionStore,
  settingsRowVersionStore,
  MigrationFailedError,
} = require('@memda/shared/db-migration-runner.js');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newDb() {
  return new Database(':memory:');
}

function newSettingsDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )
  `);
  return db;
}

test('T-halt/resume: failing step halts, store reads back v-1, later steps unrun; re-apply completes', () => {
  const db = newDb();
  const calls = [];
  let failStep2 = true;

  const migrations = {
    1: { up: (d) => { calls.push(1); d.exec('CREATE TABLE t1 (id INTEGER)'); }, label: 'create t1' },
    2: {
      up: (d) => {
        calls.push(2);
        if (failStep2) throw new Error('injected failure at v2');
        d.exec('CREATE TABLE t2 (id INTEGER)');
      },
      label: 'create t2',
    },
    3: { up: (d) => { calls.push(3); d.exec('CREATE TABLE t3 (id INTEGER)'); }, label: 'create t3' },
  };

  const runner = createMigrationRunner({
    name: 'halt-resume',
    migrations,
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });

  let threw = null;
  try {
    runner.apply(db, { isFresh: false });
  } catch (e) {
    threw = e;
  }

  assert.ok(threw instanceof MigrationFailedError, 'expected MigrationFailedError');
  assert.equal(threw.version, 2);
  assert.equal(pragmaVersionStore().get(db), 1, 'store must read back v-1');
  assert.deepEqual(calls, [1, 2], 'v3 must not have run');

  // Clear injection, re-apply -> completes; applied lists only 2..3.
  calls.length = 0;
  failStep2 = false;
  const result = runner.apply(db, { isFresh: false });
  assert.deepEqual(result.applied, [2, 3]);
  assert.deepEqual(calls, [2, 3]);
  assert.equal(pragmaVersionStore().get(db), 3);
});

test('T-fresh: baseline+stamp runs zero migration bodies, version lands at target', () => {
  const db = newDb();
  let baselineCalls = 0;
  const migrationCalls = { 1: 0, 2: 0 };

  const runner = createMigrationRunner({
    name: 'fresh',
    migrations: {
      1: { up: () => { migrationCalls[1]++; } },
      2: { up: () => { migrationCalls[2]++; } },
    },
    baseline: (d) => {
      baselineCalls++;
      d.exec('CREATE TABLE baselined (id INTEGER)');
    },
    versionStore: pragmaVersionStore(),
  });

  const result = runner.apply(db, { isFresh: true });

  assert.equal(baselineCalls, 1);
  assert.equal(migrationCalls[1], 0);
  assert.equal(migrationCalls[2], 0);
  assert.equal(result.baselined, true);
  assert.equal(result.backupPath, null);
  assert.equal(pragmaVersionStore().get(db), 2);
  assert.equal(runner.targetVersion, 2);
});

test('T-gap: registry {1,3} -> apply from 0 runs 1 and 3, version lands at 3', () => {
  const db = newDb();
  const ran = [];

  const runner = createMigrationRunner({
    name: 'gap',
    migrations: {
      1: { up: () => ran.push(1) },
      3: { up: () => ran.push(3) },
    },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });

  const result = runner.apply(db, { isFresh: false });

  assert.deepEqual(ran, [1, 3]);
  assert.deepEqual(result.applied, [1, 3]);
  assert.equal(pragmaVersionStore().get(db), 3);
});

test('T-rerunSafe: forceFromVersion skips rerunSafe:false steps; unsafe step data untouched', () => {
  const db = newDb();
  db.exec('CREATE TABLE data (id INTEGER, val TEXT)');
  db.exec("INSERT INTO data (id, val) VALUES (1, 'original')");
  const before = db.prepare('SELECT * FROM data').all();

  const unsafeCalls = [];
  const safeCalls = [];

  const runner = createMigrationRunner({
    name: 'rerun-safe',
    migrations: {
      1: { up: () => safeCalls.push(1) },
      2: {
        up: (d) => {
          unsafeCalls.push(2);
          d.exec("UPDATE data SET val = 'CLOBBERED'");
        },
        rerunSafe: false,
        label: 'clobbers data',
      },
      3: { up: () => safeCalls.push(3) },
    },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });

  pragmaVersionStore().set(db, 3); // already fully applied once

  const result = runner.apply(db, { isFresh: false, forceFromVersion: 1 });

  assert.deepEqual(result.skippedNotRerunSafe, [2]);
  assert.deepEqual(safeCalls, [1, 3]);
  assert.deepEqual(unsafeCalls, [], 'unsafe step must not execute');
  const after = db.prepare('SELECT * FROM data').all();
  assert.deepEqual(after, before, 'data must be byte-identical after forced re-run');
  assert.equal(pragmaVersionStore().get(db), 3);
});

test('T-rerunSafe: executed steps see ctx.isForcedRerun = true', () => {
  const db = newDb();
  let observedFlag = null;

  const runner = createMigrationRunner({
    name: 'forced-flag',
    migrations: {
      1: { up: (d, ctx) => { observedFlag = ctx.isForcedRerun; } },
    },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });

  runner.apply(db, { isFresh: false, forceFromVersion: 1 });
  assert.equal(observedFlag, true);
});

test('T-rerunSafe-monotonic: forced re-run never lowers the store when the target step is skipped', () => {
  const db = newDb();

  const runner = createMigrationRunner({
    name: 'monotonic-skip-target',
    migrations: {
      1: { up: () => {} },
      2: { up: () => {}, rerunSafe: false, label: 'unsafe at target' },
    },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });

  // Fully applied once already: store sits at targetVersion (2).
  pragmaVersionStore().set(db, 2);

  const result = runner.apply(db, { isFresh: false, forceFromVersion: 1 });

  assert.deepEqual(result.skippedNotRerunSafe, [2]);
  // Before the fix: the gap/step-stamping walk would drive the store down
  // to 1 (the last version it touched) even though it started at 2 — a
  // forced re-run must never LOWER the store below the pre-call `from`.
  assert.equal(
    pragmaVersionStore().get(db),
    2,
    'store must remain at targetVersion — forced re-run must not lower it'
  );
});

test('T-rerunSafe-monotonic: a mid-forced-rerun crash never leaves the store below the pre-call `from`', () => {
  const db = newDb();

  const runner = createMigrationRunner({
    name: 'monotonic-crash',
    migrations: {
      1: { up: () => {} },
      2: { up: () => {} },
      3: {
        up: () => {
          throw new Error('simulated crash mid-forced-rerun at v3');
        },
        label: 'crashes',
      },
      4: { up: () => {} },
    },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });

  // Store already fully applied to targetVersion (4); force a re-run from
  // below it (e.g. an invariant-recovery rewind) that crashes partway.
  pragmaVersionStore().set(db, 4);
  const from = pragmaVersionStore().get(db);

  assert.throws(
    () => runner.apply(db, { isFresh: false, forceFromVersion: 1 }),
    MigrationFailedError
  );

  assert.equal(
    pragmaVersionStore().get(db),
    from,
    'a mid-forced-rerun crash must never lower the store below the pre-call `from` — ' +
      'the next (normal) boot must not be tricked into re-applying already-applied ' +
      'non-rerunSafe steps'
  );
});

test('T-txn: failing step rolls back its partial DDL (column absent after failure)', () => {
  const db = newDb();
  db.exec('CREATE TABLE widgets (id INTEGER)');

  const runner = createMigrationRunner({
    name: 'txn-rollback',
    migrations: {
      1: {
        up: (d) => {
          d.exec('ALTER TABLE widgets ADD COLUMN partial TEXT');
          throw new Error('fail after partial DDL');
        },
      },
    },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });

  assert.throws(() => runner.apply(db, { isFresh: false }), MigrationFailedError);

  const info = db.prepare('PRAGMA table_info(widgets)').all();
  assert.ok(!info.some((c) => c.name === 'partial'), 'column must be rolled back');
  assert.equal(pragmaVersionStore().get(db), 0);
});

test('T-ensures: runs once per handle (memoized); throwing ensure retries next call; new handle re-runs', () => {
  const db1 = newDb();
  let count = 0;
  let shouldThrow = true;

  const runner = createMigrationRunner({
    name: 'ensures',
    migrations: { 1: { up: () => {} } },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
    ensures: [
      {
        label: 'flaky-ensure',
        run: () => {
          count++;
          if (shouldThrow) throw new Error('ensure failure');
        },
      },
    ],
  });

  assert.throws(() => runner.runEnsures(db1), /ensure failure/);
  assert.equal(count, 1);

  // Retries on next call for the SAME handle since it stayed unmarked.
  shouldThrow = false;
  runner.runEnsures(db1);
  assert.equal(count, 2);

  // Now memoized: a further call does not re-run.
  runner.runEnsures(db1);
  assert.equal(count, 2);

  // A second handle re-runs independently.
  const db2 = newDb();
  runner.runEnsures(db2);
  assert.equal(count, 3);
});

test('T-backup: created when pending > 0, keep=2 prunes oldest, enabled:false skips', () => {
  const dir = tmpDir('memda-migrate-backup-');

  const makeRunner = (backupOpts) =>
    createMigrationRunner({
      name: 'backup-db',
      migrations: { 1: { up: () => {} } },
      baseline: () => {},
      versionStore: pragmaVersionStore(),
      backup: backupOpts,
    });

  // enabled:false -> no backup file at all.
  {
    const db = newDb();
    const runner = makeRunner({ dir, enabled: false });
    const result = runner.apply(db, { isFresh: false });
    assert.equal(result.backupPath, null);
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('backup-db-pre-v')).length, 0);
  }

  // Pre-seed 4 older fake backups with known, well-separated mtimes (all
  // far in the past) so pruning has deterministic newest-2-survive material
  // independent of the real-clock second-resolution stamp used by a live
  // backup (two live backups issued back-to-back in a fast test run could
  // otherwise collide on the same filename).
  const older = [
    'backup-db-pre-v1-19990101000001.db',
    'backup-db-pre-v1-19990101000002.db',
    'backup-db-pre-v1-19990101000003.db',
    'backup-db-pre-v1-19990101000004.db',
  ];
  const baseMtime = Date.now() / 1000 - 10000;
  older.forEach((f, i) => {
    const p = path.join(dir, f);
    fs.writeFileSync(p, 'fake');
    fs.utimesSync(p, baseMtime + i, baseMtime + i);
  });

  // A live apply creates a 5th (real, newest-by-far) backup, then prunes to
  // keep=2: the real file (newest) + older[3] (2nd newest) survive; the
  // 3 oldest seeded fakes must be gone.
  let realBackupPath;
  {
    const db = newDb();
    const runner = makeRunner({ dir, keep: 2 });
    const result = runner.apply(db, { isFresh: false });
    assert.ok(result.backupPath, 'backup path expected');
    assert.ok(fs.existsSync(result.backupPath));
    realBackupPath = result.backupPath;
    db.close();
  }

  const remaining = fs.readdirSync(dir).filter((f) => f.startsWith('backup-db-pre-v') && f.endsWith('.db'));
  assert.equal(remaining.length, 2, 'keep=2 must prune to the newest 2');
  assert.ok(remaining.includes(path.basename(realBackupPath)), 'newest (real) backup must survive');
  assert.ok(remaining.includes(older[3]), '2nd-newest (older[3]) must survive');
  assert.ok(
    !remaining.includes(older[0]) && !remaining.includes(older[1]) && !remaining.includes(older[2]),
    'the 3 oldest seeded backups must be pruned'
  );
});

test('T-backup: simulated failure (dir is a file) logs and continues, migrations still apply', () => {
  const parent = tmpDir('memda-migrate-backup-fail-');
  const fileAsDir = path.join(parent, 'not-a-dir');
  fs.writeFileSync(fileAsDir, 'i am a file, not a dir');

  const db = newDb();
  const errors = [];
  const log = { ...console, error: (msg) => errors.push(msg), warn: () => {} };

  const runner = createMigrationRunner({
    name: 'backup-fail',
    migrations: { 1: { up: (d) => d.exec('CREATE TABLE ok (id INTEGER)') } },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
    backup: { dir: fileAsDir },
    log,
  });

  const result = runner.apply(db, { isFresh: false });
  assert.equal(result.backupPath, null);
  assert.ok(errors.length >= 1, 'backup failure must be logged');
  assert.deepEqual(result.applied, [1], 'migrations still apply despite backup failure');
});

// Headroom clause — VACUUM INTO
// writes a full copy of the live db, so attemptBackup() must refuse to run it when the
// backup dir's filesystem doesn't have at least 2x the db's size free. statfsSync's real
// free-space numbers aren't reliably fakeable on tmpfs, so `backup.minFreeBytes` is a
// test-only override that replaces the 2x-dbsize computation entirely.
test('T-backup: minFreeBytes override forces a low-disk skip — logged, backupPath null, no file written', () => {
  const dir = tmpDir('memda-migrate-backup-lowdisk-');
  const db = newDb();
  const errors = [];
  const log = { ...console, error: (msg) => errors.push(msg), warn: () => {} };

  const runner = createMigrationRunner({
    name: 'backup-lowdisk',
    migrations: { 1: { up: (d) => d.exec('CREATE TABLE ok (id INTEGER)') } },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
    backup: { dir, minFreeBytes: Number.MAX_SAFE_INTEGER },
    log,
  });

  const result = runner.apply(db, { isFresh: false });
  assert.equal(result.backupPath, null, 'backup must be skipped, not attempted');
  assert.ok(
    errors.some((m) => /headroom/i.test(m)),
    `expected a headroom-skip message to be logged, got: ${JSON.stringify(errors)}`
  );
  assert.deepEqual(result.applied, [1], 'migrations still apply despite the backup skip');
  assert.equal(fs.readdirSync(dir).length, 0, 'no backup file must have been written');
});

// A VACUUM INTO that fails mid-flight (here: the exact target path is pre-occupied by
// a directory, so SQLite cannot open it as a database file) must never leave a partial
// output file sitting in the backup dir — it would pollute the keep-N prune's mtime-sorted
// list. The runner computes the target filename internally from name/targetVersion/now(),
// so this test pre-occupies both the current-second and next-second candidate filenames to
// cover the (rare) second-boundary race deterministically.
test('T-backup: failed VACUUM (target path pre-occupied by a directory) leaves no partial .db file behind', () => {
  const dir = tmpDir('memda-migrate-backup-vacfail-');
  const db = newDb();
  db.exec('CREATE TABLE seed (id INTEGER)');
  const errors = [];
  const log = { ...console, error: (msg) => errors.push(msg), warn: () => {} };

  const pad2 = (n) => String(n).padStart(2, '0');
  const stampFor = (d) => (
    String(d.getFullYear()) + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
    pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds())
  );
  const name = 'backup-vacfail';
  const targetVersion = 1;
  const now = new Date();
  const candidates = [now, new Date(now.getTime() + 1000)].map(
    (d) => path.join(dir, `${name}-pre-v${targetVersion}-${stampFor(d)}.db`)
  );
  for (const candidate of candidates) fs.mkdirSync(candidate);

  const runner = createMigrationRunner({
    name,
    migrations: { [targetVersion]: { up: (d) => d.exec('CREATE TABLE ok (id INTEGER)') } },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
    backup: { dir },
    log,
  });

  const result = runner.apply(db, { isFresh: false });
  assert.equal(result.backupPath, null, 'backup must fail, not silently "succeed" against a directory');
  assert.ok(errors.length >= 1, 'VACUUM failure must be logged');
  assert.deepEqual(result.applied, [1], 'migrations still apply despite the backup failure');

  const survivingFiles = fs.readdirSync(dir).filter((f) => {
    const full = path.join(dir, f);
    return f.endsWith('.db') && fs.statSync(full).isFile();
  });
  assert.deepEqual(survivingFiles, [], `no partial .db FILE must survive this run, found: ${JSON.stringify(survivingFiles)}`);
});

test("T-backup: CTM_MIGRATE_BACKUP='0' disables backup by default", () => {
  const prev = process.env.CTM_MIGRATE_BACKUP;
  process.env.CTM_MIGRATE_BACKUP = '0';
  try {
    const dir = tmpDir('memda-migrate-backup-envoff-');
    const db = newDb();
    const runner = createMigrationRunner({
      name: 'backup-envoff',
      migrations: { 1: { up: () => {} } },
      baseline: () => {},
      versionStore: pragmaVersionStore(),
      backup: { dir }, // no explicit enabled -> falls to env default
    });
    const result = runner.apply(db, { isFresh: false });
    assert.equal(result.backupPath, null);
    assert.equal(fs.readdirSync(dir).length, 0);
  } finally {
    if (prev === undefined) delete process.env.CTM_MIGRATE_BACKUP;
    else process.env.CTM_MIGRATE_BACKUP = prev;
  }
});

test('T-stores: pragmaVersionStore round-trips PRAGMA user_version', () => {
  const db = newDb();
  const store = pragmaVersionStore();
  assert.equal(store.get(db), 0);
  store.set(db, 7);
  assert.equal(store.get(db), 7);
  assert.equal(db.pragma('user_version', { simple: true }), 7);
});

test('T-stores: settingsRowVersionStore round-trips a settings(key,value) row as text', () => {
  const db = newSettingsDb();
  const store = settingsRowVersionStore({ getDb: (d) => d, key: 'schema_version' });

  assert.equal(store.get(db), 0, 'missing row reads as 0');
  store.set(db, 5);
  const row = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get();
  assert.equal(row.value, '5', 'value must be stored as text via String(version)');
  assert.equal(store.get(db), 5, 'parseInt(value, 10) round-trips');

  store.set(db, 12);
  assert.equal(store.get(db), 12, 'ON CONFLICT DO UPDATE overwrites in place');
  assert.equal(db.prepare("SELECT count(*) n FROM settings WHERE key = 'schema_version'").get().n, 1);
});

test('T-derived: targetVersion is derived from the registry; empty migrations throws TypeError', () => {
  const runner = createMigrationRunner({
    name: 'derived',
    migrations: { 1: { up: () => {} }, 5: { up: () => {} }, 3: { up: () => {} } },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
  });
  assert.equal(runner.targetVersion, 5);

  assert.throws(
    () =>
      createMigrationRunner({
        name: 'empty',
        migrations: {},
        baseline: () => {},
        versionStore: pragmaVersionStore(),
      }),
    TypeError
  );

  assert.throws(
    () =>
      createMigrationRunner({
        name: 'non-integer-key',
        migrations: { '1.5': { up: () => {} } },
        baseline: () => {},
        versionStore: pragmaVersionStore(),
      }),
    TypeError
  );
});

test('status(db): fresh flag, pending list, and invariant issues', () => {
  const db = newDb();

  const runner = createMigrationRunner({
    name: 'status-check',
    migrations: {
      1: { up: (d) => d.exec('CREATE TABLE widgets (id INTEGER)') },
      2: { up: (d) => d.exec('ALTER TABLE widgets ADD COLUMN name TEXT') },
    },
    baseline: (d) => d.exec('CREATE TABLE widgets (id INTEGER, name TEXT)'),
    versionStore: pragmaVersionStore(),
    invariants: [{ version: 2, table: 'widgets', column: 'name' }],
  });

  const freshStatus = runner.status(db);
  assert.equal(freshStatus.fresh, true);
  assert.equal(freshStatus.version, 0);
  assert.deepEqual(freshStatus.pending, [1, 2]);

  runner.apply(db, { isFresh: true });
  const afterFresh = runner.status(db);
  assert.equal(afterFresh.fresh, false);
  assert.equal(afterFresh.version, 2);
  assert.deepEqual(afterFresh.pending, []);
  assert.deepEqual(afterFresh.invariantIssues, []);
});

test('status(db): invariantIssues reported when a column is missing', () => {
  const db = newDb();
  db.exec('CREATE TABLE widgets (id INTEGER)');

  const runner = createMigrationRunner({
    name: 'status-invariant-miss',
    migrations: { 1: { up: () => {} } },
    baseline: () => {},
    versionStore: pragmaVersionStore(),
    invariants: [{ version: 1, table: 'widgets', column: 'name' }],
  });
  pragmaVersionStore().set(db, 1);

  const s = runner.status(db);
  assert.deepEqual(s.invariantIssues, [{ table: 'widgets', column: 'name', version: 1 }]);
});
