'use strict';

// The budget arithmetic is derived, never hard-coded twice. Both the scheduler
// deadline and the write-lease TTL read from this single function so a
// literal `2000` can never drift from the real delivery timing again.
//
// The original formula priced ONE sample per
// preflight attempt, but every attempt is a TWO-sample stability
// protocol — sample A, wait stabilityGapMs, sample B. One attempt therefore
// costs samplesPerAttempt*sampleTimeoutMs + stabilityGapMs of wall clock, and
// under the old arithmetic (deadlineMs 4350 with 1000ms samples) attempt 2
// could not finish at all. This was hidden behind a scheduleTimeoutMs:8000
// override. The formula now models what the scheduler actually does:
//
// attemptCostMs = samplesPerAttempt*sampleTimeoutMs + stabilityGapMs
// deadlineMs    = attempts*attemptCostMs + sum(retryDelaysMs) + approveDelayMs + marginMs
// leaseTtlMs    = deadlineMs + verifyWindowMs + sampleTimeoutMs
//
// With the defaults below: attemptCostMs = 2*1000 + 150 = 2150,
// deadlineMs = 3*2150 + 1000 + 100 + 250 = 7800, leaseTtlMs = 7800 + 500 + 1000 = 9300.
// (The pre-fix numbers were 4350/5850; "(= 4600)"/
// "(= 6100)" illustration was a separate arithmetic slip, corrected too.)
// The acceptance criterion stays invariant-shaped ("a unit test
// asserts leaseTtlMs ≥ deadlineMs and that attempts samples fit"), and
// tests/approval-budget.test.js asserts both the invariant and these pins.

function computeDeliveryBudget({
  attempts = 3,
  sampleTimeoutMs = 1000,
  samplesPerAttempt = 2,
  stabilityGapMs = 150,
  retryDelaysMs = [250, 750],
  approveDelayMs = 100,
  verifyWindowMs = 500,
  marginMs = 250,
} = {}) {
  const attemptsN = Math.max(1, Math.floor(Number(attempts)) || 3);
  const sampleTimeoutN = Math.max(0, Number(sampleTimeoutMs) || 0);
  const samplesPerAttemptN = Math.max(1, Math.floor(Number(samplesPerAttempt)) || 1);
  const stabilityGapN = Math.max(0, Number(stabilityGapMs) || 0);
  const delays = (Array.isArray(retryDelaysMs) ? retryDelaysMs : [])
    .map(ms => Math.max(0, Number(ms) || 0));
  const approveDelayN = Math.max(0, Number(approveDelayMs) || 0);
  const verifyWindowN = Math.max(0, Number(verifyWindowMs) || 0);
  const marginN = Math.max(0, Number(marginMs) || 0);
  const retryDelaysSum = delays.reduce((sum, ms) => sum + ms, 0);

  const attemptCostMs = (samplesPerAttemptN * sampleTimeoutN) + stabilityGapN;
  const deadlineMs = (attemptsN * attemptCostMs) + retryDelaysSum + approveDelayN + marginN;
  const leaseTtlMs = deadlineMs + verifyWindowN + sampleTimeoutN;

  return Object.freeze({
    deadlineMs,
    leaseTtlMs,
    attempts: attemptsN,
    samplesPerAttempt: samplesPerAttemptN,
    stabilityGapMs: stabilityGapN,
    attemptCostMs,
    retryDelaysMs: Object.freeze(delays),
  });
}

module.exports = { computeDeliveryBudget };
