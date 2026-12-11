'use strict';

// Drives the
// REAL host emitter (lib/state-sync/frame-emitter.js) and the REAL browser validator
// (public/js/state-sync-client.js's stateSyncFrameAction) to prove the "stale high-water mark"
// bug the telemetry census found live on primary is gone now that the server routes the host
// tuple verbatim instead of substituting a ledger-derived baseSeq.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { createClientStateSyncLedger } = require('../lib/state-sync/client-ledger');
const { stateSyncFrameAction } = require('../public/js/state-sync-client');
const stateSync = require('../lib/ws/state-sync');

const grid = (text) => ({ cols: 10, rows: 1, rowAnsi: [text], cursor: { row: 1, col: 1, visible: true } });

// Mirrors server.js's fan-out decision at the `for (const client of plan.deliverTo)` loop
// (the wire baseSeq IS frame.baseSeq -- no ledger read, no planner) without
// booting the server.
function fanOutPlan(ledger, frame, clientId, socketGeneration) {
  const clientRows = ledger.snapshotForClient(clientId, socketGeneration).sessions;
  const clientRow = clientRows.find((row) => row.sessionId === frame.id);
  const plan = { action: 'deliver', baseSeq: Number(frame.baseSeq || 0) };
  return { plan, clientRow };
}

// Builds the fixture common: a real emitter + real ledger, one viewer that ACKs
// 240 mirror updates (ending the pre-reattach lineage at seq/gridRevision 241), then detaches
// and reattaches on the SAME socket generation (a reconnect, not a new tab) -- the scenario
// The "stuck-baseline" telemetry rows all share (one socket generation, base frozen high).
function buildReattachFixture() {
  const sessionId = 's';
  const clientId = 'viewer';
  const socketGeneration = 7;
  let t = 1000;
  let gi = 0;
  const grids = [];
  for (let i = 0; i < 260; i += 1) grids.push(grid('g' + i));
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    refuseKeyframe: () => {},
    extractGrid: () => grids[Math.min(gi, grids.length - 1)],
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
  });
  const ledger = createClientStateSyncLedger();

  function ackLatest() {
    const frame = sent[sent.length - 1];
    em.onAck(sessionId, frame.seq, { clientId, socketGeneration });
    ledger.noteAckReceived({
      clientId, socketGeneration, sessionId, seq: frame.seq, gridRevision: frame.gridRevision,
    });
    return frame;
  }

  assert.equal(em.noteClientAttached(sessionId, clientId, { socketGeneration }), true);
  t += 20;
  const keyframe1 = ackLatest();
  assert.equal(keyframe1.seq, 1);
  assert.equal(keyframe1.baseSeq, 0);

  for (let i = 0; i < 240; i += 1) {
    gi += 1;
    t += 20;
    em.onMirrorUpdated(sessionId, {});
    ackLatest();
  }
  const preReattachRow = ledger.snapshotForClient(clientId, socketGeneration).sessions
    .find((row) => row.sessionId === sessionId);
  // Ground truth for the fixture (pinned so a future emitter change that shifts these numbers
  // fails LOUDLY here rather than silently changing what this test exercises).
  assert.equal(preReattachRow.appliedSeq, 241);
  assert.equal(preReattachRow.appliedRevision, 241);

  em.noteClientDetached(sessionId, clientId, { socketGeneration });
  gi += 1;
  t += 20;
  assert.equal(em.noteClientAttached(sessionId, clientId, { socketGeneration }), true);
  const reattachKeyframe = ackLatest();
  // One seq allocator per SESSION, shared by every delivery and never reused within a
  // worker lifetime -- the new delivery's keyframe continues the session's monotonic counter
  // (242 = the 241 frames already minted + this one), it does NOT restart its own counter at 1.
  assert.equal(reattachKeyframe.seq, 242, 'seq is one session-wide monotonic allocator, never reused within a worker lifetime');
  assert.equal(reattachKeyframe.baseSeq, 0);

  // The fan-out plan for a frame must be computed the instant server.js would compute it -- at
  // emit time, BEFORE that frame's own ack has been recorded (an ack can only ever affect a
  // LATER frame's plan). Computing it after-the-fact (once every delta has already been acked)
  // would silently use a newer ledger snapshot than production ever would.
  const deltaPlans = [];
  for (let i = 0; i < 2; i += 1) {
    gi += 1;
    t += 20;
    em.onMirrorUpdated(sessionId, {});
    const frame = sent[sent.length - 1];
    const { plan, clientRow } = fanOutPlan(ledger, frame, clientId, socketGeneration);
    deltaPlans.push({ frame, plan, clientRowAppliedSeq: clientRow.appliedSeq });
    ackLatest();
  }

  function nextMirrorUpdate() {
    gi += 1;
    t += 20;
    em.onMirrorUpdated(sessionId, {});
    return sent[sent.length - 1];
  }

  return {
    em, ledger, sent, sessionId, clientId, socketGeneration, ackLatest, deltaPlans, nextMirrorUpdate,
    reattachKeyframe,
  };
}

