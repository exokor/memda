'use strict';

// Group 2 characterization ("lib/cache-ttl.js + 9 hand-rolled TTL caches ->
// kernel ttl-memo"). Verified census, per cache named in the brief:
//   preflight-stat-cache     ALREADY built on ttl-memo (nothing to migrate)
//   broadcast-payload-memo   single-slot memo stored ON the session object (no Map, lifetime = session)
//   list-lastgood-cache      no TTL at all: LRU of structured-cloned rows + probeOnce episode dedupe
//   model-overview-cache     on-disk JSON cache with a secret-field sanitizer; no TTL
//   prompt-index-disk-cache  pure serialize/parse of a persisted snapshot; no cache at all
//   golive-probe-memo        TTL memo of PROMISES — pinned below; NOT ttl-memo-identical
//   launch-plan-warm-cache   TTL + key-match memo — pinned below; NOT ttl-memo-identical
// The two real TTL caches are left alone because the rule is behavior-identical or nothing; this
// test pins the exact points where they diverge from ttl-memo (inclusive vs exclusive age boundary,
// Infinity gating, promise-identity eviction, unbounded map) so a future migration has a red test to
// satisfy first, and pins get/set/expiry/eviction with an injected clock.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTtlMemo, parseCacheTtl, isCacheFresh } = require('../lib/ttl-memo');
const kernel = require('../lib/kernel');
const { createWarmPlanCache, buildWarmPlanKey } = require('../lib/launch-plan-warm-cache');
const { createGoliveProbeMemo } = require('../lib/golive-probe-memo');

test('cache-ttl fold: ttl-memo exports parseCacheTtl/isCacheFresh and the kernel re-exports them; lib/cache-ttl.js is gone', () => {
  assert.equal(kernel.parseCacheTtl, parseCacheTtl);
  assert.equal(kernel.isCacheFresh, isCacheFresh);
  assert.equal(kernel.createTtlMemo, createTtlMemo);
  assert.throws(() => require('../lib/cache-ttl'), { code: 'MODULE_NOT_FOUND' }, 'no compat shim');
});

test('ttl-memo ttlRaw parse option behaves exactly like parseCacheTtl on the raw env string', () => {
  let now = 0;
  const cases = [
    [undefined, 60_000], ['', 60_000], ['abc', 60_000], ['-5', 60_000], ['0', 0], ['5', 10_000], ['25000', 25_000],
  ];
  for (const [raw, expectedTtl] of cases) {
    assert.equal(parseCacheTtl(raw, { defaultMs: 60_000, minPositiveMs: 10_000 }), expectedTtl, `parse ${raw}`);
    const memo = createTtlMemo({ ttlRaw: raw, defaultMs: 60_000, minPositiveMs: 10_000, now: () => now });
    let computes = 0;
    memo.get('k', () => ++computes);
    memo.get('k', () => ++computes);
    assert.equal(computes, expectedTtl > 0 ? 1 : 2, `ttlRaw=${raw}: caching ${expectedTtl > 0 ? 'on' : 'off'}`);
    if (expectedTtl > 0) {
      now = expectedTtl - 1; memo.get('k', () => ++computes); assert.equal(computes, 1, 'fresh at ttl-1');
      now = expectedTtl; memo.get('k', () => ++computes); assert.equal(computes, 2, 'stale at exactly ttl (exclusive)');
      now = 0;
    }
  }
  // ttlRaw undefined -> ttlMs path unchanged
  const plain = createTtlMemo({ ttlMs: 5, now: () => now });
  let c = 0; plain.get('k', () => ++c); plain.get('k', () => ++c); assert.equal(c, 1);
});

