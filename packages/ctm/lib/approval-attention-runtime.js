'use strict';

const {
  serializeApprovalAttention,
  updateSessionApprovalAttention,
} = require('./approval-attention-state');

function createApprovalAttentionRuntime(options = {}) {
  const {
    getSession,
    sequenceBase,
    providerPromptActionEnabled,
    markServerSessionTurnClosed,
    recordSessionDiagnostic,
    broadcastAttention,
    recordRuntimeApprovalRequested,
    markTerminalLifecycleChanged,
    broadcastToSession,
    now = Date.now,
    reportProjectionError = () => {},
    // The owner-ask outbox's dirty
    // hook. OPTIONAL and never required -- a caller that does not wire it keeps today's behaviour
    // exactly. Fired AFTER a changed publish (so clearForRequest/clearDeliveryBlocked, which both
    // clear through publish, notify too).
    onChange = null,
  } = options;
  const notifyChange = typeof onChange === 'function' ? onChange : () => {};
  for (const [name, value] of Object.entries({
    getSession,
    sequenceBase,
    markServerSessionTurnClosed,
    recordSessionDiagnostic,
    broadcastAttention,
    recordRuntimeApprovalRequested,
    markTerminalLifecycleChanged,
    broadcastToSession,
  })) {
    if (typeof value !== 'function') throw new TypeError(`${name} is required`);
  }

  function baseSeq() {
    return Math.max(0, Number(sequenceBase()) || 0);
  }

  /** Tell the owner-ask outbox this session's attention moved. A hook fault is REPORTED, never
   *  thrown into the approval path (the attention state is already committed at this point). */
  function _notifyOwnerAskChange(reason) {
    try {
      notifyChange(String(reason || 'attention'));
    } catch (error) {
      reportProjectionError(error);
    }
  }

  function frame(sessionId) {
    return serializeApprovalAttention(getSession(String(sessionId || '')), baseSeq());
  }

  function publish(sessionId, state, reason = '') {
    const session = getSession(String(sessionId || ''));
    if (!session) return { seq: 0, state: null };
    const result = updateSessionApprovalAttention(session, state, baseSeq());
    if (result.changed) {
      broadcastAttention({
        type: 'approval-attention',
        id: session.id,
        sessionId: session.id,
        seq: result.frame.seq,
        state: result.frame.state,
        reason: String(reason || '').slice(0, 120),
      });
      _notifyOwnerAskChange(reason || 'attention');
    }
    return result.frame;
  }

  function clearForRequest(sessionId, approvalId, reason = '') {
    const current = frame(sessionId);
    const requestId = String(approvalId || '').trim();
    if (!requestId || String(current.state?.requestId || '') !== requestId) return current;
    return publish(sessionId, null, reason);
  }

  // The delivery_blocked chip clears within
  // one recheck tick when the prompt leaves the screen, a human/auto approval
  // resolves it, or a different promptId appears — this is the unconditional
  // "clear whatever delivery_blocked frame is live for this session" half of
  // that contract (the promptId-specific half reuses clearForRequest above).
  function clearDeliveryBlocked(sessionId, reason = '') {
    const current = frame(sessionId);
    if (current.state?.kind !== 'delivery_blocked') return current;
    return publish(sessionId, null, reason);
  }

  function publicRecoveredPromptRescueProjection(projection) {
    if (!projection || providerPromptActionEnabled || projection.state !== 'VERIFIED_PENDING') {
      return projection || null;
    }
    return {
      ...projection,
      state: 'LOCKED_UNVERIFIED',
      reasonCode: 'provider_prompt_action_disabled',
      interactionId: null,
      evidenceSource: '',
      expiresAtMs: 0,
    };
  }

  function recordRecoveredPromptProjection(session, inputProjection) {
    if (!session || !inputProjection) return;
    const projection = publicRecoveredPromptRescueProjection(inputProjection);
    const verified = projection.state === 'VERIFIED_PENDING';
    session._waitingForInput = true;
    session._waitingForInputReason = 'approval';
    session._waitingForInputAt = now();
    session._waitingForInputMessage = 'Recovered Codex approval prompt';
    markServerSessionTurnClosed(session, session._waitingForInputAt, 'recovered-prompt-rescue');
    recordSessionDiagnostic(session.id, 'prompt-revalidation-outcome', {
      schemaVersion: Number(projection.schemaVersion || 0),
      providerId: String(projection.providerId || ''),
      promptKind: String(projection.promptKind || ''),
      recoveryState: String(projection.state || ''),
      reasonCode: String(projection.reasonCode || ''),
      resumeGeneration: Number(projection.resumeGeneration || 0),
      processGeneration: Number(projection.processGeneration || 0),
      activationEpoch: Number(projection.activationEpoch || 0),
      outputGeneration: Number(projection.outputGeneration || 0),
    });
    const approvalId = projection.promptId ? `shadow:${session.id}:${projection.promptId}` : '';
    const persistencePending = verified && !!approvalId;
    publish(session.id, {
      kind: 'recovered',
      state: persistencePending
        ? 'revalidating'
        : (verified ? 'waiting' : (projection.state === 'REVALIDATING' ? 'revalidating' : 'waiting')),
      actionSurface: 'recovery',
      label: 'Recovered Codex approval prompt',
      requestId: approvalId,
      reasonCode: persistencePending
        ? 'approval_persistence_pending'
        : (verified ? 'approval_persistence_unverified' : (projection.reasonCode || 'provider_prompt_unverified')),
      interactionId: projection.interactionId || '',
      actionable: false,
    }, `recovered-prompt:${projection.state || 'unknown'}`);
    if (approvalId) persistRecoveredApproval(session, projection, approvalId, verified);
    markTerminalLifecycleChanged(session, `recovered-prompt:${projection.state}`);
    broadcastToSession(session.id, session, {
      type: 'recovered-prompt-rescue',
      id: session.id,
      rescue: projection,
    });
    broadcastToSession(session.id, session, {
      type: 'waiting-for-input',
      id: session.id,
      reason: 'approval',
      label: 'Recovered Codex approval prompt',
      fingerprint: projection.promptId || '',
      liveConfirmed: verified,
      timestamp: session._waitingForInputAt,
    });
  }

  function persistRecoveredApproval(session, projection, approvalId, verified) {
    let requested = null;
    try {
      requested = recordRuntimeApprovalRequested({
        approvalId,
        ctmSessionId: session.id,
        adapter: projection.providerId || 'unknown',
        source: 'recovered-prompt-rescue',
        fingerprint: projection.promptId,
        toolName: 'Codex approval',
        prompt: 'Recovered Codex approval prompt',
        riskLevel: 'medium',
        metadata: {
          providerId: projection.providerId || '',
          recoveryState: projection.state || '',
          blockerCode: verified ? '' : (projection.reasonCode || 'provider_prompt_unverified'),
          evidenceSource: projection.evidenceSource || '',
          promptKind: projection.promptKind || '',
          interactionId: projection.interactionId || '',
          resumeGeneration: Number(projection.resumeGeneration || 0),
          processGeneration: Number(projection.processGeneration || 0),
          activationEpoch: Number(projection.activationEpoch || 0),
          outputGeneration: Number(projection.outputGeneration || 0),
          recoveredFrameSeq: Number(projection.recoveredFrameSeq || 0),
          expiresAtMs: Number(projection.expiresAtMs || 0),
          liveConfirmed: verified,
        },
      });
    } catch (error) {
      reportProjectionError(error);
    }
    Promise.resolve(requested).then((outcome) => {
      if (!verified) return;
      const current = session._approvalAttentionState;
      if (String(current?.requestId || '') !== approvalId
          || String(current?.interactionId || '') !== String(projection.interactionId || '')
          || current?.reasonCode !== 'approval_persistence_pending') return;
      publish(session.id, outcome?.record ? {
        ...current, state: 'verified', reasonCode: '', actionable: true,
      } : {
        ...current, state: 'waiting', reasonCode: 'approval_persistence_unverified', actionable: false,
      }, outcome?.record ? 'recovered-prompt:persisted' : 'recovered-prompt:persistence-unverified');
    }, (error) => {
      reportProjectionError(error);
      const current = session._approvalAttentionState;
      if (verified && String(current?.requestId || '') === approvalId
          && current?.reasonCode === 'approval_persistence_pending') {
        publish(session.id, {
          ...current, state: 'waiting', reasonCode: 'approval_persistence_unverified', actionable: false,
        }, 'recovered-prompt:persistence-failed');
      }
    });
  }

  return Object.freeze({
    clearDeliveryBlocked,
    clearForRequest,
    frame,
    publish,
    publicRecoveredPromptRescueProjection,
    recordRecoveredPromptProjection,
  });
}

module.exports = { createApprovalAttentionRuntime };
