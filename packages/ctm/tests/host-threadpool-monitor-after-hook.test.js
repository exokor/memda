'use strict';

// the monitor observes request completion with `after`, and NEVER registers a `destroy`
// hook. A scratch probe on the pinned Node v25.2.1 / libuv 1.51.0 showed `after`
// fires for both FSREQCALLBACK and FSREQPROMISE, and that {init,after} is measurably
// cheaper than {init,destroy} for awaited promises -- and a `destroy` hook is what forces
// Node to track every Promise through the GC (async_hooks docs). This file is the
// meta-test: a planted never-finishing fs request must still be reported stale.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');

const { createHostThreadpoolMonitor } = require('../lib/host-threadpool-monitor');
const { waitFor } = require('../../../tools/wait-for');

function waitForCondition(predicate, label = 'condition') {
  return waitFor(predicate, { intervalMs: 10, label });
}

function captureFakeAsyncHooks() {
  const captured = { handlers: null };
  return {
    captured,
    module: {
      createHook(handlers) {
        captured.handlers = handlers;
        return { enable() {}, disable() {} };
      },
    },
  };
}

test('the monitor registers `after`, never `destroy`', () => {
  const { captured, module } = captureFakeAsyncHooks();
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 10_000,
    probeDeadlineMs: 5_000,
    reportIntervalMs: 10_000,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => setImmediate(cb),
    asyncHooksModule: module,
  });
  monitor.start();
  try {
    assert.ok(captured.handlers, 'a hook was created');
    assert.equal(typeof captured.handlers.init, 'function');
    assert.equal(typeof captured.handlers.after, 'function', 'completion must be observed with after');
    assert.equal(captured.handlers.destroy, undefined,
      'a destroy hook is what enables per-Promise GC tracking -- it must not be registered');
  } finally {
    monitor.stop();
  }
});

test('a completed tracked request is pruned by the after callback', () => {
  const { captured, module } = captureFakeAsyncHooks();
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 10_000,
    probeDeadlineMs: 5_000,
    reportIntervalMs: 10_000,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => setImmediate(cb),
    asyncHooksModule: module,
  });
  monitor.start();
  try {
    captured.handlers.init(101, 'FSREQCALLBACK');
    captured.handlers.init(102, 'FSREQPROMISE');
    assert.equal(monitor.snapshot().pendingRequests, 2, 'both inits are tracked while in flight');
    // `after` takes only asyncId (async_hooks signature), and that is all the monitor needs:
    // `pending` is keyed by asyncId.
    captured.handlers.after(101);
    assert.equal(monitor.snapshot().pendingRequests, 1, 'a completed request is pruned');
    captured.handlers.after(102);
    assert.equal(monitor.snapshot().pendingRequests, 0, 'both completed requests are pruned');
  } finally {
    monitor.stop();
  }
});

test('a planted never-finishing fs request is still reported stale (no after fires)', async () => {
  const { captured, module } = captureFakeAsyncHooks();
  const frames = [];
  const STALE_REQUEST_MS = 80;
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 50,
    probeDeadlineMs: 5_000, // large: the probe itself always completes fine
    reportIntervalMs: 10_000,
    staleRequestMs: STALE_REQUEST_MS,
    fsAccess: (p, cb) => setImmediate(cb),
    onFrame: (frame) => frames.push(frame),
    asyncHooksModule: module,
  });
  monitor.start();
  try {
    // init fires (the threadpool started a request) and `after` never does (it never finished).
    captured.handlers.init(1, 'FSREQPROMISE');
    await waitForCondition(() => frames.some((f) => f.state === 'stalled'), 'a stalled frame');
    const stalled = frames.find((f) => f.state === 'stalled');
    assert.ok(stalled.oldestPendingMs >= STALE_REQUEST_MS,
      `expected oldestPendingMs >= staleRequestMs, got ${stalled.oldestPendingMs}`);
    assert.equal(stalled.byType.FSREQPROMISE, 1);
  } finally {
    monitor.stop();
  }
});

test('a REAL fs request is tracked by init and pruned by after (no destroy hook exists)', async () => {
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 10_000, // far longer than the test -- isolates the async_hooks path
    probeDeadlineMs: 5_000,
    reportIntervalMs: 30,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => setImmediate(cb),
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  try {
    await fs.promises.readFile(__filename);
    await waitForCondition(() => frames.some((f) => f.requestsPerMin > 0), 'a report frame with counts');
    // The report frame is the one carrying the window's byType counts (a later report resets
    // them), so assert on the frame, not on a snapshot taken after the window rolled over.
    const counted = frames.find((f) => f.requestsPerMin > 0);
    assert.equal(counted.state, 'ok');
    assert.ok(counted.byType.FSREQPROMISE >= 1, `expected FSREQPROMISE count, got ${JSON.stringify(counted.byType)}`);
    await waitForCondition(() => monitor.snapshot().pendingRequests === 0, 'the request to be pruned by after');
    assert.equal(monitor.snapshot().pendingRequests, 0, 'a completed fs request is pruned (no destroy hook is needed)');
  } finally {
    monitor.stop();
  }
});
