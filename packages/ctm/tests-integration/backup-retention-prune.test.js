'use strict';

// cleanOldBackups now applies the shared policy — "keep every backup from the N most recent
// UTC days that have a backup" — instead of the old count-5/age-7 rule. Real files in a temp
// BACKUP_DIR; never ~/.memda/data, never ports 3456/3457.
//
// tests-INTEGRATION tier: it requires `../db` (and better-sqlite3, for the createBackupFromPath
// case), which tools/classify-test-tier.js classifies as integration.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const backupRetention = require('@memda/shared/backup-retention');

const dbModulePath = require.resolve('../db');
const ambientDataDir = process.env.CTM_DATA_DIR;

// Eight consecutive UTC days, oldest first.
const DAYS = [
  '2026-10-18', '2026-10-19', '2026-10-20', '2026-10-21',
  '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25',
];

let tmpDir = '';
let backupDir = '';
let db = null;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-retention-'));
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[dbModulePath];
  db = require('../db');
  backupDir = path.join(tmpDir, 'backups');
  db.setBackupDir(backupDir, { persist: false });
  seedDailySets();
});

after(() => {
  const cached = require.cache[dbModulePath];
  if (cached) {
    try { cached.exports.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[dbModulePath];
  }
  if (ambientDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = ambientDataDir;
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

function dayTimestamp(day) {
  return `${day}T00-20-00`;
}

function setNames(day) {
  const ts = dayTimestamp(day);
  return [
    `task-manager-${ts}-daily.db.gz`,
    `images-${ts}-daily.tar.gz`,
    `core-${ts}-daily.db.gz`,
    `telemetry-${ts}-daily.db.gz`,
  ];
}

function seedDailySets() {
  fs.mkdirSync(backupDir, { recursive: true });
  for (const day of DAYS) {
    const mtime = new Date(`${day}T00:20:00.000Z`);
    for (const name of setNames(day)) {
      const full = path.join(backupDir, name);
      fs.writeFileSync(full, `${name}\n`);
      fs.utimesSync(full, mtime, mtime);
    }
  }
}

function listDir() {
  return fs.readdirSync(backupDir).sort();
}

test('listing the backups reports the 5 oldest names as expiring and deletes nothing', async () => {
  assert.equal(listDir().length, DAYS.length * 4, 'every planted file is present before the prune');

  const rows = await db.listBackupsAsync();
  assert.equal(rows.length, DAYS.length, 'one listed base backup per day');

  const expiring = backupRetention.selectExpiredBackups(rows, 3).map((b) => b.name);
  assert.deepEqual(expiring, [
    'task-manager-2026-10-22T00-20-00-daily.db.gz',
    'task-manager-2026-10-21T00-20-00-daily.db.gz',
    'task-manager-2026-10-20T00-20-00-daily.db.gz',
    'task-manager-2026-10-19T00-20-00-daily.db.gz',
    'task-manager-2026-10-18T00-20-00-daily.db.gz',
  ]);
  // Computing the expiring list is a pure read — nothing on disk moved.
  assert.equal(listDir().length, DAYS.length * 4, 'listing deletes nothing');
});

test('setBackupRetentionDays normalizes garbage to the default and stores valid values', () => {
  assert.equal(db.setBackupRetentionDays('x'), 3);
  assert.equal(db.getBackupRetentionDays(), 3);
  assert.equal(db.setBackupRetentionDays(5), 5);
  assert.equal(db.getBackupRetentionDays(), 5);
  assert.equal(db.setBackupRetentionDays(0), 3);
});

test('cleanOldBackups keeps exactly the 3 newest daily sets and no orphans', () => {
  db.setBackupRetentionDays(3);
  db.cleanOldBackups();

  const remaining = listDir();
  const expected = [...DAYS.slice(-3)].flatMap((day) => setNames(day)).sort();
  assert.equal(remaining.length, 12, `expected 12 files, saw ${remaining.length}: ${remaining.join(', ')}`);
  assert.deepEqual(remaining, expected);
  // The base listing and async listing agree: exactly the 3 newest days remain.
  assert.deepEqual(
    db.listBackups().map((b) => b.name),
    [
      'task-manager-2026-10-25T00-20-00-daily.db.gz',
      'task-manager-2026-10-24T00-20-00-daily.db.gz',
      'task-manager-2026-10-23T00-20-00-daily.db.gz',
    ],
  );
});

test('register() exposes GET and PUT on /api/storage/backup-retention', () => {
  // Lives in the integration tier: requiring ../lib/api-router trips the unit-tier
  // "requires-heavy-module" classifier rule (basename api-router), so the tier-placement
  // lint requires this file to be integration.
  const { listRegisteredRoutes } = require('../lib/api-router');
  const api = require('../lib/api/backup-retention');
  api.configure({ db: {}, readBody: async () => ({}), sendJsonResponse: () => {} });
  api.register();
  const specs = listRegisteredRoutes()
    .filter((r) => r.group === 'backup-retention')
    .map((r) => `${r.method} ${r.spec}`)
    .sort();
  assert.deepEqual(specs, ['GET /api/storage/backup-retention', 'PUT /api/storage/backup-retention']);
});

test('createBackupFromPath({retentionDays}) sets the module retention value', async () => {
  const srcPath = path.join(tmpDir, 'source.db');
  const source = new Database(srcPath);
  source.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, label TEXT)');
  source.prepare('INSERT INTO probe (label) VALUES (?)').run('hello');
  source.close();

  await db.createBackupFromPath(srcPath, 'probe', { backupDir, retentionDays: 2 });
  assert.equal(db.getBackupRetentionDays(), 2);
});
