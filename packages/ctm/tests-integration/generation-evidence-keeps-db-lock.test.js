'use strict';

// Regression: the boot-time generation evidence read must not raw-open the live .db files.
//
// POSIX releases EVERY advisory lock the whole process holds on a file when ANY fd on that file is
// closed. databaseGenerationEvidence used fs.openSync/readSync/closeSync on every live database, so
// CTM silently dropped the SHARED lock its own open SQLite connection held at boot; nothing
// re-takes it, and a later foreign sqlite3 connection that takes EXCLUSIVE
// then checkpoints and UNLINKS the -wal/-shm under the running server. The fixed body reads the 4
// header bytes in a throwaway child process, whose close cannot touch this process's locks, and
// keeps the read-only SQLite open for schema_version (SQLite's unix VFS keeps one lock record per
// inode, so an in-process open/close keeps them -- the house pattern of
// tests-integration/db-header-check-keeps-locks.test.js).
//
// Tier: integration -- it spawns child processes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const {
  databaseGenerations,
  databaseGenerationEvidence,
} = require('../bin/conversation-storage-generation-evidence');

const BETTER_SQLITE = require.resolve('better-sqlite3');
const CHILD_TIMEOUT_MS = 15_000;

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-generation-evidence-lock-'));
}

// A foreign connection: open read-write, take EXCLUSIVE, read once, close. It is
// REFUSED ("database is locked") only while this process still holds a lock on the file; once the
// lock is gone it succeeds and its close checkpoints and unlinks the -wal.
const FOREIGN_EXCLUSIVE_READ = `
const Database = require(process.argv[1]);
const db = new Database(process.argv[2], { timeout: 0 });
db.pragma('locking_mode=EXCLUSIVE');
process.stdout.write(String(db.prepare('SELECT count(*) AS n FROM t').get().n));
db.close();
`;

// A plain read-write read+close must never be able to unlink the sidecars
// while the lock is held either.
const FOREIGN_PLAIN_READ = `
const Database = require(process.argv[1]);
const db = new Database(process.argv[2], { timeout: 0 });
process.stdout.write(String(db.prepare('SELECT count(*) AS n FROM t').get().n));
db.close();
`;

// The raw header change counter (bytes 24..27, big-endian), read out of process so it can never
// disturb this test process's locks -- the value the evidence must report.
const RAW_COUNTER = `
const fs = require('node:fs');
const header = Buffer.alloc(4);
const fd = fs.openSync(process.argv[1], 'r');
try {
  if (fs.readSync(fd, header, 0, 4, 24) !== 4) process.exit(2);
} finally { fs.closeSync(fd); }
process.stdout.write(String(header.readUInt32BE(0)));
`;

function runChild(script, dbPath) {
  return spawnSync(process.execPath, ['-e', script, BETTER_SQLITE, dbPath], {
    encoding: 'utf8', timeout: CHILD_TIMEOUT_MS,
  });
}

