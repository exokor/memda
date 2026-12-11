'use strict';

const crypto = require('node:crypto');

function stableInteractionId(goalId, attemptNo, providerTurnId, toolCallId) {
  return `interaction_${crypto.createHash('sha256').update(JSON.stringify({
    goalId, attemptNo, providerTurnId, toolCallId,
  })).digest('hex').slice(0, 32)}`;
}

function interactionRequest(snapshot, attemptRow) {
  const waitState = attemptRow?.result?.waitState;
  const detail = waitState?.detail;
  if (!detail?.interactionKind) return null;
  const providerTurnId = String(detail.providerTurnId || '').trim();
  const toolCallId = String(detail.toolCallId || '').trim();
  const requestId = String(waitState.requestId || '').trim();
  if (!providerTurnId || !toolCallId || !requestId) {
    const error = new Error('durable external interaction requires provider turn, tool call, and request correlation');
    error.code = 'GOAL_INTERACTION_CORRELATION_INVALID';
    throw error;
  }
  const kind = String(detail.interactionKind).trim();
  const goal = snapshot.goal;
  return {
    expectedVersion: goal.version,
    leaseOwner: goal.leaseOwner,
    leaseToken: goal.leaseToken,
    interactionId: stableInteractionId(goal.goalId, attemptRow.attemptNo, providerTurnId, toolCallId),
    attemptNo: attemptRow.attemptNo,
    providerTurnId,
    toolCallId,
    requestId,
    kind,
    source: String(detail.source || (kind === 'question' ? 'ask_user' : 'external_source')),
    origin: String(detail.origin || ''),
    displayUrl: String(detail.displayUrl || detail.display_url || ''),
    message: String(detail.message || detail.question?.question || 'User action is required to continue.'),
    browser: detail.browser && typeof detail.browser === 'object' ? detail.browser : {},
    completion: detail.completion && typeof detail.completion === 'object' ? detail.completion : {},
    ...(['external_auth', 'pending_origin_consent', 'approval'].includes(kind) && detail.continuation
      ? { continuation: detail.continuation } : {}),
    ...(kind === 'question' ? { question: detail.question } : {}),
    allowedActions: Array.isArray(detail.allowedActions) ? detail.allowedActions
      : (kind === 'question' ? ['answer', 'cancel'] : ['retry', 'paste', 'upload', 'cancel']),
  };
}

module.exports = { interactionRequest, stableInteractionId };
