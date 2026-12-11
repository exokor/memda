'use strict';

const {
  decisionForRuntimeApprovalStatus,
  stateForRuntimeApprovalStatus,
} = require('./runtime-approval-resolve-contract');

function _clean(value) {
  return String(value || '').trim();
}

function _pendingApproval(rows, sessionId, approvalId) {
  return (Array.isArray(rows) ? rows : []).find((row) => (
    _clean(row?.approvalId || row?.approval_id) === approvalId
      && _clean(row?.ctmSessionId || row?.ctm_session_id) === sessionId
      && _clean(row?.status) === 'pending'
  )) || null;
}

function _shadowPromptId(approvalId, sessionId) {
  const prefix = `shadow:${sessionId}:`;
  if (!approvalId.startsWith(prefix)) return '';
  const promptId = approvalId.slice(prefix.length);
  return /^[a-f0-9]{32}$/.test(promptId) ? promptId : '';
}

function createRuntimeApprovalExecutor(deps = {}) {
  const inFlight = new Map();

  async function durableOutcome(sessionId, approvalId, requestedDecision) {
    const row = await deps.getApproval?.(approvalId, sessionId);
    if (!row || _clean(row.approvalId || row.approval_id) !== approvalId
        || _clean(row.ctmSessionId || row.ctm_session_id) !== sessionId) {
      return { ok: false, state: 'unknown', error: 'approval_unknown' };
    }
    const status = _clean(row.status).toLowerCase();
    if (status === 'pending') {
      return { ok: false, state: 'unverified', error: 'approval_id_not_actionable' };
    }
    const state = stateForRuntimeApprovalStatus(status);
    if (state === 'already_resolved') {
      const priorDecision = decisionForRuntimeApprovalStatus(status) || requestedDecision;
      if (priorDecision === requestedDecision) {
        return { ok: true, state, decision: priorDecision };
      }
      return {
        ok: false, state, decision: priorDecision, error: 'approval_decision_conflict',
      };
    }
    if (state === 'superseded') {
      return { ok: false, state, error: 'approval_superseded' };
    }
    if (state === 'expired' || state === 'cancelled') {
      return { ok: false, state, error: 'approval_gone' };
    }
    return { ok: false, state: 'unknown', error: 'approval_unknown' };
  }

  async function executeOnce(input = {}) {
    const sessionId = _clean(input.sessionId || input.session_id);
    const approvalId = _clean(input.approvalId || input.approval_id);
    const requestedDecision = _clean(input.decision).toLowerCase();
    if (!['allow', 'deny'].includes(requestedDecision)) {
      return { ok: false, state: 'invalid', error: 'invalid_approval_decision' };
    }
    const decision = requestedDecision;
    const source = _clean(input.source) || 'local-ui';
    if (!sessionId || !approvalId) return { ok: false, state: 'invalid', error: 'approval_not_pending' };

    const session = deps.getSession?.(sessionId);
    if (!session || deps.isLiveSession?.(session) !== true) {
      return { ok: false, state: 'expired', error: 'session_not_live' };
    }
    if (approvalId.startsWith('hook:')) {
      if (deps.isHookPending?.(sessionId) !== true) {
        return durableOutcome(sessionId, approvalId, decision);
      }
      const hookResolved = deps.resolveHook?.(sessionId, decision, source, approvalId, { recordRuntime: false });
      if (hookResolved !== true) return { ok: false, state: 'unverified', error: 'approval_not_pending' };
      const durable = await deps.resolveRuntimeApproval?.(approvalId, {
        ctmSessionId: sessionId,
        status: decision === 'deny' ? 'denied' : 'approved',
        decision,
        decidedBy: source,
      });
      return { ok: true, state: 'resolved', decision, viaHook: true, durable: Boolean(durable?.record) };
    }

    const pending = _pendingApproval(await deps.listPendingApprovals?.(sessionId), sessionId, approvalId);
    if (!pending) return durableOutcome(sessionId, approvalId, decision);
    const expectedPromptId = _shadowPromptId(approvalId, sessionId);
    if (!expectedPromptId) {
      return { ok: false, state: 'unverified', error: 'approval_id_not_actionable' };
    }
    const provider = deps.resolveProvider?.(sessionId, '');
    if (!provider?.ok) {
      return { ok: false, state: 'unverified', error: provider?.reasonCode || 'provider_unavailable' };
    }
    if (typeof deps.authorizePendingInteraction === 'function') {
      const authorization = await deps.authorizePendingInteraction({
        sessionId,
        session,
        approvalId,
        pending,
        providerId: provider.providerId,
        expectedPromptId,
        decision,
        source,
      });
      if (authorization && authorization.ok === false) {
        return { ok: false, state: 'unverified', error: authorization.reasonCode || 'approval_prompt_unverified' };
      }
    }
    const snapshot = await deps.getSnapshot?.(sessionId);
    if (!_clean(snapshot)) return { ok: false, state: 'unverified', error: 'approval_prompt_not_found' };

    const execution = await deps.executeProviderInteraction?.({
      sessionId,
      session,
      cleanText: snapshot,
      providerId: provider.providerId,
      optionScope: decision === 'deny' ? 'deny' : 'once',
      expectedPromptId,
      source: 'human_pending',
      decisionPayload: {
        type: 'approval-decision',
        sessionId,
        decision: decision === 'deny' ? 'denied' : 'approved',
        decidedBy: source,
        label: decision === 'deny' ? 'Denied from approval card' : 'Approved from approval card',
        reasoning: 'The user resolved the exact current provider prompt.',
        riskLevel: 'high',
      },
    });
    if (!execution?.verified) {
      return { ok: false, state: 'unverified', error: execution?.status || 'approval_transition_unverified' };
    }

    const durable = await deps.resolveRuntimeApproval?.(approvalId, {
      ctmSessionId: sessionId,
      status: decision === 'deny' ? 'denied' : 'approved',
      decision,
      decidedBy: source,
    });
    if (!durable?.record) {
      return { ok: false, state: 'unverified', error: 'approval_persistence_unverified' };
    }
    deps.onVerified?.({ sessionId, session, approvalId, decision, source, execution });
    return { ok: true, state: 'resolved', decision, execution };
  }

  function execute(input = {}) {
    const sessionId = _clean(input.sessionId || input.session_id);
    const approvalId = _clean(input.approvalId || input.approval_id);
    const key = `${sessionId}\n${approvalId}`;
    // The CTM server is the sole terminal owner. Serialize every semantic
    // resolution for one approval in that owner process; the provider's
    // short-lived ApprovalWriteLease remains the only input authorization.
    // Durable state changes only after the provider transition verifies.
    const previous = inFlight.get(key) || Promise.resolve();
    const current = previous.catch((error) => {
      console.warn('[runtime-approval] previous serialized execution rejected:', error?.message || 'unknown');
    }).then(() => executeOnce(input));
    const settled = current.finally(() => {
      if (inFlight.get(key) === settled) inFlight.delete(key);
    });
    inFlight.set(key, settled);
    return settled;
  }

  return Object.freeze({ execute });
}

module.exports = { createRuntimeApprovalExecutor };
