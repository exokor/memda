'use strict';

// The restart guard must be able to see whether a backup run is in flight,
// because a restart cannot stop the run's native `VACUUM INTO` and the watchdog then SIGKILLs CTM,
// destroying the half-written set. `lib/online-backup-worker-client.js#createOnlineBackupRunner` now
// hangs a read-only `inFlightInfo()` snapshot off the runner it returns; this file pins it: null before a
// run, a live snapshot (startedAt/budgetMs/deadlineAt/label) during it, null again once it settles —
// on BOTH the resolve and the reject path.
//
// It also covers the fixes: the runner's durable attempt ledger (a `running`
// row before the worker, `complete`/`timeout`/`failed` after, the measured throughput that tightens the
// next budget), and the scheduler's daily policy read from that ledger (at most two starts per
// UTC day, a timeout closing the day, a killed run retried only from a non-boot tick at least an hour
// later), driven by an injected clock.
//
// UNIT tier: the client lib is loaded directly with a fake WorkerClass (the same scaffolding
// tests/backup-worker-timeout-gzip.test.js uses); the scheduler gets an injected clock and a
// ledger in its own temp dir. No server boot, no schema, no ports, no ~/.memda.
//
// The bottom section also carries the GUARD-side cases (the bounded restart
// wait), moved out of tests/restart-guard.test.js to keep that file under the 1500-line file-size cap;
// see the block comment there for why this file is their home.

const { test, describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { summarizeRestartGuard } = require('../lib/restart-guard');

const {
  createOnlineBackupRunner,
  computeBackupBudgetMs,
  resolveBudgetBytesPerSec,
  DEFAULT_BYTES_PER_SEC,
  MIN_BYTES_PER_SEC,
} = require('../lib/online-backup-worker-client');
const { createDailyBackupLedger, utcDayOf } = require('../lib/daily-backup-ledger');
const { createDailyBackupScheduler } = require('../lib/daily-backup-scheduler');
const {
  computeCoreBackupHealth,
  newestCoreBackup,
  coreBackupOverdueBannerText,
  createCoreBackupHealthProvider,
  DEFAULT_OVERDUE_MS,
  CORE_DOMAIN,
} = require('../lib/backup-overdue');

// A fresh ledger in its own temp dir (never ~/.memda/data), removed when the test ends.
function tempLedger(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-ledger-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = [];
  const ledger = createDailyBackupLedger({ getPath: () => path.join(dir, 'daily-backup-ledger.json'), log: (m) => log.push(m) });
  return { dir, ledger, log };
}

// A WorkerClass stand-in: it does nothing on its own; the test drives it with emit(). terminate()
// resolves at once — the snapshot behaviour is independent of the timeout path.
function fakeWorkerClass(store) {
  return class FakeBackupWorker extends EventEmitter {
    constructor(workerPath, options) {
      super();
      this.workerPath = workerPath;
      this.workerData = options?.workerData;
      store.worker = this;
    }

    terminate() { return Promise.resolve(0); }
  };
}

function runnerWith(store, extra = {}) {
  return createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    WorkerClass: fakeWorkerClass(store),
    workerPath: '/tmp/ctm-fake-backup-worker.js',
    timeoutMs: 60_000,
    ...extra,
  });
}

test('inFlightInfo(): null before a run, a live snapshot during it, null once it resolves', async () => {
  const store = {};
  const runner = runnerWith(store);
  assert.equal(runner.inFlightInfo(), null, 'no run yet');

  const before = Date.now();
  const pending = runner({ kind: 'create-backup', label: 'daily' });
  const during = runner.inFlightInfo();
  assert.ok(during, 'a run in flight publishes a snapshot');
  assert.equal(during.label, 'daily');
  assert.equal(during.budgetMs, 60_000, 'the floor budget when the source set cannot be sized');
  assert.equal(during.deadlineAt - during.startedAt, 60_000, 'deadline = start + budget');
  assert.ok(during.startedAt >= before && during.startedAt <= Date.now());

  // A second call while the run is pending shares the one run — and its one snapshot.
  const second = runner({ kind: 'create-backup', label: 'daily' });
  assert.equal(second, pending, 'concurrent calls share the one in-flight run');
  assert.deepEqual(runner.inFlightInfo(), during);

  store.worker.emit('message', { ok: true, result: { backupName: 'task-manager-x.db.gz' } });
  const result = await pending;
  assert.equal(result.maintenance.isolated_worker, true);
  assert.equal(runner.inFlightInfo(), null, 'cleared the instant the run settles');
});

test('inFlightInfo(): cleared after a FAILED run too, and the snapshot is a copy', async () => {
  const store = {};
  const runner = runnerWith(store);
  const pending = runner({ kind: 'create-backup', label: 'daily' });
  const snapshot = runner.inFlightInfo();
  assert.ok(snapshot);

  // The snapshot is a fresh object each call: a caller cannot corrupt the runner's own record.
  snapshot.startedAt = -1;
  assert.notEqual(runner.inFlightInfo().startedAt, -1);
  assert.notEqual(runner.inFlightInfo(), snapshot);

  store.worker.emit('message', { ok: false, error: { message: 'boom', code: 'E_BOOM' } });
  await assert.rejects(pending, (e) => e.message === 'boom' && e.code === 'E_BOOM');
  assert.equal(runner.inFlightInfo(), null);
});

test('inFlightInfo(): the budget is the size-scaled budget, and \'manual\' is the default label', async () => {
  const store = {};
  const sourceSetBytes = DEFAULT_BYTES_PER_SEC * 60; // 60 s of bytes at the default rate => 60 s extra budget
  const runner = runnerWith(store, { getSourceSetBytes: () => sourceSetBytes });
  const pending = runner({ kind: 'create-backup' });
  const info = runner.inFlightInfo();
  assert.equal(info.budgetMs, computeBackupBudgetMs({ sourceSetBytes, floorMs: 60_000 }));
  assert.ok(info.budgetMs > 60_000, 'the floor is widened by the sized source set');
  assert.equal(info.label, 'manual');
  store.worker.emit('message', { ok: true, result: {} });
  await pending;
  assert.equal(runner.inFlightInfo(), null);
});

