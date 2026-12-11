'use strict';
/**
 * Persistent scheduler job state + restart catch-up.
 *
 * Borrowed from OpenClaw (src/cron/service/store.ts + runMissedJobs in
 * src/cron/service/timer.ts:962-1040). Verifies:
 *   - register() hydrates from brain.getSchedulerJobState if a row exists
 *   - every completion (success or error) writes back via upsert
 *   - runMissedJobs() runs at most maxMissedJobsPerRestart, oldest first,
 *     staggered by missedJobStaggerMs, then defers the rest
 *   - persistence is OFF by default — tests opting in must pass
 *     persistJobState:true + persistBrain
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');

const previousAllowEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const {
  Scheduler,
  DEFAULT_MAX_MISSED_JOBS_PER_RESTART,
  DEFAULT_MISSED_JOB_STAGGER_MS,
  DEFAULT_RESTART_DEFER_JOB_NAMES,
} = require('../lib/scheduler');

// The local waitUntil/wait pair was a clock-deadline poller (500 ms, then a sleep).
// Polling is waitFor — its only deadline is the file's hang guard, so the
// verdict is the asserted state, never how fast the host got there.
const flush = () => new Promise((resolve) => setImmediate(resolve));

let tmpDir;
let brain;
let previousNetworkClassEnforce;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-scheduler-persist-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));

  // These tests exercise persistence/restart catch-up, not networkClass
  // admission. run-hermetic.js sets CTM_NETWORK_MODE=local-only for
  // every test process, and Scheduler#start() pauses any job whose
  // networkClass isn't 'local' under that mode (default 'llm' — see
  // _applyNetworkClassGate in lib/scheduler.js). None of the jobs registered
  // in this file set networkClass, so without this they'd never run. That
  // gate is covered separately by tests/scheduler-network-class.test.js.
  previousNetworkClassEnforce = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
  process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
});

after(() => {
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  if (previousAllowEmbeddedBrain == null) {
    delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  } else {
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbeddedBrain;
  }
  if (previousNetworkClassEnforce === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
  else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforce;
});

beforeEach(() => {
  // Wipe scheduler_job_state between tests
  try { brain.getDb().prepare('DELETE FROM scheduler_job_state').run(); } catch {}
  try { brain.getDb().prepare('DELETE FROM runtime_work_items').run(); } catch {}
});

describe('Scheduler persistent state — schema migration', () => {
  test('scheduler_job_state table has expected columns', () => {
    const cols = brain.getDb()
      .prepare("PRAGMA table_info('scheduler_job_state')")
      .all();
    const names = cols.map((c) => c.name).sort();
    assert.deepEqual(names, [
      'consecutive_errors',
      'error_count',
      'job_name',
      'last_error',
      'last_finished_at',
      'last_run_at',
      'next_eligible_at',
      'run_count',
      'updated_at',
    ]);
  });

  test('runtime_work_items table has expected queue columns', () => {
    const cols = brain.getDb()
      .prepare("PRAGMA table_info('runtime_work_items')")
      .all();
    const names = cols.map((c) => c.name).sort();
    assert.deepEqual(names, [
      'attempts',
      'completed_at',
      'created_at',
      'cursor_json',
      'id',
      'kind',
      'lane',
      'last_error',
      'lease_expires_at',
      'lease_owner',
      'max_attempts',
      'not_before',
      'payload_json',
      'priority',
      'state',
      'updated_at',
    ]);
  });

  test('user_version is at least 26', () => {
    assert.ok(brain.getDb().pragma('user_version', { simple: true }) >= 26);
  });
});

describe('Runtime work items', () => {
  test('re-enqueue resets stale completion and lease state', () => {
    brain.enqueueRuntimeWorkItem({
      id: 'rt-reset',
      kind: 'test.reset',
      lane: 2,
      priority: 7,
      payload: { version: 1 },
    });
    const [leased] = brain.leaseRuntimeWorkItems({
      limit: 1,
      leaseOwner: 'worker-a',
      leaseMs: 1000,
      now: 1000,
    });
    assert.equal(leased.id, 'rt-reset');
    assert.equal(leased.state, 'leased');

    const completed = brain.completeRuntimeWorkItem('rt-reset', { cursor: { done: true } });
    assert.equal(completed.state, 'completed');
    assert.ok(completed.completed_at);

    const requeued = brain.enqueueRuntimeWorkItem({
      id: 'rt-reset',
      kind: 'test.reset',
      lane: 0,
      priority: 1,
      payload: { version: 2 },
    });
    assert.equal(requeued.state, 'pending');
    assert.equal(requeued.lane, 0);
    assert.equal(requeued.priority, 1);
    assert.equal(requeued.attempts, 0);
    assert.equal(requeued.lease_owner, null);
    assert.equal(requeued.lease_expires_at, null);
    assert.equal(requeued.completed_at, null);
    assert.equal(requeued.last_error, null);
    assert.deepEqual(requeued.payload, { version: 2 });
  });

  test('active leases are not double leased and stale leases can be reclaimed once', () => {
    brain.enqueueRuntimeWorkItem({
      id: 'rt-lease',
      kind: 'test.lease',
      lane: 1,
      priority: 3,
    });
    const first = brain.leaseRuntimeWorkItems({
      limit: 1,
      leaseOwner: 'worker-a',
      leaseMs: 10000,
      now: 1000,
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].lease_owner, 'worker-a');

    const duringActiveLease = brain.leaseRuntimeWorkItems({
      limit: 1,
      leaseOwner: 'worker-b',
      leaseMs: 10000,
      now: 2000,
    });
    assert.equal(duringActiveLease.length, 0);

    const afterExpiry = brain.leaseRuntimeWorkItems({
      limit: 1,
      leaseOwner: 'worker-b',
      leaseMs: 10000,
      now: 12000,
    });
    assert.equal(afterExpiry.length, 1);
    assert.equal(afterExpiry[0].lease_owner, 'worker-b');

    const immediatelyAfterReclaim = brain.leaseRuntimeWorkItems({
      limit: 1,
      leaseOwner: 'worker-c',
      leaseMs: 10000,
      now: 12001,
    });
    assert.equal(immediatelyAfterReclaim.length, 0);
  });
});

describe('Scheduler persistent state — round-trip', () => {
  test('successful run writes lastRunAt + nextEligibleAt', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    s.register({
      name: 'persist-1',
      run: async () => ({ ok: true }),
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.start();
    // EVENT: the run's own terminal event; the state row is written in the
    // scheduler's finally block, which runs before this await resumes.
    const ran = once(s, 'jobComplete');
    s.wake('persist-1', 'kick');
    await ran;
    await s.shutdown();

    const stored = brain.getSchedulerJobState('persist-1');
    assert.ok(stored, 'state row written');
    assert.ok(stored.last_run_at > 0);
    assert.ok(stored.last_finished_at > 0);
    assert.ok(stored.next_eligible_at >= stored.last_finished_at + 60000);
    assert.equal(stored.run_count, 1);
    assert.equal(stored.error_count, 0);
  });

  test('async persistence writer batches state and bypasses direct brain writes', async () => {
    const writes = [];
    const fakeBrain = {
      getSchedulerJobState() { return null; },
      upsertSchedulerJobState() {
        throw new Error('direct brain write should not be used when persistStateWriter is configured');
      },
    };
    const s = new Scheduler({
      tickMs: 50,
      minRefireGapMs: 0,
      persistJobState: true,
      persistBrain: fakeBrain,
      persistStateBuffered: true,
      persistStateFlushMs: 1,
      persistStateWriter: async (states) => {
        writes.push(states.map((state) => ({ ...state })));
      },
    });
    try {
      s.register({
        name: 'async-persist-a',
        run: async () => ({ ok: true }),
        intervalMs: 60000,
        pool: 'io',
        priority: 1,
      });
      s.register({
        name: 'async-persist-b',
        run: async () => ({ ok: true }),
        intervalMs: 60000,
        pool: 'io',
        priority: 1,
      });

      s._tick();
      await waitFor(() => writes.length === 1, { label: 'first buffered state write' });
      const names = writes[0].map((state) => state.job_name).sort();
      assert.deepEqual(names, ['async-persist-a', 'async-persist-b']);
      assert.ok(writes[0].every((state) => state.last_finished_at > 0));
    } finally {
      await s.shutdown();
    }
  });

  test('async persistence keeps newest pending state while writer is in flight', async () => {
    let releaseFirstWrite;
    const firstWrite = new Promise((resolve) => {
      releaseFirstWrite = resolve;
    });
    const writes = [];
    const s = new Scheduler({
      tickMs: 50,
      minRefireGapMs: 0,
      persistJobState: true,
      persistBrain: { getSchedulerJobState() { return null; } },
      persistStateBuffered: true,
      persistStateFlushMs: 1,
      persistStateWriter: async (states) => {
        writes.push(states.map((state) => ({ ...state })));
        if (writes.length === 1) await firstWrite;
      },
    });
    try {
      s._writePersistStatesAsync([{ job_name: 'coalesced-job', run_count: 1, last_finished_at: 100 }]);
      s._writePersistStatesAsync([{ job_name: 'coalesced-job', run_count: 2, last_finished_at: 200 }]);
      s._writePersistStatesAsync([{ job_name: 'coalesced-job', run_count: 3, last_finished_at: 300 }]);

      await waitFor(() => writes.length === 1, { label: 'first write reaches the writer' });
      releaseFirstWrite();
      await waitFor(() => writes.length === 2, { label: 'coalesced second write flushes' });
      assert.equal(writes[1].length, 1);
      assert.equal(writes[1][0].job_name, 'coalesced-job');
      assert.equal(writes[1][0].run_count, 3);
      assert.equal(writes[1][0].last_finished_at, 300);
    } finally {
      releaseFirstWrite?.();
      await s.shutdown();
    }
  });

  test('failing run writes last_error + error_count', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    s.register({
      name: 'persist-fail',
      run: async () => { throw new Error('something broke'); },
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.start();
    // EVENT: await the failure itself, not a 200 ms guess at how long it takes.
    const failed = once(s, 'jobError');
    s.wake('persist-fail', 'kick');
    await failed;
    await s.shutdown();

    const stored = brain.getSchedulerJobState('persist-fail');
    assert.ok(stored);
    assert.equal(stored.error_count, 1);
    assert.equal(stored.last_error, 'something broke');
  });

  test('watchdog timeout writes persistent error state', async (t) => {
    let release;
    const stuck = new Promise((resolve) => { release = resolve; });
    // FAKE: the watchdog is a production timer, so the test owns the clock.
    // tickMs 20 + a 30 ms job timeout: tick 1 dispatches the job and leaves it
    // running; the later ticks carry the fake clock past the timeout.
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    const s = new Scheduler({
      tickMs: 20, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    s.register({
      name: 'persist-timeout',
      run: async () => { await stuck; return { ok: true }; },
      intervalMs: 60000,
      timeoutMs: 30,
      pool: 'io', priority: 1,
    });
    s.start();
    // EVENT: the watchdog's own event, not a 100 ms wait for it to fire.
    const timedOut = once(s, 'jobTimeout');
    t.mock.timers.tick(20);
    t.mock.timers.tick(40);
    await timedOut;

    const stored = brain.getSchedulerJobState('persist-timeout');
    assert.ok(stored);
    assert.equal(stored.error_count, 1);
    assert.equal(stored.last_error, 'watchdog timeout');
    assert.ok(stored.last_finished_at > 0);
    assert.ok(stored.next_eligible_at >= stored.last_finished_at + 60000);

    release();
    await s.shutdown();
  });

  test('persistence OFF (default) writes nothing', async () => {
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 });
    s.register({
      name: 'no-persist',
      run: async () => ({ ok: true }),
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.start();
    // EVENT: the run has completed before "nothing was written" is read.
    const ran = once(s, 'jobComplete');
    s.wake('no-persist', 'kick');
    await ran;
    await s.shutdown();
    assert.equal(brain.getSchedulerJobState('no-persist'), null);
  });
});

describe('Scheduler persistent state — hydration on register', () => {
  test('register() picks up stored next_eligible_at + run_count', () => {
    brain.upsertSchedulerJobState({
      job_name: 'hydrate-1',
      last_run_at: 1_700_000_000_000,
      last_finished_at: 1_700_000_005_000,
      next_eligible_at: 1_700_000_065_000, // 60s later
      consecutive_errors: 0,
      run_count: 7,
      error_count: 1,
    });

    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    s.register({
      name: 'hydrate-1',
      run: async () => ({ ok: true }),
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    const state = s.getState('hydrate-1');
    assert.equal(state.lastRunAt, 1_700_000_000_000);
    assert.equal(state.lastFinishedAt, 1_700_000_005_000);
    assert.equal(state.nextEligibleAt, 1_700_000_065_000);
    assert.equal(state.runCount, 7);
    assert.equal(state.errorCount, 1);
  });

  test('register() ignores stored state when persistence is OFF', () => {
    brain.upsertSchedulerJobState({
      job_name: 'hydrate-2',
      last_run_at: 1_700_000_000_000,
      last_finished_at: 1_700_000_005_000,
      next_eligible_at: 1_700_000_065_000,
      run_count: 99,
      error_count: 0,
    });
    const s = new Scheduler({ tickMs: 50, minRefireGapMs: 0 }); // no persist opt
    s.register({
      name: 'hydrate-2',
      run: async () => {},
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    const state = s.getState('hydrate-2');
    assert.equal(state.runCount, 0); // NOT 99
    assert.equal(state.lastRunAt, null);
  });
});

describe('Scheduler runMissedJobs', () => {
  test('replays jobs whose stored next_eligible_at < now', async () => {
    // Pre-seed state for 2 jobs whose nextEligibleAt is way in the past
    const longAgo = Date.now() - 10 * 60 * 1000; // 10 min ago
    brain.upsertSchedulerJobState({
      job_name: 'missed-a',
      last_run_at: longAgo - 60000,
      last_finished_at: longAgo - 60000,
      next_eligible_at: longAgo,
      run_count: 5,
      error_count: 0,
    });
    brain.upsertSchedulerJobState({
      job_name: 'missed-b',
      last_run_at: longAgo - 60000,
      last_finished_at: longAgo - 60000,
      next_eligible_at: longAgo + 1000, // slightly newer
      run_count: 3,
      error_count: 0,
    });

    const ranOrder = [];
    const s = new Scheduler({
      tickMs: 5000, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
      missedJobStaggerMs: 50, // make the test fast
      maxMissedJobsPerRestart: 5,
    });
    s.register({
      name: 'missed-a',
      run: async () => { ranOrder.push('a'); },
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.register({
      name: 'missed-b',
      run: async () => { ranOrder.push('b'); },
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    // Don't call start() — runMissedJobs should work standalone
    const result = await s.runMissedJobs();

    assert.equal(result.ran, 2);
    assert.equal(result.deferred, 0);
    // Oldest first → 'a' before 'b' (a's next_eligible_at is older)
    assert.deepEqual(ranOrder, ['a', 'b']);
    // Both stored states refreshed
    const a = brain.getSchedulerJobState('missed-a');
    assert.equal(a.run_count, 6, 'a.run_count incremented from 5 to 6');
    await s.shutdown();
  });

  test('caps at maxMissedJobsPerRestart and defers the rest', async () => {
    const longAgo = Date.now() - 10 * 60 * 1000;
    for (let i = 0; i < 8; i++) {
      brain.upsertSchedulerJobState({
        job_name: `missed-m${i}`,
        last_run_at: longAgo,
        last_finished_at: longAgo,
        next_eligible_at: longAgo + i, // distinct ordering
        run_count: 0,
        error_count: 0,
      });
    }
    let runs = 0;
    const s = new Scheduler({
      tickMs: 5000, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
      missedJobStaggerMs: 0,
      maxMissedJobsPerRestart: 3,
    });
    for (let i = 0; i < 8; i++) {
      s.register({
        name: `missed-m${i}`,
        run: async () => { runs++; },
        intervalMs: 60000,
        pool: 'io', priority: 1,
      });
    }
    const result = await s.runMissedJobs();
    assert.equal(result.ran, 3, 'cap honored');
    assert.equal(result.deferred, 5, '5 deferred');
    assert.equal(typeof result.work_ms, 'number');
    assert.equal(typeof result.stagger_wait_ms, 'number');
    assert.equal(runs, 3);
    assert.deepEqual(result.jobs_ran, ['missed-m0', 'missed-m1', 'missed-m2']);
    assert.equal(result.jobs_deferred.length, 5);
    await s.shutdown();
  });

  test('skips jobs whose next_eligible_at is in the future', async () => {
    brain.upsertSchedulerJobState({
      job_name: 'not-yet',
      last_run_at: Date.now() - 10000,
      last_finished_at: Date.now() - 10000,
      next_eligible_at: Date.now() + 60_000_000, // far future
      run_count: 1,
      error_count: 0,
    });
    let runs = 0;
    const s = new Scheduler({
      tickMs: 5000, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    s.register({
      name: 'not-yet',
      run: async () => { runs++; },
      intervalMs: 60000, pool: 'io', priority: 1,
    });
    const result = await s.runMissedJobs();
    assert.equal(result.ran, 0);
    assert.equal(runs, 0);
    await s.shutdown();
  });

  test('stagger is honored when more than 1 job runs', async (t) => {
    const longAgo = Date.now() - 10 * 60 * 1000;
    for (let i = 0; i < 3; i++) {
      brain.upsertSchedulerJobState({
        job_name: `stag-${i}`,
        last_run_at: longAgo, last_finished_at: longAgo,
        next_eligible_at: longAgo + i, run_count: 0, error_count: 0,
      });
    }
    const ranOrder = [];
    const s = new Scheduler({
      tickMs: 5000, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
      missedJobStaggerMs: 100,
      maxMissedJobsPerRestart: 5,
    });
    for (let i = 0; i < 3; i++) {
      s.register({
        name: `stag-${i}`,
        run: async () => { ranOrder.push(`stag-${i}`); },
        intervalMs: 60000, pool: 'io', priority: 1,
      });
    }
    // FAKE: the stagger between runs is a production setTimeout, so the test
    // advances it. The verdict is the run order plus the scheduler's own
    // stagger_wait_ms on the fake clock — never host speed.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const done = s.runMissedJobs();
    await flush();
    // Barrier: the second run cannot start while the stagger timer is pending.
    assert.deepEqual(ranOrder, ['stag-0'], 'the second run waits on the stagger timer');
    t.mock.timers.tick(100);
    await flush();
    assert.deepEqual(ranOrder, ['stag-0', 'stag-1']);
    t.mock.timers.tick(100);
    await flush();
    const result = await done;
    assert.deepEqual(ranOrder, ['stag-0', 'stag-1', 'stag-2']);
    assert.equal(result.stagger_wait_ms, 200, 'two 100 ms staggers, measured on the fake clock');
    assert.equal(result.ran, 3);
    assert.deepEqual(result.jobs_ran, ['stag-0', 'stag-1', 'stag-2']);
    await s.shutdown();
  });

  test('persistence-disabled returns reason without read', async () => {
    const s = new Scheduler({ tickMs: 5000, minRefireGapMs: 0 }); // no persist
    const result = await s.runMissedJobs();
    assert.equal(result.ran, 0);
    assert.equal(result.deferred, 0);
    assert.equal(result.reason, 'persistence-disabled');
  });

  test('skipNames option lets caller suppress specific jobs', async () => {
    const longAgo = Date.now() - 10 * 60 * 1000;
    brain.upsertSchedulerJobState({
      job_name: 'skip-me', last_run_at: longAgo, last_finished_at: longAgo,
      next_eligible_at: longAgo, run_count: 0, error_count: 0,
    });
    brain.upsertSchedulerJobState({
      job_name: 'run-me', last_run_at: longAgo, last_finished_at: longAgo,
      next_eligible_at: longAgo + 1, run_count: 0, error_count: 0,
    });
    let skipMeRan = 0, runMeRan = 0;
    const s = new Scheduler({
      tickMs: 5000, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    s.register({ name: 'skip-me', run: async () => { skipMeRan++; }, intervalMs: 60000, pool: 'io', priority: 1 });
    s.register({ name: 'run-me', run: async () => { runMeRan++; }, intervalMs: 60000, pool: 'io', priority: 1 });
    const result = await s.runMissedJobs({ skipNames: ['skip-me'] });
    assert.equal(skipMeRan, 0, 'skip-me did not run');
    assert.equal(runMeRan, 1);
    assert.equal(result.ran, 1);
    await s.shutdown();
  });

  test('honors dependency and shouldRun guards during restart catch-up', async () => {
    const longAgo = Date.now() - 10 * 60 * 1000;
    for (const jobName of ['blocked-dep', 'blocked-guard']) {
      brain.upsertSchedulerJobState({
        job_name: jobName,
        last_run_at: longAgo,
        last_finished_at: longAgo,
        next_eligible_at: longAgo,
        run_count: 0,
        error_count: 0,
      });
    }

    const ran = [];
    const s = new Scheduler({
      tickMs: 5000, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
      missedJobStaggerMs: 0,
      maxMissedJobsPerRestart: 5,
    });
    s.register({
      name: 'blocked-dep',
      run: async () => { ran.push('blocked-dep'); },
      intervalMs: 60000,
      dependsOn: ['missing-prereq'],
      pool: 'io', priority: 1,
    });
    s.register({
      name: 'blocked-guard',
      run: async () => { ran.push('blocked-guard'); },
      intervalMs: 60000,
      shouldRun: () => false,
      pool: 'io', priority: 1,
    });

    const result = await s.runMissedJobs();
    assert.equal(result.ran, 0);
    assert.equal(result.deferred, 2);
    assert.deepEqual(ran, []);
    assert.deepEqual(result.jobs_skipped, [
      { name: 'blocked-dep', reason: 'dependencies' },
      { name: 'blocked-guard', reason: 'should-run' },
    ]);
    await s.shutdown();
  });

  test('non-blocking catch-up dispatches foreground jobs and defers heavy jobs durably', async () => {
    const longAgo = Date.now() - 10 * 60 * 1000;
    for (const jobName of ['fast-catchup', 'agent-benchmark']) {
      brain.upsertSchedulerJobState({
        job_name: jobName,
        last_run_at: longAgo,
        last_finished_at: longAgo,
        next_eligible_at: longAgo,
        run_count: 0,
        error_count: 0,
      });
    }

    const ran = [];
    const s = new Scheduler({
      tickMs: 5000,
      minRefireGapMs: 0,
      persistJobState: true,
      persistBrain: brain,
      missedJobStaggerMs: 0,
      maxMissedJobsPerRestart: 5,
    });
    s.register({
      name: 'fast-catchup',
      run: async () => { ran.push('fast'); },
      intervalMs: 60000,
      pool: 'io',
      lane: 0,
      priority: 1,
    });
    s.register({
      name: 'agent-benchmark',
      run: async () => { ran.push('agent-benchmark'); },
      intervalMs: 60000,
      pool: 'io',
      lane: 2,
      priority: 8,
      restartCatchupPolicy: 'defer',
    });

    // EVENT: the non-blocking dispatch is fire-and-forget, so await the run
    // rather than a 30 ms guess that it landed.
    const fastRan = once(s, 'jobComplete');
    const result = await s.runMissedJobs({
      nonBlocking: true,
      staggerMs: 0,
      deferDelayMs: 60_000,
      enqueueWorkItem: brain.enqueueRuntimeWorkItem,
    });
    await fastRan;

    assert.equal(result.non_blocking, true);
    assert.equal(result.ran, 1);
    assert.equal(result.deferred, 1);
    assert.deepEqual(ran, ['fast']);
    assert.deepEqual(result.jobs_ran, ['fast-catchup']);
    assert.deepEqual(result.jobs_deferred, ['agent-benchmark']);

    const harvestState = brain.getSchedulerJobState('agent-benchmark');
    assert.ok(harvestState.next_eligible_at > Date.now(), 'heavy catch-up was pushed into the future');
    const queued = brain.getRuntimeWorkItem('scheduler-catchup:agent-benchmark');
    assert.equal(queued.kind, 'scheduler.catchup');
    assert.equal(queued.state, 'pending');
    assert.equal(queued.payload.jobName, 'agent-benchmark');

    s.start();
    s.wake('agent-benchmark', 'test');
    // waitFor on the state the next assertion reads (the completed work item),
    // not on the run having started.
    await waitFor(
      () => brain.getRuntimeWorkItem('scheduler-catchup:agent-benchmark')?.state === 'completed',
      { label: 'deferred heavy catch-up job completes its work item' },
    );
    assert.deepEqual(ran, ['fast', 'agent-benchmark']);
    const completed = brain.getRuntimeWorkItem('scheduler-catchup:agent-benchmark');
    assert.equal(completed.state, 'completed');
    await s.shutdown();
  });

  test('non-blocking catch-up reserves worker slots before dispatching', async () => {
    const longAgo = Date.now() - 10 * 60 * 1000;
    for (const jobName of ['worker-catchup-a', 'worker-catchup-b']) {
      brain.upsertSchedulerJobState({
        job_name: jobName,
        last_run_at: longAgo,
        last_finished_at: longAgo,
        next_eligible_at: longAgo,
        run_count: 0,
        error_count: 0,
      });
    }

    const calls = [];
    let releaseWorker;
    const fakeWorkerPool = {
      request(op, payload, options) {
        calls.push({ op, payload, options });
        return new Promise((resolve) => {
          releaseWorker = () => resolve({
            ok: true,
            _worker_phases: [{ name: 'fixture', duration_ms: 1 }],
            _worker_envelope: { queue_ms: 0, run_ms: 1, phase_total_ms: 1, unattributed_ms: 0, slot: 1 },
          });
        });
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

    const s = new Scheduler({
      tickMs: 5000,
      minRefireGapMs: 0,
      persistJobState: true,
      persistBrain: brain,
      workerPool: fakeWorkerPool,
      workerJobs: ['worker-catchup-a', 'worker-catchup-b'],
      missedJobStaggerMs: 0,
      maxMissedJobsPerRestart: 5,
    });
    s.register({
      name: 'worker-catchup-a',
      run: async () => { throw new Error('local fallback should not run'); },
      intervalMs: 60000,
      lane: 0,
      priority: 1,
    });
    s.register({
      name: 'worker-catchup-b',
      run: async () => { throw new Error('local fallback should not run'); },
      intervalMs: 60000,
      lane: 0,
      priority: 2,
    });

    const result = await s.runMissedJobs({
      nonBlocking: true,
      max: 5,
      staggerMs: 0,
      deferDelayMs: 60_000,
    });

    assert.equal(result.ran, 1);
    assert.equal(result.deferred, 1);
    assert.deepEqual(result.jobs_ran, ['worker-catchup-a']);
    assert.deepEqual(result.jobs_skipped, [{ name: 'worker-catchup-b', reason: 'worker-pool-full' }]);
    assert.equal(calls.length, 1, 'second worker job should not be submitted while the only slot is reserved');
    assert.equal(calls[0].payload.jobName, 'worker-catchup-a');
    assert.equal(s.getState('worker-catchup-b').status, 'queued');

    releaseWorker();
    await waitFor(() => s.getState('worker-catchup-a').completedOnce, { label: 'reserved worker job completes' });
    await s.shutdown();
  });
});

/**
 * The scheduler must not replay, on the next boot, a job
 * the previous daemon died while running. A job can wedge the daemon's main
 * thread until a supervisor kills it, and restart catch-up would replay the
 * same job into the next daemon, repeatedly. These tests drive the
 * generic breaker: the run marker is written to kv_store at run start / run end,
 * and a marker left set by a DIFFERENT daemon pid withholds the job from
 * restart catch-up with a growing backoff.
 *
 * The marker is pre-seeded here (pid != this process) exactly as a dead daemon
 * would leave it, so each test fails on the unpatched scheduler (which ignores
 * kv_store and replays the job) and passes with the breaker in place.
 */
