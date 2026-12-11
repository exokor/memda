'use strict';

// Daily-backup skip/retry contract.
//
// WHY: a precondition-skipped daily run returned from `finishLedger` BEFORE `settleAttempt`, so its
// ledger row stayed `running`. The next hourly tick re-armed, and the next boot's `recoverAttempts`
// stamped BOTH rows `killed` — two rows, `maxStartsPerDay` = 2 spent, day closed with no retry. On the
// box, the disk dipped below the floor; every run skipped, and the day "closed" without ever copying.
//
// A skip SETTLES the row `{ status:'skipped', endedAt, reason, freeBytes, threshold }`, no measurement.
// The starts cap counts only HEAVY daily rows — status !== 'skipped' AND ts != null (a row with no
//     `ts` never reached VACUUM INTO: the worker announces `{type:'set'}` just before the copy, and the
//     space-floor skip returns BEFORE that announcement — db/parts/16-create-backup.js:1252/1262).
// A `skipped` last row retries from the next NON-boot tick, with no added delay.
// Heavy killed/abandoned/timeout semantics are unchanged; a timeout still closes the day.
//
// UNIT tier: the client lib is loaded directly with a fake WorkerClass (the same scaffolding
// tests/online-backup-in-flight-info.test.js uses); the scheduler gets an injected clock and a real
// temp ledger. No server boot, no ports, no ~/.memda.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOnlineBackupRunner } = require('../lib/online-backup-worker-client');
const { createDailyBackupLedger, utcDayOf } = require('../lib/daily-backup-ledger');
const { createDailyBackupScheduler, DEFAULT_MAX_STARTS_PER_DAY } = require('../lib/daily-backup-scheduler');

// A fresh ledger in its own temp dir (never ~/.memda/data), removed when the test ends.
function tempLedger(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-skip-retry-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = [];
  const ledger = createDailyBackupLedger({ getPath: () => path.join(dir, 'daily-backup-ledger.json'), log: (m) => log.push(m) });
  return { dir, ledger, log };
}

// A hand-advanced clock so "boot tick" vs "hourly tick" and a UTC-day rollover are explicit.
function makeClock(startIso) {
  let ms = new Date(startIso).getTime();
  return { now: () => new Date(ms), set: (iso) => { ms = new Date(iso).getTime(); }, advance: (mins) => { ms += mins * 60_000; } };
}

// ---------------------------------------------------------------------------------------------
// The worker client settles a skipped result (and writes no measurement)
// ---------------------------------------------------------------------------------------------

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

test('a skipped result settles the row `skipped` (reason/freeBytes/threshold) and records no measurement', async (t) => {
  const { ledger } = tempLedger(t, 'skip-settle');
  const lines = [];
  const store = {};
  const runner = createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    WorkerClass: fakeWorkerClass(store),
    workerPath: '/tmp/ctm-fake-backup-worker.js',
    timeoutMs: 60_000,
    ledger,
    log: (...a) => lines.push(a.join(' ')),
    getSourceSetBytes: () => 0,
  });

  const pending = runner({ kind: 'create-backup', label: 'daily', attempt: { n: 1, max: 2 } });
  // The space-floor skip returns from the worker BEFORE it announces a set, so no {type:'set'} arrives.
  store.worker.emit('message', {
    ok: true,
    result: { skipped: true, reason: 'insufficient_space', freeBytes: 5_500_000_000, threshold: 9_400_000_000 },
  });
  await pending;

  const state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts.length, 1);
  const row = state.attempts[0];
  assert.equal(row.status, 'skipped', 'the row is settled, never left `running`');
  assert.equal(row.reason, 'insufficient_space');
  assert.equal(row.freeBytes, 5_500_000_000);
  assert.equal(row.threshold, 9_400_000_000);
  assert.equal(row.ts, null, 'a skip never announced a set');
  assert.equal(typeof row.endedAt, 'number');
  assert.equal(state.measured, null, 'a skip writes no measurement — there was no copy to measure');
  assert.ok(
    lines.includes('[backup] skipped daily reason=insufficient_space free=5500000000 need=9400000000'),
    `the skip line names the reason and the free-space numbers; saw ${JSON.stringify(lines)}`,
  );
  assert.ok(!lines.some((l) => l.startsWith('[backup] finish')), 'no misleading "finish … rate_mb_s" line for a skip');
});

