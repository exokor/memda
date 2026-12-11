'use strict';
// Zombie detector + in-process self-heal ladder.
//
// Truthful budget accounting and per-job backoff for
// MEMDA_SQLITE_CONNECTION_BUDGET / MEMDA_RESOURCE_DEFERRED fixed the known
// phantom-connection cause and stopped a single rejected job from refiring at
// full interval forever. Neither one notices when EVERY db-heavy job is being
// rejected at the admission layer at once — a systemic capacity problem that
// used to run forever with MCP staying green (thousands of identical error
// lines, never surfaced). These tests cover:
//   1. the scheduler-wide (not per-job) systemic-rejection clock,
//   2. that a success clears it,
//   3. that jobs registered with adaptiveBackoff:false still count,
//   4. the two-rung heal ladder (recycle, then emit 'zombieUnrecoverable'),
//   5. that non-worker jobs (e.g. wal-checkpoint) never participate in
//      either direction — the two tracked codes can only ever originate from
//      the runtime-worker-pool dispatch path, so a non-worker job succeeding
//      on every tick must not be able to mask a real worker-pool zombie,
//   6. that dbHeavy:false opts a worker job out in both directions too,
//   7. RuntimeWorkerPoolManager#recycleDbCapacity()'s actual pool-lifecycle
//      effects (db-process retire, idle-vs-busy worker-thread retirement),
//   8. that the SQLite connection budget reflects the recycle.
//
// The scheduler uses Date.now() directly (no injectable clock). This is worked
// around with env thresholds — but MEMDA_ZOMBIE_HEAL_AFTER_MS is clamped to a 30s floor in
// production code (a deliberate safety rail so a misconfigured env var can't
// make the heal ladder trigger-happy), so a *sub-30s* env override wouldn't
// actually produce fast tests. Instead these tests backdate
// scheduler._zombie.firstSystemicRejectAt directly — the same "peek at
// internal state" technique already used throughout scheduler.test.js /
// scheduler-budget-backoff.test.js (e.g. reading job.state.consecutiveFailures)
// — which exercises the exact same comparison in _maybeHealZombie without a
// real 30+ second sleep.
//
// Detector participation gate: the two tracked codes
// (MEMDA_SQLITE_CONNECTION_BUDGET / MEMDA_RESOURCE_DEFERRED) can ONLY ever
// originate from a job that actually dispatches through the runtime worker
// pool (`job.descriptor.worker && this._workerPool` — see scheduler.js
// _runJob/_tickInner). So exercising the detector's failure path here
// requires jobs registered with `worker:true`, whose "run" logic lives on a
// fake worker-pool `request()` implementation (see makeFakeWorkerPool /
// registerWorkerJob below) rather than on `desc.run` directly — `desc.run`
// is only ever invoked for non-worker jobs or as a specific local-fallback
// path this suite doesn't exercise.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Scheduler } = require('../lib/scheduler');
const { RuntimeWorkerPoolManager } = require('../lib/runtime-worker-pool');
const {
  configureRuntimeStatusProvider,
  getSqliteConnectionBudgetStatus,
} = require('../lib/sqlite-connection-budget');
const { waitFor } = require('../../../tools/wait-for');

const fixtureWorkerPath = path.join(__dirname, 'fixtures', 'worker-thread-pool-fixture.js');

const BUDGET_CODE = 'MEMDA_SQLITE_CONNECTION_BUDGET';
const DEFERRED_CODE = 'MEMDA_RESOURCE_DEFERRED';
// The only two MEMDA_RESOURCE_DEFERRED reasons that mean genuine pool
// exhaustion (db-heavy/heavy lease capacity exhausted) and therefore feed the
// zombie clock. Pressure reasons (host-*, rss-*, event-loop, elu, process-cpu,
// owner-depth, query-depth, foreground-active) are admission policy and are
// ignored by the detector.
const POOL_CAPACITY_REASON = 'db-heavy-capacity';

// Minimal fake runtime-worker-pool manager: request() dispatches to a
// per-jobName handler registered via registerWorkerJob() below, so tests can
// drive worker-backed jobs through the SAME `desc.worker && this._workerPool`
// path production dispatch uses, without booting real worker threads.
function makeFakeWorkerPool() {
  return {
    handlers: new Map(),
    recycleDbCapacity: () => ({}),
    async request(_op, payload) {
      const handler = this.handlers.get(payload.jobName);
      if (!handler) throw new Error(`fake worker pool: no handler registered for job "${payload.jobName}"`);
      return handler();
    },
  };
}

