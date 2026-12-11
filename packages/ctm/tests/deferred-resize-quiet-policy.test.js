// Release a deferred PTY/mirror resize at a turn-settle output-quiet window.
//
// _deferPrimaryPtyResizeIfStreaming (server.js) queues a rows-only "flap" resize while an agent
// TUI streams, and StreamResizePolicy (public/js/stream-resize-policy.js) holds it until DEEP raw
// PTY output-quiet (15s) or a 10-minute max-hold. A resize flap can be held for a long
// streaming turn because raw PTY silence never reaches 15s, even though the turn-settle
// output-quiet mechanism fires repeatedly in that window.
//
// turnSettleQuietResizeAction (lib/deferred-resize-quiet-policy.js) is the narrower gate consulted
// from that output-quiet callback: it lets a pending resize through once it has survived the same
// stability floor used by the raw-PTY-quiet path (so a fresh transient still gets a chance to
// bounce-cancel), without requiring deep PTY silence.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { turnSettleQuietResizeAction, deferredResizeReleaseDecision } = require('../lib/deferred-resize-quiet-policy');

const NOW = 10_000_000;

function act(over) {
  return turnSettleQuietResizeAction({
    now: NOW,
    queuedAt: NOW - 9_000, // past the default 8s floor
    applied: { cols: 118, rows: 45 },
    proposal: { cols: 118, rows: 43 },
    ...over,
  });
}

test('missing/zero proposal waits', () => {
  assert.equal(act({ proposal: null }).action, 'wait');
  assert.equal(act({ proposal: { cols: 0, rows: 43 } }).action, 'wait');
  assert.equal(act({ proposal: { cols: 118, rows: 0 } }).action, 'wait');
});

test('bounce-cancel: proposal equal to applied dims drops regardless of age', () => {
  const v = act({ proposal: { cols: 118, rows: 45 }, queuedAt: NOW });
  assert.equal(v.action, 'drop');
  assert.equal(v.cause, 'bounce-cancel');
});

test('a just-queued resize waits for the stability floor (default 8000ms)', () => {
  const v = act({ queuedAt: NOW - 1_000 });
  assert.equal(v.action, 'wait');
  assert.equal(v.cause, 'quiet-window:min-hold');
});

test('applies once the stability floor is cleared — no deep-quiet requirement', () => {
  const v = act({ queuedAt: NOW - 8_000 });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'quiet-window');
});

test('a large/real resize (cols change) is treated the same as a rows-only flap here', () => {
  // Unlike StreamResizePolicy.action, this gate does not distinguish flap vs real — a real resize
  // has already applied promptly via the existing guard poll in virtually all cases; this hook only
  // needs to catch whatever is STILL pending when a quiet window fires.
  const v = act({ proposal: { cols: 80, rows: 45 }, queuedAt: NOW - 8_000 });
  assert.equal(v.action, 'apply');
});

test('minHoldMs override is honored', () => {
  assert.equal(act({ queuedAt: NOW - 1_000, minHoldMs: 500 }).action, 'apply');
  assert.equal(act({ queuedAt: NOW - 1_000, minHoldMs: 2_000 }).action, 'wait');
});

test('missing queuedAt applies immediately (no age to gate on)', () => {
  const v = act({ queuedAt: 0 });
  assert.equal(v.action, 'apply');
});

test('production incident regression: a 1-row flap survives a 4-minute streaming turn and applies at a quiet window', () => {
  // A rows:40 resize at restore-spawn vs a deferred rows:39 at status send — a 1-row fit resize
  // 39->40 queued at turn start and held across output-quiet fires every ~90s of a 4-minute turn.
  const queuedAt = NOW;
  const outputQuietFires = [NOW + 90_000, NOW + 180_000, NOW + 270_000];
  let verdict = null;
  for (const fireAt of outputQuietFires) {
    verdict = turnSettleQuietResizeAction({
      now: fireAt,
      queuedAt,
      applied: { cols: 80, rows: 39 },
      proposal: { cols: 80, rows: 40 },
    });
    if (verdict.action !== 'wait') break;
  }
  assert.equal(verdict.action, 'apply', 'the very first quiet-window fire (well past the 8s floor) applies it');
  assert.equal(verdict.cause, 'quiet-window');
});

// A residual guard layered on turnSettleQuietResizeAction's
// own 'apply' verdict — re-validate the pend against a FRESH rowsFlapResizeDecision right before
// applying it, since the client may have converged back onto the PTY grid (or the pend may be a
// long-stale rows-only micro-flap) by the time the quiet window fires.
test('deferredResizeReleaseDecision drops a converged pend (client already sits on the PTY grid)', () => {
  const d = deferredResizeReleaseDecision({ flapAction: 'noop', heldMs: 500 });
  assert.deepEqual(d, { action: 'drop', cause: 'converged' });
});

test('deferredResizeReleaseDecision drops a stale rows-only micro-flap past the stale window', () => {
  const d = deferredResizeReleaseDecision({ flapAction: 'debounce', heldMs: 60_001, staleMs: 60_000 });
  assert.deepEqual(d, { action: 'drop', cause: 'stale' });
});

test('deferredResizeReleaseDecision proceeds for a FRESH rows-only micro-flap within the stale window', () => {
  const d = deferredResizeReleaseDecision({ flapAction: 'debounce', heldMs: 1_000, staleMs: 60_000 });
  assert.deepEqual(d, { action: 'proceed' });
});

test('deferredResizeReleaseDecision proceeds for a genuine resize regardless of held time', () => {
  assert.deepEqual(deferredResizeReleaseDecision({ flapAction: 'apply-now', heldMs: 999_999 }), { action: 'proceed' });
  assert.deepEqual(deferredResizeReleaseDecision({ flapAction: 'cols-change', heldMs: 0 }), { action: 'proceed' });
});

test('deferredResizeReleaseDecision defaults staleMs to 60000', () => {
  assert.equal(deferredResizeReleaseDecision({ flapAction: 'debounce', heldMs: 59_999 }).action, 'proceed');
  assert.equal(deferredResizeReleaseDecision({ flapAction: 'debounce', heldMs: 60_000 }).action, 'drop');
});
