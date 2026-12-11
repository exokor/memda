'use strict';

// agent.js's deferred:embeddings-init boot job and
// lib/scheduler-worker-jobs.js's 'deferred:embeddings-init' case both called
// `require('./embeddings').init()` WITHOUT awaiting the now-async init() —
// the job reports `{ ok: true }` before embedding_map exists and any
// rejection inside init() becomes an unhandled rejection (fatal on Node 25).
// This is the smallest seam that reaches the case: runSchedulerJob() with a
// stubbed embeddings module (async init that resolves after a tick) and a
// stubbed brain (no real DB — unit tier, no DB per test hygiene rules).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');

const BRAIN_PATH = require.resolve('../brain');
const EMBEDDINGS_PATH = require.resolve('../embeddings');
const SCHEDULER_JOBS_PATH = require.resolve('../lib/scheduler-worker-jobs');

let realBrainCacheEntry;
let realEmbeddingsCacheEntry;
let realSchedulerCacheEntry;

// scheduler.getMetrics() (the `worker_used` evidence) is gated on runtime
// diagnostics; MEMDA_PERF_LOGS is turned off so a passing run doesn't dump perf lines into TAP.
const ENV_KEYS = ['MEMDA_RUNTIME_DIAGNOSTICS', 'MEMDA_PERF_LOGS'];
let previousEnv = {};

function installFakeBrain() {
  realBrainCacheEntry = require.cache[BRAIN_PATH];
  const fakeExports = { ensureDb: () => ({}) };
  require.cache[BRAIN_PATH] = { id: BRAIN_PATH, filename: BRAIN_PATH, loaded: true, exports: fakeExports };
}

function restoreBrain() {
  if (realBrainCacheEntry) require.cache[BRAIN_PATH] = realBrainCacheEntry;
  else delete require.cache[BRAIN_PATH];
}

function installFakeEmbeddings(initImpl) {
  realEmbeddingsCacheEntry = require.cache[EMBEDDINGS_PATH];
  const fakeExports = { init: initImpl };
  require.cache[EMBEDDINGS_PATH] = { id: EMBEDDINGS_PATH, filename: EMBEDDINGS_PATH, loaded: true, exports: fakeExports };
}

function restoreEmbeddings() {
  if (realEmbeddingsCacheEntry) require.cache[EMBEDDINGS_PATH] = realEmbeddingsCacheEntry;
  else delete require.cache[EMBEDDINGS_PATH];
}

before(() => {
  realSchedulerCacheEntry = require.cache[SCHEDULER_JOBS_PATH];
  delete require.cache[SCHEDULER_JOBS_PATH];
  previousEnv = {};
  for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  process.env.MEMDA_PERF_LOGS = '0';
});

