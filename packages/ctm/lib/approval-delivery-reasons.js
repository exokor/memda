'use strict';

const { isApprovalReason, reasonSurface } = require('./approval-reason-codes');

// Only terminal evidence that actually reaches a human may replace the
// budget-exhausted fallback. Log-only and retryable evidence stays internal.
function terminalNotSentReasonCode(evidenceCode) {
  const surface = reasonSurface(evidenceCode);
  return isApprovalReason(evidenceCode) && (surface === 'chip' || surface === 'pending')
    ? evidenceCode
    : 'approval_budget_exhausted';
}

// A dry token bucket and an opened failure breaker are different facts.
function breakerReasonCode(gate) {
  return gate?.reasonCode === 'bucket_empty' ? 'attempts_exhausted' : 'breaker_open';
}

function policyRevisionFence(expected, evaluated, current) {
  const expectedRevision = String(expected || '');
  const evaluatedRevision = String(evaluated || '');
  const currentRevision = String(current || '');
  if (expectedRevision && evaluatedRevision !== expectedRevision) {
    return { expectedBlocklistPolicyRevision: expectedRevision, blocklistPolicyRevision: evaluatedRevision };
  }
  if (evaluatedRevision && currentRevision && currentRevision !== evaluatedRevision) {
    return { expectedBlocklistPolicyRevision: evaluatedRevision, blocklistPolicyRevision: currentRevision };
  }
  return null;
}

module.exports = { breakerReasonCode, policyRevisionFence, terminalNotSentReasonCode };
