'use strict';

// Disk-bounding tests for the backup producer (db/parts/16-create-backup.js). Two unbounded paths:
//   (a) retention only ever saw `task-manager-*` BASE names, and only ran at the END of a fully
//       successful backup — the daily run snapshots a multi-GB core.db after the base, past the
//       worker timeout, so the worker is killed before pruning ever runs;
//   (b) a failed or killed gzip left the uncompressed `.db` in place, and the SYNC gzip path
//       left its partial `.gz` next to it.
//
// UNIT tier: loads the producer part DIRECTLY (not `../db`), so there is no SQLite, no server
// boot and no schema. Temp dirs only — never ~/.memda/data, never ports 3456/3457 — and the two
// things a hermetic test cannot fake for real, free space and the clock, are injected through
// `_setBackupTestSeams`.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const S = require('../db/state');
const backup = require('../db/parts/16-create-backup');
const backupRetention = require('@memda/shared/backup-retention');

// Requirement, not a production default: requiring the part alone does not run db/init/01|02, so
// the test stands in for what those files install (the shared policy object, the backup dir, the
// domain-sibling list the set is built from).
const DOMAIN_SIBLINGS = [['core', 'core.db'], ['telemetry', 'telemetry.db']];

let root = '';      // one temp root per test file
let backupDir = '';
let freeBytes = 0;  // what the injected statfs reports

function statfsFor(free) {
  return () => ({ bsize: 4096, bavail: Math.floor(free / 4096) });
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-floor-'));
  backupDir = path.join(root, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  S.BACKUP_DIR = backupDir;
  S.BACKUP_DOMAIN_FILENAMES = DOMAIN_SIBLINGS;
  S.backupRetention = backupRetention;
  S.BACKUP_RETENTION_DAYS = backupRetention.DEFAULT_BACKUP_RETENTION_DAYS;
  S._backupRunnerStats = { skippedNoRunner: 0, lastSkipReason: '', lastSkipAt: 0 };
});

after(() => {
  backup._setBackupTestSeams(); // restore the real clock + statfs
  S.BACKUP_DIR = '';
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of fs.readdirSync(backupDir)) {
    fs.rmSync(path.join(backupDir, name), { recursive: true, force: true });
  }
  freeBytes = 500 * 1024 ** 3;
  backup._setBackupTestSeams({ statfs: statfsFor(freeBytes), now: () => new Date('2026-11-25T00:46:32.000Z') });
});

const DAYS = [
  '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19',
  '2026-11-20', '2026-11-21', '2026-11-22',
];

function setNames(day) {
  return [
    `task-manager-${day}T00-20-00-daily.db.gz`,
    `core-${day}T00-20-00-daily.db`,
    `telemetry-${day}T00-20-00-daily.db.gz`,
    `images-${day}T00-20-00-daily.tar.gz`,
  ];
}

function writeFile(name, contents) {
  const full = path.join(backupDir, name);
  fs.writeFileSync(full, contents);
  return full;
}

// A set where the `core-*.db` is a REAL gzip of its `.db` twin (so the twin's trailer ISIZE
// matches) unless `{ truncateTwin: true }` asks for a gzip that was plainly cut short. The set
// also carries its `task-manager-` base: since 2026-11-27 retention treats a base-less set as
// INCOMPLETE and removes it outright (see _classifyBackupSets / backup-set-completeness.test.js),
// so a twin-reclamation fixture has to be a whole set to exercise the twin rule at all.
function plantPackableSet(day, { truncateTwin = false } = {}) {
  writeFile(`task-manager-${day}T00-20-00-daily.db.gz`, 'base\n');
  const name = `core-${day}T00-20-00-daily.db`;
  const contents = Buffer.from(`core payload for ${day} `.repeat(4096));
  writeFile(name, contents);
  const gz = zlib.gzipSync(contents);
  writeFile(`${name}.gz`, truncateTwin ? gz.subarray(0, Math.floor(gz.length / 2)) : gz);
}

function listDir() {
  return fs.readdirSync(backupDir).sort();
}

test('artifact names parse by kind and set key, and foreign files do not', () => {
  const t = backup._parseBackupArtifactName('task-manager-2026-11-25T00-46-32-daily.db.gz');
  assert.equal(t.kind, 'task-manager');
  assert.equal(t.day, '2026-11-25');
  const taskSet = t.setKey;
  assert.equal(taskSet, `${t.day}T00-46-32-daily`, 'every member of a set shares one set id');
  const coreSet = backup._parseBackupArtifactName('core-2026-11-17T00-46-32-daily.db').setKey;
  assert.equal(coreSet, `2026-11-17T00-46-32-daily`);
  assert.equal(backup._parseBackupArtifactName('telemetry-2026-11-17T00-46-32-daily.db.gz').kind, 'telemetry');
  assert.equal(backup._parseBackupArtifactName('images-2026-11-25T00-46-32-daily.tar.gz').kind, 'images');
  // Not ours: the migration runner's own series, a dot-temp strand, an unrelated file.
  for (const name of [
    'memda-brain-2026-11-17T00-00-00-daily.db',
    'task-manager-pre-v61-20261113000000.db',
    '.task-manager-2026-11-25T00-46-32-daily.db.1234.tmp',
    'notes.txt',
  ]) {
    assert.equal(backup._parseBackupArtifactName(name), null, name);
  }
});

