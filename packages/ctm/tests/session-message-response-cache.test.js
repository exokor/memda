'use strict';

const assert = require('assert');
const { test } = require('node:test');

const {
  createResponseCache,
  buildResponseCacheKey,
  RESPONSE_CACHE_SCHEMA_VERSION,
} = require('../lib/session-message-response-cache');

function key(over = {}) {
  return buildResponseCacheKey(Object.assign({
    sessionId: 's1',
    sourceVersion: 'rows:10:2048',
    exclusionsVersion: 'x0',
    imageRefsVersion: 'i0',
    offset: 0,
    limit: 20,
    mode: 'turns',
  }, over));
}

test('buildResponseCacheKey is stable and partitions on every input', () => {
  const base = key();
  assert.strictEqual(base, key(), 'same inputs -> same key');
  assert.ok(base.includes(String(RESPONSE_CACHE_SCHEMA_VERSION)), 'embeds schema version');
  // Each component must change the key.
  assert.notStrictEqual(base, key({ sessionId: 's2' }));
  assert.notStrictEqual(base, key({ sourceVersion: 'rows:11:2048' }), 'growth invalidates');
  assert.notStrictEqual(base, key({ exclusionsVersion: 'x1' }), 'exclusion edit invalidates');
  assert.notStrictEqual(base, key({ imageRefsVersion: 'i1' }), 'image-ref change invalidates');
  assert.notStrictEqual(base, key({ offset: 20 }));
  assert.notStrictEqual(base, key({ limit: 40 }));
  assert.notStrictEqual(base, key({ mode: 'messages' }));
});

test('get/set round-trips a stored entry', () => {
  const c = createResponseCache({ maxEntries: 4 });
  const k = key();
  assert.strictEqual(c.get(k), undefined);
  const entry = { buffer: Buffer.from('{"messages":[]}'), baseMsgCount: 0, builtAt: 1 };
  c.set(k, entry);
  assert.strictEqual(c.get(k), entry);
  assert.strictEqual(c.size(), 1);
});

test('LRU evicts the oldest entry beyond capacity, recency on get', () => {
  const c = createResponseCache({ maxEntries: 2 });
  const kA = key({ sessionId: 'A' });
  const kB = key({ sessionId: 'B' });
  const kC = key({ sessionId: 'C' });
  c.set(kA, { buffer: Buffer.from('A') });
  c.set(kB, { buffer: Buffer.from('B') });
  // Touch A so B becomes the oldest.
  assert.ok(c.get(kA));
  c.set(kC, { buffer: Buffer.from('C') });
  assert.strictEqual(c.size(), 2);
  assert.ok(c.get(kA), 'A retained (recently used)');
  assert.ok(c.get(kC), 'C retained (newest)');
  assert.strictEqual(c.get(kB), undefined, 'B evicted (oldest)');
});

test('set on an existing key refreshes recency and value without growing size', () => {
  const c = createResponseCache({ maxEntries: 2 });
  const k = key();
  c.set(k, { buffer: Buffer.from('1') });
  c.set(k, { buffer: Buffer.from('2') });
  assert.strictEqual(c.size(), 1);
  assert.strictEqual(c.get(k).buffer.toString(), '2');
});

test('clear empties the cache', () => {
  const c = createResponseCache({ maxEntries: 4 });
  c.set(key(), { buffer: Buffer.from('x') });
  c.clear();
  assert.strictEqual(c.size(), 0);
});

test('delete removes a single entry', () => {
  const c = createResponseCache({ maxEntries: 4 });
  const k = key();
  c.set(k, { buffer: Buffer.from('x') });
  c.delete(k);
  assert.strictEqual(c.get(k), undefined);
});

test('deleteBySession removes every page for one session and preserves other sessions', () => {
  const c = createResponseCache({ maxEntries: 8 });
  c.set(key({ sessionId: 's1', offset: 0 }), { buffer: Buffer.from('a') });
  c.set(key({ sessionId: 's1', offset: 20 }), { buffer: Buffer.from('b') });
  c.set(key({ sessionId: 's2', offset: 0 }), { buffer: Buffer.from('c') });
  assert.equal(c.deleteBySession('s1'), 2);
  assert.equal(c.get(key({ sessionId: 's1', offset: 0 })), undefined);
  assert.equal(c.get(key({ sessionId: 's1', offset: 20 })), undefined);
  assert.ok(c.get(key({ sessionId: 's2', offset: 0 })));
});

