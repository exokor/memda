'use strict';
// The write-callback timeout
// ladder and the ack-retry-then-keyframe path were deleted with the chunked apply/ack-transport
// retry machinery -- acks once, from the write's own callback, no retry loop. The pure
// decision function below (frameApplyTimeoutDecision) is an unrelated utility the writer-health
// sweep still uses and stays. `watchdogEscalationDecision` is deleted --
// its only production caller (the liveness watchdog) was deleted with it, and the
// dead export is retired along with it.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  frameApplyTimeoutDecision,
  watchdogEscalationDecision,
} = require('../public/js/state-sync-client');

test('frame apply deadline is pure and escalates only for a visible expired latch', () => {
  assert.equal(frameApplyTimeoutDecision({ applyPendingSinceMs: 1000, nowMs: 10999 }), 'none');
  assert.equal(frameApplyTimeoutDecision({ applyPendingSinceMs: 1000, nowMs: 11000, hidden: true }), 'clear-and-beacon');
  assert.equal(frameApplyTimeoutDecision({ applyPendingSinceMs: 1000, nowMs: 11000, hidden: false }), 'ladder');
});

test('watchdogEscalationDecision no longer exists on the module', () => {
  assert.equal(watchdogEscalationDecision, undefined);
});