describe('Scheduler crash-loop breaker', () => {
  const KV_KEY = 'scheduler_crashed_mid_run';
  const MIN_BACKOFF_MS = 30 * 60 * 1000;
  // A frozen clock (mock.timers) makes the push-out an exact equality, so no assertion
  // is a wall-clock budget and the verdict is host-speed independent.
  const FIXED_NOW = 1_700_000_000_000;
  const DEAD_PID_A = 987_654_321;
  const DEAD_PID_B = 987_654_322;
  const readMarker = () => {
    const raw = brain.getKv(KV_KEY);
    return raw ? JSON.parse(raw) : {};
  };
  const writeMarker = (marker) => brain.setKv(KV_KEY, JSON.stringify(marker));

  function dueRow(name) {
    brain.upsertSchedulerJobState({
      job_name: name,
      last_run_at: FIXED_NOW - 600_000,
      last_finished_at: FIXED_NOW - 600_000,
      next_eligible_at: FIXED_NOW - 600_000,
      run_count: 0,
      error_count: 0,
    });
  }

  function bootScheduler() {
    return new Scheduler({
      tickMs: 5000,
      minRefireGapMs: 0,
      persistJobState: true,
      persistBrain: brain,
      missedJobStaggerMs: 0,
      maxMissedJobsPerRestart: 5,
    });
  }

  const registerJob = (s, name, run) => s.register({ name, run, intervalMs: 15 * 60_000 /* the breaker's marker floor (MARK_MIN_INTERVAL_MS) */, pool: 'io', priority: 1 });

  beforeEach(() => {
    try { brain.deleteKv(KV_KEY); } catch { /* expected: nothing to clear before the test */ }
    try { brain.getDb().prepare("DELETE FROM runtime_events WHERE event_type = 'scheduler_job_crashed_mid_run'").run(); } catch { /* expected: no runtime-event rows to clear */ }
  });

  test('withholds a job that died mid-run from restart catch-up and backs it off 30 min', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: FIXED_NOW });
    dueRow('crashed-job');
    // Daemon A started the run and died mid-run (pid is NOT this process's).
    writeMarker({ 'crashed-job': { pid: DEAD_PID_A, started_at: FIXED_NOW - 60_000, count: 0 } });

    const logs = [];
    t.mock.method(console, 'error', (...args) => { logs.push(args.join(' ')); });

    let ran = 0;
    const s = bootScheduler();
    registerJob(s, 'crashed-job', async () => { ran += 1; });

    const result = await s.runMissedJobs({ nonBlocking: true, staggerMs: 0, deferDelayMs: 120_000 });

    assert.equal(result.ran, 0, 'the died-mid-run job is not replayed immediately');
    assert.equal(ran, 0, 'its run() never executes on this boot');
    assert.ok(!result.jobs_ran.includes('crashed-job'));
    assert.ok(!result.jobs_deferred.includes('crashed-job'), 'and it is not deferred to boot + 120 s either');

    // On the frozen clock the push-out is exactly the 30 min floor.
    assert.equal(s.getState('crashed-job').nextEligibleAt, FIXED_NOW + MIN_BACKOFF_MS);
    assert.equal(readMarker()['crashed-job'].count, 1, 'the consecutive died-mid-run counter advanced to 1');
    assert.ok(
      logs.some((line) => line.includes('crash-loop') && line.includes('crashed-job') && line.includes(String(DEAD_PID_A))),
      'one loud line names the job and the dead daemon pid',
    );

    const events = brain.getDb()
      .prepare("SELECT * FROM runtime_events WHERE event_type = 'scheduler_job_crashed_mid_run'").all();
    assert.equal(events.length, 1, 'one runtime event was recorded');
    assert.equal(events[0].source, 'memda.scheduler');

    await s.shutdown();
  });

  test('the backoff doubles on a second consecutive death and resets on a completed run', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: FIXED_NOW });
    dueRow('loop-job');

    // Boot 1: daemon A died mid-run.
    writeMarker({ 'loop-job': { pid: DEAD_PID_A, started_at: FIXED_NOW - 60_000, count: 0 } });
    const s1 = bootScheduler();
    registerJob(s1, 'loop-job', async () => ({ ok: true }));
    await s1.runMissedJobs({ nonBlocking: true, staggerMs: 0, deferDelayMs: 120_000 });
    assert.equal(readMarker()['loop-job'].count, 1);
    assert.equal(s1.getState('loop-job').nextEligibleAt, FIXED_NOW + MIN_BACKOFF_MS);
    await s1.shutdown();

    // The job then ran again under daemon B and died mid-run a second time.
    writeMarker({ 'loop-job': { pid: DEAD_PID_B, started_at: FIXED_NOW, count: 1 } });
    const s2 = bootScheduler();
    registerJob(s2, 'loop-job', async () => ({ ok: true }));
    await s2.runMissedJobs({ nonBlocking: true, staggerMs: 0, deferDelayMs: 120_000 });
    assert.equal(readMarker()['loop-job'].count, 2, 'consecutive died-mid-run boots accumulate');
    assert.equal(s2.getState('loop-job').nextEligibleAt, FIXED_NOW + 2 * MIN_BACKOFF_MS, 'the backoff doubles on the second death');

    // A run that COMPLETES normally clears the marker and the counter.
    const job = s2._jobs.get('loop-job');
    job.state.nextEligibleAt = 0;
    s2._dispatch(job);
    await job.runPromise;
    assert.equal(readMarker()['loop-job'], undefined, 'a completed run resets the died-mid-run counter');

    // ...so the next boot does NOT back the job off: it waits its own interval.
    const s3 = bootScheduler();
    registerJob(s3, 'loop-job', async () => ({ ok: true }));
    await s3.runMissedJobs({ nonBlocking: true, staggerMs: 0, deferDelayMs: 120_000 });
    assert.equal(s3.getState('loop-job').nextEligibleAt, FIXED_NOW + 15 * 60_000, 'no crash-loop backoff after a normal completion');
    await s2.shutdown();
    await s3.shutdown();
  });

  test('a job below the marker floor never writes the in-flight marker (no main-thread kv write per run)', async () => {
    writeMarker({});
    const s = bootScheduler();
    s.register({ name: 'fast-job', run: async () => ({ ok: true }), intervalMs: 5_000, pool: 'io', priority: 1 });
    const job = s._jobs.get('fast-job');
    job.state.nextEligibleAt = 0;
    s._dispatch(job);
    assert.equal(readMarker()['fast-job'], undefined, 'a 5 s job is not marked at run start');
    await job.runPromise;
    assert.deepEqual(readMarker(), {}, 'and leaves nothing behind');
    await s.shutdown();
  });

  test('a job that ended normally before the restart still catches up exactly as today', async () => {
    dueRow('healthy-job');
    const ran = [];
    const s = bootScheduler();
    registerJob(s, 'healthy-job', async () => { ran.push('healthy-job'); });
    const done = once(s, 'jobComplete');
    const result = await s.runMissedJobs({ nonBlocking: true, staggerMs: 0, deferDelayMs: 120_000 });
    await done;
    assert.equal(result.ran, 1);
    assert.deepEqual(result.jobs_ran, ['healthy-job']);
    assert.deepEqual(ran, ['healthy-job']);
    await s.shutdown();
  });

  test('a run that ended with an error (not a daemon death) is not treated as a crash loop', async () => {
    dueRow('failing-job');
    const s = bootScheduler();
    registerJob(s, 'failing-job', async () => { throw new Error('boom'); });
    const job = s._jobs.get('failing-job');
    s._dispatch(job);
    await job.runPromise; // resolves after the failed run (the scheduler catches its own error)
    assert.equal(readMarker()['failing-job'], undefined, 'a failed run is a run end, not a died-mid-run marker');
    await s.shutdown();
  });
});

