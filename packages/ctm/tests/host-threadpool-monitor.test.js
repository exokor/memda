'use strict';

// Unit
// coverage for lib/host-threadpool-monitor.js. Every I/O primitive the
// monitor uses is injectable, so a "wedged threadpool" here is just a fake
// fsAccess that never calls back -- no real thread stall needed. See
// tests-integration/pool-threadpool-stall.test.js for the real-process proof
// (against an actual spawned pool with a patched fs module).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHostThreadpoolMonitor, TRACKED_TYPES } = require('../lib/host-threadpool-monitor');
const { waitFor } = require('../../../tools/wait-for');

// Polls on tools/wait-for.js with no deadline of its own: the file's hang guard is
// the only bound, so a loaded host delays the verdict but never flips it.
function waitForCondition(predicate, label = 'condition') {
  return waitFor(predicate, { intervalMs: 10, label });
}

// The monitor's own initial internal state is always 'ok' (before any frame is ever
// emitted -- see lib/host-threadpool-monitor.js's `let state = 'ok'`), so the very
// first frame this test ever sees CAN be a transition (e.g. straight into 'stalled')
// even though there is no earlier frame to diff against. Seeding `prev` with that
// same 'ok' starting point (not `null`) is what makes this count match the real
// number of state flips instead of silently undercounting the first one.
function countStateChanges(frames) {
  let changes = 0;
  let prev = 'ok';
  for (const f of frames) {
    if (f.state !== prev) changes += 1;
    prev = f.state;
  }
  return changes;
}

test('async_hooks counter sees a real fs.promises op and the report frame carries it', async () => {
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 10_000, // far longer than the test -- isolates the report path
    probeDeadlineMs: 5_000,
    reportIntervalMs: 30,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => setImmediate(cb),
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  try {
    await fs.promises.readFile(__filename);
    await waitForCondition(() => frames.some((f) => f.requestsPerMin > 0));
    const frame = frames.find((f) => f.requestsPerMin > 0);
    assert.equal(frame.state, 'ok');
    assert.ok(frame.byType.FSREQPROMISE >= 1, `expected FSREQPROMISE count, got ${JSON.stringify(frame.byType)}`);
    for (const type of TRACKED_TYPES) assert.ok(type in frame.byType, `byType missing ${type}`);
  } finally {
    monitor.stop();
  }
});

test('a probe deadline miss flips state to stalled within the deadline, exactly one transition frame', async () => {
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    // Generous relative to Node timer jitter under a loaded CI host -- the deadline
    // still comfortably proves "well under 10s" without the test itself flaking on
    // scheduling delays.
    probeIntervalMs: 60,
    probeDeadlineMs: 30,
    reportIntervalMs: 10_000,
    staleRequestMs: 10_000,
    fsAccess: () => { /* never calls back -- simulates a wedged threadpool */ },
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  try {
    await waitForCondition(() => frames.some((f) => f.state === 'stalled'));
    // Let several more probe ticks (probeIntervalMs=60 above) elapse; a wedged pool
    // must not spam a frame per tick. Named constant, not a bare literal, so the
    // "several ticks" intent is explicit.
    const SEVERAL_PROBE_TICKS_MS = 250;
    await new Promise((resolve) => setTimeout(resolve, SEVERAL_PROBE_TICKS_MS));
    const stalledFrames = frames.filter((f) => f.state === 'stalled');
    assert.equal(stalledFrames.length, 1, `expected exactly one stalled transition frame, got ${frames.length} total: ${JSON.stringify(frames)}`);
  } finally {
    monitor.stop();
  }
});

test('a stale pending request (older than staleRequestMs) flips state to stalled even if the probe itself completes', async () => {
  // The real async_hooks module is not fakeable from the outside (init/destroy
  // fire on real Node internals only) -- so this test injects a fake
  // asyncHooksModule to simulate exactly the signature of a wedged
  // threadpool op: init fires (a request started) and destroy never does
  // (the threadpool never finished it), without needing an actual stuck
  // libuv worker thread.
  let capturedHook = null;
  const fakeAsyncHooks = {
    createHook(handlers) {
      capturedHook = handlers;
      return { enable() {}, disable() {} };
    },
  };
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
    asyncHooksModule: fakeAsyncHooks,
  });
  monitor.start();
  try {
    // Simulate a FSREQCALLBACK the threadpool started and never finished.
    capturedHook.init(1, 'FSREQCALLBACK');
    await waitForCondition(() => frames.some((f) => f.state === 'stalled'), 'a stalled frame');
    const stalled = frames.find((f) => f.state === 'stalled');
    assert.ok(stalled.oldestPendingMs >= STALE_REQUEST_MS, `expected oldestPendingMs >= staleRequestMs, got ${stalled.oldestPendingMs}`);
    assert.equal(stalled.byType.FSREQCALLBACK, 1);
  } finally {
    monitor.stop();
  }
});

