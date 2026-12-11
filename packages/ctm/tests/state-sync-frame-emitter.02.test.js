'use strict';
// Option B state-sync — frame-emitter orchestration. Pure/injectable (fake extractGrid + send + now),
// so the emit logic is unit-testable with no worker or browser: frame-rate gating, diff-vs-last-acked,
// one-frame-in-flight backpressure, ack advancing the diff base, and forced keyframe on keyframe-req.
//
// A frame is minted only
// from a per-viewer delivery. `harness()` attaches one default client ('c1'/socketGeneration 1)
// against a synthetic BLANK pre-grid before returning -- the attach itself lands on a blank mirror
// (gridIsBlankAtHome) so it does NOT consume a seq or occupy the in-flight slot (the same
// cold-attach discipline `tests/frame-emitter-scroll-elision-count.test.js` exercises). The test's
// own first `onMirrorUpdated` call against the REAL scripted grid is therefore still the genuine
// first emit, preserving every pre-existing seq/baseSeq assertion below unchanged. Every
// onAck/onKeyframeReq/onNack/noteReceipt call now names a delivery via ctx.clientId/socketGeneration
// (no delivery, no effect) -- tests that pinned the deleted shared-lineage/targeted-rescue
// mechanism (forceKeyframe rewind, emitTargetBaseline, a `rescue:true` field, root-level state) are
// rewritten to the new contract: no clients ⇒ no emit; a viewer needing a baseline gets it from
// `noteClientAttached` (its own delivery's first keyframe), never from a session-wide broadcast.
const { test } = require('node:test');
const assert = require('node:assert');
const { createFrameEmitter, STATE_SYNC_WINDOW_FRAMES, STATE_SYNC_WINDOW_BYTES } = require('../lib/state-sync/frame-emitter');
const grid = (...rows) => ({ cols: 10, rows: rows.length, rowAnsi: rows, cursor: { row: 1, col: 1, visible: true } });
const clientKey = (clientId, socketGeneration) => JSON.stringify([clientId, socketGeneration]);
const C1 = { clientId: 'c1', socketGeneration: 1 };
const BLANK_GRID = { cols: 10, rows: 1, rowAnsi: [''], cursor: { row: 1, col: 1, visible: true } };
function deliveryState(em, client = C1, id = 's') {
  const delivery = em._stateForTest(id).clients.get(clientKey(client.clientId, client.socketGeneration));
  return delivery && delivery.state;
}
function harness(scriptedGrids, emitterOpts = {}) {
  const sent = [];
  let t = 1000;
  let gi = -1; // -1 = the synthetic blank pre-grid the default client attaches against
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => (gi < 0 ? BLANK_GRID : scriptedGrids[Math.min(gi, scriptedGrids.length - 1)]),
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
    ...emitterOpts,
  });
  em.noteClientAttached('s', C1.clientId, { socketGeneration: C1.socketGeneration });
  gi = 0;
  return { em, sent, setGrid: (i) => { gi = i; }, advance: (ms) => { t += ms; }, now: () => t };
}
// ---- Painted rows on the wire ----
// A grid of a live alternate surface carries `painted` = the host recorder's state. Every content frame repeats
// { epoch, top, pinned, floor, revision, breaks }; a delta also carries what its viewer's ACKNOWLEDGED grid lacks
// (lib/state-sync/painted-frame-field.js): the rows [ackedTop, top) of the same epoch and revision, or `revisedFrom` when the
// revision grew. `readPainted(id, epoch, from, count)` and `paintedRevisedSince(id, seq)` stand for the recorder.
const paintedGrid = (top, painted = {}, ...rows) => ({
  ...grid(...(rows.length ? rows : [`row-${top}`, 'b'])), painted: { epoch: 1, top, pinned: 0, floor: 0, revision: 0, breaks: [], ...painted },
});
const PAINTED_STATE_KEYS = ['epoch', 'top', 'pinned', 'floor', 'revision', 'breaks', 'below'];
const stateOf = (top, extra = {}) => ({ epoch: 1, top, pinned: 0, floor: 0, revision: 0, breaks: [], below: 0, ...extra });
function paintedHarness(grids, readPainted, paintedRevisedSince) {
  const calls = [];
  const revisedCalls = [];
  const h = harness(grids, {
    readPainted: (...args) => { calls.push(args); return readPainted ? readPainted(...args) : { rows: [] }; },
    paintedRevisedSince: (...args) => { revisedCalls.push(args); return paintedRevisedSince ? paintedRevisedSince(...args) : null; },
  });
  return { ...h, calls, revisedCalls };
}
// Each test acknowledges the keyframe (top 10) first, then advances the screen.
function advanceTo(h, gridIndex) { h.setGrid(gridIndex); h.advance(100); return h.em.onMirrorUpdated('s', {}); }
const stubRows = (id, epoch, from, count) => ({ rows: Array.from({ length: count }, (_, i) => `r${from + i}`) });
// ---- The bounded in-flight window -----------------------------------------------------------------------------------------
// The single in-flight slot is replaced by a window of STATE_SYNC_WINDOW_FRAMES frames / STATE_SYNC_WINDOW_BYTES bytes.
// A frame diffs against the last state SENT (the assumed receiver state), so a keystroke's echo no longer waits for the
// previous frame's ACK; the window bound is the ONLY refusal, and an ACK is CUMULATIVE (it retires every entry <= n).
// These tests are additive: they were added here rather than in a new file because the test-file-count ratchet is frozen.
const { stateSyncFrameAction, applyFrame } = require('../public/js/state-sync-client');
const scrollGrid = (baseRow, ...rows) => ({ ...grid(...rows), baseRow });
// ---------- ack-suppression must never become a permanent gag ----------
//
// THE DEADLOCK (a terminal frozen for hours, the whole uptime —
// `[state-sync] ack stall session=c0de002c inFlightSeq=0 ackedSeq=0 lastAckAgeMs=21925365 suppressed=1`).
//
// sweepStalledInFlight gives up after 2 failed recoveries and sets ackSuppressed, which makes emit()
// drop every frame. The only two exits were:
//   - onAck  — but the sweep ZEROED inFlightSeq first, so a late ack no longer matches and was
//              rejected before it could ever clear the flag. The recovery destroyed the evidence it
//              needed to recover.
//   - onKeyframeReq — which needs the CLIENT to ask, and a client staring at a terminal that has gone
//              silent has no reason to ask.
// Server waits for client, client waits for server. The user's "switch tabs away and back" workaround
// worked precisely because a re-attach forces a keyframe.