test('launch-plan-warm-cache pinned: get/set/expiry/eviction with an injected clock', () => {
  let now = 1_000;
  const cache = createWarmPlanCache({ maxAgeMs: 100, maxEntries: 2, now: () => now });
  const key = buildWarmPlanKey({ cwd: '/repo' });
  cache.set('s1', key, { plan: 1 });
  assert.deepEqual(cache.get('s1', key), { plan: 1 });
  assert.equal(cache.get('s1', buildWarmPlanKey({ cwd: '/other' })), null, 'key mismatch is a miss');
  now = 1_100;
  assert.deepEqual(cache.get('s1', key), { plan: 1 }, 'DIVERGENCE: fresh at exactly maxAgeMs (inclusive; ttl-memo is exclusive)');
  now = 1_101;
  assert.equal(cache.get('s1', key), null, 'stale one ms past maxAgeMs');
  assert.equal(cache.size, 1, 'a stale entry is NOT evicted by get (ttl-memo: same)');
  now = 1_000;
  cache.set('s2', key, { plan: 2 });
  cache.set('s1', key, { plan: 1 }); // re-set refreshes recency (delete+set), same as ttl-memo
  cache.set('s3', key, { plan: 3 });
  assert.equal(cache.size, 2);
  assert.equal(cache.get('s2', key), null, 'least-recently-SET evicted');
  assert.deepEqual(cache.get('s1', key), { plan: 1 });
  cache.get('s1', key); cache.set('s4', key, { plan: 4 });
  assert.equal(cache.get('s1', key), null, 'get does NOT refresh recency (insertion-order eviction)');
  cache.invalidate('s4'); assert.equal(cache.get('s4', key), null);
  cache.clear(); assert.equal(cache.size, 0);
  // maxAgeMs: 0 keeps same-millisecond hits (ttl-memo ttlMs:0 disables caching entirely)
  const zero = createWarmPlanCache({ maxAgeMs: 0, now: () => now });
  zero.set('z', key, { plan: 'z' });
  assert.deepEqual(zero.get('z', key), { plan: 'z' }, 'DIVERGENCE: maxAgeMs=0 still hits within the same ms');
  // ttl-memo side of the same boundary, for the record
  const memo = createTtlMemo({ ttlMs: 100, now: () => now });
  memo.set('s1', { plan: 1 }, 1_000);
  now = 1_100;
  assert.equal(memo.get('s1', () => 'recomputed'), 'recomputed', 'ttl-memo: stale at exactly ttl');
});

test('golive-probe-memo pinned: promise memo, TTL boundary, rejection eviction by identity, Infinity disables', async () => {
  let now = 0;
  const memo = createGoliveProbeMemo({ ttlMs: 100, now: () => now });
  let runs = 0;
  const probe = () => { runs += 1; return Promise.resolve(`r${runs}`); };
  const p1 = memo.run('k', probe);
  assert.equal(memo.run('k', probe), p1, 'the SAME promise object is returned while fresh');
  assert.equal(await p1, 'r1');
  now = 99; assert.equal(await memo.run('k', probe), 'r1', 'fresh at ttl-1');
  now = 100; assert.equal(await memo.run('k', probe), 'r2', 'stale at exactly ttl (exclusive, same as ttl-memo)');
  assert.equal(memo.size(), 1);
  // rejection evicts ONLY if the stored promise is still this one (a newer probe is kept)
  let rejectIt;
  const failing = memo.run('f', () => new Promise((_, reject) => { rejectIt = reject; }));
  failing.catch(() => {});
  await new Promise((r) => setImmediate(r)); // run() defers the probe to a microtask (pinned: Promise.resolve().then(run))
  assert.equal(typeof rejectIt, 'function');
  now = 300; // stale -> a new caller replaces the entry before the old one rejects
  const replacement = memo.run('f', () => Promise.resolve('fresh'));
  rejectIt(new Error('late failure'));
  await failing.catch(() => {});
  assert.equal(memo.run('f', () => Promise.resolve('never')), replacement, 'DIVERGENCE: identity-checked eviction kept the newer entry');
  // a rejection on the current entry evicts it
  const current = memo.run('g', () => Promise.reject(new Error('now')));
  await assert.rejects(current, /now/);
  assert.equal(memo.size(), 2, 'g evicted; k and f remain (unbounded map, no LRU cap — DIVERGENCE from ttl-memo max)');
  memo.invalidate(); assert.equal(memo.size(), 0);
  // Infinity / NaN / 0 all DISABLE memoization here (ttl-memo enables on Infinity)
  for (const ttlMs of [Infinity, NaN, 0, -1]) {
    const off = createGoliveProbeMemo({ ttlMs, now: () => now });
    let n = 0;
    await off.run('k', () => { n += 1; return Promise.resolve(); });
    await off.run('k', () => { n += 1; return Promise.resolve(); });
    assert.equal(n, 2, `ttlMs=${ttlMs} disables (DIVERGENCE for Infinity: ttl-memo would cache forever)`);
    assert.equal(off.size(), 0);
  }
});
