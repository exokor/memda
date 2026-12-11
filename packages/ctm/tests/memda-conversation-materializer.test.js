'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildConversationMaterialization,
} = require('../lib/memda-conversation-materializer');

function message(role, uuid, displayParentUuid, text, extra = {}) {
  return {
    role,
    uuid,
    displayParentUuid,
    text,
    timestamp: extra.timestamp || '2026-07-15T12:00:00.000Z',
    ...extra,
  };
}

test('builds a complete canonical envelope from durable transcript topology', () => {
  const envelope = buildConversationMaterialization([
    message('user', 'u1', '', 'same prompt'),
    message('assistant', 'a1', 'u1', 'first answer', { model: 'claude-opus-4-8' }),
    message('user', 'u2', 'a1', 'same prompt'),
    message('assistant', 'a2', 'u2', 'second answer'),
  ], {
    sessionId: 'memda-session-1',
    title: 'Legacy session',
    projectionEpoch: 4,
  });

  assert.equal(envelope.schema_version, 1);
  assert.equal(envelope.session_id, 'memda-session-1');
  assert.equal(envelope.source.kind, 'ctm');
  assert.equal(envelope.source.projection_epoch, 4);
  assert.equal(envelope.source.row_count, 4);
  assert.equal(envelope.source.prompt_count, 2);
  assert.match(envelope.source.identity_digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(envelope.turns.map((turn) => ({
    source: turn.source_message_id,
    parent: turn.parent_source_message_id,
    prompt: turn.prompt,
    attempts: turn.attempts.map((attempt) => attempt.source_message_id),
  })), [
    { source: 'u1', parent: null, prompt: 'same prompt', attempts: ['a1'] },
    { source: 'u2', parent: 'u1', prompt: 'same prompt', attempts: ['a2'] },
  ]);
  assert.equal(envelope.turns[0].source_aliases[0].payload_hash.length, 64);
  assert.equal(envelope.turns[0].attempts[0].model_id, 'claude-opus-4-8');
});

test('models sibling answers as attempts without merging duplicate prompt text', () => {
  const envelope = buildConversationMaterialization([
    message('user', 'u1', '', 'repeat'),
    message('assistant', 'a1', 'u1', 'answer one'),
    message('assistant', 'a2', 'u1', 'answer two'),
    message('user', 'u2', 'a2', 'repeat'),
  ], { sessionId: 'memda-session-2' });

  assert.equal(envelope.turns.length, 2);
  assert.deepEqual(envelope.turns[0].attempts.map((attempt) => attempt.source_message_id), ['a1', 'a2']);
  assert.equal(envelope.turns[1].parent_source_message_id, 'u1');
});

test('owns partial narration as turn evidence instead of a competing answer attempt', () => {
  const envelope = buildConversationMaterialization([
    message('user', 'u1', '', 'deliver it'),
    message('assistant', 'n1', 'u1', 'Checking the destination.', { metadata: { partial: true } }),
    message('assistant', 'n2', 'u1', 'Delivery verified.', { metadata: { partial: true } }),
    message('assistant', 'a1', 'u1', 'Done.'),
  ], { sessionId: 'memda-session-narration' });

  assert.deepEqual(envelope.turns[0].attempts.map((attempt) => attempt.source_message_id), ['a1']);
  assert.deepEqual(
    envelope.turns[0].source_aliases.map((entry) => entry.source_message_id),
    ['u1', 'n1', 'n2'],
  );
});

test('maps durable activity identities to their exact topology owner for erase and tombstones', () => {
  const envelope = buildConversationMaterialization([
    message('user', 'u1', '', 'prompt'),
    message('activity', 'turn-activity', 'u1', 'started'),
    message('assistant', 'a1', 'turn-activity', 'answer'),
    message('tool', 'attempt-tool', 'a1', 'tool result'),
  ], { sessionId: 'memda-session-activity' });

  assert.deepEqual(
    envelope.turns[0].source_aliases.map((entry) => entry.source_message_id),
    ['u1', 'turn-activity'],
  );
  assert.deepEqual(
    envelope.turns[0].attempts[0].source_aliases.map((entry) => entry.source_message_id),
    ['a1', 'attempt-tool'],
  );
});

test('rejects incomplete or conflicting durable source identities', () => {
  assert.throws(() => buildConversationMaterialization([
    message('user', '', '', 'missing identity'),
  ], { sessionId: 'memda-session-3' }), (error) => error?.code === 'canonical_source_identity_missing');

  assert.throws(() => buildConversationMaterialization([
    message('user', 'u1', '', 'first'),
    message('assistant', 'a1', 'missing', 'dangling'),
  ], { sessionId: 'memda-session-4' }), (error) => error?.code === 'canonical_source_topology_invalid');
});
