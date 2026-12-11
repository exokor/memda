// Regression coverage for "duplicated scrollback lines while a session is running".
//
// SIGWINCHing a streaming PTY makes the TUI (Claude Code / ink) re-emit its in-flight
// block at the new size; the old copy can't be erased once scrolled -> one permanent
// duplicate per mid-stream resize. The shape: status-driven
// chrome flapped the container rows 45<->43 every 1-2 minutes through a 25-minute
// turn, and the old flat 1.5s max-hold force-applied every one of them.
//
// StreamResizePolicy.action decides when a deferred resize may reach the PTY:
//   - bounce back to the applied dims -> 'drop' (zero SIGWINCHes for an oscillation)
//   - rows-only small delta (chrome flap) -> hold for deep quiet / very long max-hold
//   - cols change / large delta (real user resize) -> short lull or bounded max-hold

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPolicy() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/stream-resize-policy.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.StreamResizePolicy;
}

const P = loadPolicy();
const NOW = 10_000_000;

function act(over) {
  return P.action({
    now: NOW,
    queuedAt: NOW - 1000,
    lastOutputAt: NOW - 500,   // output 500ms ago (actively streaming-ish)
    streaming: true,
    applied: { cols: 118, rows: 45 },
    proposal: { cols: 118, rows: 43 },
    ...over,
  });
}

test('bounce-cancel: proposal equal to applied dims drops the pending resize', () => {
  const v = act({ proposal: { cols: 118, rows: 45 } });
  assert.equal(v.action, 'drop');
  assert.equal(v.cause, 'bounce-cancel');
});

test('rows-only small delta holds while streaming — never a mid-stream SIGWINCH', () => {
  assert.equal(act({}).action, 'wait');
  // Even with output quiet for a while, the authoritative streaming flag holds it.
  assert.equal(act({ lastOutputAt: NOW - 20_000 }).action, 'wait');
  // And recent output holds it even when the (flappy) streaming flag reads false.
  assert.equal(act({ streaming: false, lastOutputAt: NOW - 5_000 }).action, 'wait');
});

test('visible-active stale paint releases a client-side rows-flap hold', () => {
  const result = P.action({
    now: 20_000,
    queuedAt: 10_000,
    lastOutputAt: 20_000,
    streaming: true,
    visibleActive: true,
    paintStaleMs: 15_000,
    paintStaleSince: 5_000,
    paintStaleReleasedEpisode: 0,
    proposal: { cols: 120, rows: 40 },
    applied: { cols: 120, rows: 42 },
  });
  assert.deepEqual(result, { action: 'apply', cause: 'paint-stale-release', episode: 5_000 });
});

test('paint-stale release is below the flap minimum hold and fires once per content-paint episode', () => {
  const base = {
    now: 20_000,
    queuedAt: 19_000,
    lastOutputAt: 20_000,
    streaming: true,
    visibleActive: true,
    paintStaleMs: 15_000,
    paintStaleSince: 5_000,
    proposal: { cols: 120, rows: 40 },
    applied: { cols: 120, rows: 42 },
  };
  assert.deepEqual(P.action(base), { action: 'wait', cause: 'flap:min-hold' });
  assert.notEqual(P.action({
    ...base,
    queuedAt: 10_000,
    paintStaleReleasedEpisode: 5_000,
  }).cause, 'paint-stale-release');
});

test('hidden or fresh-paint rows flaps retain the existing hold verdict', () => {
  const base = {
    now: 20_000,
    queuedAt: 19_000,
    lastOutputAt: 20_000,
    streaming: true,
    paintStaleMs: 15_000,
    paintStaleSince: 5_000,
    proposal: { cols: 120, rows: 40 },
    applied: { cols: 120, rows: 42 },
  };
  assert.equal(P.action({ ...base, visibleActive: false }).action, 'wait');
  assert.equal(P.action({ ...base, visibleActive: true, paintStaleMs: 14_999 }).action, 'wait');
});

