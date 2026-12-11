'use strict';

// Follow-ups: the ASYNC pre-migration backup.
//
// VACUUM INTO is one synchronous statement: it holds the main thread for its whole
// duration, so every main-thread timer in the process — Memda's liveness heartbeat
// included — is starved for that long. prepareBackup() takes the same copy with better-sqlite3's
// stepped db.backup(), which yields to the event loop between page batches, and
// remembers the file so the following apply() reuses it instead of copying twice.
//
// These drive real better-sqlite3 handles against temp-dir files (the sync backup
// tests in tests-integration/db-migration-runner.test.js do the same); never
// ~/.memda/data, never ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createMigrationRunner, pragmaVersionStore } = require('@memda/shared/db-migration-runner');

// Asks for >= 2,000 pages; 3,000 rows of 3 kB is ~3,009 pages (measured),
// which is also enough real work for several event-loop turns (100 pages each).
const ROWS = 3000;
const TARGET_VERSION = 2;

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function quietLog(errors = []) {
  return { log() {}, warn() {}, error: (msg) => errors.push(String(msg)) };
}

/** A real on-disk db of ROWS x 3 kB rows — several thousand pages. */
function makePagedDb(dir, { userVersion = TARGET_VERSION - 1 } = {}) {
  const dbPath = path.join(dir, 'src.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE pad (id INTEGER PRIMARY KEY, blob TEXT)');
  const insert = db.prepare('INSERT INTO pad (blob) VALUES (?)');
  db.transaction(() => {
    for (let i = 0; i < ROWS; i += 1) insert.run('x'.repeat(3000));
  })();
  db.pragma(`user_version = ${userVersion}`);
  return { db, dbPath };
}

/** A two-step ladder (targetVersion 2) over PRAGMA user_version — so a fixture left
 * at user_version 1 has exactly one pending step. */
function makeRunner(backupDir, extra = {}) {
  return createMigrationRunner({
    name: 'async-backup',
    migrations: {
      1: { up: (d) => d.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY)'), label: 'one' },
      2: { up: (d) => d.exec('CREATE TABLE t2 (id INTEGER PRIMARY KEY)'), label: 'two' },
    },
    baseline: (d) => d.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY)'),
    versionStore: pragmaVersionStore(),
    backup: { dir: backupDir },
    log: quietLog(),
    ...extra,
  });
}

/** Wrap a handle so every exec()'d statement is recorded (apply() must not run
 * VACUUM INTO when a prepared backup is available). */
function recordExec(db) {
  const calls = [];
  const real = db.exec.bind(db);
  db.exec = (sql) => {
    calls.push(String(sql));
    return real(sql);
  };
  return calls;
}

function backupFiles(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.db')) : [];
}

function rowCountIn(file) {
  const copy = new Database(file, { readonly: true });
  try {
    return copy.prepare('SELECT count(*) AS n FROM pad').get().n;
  } finally {
    copy.close();
  }
}

