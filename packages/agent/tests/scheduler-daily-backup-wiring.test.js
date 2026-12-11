'use strict';
// @test-inputs: ../lib/scheduler.js ../lib/scheduler-worker-jobs.js ../agent.js
//
// The daily-backup timeout and test-cache retention wiring.
// Three things this file proves:
//   The registered daily-backup descriptor runs hourly (3600000) with a
//         job-sized 900000 ms worker timeout, and the scheduler request for it
//         carries timeoutMs: 900000 (was the 120000 ms global default, which
//         SIGKILLed a large daily copy under load).
//   runSchedulerJob('daily-backup') forwards the runtime execution context's
//         AbortSignal to brain.ensureDailyBackup (aborts the copy in-process
//         so the child unwinds its temp file instead of being SIGKILLed mid-copy).
//   A MEMDA_RUNTIME_PROCESS_TIMEOUT (db-process child) failure is treated as a
//         terminal timeout exactly like MEMDA_WORKER_REQUEST_TIMEOUT —
//         worker_timeout in the perf metadata, the timeout counter, and the cooldown.
//
// agent.js is NOT booted here (it binds ports and opens the production brain); its
// daily-backup descriptor is read out of the source text and evaluated as the plain
// object literal it is. That is the same static-contract technique
// tests/scheduler-descriptor-contract.test.js already applies to the same file.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Scheduler } = require('../lib/scheduler');
const { hydrateNextEligibleAt } = require('../lib/scheduler-hydration');
const runtimeExecutionContext = require('../lib/runtime-execution-context');

const AGENT_PATH = path.resolve(__dirname, '..', 'agent.js');
const BRAIN_PATH = require.resolve('../brain');
const SCHEDULER_JOBS_PATH = require.resolve('../lib/scheduler-worker-jobs');

const TERMINAL_TIMEOUT_CODES = [
  'MEMDA_RUNTIME_PROCESS_TIMEOUT',
  'MEMDA_WORKER_REQUEST_TIMEOUT',
  'MEMDA_SCHEDULER_WATCHDOG_TIMEOUT',
];

// --- shared helpers -----------------------------------------------------------

// scheduler.getMetrics() is gated on runtime diagnostics; MEMDA_PERF_LOGS is turned
// off so a passing run doesn't dump perf lines into the TAP stream.
const ENV_KEYS = ['MEMDA_RUNTIME_DIAGNOSTICS', 'MEMDA_PERF_LOGS'];
let previousEnv = {};

before(() => {
  previousEnv = {};
  for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  process.env.MEMDA_PERF_LOGS = '0';
});

