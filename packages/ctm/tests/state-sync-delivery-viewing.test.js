'use strict';

// The emitter stops streaming frames to a delivery whose page no longer views the session,
// and every ack the emitter ignores becomes visible.
//
// Root cause being pinned here: `onMirrorUpdated` used to emit to EVERY attached delivery, and
// `sweepStalledInFlight` decided "hidden" per SESSION (`opts.hasViewers(id)`). A hub-relay delivery
// whose page had switched to another session therefore filled its 8-frame window and was re-keyframed
// every 3 s forever, with nothing ever acking.
//
// Everything runs against production source with an INJECTED clock and a fake grid: no wall-clock
// sleeps (clock-free / H-rules). The per-delivery viewing predicate is the production one, built from
// the REAL key helper `functions1._stateSyncViewerKey`; the test must run through the real wiring
// helper, not a test copy. The emitter's own deliveryKey is a different shape
// (JSON.stringify([clientId, gen])), so the two are never compared as strings.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createFrameEmitter } = require(path.resolve(__dirname, '..', 'lib', 'state-sync', 'frame-emitter.js'));
const functions1 = require(path.resolve(__dirname, '..', 'lib', 'headless-term-service', 'parts', '01-functions.js'));

const SESSION = 'sess-view-1';
// Made-up identities only: one delivery that views the session, one hub-style delivery that does not.
const VIEWING = { clientId: 'client-viewing-a', socketGeneration: 1 };
const NON_VIEWING = { clientId: 'client-hub-b', socketGeneration: 2 };
const BLANK_GRID = { cols: 20, rows: 2, rowAnsi: ['', ''], cursor: { row: 1, col: 1, visible: true } };
const grid = (row) => ({ cols: 20, rows: 2, rowAnsi: ['header', row], cursor: { row: 2, col: 1, visible: true } });
const STALL_MS = 3000;
const SWEEP_STEP_MS = 3001;

// The production wiring expression (lib/headless-term-service/init/01.js), verbatim in shape: the
// viewer set is keyed by `_stateSyncViewerKey`, never by the emitter's deliveryKey.
function productionViewingDep(viewers) {
  return (id, clientId, socketGeneration) =>
    !!viewers.get(id)?.has(functions1._stateSyncViewerKey(clientId, socketGeneration));
}

/** Injected-clock harness. `viewers` (a Map<sessionId, Set<viewerKey>>) drives the viewing dep. */
function harness({ viewers, grids, withDep = true } = {}) {
  const sent = [];
  let t = 1000;
  let gi = -1; // -1 = the blank-at-home grid the deliveries attach against (no emit, dirty only)
  const series = grids || [grid('a')];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => (gi < 0 ? BLANK_GRID : series[Math.min(gi, series.length - 1)]),
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
    ...(withDep ? { isDeliveryViewing: productionViewingDep(viewers) } : {}),
  });
  return {
    em, sent, viewers,
    setGrid: (i) => { gi = i; },
    advance: (ms) => { t += ms; },
    now: () => t,
    state: (client) => em._stateForTest(SESSION).clients
      .get(JSON.stringify([client.clientId, client.socketGeneration])).state,
  };
}

function framesTo(sent, client, from = 0) {
  return sent.slice(from).filter((frame) => frame.targetClientId === client.clientId
    && Number(frame.targetSocketGeneration) === client.socketGeneration);
}

/** Two deliveries attached on a blank mirror: no emit, so frame counts start at zero for both. */
function attachBoth(h) {
  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration });
  h.em.noteClientAttached(SESSION, NON_VIEWING.clientId, { socketGeneration: NON_VIEWING.socketGeneration });
}
function viewerSetWith(...clients) {
  const set = new Set(clients.map((c) => functions1._stateSyncViewerKey(c.clientId, c.socketGeneration)));
  return new Map([[SESSION, set]]);
}

// ---------------------------------------------------------------------------------------------
// 50 mirror updates and 10 sweeps send the non-viewing delivery NOTHING
// ---------------------------------------------------------------------------------------------