after(() => {
  if (realSchedulerCacheEntry) require.cache[SCHEDULER_JOBS_PATH] = realSchedulerCacheEntry;
  else delete require.cache[SCHEDULER_JOBS_PATH];
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

describe('deferred:embeddings-init awaits embeddings.init()', () => {
  it('runSchedulerJob resolves only after init() has actually completed', async () => {
    installFakeBrain();
    let completed = false;
    // A few real microtask/macrotask hops (setImmediate, not a hardcoded setTimeout
    // delay) so a missing `await` has a real chance to resolve first.
    installFakeEmbeddings(() => new Promise((resolve) => {
      setImmediate(() => setImmediate(() => setImmediate(() => { completed = true; resolve(true); })));
    }));
    try {
      delete require.cache[SCHEDULER_JOBS_PATH];
      const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
      await runSchedulerJob('deferred:embeddings-init', {});
      assert.equal(completed, true, 'runSchedulerJob resolved before embeddings.init() actually completed — the await is missing');
    } finally {
      restoreEmbeddings();
      restoreBrain();
      delete require.cache[SCHEDULER_JOBS_PATH];
    }
  });

  it('a rejection from init() propagates out of runSchedulerJob instead of becoming an unhandled rejection', async () => {
    installFakeBrain();
    installFakeEmbeddings(() => Promise.reject(new Error('boom-init')));
    try {
      delete require.cache[SCHEDULER_JOBS_PATH];
      const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
      await assert.rejects(
        () => runSchedulerJob('deferred:embeddings-init', {}),
        /boom-init/,
      );
    } finally {
      restoreEmbeddings();
      restoreBrain();
      delete require.cache[SCHEDULER_JOBS_PATH];
    }
  });
});

// The job result must carry whether
// a model actually became active, so the boot-side re-arm (agent.js) can tell a
// successful init from "no provider yet" and retry only the latter.
describe('deferred:embeddings-init reports init() active state', () => {
  it('carries active: true when init() resolves true', async () => {
    installFakeBrain();
    installFakeEmbeddings(() => Promise.resolve(true));
    try {
      delete require.cache[SCHEDULER_JOBS_PATH];
      const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
      const result = await runSchedulerJob('deferred:embeddings-init', {});
      assert.equal(result.ok, true);
      assert.equal(result.active, true);
    } finally {
      restoreEmbeddings();
      restoreBrain();
      delete require.cache[SCHEDULER_JOBS_PATH];
    }
  });

  it('carries active: false when init() resolves false', async () => {
    installFakeBrain();
    installFakeEmbeddings(() => Promise.resolve(false));
    try {
      delete require.cache[SCHEDULER_JOBS_PATH];
      const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
      const result = await runSchedulerJob('deferred:embeddings-init', {});
      assert.equal(result.ok, true);
      assert.equal(result.active, false);
    } finally {
      restoreEmbeddings();
      restoreBrain();
      delete require.cache[SCHEDULER_JOBS_PATH];
    }
  });
});

// The scorer fit
// (`trainScorer` -> `trainLogistic` + pairwise CV over the whole pair set) must never run on the daemon
// main thread. lib/scheduler.js#_runJob sends a `worker`-declaring descriptor to the worker pool instead
// of calling run() on this thread, so `MEMDA_WRITING_SCORER_TRAIN_WORKER` (default ON) is the switch that
// keeps the fit off main: ON leaves the declaration to the scheduler's name lookup, OFF pins
// `worker: false` and restores the inline fit. These tests drive a REAL Scheduler with a
// recording pool -- the same wiring the daemon uses -- and record the thread of every `trainScorer` frame.
const TRAIN_WORKER_FLAG = 'MEMDA_WRITING_SCORER_TRAIN_WORKER';
const JOB_NAME = 'writing-pairs-build';
const WRITING_PAIRS_PATH = require.resolve('../memory/writing-pairs');
const WRITING_PAIRS = require('../memory/writing-pairs');
const { Scheduler } = require('../lib/scheduler');

const isMainThread = () => require('node:worker_threads').isMainThread;

/** The descriptor's test seam: a fast pair build, a recording scorer, and no message layer (so no brain
 *  read). Production wires these itself; here we only care which THREAD the fit runs on. */
function stubDeps(record) {
  return {
    writingPairsEnabled: () => true,
    readLastRun: () => null,
    buildPairs: async () => ({ written: 1, skipped: {}, gap: 'none' }),
    trainScorer: async () => {
      record.push(isMainThread());
      return { ok: true, pairs: 2, features: 3, pairwise_acc_cv: 0.5 };
    },
    learnProfile: async () => ({ ok: false, code: 'too_few_pairs' }),
    profileDue: () => false,
  };
}

/** The scheduler's own pool contract (mirrors tests/scheduler-daily-backup-wiring.test.js): record every
 *  request and answer it -- a worker-routed job is proven by the request, never by running run() here. */
function recordingPool() {
  const calls = [];
  return {
    calls,
    async request(op, payload, options) { calls.push({ op, payload, options }); return { ok: true }; },
    getStatus() { return { name: 'fixture-pool', size: 1, workers: [{ ready: true }] }; },
    async close() {},
  };
}

async function withTrainWorkerFlag(value, fn) {
  const saved = process.env[TRAIN_WORKER_FLAG];
  if (value === undefined) delete process.env[TRAIN_WORKER_FLAG]; else process.env[TRAIN_WORKER_FLAG] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[TRAIN_WORKER_FLAG]; else process.env[TRAIN_WORKER_FLAG] = saved;
  }
}

/** Build the descriptor under `flagValue`, register it on a real Scheduler with a recording pool, tick
 *  once, and wait for the run to settle. The descriptor's own run() is the REAL one: with stub deps it
 *  never touches a brain, and its `trainScorer` seam records the thread of every fit frame -- so a silent
 *  main-thread fallback (the flag not pinning `worker:false`, or the name lookup failing to route) shows
 *  up in `record` and in `pool.calls` instead of passing quietly. */
async function runThroughScheduler(flagValue, record) {
  return withTrainWorkerFlag(flagValue, async () => {
    const pool = recordingPool();
    const scheduler = new Scheduler({
      tickMs: 50,
      shutdownTimeoutMs: 500,
      minRefireGapMs: 0,
      workerPool: pool,
      workerJobs: [JOB_NAME],
      jobBreakerEnabled: false,
    });
    const settled = new Promise((resolve) => {
      scheduler.on('jobComplete', (name) => { if (name === JOB_NAME) resolve({ ok: true }); });
      scheduler.on('jobError', (name, err) => { if (name === JOB_NAME) resolve({ ok: false, err }); });
    });
    const descriptor = WRITING_PAIRS.writingPairsJobDescriptor({
      runIfHome: async (name, fn) => fn(),
      log: { log() {}, error() {} },
      deps: stubDeps(record),
    });
    scheduler.register({ ...descriptor, name: JOB_NAME, intervalMs: 3600000 });
    // The descriptor's own 15-min boot stagger is a startup concern, not the routing under test;
    // clearing the inherited delay lets one _tick() dispatch.
    scheduler._jobs.get(JOB_NAME).state.nextEligibleAt = 0;
    scheduler._tick();
    const outcome = await settled;
    const registered = scheduler.getState(JOB_NAME);
    const jobMetrics = (scheduler.getMetrics().jobs || []).find((job) => job.name === JOB_NAME);
    await scheduler.shutdown();
    return { outcome, calls: pool.calls, registered, jobMetrics };
  });
}

describe('scorer training is off the daemon main thread', () => {
  it('writing-pairs-build is a supported scheduler worker job', () => {
    const { supportedSchedulerWorkerJobs } = require('../lib/scheduler-worker-jobs');
    assert.ok(supportedSchedulerWorkerJobs().includes(JOB_NAME),
      'the training job must be worker-routed, not main-thread');
  });

  it('flag on: the scheduler routes the job to the worker pool -- no trainScorer frame on main', async () => {
    const record = [];
    const { outcome, calls, registered, jobMetrics } = await runThroughScheduler(undefined, record);
    assert.equal(outcome.ok, true, `job failed: ${outcome.err && outcome.err.message}`);
    assert.equal(calls.length, 1, 'a worker-routed job makes exactly one pool request');
    assert.equal(calls[0].op, 'scheduler.runJob');
    assert.equal(calls[0].payload.jobName, JOB_NAME);
    assert.equal(registered.worker, true, 'the descriptor must declare worker routing');
    assert.equal(jobMetrics.lastMeta.worker_used, true, 'the run must record worker_used:true');
    assert.equal(record.length, 0, 'a trainScorer frame ran on the main thread');
  });

  it('flag off: the job runs inline on the main thread (the flag is the only difference)', async () => {
    const record = [];
    const { outcome, calls, registered, jobMetrics } = await runThroughScheduler('0', record);
    assert.equal(outcome.ok, true, `job failed: ${outcome.err && outcome.err.message}`);
    assert.equal(calls.length, 0, 'flag off must not reach the worker pool');
    assert.equal(registered.worker, false, 'flag off pins worker:false');
    assert.equal(jobMetrics.lastMeta.worker_used, false, 'the inline run is never worker-routed');
    assert.equal(record.length, WRITING_PAIRS.REGISTERS.length, 'every register trains inline when the flag is off');
    assert.deepEqual(record, record.map(() => true), 'the inline path is the main thread');
  });

  it('a real worker thread: the worker entry records isMainThread === false for every frame', async () => {
    const code = `
      const { parentPort, workerData } = require('node:worker_threads');
      const wp = require(workerData.writingPairsPath);
      const record = [];
      // The production worker entry lib/scheduler-worker-jobs.js dispatches to, not the descriptor
      // directly -- the same call the pool makes, so the proof covers the real seam.
      const job = wp.runWritingPairsWorkerJob({
        runIfHome: async (name, fn) => fn(),
        log: { log() {}, error() {} },
        deps: {
          writingPairsEnabled: () => true,
          readLastRun: () => null,
          buildPairs: async () => ({ written: 1, skipped: {}, gap: 'none' }),
          trainScorer: async () => {
            record.push(require('node:worker_threads').isMainThread);
            return { ok: true, pairs: 2, features: 3, pairwise_acc_cv: 0.5 };
          },
          learnProfile: async () => ({ ok: false, code: 'too_few_pairs' }),
          profileDue: () => false,
        },
      });
      Promise.resolve(job).then(
        (result) => parentPort.postMessage({ record, scorers: result.scorers }),
        (err) => parentPort.postMessage({ error: String((err && err.stack) || err) }),
      );
    `;
    const worker = new Worker(code, { eval: true, workerData: { writingPairsPath: WRITING_PAIRS_PATH } });
    const message = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (exitCode) => {
        if (exitCode !== 0) reject(new Error(`training worker exited with code ${exitCode}`));
      });
    });
    await worker.terminate();
    assert.equal(message.error, undefined, `worker run failed: ${message.error}`);
    assert.equal(message.record.length, WRITING_PAIRS.REGISTERS.length, 'the worker trained every register');
    assert.deepEqual(message.record, message.record.map(() => false),
      'a trainScorer frame ran on the main thread inside the worker');
  });
});
