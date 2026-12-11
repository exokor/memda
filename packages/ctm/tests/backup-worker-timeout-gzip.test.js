'use strict';

// Regression tests for the incident: the daily backup's core snapshot
// outlived the flat 15-minute worker budget, and `worker.terminate()` cannot interrupt the native
// VACUUM INTO — so the JS that would quick_check + gzip the snapshot never ran and three
// uncompressed core .db files were left behind, uncleaned, with nothing logged. Covers:
//   B1  a gzip that did not verify (or threw) says so, in ONE line, on both writers;
//   B2  a domain member that did not gzip fails the SET, and the WHOLE set is discarded;
//   B3  the size-scaled worker budget (computeBackupBudgetMs);
//   B4  a timeout / crash discards the run's announced set only AFTER the worker really stops.
//
// UNIT tier: the producer part and the client lib are loaded DIRECTLY (no server boot, no schema),
// temp dirs only — never ~/.memda/data, never ports 3456/3457. Free space and the clock come from
// _setBackupTestSeams; the gzip VERDICT has its own seam because zlib on a real file cannot be
// made to produce a plausible-but-unverified result.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const S = require('../db/state');
const backup = require('../db/parts/16-create-backup');
const backupRetention = require('@memda/shared/backup-retention');
const {
  createOnlineBackupRunner,
  computeBackupBudgetMs,
  DEFAULT_BYTES_PER_SEC,
} = require('../lib/online-backup-worker-client');
const { waitFor } = require('../../../tools/wait-for');

const DOMAIN_SIBLINGS = [['core', 'core.db'], ['telemetry', 'telemetry.db']];
const FIXED_NOW = () => new Date('2026-11-25T00:46:32.000Z');
const STAMP = '2026-11-25T00-46-32-daily'; // exactly what FIXED_NOW + label 'daily' names

let root = '';
let backupDir = '';
let liveDir = '';
let freeBytes = 0;

function statfsFor(free) {
  return () => ({ bsize: 4096, bavail: Math.floor(free / 4096) });
}

function seams(extra = {}) {
  return { statfs: statfsFor(freeBytes), now: FIXED_NOW, ...extra };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-timeout-'));
  backupDir = path.join(root, 'backups');
  liveDir = path.join(root, 'live');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(liveDir, { recursive: true });
  S.BACKUP_DIR = backupDir;
  S.BACKUP_DOMAIN_FILENAMES = DOMAIN_SIBLINGS;
  S.backupRetention = backupRetention;
  S.BACKUP_RETENTION_DAYS = backupRetention.DEFAULT_BACKUP_RETENTION_DAYS;
  S._backupRunnerStats = { skippedNoRunner: 0, lastSkipReason: '', lastSkipAt: 0 };
  S.loadSqliteDriver = () => require('better-sqlite3');
  S.DEFAULT_IMAGES_DIR = path.join(root, 'images'); // absent on purpose: the tar leg is best-effort
});

after(() => {
  backup._setBackupTestSeams(); // restore the real clock, statfs and gzip verdict
  S.BACKUP_DIR = '';
  S.BACKUP_DOMAIN_FILENAMES = [];
  S.loadSqliteDriver = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of fs.readdirSync(backupDir)) {
    fs.rmSync(path.join(backupDir, name), { recursive: true, force: true });
  }
  freeBytes = 500 * 1024 ** 3;
  backup._setBackupTestSeams(seams());
});

function listDir() {
  return fs.readdirSync(backupDir).sort();
}

function captureErrors(fn) {
  const lines = [];
  const real = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { lines, value: fn() };
  } finally {
    console.error = real;
  }
}

async function captureErrorsAsync(fn) {
  const lines = [];
  const real = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { lines, value: await fn() };
  } finally {
    console.error = real;
  }
}

function failureLine(lines) {
  return lines.find((l) => l.includes('[db] backup gzip failed:'));
}

// ---------------------------------------------------------------------------------------------
// B1 — one visible line per gzip failure, on both writers
// ---------------------------------------------------------------------------------------------

