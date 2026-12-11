'use strict';

// Every CTM backup writer
// — createBackup (online/async), createBackupFromPath (the VACUUM INTO path the online-backup
// worker takes) and createBackupSync — must reclaim its whole destination SET on failure: the base
// `task-manager-<ts><tag>.db` plus its `-journal`/`-wal`/`-shm` sidecars and the `.db.gz`
// companion. Before this, only `createBackup`'s pre-run `rmSync` ran, so a throw mid-write left a
// partial base and orphan sidecars that `listBackups()` could not even see (it filters on
// `task-manager-` + `.db`/`.db.gz`) — i.e. unreclaimable garbage.
//
// Failure injection uses the narrowest seam that exists: the module-level better-sqlite3 handle
// behind `getDb()` (its `backup`/`exec` methods), and — for createBackupFromPath, which opens its
// own read-only handle — a genuinely corrupt source database, which makes VACUUM INTO die partway
// and (proved by the control below) leave a partial destination behind.
//
// Real better-sqlite3 handles on temp dirs; never ~/.memda/data, never ports 3456/3457.
//
// Tests-INTEGRATION tier (not tests/): it requires `../../db` and better-sqlite3 directly, which
// tools/classify-test-tier.js classifies as integration (requires-heavy-module +
// requires-sqlite-module), and tools/tier-placement-lint.js fails a unit-tier file that classifies
// higher. The baseline in lint/test-tier-baseline.json is for genuinely ambiguous files only.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const dbModulePath = require.resolve('../db');
const cleanup = [];
// The invoking shell may export CTM_DATA_DIR (e.g. the primary's `~/.memda/data`). Restore it
// rather than deleting the key, so no later require in this process sees a different data dir
// than the one the shell asked for.
const ambientDataDir = process.env.CTM_DATA_DIR;

// tests/helpers/temp-db.js requires ../../db at load, and lib/main-db-census.js latches
// CTM_DATA_DIR into its violations-file path at that moment. Requiring the helper lazily —
// inside freshDb(), after CTM_DATA_DIR points at this test's temp dir — keeps that file (and
// every other data-dir-derived path) inside the tmpdir instead of whatever CTM_DATA_DIR the
// invoking shell happens to export.
function freshDb() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-set-'));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[dbModulePath];
  const db = require('../db');
  require('../tests/helpers/temp-db').cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
  const backupDir = path.join(dataDir, 'backups');
  db.setBackupDir(backupDir, { persist: false });
  return { db, dataDir, backupDir };
}

