'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createTtlMemo } = require('../lib/ttl-memo');

// A controllable clock so TTL behavior is deterministic.
function fakeClock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('get(): computes once on miss, serves cached value within TTL', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 750, now: clk.now });
  let calls = 0;
  const compute = () => { calls++; return 'u5:3'; };

  assert.equal(memo.get('s1', compute), 'u5:3');
  assert.equal(memo.get('s1', compute), 'u5:3');
  clk.advance(749);
  assert.equal(memo.get('s1', compute), 'u5:3');
  assert.equal(calls, 1, 'compute runs only once within the TTL window');
});

test('get(): recomputes after the TTL expires', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 750, now: clk.now });
  let calls = 0;
  const compute = () => { calls++; return `v${calls}`; };

  assert.equal(memo.get('s1', compute), 'v1');
  clk.advance(750); // exactly at TTL boundary => expired (strict <)
  assert.equal(memo.get('s1', compute), 'v2');
  assert.equal(calls, 2);
});

test('get(): cacheIf=false skips caching a sentinel (e.g. null freshness key)', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 750, now: clk.now });
  let calls = 0;
  const compute = () => { calls++; return null; }; // simulate a DB error
  const cacheIf = (v) => v != null;

  assert.equal(memo.get('s1', compute, cacheIf), null);
  assert.equal(memo.get('s1', compute, cacheIf), null);
  assert.equal(calls, 2, 'null result is never cached => every call recomputes');
  assert.equal(memo.size, 0, 'nothing stored for an uncacheable value');
});

test('get(): a good value is cached even when cacheIf is provided', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 750, now: clk.now });
  let calls = 0;
  const seq = [null, 'u9:4'];
  const compute = () => seq[calls++];
  const cacheIf = (v) => v != null;

  assert.equal(memo.get('s1', compute, cacheIf), null);   // not cached
  assert.equal(memo.get('s1', compute, cacheIf), 'u9:4'); // computed again, now cached
  assert.equal(memo.get('s1', compute, cacheIf), 'u9:4'); // served from cache
  assert.equal(calls, 2);
});

test('get(): caches a falsey-but-valid value (false)', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 60000, now: clk.now });
  let calls = 0;
  const compute = () => { calls++; return false; }; // e.g. session is NOT codex

  assert.equal(memo.get('s1', compute), false);
  assert.equal(memo.get('s1', compute), false);
  assert.equal(calls, 1, 'false is a valid cached answer, not a miss');
});

test('distinct keys are memoized independently', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 60000, now: clk.now });
  let calls = 0;
  const compute = () => `v-${++calls}`;

  const a = memo.get('a', compute);
  const b = memo.get('b', compute);
  assert.notEqual(a, b, 'different sessions get their own value');
  assert.equal(memo.get('a', compute), a, "key 'a' stays memoized");
  assert.equal(memo.get('b', compute), b, "key 'b' stays memoized");
  assert.equal(calls, 2, 'no cross-key collision => exactly two computes');
});

test('LRU eviction at max keeps the cache bounded', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 60000, max: 3, now: clk.now });
  for (const k of ['a', 'b', 'c']) memo.get(k, () => k);
  assert.equal(memo.size, 3);
  memo.get('d', () => 'd'); // evicts 'a' (oldest)
  assert.equal(memo.size, 3);

  let recomputed = false;
  assert.equal(memo.get('a', () => { recomputed = true; return 'a2'; }), 'a2');
  assert.equal(recomputed, true, "'a' was evicted => recomputed");
});

test('ttlMs<=0 disables caching entirely (every get recomputes)', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 0, now: clk.now });
  let calls = 0;
  memo.get('s1', () => { calls++; return 'x'; });
  memo.get('s1', () => { calls++; return 'x'; });
  assert.equal(calls, 2);
  assert.equal(memo.size, 0);
});

test('delete() and clear() drop cached entries', () => {
  const clk = fakeClock();
  const memo = createTtlMemo({ ttlMs: 60000, now: clk.now });
  memo.get('s1', () => '1');
  memo.get('s2', () => '2');
  assert.equal(memo.size, 2);
  assert.equal(memo.delete('s1'), true);
  assert.equal(memo.size, 1);
  memo.clear();
  assert.equal(memo.size, 0);
});
