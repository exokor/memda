'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { runWithRequestContext } = require('@memda/shared/request-context');
const { recordCausalBoundary, resetCausalTraceForTests } = require('@memda/shared/causal-trace');
const { handleObservabilityApi } = require('../http/observability-api');

function response() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    end(body) { this.body = JSON.parse(String(body || '{}')); },
  };
}

test('Memda causal diagnostics returns the process fragment for one trace', () => {
  resetCausalTraceForTests();
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  runWithRequestContext({ traceId, spanId: '00f067aa0ba902b7' }, () => {
    recordCausalBoundary('memda.turn', 'agentic', { body: 'private' });
  });
  const res = response();
  const handled = handleObservabilityApi(
    { method: 'GET' },
    res,
    new URL(`http://localhost/api/memda/diagnostics/causal-trace?trace_id=${traceId}`),
    {},
  );
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.body.rows[0].event, 'memda.turn');
  assert.equal(JSON.stringify(res.body).includes('private'), false);
});

test('Memda causal diagnostics rejects a non-W3C trace id', () => {
  const res = response();
  handleObservabilityApi(
    { method: 'GET' },
    res,
    new URL('http://localhost/api/memda/diagnostics/causal-trace?trace_id=not-a-trace'),
    {},
  );
  assert.equal(res.status, 400);
});