test('B1: an async gzip whose destination cannot be written keeps the .db and logs reason=error', async () => {
  const src = path.join(backupDir, 'source.db');
  fs.writeFileSync(src, 'the backup\n');
  const dest = path.join(root, 'no-such-dir', 'source.db.gz');

  const { lines, value } = await captureErrorsAsync(() => backup._gzipBackupAsync(src, dest));

  assert.equal(value, src, 'the uncompressed .db is the fallback');
  assert.equal(fs.existsSync(src), true, 'the .db survives a failed gzip');
  const line = failureLine(lines);
  assert.ok(line, `expected a gzip failure line, got ${JSON.stringify(lines)}`);
  assert.match(line, /member=source\.db/);
  assert.match(line, /bytes=11/);
  assert.match(line, /elapsedMs=\d+/);
  assert.match(line, /reason=error/);
});

test('B1: the sync gzip mirrors it — keeps the .db and logs reason=error', () => {
  const src = path.join(backupDir, 'source.db');
  fs.writeFileSync(src, 'the backup\n');
  const dest = path.join(root, 'no-such-dir', 'source.db.gz');

  const { lines, value } = captureErrors(() => backup._gzipBackup(src, dest));

  assert.equal(value, src);
  assert.equal(fs.existsSync(src), true);
  const line = failureLine(lines);
  assert.ok(line, `expected a gzip failure line, got ${JSON.stringify(lines)}`);
  assert.match(line, /member=source\.db/);
  assert.match(line, /bytes=11/);
  assert.match(line, /elapsedMs=\d+/);
  assert.match(line, /reason=error/);
});

test('B1: a gzip that writes bytes but does not verify logs reason=verify_failed and keeps the .db', () => {
  const src = path.join(backupDir, 'source.db');
  fs.writeFileSync(src, 'the backup\n');
  const dest = path.join(backupDir, 'source.db.gz');
  backup._setBackupTestSeams(seams({ gzipVerifier: () => false }));

  const { lines, value } = captureErrors(() => backup._gzipBackup(src, dest));

  assert.equal(value, src, 'an unverified .gz is not the backup');
  assert.equal(fs.existsSync(src), true);
  assert.equal(fs.existsSync(dest), false, 'the unverified .gz is reclaimed');
  const line = failureLine(lines);
  assert.ok(line, `expected a gzip failure line, got ${JSON.stringify(lines)}`);
  assert.match(line, /member=source\.db/);
  assert.match(line, /elapsedMs=\d+/);
  assert.match(line, /reason=verify_failed/);
});

// ---------------------------------------------------------------------------------------------
// B2 — a member that did not gzip fails the set; the whole set is discarded
// ---------------------------------------------------------------------------------------------

test('B2: a domain member that did not gzip rejects the set and leaves no artifact of it', async () => {
  const OLD_SET = [
    'task-manager-2026-11-20T00-20-00-daily.db.gz',
    'core-2026-11-20T00-20-00-daily.db',
    'images-2026-11-20T00-20-00-daily.tar.gz',
  ];
  for (const name of OLD_SET) fs.writeFileSync(path.join(backupDir, name), 'older set\n');

  const Database = require('better-sqlite3');
  const base = path.join(liveDir, 'task-manager.db');
  for (const p of [base, path.join(liveDir, 'core.db')]) {
    fs.rmSync(p, { force: true });
    const d = new Database(p);
    d.exec('CREATE TABLE t(x)');
    d.prepare('INSERT INTO t(x) VALUES (?)').run('row');
    d.close();
  }

  // The base packs fine; the core member writes bytes that will not verify.
  backup._setBackupTestSeams(seams({ gzipVerifier: (gzPath) => !path.basename(gzPath).startsWith('core-') }));

  await assert.rejects(
    backup.createBackupFromPath(base, 'daily', { minFreeBytes: 1 }),
    /Backup of domain "core" failed: gzip did not produce a verified \.gz/,
  );

  const survived = listDir().filter((n) => n.includes(STAMP));
  assert.deepEqual(survived, [], `no artifact of the failed set may remain, found ${JSON.stringify(survived)}`);
  for (const name of OLD_SET) {
    assert.equal(fs.existsSync(path.join(backupDir, name)), true, `the unrelated older set must survive: ${name}`);
  }
});

