'use strict';

const {
  createRequestContext,
  runWithRequestContext,
} = require('@memda/shared/request-context');
const { recordCausalBoundary } = require('@memda/shared/causal-trace');

function requestIdForMessage(message = {}) {
  return String(
    message.requestId || message.request_id
    || message.clientMessageId || message.client_message_id
    || '',
  ).slice(0, 160);
}

function runWsMessageWithTrace(message, operation) {
  if (typeof operation !== 'function') throw new TypeError('WS causal operation is required');
  const context = createRequestContext({
    requestId: requestIdForMessage(message),
    boundary: 'ctm.ws.ingress',
  });
  return runWithRequestContext(context, () => {
    recordCausalBoundary('ctm.ws.ingress', String(message?.type || 'unknown'));
    return operation();
  });
}

// Records the ctm.ws.outbound boundary AND returns the serialized frame, so a
// hot broadcast path (lib/memda/turn.js's broadcastToSession) can replace its
// existing `JSON.stringify(data)` call with this one instead of adding a
// second statement for the causal record.
function recordCtmWsOutbound(frame = {}) {
  recordCausalBoundary('ctm.ws.outbound', String(frame.type || 'unknown'));
  return JSON.stringify(frame);
}

module.exports = { recordCtmWsOutbound, runWsMessageWithTrace };
