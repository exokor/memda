'use strict';
// Split out of tests/scheduler.test.js: the
// original 1452-line file mixed one mock-timer test ('respects debounce',
// t.mock.timers) with real-Date.now() staleness math elsewhere in the same
// file/process. This half (registration through wake/debounce) is the
// dispatch/pooling/wake mechanics tier, including the file's one mock-timer
// test. See tests/scheduler-staleness-and-lifecycle.test.js for the
// real-clock half.
const { describe, it, test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
// SKIP_RETRY_MS — the short re-arm a transient skip gets, exported from the scheduler
// so the policy is asserted where it is applied (see the describe block at the end of this file).
const { Scheduler, MIN_REFIRE_GAP_MS, SKIP_RETRY_MS } = require('../lib/scheduler');
const runtimeHealth = require('../lib/runtime-health');

// Helper: wait for N ms
const wait = (ms) => new Promise(r => setTimeout(r, ms));

// flush() awaits a REAL (unmocked) setImmediate -- Node
// always runs it only after the current microtask queue is empty, which is what a
// mock-timers test needs between `t.mock.timers.tick()` and its next assertion (or
// the next tick()) to let a job's async dispatch chain (lib/scheduler.js's
// _dispatch(), at least one `await` before status flips back to 'idle') settle.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Helper: create a simple job descriptor
function makeJob(name, overrides = {}) {
  return {
    name,
    run: overrides.run || (async () => ({ ok: true })),
    intervalMs: overrides.intervalMs || 60000,
    pool: overrides.pool || undefined,
    priority: overrides.priority ?? 5,
    ...overrides,
  };
}

describe('Scheduler', () => {
  let scheduler;
  let previousNetworkClassEnforce;

  // These tests exercise generic scheduler mechanics (dispatch, pooling,
  // priority, cascade, wake, etc.) and don't set descriptor.networkClass on
  // their jobs. run-hermetic.js sets CTM_NETWORK_MODE=local-only for every
  // test process, and Scheduler#start() pauses any job whose networkClass
  // isn't 'local' under that mode (default is 'llm' — see
  // _applyNetworkClassGate in lib/scheduler.js), so unclassified test jobs
  // would never fire. That admission gate itself is covered by
  // tests/scheduler-network-class.test.js; disable it here so it doesn't
  // interfere with unrelated mechanics.
  before(() => {
    previousNetworkClassEnforce = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
  });

  after(() => {
    if (previousNetworkClassEnforce === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforce;
  });

  beforeEach(() => {
    scheduler = new Scheduler({ tickMs: 50, shutdownTimeoutMs: 500, minRefireGapMs: 0 });
  });

  afterEach(async () => {
    try { await scheduler.shutdown(); } catch {}
  });

  describe('registration', () => {
    it('registers a job and tracks its state', () => {
      scheduler.register(makeJob('test'));
      const state = scheduler.getState('test');
      assert.equal(state.status, 'idle');
      assert.equal(state.runCount, 0);
      assert.equal(state.completedOnce, false);
    });

    it('throws on missing required fields', () => {
      assert.throws(() => scheduler.register({ name: 'x' }), /requires name, run, and intervalMs/);
    });

    it('unregisters a job', () => {
      scheduler.register(makeJob('test'));
      scheduler.unregister('test');
      assert.equal(scheduler.getState('test'), null);
    });

    it('defaults priority to 5', () => {
      scheduler.register({ name: 'test', run: async () => ({}), intervalMs: 100 });
      assert.equal(scheduler.getState('test').priority, 5);
    });
  });

  describe('tick dispatch', () => {
    it('dispatches a due job', async () => {
      let ran = false;
      scheduler.register(makeJob('test', {
        intervalMs: 10,
        run: async () => { ran = true; return { ok: true }; },
      }));
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'test') resolve(); });
      });
      scheduler.start();
      // Await the completion event instead of a fixed sleep: a hang is caught
      // by the runner's per-file timeout, not a load-dependent race.
      await completed;
      assert.equal(ran, true);
      const state = scheduler.getState('test');
      assert.ok(state.runCount >= 1, 'Should have run at least once');
      assert.equal(state.completedOnce, true);
    });

    it('does not dispatch a disabled job', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let ran = false;
      scheduler.register(makeJob('test', {
        intervalMs: 10,
        enabled: false,
        run: async () => { ran = true; return {}; },
      }));
      scheduler.start();
      // FAKE: the tick interval is the production timer this test waits
      // on. Advance a fake clock past many of the job's 10 ms intervals — a
      // disabled job is ineligible on every one of them, so no real delay is read.
      t.mock.timers.tick(500);
      await flush();
      assert.equal(ran, false);
    });

    it('does not overlap — skips if already running', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let concurrency = 0;
      let maxConcurrency = 0;
      let starts = 0;
      let releaseSlow;
      const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
      scheduler.register(makeJob('slow', {
        intervalMs: 10,
        run: async () => {
          starts++;
          concurrency++;
          maxConcurrency = Math.max(maxConcurrency, concurrency);
          await slowGate;
          concurrency--;
          return {};
        },
      }));
      scheduler.start();
      // FAKE + a test-held gate: the run stays in flight while the job's 10 ms
      // interval keeps elapsing, so every later tick must skip it as 'not-idle'.
      for (let i = 0; i < 5; i++) {
        t.mock.timers.tick(50);
        await flush();
      }
      assert.equal(starts, 1, 'a running job must not be dispatched a second time');
      assert.equal(maxConcurrency, 1);
      releaseSlow();
      await flush();
    });
  });

  describe('diagnostic metrics', () => {
    let savedDiagnostics;
    let savedPerfLogs;

    beforeEach(() => {
      savedDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      savedPerfLogs = process.env.MEMDA_PERF_LOGS;
      runtimeHealth._resetForTests();
    });

    afterEach(() => {
      if (savedDiagnostics === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      else process.env.MEMDA_RUNTIME_DIAGNOSTICS = savedDiagnostics;
      if (savedPerfLogs === undefined) delete process.env.MEMDA_PERF_LOGS;
      else process.env.MEMDA_PERF_LOGS = savedPerfLogs;
      runtimeHealth._resetForTests();
    });

    it('keeps scheduler metrics disabled unless runtime diagnostics are enabled', () => {
      delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      scheduler.register(makeJob('diag-disabled', { intervalMs: 10 }));

      const summary = scheduler._tick();
      const metrics = scheduler.getMetrics();

      assert.equal(summary.dispatched, 1);
      assert.equal(metrics.enabled, false);
      assert.equal(metrics.jobsRegistered, 1);
    });

    // /healthz's readiness.scheduler_recent_tick needs a last-tick
    // signal that works by default, not just when diagnostics are on.
    it('getLastTickAt() is always live, unlike getMetrics().lastTickAt', () => {
      delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      scheduler.register(makeJob('last-tick-disabled', { intervalMs: 10 }));

      assert.deepEqual(scheduler.getLastTickAt(), { atMs: null, ageMs: null });
      scheduler._tick();
      const after = scheduler.getLastTickAt();

      assert.equal(scheduler.getMetrics().enabled, false, 'diagnostics stay off for this assertion');
      assert.equal(typeof after.atMs, 'number');
      assert.equal(typeof after.ageMs, 'number');
      assert.ok(after.ageMs >= 0);
    });

    it('records tick and job metrics when diagnostics are enabled', async () => {
      process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      process.env.MEMDA_PERF_LOGS = '0';
      let ran = false;
      scheduler.register(makeJob('diag-job', {
        intervalMs: 10,
        pool: 'io',
        run: async () => {
          ran = true;
          await wait(5);
          return { ok: true };
        },
      }));

      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'diag-job') resolve(); });
      });
      const summary = scheduler._tick();
      await completed;
      const metrics = scheduler.getMetrics();
      const runtime = runtimeHealth.snapshot({ recentLimit: 10, topLimit: 10 });

      assert.equal(ran, true);
      assert.equal(summary.dispatched, 1);
      assert.equal(metrics.enabled, true);
      assert.equal(metrics.tickCount, 1);
      assert.equal(metrics.dispatchCount, 1);
      assert.equal(metrics.completionCount, 1);
      assert.equal(metrics.jobs[0].name, 'diag-job');
      assert.ok(runtime.operations.some((op) => op.name === 'scheduler.tick'));
      assert.ok(runtime.operations.some((op) => op.name === 'scheduler.job.diag-job'));
    });
  });

  describe('adaptive slow-run backoff', () => {
    it('extends next eligibility after a slow interval job', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      scheduler = new Scheduler({
        tickMs: 20,
        minRefireGapMs: 0,
        slowRunBackoffMinMs: 25,
        slowRunBackoffMaxMs: 100,
        slowRunBackoffAbsoluteMs: 10,
        slowRunBackoffIntervalRatio: 0,
      });
      let releaseRun;
      const runGate = new Promise((resolve) => { releaseRun = resolve; });
      let runStarted;
      const runStartedPromise = new Promise((resolve) => { runStarted = resolve; });
      scheduler.register(makeJob('slow-worker-like-job', {
        intervalMs: 50,
        run: async () => {
          runStarted();
          await runGate;
          return { ok: true };
        },
      }));

      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'slow-worker-like-job') resolve(); });
      });
      scheduler.start();
      t.mock.timers.tick(20);
      await flush();
      await runStartedPromise;
      // FAKE: the run's measured duration is the fake clock's, so the
      // adaptive backoff is a deterministic function of 30 ms, never of host load.
      t.mock.timers.tick(30);
      releaseRun();
      await completed;

      const state = scheduler.getState('slow-worker-like-job');
      assert.ok(state.lastFinishedAt, 'job should have finished');
      assert.ok(
        state.nextEligibleAt >= state.lastFinishedAt + 75,
        `expected adaptive backoff on top of interval, got nextEligibleAt=${state.nextEligibleAt} lastFinishedAt=${state.lastFinishedAt}`
      );
    });
  });

  describe('pool concurrency limits', () => {
    it('limits concurrent jobs in the same pool', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let activeCount = 0;
      let maxActive = 0;
      let starts = 0;
      let releaseHeld;
      const held = new Promise((resolve) => { releaseHeld = resolve; });

      const slowRun = async () => {
        starts++;
        activeCount++;
        maxActive = Math.max(maxActive, activeCount);
        await held;
        activeCount--;
        return {};
      };

      scheduler = new Scheduler({ tickMs: 30, pools: { test: 1 }, minRefireGapMs: 0 });
      scheduler.register(makeJob('a', { pool: 'test', intervalMs: 10, priority: 1, run: slowRun }));
      scheduler.register(makeJob('b', { pool: 'test', intervalMs: 10, priority: 2, run: slowRun }));
      scheduler.start();
      // FAKE + gate: the pool's single slot stays held while the tick interval
      // keeps elapsing, so the queued sibling can never start alongside it.
      for (let i = 0; i < 5; i++) {
        t.mock.timers.tick(60);
        await flush();
      }
      assert.equal(starts, 1, 'only the slot holder may start while the pool is full');
      assert.equal(maxActive, 1, 'Only 1 job should run at a time in pool with limit 1');
      releaseHeld();
      await flush();
    });

    it('a due job in its own pool starts while another pool\'s single slot is held by an unfinished job', async () => {
      let releaseMaintenance;
      const maintenanceHeld = new Promise((resolve) => { releaseMaintenance = resolve; });
      let maintenanceStarted;
      const maintenanceStartedPromise = new Promise((resolve) => { maintenanceStarted = resolve; });
      let checkpointRuns = 0;
      scheduler = new Scheduler({ tickMs: 30, pools: { maintenance: 1, checkpoint: 1 }, minRefireGapMs: 0 });
      const checkpointRan = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'wal-checkpoint') resolve(); });
      });
      scheduler.register(makeJob('daily-backup', {
        pool: 'maintenance', intervalMs: 60000, priority: 1,
        run: async () => { maintenanceStarted(); await maintenanceHeld; return {}; },
      }));
      scheduler.register(makeJob('model-facts-sync', {
        pool: 'maintenance', intervalMs: 60000, priority: 2,
        run: async () => ({}),
      }));
      scheduler.register(makeJob('wal-checkpoint', {
        pool: 'checkpoint', intervalMs: 60000, priority: 12, worker: false,
        run: async () => { checkpointRuns++; return {}; },
      }));
      scheduler.start();
      try {
        await maintenanceStartedPromise;
        await checkpointRan;
        assert.equal(checkpointRuns, 1, 'the checkpoint must run while the maintenance pool is still occupied');
        const pools = scheduler.getPoolState();
        assert.equal(pools.maintenance.active.includes('daily-backup'), true, 'maintenance slot is still held');
        assert.equal(pools.checkpoint.max, 1);
      } finally {
        releaseMaintenance();
      }
    });

    it('dispatches queued job when pool frees up', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      const order = [];
      let releaseFirst;
      const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
      let firstStarted;
      const firstStartedPromise = new Promise((resolve) => { firstStarted = resolve; });

      scheduler = new Scheduler({ tickMs: 30, pools: { test: 1 }, minRefireGapMs: 0 });
      const secondCompleted = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'second') resolve(); });
      });
      scheduler.register(makeJob('first', {
        pool: 'test', intervalMs: 60000, priority: 1,
        run: async () => { order.push('first-start'); firstStarted(); await firstGate; order.push('first-end'); return {}; },
      }));
      scheduler.register(makeJob('second', {
        pool: 'test', intervalMs: 10, priority: 2,
        run: async () => { order.push('second'); return {}; },
      }));
      scheduler.start();
      // first runs and holds the pool's only slot
      t.mock.timers.tick(60);
      await flush();
      await firstStartedPromise;
      assert.ok(order.includes('first-start'), 'first should have started');
      // A later tick must queue second, not start it (the tick's own
      // decision, not a delay).
      t.mock.timers.tick(60);
      await flush();
      assert.ok(!order.includes('second'), 'second should not have run while first holds pool');

      // After first finishes, second should run on a next tick
      releaseFirst();
      await flush();
      t.mock.timers.tick(60);
      await flush();
      await secondCompleted;
      assert.ok(order.includes('second'), 'second should run after first frees the pool');
    });

    it('allows concurrent jobs in different pools', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let activeCount = 0;
      let maxActive = 0;
      let resolveBothActive;
      const bothActive = new Promise((resolve) => { resolveBothActive = resolve; });
      let releaseBoth;
      const bothGate = new Promise((resolve) => { releaseBoth = resolve; });

      const slowRun = async () => {
        activeCount++;
        maxActive = Math.max(maxActive, activeCount);
        if (maxActive >= 2) resolveBothActive();
        await bothGate;
        activeCount--;
        return {};
      };

      scheduler = new Scheduler({ tickMs: 30, pools: { poolA: 1, poolB: 1 }, minRefireGapMs: 0 });
      scheduler.register(makeJob('a', { pool: 'poolA', intervalMs: 10, run: slowRun }));
      scheduler.register(makeJob('b', { pool: 'poolB', intervalMs: 10, run: slowRun }));
      scheduler.start();
      // FAKE + gate: one tick dispatches both (different pools); awaiting the
      // moment both are concurrently active replaces the fixed sleep, and a real
      // hang (never reaching 2) is caught by the runner's per-file timeout.
      t.mock.timers.tick(60);
      await flush();
      await bothActive;
      assert.equal(maxActive, 2, 'Jobs in different pools should run concurrently');
      releaseBoth();
      await flush();
    });
  });

  describe('priority ordering', () => {
    it('dispatches higher priority first when pool is limited', async () => {
      const order = [];

      scheduler = new Scheduler({ tickMs: 30, pools: { test: 1 }, minRefireGapMs: 0 });
      // Register low priority first. The pool holds one slot, so the first tick
      // dispatches only the higher-priority job — the runs need no stub delay.
      scheduler.register(makeJob('low', {
        pool: 'test', intervalMs: 10, priority: 9,
        run: async () => { order.push('low'); return {}; },
      }));
      scheduler.register(makeJob('high', {
        pool: 'test', intervalMs: 10, priority: 1,
        run: async () => { order.push('high'); return {}; },
      }));
      const firstDispatched = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => resolve(name));
      });
      scheduler.start();
      await firstDispatched;
      assert.equal(order[0], 'high', 'Higher priority job should run first');
    });
  });

  describe('dependency gating', () => {
    it('blocks a job until its dependency completes', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let thinkRan = false;

      scheduler.register(makeJob('ingest', {
        intervalMs: 10,
        startDelayMs: 100, // delay so think has a chance to be checked first
        run: async () => ({ memoriesIngested: 5 }),
      }));
      scheduler.register(makeJob('think', {
        intervalMs: 10,
        dependsOn: ['ingest'],
        run: async () => { thinkRan = true; return {}; },
      }));
      // Ingest should complete and think should follow via its dependency. The
      // listener goes up first so no completion can slip past it.
      const thinkCompleted = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'think') resolve(); });
      });
      scheduler.start();

      // FAKE: tick to just inside ingest's startDelayMs window — think's
      // dependency has not completed, so no tick in that window may run it. The
      // absence is proven by the fake clock, never by a real delay.
      t.mock.timers.tick(80);
      await flush();
      assert.equal(thinkRan, false, 'think should not run before ingest completes');

      // Past startDelayMs, ingest completes and think follows on a later tick.
      t.mock.timers.tick(200);
      await flush();
      t.mock.timers.tick(50);
      await flush();
      await thinkCompleted;
      assert.equal(thinkRan, true, 'think should run after ingest completes');
    });
  });

  describe('cascade', () => {
    it('makes cascaded job eligible immediately after trigger produces results', async () => {
      let thinkRunAt = null;
      let ingestFinishedAt = null;
      // The ingest finish that think actually followed, captured AT think's run: ingest keeps
      // running every 10 ms, so by the time the assertion runs a LATER ingest may have
      // overwritten ingestFinishedAt (a gate note: "think ran after ingest completed"
      // under load). Comparing against that later run measured the race, not the cascade.
      let ingestFinishedBeforeThink = null;

      scheduler.register(makeJob('ingest', {
        intervalMs: 10,
        run: async () => {
          // ingest reruns every 10 ms and may finish again while think runs; dependsOn
          // promises think waits for the FIRST completion, so keep that one.
          if (ingestFinishedAt === null) ingestFinishedAt = Date.now();
          return { memoriesIngested: 3 };
        },
      }));
      scheduler.register(makeJob('think', {
        intervalMs: 60000, // normally would wait a long time
        cascadeFrom: ['ingest'],
        dependsOn: ['ingest'],
        run: async () => {
          thinkRunAt = Date.now();
          ingestFinishedBeforeThink = ingestFinishedAt;
          return {};
        },
      }));
      // Wait for the actual cascade event instead of a fixed sleep-then-assert: this proves
      // think ran via the cascade (not the 60s interval) by construction — a real hang is
      // caught by the runner's per-file timeout, and "60s" is now provably not what we waited.
      const thinkCompleted = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'think') resolve(); });
      });
      scheduler.start();
      await thinkCompleted;
      assert.ok(thinkRunAt !== null, 'think should have run via cascade');
      assert.ok(ingestFinishedBeforeThink !== null, 'an ingest had completed before think ran');
      assert.ok(thinkRunAt - ingestFinishedBeforeThink >= 0, 'think ran after ingest completed');
    });

    it('does not cascade when result has no work', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let thinkRan = false;

      scheduler.register(makeJob('ingest', {
        intervalMs: 10,
        run: async () => ({ memoriesIngested: 0 }),
      }));
      scheduler.register(makeJob('think', {
        intervalMs: 60000,
        startDelayMs: 60000, // prevent normal scheduling within test window
        cascadeFrom: ['ingest'],
        dependsOn: ['ingest'],
        run: async () => { thinkRan = true; return {}; },
      }));
      scheduler.start();
      // FAKE: two 200 ms advances of the fake clock — 400 ms in all, enough
      // for ingest's 10 ms interval to elapse repeatedly. An empty result never
      // cascades, and think's own 60 s start delay is never reached — the absence
      // is proven without reading the real clock.
      for (let i = 0; i < 2; i++) {
        t.mock.timers.tick(200);
        await flush();
      }
      assert.equal(thinkRan, false, 'think should not cascade when ingest had no work');
    });
  });

  describe('wake with debounce', () => {
    it('wakes a job immediately', async () => {
      let ran = false;
      scheduler.register(makeJob('initiative', {
        intervalMs: 60000,
        run: async () => { ran = true; return {}; },
      }));
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'initiative') resolve(); });
      });
      scheduler.start();
      scheduler.wake('initiative', 'test event');
      await completed;
      assert.equal(ran, true);
    });

    it('a wake runs a 30 minute job long before its interval elapses', async () => {
      let runs = 0;
      scheduler.register(makeJob('initiative', {
        intervalMs: 30 * 60 * 1000,
        startDelayMs: 0,
        run: async () => { runs++; return {}; },
      }));
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'initiative') resolve(); });
      });
      scheduler.start();
      scheduler.wake('initiative', 'message from slack');
      await completed;
      assert.equal(runs, 1);
    });

    it('respects debounce', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let runCount = 0;
      scheduler.register(makeJob('initiative', {
        intervalMs: 60000,
        debounceMs: 200,
        run: async () => { runCount++; return {}; },
      }));
      scheduler.start();

      scheduler.wake('initiative', 'event1');
      await flush();
      t.mock.timers.tick(50);
      await flush();
      scheduler.wake('initiative', 'event2'); // should be debounced
      await flush();
      t.mock.timers.tick(50);
      await flush();
      scheduler.wake('initiative', 'event3'); // should be debounced
      await flush();
      t.mock.timers.tick(120);
      await flush();
      assert.equal(runCount, 1, 'Only first wake should have fired due to debounce');
    });

    it('does not wake a running job', async () => {
      let runCount = 0;
      let started;
      const startedPromise = new Promise((resolve) => { started = resolve; });
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'slow') resolve(); });
      });
      let releaseSlow;
      const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
      scheduler.register(makeJob('slow', {
        intervalMs: 60000,
        run: async () => { runCount++; started(); await slowGate; return {}; },
      }));
      scheduler.start();
      scheduler.wake('slow');
      // The run holds its gate from the moment it starts, so the second wake —
      // issued after the job's own start was observed — must be ignored.
      await startedPromise;
      scheduler.wake('slow'); // should be ignored — job is running
      releaseSlow();
      await completed;
      assert.equal(runCount, 1);
    });
  });
});

