'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildTurnContext, getContextValidationStats } = require('../conversation/turn-context');

test('invalid client branch context increments the fallback counter', () => {
  const before = getContextValidationStats().clientContextRejected;
  const result = buildTurnContext({
    currentMessage: 'continue',
    currentMessageId: 'u2',
    parentUuid: 'a1',
    contextMessages: [{ id: 'u2', parent_uuid: 'wrong', role: 'user', content: 'continue' }],
    persistedMessages: [
      { id: 'u1', parent_uuid: null, role: 'user', content: 'root' },
      { id: 'a1', parent_uuid: 'u1', role: 'assistant', content: 'answer' },
    ],
    projectionRequested: true,
    artifactContext: null,
  });
  assert.equal(result.branch.source, 'persisted');
  assert.equal(getContextValidationStats().clientContextRejected, before + 1);
});

test('an exact client branch is accepted without incrementing the fallback counter', () => {
  const before = getContextValidationStats().clientContextRejected;
  const result = buildTurnContext({
    currentMessage: 'continue',
    currentMessageId: 'u2',
    parentUuid: 'a1',
    contextMessages: [
      { id: 'u1', parent_uuid: null, role: 'user', content: 'root' },
      { id: 'a1', parent_uuid: 'u1', role: 'assistant', content: 'answer' },
      { id: 'u2', parent_uuid: 'a1', role: 'user', content: 'continue' },
    ],
    persistedMessages: [
      { id: 'u1', parent_uuid: null, role: 'user', content: 'root' },
      { id: 'a1', parent_uuid: 'u1', role: 'assistant', content: 'answer' },
    ],
    projectionRequested: true,
    artifactContext: null,
  });
  assert.equal(result.branch.source, 'client');
  assert.equal(getContextValidationStats().clientContextRejected, before);
});
