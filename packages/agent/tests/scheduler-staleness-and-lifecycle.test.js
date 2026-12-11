'use strict';
// Split out of tests/scheduler.test.js: this
// half (watchdog timeout through singleton) covers the watchdog, shutdown and
// the getJobsStaleness staleness math. A test that would otherwise wait
// out the scheduler's own tick loop drives it with t.mock.timers instead; no
// verdict in this file reads a duration. See
// tests/scheduler-dispatch-and-wake.test.js for the dispatch/wake half.
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../lib/scheduler');
const runtimeHealth = require('../lib/runtime-health');
const crashLoop = require('../lib/scheduler-crash-loop-breaker');

// Helper: wait for N ms
const wait = (ms) => new Promise(r => setTimeout(r, ms));

// flush() awaits a REAL (unmocked) setImmediate: Node runs it only once the
// current microtask queue is empty, which is what a mock-timers test needs
// between `t.mock.timers.tick()` and its next assertion (or the next tick()) to
// let a job's async dispatch chain (lib/scheduler.js's _dispatch(), at least one
// `await` before the status flips back to 'idle') settle.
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

  describe('watchdog timeout', () => {
    it('force-resets a stuck job', async () => {
      const oldDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      runtimeHealth._resetForTests();
      let started = false;
      let startedResolve;
      const startedPromise = new Promise((resolve) => { startedResolve = resolve; });
      let releaseRun;
      const runGate = new Promise((resolve) => { releaseRun = resolve; });
      const timedOut = new Promise((resolve) => {
        scheduler.on('jobTimeout', (name) => { if (name === 'stuck') resolve(); });
      });
      try {
        scheduler.register(makeJob('stuck', {
          intervalMs: 60000, // long interval so it doesn't re-dispatch after reset
          timeoutMs: 100,
          run: async () => {
            started = true;
            startedResolve();
            // A test-held gate, not a sleep: the run has to still be in flight
            // when the real watchdog fires, and the test releases it afterwards.
            await runGate;
            return {};
          },
        }));
        scheduler.start();
        await startedPromise;
        assert.equal(started, true);
        assert.equal(scheduler.getState('stuck').status, 'running');

        // Await the watchdog's jobTimeout event instead of a fixed sleep.
        await timedOut;
        const state = scheduler.getState('stuck');
        assert.equal(state.status, 'idle', 'Stuck job should be force-reset to idle');
        assert.equal(state.lastError, 'watchdog timeout');
        assert.equal(state.errorCount, 1);
        assert.equal(
          runtimeHealth.snapshot().active.some((op) => op.name === 'scheduler.job.stuck'),
          false,
          'watchdog reset should close the active runtime operation'
        );
      } finally {
        releaseRun(); // let the orphaned run settle before the file moves on
        await flush();
        runtimeHealth._resetForTests();
        if (oldDiagnostics === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
        else process.env.MEMDA_RUNTIME_DIAGNOSTICS = oldDiagnostics;
      }
    });
  });

  describe('self-stopping jobs', () => {
    it('unregisters a job that returns _done: true', async () => {
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'backfill') resolve(); });
      });
      scheduler.register(makeJob('backfill', {
        intervalMs: 10,
        run: async () => ({ _done: true, classified: 0 }),
      }));
      scheduler.start();
      // jobComplete fires synchronously before the self-stop unregister, so
      // by the time this resolves the unregister has already happened.
      await completed;
      assert.equal(scheduler.getState('backfill'), null, 'Job should be unregistered after _done');
    });
  });

  describe('shouldRun guard', () => {
    it('skips job when shouldRun returns false', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let ran = false;
      let enabled = false;
      scheduler.register(makeJob('guarded', {
        intervalMs: 10,
        shouldRun: () => enabled,
        run: async () => { ran = true; return {}; },
      }));
      scheduler.start();
      // FAKE: the tick loop is the production timer this test waits
      // on. Advance a fake clock over twelve of the job's 10 ms intervals —
      // shouldRun is false on every one of them, so no real delay is read.
      t.mock.timers.tick(120);
      await flush();
      assert.equal(ran, false, 'Job should not run when shouldRun returns false');

      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'guarded') resolve(); });
      });
      enabled = true;
      t.mock.timers.tick(120);
      await flush();
      await completed;
      assert.equal(ran, true, 'Job should run when shouldRun returns true');
    });
  });

  describe('staggered startup', () => {
    it('delays first run by startDelayMs', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let ran = false;
      scheduler.register(makeJob('delayed', {
        intervalMs: 10,
        startDelayMs: 200,
        run: async () => { ran = true; return {}; },
      }));
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'delayed') resolve(); });
      });
      scheduler.start();
      // FAKE: 120 ms of fake ticks stay inside the job's 200 ms start
      // delay, so the job is still not due — no real delay is read.
      t.mock.timers.tick(120);
      await flush();
      assert.equal(ran, false, 'Job should not have run yet');
      t.mock.timers.tick(200);
      await flush();
      await completed;
      assert.equal(ran, true, 'Job should have run after delay');
    });
  });

  describe('callbacks', () => {
    it('calls onResult on success', async () => {
      let captured = null;
      let resolveCaptured;
      const capturedPromise = new Promise((resolve) => { resolveCaptured = resolve; });
      scheduler.register(makeJob('test', {
        intervalMs: 10,
        run: async () => ({ value: 42 }),
        onResult: (r) => { captured = r; resolveCaptured(); },
      }));
      scheduler.start();
      await capturedPromise;
      assert.deepEqual(captured, { value: 42 });
      // getState should NOT include lastResult (it can be large)
      const state = scheduler.getState('test');
      assert.equal(state.lastResult, undefined, 'lastResult should be excluded from getState');
    });

    it('calls onError on failure', async () => {
      let captured = null;
      let resolveCaptured;
      const capturedPromise = new Promise((resolve) => { resolveCaptured = resolve; });
      scheduler.register(makeJob('test', {
        intervalMs: 10,
        run: async () => { throw new Error('boom'); },
        onError: (e) => { captured = e.message; resolveCaptured(); },
      }));
      scheduler.start();
      await capturedPromise;
      assert.equal(captured, 'boom');
      assert.ok(scheduler.getState('test').errorCount >= 1, 'Should have at least 1 error');
    });
  });

  describe('shutdown', () => {
    it('stops the tick loop', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      scheduler.register(makeJob('test', { intervalMs: 10, run: async () => ({}) }));
      scheduler.start();
      // FAKE: the tick loop is the production timer. Run it for a
      // while on a fake clock, stop it, then advance the same clock past twelve
      // more intervals — no run may appear, and no real delay is read.
      t.mock.timers.tick(80);
      await flush();
      await scheduler.shutdown();
      const countBefore = scheduler.getState('test')?.runCount || 0;
      t.mock.timers.tick(120);
      await flush();
      const countAfter = scheduler.getState('test')?.runCount || 0;
      assert.equal(countBefore, countAfter, 'No more runs after shutdown');
    });

    it('waits for in-flight jobs', async () => {
      let finished = false;
      let started;
      const startedPromise = new Promise((resolve) => { started = resolve; });
      let runDone;
      const runDonePromise = new Promise((resolve) => { runDone = resolve; });
      let releaseRun;
      const runGate = new Promise((resolve) => { releaseRun = resolve; });
      scheduler.register(makeJob('slow', {
        intervalMs: 10,
        run: async () => { started(); await runGate; finished = true; runDone(); return {}; },
      }));
      scheduler.start();
      await startedPromise; // let it start
      // The run is now in flight and only the test can release it, so the order
      // in which these two promises settle is the structural proof that
      // shutdown() did not resolve while the job was still running.
      const settled = [];
      const shutdownPromise = scheduler.shutdown().then(() => { settled.push('shutdown'); });
      releaseRun();
      await runDonePromise;
      assert.deepEqual(settled, [], 'shutdown() must resolve only after the in-flight job finished');
      await shutdownPromise;
      assert.equal(finished, true, 'Should have waited for in-flight job');
    });

    it('resets queued jobs to idle', async () => {
      scheduler = new Scheduler({ tickMs: 30, pools: { test: 1 }, shutdownTimeoutMs: 500, minRefireGapMs: 0 });
      let releaseRun;
      const runGate = new Promise((resolve) => { releaseRun = resolve; });
      scheduler.register(makeJob('running', {
        pool: 'test', intervalMs: 10, priority: 1,
        run: () => runGate,
      }));
      scheduler.register(makeJob('queued', {
        pool: 'test', intervalMs: 10, priority: 2,
        run: async () => ({}),
      }));
      // The in-flight run is released by shutdown's own first event, so the
      // only wait left is the production force-close hold, never a test delay.
      scheduler.on('shuttingDown', () => releaseRun());
      scheduler.start();
      // One production tick, synchronously: 'running' takes the pool's single
      // slot and 'queued' is queued. Asserted here because the tick loop resets
      // queued→idle at the start of every later tick.
      scheduler._tick();
      assert.equal(scheduler.getState('running').status, 'running');
      assert.equal(scheduler.getState('queued').status, 'queued');
      await scheduler.shutdown();
      // After shutdown, queued should be idle
      const state = scheduler.getState('queued');
      assert.ok(state.status === 'idle', 'Queued job should be reset to idle');
    });
  });

  describe('getState and getPoolState', () => {
    it('returns all jobs state', () => {
      scheduler.register(makeJob('a', { pool: 'llm', intervalMs: 100 }));
      scheduler.register(makeJob('b', { pool: 'io', intervalMs: 200 }));
      const state = scheduler.getState();
      assert.ok('a' in state);
      assert.ok('b' in state);
      assert.equal(state.a.intervalMs, 100);
      assert.equal(state.a.pool, 'llm');
    });

    it('returns pool utilization', () => {
      scheduler.register(makeJob('a', { pool: 'llm', intervalMs: 100 }));
      const pools = scheduler.getPoolState();
      assert.ok('llm' in pools);
      assert.equal(pools.llm.max, 2);
      assert.deepEqual(pools.llm.active, []);
    });
  });

  describe('getJobsStaleness', () => {
    it('reports zero when every job succeeded recently relative to its own interval', () => {
      scheduler.register(makeJob('fresh', { intervalMs: 1000 }));
      const job = scheduler._jobs.get('fresh');
      job.state.lastSuccessAt = Date.now() - 500; // well under 3x interval (3000ms)
      const result = scheduler.getJobsStaleness();
      assert.equal(result.count, 0);
      assert.equal(result.worst, null);
    });

    it('flags a job whose time-since-last-success exceeds 3x its interval, with count + worst offender', () => {
      scheduler.register(makeJob('ok', { intervalMs: 1000 }));
      scheduler.register(makeJob('stale-a', { intervalMs: 1000 }));
      scheduler.register(makeJob('stale-b', { intervalMs: 2000 }));
      const now = Date.now();
      scheduler._jobs.get('ok').state.lastSuccessAt = now - 500;
      // stale-a: 3x1000=3000ms threshold, age 5000ms -> over by 2000ms
      scheduler._jobs.get('stale-a').state.lastSuccessAt = now - 5000;
      // stale-b: 3x2000=6000ms threshold, age 20000ms -> over by 14000ms (worse)
      scheduler._jobs.get('stale-b').state.lastSuccessAt = now - 20000;

      const result = scheduler.getJobsStaleness({ nowMs: now });
      assert.equal(result.count, 2);
      assert.ok(result.worst);
      assert.equal(result.worst.name, 'stale-b');
      assert.equal(result.worst.threshold_ms, 6000);
    });

    // lastFinishedAt must NEVER be used as the
    // staleness baseline — it updates on a FAILED run too, so a job that
    // fails every single time would otherwise refresh its own "reference"
    // point forever and never go stale. A job with no recorded success uses
    // the scheduler's own boot time as its baseline instead.
    it('a job that runs on schedule and FAILS every time is flagged stale once 3x its interval has elapsed since boot', () => {
      // Poke _startedAt directly (rather than calling scheduler.start(),
      // which would kick off the real tick loop and race a real dispatch of
      // the default "succeeds" stub against this test's manual state) —
      // this test is exercising getJobsStaleness()'s pure computation only.
      const bootAt = 1_700_000_000_000;
      scheduler._startedAt = bootAt;
      scheduler.register(makeJob('always-fails', { intervalMs: 1000 }));
      const job = scheduler._jobs.get('always-fails');
      // Simulates several failed runs: lastFinishedAt keeps advancing on
      // every attempt, but lastSuccessAt is NEVER set (every run failed).
      job.state.lastFinishedAt = bootAt + 2900;
      job.state.consecutiveFailures = 3;
      job.state.lastSuccessAt = null;

      // Still within the 3x1000=3000ms boot grace -> not yet stale.
      assert.equal(scheduler.getJobsStaleness({ nowMs: bootAt + 2999 }).count, 0);
      // Past the boot-time threshold -> stale, regardless of how recently
      // (and how often) it has merely been ATTEMPTED.
      const result = scheduler.getJobsStaleness({ nowMs: bootAt + 3001 });
      assert.equal(result.count, 1);
      assert.equal(result.worst.name, 'always-fails');
    });

    it('a job that has never run yet gets the same boot-time grace as a chronically-failing one', () => {
      const bootAt = 1_700_000_000_000;
      scheduler._startedAt = bootAt;
      scheduler.register(makeJob('never-ran', { intervalMs: 1000 }));
      // Within the 3x1000=3000ms boot grace -> not stale (just hasn't had
      // its first chance to run yet).
      const result = scheduler.getJobsStaleness({ nowMs: bootAt + 2000 });
      assert.equal(result.count, 0);
      assert.equal(result.worst, null);
    });

    it('an unstarted scheduler (no _startedAt) never falsely reports maximal staleness', () => {
      // No scheduler.start() call — this._startedAt stays null. Guards
      // against the Number(null)===0 coercion trap (see code comment).
      scheduler.register(makeJob('never-ran', { intervalMs: 1000 }));
      const result = scheduler.getJobsStaleness();
      assert.equal(result.count, 0);
      assert.equal(result.worst, null);
    });

    it('respects a custom multiplier', () => {
      scheduler.register(makeJob('borderline', { intervalMs: 1000 }));
      const now = Date.now();
      scheduler._jobs.get('borderline').state.lastSuccessAt = now - 2500;
      assert.equal(scheduler.getJobsStaleness({ nowMs: now, multiplier: 3 }).count, 0);
      assert.equal(scheduler.getJobsStaleness({ nowMs: now, multiplier: 2 }).count, 1);
    });

    it('entries name stale jobs worst-first (≤16), same order as names', () => {
      const now = Date.now();
      for (let i = 0; i < 20; i += 1) scheduler.register(makeJob(`job-${i}`, { intervalMs: 1000 }));
      for (let i = 0; i < 20; i += 1) scheduler._jobs.get(`job-${i}`).state.lastSuccessAt = now - (5000 + i * 1000);
      const r = scheduler.getJobsStaleness({ nowMs: now });
      assert.equal(r.count, 20);
      assert.equal(r.entries.length, 16, 'capped at 16');
      assert.deepEqual(r.names, r.entries.map((e) => e.name), 'names mirrors entries');
      assert.equal(r.worst.name, 'job-19'); assert.equal(r.entries[0].name, 'job-19', 'worst first');
      assert.equal(r.entries[15].name, 'job-4', 'the 16th worst, still in order');
      assert.ok(r.entries.every((e) => typeof e.age_ms === 'number' && e.threshold_ms === 3000));
      assert.deepEqual(new Scheduler({ tickMs: 50, shutdownTimeoutMs: 500, minRefireGapMs: 0 }).getJobsStaleness(), { count: 0, worst: null, names: [], entries: [] });
    });
  });

  // The crash-loop breaker
  // (lib/scheduler-crash-loop-breaker.js) withholds a job whose previous daemon died
  // mid-run. Its contract is a BOUNDED backoff ("doubles per consecutive died-mid-run
  // boot ... capped at 24 h ... The counter resets on the next run that completes normally"),
  // but recoverCrashedMidRunJobs() re-anchored its hold to `now + backoff` at EVERY boot (and
  // rewrote the marker entry with pid:null, so the next boot read "no new death"), so on a box
  // that restarts more often than the backoff the job was never eligible — a livelock, not a
  // bound. The fix stores the hold as an ABSOLUTE `held_until` in the marker entry, re-applies
  // that same deadline on later boots, and RELEASES the job once the deadline has passed while
  // KEEPING the entry so its `count` survives to escalate a later death (a normal run clears it
  // via markEnded, resetting the ladder — exactly the header's contract). A legacy entry with no
  // `held_until` was already withheld for at least one boot, so it is treated as elapsed and
  // released at once rather than held another cycle. Each pin below fails on the pre-fix breaker.
  describe('crash-loop hold is bounded by a stored deadline', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const T0 = 1_700_000_000_000;

    // Minimal persistBrain: just kv_store, which is all the breaker touches.
    function kvBrain(initial = {}) {
      const kv = new Map(Object.entries(initial));
      return {
        kv,
        getKv: (k) => (kv.has(k) ? kv.get(k) : null),
        setKv: (k, v) => { kv.set(k, v); },
      };
    }

    function markerEntry(brain, name) {
      const parsed = JSON.parse(brain.kv.get(crashLoop.KV_KEY) || '{}');
      return parsed[name];
    }

    function dailyJob(name) {
      return { descriptor: { name, intervalMs: DAY_MS }, state: { nextEligibleAt: 0 } };
    }

    it('anchors the hold once; later boots before the deadline never push next_eligible_at out', () => {
      const name = 'daily-llm-job';
      const brain = kvBrain({
        [crashLoop.KV_KEY]: JSON.stringify({ [name]: { pid: 999999, started_at: T0 - 60000, count: 0 } }),
      });
      const job = dailyJob(name);
      const jobs = new Map([[name, job]]);

      const withheld = crashLoop.recoverCrashedMidRunJobs({ brain, jobs, pid: 111, now: T0 });
      assert.equal(withheld.has(name), true, 'a died-mid-run job is withheld on the boot that finds it');
      const deadline = job.state.nextEligibleAt;
      assert.ok(deadline > T0, 'the hold pushes next_eligible_at into the future');
      assert.equal(markerEntry(brain, name).held_until, deadline, 'the marker stores the absolute deadline');

      // Five later boots, no new death, all strictly before the deadline.
      for (let i = 1; i <= 5; i += 1) {
        const later = deadline - 1000 * i;
        crashLoop.recoverCrashedMidRunJobs({ brain, jobs, pid: 200 + i, now: later });
        assert.equal(
          job.state.nextEligibleAt, deadline,
          `boot ${i} inside the hold must re-apply the SAME deadline, not now + backoff`,
        );
      }
      assert.equal(markerEntry(brain, name).held_until, deadline, 'the stored deadline is unchanged by later boots');
    });

    it('releases the job but KEEPS the entry (count preserved) after the deadline, so a further death escalates', () => {
      const name = 'daily-llm-job';
      const brain = kvBrain({
        [crashLoop.KV_KEY]: JSON.stringify({ [name]: { pid: 999999, started_at: T0 - 60000, count: 0 } }),
      });
      const job = dailyJob(name);
      const jobs = new Map([[name, job]]);

      crashLoop.recoverCrashedMidRunJobs({ brain, jobs, pid: 111, now: T0 });
      const deadline = job.state.nextEligibleAt; // T0 + one interval (count 1)
      assert.equal(markerEntry(brain, name).count, 1);

      const withheld = crashLoop.recoverCrashedMidRunJobs({ brain, jobs, pid: 222, now: deadline + 1 });
      assert.equal(withheld.has(name), false, 'an elapsed hold no longer withholds the job');
      const kept = markerEntry(brain, name);
      assert.ok(kept, 'the entry survives the elapsed hold so its count can escalate a later death');
      assert.equal(kept.count, 1, 'the count is preserved, not reset, by the elapsed hold');
      assert.equal(kept.held_until, deadline, 'the past deadline is kept as-is');

      // The released job runs (markStarted records the live pid, preserving count), then dies mid-run.
      crashLoop.markStarted(brain, name, { pid: 555, now: deadline + 2, intervalMs: DAY_MS });
      assert.equal(markerEntry(brain, name).count, 1, 'markStarted preserves the count across a normal run');

      const job2 = dailyJob(name);
      const jobs2 = new Map([[name, job2]]);
      const diedBoot = crashLoop.recoverCrashedMidRunJobs({ brain, jobs: jobs2, pid: 666, now: deadline + 3 });
      assert.equal(diedBoot.has(name), true, 'a further mid-run death is withheld again');
      assert.equal(markerEntry(brain, name).count, 2, 'the count escalates to the next rung');
      assert.equal(
        job2.state.nextEligibleAt, (deadline + 3) + crashLoop.backoffMs(DAY_MS, 2),
        'the new hold uses backoff for count+1, not the first rung',
      );
    });

    it('treats a legacy marker (no deadline) as already elapsed — released at once, count kept', () => {
      const name = 'daily-llm-job';
      // A withheld job with no held_until, held ~11 days. On deploy it must release at once,
      // not be held up to another 24 h.
      const brain = kvBrain({
        [crashLoop.KV_KEY]: JSON.stringify({ [name]: { pid: null, started_at: null, count: 1 } }),
      });
      const job = dailyJob(name);
      const jobs = new Map([[name, job]]);

      const withheld = crashLoop.recoverCrashedMidRunJobs({ brain, jobs, pid: 111, now: T0 });
      assert.equal(withheld.has(name), false, 'a legacy entry is released on the first boot after deploy');
      assert.equal(job.state.nextEligibleAt, 0, 'the released job is not pushed out');
      const entry = markerEntry(brain, name);
      assert.ok(entry, 'the entry is kept so its count survives');
      assert.equal(entry.count, 1, 'the count is preserved');
      assert.equal(entry.held_until, T0, 'held_until is recorded as now, so the release is visible on disk');

      const again = crashLoop.recoverCrashedMidRunJobs({ brain, jobs, pid: 222, now: T0 + 1000 });
      assert.equal(again.has(name), false, 'the job stays released on a later boot');
    });

    it('getJobsStaleness end to end: the livelock is gone — the held job is released and runs, not masked', () => {
      const name = 'daily-llm-job';
      const brain = kvBrain({
        [crashLoop.KV_KEY]: JSON.stringify({ [name]: { pid: 424242, started_at: T0 - 60000, count: 0 } }),
      });
      const s = new Scheduler({ tickMs: 50, shutdownTimeoutMs: 500, minRefireGapMs: 0, persistJobState: true, persistBrain: brain });
      s.register(makeJob(name, { intervalMs: DAY_MS }));
      s._startedAt = T0 - 10 * DAY_MS; // no success for 10 days: a still-withheld job must read stale
      const job = s._jobs.get(name);

      // Boot every 12 h for 3 simulated days — restarted far more often than the 1-day hold
      // (a box can restart many times in one day). Hydration remounts next_eligible_at per boot.
      let releasedAt = -1;
      for (let i = 0; i <= 6; i += 1) {
        const nowMs = T0 + i * (DAY_MS / 2);
        job.state.nextEligibleAt = 0;
        const withheld = crashLoop.recoverCrashedMidRunJobs({ brain, jobs: s._jobs, pid: 3000 + i, now: nowMs });
        if (!withheld.has(name)) { releasedAt = i; break; }
      }
      assert.ok(releasedAt >= 1, 'the hold must eventually elapse instead of re-anchoring on every boot');

      // The released job runs; a successful run advances its success clock (scheduler.js sets lastSuccessAt).
      job.state.lastSuccessAt = T0 + releasedAt * (DAY_MS / 2);

      const sample = s.getJobsStaleness({ nowMs: T0 + 3 * DAY_MS });
      assert.equal(sample.count, 0, `the job that ran after its hold elapsed must not be stale: ${JSON.stringify(sample)}`);
      assert.deepEqual(sample.names, []);
    });
  });

  // Staleness must be judged against the cadence the
  // scheduler can actually DELIVER, not the interval the descriptor asks for. On a
  // 5000 ms tick, brain-join-import (intervalMs 2000, pool 'maintenance',
  // lane 2) shares its size-1 pool with brain-clock-seed (5000 ms), so it is dispatched
  // on every OTHER tick: 10000 ms between finishes. A 3 x 2000 = 6000 ms
  // threshold therefore called every healthy gap stale (e.g. "1 stale job (worst: <name>)").
  // getJobsStaleness()/_overdueRatio() now use the job's EFFECTIVE
  // interval max(intervalMs, 2 x tickMs) — this block is the regression pin for that.
  describe('dispatch-cadence floor for sub-tick jobs', () => {
    const TICK_MS = 5000;
    const BOOT_AT = 1_700_000_000_000;
    const DAY_MS = 24 * 60 * 60 * 1000;

    function productionTickScheduler() {
      return new Scheduler({ tickMs: TICK_MS, pools: { maintenance: 1 }, minRefireGapMs: 2000 });
    }

    function maintenanceJob(name, intervalMs, extra = {}) {
      return {
        name,
        intervalMs,
        pool: 'maintenance',
        lane: 2,
        priority: 11,
        networkClass: 'local',
        run: async () => ({ ok: true }),
        ...extra,
      };
    }

    it('the brain-join-import shape is never stale, sampled independently of the tick grid', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: BOOT_AT });
      const sched = productionTickScheduler();
      sched.register(maintenanceJob('brain-clock-seed', 5000));
      sched.register(maintenanceJob('brain-join-import', 2000, { startDelayMs: 75000 }));
      sched.register(maintenanceJob('brain-retention', DAY_MS));
      sched.register(maintenanceJob('daily-backup', DAY_MS));
      sched.register(maintenanceJob('helper-rules-probe', DAY_MS));
      const job = sched._jobs.get('brain-join-import');
      const gaps = [];
      const samples = [];
      let last = null;
      sched.start();
      try {
        for (let i = 1; i <= 40; i += 1) {
          t.mock.timers.tick(TICK_MS);
          await flush();
          if (job.state.lastSuccessAt === null) continue;
          if (last !== null && job.state.lastSuccessAt !== last) gaps.push(job.state.lastSuccessAt - last);
          last = job.state.lastSuccessAt;
          // An INDEPENDENT 5 s healthz sampler: its own phase (2.5 s off the tick grid),
          // exactly how the incident was measured — the point is it samples BETWEEN runs.
          samples.push(sched.getJobsStaleness({ nowMs: BOOT_AT + i * TICK_MS + 2500 }));
        }
      } finally {
        await sched.shutdown();
      }
      assert.ok(job.state.runCount >= 10, `expected >= 10 completed cycles, got ${job.state.runCount}`);
      assert.ok(samples.length >= 10, `expected >= 10 samples, got ${samples.length}`);
      // The delivered cadence is pool-bound, in whole ticks — 2 ticks for this job.
      assert.ok(gaps.length >= 9, `expected >= 9 measured gaps, got ${gaps.length}`);
      assert.ok(gaps.every((g) => g > 0 && g % TICK_MS === 0), `gaps must be whole ticks: ${gaps.join(',')}`);
      assert.ok(Math.max(...gaps) <= 2 * TICK_MS, `a healthy poller must never wait more than 2 ticks: ${gaps.join(',')}`);
      for (const [i, s] of samples.entries()) {
        assert.equal(s.count, 0, `sample ${i} reported stale: ${JSON.stringify(s)}`);
        assert.deepEqual(s.names, [], `sample ${i} named stale jobs: ${JSON.stringify(s.names)}`);
      }
    });

    it('the same job IS stale within 35 s once its runs stop succeeding', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: BOOT_AT });
      let failing = false;
      const sched = productionTickScheduler();
      sched.register(maintenanceJob('brain-clock-seed', 5000));
      sched.register(maintenanceJob('brain-join-import', 2000, {
        startDelayMs: 75000,
        run: async () => {
          if (failing) throw new Error('brain-join step failed');
          return { ok: true };
        },
      }));
      const job = sched._jobs.get('brain-join-import');
      sched.start();
      let staleAfterMs = null;
      try {
        // Its first run is due 75 s after boot (15 ticks) and the pool is round-robin.
        for (let i = 0; i < 40 && job.state.runCount < 2; i += 1) {
          t.mock.timers.tick(TICK_MS);
          await flush();
        }
        assert.ok(job.state.lastSuccessAt !== null, 'the job must have succeeded before it starts failing');
        const lastSuccess = job.state.lastSuccessAt;
        // 3 x max(intervalMs 2000, 2 x tickMs 5000) = 30000; the verdict is only taken on a
        // tick, so the bound is threshold + one tick = 35000 ms after the last success. The
        // pool-mate poller keeps succeeding, so any stale count here is this job's.
        const thresholdMs = 3 * 2 * TICK_MS;
        failing = true;
        for (let i = 0; i < 12; i += 1) {
          t.mock.timers.tick(TICK_MS);
          await flush();
          const ageMs = Date.now() - lastSuccess;
          const staleness = sched.getJobsStaleness();
          if (ageMs <= thresholdMs) {
            assert.equal(staleness.count, 0, `age ${ageMs} ms <= threshold ${thresholdMs} ms must not read stale: ${JSON.stringify(staleness)}`);
          } else if (staleAfterMs === null) {
            staleAfterMs = ageMs;
            assert.ok(
              staleness.names.includes('brain-join-import'),
              `expected brain-join-import among stale names, got ${JSON.stringify(staleness)}`,
            );
          }
        }
      } finally {
        await sched.shutdown();
      }
      assert.ok(staleAfterMs !== null, 'a job whose runs stopped succeeding must go stale');
      const boundMs = 3 * 2 * TICK_MS + TICK_MS;
      assert.ok(staleAfterMs <= boundMs, `stale must be reported within ${boundMs} ms of the last success, got ${staleAfterMs}`);
    });

    it('a long-interval job keeps exactly its own threshold', () => {
      const sched = new Scheduler({ tickMs: TICK_MS });
      sched.register(makeJob('daily-backup', { intervalMs: 600000 }));
      const job = sched._jobs.get('daily-backup');
      const now = Date.now();
      job.state.lastSuccessAt = now - 600000 * 3;
      assert.equal(sched.getJobsStaleness({ nowMs: now }).count, 0, 'exactly 3 x its own interval is not stale');
      const result = sched.getJobsStaleness({ nowMs: now + 1 });
      assert.equal(result.count, 1);
      assert.equal(result.worst.name, 'daily-backup');
      assert.equal(result.worst.threshold_ms, 1800000);
    });
  });

  describe('worker-thread offload', () => {
    it('runs registered worker jobs through the worker pool and records phase metrics', async () => {
      const oldDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      const oldPerfLogs = process.env.MEMDA_PERF_LOGS;
      process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      process.env.MEMDA_PERF_LOGS = '0';
      const calls = [];
      let completedResult = null;
      const fakeWorkerPool = {
        async request(op, payload, options) {
          calls.push({ op, payload, options });
          return {
            ok: true,
            _worker_phases: [{ name: 'fixture.phase', duration_ms: 17 }],
            _worker_envelope: {
              queue_ms: 23,
              run_ms: 61,
              phase_total_ms: 17,
              unattributed_ms: 44,
              slot: 2,
            },
          };
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, workers: [{ ready: true }] };
        },
        async close() {},
      };
      try {
        scheduler = new Scheduler({
          tickMs: 30,
          minRefireGapMs: 0,
          workerPool: fakeWorkerPool,
          workerJobs: ['worker-job'],
        });
        const completed = new Promise((resolve) => {
          scheduler.on('jobComplete', (name, result) => {
            if (name === 'worker-job') { completedResult = result; resolve(); }
          });
        });
        scheduler.register(makeJob('worker-job', {
          intervalMs: 10,
          run: async () => { throw new Error('local job should not run'); },
        }));

        scheduler._tick();
        await completed;

        assert.equal(calls.length, 1);
        assert.equal(calls[0].op, 'scheduler.runJob');
        assert.equal(calls[0].payload.jobName, 'worker-job');
        assert.equal(calls[0].options.heavy, true);
        assert.equal(calls[0].options.criticality, 'background');
        assert.equal(completedResult.ok, true);
        const state = scheduler.getState('worker-job');
        assert.equal(state.completedOnce, true);
        assert.equal(scheduler.getPoolState().worker_threads.name, 'fake-runtime');
        const jobMetrics = scheduler.getMetrics().jobs.find((job) => job.name === 'worker-job');
        assert.equal(jobMetrics.lastMeta.worker_used, true);
        assert.equal(typeof jobMetrics.lastMeta.worker_request_ms, 'number');
        assert.equal(jobMetrics.lastMeta.worker_phase_count, 1);
        assert.equal(jobMetrics.lastMeta.worker_phase_total_ms, 17);
        assert.equal(jobMetrics.lastMeta.worker_queue_ms, 23);
        assert.equal(jobMetrics.lastMeta.worker_run_ms, 61);
        assert.equal(jobMetrics.lastMeta.worker_unattributed_ms, 44);
        assert.equal(jobMetrics.lastMeta.worker_slot, 2);
        assert.equal(jobMetrics.lastMeta.worker_slowest_phase, 'worker.unattributed');
        assert.equal(jobMetrics.lastMeta.worker_slowest_phase_ms, 44);
      } finally {
        if (oldDiagnostics === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
        else process.env.MEMDA_RUNTIME_DIAGNOSTICS = oldDiagnostics;
        if (oldPerfLogs === undefined) delete process.env.MEMDA_PERF_LOGS;
        else process.env.MEMDA_PERF_LOGS = oldPerfLogs;
      }
    });

    it('fails closed when a heavy worker job cannot be dispatched', async () => {
      const oldDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      const oldPerfLogs = process.env.MEMDA_PERF_LOGS;
      process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      process.env.MEMDA_PERF_LOGS = '0';
      let localRuns = 0;
      let completedResult = null;
      const fakeWorkerPool = {
        async request() {
          const err = new Error('worker unavailable');
          err.code = 'WORKER_UNAVAILABLE';
          throw err;
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, workers: [{ ready: false }] };
        },
        async close() {},
      };
      try {
        scheduler = new Scheduler({
          tickMs: 30,
          minRefireGapMs: 0,
          workerPool: fakeWorkerPool,
          workerJobs: ['fallback-job'],
        });
        scheduler.on('jobComplete', (name, result) => {
          if (name === 'fallback-job') completedResult = result;
        });
        const errored = new Promise((resolve) => {
          scheduler.on('jobError', (name) => { if (name === 'fallback-job') resolve(); });
        });
        scheduler.register(makeJob('fallback-job', {
          intervalMs: 10,
          run: async () => {
            localRuns += 1;
            return { local: true };
          },
        }));

        scheduler._tick();
        await errored;

        assert.equal(localRuns, 0);
        const state = scheduler.getState('fallback-job');
        assert.equal(state.completedOnce, false);
        assert.equal(state.errorCount, 1);
        assert.equal(completedResult, null);
        const jobMetrics = scheduler.getMetrics().jobs.find((job) => job.name === 'fallback-job');
        assert.equal(jobMetrics.lastMeta.worker_requested, true);
        assert.equal(jobMetrics.lastMeta.worker_fallback, false);
        assert.equal(jobMetrics.lastMeta.worker_error, 'WORKER_UNAVAILABLE');
      } finally {
        if (oldDiagnostics === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
        else process.env.MEMDA_RUNTIME_DIAGNOSTICS = oldDiagnostics;
        if (oldPerfLogs === undefined) delete process.env.MEMDA_PERF_LOGS;
        else process.env.MEMDA_PERF_LOGS = oldPerfLogs;
      }
    });

    it('rejects local fallback for heavy worker descriptors even when explicitly requested', async () => {
      let localRuns = 0;
      const fakeWorkerPool = {
        async request() {
          const err = new Error('worker unavailable');
          err.code = 'WORKER_UNAVAILABLE';
          throw err;
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, workers: [{ ready: false }] };
        },
        async close() {},
      };
      scheduler = new Scheduler({
        tickMs: 30,
        minRefireGapMs: 0,
        workerPool: fakeWorkerPool,
        workerJobs: ['heavy-no-fallback'],
      });
      const errored = new Promise((resolve) => {
        scheduler.on('jobError', (name) => { if (name === 'heavy-no-fallback') resolve(); });
      });
      scheduler.register(makeJob('heavy-no-fallback', {
        intervalMs: 10,
        workerFallbackLocal: true,
        workerFallbackClass: 'constant-time',
        workerFallbackLedgerId: 'CONTROL_ONLY',
        run: async () => {
          localRuns += 1;
          return { local: true };
        },
      }));

      scheduler._tick();
      await errored;

      assert.equal(localRuns, 0);
      assert.equal(scheduler.getState('heavy-no-fallback').errorCount, 1);
    });

    it('does not fall back locally when a worker-backed job fails inside the worker', async () => {
      const oldDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      const oldPerfLogs = process.env.MEMDA_PERF_LOGS;
      process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      process.env.MEMDA_PERF_LOGS = '0';
      let localRuns = 0;
      const fakeWorkerPool = {
        async request() {
          const err = new Error('SQLite write lock busy');
          err.code = 'SQLITE_WRITE_LOCK_BUSY';
          err.fromWorkerResponse = true;
          throw err;
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, workers: [{ ready: true }] };
        },
        async close() {},
      };
      try {
        scheduler = new Scheduler({
          tickMs: 30,
          minRefireGapMs: 0,
          workerPool: fakeWorkerPool,
          workerJobs: ['worker-error-job'],
        });
        const errored = new Promise((resolve) => {
          scheduler.on('jobError', (name) => { if (name === 'worker-error-job') resolve(); });
        });
        scheduler.register(makeJob('worker-error-job', {
          intervalMs: 10,
          run: async () => {
            localRuns += 1;
            return { local: true };
          },
        }));

        scheduler._tick();
        await errored;

        assert.equal(localRuns, 0, 'worker job failures must not move work back onto the main loop');
        const state = scheduler.getState('worker-error-job');
        assert.equal(state.errorCount, 1);
        assert.equal(state.completedOnce, false);
        const jobMetrics = scheduler.getMetrics().jobs.find((job) => job.name === 'worker-error-job');
        assert.equal(jobMetrics.failed, 1);
        assert.equal(jobMetrics.lastMeta.worker_error, 'SQLITE_WRITE_LOCK_BUSY');
        assert.equal(jobMetrics.lastMeta.worker_error_origin, 'worker');
        assert.equal(jobMetrics.lastMeta.worker_fallback, false);
      } finally {
        if (oldDiagnostics === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
        else process.env.MEMDA_RUNTIME_DIAGNOSTICS = oldDiagnostics;
        if (oldPerfLogs === undefined) delete process.env.MEMDA_PERF_LOGS;
        else process.env.MEMDA_PERF_LOGS = oldPerfLogs;
      }
    });

    it('passes descriptor workerPayload through worker-backed scheduler jobs', async () => {
      const calls = [];
      const fakeWorkerPool = {
        async request(op, payload, options) {
          calls.push({ op, payload, options });
          return { ok: true };
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, queuedOrRunning: 0, workers: [{ ready: true }] };
        },
        async close() {},
      };
      scheduler = new Scheduler({
        tickMs: 30,
        minRefireGapMs: 0,
        workerPool: fakeWorkerPool,
        workerJobs: ['payload-job'],
      });
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'payload-job') resolve(); });
      });
      scheduler.register(makeJob('payload-job', {
        intervalMs: 10,
        workerPayload: (context) => ({
          taskBudget: { maxTasks: 1, maxTickMs: 5000, continueDelayMs: 2000 },
          triggerSeen: context.trigger,
        }),
      }));

      scheduler._tick();
      await completed;

      assert.equal(calls.length, 1);
      assert.equal(calls[0].payload.jobName, 'payload-job');
      assert.deepEqual(calls[0].payload.taskBudget, {
        maxTasks: 1,
        maxTickMs: 5000,
        continueDelayMs: 2000,
      });
      assert.equal(calls[0].payload.triggerSeen, 'interval');
    });

    it('applies the default worker timeout and terminates timed-out worker requests', async () => {
      const calls = [];
      const timeoutErr = new Error('worker request timed out');
      timeoutErr.code = 'MEMDA_WORKER_REQUEST_TIMEOUT';
      const fakeWorkerPool = {
        async request(op, payload, options) {
          calls.push({ op, payload, options });
          timeoutErr.timeoutMs = options.timeoutMs;
          timeoutErr.workerSlot = 3;
          timeoutErr.pendingClientRequests = 2;
          timeoutErr.details = { lane: options.lane, priority: options.priority, timeoutMs: options.timeoutMs };
          throw timeoutErr;
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, workers: [{ ready: true }] };
        },
        async close() {},
      };
      const fakeBrain = {
        getKv(key) {
          if (key === 'memda_provider') return 'openai';
          if (key === 'memda_model') return 'gpt-5.3-codex';
          return '';
        },
        getProviderAuthMethod(provider) {
          return provider === 'openai' ? 'codex_cli' : '';
        },
      };
      let localRuns = 0;
      let capturedError = null;
      scheduler = new Scheduler({
        tickMs: 30,
        minRefireGapMs: 0,
        workerPool: fakeWorkerPool,
        workerJobs: ['timeout-job'],
        defaultWorkerJobTimeoutMs: 1234,
        persistBrain: fakeBrain,
      });
      let resolveErrorCaptured;
      const errorCapturedPromise = new Promise((resolve) => { resolveErrorCaptured = resolve; });
      scheduler.register(makeJob('timeout-job', {
        intervalMs: 10,
        pool: 'llm',
        priority: 2,
        onError: (err) => { capturedError = err; resolveErrorCaptured(); },
        run: async () => {
          localRuns += 1;
          return { local: true };
        },
      }));

      scheduler._tick();
      await errorCapturedPromise;

      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.timeoutMs, 1234);
      assert.equal(calls[0].options.terminateOnTimeout, true);
      assert.equal(localRuns, 0, 'timed-out worker jobs must not rerun on the main loop');
      const state = scheduler.getState('timeout-job');
      assert.equal(state.errorCount, 1);
      assert.equal(state.timeoutMs, 1234);
      assert.ok(capturedError, 'expected scheduler to surface timed-out worker error');
      assert.equal(capturedError.telemetryContext.scheduler_job, 'timeout-job');
      assert.equal(capturedError.telemetryContext.scheduler_pool, 'llm');
      assert.equal(capturedError.telemetryContext.scheduler_lane, 0);
      assert.equal(capturedError.telemetryContext.scheduler_priority, 2);
      assert.equal(capturedError.telemetryContext.worker_timeout_ms, 1234);
      assert.equal(capturedError.telemetryContext.worker_request_ms >= 0, true);
      assert.equal(capturedError.telemetryContext.worker_timeout, 1);
      assert.equal(capturedError.telemetryContext.worker_slot, 3);
      assert.equal(capturedError.telemetryContext.worker_pending_client_requests, 2);
      assert.equal(capturedError.telemetryContext.default_provider, 'openai');
      assert.equal(capturedError.telemetryContext.default_model, 'gpt-5.3-codex');
      assert.equal(capturedError.telemetryContext.default_auth_method, 'codex_cli');
    });

    it('backs off worker jobs after request timeouts', async () => {
      const timeoutErr = new Error('worker request timed out');
      timeoutErr.code = 'MEMDA_WORKER_REQUEST_TIMEOUT';
      const fakeWorkerPool = {
        async request() {
          throw timeoutErr;
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, queuedOrRunning: 0, workers: [{ ready: true }] };
        },
        async close() {},
      };
      scheduler = new Scheduler({
        tickMs: 30,
        minRefireGapMs: 0,
        workerPool: fakeWorkerPool,
        workerJobs: ['timeout-backoff-job'],
        defaultWorkerJobTimeoutMs: 25,
        workerTimeoutBackoffBaseMs: 1000,
        workerTimeoutBackoffMaxMs: 1000,
      });
      const errored = new Promise((resolve) => {
        scheduler.on('jobError', (name) => { if (name === 'timeout-backoff-job') resolve(); });
      });
      scheduler.register(makeJob('timeout-backoff-job', {
        intervalMs: 10,
        run: async () => ({ local: true }),
      }));

      scheduler._tick();
      await errored;

      const state = scheduler.getState('timeout-backoff-job');
      assert.equal(state.errorCount, 1);
      assert.equal(state.consecutiveTimeouts, 1);
      assert.ok(state.timeoutCooldownUntil >= state.lastFinishedAt + 900);
      const summary = scheduler._tick();
      assert.equal(summary.ineligible['timeout-cooldown'], 1);
    });

    it('lets a worker job override the default worker timeout', async () => {
      const calls = [];
      const fakeWorkerPool = {
        async request(op, payload, options) {
          calls.push({ op, payload, options });
          return { ok: true };
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, workers: [{ ready: true }] };
        },
        async close() {},
      };
      scheduler = new Scheduler({
        tickMs: 30,
        minRefireGapMs: 0,
        workerPool: fakeWorkerPool,
        workerJobs: ['long-worker-job'],
        defaultWorkerJobTimeoutMs: 1234,
      });
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'long-worker-job') resolve(); });
      });
      scheduler.register(makeJob('long-worker-job', {
        intervalMs: 10,
        workerTimeoutMs: 4321,
      }));

      scheduler._tick();
      await completed;

      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.timeoutMs, 4321);
      assert.equal(scheduler.getState('long-worker-job').workerTimeoutMs, 4321);
      assert.equal(scheduler.getState('long-worker-job').timeoutMs, null);
    });

    it('does not reuse previous worker phase metrics after a timed-out run', async () => {
      const oldDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      const oldPerfLogs = process.env.MEMDA_PERF_LOGS;
      process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      process.env.MEMDA_PERF_LOGS = '0';
      let attempt = 0;
      const timeoutErr = new Error('worker request timed out');
      timeoutErr.code = 'MEMDA_WORKER_REQUEST_TIMEOUT';
      const fakeWorkerPool = {
        async request() {
          attempt += 1;
          if (attempt === 1) {
            return {
              ok: true,
              _worker_phases: [{ name: 'fixture.previous', duration_ms: 31 }],
              _worker_envelope: {
                queue_ms: 0,
                run_ms: 31,
                phase_total_ms: 31,
                unattributed_ms: 0,
                slot: 1,
              },
            };
          }
          throw timeoutErr;
        },
        getStatus() {
          return { name: 'fake-runtime', size: 1, queuedOrRunning: 0, workers: [{ ready: true }] };
        },
        async close() {},
      };
      try {
        scheduler = new Scheduler({
          tickMs: 30,
          minRefireGapMs: 0,
          workerPool: fakeWorkerPool,
          workerJobs: ['timeout-after-success'],
          defaultWorkerJobTimeoutMs: 1234,
        });
        const firstCompleted = new Promise((resolve) => {
          scheduler.on('jobComplete', (name) => { if (name === 'timeout-after-success') resolve(); });
        });
        scheduler.register(makeJob('timeout-after-success', {
          intervalMs: 10,
          run: async () => ({ local: true }),
        }));

        scheduler._tick();
        await firstCompleted;
        assert.equal(scheduler.getState('timeout-after-success').completedOnce, true);

        // nextEligibleAt is computed off the real clock (intervalMs=10ms); the
        // second manual _tick() needs that real interval to have elapsed before
        // it will dispatch again. This is a wait for a real-time precondition
        // of the scheduler itself (more elapsed time only makes it MORE true),
        // not a wait for an async completion, so it cannot fail under load.
        await wait(15);
        const secondErrored = new Promise((resolve) => {
          scheduler.on('jobError', (name) => { if (name === 'timeout-after-success') resolve(); });
        });
        scheduler._tick();
        await secondErrored;

        const state = scheduler.getState('timeout-after-success');
        assert.equal(state.errorCount, 1);
        const jobMetrics = scheduler.getMetrics().jobs.find((job) => job.name === 'timeout-after-success');
        assert.equal(jobMetrics.failed, 1);
        assert.equal(jobMetrics.lastMeta.worker_timeout, true);
        assert.equal(jobMetrics.lastMeta.worker_slowest_phase, undefined);
        assert.equal(jobMetrics.lastMeta.worker_phase_total_ms, undefined);
      } finally {
        if (oldDiagnostics === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
        else process.env.MEMDA_RUNTIME_DIAGNOSTICS = oldDiagnostics;
        if (oldPerfLogs === undefined) delete process.env.MEMDA_PERF_LOGS;
        else process.env.MEMDA_PERF_LOGS = oldPerfLogs;
      }
    });

    it('queues worker jobs in the scheduler while the worker pool is full', async () => {
      let workerLoad = 1;
      const calls = [];
      const fakeWorkerPool = {
        async request(op, payload, options) {
          calls.push({ op, payload, options });
          return { ok: true };
        },
        getStatus() {
          return {
            name: 'fake-runtime',
            size: 1,
            queuedOrRunning: workerLoad,
            workers: [{ ready: true, pendingClientRequests: workerLoad }],
          };
        },
        async close() {},
      };
      scheduler = new Scheduler({
        tickMs: 30,
        minRefireGapMs: 0,
        workerPool: fakeWorkerPool,
        workerJobs: ['queued-worker-job'],
      });
      scheduler.register(makeJob('queued-worker-job', { intervalMs: 10 }));

      const fullSummary = scheduler._tick();
      assert.equal(fullSummary.queued, 1);
      assert.equal(fullSummary.poolFullByPool.worker_threads, 1);
      assert.equal(calls.length, 0);
      assert.equal(scheduler.getState('queued-worker-job').status, 'queued');

      workerLoad = 0;
      const completed = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'queued-worker-job') resolve(); });
      });
      const freeSummary = scheduler._tick();
      assert.equal(freeSummary.dispatched, 1);
      await completed;
      assert.equal(calls.length, 1);
      assert.equal(scheduler.getState('queued-worker-job').completedOnce, true);
    });

    it('reserves worker slots during a tick before worker status catches up', async () => {
      const calls = [];
      // No hardcoded real-clock delay -- the synchronous assertions below run
      // on the same tick as dispatch, strictly before any timer (real or mock)
      // could fire, so what this fixture actually needs is a request that stays
      // pending until explicitly released, not a specific duration.
      let releaseRequest;
      const requestGate = new Promise((resolve) => { releaseRequest = () => resolve({ ok: true }); });
      const fakeWorkerPool = {
        request(op, payload, options) {
          calls.push({ op, payload, options });
          return requestGate;
        },
        getStatus() {
          return {
            name: 'fake-runtime',
            size: 1,
            queuedOrRunning: 0,
            workers: [{ ready: true, pendingClientRequests: 0 }],
          };
        },
        async close() {},
      };
      scheduler = new Scheduler({
        tickMs: 30,
        minRefireGapMs: 0,
        workerPool: fakeWorkerPool,
        workerJobs: ['first-worker-job', 'second-worker-job'],
      });
      scheduler.register(makeJob('first-worker-job', { intervalMs: 10, priority: 1 }));
      scheduler.register(makeJob('second-worker-job', { intervalMs: 10, priority: 2 }));
      const firstCompleted = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'first-worker-job') resolve(); });
      });

      const summary = scheduler._tick();
      assert.equal(summary.dispatched, 1);
      assert.equal(summary.queued, 1);
      assert.equal(summary.poolFullByPool.worker_threads, 1);
      assert.equal(calls.length, 1);
      assert.equal(scheduler.getState('first-worker-job').status, 'running');
      assert.equal(scheduler.getState('second-worker-job').status, 'queued');

      releaseRequest();
      await firstCompleted;
      assert.equal(scheduler.getState('first-worker-job').completedOnce, true);
    });
  });

  describe('events', () => {
    it('emits jobComplete on success', async () => {
      const emittedPromise = new Promise((resolve) => {
        scheduler.on('jobComplete', (name, result) => resolve({ name, result }));
      });
      scheduler.register(makeJob('test', {
        intervalMs: 10,
        run: async () => ({ v: 1 }),
      }));
      scheduler.start();
      // Await the event itself, not a fixed sleep: a hang is caught by the runner's
      // per-file timeout instead of a load-dependent race.
      const emitted = await emittedPromise;
      assert.equal(emitted.name, 'test');
      assert.deepEqual(emitted.result, { v: 1 });
    });

    it('emits jobError on failure', async () => {
      const emittedPromise = new Promise((resolve) => {
        scheduler.on('jobError', (name, err) => resolve({ name, msg: err.message }));
      });
      scheduler.register(makeJob('test', {
        intervalMs: 10,
        run: async () => { throw new Error('fail'); },
      }));
      scheduler.start();
      const emitted = await emittedPromise;
      assert.equal(emitted.name, 'test');
      assert.equal(emitted.msg, 'fail');
    });

    it('emits jobTimeout on watchdog', async () => {
      const emittedPromise = new Promise((resolve) => {
        scheduler.on('jobTimeout', (name) => resolve(name));
      });
      let releaseRun;
      const runGate = new Promise((resolve) => { releaseRun = resolve; });
      scheduler.register(makeJob('stuck', {
        intervalMs: 10,
        timeoutMs: 80,
        // A test-held gate, not a sleep: the run is in flight when the real
        // watchdog fires, and the test releases it once the event has arrived.
        run: async () => { await runGate; return {}; },
      }));
      scheduler.start();
      const emitted = await emittedPromise;
      assert.equal(emitted, 'stuck');
      releaseRun();
      await flush();
    });
  });

  describe('pause and resume', () => {
    it('pauses and resumes a job', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
      let runCount = 0;
      scheduler.register(makeJob('test', {
        intervalMs: 10,
        run: async () => { runCount++; return {}; },
      }));
      const firstRun = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'test') resolve(); });
      });
      scheduler.start();
      t.mock.timers.tick(50);
      await flush();
      await firstRun;
      const countBefore = runCount;
      assert.ok(countBefore > 0);

      scheduler.pause('test');
      // FAKE: twelve fake intervals pass with the job paused and it
      // must not run — the fake clock is the barrier, no real delay is read.
      t.mock.timers.tick(120);
      await flush();
      const countPaused = runCount;
      assert.equal(countPaused, countBefore, 'No runs while paused');

      const resumedRun = new Promise((resolve) => {
        scheduler.on('jobComplete', (name) => { if (name === 'test') resolve(); });
      });
      scheduler.resume('test');
      t.mock.timers.tick(50);
      await flush();
      await resumedRun;
      assert.ok(runCount > countPaused, 'Runs resume after unpause');
    });
  });

  describe('singleton', () => {
    it('stores and retrieves instance', () => {
      Scheduler.setInstance(scheduler);
      assert.equal(Scheduler.getInstance(), scheduler);
      Scheduler.setInstance(null);
    });
  });

  describe('fair floor', () => {
    // Run one synchronous tick with _dispatch stubbed to record dispatch order.
    function dispatchOrder(sched) {
      const order = [];
      sched._dispatch = (job) => { order.push(job.descriptor.name); };
      sched._tickInner();
      return order;
    }

    it('governor level ok → dispatch order is lane → priority → name (byte-identical to today)', () => {
      scheduler = new Scheduler({ governorLevelProvider: () => 'ok', jobBreakerEnabled: false, minRefireGapMs: 0 });
      const specs = [
        { name: 'b-lane1-p4', lane: 1, priority: 4 },
        { name: 'd-lane2-p1', lane: 2, priority: 1 },
        { name: 'a-lane1-p4', lane: 1, priority: 4 },
        { name: 'c-lane0-p9', lane: 0, priority: 9 },
        { name: 'e-lane1-p3', lane: 1, priority: 3 },
      ];
      for (const s of specs) {
        scheduler.register(makeJob(s.name, { intervalMs: 60000, lane: s.lane, priority: s.priority }));
        scheduler._jobs.get(s.name).state.nextEligibleAt = 0;
      }
      assert.deepEqual(
        dispatchOrder(scheduler),
        ['c-lane0-p9', 'e-lane1-p3', 'a-lane1-p4', 'b-lane1-p4', 'd-lane2-p1'],
      );
    });

    it('under hard pressure the most-overdue background job dispatches first; control still leads the block', () => {
      scheduler = new Scheduler({ governorLevelProvider: () => 'hard', jobBreakerEnabled: false, minRefireGapMs: 0 });
      const now = Date.now();
      scheduler.register(makeJob('A', { intervalMs: 30000, lane: 1, priority: 4 }));
      scheduler.register(makeJob('B', { intervalMs: 30000, lane: 2, priority: 8 }));
      scheduler.register(makeJob('C', { intervalMs: 30000, lane: 2, priority: 9, criticality: 'control' }));
      for (const n of ['A', 'B', 'C']) scheduler._jobs.get(n).state.nextEligibleAt = 0;
      scheduler._jobs.get('A').state.lastSuccessAt = now - 40000;  // ratio ~1.33
      scheduler._jobs.get('B').state.lastSuccessAt = now - 200000; // ratio ~6.67
      // C is criticality:'control' → non-background → leads the block (as today).
      // B is more overdue than A → B dispatches before A.
      assert.deepEqual(dispatchOrder(scheduler), ['C', 'B', 'A']);
    });

    it('getJobsStaleness names are worst-first and names[0] === worst.name', () => {
      scheduler.register(makeJob('na', { intervalMs: 1000 }));
      scheduler.register(makeJob('nb', { intervalMs: 1000 }));
      scheduler.register(makeJob('nc', { intervalMs: 2000 }));
      const now = Date.now();
      scheduler._jobs.get('na').state.lastSuccessAt = now - 5000;   // threshold 3000 → over 2000
      scheduler._jobs.get('nb').state.lastSuccessAt = now - 20000;  // threshold 3000 → over 17000
      scheduler._jobs.get('nc').state.lastSuccessAt = now - 30000;  // threshold 6000 → over 24000 (worst)
      const result = scheduler.getJobsStaleness({ nowMs: now });
      assert.equal(result.count, 3);
      assert.equal(result.names[0], result.worst.name);
      assert.deepEqual(result.names, ['nc', 'nb', 'na']);
    });

    it('names is capped at 16, ordered by overBy desc; [] when nothing is stale', () => {
      // Fresh scheduler, no jobs, never started → nothing stale.
      assert.deepEqual(scheduler.getJobsStaleness().names, []);
      const now = Date.now();
      for (let i = 0; i < 18; i += 1) {
        const name = `stale-${String(i).padStart(2, '0')}`;
        scheduler.register(makeJob(name, { intervalMs: 1000 }));
        // Higher i → larger overBy, so stale-17 is worst and stale-02 the 16th.
        scheduler._jobs.get(name).state.lastSuccessAt = now - (10000 + i * 1000);
      }
      const result = scheduler.getJobsStaleness({ nowMs: now });
      assert.equal(result.count, 18);
      assert.equal(result.names.length, 16);
      assert.equal(result.names[0], 'stale-17');
      assert.equal(result.names[0], result.worst.name);
      assert.equal(result.names[15], 'stale-02');
    });

    it('guard: a deferred job still re-arms at lastFinishedAt + clamp(retryAfterMs, 1000, 60000)', async () => {
      const makeDeferralPool = (retryAfterMs) => ({
        resourceGovernor: { currentLevel: 'hard' },
        async request() {
          const err = new Error('deferred by resource governor');
          err.code = 'MEMDA_RESOURCE_DEFERRED';
          err.reason = 'host-hard';
          err.retryAfterMs = retryAfterMs;
          throw err;
        },
        getStatus: () => ({ name: 'fake', size: 1, workers: [] }),
        getCapacityFor: () => 5,
        async close() {},
      });
      for (const [retryAfterMs, expected] of [[15000, 15000], [500, 1000], [1e9, 60000]]) {
        scheduler = new Scheduler({ tickMs: 50, minRefireGapMs: 0, workerPool: makeDeferralPool(retryAfterMs) });
        scheduler.register(makeJob('deferred-job', { intervalMs: 30000, worker: true }));
        const job = scheduler._jobs.get('deferred-job');
        scheduler._dispatch(job);
        const runPromise = job.runPromise;
        await runPromise;
        assert.equal(job.state.status, 'idle');
        assert.equal(
          job.state.nextEligibleAt,
          job.state.lastFinishedAt + expected,
          `retryAfterMs=${retryAfterMs} should clamp to ${expected}`,
        );
      }
    });
  });
});
