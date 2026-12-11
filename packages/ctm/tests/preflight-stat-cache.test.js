'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStatKeyedCache, statCacheKey } = require('../lib/preflight-stat-cache');

test('statCacheKey folds path, mtime, and size into one key', () => {
  const key = statCacheKey('/a/b.jsonl', 1234, 5678);
  assert.ok(key.includes('/a/b.jsonl'));
  assert.ok(key.includes('1234'));
  assert.ok(key.includes('5678'));
  // Different mtime or size must produce a different key (no accidental collision).
  assert.notEqual(statCacheKey('/a/b.jsonl', 1235, 5678), key);
  assert.notEqual(statCacheKey('/a/b.jsonl', 1234, 5679), key);
});

test('caches on first compute and reuses the value on a matching stat', () => {
  const cache = createStatKeyedCache({ max: 10 });
  let calls = 0;
  const compute = () => { calls += 1; return 'computed-value'; };
  const first = cache.get('/a/b.jsonl', 100, 50, compute);
  const second = cache.get('/a/b.jsonl', 100, 50, compute);
  assert.equal(first, 'computed-value');
  assert.equal(second, 'computed-value');
  assert.equal(calls, 1, 'compute must only run once for an unchanged (path, mtime, size)');
});

test('a changed mtime or size is a guaranteed miss (infinite TTL via key, not time)', () => {
  const cache = createStatKeyedCache({ max: 10 });
  let calls = 0;
  const compute = () => { calls += 1; return calls; };
  assert.equal(cache.get('/a/b.jsonl', 100, 50, compute), 1);
  assert.equal(cache.get('/a/b.jsonl', 200, 50, compute), 2, 'mtime change must miss');
  assert.equal(cache.get('/a/b.jsonl', 200, 51, compute), 3, 'size change must miss');
  assert.equal(cache.get('/a/b.jsonl', 200, 51, compute), 3, 'unchanged key after that must hit');
});

test('different paths with the same mtime/size do not collide', () => {
  const cache = createStatKeyedCache({ max: 10 });
  cache.get('/a/one.jsonl', 100, 50, () => 'one');
  const two = cache.get('/a/two.jsonl', 100, 50, () => 'two');
  assert.equal(two, 'two');
  assert.equal(cache.get('/a/one.jsonl', 100, 50, () => 'should-not-run'), 'one');
});

test('cacheIf lets a caller skip pinning a conservative/sentinel result', () => {
  const cache = createStatKeyedCache({ max: 10 });
  let calls = 0;
  const compute = () => { calls += 1; return 'unreadable-sentinel'; };
  const cacheIf = () => false;
  cache.get('/a/b.jsonl', 100, 50, compute, cacheIf);
  cache.get('/a/b.jsonl', 100, 50, compute, cacheIf);
  assert.equal(calls, 2, 'a value that opts out of caching must recompute every time');
});

test('LRU evicts the least-recently-used entry once over capacity', () => {
  const cache = createStatKeyedCache({ max: 2 });
  cache.get('/a', 1, 1, () => 'a');
  cache.get('/b', 1, 1, () => 'b');
  // Touch /a again so /b becomes the least-recently-used entry.
  cache.get('/a', 1, 1, () => 'a-again');
  cache.get('/c', 1, 1, () => 'c');
  assert.equal(cache.size, 2);
  let bRecomputed = 0;
  cache.get('/b', 1, 1, () => { bRecomputed += 1; return 'b-recomputed'; });
  assert.equal(bRecomputed, 1, '/b must have been evicted to make room for /c');
});

test('delete() removes exactly the (path, mtime, size) entry', () => {
  const cache = createStatKeyedCache({ max: 10 });
  cache.get('/a', 1, 1, () => 'a');
  cache.delete('/a', 1, 1);
  let calls = 0;
  cache.get('/a', 1, 1, () => { calls += 1; return 'a-recomputed'; });
  assert.equal(calls, 1);
});