test('set skips provisional response bodies', () => {
  const c = createResponseCache({ maxEntries: 4 });
  const entry = { buffer: Buffer.from('{"messages":[],"settled":false}') };
  c.set(key(), entry, { skip: true });
  assert.equal(c.get(key()), undefined);
  assert.equal(c.size(), 0);
});

test('missing/blank inputs produce a usable but distinct key', () => {
  const a = buildResponseCacheKey({ sessionId: 's1' });
  const b = buildResponseCacheKey({ sessionId: 's1', offset: 0 });
  assert.strictEqual(a, b, 'undefined offset normalizes same as 0-less');
  assert.ok(typeof a === 'string' && a.length > 0);
});

test('byte budget evicts least-recently-used buffers before entry capacity', () => {
  const c = createResponseCache({ maxEntries: 10, maxBytes: 8, maxEntryBytes: 8 });
  const kA = key({ sessionId: 'A' });
  const kB = key({ sessionId: 'B' });
  c.set(kA, { buffer: Buffer.from('12345') });
  c.set(kB, { buffer: Buffer.from('67890') });
  assert.strictEqual(c.get(kA), undefined, 'oldest buffer evicted to satisfy byte budget');
  assert.ok(c.get(kB));
  assert.strictEqual(c.bytes(), 5);
});

test('oversized response is not retained in memory', () => {
  const c = createResponseCache({ maxEntries: 10, maxBytes: 32, maxEntryBytes: 4 });
  const entry = { buffer: Buffer.from('12345') };
  assert.strictEqual(c.set(key(), entry), entry, 'set still returns the response for immediate serving');
  assert.strictEqual(c.size(), 0);
  assert.strictEqual(c.bytes(), 0);
});

test('replacing and deleting entries keeps byte accounting exact', () => {
  const c = createResponseCache({ maxEntries: 10, maxBytes: 32, maxEntryBytes: 32 });
  const k = key();
  c.set(k, { buffer: Buffer.from('1234') });
  c.set(k, { buffer: Buffer.from('12') });
  assert.strictEqual(c.bytes(), 2);
  c.delete(k);
  assert.strictEqual(c.bytes(), 0);
});

test('cache status exposes byte high-water, evictions, and oversized rejections', () => {
  const c = createResponseCache({ maxEntries: 10, maxBytes: 8, maxEntryBytes: 4 });
  c.set(key({ sessionId: 'A' }), { buffer: Buffer.from('1234') });
  c.set(key({ sessionId: 'B' }), { buffer: Buffer.from('5678') });
  c.set(key({ sessionId: 'C' }), { buffer: Buffer.from('90') });
  c.set(key({ sessionId: 'D' }), { buffer: Buffer.from('oversized') });

  assert.deepStrictEqual(c.status(), {
    entries: 2,
    bytes: 6,
    highWaterBytes: 8,
    maxEntries: 10,
    maxBytes: 8,
    maxEntryBytes: 4,
    evictions: 1,
    oversizedRejections: 1,
    rejectedEntryBytes: 9,
    pressureEvictions: 0,
  });
});

test('capacity-pressure shrink reclaims oldest response bytes observably', () => {
  const c = createResponseCache({ maxEntries: 10, maxBytes: 32, maxEntryBytes: 16 });
  c.set(key({ sessionId: 'A' }), { buffer: Buffer.from('12345678') });
  c.set(key({ sessionId: 'B' }), { buffer: Buffer.from('abcdefgh') });
  assert.deepStrictEqual(c.shrinkToBytes(8), { beforeBytes: 16, afterBytes: 8, evicted: 1 });
  assert.equal(c.get(key({ sessionId: 'A' })), undefined);
  assert.equal(c.status().pressureEvictions, 1);
});

test('expired entries are rejected and removed from byte accounting', () => {
  let now = 1000;
  const c = createResponseCache({ maxEntries: 4, ttlMs: 15_000, now: () => now });
  const k = key();
  c.set(k, { buffer: Buffer.from('fresh') });
  now += 14_999;
  assert.ok(c.get(k), 'entry remains available inside its TTL');
  now += 2;
  assert.equal(c.get(k), undefined, 'entry is rejected after its TTL');
  assert.equal(c.size(), 0);
  assert.equal(c.bytes(), 0);
});
