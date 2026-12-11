'use strict';

// The pool records the latest `progress` message per
// in-flight request, and includes `lastStep=` in its timeout error message when a progress
// message arrived before expiry -- omitted (message unchanged) when none did. Driven with a fake
// worker (matches tests/launch-plan-pool.01.test.js's ControllableWorker pattern) -- never a
// real worker_threads Worker.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { LaunchPlanUnavailableError, createLaunchPlanPool } = require('../lib/launch-plan-pool');

class ControllableWorker extends EventEmitter {
  constructor() {
    super();
    this.posted = [];
    // Each test drives online explicitly; no late real-clock event can escape.
  }
  unref() {}
  postMessage(message) { this.posted.push(message); }
  async terminate() { return 0; }
  progress(requestId, step, elapsedMs) {
    // Matches the worker's LITERAL wire shape (lib/launch-plan-worker.js postProgress): no
    // requestId at all — the pool must resolve the pending entry via the slot's
    // busyRequestId, not by echoing a requestId the worker never sends. `requestId` stays a
    // parameter only so call sites read naturally; it is deliberately never put on the
    // message.
    this.emit('message', { type: 'progress', step, elapsedMs });
  }
  respond(requestId, result) {
    this.emit('message', { type: 'result', requestId, result });
  }
}

test('a timeout after a progress message names the lastStep and its elapsedMs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const workers = [];
  class TrackingWorker extends ControllableWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 20 });
  try {
    const p = pool.prepare({ sessionId: 'a' });
    const rejected = assert.rejects(p, (error) => {
      assert.match(error.message, /lastStep=mcpEnsure at 14000ms/);
      return true;
    });
    workers[0].emit('online');
    assert.equal(workers.length, 1);
    const requestId = workers[0].posted[0].requestId;

    workers[0].progress(requestId, 'rolloutIdx', 3);
    workers[0].progress(requestId, 'cli', 4);
    workers[0].progress(requestId, 'mcpEnsure', 14000);

    t.mock.timers.tick(20);
    await rejected;
  } finally {
    await pool.close();
  }
});

// A real launch now posts progress too (see tests/launch-plan-maintenance-timing.test.js's
// new case) -- a pool timeout after a `codexHealth` progress message must name it on
// `error.detail.lastStep`, in the log line's `lastStep=`, and the log line itself must be
// emitted exactly once (before this change, a timeout logged nothing at all).
test('a timeout after codexHealth progress names lastStep=codexHealth on the error detail and logs one [launch-plan] line', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const workers = [];
  class TrackingWorker extends ControllableWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 20 });
  const originalConsoleLog = console.log;
  const logLines = [];
  console.log = (...args) => { logLines.push(args.join(' ')); };
  try {
    const p = pool.prepare({ sessionId: 'sess-codexhealth' });
    const rejected = assert.rejects(p, (error) => {
      assert.equal(error.detail.lastStep, 'codexHealth');
      return true;
    });
    workers[0].emit('online');
    assert.equal(workers.length, 1);
    const requestId = workers[0].posted[0].requestId;

    workers[0].progress(requestId, 'cwdGuard', 0);
    workers[0].progress(requestId, 'projectConfig', 1);
    workers[0].progress(requestId, 'cliResolve', 2);
    workers[0].progress(requestId, 'codexHealth', 5000);

    t.mock.timers.tick(20);
    await rejected;

    const timeoutLines = logLines.filter((line) => line.startsWith('[launch-plan] timeout '));
    assert.equal(timeoutLines.length, 1, 'exactly one [launch-plan] timeout line');
    assert.match(timeoutLines[0], /lastStep=codexHealth/);
    assert.match(timeoutLines[0], /phase=running/);
    assert.match(timeoutLines[0], /sessionId=sess-codexhealth/);
  } finally {
    console.log = originalConsoleLog;
    await pool.close();
  }
});

