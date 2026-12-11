'use strict';

const {
  assertCausalBoundarySequence,
  createCausalTraceLedger,
  currentRequestContext,
} = require('./request-context');

const END_9C_BOUNDARIES = Object.freeze([
  'ctm.ws.ingress',
  'ctm.viewer.event',
  'ctm.runtime.transition',
  'ctm.runtime.obligation',
  'memda.http.ingress',
  'memda.turn',
  'memda.tool',
  'memda.write',
  'memda.sse.outbound',
  'ctm.memda.inbound',
  'ctm.ws.outbound',
]);

const DEFAULT_LIMIT = 2048;
let ledger = createCausalTraceLedger({ limit: DEFAULT_LIMIT });

function recordCausalBoundary(event, reason = '', _privateDetail = null, context = currentRequestContext()) {
  if (!context) return null;
  return ledger.record({
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    event,
    reason,
  });
}

function causalTraceDiagnostics(traceId = '') {
  const id = String(traceId || '').trim().slice(0, 160);
  return Object.freeze({
    schemaVersion: 1,
    status: ledger.status(),
    rows: id ? ledger.trace(id) : Object.freeze([]),
  });
}

function assertEnd9CTrace(traceId) {
  const diagnostics = causalTraceDiagnostics(traceId);
  assertCausalBoundarySequence(diagnostics.rows, END_9C_BOUNDARIES);
  return diagnostics;
}

function resetCausalTraceForTests() {
  ledger = createCausalTraceLedger({ limit: DEFAULT_LIMIT });
}

module.exports = {
  END_9C_BOUNDARIES,
  assertEnd9CTrace,
  causalTraceDiagnostics,
  recordCausalBoundary,
  resetCausalTraceForTests,
};