test('the durable row normalizes freeBytes/threshold to numbers, and to null when absent or nonsense', async (t) => {
  const { dir, ledger } = tempLedger(t, 'skip-normalize');
  const startedAt = Date.now();
  await ledger.startAttempt({ label: 'daily', pid: process.pid, startedAt, status: 'running' });
  await ledger.settleAttempt(startedAt, { status: 'skipped', endedAt: startedAt + 1, reason: 'insufficient_space', freeBytes: '12', threshold: 'not-a-number' });
  let state = await ledger.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'skipped');
  assert.equal(state.attempts[0].freeBytes, 12, 'a numeric string is kept as a number');
  assert.equal(state.attempts[0].threshold, null, 'a non-finite value is null');

  // A hand-written blob with a bogus status falls back to `running`; a real `skipped` round-trips.
  fs.writeFileSync(path.join(dir, 'daily-backup-ledger.json'), JSON.stringify({
    schema: 1, day: utcDayOf(Date.now()),
    attempts: [{ label: 'daily', status: 'nonsense', startedAt }], measured: null,
  }));
  const fresh = createDailyBackupLedger({ getPath: () => path.join(dir, 'daily-backup-ledger.json'), log: () => {} });
  state = await fresh.read(utcDayOf(Date.now()));
  assert.equal(state.attempts[0].status, 'running', 'an unknown status is not trusted');
  assert.equal(state.attempts[0].freeBytes, null);
});

// ---------------------------------------------------------------------------------------------
// A skip never closes the day; the third non-boot tick starts the run
// ---------------------------------------------------------------------------------------------

// A scheduler whose runner writes the SAME durable row the production runner writes. `outcomes` is
// consumed one entry per start; a `skipped` outcome writes a row with ts:null (as production does).
function makeScheduler({ clock, ledger, dir, outcomes, kinds = ['task-manager', 'core'] }) {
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
    runBackup: async () => {
      const startedAt = clock.now().getTime();
      const outcome = outcomes[starts.length] || 'complete';
      starts.push(outcome);
      const announced = outcome !== 'skipped';
      await ledger.startAttempt({
        ts: announced ? `T${starts.length}` : null,
        tag: announced ? '-daily' : null,
        label: 'daily', pid: process.pid, startedAt, deadlineAt: startedAt + 60_000, budgetMs: 60_000,
        sourceSetBytes: 0, status: 'running',
      });
      await ledger.settleAttempt(startedAt, {
        status: outcome, endedAt: startedAt + 1000,
        ...(outcome === 'skipped' ? { reason: 'insufficient_space', freeBytes: 1_000_000_000, threshold: 2_000_000_000 } : {}),
      });
      return outcome === 'skipped' ? { skipped: true, reason: 'insufficient_space' } : { ok: true };
    },
  });
  return { sched, starts, logs };
}

test('two skips then space returns — the third non-boot tick starts a run and the day is not closed', async (t) => {
  const { dir, ledger } = tempLedger(t, 'skip-retry');
  const clock = makeClock('2026-12-05T05:00:00.000Z');
  const { sched, starts, logs } = makeScheduler({ clock, ledger, dir, outcomes: ['skipped', 'skipped', 'complete'] });

  await sched.tick(); // boot tick, empty ledger -> due
  assert.equal(starts.length, 1);
  clock.advance(60);
  await sched.tick(); // non-boot after a skip -> skip_retry
  assert.equal(starts.length, 2);
  clock.advance(60);
  await sched.tick(); // non-boot after a skip -> skip_retry
  assert.equal(starts.length, 3, 'a skip never consumes the starts cap, so the day keeps retrying');

  assert.ok(!logs.some((l) => l.includes('day closed')), `a skip must never close the day; saw ${JSON.stringify(logs)}`);

  // Confirm the state really is two skips + one complete, and the skips are unannounced (not heavy).
  const state = await ledger.read(utcDayOf(clock.now()));
  assert.equal(state.attempts.length, 3);
  assert.deepEqual(state.attempts.map((a) => a.status), ['skipped', 'skipped', 'complete']);
  assert.equal(state.attempts.filter((a) => a.ts == null).length, 2, 'the two skips never announced a set');
});

test('a skipped last row never starts on the BOOT tick — only on a later non-boot tick', async (t) => {
  const { dir, ledger } = tempLedger(t, 'skip-boot');
  const clock = makeClock('2026-12-05T05:00:00.000Z');
  const startedAt = clock.now().getTime();
  await ledger.startAttempt({ ts: null, tag: null, label: 'daily', pid: process.pid, startedAt, status: 'running' });
  await ledger.settleAttempt(startedAt, { status: 'skipped', endedAt: startedAt + 1000, reason: 'insufficient_space', freeBytes: 1e9, threshold: 2e9 });

  const { sched, starts } = makeScheduler({ clock, ledger, dir, outcomes: ['complete'] });
  await sched.tick(); // boot tick
  assert.equal(starts.length, 0, 'the boot tick must not turn a skip into a fresh run');
  clock.advance(60);
  await sched.tick(); // non-boot
  assert.equal(starts.length, 1, 'the next hourly tick retries the skip');
});