test('a timeout with no progress message never mentions lastStep=', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const workers = [];
  class TrackingWorker extends ControllableWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 20 });
  try {
    const p = pool.prepare({ sessionId: 'a' });
    const rejected = assert.rejects(p, (error) => {
      assert.doesNotMatch(error.message, /lastStep=/);
      return true;
    });
    workers[0].emit('online');
    assert.equal(workers.length, 1);
    // No progress() call at all -- the worker is just slow/hung.
    t.mock.timers.tick(20);
    await rejected;
  } finally {
    await pool.close();
  }
});

// The RUNNING-timeout path must expose the same worker-quiescence fence as every
// other retirement path, and it must not be satisfied by anything but the owned worker's own exit
// (or a successful terminate). Driven with a fake worker: no real Worker, no real timer.
test('a running timeout exposes a workerQuiesced fence that settles with the owned worker', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  const workers = [];
  class CountingWorker extends ControllableWorker {
    constructor() {
      super();
      this.terminateCalls = 0;
      workers.push(this);
    }
    async terminate() { this.terminateCalls += 1; return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: CountingWorker, poolSize: 1, requestTimeoutMs: 20 });
  try {
    const pending = pool.prepare({ sessionId: 'fence-running' });
    const rejected = pending.then(() => null, (error) => error);
    workers[0].emit('online');
    const requestId = workers[0].posted[0].requestId;
    workers[0].progress(requestId, 'codexHealth', 1500);
    t.mock.timers.tick(20);
    const error = await rejected;
    assert.ok(error instanceof LaunchPlanUnavailableError);
    assert.ok(error.workerQuiesced instanceof Promise, 'the fence travels with the rejection');
    assert.ok(!Object.keys(error).includes('workerQuiesced'), 'the fence is private (non-enumerable)');
    assert.equal(workers[0].terminateCalls, 1, 'the fence asks the owned worker to stop exactly once');
    // The fake terminate() resolves, which IS proof the worker stopped, so awaiting the fence returns.
    await error.workerQuiesced;
  } finally {
    await pool.close();
  }
});

test('a QUEUED timeout (no worker ever available) never tears a worker down and owns no writer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 3_000_000 });
  const workers = [];
  // A worker that can never start: the pool schedules its restart FAR beyond this request's budget, so
  // the request is GENUINELY queued — there is no running request whose expiry could free capacity and
  // dispatch it first (the previous fixture's failure: `phase` measured 'running'). No sleeps, no
  // wall-clock assertions; the state is fixed by construction.
  class UnavailableWorker extends ControllableWorker {
    constructor() {
      super();
      this.terminateCalls = 0;
      workers.push(this);
      throw new Error('worker unavailable');
    }
    async terminate() { this.terminateCalls += 1; return 0; }
  }
  const pool = createLaunchPlanPool({
    WorkerImpl: UnavailableWorker, poolSize: 1, requestTimeoutMs: 20, restartBackoffMs: 5_000,
  });
  try {
    const queued = pool.prepare({ sessionId: 'fence-queued' }, { lane: 'background' });
    // The rejection handler is installed BEFORE the mock clock moves: a rejection without a handler on
    // the tick it happens is an unhandled rejection, which is a defect rather than a test signal.
    const queuedRejection = queued.then(() => null, (error) => error);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(workers.length >= 1, true, 'the pool tried to start a worker');
    assert.equal(workers.every((worker) => worker.posted.length === 0), true,
      'a worker that never started was never posted to');
    assert.equal(pool.getStatus().queueDepth, 1, 'the request is still queued, not dispatched');

    t.mock.timers.tick(20);
    const error = await queuedRejection;
    assert.ok(error instanceof LaunchPlanUnavailableError);
    assert.equal(error.detail.phase, 'queued');
    // Nothing was torn down on this request's behalf: it never owned a worker to tear down.
    assert.equal(workers.every((worker) => worker.terminateCalls === 0), true,
      'a queued item never owns a worker to tear down');
    let queuedSettled = false;
    error.workerQuiesced.then(() => { queuedSettled = true; }, () => { queuedSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queuedSettled, true, 'a never-dispatched request\'s fence is already fulfilled');
    await error.workerQuiesced;
  } finally {
    await pool.close();
  }
});
