'use strict';

// END-9C: the CTM-side half of the causal trace across the CTM<->Memda HTTP
// boundary. Content-free by construction -- only opaque ids (via
// packages/shared/request-context.js's W3C traceparent) and the pathname/event-type
// codes below are ever recorded, never prompt text or response bodies.
const { currentRequestContext, traceHeaders } = require('@memda/shared/request-context');
const { recordCausalBoundary } = require('@memda/shared/causal-trace');

function isTurnRequest(pathname) {
  return /^\/api\/memda\/(?:coding\/turn|chat)(?:\?|$)/.test(String(pathname || ''));
}

// Outbound: attach the current trace's W3C traceparent header (if any) to a
// request bound for Memda, and record the ctm.runtime.obligation / ctm.memda
// .outbound boundaries this call represents.
function causalHeadersForRequest(pathname) {
  const headers = traceHeaders();
  if (headers.traceparent) {
    if (isTurnRequest(pathname)) recordCausalBoundary('ctm.runtime.obligation', 'deliver-memda-turn');
    recordCausalBoundary('ctm.memda.outbound', String(pathname || '').split('?')[0]);
  }
  return headers;
}

// Inbound: an SSE event carries Memda's `_causal` marker (its own local trace
// fragment) back to CTM. Record the ctm.memda.inbound boundary only when it
// matches the trace CTM is currently running under -- a stray marker from an
// unrelated trace (e.g. a stale connection) must never be recorded as if it
// belonged to this request.
function recordInboundCausalEvent(event) {
  const local = currentRequestContext();
  const remote = event?._causal;
  if (!local || !remote || remote.traceId !== local.traceId) return false;
  recordCausalBoundary('ctm.memda.inbound', String(event.type || 'unknown'));
  return true;
}

module.exports = { causalHeadersForRequest, isTurnRequest, recordInboundCausalEvent };
