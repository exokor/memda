'use strict';

const KINDS = new Set(['pending_review', 'hook_park', 'recovered', 'delivery_blocked']);
// The closed set of client-visible
// actions a delivery_blocked frame may advertise.
// `resume_auto` is the way back out of `pause_auto`.
// Without it the pause was a one-way door — the paused session kept re-raising
// an `auto_paused` chip whose only non-destructive action (Retry) returned
// `auto_paused` again, forever.
const DELIVERY_ACTIONS = new Set(['approve_now', 'retry', 'pause_auto', 'resume_auto']);
const REVIEW_ACTIONS = new Set(['reevaluate']);
const STATES = new Set(['waiting', 'revalidating', 'verified', 'resolved', 'expired', 'superseded']);
const ACTION_SURFACES = new Set(['pending', 'recovery']);

const TERMINAL_STATES = new Set(['resolved', 'expired', 'superseded']); // subset of STATES

// Pure: which answers a remote human may send for the CURRENT attention state.
function approvalRespondCapabilities(st) {
  const none = { approve: false, deny: false };
  if (!st || TERMINAL_STATES.has(st.state) || !String(st.requestId || '').trim()) return none;
  switch (st.kind) {
    case 'hook_park': return { approve: true, deny: true };
    case 'recovered': return st.actionable === true ? { approve: true, deny: true } : none;
    case 'pending_review':
      return Number.isSafeInteger(st.decisionRowId) && st.decisionRowId > 0 ? { approve: true, deny: true } : none;
    case 'delivery_blocked': return st.actionable === true ? { approve: true, deny: false } : none;
    default: return none;
  }
}

function buildDeliveryBlockedAttention({ reasonCode, label, requestId, groupKey, released, actions = [] }) {
  return {
    kind: 'delivery_blocked',
    state: 'waiting',
    actionSurface: 'pending',
    reasonCode,
    label,
    requestId: released ? '' : requestId,
    groupKey,
    actionable: !released,
    actions: released ? [] : actions.slice(),
  };
}

function _bounded(value, max) {
  return String(value || '').trim().slice(0, max);
}

function _normalize(input) {
  if (!input || typeof input !== 'object') return null;
  const kind = KINDS.has(input.kind) ? input.kind : 'pending_review';
  const state = STATES.has(input.state) ? input.state : 'waiting';
  const actionSurface = ACTION_SURFACES.has(input.actionSurface)
    ? input.actionSurface
    : (kind === 'recovered' ? 'recovery' : 'pending');
  const requestId = _bounded(input.requestId, 220);
  const allowedActions = kind === 'pending_review' ? REVIEW_ACTIONS : DELIVERY_ACTIONS;
  const actions = Array.isArray(input.actions)
    ? input.actions.filter(action => allowedActions.has(action)).slice(0, allowedActions.size)
    : [];
  const actionable = kind === 'delivery_blocked'
    ? (!!requestId && input.actionable === true)
    : (kind === 'recovered'
      && state === 'verified'
      && actionSurface === 'recovery'
      && !!requestId
      && input.actionable === true);
  return {
    kind,
    state,
    actionSurface,
    label: _bounded(input.label, 160),
    requestId,
    groupKey: _bounded(input.groupKey, 200),
    reasonCode: _bounded(input.reasonCode, 80),
    detail: _bounded(input.detail, 500),
    interactionId: _bounded(input.interactionId, 160),
    actions,
    actionable,
    // The human-facing facts a parked approval
    // carries alongside its label — what the tool call does, the full command,
    // why it was parked, which sub-agent asked, and when the park deadline lapses.
    description: _bounded(input.description, 200),
    command: _bounded(input.command, 2000),
    reason: _bounded(input.reason, 200),
    requester: _bounded(input.requester, 80),
    expiresAt: (Number.isFinite(input.expiresAt) && input.expiresAt > 0) ? Math.floor(input.expiresAt) : null,
    // The approval_decisions escalation-row id behind a hook park, so the desktop
    // Pending card matches ITS park by row id (group keys collide across writes).
    decisionRowId: (input.decisionRowId != null && Number.isSafeInteger(Number(input.decisionRowId)) && Number(input.decisionRowId) > 0) ? Number(input.decisionRowId) : null,
  };
}

function _key(state) {
  return JSON.stringify(state);
}

function _seq(value) {
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER - 1000, Number(value) || 0));
}

function serializeApprovalAttention(session, baseSeq = 0) {
  return {
    seq: Math.max(_seq(baseSeq), _seq(session?._approvalAttentionSeq)),
    state: session?._approvalAttentionState || null,
  };
}

function updateSessionApprovalAttention(session, input, baseSeq = 0) {
  if (!session || typeof session !== 'object') throw new TypeError('session is required');
  const next = _normalize(input);
  const nextKey = _key(next);
  const priorKey = session._approvalAttentionKey === undefined
    ? _key(session._approvalAttentionState || null)
    : session._approvalAttentionKey;
  if (priorKey === nextKey) {
    return { changed: false, frame: serializeApprovalAttention(session, baseSeq) };
  }
  session._approvalAttentionSeq = Math.max(_seq(baseSeq), _seq(session._approvalAttentionSeq)) + 1;
  session._approvalAttentionState = next;
  session._approvalAttentionKey = nextKey;
  return { changed: true, frame: serializeApprovalAttention(session, baseSeq) };
}

function applyApprovalAttentionFrame(current = {}, frame = {}) {
  const currentSeq = Math.max(0, Number(current.seq) || 0);
  const nextSeq = Math.max(0, Number(frame.seq) || 0);
  if (nextSeq <= currentSeq) return { applied: false, current };
  return {
    applied: true,
    current: { seq: nextSeq, state: _normalize(frame.state) },
  };
}

module.exports = {
  KINDS,
  applyApprovalAttentionFrame,
  approvalRespondCapabilities,
  buildDeliveryBlockedAttention,
  serializeApprovalAttention,
  updateSessionApprovalAttention,
};
