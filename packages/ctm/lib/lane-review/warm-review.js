'use strict';

// The WARM re-review cluster of the final-review door, extracted from lib/lane-review/final-review.js (that
// door hub is at its file-size cap; receipt wiring still has to be added there). It holds the reviewer
// last-call read (`readReviewerLastCall`), the delta side file (`writeDeltaSideFile`), the warm/fresh
// bridge (`selectReviewer`) and the resume path (`warmReReview`), plus the warm row-mode/reason constants.
//
// NO EDGE BACK INTO final-review.js. The door's own store seams the cluster calls back through —
// `insertReviewRow`, `laneReviewMutate` and `readWorkerRow` — arrive ON the `d` deps bag (the door spreads
// them in), so this module never requires the door hub and no cycle appears. The shared side-file NAME rides
// the same ledger module the door names its side files from, the git runner and side-file writer stay in the
// trial checkpoint module (one writer, two callers), and the PURE warm/fresh decision stays in
// ./reviewer-pick.js.

const checkpoint = require('../lane-trial/checkpoint');
const { sideFileName } = require('./doubt-ledger');
const { pickReviewer } = require('./reviewer-pick');
const { HEAD_RE } = require('./constants');

/** The reviewer mode a row records for a warm re-review. */
const REVIEWER_MODE_WARM = 'warm';
/** The reason a warm pick carries (`pickReviewer`'s own success reason). */
const REVIEWER_REASON_WARM = 'warm';
/** The reason a fresh launch records after a REFUSED warm resume — the prior reviewer existed but
 *  could not be resumed, so the lane still gets a reviewer (never leave a lane without one). */
const REVIEWER_REASON_RESUME_FALLBACK = 'not_resumable';

/**
 * The reviewer session's NEWEST usage call — the `ts` the warm
 * window is measured from, plus the four context columns `pickReviewer` sums. A read failure is
 * REPORTED and answered as `null`, which the picker reads as `cache_lapsed` and starts FRESH: a ledger
 * this process cannot read must never turn into a refusal (never leave the lane without one).
 * @param {object} d the resolved door deps
 * @param {string} workerId the reviewer session id
 * @returns {Promise<object|null>}
 */
async function readReviewerLastCall(d, workerId) {
  if (typeof d.readNewestCall !== 'function') return null;
  try {
    return (await d.readNewestCall({ ctmSessionId: workerId })) || null;
  } catch (error) {
    // REPORT: an unreadable ledger is "no last call" -- fresh with `cache_lapsed`, never a refusal.
    console.warn(`[final-review] could not read the newest call for ${workerId}: ${error && error.message}`);
    return null;
  }
}

/**
 * The DELTA side file — the diff of the previously reviewed head..the new head. The path is
 * always written (the text names it unconditionally); an unresolvable or identical previous head
 * yields an EMPTY file, and the reviewer still has the full new diff it was also given.
 * @param {Function} git the async argv runner
 * @param {string} cwd the lane worktree
 * @param {string} head12 the NEW head's first 12 hex
 * @param {string} priorHead the head the previous round reviewed
 * @param {string} head the new head
 * @param {number} [slot] the reviewer slot — its own delta side file
 * @returns {Promise<string>} the file's absolute path
 */
async function writeDeltaSideFile(git, cwd, head12, priorHead, head, slot = 1) {
  let delta = '';
  if (priorHead !== head && HEAD_RE.test(String(priorHead || ''))) {
    const result = await git(cwd, ['diff', String(priorHead), 'HEAD', '--no-color']);
    if (result && result.ok) delta = result.stdout;
  }
  return checkpoint.writeSideFile(cwd, sideFileName(head12, slot, 'delta.diff'), delta);
}

/**
 * The WARM re-review. The row is inserted FIRST,
 * then the lane's prior reviewer is RESUMED for the next round through the internal resume path
 * (`resumeWorkerSession`, injected) — NO `createWorkerSession`, NO new worker row. The resume carries
 * `continuation:'re_review'` and the delta data, and it rewrites the worker's launch record with the NEW
 * `finalReviewId`, so the terminal settle (`_settleFinalReviewForWorker`) settles THIS round's row.
 *
 * @returns {Promise<object|null>} the door answer, or `null` when the resume is refused/blocked — the
 *   caller then launches a FRESH reviewer with reason `not_resumable` (never leave the lane
 *   without one). The warm row is settled `invalid`/`resume_refused` in that case.
 */
