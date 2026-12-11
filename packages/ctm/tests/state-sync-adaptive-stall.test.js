'use strict';

// The lost-ack watchdog is sized from each delivery's OWN measured ack RTT
// (RFC 6298 SRTT/RTTVAR, 250 ms floor, today's 3000 ms as the ceiling) instead of one global
// 3 s constant swept every 1000 ms.
//
// Everything here runs against production source with an INJECTED clock: no wall-clock sleeps, no
// setTimeout — the sweep cadence is simulated by calling sweepStalledInFlight at successive
// injected timestamps. (Clock-free.)

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createFrameEmitter, noteAckRtt, stallMsFor } = require('../lib/state-sync/frame-emitter');

const C1 = { clientId: 'c1', socketGeneration: 1 };
const BLANK_GRID = { cols: 10, rows: 1, rowAnsi: [''], cursor: { row: 1, col: 1, visible: true } };
const grid = (...rows) => ({ cols: 10, rows: rows.length, rowAnsi: rows, cursor: { row: 1, col: 1, visible: true } });

// The production ceiling: STATE_SYNC_FRAME_MAX_MS*4 or CTM_STATE_SYNC_INFLIGHT_STALL_MS, 3000 today.
const CEILING_MS = 3000;
const FLOOR_MS = 250;
// The production sweep cadence (lib/headless-term-service.js STATE_SYNC_INFLIGHT_SWEEP_MS = 100).
const SWEEP_MS = 100;

/** Injected-clock harness. Emits seq 1 (a keyframe) at t0, so a delivery sits in flight. */
function harness(scriptedGrids) {
  const sent = [];
  let t = 1000;
  let gi = -1;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => (gi < 0 ? BLANK_GRID : scriptedGrids[Math.min(gi, scriptedGrids.length - 1)]),
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
  });
  em.noteClientAttached('s', C1.clientId, { socketGeneration: C1.socketGeneration });
  gi = 0;
  em.onMirrorUpdated('s', { bypassRate: true }); // seq 1: a forced keyframe, in flight at t0
  return {
    em, sent,
    setGrid: (i) => { gi = i; },
    advance: (ms) => { t += ms; },
    now: () => t,
    state: () => em._stateForTest('s').clients.get(JSON.stringify([C1.clientId, C1.socketGeneration])).state,
  };
}

function collector() {
  const calls = [];
  return { calls, onRecovered: (id, info) => calls.push({ id, info: { ...info } }) };
}

/** Three ~10 ms acks on a fresh delivery → its stall is at the 250 ms floor, one frame in flight. */
function rampedHarness(grids) {
  const h = harness(grids);
  for (let seq = 1; seq <= 3; seq += 1) {
    h.advance(10 + seq);
    h.em.onAck('s', seq, C1);
    h.setGrid(seq);
    h.advance(20);
    h.em.onMirrorUpdated('s', { bypassRate: true });
  }
  return h;
}

/**
 * Advance in 100 ms sweeps (the production cadence) until the CURRENT in-flight frame is recovered;
 * return its age at recovery, in injected ms — i.e. the delivery's effective stall, rounded up to the
 * next sweep boundary.
 */