// getSessionMemoryStats feeds the pooled host's
// mirror-stats RPC with per-session revisionStoreBytes/recentFramesBytes -- both must be
// grounded in what this session has actually retained, not a static per-session estimate.
// There is no shared revision store or
// per-ack recentFrames cache left to size -- getSessionMemoryStats is a lightweight, delivery-owned
// estimate off each attached delivery's own committed (acked) grid.
test('getSessionMemoryStats reflects each delivery\'s own acked grid and is 0 for an unknown session', () => {
  const h = harness([grid('a', 'b'), grid('c', 'd')]);
  assert.deepStrictEqual(h.em.getSessionMemoryStats('unknown-session'), { revisionStoreBytes: 0, recentFramesBytes: 0 });

  const beforeAck = h.em.getSessionMemoryStats('s');
  assert.equal(beforeAck.revisionStoreBytes, 0, 'nothing acked yet -- the delivery has no committed grid');
  assert.equal(beforeAck.recentFramesBytes, 0, 'no per-ack replay cache exists any more');

  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', h.sent[h.sent.length - 1].seq, C1);
  const first = h.em.getSessionMemoryStats('s');
  assert.ok(first.revisionStoreBytes > 0, 'the acked grid is reflected immediately');

  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', h.sent[h.sent.length - 1].seq, C1);
  const second = h.em.getSessionMemoryStats('s');
  assert.ok(second.revisionStoreBytes > 0);
  assert.equal(second.recentFramesBytes, 0);
});
test('onAck holdCatchUp advances the base but holds the catch-up; the next mirror update ships it', () => {
  const h = harness([grid('a'), grid('b')], { windowFrames: 1 });   // Force the refused -> dirty shape
  h.em.onMirrorUpdated('s', {});
  h.setGrid(1);
  h.advance(100);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), false, 'in flight: coalesced');
  assert.strictEqual(h.em.onAck('s', 1, { ...C1, holdCatchUp: true }), false, 'mid sync block: no catch-up frame');
  assert.strictEqual(h.sent.length, 1);
  assert.strictEqual(deliveryState(h.em).ackedSeq, 1, 'the diff base still advanced');
  h.advance(100);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true, 'the held-emit retry ships the catch-up');
  assert.strictEqual(h.sent[1].baseSeq, 1);
});
test('onKeyframeReq for a client with a worker bootstrap reservation returns true without throwing, and a sibling viewer still gets its keyframe', () => {
  const h = harness([grid('a', 'b')]);
  const C2 = { clientId: 'c2', socketGeneration: 1 };
  assert.ok(h.em.reserveBootstrap('s', { clientId: C2.clientId, socketGeneration: C2.socketGeneration }), 'reservation taken');
  // Before the fix: noteClientAttached returned true without creating a delivery and the next
  // line read delivery.state -> TypeError (a set-viewing gain for c2 + c3 lost c3's keyframe).
  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: C2.clientId, socketGeneration: C2.socketGeneration }), true);
  assert.strictEqual(deliveryState(h.em, C2), undefined, 'the reservation still owns c2: no delivery was created');
  const before = h.sent.length;
  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'c3', socketGeneration: 1 }), true);
  assert.ok(h.sent.length > before, 'a sibling viewer gained in the same set-viewing is still keyframed');
});
test('every content frame of a grid with `painted` carries epoch, top, pinned, floor, revision and breaks; a normal surface carries no key', () => {
  const breaks = [{ at: 4, reason: 'cols' }];
  const h = paintedHarness([paintedGrid(10, { pinned: 2, floor: 3, revision: 5, breaks }), paintedGrid(11, { pinned: 2, floor: 3, revision: 5, breaks }, 'x', 'y')], stubRows);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  assert.strictEqual(advanceTo(h, 1), true);
  for (const frame of h.sent) {
    assert.deepStrictEqual(PAINTED_STATE_KEYS.map((key) => frame.painted[key]), [1, frame.painted.top, 2, 3, 5, breaks, 0]);
  }
  assert.strictEqual(h.sent[0].keyframe, true);
  assert.strictEqual(h.sent[1].keyframe, false);
  assert.ok(!('seg' in h.sent[1].painted), 'seg is gone from the field');
  const normal = harness([grid('a', 'b'), grid('a', 'c')]);
  normal.em.onMirrorUpdated('s', {});
  normal.em.onAck('s', 1, C1);
  normal.advance(100); normal.setGrid(1);
  assert.strictEqual(normal.em.onMirrorUpdated('s', {}), true);
  for (const frame of normal.sent) assert.ok(!('painted' in frame), 'a grid without `painted` yields a frame without the key');
  const nulled = harness([{ ...grid('a', 'b'), painted: null }]);
  nulled.em.onMirrorUpdated('s', {});
  assert.ok(!('painted' in nulled.sent[0]), 'painted: null on the grid yields no key either');
});
test('the recorder\'s `below` rides the frame -- 37 on a keyframe and on a delta with rows; an unmeasured grid is 0', () => {
  const h = paintedHarness([paintedGrid(10, { below: 37 }), paintedGrid(13, { below: 37 }, 'x', 'y')], stubRows);
  h.em.onMirrorUpdated('s', {});
  assert.strictEqual(h.sent[0].keyframe, true);
  assert.strictEqual(h.sent[0].painted.below, 37, 'the keyframe carries the app-held count');
  h.em.onAck('s', 1, C1);
  assert.strictEqual(advanceTo(h, 1), true);
  assert.strictEqual(h.sent[1].keyframe, false);
  assert.deepStrictEqual(h.sent[1].painted, stateOf(13, { below: 37, from: 10, rows: ['r10', 'r11', 'r12'] }), 'the delta with rows carries it too');
  assert.strictEqual(h.sent[1].painted.below, 37);
  // A grid that never measured `below` (an older host, or an app at rest) sends 0 -- the key is always present, never missing.
  const none = paintedHarness([paintedGrid(10)], stubRows);
  none.em.onMirrorUpdated('s', {});
  assert.strictEqual(none.sent[0].painted.below, 0);
  assert.ok(Object.hasOwn(none.sent[0].painted, 'below'), '`below` is always on the field');
});
test('at most 16 breaks ride the field -- the 16 nearest top, ascending', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ at: i, reason: 'holds' }));
  const h = paintedHarness([paintedGrid(100, { breaks: many })], stubRows);
  h.em.onMirrorUpdated('s', {});
  const sent = h.sent[0].painted.breaks;
  assert.strictEqual(sent.length, 16);
  assert.deepStrictEqual(sent.map((b) => b.at), Array.from({ length: 16 }, (_, i) => 24 + i), 'the sixteen largest `at` are the nearest to top 100');
});
// REWRITTEN -- "an unacknowledged frame loses nothing" no longer means the next
// frame is re-based on the ACKED revision. A frame the transport reports undeliverable makes the
// receiver state UNKNOWN, so the next emit is a forced keyframe (state only: a keyframe never
// carries `from`/`rows`/`revisedFrom`, painted-frame-field.js line 48).
test('a delta after an advance of k <= 120 (same epoch, same revision) carries exactly the rows [ackedTop, top)', () => {
  const h = paintedHarness([paintedGrid(10), paintedGrid(13, {}, 'x', 'y'), paintedGrid(15, {}, 'z', 'w')], stubRows);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  assert.strictEqual(advanceTo(h, 1), true);
  assert.deepStrictEqual(h.calls, [['s', 1, 10, 3]], 'asks for the rows from the ACKED top up to the new top');
  assert.deepStrictEqual(h.sent[1].painted, stateOf(13, { from: 10, rows: ['r10', 'r11', 'r12'] }));
  // frame 2 never reached the viewer, so nothing acknowledged it; the screen advances again
  assert.strictEqual(h.em.noteUndeliverable('s', { ...C1, seq: 2 }), true);
  h.calls.length = 0;
  assert.strictEqual(advanceTo(h, 2), true);
  const f = h.sent[2];
  assert.strictEqual(f.baseSeq, 0, 'a dropped frame means the receiver state is unknown -> keyframe');
  assert.strictEqual(f.keyframe, true);
  assert.deepStrictEqual(f.painted, stateOf(15), 'a keyframe carries the state alone');
  assert.deepStrictEqual(h.calls, [], 'a keyframe reads no rows');
});
test('after the delta is acknowledged the next delta starts at the new acked top', () => {
  const h = paintedHarness([paintedGrid(10), paintedGrid(12, {}, 'x', 'y'), paintedGrid(13, {}, 'z', 'w')], stubRows);
  h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
  advanceTo(h, 1); h.em.onAck('s', 2, C1);
  h.calls.length = 0;
  advanceTo(h, 2);
  assert.deepStrictEqual(h.calls, [['s', 1, 12, 1]]);
  assert.deepStrictEqual(h.sent[2].painted.rows, ['r12']);
  assert.strictEqual(h.sent[2].painted.from, 12);
});
test('a revision (revision grew inside the epoch) -> the delta carries revisedFrom = paintedRevisedSince(id, ackedRevision) and NO rows, even when top advanced', () => {
  const h = paintedHarness([paintedGrid(10, { revision: 2 }), paintedGrid(13, { revision: 4 }, 'x', 'y'), paintedGrid(14, { revision: 4 }, 'z', 'w'), paintedGrid(15, { revision: 4 }, 'p', 'q')], stubRows, () => 7);
  h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
  assert.strictEqual(advanceTo(h, 1), true);
  assert.deepStrictEqual(h.revisedCalls, [['s', 2]], 'asked since the ACKED revision');
  assert.deepStrictEqual(h.sent[1].painted, stateOf(13, { revision: 4, revisedFrom: 7 }));
  assert.strictEqual(h.calls.length, 0, 'no rows were read');
  // REWRITTEN -- the viewer never acknowledged frame 2, so the receiver revision is
  // unknown and the next emit is a forced keyframe: state alone, no `revisedFrom` (nothing is
  // assumed about what the viewer holds). Once THAT keyframe is acked, deltas resume normally.
  h.em.noteUndeliverable('s', { ...C1, seq: 2 });
  h.revisedCalls.length = 0;
  advanceTo(h, 2);
  const dropped = h.sent[2];
  assert.strictEqual(dropped.baseSeq, 0, 'a dropped frame forces a keyframe');
  assert.deepStrictEqual(dropped.painted, stateOf(14, { revision: 4 }), 'state only: a keyframe never carries revisedFrom');
  assert.strictEqual(h.revisedCalls.length, 0, 'the recorder is not asked for a revision the keyframe cannot use');
  // acknowledged at revision 4: the next advance at revision 4 carries rows again
  h.em.onAck('s', 3, C1);
  h.calls.length = 0; h.revisedCalls.length = 0;
  advanceTo(h, 3);
  assert.deepStrictEqual(h.sent[3].painted, stateOf(15, { revision: 4, from: 14, rows: ['r14'] }));
  assert.strictEqual(h.revisedCalls.length, 0);
});
test('a revision with no answer from the recorder (null / throw / no dep) sends the state alone; the viewer sees the higher revision', () => {
  for (const [name, revisedSince] of Object.entries({ none: () => null, throws: () => { throw new Error('gone'); } })) {
    const h = paintedHarness([paintedGrid(10, { revision: 1 }), paintedGrid(12, { revision: 2 }, 'x', 'y')], stubRows, revisedSince);
    h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
    assert.strictEqual(advanceTo(h, 1), true, name);
    assert.deepStrictEqual(h.sent[1].painted, stateOf(12, { revision: 2 }), name);
  }
  const noDep = createFrameEmitter({ send: (id, msg) => noDep.sent.push(msg), extractGrid: () => paintedGrid(10), readPainted: stubRows });
  noDep.sent = [];
  noDep.noteClientAttached('s', 'c1', { socketGeneration: 1 });
  assert.deepStrictEqual(noDep.sent[0].painted, stateOf(10));
});
test('a keyframe carries the state and no rows; so do an advance of 121, an epoch change and a top that did not advance', () => {
  const h = paintedHarness([paintedGrid(10), paintedGrid(131, {}, 'x', 'y'), paintedGrid(5, { epoch: 2 }, 'z', 'w'), paintedGrid(5, { epoch: 2 }, 'z', 'v')], stubRows);
  h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
  assert.deepStrictEqual(h.sent[0].painted, stateOf(10), 'keyframe: state only');
  advanceTo(h, 1);
  assert.deepStrictEqual(h.sent[1].painted, stateOf(131), 'advance of 121 > 120: state only');
  h.em.onAck('s', 2, C1);
  advanceTo(h, 2);
  assert.deepStrictEqual(h.sent[2].painted, stateOf(5, { epoch: 2 }), 'epoch change: state only (no revisedFrom, no rows)');
  h.em.onAck('s', 3, C1);
  advanceTo(h, 3);
  assert.deepStrictEqual(h.sent[3].painted, stateOf(5, { epoch: 2 }), 'top did not advance: state only');
  assert.strictEqual(h.calls.length, 0, 'none of these asked the recorder for rows');
  assert.strictEqual(h.revisedCalls.length, 0, 'nor for a revision');
});
test('negative top / floor / from pass through, and an advance across zero carries its rows', () => {
  const h = paintedHarness([paintedGrid(-4, { floor: -30 }), paintedGrid(-1, { floor: -30 }, 'x', 'y'), paintedGrid(2, { floor: -30 }, 'z', 'w')], stubRows);
  h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
  assert.deepStrictEqual(h.sent[0].painted, stateOf(-4, { floor: -30 }));
  advanceTo(h, 1);
  assert.deepStrictEqual(h.sent[1].painted, stateOf(-1, { floor: -30, from: -4, rows: ['r-4', 'r-3', 'r-2'] }));
  h.em.onAck('s', 2, C1);
  advanceTo(h, 2);
  assert.deepStrictEqual(h.sent[2].painted, stateOf(2, { floor: -30, from: -1, rows: ['r-1', 'r0', 'r1'] }));
});
test('an advance of exactly 120 still carries rows (the boundary)', () => {
  const h = paintedHarness([paintedGrid(10), paintedGrid(130, {}, 'x', 'y')], stubRows);
  h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
  advanceTo(h, 1);
  assert.strictEqual(h.sent[1].painted.rows.length, 120);
});
test('readPainted returning fewer rows, throwing, or missing sends the state alone and the frame is still sent', () => {
  const cases = {
    fewer: (id, epoch, from, count) => ({ rows: ['only-one'].slice(0, count - 1) }),
    throws: () => { throw new Error('recorder gone'); },
    notRows: () => ({ rows: 'nope' }),
    nothing: () => undefined,
  };
  for (const [name, readPainted] of Object.entries(cases)) {
    const h = paintedHarness([paintedGrid(10), paintedGrid(13, {}, 'x', 'y')], readPainted);
    h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
    assert.strictEqual(advanceTo(h, 1), true, `${name}: the frame is still sent`);
    assert.deepStrictEqual(h.sent[1].painted, stateOf(13), `${name}: state only`);
    assert.strictEqual(h.sent[1].seq, 2);
  }
  const noDep = createFrameEmitter({ send: (id, msg) => noDep.sent.push(msg), extractGrid: () => paintedGrid(10) });
  noDep.sent = [];
  noDep.noteClientAttached('s', 'c1', { socketGeneration: 1 });
  assert.deepStrictEqual(noDep.sent[0].painted, stateOf(10), 'no readPainted dep: state only');
});
test('a keyframe served for a keyframe request carries the state and no rows', () => {
  const h = paintedHarness([paintedGrid(10), paintedGrid(12, {}, 'x', 'y')], stubRows);
  h.em.onMirrorUpdated('s', {}); h.em.onAck('s', 1, C1);
  h.setGrid(1);
  assert.strictEqual(h.em.onKeyframeReq('s', C1), true);
  assert.strictEqual(h.sent[1].keyframe, true);
  assert.deepStrictEqual(h.sent[1].painted, stateOf(12));
});
// --- onKeyframeReq is a no-op when a NEWER keyframe is in flight ---------------------------------
// A client that desyncs sends its committed baseline seq (haveSeq). With up to 8 frames in flight
// several of those requests can arrive while one keyframe is already on the wire answering
// them; re-serving would ship a second full repaint for the same recovery.
// Absent/invalid haveSeq (an old client) is served exactly as before, and so is any request whose
// baseline is at-or-above the in-flight keyframe's seq.
test('a keyframe request whose haveSeq is below the in-flight keyframe is a no-op', () => {
  const h = harness([grid('a', 'b')]);
  h.em.onMirrorUpdated('s', {});                                  // seq 1: the forced first keyframe
  assert.strictEqual(deliveryState(h.em).inFlightKind, 'keyframe');
  assert.strictEqual(deliveryState(h.em).inFlightSeq, 1);
  const before = h.sent.length;

  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'c1', socketGeneration: 1, haveSeq: 0 }), true);
  assert.strictEqual(h.sent.length, before, 'the in-flight keyframe already answers this request');
  assert.strictEqual(deliveryState(h.em).inFlightSeq, 1, 'the in-flight slot is left untouched');
  assert.strictEqual(deliveryState(h.em).inFlightKind, 'keyframe');
  assert.strictEqual(h.sent.at(-1).baseSeq, 0, 'the client is still owed the seq-1 keyframe it will apply');
  // The slot still completes normally: the no-op cleared nothing.
  assert.strictEqual(h.em.onAck('s', 1, C1), false, 'no dirty catch-up was armed by the swallowed request');
  assert.strictEqual(deliveryState(h.em).ackedSeq, 1);
});
test('a haveSeq AT the in-flight keyframe\'s seq is served (the boundary is strictly above)', () => {
  const h = harness([grid('a', 'b')]);
  h.em.onMirrorUpdated('s', {});                                  // seq 1 keyframe in flight
  h.setGrid(1);
  h.advance(20);
  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'c1', socketGeneration: 1, haveSeq: 1 }), true);
  assert.strictEqual(h.sent.length, 2, 'haveSeq === inFlightSeq means the client is past that frame');
  assert.strictEqual(h.sent[1].baseSeq, 0);
  assert.strictEqual(deliveryState(h.em).inFlightSeq, 2);
});
test('a DELTA in flight does not swallow a keyframe request (only a keyframe can answer it)', () => {
  const h = harness([grid('a', 'b'), grid('a', 'c')]);
  h.em.onMirrorUpdated('s', {});                                  // seq 1 keyframe
  h.em.onAck('s', 1, C1);
  h.setGrid(1);
  h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true);         // seq 2 delta, in flight
  assert.strictEqual(deliveryState(h.em).inFlightKind, 'delta');
  assert.strictEqual(deliveryState(h.em).inFlightSeq, 2);

  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'c1', socketGeneration: 1, haveSeq: 1 }), true);
  assert.strictEqual(h.sent.length, 3, 'a delta in flight cannot answer a desync -- the keyframe is served');
  assert.strictEqual(h.sent[2].keyframe, true);
  assert.strictEqual(h.sent[2].baseSeq, 0);
});
test('an absent haveSeq is served exactly as before (old client), even with a keyframe in flight', () => {
  const h = harness([grid('a', 'b')]);
  h.em.onMirrorUpdated('s', {});                                  // seq 1 keyframe in flight
  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'c1', socketGeneration: 1 }), true);
  assert.strictEqual(h.sent.length, 2, 'no haveSeq on the wire ⇒ today\'s unconditional serve');
  assert.strictEqual(h.sent[1].keyframe, true);
  assert.strictEqual(h.sent[1].baseSeq, 0);
  // An invalid (negative / non-integer) haveSeq is treated as absent, never as a valid baseline.
  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'c1', socketGeneration: 1, haveSeq: -1 }), true);
  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'c1', socketGeneration: 1, haveSeq: 1.5 }), true);
  assert.strictEqual(h.sent.length, 4);
});
test('the window bounds are exported constants (the only overrides are deps.windowFrames/windowBytes)', () => {
  assert.strictEqual(STATE_SYNC_WINDOW_FRAMES, 8);
  assert.strictEqual(STATE_SYNC_WINDOW_BYTES, 262144);
});
test('frame k unacked ⇒ k+1 is emitted immediately on k, and the real client applies both with no keyframe request', () => {
  const h = harness([grid('a', 'b'), grid('a', 'c')]);
  h.em.onMirrorUpdated('s', {});                             // seq 1 = the first keyframe, unacked
  const k = h.sent[0];
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true, 'k+1 is NOT held behind the unacked k');
  const k1 = h.sent[1];

  assert.strictEqual(k1.keyframe, false, 'k+1 is a DELTA');
  assert.strictEqual(k1.baseSeq, k.seq, 'diffed against the frame sent before it');
  assert.strictEqual(k1.baseGridRevision, k.gridRevision);
  assert.ok(k1.ansiPatch.includes('c'), 'and it carries the newest step');

  // The real client gate (public/js/state-sync-client.js, loaded the way
  // tests/state-sync-client-apply-accounting.test.js loads it) applies both frames, in order.
  const asked = [];
  const session = {};
  const term = { cols: 10, rows: 2, write() {} };
  const deps = { writeFrame: (_out, rendered) => rendered(), requestKeyframe: (reason) => asked.push(reason) };
  assert.strictEqual(stateSyncFrameAction(null, k), 'apply', 'a keyframe is always applicable');
  assert.strictEqual(applyFrame(session, term, k, deps), 'apply');
  assert.strictEqual(applyFrame(session, term, k1, deps), 'apply', 'the pipelined delta matches the client baseline');
  assert.deepStrictEqual(asked, [], 'no desync: the client never has to ask for a keyframe');
  assert.strictEqual(session._stateSyncBaseline.seq, k1.seq, 'the baseline advanced through both frames');
});
test('the 9th unacked frame is refused with gate `window-full` and dirty; the next ACK ships exactly one catch-up', () => {
  const grids = Array.from({ length: 12 }, (_, i) => grid('row-' + i));
  const refusals = [];
  const h = harness(grids, { onRefused: (id, gate, info) => refusals.push({ id, gate, info }) });

  for (let i = 0; i < STATE_SYNC_WINDOW_FRAMES; i++) {
    h.setGrid(i); h.advance(20);
    assert.strictEqual(h.em.onMirrorUpdated('s', {}), true, `frame ${i + 1} of the window is sent`);
  }
  const st = deliveryState(h.em);
  assert.strictEqual(st.inFlight.length, STATE_SYNC_WINDOW_FRAMES, 'the window is exactly full');

  // The 9th unacked frame: refused, and the mirror state stays coalesced for the catch-up.
  h.setGrid(9); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), false, 'the 9th unacked frame is refused');
  assert.strictEqual(refusals.at(-1).gate, 'window-full');
  assert.strictEqual(refusals.at(-1).id, 's');
  assert.strictEqual(refusals.at(-1).info.inFlightCount, STATE_SYNC_WINDOW_FRAMES);
  assert.strictEqual(refusals.at(-1).info.oldestSeq, 1, 'the refusal names the OLDEST unacked frame');
  assert.strictEqual(refusals.at(-1).info.oldestKind, 'keyframe');
  assert.strictEqual(st.dirty, true, 'the refused state is remembered');

  const before = h.sent.length;
  assert.strictEqual(h.em.onAck('s', STATE_SYNC_WINDOW_FRAMES, C1), true, 'the ACK frees the window and flushes the catch-up');
  assert.strictEqual(h.sent.length, before + 1, 'exactly ONE catch-up frame');
  const f = h.sent.at(-1);
  assert.strictEqual(f.baseSeq, STATE_SYNC_WINDOW_FRAMES, 'based on the newest sent frame');
  assert.ok(f.ansiPatch.includes('row-9'), 'and it carries the latest mirror grid');
  assert.strictEqual(st.dirty, false);
});
test('deps.windowBytes is the second bound -- a small byte budget refuses the next frame too', () => {
  const grids = Array.from({ length: 4 }, (_, i) => grid('x'.repeat(40) + i));
  const refusals = [];
  const h = harness(grids, { windowBytes: 16, onRefused: (id, gate, info) => refusals.push({ gate, info }) });
  h.setGrid(0); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true, 'the first frame goes out and blows the byte budget');
  const st = deliveryState(h.em);
  assert.ok(st.inFlightBytes >= 16, 'a 40-column frame is well over 16 bytes');
  assert.strictEqual(st.inFlight.length, 1, 'far below the frame bound');

  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), false, 'refused on BYTES, not frames');
  assert.strictEqual(refusals.at(-1).gate, 'window-full');
  assert.ok(refusals.at(-1).info.inFlightBytes >= 16);
  assert.strictEqual(refusals.at(-1).info.inFlightCount, 1);
  assert.strictEqual(st.dirty, true);
});
test('onAck(k+2) retires k, k+1, k+2 in order, advances ackedGrid to k+2 and samples RTT exactly once', () => {
  const grids = [scrollGrid(0, 'a', 'b'), scrollGrid(1, 'b', 'c'), scrollGrid(2, 'c', 'd'), scrollGrid(3, 'd', 'e')];
  const h = harness(grids, { extractScrolledOutRows: () => ['gone'] });
  // k = 2: three frames in flight (1 is the cold keyframe, 2 and 3 the pipelined deltas).
  h.em.onMirrorUpdated('s', {});                       // seq 1
  h.setGrid(1); h.advance(20); h.em.onMirrorUpdated('s', {});   // seq 2 = k
  h.setGrid(2); h.advance(20); h.em.onMirrorUpdated('s', {});   // seq 3 = k+1
  h.setGrid(3); h.advance(20); h.em.onMirrorUpdated('s', {});   // seq 4 = k+2
  const st = deliveryState(h.em);
  assert.strictEqual(st.inFlight.length, 4, 'k..k+2 plus the cold keyframe are all unacked');
  assert.ok(st.inFlight.slice(1).every((e) => e.scrollbackRowCount === 1), 'each delta entry carries its own scroll-out count');
  assert.strictEqual(st.inFlight[0].scrollbackRowCount, 0, 'the cold keyframe scrolled nothing off (its base was empty)');
  assert.strictEqual(st.rttSamples, 0, 'no ack has been sampled yet');

  assert.strictEqual(h.em.onAck('s', 4, C1), false, 'nothing was ever refused, so no catch-up is due');
  assert.strictEqual(st.inFlight.length, 0, 'every entry at or below k+2 retired in order');
  assert.strictEqual(st.inFlightBytes, 0);
  assert.strictEqual(st.ackedSeq, 4);
  assert.strictEqual(st.ackedGridRevision, 4);
  assert.deepStrictEqual(st.ackedGrid.rowAnsi, ['d', 'e'], 'ackedGrid is k+2\'s grid');
  assert.strictEqual(st.pendingScrollbackRows.length, 0, 'the scroll-out counts those frames carried are retired');
  assert.strictEqual(st.pendingScrollbackElidedCount, 0);
  assert.strictEqual(st.rttSamples, 1, 'RTT sampled EXACTLY once -- from the entry named');
  assert.strictEqual(st.inFlightSeq, 0, 'the derived oldest-slot fields are back to idle');
  assert.strictEqual(st.inFlightKind, '');

  // An unknown seq touches nothing (no proofs, no dispositions, no suppression).
  const snapshot = JSON.stringify({ a: st.ackedSeq, b: st.inFlight, c: st.rttSamples, d: st.dirty });
  assert.strictEqual(h.em.onAck('s', 99, C1), false, 'an unknown seq is ignored');
  assert.strictEqual(JSON.stringify({ a: st.ackedSeq, b: st.inFlight, c: st.rttSamples, d: st.dirty }), snapshot);
});
test('noteUndeliverable(k+1) keeps k, drops k+1..k+3, and the next update is a keyframe rooted at k\'s grid', () => {
  const grids = [scrollGrid(0, 'a', 'b'), scrollGrid(1, 'b', 'c'), scrollGrid(2, 'c', 'd'), scrollGrid(3, 'd', 'e'), scrollGrid(4, 'e', 'f')];
  const calls = [];
  const h = harness(grids, { extractScrolledOutRows: (id, start, count) => { calls.push([id, start, count]); return ['gone']; } });
  h.em.onMirrorUpdated('s', {});                                 // seq 1
  h.setGrid(1); h.advance(20); h.em.onMirrorUpdated('s', {});    // seq 2 = k
  h.setGrid(2); h.advance(20); h.em.onMirrorUpdated('s', {});    // seq 3 = k+1
  h.setGrid(3); h.advance(20); h.em.onMirrorUpdated('s', {});    // seq 4 = k+2
  h.setGrid(4); h.advance(20); h.em.onMirrorUpdated('s', {});    // seq 5 = k+3
  const st = deliveryState(h.em);
  assert.strictEqual(st.inFlight.length, 5);

  assert.strictEqual(h.em.noteUndeliverable('s', { ...C1, seq: 3 }), true, 'k+1 was inside the window');
  assert.deepStrictEqual(st.inFlight.map((e) => e.seq), [1, 2], 'k and everything older survive; k+1..k+3 are dropped');
  assert.strictEqual(st.owedKeyframe, true, 'the next emit must be a full repaint');
  assert.strictEqual(st.dirty, true);
  assert.strictEqual(h.sent.length, 5, 'noteUndeliverable itself emits nothing');

  // The next mirror update: a keyframe whose scroll-out base is k's grid (baseRow 1), so the rows the
  // client already applied with k are not donated to its scrollback a second time.
  calls.length = 0;
  h.setGrid(4); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true);
  const f = h.sent.at(-1);
  assert.strictEqual(f.keyframe, true);
  assert.strictEqual(f.baseSeq, 0, 'a keyframe on the wire');
  assert.deepStrictEqual(calls, [['s', 1, 3]], 'recovery runs from k\'s baseRow (1), not from 0');
  assert.strictEqual(st.owedKeyframe, false, 'the owed keyframe was consumed');

  // A later ack for a dropped seq matches no entry: false, and nothing changes.
  assert.strictEqual(h.em.onAck('s', 4, C1), false, 'k+2 is gone -- its ack is ignored');
  // And a seq that was never in the window at all.
  assert.strictEqual(h.em.noteUndeliverable('s', { ...C1, seq: 99 }), false, 'an unknown seq touches nothing');
});
test('the sweep keys on the OLDEST entry\'s age; hidden deliveries owe a keyframe and send nothing', () => {
  const grids = [grid('a', 'x'), grid('a', 'y'), grid('a', 'z')];
  const h = harness(grids);
  h.em.onMirrorUpdated('s', {});                  // seq 1 at t=1000
  h.setGrid(1); h.advance(20); h.em.onMirrorUpdated('s', {});   // seq 2 at t=1020
  h.setGrid(2); h.advance(20); h.em.onMirrorUpdated('s', {});   // seq 3 at t=1040
  assert.strictEqual(h.sent.length, 3);

  h.advance(2900);                                // t=3940: the OLDEST entry is 2940 ms old
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 0, 'a young window is not swept');

  h.advance(100);                                 // t=4040: the oldest entry is 3040 ms old
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 1, 'one delivery swept');
  const resend = h.sent.at(-1);
  assert.strictEqual(resend.keyframe, true, 'the recovery frame is forced');
  assert.strictEqual(resend.baseSeq, 0);
  const st = deliveryState(h.em);
  assert.strictEqual(st.inFlight.length, 1, 'the stalled window was cleared before the resend');
  assert.strictEqual(st.inFlight[0].seq, resend.seq);
  const samples = st.rttSamples;
  h.em.onAck('s', resend.seq, C1);
  assert.strictEqual(st.rttSamples, samples + 1, 'Karn: the re-emit is a new seq, so its ack samples once');

  // A hidden delivery (no viewers) sends nothing and owes a keyframe instead.
  const hid = harness(grids);
  hid.em.onMirrorUpdated('s', {});
  hid.advance(3100);
  const count = hid.sent.length;
  assert.strictEqual(hid.em.sweepStalledInFlight(hid.now(), { stallMs: 3000, hasViewers: () => false }), 0);
  assert.strictEqual(hid.sent.length, count, 'nothing is sent to a hidden session');
  const hs = deliveryState(hid.em);
  assert.strictEqual(hs.inFlight.length, 0);
  assert.strictEqual(hs.owedKeyframe, true, 'the keyframe is owed to whoever shows up next');
});
test('before the first ack, a second mirror update emits a DELTA on the first keyframe, not a second keyframe', () => {
  const h = harness([grid('a', 'b'), grid('a', 'c')]);
  h.em.onMirrorUpdated('s', {});                  // seq 1 keyframe, ackedSeq is still 0
  assert.strictEqual(h.sent[0].keyframe, true);
  assert.strictEqual(deliveryState(h.em).ackedSeq, 0);
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true);
  assert.strictEqual(h.sent[1].keyframe, false, 'the keyframe rule keys on sentSeq, never ackedSeq');
  assert.strictEqual(h.sent[1].baseSeq, 1);
  assert.strictEqual(h.sent[1].baseGridRevision, 1);
  assert.strictEqual(h.em.getWindowStats('s', C1.clientId, C1.socketGeneration).inFlightCount, 2);
});
test('with a real window every mirror update ships within the 16 ms rate floor; windowFrames 1 still waits for the ACK', () => {
  // Deterministic injected clock, one event queue: a mirror update every 100 ms, an ACK returned
  // 300 ms after each send. `delays[i]` is the time from the i-th update to the frame that carried it.
  const run = (windowOpts) => {
    let t = 1000;
    let blank = true;   // the client attaches against a blank mirror, so the attach itself ships nothing
    let text = 'line-0';
    const sent = [];
    const events = [];
    const em = createFrameEmitter({
      send: (_id, msg) => {
        sent.push({ seq: msg.seq, at: t });
        events.push({ at: t + 300, kind: 'ack', seq: msg.seq });
      },
      extractGrid: () => (blank ? BLANK_GRID : { cols: 20, rows: 1, rowAnsi: [text], cursor: { row: 1, col: 1, visible: true } }),
      now: () => t,
      frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
      ...windowOpts,
    });
    em.noteClientAttached('s', C1.clientId, { socketGeneration: C1.socketGeneration });
    blank = false;
    sent.length = 0;
    events.length = 0;
    const UPDATES = 10;
    for (let i = 0; i < UPDATES; i++) events.push({ at: 1000 + i * 100, kind: 'update', i });
    const delays = [];
    let pendingUpdateAt = null;
    let guard = 0;
    while (events.length && guard++ < 1000) {
      events.sort((a, b) => a.at - b.at);
      const ev = events.shift();
      t = ev.at;
      const before = sent.length;
      // The FIRST update still waiting for a frame owns the delay: a refused update must not be
      // hidden by a later one arriving before the catch-up.
      if (ev.kind === 'update') { if (pendingUpdateAt === null) pendingUpdateAt = ev.at; text = 'line-' + ev.i; em.onMirrorUpdated('s', {}); }
      else em.onAck('s', ev.seq, C1);
      if (sent.length > before && pendingUpdateAt !== null) { delays.push(ev.at - pendingUpdateAt); pendingUpdateAt = null; }
    }
    return delays;
  };

  const windowed = run({ windowFrames: STATE_SYNC_WINDOW_FRAMES });
  assert.strictEqual(windowed.length, 10, 'every mirror update got its own frame');
  assert.ok(windowed.every((d) => d <= 16), `every frame within the 16 ms floor, got ${JSON.stringify(windowed)}`);

  const single = run({ windowFrames: 1 });
  assert.ok(single.length < 10, 'with one slot some updates are still coalesced away');
  assert.ok(single.some((d) => d >= 100), `the old behaviour waits on the ACK, got ${JSON.stringify(single)}`);
});
// ---- window-full refusals per minute ----
// The box's emitter counts every `window-full` refusal into the open minute, split by delivery kind; a closed minute is
// handed to deps.onWindowRefusalRollup once per kind that refused, and getWindowRefusalRollup() reads the open one.
test('hub-desktop-parity: window-full refusals are counted per minute, split relayed / local', () => {
  const grids = Array.from({ length: 4 }, (_, i) => grid('x'.repeat(40) + i));
  const rows = [];
  const relayedClients = new Set(['c1']);
  const h = harness(grids, {
    windowBytes: 16,
    isRelayedDelivery: (clientId) => relayedClients.has(clientId),
    onWindowRefusalRollup: (row) => rows.push(row),
  });
  h.em.noteClientAttached('s', 'local-1', { socketGeneration: 1 }); // its attach keyframe already fills its 16-byte window
  h.setGrid(0); h.advance(20);
  h.em.onMirrorUpdated('s', {}); // c1's first frame fills its window; local-1 refuses
  for (let i = 1; i <= 3; i += 1) { h.setGrid(i % 4); h.advance(20); h.em.onMirrorUpdated('s', {}); }
  const open = h.em.getWindowRefusalRollup();
  assert.strictEqual(open.relayed, 3, 'three refusals on the relayed delivery');
  assert.strictEqual(open.local, 4, 'four on the local one (its window was full from the attach)');
  assert.deepStrictEqual(rows, [], 'nothing is emitted while the minute is open');

  h.advance(60_000);
  const closed = h.em.getWindowRefusalRollup();
  assert.strictEqual(closed.relayed + closed.local, 0, 'a new minute starts at zero');
  assert.deepStrictEqual(rows.map((r) => [r.relayed, r.windowFullRefusals, r.windowMs]), [[true, 3, 60_000], [false, 4, 60_000]]);
  assert.deepStrictEqual(closed.last, rows, 'the closed minute stays readable');
});
test('hub-desktop-parity: without an injected classifier the delivery\'s own ack RTT decides (srtt < 50 ms is local)', () => {
  const grids = Array.from({ length: 4 }, (_, i) => grid('x'.repeat(40) + i));
  const h = harness(grids, { windowBytes: 16 });
  h.setGrid(0); h.advance(20); h.em.onMirrorUpdated('s', {});
  h.setGrid(1); h.advance(20); h.em.onMirrorUpdated('s', {});
  assert.strictEqual(h.em.getWindowRefusalRollup().relayed, 1, 'no RTT sample yet: a refusal after unacked frames counts as relayed');
  const st = deliveryState(h.em);
  st.rttSamples = 3; st.srttMs = 12;
  h.setGrid(2); h.advance(20); h.em.onMirrorUpdated('s', {});
  assert.strictEqual(h.em.getWindowRefusalRollup().local, 1, 'a 12 ms delivery is local');
  st.srttMs = 180;
  h.setGrid(3); h.advance(20); h.em.onMirrorUpdated('s', {});
  assert.strictEqual(h.em.getWindowRefusalRollup().relayed, 2, 'a 180 ms delivery is relayed');
});
