'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-conversation-materialize-'));
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
const brain = require('../brain');

before(() => brain.initDb(path.join(dataDir, 'brain.db')));
after(() => {
  try { brain.closeDb(); } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function alias(sourceMessageId, role, ordinal, hash = null) {
  return {
    source_message_id: sourceMessageId,
    source_role: role,
    source_ordinal: ordinal,
    payload_hash: hash || `${sourceMessageId}-payload`,
  };
}

function envelope(sessionId = 'raw-session') {
  return {
    schema_version: 1,
    session_id: sessionId,
    title: 'Raw CTM history',
    source: {
      kind: 'ctm', schema_version: 3, projection_epoch: 2,
      identity_digest: 'digest-1', row_count: 4, prompt_count: 2,
    },
    turns: [
      {
        source_message_id: 'u1', source_ordinal: 0, parent_source_message_id: null,
        prompt: 'first', attachments: [], source_aliases: [alias('u1', 'user', 0)],
        attempts: [{
          source_message_id: 'a1', source_ordinal: 1, status: 'completed', response: 'one',
          source_aliases: [alias('a1', 'assistant', 1), alias('activity-a1', 'activity', 1)],
        }],
      },
      {
        source_message_id: 'u2', source_ordinal: 2, parent_source_message_id: 'u1',
        prompt: 'second', attachments: [], source_aliases: [alias('u2', 'user', 2)],
        attempts: [{
          source_message_id: 'a2', source_ordinal: 3, status: 'completed', response: 'two',
          source_aliases: [alias('a2', 'assistant', 3)],
        }],
      },
    ],
  };
}

test('materializes a raw transcript atomically and exposes every source alias', () => {
  const result = brain.materializeConversationTranscript(envelope());
  assert.equal(result.created, true);
  assert.equal(result.coverage.status, 'complete');
  assert.equal(result.coverage.source_row_count, 4);

  const projection = brain.getConversationProjection('raw-session');
  assert.deepEqual(projection.turns.map((turn) => turn.prompt), ['first', 'second']);
  assert.deepEqual(projection.turns[0].source_message_ids, ['u1']);
  assert.deepEqual(projection.turns[0].attempts[0].source_message_ids, ['a1', 'activity-a1']);
  assert.equal(projection.turns[1].parent_turn_id, projection.turns[0].id);

  assert.equal(brain.resolveConversationItemBySourceMessage('raw-session', 'activity-a1').item_type, 'attempt');
  assert.equal(brain.resolveConversationTurnBySourceMessage('raw-session', 'activity-a1').id, projection.turns[0].id);
});

test('replaying the same source envelope is idempotent', () => {
  const first = brain.materializeConversationTranscript(envelope('replay-session'));
  const second = brain.materializeConversationTranscript(envelope('replay-session'));
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.replayed, true);
  const projection = brain.getConversationProjection('replay-session');
  assert.equal(projection.turns.length, 2);
  assert.equal(projection.turns.reduce((count, turn) => count + turn.attempts.length, 0), 2);
});

test('ordinary canonical appends immediately dual-write exact source aliases', () => {
  const sessionId = brain.createConversationSession({ id: 'ordinary-alias-session' }).id;
  const turn = brain.appendConversationTurn({
    session_id: sessionId,
    prompt: 'ordinary prompt',
    source_message_id: 'ordinary-user',
  });
  const attempt = brain.appendRunAttempt({
    session_id: sessionId,
    turn_id: turn.id,
    status: 'completed',
    response: 'ordinary answer',
    source_message_id: 'ordinary-assistant',
  });

  assert.deepEqual(
    brain.resolveConversationItemBySourceMessage(sessionId, 'ordinary-user'),
    {
      item_type: 'turn', item_id: turn.id, turn_id: turn.id,
      source_message_id: 'ordinary-user',
    },
  );
  assert.deepEqual(
    brain.resolveConversationItemBySourceMessage(sessionId, 'ordinary-assistant'),
    {
      item_type: 'attempt', item_id: attempt.id, turn_id: turn.id,
      source_message_id: 'ordinary-assistant',
    },
  );
  const aliases = brain.getDb().prepare(`SELECT source_message_id, item_type, item_id, source_role,
      source_ordinal, payload_hash
    FROM conversation_item_sources WHERE session_id = ? ORDER BY source_ordinal`).all(sessionId);
  assert.deepEqual(aliases.map((row) => row.source_message_id), ['ordinary-user', 'ordinary-assistant']);
  assert.deepEqual(aliases.map((row) => row.source_role), ['user', 'assistant']);
  assert.ok(aliases.every((row) => row.payload_hash === '' || /^[a-f0-9]{64}$/.test(row.payload_hash)));
});

test('ordinary canonical appends roll back when their required source alias conflicts', () => {
  const sessionId = brain.createConversationSession({ id: 'ordinary-alias-conflict-session' }).id;
  const turn = brain.appendConversationTurn({
    session_id: sessionId,
    prompt: 'first prompt',
    source_message_id: 'same-user-source',
  });
  assert.throws(() => brain.appendConversationTurn({
    session_id: sessionId,
    prompt: 'must not commit',
    source_message_id: 'same-user-source',
    source_key: 'independent-second-turn-event',
  }), /UNIQUE constraint failed/);

  brain.appendRunAttempt({
    session_id: sessionId,
    turn_id: turn.id,
    status: 'completed',
    response: 'first answer',
    source_message_id: 'same-assistant-source',
  });
  assert.throws(() => brain.appendRunAttempt({
    session_id: sessionId,
    turn_id: turn.id,
    status: 'completed',
    response: 'must not commit',
    source_message_id: 'same-assistant-source',
    source_key: 'independent-second-attempt-event',
  }), /UNIQUE constraint failed/);

  const projection = brain.getConversationProjection(sessionId);
  assert.equal(projection.turns.length, 1);
  assert.equal(projection.turns[0].attempts.length, 1);
});

test('repairs a pre-existing canonical suffix without replacing stable item ids', () => {
  const sessionId = brain.createConversationSession({ id: 'suffix-session' }).id;
  const existing = brain.appendConversationTurn({
    session_id: sessionId, prompt: 'second', source_message_id: 'u2',
  });
  brain.appendRunAttempt({
    session_id: sessionId, turn_id: existing.id, status: 'completed', response: 'two', source_message_id: 'a2',
  });

  const result = brain.materializeConversationTranscript(envelope(sessionId));
  assert.equal(result.created, false);
  const projection = brain.getConversationProjection(sessionId);
  assert.deepEqual(projection.turns.map((turn) => turn.source_message_id), ['u1', 'u2']);
  assert.equal(projection.turns[1].id, existing.id);
  assert.equal(projection.turns[1].parent_turn_id, projection.turns[0].id);
});

test('conflicting alias payload aborts the whole materialization transaction', () => {
  brain.materializeConversationTranscript(envelope('conflict-session'));
  const conflict = envelope('conflict-session');
  conflict.turns[0].prompt = 'mutated prompt';
  conflict.turns[0].source_aliases[0].payload_hash = 'different-payload';
  assert.throws(
    () => brain.materializeConversationTranscript(conflict),
    (error) => error?.code === 'canonical_source_identity_conflict',
  );
  assert.deepEqual(
    brain.getConversationProjection('conflict-session').turns.map((turn) => turn.prompt),
    ['first', 'second'],
  );
});

test('delete and restore propagate through aliases for a materialized turn', () => {
  brain.materializeConversationTranscript(envelope('delete-session'));
  const resolved = brain.resolveConversationItemBySourceMessage('delete-session', 'u1');
  const firstDelete = brain.deleteConversationItem({
    session_id: 'delete-session', item_type: resolved.item_type, item_id: resolved.item_id,
  });
  const eventsAfterDelete = brain.listConversationActivity('delete-session').length;
  const replayedDelete = brain.deleteConversationItem({
    session_id: 'delete-session', item_type: resolved.item_type, item_id: resolved.item_id,
  });
  assert.equal(firstDelete.changed, true);
  assert.equal(replayedDelete.changed, false);
  assert.equal(brain.listConversationActivity('delete-session').length, eventsAfterDelete);
  assert.deepEqual(
    new Set(brain.listConversationTombstonedSourceMessageIds('delete-session')),
    new Set(['u1', 'a1', 'activity-a1']),
  );
  const firstRestore = brain.restoreConversationItem({
    session_id: 'delete-session', item_type: resolved.item_type, item_id: resolved.item_id,
  });
  const eventsAfterRestore = brain.listConversationActivity('delete-session').length;
  const replayedRestore = brain.restoreConversationItem({
    session_id: 'delete-session', item_type: resolved.item_type, item_id: resolved.item_id,
  });
  assert.equal(firstRestore.changed, true);
  assert.equal(replayedRestore.changed, false);
  assert.equal(brain.listConversationActivity('delete-session').length, eventsAfterRestore);
  assert.deepEqual(brain.listConversationTombstonedSourceMessageIds('delete-session'), []);
});

test('permanent erase returns every alias required for transcript redaction', () => {
  brain.materializeConversationTranscript(envelope('erase-alias-session'));
  const resolved = brain.resolveConversationItemBySourceMessage('erase-alias-session', 'u1');
  const erased = brain.eraseConversationItem({
    session_id: 'erase-alias-session', item_type: 'turn', item_id: resolved.item_id,
  });
  assert.deepEqual(
    new Set(erased.source_message_ids),
    new Set(['u1', 'a1', 'activity-a1']),
  );
});