function distanceToRecovery(h, opts, maxSteps = 400) {
  const inFlightAt = h.state().inFlightAt;
  for (let k = 0; k < maxSteps; k += 1) {
    h.advance(SWEEP_MS);
    if (h.em.sweepStalledInFlight(h.now(), opts) > 0) return h.now() - inFlightAt;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The RFC 6298 math and the clamp
// ---------------------------------------------------------------------------------------------

test('samples 10, 12, 9, 11 ms clamp to the 250 ms floor', () => {
  const s = { srttMs: 0, rttvarMs: 0, rttSamples: 0 };
  for (const r of [10, 12, 9, 11]) noteAckRtt(s, r);
  assert.equal(s.rttSamples, 4);
  assert.equal(stallMsFor(s, { floorMs: FLOOR_MS, ceilingMs: CEILING_MS }), 250,
    'a ~10 ms path sits exactly at the floor');
});

test('samples 900, 1100, 1000 ms give the exact SRTT+4·RTTVAR, clamped to ≤ 3000', () => {
  const s = { srttMs: 0, rttvarMs: 0, rttSamples: 0 };
  // The expected value is derived here from the RFC 6298 recurrences, independently of the
  // implementation, so a drift in either the formula or the constants fails loudly.
  let srtt = 0;
  let rttvar = 0;
  [900, 1100, 1000].forEach((r, i) => {
    if (i === 0) { srtt = r; rttvar = r / 2; } else {
      rttvar = 0.75 * rttvar + 0.25 * Math.abs(srtt - r);
      srtt = 0.875 * srtt + 0.125 * r;
    }
    noteAckRtt(s, r);
  });
  assert.equal(s.rttSamples, 3);
  assert.equal(s.srttMs, srtt);
  assert.equal(s.rttvarMs, rttvar);
  const expected = Math.min(CEILING_MS, Math.max(FLOOR_MS, srtt + 4 * rttvar));
  assert.equal(expected, 2171.875, 'the exact clamped value for these samples');
  assert.equal(stallMsFor(s, { floorMs: FLOOR_MS, ceilingMs: CEILING_MS }), expected);
  assert.ok(stallMsFor(s, { floorMs: FLOOR_MS, ceilingMs: CEILING_MS }) >= srtt + 4 * rttvar - 1e-9);
});

test('non-finite and negative samples are ignored (never poison the estimate)', () => {
  const s = { srttMs: 0, rttvarMs: 0, rttSamples: 0 };
  noteAckRtt(s, NaN);
  noteAckRtt(s, Infinity);
  noteAckRtt(s, -1);
  noteAckRtt(s, undefined);
  assert.equal(s.rttSamples, 0, 'no sample recorded');
  assert.equal(s.srttMs, 0);
  assert.equal(s.rttvarMs, 0);
  noteAckRtt(s, 0); // zero IS a valid sample
  assert.equal(s.rttSamples, 1);
  assert.equal(s.srttMs, 0);
  assert.equal(s.rttvarMs, 0);
});

test('stallMsFor defaults floorMs to 250 when the caller omits it', () => {
  const s = { srttMs: 0, rttvarMs: 0, rttSamples: 0 };
  for (const r of [10, 11, 9]) noteAckRtt(s, r);
  assert.equal(stallMsFor(s, { ceilingMs: CEILING_MS }), 250);
});

// ---------------------------------------------------------------------------------------------
// No ack sample yet ⇒ today's 3000 ms ceiling (no spurious keyframe on first attach)
// ---------------------------------------------------------------------------------------------

test('a delivery with no ack yet uses the 3000 ms ceiling — silent at +2999, recovered at +3001', () => {
  const h = harness([grid('a', 'x')]);
  const { calls, onRecovered } = collector();
  const inFlightAt = h.now();
  assert.equal(h.state().inFlightSeq, 1, 'the attach keyframe is in flight');
  assert.equal(h.state().rttSamples, 0, 'no ack sample yet');

  h.advance(2999);
  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: CEILING_MS, floorMs: FLOOR_MS, onRecovered }), 0,
    '2999 ms of silence is not yet a lost ack (the 3000 ms ceiling still governs)');
  assert.equal(calls.length, 0);

  h.advance(2); // now inFlightAt + 3001
  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: CEILING_MS, floorMs: FLOOR_MS, onRecovered }), 1,
    'past the ceiling the delivery is recovered');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].info.stallMs, CEILING_MS, 'the reported stall is the ceiling while unsampled');
  assert.equal(calls[0].info.inFlightAgeMs, h.now() - inFlightAt);
});

// ---------------------------------------------------------------------------------------------
// A lost ack after ~10 ms acks is recovered within 350 ms at a 100 ms sweep cadence
// ---------------------------------------------------------------------------------------------

test('a lost ack on a ~10 ms path is recovered by the first sweep after inFlightAt+250 (≤ 350 ms)', () => {
  const h = harness([grid('a', 'x'), grid('a', 'y'), grid('a', 'z'), grid('a', 'w'), grid('a', 'v')]);
  const { calls, onRecovered } = collector();
  const ramp = [];

  // Three fast acks → the delivery's stall drops to the 250 ms floor.
  for (let seq = 1; seq <= 3; seq += 1) {
    h.advance(10 + seq); // ~10-13 ms ack RTT
    assert.equal(h.em.onAck('s', seq, C1), false, `ack ${seq} lands (no dirty catch-up pending)`);
    ramp.push(h.state().srttMs);
    h.setGrid(seq);
    h.advance(20);
    h.em.onMirrorUpdated('s', { bypassRate: true }); // next seq in flight
  }
  assert.equal(h.state().rttSamples, 3);
  const inFlightAt = h.now();
  const lostSeq = h.state().inFlightSeq;
  assert.ok(lostSeq > 0, 'a delta is now in flight and is never acked');

  // Simulate the production 100 ms sweep cadence purely in injected time.
  let recoveredAt = null;
  for (let k = 1; k <= 40 && recoveredAt === null; k += 1) {
    h.advance(SWEEP_MS);
    if (h.em.sweepStalledInFlight(h.now(), { stallMs: CEILING_MS, floorMs: FLOOR_MS, onRecovered }) > 0) {
      recoveredAt = h.now() - inFlightAt;
    }
  }

  assert.equal(recoveredAt, 300, 'the 250 ms floor is noticed by the 3rd sweep at t+300');
  assert.ok(recoveredAt <= 350, `recovered within 350 ms of the send, not 3000-4000 (${recoveredAt} ms)`);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].info.stallMs, FLOOR_MS, 'the recovery reports the per-delivery (floor) stall');
  assert.equal(calls[0].info.inFlightKind, 'delta');
  assert.equal(calls[0].info.hidden, false);
});