test('inFlightInfo(): a refused (non "create-backup") call leaves no snapshot', async () => {
  const store = {};
  const runner = runnerWith(store);
  await assert.rejects(
    runner({ kind: 'optimize' }),
    (e) => e.code === 'CTM_DB_MAINTENANCE_OFFLINE_REQUIRED',
  );
  assert.equal(runner.inFlightInfo(), null);
});

// ---------------------------------------------------------------------------------------------
// The budget's rate, and the operator lines
// ---------------------------------------------------------------------------------------------

test('resolveBudgetBytesPerSec: explicit > half the measured (floored at 1 MiB/s) > the default', () => {
  assert.equal(resolveBudgetBytesPerSec(), DEFAULT_BYTES_PER_SEC, 'no measurement is the default');
  assert.equal(resolveBudgetBytesPerSec({ measuredBytesPerSec: -1 }), DEFAULT_BYTES_PER_SEC, 'a nonsense measurement is the default');
  // Saving faster than the default is never a reason to RAISE the budget: half of 1 GB/s would be
  // 500 MB/s, so the 4 MiB/s default still wins.
  assert.equal(resolveBudgetBytesPerSec({ measuredBytesPerSec: 1e9 }), DEFAULT_BYTES_PER_SEC);
  // A measured production rate was ~13.2 MB/s (decimal); half of that (6.6 MB/s) is ABOVE the
  // 4 MiB/s default, so the default binds — the clamp is what stops a fast box inflating the budget.
  assert.equal(resolveBudgetBytesPerSec({ measuredBytesPerSec: 13.2e6 }), DEFAULT_BYTES_PER_SEC);
  // A measurement below 8 MiB/s yields a half below the 4 MiB/s default, so the measured half binds —
  // this is the tightening (6 MiB/s -> 3 MiB/s)…
  assert.equal(resolveBudgetBytesPerSec({ measuredBytesPerSec: 6 * 1024 * 1024 }), 3 * 1024 * 1024);
  // …and a slow measurement tightens it further still…
  assert.equal(resolveBudgetBytesPerSec({ measuredBytesPerSec: 4 * 1024 * 1024 }), 2 * 1024 * 1024);
  // …but never below the 1 MiB/s floor, so a pathologically slow run cannot shrink the budget to zero.
  assert.equal(resolveBudgetBytesPerSec({ measuredBytesPerSec: 100 }), MIN_BYTES_PER_SEC);
  // An explicit override (a dev test forcing an overrun) wins over both.
  assert.equal(resolveBudgetBytesPerSec({ explicitBytesPerSec: 12345, measuredBytesPerSec: 4 * 1024 * 1024 }), 12345);
});

test('a measured throughput tightens the next run\'s budget', async () => {
  const store = {};
  const sourceSetBytes = 60 * 1024 * 1024; // 60 MiB
  // A stub ledger: half of 4 MiB/s = 2 MiB/s, so 60 MiB costs 30 s on top of the 60 s floor.
  const ledger = { measuredRate: () => 4 * 1024 * 1024, startAttempt: async () => {}, settleAttempt: async () => {}, patchAttempt: async () => {} };
  const runner = runnerWith(store, { ledger, getSourceSetBytes: () => sourceSetBytes });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  const info = runner.inFlightInfo();
  assert.equal(info.budgetMs, computeBackupBudgetMs({ sourceSetBytes, floorMs: 60_000, bytesPerSec: 2 * 1024 * 1024 }));
  assert.ok(info.budgetMs > 60_000 && info.budgetMs < 120_000, `the measured rate widens the floor, got ${info.budgetMs}`);

  store.worker.emit('message', { ok: true, result: {} });
  await pending;
});

// ---------------------------------------------------------------------------------------------
// The durable attempt ledger the runner writes and the scheduler reads
// ---------------------------------------------------------------------------------------------

test('the runner opens a `running` row before the worker, enriches it at the set, and completes it', async (t) => {
  const { ledger } = tempLedger(t, 'run');
  const lines = [];
  const store = {};
  const runner = runnerWith(store, { ledger, log: (...a) => lines.push(a.join(' ')), getSourceSetBytes: () => 0 });

  const pending = runner({ kind: 'create-backup', label: 'daily', attempt: { n: 1, max: 2 } });

  // The row is on disk BEFORE the worker announces its set — a process death in between still leaves a
  // `running` row for boot recovery to find. `read()` is serialized behind the open, so this is causal.
  let state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts.length, 1);
  assert.equal(state.attempts[0].status, 'running');
  assert.equal(state.attempts[0].label, 'daily');
  assert.equal(state.attempts[0].pid, process.pid);
  assert.equal(state.attempts[0].ts, null, 'no stamp yet: the worker has not announced its set');

  store.worker.emit('message', { type: 'set', ts: '2026-11-27T00-50-41', tag: '-daily', backupDir: '/b' });
  state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].ts, '2026-11-27T00-50-41', 'the stamp is patched in at the set announcement');
  assert.equal(state.attempts[0].tag, '-daily');
  assert.ok(lines.some((l) => l === '[backup] start daily ts=2026-11-27T00-50-41-daily budget_ms=60000 source_bytes=0 attempt=1/2'
    || (l.startsWith('[backup] start daily ts=2026-11-27T00-50-41-daily') && l.includes('attempt=1/2'))),
    `the start line names the run and its attempt; saw ${JSON.stringify(lines)}`);

  store.worker.emit('message', { ok: true, result: { backupName: 'task-manager-x.db.gz' } });
  await pending;
  state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'complete');
  assert.equal(typeof state.attempts[0].endedAt, 'number');
  assert.ok(lines.some((l) => l.startsWith('[backup] finish daily ts=2026-11-27T00-50-41-daily')), JSON.stringify(lines));
  // An unsized source set (0 bytes) records NO measurement: a zero-rate measurement would poison the budget.
  assert.equal(state.measured, null);
});