function budgetRejection(code, retryAfterMs = 10, extra = {}) {
  return async () => {
    const err = new Error(`synthetic ${code}`);
    err.code = code;
    err.retryAfterMs = retryAfterMs;
    Object.assign(err, extra);
    throw err;
  };
}

function success(result = { ok: true }) {
  return async () => result;
}

// Registers a worker-backed job (`worker:true`) and wires its behavior into
// the fake pool by job name. `desc.run` is intentionally unreachable in
// normal operation (register() requires it, but _runJob only calls it for
// non-worker jobs / a local-fallback path not exercised here) — it throws if
// ever invoked, to catch a test wiring mistake loudly instead of silently
// passing for the wrong reason.
function registerWorkerJob(scheduler, pool, name, behaviorFn, overrides = {}) {
  scheduler.register({
    name,
    intervalMs: overrides.intervalMs ?? 1000,
    priority: 5,
    worker: true,
    run: async () => { throw new Error(`${name}: desc.run() should not be called directly for a worker-backed job in this test`); },
    ...overrides,
  });
  pool.handlers.set(overrides.workerJobName || name, behaviorFn);
}

// Mirrors runOnce() in scheduler-budget-backoff.test.js: drives a job's
// dispatch directly so tests don't depend on tick timing.
async function runOnce(scheduler, name) {
  const job = scheduler._jobs.get(name);
  scheduler._dispatch(job);
  await job.runPromise;
  return job;
}

function withEnv(name, value, fn) {
  const saved = process.env[name];
  process.env[name] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
}

// The scheduler reads Date.now() directly (no injectable clock — see the file
// banner). The tests below simulate minutes of pressure by advancing a fake
// clock between dispatches. The real clock is restored in finally.
async function withFakeClock(fn) {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    return await fn({ advance: (ms) => { clock += ms; }, now: () => clock });
  } finally {
    Date.now = realNow;
  }
}

