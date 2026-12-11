'use strict';

// Regression for the _orderedBlobRefs optimization (lib/cursor-conversation-store.js):
// the byte-by-byte subarray+hexSlice scan (the dominant main-thread CPU freeze in profiles)
// was replaced by a single whole-buffer hex encode + windowed scan. This pins the contract
// the optimization must preserve: find every 32-byte blob-id embedded at any byte-aligned
// offset, deduped, IN ORDER OF FIRST APPEARANCE — identical to the naive scan.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { _test } = require('../lib/cursor-conversation-store');
const { _orderedBlobRefs } = _test;

// Reference implementation = the original naive scan, kept here as the oracle.
function naive(buffer, idSet) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32 || idSet.size === 0) return [];
  const refs = [], seen = new Set();
  for (let i = 0; i <= buffer.length - 32; i++) {
    const hex = buffer.subarray(i, i + 32).toString('hex');
    if (!idSet.has(hex) || seen.has(hex)) continue;
    seen.add(hex); refs.push(hex);
  }
  return refs;
}

test('empty / too-short / empty-idSet guards return []', () => {
  assert.deepEqual(_orderedBlobRefs(Buffer.alloc(0), new Set(['x'])), []);
  assert.deepEqual(_orderedBlobRefs(Buffer.alloc(16), new Set(['x'])), []);
  assert.deepEqual(_orderedBlobRefs(Buffer.alloc(64), new Set()), []);
  assert.deepEqual(_orderedBlobRefs('not a buffer', new Set(['x'])), []);
});

test('finds embedded 32-byte ids in order of first appearance, deduped', () => {
  const ids = Array.from({ length: 6 }, () => crypto.randomBytes(32).toString('hex'));
  const idSet = new Set(ids);
  // Embed ids[2], ids[0], ids[4] (in that buffer order); ids[0] twice (dedup); ids[1]/3/5 absent.
  const parts = [
    crypto.randomBytes(7),
    Buffer.from(ids[2], 'hex'),
    crypto.randomBytes(3),
    Buffer.from(ids[0], 'hex'),
    Buffer.from(ids[4], 'hex'),
    crypto.randomBytes(5),
    Buffer.from(ids[0], 'hex'), // duplicate — must NOT reappear
  ];
  const buf = Buffer.concat(parts);
  assert.deepEqual(_orderedBlobRefs(buf, idSet), [ids[2], ids[0], ids[4]]);
});

test('matches the naive oracle on random buffers (fuzz)', () => {
  for (let trial = 0; trial < 25; trial++) {
    const nIds = 1 + Math.floor(Math.random() * 40);
    const ids = Array.from({ length: nIds }, () => crypto.randomBytes(32).toString('hex'));
    const idSet = new Set(ids);
    const buf = Buffer.alloc(2000 + Math.floor(Math.random() * 4000));
    crypto.randomFillSync(buf);
    // Embed a random subset at random byte-aligned offsets.
    const k = Math.floor(Math.random() * Math.min(nIds, 12));
    for (let i = 0; i < k; i++) {
      const off = Math.floor(Math.random() * (buf.length - 32));
      Buffer.from(ids[Math.floor(Math.random() * nIds)], 'hex').copy(buf, off);
    }
    assert.deepEqual(_orderedBlobRefs(buf, idSet), naive(buf, idSet), `trial ${trial}`);
  }
});
