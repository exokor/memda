'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildContextSnapshot, normalizeContextPolicy } = require('../conversation/context-snapshot');

test('materializes an immutable hashed context snapshot', () => {
  const messages = [{ role: 'user', content: 'plan' }, { role: 'assistant', content: 'answer' }];
  const snapshot = buildContextSnapshot({
    sessionId: 'session-1',
    branchId: 'branch-2',
    forkedFromMessageId: 'prompt-1',
    headMessageId: 'u2',
    policy: 'inherit_session_checkpoint',
    generation: 3,
    messages,
    sourceRange: { first: 10, last: 42 },
    observedAt: '2026-07-12T00:00:00.000Z',
  });

  assert.match(snapshot.snapshotId, /^ctx_[a-f0-9]{24}$/);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.compactionGeneration, 3);
  assert.equal(snapshot.messageCount, 2);
  assert.equal(snapshot.policy, 'inherit_session_checkpoint');
  assert.equal(snapshot.forkedFromMessageId, 'prompt-1');
  assert.equal(snapshot.head_uuid, 'u2');
  assert.equal(snapshot.active_path_leaf_count, 2);
  assert.deepEqual(snapshot.sourceRange, { first: 10, last: 42 });
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.messages));
  messages[0].content = 'mutated';
  assert.equal(snapshot.messages[0].content, 'plan');
});

test('normalizes only supported context policies', () => {
  assert.equal(normalizeContextPolicy('fresh_context'), 'fresh_context');
  assert.equal(normalizeContextPolicy('inherit_parent_context'), 'inherit_parent_context');
  assert.equal(normalizeContextPolicy('unknown', 'inherit_session_checkpoint'), 'inherit_session_checkpoint');
});

test('same context facts produce the same snapshot identity', () => {
  const input = {
    sessionId: 's',
    branchId: 'b',
    headMessageId: 'u',
    policy: 'inherit_parent_context',
    generation: 1,
    messages: [{ role: 'user', content: 'x' }],
    sourceRange: { first: 0, last: 1 },
    observedAt: 'first',
  };
  const first = buildContextSnapshot(input);
  const second = buildContextSnapshot({ ...input, observedAt: 'later' });
  assert.equal(first.snapshotId, second.snapshotId);
});