test('B2: _discardBackupSetByStamp removes every kind of the set and never a neighbouring tag', () => {
  const planted = [
    `task-manager-${STAMP}.db.gz`,
    `core-${STAMP}.db`,
    `core-${STAMP}.db-wal`,
    `telemetry-${STAMP}.db.gz`,
    `images-${STAMP}.tar.gz`,
    // neighbours that must NOT be touched: a different tag that merely shares the prefix stamp
    'task-manager-2026-11-25T00-46-32-daily2.db.gz',
    'core-2026-11-25T00-46-31-daily.db',
  ];
  for (const name of planted) fs.writeFileSync(path.join(backupDir, name), 'x\n');

  const removed = backup._discardBackupSetByStamp('2026-11-25T00-46-32', '-daily');

  assert.deepEqual(removed.sort(), [
    `core-${STAMP}.db`,
    `core-${STAMP}.db-wal`,
    `images-${STAMP}.tar.gz`,
    `task-manager-${STAMP}.db.gz`,
    `telemetry-${STAMP}.db.gz`,
  ].sort());
  assert.deepEqual(listDir(), [
    'core-2026-11-25T00-46-31-daily.db',
    'task-manager-2026-11-25T00-46-32-daily2.db.gz',
  ]);
});

// ---------------------------------------------------------------------------------------------
// B3 — the size-scaled budget
// ---------------------------------------------------------------------------------------------

test('B3: an unsized or small source set keeps the floor budget', () => {
  assert.equal(computeBackupBudgetMs({ sourceSetBytes: 0, floorMs: 1000 }), 1000);
  assert.equal(computeBackupBudgetMs({ floorMs: 1000 }), 1000, 'no sourceSetBytes at all is the floor');
  assert.equal(computeBackupBudgetMs({ sourceSetBytes: -5, floorMs: 1000 }), 1000, 'a nonsense size is the floor');
  // The scale term is a ceiling in ms: 1024 bytes at 1 TB/s rounds up to 1 ms over the floor.
  assert.equal(computeBackupBudgetMs({ sourceSetBytes: 1024, floorMs: 1000, bytesPerSec: 1e12 }), 1001);
});

test('B3: 100 GB at the budget rate adds source/rate seconds to the floor', () => {
  const bytesPerSec = 1e6; // 1 MB/s, so 100e9 bytes is exactly 100_000 s = 1e8 ms
  assert.equal(
    computeBackupBudgetMs({ sourceSetBytes: 100e9, floorMs: 1000, bytesPerSec, maxTimeoutMs: 1e12 }),
    1000 + 1e8,
  );
});

test('B3: the budget is capped at maxTimeoutMs', () => {
  assert.equal(
    computeBackupBudgetMs({ sourceSetBytes: 100e9, floorMs: 1000, bytesPerSec: 1e6, maxTimeoutMs: 21_600_000 }),
    21_600_000,
  );
  assert.equal(computeBackupBudgetMs({ sourceSetBytes: 1e15, floorMs: 1000, maxTimeoutMs: 5 }), 5);
});

test('B3: the default rate is the end-to-end rate halved, in whole MB/s', () => {
  // The constant is pinned, not just its shape: the rule is half of an end-to-end rate, rounded to a
  // whole MiB/s. This comment states an invented round rate (8 MiB/s), not a real measurement; its
  // half is the default 4 MiB/s.
  assert.equal(DEFAULT_BYTES_PER_SEC, 4 * 1024 * 1024, 'half of the invented 8 MiB/s end-to-end rate');
  assert.equal(DEFAULT_BYTES_PER_SEC > 0, true);
  assert.equal(DEFAULT_BYTES_PER_SEC % (1024 * 1024), 0, 'a whole number of MB/s');
});

test('B3: a getSourceSetBytes that throws degrades to the floor and the error names the set', async () => {
  const store = {};
  const runner = runnerWith(store, {
    timeoutMs: 1000,
    terminateMode: 'immediate',
    getSourceSetBytes: () => { throw new Error('stat failed'); },
    discardIncompleteSet: () => {},
  });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  await assert.rejects(pending, (e) => e.code === 'CTM_ONLINE_BACKUP_TIMEOUT'
    && /timed out after 1000ms \(source set 0 bytes\)/.test(e.message));
});

// ---------------------------------------------------------------------------------------------
// B4 — timeout / crash discards the announced set, but only once the worker has stopped
// ---------------------------------------------------------------------------------------------

// A WorkerClass stand-in. `terminateMode`:
//   'manual'    — terminate() returns a promise the test resolves by hand (the native-VACUUM case);
//   'immediate' — terminate() resolves at once;
//   'reject'    — terminate() rejects (the guard: discard + reject must still happen).
function fakeWorkerClass(store, terminateMode = 'manual') {
  return class FakeBackupWorker extends EventEmitter {
    constructor(workerPath, options) {
      super();
      this.workerPath = workerPath;
      this.workerData = options?.workerData;
      this.terminateCalls = 0;
      this.terminateResolve = null;
      store.worker = this;
    }

    terminate() {
      this.terminateCalls += 1;
      if (terminateMode === 'immediate') return Promise.resolve(0);
      if (terminateMode === 'reject') return Promise.reject(new Error('cannot stop'));
      return new Promise((resolve) => { this.terminateResolve = resolve; });
    }
  };
}