// ---------------------------------------------------------------------------------------------
// The exact box case: two UNANNOUNCED killed rows do not spend the cap
// ---------------------------------------------------------------------------------------------

test('two `killed` rows with ts:null (another pid) do not spend the cap — the boot tick waits, a later hourly tick starts', async (t) => {
  const { dir, ledger } = tempLedger(t, 'box-b');
  const clock = makeClock('2026-12-05T08:00:00.000Z');
  const day = utcDayOf(clock.now());
  const otherPid = process.pid + 1; // the previous process
  // Two unannounced killed rows, exactly as the incident left them: no `ts`, so no copy ever began.
  for (const hour of ['02:00:00', '03:00:00']) {
    const startedAt = new Date(`2026-12-05T${hour}.000Z`).getTime();
    await ledger.startAttempt({ ts: null, tag: null, label: 'daily', pid: otherPid, startedAt, deadlineAt: startedAt + 60_000, budgetMs: 60_000, sourceSetBytes: 0, status: 'running' });
    await ledger.settleAttempt(startedAt, { status: 'killed', endedAt: startedAt + 5 * 60_000, reason: 'killed mid-run' });
  }
  assert.equal((await ledger.read(day)).attempts.filter((a) => a.status === 'killed').length, 2);

  const { sched, starts, logs } = makeScheduler({ clock, ledger, dir, outcomes: ['complete'] });
  await sched.tick(); // boot tick: the killed rule never fires here
  assert.equal(starts.length, 0, 'the boot tick never re-arms a killed run');
  assert.ok(logs.some((l) => l.includes('next try from an hourly tick (not the boot tick)')), JSON.stringify(logs));

  clock.advance(60); // > 60 min after the last row's endedAt
  await sched.tick(); // non-boot
  assert.equal(starts.length, 1, 'one retry starts from the hourly tick');
  assert.equal(starts[0], 'complete');
  // The cap was NOT spent by the two unannounced rows, so this is still the day's FIRST heavy attempt.
  const state = await ledger.read(day);
  assert.equal(state.attempts.filter((a) => a.ts != null).length, 1, 'one heavy attempt so far');
});

// ---------------------------------------------------------------------------------------------
// Heavy rows are unchanged: two heavy killed rows, and a timeout, each still close the day
// ---------------------------------------------------------------------------------------------

test('two HEAVY killed rows (with ts) still close the day', async (t) => {
  const { dir, ledger } = tempLedger(t, 'heavy-killed');
  const clock = makeClock('2026-12-05T08:00:00.000Z');
  for (const hour of ['02:00:00', '03:00:00']) {
    const startedAt = new Date(`2026-12-05T${hour}.000Z`).getTime();
    await ledger.startAttempt({ ts: `2026-12-05T${hour.replace(/:/g, '-')}`, tag: '-daily', label: 'daily', pid: process.pid, startedAt, status: 'running' });
    await ledger.settleAttempt(startedAt, { status: 'killed', endedAt: startedAt + 5 * 60_000, reason: 'killed mid-run' });
  }

  const { sched, starts, logs } = makeScheduler({ clock, ledger, dir, outcomes: ['complete'] });
  await sched.tick();
  assert.equal(starts.length, 0, 'two heavy starts spend maxStartsPerDay; nothing more starts that day');
  assert.equal(DEFAULT_MAX_STARTS_PER_DAY, 2);
  assert.ok(logs.some((l) => l.includes('day closed after killed (2 attempts)')), JSON.stringify(logs));
});

test('a heavy timeout still closes the day', async (t) => {
  const { dir, ledger } = tempLedger(t, 'heavy-timeout');
  const clock = makeClock('2026-12-05T08:00:00.000Z');
  const { sched, starts, logs } = makeScheduler({ clock, ledger, dir, outcomes: ['timeout'] });

  await sched.tick();
  assert.equal(starts.length, 1);
  clock.advance(60);
  await sched.tick();
  assert.equal(starts.length, 1, 'a timeout closes the day');
  assert.ok(logs.some((l) => l.includes('day closed after timeout (1 attempts)')), JSON.stringify(logs));
});