test('50 mirror updates + 10 stalls past the sweep send 0 frames to the non-viewing delivery', () => {
  const grids = [grid('v0'), grid('v1'), grid('v2'), grid('v3')];
  const viewers = viewerSetWith(VIEWING);
  const h = harness({ viewers, grids });
  attachBoth(h);
  assert.equal(h.sent.length, 0, 'a blank-mirror attach emits nothing for either delivery');

  // 50 updates. The viewing delivery acks each frame it receives (so its own window keeps flowing);
  // the non-viewing one must stay silent no matter what.
  for (let i = 1; i <= 50; i += 1) {
    h.setGrid(i % 4);
    h.advance(20);
    h.em.onMirrorUpdated(SESSION, {});
    const lastForViewing = framesTo(h.sent, VIEWING).at(-1);
    if (lastForViewing) h.em.onAck(SESSION, lastForViewing.seq, VIEWING);
  }
  const beforeSweeps = h.sent.length;
  const viewingFrames = framesTo(h.sent, VIEWING).length;
  assert.ok(viewingFrames > 0, `the viewing delivery streamed (${viewingFrames} frames)`);
  assert.equal(framesTo(h.sent, NON_VIEWING).length, 0, 'no frame was ever minted for the non-viewing delivery');

  // One unacked frame left in flight for the viewing delivery, then 10 sweeps past the stall.
  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  let sweeps = 0;
  for (let i = 0; i < 10; i += 1) {
    h.advance(SWEEP_STEP_MS);
    sweeps += h.em.sweepStalledInFlight(h.now(), { stallMs: STALL_MS, hasViewers: () => true });
    h.setGrid(i % 4);
  }
  assert.ok(sweeps >= 10, `the viewing delivery was re-keyframed by every sweep (${sweeps})`);
  assert.ok(h.sent.length > beforeSweeps, 'the viewing delivery received the sweep re-emits');
  assert.equal(framesTo(h.sent, NON_VIEWING).length, 0,
    'ten sweeps past the stall still mint 0 frames for a delivery that does not view the session');
  assert.equal(h.state(NON_VIEWING).owedKeyframe, true, 'the non-viewing delivery owes a keyframe instead');
  assert.equal(h.state(NON_VIEWING).sweepResends || 0, 0, 'no resend counter is inflated for a hidden delivery');
});

// ---------------------------------------------------------------------------------------------
// Gaining the view forces exactly ONE keyframe, then deltas resume
// ---------------------------------------------------------------------------------------------

test('gaining set-viewing forces exactly one keyframe to that delivery, then deltas', () => {
  const grids = [grid('g0'), grid('g1'), grid('g2')];
  const viewers = viewerSetWith(VIEWING);
  const h = harness({ viewers, grids });
  attachBoth(h);

  h.setGrid(0);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  assert.equal(framesTo(h.sent, NON_VIEWING).length, 0, 'still nothing while it does not view');

  // The server's set-viewing gain path: the viewer set is updated, then onKeyframeReq is issued for
  // the gained delivery (lib/headless-term-service/parts/03-functions.js).
  const mark = h.sent.length;
  viewers.set(SESSION, new Set([...viewers.get(SESSION), functions1._stateSyncViewerKey(NON_VIEWING.clientId, NON_VIEWING.socketGeneration)]));
  h.em.onKeyframeReq(SESSION, NON_VIEWING);
  assert.equal(framesTo(h.sent, NON_VIEWING, mark).length, 1, 'exactly one frame on the gain');
  assert.equal(framesTo(h.sent, NON_VIEWING, mark)[0].keyframe, true, 'and it is a forced keyframe');
  assert.equal(framesTo(h.sent, NON_VIEWING, mark)[0].baseSeq, 0, 'a wire reset');

  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  h.setGrid(2);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  const after = framesTo(h.sent, NON_VIEWING, mark).slice(1);
  assert.equal(after.length, 2, 'deltas resume once the delivery views the session again');
  for (const frame of after) assert.equal(frame.keyframe, false, 'ordinary deltas, not keyframes');
});

