'use strict';

const {
  requestContextFromHeaders,
  runWithRequestContext,
} = require('@memda/shared/request-context');
const { recordCausalBoundary } = require('@memda/shared/causal-trace');

function runMemdaHttpRequest(req, operation) {
  if (typeof operation !== 'function') throw new TypeError('Memda HTTP causal operation is required');
  const context = requestContextFromHeaders(req?.headers, {
    requestId: req?.headers?.['x-request-id'],
    boundary: 'memda.http.ingress',
  });
  return runWithRequestContext(context, () => {
    recordCausalBoundary('memda.http.ingress', String(req?.url || '').split('?')[0]);
    return operation();
  });
}

module.exports = { runMemdaHttpRequest };