// =============================================================================================
// Restart starvation, block-scoped so its
// helpers do not collide with the ones above. Kept in this file so the tests/ file ceiling holds.
// =============================================================================================
{

// Restart starvation: a skip retries from the next non-boot tick.
//
// WHY: `startDailyBackup()` ran one boot tick and then a `setInterval` of 60 min that restarts from
// zero on every boot. The scheduler never starts a killed/abandoned/skipped retry from the boot tick,
// so a process restarted more often than once an hour never reached a non-boot tick and the retry
// never ran (a fixed build may live only minutes before the next restart). The wall-clock driver
// arms ONE timer at the ledger's own due time; the first non-boot tick is a 10-min settle tick, so a
// crash loop still never turns a restart into a fresh heavy run.
//
// UNIT tier: the scheduler + driver are loaded directly with a temp ledger, a hand-moved clock and
// fake timers. No server boot, no ports, no ~/.memda.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createDailyBackupScheduler,
  createDailyBackupDriver,
  computeNextDueAt,
  DEFAULT_BOOT_SETTLE_MS,
  DEFAULT_KILLED_RETRY_DELAY_MS,
  DEFAULT_MAX_STARTS_PER_DAY,
} = require('../lib/daily-backup-scheduler');
const { createDailyBackupLedger } = require('../lib/daily-backup-ledger');

// A fresh ledger in its own temp dir (never ~/.memda/data), removed when the test ends.
function tempLedger(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-restart-starve-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    ledger: createDailyBackupLedger({ getPath: () => path.join(dir, 'daily-backup-ledger.json'), log: () => {} }),
  };
}

const H = (iso) => Date.parse(iso);

// A hand-moved clock plus an injected timer queue: the driver's `now`, `setTimeout` and `clearTimeout`
// all read/drive this one object, so a "boot" is a clock position and an "uptime" is a target time.
function makeHarness(startIso) {
  let ms = H(startIso);
  const timers = new Set();
  return {
    now: () => new Date(ms),
    nowMs: () => ms,
    set: (iso) => { ms = H(iso); },
    advance: (mins) => { ms += mins * 60_000; },
    setTimeout: (fn, delay) => { const h = { fn, at: ms + Math.max(0, Number(delay) || 0), cleared: false }; timers.add(h); return h; },
    clearTimeout: (h) => { if (h) { h.cleared = true; timers.delete(h); } },
    pending: () => [...timers].filter((h) => !h.cleared),
    // Fire every timer due at or before `targetMs`, in due order, awaiting each async tick. Used to
    // play a process's uptime forward; timers armed past the target never fire (the process "died").
    async runTimersUntil(targetMs) {
      for (;;) {
        const due = this.pending().filter((h) => h.at <= targetMs).sort((a, b) => a.at - b.at);
        if (!due.length) break;
        const h = due[0];
        timers.delete(h);
        h.cleared = true;
        if (h.at > ms) ms = h.at;
        await h.fn();
      }
      if (targetMs > ms) ms = targetMs;
    },
  };
}

// A scheduler whose runner only COUNTS starts (it writes no ledger row, so the scenario's outcome is
// exactly "did runBackup get called").
function makeScheduler({ clock, ledger, dir, kinds = ['task-manager', 'core'] }) {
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
      starts.push({ at: clock.nowMs(), attempt: meta && meta.attempt });
      return { ok: true };
    },
  });
  return { sched, starts, logs };
}

function makeDriver(clock, tick) {
  return createDailyBackupDriver({
    tick,
    now: () => clock.now(),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    log: () => {},
  });
}

// The box ledger rows: two `killed`, `ts:null`, `label:'daily'` attempts, both ended at 01:45:03.820Z.
// `pid` is another process's, so boot recovery leaves an already-`killed` row alone.
async function seedKilledRows(ledger, endedAtIso) {
  const endedAt = H(endedAtIso);
  const rows = [H('2026-12-06T01:40:00.000Z'), H('2026-12-06T01:44:00.000Z')];
  for (const startedAt of rows) {
    await ledger.startAttempt({ ts: null, tag: null, label: 'daily', pid: process.pid + 7, startedAt, status: 'running' });
    await ledger.settleAttempt(startedAt, { status: 'killed', endedAt, reason: 'killed mid-run' });
  }
}

// The box boot sequence: five 2-min builds, then one that lives 21 min.
const BOX_B_BOOTS = [
  ['2026-12-06T08:48:00.000Z', 2],
  ['2026-12-06T08:50:00.000Z', 2],
  ['2026-12-06T08:52:00.000Z', 2],
  ['2026-12-06T08:54:00.000Z', 2],
  ['2026-12-06T08:56:00.000Z', 2],
  ['2026-12-06T09:23:47.000Z', 21],
];

