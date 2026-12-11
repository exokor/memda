'use strict';

// Preserve the legacy provider/UI outcome separately from the durable dispatch arbiter.
function createLegacyDraftCompletion({
  _terminalDraftIdentity, _terminalDraftError, getTerminalDraftImageInternal, _nextDraftStateVersion,
  _legacyDraftStateVersion, enqueueOwnerWrite, _terminalDraftPublic, getDomainDb,
}) {
  async function _completeTerminalDraftImageDelivery(sessionId, attachmentId, attemptId, outcome, options = {}) {
    const attempt = _terminalDraftIdentity(attemptId, 'Delivery attempt id');
    const nextState = String(outcome || '');
    if (!['attached', 'unconfirmed', 'failed'].includes(nextState)) {
      throw _terminalDraftError('CTM_DRAFT_DELIVERY_OUTCOME_INVALID', 'Invalid terminal draft delivery outcome');
    }
    const internal = getTerminalDraftImageInternal(sessionId, attachmentId);
    if (!internal) throw _terminalDraftError('CTM_DRAFT_NOT_FOUND', 'Image draft not found');
    if (internal.deliveryAttemptId !== attempt) {
      throw _terminalDraftError('CTM_DRAFT_DELIVERY_SUPERSEDED', 'A newer image delivery attempt is active');
    }
    if (internal.state !== nextState && internal.state !== 'delivery_pending' &&
        !(internal.state === 'unconfirmed' && (nextState === 'attached' || nextState === 'failed')) &&
        !(internal.state === 'failed' && nextState === 'attached')) {
      throw _terminalDraftError('CTM_DRAFT_DELIVERY_STATE', 'Image delivery is no longer pending');
    }
    const expected = Number(options.expectedRevision || internal.revision);
    if (expected !== internal.revision) throw _terminalDraftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client');
    const reason = nextState === 'failed'
      ? String(options.reason || 'Provider delivery failed').slice(0, 500)
      : (nextState === 'unconfirmed' ? String(options.reason || 'Provider token was not observed yet').slice(0, 500) : '');
    const hasProviderOrdinal = Object.prototype.hasOwnProperty.call(options, 'providerOrdinal') &&
      options.providerOrdinal !== undefined && options.providerOrdinal !== null;
    const providerOrdinal = Number(options.providerOrdinal || 0);
    if (hasProviderOrdinal && (!Number.isInteger(providerOrdinal) || providerOrdinal < 1 || providerOrdinal > 1000000)) {
      throw _terminalDraftError('CTM_DRAFT_PROVIDER_ORDINAL_INVALID', 'Invalid provider image ordinal');
    }
    const nextProviderOrdinal = nextState === 'attached' && hasProviderOrdinal
      ? providerOrdinal
      : internal.ordinal;
    // The real scanner ordinal/label are persisted as DISTINCT observed fields
    // while the legacy provider_ordinal mapping is preserved for existing callers. Evidence this
    // lane never received stays null/'' — it is never reconstructed from the staging ordinal.
    const observedProviderOrdinal = nextState === 'attached' && hasProviderOrdinal
      ? providerOrdinal
      : (internal.providerOrdinal == null ? null : Number(internal.providerOrdinal));
    const observedProviderLabel = nextState === 'attached' && typeof options.providerLabel === 'string' && options.providerLabel !== ''
      ? options.providerLabel.slice(0, 64)
      : String(internal.providerLabel || '');
    if (internal.state === nextState && internal.ordinal === nextProviderOrdinal
      && internal.providerOrdinal === observedProviderOrdinal && internal.providerLabel === observedProviderLabel
      && String(internal.stateReason || '') === reason) {
      return _terminalDraftPublic(getDomainDb('core').prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(String(attachmentId)));
    }
    const nextStateVersion = _nextDraftStateVersion(internal.stateVersion);
    const result = await enqueueOwnerWrite('completeTerminalDraftImageDelivery', (d) => d.prepare(`UPDATE terminal_draft_images
      SET provider_ordinal = ?, observed_provider_ordinal = ?, provider_label = ?, state = ?, state_reason = ?,
          delivery_confirmed_at = CASE WHEN ? = 'attached' THEN COALESCE(delivery_confirmed_at, datetime('now')) ELSE NULL END,
          state_version = ?, updated_at = datetime('now')
      WHERE session_id = ? AND attachment_id = ? AND revision = ?
        AND state IN ('delivery_pending', 'unconfirmed', 'failed', 'attached') AND delivery_attempt_id = ? AND state_version = ?`)
      .run(nextProviderOrdinal, observedProviderOrdinal, observedProviderLabel, nextState, reason, nextState,
        nextStateVersion, String(sessionId), String(attachmentId), expected, attempt, _legacyDraftStateVersion(internal.stateVersion)));
    if (!result.changes) throw _terminalDraftError('CTM_DRAFT_DELIVERY_SUPERSEDED', 'A newer image delivery attempt is active');
    return _terminalDraftPublic(getDomainDb('core').prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(String(attachmentId)));
  }
  return _completeTerminalDraftImageDelivery;
}

module.exports = { createLegacyDraftCompletion };