test('structural contract: a drop verdict clears the hold without fitting or resizing', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const poll = html.slice(html.indexOf('function _armStreamResizeQuietCheck'), html.indexOf('function _applyPendingStreamResize'));
  assert.match(poll, /if \(verdict\.action === 'drop'\) \{[\s\S]*?_clearPendingStreamResize\(s\);[\s\S]*?return;/);
  const dropBranch = poll.slice(poll.indexOf("if (verdict.action === 'drop')"), poll.indexOf("if (verdict.action === 'apply')"));
  assert.doesNotMatch(dropBranch, /_applyPendingStreamResize/);
});

test('rows-only small delta applies only on deep output-quiet (past the stability floor)', () => {
  const v = act({ queuedAt: NOW - 10_000, streaming: false, lastOutputAt: NOW - 15_000 });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'flap:output-quiet');
  // 1s short of the deep-quiet threshold: still waiting.
  assert.equal(act({ queuedAt: NOW - 10_000, streaming: false, lastOutputAt: NOW - 14_000 }).action, 'wait');
});

test('flap stability floor: a just-queued flap waits even at deep idle', () => {
  // Idle transients (banner/queue-bar for a couple of seconds) used to apply on the
  // first poll because lastOutputAt was ancient — SIGWINCH out AND back. The floor
  // holds them long enough to bounce-drop; a persistent correction survives it.
  const idleQuiet = { streaming: false, lastOutputAt: NOW - 60_000 };
  assert.equal(act({ ...idleQuiet, queuedAt: NOW - 1_000 }).cause, 'flap:min-hold');
  assert.equal(act({ ...idleQuiet, queuedAt: NOW - 7_999 }).action, 'wait');
  assert.equal(act({ ...idleQuiet, queuedAt: NOW - 8_000 }).action, 'apply');
  // The floor is flap-only: a real cols change is never held by it.
  assert.equal(act({ ...idleQuiet, queuedAt: NOW - 1_000, proposal: { cols: 80, rows: 45 } }).action, 'apply');
});

test('rows-only small delta has a very long max-hold (not the old 1.5s)', () => {
  // 1 minute in, still streaming: hold (the old code force-applied at 1.5s).
  assert.equal(act({ queuedAt: NOW - 60_000 }).action, 'wait');
  // Past the 10-minute safety cap: apply even mid-stream.
  const v = act({ queuedAt: NOW - 600_000 });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'flap:max-hold');
});

test('cols change is a real resize: short lull applies, streaming waits', () => {
  const real = { proposal: { cols: 80, rows: 45 } };
  assert.equal(act({ ...real }).action, 'wait');
  const v = act({ ...real, streaming: false, lastOutputAt: NOW - 2_500 });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'real:output-quiet');
});

test('real resize applies PROMPTLY mid-stream — a sustained cols divergence corrupts', () => {
  // A real cols change must NOT be held long: while the PTY sits at a stale width
  // and the viewer is narrower, every reflow re-runs xterm's lossy cols-narrowing of
  // the agent's width-aware output (right-aligned token chips, full-width rules) and
  // bakes in-place corruption into the headless scrollback (codex "session"->"s6ssion",
  // "messages"->"m4s0ages"). The cure is to SIGWINCH the PTY to
  // the viewer width so the agent re-lays-out natively — promptly, not after 10s. One
  // re-emit from a deliberate resize matches native-terminal behavior; sustained
  // corruption does not. So the real max-hold is a short coalesce window (~1.5s).
  const v = act({ proposal: { cols: 80, rows: 45 }, queuedAt: NOW - 1_500 });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'real:max-hold');
  // Still inside the coalesce window: a drag's intermediate widths don't each SIGWINCH.
  assert.equal(act({ proposal: { cols: 80, rows: 45 }, queuedAt: NOW - 1_000 }).action, 'wait');
});

test('large rows-only delta classifies as a real resize, not a chrome flap', () => {
  // |Δrows| = 4 > smallRowsDelta(3): the short real max-hold, NOT the 10-minute flap
  // hold. (A small rows-only flap is cosmetic chrome; a big jump is a genuine resize.)
  const v = act({ proposal: { cols: 118, rows: 41 }, queuedAt: NOW - 1_500 });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'real:max-hold');
  // Held below the coalesce window.
  assert.equal(act({ proposal: { cols: 118, rows: 41 }, queuedAt: NOW - 1_000 }).action, 'wait');
});

