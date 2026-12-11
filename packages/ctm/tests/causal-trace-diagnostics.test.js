'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { runWithRequestContext } = require('@memda/shared/request-context');
const { recordCausalBoundary, resetCausalTraceForTests } = require('@memda/shared/causal-trace');
const { causalTraceDiagnosticPayload } = require('../lib/api/diagnostics');

test('CTM causal diagnostics returns only bounded identity rows for one trace', () => {
  resetCausalTraceForTests();
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  runWithRequestContext({ traceId, spanId: '00f067aa0ba902b7' }, () => {
    recordCausalBoundary('ctm.ws.ingress', 'memda-message', { prompt: 'private' });
  });
  const body = causalTraceDiagnosticPayload(traceId);
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].traceId, traceId);
  assert.equal(JSON.stringify(body).includes('private'), false);
});

test('CTM causal diagnostics rejects a non-W3C trace id', () => {
  const body = causalTraceDiagnosticPayload('../../secret');
  assert.equal(body.ok, false);
});
