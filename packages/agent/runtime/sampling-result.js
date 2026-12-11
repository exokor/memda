'use strict';

const { canonicalValue, deepFreeze } = require('./step-context');

const RESPONSE_ITEM_KINDS = new Set(['reasoning', 'text', 'tool_request', 'status']);
const FOLLOW_UP_REASONS = new Set([
  'tool_results',
  'steering',
  'verification',
  'retry',
  'completion_review',
  'terminal',
]);

function createSamplingResult(input = {}) {
  if (!input.needsFollowUp || typeof input.needsFollowUp !== 'object') {
    throw new TypeError('needsFollowUp is required');
  }
  if (typeof input.needsFollowUp.value !== 'boolean') {
    throw new TypeError('needsFollowUp.value must be boolean');
  }
  const reason = String(input.needsFollowUp.reason || '');
  if (!FOLLOW_UP_REASONS.has(reason)) throw new TypeError(`unknown needsFollowUp reason: ${reason}`);
  const responseItems = (input.responseItems || []).map((item, index) => {
    const normalized = canonicalValue(item, `responseItems[${index}]`);
    if (!RESPONSE_ITEM_KINDS.has(normalized.kind)) {
      throw new TypeError(`unknown SamplingResult response item kind: ${normalized.kind}`);
    }
    return normalized;
  });
  const stepId = String(input.stepId || '').trim();
  if (!stepId) throw new TypeError('stepId is required');
  return deepFreeze({
    schemaVersion: 1,
    stepId,
    responseItems,
    providerFacts: canonicalValue(input.providerFacts || {}, 'providerFacts'),
    usage: canonicalValue(input.usage || {}, 'usage'),
    needsFollowUp: {
      value: input.needsFollowUp.value,
      reason,
      budgetSnapshot: canonicalValue(input.needsFollowUp.budgetSnapshot || {}, 'budgetSnapshot'),
    },
    failure: input.failure ? canonicalValue(input.failure, 'failure') : null,
  });
}

function createSamplingResultFromLegacy(turn = {}, { stepId, budgetSnapshot = {} } = {}) {
  const responseItems = [];
  if (String(turn.reasoning || '').trim()) {
    responseItems.push({ kind: 'reasoning', messageId: turn.messageId || '', text: String(turn.reasoning) });
  }
  if (String(turn.text || '').trim()) {
    responseItems.push({ kind: 'text', messageId: turn.messageId || '', text: String(turn.text) });
  }
  for (const call of turn.toolCalls || []) {
    responseItems.push({
      kind: 'tool_request',
      toolCallId: String(call.id || call.toolCallId || ''),
      name: String(call.name || call.tool || ''),
      input: call.input || call.args || {},
    });
  }
  responseItems.push({
    kind: 'status',
    messageId: String(turn.messageId || ''),
    status: String(turn.status || ''),
    stopReason: String(turn.stopReason || ''),
  });

  const follows = turn.next === 'continue';
  let reason = 'terminal';
  if (follows) {
    if (turn.stopReason === 'steered') reason = 'steering';
    else if ((turn.toolResults || []).length || (turn.toolCalls || []).length) reason = 'tool_results';
    else reason = 'retry';
  }
  return createSamplingResult({
    stepId,
    responseItems,
    providerFacts: {
      provider: String(turn.provider || ''),
      model: String(turn.model || ''),
      requestId: String(turn.providerRequestId || turn.requestId || ''),
      stopReason: String(turn.stopReason || ''),
    },
    usage: turn.usage || {},
    needsFollowUp: { value: follows, reason, budgetSnapshot },
    failure: turn.status === 'error'
      ? { kind: turn.failureKind || 'sampling_error', retryable: Boolean(turn.providerError?.retryable), message: String(turn.errors?.[0] || '') }
      : null,
  });
}

module.exports = {
  FOLLOW_UP_REASONS,
  RESPONSE_ITEM_KINDS,
  createSamplingResult,
  createSamplingResultFromLegacy,
};