// ---------------------------------------------------------------------------------------------
// RFC 6298 timer backoff — consecutive unacked resends must not re-emit on the
// floor's cadence forever: a resend mints a NEW seq, the late ack for the old seq samples nothing
// (Karn), so the estimate cannot grow on its own and the timer has to back off instead.
// ---------------------------------------------------------------------------------------------

test('RFC 6298: consecutive lost acks double the stall from the 250 ms floor up to the 3000 ms ceiling', () => {
  const h = rampedHarness([grid('a', 'x'), grid('a', 'y'), grid('a', 'z'), grid('a', 'w'), grid('a', 'v')]);
  const opts = { stallMs: CEILING_MS, floorMs: FLOOR_MS };
  assert.equal(h.state().rttSamples, 3, 'the ~10 ms ramp put the stall at the floor');

  const distances = [];
  for (let i = 0; i < 5; i += 1) distances.push(distanceToRecovery(h, opts));
  const [d1, d2, d3, d4, d5] = distances;

  // 100 ms sweeps: each observed distance is the first sweep STRICTLY past the computed stall.
  assert.equal(d1, 300, 'lost ack 1 rides the 250 ms floor');
  assert.equal(d2, 600, 'lost ack 2 backs off ×2 → 500 ms');
  assert.equal(d3, 1100, 'lost ack 3 backs off ×4 → 1000 ms');
  assert.equal(d4, 2100, 'lost ack 4 backs off ×8 → 2000 ms (still under the ceiling)');
  assert.equal(d5, 3100, 'lost ack 5 would be ×16 = 4000 ms, capped by the 3000 ms ceiling');
  assert.ok(d1 >= 250 && d2 >= 500 && d3 >= 1000, 'the required ≥250 / ≥500 / ≥1000 progression');
  assert.equal(h.state().sweepResends, 5, 'the counter tracks consecutive unacked resends');
});

test('RFC 6298: a matching ack resets the backoff and the stall returns to the 250 ms floor', () => {
  const h = rampedHarness([grid('a', 'x'), grid('a', 'y'), grid('a', 'z'), grid('a', 'w'), grid('a', 'v')]);
  const opts = { stallMs: CEILING_MS, floorMs: FLOOR_MS };

  assert.equal(distanceToRecovery(h, opts), 300);
  assert.equal(distanceToRecovery(h, opts), 600);
  assert.equal(h.state().sweepResends, 2, 'two unacked resends so far');

  const seq = h.state().inFlightSeq;
  h.advance(12);
  h.em.onAck('s', seq, C1);
  assert.equal(h.state().sweepResends, 0, 'onAck resets the backoff counter');
  assert.equal(h.state().rttSamples, 4, 'and the ack still samples the RTT');

  h.setGrid(4);
  h.advance(20);
  h.em.onMirrorUpdated('s', { bypassRate: true });
  assert.equal(distanceToRecovery(h, opts), 300, 'the next lost ack is back on the floor');
});

test('RFC 6298: an unsampled delivery is already at the ceiling, so the backoff never raises it', () => {
  const h = harness([grid('a', 'x')]); // seq 1 in flight, no ack → stallMsFor = ceiling
  const opts = { stallMs: CEILING_MS, floorMs: FLOOR_MS };
  assert.equal(h.state().rttSamples, 0);
  assert.equal(distanceToRecovery(h, opts), 3100, 'still the 3000 ms ceiling');
  assert.equal(h.state().sweepResends, 1);
  assert.equal(distanceToRecovery(h, opts), 3100, 'and it stays at the ceiling behind the backoff');
});

