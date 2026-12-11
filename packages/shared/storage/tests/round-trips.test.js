'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { PG_HANDLERS } = require('../pg-backend');

function countingPool(respond) {
  const calls = [];
  const query = async (sql, params = []) => {
    const text = typeof sql === 'string' ? sql : sql.text;
    calls.push({ sql: text, params });
    return respond(text, params, calls.length);
  };
  const client = {
    query,
    release() {},
  };
  return {
    calls,
    pool: {
      query,
      connect: async () => client,
    },
  };
}

test('conversationProjectionPg uses at most four round trips regardless of child count', async () => {
  const turnRows = Array.from({ length: 12 }, (_, index) => ({
    id: `turn-${index}`,
    session_id: 'session-1',
    turn_seq: index + 1,
    source_message_id: `source-turn-${index}`,
    attachments_json: '[]',
  }));
  const attemptRows = turnRows.flatMap((turn, index) => Array.from({ length: 4 }, (_, attempt) => ({
    id: `attempt-${index}-${attempt}`,
    session_id: 'session-1',
    turn_id: turn.id,
    attempt_no: attempt + 1,
    source_message_id: `source-attempt-${index}-${attempt}`,
  })));
  const aliasRows = [
    ...turnRows.map((turn) => ({
      item_type: 'turn',
      item_id: turn.id,
      source_message_id: turn.source_message_id,
      source_ordinal: 0,
    })),
    ...attemptRows.map((attempt) => ({
      item_type: 'attempt',
      item_id: attempt.id,
      source_message_id: attempt.source_message_id,
      source_ordinal: 0,
    })),
  ];
  const { pool, calls } = countingPool(async (sql, params) => {
    if (/FROM memda\.conversation_sessions/.test(sql)) {
      return { rows: [{ id: 'session-1', stream_last_seq: 18 }] };
    }
    if (/FROM memda\.conversation_turns/.test(sql)) return { rows: turnRows };
    if (/FROM memda\.conversation_attempts/.test(sql)) {
      if (/turn_id = \$1/.test(sql)) return { rows: attemptRows.filter((row) => row.turn_id === params[0]) };
      return { rows: attemptRows };
    }
    if (/FROM memda\.conversation_item_sources/.test(sql)) {
      if (/item_id = \$3/.test(sql)) {
        return {
          rows: aliasRows.filter((row) => row.item_type === params[1] && row.item_id === params[2]),
        };
      }
      return { rows: aliasRows };
    }
    if (/FROM memda\.conversation_events/.test(sql)) return { rows: [{ seq: 18 }] };
    return { rows: [] };
  });

  const projection = await PG_HANDLERS.getConversationProjection(pool, ['session-1']);

  assert.equal(projection.turns.length, turnRows.length);
  assert.ok(projection.turns.every((turn) => turn.attempts.length === 4));
  assert.ok(calls.length <= 4, `expected <=4 round trips, got ${calls.length}`);
});

test('updateChain round trips stay constant as node and edge counts grow', async () => {
  const { pool, calls } = countingPool(async () => ({ rows: [], rowCount: 1 }));
  const nodes = Array.from({ length: 60 }, (_, index) => ({
    id: index + 1,
    prompt_id: index + 100,
    node_type: 'prompt',
    position_x: index,
    position_y: index * 2,
    config: { index },
    sort_order: index,
  }));
  const edges = Array.from({ length: 59 }, (_, index) => ({
    id: index + 1,
    from_node_id: index + 1,
    to_node_id: index + 2,
    condition: '',
    label: `edge-${index}`,
  }));

  await PG_HANDLERS.updateChain(pool, [42, {
    name: 'batched',
    description: 'round-trip proof',
    nodes,
    edges,
  }]);

  assert.ok(calls.length <= 4, `expected <=4 round trips, got ${calls.length}`);
});

test('storeEmbedding mutates map and vector state in one atomic statement', async () => {
  const { pool, calls } = countingPool(async () => ({ rows: [], rowCount: 1 }));

  await PG_HANDLERS.storeEmbedding(pool, [
    'memory-1',
    'memory',
    Array.from({ length: 768 }, (_, index) => index + 1),
    { rowid: 7, model: 'fixture-model' },
  ]);

  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /deleted_vectors AS/);
});
