'use strict';

// A frame the client refuses for its
// bootstrap gate stops occupying the delivery window.
//
// The live shape this pins: on a cold activation the browser reserves a bootstrap base and refuses
// every state-sync frame that arrives before it (public/js/terminal-bootstrap-client.js
// `validateDelta` -> 'gate-base'; public/js/terminal/runtime-16.js
// `_refuseStateSyncFrameForBootstrapGate` sends only a client-diag). The emitter never learned the
// frame was discarded, so it stayed in the 8-frame / 256 KiB unacked window and the user's own
// keystroke echo was refused 'window-full' until `sweepStalledInFlight` force-resent it after 3 s
// (841 bootstrap-gate keyframes in 24 h on a box; `lastAckAgeMs 9645`, `sweepResends 5` on the
// session being typed in).
//
// `frame-superseded` is the RELEASE-ONLY input that closes that loop: the client names the highest
// seq it threw away, and the delivery's window empties onto the last ACKED base — which is exactly
// what the client really holds, because its bootstrap base IS the recoverer.
//
// Everything below runs against production source with an injected clock and a fake grid: no
// wall-clock sleeps, no sockets, no DB.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createFrameEmitter } = require(path.resolve(__dirname, '..', 'lib', 'state-sync', 'frame-emitter.js'));
const stateSync = require(path.resolve(__dirname, '..', 'lib', 'ws', 'state-sync.js'));
const wsRouter = require(path.resolve(__dirname, '..', 'lib', 'ws-router.js'));
const workerState = require(path.resolve(__dirname, '..', 'lib', 'headless-term-service', 'state.js'));
const worker = require(path.resolve(__dirname, '..', 'lib', 'headless-term-service', 'parts', '03-functions.js'));

const SESSION = 'sess-bootstrap-gate';
const CLIENT = { clientId: 'client-1', socketGeneration: 3 };
const BLANK_GRID = { cols: 20, rows: 2, rowAnsi: ['', ''], cursor: { row: 1, col: 1, visible: true } };
const WINDOW_FRAMES = 8; // the production bound this test fills (lib/state-sync/frame-emitter.js)
const deliveryKey = (client) => JSON.stringify([client.clientId, client.socketGeneration]);
// Every step must differ from its predecessor in a row OR the cursor: the emitter deliberately
// refuses an emit whose rows + cursor are unchanged.
const gridAt = (i) => ({ cols: 20, rows: 2, rowAnsi: ['header', `row-${i}`], cursor: { row: 2, col: 1 + i, visible: true } });

/** Injected-clock harness over the production emitter (no sleeps, no timers). */
function harness() {
  const sent = [];
  const refused = [];
  const series = Array.from({ length: 32 }, (_, i) => gridAt(i));
  let gi = -1;
  let t = 1000;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => (gi < 0 ? BLANK_GRID : series[gi]),
    now: () => t,
    onRefused: (id, gate) => refused.push(gate),
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 25 },
  });
  const session = () => em._stateForTest(SESSION);
  return {
    em,
    sent,
    refused,
    series,
    session,
    state: () => session().clients.get(deliveryKey(CLIENT)).state,
    attach: () => em.noteClientAttached(SESSION, CLIENT.clientId, { socketGeneration: CLIENT.socketGeneration }),
    // One mirror update on grid `i`, with the clock stepped past the 16 ms interactive floor.
    step: (i) => { gi = i; t += 20; return em.onMirrorUpdated(SESSION, {}); },
  };
}

const seqsOf = (state) => state.inFlight.map((entry) => entry.seq);

// ---------------------------------------------------------------------------------------------
// The release empties the window, keeps the ACKED base, and rewinds the diff base
// ---------------------------------------------------------------------------------------------

test('a bootstrap-gate release frees the window and the next delta diffs against the ACKED base', () => {
  const h = harness();
  h.attach();
  assert.equal(h.sent.length, 0, 'a cold attach on a blank mirror ships nothing');
  for (let i = 0; i <= 4; i += 1) assert.equal(h.step(i), true, `emit #${i + 1}`);
  assert.deepEqual(seqsOf(h.state()), [1, 2, 3, 4, 5]);

  assert.equal(h.em.onAck(SESSION, 5, CLIENT), false, 'nothing dirty: the ack retires the window with no catch-up');
  const ackedGrid = h.state().ackedGrid;
  assert.equal(h.state().ackedSeq, 5);
  assert.equal(ackedGrid, h.series[4], 'the acked base is the frame seq 5 carried');

  assert.equal(h.step(5), true);
  assert.equal(h.step(6), true);
  assert.deepEqual(seqsOf(h.state()), [6, 7], 'seqs 6 and 7 are the frames the client refused');

  assert.equal(h.em.onSupersededByBootstrap(SESSION, { ...CLIENT, seq: 7 }), true);

  const st = h.state();
  assert.deepEqual(st.inFlight, [], 'the window empties');
  assert.equal(st.inFlightBytes, 0);
  assert.equal(st.inFlightSeq, 0, 'the derived oldest-entry fields are re-synced');
  assert.equal(st.ackedSeq, 5, 'ackedSeq never moves -- nothing was applied');
  assert.equal(st.ackedGrid, ackedGrid);
  assert.equal(st.sentSeq, 5, 'the diff base rewinds to the ACKED state');
  assert.equal(st.sentGrid, ackedGrid);
  assert.equal(st.sentGridRevision, 5);
  assert.equal(st.owedKeyframe, false, 'the bootstrap base is the recoverer: no keyframe is owed');
  assert.equal(st.dirty, true, 'the release makes the delivery due, and it stays lazy');
  assert.equal(st.supersededReleases, 1);
  assert.equal(st.lastSupersededSeq, 7);

  assert.equal(h.step(7), true, 'the next mirror update is emitted normally');
  const frame = h.sent[h.sent.length - 1];
  assert.equal(frame.seq, 8);
  assert.equal(frame.baseSeq, 5, 'the delta is diffed against what the client really holds');
  assert.equal(frame.keyframe, false);
});

