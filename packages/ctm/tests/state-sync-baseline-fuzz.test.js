'use strict';

// Seeded fuzz over
// 3 viewers exercising {mirror update, ack, superseded ack, late ack from a retired delivery,
// detach, reattach, reserve/activate, keyframe-req, nack} against the REAL host emitter and the
// REAL browser rule (`stateSyncFrameAction`). Invariants:
//   - every frame a viewer actually APPLIES has baseSeq === that viewer's own committed baseline
// (never a value borrowed from another viewer or a stale lifetime);
//   - no two frames (across any delivery, any lifetime) ever share a seq;
//   - no emit is ever observed from a session with zero live deliveries.
// Bounded to run under 2s; prints the seed on failure so a red run is reproducible.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { stateSyncFrameAction } = require('../public/js/state-sync-client');

// A tiny deterministic PRNG (mulberry32) so a failure is reproducible from just the printed seed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const grid = (text) => ({ cols: 10, rows: 1, rowAnsi: [String(text)], cursor: { row: 1, col: 1, visible: true } });

function runFuzz(seed, steps) {
  const rand = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  const sessionId = 's';
  const viewerIds = ['v1', 'v2', 'v3'];
  let t = 0;
  let gridCounter = 0;
  const sent = [];
  const seenSeqs = new Set();
  const em = createFrameEmitter({
    send: (id, msg) => {
      const session = em._stateForTest(id);
      assert.ok(session && session.clients.size > 0, `emit observed from a session with zero deliveries (seed ${seed})`);
      assert.equal(seenSeqs.has(msg.seq), false, `seq ${msg.seq} reused (seed ${seed})`);
      seenSeqs.add(msg.seq);
      sent.push(msg);
    },
    refuseKeyframe: () => {},
    extractGrid: () => grid('g' + gridCounter),
    now: () => t,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });

  // Per-viewer generation counter (bumps on reattach, modelling a real socket reconnect) and the
  // viewer's own committed baseline (what a real browser would hold after `commitBaseline`).
  const viewer = {};
  for (const id of viewerIds) viewer[id] = { generation: 1, attached: false, baseline: 0, framesSeen: [] };

  function attach(id) {
    const v = viewer[id];
    t += 1;
    const before = sent.length;
    em.noteClientAttached(sessionId, id, { socketGeneration: v.generation });
    v.attached = true;
    observeNewFrames(id, before);
  }

  function detach(id) {
    const v = viewer[id];
    if (!v.attached) return;
    em.noteClientDetached(sessionId, id, { socketGeneration: v.generation });
    v.attached = false;
    v.generation += 1; // next attach is a new socket generation
    v.baseline = 0; // a fresh generation never inherits a prior generation's committed baseline
  }

  function observeNewFrames(id, fromIndex) {
    const v = viewer[id];
    for (let i = fromIndex; i < sent.length; i += 1) {
      const frame = sent[i];
      if (frame.targetClientId !== id) continue;
      const action = stateSyncFrameAction(v.baseline, frame);
      if (action === 'apply') {
        // A keyframe (baseSeq 0) always applies unconditionally -- that IS the recovery path,
        // not a violation. Only a DELTA's baseSeq must equal the viewer's own committed
        // baseline; that is the actual invariant (never another viewer's, never a
        // stale lifetime's).
        if (frame.baseSeq !== 0) {
          assert.equal(frame.baseSeq, v.baseline,
            `viewer ${id} applied a delta whose baseSeq did not match its own committed baseline (seed ${seed})`);
        }
        v.baseline = frame.seq;
        v.framesSeen.push(frame.seq);
        // A real client only ACKs what it actually applied.
        em.onAck(sessionId, frame.seq, {
          clientId: id, socketGeneration: v.generation,
          contentVerified: true, gridRevision: frame.gridRevision, surfaceEpoch: frame.surface?.epoch,
        });
      }
      // 'request-keyframe' is exactly the discipline: the viewer never applies a
      // frame whose dependency it never committed -- nothing else to assert here.
    }
  }

  const actions = [
    'mirror-update', 'ack', 'superseded-ack', 'late-ack-retired', 'detach', 'reattach',
    'reserve-activate', 'keyframe-req',
  ];

  for (let step = 0; step < steps; step += 1) {
    t += 1;
    const action = pick(actions);
    const id = pick(viewerIds);
    const v = viewer[id];
    switch (action) {
      case 'mirror-update': {
        gridCounter += 1;
        const before = sent.length;
        em.onMirrorUpdated(sessionId, {});
        for (const vid of viewerIds) observeNewFrames(vid, before);
        break;
      }
      case 'ack': {
        if (!v.attached || v.framesSeen.length === 0) break;
        const seq = pick(v.framesSeen);
        em.onAck(sessionId, seq, { clientId: id, socketGeneration: v.generation });
        break;
      }
      case 'superseded-ack': {
        if (!v.attached) break;
        em.onAck(sessionId, v.baseline || 1, {
          clientId: id, socketGeneration: v.generation, disposition: 'superseded',
        });
        break;
      }
      case 'late-ack-retired': {
        // An ack naming a RETIRED generation of this viewer (or an entirely unknown one) --
        // must always be a no-op.
        const staleGeneration = Math.max(0, v.generation - 1);
        const accepted = em.onAck(sessionId, 1, { clientId: id, socketGeneration: staleGeneration });
        if (staleGeneration !== v.generation) assert.equal(accepted, false, `stale-generation ack accepted (seed ${seed})`);
        break;
      }
      case 'detach': {
        detach(id);
        break;
      }
      case 'reattach': {
        if (v.attached) break;
        const before = sent.length;
        attach(id);
        break;
      }
      case 'reserve-activate': {
        if (v.attached) break;
        const reservation = em.reserveBootstrap(sessionId, { clientId: id, socketGeneration: v.generation });
        if (!reservation) break;
        const before = sent.length;
        const activated = em.activateBootstrap(sessionId, {
          clientId: id, socketGeneration: v.generation, baseSeq: reservation.baseSeq,
        });
        if (activated) {
          v.attached = true;
          v.baseline = reservation.baseSeq;
          v.framesSeen.push(reservation.baseSeq);
        }
        observeNewFrames(id, before);
        break;
      }
      case 'keyframe-req': {
        const before = sent.length;
        em.onKeyframeReq(sessionId, v.attached ? { clientId: id, socketGeneration: v.generation } : {});
        for (const vid of viewerIds) observeNewFrames(vid, before);
        break;
      }
      default:
        break;
    }
    // sweepStalledInFlight occasionally, to exercise the lost-ack recovery path too.
    if (step % 37 === 0) em.sweepStalledInFlight(t, { stallMs: 50 });
  }
}

