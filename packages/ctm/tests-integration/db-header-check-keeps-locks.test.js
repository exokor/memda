'use strict';

// POSIX releases EVERY advisory lock the whole process holds on a file when ANY fd on that file
// is closed. db.js's old `_hasSqliteHeader` did `fs.openSync(filePath,'r')` +
// `fs.readSync(16 bytes)` + `fs.closeSync(fd)`, so the boot integrity probe on the LIVE
// core.db/telemetry.db silently dropped CTM's own SQLite locks (Experiment 1,
// Experiment 3). The fixed body opens through SQLite instead: SQLite's unix VFS keeps one lock record
// per inode, so an in-process SQLite open/close keeps the locks (Experiment 3 row 2).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const { _hasSqliteHeader } = require('../db');

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-header-locks-'));
}

// The lock oracle of Experiment 3: a CHILD process opens the file with
// locking_mode=EXCLUSIVE and busy timeout 0, reads once, closes. If this process still holds a
// lock on the file the child fails SQLITE_BUSY ("database is locked"); once this process has
// dropped its locks the child takes EXCLUSIVE and exits 0.
function runLockOracle(dbPath, query = 'select count(*) as n from t') {
  const script = [
    'const D = require(process.argv[1]);',
    'const b = new D(process.argv[2], { timeout: 0 });',
    "b.pragma('locking_mode=EXCLUSIVE');",
    `b.prepare(${JSON.stringify(query)}).get();`,
    'b.close();',
  ].join('\n');
  return spawnSync(process.execPath, ['-e', script, require.resolve('better-sqlite3'), dbPath], { encoding: 'utf8' });
}

function makeLiveWalDb(dir, name = 'task-manager.db') {
  const dbPath = path.join(dir, name);
  const conn = new Database(dbPath);
  conn.pragma('journal_mode = WAL');
  conn.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  conn.prepare('INSERT INTO t (v) VALUES (?)').run('live');
  return { dbPath, conn };
}

test('_hasSqliteHeader opens no plain fd -- a live WAL writer keeps every lock across 3 calls', () => {
  const dir = mkTmpDir();
  const { dbPath, conn } = makeLiveWalDb(dir);
  try {
    assert.ok(fs.existsSync(`${dbPath}-wal`), 'the fixture writer must have a live WAL');

    for (let i = 0; i < 3; i += 1) {
      assert.equal(_hasSqliteHeader(dbPath), true, `call ${i + 1} must report a valid SQLite header`);
    }

    const refused = runLockOracle(dbPath);
    assert.notEqual(refused.status, 0,
      `lock oracle must still be refused after _hasSqliteHeader: stdout=${refused.stdout} stderr=${refused.stderr}`);
    assert.match(String(refused.stderr), /database is locked|SQLITE_BUSY/i,
      `oracle must fail on the lock, not something else: ${refused.stderr}`);

    // Positive control -- the oracle really does detect a dropped lock: a plain fs open()+close()
    // of the live db (exactly what the old header read did) releases this process's locks, and
    // then the child takes EXCLUSIVE.
    fs.closeSync(fs.openSync(dbPath, 'r'));
    const allowed = runLockOracle(dbPath);
    assert.equal(allowed.status, 0,
      `oracle must succeed once the process's locks were dropped by fs open()/close(): ${allowed.stderr}`);
  } finally {
    try { conn.close(); } catch { /* expected: the positive control unlinked this writer's WAL */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-SQLite file is false; a zero-byte file and a missing file are true', () => {
  const dir = mkTmpDir();
  try {
    const textPath = path.join(dir, 'notes.txt');
    fs.writeFileSync(textPath, 'this is not a sqlite database, not even close\n');
    assert.equal(_hasSqliteHeader(textPath), false, '16 non-SQLite bytes must report no header');

    const emptyPath = path.join(dir, 'empty.db');
    fs.writeFileSync(emptyPath, '');
    assert.equal(_hasSqliteHeader(emptyPath), true, 'a zero-byte file is an empty db, not an invalid header');

    assert.equal(_hasSqliteHeader(path.join(dir, 'missing.db')), true, 'a missing file is not an invalid header (stat only)');

    // A real SQLite file whose header is valid but smaller than 16 bytes is still a db-shaped
    // answer: SQLite's own open classifies it (never the header check).
    const tinyPath = path.join(dir, 'tiny.db');
    fs.writeFileSync(tinyPath, 'SQLite format 3');
    assert.equal(typeof _hasSqliteHeader(tinyPath), 'boolean');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