// ---------------------------------------------------------------------------------------------
// Hidden session: no resend, owedKeyframe set, onRecovered hidden:true (unchanged)
// ---------------------------------------------------------------------------------------------

test('a hidden session resends nothing, owes a keyframe, and reports hidden:true', () => {
  const h = harness([grid('a', 'x')]);
  const { calls, onRecovered } = collector();
  const sentBefore = h.sent.length;

  h.advance(CEILING_MS + 1);
  assert.equal(h.em.sweepStalledInFlight(h.now(), {
    stallMs: CEILING_MS, floorMs: FLOOR_MS, hasViewers: () => false, onRecovered,
  }), 0, 'nothing is recovered on the wire for a hidden delivery');

  assert.equal(h.sent.length, sentBefore, 'no resend');
  assert.equal(h.state().owedKeyframe, true, 'the slot is cleared with a keyframe owed');
  assert.equal(h.state().inFlightSeq, 0, 'the in-flight slot is cleared');
  assert.equal(calls.length, 1, 'the recovery is still reported');
  assert.equal(calls[0].info.hidden, true);
  assert.equal(calls[0].info.inFlightKind, 'keyframe');
});

// ---------------------------------------------------------------------------------------------
// listStalledSessions is unchanged (still 3× the ceiling)
// ---------------------------------------------------------------------------------------------

test('listStalledSessions keeps its 3×-ceiling threshold and row shape', () => {
  const h = harness([grid('a', 'x')]);

  h.advance(3 * CEILING_MS - 1); // 8999 ms
  assert.deepEqual(h.em.listStalledSessions(h.now(), { stallMs: CEILING_MS }), [],
    'just under 3× the ceiling is not a stall warning');

  h.advance(2); // 9001 ms
  const rows = h.em.listStalledSessions(h.now(), { stallMs: CEILING_MS });
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'ackedSeq', 'clientId', 'inFlightCount', 'inFlightKind', 'inFlightSeq', 'lastAckAgeMs',
    'lastAckClientId', 'sessionId', 'socketGeneration', 'sweepResends',
    'ignoredAcks', 'lastIgnoredAckSeq', 'lastSupersededSeq', 'supersededReleases', 'viewing',
  ].sort(), 'the reduced row shape, plus the window depth and the ack-miss fields');
  assert.equal(rows[0].sessionId, 's');
  assert.equal(rows[0].clientId, 'c1');
  assert.equal(rows[0].inFlightSeq, 1);
  assert.equal(rows[0].inFlightAgeMs, undefined, 'inFlightAgeMs is internal, never in the row');
});

// ---------------------------------------------------------------------------------------------
// A sweep resend mints a new seq; only the matching ack samples, stale acks add nothing
// ---------------------------------------------------------------------------------------------

test('after a sweep resend, only the NEW seq samples; a stale-seq ack is ignored and adds no sample', () => {
  const h = harness([grid('a', 'x')]);
  const { calls, onRecovered } = collector();
  const staleSeq = h.state().inFlightSeq;
  assert.equal(staleSeq, 1);

  // Lost ack: the sweep clears seq 1 and re-emits a fresh seq 2.
  h.advance(CEILING_MS + 21);
  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: CEILING_MS, floorMs: FLOOR_MS, onRecovered }), 1);
  const newSeq = h.state().inFlightSeq;
  assert.equal(newSeq, 2, 'the resend mints a new seq (no Karn ambiguity)');
  const resendAt = h.now();
  assert.equal(h.state().rttSamples, 0, 'the resend itself samples nothing — only an ack does');

  // A late ack for the OLD seq: ignored, and it must not sample.
  assert.equal(h.em.onAck('s', staleSeq, C1), false, 'the stale-seq ack is ignored');
  assert.equal(h.state().rttSamples, 0, 'the stale ack adds no RTT sample');
  assert.equal(h.state().inFlightSeq, newSeq, 'and does not disturb the new in-flight seq');

  // The matching ack samples the RTT of the NEW seq only.
  h.advance(37);
  h.em.onAck('s', newSeq, C1);
  assert.equal(h.state().rttSamples, 1);
  assert.equal(h.state().srttMs, 37, 'SRTT is exactly the new seq\'s round trip');
  assert.equal(h.state().rttvarMs, 37 / 2, 'first sample seeds RTTVAR = R/2');
  assert.equal(calls.length, 1);
  assert.equal(resendAt, h.now() - 37);
});