test('ok -> stalled -> ok emits exactly one frame per transition, plus periodic ok reports after recovery', async () => {
  let hang = true;
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 50,
    probeDeadlineMs: 30,
    reportIntervalMs: 150,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => { if (!hang) setImmediate(cb); },
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  try {
    await waitForCondition(() => frames.some((f) => f.state === 'stalled'));
    hang = false;
    await waitForCondition(() => countStateChanges(frames) >= 2, 'stalled then recovered');
    // Give the periodic report timer (reportIntervalMs=150 above) a chance to fire at
    // least once more while healthy. Named constant, not a bare literal.
    const ONE_MORE_REPORT_TICK_MS = 220;
    await new Promise((resolve) => setTimeout(resolve, ONE_MORE_REPORT_TICK_MS));
    assert.equal(countStateChanges(frames), 2, `expected exactly 2 transitions (ok->stalled->ok), frames: ${JSON.stringify(frames)}`);
    // A meaningful recovery-ordering assertion -- the recovery
    // transition frame ('ok') must exist and must arrive strictly AFTER the
    // 'stalled' transition frame (index-ordered), not just "some ok frame
    // exists somewhere" (which is trivially true even before any stall).
    const stalledIndex = frames.findIndex((f) => f.state === 'stalled');
    const recoveryIndex = frames.findIndex((f, i) => i > stalledIndex && f.state === 'ok');
    assert.ok(stalledIndex >= 0, 'expected a stalled frame');
    assert.ok(recoveryIndex > stalledIndex, `expected an ok frame after the stalled frame, frames: ${JSON.stringify(frames)}`);
  } finally {
    monitor.stop();
  }
});

test('a stale ZLIB or GETADDRINFOREQWRAP entry never flips state to stalled, but a stale FSREQPROMISE does', async () => {
  // ZLIB handles can legitimately live for minutes (a long gzip stream) and a
  // DNS lookup (GETADDRINFOREQWRAP) can legitimately take >staleRequestMs
  // before it times out on its own -- neither may drive the stalled
  // decision. Only FSREQCALLBACK/FSREQPROMISE (real fs threadpool ops) may.
  let capturedHook = null;
  const fakeAsyncHooks = {
    createHook(handlers) {
      capturedHook = handlers;
      return { enable() {}, disable() {} };
    },
  };
  const frames = [];
  const STALE_REQUEST_MS = 80;
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 30,
    probeDeadlineMs: 5_000, // large: the probe itself always completes fine
    reportIntervalMs: 10_000,
    staleRequestMs: STALE_REQUEST_MS,
    fsAccess: (p, cb) => setImmediate(cb),
    onFrame: (frame) => frames.push(frame),
    asyncHooksModule: fakeAsyncHooks,
  });
  monitor.start();
  try {
    // A 60s-old ZLIB handle and GETADDRINFOREQWRAP with no destroy -- both
    // legitimately long-lived, neither is a wedged fs threadpool.
    capturedHook.init(1, 'ZLIB');
    capturedHook.init(2, 'GETADDRINFOREQWRAP');
    // Give several probe ticks (probeIntervalMs=30) a chance to run and prove
    // these two types alone never flip state.
    const SEVERAL_PROBE_TICKS_MS = 300;
    await new Promise((resolve) => setTimeout(resolve, SEVERAL_PROBE_TICKS_MS));
    assert.ok(frames.every((f) => f.state === 'ok'), `expected only ok frames from ZLIB/GETADDRINFOREQWRAP, got: ${JSON.stringify(frames)}`);
    assert.equal(monitor.snapshot().state, 'ok');

    // Now a stale FSREQPROMISE -- this one must flip to stalled.
    capturedHook.init(3, 'FSREQPROMISE');
    await waitForCondition(() => frames.some((f) => f.state === 'stalled'), 'a stalled frame');
    const stalled = frames.find((f) => f.state === 'stalled');
    assert.ok(stalled.oldestPendingMs >= STALE_REQUEST_MS);
  } finally {
    monitor.stop();
  }
});