test('retention bounds every backup kind, including siblings whose base is gone', () => {
  for (const day of DAYS) for (const name of setNames(day)) writeFile(name, `${name}\n`);

  // An ORPHAN: a core sibling from a run whose base write never happened (killed worker). It is
  // invisible to listBackups(), which is exactly how it survived before.
  const orphan = `core-2026-11-10T00-20-00-daily.db`;
  writeFile(orphan, 'orphan core snapshot\n');

  const removed = backup.cleanOldBackups(3);
  assert.equal(removed.length, (DAYS.length - 3) * 4 + 1, `removed ${removed.length} artifacts`);
  assert.ok(removed.includes(orphan), 'the base-less sibling is bounded too');

  const expected = DAYS.slice(-3).flatMap(setNames).sort();
  assert.deepEqual(listDir(), expected, 'exactly the 3 newest days survive, all four kinds');
});

test('the newest set is never pruned by retention, however old its day key', () => {
  writeFile('task-manager-2026-11-25T00-46-32-daily.db.gz', 'newest\n');
  writeFile('core-2026-11-25T00-46-32-daily.db', 'newest core\n');
  backup.cleanOldBackups(1);
  assert.equal(fs.existsSync(path.join(backupDir, 'core-2026-11-25T00-46-32-daily.db')), true);
});

test('reclaimVerifiedGzipTwins drops an old .db only when its .gz verifies', () => {
  plantPackableSet('2026-11-16');                       // verified twin -> .db goes
  plantPackableSet('2026-11-17', { truncateTwin: true }); // truncated twin -> .db stays
  writeFile('task-manager-2026-11-18T00-20-00-daily.db.gz', 'base\n');
  plantPackableSet('2026-11-18');                       // newest set -> .db stays even though the twin verifies

  const report = backup.pruneBackupDirSync(30); // retention wide open: only the twin rule can act
  assert.deepEqual(report.reclaimed, ['core-2026-11-16T00-20-00-daily.db']);
  assert.equal(fs.existsSync(path.join(backupDir, 'core-2026-11-16T00-20-00-daily.db')), false, 'packed twin supersedes it');
  assert.equal(fs.existsSync(path.join(backupDir, 'core-2026-11-17T00-20-00-daily.db')), true, 'a truncated .gz is not proof');
  assert.equal(fs.existsSync(path.join(backupDir, 'core-2026-11-18T00-20-00-daily.db')), true, 'never the newest set');
});

test('_verifyGzipSync rejects truncated, empty and missing files and accepts a real gzip', () => {
  const payload = Buffer.alloc(1024 * 512);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  const full = zlib.gzipSync(payload);

  const good = writeFile('good.gz', full);
  assert.equal(backup._verifyGzipSync(good, payload.length), true);
  const truncated = writeFile('truncated.gz', full.subarray(0, Math.floor(full.length / 2)));
  assert.equal(backup._verifyGzipSync(truncated, payload.length), false, 'a cut-short stream is not verified');
  assert.equal(backup._verifyGzipSync(writeFile('empty.gz', Buffer.alloc(0)), payload.length), false);
  assert.equal(backup._verifyGzipSync(path.join(backupDir, 'missing.gz'), payload.length), false);
  // The trailer is the uncompressed length mod 2^32, so the WRONG expectation must also fail.
  assert.equal(backup._verifyGzipSync(good, payload.length + 1), false);
  assert.equal(backup._verifyGzipSync(good), true, 'structural-only form still rejects nothing valid');
});

test('_gzipBackup keeps the .db and leaves no partial .gz when the write cannot succeed', () => {
  const src = writeFile('source.db', 'the backup\n');
  // A directory at the destination makes writeFileSync throw before any bytes land.
  const asDir = path.join(backupDir, 'blocked.db.gz');
  fs.mkdirSync(asDir);

  const result = backup._gzipBackup(src, asDir);
  assert.equal(result, src, 'the uncompressed .db is the fallback');
  assert.equal(fs.existsSync(src), true, 'the .db survives a failed gzip');
});

test('_gzipBackup verifies, then removes the original', () => {
  const src = writeFile('source.db', 'the backup\n');
  const gz = path.join(backupDir, 'source.db.gz');

  assert.equal(backup._gzipBackup(src, gz), gz);
  assert.equal(fs.existsSync(src), false, 'the twin is gone once the .gz verified');
  assert.equal(backup._verifyGzipSync(gz, Buffer.byteLength('the backup\n')), true);
});