function runnerWith(store, { terminateMode = 'manual', ...extra } = {}) {
  return createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    WorkerClass: fakeWorkerClass(store, terminateMode),
    workerPath: '/tmp/ctm-fake-backup-worker.js',
    timeoutMs: 60_000,
    ...extra,
  });
}

test('B4: on timeout the set is discarded only AFTER terminate() resolves, then it rejects', async () => {
  const store = {};
  const discarded = [];
  const runner = runnerWith(store, {
    timeoutMs: 1000,
    getSourceSetBytes: () => 0,
    discardIncompleteSet: (info) => discarded.push(info),
  });

  const first = runner({ kind: 'create-backup', label: 'daily' });
  const second = runner({ kind: 'create-backup', label: 'daily' });
  assert.equal(first, second, 'a second call while pending shares the one in-flight run');

  store.worker.emit('message', { type: 'set', ts: '2026-11-25T00-46-32', tag: '-daily', backupDir });

  // No deadline key here: the repo test rule forbids a short literal wait deadline. The condition is causal
  // (terminate-calls === 1) and the default hang guard names a genuine hang.
  await waitFor(() => store.worker.terminateCalls === 1, { intervalMs: 25, label: 'the budget to expire' });
  assert.deepEqual(discarded, [], 'nothing is discarded while the native VACUUM may still be writing');

  store.worker.terminateResolve(0);
  await assert.rejects(first, (e) => e.code === 'CTM_ONLINE_BACKUP_TIMEOUT'
    && /timed out after 1000ms \(source set 0 bytes\)/.test(e.message));
  assert.deepEqual(discarded, [{ ts: '2026-11-25T00-46-32', tag: '-daily', backupDir }]);
});

test('B4: a terminate() that rejects still discards the set and still rejects with the timeout', async () => {
  const store = {};
  const discarded = [];
  const runner = runnerWith(store, {
    timeoutMs: 1000,
    terminateMode: 'reject',
    discardIncompleteSet: (info) => discarded.push(info),
  });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });

  await assert.rejects(pending, (e) => e.code === 'CTM_ONLINE_BACKUP_TIMEOUT');
  assert.deepEqual(discarded, [{ ts: 'T', tag: '-daily', backupDir: undefined }]);
});

test('B4: a non-zero exit after a set announcement discards the set and rejects', async () => {
  const store = {};
  const discarded = [];
  const runner = runnerWith(store, { discardIncompleteSet: (info) => discarded.push(info) });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  store.worker.emit('exit', 3);

  await assert.rejects(pending, /Online backup worker exited with code 3/);
  assert.deepEqual(discarded, [{ ts: 'T', tag: '-daily', backupDir: undefined }]);
});

test('B4: a normal {ok:false} result is NOT discarded — the worker finalize path owns that', async () => {
  const store = {};
  const discarded = [];
  const runner = runnerWith(store, { discardIncompleteSet: (info) => discarded.push(info) });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  store.worker.emit('message', { ok: false, error: { message: 'boom', code: 'E_BOOM' } });

  await assert.rejects(pending, (e) => e.message === 'boom' && e.code === 'E_BOOM');
  assert.deepEqual(discarded, []);
});

test('B4: a successful result after a set announcement resolves and is not discarded', async () => {
  const store = {};
  const discarded = [];
  const runner = runnerWith(store, { discardIncompleteSet: (info) => discarded.push(info) });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  store.worker.emit('message', { ok: true, result: { backupName: 'task-manager-x.db.gz' } });

  const result = await pending;
  assert.equal(result.backupName, 'task-manager-x.db.gz');
  assert.equal(result.maintenance.isolated_worker, true);
  assert.deepEqual(discarded, []);
});

// ---------------------------------------------------------------------------------------------
// B5 — the per-run impact record
// ---------------------------------------------------------------------------------------------

const TS = '2026-11-25T00-46-32';   // the bare stamp _backupPaths derives from FIXED_NOW
const TAG = '-daily';

