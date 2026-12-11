'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startBootJobWithRetry } = require('../lib/boot-job-retry');

test('boot work retries resource deferrals at a bounded fixed cadence and completes after recovery', async () => {
  let now = 0;
  let attempts = 0;
  const timers = [];
  const delays = [];
  const controller = startBootJobWithRetry('embeddings-init', async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('hard pressure');
      error.code = 'MEMDA_RESOURCE_DEFERRED';
      error.reason = 'host-hard';
      error.retryAfterMs = 90_000;
      throw error;
    }
    return { ready: true };
  }, {
    now: () => now,
    setTimer(fn, delay) {
      delays.push(delay);
      timers.push(fn);
      return { unref() {} };
    },
    logger: { error() {} },
  });

  await new Promise(setImmediate);
  assert.deepEqual(delays, [60_000]);
  now += delays[0];
  timers.shift()();
  await new Promise(setImmediate);
  assert.deepEqual(delays, [60_000, 60_000]);
  now += delays[1];
  timers.shift()();

  const result = await controller.completion;
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.deepEqual(result.value, { ready: true });
});

test('boot work reports once after the bounded retry window is exhausted', async () => {
  let now = 0;
  const timers = [];
  const reports = [];
  const controller = startBootJobWithRetry('temporal-backfill', async () => {
    const error = new Error('still critical');
    error.code = 'MEMDA_RESOURCE_DEFERRED';
    error.reason = 'host-critical';
    error.retryAfterMs = 60_000;
    throw error;
  }, {
    now: () => now,
    maxElapsedMs: 120_000,
    setTimer(fn, delay) {
      timers.push({ fn, delay });
      return { unref() {} };
    },
    onReport(report) { reports.push(report); },
    logger: { error() {} },
  });

  await new Promise(setImmediate);
  while (timers.length) {
    const timer = timers.shift();
    now += timer.delay;
    timer.fn();
    await new Promise(setImmediate);
  }
  const result = await controller.completion;
  assert.equal(result.ok, false);
  assert.equal(result.reported, true);
  assert.equal(result.reason, 'host-critical');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].attempts, 3);
});

test('cancelling boot work settles both public promises and clears a pending retry', async () => {
  const timers = [];
  const controller = startBootJobWithRetry('cancelled-job', async () => {
    const error = new Error('hard pressure');
    error.code = 'MEMDA_RESOURCE_DEFERRED';
    error.retryAfterMs = 5_000;
    throw error;
  }, {
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      timer.cleared = true;
    },
    logger: { error() {} },
  });

  const first = await controller.firstAttempt;
  assert.equal(first.ok, false);
  assert.equal(timers.length, 1);
  controller.cancel();
  const completed = await controller.completion;

  assert.equal(timers[0].cleared, true);
  assert.deepEqual(completed, {
    ok: false,
    cancelled: true,
    name: 'cancelled-job',
    attempts: 1,
  });
});

// A boot job that dies with its child (a `db-process:default exited
// (SIGABRT)` row) reports the signal, exit code, child uptime and the Node ABI.
test('a SIGABRT boot row carries signal, exit_code, child_uptime_ms and node_abi', async () => {
  const reports = [];
  const crash = Object.assign(new Error('memda-runtime:db-process:default exited (SIGABRT)'), {
    code: 'MEMDA_RUNTIME_PROCESS_EXITED', signal: 'SIGABRT', exitCode: null, childUptimeMs: 4321.4,
  });
  const controller = startBootJobWithRetry('db-process:default', async () => { throw crash; }, {
    logger: { error() {} },
    onReport: (details) => reports.push(details),
  });
  const details = await controller.completion;
  assert.equal(reports.length, 1);
  assert.equal(details.code, 'MEMDA_RUNTIME_PROCESS_EXITED');
  assert.equal(details.signal, 'SIGABRT');
  assert.equal(details.exit_code, null);
  assert.equal(details.child_uptime_ms, 4321);
  assert.equal(details.node_abi, process.versions.modules);

  const plain = await startBootJobWithRetry('plain', async () => { throw Object.assign(new Error('x'), { exitCode: 3 }); }, {
    logger: { error() {} },
  }).completion;
  assert.deepEqual([plain.signal, plain.exit_code, plain.child_uptime_ms], [null, 3, null], 'absent fields stay null');
});
