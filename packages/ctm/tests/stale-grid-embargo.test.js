'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { decideServeGrid, decideStaleGridThrottle, BACKOFF_STEPS_MS, DEFAULT_WEDGED_THRESHOLD } = require('../lib/stale-grid-embargo');
const { extractFunctionSource } = require('./helpers/source-slice');

test('requested grid honored when it already matches the PTY', () => {
  const d = decideServeGrid({ reqCols: 185, reqRows: 50, ptyCols: 185, ptyRows: 50 });
  assert.deepEqual(d, { cols: 185, rows: 50, coerced: false });
});

test('requested grid honored when the PTY has no valid baseline yet (fresh spawn)', () => {
  const d = decideServeGrid({ reqCols: 185, reqRows: 48, ptyCols: 0, ptyRows: 0 });
  assert.deepEqual(d, { cols: 185, rows: 48, coerced: false });
});

test('requested grid honored when the embargo is disabled', () => {
  const d = decideServeGrid({ reqCols: 185, reqRows: 48, ptyCols: 185, ptyRows: 50, embargoEnabled: false });
  assert.deepEqual(d, { cols: 185, rows: 48, coerced: false });
});

// A production case: requested 185x48 (stale — the client had been dragged back to
// it by an activation seed re-application) while the PTY had already moved to 185x50.
test('a stale requested grid is coerced to the PTY grid', () => {
  const d = decideServeGrid({ reqCols: 185, reqRows: 48, ptyCols: 185, ptyRows: 50 });
  assert.deepEqual(d, { cols: 185, rows: 50, coerced: true });
});

test('a cols mismatch is coerced too — the invariant is the whole grid, not just rows', () => {
  const d = decideServeGrid({ reqCols: 120, reqRows: 50, ptyCols: 185, ptyRows: 50 });
  assert.deepEqual(d, { cols: 185, rows: 50, coerced: true });
});

test('embargo default is ON when embargoEnabled is omitted', () => {
  const d = decideServeGrid({ reqCols: 100, reqRows: 40, ptyCols: 185, ptyRows: 50 });
  assert.equal(d.coerced, true);
});

// ── Stale-grid throttle ────────────────────────────────────────────────
// decideStaleGridThrottle: the circuit breaker on TOP of decideServeGrid's coercion — how often
// to actually re-serve the SAME stale ask from the SAME client once an answer has already been
// sent and not yet acked.

test('first observation of a stale grid always serves (nothing to throttle yet)', () => {
  const r = decideStaleGridThrottle({ now: 0, ackedSeq: 0, cols: 185, rows: 50, prior: null });
  assert.equal(r.action, 'serve');
  assert.equal(r.shouldLogThrottle, false);
  assert.equal(r.emitWedged, false);
  assert.equal(r.next.consecutiveUnacked, 1);
  assert.deepEqual(r.next.grid, { cols: 185, rows: 50 });
});

test('a repeat of the identical stale ask within the 1s backoff is throttled, logged once', () => {
  const first = decideStaleGridThrottle({ now: 0, ackedSeq: 0, cols: 185, rows: 50, prior: null });
  const second = decideStaleGridThrottle({ now: 200, ackedSeq: 0, cols: 185, rows: 50, prior: first.next });
  assert.equal(second.action, 'throttle');
  assert.equal(second.shouldLogThrottle, true, 'first throttle in the window must be logged');
  const third = decideStaleGridThrottle({ now: 400, ackedSeq: 0, cols: 185, rows: 50, prior: second.next });
  assert.equal(third.action, 'throttle');
  assert.equal(third.shouldLogThrottle, false, 'subsequent throttles in the SAME window are coalesced (not re-logged)');
});

test('serves again once the backoff window elapses with no intervening ack (escalating 1s -> 2s -> 5s)', () => {
  let state = null;
  let now = 0;
  const serves = [];
  for (let i = 0; i < BACKOFF_STEPS_MS.length + 2; i++) {
    const r = decideStaleGridThrottle({ now, ackedSeq: 0, cols: 185, rows: 50, prior: state });
    if (r.action === 'serve') serves.push(now);
    state = r.next;
    now += Math.max(BACKOFF_STEPS_MS[Math.min(i, BACKOFF_STEPS_MS.length - 1)], 1);
  }
  // serve at t=0, then again once each escalating backoff has elapsed.
  assert.equal(serves[0], 0);
  assert.ok(serves.length >= 3, `expected multiple escalating serves, got ${JSON.stringify(serves)}`);
  // gaps between consecutive serves must be non-decreasing (the backoff escalates, never shrinks).
  for (let i = 2; i < serves.length; i++) {
    assert.ok(serves[i] - serves[i - 1] >= serves[i - 1] - serves[i - 2], 'backoff must not shrink between re-serves');
  }
});

test('a client that acks resets the backoff immediately — no penalty for healthy clients', () => {
  const first = decideStaleGridThrottle({ now: 0, ackedSeq: 0, cols: 185, rows: 50, prior: null });
  // Would normally be throttled (only 200ms elapsed, well under the 1s backoff)...
  const stillWithinWindow = decideStaleGridThrottle({ now: 200, ackedSeq: 0, cols: 185, rows: 50, prior: first.next });
  assert.equal(stillWithinWindow.action, 'throttle');
  // ...but if the client's ackedSeq has advanced since the last serve, it is healthy again and
  // gets served immediately, resetting the backoff to its initial state.
  const ackedNow = decideStaleGridThrottle({ now: 250, ackedSeq: 5, cols: 185, rows: 50, prior: first.next });
  assert.equal(ackedNow.action, 'serve');
  assert.equal(ackedNow.next.backoffIndex, 0, 'backoff resets to the initial step for a healthy client');
  assert.equal(ackedNow.next.consecutiveUnacked, 1);
});