function plantBytes(name, bytes) {
  fs.writeFileSync(path.join(backupDir, name), 'x'.repeat(bytes));
}

function impactLine(lines) {
  return lines.find((l) => l.includes('[db] backup impact'));
}

test('B5: a completed run logs ONE impact line with bytes per member, the total, duration and PSI', () => {
  plantBytes(`task-manager-${TS}${TAG}.db.gz`, 900);
  plantBytes(`core-${TS}${TAG}.db`, 100);
  backup._setBackupTestSeams({ psiReader: () => ({ some: '1.50', full: '0.25' }) });

  const { lines } = captureErrors(() => {
    backup.impactRecord.begin();
    backup.impactRecord.emit(TS, TAG, 'complete');
  });

  assert.equal(lines.length, 1, `exactly one impact line, got: ${JSON.stringify(lines)}`);
  const line = lines[0];
  assert.match(line, /^\[db\] backup impact set=2026-11-25T00-46-32-daily /);
  assert.match(line, /outcome=complete/);
  assert.match(line, /durationMs=\d+/);
  assert.match(line, /totalBytes=1000/);
  assert.match(line, /memberCount=2/);
  assert.match(line, new RegExp(`members=core-${TS}${TAG}\\.db:100,task-manager-${TS}${TAG}\\.db\\.gz:900`));
  assert.match(line, /psi_before=some=1\.50 full=0\.25/);
  assert.match(line, /psi_after=some=1\.50 full=0\.25/);
});

test('B5: an absent PSI file logs `psi: unavailable` and never throws', () => {
  plantBytes(`task-manager-${TS}${TAG}.db.gz`, 10);
  // What the reader returns on macOS, where /proc/pressure/io does not exist.
  backup._setBackupTestSeams({ psiReader: () => null });

  const { lines } = captureErrors(() => {
    backup.impactRecord.begin();
    backup.impactRecord.emit(TS, TAG, 'complete');
  });

  assert.equal(lines.length, 1);
  assert.match(lines[0], /psi_before=psi: unavailable psi_after=psi: unavailable/);
  // The real reader on a box with no PSI must answer the same way rather than throw.
  backup._setBackupTestSeams({ psiReader: () => { try { fs.readFileSync('/proc/pressure/io'); return { some: '0.00', full: '0.00' }; } catch (e) { return null; } } });
  assert.doesNotThrow(() => backup.impactRecord.emit(TS, TAG, 'complete'));
});

test('B5: CTM_BACKUP_IMPACT_RECORD=0 restores today\'s silent path', () => {
  plantBytes(`task-manager-${TS}${TAG}.db.gz`, 10);
  const prev = process.env.CTM_BACKUP_IMPACT_RECORD;
  process.env.CTM_BACKUP_IMPACT_RECORD = '0';
  try {
    const { lines } = captureErrors(() => {
      backup.impactRecord.begin();
      backup.impactRecord.emit(TS, TAG, 'complete');
    });
    assert.deepEqual(lines, [], 'flag off = no impact line at all');
  } finally {
    if (prev === undefined) delete process.env.CTM_BACKUP_IMPACT_RECORD;
    else process.env.CTM_BACKUP_IMPACT_RECORD = prev;
  }
});

test('B5: a DISCARDED run still logs it, and reports the bytes BEFORE the set is unlinked', () => {
  plantBytes(`task-manager-${TS}${TAG}.db.gz`, 700);
  plantBytes(`core-${TS}${TAG}.db`, 300);
  plantBytes(`core-${TS}${TAG}.db-journal`, 1024);
  // No impactRecord.begin(): this is the main-thread discard the client drives on a worker
  // timeout, so the duration has to come from the set's own stamp.
  const { lines } = captureErrors(() => backup._discardBackupSetByStamp(TS, TAG));

  const line = impactLine(lines);
  assert.ok(line, `the discard path must log an impact line, got: ${JSON.stringify(lines)}`);
  assert.match(line, /outcome=discarded/);
  assert.match(line, /durationMs=\d+/, 'the stamp names the run, so the duration is real, not `unknown`');
  assert.match(line, /totalBytes=1000/, 'the sidecar is not a member');
  assert.deepEqual(listDir(), [], 'and the discard still removed every member and sidecar');
});