test('10,000-step seeded fuzz holds the baseline invariants across 3 viewers', () => {
  const seed = 1234567;
  try {
    runFuzz(seed, 10000);
  } catch (err) {
    err.message = `${err.message} (rerun with seed ${seed} to reproduce)`;
    throw err;
  }
});

// noteUndeliverable's noAudience/
// ackSuppressed latches are deleted -- ANY drop reason simply clears in flight and leaves the
// delivery dirty (a delta drop) or owing a keyframe (a keyframe drop); it must NEVER make the
// emitter diff a future frame against anything but the last grid the client actually acked, and
// it must never permanently gag emission -- the very next mirror update always tries again.
function runDropDispositionFuzz(seed, steps) {
  const rand = mulberry32(seed);
  const dropReasons = ['client-hidden', 'backpressure', 'hard-close', 'invalid-baseline', 'restore-hold'];
  const sessionId = 's';
  let t = 0;
  let gridCounter = 0;
  let lastMirrorText = 'g0';
  const sentGridText = new Map(); // seq -> the mirror text in effect at send time
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => { sentGridText.set(msg.seq, lastMirrorText); sent.push(msg); },
    refuseKeyframe: () => {},
    extractGrid: () => grid(lastMirrorText),
    now: () => t,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });

  let generation = 1;
  em.noteClientAttached(sessionId, 'v1', { socketGeneration: generation });
  let appliedGridText = null;
  const pendingAcks = []; // out-of-order interleave: hold some acks back a few steps
  const state = () => em._stateForTest(sessionId).clients.get(JSON.stringify(['v1', generation])).state;

  function ackFrame(msg) {
    em.onAck(sessionId, msg.seq, {
      clientId: 'v1', socketGeneration: generation, contentVerified: true,
      gridRevision: msg.gridRevision, surfaceEpoch: msg.surface?.epoch,
    });
    appliedGridText = sentGridText.get(msg.seq);
  }

  for (let step = 0; step < steps; step += 1) {
    t += 20; // past the ~16ms interactive rate floor every step
    gridCounter += 1;
    lastMirrorText = 'g' + gridCounter;
    const before = sent.length;
    em.onMirrorUpdated(sessionId, {});
    const justSent = sent.slice(before);
    for (const msg of justSent) {
      if (step % 3 === 0) {
        const reason = dropReasons[Math.floor(rand() * dropReasons.length)];
        em.noteUndeliverable(sessionId, { clientId: 'v1', socketGeneration: generation, seq: msg.seq, reason });
        // A drop must never block the very next mirror update from emitting immediately -- no
        // permanent gag, no waiting on an ack to unlatch anything.
        t += 20;
        gridCounter += 1;
        lastMirrorText = 'g' + gridCounter;
        const beforeRetry = sent.length;
        em.onMirrorUpdated(sessionId, {});
        assert.ok(sent.length > beforeRetry,
          `a drop (${reason}) blocked the immediately-following mirror update at step ${step} (seed ${seed})`);
      } else if (rand() < 0.5) {
        ackFrame(msg); // immediate ack
      } else {
        pendingAcks.push(msg); // hold back -- acked a few steps later, out of order
      }
    }
    // Flush a held-back ack out of order every few steps (not necessarily FIFO).
    if (pendingAcks.length > 0 && step % 5 === 0) {
      const idx = Math.floor(rand() * pendingAcks.length);
      ackFrame(pendingAcks.splice(idx, 1)[0]);
    }
    // One socket-generation bump mid-run: a real reconnect. The old delivery is retired and a
    // fresh one bootstraps a keyframe against the CURRENT mirror.
    if (step === Math.floor(steps / 2)) {
      em.noteClientDetached(sessionId, 'v1', { socketGeneration: generation });
      generation += 1;
      const beforeReattach = sent.length;
      em.noteClientAttached(sessionId, 'v1', { socketGeneration: generation });
      const bootstrap = sent[sent.length - 1];
      if (bootstrap && sent.length > beforeReattach) ackFrame(bootstrap);
      pendingAcks.length = 0; // the retired generation's outstanding frames are moot
    }
    assert.ok(Number.isFinite(state().inFlightSeq), `delivery state corrupted at step ${step} (seed ${seed})`);
  }

  // Drain every remaining held-back ack, then force one final keyframe catch-up so a real client
  // recovering from its drops ends up fully caught up with the CURRENT mirror -- the property under
  // test is that this is reachable at all (never permanently wedged by a non-audience drop reason).
  while (pendingAcks.length > 0) ackFrame(pendingAcks.pop());
  const beforeFinal = sent.length;
  em.onKeyframeReq(sessionId, { clientId: 'v1', socketGeneration: generation });
  const finalFrame = sent[sent.length - 1];
  if (sent.length > beforeFinal) ackFrame(finalFrame);
  else if (state().inFlightSeq) ackFrame({ seq: state().inFlightSeq, gridRevision: state().inFlightGridRevision, surface: { epoch: state().inFlightSurfaceEpoch } });

  assert.equal(appliedGridText, lastMirrorText,
    `client's final applied grid ('${appliedGridText}') did not converge to the mirror's final grid ('${lastMirrorText}') (seed ${seed})`);
}

test('500-step fuzz — every 3rd frame dropped with a random reason, out-of-order interleaved acks, one socket-generation bump ⇒ never permanently gagged, client converges to the current mirror', () => {
  const seed = 42424242;
  try {
    runDropDispositionFuzz(seed, 500);
  } catch (err) {
    err.message = `${err.message} (rerun with seed ${seed} to reproduce)`;
    throw err;
  }
});