after(() => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

function parseRegisteredDescriptors() {
  const source = fs.readFileSync(AGENT_PATH, 'utf8');
  return [...source.matchAll(/scheduler\.register\(\{([\s\S]*?)\n  \}\);/g)].map((match) => match[1]);
}

let cachedDailyBackupDescriptor = null;
// agent.js's descriptor closes over `brain` and `telemetry`; both are stubbed here so the
// production onError path is exercised (not skipped) and no production code is reachable.
const telemetryErrors = [];
function dailyBackupDescriptor() {
  if (cachedDailyBackupDescriptor) return cachedDailyBackupDescriptor;
  const block = parseRegisteredDescriptors().find((candidate) => /\n\s*name:\s*'daily-backup'/.test(candidate));
  assert.ok(block, "agent.js must register a 'daily-backup' descriptor");
  cachedDailyBackupDescriptor = new Function(
    'brain', 'telemetry',
    `return ({${block}});`,
  )(
    // never reached: runOnce replaces run with a thrower
    { ensureDailyBackup: async () => ({ created: false }) },
    { trackError: (name, err) => telemetryErrors.push({ name, err }) },
  );
  return cachedDailyBackupDescriptor;
}

function rejectingPool(code) {
  const calls = [];
  const err = Object.assign(new Error(`fixture worker failure: ${code}`), { code });
  return {
    calls,
    async request(op, payload, options) {
      calls.push({ op, payload, options });
      throw err;
    },
    getStatus() { return { name: 'fake-runtime', size: 1, workers: [{ ready: true }] }; },
    async close() {},
  };
}

function recordingPool() {
  const calls = [];
  return {
    calls,
    async request(op, payload, options) {
      calls.push({ op, payload, options });
      return { ok: true };
    },
    getStatus() { return { name: 'fake-runtime', size: 1, workers: [{ ready: true }] }; },
    async close() {},
  };
}

// Registers `descriptor`, ticks once, and waits for the run to settle. The local body
// is replaced by a thrower so a silent main-thread fallback shows up as a failure
// instead of opening the production brain.
async function runOnce({ descriptor, pool, jobName = 'daily-backup' }) {
  const scheduler = new Scheduler({
    tickMs: 50,
    shutdownTimeoutMs: 500,
    minRefireGapMs: 0,
    workerPool: pool,
    workerJobs: [jobName],
    jobBreakerEnabled: false,
  });
  const settled = new Promise((resolve) => {
    scheduler.on('jobComplete', (name) => { if (name === jobName) resolve({ ok: true }); });
    scheduler.on('jobError', (name, err) => { if (name === jobName) resolve({ ok: false, err }); });
  });
  scheduler.register({
    ...descriptor,
    name: jobName,
    run: async () => { throw new Error('worker-routed job must not run on the main thread here'); },
  });
  // startDelayMs is a boot-stagger concern (off the boot/readiness path), not the
  // timeout under test; clearing the inherited first-run delay lets one _tick() dispatch.
  scheduler._jobs.get(jobName).state.nextEligibleAt = 0;
  scheduler._tick();
  const outcome = await settled;
  await scheduler.shutdown();
  return { scheduler, outcome };
}

// -------------------------------------------------------------------

describe('daily-backup descriptor and scheduler request', () => {
  it('runs hourly with a job-sized worker timeout', () => {
    const desc = dailyBackupDescriptor();
    assert.equal(desc.name, 'daily-backup');
    assert.equal(desc.intervalMs, 3600000, 'hourly idempotent check (was 24 h)');
    assert.equal(desc.workerTimeoutMs, 900000, '15-min ceiling matching CTM online backup');
    assert.equal(desc.pool, 'maintenance');
    assert.equal(desc.networkClass, 'local');
  });

  it('carries timeoutMs: 900000 on the worker request instead of the 120000 default', async () => {
    const pool = recordingPool();
    const { scheduler, outcome } = await runOnce({ descriptor: dailyBackupDescriptor(), pool });

    assert.equal(outcome.ok, true, 'the fake worker pool answers the request');
    assert.equal(pool.calls.length, 1);
    assert.equal(pool.calls[0].op, 'scheduler.runJob');
    assert.equal(pool.calls[0].payload.jobName, 'daily-backup');
    assert.equal(pool.calls[0].options.timeoutMs, 900000);
    assert.equal(pool.calls[0].options.terminateOnTimeout, true);
    // The registered descriptor keeps the job-sized ceiling as its own field: the
    // 120000 ms global default is no longer injected as desc.timeoutMs.
    const registered = scheduler.getState('daily-backup');
    assert.equal(registered.workerTimeoutMs, 900000);
    assert.equal(registered.timeoutMs, null);
    assert.equal(registered.intervalMs, 3600000);
    assert.equal(registered.worker, true);
  });
});

// -------------------------------------------------------------------

describe('runSchedulerJob forwards the runtime execution signal', () => {
  let realBrainCacheEntry = null;
  let realJobsCacheEntry = null;
  const observedOptions = [];

  before(() => {
    realJobsCacheEntry = require.cache[SCHEDULER_JOBS_PATH];
    delete require.cache[SCHEDULER_JOBS_PATH];
    realBrainCacheEntry = require.cache[BRAIN_PATH];
    require.cache[BRAIN_PATH] = {
      id: BRAIN_PATH,
      filename: BRAIN_PATH,
      loaded: true,
      exports: {
        ensureDb: () => ({}),
        ensureDailyBackup: async (options) => {
          observedOptions.push(options);
          return { created: true, backupName: 'fixture-daily.db' };
        },
      },
    };
  });

  after(() => {
    if (realBrainCacheEntry) require.cache[BRAIN_PATH] = realBrainCacheEntry;
    else delete require.cache[BRAIN_PATH];
    if (realJobsCacheEntry) require.cache[SCHEDULER_JOBS_PATH] = realJobsCacheEntry;
    else delete require.cache[SCHEDULER_JOBS_PATH];
  });

  it('passes current()?.signal through when the job runs inside a runtime execution context', async () => {
    observedOptions.length = 0;
    const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
    const controller = new AbortController();
    const result = await runtimeExecutionContext.run(
      { requestId: 'fixture', signal: controller.signal },
      () => runSchedulerJob('daily-backup'),
    );

    assert.equal(observedOptions.length, 1, 'brain.ensureDailyBackup is called exactly once');
    assert.equal(observedOptions[0].signal, controller.signal);
    assert.equal(result.created, true);
    assert.equal(result.backupName, 'fixture-daily.db');
  });

  it('passes signal: null when there is no active runtime execution context', async () => {
    observedOptions.length = 0;
    const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
    await runSchedulerJob('daily-backup');

    assert.equal(observedOptions.length, 1);
    assert.equal(observedOptions[0].signal, null);
  });
});

// -------------------------------------------------------------------

describe('terminal timeouts, including the db-process timeout code', () => {
  for (const code of TERMINAL_TIMEOUT_CODES) {
    it(`records worker_timeout and the timeout counter for ${code}`, async () => {
      const pool = rejectingPool(code);
      telemetryErrors.length = 0;
      const { scheduler, outcome } = await runOnce({ descriptor: dailyBackupDescriptor(), pool });

      assert.equal(outcome.ok, false, `${code} must surface as a job failure`);
      assert.equal(telemetryErrors.length, 1, 'the descriptor onError still reports the failure');
      assert.equal(telemetryErrors[0].name, 'daily-backup');
      assert.equal(telemetryErrors[0].err.code, code);
      assert.equal(pool.calls.length, 1, 'no main-thread retry');
      const metrics = scheduler.getMetrics();
      const jobMetrics = metrics.jobs.find((job) => job.name === 'daily-backup');
      assert.ok(jobMetrics, 'job metric recorded');
      assert.equal(jobMetrics.failed, 1);
      assert.equal(jobMetrics.lastMeta.worker_timeout, true, `${code} must record worker_timeout`);
      assert.equal(jobMetrics.lastMeta.worker_timeout_ms, 900000);
      assert.equal(jobMetrics.lastMeta.worker_error, code);
      assert.equal(metrics.timeoutCount, 1, `${code} must count as a terminal timeout`);
    });
  }

  it('does not record worker_timeout for an unrelated failure code', async () => {
    const { scheduler, outcome } = await runOnce({
      descriptor: dailyBackupDescriptor(),
      pool: rejectingPool('ENOENT'),
    });

    assert.equal(outcome.ok, false);
    const metrics = scheduler.getMetrics();
    const jobMetrics = metrics.jobs.find((job) => job.name === 'daily-backup');
    assert.equal(jobMetrics.failed, 1);
    assert.equal(jobMetrics.lastMeta.worker_timeout, undefined);
    assert.equal(jobMetrics.lastMeta.worker_error, 'ENOENT');
    assert.equal(metrics.timeoutCount, 0, 'ENOENT is not a timeout');
  });

  it('feeds the timeout cooldown for a db-process timeout but not for ENOENT', () => {
    const scheduler = new Scheduler({
      tickMs: 50,
      shutdownTimeoutMs: 500,
      minRefireGapMs: 0,
      timeoutBackoffBaseMs: 0, // keep the cooldown math out of this assertion
      timeoutBackoffMaxMs: 0,
    });
    const job = {
      descriptor: { name: 'daily-backup', intervalMs: 3600000 },
      state: { consecutiveTimeouts: 0, lastTimeoutAt: null, timeoutCooldownUntil: null },
    };

    scheduler._applyFailureCooldown(
      job,
      Object.assign(new Error('db-process child timed out'), { code: 'MEMDA_RUNTIME_PROCESS_TIMEOUT' }),
      1000,
    );
    assert.equal(job.state.consecutiveTimeouts, 1);
    assert.equal(job.state.lastTimeoutAt, new Date(1000).toISOString());

    scheduler._applyFailureCooldown(job, Object.assign(new Error('gone'), { code: 'ENOENT' }), 2000);
    assert.equal(job.state.consecutiveTimeouts, 0, 'a non-timeout failure resets the streak');
    assert.equal(job.state.lastTimeoutAt, null);
  });
});

// ------------------------------------------------------------
// A persisted schedule must never outlive the current descriptor's interval.
// daily-backup moved from 24 h to an hourly idempotent check; a
// box that upgraded mid-cycle hydrated its old `next_eligible_at` (up to 24 h
// away) verbatim and getJobsStaleness() (3 x 1 h) called the job hung while
// hydration itself was holding it back. The fix clamps at hydration:
//   nextEligibleAt = min(stored, now + startDelay + intervalMs).
// No clock is slept on: register() takes `Date.now()`, so the hydrated value is
// compared against that same `now` with tolerance only for the ms it took.

const HOURLY = 3600000;
const DAILY_START_DELAY = 185000;

function fakePersistBrain(storedByName) {
  return {
    getSchedulerJobState: (name) => storedByName[name] || null,
  };
}

function hydrateOne({ stored, descriptor }) {
  const scheduler = new Scheduler({
    tickMs: 50,
    persistJobState: true,
    persistBrain: fakePersistBrain({ 'daily-backup': stored }),
  });
  const before = Date.now();
  scheduler.register({
    name: 'daily-backup',
    intervalMs: HOURLY,
    startDelayMs: DAILY_START_DELAY,
    run: async () => ({ created: false }),
    ...descriptor,
  });
  const after = Date.now();
  return { scheduler, job: scheduler._jobs.get('daily-backup'), before, after };
}

describe('hydration caps a stranded future schedule at one interval', () => {
  it('clamps a stored next_eligible_at = now + 24h on an hourly job to at most now + startDelay + 1h', () => {
    const nowAtRegister = Date.now();
    const { job } = hydrateOne({
      stored: { next_eligible_at: nowAtRegister + 24 * HOURLY, run_count: 3, consecutive_errors: 0 },
    });

    const cap = Date.now() + DAILY_START_DELAY + HOURLY;
    assert.ok(
      job.state.nextEligibleAt <= cap,
      `hydrated nextEligibleAt ${job.state.nextEligibleAt} must be <= cap ${cap}`,
    );
    // And the job is genuinely due within the interval, not 24 h out.
    assert.ok(
      job.state.nextEligibleAt <= Date.now() + DAILY_START_DELAY + HOURLY,
      'job becomes due within one interval of restart',
    );
  });
});

describe('a stored schedule in the past or within the cap is unchanged', () => {
  it('keeps a past next_eligible_at as-is (the missed-job path must still see it)', () => {
    const past = Date.now() - 5 * HOURLY;
    const { job } = hydrateOne({ stored: { next_eligible_at: past, run_count: 1 } });
    assert.equal(job.state.nextEligibleAt, past);
  });

  it('keeps a future next_eligible_at that is already within the cap', () => {
    const soon = Date.now() + 60000; // a minute out, well under startDelay + 1 h
    const { job } = hydrateOne({ stored: { next_eligible_at: soon, run_count: 1 } });
    assert.equal(job.state.nextEligibleAt, soon);
  });

  it('falls back to today’s now + startDelay (not deferred by an interval) when the stored value is null', () => {
    const { job, before, after } = hydrateOne({ stored: { next_eligible_at: null, run_count: 1 } });
    assert.ok(job.state.nextEligibleAt >= before + DAILY_START_DELAY);
    assert.ok(job.state.nextEligibleAt <= after + DAILY_START_DELAY);
  });

  it('also falls back for a falsy 0 timestamp', () => {
    const { job, before, after } = hydrateOne({ stored: { next_eligible_at: 0, run_count: 1 } });
    assert.ok(job.state.nextEligibleAt >= before + DAILY_START_DELAY);
    assert.ok(job.state.nextEligibleAt <= after + DAILY_START_DELAY);
  });
});

describe('getJobsStaleness does not flag the job after its first run', () => {
  it('is not stale once the capped job has run within one interval', () => {
    const now = Date.now();
    const { scheduler, job, after } = hydrateOne({
      stored: {
        // Last success five hours ago — already past 3 x 1 h, so a reader that
        // never sees a fresh run would call this job hung.
        last_finished_at: new Date(now - 5 * HOURLY).toISOString(),
        next_eligible_at: now + 24 * HOURLY,
        run_count: 3,
        consecutive_errors: 0,
      },
    });

    // Regression evidence: the OLD code adopted the stored value verbatim, so
    // the job could not have run (and refreshed lastSuccessAt) before the stale
    // banner fired at 3 x its interval.
    const strandedFor = 24 * HOURLY;
    assert.ok(
      strandedFor > 3 * HOURLY,
      'the legacy 24 h strand outlives the 3 x 1 h staleness threshold',
    );
    // The cap is computed from the scheduler's OWN clock read inside register(), which is later than
    // `now` above; bound it by `after` (read once register() returned), never by `now` -- a 1 ms
    // tick between the two reads used to fail this assertion (a flake on verify).
    assert.ok(job.state.nextEligibleAt <= after + DAILY_START_DELAY + HOURLY, 'the cap removed the strand');

    // The scheduler is not started here, so _startedAt is null and the pre-boot
    // exemption is inert: staleness reads lastSuccessAt directly. Simulate the
    // first run happening at the (capped) due time.
    job.state.lastSuccessAt = job.state.nextEligibleAt;
    const stale = scheduler.getJobsStaleness({ nowMs: job.state.nextEligibleAt, multiplier: 3 });
    assert.equal(stale.count, 0, 'a job that has run on schedule is not stale');
    assert.equal(stale.names.includes('daily-backup'), false);
  });
});

describe('helper: lib/scheduler-hydration.js#hydrateNextEligibleAt', () => {
  const NOW = 1_700_000_000_000;
  const base = { now: NOW, startDelayMs: 185000, intervalMs: HOURLY };
  const cap = NOW + 185000 + HOURLY;

  it('caps a future value at now + startDelay + interval', () => {
    assert.equal(hydrateNextEligibleAt({ ...base, stored: NOW + 24 * HOURLY }), cap);
  });

  it('keeps a past value unchanged (missed-job path)', () => {
    const past = NOW - 5 * HOURLY;
    assert.equal(hydrateNextEligibleAt({ ...base, stored: past }), past);
  });

  it('keeps a future value already within the cap', () => {
    const soon = NOW + 60000;
    assert.equal(hydrateNextEligibleAt({ ...base, stored: soon }), soon);
  });

  for (const falsy of [null, undefined, 0]) {
    it(`returns now + startDelayMs for a falsy stored value (${String(falsy)})`, () => {
      assert.equal(hydrateNextEligibleAt({ ...base, stored: falsy }), NOW + 185000);
    });
  }

  it('returns now + startDelayMs for a non-numeric stored value', () => {
    assert.equal(hydrateNextEligibleAt({ ...base, stored: 'not-a-timestamp' }), NOW + 185000);
  });

  it('defaults startDelayMs and intervalMs to 0', () => {
    assert.equal(hydrateNextEligibleAt({ stored: null, now: NOW }), NOW);
    assert.equal(hydrateNextEligibleAt({ stored: NOW + 9_999, now: NOW }), NOW);
  });

  it('never returns NaN for a missing argument object', () => {
    assert.equal(hydrateNextEligibleAt(), 0);
    assert.equal(hydrateNextEligibleAt({}), 0);
  });
});