async function warmReReview(args, d) {
  const { insertReviewRow, laneReviewMutate } = d;
  const {
    callerCtmSessionId, lane, cwd, head, mergeBase, patchId, round, reviewId, reviewerModel,
    reviewerRoute, leadModel, priorWorkerId, priorHead, diffPath, requestedAt, slot = 1, ledgerPath = null,
    // This round's CTM-run importer receipt (`<head12>[.s2].tests.md`), named in
    // the continuation exactly as the fresh brief names it. Absent/empty when the receipt flag is off.
    testsPath = null,
  } = args;
  const resume = d.resumeWorkerSession;
  if (typeof resume !== 'function') {
    // REPORT: no resume seam on this server -- the lane still gets a reviewer (the fresh path).
    console.warn('[final-review] resumeWorkerSession was not injected for the final-review door; launching fresh.');
    return null;
  }
  insertReviewRow(d, {
    id: reviewId, ticketId: lane.ticketId, reviewerSlot: slot, round, head, mergeBase, patchId, leadModel,
    workerCtmSessionId: null, workerGeneration: null,
    reviewerMode: REVIEWER_MODE_WARM, reviewerReason: REVIEWER_REASON_WARM,
    reviewerModel, reviewerRoute, state: 'requested',
    verdict: null, confidence: null, findingsCount: null, invalidReason: null, escalatedTrigger: null,
    requestedAt, settledAt: null,
  });
  const deltaPath = await writeDeltaSideFile(d.git, cwd, head.slice(0, 12), priorHead, head, slot);
  let resumed;
  try {
    resumed = await resume(priorWorkerId, {
      // The `message` still rides the receipt/idempotency contract; the PROMPT element for a re-review
      // is the delta text (worker-continuation.js renders it from `reviewContinuation`).
      message: `Re-review round ${round} for head ${head}.`,
      clientMessageId: `re-review:${reviewId}`,
      workerProfile: 'review',
      parentAgentSessionId: callerCtmSessionId,
      continuation: 're_review',
      reviewContinuation: { round, diffPath, mergeBase, head, deltaPath, ledgerPath, testsPath },
      finalReviewId: reviewId,
    });
  } catch (error) {
    // REPORT: a THROWN resume is the same answer as a blocked one -- fall back to a fresh reviewer.
    resumed = { accepted: false, code: (error && error.code) || 'resume_failed', message: (error && error.message) || String(error) };
  }
  if (!resumed || resumed.accepted !== true) {
    const code = String((resumed && resumed.code) || 'resume_failed');
    console.warn(`[final-review] warm resume refused for ${reviewId} (${code}); launching a fresh reviewer.`);
    try {
      laneReviewMutate(d, 'settleFinalReviewRow', {
        id: reviewId, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
        invalidReason: 'resume_refused', escalatedTrigger: null, settledAt: d.now(),
        workerCtmSessionId: priorWorkerId,
      });
    } catch (error) {
      // REPORT: the fresh fallback below is the answer the caller must see; a failed invalidate is secondary.
      console.warn(`[final-review] could not invalidate ${reviewId} after a refused warm resume: ${error && error.message}`);
    }
    return null;
  }
  const generation = Number((resumed && (resumed.generation || resumed.worker_generation)) || 2);
  const workerGeneration = Number.isFinite(generation) ? generation : 2;
  try {
    laneReviewMutate(d, 'attachFinalReviewWorker', { id: reviewId, workerCtmSessionId: priorWorkerId, workerGeneration });
  } catch (error) {
    // REPORT: the resumed reviewer is running and the caller must get its answer; an unbound id only
    // costs the stale-recovery path a lookup, never the review itself.
    console.warn(`[final-review] could not attach the resumed reviewer to ${reviewId}: ${error && error.message}`);
  }
  return {
    ok: true,
    review_id: reviewId,
    round,
    head,
    merge_base: mergeBase,
    patch_id: patchId,
    worker_ctm_session_id: priorWorkerId,
    reviewer: {
      ctm_session_id: priorWorkerId, generation: workerGeneration,
      mode: REVIEWER_MODE_WARM, reason: REVIEWER_REASON_WARM, model: reviewerModel, route: reviewerRoute,
    },
  };
}

/**
 * Warm or fresh? The decision is PURE (`./reviewer-pick`);
 * this only feeds it the facts the door holds — the lane's reviews (newest first), the newest review's
 * worker row, that session's newest provider call, the clock and the flag. Both reads REPORT and answer
 * unknown rather than throwing, so a broken lookup degrades to the FRESH path.
 */
async function selectReviewer(d, lane, prior) {
  const { readWorkerRow } = d;
  const priorWorkerId = prior.length > 0 && prior[0].workerCtmSessionId ? String(prior[0].workerCtmSessionId) : '';
  return pickReviewer({
    ticketId: lane.ticketId,
    priorReviews: prior,
    priorWorkerRow: priorWorkerId ? readWorkerRow(d, priorWorkerId) : null,
    lastCall: priorWorkerId ? await readReviewerLastCall(d, priorWorkerId) : null,
    nowMs: Date.parse(d.now()),
    warmEnabled: d.warmEnabled,
    laneEnded: Boolean(lane.ended),
  });
}

module.exports = {
  readReviewerLastCall,
  writeDeltaSideFile,
  warmReReview,
  selectReviewer,
  REVIEWER_MODE_WARM,
  REVIEWER_REASON_WARM,
  REVIEWER_REASON_RESUME_FALLBACK,
};