test('pending tracking is capped at MAX_TRACKED_PENDING and overflow is reported via pendingUntracked', async () => {
  let capturedHook = null;
  const fakeAsyncHooks = {
    createHook(handlers) {
      capturedHook = handlers;
      return { enable() {}, disable() {} };
    },
  };
  const frames = [];
  const STALE_REQUEST_MS = 50;
  const MAX_TRACKED_PENDING = 20_000;
  const TOTAL_INITS = 25_000;
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 20,
    probeDeadlineMs: 5_000,
    reportIntervalMs: 10_000,
    staleRequestMs: STALE_REQUEST_MS,
    fsAccess: (p, cb) => setImmediate(cb),
    onFrame: (frame) => frames.push(frame),
    asyncHooksModule: fakeAsyncHooks,
  });
  monitor.start();
  try {
    // Drive 25,000 fake FSREQCALLBACK inits, none ever destroyed -- simulates
    // a genuinely wedged pool where every fs request inits and never
    // finishes.
    for (let i = 1; i <= TOTAL_INITS; i += 1) {
      capturedHook.init(i, 'FSREQCALLBACK');
    }
    const snap = monitor.snapshot();
    assert.equal(snap.pendingRequests, MAX_TRACKED_PENDING, 'pending tracking must stay capped');
    assert.equal(snap.pendingUntracked, TOTAL_INITS - MAX_TRACKED_PENDING, 'overflow must be reported');

    // The oldest tracked entry (asyncId=1, inserted first) eventually passes
    // staleRequestMs, so the frame must still say 'stalled' -- the cap must
    // not silently swallow the staleness signal.
    await waitForCondition(() => frames.some((f) => f.state === 'stalled'), 'a stalled frame');
    const stalled = frames.find((f) => f.state === 'stalled');
    assert.ok(stalled.oldestPendingMs >= STALE_REQUEST_MS);
    assert.equal(stalled.pendingRequests, MAX_TRACKED_PENDING);
    assert.equal(stalled.pendingUntracked, TOTAL_INITS - MAX_TRACKED_PENDING);
  } finally {
    monitor.stop();
  }
});

test('stop() disables the async_hooks hook and clears pending tracking', async () => {
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 10_000,
    probeDeadlineMs: 5_000,
    reportIntervalMs: 10_000,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => setImmediate(cb),
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  const before = monitor.snapshot();
  monitor.stop();
  await fs.promises.readFile(__filename); // must not be counted after stop()
  const after = monitor.snapshot();
  assert.equal(after.pendingRequests, 0);
  assert.deepEqual(before.byType, after.byType, 'no new counts recorded after stop()');
});

// The frame's per-session view -- the pool wires extraSnapshot to the headless
// service's oldest in-flight ops. Report-only: the provider is merged into
// every frame, can never override `state`, and a throwing provider is
// swallowed rather than breaking the frame.
test('extraSnapshot is merged into EVERY frame, including transition and periodic frames', async () => {
  let hang = true;
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 40,
    probeDeadlineMs: 25,
    reportIntervalMs: 60,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => { if (!hang) setImmediate(cb); },
    extraSnapshot: () => ({ sessionOps: [{ sid8: 'deadbeef', op: 'serialize', ageMs: 31_000, queued: 1, seq: 3 }] }),
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  try {
    await waitForCondition(() => countStateChanges(frames) >= 1, 'a stalled transition frame');
    hang = false;
    await waitForCondition(() => countStateChanges(frames) >= 2, 'a recovery frame');
    assert.ok(frames.length >= 3, `expected several frames, got ${frames.length}`);
    for (const frame of frames) {
      assert.deepEqual(frame.sessionOps, [{ sid8: 'deadbeef', op: 'serialize', ageMs: 31_000, queued: 1, seq: 3 }],
        `every frame must carry the provider's fields: ${JSON.stringify(frame)}`);
    }
    // snapshot() is exported on the monitor object, as the contract requires.
    assert.equal(typeof monitor.snapshot, 'function');
    assert.equal(monitor.snapshot().state, 'ok');
  } finally {
    monitor.stop();
  }
});

test('a throwing extraSnapshot is ignored and can never suppress or corrupt a frame', async () => {
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 40,
    probeDeadlineMs: 20,
    reportIntervalMs: 10_000,
    staleRequestMs: 10_000,
    fsAccess: () => { /* never calls back -> the probe deadline flips state */ },
    extraSnapshot: () => { throw new Error('provider exploded'); },
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  try {
    await waitForCondition(() => frames.some((f) => f.state === 'stalled'), 'a stalled frame');
    assert.ok(frames.every((f) => typeof f.state === 'string'));
  } finally {
    monitor.stop();
  }
});

test('a provider field named `state` cannot override the monitor\'s own decision', async () => {
  const frames = [];
  const monitor = createHostThreadpoolMonitor({
    rootDir: os.tmpdir(),
    probeIntervalMs: 10_000,
    probeDeadlineMs: 5_000,
    reportIntervalMs: 25,
    staleRequestMs: 10_000,
    fsAccess: (p, cb) => setImmediate(cb),
    extraSnapshot: () => ({ state: 'stalled', sessionOps: [] }),
    onFrame: (frame) => frames.push(frame),
  });
  monitor.start();
  try {
    await waitForCondition(() => frames.length >= 1, 'a periodic frame');
    assert.ok(frames.every((f) => f.state === 'ok'), `provider-supplied state must not win: ${JSON.stringify(frames[0])}`);
    assert.deepEqual(frames[0].sessionOps, []);
  } finally {
    monitor.stop();
  }
});

test('the pool host wires the provider to the headless service\'s oldest in-flight ops (source pin)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), 'utf8');
  assert.match(
    src,
    /extraSnapshot: \(\) => \(\{ sessionOps: headless\.oldestInFlightOps\(5\) \}\)/,
    'the pool host must be the one that supplies the frame\'s per-session view',
  );
});
