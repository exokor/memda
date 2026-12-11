'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCacheTtl, isCacheFresh } = require('../lib/ttl-memo');

test('zero explicitly disables caching instead of falling back to the default', () => {
  assert.equal(parseCacheTtl('0', { defaultMs: 60000, minPositiveMs: 10000 }), 0);
  assert.equal(isCacheFresh({ cachedAt: 100, now: 100, ttlMs: 0 }), false);
});

test('positive cache TTLs are clamped and invalid values use the default', () => {
  assert.equal(parseCacheTtl('1', { defaultMs: 60000, minPositiveMs: 10000 }), 10000);
  assert.equal(parseCacheTtl('25000', { defaultMs: 60000, minPositiveMs: 10000 }), 25000);
  assert.equal(parseCacheTtl('invalid', { defaultMs: 60000, minPositiveMs: 10000 }), 60000);
  assert.equal(isCacheFresh({ cachedAt: 100, now: 249, ttlMs: 150 }), true);
  assert.equal(isCacheFresh({ cachedAt: 100, now: 250, ttlMs: 150 }), false);
});