test('the runner records a real throughput measurement once the set is sized', async (t) => {
  // A mocked clock: a run that finishes in the same millisecond it started measures nothing, so the
  // test moves time by hand to make the rate deterministic.
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(new Date('2026-11-27T05:00:00.000Z').getTime());
  const { ledger } = tempLedger(t, 'measured');
  const store = {};
  const runner = runnerWith(store, { ledger, log: () => {}, getSourceSetBytes: () => 8 * 1024 * 1024 });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  t.mock.timers.setTime(new Date('2026-11-27T05:00:02.000Z').getTime()); // 2 s later
  store.worker.emit('message', { ok: true, result: {} });
  await pending;

  const state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'complete');
  assert.ok(state.measured && state.measured.bytesPerSec > 0, `a sized run records a rate; got ${JSON.stringify(state.measured)}`);
  assert.equal(state.measured.sourceSetBytes, 8 * 1024 * 1024);
  assert.equal(state.measured.durationMs, 2000, 'the run\'s own duration is the divisor');
  assert.equal(Math.round(state.measured.bytesPerSec), 4 * 1024 * 1024, '8 MiB over 2 s is 4 MiB/s');
  assert.equal(typeof ledger.measuredRate(), 'number', 'the warm cache answers measuredRate() for the NEXT run');
});

test('the runner settles a timed-out run `timeout`, logs the abort line, and records no measurement', async (t) => {
  const { ledger } = tempLedger(t, 'timeout');
  const lines = [];
  const store = {};
  const runner = runnerWith(store, { ledger, log: (...a) => lines.push(a.join(' ')), timeoutMs: 1000, getSourceSetBytes: () => 0 });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  await assert.rejects(pending, (e) => e.code === 'CTM_ONLINE_BACKUP_TIMEOUT');

  const state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'timeout');
  assert.equal(state.attempts[0].reason, 'timeout');
  assert.equal(state.measured, null);
  assert.ok(lines.some((l) => l === '[backup] abort daily ts=T-daily reason=timeout timeout'), JSON.stringify(lines));
});

// Regression (found on a dev instance): the budget fires, `terminate()` is called, and the
// worker — stuck inside the native VACUUM INTO — dies as an `exit` with code 1 BEFORE terminate()'s
// promise resolves. The run must still be the OVERRUN (`timeout`, which closes the day), not a fresh
// `failed`, and the discarded set must be reported exactly once.
test('a worker killed by the budget reports `timeout` even when its non-zero exit lands first', async (t) => {
  const { ledger } = tempLedger(t, 'timeout-exit-race');
  const lines = [];
  const store = {};
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releaseTerminate;
  const terminating = new Promise((resolve) => { releaseTerminate = resolve; });
  class SlowTerminateWorker extends EventEmitter {
    constructor() { super(); store.worker = this; }
    terminate() { return terminating; }
  }
  const runner = createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    WorkerClass: SlowTerminateWorker,
    workerPath: '/tmp/ctm-fake-backup-worker.js',
    timeoutMs: 1000,
    getSourceSetBytes: () => 0,
    ledger,
    log: (...a) => lines.push(a.join(' ')),
  });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  const settled = pending.then(() => null, (e) => e);
  t.mock.timers.tick(1000);   // the budget expires: terminate() is asked, and does not resolve
  store.worker.emit('exit', 1); // the killed worker's exit lands first
  const error = await settled;
  assert.equal(error?.code, 'CTM_ONLINE_BACKUP_TIMEOUT', `saw ${error && error.message}`);
  releaseTerminate(0);

  const state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'timeout', 'an overrun must not be recorded as a fresh failure');
  assert.equal(state.attempts[0].reason, 'timeout');
  assert.equal(lines.filter((l) => l === '[backup] abort daily ts=T-daily reason=timeout timeout').length, 1, JSON.stringify(lines));
  assert.equal(lines.filter((l) => l.includes('discarded incomplete set T-daily')).length, 1, `one discard line; saw ${JSON.stringify(lines)}`);
});

// The discard is best-effort by construction: a `discardIncompleteSet` that throws must never replace
// the run's own outcome (the timeout is what closes the day) and must be reported exactly once.
test('a throwing discardIncompleteSet never masks the run\'s own outcome', async (t) => {
  const { ledger } = tempLedger(t, 'discard-throws');
  const lines = [];
  const store = {};
  const runner = runnerWith(store, {
    ledger,
    log: (...a) => lines.push(a.join(' ')),
    getSourceSetBytes: () => 0,
    timeoutMs: 1000,
    discardIncompleteSet: () => { throw new Error('rm failed'); },
  });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  await assert.rejects(pending, (e) => e.code === 'CTM_ONLINE_BACKUP_TIMEOUT');

  const state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'timeout', 'the overrun still closes the day');
  assert.equal(lines.filter((l) => l.includes('could not discard incomplete set T-daily') && l.includes('rm failed')).length, 1, JSON.stringify(lines));
  assert.equal(lines.filter((l) => l === '[backup] abort daily ts=T-daily reason=timeout timeout').length, 1, JSON.stringify(lines));
});

test('the runner settles a failed run `failed` with the error reason', async (t) => {
  const { ledger } = tempLedger(t, 'failed');
  const lines = [];
  const store = {};
  const runner = runnerWith(store, { ledger, log: (...a) => lines.push(a.join(' ')), getSourceSetBytes: () => 0 });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  store.worker.emit('message', { ok: false, error: { message: 'boom', code: 'E_BOOM' } });
  await assert.rejects(pending, /boom/);

  const state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'failed');
  assert.equal(state.attempts[0].reason, 'boom');
  assert.ok(lines.some((l) => l === '[backup] abort daily ts=T-daily reason=failed boom'), JSON.stringify(lines));
});

