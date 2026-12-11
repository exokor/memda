'use strict';

const { EventEmitter, once } = require('node:events');
const { Worker } = require('node:worker_threads');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');

const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { createOnlineBackupRunner } = require('../lib/online-backup-worker-client');
const { waitFor } = require('../../../tools/wait-for');

const DB_SOURCE = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

// The assertion is inverted from the one this test was written with.
// It used to pin VACUUM INTO as the copy for an isolated snapshot; lib/backup-copy.js replaced that with
// the SQLite online backup API in ONE step (progress -> 0x7fffffff), because VACUUM INTO rebuilds every
// index and can be far costlier than a straight copy. The slice is exactly createBackupFromPath: the next
// top-level declaration is createBackupSync, whose VACUUM INTO is the SYNC prompt-purge path and must NOT
// be read as this function's copy.
test('isolated snapshots copy with the online backup API in one step — createBackupFromPath has no VACUUM INTO', () => {
  const start = DB_SOURCE.indexOf('async function createBackupFromPath(');
  const end = DB_SOURCE.indexOf('function createBackupSync(', start);
  assert.ok(start >= 0, 'createBackupFromPath is in the logical source');
  assert.ok(end > start, 'createBackupSync bounds the slice');
  const source = DB_SOURCE.slice(start, end);
  assert.match(source, /backupCopy\.copyViaBackupApi\(/);
  assert.doesNotMatch(source, /VACUUM INTO/);
  // The step semantics stay in lib/backup-copy.js (one place owns the progress() lever); this call site
  // passes the readonly connection in and must not open its own cross-connection copy.
  assert.doesNotMatch(source, /source\.backup\(/);
});

test('online backup worker creates a verified snapshot without the DB-owner worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-online-backup-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  try {
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    db.setSetting('online-backup-test', 'preserved');

    // No timeoutMs: the production default (lib/online-backup-worker-client.js:18) applies.
    const runBackup = createOnlineBackupRunner({
      getDbPath: () => db.getDbPath(),
      getBackupDir: () => db.getBackupDir(),
    });
    const result = await runBackup({ kind: 'create-backup', label: 'worker-test' });

    assert.equal(path.dirname(result.backupPath), db.getBackupDir());
    assert.equal(fs.existsSync(result.backupPath), true);
    assert.match(path.basename(result.backupPath), /-worker-test\.db(?:\.gz)?$/);
    const rawBackupPath = result.backupPath.endsWith('.gz')
      ? result.backupPath.slice(0, -3)
      : result.backupPath;
    assert.equal(fs.existsSync(`${rawBackupPath}-wal`), false, 'snapshot WAL sidecar is cleaned');
    assert.equal(fs.existsSync(`${rawBackupPath}-shm`), false, 'snapshot SHM sidecar is cleaned');
    assert.equal(result.maintenance?.isolated_worker, true);
    assert.equal(result.maintenance?.db_owner_queue_used, false);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a live writer proceeds while the isolated worker snapshots a populated WAL database', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-online-backup-writer-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let snapshot = null;
  try {
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const live = db.getDb();
    live.exec('CREATE TABLE backup_load(id INTEGER PRIMARY KEY, payload BLOB)');
    const insert = live.prepare('INSERT INTO backup_load(payload) VALUES (zeroblob(?))');
    const fill = live.transaction(() => {
      for (let i = 0; i < 64; i += 1) insert.run(512 * 1024);
    });
    fill();
    db.setSetting('concurrent-backup-marker', 'before');

    // The real backup worker, observed: the live write starts once the worker thread is
    // running (its 'online' event), not after a guessed delay.
    let workerOnline = null;
    class ObservedBackupWorker extends Worker {
      constructor(...args) {
        super(...args);
        workerOnline = once(this, 'online');
      }
    }
    const runBackup = createOnlineBackupRunner({
      getDbPath: () => db.getDbPath(),
      getBackupDir: () => db.getBackupDir(),
      WorkerClass: ObservedBackupWorker,
    });
    const pending = runBackup({ kind: 'create-backup', label: 'concurrent-writer' });
    await workerOnline;
    // The live writer proceeds: the WAL write commits (no SQLITE_BUSY throw) while the
    // isolated worker snapshots. No elapsed-time bound.
    db.setSetting('concurrent-backup-marker', 'during');
    assert.equal(db.getSetting('concurrent-backup-marker'), 'during');
    const result = await pending;

    const snapshotPath = path.join(dir, 'snapshot-check.db');
    const bytes = result.backupPath.endsWith('.gz')
      ? zlib.gunzipSync(fs.readFileSync(result.backupPath))
      : fs.readFileSync(result.backupPath);
    fs.writeFileSync(snapshotPath, bytes);
    snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    assert.equal(snapshot.pragma('quick_check', { simple: true }), 'ok');
    assert.equal(snapshot.prepare('SELECT COUNT(*) AS n FROM backup_load').get().n, 64);
    const markerRaw = snapshot.prepare("SELECT value FROM settings WHERE key = 'concurrent-backup-marker'").get()?.value;
    let marker = markerRaw;
    try { marker = JSON.parse(markerRaw); } catch {}
    assert.ok(marker === 'before' || marker === 'during', `unexpected snapshot marker: ${marker}`);
  } finally {
    try { snapshot?.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an in-flight online backup neither occupies nor duplicates the serial DB-owner queue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-online-backup-owner-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let owner = null;
  let backupWorker = null;
  try {
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    // requestTimeoutMs: 0 disables the request timer (lib/db-owner-worker-client.js:808).
    owner = createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    await owner.start();

    class HeldBackupWorker extends EventEmitter {
      constructor(_workerPath, options) {
        super();
        this.workerData = options.workerData;
        backupWorker = this;
      }
      release() {
        this.emit('message', {
          ok: true,
          result: { backupName: 'held.db', backupPath: path.join(dir, 'held.db') },
        });
      }
      terminate() { return Promise.resolve(0); }
    }

    const runBackup = createOnlineBackupRunner({
      getDbPath: () => db.getDbPath(),
      getBackupDir: () => db.getBackupDir(),
      WorkerClass: HeldBackupWorker,
    });
    const first = runBackup({ kind: 'create-backup', label: 'held' });
    const duplicate = runBackup({ kind: 'create-backup', label: 'held' });

    assert.equal(first, duplicate, 'concurrent backup requests share one isolated worker');
    assert.equal(backupWorker.workerData.dbPath, db.getDbPath());
    let ownerResult;
    let ownerError = null;
    owner.request('heartbeatStartupTasks', { sessionIds: [] }).then((r) => { ownerResult = r; }, (e) => { ownerError = e; });
    await waitFor(() => {
      if (ownerError) throw ownerError;
      return ownerResult;
    }, { intervalMs: 20, label: 'DB owner blocked behind backup' });
    assert.equal(ownerResult.heartbeat, 0);

    backupWorker.release();
    const result = await first;
    assert.equal(result.maintenance.db_owner_queue_used, false);
  } finally {
    try { if (owner) await owner.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
