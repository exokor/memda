'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { messageStableId, assignStableIds } = require('../lib/message-identity');

// --- messageStableId: derive ONE canonical, deterministic id per message ---

test('Claude assistant id is stable (parentUuid) across growing text / advancing timestamp', () => {
  const a = { role: 'assistant', uuid: 'U-1', parentUuid: 'P-1', text: 'Working on it', timestamp: '2026-06-19T10:00:00.000Z' };
  const b = { role: 'assistant', uuid: 'U-1', parentUuid: 'P-1', text: 'Working on it — done, full answer.', timestamp: '2026-06-19T10:00:09.000Z' };
  // Same provider turn → same id even as the streaming text grows. This is what
  // lets the client REPLACE instead of append.
  assert.equal(messageStableId(a), messageStableId(b));
  assert.ok(messageStableId(a).length > 0);
});

test('id is parentUuid-FIRST (not uuid) so a live event matches its durable row', () => {
  // The durable row carries parentUuid (the row store does not persist the message
  // own uuid) and the live stream event carries data.parentUuid — never a uuid.
  // Preferring parentUuid is what makes the two copies hash to the same id.
  const withBoth = { role: 'assistant', uuid: 'U-9', parentUuid: 'PU-9', text: 'x' };
  assert.equal(messageStableId(withBoth), 'p:assistant:PU-9');
});

test('id is event-shape-aware: a live stream event matches its durable message copy', () => {
  // Durable copy (message shape: top-level parentUuid + text).
  const durable = { role: 'assistant', parentUuid: 'PU-7', text: 'partial', timestamp: '2026-06-19T10:00:00.000Z' };
  // Live stream-event shape: role + nested data.parentUuid + data.text, grown text + advanced ts.
  const live = { role: 'assistant', type: 'assistant', data: { parentUuid: 'PU-7', text: 'partial ... the full answer' }, timestamp: 1750329609000 };
  assert.equal(messageStableId(live), messageStableId(durable), 'live event and durable row share one id');
});

test('Claude row with only parentUuid keys off parentUuid + role', () => {
  const id = messageStableId({ role: 'assistant', parentUuid: 'P-9', text: 'hi', timestamp: '2026-06-19T10:00:00.000Z' });
  // A user row sharing the same parentUuid must NOT collide with the assistant row.
  const userId = messageStableId({ role: 'user', parentUuid: 'P-9', text: 'hi', timestamp: '2026-06-19T10:00:00.000Z' });
  assert.notEqual(id, userId);
  assert.ok(id.includes('P-9') || id.length > 0);
});

test('a tool_call and tool_result sharing a callId get DISTINCT ids (kind differentiates)', () => {
  const call = { role: 'system', text: '[Tool: Bash]', timestamp: '2026-06-19T10:00:05.000Z', metadata: { v: 1, kind: 'tool_call', callId: 'toolu_1' } };
  const result = { role: 'system', text: '[Tool result: Bash]\nok', timestamp: '2026-06-19T10:00:09.000Z', metadata: { v: 1, kind: 'tool_result', callId: 'toolu_1' } };
  assert.notEqual(messageStableId(call), messageStableId(result));
});

test('Codex/Memda row with no uuid/parentUuid keys deterministically off role+timestamp+text', () => {
  const m = { role: 'user', text: 'run the tests please', timestamp: '2026-06-19T10:00:00.000Z' };
  const again = { role: 'user', text: 'run the tests please', timestamp: '2026-06-19T10:00:00.000Z' };
  assert.equal(messageStableId(m), messageStableId(again), 'same content → same id (deterministic)');
  const later = { role: 'user', text: 'run the tests please', timestamp: '2026-06-19T11:00:00.000Z' };
  assert.notEqual(messageStableId(m), messageStableId(later), 'different timestamp → different id');
});

test('image-token-divergent copies of one turn collapse to the same id', () => {
  // Mirrors the conversation-tail-merge hazard: the row-store copy carries a richer
  // "[Image #6] ... [Image #1]" label while the stream-ring copy keeps the raw prompt.
  // After server merge they are one turn; their id must match so the client never
  // renders the duplicate.
  const TS = '2026-06-13T21:52:40.384Z';
  const rich = { role: 'user', text: "why doesn't X work? [Image #6] discuss [Image #1]", timestamp: TS };
  const raw = { role: 'user', text: "why doesn't X work? [Image #6] discuss", timestamp: TS };
  assert.equal(messageStableId(rich), messageStableId(raw));
});

test('messageStableId returns empty string for a message with no role or no text', () => {
  assert.equal(messageStableId({ role: '', text: 'x' }), '');
  assert.equal(messageStableId({ role: 'user', text: '' }), '');
});

// --- assignStableIds: stamp `id` on a list, disambiguating collisions ---

test('assignStableIds stamps a unique id on every message', () => {
  const out = assignStableIds([
    { role: 'user', text: 'a', timestamp: '2026-06-19T10:00:00.000Z' },
    { role: 'assistant', text: 'b', timestamp: '2026-06-19T10:00:01.000Z', uuid: 'U2' },
  ]);
  assert.ok(out.every(m => typeof m.id === 'string' && m.id.length > 0));
  assert.equal(new Set(out.map(m => m.id)).size, out.length, 'ids are unique');
});

test('assignStableIds disambiguates two messages that derive the same base id, stable by order', () => {
  // Two structured reasoning rows with the same kind, timestamp and text and no callId
  // derive the same base id; they must still get distinct, order-stable ids.
  const rows = [
    { role: 'system', text: '[Reasoning]\nthink', timestamp: '2026-06-19T10:00:00.000Z', metadata: { v: 1, kind: 'reasoning' } },
    { role: 'system', text: '[Reasoning]\nthink', timestamp: '2026-06-19T10:00:00.000Z', metadata: { v: 1, kind: 'reasoning' } },
  ];
  const out = assignStableIds(rows);
  assert.notEqual(out[0].id, out[1].id);
  // Re-running yields the same assignment (idempotent / deterministic).
  const again = assignStableIds(rows);
  assert.deepEqual(again.map(m => m.id), out.map(m => m.id));
});

test('assignStableIds is idempotent when re-applied to its own output', () => {
  const rows = [
    { role: 'user', text: 'hello there', timestamp: '2026-06-19T10:00:00.000Z' },
    { role: 'assistant', text: 'hi', timestamp: '2026-06-19T10:00:01.000Z', parentUuid: 'P1' },
  ];
  const once = assignStableIds(rows);
  const twice = assignStableIds(once);
  assert.deepEqual(twice.map(m => m.id), once.map(m => m.id));
});

test('assignStableIds does not mutate the input messages', () => {
  const rows = [{ role: 'user', text: 'x', timestamp: '2026-06-19T10:00:00.000Z' }];
  assignStableIds(rows);
  assert.equal('id' in rows[0], false, 'input left untouched (returns new objects)');
});
