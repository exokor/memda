'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMemdaRuntimeTurnId } = require('../lib/memda-runtime-turn-identity');

test('ordinary turn uses the durable client message id', () => {
  assert.equal(resolveMemdaRuntimeTurnId({
    clientMessageId: 'client-turn-1', turnAnchorId: 'prompt-1',
  }), 'client-turn-1');
});

test('two retries of one prompt get distinct per-attempt ids and transport replay stays idempotent', () => {
  const first = resolveMemdaRuntimeTurnId({
    retryResend: true, clientMessageId: 'retry-attempt-1', turnAnchorId: 'original-prompt',
  });
  const replay = resolveMemdaRuntimeTurnId({
    retryResend: true, clientMessageId: 'retry-attempt-1', turnAnchorId: 'original-prompt',
  });
  const second = resolveMemdaRuntimeTurnId({
    retryResend: true, clientMessageId: 'retry-attempt-2', turnAnchorId: 'original-prompt',
  });
  assert.equal(first, replay);
  assert.notEqual(first, second);
});

test('legacy retry without a client id never collides with the original prompt id', () => {
  assert.equal(resolveMemdaRuntimeTurnId({
    retryResend: true,
    turnAnchorId: 'original-prompt',
    randomUUID: () => 'generated-retry-run',
  }), 'generated-retry-run');
});

test('permission continuation preserves the in-flight logical run identity', () => {
  assert.equal(resolveMemdaRuntimeTurnId({
    permissionContinuation: true,
    continuationTurnId: 'logical-turn-1',
    clientMessageId: 'permission-response-message',
    turnAnchorId: 'original-prompt',
  }), 'logical-turn-1');
});
