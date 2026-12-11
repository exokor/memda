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
function hiddenStallHarness() {
  const h = harness([grid('a', 'x'), grid('a', 'y')]);
  h.em.onMirrorUpdated('s', {});                 // seq 1 in flight; never acked
  h.setGrid(1);
  h.advance(3001);
  return h;
}
// Composer "space not shown" bug: typing a space moves the cursor but leaves the rendered rows
// identical (the trailing/blank cell content doesn't change). The emitter must still emit so the
// client advances the cursor — otherwise the space is invisible until a non-blank char changes a cell.
const gridCur = (cursor, ...rows) => ({ cols: 10, rows: rows.length, rowAnsi: rows, cursor });
test('first mirror update emits a KEYFRAME (baseSeq 0, full content), seq 1', () => {
  const h = harness([grid('a', 'b')]);
  assert.strictEqual(h.em.onMirrorUpdated('s', { liveOutputSeq: 1, outputEpoch: 'epoch-1' }), true);
  assert.strictEqual(h.sent.length, 1);
  assert.strictEqual(h.sent[0].seq, 1);
  assert.strictEqual(h.sent[0].baseSeq, 0);
  assert.strictEqual(h.sent[0].liveOutputSeq, 1);
  assert.strictEqual(h.sent[0].outputEpoch, 'epoch-1');
  assert.ok(h.sent[0].ansiPatch.includes('\x1b[1;1H'), 'keyframe writes row 1');
  assert.ok(h.sent[0].ansiPatch.includes('\x1b[2;1H'), 'keyframe writes row 2');
});
test('forced cached keyframes carry the mirror process provenance without inventing output', () => {
  const h = harness([grid('cached')]);
  assert.strictEqual(h.em.onKeyframeReq('s', {}), true);
  assert.strictEqual(h.sent[0].liveOutputSeq, 0);
  assert.strictEqual(h.sent[0].outputEpoch, '');
});
test('a forced keyframe preserves output provenance after hidden output', () => {
  const sent = [];
  let provenance = { liveOutputSeq: 0, outputEpoch: 'epoch-1' };
  const em = createFrameEmitter({
    send: (_id, msg) => sent.push(msg),
    extractGrid: () => grid('latest'),
    getOutputProvenance: () => provenance,
  });
  // Attach the delivery this test is actually about, then discard its own
  // (non-blank-grid) initial keyframe so the assertions below are about the FORCED keyframe
  // this test exercises, not the attach's.
  assert.equal(em.noteClientAttached('s', C1.clientId, { socketGeneration: C1.socketGeneration }), true);
  sent.length = 0;
  provenance = { liveOutputSeq: 7, outputEpoch: 'epoch-1' };
  assert.equal(em.onKeyframeReq('s', C1), true);
  assert.equal(sent[0].liveOutputSeq, 7);
  assert.equal(sent[0].outputEpoch, 'epoch-1');
});
// The old "client-scoped rescue baseline" (emitTargetBaseline, a `rescue:true` wire
// field) is deleted -- a viewer needing a baseline gets it from noteClientAttached (its own
// delivery's first keyframe), never a session-wide targeted broadcast.
test('a newly attached client\'s own baseline preserves output provenance', () => {
  const sent = [];
  const em = createFrameEmitter({
    send: (_id, msg) => sent.push(msg),
    extractGrid: () => grid('latest'),
    getOutputProvenance: () => ({ liveOutputSeq: 7, outputEpoch: 'epoch-1' }),
  });

  assert.equal(em.noteClientAttached('s', 'viewer-a', { socketGeneration: 1 }), true);
  assert.equal(sent[0].targetClientId, 'viewer-a');
  assert.equal(sent[0].liveOutputSeq, 7);
  assert.equal(sent[0].outputEpoch, 'epoch-1');
});
test('client delivery state is always scoped to the attached socket generation', () => {
  const sent = [];
  const em = createFrameEmitter({
    send: (_id, msg) => sent.push(msg),
    extractGrid: () => grid('current'),
  });
  assert.equal(em.noteClientAttached('s', 'viewer-a', { socketGeneration: 4 }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].targetClientId, 'viewer-a');
  assert.equal(sent[0].targetSocketGeneration, 4);
});
test('frame-rate gate: a content-only update within minInterval emits nothing', () => {
  const g = [grid('a', 'b'), grid('a', 'B')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});            // seq 1 (keyframe)
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(10);              // changed grid, but only 10ms < 16ms
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), false);
  assert.strictEqual(h.sent.length, 1);
});
test('after the interval and ACK, a changed grid emits an incremental DIFF from the ACKed frame', () => {
  const g = [grid('a', 'x'), grid('a', 'y')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});            // seq 1 keyframe (rows a,x), baseSeq 0
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true); // seq 2 diff vs the ACKed seq-1 grid
  const f = h.sent[1];
  assert.strictEqual(f.seq, 2);
  assert.strictEqual(f.baseSeq, 1, 'diff is computed against the previous ACKed frame (1)');
  assert.ok(f.ansiPatch.includes('\x1b[2;1H') && f.ansiPatch.includes('y'), 'rewrites row 2');
  assert.ok(!f.ansiPatch.includes('\x1b[1;1H'), 'row 1 unchanged ⇒ skipped (truly incremental)');
});
test('a baseRow advance (mirror scrolled) emits a SCROLL frame, not a full-viewport repaint', () => {
  // extractGrid keys the live window off buf.baseY; a normal-buffer agent (codex) that renders taller than
  // the viewport scrolls the mirror, advancing baseRow. The emitted frame must carry a real scroll so the
  // client scrolls in lockstep (top rows → scrollback) instead of an in-place rewrite that strands history.
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const g = [gB(['a', 'b', 'c'], 0), gB(['b', 'c', 'd'], 1)]; // scrolled up one row; 'd' is new at the bottom
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});            // seq 1 keyframe (a,b,c)
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true);
  const f = h.sent[1];
  assert.ok(f.ansiPatch.includes('\x1b[3;1H\n'), 'emits a bottom-row line-feed to scroll the client');
  assert.ok(f.ansiPatch.includes('\x1b[3;1H\x1b[0m\x1b[2Kd'), 'writes the new bottom row content');
  assert.ok(!f.ansiPatch.includes('\x1b[1;1H\x1b[0m\x1b[2K'), 'scrolled rows are NOT redrawn (no flash)');
});
test('a baseRow advance with blank incoming rows still emits the SCROLL frame', () => {
  // If the mirror scrolls but the newly exposed bottom row is blank, computeAnsiPatch returns a
  // scroll-only ANSI patch with changedRows=0. Dropping that frame leaves the browser one baseRow behind,
  // so later selector/menu diffs apply to a visually stale screen and can strand duplicated labels.
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const g = [gB(['a', '', ''], 0), gB(['', '', ''], 1)];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true);
  const f = h.sent[1];
  assert.ok(f.ansiPatch.includes('\x1b[3;1H\n'), 'scroll-only frame is still sent');
  assert.strictEqual(f.baseSeq, 1);
});
test('a burst baseRow advance fetches capped tail rows and emits visible elision', () => {
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const grids = [gB(['a', 'b', 'c'], 0), gB(['x', 'y', 'z'], 5)];
  const h = harness(grids, {
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return ['tail-1', 'tail-2']; },
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0, scrollOutMax: 2 },
  });
  const calls = [];
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', { bypassRate: true }), true);
  assert.deepStrictEqual(calls, [[3, 2]], 'fetches the last capped rows of the scrolled-out range');
  assert.ok(h.sent[1].ansiPatch.includes('3 rows elided'), 'emits a visible elision row for capped history');
  assert.ok(h.sent[1].ansiPatch.includes('tail-1') && h.sent[1].ansiPatch.includes('tail-2'), 'ships recovered tail rows');
});
test('a missing burst recovery range emits visible elision instead of silently dropping rows', () => {
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const grids = [gB(['a', 'b'], 0), gB(['x', 'y'], 3)];
  const h = harness(grids, {
    extractScrolledOutRows: () => null,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0, scrollOutMax: 10 },
  });
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', { bypassRate: true }), true);
  assert.ok(h.sent[1].ansiPatch.includes('3 rows elided'), 'lost recovery range is visible in scrollback');
});
// REWRITTEN from the old single-slot contract ("no second frame while seq 1 is in flight"). The
// window means a newer mirror revision is NOT held behind an unacked frame -- each emit diffs
// against the frame before it (the assumed receiver state), which is exactly the freeze this
// change removes. The refusal now happens only at the window bound.
test('a mirror update emits immediately while an earlier frame is unacked (window, not one slot)', () => {
  const g = [grid('a', 'x'), grid('a', 'y'), grid('a', 'z')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});                              // seq 1 (a,x), in flight
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true, 'seq 2 is NOT held behind seq 1');
  assert.strictEqual(h.sent.length, 2);
  h.setGrid(2); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true, 'seq 3 likewise');
  assert.strictEqual(h.sent.length, 3);

  const f = h.sent[2];
  assert.strictEqual(f.seq, 3);
  assert.strictEqual(f.baseSeq, 2, 'each delta is diffed against the frame sent just before it');
  assert.ok(f.ansiPatch.includes('z') && !f.ansiPatch.includes('y'), 'the delta carries only the newest step');
  assert.strictEqual(h.em.onAck('s', 3, C1), false, 'the cumulative ack retires the whole window');
  assert.strictEqual(deliveryState(h.em).ackedSeq, 3);
  assert.strictEqual(deliveryState(h.em).inFlight.length, 0, 'nothing left unacked');
});
// REWRITTEN from the old single-slot contract, which parked the clear intent until seq 1 was
// ACKed and only then sent it on the catch-up. The window has room, so the clear rides the very next
// frame -- the client is told to drop scrollback one round trip earlier (the point of this change).
test('clearScrollback rides the next frame immediately and consumes its pending intent', () => {
  const g = [grid('a', 'x'), grid('a', 'x')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});                              // seq 1 in flight
  h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', { clearScrollback: true, bypassRate: true }), true);
  assert.strictEqual(h.sent.length, 2);

  const f = h.sent[1];
  assert.strictEqual(f.baseSeq, 1, 'the clear rides a delta on the frame sent before it');
  assert.ok(f.ansiPatch.includes('\x1b[3J'), 'the frame clears client scrollback');
  assert.strictEqual(f.clearScrollback, true, 'clear intent is explicit for client recovery policy');
  assert.strictEqual(deliveryState(h.em).pendingClearScrollback, false, 'intent consumed by that frame');

  // And with the window full the intent IS parked, then flushed exactly once by the catch-up.
  const full = harness([grid('a', 'x'), grid('a', 'x')], { windowFrames: 1 });
  full.em.onMirrorUpdated('s', {});                           // seq 1 fills the window
  full.advance(20);
  assert.strictEqual(full.em.onMirrorUpdated('s', { clearScrollback: true, bypassRate: true }), false, 'window full');
  assert.strictEqual(deliveryState(full.em).pendingClearScrollback, true, 'intent retained while refused');
  assert.strictEqual(full.em.onAck('s', 1, C1), true);
  assert.strictEqual(full.sent.length, 2);
  assert.strictEqual(full.sent[1].clearScrollback, true, 'catch-up frame carries the retained clear');
  assert.strictEqual(deliveryState(full.em).pendingClearScrollback, false);
});
test('no change ⇒ no frame', () => {
  const h = harness([grid('a', 'b')]);
  h.em.onMirrorUpdated('s', {});            // seq 1
  h.em.onAck('s', 1, C1);
  h.advance(100);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), false, 'identical grid ⇒ nothing to send');
  assert.strictEqual(h.sent.length, 1);
});
test('keyframe-req forces a full keyframe (baseSeq 0) immediately, bypassing the frame-rate gate', () => {
  const g = [grid('a', 'b')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});            // seq 1
  h.em.onAck('s', 1, C1);
  // immediately (no time advance) request a keyframe → must emit despite the rate gate
  assert.strictEqual(h.em.onKeyframeReq('s', {}), true);
  const f = h.sent[1];
  assert.strictEqual(f.baseSeq, 0, 'keyframe resets the base to empty/full');
  assert.ok(f.ansiPatch.includes('\x1b[1;1H') && f.ansiPatch.includes('\x1b[2;1H'), 'full content');
});
// The old "shared-owner keyframe rewinds everyone" / "targeted rescue" system is
// deleted. A viewer needing a baseline gets a forced keyframe from ITS OWN delivery -- so the
// requester here must be attached first; onKeyframeReq is a repaint/recovery signal for an
// EXISTING delivery, not a way to create one.
test('client-scoped keyframe request repaints only the requesting (already attached) viewer', () => {
  const h = harness([grid('a', 'b')]);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  assert.strictEqual(h.em.noteClientAttached('s', 'viewer-b', { socketGeneration: 1 }), true);
  const viewerBBaseline = h.sent.at(-1);
  h.em.onAck('s', viewerBBaseline.seq, { clientId: 'viewer-b', socketGeneration: 1 });

  h.advance(20);
  const before = h.sent.length;
  assert.strictEqual(h.em.onKeyframeReq('s', { clientId: 'viewer-b', socketGeneration: 1 }), true);
  assert.strictEqual(h.sent.length, before + 1);
  const recovered = h.sent.at(-1);
  assert.strictEqual(recovered.targetClientId, 'viewer-b');
  assert.strictEqual(recovered.baseSeq, 0);
  assert.strictEqual(deliveryState(h.em).ackedSeq, 1, 'the c1 delivery is untouched by viewer-b\'s keyframe-req');
});
// Two independent, already-attached deliveries. A keyframe-req/ack for one never
// touches the other's in-flight frame or ACK ownership -- there is no shared lineage to disturb.
test('a second attached delivery never replaces another delivery\'s in-flight frame or ACK ownership', () => {
  const h = harness([grid('one'), grid('two'), grid('three')]);
  h.em.onMirrorUpdated('s', { bypassRate: true });
  h.em.onAck('s', h.sent.at(-1).seq, C1);
  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated('s', { bypassRate: true });
  const focused = h.sent.at(-1);

  assert.strictEqual(h.em.noteClientAttached('s', 'hidden', { socketGeneration: 7 }), true);
  const rescue = h.sent.at(-1);
  assert.strictEqual(deliveryState(h.em, C1).inFlightSeq, focused.seq, 'c1\'s in-flight frame is untouched');
  assert.strictEqual(rescue.targetClientId, 'hidden');
  assert.strictEqual(rescue.targetSocketGeneration, 7);

  assert.strictEqual(h.em.onAck('s', rescue.seq, { clientId: 'hidden', socketGeneration: 8 }), false,
    'the wrong socket generation cannot ACK this delivery');
  assert.strictEqual(h.em.onAck('s', rescue.seq, { clientId: 'hidden', socketGeneration: 7 }), false,
    'no coalesced catch-up pending, so nothing further is sent');
  assert.strictEqual(deliveryState(h.em, C1).ackedSeq, 1, 'c1\'s baseline is untouched by hidden\'s ACK');
  assert.strictEqual(deliveryState(h.em, C1).inFlightSeq, focused.seq);

  h.em.onAck('s', focused.seq, C1);
  assert.strictEqual(deliveryState(h.em, C1).ackedSeq, focused.seq);
  assert.strictEqual(deliveryState(h.em, C1).ackedGridRevision, focused.gridRevision);
});
test('deltas declare their immutable base revision', () => {
  const h = harness([grid('one'), grid('two')]);
  const first = h.sent.at(0) || (h.em.onMirrorUpdated('s', { bypassRate: true }), h.sent[0]);
  h.em.onAck('s', first.seq, C1);
  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated('s', { bypassRate: true });
  assert.strictEqual(h.sent[1].baseGridRevision, first.gridRevision);
});
test('attached clients own independent in-flight baselines and socket generations', () => {
  const h = harness([grid('one'), grid('two'), grid('three')]);
  assert.equal(h.em.noteClientAttached('s', 'hidden', { socketGeneration: 1 }), true);
  assert.equal(h.em.noteClientAttached('s', 'focused', { socketGeneration: 7 }), true);
  const hiddenBaseline = h.sent.find(frame => frame.targetClientId === 'hidden');
  const focusedBaseline = h.sent.find(frame => frame.targetClientId === 'focused');
  h.em.onAck('s', hiddenBaseline.seq, { clientId: 'hidden', socketGeneration: 1 });
  h.em.onAck('s', focusedBaseline.seq, { clientId: 'focused', socketGeneration: 7 });
  h.sent.length = 0;

  h.setGrid(1);
  assert.equal(h.em.onMirrorUpdated('s', { bypassRate: true }), true);
  // c1's own delivery also fans out (unrelated to this test's assertions, but present).
  const hidden = h.sent.find(frame => frame.targetClientId === 'hidden');
  const focused = h.sent.find(frame => frame.targetClientId === 'focused');
  assert.ok(hidden);
  assert.ok(focused);
  assert.equal(hidden.targetSocketGeneration, 1);
  assert.equal(focused.targetSocketGeneration, 7);

  assert.equal(h.em.onAck('s', focused.seq, { clientId: 'focused', socketGeneration: 7 }), false);
  h.setGrid(2);
  h.advance(20);
  assert.equal(h.em.onMirrorUpdated('s', { bypassRate: true }), true,
    'the focused client advances even while the hidden client remains unacknowledged');
  const focusedDiff = h.sent.filter(frame => frame.targetClientId === 'focused').at(-1);
  assert.equal(focusedDiff.targetClientId, 'focused');
  assert.equal(focusedDiff.baseSeq, focused.seq);
  assert.equal(h.em.onAck('s', hidden.seq, { clientId: 'hidden', socketGeneration: 2 }), false,
    'a stale socket generation cannot claim the hidden baseline');
});
test('a cold attached client waits for a nonblank mirror before receiving its baseline', () => {
  const sent = [];
  const em = createFrameEmitter({
    send: (_id, msg) => sent.push(msg),
    extractGrid: () => grid(''),
  });
  assert.equal(em.noteClientAttached('s', 'focused', { socketGeneration: 7 }), true);
  assert.equal(sent.length, 0, 'a blank baseline must not occupy the client in-flight slot');
});
test('lost-ack recovery targets only the stalled attached client', () => {
  const h = harness([grid('one')]);
  h.em.noteClientAttached('s', 'hidden', { socketGeneration: 1 });
  h.em.noteClientAttached('s', 'focused', { socketGeneration: 7 });
  const focused = h.sent.find(frame => frame.targetClientId === 'focused');
  h.em.onAck('s', focused.seq, { clientId: 'focused', socketGeneration: 7 });
  h.advance(100);
  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: 50 }), 1);
  assert.equal(h.sent.at(-1).targetClientId, 'hidden');
  assert.equal(h.sent.at(-1).targetSocketGeneration, 1);
});
test('restore resets only the exact attached client baseline', () => {
  const h = harness([grid('one')]);
  h.em.noteClientAttached('s', 'hidden', { socketGeneration: 1 });
  h.em.noteClientAttached('s', 'focused', { socketGeneration: 7 });
  h.sent.length = 0;
  assert.equal(h.em.onRestoreApplied('s', {
    clientId: 'focused', socketGeneration: 7, clientRestoreSeq: 1, deferIfBlank: false,
  }), true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].targetClientId, 'focused');
  assert.equal(h.sent[0].baseSeq, 0);
  assert.equal(h.em.onRestoreApplied('s', {
    clientId: 'focused', socketGeneration: 8, clientRestoreSeq: 2, deferIfBlank: false,
  }), false);
});
test('restore discards scrollback already represented by the applied snapshot', () => {
  const withBase = (text, baseRow) => ({
    cols: 10, rows: 3, rowAnsi: [text, 'middle', 'INPUT:typed'], baseRow,
    cursor: { row: 3, col: 12, visible: true },
  });
  const h = harness([
    withBase('baseline', 0),
    withBase('before', 0),
    withBase('typed', 1),
  ]);
  h.em.noteClientAttached('s', 'focused', { socketGeneration: 7 });
  const baseline = h.sent.at(-1);
  h.em.onAck('s', baseline.seq, { clientId: 'focused', socketGeneration: 7 });
  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated('s', { echoedThroughSeq: 1 });
  h.em.onAck('s', h.sent.at(-1).seq, { clientId: 'focused', socketGeneration: 7 });
  h.setGrid(2);
  h.advance(20);
  h.em.onMirrorUpdated('s', { echoedThroughSeq: 2 });
  const delivery = h.em._stateForTest('s').clients.get(clientKey('focused', 7)).state;
  assert.equal(delivery.pendingScrollbackRows.length, 1);

  h.sent.length = 0;
  assert.equal(h.em.onRestoreApplied('s', {
    clientId: 'focused', socketGeneration: 7, clientRestoreSeq: 1,
    deferIfBlank: false,
  }), true);
  assert.equal(delivery.pendingScrollbackRows.length, 0);
  assert.equal(delivery.pendingScrollbackElidedCount, 0);
  assert.ok(!h.sent[0].ansiPatch.includes('before'));
});
test('a targeted recovery keyframe preserves the latest mirrored input sequence', () => {
  const h = harness([grid('ready'), grid('INPUT:typed')]);
  h.em.noteClientAttached('s', 'focused', { socketGeneration: 7 });
  const baseline = h.sent.at(-1);
  h.em.onAck('s', baseline.seq, { clientId: 'focused', socketGeneration: 7 });
  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated('s', { echoedThroughSeq: 17 });

  h.sent.length = 0;
  assert.equal(h.em.onKeyframeReq('s', { clientId: 'focused', socketGeneration: 7 }), true);
  assert.equal(h.sent[0].targetClientId, 'focused');
  assert.equal(h.sent[0].echoedThroughSeq, 17);
});
test('a reconnect generation owns an independent restore sequence ledger', () => {
  const h = harness([grid('current')]);
  h.em.noteClientAttached('s', 'viewer', { socketGeneration: 1 });
  assert.equal(h.em.onRestoreApplied('s', {
    clientId: 'viewer', socketGeneration: 1, clientRestoreSeq: 9,
  }), true);
  h.em.noteClientDetached('s', 'viewer', { socketGeneration: 1 });
  h.em.noteClientAttached('s', 'viewer', { socketGeneration: 2 });
  h.sent.length = 0;

  assert.equal(h.em.onRestoreApplied('s', {
    clientId: 'viewer', socketGeneration: 2, clientRestoreSeq: 1,
  }), true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].targetClientId, 'viewer');
  assert.equal(h.sent[0].targetSocketGeneration, 2);
});
// The active-client-capacity cap no longer refuses an attach -- every declared viewer gets a
// delivery. The cap is kept only as a diagnostic count (clientOverCapacity) so an operator
// can still see a session that exceeded it.
test('client delivery ledgers admit every viewer past the capacity, counting it as a diagnostic only', () => {
  const h = harness([grid('current')], { maxActiveClients: 3 });
  h.em.noteClientAttached('s', 'viewer-a', { socketGeneration: 1 });
  h.em.noteClientAttached('s', 'viewer-a', { socketGeneration: 2 });
  let state = h.em._stateForTest('s');
  assert.deepStrictEqual(
    Array.from(state.clients.keys()).sort(),
    [clientKey(C1.clientId, C1.socketGeneration), clientKey('viewer-a', 2)].sort(),
    'a reconnect immediately releases the prior socket generation',
  );

  h.em.noteClientAttached('s', 'viewer-b', { socketGeneration: 1 });
  assert.equal(h.em.noteClientAttached('s', 'viewer-c', { socketGeneration: 1 }), true, 'no refusal past the cap');
  state = h.em._stateForTest('s');
  assert.deepStrictEqual(
    Array.from(state.clients.keys()).sort(),
    [
      clientKey(C1.clientId, C1.socketGeneration), clientKey('viewer-a', 2),
      clientKey('viewer-b', 1), clientKey('viewer-c', 1),
    ].sort(),
    'every declared viewer is admitted, including the one past the cap',
  );
  assert.equal(state.clientOverCapacity, 1);
  assert.equal(state.clients.size, 4);
  assert.equal(h.sent.at(-1).targetClientId, 'viewer-c');
  assert.equal(h.sent.at(-1).baseSeq, 0);
});
test('client-scoped keyframe request echoes its request token', () => {
  const h = harness([grid('a', 'b')]);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  assert.strictEqual(h.em.onKeyframeReq('s', {
    clientId: C1.clientId,
    socketGeneration: C1.socketGeneration,
    requestToken: 'switch-gap:17',
  }), true);
  assert.strictEqual(h.sent[1].targetClientId, C1.clientId);
  assert.strictEqual(h.sent[1].requestToken, 'switch-gap:17');
});
// An unknown delivery is refused, not served a targeted rescue.
// A keyframe-req is ALWAYS served --
// an unknown delivery is attached (its own fresh baseline) and served, never refused.
test('a keyframe-req for an unattached client is attached and served, never refused', () => {
  const sent = [];
  const em2 = createFrameEmitter({
    send: (_id, msg) => sent.push(msg),
    extractGrid: () => grid('a', 'b'),
  });
  assert.strictEqual(em2.onKeyframeReq('s', { clientId: 'viewer-b' }), true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].targetClientId, 'viewer-b');
  assert.strictEqual(sent[0].baseSeq, 0);
});
test('a newly attached client also echoes its request token via a keyframe-req to its own delivery', () => {
  const h = harness([grid('a', 'b')]);
  assert.strictEqual(h.em.noteClientAttached('s', 'viewer-b', { socketGeneration: 1 }), true);
  const baseline = h.sent.find(frame => frame.targetClientId === 'viewer-b');
  h.em.onAck('s', baseline.seq, { clientId: 'viewer-b', socketGeneration: 1 });
  h.advance(20);
  assert.strictEqual(h.em.onKeyframeReq('s', {
    clientId: 'viewer-b', socketGeneration: 1, requestToken: 'switch-gap:18',
  }), true);
  const recovered = h.sent.at(-1);
  assert.strictEqual(recovered.baseSeq, 0);
  assert.strictEqual(recovered.targetClientId, 'viewer-b');
  assert.strictEqual(recovered.requestToken, 'switch-gap:18');
});
test('dimension changes force a baseSeq 0 keyframe even when rows are text-identical', () => {
  const g = [
    { cols: 10, rows: 2, rowAnsi: ['a', 'b'], cursor: { row: 2, col: 1, visible: true } },
    { cols: 12, rows: 2, rowAnsi: ['a', 'b'], cursor: { row: 2, col: 1, visible: true } },
  ];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1);
  h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true);
  const f = h.sent[1];
  assert.strictEqual(f.baseSeq, 0, 'dimension drift resets the diff base');
  assert.strictEqual(f.cols, 12);
  assert.ok(f.ansiPatch.includes('\x1b[1;1H') && f.ansiPatch.includes('\x1b[2;1H'), 'full repaint emitted');
});
test('restore-applied resets the baseline and emits a forced keyframe', () => {
  const g = [grid('a', 'b')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  assert.strictEqual(h.em.onRestoreApplied('s', { deferIfBlank: false, clientId: C1.clientId, socketGeneration: C1.socketGeneration }), true);
  const f = h.sent[1];
  assert.strictEqual(f.baseSeq, 0, 'snapshot acceptance resets the diff base');
  assert.ok(f.ansiPatch.includes('\x1b[1;1H') && f.ansiPatch.includes('\x1b[2;1H'), 'forced keyframe repaint emitted');
});
test('client-scoped restore issues a fresh baseline for that viewer without repainting other viewers', () => {
  const g = [grid('a', 'b')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);

  assert.strictEqual(h.em.onRestoreApplied('s', {
    deferIfBlank: false,
    clientRestoreSeq: 1,
    clientId: 'client-a',
  }), false, 'client-a has no delivery -- restore-applied never creates one');
  assert.equal(h.sent.length, 1, 'no repaint for any OTHER viewer either');

  assert.strictEqual(h.em.noteClientAttached('s', 'client-a', { socketGeneration: 0 }), true);
  const clientABaseline = h.sent.at(-1);
  assert.equal(clientABaseline.targetClientId, 'client-a');
  h.em.onAck('s', clientABaseline.seq, { clientId: 'client-a', socketGeneration: 0 });

  h.sent.length = 0;
  // clientRestoreSeq 2, not 1: the earlier no-delivery attempt above already recorded seq 1 in
  // the session's restoreClients ledger (that bookkeeping happens before the delivery-exists
  // check), so a same-or-lower seq here would be rejected as stale/duplicate.
  assert.strictEqual(h.em.onRestoreApplied('s', {
    deferIfBlank: false,
    clientRestoreSeq: 2,
    clientId: 'client-a',
  }), true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].baseSeq, 0);
  assert.equal(h.sent[0].targetClientId, 'client-a');
  assert.equal(deliveryState(h.em, C1).ackedSeq, 1, 'c1\'s baseline is untouched');
});
test('restore-applied accepts a newer restore sequence and rejects a stale one', () => {
  const g = [grid('a', 'b')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  assert.strictEqual(h.em.noteClientAttached('s', 'client-a', { socketGeneration: 0 }), true);
  h.em.onAck('s', h.sent.at(-1).seq, { clientId: 'client-a', socketGeneration: 0 });
  h.sent.length = 0;

  assert.strictEqual(h.em.onRestoreApplied('s', {
    deferIfBlank: false,
    clientRestoreSeq: 7,
    clientId: 'client-a',
    socketGeneration: 0,
  }), true);
  assert.equal(h.sent.length, 1);

  assert.strictEqual(h.em.onRestoreApplied('s', {
    deferIfBlank: false,
    clientRestoreSeq: 8,
    clientId: 'client-a',
    socketGeneration: 0,
  }), true, 'a separately applied newer snapshot resets its client-local diff base');
  assert.strictEqual(h.em.onRestoreApplied('s', {
    deferIfBlank: false,
    clientRestoreSeq: 6,
    clientId: 'client-a',
    socketGeneration: 0,
  }), false, 'an older restore acknowledgement cannot reset a newer baseline');
  assert.equal(h.sent.length, 2);

  assert.strictEqual(h.em.noteClientAttached('s', 'client-b', { socketGeneration: 0 }), true);
  h.em.onAck('s', h.sent.at(-1).seq, { clientId: 'client-b', socketGeneration: 0 });
  assert.strictEqual(h.em.onRestoreApplied('s', {
    deferIfBlank: false,
    clientRestoreSeq: 1,
    clientId: 'client-b',
    socketGeneration: 0,
  }), true, 'a second viewer gets its own post-restore keyframe');
});
test('forced keyframe after baseRow advance streams recovered rows before repainting', () => {
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const grids = [gB(['a', 'b', 'c'], 0), gB(['x', 'y', 'z'], 5)];
  const calls = [];
  const h = harness(grids, {
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return ['tail-1', 'tail-2']; },
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0, scrollOutMax: 2 },
  });
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1);
  assert.strictEqual(h.em.onKeyframeReq('s', {}), true);
  assert.deepStrictEqual(calls, [[3, 2]], 'forced recovery fetches the capped scrolled-out tail');
  assert.strictEqual(h.sent[1].baseSeq, 0, 'frame is still a full keyframe');
  assert.ok(h.sent[1].ansiPatch.includes('3 rows elided'), 'loss is made visible');
  assert.ok(h.sent[1].ansiPatch.includes('tail-1') && h.sent[1].ansiPatch.includes('tail-2'), 'recovered rows are streamed');
  assert.ok(h.sent[1].ansiPatch.includes('\x1b[1;1H\x1b[0m\x1b[2K'), 'current viewport is cleared from scratch');
  assert.ok(h.sent[1].ansiPatch.includes('\x1b[1;1H\x1b[0mx'), 'current viewport is repainted after the clear pass');
});
test('restore-applied keyframe suppresses scroll-out recovery to avoid duplicating snapshot history', () => {
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const grids = [gB(['a', 'b', 'c'], 0), gB(['x', 'y', 'z'], 5)];
  const calls = [];
  const h = harness(grids, {
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return ['tail-1', 'tail-2']; },
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0, scrollOutMax: 2 },
  });
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1);
  assert.strictEqual(h.em.onRestoreApplied('s', { deferIfBlank: false, clientId: C1.clientId, socketGeneration: C1.socketGeneration }), true);
  assert.deepStrictEqual(calls, [], 'restore reset does not stream rows already covered by the snapshot');
  assert.strictEqual(h.sent[1].baseSeq, 0);
  assert.ok(!h.sent[1].ansiPatch.includes('rows elided'));
  assert.ok(!h.sent[1].ansiPatch.includes('tail-1'));
});
test('cold forced keyframe with no acked baseline does not manufacture scroll-out recovery', () => {
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const sent = [];
  const calls = [];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => gB(['x', 'y', 'z'], 5),
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return ['tail-1', 'tail-2']; },
    now: () => 1000,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0, scrollOutMax: 2 },
  });
  assert.strictEqual(em.noteClientAttached('s', C1.clientId, { socketGeneration: C1.socketGeneration }), true);
  assert.deepStrictEqual(calls, [], 'no witnessed baseline means no rows to recover');
  assert.strictEqual(sent[0].baseSeq, 0);
  assert.ok(!sent[0].ansiPatch.includes('rows elided'));
});
test('burst scroll-out kill switch disables burst recovery and visible elision', () => {
  const gB = (rows, baseRow) => ({ cols: 10, rows: rows.length, rowAnsi: rows, baseRow, cursor: { row: 1, col: 1, visible: true } });
  const grids = [gB(['a', 'b', 'c'], 0), gB(['x', 'y', 'z'], 5)];
  const calls = [];
  const h = harness(grids, {
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return ['tail-1', 'tail-2']; },
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
    scrollOutMax: 2,
    burstScrollOutEnabled: false,
  });
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1);
  assert.strictEqual(h.em.onMirrorUpdated('s', { bypassRate: true }), true);
  assert.deepStrictEqual(calls, [], 'burst fetch is disabled');
  assert.ok(!h.sent[1].ansiPatch.includes('rows elided'), 'no explicit burst elision when the kill switch is off');
  assert.ok(h.sent[1].ansiPatch.includes('x') && h.sent[1].ansiPatch.includes('z'), 'falls back to repainting the current viewport');
});
test('bypassRate: a changed grid within minInterval STILL emits (worker debounce paced it), but no-change still sends nothing', () => {
  const g = [grid('a'), grid('a', 'b')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});                 // seq 1 keyframe
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(3);                     // only 3ms < 16ms floor, but content changed
  // Without bypass this is gated (asserted elsewhere); with bypass the settled frame must get through.
  assert.strictEqual(h.em.onMirrorUpdated('s', { bypassRate: true }), true);
  assert.strictEqual(h.sent.length, 2);
  assert.strictEqual(h.sent[1].seq, 2);
  h.em.onAck('s', 2, C1);
  // bypassRate does NOT mean "send unconditionally": an unchanged grid still emits nothing.
  h.advance(1);
  assert.strictEqual(h.em.onMirrorUpdated('s', { bypassRate: true }), false);
  assert.strictEqual(h.sent.length, 2);
});
test('echoedThroughSeq is carried onto the frame', () => {
  const h = harness([grid('a')]);
  h.em.onMirrorUpdated('s', { echoedThroughSeq: 42 });
  assert.strictEqual(h.sent[0].echoedThroughSeq, 42);
});
// Three emit paths build a frame WITHOUT passing the caller's ctx through --
// the ack catch-up, the lost-ack sweep recovery and the forced restore-applied keyframe. Because
// the worker's frame-sent acknowledgement (server.js `if (!echoed) return [];`) only fires for a
// frame that names the echoed seq, a held keystroke's echo was never attributed to the frame that
// actually carried it. Each of those three emits must stamp the session's own latest echoed seq.
test('every emit path stamps the session latest echoed seq (ack catch-up, sweep recovery, restore-applied)', () => {
  const g = [grid('a', 'x'), grid('a', 'y'), grid('a', 'z')];
  // `windowFrames: 1` is the smallest legal window (the emitter's documented test override): it keeps
  // this test on the ack CATCH-UP path it is about, rather than letting seq 2 go out immediately.
  const h = harness(g, { windowFrames: 1 });
  h.em.onMirrorUpdated('s', { echoedThroughSeq: 7 });   // seq 1 in flight, echo 7
  assert.strictEqual(h.sent[0].echoedThroughSeq, 7);

  // (i) ack catch-up: the mirror advanced to echo 9 while seq 1 was still in flight.
  h.setGrid(1); h.advance(20);
  h.em.onMirrorUpdated('s', { echoedThroughSeq: 9 });    // coalesced behind seq 1 -> dirty
  assert.strictEqual(h.sent.length, 1);
  assert.strictEqual(h.em.onAck('s', 1, C1), true);
  assert.strictEqual(h.sent.length, 2);
  assert.strictEqual(h.sent[1].echoedThroughSeq, 9, 'ack catch-up carries the latest echoed seq');

  // (ii) sweep recovery: seq 2 is lost; the mirror moved on to echo 12 meanwhile.
  h.setGrid(2); h.advance(20);
  h.em.onMirrorUpdated('s', { echoedThroughSeq: 12 });   // coalesced while seq 2 in flight
  assert.strictEqual(h.sent.length, 2);
  h.advance(4000);
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 1);
  assert.strictEqual(h.sent[2].echoedThroughSeq, 12, 'sweep recovery carries the latest echoed seq');

  // (iii) restore-applied forced keyframe.
  assert.strictEqual(h.em.onRestoreApplied('s', { ...C1, clientRestoreSeq: 1 }), true);
  assert.strictEqual(h.sent[3].echoedThroughSeq, 12, 'restore-applied keyframe carries the latest echoed seq');
});
// One report per MATCHED ack carrying both legs of the in-flight frame's round
// trip -- the host leg measured here from the injected `now`, the main leg passed straight through
// from the server's ledger lookup. Diagnostics only: an unmatched seq reports nothing, and a
// throwing hook must not break the ack.
// The reported `windowFrames` is the emitter's own window size (was hardcoded 1 while the
// delivery had exactly one slot). The expected value is the exported constant, never a literal.
test('onAcked reports exactly one matched ack with both round-trip legs and the window size', () => {
  const seen = [];
  const h = harness([grid('a', 'x'), grid('a', 'y')], { onAcked: (id, info) => seen.push({ id, ...info }) });
  h.em.onMirrorUpdated('s', {});                 // seq 1 in flight at t = 1000

  // Unmatched seq: the guard returns before anything is reported.
  assert.strictEqual(h.em.onAck('s', 99, { ...C1, mainRttMs: 5 }), false);
  assert.deepStrictEqual(seen, [], 'an unmatched seq reports nothing');

  h.advance(37);
  assert.strictEqual(h.em.onAck('s', 1, { ...C1, mainRttMs: 12 }), false, 'nothing dirty -> ack applied, no catch-up');
  assert.strictEqual(seen.length, 1);
  assert.deepStrictEqual(seen[0], {
    id: 's', seq: 1, clientId: 'c1', socketGeneration: 1,
    hostRttMs: 37, mainRttMs: 12, windowFrames: STATE_SYNC_WINDOW_FRAMES,
  });

  // A re-delivered/stale ack for the same seq is no longer in flight -> reported exactly once.
  assert.strictEqual(h.em.onAck('s', 1, C1), false);
  assert.strictEqual(seen.length, 1, 'a stale ack for an already-retired seq reports nothing');

  // No mainRttMs on ctx (a server that had no ledger evidence) reads as the -1 sentinel.
  h.setGrid(1); h.advance(20);
  h.em.onMirrorUpdated('s', {});                 // seq 2 in flight
  h.advance(9);
  h.em.onAck('s', 2, C1);
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(seen[1].seq, 2);
  assert.strictEqual(seen[1].hostRttMs, 9);
  assert.strictEqual(seen[1].mainRttMs, -1, 'an absent main leg is -1, never a fabricated 0');
});
test('a throwing onAcked never breaks the ack path', () => {
  const h = harness([grid('a', 'x'), grid('a', 'y')], {
    onAcked: () => { throw new Error('diagnostics boom'); },
    windowFrames: 1,   // Keep the refused-then-catch-up shape this test is about
  });
  h.em.onMirrorUpdated('s', {});                 // seq 1 in flight
  h.setGrid(1); h.advance(5);
  h.em.onMirrorUpdated('s', {});                 // coalesced -> dirty
  assert.strictEqual(h.em.onAck('s', 1, C1), true, 'the dirty catch-up still emitted');
  assert.strictEqual(deliveryState(h.em).ackedSeq, 1, 'the ack still advanced the diff base');
  assert.strictEqual(h.sent.length, 2);
});
// REWRITTEN from the single-slot contract. The sweep now keys on the OLDEST window
// entry (not "the one slot"), clears the WHOLE window and re-sends once, forced -- a keyframe, since
// nothing was ever acknowledged. The resend mints a NEW seq, so its own ACK is unambiguous and samples.
test('sweepStalledInFlight: the OLDEST entry past stallMs clears the whole window and re-sends the latest state', () => {
  const g = [grid('a', 'x'), grid('a', 'y'), grid('a', 'z')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});                 // seq 1 in flight at t=1000; ack never arrives
  h.setGrid(1); h.advance(20);
  h.em.onMirrorUpdated('s', {});                 // seq 2 at t=1020 (window has room)
  h.setGrid(2); h.advance(20);
  h.em.onMirrorUpdated('s', {});                 // seq 3 at t=1040
  assert.strictEqual(h.sent.length, 3);

  // Not yet stale: the OLDEST entry (seq 1, t=1000) is only 2940 ms old.
  h.advance(2900);
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 0, 'a young window is not swept');
  assert.strictEqual(h.sent.length, 3);

  // Past stallMs for the oldest entry: clear the WHOLE window and re-send once, forced.
  h.advance(100);
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 1, 'one delivery swept');
  assert.strictEqual(h.sent.length, 4);
  const f = h.sent[3];
  assert.strictEqual(f.baseSeq, 0, 'recovery frame is a full keyframe (nothing was ever acknowledged)');
  assert.strictEqual(f.keyframe, true);
  assert.ok(f.ansiPatch.includes('\x1b[1;1H') && f.ansiPatch.includes('\x1b[2;1H'), 'full repaint');
  assert.ok(f.ansiPatch.includes('z'), 'repaints the LATEST grid, not the stale in-flight one');
  const st = deliveryState(h.em);
  assert.strictEqual(st.inFlight.length, 1, 'the stale entries are gone; only the resend is in flight');
  assert.strictEqual(st.inFlight[0].seq, f.seq);
  assert.strictEqual(st.ackedSeq, 0, 'diff base NOT advanced by the sweep (no apply was ever confirmed)');
  assert.strictEqual((st.ackedGrid.rowAnsi || []).length, 0, 'ackedGrid stays empty until a real ack');

  // Karn: the re-emit is a NEW seq (no seq is ever re-sent), so its ack samples exactly once.
  const samplesBefore = st.rttSamples;
  h.em.onAck('s', f.seq, C1);
  assert.strictEqual(st.rttSamples, samplesBefore + 1, 'the re-emit (a new seq) samples the RTT once');
  assert.strictEqual(st.ackedSeq, f.seq, 'but its ack does retire the window');
  assert.strictEqual(st.inFlight.length, 0);
});
test('sweepStalledInFlight: a delivery that never acks accumulates sweepResends, and an ack resets it to 0', () => {
  const g = [grid('a', 'x'), grid('a', 'y'), grid('a', 'z'), grid('a', 'w')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {}); // seq 1, in flight; never acked

  h.advance(3001);
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 1, 'sweep 1');
  h.setGrid(1);
  h.advance(3001);
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 1, 'sweep 2');
  h.setGrid(2);
  h.advance(3001);
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 1, 'sweep 3');

  const [row] = h.em.listStalledSessions(h.now(), { stallMs: 3000 });
  assert.ok(row, 'the still-unacked delivery is reported as stalled');
  assert.strictEqual(row.sweepResends, 3, 'three sweep re-emits, none acked');

  const stAfterSweeps = deliveryState(h.em);
  h.em.onAck('s', stAfterSweeps.inFlightSeq, C1);
  assert.strictEqual(deliveryState(h.em).sweepResends, 0, 'a real ack resets the sweep-resend counter');
});
test('sweepStalledInFlight: a stall on a session with NO viewers re-sends nothing and owes a keyframe', () => {
  const h = hiddenStallHarness();
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000, hasViewers: () => false }), 0);
  assert.strictEqual(h.sent.length, 1, 'nothing re-sent to a hidden session');
  const st = deliveryState(h.em);
  assert.strictEqual(st.sweepResends || 0, 0);
  assert.strictEqual(st.inFlightSeq, 0, 'in-flight slot cleared');
  assert.strictEqual(st.owedKeyframe, true, 'next emit is a keyframe');
  // Regaining a viewer forces exactly one keyframe.
  h.em.onKeyframeReq('s', C1);
  assert.strictEqual(h.sent.length, 2, 'exactly one forced keyframe on regain');
  assert.strictEqual(h.sent[1].baseSeq, 0);
});
test('sweepStalledInFlight: hasViewers true behaves like the lost-ack sweep', () => {
  const h = hiddenStallHarness();
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000, hasViewers: () => true }), 1);
  assert.strictEqual(h.sent.length, 2);
  assert.strictEqual(h.sent[1].baseSeq, 0, 'forced keyframe');
  assert.strictEqual(deliveryState(h.em).sweepResends, 1);
});
test('headless-term-service wires the stalled sweep to mirror visibility', () => {
  const src = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(require('node:path').join(__dirname, '../lib/headless-term-service.js')));
  const call = src.slice(src.indexOf('sweepStalledInFlight('), src.indexOf('sweepStalledInFlight(') + 250);
  assert.ok(/hasViewers/.test(call) && /_mirrorVisibility/.test(call), 'sweep passes hasViewers from _mirrorVisibility');
});
test('sweepStalledInFlight: sessions with no in-flight frame (idle or acked) are never swept', () => {
  const h = harness([grid('a', 'b')]);
  h.em.onMirrorUpdated('s', {});                 // seq 1 in flight
  h.em.onAck('s', 1, C1);                        // acked → no longer in flight
  h.advance(10000);
  assert.strictEqual(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000 }), 0, 'acked delivery not swept');
  assert.strictEqual(h.sent.length, 1, 'no spurious recovery frame');
});
// Ack-stall visibility: sweepStalledInFlight recovers ONE stuck frame by re-arming inFlightAt
// on every sweep — a session whose client mirror is permanently dead (no ack EVER lands) hides
// behind that recovery loop forever unless something separately tracks "no ack in a long time".
// listStalledSessions is that separate, read-only query (production incident: 10+
// minutes frozen with zero console output).