test('prepareBackup copies a >=2,000-page db on the event loop; apply() reuses the file, never VACUUM INTO', async () => {
  const dir = tmpDir('memda-async-backup-ok-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir);
  const runner = makeRunner(backupDir);
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.ok(
      db.pragma('page_count', { simple: true }) >= 2000,
      `fixture must be >= 2,000 pages, got ${db.pragma('page_count', { simple: true })}`
    );

    // An event-loop turn counter, alive for the duration of the backup: it can only
    // advance while the copy yields the loop back between page batches.
    let turns = 0;
    let ticker = null;
    const tick = () => { turns += 1; ticker = setImmediate(tick); };
    ticker = setImmediate(tick);

    let prepared;
    try {
      prepared = await runner.prepareBackup(ro);
    } finally {
      clearImmediate(ticker);
    }

    assert.ok(prepared, 'prepareBackup must return the backup path');
    assert.equal(path.dirname(prepared), backupDir);
    assert.ok(fs.existsSync(prepared), 'the backup file must exist');
    assert.equal(rowCountIn(prepared), ROWS, 'the backup must open with every source row');
    assert.ok(turns >= 1, `the event loop must have turned during the backup (turns=${turns})`);

    const execCalls = recordExec(db);
    const result = runner.apply(db, { isFresh: false });
    assert.equal(result.backupPath, prepared, 'apply() must reuse the prepared file');
    assert.equal(
      execCalls.filter((s) => /VACUUM\s+INTO/i.test(s)).length,
      0,
      `apply() must not run VACUUM INTO when a prepared backup exists: ${JSON.stringify(execCalls)}`
    );
    assert.deepEqual(result.applied, [2], 'the pending step still runs');
    assert.equal(backupFiles(backupDir).length, 1, 'exactly one backup file — nothing was copied twice');

    // The prepared backup is single-use: the second apply() is already at the target
    // version, so there is no backup at all (the slot was consumed, not left stale).
    const second = runner.apply(db, { isFresh: false });
    assert.equal(second.backupPath, null);
    assert.equal(backupFiles(backupDir).length, 1);
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a write from a second connection aborts the copy — null, no partial file, then apply() runs VACUUM INTO', async () => {
  const dir = tmpDir('memda-async-backup-restart-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir);
  const errors = [];
  const runner = makeRunner(backupDir, { log: quietLog(errors) });
  const writer = new Database(dbPath);
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    let wrote = false;
    // The write is injected through the wrapped handle's progress callback, so it is
    // ordered between two page batches of the copy — SQLite then restarts the copy
    // from page 0 and remainingPages jumps back up.
    const wrapped = {
      name: ro.name,
      pragma: (...args) => ro.pragma(...args),
      backup: (dest, options = {}) => ro.backup(dest, {
        progress(info) {
          if (!wrote && info.remainingPages <= info.totalPages - 200) {
            wrote = true;
            writer.prepare('INSERT INTO pad (blob) VALUES (?)').run('y'.repeat(3000));
          }
          return options.progress(info);
        },
      }),
    };

    const prepared = await runner.prepareBackup(wrapped, { pagesPerStep: 100 });
    assert.equal(wrote, true, 'the concurrent write must have happened, or this proves nothing');
    assert.equal(prepared, null, 'a restarted copy must be abandoned');
    assert.deepEqual(backupFiles(backupDir), [], 'no partial backup file may survive');
    assert.ok(
      errors.some((m) => /abandoned/.test(m)),
      `the abandonment must be logged: ${JSON.stringify(errors)}`
    );

    // The next apply() therefore takes the synchronous path, exactly as before.
    writer.close();
    const execCalls = recordExec(db);
    const result = runner.apply(db, { isFresh: false });
    assert.ok(result.backupPath, 'apply() must fall back to its own backup');
    assert.equal(
      execCalls.filter((s) => /VACUUM\s+INTO/i.test(s)).length,
      1,
      `apply() must take the synchronous VACUUM INTO path: ${JSON.stringify(execCalls)}`
    );
    assert.ok(fs.existsSync(result.backupPath));
    assert.equal(rowCountIn(result.backupPath), ROWS + 1, 'the fallback copy includes the concurrent write');
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a db already at the target version produces no backup', async () => {
  const dir = tmpDir('memda-async-backup-uptodate-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir, { userVersion: TARGET_VERSION });
  const runner = makeRunner(backupDir);
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(await runner.prepareBackup(ro), null);
    assert.equal(fs.existsSync(backupDir), false, 'the backup dir must not even be created');
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh db (user_version 0) produces no backup — the baseline path is apply({isFresh})', async () => {
  const dir = tmpDir('memda-async-backup-fresh-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir, { userVersion: 0 });
  const runner = makeRunner(backupDir);
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(await runner.prepareBackup(ro), null);
    assert.equal(fs.existsSync(backupDir), false);
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a schema-ahead db returns null instead of throwing (prepareBackup never throws)', async () => {
  const dir = tmpDir('memda-async-backup-ahead-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir, { userVersion: TARGET_VERSION + 5 });
  const runner = makeRunner(backupDir);
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(await runner.prepareBackup(ro), null);
    assert.equal(fs.existsSync(backupDir), false);
    // …and the sync path still refuses it, unchanged.
    assert.throws(() => runner.apply(db, { isFresh: false }), { code: 'BRAIN_SCHEMA_AHEAD' });
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup.enabled === false → no copy, no file', async () => {
  const dir = tmpDir('memda-async-backup-disabled-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir);
  const runner = makeRunner(backupDir, { backup: { dir: backupDir, enabled: false } });
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(await runner.prepareBackup(ro), null);
    assert.equal(fs.existsSync(backupDir), false);
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the headroom gate applies to the async path too — skip with a reason, no file', async () => {
  const dir = tmpDir('memda-async-backup-lowdisk-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir);
  const errors = [];
  const runner = makeRunner(backupDir, {
    backup: { dir: backupDir, minFreeBytes: Number.MAX_SAFE_INTEGER },
    log: quietLog(errors),
  });
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(await runner.prepareBackup(ro), null);
    assert.ok(
      errors.some((m) => /headroom/i.test(m)),
      `expected a headroom-skip message, got: ${JSON.stringify(errors)}`
    );
    assert.deepEqual(backupFiles(backupDir), [], 'no backup file may be written');
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the wall-clock bound aborts the copy — null, no partial file, apply() falls back to VACUUM INTO', async () => {
  const dir = tmpDir('memda-async-backup-deadline-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir);
  const runner = makeRunner(backupDir);
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // maxMs 0 is already exceeded by the time the FIRST progress callback runs, so the
    // abort does not depend on how long the copy actually takes.
    const prepared = await runner.prepareBackup(ro, { maxMs: -1 });
    assert.equal(prepared, null);
    assert.deepEqual(backupFiles(backupDir), [], 'no partial backup file may survive');

    const execCalls = recordExec(db);
    const result = runner.apply(db, { isFresh: false });
    assert.ok(result.backupPath);
    assert.equal(execCalls.filter((s) => /VACUUM\s+INTO/i.test(s)).length, 1);
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the async path prunes its own series to backup.keep, same as the sync path', async () => {
  const dir = tmpDir('memda-async-backup-prune-');
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const older = [1, 2, 3, 4].map((n) => `async-backup-pre-v${TARGET_VERSION}-1999010100000${n}.db`);
  const baseMtime = Date.now() / 1000 - 10000;
  older.forEach((f, i) => {
    const p = path.join(backupDir, f);
    fs.writeFileSync(p, 'fake');
    fs.utimesSync(p, baseMtime + i, baseMtime + i);
  });

  const { db, dbPath } = makePagedDb(dir);
  const runner = makeRunner(backupDir, { backup: { dir: backupDir, keep: 2 } });
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const prepared = await runner.prepareBackup(ro);
    assert.ok(prepared);
    const remaining = backupFiles(backupDir);
    assert.equal(remaining.length, 2, `keep=2 must prune to the newest 2, got ${JSON.stringify(remaining)}`);
    assert.ok(remaining.includes(path.basename(prepared)), 'the new backup must survive');
    assert.ok(remaining.includes(older[3]), 'the 2nd-newest seeded backup must survive');
  } finally {
    ro.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a prepareBackup from another db path is never reused by apply()', async () => {
  const dir = tmpDir('memda-async-backup-otherdb-');
  const backupDir = path.join(dir, 'backups');
  const { db, dbPath } = makePagedDb(dir);
  const runner = makeRunner(backupDir);
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  const other = new Database(':memory:');
  try {
    const prepared = await runner.prepareBackup(ro);
    assert.ok(prepared);
    // A handle for a DIFFERENT file must not inherit that path — it takes its own
    // backup (here an in-memory source, whose VACUUM INTO fails) rather than reporting
    // a file that is a copy of something else.
    const execCalls = recordExec(other);
    const result = runner.apply(other, { isFresh: false });
    assert.notEqual(result.backupPath, prepared, 'another file must never reuse the prepared path');
    assert.equal(
      execCalls.filter((s) => /VACUUM\s+INTO/i.test(s)).length,
      1,
      'it must take the synchronous path instead'
    );
  } finally {
    ro.close();
    other.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
