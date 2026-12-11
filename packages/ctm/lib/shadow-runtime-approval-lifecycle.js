'use strict';

function createShadowRuntimeApprovalSettlement({ buffers, episodes, approvalAgent, logger }) {
  function settle(sessionId, patch = {}, expectedEpisode = null) {
    const buf = buffers.get(sessionId);
    const current = episodes.current(sessionId);
    const active = expectedEpisode || current || buf?.runtimeApproval;
    if (!active) return false;
    if (expectedEpisode && (current !== expectedEpisode || buf?.runtimeApproval !== expectedEpisode)) return false;
    // A provider may clear its prompt while transition verification is in flight.
    // Only a provider-moved-on clear for this unchanged review may be deferred.
    const movedOnWaitClear = patch.decidedBy === 'wait-clear' && [
      'actively-generating', 'fresh-output', 'reconcile-owned-none',
      'moved-on:input', 'moved-on:finished',
    ].includes(patch.decision);
    const promptCleared = patch.decision === 'provider_prompt_cleared' || movedOnWaitClear;
    if (promptCleared && buf?.reviewing && buf.reviewingEpisode === active
        && buf.reviewingHumanGeneration === approvalAgent.humanInputGeneration(sessionId)) {
      if (buf.deferredRuntimeClear?.episode !== active) buf.deferredRuntimeClear = { episode: active, patch };
      return true;
    }
    if (buf?.deferredRuntimeClear?.episode === active) buf.deferredRuntimeClear = null;
    episodes.settleEpisode(active, {
      source: patch.source || 'shadow-approver:reconcile',
      fingerprint: active.fingerprint || '',
      status: movedOnWaitClear && patch.status === 'expired' ? 'resolved' : (patch.status || 'resolved'),
      decision: patch.decision || 'provider_prompt_cleared',
      decidedBy: patch.decidedBy || 'provider-reconcile',
      metadata: patch.metadata || {},
    }).then((outcome) => {
      if (outcome.ok) {
        if (buf.runtimeApproval === active) buf.runtimeApproval = null;
        return;
      }
      logger.warn('[runtime-approval] shadow episode did not settle:', outcome.error);
    });
    return true;
  }

  return settle;
}

// A provider can answer the approver's keystroke and exit while that delivery is still
// verifying. The in-flight review owns its episode's outcome: closing the buffer then would
// record session_closed for a delivered approval and drop its decision. Returns true when
// the close must wait; the review's finally runs it (bounded by APPROVER_CHECK_DEADLINE_MS).
function deferCloseDuringReview(buf, episodes, sessionId) {
  if (!buf?.reviewing || !buf.reviewingEpisode || buf.reviewingEpisode !== episodes.current(sessionId)) return false;
  buf.closeAfterReview = true;
  return true;
}

module.exports = { createShadowRuntimeApprovalSettlement, deferCloseDuringReview };