test('the PTY resizing again (grid actually changes) is a genuinely new ask, not a repeat — serves immediately', () => {
  const first = decideStaleGridThrottle({ now: 0, ackedSeq: 0, cols: 185, rows: 50, prior: null });
  const resized = decideStaleGridThrottle({ now: 100, ackedSeq: 0, cols: 200, rows: 60, prior: first.next });
  assert.equal(resized.action, 'serve');
  assert.equal(resized.next.consecutiveUnacked, 1, 'a genuinely new grid resets the unacked counter');
});

test('50 identical stale-grid requests with no intervening ack produce <= 5 serves and exactly one client-grid-mismatch-wedged', () => {
  let state = null;
  let now = 0;
  let serveCount = 0;
  let wedgedCount = 0;
  for (let i = 0; i < 50; i++) {
    const r = decideStaleGridThrottle({ now, ackedSeq: 0, cols: 185, rows: 48, prior: state });
    if (r.action === 'serve') serveCount += 1;
    if (r.emitWedged) wedgedCount += 1;
    state = r.next;
    now += 300; // ~117 requests / 42s ≈ one every ~360ms; 300ms is a tighter, still-realistic pace
  }
  assert.ok(serveCount <= 5, `expected <= 5 serves, got ${serveCount}`);
  assert.equal(wedgedCount, 1, 'exactly one client-grid-mismatch-wedged diagnostic across the whole storm');
  assert.equal(state.wedgedEmitted, true);
});

test('wedged threshold is configurable and fires exactly once even across many more re-serves', () => {
  let state = null;
  let now = 0;
  let wedgedCount = 0;
  for (let i = 0; i < 20; i++) {
    const r = decideStaleGridThrottle({ now, ackedSeq: 0, cols: 185, rows: 48, prior: state, wedgedThreshold: 3 });
    if (r.emitWedged) wedgedCount += 1;
    state = r.next;
    now += 6000; // always past the (capped) 5s backoff — every iteration serves
  }
  assert.equal(wedgedCount, 1);
});

test('DEFAULT_WEDGED_THRESHOLD and BACKOFF_STEPS_MS are the documented values', () => {
  assert.equal(DEFAULT_WEDGED_THRESHOLD, 5);
  assert.deepEqual(BACKOFF_STEPS_MS, [1000, 2000, 5000]);
});

// `_admitStaleGridServe` (server.js) now
// reads the worker-reported ackedSeq recorded on the socket itself, not the ledger, and must
// fail OPEN (serve) when that socket has no recorded ack for this session -- extracted straight
// out of server.js so this pins the REAL function body, not a reimplementation of it.
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function buildAdmitStaleGridServe(overrides = {}) {
  const diagnostics = [];
  const ctx = {
    console: { warn() {} },
    Date: { now: () => ctx.__now },
    Number, String, Math,
    decideStaleGridThrottle,
    recordSessionDiagnostic: (sessionId, type, detail) => diagnostics.push({ sessionId, type, detail }),
    __now: 1000,
    ...overrides,
  };
  vm.runInNewContext(
    'const _staleGridThrottleState = new Map();\n'
      + 'const _STALE_GRID_THROTTLE_STATE_TTL_MS = 10 * 60 * 1000;\n'
      + extractFunctionSource(serverSource, '_pruneStaleGridThrottleState', { kind: 'function' }).text
      + '\n'
      + extractFunctionSource(serverSource, '_admitStaleGridServe', { kind: 'function' }).text
      + '\nthis._fn = _admitStaleGridServe;',
    ctx,
  );
  return { fn: ctx._fn, diagnostics };
}

test('unknown ackedSeq (no recorded worker ack for this session) always serves', () => {
  const { fn } = buildAdmitStaleGridServe();
  const ws = { clientId: 'c1' }; // no _workerAckedSeqBySession at all
  assert.equal(fn('sess-1', ws, 185, 50), true);
  assert.equal(fn('sess-1', ws, 185, 50), true, 'still serves on a repeat ask -- unknown never withholds');
});

test('a known, fresh (just-acked) ackedSeq still gets the existing throttle behaviour', () => {
  const { fn } = buildAdmitStaleGridServe();
  const ws = { clientId: 'c1', _workerAckedSeqBySession: new Map([['sess-1', 5]]) };
  assert.equal(fn('sess-1', ws, 185, 48), true, 'first ask always serves (fresh state)');
  // Second identical ask, same acked seq (client has not acked since) inside the 1s backoff window.
  assert.equal(fn('sess-1', ws, 185, 48), false, 'repeat ask inside the backoff window is throttled');
});

test('an advancing worker-reported ackedSeq resets the throttle immediately (healthy client pays no penalty)', () => {
  const { fn } = buildAdmitStaleGridServe();
  const ws = { clientId: 'c1', _workerAckedSeqBySession: new Map([['sess-1', 5]]) };
  assert.equal(fn('sess-1', ws, 185, 48), true);
  assert.equal(fn('sess-1', ws, 185, 48), false, 'throttled: no ack progress yet');
  ws._workerAckedSeqBySession.set('sess-1', 6); // the client acked since the last serve
  assert.equal(fn('sess-1', ws, 185, 48), true, 'ack progress resets the backoff -- serve again');
});
