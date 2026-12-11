'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildWarmPlanKey, createWarmPlanCache, DEFAULT_MAX_AGE_MS } = require('../lib/launch-plan-warm-cache');

test('buildWarmPlanKey changes when any single invalidation input changes', () => {
  const base = {
    transcriptMtimeMs: 100, transcriptSize: 50, cwd: '/repo', codexConfigMtimeMs: 10, cliVersionStamp: 'v1',
  };
  const baseKey = buildWarmPlanKey(base);
  assert.notEqual(buildWarmPlanKey({ ...base, transcriptMtimeMs: 101 }), baseKey);
  assert.notEqual(buildWarmPlanKey({ ...base, transcriptSize: 51 }), baseKey);
  assert.notEqual(buildWarmPlanKey({ ...base, cwd: '/other' }), baseKey);
  assert.notEqual(buildWarmPlanKey({ ...base, codexConfigMtimeMs: 11 }), baseKey);
  assert.notEqual(buildWarmPlanKey({ ...base, cliVersionStamp: 'v2' }), baseKey);
  assert.equal(buildWarmPlanKey({ ...base }), baseKey, 'identical inputs must produce the same key');
});

test('missing inputs default to stable zero/empty values (no NaN/undefined leaking into the key)', () => {
  assert.equal(buildWarmPlanKey(), buildWarmPlanKey({}));
  assert.equal(buildWarmPlanKey({ transcriptMtimeMs: undefined }), buildWarmPlanKey({ transcriptMtimeMs: 0 }));
});

test('a re-activation with an unchanged key within maxAgeMs reuses the stored plan', () => {
  let now = 1_000_000;
  const cache = createWarmPlanCache({ maxAgeMs: 5 * 60 * 1000, now: () => now });
  const key = buildWarmPlanKey({ transcriptMtimeMs: 1, transcriptSize: 2, cwd: '/repo' });
  cache.set('session-1', key, { plan: 'A' });
  now += 60_000; // 1 minute later — well within the 5-minute window
  assert.deepEqual(cache.get('session-1', key), { plan: 'A' });
});

test('a changed key is a guaranteed miss even immediately after storing', () => {
  const cache = createWarmPlanCache({ now: () => 1_000 });
  const key = buildWarmPlanKey({ cwd: '/repo' });
  cache.set('session-1', key, { plan: 'A' });
  const otherKey = buildWarmPlanKey({ cwd: '/other' });
  assert.equal(cache.get('session-1', otherKey), null);
});

test('an unchanged key past maxAgeMs is treated as stale', () => {
  let now = 0;
  const cache = createWarmPlanCache({ maxAgeMs: 1000, now: () => now });
  const key = buildWarmPlanKey({ cwd: '/repo' });
  cache.set('session-1', key, { plan: 'A' });
  now = 1001;
  assert.equal(cache.get('session-1', key), null);
});

test('an unknown sessionId is a miss, not a throw', () => {
  const cache = createWarmPlanCache();
  assert.equal(cache.get('never-seen', buildWarmPlanKey()), null);
});

test('invalidate() forces the next lookup to miss regardless of key/age', () => {
  const cache = createWarmPlanCache({ now: () => 0 });
  const key = buildWarmPlanKey({ cwd: '/repo' });
  cache.set('session-1', key, { plan: 'A' });
  cache.invalidate('session-1');
  assert.equal(cache.get('session-1', key), null);
});

test('maxEntries evicts the least-recently-set session once over capacity', () => {
  const cache = createWarmPlanCache({ maxEntries: 2, now: () => 0 });
  const key = buildWarmPlanKey({ cwd: '/repo' });
  cache.set('s1', key, { plan: 1 });
  cache.set('s2', key, { plan: 2 });
  cache.set('s3', key, { plan: 3 });
  assert.equal(cache.size, 2);
  assert.equal(cache.get('s1', key), null, 's1 must have been evicted');
  assert.deepEqual(cache.get('s3', key), { plan: 3 });
});

test('DEFAULT_MAX_AGE_MS documents the "a few minutes" window', () => {
  assert.equal(DEFAULT_MAX_AGE_MS, 5 * 60 * 1000);
});