test('abandonInFlight records the row abandoned and logs NOTHING (the restart guard owns that line)', async (t) => {
  const { ledger } = tempLedger(t, 'abandon');
  const lines = [];
  const store = {};
  const runner = runnerWith(store, { ledger, log: (...a) => lines.push(a.join(' ')), getSourceSetBytes: () => 0 });

  const pending = runner({ kind: 'create-backup', label: 'daily' });
  store.worker.emit('message', { type: 'set', ts: 'T', tag: '-daily' });
  const ok = await runner.abandonInFlight({ reason: 'restart wait bound', waitBoundMs: 60_000 });
  assert.equal(ok, true);

  const state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'abandoned');
  assert.equal(state.attempts[0].reason, 'restart wait bound');
  // The guard emits the operator line; the runner must not duplicate it.
  assert.equal(lines.some((l) => l.includes('restart wait bound')), false, `no bound line from the runner; saw ${JSON.stringify(lines)}`);

  store.worker.emit('message', { ok: true, result: {} });
  await pending;
});

// ---------------------------------------------------------------------------------------------
// The scheduler's daily policy, driven by an injected clock and a real temp ledger
// ---------------------------------------------------------------------------------------------

// A hand-advanced clock: the test moves time, so "boot tick" vs "hourly tick" and a UTC-day rollover
// are explicit and no test waits on real time.
function makeClock(startIso) {
  let ms = new Date(startIso).getTime();
  return { now: () => new Date(ms), set: (iso) => { ms = new Date(iso).getTime(); }, advance: (mins) => { ms += mins * 60_000; } };
}

// A scheduler whose runner writes the SAME durable row the production runner writes (that is what makes
// the policy bind across a restart). `outcomes` is consumed one entry per start.
function makeScheduler({ clock, ledger, dir, outcomes = [], kinds = ['task-manager', 'core'] }) {
  const starts = [];
  const logs = [];
  const sched = createDailyBackupScheduler({
    now: () => clock.now(),
    listBackupsAsync: async () => [],
    pruneBackupDir: async () => {},
    hasDb: () => true,
    ledger,
    backupDir: () => dir,
    fsAsync: fs.promises,
    backupSetKinds: kinds,
    log: (m) => logs.push(m),
    runBackup: async (meta) => {
      starts.push(meta);
      const startedAt = clock.now().getTime();
      const status = outcomes[starts.length - 1] || 'complete';
      await ledger.startAttempt({
        ts: `2026-11-27T05-0${starts.length}-00`, tag: '-daily', label: 'daily', pid: process.pid,
        startedAt, deadlineAt: startedAt + 60_000, budgetMs: 60_000, sourceSetBytes: 0, status: 'running',
      });
      await ledger.settleAttempt(startedAt, { status, endedAt: startedAt + 1000 });
      return { ok: status === 'complete' };
    },
  });
  return { sched, starts, logs };
}

test('a timeout attempt CLOSES the day — later ticks start nothing, including after a simulated reboot', async (t) => {
  const { dir, ledger } = tempLedger(t, 'timeout-day');
  const clock = makeClock('2026-11-27T05:00:00.000Z');
  const { sched, starts, logs } = makeScheduler({ clock, ledger, dir, outcomes: ['timeout'] });

  await sched.tick();
  assert.equal(starts.length, 1, 'the first tick starts the day\'s run');

  clock.advance(60);
  await sched.tick();
  clock.advance(60);
  await sched.tick();
  assert.equal(starts.length, 1, 'nothing more starts that day after a timeout');
  assert.equal(logs.filter((l) => l.includes('day closed after')).length, 1, 'the closure is logged once, not per tick');
  assert.ok(logs.includes('[backup] daily: day closed after timeout (1 attempts); next try 2026-11-28'),
    `the closure names the next UTC day; saw ${JSON.stringify(logs)}`);

  // A reboot: the scheduler forgets its in-memory state, but the durable ledger still closes the day.
  sched.reset();
  await sched.tick();
  assert.equal(starts.length, 1, 'a reboot does not re-arm a timed-out day');
});

test('a killed attempt retries only from an hourly tick at least 60 min later, never the boot tick', async (t) => {
  const { dir, ledger } = tempLedger(t, 'killed-day');
  const clock = makeClock('2026-11-27T05:00:00.000Z');
  const { sched, starts, logs } = makeScheduler({ clock, ledger, dir, outcomes: ['killed', 'complete'] });

  await sched.tick();
  assert.equal(starts.length, 1);

  // A reboot 5 minutes later: the BOOT tick must not start the retry, even though the row is killed.
  sched.reset();
  clock.advance(5);
  await sched.tick();
  assert.equal(starts.length, 1, 'the boot tick never re-arms a killed run');
  assert.ok(logs.some((l) => l.includes('next try from an hourly tick (not the boot tick)')), JSON.stringify(logs));

  // An hourly tick still inside the 60-minute window: no start.
  clock.advance(30);
  await sched.tick();
  assert.equal(starts.length, 1, 'a retry waits the full 60 minutes');

  // Past the delay, from a non-boot tick: the one retry starts.
  clock.advance(30);
  await sched.tick();
  assert.equal(starts.length, 2, 'exactly one retry starts after the delay');
  assert.deepEqual(starts[1], { attempt: { n: 2, max: 2 } });

  // And no third start that day.
  clock.advance(60);
  await sched.tick();
  assert.equal(starts.length, 2, 'at most two starts per UTC day');
});

test('the next UTC day starts normally', async (t) => {
  const { dir, ledger } = tempLedger(t, 'next-day');
  const clock = makeClock('2026-11-27T05:00:00.000Z');
  const { sched, starts } = makeScheduler({ clock, ledger, dir, outcomes: ['timeout'] });

  await sched.tick();
  clock.advance(60);
  await sched.tick();
  assert.equal(starts.length, 1, 'the day stays closed');

  // Cross UTC midnight: the durable attempt list resets, so the new day runs.
  clock.set('2026-11-28T00:30:00.000Z');
  await sched.tick();
  assert.equal(starts.length, 2, 'a new UTC day starts a fresh run');
});

