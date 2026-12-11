'use strict';

// `listBackups` sync readdir+stat on main (a cloud-sync dir). getHostedBackupStatus refreshed
// its 60s cache with a synchronous readdir + per-file statSync of BACKUP_DIR on every expiry
// (driven ~1/min by the server-hello instance manifest), and startDailyBackup re-listed hourly
// + at start uncached. Fix: listBackupsAsync (fsp, same shape); getHostedBackupStatus serves the
// stale value immediately and refreshes in the background; startDailyBackup uses the async
// lister. Sync listBackups stays for CLI/one-shot paths.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

let tmpDir = '';
let dataDir = '';
let db = null;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-list-backups-'));
  dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  db = require('../db');
});

after(() => {
  try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db')];
  delete process.env.CTM_DATA_DIR;
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

function seedBackupFiles() {
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, 'task-manager-2026-07-01T00-00-00-daily.db.gz'), 'x'.repeat(64));
  fs.writeFileSync(path.join(backupDir, 'task-manager-2026-07-02T00-00-00-daily.db'), 'y'.repeat(128));
  // Matching images archive for the second backup.
  fs.writeFileSync(path.join(backupDir, 'images-2026-07-02T00-00-00-daily.tar.gz'), 'z');
  // A non-backup file that must be filtered out.
  fs.writeFileSync(path.join(backupDir, 'notes.txt'), 'n');
  return backupDir;
}

function waitForChangedStatus(first) {
  return waitFor(() => {
    const current = db.getHostedBackupStatus();
    return JSON.stringify(current) !== JSON.stringify(first) ? current : null;
  }, { label: 'background backup-status refresh landed' });
}

test('listBackupsAsync returns the exact same shape/content as sync listBackups', async () => {
  seedBackupFiles();
  const syncList = db.listBackups();
  const asyncList = await db.listBackupsAsync();
  assert.ok(syncList.length === 2, 'fixture sanity');
  assert.deepEqual(asyncList, syncList, 'async twin must be shape-and-content identical');
  assert.equal(asyncList[0].hasImages, true, 'newest backup detects its images archive');
  assert.equal(asyncList[1].hasImages, false);
});

test('listBackupsAsync returns [] for a missing backup dir', async () => {
  const info = db.setBackupDir(path.join(tmpDir, 'nonexistent-parent', 'backups'));
  try {
    // setBackupDir creates the dir; remove it to simulate ENOENT.
    fs.rmSync(info.backup_dir, { recursive: true, force: true });
    assert.deepEqual(await db.listBackupsAsync(), []);
  } finally {
    db.setBackupDir('');
  }
});

test('getHostedBackupStatus serves stale-while-revalidate — expired cache returns the previous value immediately, background refresh lands', async (t) => {
  seedBackupFiles();
  // FAKE Date: prime the cache under the production TTL
  // (db.js:479, 60_000 ms; db.js:496 reads global Date.now), then tick past it so
  // the next call is "expired" without shrinking the TTL or sleeping.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = db.getHostedBackupStatus();
  assert.ok(first && typeof first === 'object');
  t.mock.timers.tick(60_000);

  // Add a new backup AFTER priming: the SWR path must serve the OLD status synchronously.
  const backupDir = path.join(dataDir, 'backups');
  fs.writeFileSync(path.join(backupDir, 'task-manager-2026-07-03T00-00-00-daily.db'), 'w'.repeat(32));

  const originalReaddirSync = fs.readdirSync;
  let mainReaddirs = 0;
  fs.readdirSync = (dir, ...args) => {
    if (String(dir).includes('backups')) mainReaddirs++;
    return originalReaddirSync(dir, ...args);
  };
  let served;
  try {
    served = db.getHostedBackupStatus();
  } finally {
    fs.readdirSync = originalReaddirSync;
  }
  assert.equal(mainReaddirs, 0, 'the expired-cache call must not readdir synchronously');
  assert.deepEqual(served, first, 'stale value served verbatim during revalidation');

  // Confirm the background refresh lands without assuming filesystem I/O will
  // finish inside one fixed sleep while the complete suite is under load.
  const refreshed = await waitForChangedStatus(first);
  assert.notDeepEqual(refreshed, first, 'background refresh picked up the new backup');
});

test('source guard: the daily check uses the async lister; manifest path keeps no sync readdir', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));

  // startDailyBackup is now just the timer: it must drive the scheduler tick and never touch a
  // sync lister itself.
  const fnStart = source.indexOf('function startDailyBackup() {');
  assert.notEqual(fnStart, -1);
  const fnBody = source.slice(fnStart, source.indexOf('\n}', fnStart));
  assert.match(fnBody, /_dailyBackupTick\(\)/, 'startDailyBackup must drive the scheduler tick');
  assert.doesNotMatch(fnBody, /\blistBackups(?!Async)/, 'no sync listBackups call remains in startDailyBackup');

  // The daily check lives in _getDailyScheduler, which must WIRE the async lister (and not the sync
  // one) into the scheduler.
  const schedStart = source.indexOf('function _getDailyScheduler() {');
  assert.notEqual(schedStart, -1);
  const schedBody = source.slice(schedStart, source.indexOf('\n}', schedStart));
  assert.match(schedBody, /createDailyBackupScheduler\(/, 'the daily check must build the scheduler');
  assert.match(schedBody, /\blistBackupsAsync\b/, '_getDailyScheduler must wire listBackupsAsync');
  assert.doesNotMatch(schedBody, /\blistBackups(?!Async)\b/, 'the sync listBackups must not be wired in');

  // The scheduler itself must await the async lister and touch no sync fs.
  const schedulerSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'daily-backup-scheduler.js'), 'utf8');
  const tickStart = schedulerSource.indexOf('async function tick() {');
  assert.notEqual(tickStart, -1);
  const tickBody = schedulerSource.slice(tickStart, schedulerSource.indexOf('\n  }', tickStart));
  assert.match(tickBody, /await listBackupsAsync\(\)/, 'tick must await the async lister');
  assert.doesNotMatch(schedulerSource, /readdirSync/, 'no sync readdir in the scheduler');
  assert.doesNotMatch(schedulerSource, /existsSync/, 'no sync exists in the scheduler');
  assert.doesNotMatch(schedulerSource, /\blistBackups(?!Async)\s*\(/, 'no sync listBackups() call in the scheduler');

  // SWR kill switch documented with the !== \'0\' convention.
  assert.match(source, /CTM_BACKUP_STATUS_SWR !== '0'/);
});
