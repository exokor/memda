'use strict';

// noteUndeliverable is the fan-out's
// backpressure-skip feedback. Pipelined-deltas: with a window, frames after a dropped one were
// diffed against it, so ANY drop (delta or keyframe) drops that frame and every later one from the
// window and owes ONE keyframe; earlier frames still reach the client in order. The notice must
// name the dropped seq (every production sender does: server.js restore-hold / projection-error /
// send-error). The chaos judge proves this converges 500/500.
//
// This file replaces the pre-reset "drop disposition" suite: noAudience/ackSuppressed/
// stallRecoveriesWithoutAck/lastDropReason/dropRetryAt-sweep-reoffer are all deleted along with
// the suppression mechanism they served.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');

const grid = (text) => ({ cols: 10, rows: 1, rowAnsi: [String(text)], cursor: { row: 1, col: 1, visible: true } });

function makeEmitter() {
  let t = 0;
  let gridCounter = 0;
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => { sent.push(msg); },
    extractGrid: () => grid('g' + gridCounter),
    now: () => t,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  return { em, sent, advance: (ms) => { t += ms; }, bumpGrid: () => { gridCounter += 1; }, now: () => t };
}

test('delta-after-skipped-delta: a dropped DELTA owes one keyframe and the next mirror update re-emits it immediately', () => {
  const { em, sent, advance, bumpGrid } = makeEmitter();
  const sessionId = 's1';
  em.noteClientAttached(sessionId, 'c1', { socketGeneration: 1 });
  const state = Array.from(em._stateForTest(sessionId).clients.values())[0].state;
  const bootstrap = sent[sent.length - 1];
  em.onAck(sessionId, bootstrap.seq, { clientId: 'c1', socketGeneration: 1 });
  assert.equal(state.ackedSeq, bootstrap.seq);

  advance(20);
  bumpGrid();
  em.onMirrorUpdated(sessionId, {});
  const first = sent[sent.length - 1];
  assert.equal(state.inFlightSeq, first.seq);
  assert.equal(first.baseSeq, bootstrap.seq, 'a normal delta against the acked baseline');

  advance(20);
  const cleared = em.noteUndeliverable(sessionId, { clientId: 'c1', socketGeneration: 1, seq: first.seq, wasKeyframe: false });
  assert.equal(cleared, true);
  assert.equal(state.inFlight.length, 0, 'the dropped frame left the window');
  assert.equal(state.inFlightSeq, 0, 'nothing older was in flight');
  assert.equal(state.owedKeyframe, true, 'any drop owes one keyframe (later frames would build on it)');
  assert.equal(state.ackedSeq, bootstrap.seq, 'the drop never advanced the acked baseline');

  advance(20);
  bumpGrid();
  const beforeNext = sent.length;
  em.onMirrorUpdated(sessionId, {});
  assert.equal(sent.length, beforeNext + 1, 'the very next mirror update re-emits immediately, no wait for a stall timer');
  const second = sent[sent.length - 1];
  assert.equal(second.baseSeq, 0, 'the owed keyframe');
  assert.equal(second.keyframe, true, 'a full repaint, so no later frame builds on the dropped one');
  assert.equal(state.owedKeyframe, false, 'served -- no longer owed');
});

test('keyframe-owed-after-skipped-keyframe: a dropped KEYFRAME owes one -- the next emit is forced to a full repaint', () => {
  const { em, sent, advance, bumpGrid } = makeEmitter();
  const sessionId = 's2';
  em.noteClientAttached(sessionId, 'c1', { socketGeneration: 1 });
  const state = Array.from(em._stateForTest(sessionId).clients.values())[0].state;
  const bootstrap = sent[sent.length - 1];
  assert.equal(bootstrap.keyframe, true, 'the cold-attach baseline is a keyframe');

  // The bootstrap keyframe itself never left the wire (fan-out backpressure skip).
  const cleared = em.noteUndeliverable(sessionId, { clientId: 'c1', socketGeneration: 1, seq: bootstrap.seq, wasKeyframe: true });
  assert.equal(cleared, true);
  assert.equal(state.inFlightSeq, 0);
  assert.equal(state.owedKeyframe, true, 'a dropped keyframe owes one');
  assert.equal(state.ackedSeq, 0, 'still no committed baseline -- the keyframe never arrived');

  advance(20);
  bumpGrid();
  const beforeNext = sent.length;
  em.onMirrorUpdated(sessionId, {});
  assert.equal(sent.length, beforeNext + 1);
  const recovered = sent[sent.length - 1];
  assert.equal(recovered.keyframe, true, 'the owed keyframe is served, not an ordinary delta');
  assert.equal(recovered.baseSeq, 0);
  assert.equal(state.owedKeyframe, false, 'served -- no longer owed');
});

// A skip notice names the seq it is about (headless-term-service.js
// forwards `msg.seq` from the fan-out's admission report verbatim). A notice that names an OLDER
// seq than whatever is in flight NOW is stale/reordered -- the frame it is about already left
// (or was itself already cleared by a later event), so it must be a no-op, never touching the
// CURRENT in-flight frame.
test('a stale undeliverable notice (older seq than the current in-flight frame) is ignored', () => {
  const { em, sent, advance, bumpGrid } = makeEmitter();
  const sessionId = 's3';
  em.noteClientAttached(sessionId, 'c1', { socketGeneration: 1 });
  const state = Array.from(em._stateForTest(sessionId).clients.values())[0].state;
  const first = sent[sent.length - 1];
  em.onAck(sessionId, first.seq, { clientId: 'c1', socketGeneration: 1 });

  advance(20);
  bumpGrid();
  em.onMirrorUpdated(sessionId, {});
  const second = sent[sent.length - 1];
  assert.equal(state.inFlightSeq, second.seq, 'seq 2 is now the current in-flight frame');

  // A stale notice for the OLD (already acked) seq 1 must not touch the NEW in-flight frame.
  const cleared = em.noteUndeliverable(sessionId, {
    clientId: 'c1', socketGeneration: 1, seq: first.seq, wasKeyframe: false,
  });
  assert.equal(cleared, false, 'a notice naming a seq that is no longer in flight is a no-op');
  assert.equal(state.inFlightSeq, second.seq, 'the current in-flight frame is untouched');
  assert.equal(state.owedKeyframe, false);

  // A notice naming the CURRENT in-flight seq is still honored.
  const clearedCurrent = em.noteUndeliverable(sessionId, {
    clientId: 'c1', socketGeneration: 1, seq: second.seq, wasKeyframe: false,
  });
  assert.equal(clearedCurrent, true);
  assert.equal(state.inFlightSeq, 0, 'the correctly-named current frame IS cleared');
});