// ---------------------------------------------------------------------------------------------
// computeNextDueAt: one assertion per rule row
// ---------------------------------------------------------------------------------------------

test('computeNextDueAt covers every rule case', () => {
  const nowMs = H('2026-12-06T08:00:00.000Z');
  const row = (status, extra = {}) => ({ label: 'daily', status, ts: 'T', endedAt: nowMs - 30 * 60_000, ...extra });
  const state = (...attempts) => ({ schema: 1, day: '2026-12-06', attempts, measured: null });
  const midnight = H('2026-12-07T00:00:00.000Z');

  // retry_wait after a killed row (30 min < 60 min delay): endedAt + killedRetryDelayMs.
  assert.equal(
    computeNextDueAt(state(row('killed', { ts: null })), { isBoot: false, nowMs }),
    nowMs - 30 * 60_000 + DEFAULT_KILLED_RETRY_DELAY_MS,
  );
  // The boot tick never starts a retry, but it still reports the same wall-clock due time.
  assert.equal(
    computeNextDueAt(state(row('killed', { ts: null })), { isBoot: true, nowMs }),
    nowMs - 30 * 60_000 + DEFAULT_KILLED_RETRY_DELAY_MS,
  );
  // abandoned behaves exactly like killed.
  assert.equal(
    computeNextDueAt(state(row('abandoned', { ts: null })), { isBoot: true, nowMs }),
    nowMs - 30 * 60_000 + DEFAULT_KILLED_RETRY_DELAY_MS,
  );
  // Past the delay the NEXT tick starts the retry, so there is no future due time to arm.
  assert.equal(
    computeNextDueAt(state(row('killed', { ts: null })), { isBoot: false, nowMs: nowMs + 60 * 60_000 }),
    null,
  );
  // retry_wait after a skipped row on the boot tick: `now` (the driver's settle bound applies).
  assert.equal(computeNextDueAt(state(row('skipped', { ts: null })), { isBoot: true, nowMs }), nowMs);
  // A non-boot tick after a skip starts it, so no scheduled due time.
  assert.equal(computeNextDueAt(state(row('skipped', { ts: null })), { isBoot: false, nowMs }), null);
  // A timeout closes the day -> the next UTC midnight.
  assert.equal(computeNextDueAt(state(row('timeout')), { isBoot: false, nowMs }), midnight);
  // Two HEAVY rows spend the starts cap -> the next UTC midnight.
  assert.equal(
    computeNextDueAt(state(row('killed'), row('killed')), { isBoot: false, nowMs }),
    midnight,
  );
  // Today already has a complete set -> the next UTC midnight.
  assert.equal(computeNextDueAt(state(), { isBoot: false, nowMs, todayComplete: true }), midnight);
  // A run is in flight -> null (the next tick comes after maxIntervalMs).
  assert.equal(computeNextDueAt(state(), { isBoot: false, nowMs, inFlight: true }), null);
  // No DB -> null.
  assert.equal(computeNextDueAt(state(), { isBoot: false, nowMs, hasDb: false }), null);
  // Nothing wrong -> the tick itself starts the run, so no due time.
  assert.equal(computeNextDueAt(state(), { isBoot: false, nowMs }), null);
  assert.equal(computeNextDueAt(null, { isBoot: false, nowMs }), null);
  assert.equal(DEFAULT_MAX_STARTS_PER_DAY, 2);
});

test('computeNextDueAt honours a custom killedRetryDelayMs / maxStartsPerDay', () => {
  const nowMs = H('2026-12-06T08:00:00.000Z');
  const killed = { schema: 1, day: '2026-12-06', attempts: [{ label: 'daily', status: 'killed', ts: null, endedAt: nowMs - 1000 }], measured: null };
  assert.equal(
    computeNextDueAt(killed, { isBoot: false, nowMs }, { killedRetryDelayMs: 5_000, maxStartsPerDay: 2 }),
    nowMs - 1000 + 5_000,
  );
  const twoKilled = { schema: 1, day: '2026-12-06', attempts: [{ label: 'daily', status: 'killed', ts: 'A', endedAt: nowMs }, { label: 'daily', status: 'killed', ts: 'B', endedAt: nowMs }], measured: null };
  assert.equal(
    computeNextDueAt(twoKilled, { isBoot: false, nowMs }, { maxStartsPerDay: 3 }),
    nowMs + DEFAULT_KILLED_RETRY_DELAY_MS,
    'a cap of 3 leaves one start; the killed retry waits its 60 min',
  );
  assert.equal(
    computeNextDueAt(twoKilled, { isBoot: false, nowMs }, { maxStartsPerDay: 2 }),
    H('2026-12-07T00:00:00.000Z'),
    'the default cap of 2 closes the day',
  );
});