describe('Scheduler persistent state — module exports', () => {
  test('default constants exposed for tests/integration', () => {
    assert.equal(DEFAULT_MAX_MISSED_JOBS_PER_RESTART, 5);
    assert.equal(DEFAULT_MISSED_JOB_STAGGER_MS, 5000);
    assert.ok(DEFAULT_RESTART_DEFER_JOB_NAMES.includes('agent-benchmark'));
  });
});

// scheduler_job_state accumulates a tombstone row per job
// name the daemon has EVER run. Renamed/retired jobs (13 of them live, e.g.
// brain-optimize) never run again but keep a row forever, so every restart hydrates
// state for jobs that no longer exist. start() now reaps exactly those rows, using the
// names actually registered — which is why every register() call must precede start().
describe('Scheduler stale job-state reaper', () => {
  test('start() deletes rows for unregistered jobs and keeps the registered ones', async () => {
    const s = new Scheduler({
      tickMs: 60_000, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    const staleRows = ['zombie-renamed', 'brain-optimize', 'zombie-retired'];
    for (const job_name of staleRows) {
      brain.upsertSchedulerJobState({ job_name, run_count: 7, last_run_at: 1 });
    }
    s.register({
      name: 'reaper-keeper',
      run: async () => ({ ok: true }),
      intervalMs: 3_600_000,
      pool: 'io', priority: 1,
    });

    try {
      s.start();
      for (const job_name of staleRows) {
        assert.equal(brain.getSchedulerJobState(job_name), null, `${job_name} should have been reaped`);
      }
    } finally {
      await s.shutdown();
    }
  });

  test('a job that is registered keeps (and re-writes) its hydrated row', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      persistJobState: true, persistBrain: brain,
    });
    brain.upsertSchedulerJobState({ job_name: 'reaper-hydrated', run_count: 3, last_run_at: 5 });
    s.register({
      name: 'reaper-hydrated',
      run: async () => ({ ok: true }),
      intervalMs: 60_000,
      pool: 'io', priority: 1,
    });

    try {
      s.start();
      s.wake('reaper-hydrated', 'kick');
      await waitFor(
        () => (brain.getSchedulerJobState('reaper-hydrated')?.run_count ?? 0) >= 4,
        { label: 'reaper-hydrated re-writes its hydrated row' },
      );
      const stored = brain.getSchedulerJobState('reaper-hydrated');
      assert.ok(stored, 'the registered job keeps its state row');
      assert.equal(stored.run_count, 4, 'hydrated count 3 + this run');
    } finally {
      await s.shutdown();
    }
  });

  test('reaping is a no-op when no persistence is configured', async () => {
    const s = new Scheduler({ tickMs: 60_000, persistJobState: false });
    s.register({ name: 'no-persist-reaper', run: async () => ({ ok: true }), intervalMs: 3_600_000, pool: 'io', priority: 1 });
    brain.upsertSchedulerJobState({ job_name: 'untouched-zombie', run_count: 1, last_run_at: 1 });
    try {
      assert.doesNotThrow(() => s.start());
      assert.ok(brain.getSchedulerJobState('untouched-zombie'), 'without persistence the reaper must not touch the table');
    } finally {
      await s.shutdown();
      brain.getDb().prepare('DELETE FROM scheduler_job_state WHERE job_name = ?').run('untouched-zombie');
    }
  });
});
