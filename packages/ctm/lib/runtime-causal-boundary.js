'use strict';

const { recordCausalBoundary } = require('@memda/shared/causal-trace');
const { observeOwnerMutation } = require('./owner-mutation-disposition');

function recordRuntimeTransition(result, phase = 'unknown') {
  const observe = (value) => {
    if (value) recordCausalBoundary('ctm.runtime.transition', String(phase || 'unknown'));
    return value;
  };
  if (!result || typeof result.then !== 'function') return observe(result);
  // The derived promise is observed on a side branch; callers that await still get the rejection.
  return observeOwnerMutation(result.then(observe), `runtime-transition ${String(phase || 'unknown')}`);
}

module.exports = { recordRuntimeTransition };