// ---------------------------------------------------------------------------------------------
// tick() resolves { nextDueAt, started }
// ---------------------------------------------------------------------------------------------

test('tick() resolves { nextDueAt, started } — a boot tick waits, a later non-boot tick starts', async (t) => {
  const { dir, ledger } = tempLedger(t, 'tick-shape');
  const clock = makeHarness('2026-12-06T08:00:00.000Z');
  const { sched, starts } = makeScheduler({ clock, ledger, dir });
  await seedKilledRows(ledger, '2026-12-06T07:45:00.000Z');

  const boot = await sched.tick();
  assert.deepEqual(boot, { nextDueAt: H('2026-12-06T08:45:00.000Z'), started: false }, 'boot tick: retry_wait, due at endedAt+60 min');
  assert.equal(starts.length, 0);

  // A second tick at the same clock position is non-boot, but still inside the 60-min wait: no run.
  const waiting = await sched.tick();
  assert.deepEqual(waiting, { nextDueAt: H('2026-12-06T08:45:00.000Z'), started: false });
  assert.equal(starts.length, 0);

  // Advance the clock past the 60-min delay and tick again (non-boot): the retry starts.
  clock.set('2026-12-06T08:50:00.000Z');
  const out = await sched.tick();
  assert.equal(out.started, true);
  assert.equal(out.nextDueAt, null, 'the run itself settles; the driver re-arms one interval later');
  assert.equal(starts.length, 1);
});

// ---------------------------------------------------------------------------------------------
// Box replay — the regression this change exists for
// ---------------------------------------------------------------------------------------------

test('box-replay: the box restart loop starts exactly one run, at the 09:23:47 boot + 10-min settle tick', async (t) => {
  const { dir, ledger } = tempLedger(t, 'box-b');
  await seedKilledRows(ledger, '2026-12-06T01:45:03.820Z');

  const startTimes = [];
  for (const [bootIso, uptimeMin] of BOX_B_BOOTS) {
    const clock = makeHarness(bootIso);
    const { sched, starts } = makeScheduler({ clock, ledger, dir });
    const driver = makeDriver(clock, () => sched.tick());
    await driver.start(); // the boot tick runs immediately and must not start a retry
    assert.equal(starts.length, 0, `boot ${bootIso}: the boot tick never starts a retry`);
    await clock.runTimersUntil(H(bootIso) + uptimeMin * 60_000);
    driver.stop();
    for (const s of starts) startTimes.push(new Date(s.at).toISOString());
  }

  assert.deepEqual(startTimes, ['2026-12-06T09:33:47.000Z'], 'exactly one run, at the settle tick');
  assert.equal(DEFAULT_BOOT_SETTLE_MS, 10 * 60 * 1000);
});

// The SAME sequence under the OLD timing (one boot tick, then a 60-min interval restarted at zero on
// every boot): the retry is starved. This documents the defect the driver fixes.
test('box-replay-base: the old boot-tick + hourly-interval timing starts zero runs for the same box sequence', async (t) => {
  const { dir, ledger } = tempLedger(t, 'box-b-base');
  await seedKilledRows(ledger, '2026-12-06T01:45:03.820Z');

  let total = 0;
  for (const [bootIso, uptimeMin] of BOX_B_BOOTS) {
    const clock = makeHarness(bootIso);
    const { sched, starts } = makeScheduler({ clock, ledger, dir });
    // The old startDailyBackup(): the boot tick, then setInterval(60 min) measured from boot.
    const handle = clock.setTimeout(() => sched.tick(), 60 * 60 * 1000);
    await sched.tick();
    await clock.runTimersUntil(H(bootIso) + uptimeMin * 60_000);
    clock.clearTimeout(handle);
    total += starts.length;
  }
  assert.equal(total, 0, 'no build lived 60 min, so the old hourly tick never fired: the retry was starved');
});

// ---------------------------------------------------------------------------------------------
// A 2-min crash loop for 3 h starts zero runs
// ---------------------------------------------------------------------------------------------