describe('Scheduler zombie detector', () => {
  let scheduler;

  afterEach(async () => {
    try { await scheduler?.shutdown(); } catch {}
    scheduler = null;
  });

  it('fires the recycle hook exactly once across 3 distinct db-heavy jobs, then resets state', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '3', async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      let recycleCalls = 0;
      const pool = makeFakeWorkerPool();
      pool.recycleDbCapacity = () => { recycleCalls += 1; return { dbProcessRetired: true }; };
      scheduler._workerPool = pool;
      const healed = [];
      scheduler.on('zombieHealed', (info) => healed.push(info));

      registerWorkerJob(scheduler, pool, 'zombie-job-a', budgetRejection(BUDGET_CODE));
      registerWorkerJob(scheduler, pool, 'zombie-job-b', budgetRejection(DEFERRED_CODE, 10, { reason: POOL_CAPACITY_REASON }));
      registerWorkerJob(scheduler, pool, 'zombie-job-c', budgetRejection(BUDGET_CODE));

      await runOnce(scheduler, 'zombie-job-a');
      assert.equal(recycleCalls, 0, 'first rejection alone must not heal (elapsed ~0ms)');
      assert.equal(scheduler._zombie.rejectsInWindow, 1);
      assert.ok(scheduler._zombie.firstSystemicRejectAt != null);

      // Backdate past the (clamped) 300000ms default heal-after threshold —
      // see the file banner for why this replaces a real wall-clock wait.
      scheduler._zombie.firstSystemicRejectAt = Date.now() - 400000;

      await runOnce(scheduler, 'zombie-job-b');
      assert.equal(recycleCalls, 0, 'only 2 of 3 required rejections landed');
      assert.equal(scheduler._zombie.rejectsInWindow, 2);

      await runOnce(scheduler, 'zombie-job-c');
      assert.equal(recycleCalls, 1, 'the 3rd rejection from a DIFFERENT job must complete the scheduler-wide count');
      assert.equal(healed.length, 1);
      assert.equal(healed[0].rejects, 3);

      // Heal resets the clock.
      assert.equal(scheduler._zombie.firstSystemicRejectAt, null);
      assert.equal(scheduler._zombie.rejectsInWindow, 0);
      assert.equal(scheduler._zombie.healCount, 1);
      assert.ok(scheduler._zombie.lastHealAt != null);
    });
  });

  it('a successful db-heavy run between rejections clears firstSystemicRejectAt (no heal)', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '5', async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      let recycleCalls = 0;
      const pool = makeFakeWorkerPool();
      pool.recycleDbCapacity = () => { recycleCalls += 1; };
      scheduler._workerPool = pool;

      let shouldFail = true;
      registerWorkerJob(scheduler, pool, 'flaky-db-job', () => (
        shouldFail ? budgetRejection(BUDGET_CODE)() : success()
      ));

      await runOnce(scheduler, 'flaky-db-job');
      scheduler._zombie.firstSystemicRejectAt = Date.now() - 400000; // backdate, still under min-rejects
      await runOnce(scheduler, 'flaky-db-job');
      assert.equal(scheduler._zombie.rejectsInWindow, 2);

      shouldFail = false;
      await runOnce(scheduler, 'flaky-db-job'); // success
      assert.equal(scheduler._zombie.firstSystemicRejectAt, null, 'success must clear the systemic clock');
      assert.equal(scheduler._zombie.rejectsInWindow, 0);

      shouldFail = true;
      await runOnce(scheduler, 'flaky-db-job'); // fresh window
      assert.equal(scheduler._zombie.rejectsInWindow, 1, 'window restarted from 1, not continuing the old count');
      assert.equal(recycleCalls, 0, 'never accumulated enough rejections in one window to heal');
    });
  });

  it('jobs registered with adaptiveBackoff:false still count toward the systemic detector', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '1', async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      const pool = makeFakeWorkerPool();
      scheduler._workerPool = pool;
      registerWorkerJob(scheduler, pool, 'no-job-backoff', budgetRejection(DEFERRED_CODE, 10, { reason: POOL_CAPACITY_REASON }), { adaptiveBackoff: false, intervalMs: 1000 });

      const job = await runOnce(scheduler, 'no-job-backoff');

      // Per-job backoff is correctly skipped for this job...
      assert.equal(
        job.state.nextEligibleAt - job.state.lastFinishedAt,
        job.descriptor.intervalMs,
        'adaptiveBackoff:false must still skip the per-job backoff added on top of intervalMs'
      );
      // ...but the scheduler-wide zombie detector must not skip it.
      assert.equal(scheduler._zombie.rejectsInWindow, 1);
      assert.ok(scheduler._zombie.firstSystemicRejectAt != null);
    });
  });

  it('a second zombie window within the heal window emits zombieUnrecoverable (not process.exit)', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '1', async () => {
      // Defensive: confirm this test process cannot trigger a real exit even
      // if some future change wired process.exit inside the scheduler itself.
      const savedRole = process.env.MEMDA_PROCESS_ROLE;
      process.env.MEMDA_PROCESS_ROLE = 'test-not-a-daemon';
      try {
        scheduler = new Scheduler({ minRefireGapMs: 0 });
        const pool = makeFakeWorkerPool();
        pool.recycleDbCapacity = () => ({ dbProcessRetired: true });
        scheduler._workerPool = pool;
        const healed = [];
        const unrecoverable = [];
        scheduler.on('zombieHealed', (info) => healed.push(info));
        scheduler.on('zombieUnrecoverable', (info) => unrecoverable.push(info));

        registerWorkerJob(scheduler, pool, 'repeat-zombie', budgetRejection(BUDGET_CODE));

        // First zombie cycle -> heal ladder rung 1.
        scheduler._zombie.firstSystemicRejectAt = Date.now() - 400000;
        await runOnce(scheduler, 'repeat-zombie');
        assert.equal(healed.length, 1);
        assert.equal(unrecoverable.length, 0);
        assert.ok(scheduler._zombie.lastHealAt != null);

        // Second zombie cycle, still well within the 900000ms default heal
        // window -> heal ladder rung 2 (emit only; scheduler itself never
        // calls process.exit — see lib/scheduler.js _triggerZombieUnrecoverable).
        scheduler._zombie.firstSystemicRejectAt = Date.now() - 400000;
        await runOnce(scheduler, 'repeat-zombie');
        assert.equal(healed.length, 1, 'rung 2 must not re-run the rung-1 recycle');
        assert.equal(unrecoverable.length, 1);
        assert.equal(unrecoverable[0].healCount, 1);
        assert.equal(scheduler._zombie.firstSystemicRejectAt, null, 'clock resets even on the unrecoverable path');
      } finally {
        if (savedRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
        else process.env.MEMDA_PROCESS_ROLE = savedRole;
      }
    });
  });

  it('getZombieStatus() reports suspect only while a rejection window is open', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '5', async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      const pool = makeFakeWorkerPool();
      scheduler._workerPool = pool;
      assert.deepEqual(scheduler.getZombieStatus(), {
        firstSystemicRejectAt: null,
        rejectsInWindow: 0,
        healCount: 0,
        lastHealAt: null,
        suspect: false,
        lastCode: null,
        lastJob: null,
      });
      registerWorkerJob(scheduler, pool, 'suspect-job', budgetRejection(BUDGET_CODE));
      await runOnce(scheduler, 'suspect-job');
      assert.equal(scheduler.getZombieStatus().suspect, true);
      // The zombie clock now names the rule + job.
      assert.equal(scheduler.getZombieStatus().lastCode, BUDGET_CODE);
      assert.equal(scheduler.getZombieStatus().lastJob, 'suspect-job');
    });
  });

  it('a non-worker job (wal-checkpoint-shaped) succeeding repeatedly does not mask a worker-pool zombie', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '2', async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      let recycleCalls = 0;
      const pool = makeFakeWorkerPool();
      pool.recycleDbCapacity = () => { recycleCalls += 1; return {}; };
      scheduler._workerPool = pool;
      const healed = [];
      scheduler.on('zombieHealed', (info) => healed.push(info));

      // wal-checkpoint-shaped: worker:false, runs its own body directly
      // in-process, succeeds every tick — this path can NEVER produce
      // MEMDA_SQLITE_CONNECTION_BUDGET / MEMDA_RESOURCE_DEFERRED (those
      // codes only ever originate from the runtime-worker-pool dispatch
      // path), so it must not be able to clear the systemic clock either.
      scheduler.register({
        name: 'wal-checkpoint',
        intervalMs: 300000,
        priority: 5,
        worker: false,
        run: async () => ({ ok: true }),
      });
      registerWorkerJob(scheduler, pool, 'worker-job', budgetRejection(BUDGET_CODE));

      await runOnce(scheduler, 'wal-checkpoint');
      assert.equal(scheduler._zombie.firstSystemicRejectAt, null, 'a non-worker job must never touch the systemic clock');

      // First worker-pool rejection opens the window.
      await runOnce(scheduler, 'worker-job');
      assert.ok(scheduler._zombie.firstSystemicRejectAt != null);
      scheduler._zombie.firstSystemicRejectAt = Date.now() - 400000;

      // The non-worker job keeps succeeding mid-window — must NOT clear it.
      await runOnce(scheduler, 'wal-checkpoint');
      await runOnce(scheduler, 'wal-checkpoint');
      assert.ok(scheduler._zombie.firstSystemicRejectAt != null, 'a non-worker success must not clear the systemic clock');
      assert.equal(scheduler._zombie.rejectsInWindow, 1, 'non-worker successes must not affect rejectsInWindow either');
      assert.equal(recycleCalls, 0);

      // Second worker-pool rejection completes the window -> heal still fires,
      // despite the non-worker job having "succeeded" repeatedly in between.
      await runOnce(scheduler, 'worker-job');
      assert.equal(recycleCalls, 1, 'heal must still fire; the non-worker job never should have masked it');
      assert.equal(healed.length, 1);
    });
  });

  it('a worker job with dbHeavy:false is excluded from the detector in both directions', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '1', async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      const pool = makeFakeWorkerPool();
      scheduler._workerPool = pool;

      registerWorkerJob(scheduler, pool, 'excluded-worker-job', budgetRejection(BUDGET_CODE), { dbHeavy: false });
      await runOnce(scheduler, 'excluded-worker-job');
      assert.equal(scheduler._zombie.rejectsInWindow, 0, 'dbHeavy:false must not count a rejection, even though it dispatched through the worker pool');
      assert.equal(scheduler._zombie.firstSystemicRejectAt, null);

      // Open a real window via a normal (dbHeavy defaults true) worker job.
      registerWorkerJob(scheduler, pool, 'normal-worker-job', budgetRejection(DEFERRED_CODE, 10, { reason: POOL_CAPACITY_REASON }));
      await runOnce(scheduler, 'normal-worker-job');
      assert.ok(scheduler._zombie.firstSystemicRejectAt != null);

      // The dbHeavy:false job succeeding must not clear that window either.
      pool.handlers.set('excluded-worker-job', success());
      await runOnce(scheduler, 'excluded-worker-job');
      assert.ok(scheduler._zombie.firstSystemicRejectAt != null, 'dbHeavy:false success must not clear the systemic clock either');
    });
  });

  // Pressure deferrals are admission policy, not evidence of a
  // capacity wedge — 20 of them spread over 6 simulated minutes must leave the
  // zombie clock completely untouched (default thresholds: 300 s / 10 rejects).
  it('20 host-hard pressure deferrals over 6 simulated minutes never open the zombie clock', async () => {
    await withFakeClock(async ({ advance }) => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      let recycleCalls = 0;
      const pool = makeFakeWorkerPool();
      pool.recycleDbCapacity = () => { recycleCalls += 1; return { dbProcessRetired: true }; };
      scheduler._workerPool = pool;
      const healed = [];
      scheduler.on('zombieHealed', (info) => healed.push(info));

      const jobs = ['pressure-job-a', 'pressure-job-b', 'pressure-job-c'];
      for (const name of jobs) {
        registerWorkerJob(scheduler, pool, name, budgetRejection(DEFERRED_CODE, 10, { reason: 'host-hard' }));
      }

      // 20 rejections spread across the 3 db-heavy worker jobs, 18 s apart —
      // 6 simulated minutes, far past both the 300 s and 10-reject thresholds.
      for (let i = 0; i < 20; i += 1) {
        await runOnce(scheduler, jobs[i % jobs.length]);
        advance(18_000);
      }

      const status = scheduler.getZombieStatus();
      assert.equal(status.suspect, false, 'pressure deferrals must never make the detector suspect');
      assert.equal(status.rejectsInWindow, 0);
      assert.equal(scheduler._zombie.firstSystemicRejectAt, null);
      assert.equal(healed.length, 0, 'no zombieHealed event for pressure deferrals');
      assert.equal(recycleCalls, 0, 'recycleDbCapacity must never be called for pressure deferrals');
    });
  });

  // (positive control): `heavy-capacity` IS genuine pool exhaustion, so the
  // exact same shape of 20 deferrals opens the clock and heals exactly once.
  it('20 heavy-capacity deferrals over 6 simulated minutes open the clock and heal exactly once', async () => {
    await withFakeClock(async ({ advance }) => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      let recycleCalls = 0;
      const pool = makeFakeWorkerPool();
      pool.recycleDbCapacity = () => { recycleCalls += 1; return { dbProcessRetired: true }; };
      scheduler._workerPool = pool;
      const healed = [];
      scheduler.on('zombieHealed', (info) => healed.push(info));

      const jobs = ['capacity-job-a', 'capacity-job-b', 'capacity-job-c'];
      for (const name of jobs) {
        registerWorkerJob(scheduler, pool, name, budgetRejection(DEFERRED_CODE, 10, { reason: 'heavy-capacity' }));
      }

      for (let i = 0; i < 20; i += 1) {
        await runOnce(scheduler, jobs[i % jobs.length]);
        advance(18_000);
      }

      // Defaults: heal-after 300 s, min-rejects 10, heal-window 900 s. With
      // 18 s spacing the 18th rejection crosses 300 s while rejectsInWindow is
      // already >= 10, so rung 1 fires once; the remaining rejections land too
      // soon after to open a second window.
      assert.equal(healed.length, 1, 'heavy-capacity is genuine pool exhaustion -> heals once');
      assert.equal(recycleCalls, 1);
      assert.equal(scheduler._zombie.healCount, 1);
    });
  });

  // (fail-closed): an unrecognised deferral is not evidence of a capacity
  // wedge. A MEMDA_RESOURCE_DEFERRED error carrying NO `reason` must be
  // ignored by the detector exactly like a pressure reason.
  it('fail-closed: a MEMDA_RESOURCE_DEFERRED error with no reason is ignored by the detector', async () => {
    await withEnv('MEMDA_ZOMBIE_MIN_REJECTS', '1', async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 });
      let recycleCalls = 0;
      const pool = makeFakeWorkerPool();
      pool.recycleDbCapacity = () => { recycleCalls += 1; return {}; };
      scheduler._workerPool = pool;
      const healed = [];
      scheduler.on('zombieHealed', (info) => healed.push(info));

      // Bare code, no `reason` property at all.
      registerWorkerJob(scheduler, pool, 'no-reason-job', budgetRejection(DEFERRED_CODE));

      await runOnce(scheduler, 'no-reason-job');
      assert.equal(scheduler._zombie.rejectsInWindow, 0, 'a reasonless deferral must not feed the clock');
      assert.equal(scheduler._zombie.firstSystemicRejectAt, null);
      assert.equal(scheduler.getZombieStatus().suspect, false);
      assert.equal(healed.length, 0);
      assert.equal(recycleCalls, 0);
    });
  });
});

