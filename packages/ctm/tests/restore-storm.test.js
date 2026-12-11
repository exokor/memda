'use strict';

// Pure decision logic for the post-restore read-pool stampede fix.
//
// PROBLEM: heavy off-thread reads (getAllSessionsData, computeUserPromptIndex,
// listRichWorktrees, …) fall back to a SYNCHRONOUS main-thread compute when the pool
// times out with nothing cached. During the restore storm — and the SECOND stampede
// right after _restoreInProgress clears (post-restore broadcast + auto-resume + every
// UI tab cold-loading at once) — that fallback freezes the event loop for 10–60s.
//
// inRestoreStorm() identifies that whole window (restore loop + a grace period after it
// completes). offthreadFallback() decides what onFail serves: always the last-good cache
// if present; during the storm a degraded value (NEVER a main-thread compute); only when
// calm + cold does it build once on the main thread (boot still recovers immediately).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { inRestoreStorm, offthreadFallback, createRestoreAdmissionController } = require('../lib/resume-admission');

test('inRestoreStorm: true while the restore loop is running', () => {
  assert.equal(inRestoreStorm({ restoreInProgress: true, restoreCompletedAt: 0, now: 1000, graceMs: 90000 }), true);
});

test('inRestoreStorm: true within the grace window after restore completes', () => {
  const now = 1_000_000;
  assert.equal(inRestoreStorm({ restoreInProgress: false, restoreCompletedAt: now - 1000, now, graceMs: 90000 }), true);
});

test('inRestoreStorm: false once the grace window has elapsed', () => {
  const now = 1_000_000;
  assert.equal(inRestoreStorm({ restoreInProgress: false, restoreCompletedAt: now - 200000, now, graceMs: 90000 }), false);
});

test('inRestoreStorm: false when no restore has happened', () => {
  assert.equal(inRestoreStorm({ restoreInProgress: false, restoreCompletedAt: 0, now: 1000, graceMs: 90000 }), false);
});

test('offthreadFallback: always prefers the last-good cache (no compute)', () => {
  let computed = 0;
  const out = offthreadFallback({ inStorm: false, hasCached: true, cached: ['good'], mainCompute: () => { computed++; return ['fresh']; }, stormEmpty: [] });
  assert.deepEqual(out, ['good']);
  assert.equal(computed, 0, 'must not compute when a cached value exists');
});

test('offthreadFallback: during the storm with no cache, serves the degraded value and NEVER computes on main', () => {
  let computed = 0;
  const out = offthreadFallback({ inStorm: true, hasCached: false, cached: null, mainCompute: () => { computed++; return ['fresh']; }, stormEmpty: [] });
  assert.deepEqual(out, [], 'serves the degraded empty value');
  assert.equal(computed, 0, 'MUST NOT run the heavy compute on the main thread during the storm');
});

test('offthreadFallback: when calm and cold, builds once on the main thread (boot recovers immediately)', () => {
  let computed = 0;
  const out = offthreadFallback({ inStorm: false, hasCached: false, cached: null, mainCompute: () => { computed++; return ['fresh']; }, stormEmpty: [] });
  assert.deepEqual(out, ['fresh']);
  assert.equal(computed, 1, 'calm cold miss still builds once on main for an immediate result');
});

test('restore admission: Tier B is blocked until Tier A drains and settle window elapses', () => {
  let t = 1000;
  const ctl = createRestoreAdmissionController({
    now: () => t,
    monitor: false,
    tierBSettleMs: 5000,
    delayWindowMs: 10000,
    delayMaxMs: 200,
    getDelayMaxMs: () => 0,
  });

  assert.equal(ctl.canAdmitTierB().allowed, false, 'no drain marker means no Tier-B admission');
  ctl.markTierAActive('restore-start');
  assert.deepEqual(ctl.canAdmitTierB().reason, 'tier_a_active');

  ctl.markTierADrained('restore-drained');
  t += 4999;
  assert.deepEqual(ctl.canAdmitTierB().reason, 'tier_b_settle');
  t += 1;
  assert.equal(ctl.canAdmitTierB().allowed, true);
});

test('restore admission: recent loop delay over threshold blocks Tier B and later recovers', () => {
  let t = 100;
  let delay = 250;
  const ctl = createRestoreAdmissionController({
    now: () => t,
    monitor: false,
    tierBSettleMs: 0,
    delayWindowMs: 10000,
    delayMaxMs: 200,
    getDelayMaxMs: () => delay,
  });
  ctl.markTierAActive();
  ctl.markTierADrained();

  let decision = ctl.canAdmitTierB();
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'loop_delay');

  delay = 0;
  t += 5000;
  assert.equal(ctl.canAdmitTierB().allowed, false, 'first calm sample is still inside the rolling delay window');
  t += 6000;
  decision = ctl.canAdmitTierB();
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, 'admitted');
});