test('a 2-min crash loop for 3 h starts zero runs', async (t) => {
  const { dir, ledger } = tempLedger(t, 'crashloop');
  await seedKilledRows(ledger, '2026-12-06T01:45:03.820Z');

  let total = 0;
  const t0 = H('2026-12-06T08:00:00.000Z');
  for (let i = 0; i < 90; i++) { // 90 boots x 2 min = 3 h
    const bootMs = t0 + i * 120_000;
    const clock = makeHarness(new Date(bootMs).toISOString());
    const { sched, starts } = makeScheduler({ clock, ledger, dir });
    const driver = makeDriver(clock, () => sched.tick());
    await driver.start();
    await clock.runTimersUntil(bootMs + 120_000);
    driver.stop();
    total += starts.length;
  }
  assert.equal(total, 0, 'a build that dies before the 10-min settle tick never starts the retry');
});

// ---------------------------------------------------------------------------------------------
// A closed day re-arms to the next UTC midnight, clamped to 60 min, and starts it after 00:00Z
// ---------------------------------------------------------------------------------------------

test('a closed day re-arms hourly (clamped) and starts the new day at the first tick after midnight', async (t) => {
  const { dir, ledger } = tempLedger(t, 'midnight');
  const startedAt = H('2026-12-06T21:00:00.000Z');
  await ledger.startAttempt({ ts: 'T1', tag: '-daily', label: 'daily', pid: process.pid + 7, startedAt, status: 'running' });
  await ledger.settleAttempt(startedAt, { status: 'timeout', endedAt: startedAt + 60_000, reason: 'timeout' });

  const clock = makeHarness('2026-12-06T22:31:00.000Z');
  const { sched, starts } = makeScheduler({ clock, ledger, dir });
  const driver = makeDriver(clock, () => sched.tick());
  await driver.start();
  // Midnight is 89 min away; the clamp caps the first arm at 60 min.
  assert.equal(driver._armedAt(), H('2026-12-06T23:31:00.000Z'), 'the first re-arm is clamped to 60 min');
  await clock.runTimersUntil(H('2026-12-07T00:30:00.000Z'));
  driver.stop();

  assert.equal(starts.length, 1, 'the new day starts exactly one run');
  assert.equal(new Date(starts[0].at).toISOString(), '2026-12-07T00:00:00.000Z', 'at the first tick after 00:00Z');
});

// ---------------------------------------------------------------------------------------------
// The starts cap still binds
// ---------------------------------------------------------------------------------------------

test('two heavy killed rows close the day, so the settle tick starts no run', async (t) => {
  const { dir, ledger } = tempLedger(t, 'cap');
  const endedAt = H('2026-12-06T02:00:00.000Z');
  for (const startIso of ['2026-12-06T00:00:00.000Z', '2026-12-06T01:00:00.000Z']) {
    const startedAt = H(startIso);
    await ledger.startAttempt({ ts: startIso.replace(/[:.]/g, '-'), tag: '-daily', label: 'daily', pid: process.pid + 7, startedAt, status: 'running' });
    await ledger.settleAttempt(startedAt, { status: 'killed', endedAt, reason: 'killed mid-run' });
  }

  const clock = makeHarness('2026-12-06T08:00:00.000Z');
  const { sched, starts, logs } = makeScheduler({ clock, ledger, dir });
  const driver = makeDriver(clock, () => sched.tick());
  await driver.start();
  await clock.runTimersUntil(H('2026-12-06T10:00:00.000Z'));
  driver.stop();

  assert.equal(starts.length, 0, 'two heavy starts spend maxStartsPerDay');
  assert.ok(logs.some((l) => l.includes('day closed')), JSON.stringify(logs));
});

// ---------------------------------------------------------------------------------------------
// The driver: one timer, the settle bound, the clamp, and stop()
// ---------------------------------------------------------------------------------------------

test('the driver runs the boot tick immediately, arms ONE timer, and the first non-boot tick is boot+10 min', async () => {
  const clock = makeHarness('2026-12-06T08:00:00.000Z');
  let ticks = 0;
  const driver = createDailyBackupDriver({
    tick: async () => { ticks += 1; return { nextDueAt: null, started: false }; },
    now: () => clock.now(),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    log: () => {},
  });
  await driver.start();
  assert.equal(ticks, 1, 'the boot tick ran immediately');
  assert.equal(clock.pending().length, 1, 'exactly one timer armed');
  assert.equal(driver._armedAt(), H('2026-12-06T08:10:00.000Z'), 'the settle bound is boot + 10 min');

  await clock.runTimersUntil(H('2026-12-06T08:10:00.000Z'));
  assert.equal(ticks, 2, 'the settle tick fired');
  assert.equal(driver._armedAt(), H('2026-12-06T09:10:00.000Z'), 'nextDueAt null -> one maxInterval later');
  assert.equal(clock.pending().length, 1, 'still exactly one timer');

  driver.stop();
  assert.equal(clock.pending().length, 0, 'stop() clears the only timer');
  await clock.runTimersUntil(H('2026-12-06T12:00:00.000Z'));
  assert.equal(ticks, 2, 'no tick fires after stop()');
});

