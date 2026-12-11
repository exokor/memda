'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  auditConversationSource,
  deleteConversationItemWithMaterialization,
  materializeConversationSource,
} = require('../lib/memda-conversation-delete');
const { withTranscriptMutation } = require('../lib/memda-transcript-mutation');

function history() {
  return [
    { role: 'user', uuid: 'u1', displayParentUuid: '', content: 'old prompt' },
    { role: 'assistant', uuid: 'a1', displayParentUuid: 'u1', content: 'old answer' },
    { role: 'user', uuid: 'u2', displayParentUuid: 'a1', content: 'selected prompt' },
    { role: 'assistant', uuid: 'a2', displayParentUuid: 'u2', content: 'selected answer' },
  ];
}

test('raw-only delete materializes the full transcript before deleting by source identity', async () => {
  const calls = [];
  const source = { type: 'memda', jsonlPath: '/tmp/raw.jsonl', title: 'Raw' };
  const result = await deleteConversationItemWithMaterialization({
    source,
    conversationSessionId: 'memda-raw',
    body: { item_type: 'turn', source_message_id: 'u2' },
    loadHistory: async () => history(),
    statTranscript: async () => ({ size: 10, mtimeMs: 5 }),
    requestJson: async (requestPath, options) => {
      calls.push([requestPath, options.body]);
      if (options.method === 'GET') return { status: 200, json: { data: null } };
      if (requestPath.endsWith('/materialize')) {
        return { status: 200, json: { data: { coverage: { status: 'complete' } } } };
      }
      return { status: 200, json: { data: { id: 't2', deleted: true } } };
    },
  });

  assert.equal(result.status, 200);
  assert.equal(calls.length, 3);
  assert.match(calls[0][0], /\/materialization$/);
  assert.match(calls[1][0], /\/materialize$/);
  assert.equal(calls[1][1].materializer, 'ctm');
  assert.equal(calls[1][1].turns.length, 2);
  assert.equal(calls[1][1].source.row_count, 4);
  assert.match(calls[2][0], /\/items\/delete$/);
  assert.deepEqual(calls[2][1], { item_type: 'turn', source_message_id: 'u2' });
});

test('source alias delete skips a materialization replay when exact coverage already exists', async () => {
  const calls = [];
  const source = { type: 'memda', jsonlPath: '/tmp/covered.jsonl' };
  let exactCoverage;
  const result = await deleteConversationItemWithMaterialization({
    source,
    conversationSessionId: 'memda-covered',
    body: { item_type: 'turn', source_message_id: 'u2' },
    loadHistory: async () => history(),
    statTranscript: async () => ({ size: 10, mtimeMs: 5 }),
    requestJson: async (requestPath, options) => {
      calls.push([requestPath, options.body]);
      if (requestPath.endsWith('/materialization')) {
        if (!exactCoverage) {
          const envelope = require('../lib/memda-conversation-materializer')
            .buildConversationMaterialization(history(), { sessionId: 'memda-covered' });
          exactCoverage = {
            status: 'complete',
            source_identity_digest: envelope.source.identity_digest,
            source_row_count: envelope.source.row_count,
            source_prompt_count: envelope.source.prompt_count,
            source_projection_epoch: envelope.source.projection_epoch,
          };
        }
        return { status: 200, json: { data: exactCoverage } };
      }
      if (requestPath.endsWith('/materialize')) assert.fail('exact coverage must not replay enrollment');
      return { status: 200, json: { data: { id: 't2', deleted: true } } };
    },
  });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 2);
  assert.match(calls[0][0], /\/materialization$/);
  assert.match(calls[1][0], /\/items\/delete$/);
});

test('canonical delete bypasses transcript enrollment but keeps CTM routing', async () => {
  const calls = [];
  const result = await deleteConversationItemWithMaterialization({
    source: { type: 'memda', jsonlPath: '/tmp/raw.jsonl' },
    conversationSessionId: 'memda-canonical',
    body: { item_type: 'turn', item_id: 't1' },
    loadHistory: async () => assert.fail('canonical delete must not reload history'),
    requestJson: async (requestPath, options) => {
      calls.push([requestPath, options.body]);
      return { status: 200, json: { data: { deleted: true } } };
    },
  });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /\/items\/delete$/);
});

test('send and delete cannot mutate one transcript concurrently', async () => {
  const source = { type: 'memda', jsonlPath: '/tmp/raw.jsonl' };
  await withTranscriptMutation(source, 'send', async () => {
    await assert.rejects(deleteConversationItemWithMaterialization({
      source,
      conversationSessionId: 'memda-busy',
      body: { item_type: 'turn', source_message_id: 'u1' },
      loadHistory: async () => history(),
      requestJson: async () => assert.fail('busy source must not mutate Memda'),
    }), (error) => error?.code === 'source_session_busy' && error?.status === 409);
  });
});

test('source snapshot drift retries once and refuses an unstable transcript', async () => {
  let loads = 0;
  let stats = 0;
  await assert.rejects(deleteConversationItemWithMaterialization({
    source: { type: 'memda', jsonlPath: '/tmp/drifting.jsonl' },
    conversationSessionId: 'memda-drift',
    body: { item_type: 'turn', source_message_id: 'u1' },
    loadHistory: async () => (loads += 1, history()),
    statTranscript: async () => ({ size: ++stats, mtimeMs: stats }),
    requestJson: async () => assert.fail('unstable history must not be materialized'),
  }), (error) => error?.code === 'source_transcript_changed');
  assert.equal(loads, 2);
});

test('shadow audit compares a complete stable envelope without writing canonical rows', async () => {
  const calls = [];
  const result = await auditConversationSource({
    source: { type: 'memda', jsonlPath: '/tmp/audit.jsonl' },
    conversationSessionId: 'memda-audit',
    loadHistory: async () => history(),
    statTranscript: async () => ({ size: 10, mtimeMs: 5 }),
    requestJson: async (requestPath, options) => {
      calls.push([requestPath, options]);
      return { status: 200, json: { data: null } };
    },
  });
  assert.equal(result.status, 'missing');
  assert.equal(result.envelope.source.row_count, 4);
  assert.deepEqual(calls, [[
    '/api/memda/conversations/memda-audit/materialization', { method: 'GET' },
  ]]);
});

test('prewarming skips an already exact coverage record and writes a missing one', async () => {
  const writes = [];
  const source = { type: 'memda', jsonlPath: '/tmp/prewarm.jsonl' };
  const args = {
    source,
    conversationSessionId: 'memda-prewarm',
    loadHistory: async () => history(),
    statTranscript: async () => ({ size: 10, mtimeMs: 5 }),
  };
  let envelope;
  await materializeConversationSource({
    ...args,
    checkCoverage: false,
    requestJson: async (_path, options) => {
      envelope = options.body;
      return { status: 200, json: { data: { coverage: { status: 'complete' } } } };
    },
  });
  const exactCoverage = {
    status: 'complete',
    source_identity_digest: envelope.source.identity_digest,
    source_row_count: envelope.source.row_count,
    source_prompt_count: envelope.source.prompt_count,
    source_projection_epoch: envelope.source.projection_epoch,
  };
  const replay = await materializeConversationSource({
    ...args,
    requestJson: async (requestPath, options) => {
      if (options.method === 'GET') return { status: 200, json: { data: exactCoverage } };
      writes.push(requestPath);
      throw new Error('exact coverage must not be rewritten');
    },
  });
  assert.equal(replay.replayed, true);
  assert.deepEqual(writes, []);
});
