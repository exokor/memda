'use strict';

const { createVerificationResult } = require('@memda/agent/coding/goal/goal-state');

function validateDurableVerificationFact(fact) {
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) throw new TypeError('verification fact must be an object');
  const result = createVerificationResult(fact.result);
  if (String(fact.status || '') !== result.status) throw new TypeError('verification fact status must match its typed result');
  if (String(fact.reason || '') !== result.reason) throw new TypeError('verification fact reason must match its typed result');
  if (!Number.isSafeInteger(fact.workspaceRevision) || fact.workspaceRevision !== result.workspaceRevision) {
    throw new TypeError('verification fact workspace revision must match its typed result');
  }
  return { ...fact, result };
}

module.exports = { validateDurableVerificationFact };