// Merged from tests/scheduler-min-refire-gap.test.js, which shares this file's
// mock-timer discipline.
//
// MIN_REFIRE_GAP_MS spin-loop guard for the central Scheduler.
//
// Borrowed from OpenClaw (src/cron/service/timer.ts:42-48). The scheduler
// must never re-fire the same job within 2s of its previous completion,
// even if `intervalMs` is misconfigured to 0 / negative / NaN, or if
// `wake()` is called immediately after a finish.
//
// Converted from real 200-1000ms `setTimeout`
// sleeps to node:test's mock timers. Scheduler#_tick() (lib/scheduler.js) is
// synchronous itself, but job dispatch (_dispatch()) fires the job's `run()`
// inside an async IIFE with at least one `await` hop before job.state.status
// flips back from 'running' to 'idle' — mocking the clock advances time
// instantly but does NOT drain that microtask chain on its own. `flush()`
// below awaits a REAL (unmocked) setImmediate, which Node always runs only
// after the current microtask queue is empty — one flush after every
// tick()/wake() is enough to let the dispatch's async completion settle
// before the next assertion or `shutdown()` (shutdown() itself polls with a
// MOCKED setTimeout while a job is still 'running' -- skipping the flush
// left a job wedged 'running' forever, which is exactly what hung this file
// before the flush was added).
describe('Scheduler MIN_REFIRE_GAP_MS spin-loop guard', () => {
  let previousNetworkClassEnforce2;

  before(() => {
    assert.equal(MIN_REFIRE_GAP_MS, 2000, 'gap must be 2 seconds');
    // These tests exercise the spin-loop floor, not networkClass admission.
    // run-hermetic.js sets CTM_NETWORK_MODE=local-only for every test
    // process, and Scheduler#start() pauses any job whose networkClass isn't
    // 'local' under that mode (default 'llm' — see _applyNetworkClassGate in
    // lib/scheduler.js). None of the jobs below set networkClass, so without
    // this they'd never run. That gate is covered separately by
    // tests/scheduler-network-class.test.js.
    previousNetworkClassEnforce2 = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
  });

  after(() => {
    if (previousNetworkClassEnforce2 === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforce2;
  });

  test('intervalMs:1 cannot spin — nextEligibleAt floor at +2s after finish', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    // Note: register() rejects falsy intervalMs (0/NaN/negative) outright, so the
    // remaining attack surface is a tiny truthy interval like 1ms. Without the
    // floor we'd see hundreds of runs in 1s; with it we see 1.
    const s = new Scheduler({ tickMs: 50 });
    let runs = 0;
    s.register({
      name: 'spin',
      run: () => { runs++; return { count: runs }; },
      intervalMs: 1,
      pool: 'io',
      priority: 1,
    });
    s.start();
    t.mock.timers.tick(1000);
    await flush();
    await s.shutdown();
    assert.ok(runs <= 1, `runs=${runs} should be at most 1 in 1s with MIN_REFIRE_GAP_MS=2s`);
  });

  test('updateInterval to 0 still respects the floor (the runtime mutation path)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50 });
    let runs = 0;
    s.register({
      name: 'mut',
      run: () => { runs++; },
      intervalMs: 60000,
      pool: 'io',
      priority: 1,
    });
    s.start();
    s.wake('mut', 'kick');
    await flush();
    t.mock.timers.tick(200);
    await flush();
    assert.equal(runs, 1, 'first wake fires once');
    // Now mutate to a pathological tiny interval. Without the floor this
    // would set nextEligibleAt to lastFinishedAt + 0/1ms and spin.
    s.updateInterval('mut', 1);
    s.wake('mut', 'after-mutation');
    await flush();
    t.mock.timers.tick(800);
    await flush();
    await s.shutdown();
    assert.ok(runs <= 1, `runs=${runs} should be at most 1 — wake within gap window`);
  });

  test('wake() right after finish honors the gap', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50 });
    let runs = 0;
    s.register({
      name: 'wake-test',
      run: () => { runs++; return { count: runs }; },
      intervalMs: 60000,        // long natural interval — only wake() fires it
      pool: 'io',
      priority: 1,
    });
    s.start();
    // Force first run via wake
    s.wake('wake-test', 'first');
    await flush();
    t.mock.timers.tick(200);
    await flush();
    assert.equal(runs, 1, 'first wake should fire the job once');
    // Immediately wake again — should NOT fire because <2s since lastFinishedAt
    s.wake('wake-test', 'second-immediate');
    await flush();
    t.mock.timers.tick(200);
    await flush();
    assert.equal(runs, 1, 'second wake within gap window must be deferred');
    // The state.nextEligibleAt should be ~lastFinishedAt + 2s
    const state = s.getState('wake-test');
    const expectedFloor = state.lastFinishedAt + MIN_REFIRE_GAP_MS;
    // nextEligibleAt is the larger of (lastFinishedAt + intervalMs) and the floor.
    // With intervalMs=60000, the natural next is much later than the floor — so
    // nextEligibleAt should be lastFinishedAt + 60000, NOT lastFinishedAt + 2000.
    // (The floor only matters when intervalMs is small.)
    assert.ok(
      state.nextEligibleAt >= expectedFloor,
      `nextEligibleAt=${state.nextEligibleAt} should be >= floor=${expectedFloor}`
    );
    await s.shutdown();
  });

  test('normal intervalMs:60000 unaffected by the floor', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50 });
    let runs = 0;
    s.register({
      name: 'normal',
      run: () => { runs++; },
      intervalMs: 60000,
      pool: 'io',
      priority: 1,
    });
    s.start();
    // Force one run via wake, then verify nextEligibleAt = lastFinishedAt + 60000
    s.wake('normal', 'kick');
    await flush();
    t.mock.timers.tick(200);
    await flush();
    const state = s.getState('normal');
    const naturalNext = state.lastFinishedAt + 60000;
    assert.equal(
      state.nextEligibleAt,
      naturalNext,
      'natural intervalMs path should not be perturbed by the floor'
    );
    await s.shutdown();
  });

  test('negative intervalMs is also floored', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50 });
    let runs = 0;
    s.register({
      name: 'neg',
      run: () => { runs++; },
      intervalMs: -1000,
      pool: 'io',
      priority: 1,
    });
    s.start();
    t.mock.timers.tick(800);
    await flush();
    await s.shutdown();
    assert.ok(runs <= 1, `runs=${runs} should be at most 1 in 800ms with negative intervalMs`);
  });
});

