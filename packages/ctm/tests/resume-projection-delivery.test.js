'use strict';

// Level-triggered resume-projection delivery (bootEpoch + attach resend + reconcile).
//
// The reconcile sweep piggybacks a resume-projection republish for any non-terminal
// resume attempt, capped at one republish per session per RESUME_PROJECTION_RECONCILE_MS
// (server.js's `_reconcileResumeProjectionRepublish`). No existing test harness exercises
// `_publishResumeLifecycle`/the reconcile sweep without booting the full server (grepped
// tests/ for `publishResumeLifecycle` and `reconcile` — the only hits mock or text-block the
// function, they don't drive the sweep itself). Rather than build a full-server harness from
// scratch, the throttle decision was extracted into a tiny pure helper
// (lib/resume-projection-republish.js) that server.js's sweep now calls — this file unit-tests
// that helper directly.

const assert = require('node:assert/strict');
const test = require('node:test');

const { shouldRepublishResumeProjection } = require('../lib/resume-projection-republish');

test('republishes immediately when there is no prior republish timestamp', () => {
  assert.equal(shouldRepublishResumeProjection(0, 1_000, 5000), true);
  assert.equal(shouldRepublishResumeProjection(undefined, 1_000, 5000), true);
  assert.equal(shouldRepublishResumeProjection(null, 1_000, 5000), true);
});

test('suppresses a republish inside the throttle window', () => {
  assert.equal(shouldRepublishResumeProjection(10_000, 12_000, 5000), false);
  assert.equal(shouldRepublishResumeProjection(10_000, 14_999, 5000), false);
});

test('allows a republish once the throttle window elapses', () => {
  assert.equal(shouldRepublishResumeProjection(10_000, 15_000, 5000), true);
  assert.equal(shouldRepublishResumeProjection(10_000, 20_000, 5000), true);
});

test('treats a non-finite/garbage lastAt as "never republished"', () => {
  assert.equal(shouldRepublishResumeProjection(NaN, 1_000, 5000), true);
  assert.equal(shouldRepublishResumeProjection('nope', 1_000, 5000), true);
  assert.equal(shouldRepublishResumeProjection(-5, 1_000, 5000), true);
});
