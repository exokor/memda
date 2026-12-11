'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  canonicalListKey,
  createListLastGoodCache,
} = require('../lib/list-lastgood-cache');

test('canonical list keys ignore object insertion order', () => {
  assert.equal(
    canonicalListKey('prompts', { search: 'worker', limit: 10 }),
    canonicalListKey('prompts', { limit: 10, search: 'worker' }),
  );
});

test('last-good rows are cloned on write and read', () => {
  const cache = createListLastGoodCache();
  const rows = [{ id: 1, nested: { title: 'original' } }];
  cache.set('prompts', { search: 'x' }, rows);
  rows[0].nested.title = 'mutated input';

  const first = cache.get('prompts', { search: 'x' });
  assert.equal(first.rows[0].nested.title, 'original');
  first.rows[0].nested.title = 'mutated output';
  assert.equal(cache.get('prompts', { search: 'x' }).rows[0].nested.title, 'original');
});

test('last-good cache retains only the thirty-two most recently used query shapes', () => {
  const cache = createListLastGoodCache({ maxEntries: 32 });
  for (let i = 0; i < 100; i += 1) {
    cache.set('prompts', { offset: i }, [{ id: i }]);
  }
  assert.equal(cache.size(), 32);
  assert.equal(cache.get('prompts', { offset: 67 }), null);
  assert.deepEqual(cache.get('prompts', { offset: 99 }).rows, [{ id: 99 }]);
});

test('disabled last-good cache neither stores rows nor starts probes', () => {
  const cache = createListLastGoodCache({ enabled: false });
  cache.set('prompts', {}, [{ id: 1 }]);
  assert.equal(cache.get('prompts', {}), null);
  assert.equal(cache.probeOnce('prompts|{}', 1, () => []), null);
  assert.equal(cache.size(), 0);
});

test('one background refresh runs per key and breaker-open episode', async () => {
  const cache = createListLastGoodCache();
  let release;
  let calls = 0;
  const loader = () => {
    calls += 1;
    return new Promise((resolve) => { release = resolve; });
  };

  const first = cache.probeOnce('prompts|{}', 1234, loader);
  const duplicate = cache.probeOnce('prompts|{}', 1234, loader);
  assert.equal(first, duplicate);
  assert.equal(calls, 1);
  release([{ id: 1 }]);
  await first;

  assert.equal(cache.probeOnce('prompts|{}', 1234, loader), null);
  const nextEpisode = cache.probeOnce('prompts|{}', 5678, async () => {
    calls += 1;
    return [];
  });
  assert.ok(nextEpisode);
  await nextEpisode;
  assert.equal(calls, 2);
});

test('server integration bypasses only an open breaker for stale refresh probes', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /async function _offthreadRead\(\{[^}]*bypassOpenBreaker/s);
  assert.match(source, /breakerOpen && !bypassOpenBreaker/);
  assert.match(source, /if \(breaker && !probingOpenBreaker\) breaker\.recordFailure/);
  assert.match(source, /probeOnce\([^;]+breaker\.getState\(\)\.openUntil/s);
});