// ---------------------------------------------------------------------------
// A skip is not a
// run. A producer that did NOT run its work says so in its own result — `{ skipped: true, transient,
// reason }` (lib/derivation-home.js `placementSkip`/`runIfHome` is the first producer; any job may
// declare one). Recorded as a full success, a DAILY job whose gate hit a transient CTM outage
// (`reason: 'role_unknown'`) lost a whole day: lastSuccessAt moved, the failure counters reset, and
// next eligibility advanced a full 24 h.
//
// Clock discipline: mock timers, plus the `flush()` helper above (see its note — one REAL
// setImmediate after every tick()/wake() lets the dispatch's async completion chain settle).
// `settle()` is the bounded version of that: it flushes until the state says the run finished, so a
// load-slowed promise chain can never turn an assertion into a flake.
describe('skip results are not runs', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  let previousNetworkClassEnforce3;

  before(() => {
    previousNetworkClassEnforce3 = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
  });

  after(() => {
    if (previousNetworkClassEnforce3 === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforce3;
  });

  async function settle(cond, what) {
    for (let i = 0; i < 500 && !cond(); i++) await flush();
    assert.ok(cond(), `timed out waiting for ${what}`);
  }

  test('SKIP_RETRY_MS is exported by lib/scheduler.js and is 10 minutes', () => {
    assert.equal(SKIP_RETRY_MS, 10 * 60 * 1000);
  });

  test('a transient skip is not a success and is eligible again after SKIP_RETRY_MS', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 });
    let mode = 'ok';
    let attempts = 0;
    const idle = () => s.getState('voice-freshness').status === 'idle';
    s.register({
      name: 'voice-freshness',
      run: async () => {
        attempts += 1;
        if (mode === 'fail') throw new Error('synthetic gate failure');
        if (mode === 'skip') return { skipped: true, transient: true, reason: 'role_unknown', job: 'voice-freshness' };
        return { refreshed: 1 };
      },
      intervalMs: DAY_MS,
      pool: 'io',
      priority: 1,
    });
    s.start();

    // `attempts` is the test's own count of executions: runCount only advances for a result, so it
    // cannot be the settle condition for the failing run below.
    s.wake('voice-freshness', 'ok-run');
    t.mock.timers.tick(100);
    await settle(() => attempts === 1 && idle(), 'the run that did work');
    const afterOk = s.getState('voice-freshness');
    assert.equal(afterOk.lastSuccessAt, afterOk.lastFinishedAt, 'work that ran records lastSuccessAt');
    assert.equal(afterOk.consecutiveFailures, 0);

    // A genuine failure first: the skip below must leave its evidence (counters + last error) alone.
    mode = 'fail';
    s.wake('voice-freshness', 'failing-run');
    t.mock.timers.tick(100);
    await settle(() => attempts === 2 && idle(), 'the failing run');
    const afterFail = s.getState('voice-freshness');
    assert.equal(afterFail.consecutiveFailures, 1);
    assert.equal(afterFail.lastError, 'synthetic gate failure');

    // CTM was unreachable for one instant: the placement gate could not be determined -> transient.
    mode = 'skip';
    s.wake('voice-freshness', 'skipped-run');
    t.mock.timers.tick(100);
    await settle(() => attempts === 3 && idle(), 'the skipped run');
    const skipped = s.getState('voice-freshness');

    assert.equal(
      skipped.nextEligibleAt - skipped.lastFinishedAt,
      600_000,
      `a transient skip must re-arm at min(intervalMs, 10 min), not at intervalMs=24h (got ${skipped.nextEligibleAt - skipped.lastFinishedAt}ms)`,
    );
    assert.equal(skipped.skipCount, 1, 'the skip is counted');
    assert.equal(skipped.lastSkipReason, 'role_unknown', 'the skip reason is kept');
    assert.equal(skipped.lastSuccessAt, afterOk.lastSuccessAt, 'a skip is not a success: lastSuccessAt must not move');
    assert.equal(skipped.consecutiveFailures, 1, 'a skip must not touch consecutiveFailures');
    assert.equal(skipped.lastError, 'synthetic gate failure', 'a skip must not clear the last error');
    assert.equal(skipped.runCount, 2, 'runCount keeps counting results (the ok run + the skip), as today');

    await s.shutdown();
  });

  test('a non-transient skip (another node owns the work) advances the full intervalMs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 });
    s.register({
      name: 'reflect',
      run: async () => ({ skipped: true, transient: false, reason: 'member', job: 'reflect' }),
      intervalMs: HOUR_MS,
      pool: 'io',
      priority: 1,
    });
    s.start();
    s.wake('reflect', 'first');
    t.mock.timers.tick(100);
    await settle(() => s.getState('reflect').runCount === 1, 'the skipped run');
    const st = s.getState('reflect');

    assert.equal(st.skipCount, 1);
    assert.equal(st.lastSkipReason, 'member');
    assert.equal(st.lastSuccessAt, null, 'a skip is not a success');
    assert.equal(
      st.nextEligibleAt - st.lastFinishedAt,
      HOUR_MS,
      `a stable "another node owns this" skip keeps today's full interval (got ${st.nextEligibleAt - st.lastFinishedAt}ms)`,
    );
    await s.shutdown();
  });

  test('a transient skip with an interval shorter than SKIP_RETRY_MS re-arms at the interval', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 });
    s.register({
      name: 'voice-feedback',
      run: async () => ({ skipped: true, transient: true, reason: 'role_unknown', job: 'voice-feedback' }),
      intervalMs: 60_000,
      pool: 'io',
      priority: 1,
    });
    s.start();
    s.wake('voice-feedback', 'first');
    t.mock.timers.tick(100);
    await settle(() => s.getState('voice-feedback').runCount === 1, 'the skipped run');
    const st = s.getState('voice-feedback');
    assert.equal(st.nextEligibleAt - st.lastFinishedAt, 60_000, 'min(intervalMs, SKIP_RETRY_MS) never stretches a short interval');
    await s.shutdown();
  });

  // The worker path (lib/scheduler-worker-jobs.js runs memory-consolidation
  // and reflect through `runIfHome`, and spreads the projected result back) must carry the skip to the
  // scheduler unchanged — one policy, whichever route the job took. The fixture below is the REAL
  // projection (`projectSchedulerResult`) of the real skip record, not a hand-written object.
  test('a worker-routed job carries the skip result back to the scheduler unchanged', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const { projectSchedulerResult } = require('../lib/scheduler-worker-jobs');
    const projectedSkip = projectSchedulerResult({ skipped: true, transient: true, reason: 'role_unknown', job: 'reflect' });
    assert.deepEqual(projectedSkip, { skipped: true, transient: true, reason: 'role_unknown', job: 'reflect' }, 'the worker projection keeps the skip fields');
    const requests = [];
    const workerPool = {
      request: async (op, payload) => {
        requests.push({ op, payload });
        return {
          ...projectedSkip,
          _worker_phases: [],
          _worker_envelope: { queue_ms: 1, run_ms: 2, phase_total_ms: 0, unattributed_ms: 2, slot: 1 },
        };
      },
    };
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0, workerPool });
    let localRuns = 0;
    s.register({
      name: 'reflect',
      run: async () => { localRuns += 1; return { ranLocally: true }; },
      intervalMs: DAY_MS,
      worker: true,
      workerJobName: 'reflect',
      pool: 'io',
      priority: 1,
    });
    s.start();
    s.wake('reflect', 'first');
    t.mock.timers.tick(100);
    await settle(() => s.getState('reflect').runCount === 1, 'the worker-routed run');
    const st = s.getState('reflect');

    assert.equal(requests.length, 1, 'the job went through the worker pool');
    assert.equal(requests[0].op, 'scheduler.runJob');
    assert.equal(localRuns, 0, 'the local body must not run for a worker-routed job');
    assert.equal(st.skipCount, 1);
    assert.equal(st.lastSkipReason, 'role_unknown');
    assert.equal(st.lastSuccessAt, null);
    assert.equal(st.nextEligibleAt - st.lastFinishedAt, 600_000);
    await s.shutdown();
  });

  test('a normal result is unaffected: it records lastSuccessAt and advances intervalMs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 });
    s.register({
      name: 'normal',
      run: async () => ({ ok: true }),
      intervalMs: HOUR_MS,
      pool: 'io',
      priority: 1,
    });
    s.start();
    s.wake('normal', 'first');
    t.mock.timers.tick(100);
    await settle(() => s.getState('normal').runCount === 1, 'the normal run');
    const st = s.getState('normal');
    assert.equal(st.lastSuccessAt, st.lastFinishedAt);
    assert.equal(st.skipCount, undefined, 'a job that never skipped has no skip count');
    assert.equal(st.nextEligibleAt - st.lastFinishedAt, HOUR_MS);
    await s.shutdown();
  });

  // The repo also writes a skip as a truthy reason STRING — `{skipped:'flag_off'}`,
  // `{skipped:'no_brain'}`, `{skipped:'no_ctm'}` (memory/route-examples.js, memory/router-calibration.js,
  // memory/writing-pairs.js, memory/voice-feedback.js). Recognising only `skipped === true` made every
  // one of those read as a full success: lastSuccessAt moved, the failure/breaker state was cleared, and
  // the next attempt was deferred a whole interval — the exact defect fixed for the boolean form.
  // The skip STRING is itself the reason (`lastSkipReason`).
  test('a string skip (`{skipped: \'flag_off\'}`) is not a run, keeps failure state and the full interval', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0, jobBreakerEnabled: true });
    // The breaker is a real registry here, so an outcome the skip must NOT record is observable.
    const breakerOutcomes = [];
    const realRecordOutcome = s._jobBreaker.recordOutcome.bind(s._jobBreaker);
    s._jobBreaker.recordOutcome = (name, outcome) => { breakerOutcomes.push({ name, ...outcome }); return realRecordOutcome(name, outcome); };
    let mode = 'fail';
    let attempts = 0;
    const idle = () => s.getState('route-examples-sync').status === 'idle';
    s.register({
      name: 'route-examples-sync',
      run: async () => {
        attempts += 1;
        if (mode === 'fail') throw new Error('synthetic flag read failure');
        if (mode === 'skip') return { skipped: 'flag_off' };
        return { written: 3 };
      },
      intervalMs: HOUR_MS,
      pool: 'io',
      priority: 1,
    });
    s.start();

    // A genuine failure first: the skip below must leave its evidence (counters + last error) alone.
    s.wake('route-examples-sync', 'failing-run');
    t.mock.timers.tick(100);
    await settle(() => attempts === 1 && idle(), 'the failing run');
    const afterFail = s.getState('route-examples-sync');
    assert.equal(afterFail.consecutiveFailures, 1);
    assert.equal(afterFail.lastError, 'synthetic flag read failure');
    assert.equal(afterFail.lastSuccessAt, null);
    assert.equal(breakerOutcomes.length, 1, 'the failing run recorded its breaker outcome');
    assert.equal(breakerOutcomes[0].success, false);

    mode = 'skip';
    s.wake('route-examples-sync', 'skipped-run');
    t.mock.timers.tick(100);
    await settle(() => attempts === 2 && idle(), 'the skipped run');
    const st = s.getState('route-examples-sync');

    assert.equal(st.skipCount, 1, 'the skip is counted');
    assert.equal(st.lastSkipReason, 'flag_off', 'the reason comes from the skip string itself');
    assert.equal(st.lastSuccessAt, null, 'a string skip is not a success: lastSuccessAt must not move');
    assert.equal(st.consecutiveFailures, afterFail.consecutiveFailures, 'a skip must not clear the failure counters');
    assert.equal(st.lastError, 'synthetic flag read failure', 'a skip must not clear the last error');
    assert.equal(
      st.nextEligibleAt - st.lastFinishedAt,
      HOUR_MS,
      `a non-transient string skip advances the full interval (got ${st.nextEligibleAt - st.lastFinishedAt}ms)`,
    );
    assert.equal(st.lastSkipAt, st.lastFinishedAt, 'the skip records its own clock for the staleness reader');
    assert.equal(
      breakerOutcomes.length,
      1,
      'a skip records no breaker outcome — the pre-fix `{success:true}` would have closed an open breaker',
    );
    await s.shutdown();
  });

  // The reader side of that change. A job whose gate is off skips on schedule, so its
  // lastSuccessAt stays null forever — without a skip-aware baseline it would start reading as a job
  // that never succeeded, and /healthz's jobs_stale (CTM's supervisor alert) would trip on a job that
  // is behaving exactly as configured. A skip is a known reason, not a hang.
  test('getJobsStaleness counts a recent skip as progress (a flag-off job is not "stale")', () => {
    const bootAt = 1_700_000_000_000;
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 });
    // Poke _startedAt directly (never start()): this test exercises getJobsStaleness()'s pure
    // computation, so no real tick loop may race a real dispatch against the state set here.
    s._startedAt = bootAt;
    s.register({
      name: 'route-examples-sync',
      run: async () => ({ skipped: 'flag_off' }),
      intervalMs: HOUR_MS,
      pool: 'io',
      priority: 1,
    });
    const job = s._jobs.get('route-examples-sync');
    // Three hourly skips have happened; the only clock such a job ever gets is lastSkipAt.
    job.state.lastSkipAt = bootAt + 3 * HOUR_MS;
    job.state.lastSuccessAt = null;
    const fresh = s.getJobsStaleness({ nowMs: bootAt + 4 * HOUR_MS });
    assert.equal(fresh.count, 0, `a skip one interval ago is progress, not a hang (${JSON.stringify(fresh)})`);

    // With NO clock at all (never ran, never skipped) the same job is still flagged once its first due
    // time is past 3x its interval — the reader did not go blind to a genuine hang.
    job.state.lastSkipAt = null;
    const hung = s.getJobsStaleness({ nowMs: bootAt + 4 * HOUR_MS });
    assert.equal(hung.count, 1, `a job with no progress in 4 intervals is stale (${JSON.stringify(hung)})`);
    assert.equal(hung.worst.name, 'route-examples-sync');
  });
});

