'use strict';
// Review: the frame emitter's DIRECT
// burst scroll-out branch (computeAnsiPatch with scrolledOutElidedCount) paints the elision marker
// into the patch but, before this fix, never set `scrollbackElidedCount` on the frame -- only the
// deferred/pending branch did. The client's `scrollback-elided` beacon keys on that field
// (public/js/state-sync-client.js applyFrame), so a server-painted marker left no diagnostic at all.
// This test pins: a mirror baseRow jump larger than the viewport, with the scrolled-out rows only
// partly recoverable, emits ONE frame whose patch carries the marker AND whose
// `scrollbackElidedCount` equals the rows the marker says were elided.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');

const grid = (baseRow, ...rows) => ({
  cols: 10, rows: rows.length, baseRow, rowAnsi: rows, cursor: { row: 1, col: 1, visible: true },
});

const CLIENT = { clientId: 'viewer', socketGeneration: 1 };

function harness(scriptedGrids, extractScrolledOutRows) {
  const sent = [];
  let t = 1000;
  let gi = 0;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => scriptedGrids[Math.min(gi, scriptedGrids.length - 1)],
    extractScrolledOutRows,
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
    scrollOutMax: 2,
    burstScrollOutEnabled: true,
  });
  return { em, sent, setGrid: (i) => { gi = i; }, advance: (ms) => { t += ms; } };
}

// A frame is minted only from a per-viewer delivery. `attach()` produces the initial
// keyframe (equivalent to the old clientId-less `onMirrorUpdated` first call); subsequent acks
// must name that same delivery.
function attach(h) {
  assert.equal(h.em.noteClientAttached('s', CLIENT.clientId, { socketGeneration: CLIENT.socketGeneration }), true);
  return h.sent[h.sent.length - 1];
}
function ack(h, seq) {
  return h.em.onAck('s', seq, CLIENT);
}
function mirrorUpdate(h, opts) {
  return h.em.onMirrorUpdated('s', opts);
}

test('direct burst scroll-out: the frame that paints the elision marker also reports scrollbackElidedCount', () => {
  // 3-row viewport; the mirror then jumps baseRow by 10 (>= rows) with only scrollOutMax=2 rows
  // recoverable -> 8 rows elided in THIS frame's patch.
  const h = harness([grid(0, 'a', 'b', 'c'), grid(10, 'x', 'y', 'z')], () => ['r8', 'r9']);
  const baseline = attach(h);
  assert.equal(baseline.baseSeq, 0);
  ack(h, baseline.seq); // this delivery's own ack -> ackedGrid = keyframe grid

  h.setGrid(1);
  h.advance(100);
  assert.equal(mirrorUpdate(h, { bypassRate: true }), true);
  const frame = h.sent[h.sent.length - 1];
  assert.notEqual(frame.seq, baseline.seq);
  assert.match(String(frame.ansiPatch), /8 rows elided/, 'the patch paints the server-authored marker');
  assert.equal(frame.scrollbackElidedCount, 8, 'the frame reports the rows its own patch elided');
});

