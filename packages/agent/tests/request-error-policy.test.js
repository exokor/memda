'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  REQUEST_ERROR_CHANNELS,
  RequestInvariantCircuitBreaker,
  classifyRequestError,
  requestInvariantFailure,
} = require('../coding/request-error-policy');

function poisonedInvariant(secret = 'signature-secret-value') {
  const error = new Error(`must not expose ${secret}`);
  error.code = 'MEMDA_REPLAY_REQUEST_INVARIANT';
  error.status = 400;
  error.replayInvariant = {
    channel: 'request_invariant',
    provider: 'anthropic',
    code: 'ANTHROPIC_TOOL_USE_INPUT_INVALID',
    path: 'messages[9].content[4].input',
    blockType: 'tool_use',
    field: 'input',
    offendingShape: { kind: 'array', fields: ['length'] },
  };
  error.providerError = { type: 'request_invariant', status: 400, provider: 'anthropic' };
  return error;
}

test('request policy keeps all recovery channels distinct', () => {
  assert.deepEqual(Object.values(REQUEST_ERROR_CHANNELS).sort(), [
    'cancellation',
    'context_overflow',
    'remote_provider_invalid',
    'request_compatibility',
    'request_invariant',
    'transient_transport',
  ]);
  assert.equal(classifyRequestError(poisonedInvariant()), 'request_invariant');
  assert.equal(classifyRequestError({ providerError: { type: 'context_window', status: 400 } }), 'context_overflow');
  assert.equal(classifyRequestError({ status: 400 }), 'remote_provider_invalid');
  assert.equal(classifyRequestError({ status: 529 }), 'transient_transport');
  assert.equal(classifyRequestError(Object.assign(new Error('stop'), { name: 'AbortError' })), 'cancellation');
  assert.equal(classifyRequestError(Object.assign(new Error('temperature is unsupported'), {
    status: 400, providerError: { type: 'request_compatibility', status: 400 },
  })), 'request_compatibility');
});

test('request invariant failure is stable across turn indexes and secret-free', () => {
  const secret = 'signature-secret-value';
  const first = requestInvariantFailure(poisonedInvariant(secret), {
    provider: 'anthropic', modelFamily: 'claude-4', turnIndex: 1,
  });
  const later = requestInvariantFailure(poisonedInvariant(secret), {
    provider: 'anthropic', modelFamily: 'claude-4', turnIndex: 88,
  });

  assert.equal(first.fingerprint, later.fingerprint);
  assert.match(first.fingerprint, /^reqinv:v1:anthropic:/);
  assert.equal(first.channel, 'request_invariant');
  assert.equal(first.providerCalled, false);
  assert.equal(first.toolExecutionAllowed, false);
  assert.equal(first.compactionAllowed, false);
  assert.match(first.diagnosticId, /^diag-/);
  assert.doesNotMatch(JSON.stringify(first), new RegExp(secret));
});

test('request invariant metadata rejects secrets embedded in code, path, and shape values', () => {
  const secret = 'never-copy-this-secret-123';
  const error = poisonedInvariant(secret);
  error.replayInvariant.code = `ANTHROPIC_${secret}`;
  error.replayInvariant.path = `messages[7].content[2].${secret}`;
  error.replayInvariant.offendingShape = {
    kind: secret,
    secretField: secret,
    [secret]: 'string',
    nested: { credential: secret },
  };

  const failure = requestInvariantFailure(error, {
    provider: 'anthropic', modelFamily: 'claude-4',
  });
  const serialized = JSON.stringify(failure);

  assert.doesNotMatch(serialized, new RegExp(secret));
  assert.match(failure.code, /^[A-Z][A-Z0-9_]{0,79}$/);
  assert.match(failure.path, /^(?:messages|content|canonical)(?:\[\]|\.[a-z_]+)*$/);
  assert.deepEqual(failure.offendingShape, {
    kind: 'object',
    fields: ['kind'],
  });
});

test('request invariant fingerprint includes sanitized offending shape traits', () => {
  const arrayFailure = requestInvariantFailure(poisonedInvariant(), {
    provider: 'anthropic', modelFamily: 'claude-4',
  });
  const objectError = poisonedInvariant();
  objectError.replayInvariant.offendingShape = { kind: 'object' };
  const objectFailure = requestInvariantFailure(objectError, {
    provider: 'anthropic', modelFamily: 'claude-4',
  });

  assert.notEqual(arrayFailure.fingerprint, objectFailure.fingerprint);
});

test('run-scoped circuit breaker allows one pure normalization and trips repeats', () => {
  const breaker = new RequestInvariantCircuitBreaker();
  let normalizations = 0;
  const first = breaker.attempt(poisonedInvariant(), {
    provider: 'anthropic', modelFamily: 'claude-4', turnIndex: 2,
  }, () => {
    normalizations += 1;
    return [{ role: 'user', content: 'normalized clone' }];
  });
  const repeated = breaker.attempt(poisonedInvariant(), {
    provider: 'anthropic', modelFamily: 'claude-4', turnIndex: 19,
  }, () => {
    normalizations += 1;
    return [];
  });

  assert.equal(first.ok, true);
  assert.equal(first.normalizationAttempted, true);
  assert.equal(repeated.ok, false);
  assert.equal(repeated.error.retryAllowed, false);
  assert.equal(repeated.error.occurrences, 2);
  assert.equal(normalizations, 1);
});

test('authorized normalization rebuild failure trips the original fingerprint', () => {
  const breaker = new RequestInvariantCircuitBreaker();
  const first = breaker.attempt(poisonedInvariant(), {
    provider: 'anthropic', modelFamily: 'claude-4', turnIndex: 2,
  }, () => []);
  const repeated = breaker.trip(first.fingerprint, new Error('rebuild failed'), {
    provider: 'anthropic', modelFamily: 'claude-4', turnIndex: 3,
  });

  assert.equal(repeated.ok, false);
  assert.equal(repeated.error.fingerprint, first.fingerprint);
  assert.equal(repeated.error.occurrences, 2);
  assert.equal(repeated.error.retryAllowed, false);
});
