'use strict';

// The shared-owner lineage this file used to pin (a keyframe-req resetting a SHARED baseline that every other
// viewer's delta was built on -- the root cause of the live fence loop) is deleted.
// A frame's tuple is minted from exactly one per-viewer delivery; a viewer needing a
// baseline gets a forced keyframe from ITS OWN delivery, never from a session-wide broadcast
// state that resets someone else's lineage. Two viewers A and B; A keeps ACKing and
// receiving deltas while B detaches/reattaches/requests keyframes; A's frames never carry
// baseSeq 0 except for A's own requests; B's ACKs never move A's ackedSeq.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { stateSyncFrameAction } = require('../public/js/state-sync-client');

// stateSyncFrameAction now reads the full committed tuple, not a bare seq number.
function frameToBaseline(frame, socketGeneration) {
  return { seq: frame.seq, gridRevision: frame.gridRevision, surfaceEpoch: frame.surface && frame.surface.epoch, socketGeneration };
}

const grid = (...rows) => ({ cols: 10, rows: rows.length, rowAnsi: rows, cursor: { row: 1, col: 1, visible: true } });

function harness(scriptedGrids) {
  const sent = [];
  let t = 1000;
  let gi = 0;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    refuseKeyframe: () => {},
    extractGrid: () => scriptedGrids[Math.min(gi, scriptedGrids.length - 1)],
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
  });
  return {
    em, sent,
    setGrid: (i) => { gi = i; },
    advance: (ms) => { t += ms; },
    framesFor: (clientId) => sent.filter((f) => f.targetClientId === clientId),
  };
}

function acknowledge(em, id, frame, clientId, socketGeneration) {
  return em.onAck(id, frame.seq, {
    clientId,
    socketGeneration,
    contentVerified: true,
    gridRevision: frame.gridRevision,
    surfaceEpoch: frame.surface && frame.surface.epoch,
  });
}

test('two independent viewers: B detaching/reattaching/requesting keyframes never resets A\'s lineage', () => {
  const h = harness([grid('a'), grid('b'), grid('c'), grid('d'), grid('e')]);
  const A = { clientId: 'viewer-a', socketGeneration: 1 };
  const B = { clientId: 'viewer-b', socketGeneration: 1 };
  let aBaseline = null;

  h.setGrid(0);
  assert.equal(h.em.noteClientAttached('s', A.clientId, { socketGeneration: A.socketGeneration }), true);
  assert.equal(h.em.noteClientAttached('s', B.clientId, { socketGeneration: B.socketGeneration }), true);
  const aFirst = h.framesFor(A.clientId).at(-1);
  const bFirst = h.framesFor(B.clientId).at(-1);
  assert.equal(stateSyncFrameAction(aBaseline, aFirst), 'apply');
  aBaseline = frameToBaseline(aFirst, A.socketGeneration);
  h.advance(20);
  assert.equal(acknowledge(h.em, 's', aFirst, A.clientId, A.socketGeneration), false);
  acknowledge(h.em, 's', bFirst, B.clientId, B.socketGeneration);

  // A keeps ACKing and receiving ordinary deltas.
  h.setGrid(1);
  h.advance(60);
  assert.equal(h.em.onMirrorUpdated('s', {}), true);
  const aDelta1 = h.framesFor(A.clientId).at(-1);
  assert.notEqual(aDelta1.baseSeq, 0, 'A\'s own delta is never a baseSeq-0 reset it did not ask for');
  assert.equal(stateSyncFrameAction(aBaseline, aDelta1), 'apply');
  aBaseline = frameToBaseline(aDelta1, A.socketGeneration);
  h.advance(20);
  acknowledge(h.em, 's', aDelta1, A.clientId, A.socketGeneration);

  // B detaches, reattaches, and asks for its own keyframes repeatedly -- none of it should ever
  // touch A's delivery.
  h.em.noteClientDetached('s', B.clientId, { socketGeneration: B.socketGeneration });
  assert.equal(h.em.onAck('s', bFirst.seq, { clientId: B.clientId, socketGeneration: B.socketGeneration }), false,
    'a stale ack from the retired delivery is a no-op');
  h.advance(20);
  assert.equal(h.em.noteClientAttached('s', B.clientId, { socketGeneration: B.socketGeneration }), true);
  const bReattach = h.framesFor(B.clientId).at(-1);
  acknowledge(h.em, 's', bReattach, B.clientId, B.socketGeneration);
  h.advance(20);
  assert.equal(h.em.onKeyframeReq('s', { clientId: B.clientId, socketGeneration: B.socketGeneration }), true);
  const bRecover = h.framesFor(B.clientId).at(-1);
  assert.equal(bRecover.baseSeq, 0, 'B\'s own request is a keyframe from ITS OWN delivery');
  acknowledge(h.em, 's', bRecover, B.clientId, B.socketGeneration);

  const aStateBefore = h.em._stateForTest('s').clients.get(JSON.stringify([A.clientId, A.socketGeneration])).state;
  assert.equal(aStateBefore.ackedSeq, aBaseline.seq, 'B\'s activity never moved A\'s ackedSeq');

  // A keeps going, still on its own uninterrupted lineage.
  h.setGrid(2);
  h.advance(60);
  assert.equal(h.em.onMirrorUpdated('s', {}), true);
  const aDelta2 = h.framesFor(A.clientId).at(-1);
  assert.notEqual(aDelta2.baseSeq, 0, 'A never observes a reset caused by B');
  assert.equal(stateSyncFrameAction(aBaseline, aDelta2), 'apply');
});