afterEach(() => {
  // Read the cache instead of requiring db.js: a require here would be the module's FIRST load
  // for a test that never opened a database (the VACUUM INTO control below), latching
  // lib/main-db-census.js's violations file to CTM_DATA_DIR as the shell exported it — i.e. the
  // live primary's data dir.
  const cached = require.cache[dbModulePath];
  if (cached) {
    try { cached.exports.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[dbModulePath];
  }
  if (ambientDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = ambientDataDir;
  for (const dispose of cleanup.splice(0)) dispose();
});

/** Every backup artifact currently in the dir, sorted. */
function backupDirEntries(backupDir) {
  return fs.existsSync(backupDir) ? fs.readdirSync(backupDir).sort() : [];
}

function plantFileSet(basePath) {
  const planted = [basePath, `${basePath}-journal`, `${basePath}-wal`];
  for (const p of planted) fs.writeFileSync(p, 'partial');
  return planted;
}

/** A real multi-page database whose data pages are then zeroed, so VACUUM INTO copies a few
 * pages and then dies with SQLITE_CORRUPT on the damaged page. */
function corruptSourceDb(file) {
  const handle = new Database(file);
  handle.pragma('journal_mode = WAL');
  handle.exec('CREATE TABLE pad (id INTEGER PRIMARY KEY, blob TEXT)');
  const insert = handle.prepare('INSERT INTO pad (blob) VALUES (?)');
  handle.transaction(() => {
    for (let i = 0; i < 4000; i += 1) insert.run('x'.repeat(1000));
  })();
  handle.pragma('wal_checkpoint(TRUNCATE)');
  handle.close();
  const fd = fs.openSync(file, 'r+');
  try {
    for (let page = 8; page < 16; page += 1) fs.writeSync(fd, Buffer.alloc(4096), 0, 4096, page * 4096);
  } finally {
    fs.closeSync(fd);
  }
}

test('control: VACUUM INTO a corrupt source dies partway and leaves a partial destination', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-set-control-'));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const source = path.join(dataDir, 'src.db');
  const controlDest = path.join(dataDir, 'control-dest.db');
  corruptSourceDb(source);

  const handle = new Database(source, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    assert.throws(() => handle.prepare('VACUUM INTO ?').run(controlDest), /malformed|corrupt/i);
  } finally {
    handle.close();
  }
  // The injection is only meaningful if the failure happens AFTER the destination exists —
  // otherwise every assertion below would pass vacuously.
  assert.equal(fs.existsSync(controlDest), true, 'the interrupted VACUUM INTO left a partial destination');
});

test('createBackup reclaims the destination set when the online backup throws', async () => {
  const { db, backupDir } = freshDb();
  const listedBefore = db.listBackups();
  // initDb()'s own pre-migration backup may already sit in this dir — the assertion is that the
  // FAILED run adds nothing, so compare against what was there before it.
  const entriesBefore = backupDirEntries(backupDir);

  const handle = db.getDb();
  const originalBackup = handle.backup;
  const planted = [];
  handle.backup = async (dest) => {
    planted.push(...plantFileSet(dest));
    throw new Error('injected online-backup failure');
  };
  try {
    await assert.rejects(db.createBackup('boom'), /injected online-backup failure/);
  } finally {
    handle.backup = originalBackup;
  }

  assert.equal(planted.length, 3, 'fixture sanity: the stub wrote base + -journal + -wal');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    assert.equal(fs.existsSync(`${planted[0]}${suffix}`), false, `"${suffix || 'base'}" survived createBackup`);
  }
  assert.deepEqual(backupDirEntries(backupDir), entriesBefore, 'the failed run added no artifact');
  assert.deepEqual(db.listBackups(), listedBefore, 'the failed backup is not listed');
});

test('createBackupSync reclaims the destination set when VACUUM INTO throws', () => {
  const { db, backupDir } = freshDb();
  const listedBefore = db.listBackups();
  const entriesBefore = backupDirEntries(backupDir);

  const handle = db.getDb();
  const originalExec = handle.exec;
  const planted = [];
  handle.exec = (sql) => {
    assert.match(String(sql), /^VACUUM INTO /, 'fixture sanity: the writers still use VACUUM INTO');
    planted.push(...plantFileSet(sql.replace(/^VACUUM INTO '/, '').replace(/'$/, '')));
    throw new Error('injected sync vacuum failure');
  };
  try {
    assert.throws(() => db.createBackupSync('boom-sync'), /injected sync vacuum failure/);
  } finally {
    handle.exec = originalExec;
  }

  assert.equal(planted.length, 3, 'fixture sanity: the stub wrote base + -journal + -wal');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    assert.equal(fs.existsSync(`${planted[0]}${suffix}`), false, `"${suffix || 'base'}" survived createBackupSync`);
  }
  assert.deepEqual(backupDirEntries(backupDir), entriesBefore, 'the failed run added no artifact');
  assert.deepEqual(db.listBackups(), listedBefore, 'the failed backup is not listed');
});

test('createBackupFromPath reclaims a partial VACUUM INTO destination', async () => {
  const { db, dataDir, backupDir } = freshDb();
  const listedBefore = db.listBackups();
  const entriesBefore = backupDirEntries(backupDir);
  const source = path.join(dataDir, 'corrupt-source.db');
  corruptSourceDb(source);

  await assert.rejects(db.createBackupFromPath(source, 'corrupt'), /malformed|corrupt/i);

  assert.deepEqual(backupDirEntries(backupDir), entriesBefore, 'no partial destination (or its .db.gz) survives');
  assert.deepEqual(db.listBackups(), listedBefore, 'the failed backup is not listed');
});
