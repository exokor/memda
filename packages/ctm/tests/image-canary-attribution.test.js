'use strict';

// lib/image-canary-result-router.js used to fan ONE
// host-level canary failure to EVERY live session (`for (const sessionId of ids)
// recordDiagnostic(sessionId, 'uploads-degraded', ...)`) — a still-failing canary re-announces the
// same host-level condition to every session on every poll. The fix records ONE host-scoped
// diagnostic per canary episode (against the existing '__host__' sentinel id — see
// server.js:46915 / lib/server-memory-sampler.js, the same convention the memory sampler
// already uses) instead of fanning to every session. Per-session rows on an actual per-session
// state change remain server.js:2440's onDegradedChange concern (untouched by this fix).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createImageCanaryRollup } = require('../lib/image-canary-rollup');
const { routeImageCanaryResult } = require('../lib/image-canary-result-router');

function createFakeClock() {
  let currentMs = 0;
  return {
    now: () => currentMs,
    setTimer: () => ({}),
    clearTimer: () => {},
    advance(ms) { currentMs += ms; },
  };
}

test('image-canary-attribution: one failing canary result on a 40-session host writes <= 2 diagnostic rows, never one per session', () => {
  const clock = createFakeClock();
  const rollup = createImageCanaryRollup({
    emit: () => { throw new Error('a failure must never reach the rollup'); },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const sessionIds = Array.from({ length: 40 }, (_, i) => `session-${i}`);
  const recorded = [];
  const result = routeImageCanaryResult({
    failing: true,
    sessionIds,
    quietEnabled: true,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    rollup,
    details: { source: 'canary-v3' },
  });

  assert.ok(
    recorded.length <= 2,
    `expected <= 2 diagnostic rows for one host-level canary failure across 40 sessions, got ${recorded.length}`,
  );
  assert.ok(result.routed !== 'failure-immediate', 'router must not fan a host-level failure out per-session any more');
  // Whatever row(s) it does write must be host-scoped, never a real session id — the whole
  // point is that this is ONE host condition, not 40 independent per-session ones.
  for (const row of recorded) {
    assert.ok(
      !sessionIds.includes(row.sessionId),
      `diagnostic row was attributed to a real session id (${row.sessionId}) instead of a host-scoped sentinel`,
    );
    assert.equal(row.event, 'uploads-degraded');
  }
});

test('image-canary-attribution: a recovered (non-failing, non-quiet) canary result also stays host-scoped, not per-session', () => {
  const clock = createFakeClock();
  const rollup = createImageCanaryRollup({
    emit: () => { throw new Error('a pass must never reach the rollup when quiet is disabled'); },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const sessionIds = Array.from({ length: 40 }, (_, i) => `session-${i}`);
  const recorded = [];
  routeImageCanaryResult({
    failing: false,
    sessionIds,
    quietEnabled: false,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    rollup,
    details: { source: 'canary-v3' },
  });

  assert.ok(recorded.length <= 2, `expected <= 2 diagnostic rows, got ${recorded.length}`);
  for (const row of recorded) {
    assert.ok(!sessionIds.includes(row.sessionId));
    assert.equal(row.event, 'uploads-recovered');
  }
});
