'use strict';

// Regression for the live-SQLite lock drop through the FINAL-REVIEW GATE read path.
//
// The mechanism. SQLite's unix VFS takes POSIX advisory locks, held PER PROCESS: closing ANY fd on a
// live DB file releases EVERY lock this process holds on it. SQLite only keeps those locks safe while
// every connection shares ONE SQLite library instance (its in-process unix-inode table). The gate's
// reader (`lib/landing/final-review-gate.js#readFinalReviewRowFromStore`) used to open the live core
// file through `node:sqlite` — a SECOND, bundled SQLite — so its open/close silently dropped the locks
// a better-sqlite3 writer in the SAME process held on that file. The next process to open+close the
// file (this test's process B) then believed it was the last connection, checkpointed, and unlinked the
// WAL — after which the still-open writer served SQLITE_IOERR_SHORT_READ (the incident).
//
// The test drives the REAL read path: child A holds a WAL writer and calls the real
// `readFinalReviewRowFromStore`; child B then opens+reads+closes the same file and the test asserts the
// writer's locks and WAL survived. Tier: integration — it spawns child processes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const BETTER_SQLITE = require.resolve('better-sqlite3');
const GATE = require.resolve('../lib/landing/final-review-gate');

// Child A: a live WAL writer that then runs the REAL gate read path and holds the writer open.
const WRITER = `
const Database = require(process.argv[1]);
const gate = require(process.argv[2]);
const dbPath = process.argv[3];
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.exec('CREATE TABLE IF NOT EXISTS lane_final_reviews (id TEXT PRIMARY KEY, state TEXT)');
db.prepare("INSERT OR REPLACE INTO lane_final_reviews (id, state) VALUES ('seed', 'requested')").run();
// The read path under test. Before the fix this open/close went through node:sqlite and dropped the
// writer's locks on dbPath; after the fix it opens through better-sqlite3 and keeps them.
gate.readFinalReviewRowFromStore('missing-review', dbPath);
process.stdout.write('READY\\n');
process.stdin.resume();
`;

// The lock oracle (Experiment 3): EXCLUSIVE locking mode, busy timeout 0, one read. It is
// REFUSED only while the writer still holds an advisory lock on the file.
const ORACLE = `
const Database = require(process.argv[1]);
const db = new Database(process.argv[2], { timeout: 0 });
db.pragma('locking_mode=EXCLUSIVE');
db.prepare('SELECT count(*) AS n FROM lane_final_reviews').get();
db.close();
`;

// Process B: a plain open+read+close. If the writer's locks are gone, B is the last connection and
// SQLite checkpoints and unlinks the WAL on close.
const READER_B = `
const Database = require(process.argv[1]);
const db = new Database(process.argv[2]);
db.prepare('SELECT count(*) AS n FROM lane_final_reviews').get();
db.close();
`;

// No short deadline of its own: a writer that dies early rejects via 'exit'; a hang is the
// tier's hang guard's to name.
function waitForReady(child) {
  return new Promise((resolve, reject) => {
    let out = '';
    let ready = false;
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (!ready && out.includes('READY')) { ready = true; resolve(); }
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (!ready) reject(new Error(`writer child exited before READY (code=${code} signal=${signal})`));
    });
  });
}

test('a live better-sqlite3 writer keeps its locks and WAL across the final-review gate read', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sqlite-lock-loss-'));
  const dbPath = path.join(dir, 't.db');
  const walPath = `${dbPath}-wal`;
  const writer = spawn(process.execPath, ['-e', WRITER, BETTER_SQLITE, GATE, dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    try { writer.kill('SIGKILL'); } catch { /* expected: the writer is already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await waitForReady(writer);
  assert.ok(fs.existsSync(walPath), 'the writer must have a live WAL before the oracle runs');

  // 1. The writer's locks must survive the gate's read: the EXCLUSIVE oracle is refused.
  const oracle = spawnSync(process.execPath, ['-e', ORACLE, BETTER_SQLITE, dbPath], { encoding: 'utf8' });
  assert.notEqual(oracle.status, 0,
    `the writer must still hold a lock after the gate read: the EXCLUSIVE oracle succeeded (stderr=${oracle.stderr})`);
  assert.match(String(oracle.stderr), /database is locked|SQLITE_BUSY/i,
    `the oracle must be refused by the lock, not another error: ${oracle.stderr}`);

  // 2. Process B's open+read+close must NOT be able to checkpoint+unlink the WAL.
  const reader = spawnSync(process.execPath, ['-e', READER_B, BETTER_SQLITE, dbPath], { encoding: 'utf8' });
  assert.equal(reader.status, 0, `process B could not read the db: ${reader.stderr}`);
  assert.ok(fs.existsSync(walPath),
    'the WAL must survive process B: a missing -wal means the writer\'s locks were dropped by the gate read');
});

test('control: a raw fs open()+close() on the live file really does drop the lock (the oracle detects it)', async (t) => {
  // The negative control for the mechanism itself: the SAME writer, but instead of the gate read a
  // plain `fs.closeSync(fs.openSync(file,'r'))` — exactly what the old reader did underneath — releases
  // the writer's locks, so the oracle then takes EXCLUSIVE (status 0).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sqlite-lock-drop-control-'));
  const dbPath = path.join(dir, 't.db');
  const control = `
const Database = require(process.argv[1]);
const fs = require('node:fs');
const db = new Database(process.argv[2]);
db.pragma('journal_mode = WAL');
db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)');
db.prepare('INSERT INTO t (id) VALUES (1)').run();
fs.closeSync(fs.openSync(process.argv[2], 'r'));
process.stdout.write('READY\\n');
process.stdin.resume();
`;
  const writer = spawn(process.execPath, ['-e', control, BETTER_SQLITE, dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    try { writer.kill('SIGKILL'); } catch { /* expected: the writer is already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await waitForReady(writer);
  const oracle = spawnSync(process.execPath, ['-e', ORACLE.replace('lane_final_reviews', 't'), BETTER_SQLITE, dbPath], { encoding: 'utf8' });
  assert.equal(oracle.status, 0, `the oracle must succeed once a raw fs close dropped the lock: ${oracle.stderr}`);
});