test('(window-full): the update refused `window-full` is emitted on the release, not 3 s later', () => {
  const h = harness();
  h.attach();
  let i = 0;
  assert.equal(h.step(i), true);
  while (h.state().inFlight.length < WINDOW_FRAMES) {
    i += 1;
    assert.equal(h.step(i), true, `fill emit #${i + 1}`);
  }
  assert.deepEqual(h.refused, [], 'the window filled without a refusal');

  i += 1;
  assert.equal(h.step(i), false, 'a full window refuses the next update');
  assert.deepEqual(h.refused, ['window-full']);
  assert.equal(h.state().dirty, true, 'the refused update is held, not dropped');

  const oldest = h.state().inFlight[0].seq;
  assert.equal(h.em.onSupersededByBootstrap(SESSION, { ...CLIENT, seq: oldest }), true);
  i += 1;
  assert.equal(h.step(i), true, 'the held update is emitted on the release, with no sweep involved');
  assert.deepEqual(h.refused, ['window-full'], 'and nothing was refused again');
});

// ---------------------------------------------------------------------------------------------
// Nothing to release is not a release
// ---------------------------------------------------------------------------------------------

test('no delivery, an empty window, or nothing at/below the named seq → false, no state change', () => {
  const h = harness();
  assert.equal(h.em.onSupersededByBootstrap(SESSION, { ...CLIENT, seq: 3 }), false, 'unknown session');
  h.attach();
  assert.equal(h.state().inFlight.length, 0);
  assert.equal(h.em.onSupersededByBootstrap(SESSION, { ...CLIENT, seq: 3 }), false, 'empty window');

  assert.equal(h.step(0), true);
  assert.equal(h.step(1), true);
  assert.deepEqual(seqsOf(h.state()), [1, 2]);
  assert.equal(
    h.em.onSupersededByBootstrap(SESSION, { clientId: 'client-2', socketGeneration: 3, seq: 2 }),
    false,
    'a clientId/generation with no delivery releases nothing',
  );

  const snapshot = () => JSON.stringify({
    seqs: seqsOf(h.state()),
    ackedSeq: h.state().ackedSeq,
    sentSeq: h.state().sentSeq,
    sentGridRevision: h.state().sentGridRevision,
    releases: h.state().supersededReleases,
    lastSeq: h.state().lastSupersededSeq,
    dirty: h.state().dirty,
  });
  const before = snapshot();
  assert.equal(h.em.onSupersededByBootstrap(SESSION, { ...CLIENT, seq: 0 }), false, 'nothing in flight at or below seq 0');
  assert.equal(h.em.onSupersededByBootstrap(SESSION, { ...CLIENT, seq: -5 }), false, 'a negative seq names nothing');
  assert.equal(snapshot(), before, 'a refusal changes no delivery state');
});

// ---------------------------------------------------------------------------------------------
// A degenerate reservation still retires the delivery it would have replaced
// ---------------------------------------------------------------------------------------------

test('reserveBootstrap on a 0x0 grid returns null AND the old delivery for that key is gone', () => {
  const h = harness();
  h.attach();
  assert.equal(h.step(0), true);
  const key = deliveryKey(CLIENT);
  assert.equal(h.session().clients.has(key), true, 'the delivery exists before the reservation');

  const reservation = h.em.reserveBootstrap(SESSION, {
    clientId: CLIENT.clientId,
    socketGeneration: CLIENT.socketGeneration,
    gridOverride: { cols: 0, rows: 0, rowAnsi: [] },
  });
  assert.equal(reservation, null, 'a degenerate grid reserves nothing');
  assert.equal(h.session().clients.has(key), false, 'the release-only path still retires the old delivery');
  assert.equal(h.session().bootstrapReservations.has(key), false, 'and records no reservation');
});

test('(contrast): a live grid reserves, and still retires the delivery it replaces', () => {
  const h = harness();
  h.attach();
  assert.equal(h.step(0), true);
  const key = deliveryKey(CLIENT);

  const reservation = h.em.reserveBootstrap(SESSION, {
    clientId: CLIENT.clientId,
    socketGeneration: CLIENT.socketGeneration,
    gridOverride: h.series[3],
  });
  assert.equal(reservation.baseSeq, 1, 'the base seq draws from the session allocator (one frame was emitted)');
  assert.equal(h.session().bootstrapReservations.get(key).grid, h.series[3]);
  assert.equal(h.session().clients.has(key), false);
});

