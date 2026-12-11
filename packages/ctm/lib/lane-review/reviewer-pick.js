'use strict';

// `pickReviewer` — the PURE decision that says whether a re-review in the SAME lane resumes the lane's
// previous reviewer (a cache hit) or starts a fresh one (with the findings ledger in
// its brief). It performs NO I/O, reads NO clock and touches NO store: the door reads `priorReviews`, the
// worker row and the reviewer's newest usage call and hands them in, so the rule is a table and a
// property test rather than an integration.
//
// THE WARM WINDOW IS A PROVIDER-CACHE WINDOW, NOT A PROCESS ONE: a reviewer always EXITS
// after its report; "warm" means its provider transcript was last written within REVIEWER_WARM_MS
// (`stop-compact.js`'s MAX_IDLE_MS), so a resume re-reads the prefix from the provider cache. A
// missing `lastCall` (an unreadable ledger) is treated the
// same as a lapsed one — the door REPORTS the read failure and starts fresh (`cache_lapsed`), never a
// refusal.
//
// ONE LANE ONLY: the candidate is the newest review OF THIS TICKET. A prior reviewer belonging to
// another ticket is never resumed (`other_lane`), even when it is the newest review worker in the
// program — carrying another lane's large context costs tokens per review and saves nothing (the
// shared prefix is already warm for fresh workers).

const { REVIEWER_WARM_MS, REVIEWER_CONTEXT_MAX } = require('./constants');

/** The reason set, in the order the rules are evaluated. */
const PICK_REASONS = Object.freeze([
  'no_prior', 'warm_disabled', 'other_lane', 'not_resumable', 'hidden', 'cache_lapsed', 'context_cap',
  'lane_ended', 'warm',
]);

/** Trimmed non-empty string test. */
function isText(value) {
  return typeof value === 'string' ? value.trim().length > 0 : value !== null && value !== undefined && String(value).trim().length > 0;
}

/** A finite number, else null — a torn ledger counter is not a context. */
function numberOrNull(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * The context of ONE call, in tokens — `input + cache_read + cache_write_5m + cache_write_1h`,
 * the SAME four columns lib/program/program-spend.js#ctxTokensOf sums for its `ctx` figure. Kept here
 * (not imported) so this module stays a leaf requiring only ./constants.
 * @param {object|null} call
 * @returns {number}
 */
function contextTokens(call) {
  const row = call && typeof call === 'object' ? call : {};
  return (numberOrNull(row.input) || 0) + (numberOrNull(row.cache_read) || 0)
    + (numberOrNull(row.cache_write_5m) || 0) + (numberOrNull(row.cache_write_1h) || 0);
}

/** A `fresh` decision (never warm). */
function fresh(reason) {
  return { mode: 'fresh', reason, workerCtmSessionId: null };
}

/**
 * PURE. Choose between resuming the lane's prior reviewer and starting a fresh one.
 *
 * Rules (evaluated in order; the first that fires is the reason):
 *   warmEnabled is false                          → 'warm_disabled'
 *   no prior review with a worker id              → 'no_prior'
 *   the candidate review is another ticket's      → 'other_lane'
 *   the worker row is missing / not this reviewer → 'not_resumable'
 *   the worker row is hidden (past 4 h retain)    → 'hidden'
 *   the row is not terminal, failed, or not claude → 'not_resumable'
 *   the lane already ended                        → 'lane_ended'
 *   no readable last call, or older than the warm window → 'cache_lapsed'
 *   the last call's context exceeds REVIEWER_CONTEXT_MAX → 'context_cap'
 *   otherwise                                     → 'warm'
 *
 * @param {{ticketId:string, priorReviews?:Array<object>, priorWorkerRow?:object|null, lastCall?:object|null,
 *   nowMs?:number, warmEnabled?:boolean, laneEnded?:boolean}} input
 * @returns {{mode:'warm'|'fresh', reason:string, workerCtmSessionId:string|null}}
 */
function pickReviewer(input = {}) {
  const { ticketId, priorReviews, priorWorkerRow, lastCall, nowMs, warmEnabled } = input;
  const laneEnded = input.laneEnded === true;

  if (warmEnabled !== true) return fresh('warm_disabled');

  const list = Array.isArray(priorReviews) ? priorReviews.filter((row) => row && typeof row === 'object') : [];
  if (list.length === 0) return fresh('no_prior');

  // The candidate is the NEWEST review row. It must carry a worker id (a review that never
  // launched one has nothing to resume) and it must belong to THIS ticket.
  const prior = list[0];
  const priorWorkerId = isText(prior.workerCtmSessionId) ? String(prior.workerCtmSessionId).trim() : '';
  if (!priorWorkerId) return fresh('no_prior');
  if (String(prior.ticketId == null ? '' : prior.ticketId) !== String(ticketId == null ? '' : ticketId)) {
    return fresh('other_lane');
  }

  // The worker row must exist and be the very worker that review recorded. A missing row, or a
  // row for a different session, is not resumable.
  if (!priorWorkerRow || typeof priorWorkerRow !== 'object') return fresh('not_resumable');
  const rowId = isText(priorWorkerRow.ctm_session_id) ? String(priorWorkerRow.ctm_session_id).trim()
    : (isText(priorWorkerRow.ctmSessionId) ? String(priorWorkerRow.ctmSessionId).trim() : '');
  if (rowId && rowId !== priorWorkerId) return fresh('not_resumable');

  // A row past its 4 h retain is hidden — its transcript is no longer reusable.
  if (isText(priorWorkerRow.hidden_at) || isText(priorWorkerRow.hiddenAt)) return fresh('hidden');

  // Resumable = terminal (its process exited), not failed, and a claude harness (a dsh ACP
  // worker cannot be resumed at all; a codex worker does not share the anthropic cache this saves).
  const terminalAt = priorWorkerRow.terminal_at || priorWorkerRow.terminalAt;
  const terminalStatus = String(priorWorkerRow.terminal_status || priorWorkerRow.terminalStatus || '');
  const agent = String(priorWorkerRow.agent || '');
  if (!isText(terminalAt) || terminalStatus === 'failed' || agent !== 'claude') return fresh('not_resumable');

  // A lane that has ended keeps no warm reviewer.
  if (laneEnded) return fresh('lane_ended');

  // The newest provider call must be inside the warm window (a missing/unreadable call is lapsed).
  const ts = lastCall && typeof lastCall === 'object' ? numberOrNull(lastCall.ts) : null;
  if (ts === null) return fresh('cache_lapsed');
  const now = numberOrNull(nowMs);
  if (now === null || now - ts > REVIEWER_WARM_MS) return fresh('cache_lapsed');

  // A carried context over the ceiling is retired in favour of a fresh start.
  if (contextTokens(lastCall) > REVIEWER_CONTEXT_MAX) return fresh('context_cap');

  return { mode: 'warm', reason: 'warm', workerCtmSessionId: priorWorkerId };
}

module.exports = { pickReviewer, PICK_REASONS, contextTokens };