// ---------------------------------------------------------------------------------------------
// The explicit paths are untouched
// ---------------------------------------------------------------------------------------------

test('onKeyframeReq for a NON-viewing delivery is still served', () => {
  const h = harness({ viewers: viewerSetWith(VIEWING), grids: [grid('k0')] });
  attachBoth(h);
  h.setGrid(0);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  assert.equal(framesTo(h.sent, NON_VIEWING).length, 0, 'the ordinary path is gated');

  const mark = h.sent.length;
  assert.equal(h.em.onKeyframeReq(SESSION, NON_VIEWING), true, 'the explicit request is never refused');
  const explicit = framesTo(h.sent, NON_VIEWING, mark);
  assert.equal(explicit.length, 1);
  assert.equal(explicit[0].keyframe, true);
});

test('noteClientAttached still ships its own baseline to a delivery that does not view yet', () => {
  const h = harness({ viewers: viewerSetWith(VIEWING), grids: [grid('b0')] });
  h.setGrid(0);
  // Attach against a NON-blank mirror: the baseline is an explicit path and must still go out.
  h.em.noteClientAttached(SESSION, NON_VIEWING.clientId, { socketGeneration: NON_VIEWING.socketGeneration });
  const baseline = framesTo(h.sent, NON_VIEWING);
  assert.equal(baseline.length, 1, 'the attach baseline is served even before any view declaration');
  assert.equal(baseline[0].keyframe, true);
});

// ---------------------------------------------------------------------------------------------
// Meta-test — with the dep OMITTED the wire is byte-for-byte unchanged
// ---------------------------------------------------------------------------------------------

test('meta: with isDeliveryViewing omitted, the frames sent equal the always-viewing run', () => {
  const grids = [grid('m0'), grid('m1'), grid('m2'), grid('m3')];
  const script = (h) => {
    attachBoth(h);
    for (let i = 1; i <= 12; i += 1) {
      h.setGrid(i % 4);
      h.advance(20);
      h.em.onMirrorUpdated(SESSION, {});
    }
    h.advance(SWEEP_STEP_MS);
    h.em.sweepStalledInFlight(h.now(), { stallMs: STALL_MS, hasViewers: () => true });
    h.em.onAck(SESSION, 1, VIEWING);
    return h.sent;
  };
  // No dep at all: every delivery counts as viewing (today's behaviour).
  const withoutDep = script(harness({ grids, withDep: false }));
  // The dep explicitly reporting "everything views": the same run, through the new code path.
  const explicitAllTrue = script(harness({ grids, viewers: viewerSetWith(VIEWING, NON_VIEWING) }));
  assert.ok(withoutDep.length > 0, 'the script really emitted frames');
  assert.deepEqual(withoutDep, explicitAllTrue,
    'omitting the dep must reproduce the wire exactly');
});

// ---------------------------------------------------------------------------------------------
// Ignored acks are counted and reported
// ---------------------------------------------------------------------------------------------

test('an ack naming a swept seq increments ignoredAcks and records lastIgnoredAckSeq', () => {
  const h = harness({ viewers: viewerSetWith(VIEWING), grids: [grid('i0'), grid('i1')] });
  attachBoth(h);
  h.setGrid(0);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  const sweptSeq = framesTo(h.sent, VIEWING).at(-1).seq;
  assert.equal(h.state(VIEWING).ignoredAcks, 0, 'nothing ignored yet');

  h.advance(SWEEP_STEP_MS);
  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: STALL_MS, hasViewers: () => true }), 1, 'the frame is recovered');
  assert.equal(h.state(VIEWING).inFlight.some((e) => e.seq === sweptSeq), false, 'the swept seq left the window');

  assert.equal(h.em.onAck(SESSION, sweptSeq, VIEWING), false, 'a stale ack retires nothing');
  assert.equal(h.state(VIEWING).ignoredAcks, 1, 'and is counted');
  assert.equal(h.state(VIEWING).lastIgnoredAckSeq, sweptSeq, 'with the seq it named');

  h.em.onAck(SESSION, sweptSeq, VIEWING);
  assert.equal(h.state(VIEWING).ignoredAcks, 2, 'repeat misses accumulate');
  // A zero seq names nothing and is not counted as a miss.
  h.em.onAck(SESSION, 0, VIEWING);
  assert.equal(h.state(VIEWING).ignoredAcks, 2);
});

