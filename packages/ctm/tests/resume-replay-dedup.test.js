'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  decideReplaySkip,
  hashViewport,
  buildComposedMemoKey,
  decideComposedMemoReuse,
  resolveRestoreRepaintHoldCapMs,
} = require('../lib/resume-replay-dedup');

// --- decideReplaySkip (step 14: skip the headless re-feed + re-serialize) ---

test('decideReplaySkip: skips only when enabled, cached, clean, non-interim, and marker matches', () => {
  const d = decideReplaySkip({
    enabled: true,
    hasCachedData: true,
    cacheDirty: false,
    cacheInterim: false,
    cachedMarker: '1024:2',
    currentMarker: '1024:2',
  });
  assert.equal(d.skip, true);
  assert.equal(d.reason, 'cache-fresh');
});

test('decideReplaySkip: disabled kill-switch never skips regardless of cache state', () => {
  const d = decideReplaySkip({
    enabled: false,
    hasCachedData: true,
    cacheDirty: false,
    cacheInterim: false,
    cachedMarker: '1024:2',
    currentMarker: '1024:2',
  });
  assert.equal(d.skip, false);
  assert.equal(d.reason, 'disabled');
});

test('decideReplaySkip: no cached data never skips', () => {
  const d = decideReplaySkip({ enabled: true, hasCachedData: false, cachedMarker: '1:1', currentMarker: '1:1' });
  assert.equal(d.skip, false);
  assert.equal(d.reason, 'no-cached-data');
});

test('decideReplaySkip: a dirty cache never skips (known-stale)', () => {
  const d = decideReplaySkip({
    enabled: true, hasCachedData: true, cacheDirty: true, cacheInterim: false,
    cachedMarker: '5:1', currentMarker: '5:1',
  });
  assert.equal(d.skip, false);
  assert.equal(d.reason, 'cache-dirty');
});

test('decideReplaySkip: the raw-bootstrap interim cache never skips (no grid shape yet)', () => {
  const d = decideReplaySkip({
    enabled: true, hasCachedData: true, cacheDirty: false, cacheInterim: true,
    cachedMarker: '5:1', currentMarker: '5:1',
  });
  assert.equal(d.skip, false);
  assert.equal(d.reason, 'cache-interim');
});

test('decideReplaySkip: PTY output produced since the cache was written (marker advanced) never skips', () => {
  const d = decideReplaySkip({
    enabled: true, hasCachedData: true, cacheDirty: false, cacheInterim: false,
    cachedMarker: '100:1', currentMarker: '340:1',
  });
  assert.equal(d.skip, false);
  assert.equal(d.reason, 'marker-mismatch');
});

test('decideReplaySkip: a terminal-lifecycle bump (PTY respawn / generation change) never skips even with byte counter unchanged', () => {
  const d = decideReplaySkip({
    enabled: true, hasCachedData: true, cacheDirty: false, cacheInterim: false,
    cachedMarker: '100:1', currentMarker: '100:2',
  });
  assert.equal(d.skip, false);
  assert.equal(d.reason, 'marker-mismatch');
});

test('decideReplaySkip: missing/empty markers never skip (fail safe, never silently correct)', () => {
  assert.equal(decideReplaySkip({ enabled: true, hasCachedData: true, cachedMarker: '', currentMarker: '' }).skip, false);
  assert.equal(decideReplaySkip({ enabled: true, hasCachedData: true, cachedMarker: undefined, currentMarker: undefined }).skip, false);
});

// --- hashViewport ---

test('hashViewport: deterministic for identical input', () => {
  const a = hashViewport('\x1b[2J\x1b[Hhello world');
  const b = hashViewport('\x1b[2J\x1b[Hhello world');
  assert.equal(a, b);
  assert.equal(typeof a, 'string');
  assert.equal(a.length, 8);
});

test('hashViewport: differs for different input', () => {
  assert.notEqual(hashViewport('hello'), hashViewport('hellp'));
  assert.notEqual(hashViewport(''), hashViewport('x'));
});

test('hashViewport: tolerates null/undefined without throwing', () => {
  assert.equal(hashViewport(null), hashViewport(''));
  assert.equal(hashViewport(undefined), hashViewport(''));
});

// --- buildComposedMemoKey / decideComposedMemoReuse (step 2: skip recompose of unchanged compose) ---

test('buildComposedMemoKey: identical inputs produce identical keys', () => {
  const args = { renderKey: 'codex:rows:abc:3:80:5000', viewportHash: 'deadbeef', rows: 40, durable: false, reflow: false, scrollbackRows: 400 };
  assert.equal(buildComposedMemoKey(args), buildComposedMemoKey({ ...args }));
});

test('buildComposedMemoKey: any differing field changes the key', () => {
  const base = { renderKey: 'k', viewportHash: 'v', rows: 40, durable: false, reflow: false, scrollbackRows: 400 };
  const variants = [
    { ...base, renderKey: 'k2' },
    { ...base, viewportHash: 'v2' },
    { ...base, rows: 41 },
    { ...base, durable: true },
    { ...base, reflow: true },
    { ...base, scrollbackRows: 401 },
  ];
  const baseKey = buildComposedMemoKey(base);
  for (const v of variants) assert.notEqual(buildComposedMemoKey(v), baseKey, JSON.stringify(v));
});

test('decideComposedMemoReuse: reuses only when enabled, a payload exists, and keys match', () => {
  assert.equal(decideComposedMemoReuse({ enabled: true, memoKey: 'a', lastMemoKey: 'a', hasComposedPayload: true }), true);
  assert.equal(decideComposedMemoReuse({ enabled: false, memoKey: 'a', lastMemoKey: 'a', hasComposedPayload: true }), false);
  assert.equal(decideComposedMemoReuse({ enabled: true, memoKey: 'a', lastMemoKey: 'b', hasComposedPayload: true }), false);
  assert.equal(decideComposedMemoReuse({ enabled: true, memoKey: 'a', lastMemoKey: 'a', hasComposedPayload: false }), false);
  assert.equal(decideComposedMemoReuse({ enabled: true, memoKey: '', lastMemoKey: '', hasComposedPayload: true }), false);
});

// decideAckStallForcesRestoreRelease (former step 3) was deleted by the delivery-path reset
// The restore hold already has its own bounded release (settle timer + backstop cap
// below), so forcing it open from the ack-stall watchdog was redundant detect-and-heal.

// --- resolveRestoreRepaintHoldCapMs (step 3: 2500ms -> 800ms cap) ---

test('resolveRestoreRepaintHoldCapMs: enabled uses the reduced cap', () => {
  assert.equal(resolveRestoreRepaintHoldCapMs({ enabled: true, reducedMs: 800, legacyMs: 2500 }), 800);
});

test('resolveRestoreRepaintHoldCapMs: disabled (kill switch) restores the legacy cap', () => {
  assert.equal(resolveRestoreRepaintHoldCapMs({ enabled: false, reducedMs: 800, legacyMs: 2500 }), 2500);
});

test('resolveRestoreRepaintHoldCapMs: falls back to 2500 if legacyMs is missing/invalid', () => {
  assert.equal(resolveRestoreRepaintHoldCapMs({ enabled: false, reducedMs: 800 }), 2500);
  assert.equal(resolveRestoreRepaintHoldCapMs({ enabled: true, reducedMs: 0, legacyMs: 2500 }), 2500);
});