test('space threshold is max(2x the source set, the floor once the source is worth guarding)', () => {
  const tinySource = path.join(root, 'tiny.db');
  fs.writeFileSync(tinySource, Buffer.alloc(1024));
  assert.equal(backup._backupSourceSetBytes(tinySource), 1024);
  // A token-sized source is gated by the 2x rule alone: a fresh install is never refused by a
  // floor meant for a multi-GB production data dir.
  assert.equal(backup._backupSpaceThresholdBytes(1024), 2048);
  // Past the guard threshold the absolute floor takes over.
  assert.equal(
    backup._backupSpaceThresholdBytes(backup.BACKUP_SPACE_FLOOR_MIN_SOURCE_BYTES),
    backup.BACKUP_SPACE_FLOOR_BYTES,
  );
  // An explicit number replaces the computation entirely (ops / test override).
  assert.equal(backup._backupSpaceThresholdBytes(10, { minFreeBytes: 123 }), 123);
  assert.equal(backup._backupSpaceThresholdBytes(10, { diskFloorBytes: 0 }), 20);
});

test('_enforceBackupSpaceFloor prunes oldest sets first, never the newest, and reports shortfall', () => {
  // Three sets, each with a large-enough member that 2x-source needs more than we have.
  for (const day of ['2026-11-16', '2026-11-17', '2026-11-18']) {
    writeFile(`task-manager-${day}T00-20-00-daily.db.gz`, 'x'.repeat(64));
    writeFile(`core-${day}T00-20-00-daily.db`, 'y'.repeat(64));
  }
  const source = path.join(root, 'core-source.db');
  fs.writeFileSync(source, Buffer.alloc(4096));

  // Plenty of room: nothing is touched.
  backup._setBackupTestSeams({ statfs: statfsFor(10 * 1024 ** 3) });
  const roomy = backup._enforceBackupSpaceFloor({ sourcePath: source, backupDir, options: { minFreeBytes: 1024 } });
  assert.equal(roomy.ok, true);
  assert.deepEqual(roomy.pruned, []);
  assert.equal(listDir().length, 6);

  // Threshold far above what the filesystem can ever report: prune everything prunable, then
  // report the shortfall instead of writing.
  backup._setBackupTestSeams({ statfs: () => ({ bsize: 4096, bavail: 0 }) });
  const short = backup._enforceBackupSpaceFloor({
    sourcePath: source,
    backupDir,
    options: { minFreeBytes: 1024 * 1024 ** 2 }, // 1 TiB, unreachable while bavail is 0
  });
  assert.equal(short.ok, false, 'no room: the caller must skip the backup');
  assert.deepEqual(
    short.pruned,
    ['2026-11-16T00-20-00-daily', '2026-11-17T00-20-00-daily'],
    'oldest first',
  );
  assert.deepEqual(listDir(), [
    'core-2026-11-18T00-20-00-daily.db',
    'task-manager-2026-11-18T00-20-00-daily.db.gz',
  ], 'the newest set survived the prune');
});

test('createBackupSync skips (and reports) instead of writing into a full disk', () => {
  const source = path.join(root, 'live-task-manager.db');
  fs.writeFileSync(source, Buffer.alloc(4096));
  S.db = { exec() { throw new Error('the skip must happen before any write'); } };
  S.currentDbPath = source;
  backup._setBackupTestSeams({ statfs: () => ({ bsize: 4096, bavail: 0 }) });
  const before = S._backupRunnerStats.skippedNoSpace || 0;

  const result = backup.createBackupSync('daily');

  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'insufficient_space');
  assert.equal(S._backupRunnerStats.lastSkipReason, 'insufficient_space');
  assert.equal(S._backupRunnerStats.skippedNoSpace, before + 1);
  assert.deepEqual(listDir(), [], 'nothing was written');
  S.db = null;
  S.currentDbPath = null;
});

test('createBackupSync bounds the directory before it writes', () => {
  const source = path.join(root, 'live-task-manager.db');
  fs.writeFileSync(source, Buffer.alloc(4096));
  S.db = { exec() { throw new Error('stop after the pre-write sweep'); } };
  S.currentDbPath = source;
  // Stale COMPLETE sets from five earlier days. The shared policy keeps the N most recent days
  // that HAVE a backup, so a dir holding only stale sets still keeps its 3 newest days. A set
  // needs its `task-manager-` base to count as complete (2026-11-27 rule); a base-less orphan is
  // not a retention slot at all and would never be pruned by the keep-N policy here.
  for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']) {
    writeFile(`task-manager-${day}T00-20-00-daily.db.gz`, 'stale base\n');
    writeFile(`core-${day}T00-20-00-daily.db`, 'stale\n');
  }

  assert.throws(() => backup.createBackupSync('daily'), /stop after the pre-write sweep/);
  assert.deepEqual(listDir(), [
    'core-2026-11-03T00-20-00-daily.db',
    'core-2026-11-04T00-20-00-daily.db',
    'core-2026-11-05T00-20-00-daily.db',
    'task-manager-2026-11-03T00-20-00-daily.db.gz',
    'task-manager-2026-11-04T00-20-00-daily.db.gz',
    'task-manager-2026-11-05T00-20-00-daily.db.gz',
  ], 'the pre-write sweep ran before the write was attempted');
  S.db = null;
  S.currentDbPath = null;
});
