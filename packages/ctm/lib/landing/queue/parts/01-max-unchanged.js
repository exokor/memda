'use strict';
const S = require('../state');


// The ETA estimate used to live here (`ETA_SAMPLES`/`ETA_WINDOW`, `recentGateSeconds`, `etaSeconds`:
// position × the median of the last 20 gate seconds). It moved to `lib/landing/eta.js`
// because that formula counted
// one sample per MEMBER of a batch and one position per JOB — wrong under batching. `median` stays:
// merge-delta.js reads it.

// The start cap. A job — and every requeue path in
// this module — may start at most this many times on ONE tip; the next take finishes it
// `failed`/`retry_exhausted` instead of gating it again. The counter lives on the job record as
// `starts = { tip, count }`: incremented by the take (`queue-batches.js`, the only `in_progress`
// writer), KEPT by the requeue paths that carry a verdict about this job's own code
// (`requeueHalf`/bisect, `attributed_regate`, `requeueBaseBroken`), REFUNDED by the ones that do not
// (`refundedStarts`: preempt, conflict-skip, inconclusive, dead-runner reap), and reset by
// `retipQueuedJob` (a new tip is new work). Read per take, so a long-lived runner and a test both see
// the environment the run was started with; `LAND_MAX_UNCHANGED_STARTS=0` disables the cap entirely
// (the previous behaviour: a job with a failing tip is re-gated for as long as its batch keeps looping).
function maxUnchangedStarts() {
  const value = S.intFlag('LAND_MAX_UNCHANGED_STARTS', 3);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

// (house rule "Do not clean or reset a human's checkout"): a gate PASS
// followed by a `target_dirty` refusal is a HOLD, not a terminal block — ON in source, and
// `LAND_TARGET_DIRTY_HOLD=0` restores the old terminal `blocked/target_dirty`. Read per call, so
// a long-lived runner and a test both see the environment the run was started with.
function targetDirtyHoldEnabled() {
  return S.strFlag('LAND_TARGET_DIRTY_HOLD', '1') !== '0';
}

// The starts already recorded for THIS tip, or 0 when the record carries none (a job queued before
// this change, or one whose tip has moved under it). Pure.
function startsForTip(job) {
  const starts = job && job.starts;
  if (!starts || typeof starts !== 'object') return 0;
  if (starts.tip !== job.tip) return 0;
  return Number.isInteger(starts.count) && starts.count > 0 ? starts.count : 0;
}
exports.maxUnchangedStarts = maxUnchangedStarts;
exports.targetDirtyHoldEnabled = targetDirtyHoldEnabled;
exports.startsForTip = startsForTip;
