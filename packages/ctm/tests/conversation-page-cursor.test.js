'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const Cursor = require('../lib/conversation-page-cursor');

const TIMELINE = { identity: 'session-a:projection-7', generation: 7 };

function expected(direction, overrides = {}) {
  return {
    sessionId: 'session-a',
    identity: TIMELINE.identity,
    generation: TIMELINE.generation,
    mode: 'turns',
    direction,
    ...overrides,
  };
}

test('conversation page cursors are opaque and bind the exact server range', () => {
  const older = Cursor.encodeConversationPageCursor({
    ...expected('older'), offset: 40, size: 20,
  });
  assert.equal(older.includes('session-a'), false);
  assert.deepEqual(Cursor.decodeConversationPageCursor(older, expected('older')), {
    version: 2,
    sessionId: 'session-a',
    identity: TIMELINE.identity,
    generation: 7,
    mode: 'turns',
    offset: 40,
    size: 20,
    direction: 'older',
  });
});

test('cursor validation classifies each binding mismatch as stale', () => {
  const token = Cursor.encodeConversationPageCursor({
    ...expected('range'), offset: 40, size: 20,
  });
  for (const [field, value] of [
    ['sessionId', 'session-b'],
    ['identity', 'other-projection'],
    ['generation', 8],
    ['mode', 'messages'],
    ['direction', 'older'],
  ]) {
    const result = Cursor.validateConversationPageCursor(token, expected('range', { [field]: value }));
    assert.equal(result.ok, false, field);
    assert.equal(result.error, 'stale_cursor', field);
    assert.equal(result.field, field, field);
  }
});

test('page cursor envelope includes an exact self cursor and adjacent navigation cursors', () => {
  const page = Cursor.addConversationPageCursors({
    messages: Array.from({ length: 20 }, () => ({})),
    turn_count: 20,
    total: 100,
    next_offset: 60,
    has_more: true,
  }, {
    ...expected('range'), offset: 40, limit: 20,
  });
  assert.equal(Cursor.decodeConversationPageCursor(page.rangeCursor, expected('range')).offset, 40);
  assert.equal(Cursor.decodeConversationPageCursor(page.rangeCursor, expected('range')).size, 20);
  assert.equal(Cursor.decodeConversationPageCursor(page.olderCursor, expected('older')).offset, 20);
  assert.equal(Cursor.decodeConversationPageCursor(page.newerCursor, expected('newer')).offset, 60);
  assert.notEqual(page.rangeCursor, page.olderCursor);
  assert.notEqual(page.rangeCursor, page.newerCursor);
});

test('an authoritative empty page has no fabricated replay cursor', () => {
  const page = Cursor.addConversationPageCursors({
    messages: [],
    turn_count: 0,
    total: 0,
    has_more: false,
  }, {
    ...expected('range'), offset: 0, limit: 200,
  });
  assert.equal(page.rangeCursor, null);
  assert.equal(page.olderCursor, null);
  assert.equal(page.newerCursor, null);
});

test('malformed and oversized cursors are rejected', () => {
  assert.equal(Cursor.decodeConversationPageCursor('not-json', expected('older')), null);
  assert.equal(Cursor.decodeConversationPageCursor('x'.repeat(2049), expected('older')), null);
});

test('a range outside the current row count is stale', () => {
  const token = Cursor.encodeConversationPageCursor({
    ...expected('range'), offset: 90, size: 20,
  });
  const result = Cursor.validateConversationPageCursor(token, {
    ...expected('range'), maxOffset: 100,
  });
  assert.deepEqual(result, { ok: false, error: 'stale_cursor', field: 'offset' });
});

test('server cursors replace provider-supplied values on canonical pages', () => {
  const page = Cursor.addConversationPageCursors({
    messages: [{ id: 'm1' }],
    total: 40,
    has_more: true,
    olderCursor: 'provider-older',
    newerCursor: 'provider-newer',
  }, { ...expected('range'), offset: 20, limit: 10 });
  assert.notEqual(page.olderCursor, 'provider-older');
  assert.notEqual(page.newerCursor, 'provider-newer');
  assert.equal(Cursor.decodeConversationPageCursor(page.olderCursor, expected('older')).offset, 19);
});

test('v1 cursors are decode-only during compatibility rollout', () => {
  const legacy = Buffer.from(JSON.stringify({ v: 1, s: 'session-a', o: 20, d: 'older' }))
    .toString('base64url');
  assert.deepEqual(Cursor.decodeConversationPageCursor(legacy, {
    sessionId: 'session-a', direction: 'older', allowLegacy: true,
  }), { version: 1, sessionId: 'session-a', offset: 20, direction: 'older' });
  assert.equal(Cursor.encodeConversationPageCursor({
    ...expected('older'), offset: 20, size: 10,
  }).includes(Buffer.from('"v":1').toString('base64url')), false);
});

test('v3 keyset cursors bind stable timeline, range epoch, mode, direction, and durable edge', () => {
  const token = Cursor.encodeConversationPageCursorV3({
    sessionId: 'session-a',
    timelineId: 'session:session-a:rows-v3',
    rangeEpoch: 12,
    mode: 'turns',
    direction: 'older',
    edge: { orderKey: '0:00020', rowUuid: 'uuid-20' },
    turnContinuation: { partial: true },
  });
  assert.equal(token.includes('session-a'), false);
  assert.deepEqual(Cursor.decodeConversationPageCursorV3(token, {
    sessionId: 'session-a',
    timelineId: 'session:session-a:rows-v3',
    rangeEpoch: 12,
    mode: 'turns',
    direction: 'older',
  }), {
    version: 3,
    sessionId: 'session-a',
    timelineId: 'session:session-a:rows-v3',
    rangeEpoch: 12,
    mode: 'turns',
    direction: 'older',
    edge: { orderKey: '0:00020', rowUuid: 'uuid-20' },
    turnContinuation: { partial: true },
  });
});

test('v3 keyset cursor rejects stale range epoch and malformed durable edges', () => {
  const base = {
    sessionId: 'session-a', timelineId: 'session:session-a:rows-v3', rangeEpoch: 12,
    mode: 'messages', direction: 'newer',
  };
  const token = Cursor.encodeConversationPageCursorV3({
    ...base, edge: { orderKey: '0:00020', rowUuid: 'uuid-20' },
  });
  assert.deepEqual(Cursor.validateConversationPageCursorV3(token, { ...base, rangeEpoch: 13 }), {
    ok: false, error: 'stale_cursor', field: 'rangeEpoch',
  });
  assert.equal(Cursor.encodeConversationPageCursorV3({
    ...base, edge: { orderKey: '', rowUuid: 'uuid-20' },
  }), null);
});