function rawChangeCounter(dbPath) {
  // RAW_COUNTER takes the file alone as argv[1], so it does not go through runChild (which passes
  // the better-sqlite3 path first).
  const result = spawnSync(process.execPath, ['-e', RAW_COUNTER, dbPath], {
    encoding: 'utf8', timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, `raw counter child failed: ${result.stderr}`);
  return Number(result.stdout);
}

test('generation evidence keeps the process lock: a foreign EXCLUSIVE close cannot unlink the WAL', (t) => {
  const dir = mkTmpDir();
  const dbPath = path.join(dir, 'x.db');
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const writer = new Database(dbPath);
  t.after(() => {
    try { writer.close(); } catch { /* expected: the writer may already be closed by a red run */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  writer.pragma('journal_mode = WAL');
  writer.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  writer.prepare('INSERT INTO t (v) VALUES (?)').run('row');
  writer.prepare('SELECT count(*) AS n FROM t').get();
  assert.ok(fs.existsSync(walPath), 'fixture must have a live -wal');
  assert.ok(fs.existsSync(shmPath), 'fixture must have a live -shm');

  // The read under test. Before the fix this raw-open/close dropped the writer's locks.
  const before = rawChangeCounter(dbPath);
  const evidence = databaseGenerations([{ id: 'x', path: dbPath }]);
  assert.equal(evidence.x.changeCounter, before, 'the evidence must report the raw header change counter');
  assert.equal(typeof evidence.x.schemaVersion, 'number', 'the evidence must still report schemaVersion');
  assert.equal(String(evidence.x.ino), String(fs.statSync(dbPath).ino), 'dev/ino must still come from stat');

  // A plain read-write read+close may never remove the sidecars.
  const plain = runChild(FOREIGN_PLAIN_READ, dbPath);
  assert.equal(plain.status, 0, `a plain foreign reader must still read: ${plain.stderr}`);
  assert.equal(plain.stdout, '1', 'the plain foreign reader must have seen the row');
  assert.ok(fs.existsSync(walPath), 'the -wal must survive a plain foreign read+close');

  // A foreign EXCLUSIVE read+close: REFUSED while the lock is held. Before the fix the lock
  // was already gone by here, so this reader succeeded and unlinked the -wal.
  const exclusive = runChild(FOREIGN_EXCLUSIVE_READ, dbPath);
  assert.notEqual(exclusive.status, 0,
    `the foreign EXCLUSIVE reader must be refused by the held lock: stdout=${exclusive.stdout} stderr=${exclusive.stderr}`);
  assert.match(String(exclusive.stderr), /database is locked|SQLITE_BUSY/i,
    `the refusal must be the lock, not another error: ${exclusive.stderr}`);

  assert.ok(fs.existsSync(walPath),
    'the -wal must survive the foreign EXCLUSIVE close: a missing -wal means the evidence read dropped this process\'s lock');
  assert.ok(fs.existsSync(shmPath), 'the -shm must survive the foreign EXCLUSIVE close');
  assert.equal(writer.prepare('SELECT count(*) AS n FROM t').get().n, 1, 'the held connection must still read the row');
});

test('databaseGenerations keeps the evidence values and its failure semantics', (t) => {
  const dir = mkTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, 'a.db');
  const b = path.join(dir, 'b.db');
  for (const [file, rows] of [[a, 2], [b, 3]]) {
    const db = new Database(file);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const insert = db.prepare('INSERT INTO t (id) VALUES (?)');
    for (let i = 0; i < rows; i += 1) insert.run(i);
    db.close();
  }

  const evidence = databaseGenerations([{ id: 'a', path: a }, { id: 'b', path: b }]);
  assert.deepEqual(Object.keys(evidence), ['a', 'b']);
  assert.equal(evidence.a.changeCounter, rawChangeCounter(a));
  assert.equal(evidence.b.changeCounter, rawChangeCounter(b));
  assert.ok(Number.isInteger(evidence.a.schemaVersion));
  assert.ok(Number.isInteger(evidence.b.schemaVersion));

  // A file with no room for the 4 header bytes at offset 24 is the same failure the old short
  // readSync reported: the caller must see "SQLite header change counter is unavailable".
  const short = path.join(dir, 'short.db');
  fs.writeFileSync(short, 'SQLite format 3');
  assert.throws(() => databaseGenerationEvidence({ id: 'short', path: short }),
    /SQLite header change counter is unavailable/);
  // One unreadable spec fails the whole call, like the old per-spec throw did.
  assert.throws(() => databaseGenerations([{ id: 'a', path: a }, { id: 'short', path: short }]),
    /SQLite header change counter is unavailable/);

  // A missing file still fails at the stat (ENOENT), before any child is spawned -- unchanged.
  assert.throws(() => databaseGenerationEvidence({ id: 'gone', path: path.join(dir, 'gone.db') }),
    /ENOENT/);

  // An empty spec list stays an empty map (no child launched for nothing).
  assert.deepEqual(databaseGenerations([]), {});
});