test('an ack naming no delivery is counted on the session', () => {
  const h = harness({ viewers: viewerSetWith(VIEWING), grids: [grid('d0')] });
  attachBoth(h);
  h.setGrid(0);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  const session = h.em._stateForTest(SESSION);
  assert.equal(session.ignoredAckNoDelivery, 0);
  h.em.onAck(SESSION, 7, { clientId: 'ghost-client', socketGeneration: 9 });
  h.em.onAck(SESSION, 8, { clientId: 'ghost-client', socketGeneration: 9 });
  assert.equal(session.ignoredAckNoDelivery, 2, 'session-level, since there is no delivery state to hold it');
});

test('the ack-stall row carries ignoredAcks, lastIgnoredAckSeq and viewing', () => {
  const h = harness({ viewers: viewerSetWith(VIEWING), grids: [grid('r0'), grid('r1')] });
  attachBoth(h);
  h.setGrid(0);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  const seq = framesTo(h.sent, VIEWING).at(-1).seq;
  h.em.onAck(SESSION, seq + 500, VIEWING); // a seq that was never minted

  // Leave a frame in flight long enough for the stall row to fire (3x the ceiling).
  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  h.advance(STALL_MS * 3 + 1);
  const rows = h.em.listStalledSessions(h.now(), { stallMs: STALL_MS });
  const row = rows.find((r) => r.clientId === VIEWING.clientId);
  assert.ok(row, 'the viewing delivery has a stall row');
  assert.equal(row.ignoredAcks, 1);
  assert.equal(row.lastIgnoredAckSeq, seq + 500);
  assert.equal(row.viewing, true, 'this delivery still views the session');

  const hiddenRow = rows.find((r) => r.clientId === NON_VIEWING.clientId);
  assert.equal(hiddenRow, undefined, 'the non-viewing delivery has no in-flight frame, so no row -- which is the point');
});

// ---------------------------------------------------------------------------------------------
// The production wiring itself (the key shapes must never be compared directly)
// ---------------------------------------------------------------------------------------------

test('wiring: lib/headless-term-service wires isDeliveryViewing through _stateSyncViewerKey', () => {
  // Executes the SHIPPED wiring expression (the key shapes must never be compared
  // directly) against the real viewer-key helper and a viewer set shaped like case 'set-viewing'.
  const file = path.resolve(__dirname, '..', 'lib', 'headless-term-service', 'init', '01.js');
  const source = require('node:fs').readFileSync(file, 'utf8');
  const at = source.indexOf('isDeliveryViewing:');
  assert.ok(at > 0, 'the emitter dep is wired');
  const exprStart = at + 'isDeliveryViewing:'.length;
  const exprEnd = source.indexOf(',\n', source.indexOf('=>', exprStart));
  const expr = source.slice(exprStart, exprEnd).trim();
  const S = { _stateSyncViewers: new Map([['sess-a', new Set([functions1._stateSyncViewerKey('client-v', 7)])]]) };
  const isDeliveryViewing = require('node:vm').runInNewContext(`(${expr})`, { S, functions1 });
  assert.equal(isDeliveryViewing('sess-a', 'client-v', 7), true, 'the declared viewer delivery is viewing');
  assert.equal(isDeliveryViewing('sess-a', 'client-v', 8), false, 'another socket generation of the same client is not');
  assert.equal(isDeliveryViewing('sess-a', 'client-x', 7), false, 'a non-declared client is not');
  assert.equal(isDeliveryViewing('sess-b', 'client-v', 7), false, 'a session with no viewer set is not');
});
