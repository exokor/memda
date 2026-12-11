'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  chooseAuthoritativeMemdaHistory,
  selectFreshMemdaSessionConversationCache,
  MEMDA_SESSION_CACHE_PARSER_VERSION,
  memdaConversationCacheFreshness,
  memdaConversationCacheIdsForSource,
} = require('../lib/memda-session-cache');

test('Memda session cache parser version includes incremental provisional-final supersession', () => {
  assert.equal(MEMDA_SESSION_CACHE_PARSER_VERSION, 12);
});

test('memdaConversationCacheIdsForSource prefers active Memda transcript before CTM fallback', () => {
  const ids = memdaConversationCacheIdsForSource({
    ctmSessionId: 'ctm-1',
    conversationSessionId: 'ctm-1',
    agentSessionId: 'memda-ctm-1',
    chatSessionId: 'memda-ctm-1',
  });

  assert.deepEqual(ids, ['memda-ctm-1', 'ctm-1']);
});

test('memdaConversationCacheFreshness rejects a CTM cache from an older Memda JSONL', () => {
  const freshness = memdaConversationCacheFreshness(
    {
      ctm_session_id: 'ctm-1',
      file_size: 2500,
      import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION,
      messages: '[]',
    },
    { ctmSessionId: 'ctm-1', jsonlPath: '/tmp/memda-ctm-1.jsonl' },
    { size: 4300, mtime: new Date('2026-05-31T15:13:30.815Z') }
  );

  assert.equal(freshness.fresh, false);
  assert.equal(freshness.reason, 'active-jsonl-size-mismatch');
  assert.equal(freshness.cachedSize, 2500);
  assert.equal(freshness.expectedSize, 4300);
});

test('selectFreshMemdaSessionConversationCache skips stale CTM cache when active Memda file grew', () => {
  const conversations = new Map([
    ['ctm-1', {
      ctm_session_id: 'ctm-1',
      file_size: 2500,
      import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION,
      messages: JSON.stringify([{ role: 'user', content: 'old prompt' }]),
    }],
  ]);

  const selected = selectFreshMemdaSessionConversationCache({
    source: {
      ctmSessionId: 'ctm-1',
      conversationSessionId: 'ctm-1',
      agentSessionId: 'memda-ctm-1',
      chatSessionId: 'memda-ctm-1',
      jsonlPath: '/tmp/memda-ctm-1.jsonl',
    },
    fileStat: { size: 4300, mtime: new Date('2026-05-31T15:13:30.815Z') },
    getConversation: (id) => conversations.get(id),
    parseMessages: (conv) => JSON.parse(conv.messages),
  });

  assert.equal(selected.messages, null);
  assert.equal(selected.stale.length, 1);
  assert.equal(selected.stale[0].id, 'ctm-1');
  assert.equal(selected.stale[0].reason, 'active-jsonl-size-mismatch');
});

test('selectFreshMemdaSessionConversationCache skips same-size Memda cache from old parser', () => {
  const conversations = new Map([
    ['memda-ctm-1', {
      ctm_session_id: 'memda-ctm-1',
      file_size: 4300,
      import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION - 1,
      messages: JSON.stringify([{ role: 'user', content: 'old parser prompt' }]),
    }],
  ]);

  const selected = selectFreshMemdaSessionConversationCache({
    source: {
      ctmSessionId: 'ctm-1',
      conversationSessionId: 'ctm-1',
      agentSessionId: 'memda-ctm-1',
      chatSessionId: 'memda-ctm-1',
      jsonlPath: '/tmp/memda-ctm-1.jsonl',
    },
    fileStat: { size: 4300, mtime: new Date('2026-05-31T15:13:30.815Z') },
    getConversation: (id) => conversations.get(id),
    parseMessages: (conv) => JSON.parse(conv.messages),
  });

  assert.equal(selected.messages, null);
  assert.equal(selected.stale.length, 1);
  assert.equal(selected.stale[0].id, 'memda-ctm-1');
  assert.equal(selected.stale[0].reason, 'parser-version-stale');
});

test('selectFreshMemdaSessionConversationCache rejects malformed system-message cache', () => {
  const conversations = new Map([
    ['memda-ctm-1', {
      ctm_session_id: 'memda-ctm-1',
      file_size: 4300,
      import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION,
      messages: JSON.stringify([
        { role: 'system', content: 'Memda runtime: Tool failed: run_shell' },
        { role: 'user', content: 'old prompt' },
      ]),
    }],
    ['ctm-1', {
      ctm_session_id: 'ctm-1',
      file_size: 4300,
      import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION,
      messages: JSON.stringify([
        { role: 'user', content: 'fresh prompt', timestamp: '2026-07-03T06:50:56.147Z' },
        { role: 'assistant', content: 'fresh failure', timestamp: '2026-07-03T06:52:09.995Z' },
      ]),
    }],
  ]);

  const selected = selectFreshMemdaSessionConversationCache({
    source: {
      ctmSessionId: 'ctm-1',
      conversationSessionId: 'ctm-1',
      agentSessionId: 'memda-ctm-1',
      chatSessionId: 'memda-ctm-1',
      jsonlPath: '/tmp/memda-ctm-1.jsonl',
    },
    fileStat: { size: 4300, mtime: new Date('2026-07-03T06:52:09.995Z') },
    getConversation: (id) => conversations.get(id),
    parseMessages: (conv) => JSON.parse(conv.messages),
  });

  assert.deepEqual(selected.messages.map((m) => m.content), ['fresh prompt', 'fresh failure']);
  assert.equal(selected.sourceId, 'ctm-1');
  assert.equal(selected.stale[0].id, 'memda-ctm-1');
  assert.equal(selected.stale[0].reason, 'invalid-cache-roles');
});

test('chooseAuthoritativeMemdaHistory does not hide a newer direct user prompt behind longer stale cache', () => {
  const cached = [
    { role: 'user', content: 'old prompt', timestamp: '2026-06-30T21:46:40.992Z' },
    { role: 'assistant', content: 'old answer', timestamp: '2026-06-30T21:55:13.180Z' },
    { role: 'system', content: 'stale runtime noise', timestamp: 0 },
  ];
  const direct = [
    { role: 'user', content: 'the draft is ready, take a look and refresh the page', timestamp: '2026-07-03T06:50:56.147Z' },
    { role: 'assistant', content: 'Provider failed', timestamp: '2026-07-03T06:52:09.995Z' },
  ];

  const selected = chooseAuthoritativeMemdaHistory(direct, cached);

  assert.equal(selected.history, direct);
  assert.equal(selected.persist, true);
  assert.equal(selected.regressed, false);
});

test('chooseAuthoritativeMemdaHistory still protects against shorter partial reads of same turn', () => {
  const cached = [
    { role: 'user', content: 'continue', timestamp: '2026-07-03T06:50:56.147Z' },
    { role: 'assistant', content: 'done', timestamp: '2026-07-03T06:52:09.995Z' },
  ];
  const direct = [
    { role: 'user', content: 'continue', timestamp: '2026-07-03T06:50:56.147Z' },
  ];

  const selected = chooseAuthoritativeMemdaHistory(direct, cached);

  assert.equal(selected.history, cached);
  assert.equal(selected.persist, false);
  assert.equal(selected.regressed, true);
});