// ── (bounded restart wait): after CTM_RESTART_BACKUP_MAX_WAIT_MS the backup stops blocking ──
// Moved here from tests/restart-guard.test.js: that file must stay under the 1500-line
// file-size cap, and neither its natural companion (tests/restart-guard-boot-restore.test.js) nor a
// new tests/ file is writable from this task's scope. This file is the runner-side companion (it
// already pins `abandonInFlight` above), so the guard-side cases live here too, using the same
// `require.cache` stub harness the restart-guard slices use: `server/state.js` is replaced by a plain
// object, so the part runs the REAL `lib/restart-guard.js` against a controlled S; the teardown the
// accepted path schedules sits behind a deadline helper that never settles, so nothing exits and no
// port is touched.
//
//   *    retry_after_s floors at 60 s and, with the bound far away, reaches the ordinary 3600 s ceiling;
//   *    before the bound the refusal names `wait_bound_at` and 409s; nothing is abandoned yet;
//   *    once the bound expires the restart is accepted, the run is recorded `abandoned` once, and the
//        operator line is emitted with a humanized bound (a 1 ms bound renders "(1 s)", never "(0 min)");
//   *    the update gate shares the bound, caps retry_after_s at it, and clears once it has passed.
describe('restart guard bounded backup wait', () => {
  const CTM_ROOT = path.join(__dirname, '..');
  const STATE_PATH = path.join(CTM_ROOT, 'server', 'state.js');

  // Async `withEnv`: the flag stays set for the whole awaited body, restored in a `finally`.
  async function withEnvAsync(name, value, fn) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  }

  let backupInfo = null;
  let abandonCalls = [];

  const S = {
    sessions: new Map(),
    _worktreeCreateJobs: new Map(),
    activeCreateIntent: () => null,
    summarizeRestartGuard,
    _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
    sessionHostManager: null,
    hostSurvivalEvidence: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: null }),
    _restoreInProgress: false,
    // The runner the part reads; `backupInfo` is this test's `inFlightInfo()` snapshot and
    // `abandonInFlight` is called the moment the bound expires.
    runOnlineDbBackup: { inFlightInfo: () => backupInfo, abandonInFlight: (arg) => { abandonCalls.push(arg); return Promise.resolve(true); } },
    _restartLedger: {
      guardApiRestart: () => false,
      requesterFromRequest: (req, extra) => ({ source: 'test', clientId: extra.clientId, sessionId: extra.sessionId }),
      ledgerRestartAttempt: (input) => { S._lastRestartAttempt = input; return { restartId: 'restart-test' }; },
    },
    _bootBuildSha: 'test-build-sha',
    _isShuttingDown: false,
    _restartProfile: { reset() {}, measure: (label, fn) => fn(), measureAsync: async (label, fn) => fn(), current: () => null, summary: () => '' },
    wss: { clients: new Set() },
    closeWebSocketClients: async () => ({}),
    stopAcceptingHttpRequests: async () => ([]),
    runtimeGoalContinuationDispatcher: { close() {} },
    serverConfig: {},
    quiesceRecentlyIdleAnalysisScheduler: () => ({ timedOut: false }),
    sdNotify: { stopping() {} },
    _createTeardownExpiry: () => () => {},
    // The accepted path schedules its teardown 300 ms later; the deadline helper is where the teardown
    // STOPS, so no step runs, nothing exits and no port is touched.
    _withTeardownDeadline: () => new Promise(() => {}),
  };
  require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
  const part = require('../server/parts/52-restart-guard.js');

  const makeRes = () => ({
    statusCode: null,
    body: '',
    writeHead(code) { this.statusCode = code; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
  });
  const jsonOf = (res) => JSON.parse(res.body || '{}');
  // The gate's own JSON body's `backup` key, or undefined when it is absent (proves no field leaks).
  const backupBody = (res) => jsonOf(res).backup;
  const runner = () => ({ inFlightInfo: () => backupInfo, abandonInFlight: (arg) => { abandonCalls.push(arg); return Promise.resolve(true); } });
  // `deadlineAt` in the future so retry_after_s lands in [60, 3600].
  const startedAt = Date.now() - 5 * 60 * 1000;
  const inFlight = (overrides = {}) => ({ startedAt, label: 'daily', budgetMs: 15 * 60 * 1000, deadlineAt: startedAt + 15 * 60 * 1000, ts: '2026-11-27T00-50-41', tag: '-daily', ...overrides });

  let savedMaxWait;
  beforeEach(() => {
    S.sessions.clear();
    S._isShuttingDown = false;
    S._lastRestartAttempt = null;
    S.runOnlineDbBackup = runner();
    backupInfo = null;
    abandonCalls = [];
    // The bounded wait is a module-level per-run record: drop it so one case cannot leak into the next.
    part._resetBackupWaitForTests();
    savedMaxWait = process.env.CTM_RESTART_BACKUP_MAX_WAIT_MS;
    delete process.env.CTM_RESTART_BACKUP_MAX_WAIT_MS;
  });
  afterEach(() => {
    if (savedMaxWait === undefined) delete process.env.CTM_RESTART_BACKUP_MAX_WAIT_MS;
    else process.env.CTM_RESTART_BACKUP_MAX_WAIT_MS = savedMaxWait;
    part._resetBackupWaitForTests();
  });

  it('retry_after_s floors at 60 s for a past deadline and caps at 3600 s when the wait bound is far', async () => {
    backupInfo = inFlight({ startedAt: 0, deadlineAt: 1 });
    const past = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, past);
    assert.strictEqual(jsonOf(past).retry_after_s, 60);

    // retry_after_s is also capped at the wait bound, so pin the bound far away to reach the
    // ordinary 3600 s ceiling (a run never tells a caller to sleep past one retry window).
    await withEnvAsync('CTM_RESTART_BACKUP_MAX_WAIT_MS', String(24 * 60 * 60 * 1000), async () => {
      part._resetBackupWaitForTests();
      backupInfo = inFlight({ startedAt: 0, deadlineAt: Date.now() + 10 * 60 * 60 * 1000 });
      const far = makeRes();
      await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, far);
      assert.strictEqual(jsonOf(far).retry_after_s, 3600);
    });
  });

  it('before the bound the refusal carries wait_bound_at, and nothing is abandoned', async () => {
    await withEnvAsync('CTM_RESTART_BACKUP_MAX_WAIT_MS', String(30 * 60 * 1000), async () => {
      backupInfo = inFlight();
      const res = makeRes();
      await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);
      assert.strictEqual(res.statusCode, 409);
      const body = jsonOf(res);
      assert.strictEqual(body.error, 'backup_in_progress');
      // The bound instant is the first refusal + the bound, published so a caller can see when the block lifts.
      assert.ok(typeof body.backup.wait_bound_at === 'string' && body.backup.wait_bound_at.endsWith('Z'),
        `wait_bound_at is an ISO instant; got ${body.backup.wait_bound_at}`);
      assert.match(body.message, /this block expires at .+Z \(30 min\)/);
      assert.strictEqual(S._isShuttingDown, false);
      assert.strictEqual(abandonCalls.length, 0, 'nothing is abandoned before the bound');

      // The update gate agrees on the same instant (one shared per-run record).
      const gate = makeRes();
      await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, gate);
      assert.strictEqual(gate.statusCode, 409);
      assert.strictEqual(jsonOf(gate).backup.wait_bound_at, body.backup.wait_bound_at);
    });
  });

  it('once the bound expires the restart is accepted and the run is recorded abandoned', async () => {
    // A 1 ms bound: the first refusal seeds the record, and by the next call the bound has passed.
    await withEnvAsync('CTM_RESTART_BACKUP_MAX_WAIT_MS', '1', async () => {
      backupInfo = inFlight();
      // Seed the record with a first refusal 100 ms ago (never rely on real elapsed wall-clock).
      part._backupWaitState(backupInfo, Date.now() - 100);
      const logs = [];
      const origError = console.error;
      console.error = (...a) => logs.push(a.join(' '));
      let out;
      try {
        out = part.restartCtmInProcess({ reason: 'test', method: 'api' });
      } finally {
        console.error = origError;
      }
      assert.strictEqual(out.accepted, true, 'past the bound the backup no longer blocks the restart');
      assert.strictEqual(S._isShuttingDown, true, 'the restart teardown is scheduled');
      assert.strictEqual(abandonCalls.length, 1, 'the run is recorded abandoned exactly once');
      assert.strictEqual(abandonCalls[0].reason, 'restart wait bound');
      // A sub-minute bound renders in seconds, never the useless "(0 min)".
      assert.ok(logs.some((l) => l === '[backup] abort: restart wait bound (1 s) reached; abandoning daily run 2026-11-27T00-50-41-daily'),
        `the bound line names the run; saw ${JSON.stringify(logs)}`);
    });
  });

  it('the update gate stops blocking once the bound expires, and retry_after_s never outlives it', async () => {
    await withEnvAsync('CTM_RESTART_BACKUP_MAX_WAIT_MS', String(20 * 60 * 1000), async () => {
      backupInfo = inFlight({ deadlineAt: Date.now() + 10 * 60 * 60 * 1000 });
      const blocked = makeRes();
      await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, blocked);
      assert.strictEqual(blocked.statusCode, 409);
      // Capped at the bound (20 min = 1200 s), not the 3600 s deadline ceiling.
      assert.strictEqual(jsonOf(blocked).retry_after_s, 1200);

      // Past the bound the gate is clear again and carries no backup field. Seed the FIRST refusal
      // 21 min back (the record keeps the earliest instant for the run), so the 20-min bound has passed.
      part._resetBackupWaitForTests();
      part._backupWaitState(backupInfo, Date.now() - 21 * 60 * 1000);
      const clear = makeRes();
      await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, clear);
      assert.strictEqual(clear.statusCode, 200);
      assert.strictEqual(jsonOf(clear).reason, 'no_blocking_sessions');
      assert.strictEqual(backupBody(clear), undefined);
    });
  });
});