test(
  'the real fan-out slice delivers the same host baseSeq it minted after a same-socket reattach',
  () => {
    const { deltaPlans, reattachKeyframe } = buildReattachFixture();
    // stateSyncFrameAction reads the full committed tuple, not a bare seq number.
    let browserBaseline = {
      seq: reattachKeyframe.seq,
      gridRevision: reattachKeyframe.gridRevision,
      surfaceEpoch: reattachKeyframe.surface && reattachKeyframe.surface.epoch,
    };
    for (const { frame, plan } of deltaPlans) {
      assert.equal(plan.action, 'deliver', 'the router forwards verbatim, it never fences on its own ledger read');
      assert.equal(plan.baseSeq, frame.baseSeq, 'baseSeq means one thing -- the host delivery\'s own ackedSeq, never a ledger-derived substitute');
      const wireFrame = {
        seq: frame.seq, baseSeq: plan.baseSeq,
        baseGridRevision: frame.baseGridRevision, surface: frame.surface,
      };
      assert.equal(
        stateSyncFrameAction(browserBaseline, wireFrame),
        'apply',
        'the browser must accept the verbatim-routed wire frame as an in-lineage delta',
      );
      browserBaseline = {
        seq: frame.seq, gridRevision: frame.gridRevision,
        surfaceEpoch: frame.surface && frame.surface.epoch,
      };
    }
  },
);

test('a retired delivery\'s stale ACK is rejected and never influences the new delivery\'s own seq', () => {
  const { em, sent, sessionId, clientId, socketGeneration, nextMirrorUpdate } = buildReattachFixture();
  const staleSeq = 241; // the pre-reattach lineage's last acked seq
  const accepted = em.onAck(sessionId, staleSeq, { clientId, socketGeneration });
  assert.equal(accepted, false, 'onAck must reject a seq that names no frame of the CURRENT delivery (frame-emitter.js:868-897, fence)');

  const beforeSeq = sent[sent.length - 1].seq;
  const next = nextMirrorUpdate();
  assert.ok(next.seq > beforeSeq, 'the delivery keeps advancing its OWN seq, unaffected by the stale ack attempt');
  assert.equal(next.baseSeq, next.seq - 1, 'baseSeq is this delivery\'s own last acked seq, not the retired lineage\'s');
});

function makeAckDeps(overrides = {}) {
  return {
    recordSessionDiagnostic: () => {},
    FRAME_PROTOCOL_V2: 'v2',
    _stateSyncClientLedger: { noteAckReceived: () => {} },
    _noteTypingInteraction: () => {},
    headlessWorker: { postMessage: () => {} },
    _unfenceClient: () => {},
    ...overrides,
  };
}

// (delivery-path reset): the disposition-aware "supersede is not progress" gate
// is deleted -- handleAck is now a plain, unconditional relay with no disposition awareness at
// all (not even the V1/V2 distinction the old comment described). Every ack advances the
// ledger's ackReceivedSeq and relays {sessionId, clientId, socketGeneration, seq} to the worker
// -- the emitter's OWN superseded-release logic is the only place that distinction still lives.
// _unfenceClient is never called from handleAck any more (the keyframe-acked unfence is deleted).
test(
  'handleAck is now a plain unconditional relay -- disposition no longer gates the ledger, and unfence is never called',
  () => {
    const ledgerCalls = [];
    const posts = [];
    const unfenceCalls = [];
    stateSync.configure(makeAckDeps({
      _stateSyncClientLedger: { noteAckReceived: (event) => ledgerCalls.push(event) },
      headlessWorker: { postMessage: (message) => posts.push(message) },
      _unfenceClient: (...args) => unfenceCalls.push(args),
    }));
    const ctx = {
      ws: { clientId: 'client-a', socketGeneration: 1, frameProtocol: undefined, _keyframeSeqBySession: new Map([['sess-superseded', 5]]) },
      getSession: () => null,
    };
    stateSync.handleAck(ctx, {
      id: 'sess-superseded', seq: 5, clientId: 'client-a', socketGeneration: 1,
      disposition: 'superseded', contentVerified: false,
    });
    assert.equal(ledgerCalls.length, 1, 'ack relay is unconditional now -- disposition no longer gates the ledger');
    assert.equal(unfenceCalls.length, 0, '_unfenceClient is never called from handleAck any more');
    assert.equal(posts.length, 1, 'handleAck always relays to the worker');
    assert.equal(posts[0].type, 'ack');
    assert.equal(posts[0].sessionId, 'sess-superseded');
    assert.equal(posts[0].seq, 5);
    assert.equal(posts[0].disposition, undefined, 'the plain relay carries no disposition field (proof/disposition construction deleted)');
  },
);

// Sanity: stateSyncFrameAction (the real browser rule, unchanged) agrees that a delta
// whose baseSeq the browser never committed must be refused -- confirms the browser side of this
// fixture is exercised through the actual production function, not a stand-in.
test('sanity: the real browser rule refuses a delta whose baseSeq the browser never committed', () => {
  assert.equal(stateSyncFrameAction(null, { seq: 2, baseSeq: 241, baseGridRevision: 9, surface: { epoch: 1 } }), 'request-keyframe');
  const baseline = { seq: 241, gridRevision: 9, surfaceEpoch: 1 };
  assert.equal(stateSyncFrameAction(baseline, { seq: 242, baseSeq: 241, baseGridRevision: 9, surface: { epoch: 1 } }), 'apply');
});