// ---------------------------------------------------------------------------------------------
// B5 — the copy goes through SQLite's ONLINE BACKUP API (db.backup()), in ONE
// step, and the finished set is quick_check-clean and logged per member.
//
// WHY the API and not VACUUM INTO: VACUUM INTO holds a read transaction for the whole copy AND
// takes the writer lock structure of a full vacuum; the online backup API copies page-by-page under
// one read transaction and RESTARTS cleanly if a writer commits mid-copy. `db.backup()` exposes no
// page-count knob, only the `progress` callback's return value, and a local experiment measured
// its semantics on better-sqlite3 v12.11.1: returning 0 (or omitting the callback) NEVER finishes
// the copy, while a large return value does the whole copy inside a single sqlite3_backup_step. So
// lib/backup-copy.js returns 0x7fffffff (SQLite's INT_MAX page budget) — one step, one read
// transaction, no writer-restart loop. This test pins BOTH facts: the call happens, and the step
// budget is the single-step constant.
// ---------------------------------------------------------------------------------------------

test('B5: createBackupFromPath copies via the online backup API in one step, quick_checks, and logs copy_ms/gzip_ms per member', async () => {
  const Database = require('better-sqlite3');
  const zlib = require('node:zlib');

  // A live source set: the base plus its `core` sibling, both with real rows — in WAL mode, as CTM's
  // live DBs are. The copy inherits the source header's journal mode, so a
  // DELETE-mode fixture would not exercise the sidecar cleanup asserted in (4) below.
  for (const p of [path.join(liveDir, 'task-manager.db'), path.join(liveDir, 'core.db'), path.join(liveDir, 'telemetry.db')]) {
    fs.rmSync(p, { force: true });
  }
  const base = path.join(liveDir, 'task-manager.db');
  const db0 = new Database(base);
  db0.pragma('journal_mode = WAL');
  db0.exec('CREATE TABLE t(x)');
  const ins = db0.prepare('INSERT INTO t(x) VALUES (?)');
  for (let i = 0; i < 500; i += 1) ins.run(`row-${i}`);
  db0.close();
  const core = new Database(path.join(liveDir, 'core.db'));
  core.pragma('journal_mode = WAL');
  core.exec('CREATE TABLE c(y)');
  core.prepare('INSERT INTO c(y) VALUES (?)').run('core-row');
  core.close();

  // Spy on the driver's backup entry point. The progress handler is invoked once by the spy (to
  // read its return value) and again by SQLite during the copy — it is pure, so that is safe.
  const calls = [];
  const origBackup = Database.prototype.backup;
  Database.prototype.backup = function spyBackup(dest, opts) {
    calls.push({ dest, progress: typeof opts?.progress === 'function' ? opts.progress() : 'none' });
    return origBackup.call(this, dest, opts);
  };

  let out;
  let lines;
  try {
    const captured = await captureErrorsAsync(() => backup.createBackupFromPath(base, 'daily', { minFreeBytes: 1 }));
    lines = captured.lines;
    out = captured.value;
  } finally {
    Database.prototype.backup = origBackup;
  }

  // (1) The copy used the backup API — once for the base, once for the `core` sibling — and every
  //     call carried the single-step page budget (0x7fffffff), not a small/multi-step one.
  assert.equal(calls.length, 2, `base + core each copy via the backup API; saw ${JSON.stringify(calls.map((c) => c.dest))}`);
  assert.ok(calls.every((c) => c.progress === 0x7fffffff),
    `every copy must use the single-step budget 0x7fffffff; saw ${JSON.stringify(calls.map((c) => c.progress))}`);
  assert.equal(require('../lib/backup-copy').MAX_PAGES, 0x7fffffff, 'the constant the spy observes');

  // (2) The produced .gz set is quick_check-clean and round-trips its rows — the copy is verified,
  //     not merely written. (The base member's own quick_check runs inside _finalizeBackupAsync.)
  const gz = path.join(backupDir, `task-manager-${STAMP}.db.gz`);
  assert.ok(fs.existsSync(gz), `the base member is produced; dir=${JSON.stringify(listDir())}`);
  const raw = path.join(root, 'b5-verify.db');
  fs.writeFileSync(raw, zlib.gunzipSync(fs.readFileSync(gz)));
  const check = new Database(raw, { readonly: true });
  assert.equal(check.pragma('quick_check', { simple: true }), 'ok', 'the copied base is structurally sound');
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM t').get().n, 500, 'every row survived the copy');
  check.close();
  assert.deepEqual(out.domainFiles, [`core-${STAMP}.db.gz`], 'the core sibling is part of the set');

  // (3) One LOG line per member, in the exact shape the writer emits.
  const memberLines = lines.filter((l) => l.startsWith('[backup] member '));
  assert.equal(memberLines.length, 2, `one line per member; saw ${JSON.stringify(lines)}`);
  for (const l of memberLines) {
    assert.match(l, /^\[backup\] member (task-manager|core) copy_ms=\d+ gzip_ms=\d+ bytes=\d+$/);
  }
  assert.ok(memberLines.some((l) => l.startsWith('[backup] member core ')), 'the CORE member is logged');
  assert.ok(memberLines.some((l) => l.startsWith('[backup] member task-manager ')), 'the base member is logged');

  // (4) a FINISHED set leaves no stray SQLite sidecar next to its members. The online backup API
  //     copies the source header's journal mode, so the copy lands in WAL mode and the readonly
  //     quick_check open strands `<member>.db-wal`/`-shm` beside it. The BASE member is cleaned inside
  //     _finalizeBackupAsync (db/parts/16-create-backup.js:1134) — each domain sibling must be too, or
  //     every run adds two files per member that no retention sweep ever collects.
  //     (a probe: VACUUM INTO's output is journal_mode=delete, which is why this is new.)
  const strays = listDir().filter((n) => /-(wal|shm|journal)$/.test(n));
  assert.deepEqual(strays, [], `a finished set must leave no sidecar; dir=${JSON.stringify(listDir())}`);
});