// ── Boot recovery of a killed run's partial set: the whole-set discard, and its two
// non-happy paths. The scheduler owns the guard (`-journal` present → discard) and the logging; the
// discard itself is injected (production: db/parts/16-create-backup.js#_discardBackupSetByStamp). ──
const RECOVERY_KINDS = ['task-manager', 'core', 'telemetry', 'images'];
const RECOVERY_TS = '2026-12-02T03-00-51';

async function recoveryLedger(t, tag) {
  const { dir, ledger, log } = tempLedger(t, tag);
  await ledger.startAttempt({
    ts: RECOVERY_TS, tag: '-daily', label: 'daily', pid: 999,
    startedAt: new Date('2026-12-02T03:00:51.000Z').getTime(),
    deadlineAt: new Date('2026-12-02T03:01:51.000Z').getTime(), budgetMs: 60_000, sourceSetBytes: 0, status: 'running',
  });
  return { dir, ledger, log };
}

function recoveryScheduler({ ledger, dir, discardSet }) {
  const logs = [];
  const sched = createDailyBackupScheduler({
    now: () => new Date('2026-12-02T06:00:00.000Z'),
    listBackupsAsync: async () => [],
    pruneBackupDir: async () => {},
    hasDb: () => true,
    ledger,
    backupDir: () => dir,
    fsAsync: fs.promises,
    backupSetKinds: RECOVERY_KINDS,
    discardSet,
    log: (m) => logs.push(m),
    runBackup: async () => ({ ok: true }),
  });
  return { sched, logs };
}