// ---------------------------------------------------------------------------------------------
// The WS receiver relays the socket's own identity to the worker
// ---------------------------------------------------------------------------------------------

test('the WS receiver relays frame-superseded with the socket identity, and drops malformed shapes', async () => {
  const posts = [];
  stateSync.configure({ headlessWorker: { postMessage: (message) => posts.push(message) } });
  const ctx = { ws: { clientId: 'client-1', socketGeneration: 4 } };

  stateSync.handleFrameSuperseded(ctx, { id: 'sess-a', seq: 9 });
  assert.deepEqual(posts, [{
    type: 'frame-superseded', sessionId: 'sess-a', seq: 9, clientId: 'client-1', socketGeneration: 4,
  }]);

  for (const bad of [
    { id: 42, seq: 1 },
    { id: '', seq: 1 },
    { id: undefined, seq: 1 },
    { id: 'sess-a', seq: 0 },
    { id: 'sess-a', seq: -1 },
    { id: 'sess-a' },
    { id: 'sess-a', seq: 'nope' },
    { id: 'sess-a', seq: Number.POSITIVE_INFINITY },
  ]) {
    stateSync.handleFrameSuperseded(ctx, bad);
  }
  assert.equal(posts.length, 1, 'only a string id with a finite seq > 0 is relayed');

  // ...and the SAME routing table that carries `ack` dispatches it (the registration the ws-golden
  // union records, and the reason the new type needs a golden regeneration).
  stateSync.register();
  const registered = wsRouter.listRegisteredWsTypes().map((entry) => entry.type);
  assert.ok(registered.includes('frame-superseded'), 'frame-superseded is registered on the ws router');
  assert.ok(registered.includes('ack'), 'sanity: the neighbouring ack type is registered too');
  assert.equal(await wsRouter.dispatchWs(ctx, { type: 'frame-superseded', id: 'sess-a', seq: 9 }), true);
  assert.equal(posts.length, 2, 'dispatch reached the same receiver');
});

// ---------------------------------------------------------------------------------------------
// The worker half: the switch routes it to the emitter, and the three dead input types stay no-ops
// ---------------------------------------------------------------------------------------------

test('the worker switch routes frame-superseded to the emitter and keeps receipt/nack/client-fault as no-ops', async () => {
  const calls = [];
  const savedTerminals = workerState.terminals;
  const savedEmitter = workerState._stateSyncEmitter;
  workerState.terminals = new Map([['sess-a', { staleEntry: true }]]);
  workerState._stateSyncEmitter = {
    // Only this one method exists on the stub: any OTHER call the switch makes for these types
    // (e.g. a resurrected onNack/noteReceipt) throws instead of passing quietly.
    onSupersededByBootstrap: (id, ctx) => { calls.push([id, ctx]); return true; },
  };
  try {
    await worker.handleMessage({
      type: 'frame-superseded', sessionId: 'sess-a', clientId: 'client-1', socketGeneration: 2, seq: 9,
    });
    assert.deepEqual(calls, [['sess-a', { clientId: 'client-1', socketGeneration: 2, seq: 9 }]]);

    calls.length = 0;
    await worker.handleMessage({
      type: 'frame-superseded', sessionId: 'sess-missing', clientId: 'client-1', socketGeneration: 2, seq: 9,
    });
    assert.deepEqual(calls, [], 'a session this worker does not host releases nothing');

    for (const type of ['frame-receipt', 'nack', 'client-fault']) {
      await worker.handleMessage({ type, sessionId: 'sess-a', seq: 9 });
    }
    assert.deepEqual(calls, [], 'the three retired input types stay no-ops');
  } finally {
    if (savedTerminals === undefined) delete workerState.terminals; else workerState.terminals = savedTerminals;
    if (savedEmitter === undefined) delete workerState._stateSyncEmitter; else workerState._stateSyncEmitter = savedEmitter;
  }
});

// A session may live on another machine reached through a hub. The hub forwards a
// mirror session's delivery credit to the owning box only for types in RELAY_TYPES, so the release
// must be a member (else the hub's local emitter, which has no delivery for a mirror, swallows it),
// and the per-hop rewrite must pass it through untouched, exactly like `ack`.
test('the hub relays frame-superseded to the owning box exactly like ack', () => {
  const helpers = require('../lib/remote-machine-link-helpers');
  assert.equal(helpers.RELAY_TYPES.has('frame-superseded'), true);
  assert.equal(helpers.RELAY_TYPES.has('ack'), true);
  if (typeof helpers._toBoxHop === 'function') {
    const release = { type: 'frame-superseded', id: 'sess-a', seq: 9 };
    assert.equal(helpers._toBoxHop({ boxSocketGeneration: 7 }, release), release, 'no socketGeneration -> forwarded verbatim');
  }
});
