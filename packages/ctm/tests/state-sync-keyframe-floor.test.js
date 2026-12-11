'use strict';

// Unit coverage for the pure 250ms trailing-floor decision
// that replaced lib/state-sync/keyframe-req-throttle.js's 15s/2s coalescing-with-NACK admission.
// Every keyframe-req is eventually relayed exactly once; none is ever dropped or NACKed -- these
// tests cover the pure decision only (`decideKeyframeFloor`); server.js's `_requestKeyframeGrant`
// wraps this with the actual trailing-timer relay, covered separately in
// tests/state-sync-keyframe-req-relay.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { KEYFRAME_FLOOR_MS, decideKeyframeFloor } = require('../lib/state-sync/keyframe-floor');

test('decideKeyframeFloor: first request for a session always sends', () => {
  const map = new Map();
  const result = decideKeyframeFloor(map, 'sess-1', 1000);
  assert.deepEqual(result, { action: 'send' });
  assert.equal(map.get('sess-1').lastSentAt, 1000);
});

test('decideKeyframeFloor: a second request inside the floor defers with the remaining time', () => {
  const map = new Map();
  decideKeyframeFloor(map, 'sess-1', 1000);
  const result = decideKeyframeFloor(map, 'sess-1', 1050);
  assert.equal(result.action, 'defer');
  assert.equal(result.dueInMs, KEYFRAME_FLOOR_MS - 50);
});

test('decideKeyframeFloor: a request exactly at the floor boundary sends', () => {
  const map = new Map();
  decideKeyframeFloor(map, 'sess-1', 1000);
  const result = decideKeyframeFloor(map, 'sess-1', 1000 + KEYFRAME_FLOOR_MS);
  assert.deepEqual(result, { action: 'send' });
});

test('decideKeyframeFloor: after the floor elapses, the next request sends again', () => {
  const map = new Map();
  decideKeyframeFloor(map, 'sess-1', 1000);
  decideKeyframeFloor(map, 'sess-1', 1050); // deferred
  const result = decideKeyframeFloor(map, 'sess-1', 1000 + KEYFRAME_FLOOR_MS + 1);
  assert.deepEqual(result, { action: 'send' });
});

test('decideKeyframeFloor: sessions are independent', () => {
  const map = new Map();
  decideKeyframeFloor(map, 'sess-1', 1000);
  const result = decideKeyframeFloor(map, 'sess-2', 1010);
  assert.deepEqual(result, { action: 'send' });
});

test('decideKeyframeFloor: a missing sessionId always sends (no map mutation)', () => {
  const map = new Map();
  const result = decideKeyframeFloor(map, '', 1000);
  assert.deepEqual(result, { action: 'send' });
  assert.equal(map.size, 0);
});

test('decideKeyframeFloor: throws on a non-Map ledger (caller-owned invariant)', () => {
  assert.throws(() => decideKeyframeFloor({}, 'sess-1', 1000), TypeError);
});