test('boot recovery: a journalled member makes the scheduler discard the WHOLE set via the injected discardSet', async (t) => {
  const { dir, ledger } = await recoveryLedger(t, 'recover-journal');
  fs.writeFileSync(path.join(dir, `task-manager-${RECOVERY_TS}-daily.db.gz`), 'x');
  fs.writeFileSync(path.join(dir, `core-${RECOVERY_TS}-daily.db`), 'yy');
  fs.writeFileSync(path.join(dir, `core-${RECOVERY_TS}-daily.db-journal`), 'zzz');

  const calls = [];
  const names = [`core-${RECOVERY_TS}-daily.db`, `core-${RECOVERY_TS}-daily.db-journal`, `task-manager-${RECOVERY_TS}-daily.db.gz`];
  const { sched, logs } = recoveryScheduler({ ledger, dir, discardSet: (ts, tag) => { calls.push({ ts, tag }); return names; } });

  await sched.tick();

  assert.deepEqual(calls, [{ ts: RECOVERY_TS, tag: '-daily' }], 'discardSet is called once with the run\'s stamp');
  assert.ok(logs.includes(`[backup] abort: daily run ${RECOVERY_TS}-daily (pid 999) was killed mid-run; removing its partial set`),
    `the kill is announced; saw ${JSON.stringify(logs)}`);
  // Each removed name is logged with the size stat'd BEFORE the discard (1, 2 and 3 bytes here).
  assert.ok(logs.includes(`[backup] removed killed partial core-${RECOVERY_TS}-daily.db (2 bytes)`), JSON.stringify(logs));
  assert.ok(logs.includes(`[backup] removed killed partial core-${RECOVERY_TS}-daily.db-journal (3 bytes)`), JSON.stringify(logs));
  assert.ok(logs.includes(`[backup] removed killed partial task-manager-${RECOVERY_TS}-daily.db.gz (1 bytes)`), JSON.stringify(logs));
});

test('boot recovery: a set with NO journalled member is left untouched and says so', async (t) => {
  const { dir, ledger } = await recoveryLedger(t, 'recover-nojournal');
  // The base is there, but no `-journal` sidecar: not positive evidence of an interrupted VACUUM INTO.
  fs.writeFileSync(path.join(dir, `task-manager-${RECOVERY_TS}-daily.db.gz`), 'x');

  const calls = [];
  const { sched, logs } = recoveryScheduler({ ledger, dir, discardSet: (ts, tag) => { calls.push({ ts, tag }); return []; } });

  await sched.tick();

  assert.deepEqual(calls, [], 'discardSet is never called without journalled evidence');
  assert.ok(logs.includes(`[backup] recovery: no journalled member of ${RECOVERY_TS}-daily; leaving its partial set untouched`),
    `the skip is logged; saw ${JSON.stringify(logs)}`);
  assert.ok(fs.existsSync(path.join(dir, `task-manager-${RECOVERY_TS}-daily.db.gz`)), 'the file is untouched');
});

test('boot recovery: a throwing discardSet is logged and never breaks the tick', async (t) => {
  const { dir, ledger } = await recoveryLedger(t, 'recover-throw');
  fs.writeFileSync(path.join(dir, `core-${RECOVERY_TS}-daily.db`), 'yy');
  fs.writeFileSync(path.join(dir, `core-${RECOVERY_TS}-daily.db-journal`), 'z');

  const { sched, logs } = recoveryScheduler({ ledger, dir, discardSet: () => { throw new Error('disk on fire'); } });

  await sched.tick(); // must not reject

  assert.ok(logs.some((l) => l === `[backup] recovery: could not discard incomplete set ${RECOVERY_TS}-daily: disk on fire`),
    `the failure is logged; saw ${JSON.stringify(logs)}`);
});

// ---------------------------------------------------------------------------------------------
// The daily-backup OVERDUE verdict: "a day with no successful core backup must
// raise a visible alert". The policy is pure (lib/backup-overdue.js): a row counts only when it is
// COMPLETE and carries a `core` member, and "never backed up" reads as OVERDUE, never as fine. The
// banner wording lives beside it so the banner and the services-status `backup` block cannot drift.
// ---------------------------------------------------------------------------------------------

const OVERDUE_NOW = Date.parse('2026-12-02T12:00:00.000Z');

function setRow(createdAtMs, { complete = true, core = true } = {}) {
  return {
    name: `task-manager-${new Date(createdAtMs).toISOString()}-daily.db.gz`,
    createdAt: new Date(createdAtMs).toISOString(),
    complete,
    domainFiles: core ? [{ domain: CORE_DOMAIN, name: 'core-x.db.gz' }] : [],
  };
}

test('with no core set at all the verdict is OVERDUE and names no last backup', () => {
  const health = computeCoreBackupHealth({ backups: [], now: OVERDUE_NOW });
  assert.equal(DEFAULT_OVERDUE_MS, 26 * 60 * 60 * 1000, 'the brief\'s 26 h threshold is the default');
  assert.equal(health.threshold_ms, DEFAULT_OVERDUE_MS);
  assert.equal(health.core_backup_overdue, true, 'never backed up must not read as fine');
  assert.equal(health.last_core_backup_at, null);
  assert.equal(health.last_core_backup_name, null);
  assert.equal(health.age_ms, null);
});

test('the verdict clears for a fresh complete core set and fires once it ages past 26 h', () => {
  const fresh = computeCoreBackupHealth({ backups: [setRow(OVERDUE_NOW - 3_600_000)], now: OVERDUE_NOW });
  assert.equal(fresh.core_backup_overdue, false, 'a 1 h old complete core set is not overdue');
  assert.equal(fresh.last_core_backup_at, new Date(OVERDUE_NOW - 3_600_000).toISOString());
  assert.equal(fresh.age_ms, 3_600_000);

  // The condition is "MORE than 26 h": exactly at the threshold does not fire; one ms past does.
  const at = computeCoreBackupHealth({ backups: [setRow(OVERDUE_NOW - DEFAULT_OVERDUE_MS)], now: OVERDUE_NOW });
  assert.equal(at.core_backup_overdue, false, 'the boundary itself is not overdue');
  const past = computeCoreBackupHealth({ backups: [setRow(OVERDUE_NOW - DEFAULT_OVERDUE_MS - 1)], now: OVERDUE_NOW });
  assert.equal(past.core_backup_overdue, true, 'one millisecond past 26 h fires');
});

