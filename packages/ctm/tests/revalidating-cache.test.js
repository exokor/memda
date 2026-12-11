'use strict';

// @test-inputs: ../lib/revalidating-cache.js

// The ONE revalidating cache the peer pollers share.
// Pure logic, no I/O: every test drives the returned API directly and asserts on the recorded
// counters. Two response SHAPES are exercised explicitly, because the two peer dialers return
// different ones — `forwardMachineHttp`'s plain `{ok,status,text,etag,contentType}` (text a STRING)
// and `peerFetch`'s fetch-like Response (`headers.get('etag')`, `text()` async). All fixtures are
// synthetic; no machine name, address or session data appears here.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRevalidatingCache, _internal } = require('../lib/revalidating-cache');

// ---- fixtures ---------------------------------------------------------------------------------

/** The `forwardMachineHttp` shape: plain object, string `text`, `etag`/`contentType` fields. */
function plainResponse({ status = 200, text = '', etag = '', contentType = 'application/json' } = {}) {
  return { ok: status >= 200 && status < 300, status, text, contentType, ...(etag ? { etag } : {}) };
}

/** The `peerFetch` shape: fetch-like Response — `headers.get`, `text()`/`json()` async. */
function fetchLikeResponse({ status = 200, text = '', etag = '', contentType = 'application/json' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: {
      get(name) {
        const key = String(name || '').toLowerCase();
        if (key === 'etag') return etag || null;
        if (key === 'content-type') return contentType || null;
        return null;
      },
    },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

const KEY = 'box-a.invalid GET /api/recent-sessions?limit=50&owner=self';

// ---- 200 stores a validator; a repeat asks with it and folds the 304 --------------------------

test('a 200 with an ETag is held; validatorFor returns that tag on the next read', async () => {
  const cache = createRevalidatingCache();
  const stored = await cache.settle(KEY, plainResponse({ text: '{"sessions":[]}', etag: '"abc"' }));

  assert.equal(stored.status, 200);
  assert.equal(stored.text, '{"sessions":[]}', 'the caller keeps its own body on a 200');
  assert.equal(cache.validatorFor(KEY), '"abc"');
  assert.equal(cache.stats().stored, 1);
});

test('a 304 folds back into a 200 carrying the held body and ETag', async () => {
  const cache = createRevalidatingCache();
  await cache.settle(KEY, plainResponse({ text: '{"sessions":[{"id":"s1"}]}', etag: '"v1"' }));

  const revalidated = await cache.settle(KEY, plainResponse({ status: 304, text: '', etag: '"v1"' }));

  assert.equal(revalidated.status, 200, 'the caller never sees a 304 body-less response');
  assert.equal(revalidated.ok, true);
  assert.equal(revalidated.text, '{"sessions":[{"id":"s1"}]}', 'the held body is the answer');
  assert.equal(revalidated.etag, '"v1"');
  assert.equal(cache.stats().hits, 1);
});

test('a 200 carrying a NEW tag replaces the held body', async () => {
  const cache = createRevalidatingCache();
  await cache.settle(KEY, plainResponse({ text: '{"sessions":[]}', etag: '"v1"' }));
  const changed = await cache.settle(KEY, plainResponse({ text: '{"sessions":[{"id":"new"}]}', etag: '"v2"' }));

  assert.equal(changed.text, '{"sessions":[{"id":"new"}]}');
  assert.equal(cache.validatorFor(KEY), '"v2"', 'the next read asks with the new tag');
});

// ---- 200 without an ETag forgets the key; other statuses keep it ------------------------------

test('a 200 with no ETag deletes the held entry (nothing can ever revalidate it)', async () => {
  const cache = createRevalidatingCache();
  await cache.settle(KEY, plainResponse({ text: '{"a":1}', etag: '"v1"' }));
  assert.equal(cache.validatorFor(KEY), '"v1"');

  await cache.settle(KEY, plainResponse({ text: '{"a":2}' })); // no etag

  assert.equal(cache.validatorFor(KEY), undefined, 'the stale tag is forgotten');
  assert.equal(cache.stats().stored, 0);
});

test('a non-200 (404 or a transport-shaped failure) passes through and KEEPS the held entry', async () => {
  const cache = createRevalidatingCache();
  await cache.settle(KEY, plainResponse({ text: '{"rows":[]}', etag: '"v1"' }));

  const notFound = await cache.settle(KEY, plainResponse({ status: 404, text: '{"error":"nope"}' }));
  assert.equal(notFound.status, 404);
  const transport = await cache.settle(KEY, { ok: false, code: 'machine_unreachable', error: 'timeout' });
  assert.equal(transport.ok, false);

  assert.equal(cache.validatorFor(KEY), '"v1"', 'a transient non-200 is not evidence the content changed');
  assert.equal(cache.stats().stored, 1);
});

test('a 304 for a key we never held is a 502, never a silent empty body', async () => {
  const cache = createRevalidatingCache();
  const orphan = await cache.settle('never-seen GET /x', plainResponse({ status: 304 }));
  assert.equal(orphan.status, 502);
  assert.equal(cache.stats().misses, 1);
});

// ---- shape agnosticism -----------------------------------------------------------------------

test('a fetch-like Response round-trips through the cache (headers.get / async text())', async () => {
  const cache = createRevalidatingCache();
  const key = 'box-b.invalid GET /api/sync/manifest';

  await cache.settle(key, fetchLikeResponse({ text: '{"rev":7}', etag: '"m7"' }));
  assert.equal(cache.validatorFor(key), '"m7"');

  const revalidated = await cache.settle(key, fetchLikeResponse({ status: 304, etag: '"m7"' }));
  assert.equal(revalidated.status, 200);
  assert.equal(revalidated.ok, true);
  assert.equal(await revalidated.text(), '{"rev":7}');
  assert.deepEqual(await revalidated.json(), { rev: 7 });
  assert.equal(revalidated.headers.get('etag'), '"m7"');
  assert.equal(revalidated.headers.get('content-type'), 'application/json');
});

// ---- eviction / byte budget ------------------------------------------------------------------

test('LRU: a touched key survives when the entry cap forces a victim (maxEntries)', async () => {
  const cache = createRevalidatingCache({ maxEntries: 2 });
  const K1 = 'a GET /1';
  const K2 = 'a GET /2';
  const K3 = 'a GET /3';

  await cache.settle(K1, plainResponse({ text: '{"n":1}', etag: '"1"' }));
  await cache.settle(K2, plainResponse({ text: '{"n":2}', etag: '"2"' }));
  cache.validatorFor(K1); // touch K1 -> K2 is now the least recently used
  await cache.settle(K3, plainResponse({ text: '{"n":3}', etag: '"3"' }));

  assert.equal(cache.validatorFor(K1), '"1"', 'the touched key is kept');
  assert.equal(cache.validatorFor(K2), undefined, 'the least-recently-used key was evicted');
  assert.equal(cache.validatorFor(K3), '"3"');
  assert.equal(cache.stats().evicted, 1);
  assert.equal(cache.stats().stored, 2);
});

test('a body over maxBodyBytes is never held (but the 200 still flows to the caller)', async () => {
  const cache = createRevalidatingCache({ maxBodyBytes: 8 });
  const big = await cache.settle(KEY, plainResponse({ text: '{"sessions":[1,2,3]}', etag: '"big"' }));

  assert.equal(big.status, 200);
  assert.equal(big.text, '{"sessions":[1,2,3]}');
  assert.equal(cache.validatorFor(KEY), undefined, 'an over-budget body is dropped, not truncated');
  assert.equal(cache.stats().stored, 0);
});

test('key() folds the three parts into one stable string and never confuses two routes', () => {
  const cache = createRevalidatingCache();
  const a = cache.key('box-a', 'GET', '/api/recent-sessions', '?limit=50');
  const b = cache.key('box-a', 'get', '/api/recent-sessions', '?limit=50');
  const c = cache.key('box-a', 'GET', '/api/recent-sessions', '?limit=100');
  assert.equal(a, b, 'the method is upper-cased');
  assert.notEqual(a, c, 'a different query is a different key');
});

test('reset() empties the store and the counters', async () => {
  const cache = createRevalidatingCache();
  await cache.settle(KEY, plainResponse({ text: '{}', etag: '"1"' }));
  cache.validatorFor(KEY);
  cache.reset();
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, stored: 0, evicted: 0 });
});

// ---- the exported internals (used by the sibling tests) ---------------------------------------

test('_internal shape readers agree on both response shapes', () => {
  assert.equal(_internal._etagOf(plainResponse({ etag: '"p"' })), '"p"');
  assert.equal(_internal._etagOf(fetchLikeResponse({ etag: '"f"' })), '"f"');
  assert.equal(_internal._etagOf(null), '');
  assert.equal(_internal._isFetchLike(fetchLikeResponse()), true);
  assert.equal(_internal._isFetchLike(plainResponse()), false);
});
