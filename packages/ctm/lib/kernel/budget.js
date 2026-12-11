'use strict';

// One deadline, propagated: an inner bounded wait must be
// DERIVED from — and strictly inside — its caller's remaining budget, never an independently
// invented absolute timer. An inner wait whose own default
// (`queueWaitTimeoutMs: Math.max(50, Math.floor(timeoutMs * 0.6))`) sits OUTSIDE its caller's
// deadline is arithmetically guaranteed to time out, not merely "slow".
//
// deriveInnerBudget(callerMs, opts) -> integer ms, guaranteed < callerMs.
//   opts.fraction: portion of callerMs to grant the inner wait, default 0.6
//   opts.floorMs: minimum useful inner budget, default 50
//   opts.reserveMs: absolute reserve kept for the caller's own post-processing, default 0
//
// Throws TypeError if callerMs is not a finite positive number — never silently defaults, so a
// caller that fat-fingers `undefined` fails loudly instead of getting an inner wait computed
// from NaN (which is how a deadline inversion goes unnoticed for months).
function deriveInnerBudget(callerMs, opts = {}) {
  const callerMsNum = Number(callerMs);
  if (!Number.isFinite(callerMsNum) || callerMsNum <= 0) {
    throw new TypeError(`deriveInnerBudget: callerMs must be a finite positive number, got ${callerMs}`);
  }
  const fraction = Number.isFinite(opts.fraction) ? opts.fraction : 0.6;
  const floorMs = Number.isFinite(opts.floorMs) ? opts.floorMs : 50;
  const reserveMs = Number.isFinite(opts.reserveMs) ? opts.reserveMs : 0;

  // The budget is strictly inside callerMs, so the ceiling this function may ever return is
  // callerMs - 1 (never equal to, let alone over, the caller's own deadline). Floor at 0 (not
  // 1) so a callerMs of 1ms still returns something < callerMs instead of forcing a violation.
  const ceiling = Math.max(0, callerMsNum - Math.max(0, reserveMs) - 1);
  const fractional = Math.floor(callerMsNum * fraction);
  const floored = Math.max(Math.min(floorMs, callerMsNum - 1), fractional);
  return Math.max(0, Math.min(ceiling, Math.floor(floored)));
}

module.exports = { deriveInnerBudget };