test('missing/zero proposal waits (hidden container)', () => {
  assert.equal(act({ proposal: null }).action, 'wait');
  assert.equal(act({ proposal: { cols: 0, rows: 43 } }).action, 'wait');
});

test('idle session with no recent output applies once past the stability floor', () => {
  // Pre-floor this applied on the FIRST poll (~500ms) — exactly how an idle chrome
  // transient turned into a SIGWINCH round-trip. Now the floor gates it.
  assert.equal(act({ streaming: false, lastOutputAt: 0 }).cause, 'flap:min-hold');
  const v = act({ streaming: false, lastOutputAt: 0, queuedAt: NOW - 9_000 });
  assert.equal(v.action, 'apply');
});

// ── flap-hold cap when the held target equals the CURRENT client viewport ─────────
// flapMaxHoldMs (600s) protects against a genuinely
// oscillating flap, but once the held target already equals what the client is AT, there
// is no oscillation left to protect -- every extra second is pure convergence lag. Before
// this change no `currentViewport` option existed, so a same-viewport hold still waited
// the full 600s; the fix caps that specific case at 15s while leaving a genuinely different
// target's 600s hold untouched.

test('held target equal to the current viewport caps the flap hold at 15s', () => {
  const v = act({
    queuedAt: NOW - 16_000, // past the 15s cap, nowhere near the 600s flapMaxHoldMs
    currentViewport: { cols: 118, rows: 43 }, // equals proposal { cols: 118, rows: 43 }
  });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'flap:max-hold');
  // Just below the 15s cap: still held.
  assert.equal(act({
    queuedAt: NOW - 14_000,
    currentViewport: { cols: 118, rows: 43 },
  }).action, 'wait');
});

test('a target different from the current viewport keeps the full 600s hold', () => {
  const v = act({
    queuedAt: NOW - 16_000,
    currentViewport: { cols: 999, rows: 999 }, // does NOT equal the proposal
  });
  assert.equal(v.action, 'wait', 'no cap applies -- this is a genuine oscillation, not a settled client');
  assert.equal(act({ queuedAt: NOW - 600_000, currentViewport: { cols: 999, rows: 999 } }).action, 'apply');
});

test('a null/absent currentViewport leaves behavior unchanged (opt-in cap)', () => {
  assert.equal(act({ queuedAt: NOW - 16_000 }).action, 'wait');
  assert.equal(act({ queuedAt: NOW - 16_000, currentViewport: null }).action, 'wait');
});

test('the viewport cap threshold is overridable via flapHoldViewportCapMs', () => {
  const v = act({
    queuedAt: NOW - 6_000,
    currentViewport: { cols: 118, rows: 43 },
    flapHoldViewportCapMs: 5_000,
  });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'flap:max-hold');
});

test('threshold overrides are honored', () => {
  const v = P.action({
    now: NOW, queuedAt: NOW - 3_000, lastOutputAt: NOW - 500, streaming: true,
    applied: { cols: 118, rows: 45 }, proposal: { cols: 118, rows: 43 },
    flapMaxHoldMs: 2_000,
  });
  assert.equal(v.action, 'apply');
  assert.equal(v.cause, 'flap:max-hold');
});

// The two structural pins formerly here (client poll -> StreamResizePolicy wiring + hold-duration
// constants, and currentViewport threading into both real consumers) are pinned declaratively in
// lint/source-pins.json.

// ── isMicroRowsFlap: suppress-at-source classifier + converge-to-mirror exception ──────
// A fresh page seeded its resize baseline at 41 rows (pre-layout-settle
// measure) while the PTY/mirror sat at 43; the settled 43-row fit had the flap signature
// and was suppressed forever, so every 43-row frame clamped into a 41-row terminal.
// A proposal equal to the mirror grid is convergence (PTY resize is an equality no-op)
// and must never be suppressed; everything else keeps today's suppression.

