'use strict';
// Option B state-sync — frame-rate pure core. Mosh-style: emit at most one frame per interval,
// adapting between a fast interactive floor and a throttled ceiling under sustained output (flooding).
// Deterministic — the caller passes `now`.
const { test } = require('node:test');
const assert = require('node:assert');
const { frameDue, noteEmit, noteOutput, isFlooding, settleDelay } = require('../lib/state-sync/frame-rate');

const O = { settleMs: 8, minIntervalMs: 16, maxIntervalMs: 50 };

test('settleDelay: interactive single write settles in settleMs', () => {
  assert.strictEqual(settleDelay({ firstPendingAt: 1000 }, 1000, { ...O, flooding: false }), 8);
});

test('settleDelay: a later write in the same burst extends the settle but is capped by the min-interval max-wait', () => {
  // firstPending 1000, now 1003 (a 2nd read 3ms in): min(now+8=1011, firstPending+16=1016) ⇒ 1011 ⇒ 8ms.
  assert.strictEqual(settleDelay({ firstPendingAt: 1000 }, 1003, { ...O, flooding: false }), 8);
  // now 1012 (12ms into the burst): min(1020, 1016) ⇒ 1016 ⇒ capped to 4ms so the char can't lag past 16ms.
  assert.strictEqual(settleDelay({ firstPendingAt: 1000 }, 1012, { ...O, flooding: false }), 4);
  // now 1020 (already past the cap): overdue ⇒ emit now.
  assert.strictEqual(settleDelay({ firstPendingAt: 1000 }, 1020, { ...O, flooding: false }), 0);
});

test('settleDelay: flooding coalesces at the ceiling (~maxInterval after the first pending write)', () => {
  assert.strictEqual(settleDelay({ firstPendingAt: 1000 }, 1000, { ...O, flooding: true }), 50);
  assert.strictEqual(settleDelay({ firstPendingAt: 1000 }, 1030, { ...O, flooding: true }), 20); // min(1080,1050)=1050
});

test('settleDelay: input-correlated output keeps the interactive deadline during a flood', () => {
  assert.strictEqual(settleDelay(
    { firstPendingAt: 1000 },
    1000,
    { ...O, flooding: true, interactive: true, interactiveSettleMs: 24, interactiveMaxWaitMs: 32 },
  ), 24);
  assert.strictEqual(settleDelay(
    { firstPendingAt: 1000 },
    1020,
    { ...O, flooding: true, interactive: true, interactiveSettleMs: 24, interactiveMaxWaitMs: 32 },
  ), 12);
});

// (terminal-delivery-contract-simplification): the background cadence
// tier (`background`/`bgIntervalMs`) is deleted entirely -- a session with no viewers simply
// schedules nothing (the caller never reaches settleDelay for it; see
// lib/headless-term-service.js's _stateSyncFramesSuppressed early return). settleDelay itself
// is now always finite.
test('settleDelay: always returns a finite delay (no background/Infinity branch left)', () => {
  assert.ok(Number.isFinite(settleDelay({ firstPendingAt: 1000 }, 1000, { ...O, flooding: false })));
  assert.ok(Number.isFinite(settleDelay({ firstPendingAt: 1000 }, 1000, { ...O, flooding: true })));
});

test('first frame is due (never emitted: lastEmitAt 0, realistic now ⇒ huge delta)', () => {
  assert.strictEqual(frameDue({ lastEmitAt: 0 }, 1_000_000, {}), true);
});

test('interactive floor: not due before minInterval, due at/after', () => {
  const s = { lastEmitAt: 1000 };
  assert.strictEqual(frameDue(s, 1000 + 10, { minIntervalMs: 16 }), false);
  assert.strictEqual(frameDue(s, 1000 + 16, { minIntervalMs: 16 }), true);
});

test('flooding uses the slower ceiling', () => {
  const s = { lastEmitAt: 1000 };
  assert.strictEqual(frameDue(s, 1000 + 20, { minIntervalMs: 16, maxIntervalMs: 50, flooding: true }), false);
  assert.strictEqual(frameDue(s, 1000 + 50, { minIntervalMs: 16, maxIntervalMs: 50, flooding: true }), true);
});

test('defaults: ~60fps interactive floor, ~20fps flood ceiling', () => {
  assert.strictEqual(frameDue({ lastEmitAt: 0 }, 15, {}), false);
  assert.strictEqual(frameDue({ lastEmitAt: 0 }, 16, {}), true);
  assert.strictEqual(frameDue({ lastEmitAt: 0 }, 49, { flooding: true }), false);
  assert.strictEqual(frameDue({ lastEmitAt: 0 }, 50, { flooding: true }), true);
});

test('noteEmit advances lastEmitAt', () => {
  const s = { lastEmitAt: 0 };
  noteEmit(s, 1234);
  assert.strictEqual(s.lastEmitAt, 1234);
});

test('flood detector: below threshold ⇒ not flooding, at/over ⇒ flooding (sliding window)', () => {
  const s = {};
  noteOutput(s, 4000, 1000);
  noteOutput(s, 4000, 1050);
  assert.strictEqual(isFlooding(s, 1100, { windowMs: 200, floodBytes: 16384 }), false); // 8 KB < 16 KB
  noteOutput(s, 10000, 1150);
  assert.strictEqual(isFlooding(s, 1180, { windowMs: 200, floodBytes: 16384 }), true);  // 18 KB ≥ 16 KB
});

test('flood detector: old samples outside the window are pruned (burst then quiet ⇒ not flooding)', () => {
  const s = {};
  noteOutput(s, 50000, 1000); // big burst
  assert.strictEqual(isFlooding(s, 1000 + 50, {}), true);
  assert.strictEqual(isFlooding(s, 1000 + 500, {}), false); // 500 ms later, the burst aged out
});