test('each later arm clamps nextDueAt into [now + 1 min, now + 60 min]', async () => {
  const clock = makeHarness('2026-12-06T08:00:00.000Z');
  const queue = [null, H('2026-12-06T08:10:01.000Z'), H('2026-12-07T09:00:00.000Z')];
  let i = 0;
  const driver = createDailyBackupDriver({
    tick: async () => ({ nextDueAt: queue[Math.min(i++, queue.length - 1)], started: false }),
    now: () => clock.now(),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    log: () => {},
  });
  await driver.start();
  assert.equal(driver._armedAt(), H('2026-12-06T08:10:00.000Z'));

  await clock.runTimersUntil(H('2026-12-06T08:10:00.000Z'));
  assert.equal(driver._armedAt(), H('2026-12-06T08:11:00.000Z'), 'a due time 1 s away is clamped UP to 1 min');

  await clock.runTimersUntil(H('2026-12-06T08:11:00.000Z'));
  assert.equal(driver._armedAt(), H('2026-12-06T09:11:00.000Z'), 'a due time a day away is clamped DOWN to 60 min');
  driver.stop();
});

test('a tick that throws still re-arms (the driver never dies)', async () => {
  const clock = makeHarness('2026-12-06T08:00:00.000Z');
  let calls = 0;
  const driver = createDailyBackupDriver({
    tick: async () => { calls += 1; throw new Error('boom'); },
    now: () => clock.now(),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    log: () => {},
  });
  await driver.start();
  assert.equal(calls, 1);
  assert.equal(clock.pending().length, 1, 're-armed after a throwing boot tick');

  await clock.runTimersUntil(H('2026-12-06T08:10:00.000Z'));
  assert.equal(calls, 2);
  assert.equal(clock.pending().length, 1, 'and again after a throwing settle tick');
  driver.stop();
});

// ---------------------------------------------------------------------------------------------
// Unlisted shapes: the failure paths of the calls this change added
// ---------------------------------------------------------------------------------------------

test('a tick that stops the driver leaves no timer armed (the stopped guard wins)', async () => {
  const clock = makeHarness('2026-12-06T08:00:00.000Z');
  let driver = null;
  let calls = 0;
  // The boot tick calls stop() on itself (a `closeDb()` racing the first tick): the driver must not
  // re-arm after the tick resolves, or a stopped driver would keep ticking forever.
  driver = createDailyBackupDriver({
    tick: async () => { calls += 1; driver.stop(); return { nextDueAt: null, started: false }; },
    now: () => clock.now(), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, log: () => {},
  });
  await driver.start();
  assert.equal(calls, 1);
  assert.equal(clock.pending().length, 0, 'stop() inside the tick cleared the armed timer');
  await clock.runTimersUntil(H('2026-12-06T12:00:00.000Z'));
  assert.equal(calls, 1, 'and nothing fires afterwards');
});

test('the armed timer is unref()’d so it never holds a process (or a test runner) open', async () => {
  const clock = makeHarness('2026-12-06T08:00:00.000Z');
  const unrefed = [];
  const rawSet = clock.setTimeout;
  const driver = createDailyBackupDriver({
    tick: async () => ({ nextDueAt: null, started: false }),
    now: () => clock.now(),
    // A handle with unref() recording the moment it was armed (a one-shot leak keeps a test alive).
    setTimeout: (fn, delay) => { const h = rawSet(fn, delay); h.unref = () => unrefed.push(h.at); return h; },
    clearTimeout: clock.clearTimeout,
    log: () => {},
  });
  await driver.start();
  assert.deepEqual(unrefed, [H('2026-12-06T08:10:00.000Z')], 'the settle timer was unref’d');
  driver.stop();
  assert.equal(clock.pending().length, 0);
});

test('computeNextDueAt never throws on a missing or non-finite nowMs', () => {
  const state = { schema: 1, day: '2026-12-06', attempts: [], measured: null };
  // No row is waiting, so the tick itself starts the run: no due time (and no throw).
  assert.equal(computeNextDueAt(state, { isBoot: false }), null);
  assert.equal(computeNextDueAt(state, { isBoot: false, nowMs: NaN }), null);
  // A closed day resolves the next UTC midnight from the fallback epoch — it never returns NaN.
  assert.equal(computeNextDueAt(state, { isBoot: false, nowMs: NaN, todayComplete: true }), H('1970-01-02T00:00:00.000Z'));
});
}