test('listStalledSessions: a healthy acking delivery is never flagged', () => {
  const h = harness([grid('a', 'x'), grid('a', 'y')]);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.advance(60_000);
  assert.deepStrictEqual(h.em.listStalledSessions(h.now(), { stallMs: 1000 }), []);
});
test('listStalledSessions: a session that never emitted anything is never flagged', () => {
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => grid('a'),
    now: () => 61_000,
  });
  // A session whose clients map is empty is never stalled -- there is no delivery to
  // attach here at all (the old test relied on a session existing with zero clients).
  assert.deepStrictEqual(em.listStalledSessions(61_000, { stallMs: 1000 }), []);
});
test('listStalledSessions: freshly emitted / freshly acked deliveries are not flagged before 3x stallMs', () => {
  const h = harness([grid('a', 'x')]);
  h.em.onMirrorUpdated('s', {}); // in flight, no ack yet
  h.advance(2000); // < 3x stallMs(1000)
  assert.deepStrictEqual(h.em.listStalledSessions(h.now(), { stallMs: 1000 }), []);
});
test('listStalledSessions: an ack resets the stall clock, so a freshly-unacked frame is not immediately flagged', () => {
  const h = harness([grid('a', 'x'), grid('a', 'y')]);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.advance(500);
  h.setGrid(1); h.em.onMirrorUpdated('s', {}); // seq 2 sent, unacked
  h.advance(500); // only 1s total since the seq-1 ack — well under 3x stallMs(1000)=3000
  assert.deepStrictEqual(h.em.listStalledSessions(h.now(), { stallMs: 1000 }), [], 'not yet 3x stallMs since the last ack');
});
test('listStalledSessions: invalid stallMs returns an empty list', () => {
  const h = harness([grid('a')]);
  h.em.onMirrorUpdated('s', {});
  h.advance(60_000);
  assert.deepStrictEqual(h.em.listStalledSessions(h.now(), {}), []);
  assert.deepStrictEqual(h.em.listStalledSessions(h.now(), { stallMs: 0 }), []);
});
test('cursor-only move (rows identical) STILL emits a frame so the client advances the cursor', () => {
  const g = [gridCur({ row: 1, col: 3, visible: true }, 'hi'), gridCur({ row: 1, col: 4, visible: true }, 'hi')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});                 // seq 1 keyframe
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(20);                    // same rows ('hi'), cursor col 3 → 4 (a space typed)
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), true, 'cursor move emits a frame');
  const f = h.sent[1];
  assert.strictEqual(f.seq, 2);
  assert.deepStrictEqual(f.cursor, { row: 1, col: 4, visible: true }, 'carries the advanced cursor');
  assert.ok(!/\x1b\[\d+;1H/.test(f.ansiPatch), 'no row rewrites — cursor-only frame');
});
test('truly unchanged (same rows AND same cursor) still emits nothing', () => {
  const cur = { row: 1, col: 3, visible: true };
  const g = [gridCur(cur, 'hi'), gridCur(cur, 'hi')];
  const h = harness(g);
  h.em.onMirrorUpdated('s', {});
  h.em.onAck('s', 1, C1);
  h.setGrid(1); h.advance(20);
  assert.strictEqual(h.em.onMirrorUpdated('s', {}), false, 'identical grid + cursor ⇒ nothing to send');
  assert.strictEqual(h.sent.length, 1);
});
