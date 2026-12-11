'use strict';

// "a skip is not a run": the scheduler's skip vocabulary in one place.
// A job reports a skip two ways in this repo —
// `{ skipped: true, transient?, reason }` (lib/derivation-home.js#placementSkip) and a truthy reason
// STRING (`{ skipped: 'flag_off' | 'no_brain' | 'no_ctm' | ... }`, memory/route-examples.js,
// router-calibration.js, writing-pairs.js, voice-feedback.js). A skip is neither a success nor a
// failure: it clears no failure state, moves no success clock, and only `transient: true` (placement
// `role_unknown`, a CTM restart window) shortens the gap to the next attempt.

const SKIP_RETRY_MS = 10 * 60 * 1000;

// The retry-backoff ladder's last step (delays base·1,2,4,8): a job that has
// failed this many times in a row is past the ladder and falls back to its full
// interval. The literal is named here once; scheduler.js clamps its ladder with it.
const FAILURE_BACKOFF_LADDER_MAX_ATTEMPTS = 4;

// Failure codes the scheduler itself treats as transient — worth an early retry
// rather than waiting out the job's full interval.
const RETRYABLE_FAILURE_CODES = new Set([
  'MEMDA_WORKER_REQUEST_TIMEOUT',
  'MEMDA_SCHEDULER_WATCHDOG_TIMEOUT',
  'SQLITE_WRITE_LOCK_BUSY',
  'MEMDA_SQLITE_CONNECTION_BUDGET',
]);

function isSkipResult(result) {
  if (result === null || typeof result !== 'object') return false;
  return result.skipped === true || (typeof result.skipped === 'string' && result.skipped.length > 0);
}

function skipReason(result) {
  return (typeof result.skipped === 'string' ? result.skipped : String(result.reason || '')).slice(0, 160);
}

// A failure the scheduler itself considers worth an early retry: a known
// transient code, or any message naming a timeout. This is the classification
// scheduler.js#_failureBackoffMs applies (plus MEMDA_SQLITE_CONNECTION_BUDGET,
// which has its own delay shape but is still retryable).
function isRetryableFailure(failure) {
  const code = String(failure?.code || failure?.name || '').slice(0, 120);
  if (RETRYABLE_FAILURE_CODES.has(code)) return true;
  return /timeout/i.test(String(failure?.message || ''));
}

// The gap before the next attempt after a finished run. A retryable failure
// retries after its backoff — but only when that backoff is positive AND
// shorter than the interval (a shorter-interval job sheds load at interval +
// backoff, and a zero backoff falls back to the interval, never the 2 s floor).
// Past the ladder's last step the gap is interval + backoff again. A transient
// skip re-arms within SKIP_RETRY_MS; anything else gets its full interval. The
// caller's slow-run/admission backoff is added on top except in the
// retryable-failure branch, where the backoff IS the retry delay.
function nextGapMs(result, intervalMs, opts = {}) {
  const backoffMs = Math.max(0, Number(opts.backoffMs) || 0);
  if (opts.failed === true && isRetryableFailure(opts.failure)) {
    return (Number(opts.errorCount) || 0) > FAILURE_BACKOFF_LADDER_MAX_ATTEMPTS
      ? intervalMs + backoffMs
      : (backoffMs > 0 && backoffMs < intervalMs ? backoffMs : intervalMs + backoffMs);
  }
  const baseMs = isSkipResult(result) && result.transient === true ? Math.min(intervalMs, SKIP_RETRY_MS) : intervalMs;
  return baseMs + backoffMs;
}

// The staleness reference: the later of the last success and the last skip (a skip has a known reason,
// so a flag-off job is on schedule, not hung). 0 when the job has done neither.
function lastProgressAt(state) {
  return Math.max(Number(state.lastSuccessAt) || 0, Number(state.lastSkipAt) || 0);
}

module.exports = {
  SKIP_RETRY_MS,
  FAILURE_BACKOFF_LADDER_MAX_ATTEMPTS,
  isSkipResult,
  isRetryableFailure,
  skipReason,
  nextGapMs,
  lastProgressAt,
};