test('the requester gets its own keyframe -- a keyframe-req never resets any OTHER delivery', () => {
  const h = harness([grid('a'), grid('b')]);
  assert.equal(h.em.noteClientAttached('s', 'owner', { socketGeneration: 1 }), true);
  const ownerKeyframe = h.framesFor('owner').at(-1);
  acknowledge(h.em, 's', ownerKeyframe, 'owner', 1);

  assert.equal(h.em.noteClientAttached('s', 'other', { socketGeneration: 2 }), true);
  const otherKeyframe = h.framesFor('other').at(-1);
  acknowledge(h.em, 's', otherKeyframe, 'other', 2);

  h.advance(2000);
  assert.equal(h.em.onKeyframeReq('s', { clientId: 'other', socketGeneration: 2 }), true);
  const recovered = h.framesFor('other').at(-1);
  assert.equal(recovered.targetClientId, 'other', 'the keyframe is targeted at the requester');

  const ownerState = h.em._stateForTest('s').clients.get(JSON.stringify(['owner', 1])).state;
  assert.equal(ownerState.ackedSeq, ownerKeyframe.seq, 'the non-requesting delivery is untouched');
});

// A keyframe-req is ALWAYS served, never
// refused -- an unknown delivery (client not yet attached, from the emitter's point of view) is
// attached and then served its own fresh baseline, not guessed at with a shared/targeted fallback.
test('an unknown delivery is attached and served, never refused', () => {
  const sent = [];
  const em2 = createFrameEmitter({
    send: (_id, msg) => sent.push(msg),
    extractGrid: () => grid('a'),
  });
  assert.equal(em2.onKeyframeReq('s', { clientId: 'ghost', socketGeneration: 1 }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].targetClientId, 'ghost');
  assert.equal(sent[0].baseSeq, 0);
});

test('a registered viewer continues to receive an isolated delivery keyframe', () => {
  const h = harness([grid('a'), grid('b')]);
  let clientBaseline = null;
  assert.equal(h.em.noteClientAttached('s', 'viewer', { socketGeneration: 2 }), true);
  const attached = h.sent.at(-1);
  assert.equal(stateSyncFrameAction(clientBaseline, attached), 'apply');
  clientBaseline = frameToBaseline(attached, 2);
  acknowledge(h.em, 's', attached, 'viewer', 2);

  h.advance(2000);
  assert.equal(h.em.onKeyframeReq('s', { clientId: 'viewer', socketGeneration: 2 }), true);
  const recovered = h.sent.at(-1);
  assert.equal(recovered.targetClientId, 'viewer');
  assert.equal(recovered.targetSocketGeneration, 2);
  assert.equal(stateSyncFrameAction(clientBaseline, recovered), 'apply');
  clientBaseline = frameToBaseline(recovered, 2);
  h.advance(20);
  acknowledge(h.em, 's', recovered, 'viewer', 2);

  h.setGrid(1);
  h.advance(60);
  assert.equal(h.em.onMirrorUpdated('s'), true);
  const delta = h.sent.at(-1);
  assert.equal(delta.baseSeq, recovered.seq);
  assert.equal(stateSyncFrameAction(clientBaseline, delta), 'apply');
});