// The note-maintenance job drains a backlog in SLICES through the scheduler's
// EXISTING "run again sooner" signal (`_continue` / `_continueDelayMs`, lib/scheduler.js:1633-1645),
// instead of waiting a whole interval between slices. This is the CONSUMER side of that signal; the
// producer side (the job's own result) is asserted in tests/note-dedupe.test.js and
// tests-integration/note-dedupe-job.test.js.
describe('Scheduler _continue: a job that left work asks to come back sooner', () => {
  let previousNetworkClassEnforceContinue;

  before(() => {
    previousNetworkClassEnforceContinue = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
  });

  after(() => {
    if (previousNetworkClassEnforceContinue === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforceContinue;
  });

  async function settle(cond, what) {
    for (let i = 0; i < 500 && !cond(); i++) await flush();
    assert.ok(cond(), `timed out waiting for ${what}`);
  }

  test('a partial run re-arms at lastFinishedAt + _continueDelayMs, far inside its interval', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const intervalMs = 60 * 1000;
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 });
    let runs = 0;
    let mode = 'partial';
    s.register({
      name: 'slice-drain',
      run: async () => {
        runs += 1;
        return mode === 'partial'
          ? { complete: false, sets_done: 2, sets_remaining: 5, _continue: true, _continueDelayMs: 3000 }
          : { complete: true, sets_done: 7, sets_remaining: 0 };
      },
      intervalMs,
      pool: 'maintenance',
      priority: 5,
    });
    s.start();

    s.wake('slice-drain', 'slice-1');
    t.mock.timers.tick(100);
    await settle(() => runs === 1 && s.getState('slice-drain').status === 'idle', 'the first slice');
    const afterPartial = s.getState('slice-drain');
    assert.equal(afterPartial.nextEligibleAt, afterPartial.lastFinishedAt + 3000,
      'the run is re-armed a `_continueDelayMs` later, not an interval later');
    assert.ok(afterPartial.nextEligibleAt - afterPartial.lastFinishedAt < intervalMs,
      'the backlog drains in slices inside ONE interval');

    // The next slice runs a moment later, and a COMPLETE run waits for its interval again.
    mode = 'complete';
    t.mock.timers.tick(3100);
    await settle(() => runs === 2 && s.getState('slice-drain').status === 'idle', 'the second slice');
    const afterComplete = s.getState('slice-drain');
    assert.equal(afterComplete.nextEligibleAt, afterComplete.lastFinishedAt + intervalMs,
      'a complete run goes back to the interval');

    const runsAfterSettling = runs;
    t.mock.timers.tick(20 * 1000); // still inside the interval: no third run
    await flush();
    assert.equal(runs, runsAfterSettling, 'nothing re-arms a finished job early');
  });
});
