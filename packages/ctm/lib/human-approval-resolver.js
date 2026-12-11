'use strict';

// One resolver for a remote human's answer to the CURRENT approval attention
// request. It routes the answer to the desktop's own function for that kind of
// request (Pending-tab row resolve, chip approve_now, hook/recovered executor)
// and never parses the approval id: equality against the live attention frame
// is the only identity check. Dependency-injected; no require of server.js.

const { approvalRespondCapabilities } = require('./approval-attention-state');
const {
  approvalResolveResultIsTerminal,
  publicApprovalResolveBody,
} = require('./runtime-approval-resolve-contract');

// The chip's "Approve now": sample the CURRENT viewport (never trust the stale
// text that raised the chip) and send exactly one keystroke through the
// human_pending lane (bypasses the breaker).
function createDeliveryBlockedApprover(deps) {
  const {
    attentionFrame, getSession, requestSnapshot, providerIdForSession,
    executeProviderInteraction, clearDeliveryBlocked,
  } = deps;
  async function approveDeliveryBlockedNow(sessionId, approvalId) {
    const frame = attentionFrame(sessionId);
    if (frame.state?.kind !== 'delivery_blocked' || frame.state.requestId !== approvalId) {
      return { ok: false, error: 'approval_not_pending', seq: frame.seq };
    }
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: 'session_not_found' };
    const snapshot = await requestSnapshot(sessionId);
    if (!snapshot || snapshot.state !== 'present' || !snapshot.text) {
      return { ok: false, error: 'prompt_not_visible' };
    }
    const result = await executeProviderInteraction({
      sessionId,
      session,
      cleanText: snapshot.text,
      providerId: providerIdForSession(session),
      source: 'human_pending',
      expectedPromptId: String(frame.state.groupKey || ''),
    });
    if (result.sent) {
      const cleared = clearDeliveryBlocked(sessionId, 'approved-by-human');
      return { ok: true, status: result.status, seq: cleared.seq };
    }
    return { ok: false, error: result.reasonCode || result.status || 'not_sent', status: result.status };
  }
  return { approveDeliveryBlockedNow };
}

function createHumanApprovalResolver(deps) {
  const { attentionFrame, executeRuntime, resolveDecisionRow, approveDeliveryBlocked, clearAttention } = deps;
  const inFlight = new Map();

  async function dispatch({ sessionId, approvalId, decision, source }) {
    const frame = attentionFrame(sessionId);
    const state = frame.state;
    if (state?.requestId !== approvalId) {
      const result = await executeRuntime({ sessionId, approvalId, decision, source });
      if (result?.state === 'unverified' && result.error === 'approval_id_not_actionable') {
        return { result: { ok: false, state: 'superseded' }, lane: 'non_current' };
      }
      return { result, lane: 'non_current' };
    }
    const caps = approvalRespondCapabilities(state);
    if ((decision === 'allow' && !caps.approve) || (decision === 'deny' && !caps.deny)) {
      return { result: { ok: false, state: 'invalid' }, lane: 'refused' };
    }
    const lane = state.kind;
    if (lane === 'hook_park' || lane === 'recovered') {
      return { result: await executeRuntime({ sessionId, approvalId, decision, source }), lane };
    }
    if (lane === 'pending_review') {
      const outcome = await resolveDecisionRow({
        id: state.decisionRowId, decision: decision === 'deny' ? 'denied' : 'approved', sessionId,
      });
      if (outcome?.ok) return { result: { ok: true, state: 'resolved', decision }, lane };
      // `expired` is also set when execution ran but could not verify the terminal advanced
      // (reasonCode 'transition_unverified', ...); only the row/session mismatch default is truly expired.
      if (outcome?.expired) {
        const expired = (outcome.reasonCode || 'approval_prompt_expired') === 'approval_prompt_expired';
        return { result: { ok: false, state: expired ? 'expired' : 'unverified' }, lane };
      }
      // notFound: the row left the pending list (answered or expired elsewhere).
      if (outcome?.notFound) return { result: { ok: false, state: 'already_resolved' }, lane };
      return { result: { ok: false, state: 'unverified' }, lane };
    }
    // delivery_blocked (allow only; deny was refused by the capabilities above).
    const outcome = await approveDeliveryBlocked(sessionId, approvalId);
    if (outcome?.ok) return { result: { ok: true, state: 'resolved', decision: 'allow' }, lane };
    if (outcome?.error === 'prompt_not_visible' || outcome?.error === 'approval_not_pending') {
      return { result: { ok: false, state: 'superseded' }, lane };
    }
    return { result: { ok: false, state: 'unverified' }, lane };
  }

  async function run(input) {
    const { sessionId, approvalId } = input;
    const { result, lane } = await dispatch(input);
    let seq = attentionFrame(sessionId).seq;
    if (approvalResolveResultIsTerminal(result)) {
      seq = clearAttention(sessionId, approvalId, `mobile-resolve:${result.state}`).seq;
    }
    return {
      ...publicApprovalResolveBody(result, approvalId, seq),
      lane,
      ...(result.ok ? { delivered: true } : {}),
      viaHook: result.viaHook === true,
    };
  }

  // A second call for the same session + approval while the first is pending
  // gets the first call's promise: one downstream call, one answer.
  function resolveHumanApproval({ sessionId, approvalId, decision, source = 'mobile' }) {
    const key = `${sessionId}\0${approvalId}`;
    const pending = inFlight.get(key);
    if (pending) return pending;
    const promise = (async () => {
      try {
        return await run({ sessionId, approvalId, decision, source });
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, promise);
    return promise;
  }

  return Object.freeze({ resolveHumanApproval });
}

module.exports = { createDeliveryBlockedApprover, createHumanApprovalResolver };
