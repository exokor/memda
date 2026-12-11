'use strict';
// Debounce the serve-driven conversation-import
// re-queue. server.js is a monolithic entry point with no module.exports (confirmed: `grep -c
// module.exports server.js` is 0), so per this repo's established convention (see
// tests/coop-scheduler-wiring.test.js, which re-implements the coop-scheduler CONTRACT rather than
// requiring server.js), this test mirrors the exact pure helpers added in server.js next to
// _queueConversationCatchUpIfNeeded (~line 25107):
//   _catchupRequeueDebounceKey(sessionId, targetedSourceIds)
//   _shouldDebounceCatchupRequeue(map, key, nowMs, minIntervalMs)
//   _markCatchupRequeued(map, key, nowMs, maxEntries)
// These are already pure (explicit map + injected clock, no closures over process.env or
// module state) so the copy below is verbatim, not a re-derivation — a divergence here would be
// caught by hand-diffing against server.js on review.
const { test } = require('node:test');
const assert = require('node:assert');

const CTM_CATCHUP_REQUEUE_DEBOUNCE_MAX_ENTRIES = 2000;

function _catchupRequeueDebounceKey(sessionId, targetedSourceIds) {
  const sid = String(sessionId || '').trim();
  if (sid) return sid;
  if (Array.isArray(targetedSourceIds) && targetedSourceIds.length > 0) {
    return targetedSourceIds.map((id) => String(id || '').trim()).filter(Boolean).sort().join(',');
  }
  return '';
}

function _shouldDebounceCatchupRequeue(map, key, nowMs, minIntervalMs) {
  if (!key) return false;
  const last = map.get(key);
  return typeof last === 'number' && (nowMs - last) < minIntervalMs;
}

function _markCatchupRequeued(map, key, nowMs, maxEntries = CTM_CATCHUP_REQUEUE_DEBOUNCE_MAX_ENTRIES) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, nowMs);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

// Simulates the exact call sequence _queueConversationCatchUpIfNeeded uses: check-then-mark,
// gated by the debounce window. Returns whether this attempt actually queued.
function attemptRequeue(map, key, nowMs, minIntervalMs) {
  if (_shouldDebounceCatchupRequeue(map, key, nowMs, minIntervalMs)) return false;
  _markCatchupRequeued(map, key, nowMs, CTM_CATCHUP_REQUEUE_DEBOUNCE_MAX_ENTRIES);
  return true;
}

test('a never-fresh source re-queues at most once per interval (injected clock)', () => {
  const map = new Map();
  const minIntervalMs = 30000;
  const key = 'claude:c0de000b-giant-session';
  let queuedCount = 0;
  let now = 0;
  // 10 attempts spaced 3s apart spans only 27s — inside a single 30s interval — mirroring a
  // never-fresh source being re-served (and re-queued) on every conversation/review poll.
  for (let i = 0; i < 10; i++) {
    if (attemptRequeue(map, key, now, minIntervalMs)) queuedCount += 1;
    now += 3000;
  }
  assert.strictEqual(queuedCount, 1, 'only the first attempt within the interval actually queues');

  // Once the interval elapses, exactly one more re-queue is allowed.
  now += minIntervalMs + 1;
  assert.strictEqual(attemptRequeue(map, key, now, minIntervalMs), true, 'queues again after the interval elapses');
  assert.strictEqual(attemptRequeue(map, key, now + 1, minIntervalMs), false, 'immediately debounced again');
});

test('different sources are debounced independently', () => {
  const map = new Map();
  const minIntervalMs = 30000;
  assert.strictEqual(attemptRequeue(map, 'claude:aaa', 0, minIntervalMs), true);
  assert.strictEqual(attemptRequeue(map, 'claude:bbb', 0, minIntervalMs), true, 'a different source is not debounced by the first');
  assert.strictEqual(attemptRequeue(map, 'claude:aaa', 100, minIntervalMs), false, 'same source still debounced');
});

test('debounce key prefers sessionId, falls back to sorted joined sourceIds, then empty', () => {
  assert.strictEqual(_catchupRequeueDebounceKey('sess-1', ['src-b', 'src-a']), 'sess-1');
  assert.strictEqual(_catchupRequeueDebounceKey('', ['src-b', 'src-a']), 'src-a,src-b', 'sorted so ordering is deterministic');
  assert.strictEqual(_catchupRequeueDebounceKey('', []), '');
  assert.strictEqual(_catchupRequeueDebounceKey(null, null), '');
  // An empty key never debounces (never blocks a legitimate re-queue attempt that lacks any id).
  assert.strictEqual(_shouldDebounceCatchupRequeue(new Map(), '', 0, 30000), false);
});

test('the debounce map is bounded — evicts the oldest-queued key once over the cap', () => {
  const map = new Map();
  const maxEntries = 3;
  _markCatchupRequeued(map, 'a', 0, maxEntries);
  _markCatchupRequeued(map, 'b', 1, maxEntries);
  _markCatchupRequeued(map, 'c', 2, maxEntries);
  assert.strictEqual(map.size, 3);
  _markCatchupRequeued(map, 'd', 3, maxEntries); // over the cap → evict the oldest ('a')
  assert.strictEqual(map.size, 3);
  assert.deepStrictEqual([...map.keys()], ['b', 'c', 'd']);

  // Re-marking an EXISTING key moves it to the MRU end instead of growing the map or evicting it.
  _markCatchupRequeued(map, 'b', 10, maxEntries);
  assert.strictEqual(map.size, 3);
  assert.deepStrictEqual([...map.keys()], ['c', 'd', 'b']);
});

test('never grows past the cap under sustained distinct-source churn', () => {
  const map = new Map();
  const maxEntries = 50;
  for (let i = 0; i < 5000; i++) {
    _markCatchupRequeued(map, `source-${i}`, i, maxEntries);
    assert.ok(map.size <= maxEntries, `map size ${map.size} exceeded cap ${maxEntries} at i=${i}`);
  }
  assert.strictEqual(map.size, maxEntries);
});