test('only a COMPLETE set with a core member counts — a core-less or incomplete set leaves it overdue', () => {
  const freshMs = OVERDUE_NOW - 60_000;
  const coreless = computeCoreBackupHealth({ backups: [setRow(freshMs, { core: false })], now: OVERDUE_NOW });
  assert.equal(coreless.core_backup_overdue, true, 'a set without a core member proves nothing');
  assert.equal(coreless.last_core_backup_at, null);

  const incomplete = computeCoreBackupHealth({ backups: [setRow(freshMs, { complete: false })], now: OVERDUE_NOW });
  assert.equal(incomplete.core_backup_overdue, true, 'an incomplete set is not a verified core member');

  // The NEWEST complete core set decides the age — a newer incomplete one neither helps nor hurts.
  const mixed = computeCoreBackupHealth({
    backups: [
      setRow(OVERDUE_NOW - 60_000),
      setRow(OVERDUE_NOW - 30 * 3_600_000, { complete: false }),
      setRow(OVERDUE_NOW - 90 * 3_600_000),
    ],
    now: OVERDUE_NOW,
  });
  assert.equal(mixed.core_backup_overdue, false);
  assert.equal(mixed.age_ms, 60_000);

  // A set whose mtime cannot be read is not evidence of a recent backup (never "fine by silence").
  const undated = computeCoreBackupHealth({
    backups: [{ name: 'x', complete: true, createdAt: 'not-a-date', domainFiles: [{ domain: CORE_DOMAIN }] }],
    now: OVERDUE_NOW,
  });
  assert.equal(undated.core_backup_overdue, true);
  assert.equal(undated.last_core_backup_at, null);

  // A small explicit threshold forces it — the dev-instance seam (CTM_BACKUP_OVERDUE_MS).
  const forced = computeCoreBackupHealth({ backups: [setRow(OVERDUE_NOW - 3_600_000)], now: OVERDUE_NOW, thresholdMs: 60_000 });
  assert.equal(forced.core_backup_overdue, true);
  assert.equal(forced.threshold_ms, 60_000);
});

test('newestCoreBackup ignores rows that are not complete or carry no core member', () => {
  assert.equal(newestCoreBackup([]), null);
  assert.equal(newestCoreBackup(null), null);
  assert.equal(newestCoreBackup([{ complete: false, createdAt: '2026-12-02T00:00:00.000Z', domainFiles: [{ domain: CORE_DOMAIN }] }]), null);
  assert.equal(newestCoreBackup([{ complete: true, createdAt: '2026-12-02T00:00:00.000Z', domainFiles: [{ domain: 'telemetry' }] }]), null);
  const picked = newestCoreBackup([
    { name: 'old', complete: true, createdAt: '2026-12-01T00:00:00.000Z', domainFiles: [{ domain: CORE_DOMAIN }] },
    { name: 'new', complete: true, createdAt: '2026-12-02T00:00:00.000Z', domainFiles: [{ domain: CORE_DOMAIN }] },
    { name: 'newer-but-coreless', complete: true, createdAt: '2026-12-03T00:00:00.000Z', domainFiles: [{ domain: 'telemetry' }] },
  ]);
  assert.deepEqual(picked, { name: 'new', atMs: Date.parse('2026-12-02T00:00:00.000Z') });
});

test('the banner sentence names the age, and degrades to the no-timestamp form', () => {
  assert.equal(coreBackupOverdueBannerText(30 * 60 * 60 * 1000), 'No complete core backup for 30h — the daily backup is not landing');
  assert.equal(coreBackupOverdueBannerText(3_600_000), 'No complete core backup for 1h — the daily backup is not landing');
  // A SUB-HOUR age reads in MINUTES. The 26 h default can never reach this branch, but
  // CTM_BACKUP_OVERDUE_MS can — a dev run forced 60 s and printed "for 0h". 45 s must not read "0m".
  assert.equal(coreBackupOverdueBannerText(29 * 60 * 1000),
    'No complete core backup for 29m — the daily backup is not landing');
  assert.equal(coreBackupOverdueBannerText(45_000),
    'No complete core backup for 1m — the daily backup is not landing', '45 s must never read as 0m');
  // The "no core backup at all" case (age_ms === null) must never read as "for 0h" — `Number(null)` is
  // 0, which `Number.isFinite` accepts, so the guard has to test the INPUT, not the coercion.
  for (const missing of [null, undefined, NaN, 'not-a-number']) {
    assert.equal(coreBackupOverdueBannerText(missing),
      'No complete core backup has been written — the daily backup is not landing',
      `ageMs=${String(missing)}`);
  }
});

test('the provider lists once per TTL, collapses concurrent calls, and survives a listing failure', async () => {
  let clock = OVERDUE_NOW;
  let listings = 0;
  const backups = [setRow(OVERDUE_NOW - 60_000)];
  const provider = createCoreBackupHealthProvider({
    listBackupsAsync: async () => { listings += 1; return backups; },
    ttlMs: 60_000,
    now: () => clock,
    report: () => {},
  });

  const [a, b] = await Promise.all([provider.get(), provider.get()]);
  assert.equal(listings, 1, 'concurrent callers share one listing (single-flight)');
  assert.equal(a.core_backup_overdue, false);
  assert.equal(b.core_backup_overdue, false);
  await provider.get();
  assert.equal(listings, 1, 'a second call inside the TTL is served from the cache');

  clock += 60_001;
  await provider.get();
  assert.equal(listings, 2, 'the TTL expiry re-lists');

  const seen = [];
  const failing = createCoreBackupHealthProvider({
    listBackupsAsync: async () => { throw new Error('ENOENT backup dir'); },
    ttlMs: 0,
    now: () => clock,
    report: (e) => seen.push(e.message),
  });
  assert.equal(await failing.get(), null, 'no cached value -> null, never a throw into the poll');
  assert.deepEqual(seen, ['ENOENT backup dir']);
});
