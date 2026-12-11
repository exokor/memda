'use strict';

// Phase 2: the client uses the server-stamped stable `id` as an ADDITIONAL,
// authoritative dedup key alongside the existing role+timestamp+text fingerprint.
// This catches duplicate turns the fingerprint misses (the row-store copy and the
// stream copy of one turn can carry different timestamps), while id-less live
// events keep their exact prior behavior (no regression, auto-gated by the server
// flag — no id stamped ⇒ fingerprint-only as before).

const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');

const SV = require('../public/js/stream-view');

beforeEach(() => {
  SV._streamState._messageFingerprintSeen.clear();
  SV._streamState._parentUuidSeen.clear();
});

test('_messagesToEvents carries the server stable id onto the event', () => {
  const events = SV._messagesToEvents([
    { role: 'user', text: 'hello', timestamp: '2026-06-19T10:00:00.000Z', id: 'w:user:abc' },
  ]);
  assert.equal(events[0].id, 'w:user:abc');
});

test('_messagesToEvents carries a safe overflow fetch pointer without source paths', () => {
  const events = SV._messagesToEvents([{
    role: 'assistant', text: 'bounded preview', timestamp: 123, historyIndex: 42,
    contentOverflow: { originalBytes: 5 * 1024 * 1024 },
  }], 'ctm-session-a');
  assert.deepEqual(events[0].data.contentOverflow, {
    sessionId: 'ctm-session-a',
    messageIndex: 42,
    originalBytes: 5 * 1024 * 1024,
  });
  assert.equal(JSON.stringify(events[0]).includes('source_path'), false);
  assert.equal(JSON.stringify(events[0]).includes('jsonl_path'), false);
});

test('_messagesToEvents preserves tool_result fallback history with source identity', () => {
  const events = SV._messagesToEvents([{
    role: 'tool', type: 'tool_result', text: 'Tests passed', id: 'row-tool-1',
    toolUseId: 'call-1', name: 'Shell', status: 'completed', timestamp: 123,
  }]);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    id: 'row-tool-1', messageId: 'row-tool-1', type: 'tool_result', timestamp: 123,
    ids: { messageId: 'row-tool-1', toolCallId: 'call-1' },
    data: {
      text: 'Tests passed', model: '', parentUuid: undefined,
      ids: { messageId: 'row-tool-1', toolCallId: 'call-1' },
      name: 'Shell', toolName: 'Shell', toolCallId: 'call-1', status: 'completed',
    },
  });
});

test('a duplicate turn with the same server id dedups even when timestamps differ', () => {
  const sid = 'sess-1';
  const primed = { id: 'u:assistant:U1', type: 'assistant', data: { text: 'partial' }, timestamp: '2026-06-19T10:00:00.000Z' };
  SV._markConversationEventSeen(sid, primed);
  // The same provider row re-delivered with grown text + advanced timestamp.
  const again = { id: 'u:assistant:U1', type: 'assistant', data: { text: 'partial ... now the full answer' }, timestamp: '2026-06-19T10:00:09.000Z' };
  assert.equal(SV._conversationEventAlreadySeen(sid, again), true);
});

test('id-less events still dedup by the role+timestamp+text fingerprint (no regression)', () => {
  const sid = 'sess-2';
  const ts = Date.parse('2026-06-19T10:00:00.000Z');
  SV._markConversationEventSeen(sid, { type: 'user', data: { text: 'same turn' }, timestamp: ts });
  assert.equal(
    SV._conversationEventAlreadySeen(sid, { type: 'user', data: { text: 'same turn' }, timestamp: ts }),
    true
  );
});

test('different turns (different ids, different text) are NOT deduped', () => {
  const sid = 'sess-3';
  SV._markConversationEventSeen(sid, { id: 'u:assistant:A', type: 'assistant', data: { text: 'answer A' }, timestamp: '2026-06-19T10:00:00.000Z' });
  const other = { id: 'u:assistant:B', type: 'assistant', data: { text: 'answer B' }, timestamp: '2026-06-19T10:05:00.000Z' };
  assert.equal(SV._conversationEventAlreadySeen(sid, other), false);
});

// --- Option B: replace-by-id row tagging + lookup ---

test('_assignConversationRowId tags a node with the server stable id', () => {
  const el = { dataset: {}, classList: { contains: () => false } };
  SV._assignConversationRowId(el, { id: 'p:assistant:PU1' });
  assert.equal(el.dataset.messageId, 'p:assistant:PU1');
  // idempotent: does not overwrite an existing tag
  SV._assignConversationRowId(el, { id: 'other' });
  assert.equal(el.dataset.messageId, 'p:assistant:PU1');
  // no id → no tag
  const bare = { dataset: {}, classList: { contains: () => false } };
  SV._assignConversationRowId(bare, { type: 'assistant', data: { text: 'x' } });
  assert.equal('messageId' in bare.dataset, false);
});

test('_conversationRowByMessageId finds the tagged row by id (and nothing for an unknown id)', () => {
  const savedCSS = globalThis.CSS;
  globalThis.CSS = { escape: (s) => String(s) };
  try {
    const row = { dataset: { messageId: 'p:assistant:PU1' } };
    const container = { querySelector: (sel) => (sel === '[data-message-id="p:assistant:PU1"]' ? row : null) };
    assert.equal(SV._conversationRowByMessageId(container, { id: 'p:assistant:PU1' }), row);
    assert.equal(SV._conversationRowByMessageId(container, { id: 'nope' }), null);
    assert.equal(SV._conversationRowByMessageId(container, { type: 'assistant' }), null, 'no id → no lookup');
  } finally {
    if (savedCSS === undefined) delete globalThis.CSS; else globalThis.CSS = savedCSS;
  }
});

test('a server id can never collide with a fingerprint of the same shape', () => {
  // The fingerprint is roletstext; the id key is prefixed so a crafted
  // text cannot impersonate an id.
  const sid = 'sess-4';
  SV._markConversationEventSeen(sid, { id: 'u:user:X', type: 'user', data: { text: 'x' }, timestamp: '2026-06-19T10:00:00.000Z' });
  const impostor = { type: 'user', data: { text: 'u:user:X' }, timestamp: 0 };
  assert.equal(SV._conversationEventAlreadySeen(sid, impostor), false);
});
