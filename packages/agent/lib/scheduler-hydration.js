'use strict';

// A persisted scheduler `next_eligible_at` can outlive the
// current descriptor's interval after a cadence change — a job moved
// from a 24 h cadence to an hourly idempotent check, so a box that
// upgraded mid-cycle kept its next run up to 24 h away while getJobsStaleness()
// (3 x intervalMs = 3 h) called the job hung. The clamp lives here, at hydration,
// so scheduler.js keeps its frozen size (file-size ratchet) and the rule is
// unit-testable on its own.

/**
 * The next-eligible timestamp a hydrated job should adopt.
 *
 * - A persisted value in the future is preserved, but never past one current
 *   interval: `min(stored, now + startDelayMs + intervalMs)`.
 * - A persisted value in the past is unchanged — the "missed job" path must see it.
 * - A falsy/invalid value (null, 0, non-numeric) keeps today's fallback
 *   `now + startDelayMs`; it is never deferred by a whole interval.
 *
 * `intervalMs` is guaranteed > 0 for a registered job (register() rejects a
 * descriptor without it), so no cron/other-interval form needs a separate cap.
 *
 * @param {Object} args
 * @param {number|null|undefined} args.stored  persisted next_eligible_at (ms epoch)
 * @param {number} args.now                     the register() Date.now()
 * @param {number} [args.startDelayMs=0]
 * @param {number} [args.intervalMs=0]
 * @returns {number} ms epoch
 */
function hydrateNextEligibleAt({ stored, now = 0, startDelayMs = 0, intervalMs = 0 } = {}) {
  const delay = Number(startDelayMs) || 0;
  const persisted = Number(stored);
  if (!Number.isFinite(persisted) || persisted <= 0) return now + delay;
  const cap = now + delay + (Number(intervalMs) || 0);
  return Math.min(persisted, cap);
}

module.exports = { hydrateNextEligibleAt };
