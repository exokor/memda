'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createImageCanaryRollup, DEFAULT_WINDOW_MS } = require('../lib/image-canary-rollup');
const { routeImageCanaryResult, HOST_SCOPE_ID } = require('../lib/image-canary-result-router');

// Fake clock + timer harness, same convention as lib/session-diagnostic-coalescer.js's own
// injected now()/setTimer()/clearTimer() — no real timers, fully deterministic.
function createFakeClock() {
  let currentMs = 0;
  const timers = []; // { at, cb, cleared }
  return {
    now: () => currentMs,
    setTimer: (cb, ms) => {
      const handle = { at: currentMs + ms, cb, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => { if (handle) handle.cleared = true; },
    advance(ms) {
      currentMs += ms;
      // Fire (in order) any timer whose deadline has passed and hasn't been cleared.
      for (const handle of timers.slice()) {
        if (!handle.cleared && handle.at <= currentMs) {
          handle.cleared = true; // a real timer only fires once
          handle.cb();
        }
      }
    },
  };
}

test('failure rows are immediate and unchanged — this module never sees them', () => {
  // The module has no failure path at all: server.js keeps calling recordSessionDiagnostic
  // directly for failures. This test documents that contract by asserting recordPass() is the
  // ONLY entry point the module exposes for canary results.
  const clock = createFakeClock();
  const emitted = [];
  const rollup = createImageCanaryRollup({
    emit: (details) => emitted.push(details),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  assert.equal(typeof rollup.recordPass, 'function');
  assert.equal(Object.keys(rollup).sort().join(','), 'flushForExit,pendingCount,recordPass');
});

test('36 sessions x 6 sweeps of passes produce exactly 1 rollup row per hour with correct counts', () => {
  const clock = createFakeClock();
  const emitted = [];
  const rollup = createImageCanaryRollup({
    emit: (details) => emitted.push(details),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const sessionIds = Array.from({ length: 36 }, (_, i) => `session-${i}`);

  // 6 sweeps, 10 minutes apart (the canary's real default interval) — all inside one hour
  // (the 6th sweep lands at t=50min, still short of the 60min window opened by the 1st).
  for (let sweep = 0; sweep < 6; sweep += 1) {
    rollup.recordPass(sessionIds);
    if (sweep < 5) clock.advance(10 * 60 * 1000);
  }
  assert.equal(emitted.length, 0, 'no rollup row before the hourly window elapses');
  assert.equal(clock.now(), 50 * 60 * 1000);

  // Cross the 1h boundary from the FIRST recordPass call (t=0).
  clock.advance(DEFAULT_WINDOW_MS - clock.now());

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].passes, 6);
  assert.equal(emitted[0].sessions, 36);
  assert.ok(emitted[0].windowMs >= DEFAULT_WINDOW_MS);
});

test('a new window opens after the previous one flushes', () => {
  const clock = createFakeClock();
  const emitted = [];
  const rollup = createImageCanaryRollup({
    emit: (details) => emitted.push(details),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  rollup.recordPass(['a', 'b']);
  clock.advance(DEFAULT_WINDOW_MS);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].passes, 1);
  assert.equal(emitted[0].sessions, 2);

  rollup.recordPass(['c']);
  clock.advance(DEFAULT_WINDOW_MS);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].passes, 1);
  assert.equal(emitted[1].sessions, 1);
});

test('flushForExit drains an open window immediately without dropping the count', () => {
  const clock = createFakeClock();
  const emitted = [];
  const rollup = createImageCanaryRollup({
    emit: (details) => emitted.push(details),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  rollup.recordPass(['s1']);
  rollup.recordPass(['s2']);
  assert.equal(emitted.length, 0);
  rollup.flushForExit();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].passes, 2);
  assert.equal(emitted[0].sessions, 2);
  assert.equal(rollup.pendingCount(), 0);
});

test('flushForExit is a no-op when there is nothing pending', () => {
  const clock = createFakeClock();
  const emitted = [];
  const rollup = createImageCanaryRollup({
    emit: (details) => emitted.push(details),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  rollup.flushForExit();
  assert.equal(emitted.length, 0);
});

test('routeImageCanaryResult: a failure gets ONE host-scoped row, quiet or not (never one row per session)', () => {
  const clock = createFakeClock();
  const rollup = createImageCanaryRollup({
    emit: () => { throw new Error('a failure must never reach the rollup'); },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const recorded = [];
  const result = routeImageCanaryResult({
    failing: true,
    sessionIds: ['s1', 's2'],
    quietEnabled: true,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    rollup,
    details: { source: 'canary-v3' },
  });
  assert.equal(result.routed, 'failure-host');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].sessionId, HOST_SCOPE_ID);
  assert.ok(recorded.every((r) => r.event === 'uploads-degraded'));
});

test('routeImageCanaryResult: a pass with the flag ON (default) goes to the rollup, not a per-session row', () => {
  const clock = createFakeClock();
  const emitted = [];
  const rollup = createImageCanaryRollup({
    emit: (details) => emitted.push(details),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const recorded = [];
  const result = routeImageCanaryResult({
    failing: false,
    sessionIds: ['s1', 's2', 's3'],
    quietEnabled: true,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    rollup,
    details: { source: 'canary-v3' },
  });
  assert.equal(result.routed, 'rollup');
  assert.equal(recorded.length, 0);
  rollup.flushForExit();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].passes, 1);
  assert.equal(emitted[0].sessions, 3);
});

test('routeImageCanaryResult: CTM_CANARY_QUIET="0" (quietEnabled=false) gives an immediate but still host-scoped row', () => {
  const clock = createFakeClock();
  const rollup = createImageCanaryRollup({
    emit: () => { throw new Error('a pass must never reach the rollup when quiet is disabled'); },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const recorded = [];
  const result = routeImageCanaryResult({
    failing: false,
    sessionIds: ['s1', 's2'],
    quietEnabled: false,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    rollup,
    details: { source: 'canary-v3' },
  });
  assert.equal(result.routed, 'pass-host');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].sessionId, HOST_SCOPE_ID);
  assert.ok(recorded.every((r) => r.event === 'uploads-recovered'));
});