describe('RuntimeWorkerPoolManager#recycleDbCapacity', () => {
  function newManager(options = {}) {
    return new RuntimeWorkerPoolManager({
      workerPath: fixtureWorkerPath,
      resourceGovernor: { setRuntimeStatusProvider() {} },
      logger: { log() {}, warn() {}, error() {} },
      ...options,
    });
  }

  it('retires the db-process (status shows not-ready, dbConnectionOpen false) with an error so in-flight requests fail fast', () => {
    const manager = newManager();
    let status = { ready: true, dbConnectionOpen: true, pid: 999 };
    let retireError = null;
    const fakeDbPool = {
      getStatus: () => status,
      _retire: (err) => { retireError = err; status = { ready: false, dbConnectionOpen: false, pid: null }; },
    };
    manager._dbProcessPools.set('default', fakeDbPool);

    const result = manager.recycleDbCapacity();

    assert.equal(result.dbProcessRetired, true);
    assert.equal(fakeDbPool.getStatus().ready, false);
    assert.equal(fakeDbPool.getStatus().dbConnectionOpen, false);
    // _retire() must be called WITH an error so any
    // in-flight request on the real RuntimeProcessPool fails fast via its own
    // _failAll(error) instead of hanging until its own request timeout.
    assert.ok(retireError instanceof Error, '_retire() must be called with an error, not bare');
    assert.equal(retireError.code, 'MEMDA_DB_PROCESS_ZOMBIE_RECYCLED');
  });

  it('drops getSqliteConnectionBudgetStatus().by_role.runtime after recycling a live db-process', () => {
    const manager = newManager();
    let status = { ready: true, dbConnectionOpen: true, pid: 999 };
    const fakeDbPool = {
      getStatus: () => status,
      _retire: () => { status = { ready: false, dbConnectionOpen: false, pid: null }; },
    };
    manager._dbProcessPools.set('default', fakeDbPool);

    const restore = configureRuntimeStatusProvider(() => ({
      workers: [], dbProcesses: { default: fakeDbPool.getStatus() },
    }));
    try {
      const before = getSqliteConnectionBudgetStatus();
      assert.equal(before.by_role.runtime, 1);

      manager.recycleDbCapacity();

      const after = getSqliteConnectionBudgetStatus();
      assert.equal(after.by_role.runtime, 0);
    } finally {
      restore();
    }
  });

  it('retires idle worker-thread-pool workers but leaves a busy worker alone to finish its request', async () => {
    const manager = newManager();
    const pool = manager.getPool('io'); // DEFAULT_LANE_SIZES.io === 2
    try {
      await pool.start();
      assert.equal(pool.getStatus().size, 2);

      // Occupy worker[0] (round-robin picks index 0 first) with an in-flight
      // request; worker[1] stays idle+ready.
      const slow = pool.request('echo', { delayMs: 150 });
      // The "busy-wait / sleep-poll" pattern: the hand-rolled Date.now() deadline
      // loop is replaced by a wait on the very state the next assertion reads,
      // bounded by the hang guard (54 s, unit tier) instead of a 500 ms budget.
      await waitFor(() => pool.getStatus().busy === 1, { label: 'one worker busy before recycling' });
      assert.equal(pool.getStatus().busy, 1, 'expected exactly one busy worker before recycling');

      const result = manager.recycleDbCapacity();
      assert.equal(result.dbProcessRetired, false, 'no db-process pool was ever created in this test');
      assert.equal(result.workerThreadsRetired, 1, 'only the idle worker should be retired');
      assert.equal(result.workerThreadsSkippedBusy, 1, 'the busy worker must be left alone');

      // The busy worker's in-flight request must still complete normally —
      // it was never touched by the recycle.
      const slowResult = await slow;
      assert.equal(slowResult.op, 'echo');
    } finally {
      await manager.close();
    }
  });
});