// The measured bug -- once the MIRROR's own scrollback (a fixed
// capacity, independent of the client) is full, the OLD bare-buffer-relative baseRow
// stalled at a constant value, so `delta = nextBase - prevBase` went to 0 forever and no
// scroll-out rows / elision markers ever reached the client again. The fix makes baseRow
// mirror-lifetime-ABSOLUTE so it keeps growing past that cap; this pins the emitter side
// of the contract: as long as baseRow keeps advancing, extractScrolledOutRows keeps being
// asked for the newly-scrolled-out absolute range, and every resulting frame carries
// EITHER the recovered row content OR a `scrollbackElidedCount` marker -- never neither
// (which is exactly the silent-loss bug: content vanishes with no witness at all).
test('baseRow keeps growing past a fake mirror cap and every frame carries scroll-out rows or scrollbackElidedCount', () => {
  const CAP = 5; // fake mirror capacity: only the newest CAP absolute rows are ever resident
  let pushed = 3; // absolute rows produced so far (matches the first grid's baseRow + rows)
  const extractScrolledOutRows = (id, startAbs, count) => {
    const rawTrimTotal = Math.max(0, pushed - CAP); // mirrors mirror-raw-trim-tracker.js's math
    const bufStart = Math.max(0, startAbs - rawTrimTotal);
    const bufEnd = Math.min(CAP, startAbs + count - rawTrimTotal);
    if (bufEnd <= bufStart) return [];
    return Array.from({ length: bufEnd - bufStart }, (_, i) => `recovered${bufStart + i}`);
  };
  const steps = 6;
  const grids = [grid(0, 'a', 'b', 'c')];
  for (let i = 1; i <= steps; i += 1) {
    pushed += 20; // each step's baseRow jump is well past CAP -- the mirror keeps "trimming"
    grids.push(grid(pushed, `x${i}`, `y${i}`, `z${i}`));
  }
  const h = harness(grids, extractScrolledOutRows);
  const baseline = attach(h);
  assert.ok(baseline, 'keyframe emits');
  ack(h, baseline.seq);

  for (let i = 1; i <= steps; i += 1) {
    h.setGrid(i);
    h.advance(100);
    assert.equal(mirrorUpdate(h, { bypassRate: true }), true, `step ${i} must emit a frame`);
    const frame = h.sent[h.sent.length - 1];
    const elided = Number(frame.scrollbackElidedCount || 0);
    const patch = String(frame.ansiPatch || '');
    const carriesRecovery = elided > 0 || /recovered\d+/.test(patch) || /rows elided/.test(patch);
    assert.ok(carriesRecovery,
      `step ${i}: baseRow advanced from a growing mirror-lifetime-absolute value, so this frame must carry recovered rows or an elided count -- got scrollbackElidedCount=${frame.scrollbackElidedCount}, patch=${patch}`);
    ack(h, frame.seq);
  }
});

test('no elision -> no scrollbackElidedCount field on the frame', () => {
  const h = harness([grid(0, 'a', 'b', 'c'), grid(1, 'b', 'c', 'd')], () => ['a']);
  const baseline = attach(h);
  assert.ok(baseline);
  ack(h, baseline.seq);
  h.setGrid(1);
  h.advance(100);
  assert.equal(mirrorUpdate(h, { bypassRate: true }), true);
  const frame = h.sent[h.sent.length - 1];
  assert.equal(frame.scrollbackElidedCount, undefined);
  assert.doesNotMatch(String(frame.ansiPatch), /rows elided/);
});

// Pipelined deltas:
// with several frames unacked, each frame reports ONLY the scroll-out it carries. A
// later frame (here: one cursor move, no new scroll) emitted while the eliding frame is still
// unacked must not re-advertise its elision -- the client draws one marker per frame that reports
// scrollbackElidedCount > 0, so an inherited count would paint a duplicate marker.
test('pipelined: a frame sent while an eliding frame is unacked reports no inherited elision or rows', () => {
  const moved = { ...grid(10, 'x', 'y', 'z'), cursor: { row: 2, col: 3, visible: true } };
  const h = harness([grid(0, 'a', 'b', 'c'), grid(10, 'x', 'y', 'z'), moved], () => ['r8', 'r9']);
  const baseline = attach(h);
  ack(h, baseline.seq);

  h.setGrid(1);
  h.advance(100);
  assert.equal(mirrorUpdate(h, {}), true);
  const eliding = h.sent.at(-1);
  assert.equal(eliding.scrollbackElidedCount, 8, 'the burst frame reports its own elision');

  h.setGrid(2);
  h.advance(100);
  assert.equal(mirrorUpdate(h, {}), true, 'emitted at once while the eliding frame is unacked');
  const next = h.sent.at(-1);
  assert.equal(next.baseSeq, eliding.seq, 'a delta on the still-unacked eliding frame');
  assert.equal(next.scrollbackElidedCount, undefined, 'no inherited elision count');
  assert.equal(next.scrollbackRowCount, undefined, 'no inherited scroll-out rows');
  assert.doesNotMatch(String(next.ansiPatch), /rows elided/, 'no second marker painted');

  assert.equal(ack(h, next.seq), false, 'the cumulative ack retires both frames');
});