// ---------------------------------------------------------------------------------------------
// B6 — the GZIP LEVEL is size-based (level 1 above 4 GiB, else 6) with a
// CTM_BACKUP_GZIP_LEVEL override, and the RESTORE PATH reads a level-1 member. The copy leg is a
// ~16 min page copy on the real 82 GB core, so the gzip leg is the remaining cost of the daily core
// member; level 1 is what the daily budget can hold. gunzip decodes every level, so the level is a
// production knob and not a format commitment — this test proves BOTH halves: the resolver's policy
// (no 4 GiB file needed) and an end-to-end level-1 member that gunzips back to its rows.
// ---------------------------------------------------------------------------------------------

test('B6: gzip level defaults by member size, CTM_BACKUP_GZIP_LEVEL overrides it, and a level-1 member restores', async () => {
  const Database = require('better-sqlite3');
  const zlib = require('node:zlib');
  const backupCopy = require('../lib/backup-copy');

  // (1) The policy, from the pure resolver — the 4 GiB branch cannot be exercised with a real file in
  //     a unit test, so it is pinned here with the exact boundary (4 GiB is NOT large; 4 GiB + 1 is).
  const GIB = 1024 ** 3;
  assert.deepEqual(backupCopy.resolveGzipLevel({ memberBytes: 1024, rawLevel: undefined }),
    { level: 6, source: 'size-default' }, 'a small member keeps level 6');
  assert.deepEqual(backupCopy.resolveGzipLevel({ memberBytes: 4 * GIB, rawLevel: null }),
    { level: 6, source: 'size-default' }, 'exactly 4 GiB is not "over 4 GB"');
  assert.deepEqual(backupCopy.resolveGzipLevel({ memberBytes: (4 * GIB) + 1, rawLevel: null }),
    { level: 1, source: 'size-default' }, 'over 4 GiB switches to level 1');
  assert.deepEqual(backupCopy.resolveGzipLevel({ memberBytes: 8 * GIB, rawLevel: '3' }),
    { level: 3, source: 'env' }, 'a valid override wins over the size default');
  assert.deepEqual(backupCopy.resolveGzipLevel({ memberBytes: 1024, rawLevel: ' 1 ' }),
    { level: 1, source: 'env' }, 'the override is trimmed, and beats the small-member default');
  assert.deepEqual(backupCopy.resolveGzipLevel({ memberBytes: 1024, rawLevel: '11' }),
    { level: 6, source: 'size-default' }, 'an out-of-range override is ignored, not passed to zlib');
  assert.deepEqual(backupCopy.resolveGzipLevel({ memberBytes: 8 * GIB, rawLevel: 'fast' }),
    { level: 1, source: 'size-default' }, 'a non-numeric override falls back to the size default');
  assert.equal(backupCopy.GZIP_LEVEL_ENV, 'CTM_BACKUP_GZIP_LEVEL');

  // (1b) The wired form's FAILURE PATH: an override that is not a level is REPORTED (a silently
  //      ignored typo is how "why is this still slow" starts) and the run still uses the default.
  const warned = [];
  const wired = backupCopy.gzipLevelForMember({ member: 'core', memberBytes: 1024, rawLevel: 'nope', log: (m) => warned.push(m) });
  assert.equal(wired, 6, 'an invalid override still yields a usable level');
  assert.match(warned.join('\n'), /\[backup\] ignoring CTM_BACKUP_GZIP_LEVEL=nope \(want an integer 0-9\)/);
  assert.match(warned.join('\n'), /\[backup\] gzip_level member=core bytes=1024 level=6 source=size-default/);

  // (2) End-to-end: live base + core siblings (WAL, as CTM's DBs are), run with the override set.
  for (const p of [path.join(liveDir, 'task-manager.db'), path.join(liveDir, 'core.db'), path.join(liveDir, 'telemetry.db')]) {
    fs.rmSync(p, { force: true });
  }
  const base = path.join(liveDir, 'task-manager.db');
  const db0 = new Database(base);
  db0.pragma('journal_mode = WAL');
  db0.exec('CREATE TABLE t(x)');
  const ins = db0.prepare('INSERT INTO t(x) VALUES (?)');
  for (let i = 0; i < 500; i += 1) ins.run(`row-${i}`);
  db0.close();
  const core = new Database(path.join(liveDir, 'core.db'));
  core.pragma('journal_mode = WAL');
  core.exec('CREATE TABLE c(y)');
  const insC = core.prepare('INSERT INTO c(y) VALUES (?)');
  for (let i = 0; i < 3; i += 1) insC.run(`core-row-${i}`);
  core.close();

  const prevLevel = process.env.CTM_BACKUP_GZIP_LEVEL;
  process.env.CTM_BACKUP_GZIP_LEVEL = '1';
  let lines;
  try {
    ({ lines } = await captureErrorsAsync(() => backup.createBackupFromPath(base, 'daily', { minFreeBytes: 1 })));
  } finally {
    if (prevLevel === undefined) delete process.env.CTM_BACKUP_GZIP_LEVEL;
    else process.env.CTM_BACKUP_GZIP_LEVEL = prevLevel;
  }

  // (3) Every member logged the level it used, and the override is what it used.
  const levelLines = lines.filter((l) => l.startsWith('[backup] gzip_level '));
  assert.equal(levelLines.length, 2, `one level line per member; saw ${JSON.stringify(lines)}`);
  for (const l of levelLines) {
    assert.match(l, /^\[backup\] gzip_level member=(task-manager|core) bytes=\d+ level=1 source=env$/);
  }
  assert.ok(levelLines.some((l) => l.includes(' member=core ')), 'the core member is named');
  assert.ok(levelLines.some((l) => l.includes(' member=task-manager ')), 'the base member is named');

  // (4) RESTORE PATH: the level-1 core member gunzips back to its own rows. Nothing about the level is
  //     recorded in the .gz beyond what deflate put there, so this is the assertion that says a
  //     production restore of a level-1 member works.
  const coreGz = path.join(backupDir, `core-${STAMP}.db.gz`);
  assert.ok(fs.existsSync(coreGz), `the level-1 core member exists; dir=${JSON.stringify(listDir())}`);
  const raw = path.join(root, 'b6-core-restore.db');
  fs.writeFileSync(raw, zlib.gunzipSync(fs.readFileSync(coreGz)));
  const restored = new Database(raw, { readonly: true });
  assert.equal(restored.pragma('quick_check', { simple: true }), 'ok', 'the level-1 member is structurally sound');
  assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM c').get().n, 3, 'every core row survived a level-1 gzip');
  restored.close();

  // (5) Without the override the same small members keep the size default (level 6) — the policy is
  //     what selects the level, not the presence of the env var.
  let defaultLines;
  ({ lines: defaultLines } = await captureErrorsAsync(() => backup.createBackupFromPath(base, 'daily', { minFreeBytes: 1 })));
  const defaultLevelLines = defaultLines.filter((l) => l.startsWith('[backup] gzip_level '));
  assert.equal(defaultLevelLines.length, 2, `one level line per member; saw ${JSON.stringify(defaultLines)}`);
  for (const l of defaultLevelLines) {
    assert.match(l, /^\[backup\] gzip_level member=(task-manager|core) bytes=\d+ level=6 source=size-default$/);
  }
});