function flap(over) {
  return P.isMicroRowsFlap({
    cols: 189, rows: 43,
    lastCols: 189, lastRows: 41,
    ...over,
  });
}

test('isMicroRowsFlap: same-width small rows delta IS a flap (no mirror info)', () => {
  assert.equal(flap({}), true);
  assert.equal(flap({ rows: 44 }), true); // delta 3 — band edge
});

test('isMicroRowsFlap: the live stranding case — proposal equals the mirror grid → NOT a flap', () => {
  assert.equal(flap({ mirrorCols: 189, mirrorRows: 43 }), false);
});

test('isMicroRowsFlap: mirror known but different → still a flap (transient chrome flap stays suppressed)', () => {
  // Client at 43 (== PTY/mirror), banner steals 2 rows → proposal 41 ≠ mirror 43 → suppress.
  assert.equal(P.isMicroRowsFlap({
    cols: 189, rows: 41, lastCols: 189, lastRows: 43, mirrorCols: 189, mirrorRows: 43,
  }), true);
});

test('isMicroRowsFlap: an active mismatch exempts a local convergence fit', () => {
  assert.equal(P.isMicroRowsFlap({
    cols: 189,
    rows: 42,
    lastCols: 189,
    lastRows: 41,
    mirrorCols: 189,
    mirrorRows: 43,
    gridMismatchActive: true,
  }), false);
  assert.equal(P.isMicroRowsFlap({
    cols: 189,
    rows: 42,
    lastCols: 189,
    lastRows: 41,
    mirrorCols: 189,
    mirrorRows: 43,
    gridMismatchActive: false,
  }), true);
});

test('isMicroRowsFlap: partially-known mirror dims do not grant the exception', () => {
  assert.equal(flap({ mirrorCols: 189, mirrorRows: 0 }), true);
  assert.equal(flap({ mirrorCols: 0, mirrorRows: 43 }), true);
});

test('isMicroRowsFlap: no baseline / width change / zero delta / large delta are never flaps', () => {
  assert.equal(flap({ lastCols: 0, lastRows: 0 }), false); // fresh session must size
  assert.equal(flap({ cols: 150 }), false);                // width change is real
  assert.equal(flap({ rows: 41 }), false);                 // no change
  assert.equal(flap({ rows: 45 }), false);                 // delta 4 > band — real resize
  assert.equal(flap({ cols: 0, rows: 0 }), false);         // garbage dims
});

test('isMicroRowsFlap: honors a smallRowsDelta override', () => {
  assert.equal(flap({ rows: 45, smallRowsDelta: 5 }), true);
});

test('pinnedNarrow while streaming waits at every queue age, even past max-hold and with paint-stale inputs', () => {
  for (const age of [0, 1500, 600000]) {
    for (const extra of [{}, { visibleActive: true, paintStaleMs: 60000, paintStaleSince: NOW - 60000 }]) {
      const r = act({ pinnedNarrow: true, streaming: true, queuedAt: NOW - age, proposal: { cols: 90, rows: 45 }, ...extra });
      assert.deepEqual({ ...r }, { action: 'wait', cause: 'real:pinned-narrow' }, `age ${age}`);
    }
  }
});

test('pinnedNarrow without streaming leaves the existing rules unchanged', () => {
  const proposal = { cols: 90, rows: 45 };
  assert.equal(act({ pinnedNarrow: true, streaming: false, queuedAt: NOW - 1500, lastOutputAt: NOW - 100, proposal }).cause, 'real:max-hold');
  assert.equal(act({ pinnedNarrow: true, streaming: false, queuedAt: NOW - 100, lastOutputAt: NOW - 5000, proposal }).cause, 'real:output-quiet');
  assert.equal(act({ pinnedNarrow: true, streaming: false, queuedAt: NOW - 100, lastOutputAt: NOW - 100, proposal }).cause, 'real:hold');
});

test('pinnedNarrow still lets a bounce-back drop', () => {
  assert.equal(act({ pinnedNarrow: true, streaming: true, proposal: { cols: 118, rows: 45 } }).action, 'drop');
});
