'use strict';

// Link-quality: the pure per-box estimator (lib/link-quality.js), the
// relay-link-state frame's quality fields and the flag-gated glue (lib/link-quality-wiring.js).
//
// Hermetic: an injected clock, no timers, no sockets, no db. `process.env.CTM_LINK_QUALITY_ADAPT` is
// set only inside hooks/tests and restored after (test hygiene).
//
// @test-inputs: ../lib/link-quality.js ../lib/link-quality-wiring.js ../lib/relay-link-state.js ../lib/env-flags.js ../public/m/reconnect-policy.js

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const lq = require('../lib/link-quality');
const wiring = require('../lib/link-quality-wiring');
const linkState = require('../lib/relay-link-state');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
// Folded-in fixtures for the former tests/remote-machine-link-byte-liveness.test.js.
const tls = require('node:tls');
const http = require('node:http');
const os = require('node:os');
const { WebSocket, WebSocketServer, createWebSocketStream } = require('ws');
const link = require('../lib/remote-machine-link');
const { ensureLanTlsMaterial } = require('../lib/lan-tls');
const { FakeBoxSocket, makeDeps, readyLink } = require('./helpers/remote-machine-link-fixtures');

const BOX = 'lq-box';
let prevAdapt;

function clock(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, advance: (ms) => { state.t += ms; }, state };
}

beforeEach(() => {
  prevAdapt = process.env.CTM_LINK_QUALITY_ADAPT;
  delete process.env.CTM_LINK_QUALITY_ADAPT; // the default (ON) unless a test says otherwise
  lq._resetForTests();
  wiring._resetForTests();
  linkState.resetForTests();
});

afterEach(() => {
  if (prevAdapt === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevAdapt;
  lq._resetForTests();
  wiring._resetForTests();
  linkState.resetForTests();
});

// ---------------------------------------------------------------------------------------------
// — RFC 6298 and Karn
// ---------------------------------------------------------------------------------------------

test('no samples -> rtoMs 2500; the first sample R seeds SRTT=R, RTTVAR=R/2; later samples follow RFC 6298 order', () => {
  const c = clock();
  const est = lq.forMachine(BOX, c);
  assert.equal(est.rtoMs(), 2500, 'rtoMs() with 0 samples = slowMinMs');
  assert.equal(est.slowAfterMs(), 2500);
  assert.equal(est.hardAfterMs(), 12000, 'clamp(3·2500, 12000, 30000)');

  est.observeRtt(400, { generation: 1, currentGeneration: 1 });
  let snap = est.snapshot();
  assert.equal(snap.srttMs, 400, 'SRTT = R');
  assert.equal(snap.rttvarMs, 200, 'RTTVAR = R/2');
  assert.equal(snap.rtoMs, 400 + 4 * 200, 'RTO = SRTT + max(G, K·RTTVAR)');
  assert.equal(snap.samples, 1);

  // Second sample R' = 1200: RTTVAR uses the OLD srtt (RFC 6298 order), then SRTT moves.
  est.observeRtt(1200, { generation: 1, currentGeneration: 1 });
  const rttvar = 0.75 * 200 + 0.25 * Math.abs(400 - 1200); // 350
  const srtt = 0.875 * 400 + 0.125 * 1200; // 500
  snap = est.snapshot();
  assert.equal(snap.rttvarMs, Math.round(rttvar));
  assert.equal(snap.srttMs, Math.round(srtt));
  assert.equal(snap.rtoMs, Math.round(srtt + 4 * rttvar));

  // G = 100 ms floor on the variance term: a perfectly steady link still gets srtt + 100.
  const flat = lq.forMachine('flat-box', c);
  for (let i = 0; i < 40; i += 1) flat.observeRtt(150, { generation: 1, currentGeneration: 1 });
  assert.equal(flat.rtoMs(), 150 + 100);
});

test('a sample whose generation is not the current one is ignored (Karn)', () => {
  const est = lq.forMachine(BOX, clock());
  est.observeRtt(9000, { generation: 3, currentGeneration: 4 });
  assert.equal(est.snapshot().samples, 0, 'a pong across a reconnect is not a sample');
  assert.equal(est.rtoMs(), 2500);
  est.observeRtt(300, { generation: 4, currentGeneration: 4 });
  assert.equal(est.snapshot().samples, 1);
  assert.equal(est.snapshot().srttMs, 300);
  est.observeRtt(-5, { generation: 4, currentGeneration: 4 });
  est.observeRtt('nope', { generation: 4, currentGeneration: 4 });
  assert.equal(est.snapshot().samples, 1, 'a negative or non-numeric sample is never recorded');
});

test('deadlines clamp: slowAfterMs ∈ [2500, 10000], hardAfterMs ∈ [12000, 30000], probeTimeoutMs ∈ [3000, 15000]', () => {
  const est = lq.forMachine(BOX, clock());
  est.observeRtt(50, { generation: 1, currentGeneration: 1 });
  assert.equal(est.slowAfterMs(), 2500);
  assert.equal(est.hardAfterMs(), 12000);
  assert.equal(est.probeTimeoutMs(), 3000);
  const slow = lq.forMachine('slow-box', clock());
  slow.observeRtt(20000, { generation: 1, currentGeneration: 1 });
  assert.equal(slow.slowAfterMs(), 10000);
  assert.equal(slow.hardAfterMs(), 30000);
  assert.equal(slow.probeTimeoutMs(), 15000);
  const mid = lq.forMachine('mid-box', clock());
  mid.observeRtt(1000, { generation: 1, currentGeneration: 1 }); // rto 3000
  assert.equal(mid.slowAfterMs(), 3000);
  assert.equal(mid.hardAfterMs(), 12000);
  assert.equal(mid.probeTimeoutMs(), 6000, 'clamp(2·rto, 3000, 15000)');
});

// ---------------------------------------------------------------------------------------------
// — tiers and hysteresis
// ---------------------------------------------------------------------------------------------

test('a worse tier applies at once; a better one only after 20 000 ms continuous; down -> good lands on fair', () => {
  const c = clock();
  const est = lq.forMachine(BOX, c);
  assert.equal(est.tier(), 'fair', 'no samples = fair, never good');

  // 20 steady 150 ms samples: the raw tier is good from the FIRST one (rto 450), but the upgrade waits 20 s.
  for (let i = 0; i < 20; i += 1) { est.observeRtt(150, { generation: 1, currentGeneration: 1 }); c.advance(500); }
  assert.ok(est.rtoMs() <= 1000);
  assert.equal(est.tier(), 'fair', 'held: only 10 s of good so far');
  c.advance(9_999);
  assert.equal(est.tier(), 'fair', '1 ms short of 20 000 ms continuous');
  c.advance(1);
  assert.equal(est.tier(), 'good', 'good after exactly 20 000 ms continuous');

  // One 6 s sample drags RTO past 3000: poor IMMEDIATELY (fast down).
  est.observeRtt(6000, { generation: 1, currentGeneration: 1 });
  assert.ok(est.rtoMs() > 3000);
  assert.equal(est.tier(), 'poor', 'worse applies on the first observation that crosses into it');

  // A dip back to the current tier resets the hold.
  const dip = lq.forMachine('dip-box', c);
  dip.observeRtt(150, { generation: 1, currentGeneration: 1 });
  c.advance(15_000);
  dip.noteProbeOverdue(true); // raw poor -> applied poor at once
  assert.equal(dip.tier(), 'poor');
  dip.noteProbeOverdue(false);
  c.advance(15_000);
  assert.equal(dip.tier(), 'poor', '15 s of better is not 20 s');
  dip.noteProbeOverdue(true);
  dip.noteProbeOverdue(false); // the hold restarts here
  c.advance(19_999);
  assert.equal(dip.tier(), 'poor');
  c.advance(1);
  assert.equal(dip.tier(), 'good', 'a poor -> good step is allowed once good held 20 s');

  // down -> good never skips fair. The
  // FIRST step out of `down` is immediate and lands on fair; this block used to advance the clock 20 s
  // before expecting `fair` (the old rule held every upgrade, including the one out of `down` — a
  // transient "unreachable" over a live session). The invariant is unchanged: down never jumps to good.
  const down = lq.forMachine('down-box', c);
  for (let i = 0; i < 10; i += 1) down.observeRtt(100, { generation: 1, currentGeneration: 1 });
  down.noteDialFailed();
  assert.equal(down.tier(), 'down');
  down.noteOpen();
  down.observeInbound(10);
  assert.equal(down.tier(), 'fair', 'down re-enters at fair at once, even though the raw tier is good');
  c.advance(20_000);
  assert.equal(down.tier(), 'good', 'and climbs to good after a 20 s hold (the only hold left once fair is applied)');
});

test('45 s with no inbound is down (unless every link was closed on purpose); 3 reconnects in 300 s is poor', () => {
  const c = clock();
  const est = lq.forMachine(BOX, c);
  est.observeInbound(100);
  c.advance(44_999);
  assert.equal(est.isDead(), false);
  c.advance(1);
  assert.equal(est.isDead(), true, 'dead at exactly 45 000 ms');
  assert.equal(est.tier(), 'down');

  const idle = lq.forMachine('idle-box', c);
  idle.observeInbound(1);
  idle.noteOpenLinks(0); // the relay closed every link to this box on purpose (idle close)
  c.advance(60_000);
  assert.equal(idle.isDead(), true, 'isDead() is the pure 45 s rule');
  assert.equal(idle.tier(), 'fair', 'but a box we stopped talking to is not down');

  const churn = lq.forMachine('churn-box', c);
  churn.observeRtt(100, { generation: 1, currentGeneration: 1 });
  churn.observeReconnect('x'); churn.observeReconnect('x');
  assert.equal(churn.tier(), 'fair');
  churn.observeReconnect('x');
  assert.equal(churn.tier(), 'poor', '>= 3 reconnects inside 300 s');
  assert.equal(churn.snapshot().reconnects5m, 3);
  c.advance(300_001);
  assert.equal(churn.snapshot().reconnects5m, 0, 'the churn window slides');
});

test('the estimate survives reconnects of the same box (one estimator per machine id)', () => {
  const c = clock();
  const est = lq.forMachine(BOX, c);
  est.observeRtt(2000, { generation: 1, currentGeneration: 1 });
  const before = est.snapshot();
  est.observeReconnect('probe-hard-deadline');
  const again = lq.forMachine(BOX, c);
  assert.equal(again, est, 'the same estimator object');
  assert.equal(again.snapshot().srttMs, before.srttMs, 'SRTT survives');
  assert.equal(again.snapshot().rttvarMs, before.rttvarMs, 'RTTVAR survives');
  assert.equal(lq.peek('never-seen'), null, 'peek never allocates');
});

test('cause = box-busy (blocked >= 1000 ms in the last minute), else network — ONLY from fresh box meta — else empty', () => {
  const c = clock();
  const est = lq.forMachine(BOX, c);
  assert.equal(est.cause(), '');
  est.observeRtt(2000, { generation: 1, currentGeneration: 1 });
  // A slow RTO with NO box meta names no cause. The old
  // rule said 'network' here — a guess the box's own meta cannot support.
  assert.equal(est.cause(), '', 'no box meta ⇒ no cause at all, never a guessed "network"');
  est.observeBoxMeta({ load1: 25.2, mainLoopBlockedMs: 0 });
  assert.equal(est.cause(), 'network', 'fresh meta that says the box is NOT busy + rto > 1000 ⇒ network');
  assert.equal(est.snapshot().boxLoad1, 25.2);
  est.observeBoxMeta({ load1: 25.2, mainLoopBlockedMs: 1805 });
  assert.equal(est.cause(), 'box-busy');
  c.advance(60_001);
  assert.equal(est.cause(), '', 'a box meta older than a minute attributes NO cause (freshness gates both)');
  est.observeBoxMeta({ load1: 2, mainLoopBlockedMs: 999 });
  assert.equal(est.cause(), 'network', 'fresh meta again, not busy ⇒ network is named once more');
  const fast = lq.forMachine('fast-box', c);
  fast.observeRtt(100, { generation: 1, currentGeneration: 1 });
  fast.observeBoxMeta({ mainLoopBlockedMs: 0 });
  assert.equal(fast.cause(), '', 'a fast rto names no cause even with fresh meta');
  assert.equal(fast.snapshot().boxLoad1, null, 'no load1 in the meta reads as null');
});

test('RTO 6900 with no meta ⇒ ""; fresh meta (blocked 0) ⇒ "network"; fresh meta (blocked 1500) ⇒ "box-busy"', () => {
  const c = clock();
  const est = lq.forMachine('box-rto-6900', c);
  // One 2300 ms sample gives SRTT=2300, RTTVAR=1150 ⇒ RTO = 2300 + max(100, 4·1150) = 6900.
  est.observeRtt(2300, { generation: 1, currentGeneration: 1 });
  assert.equal(est.snapshot().rtoMs, 6900, 'fixture: the sample yields this RTO');
  assert.equal(est.cause(), '', 'no box meta + RTO 6900 ⇒ no cause');
  est.observeBoxMeta({ mainLoopBlockedMs: 0 });
  assert.equal(est.cause(), 'network', 'fresh meta, box not busy + RTO 6900 ⇒ network');
  est.observeBoxMeta({ mainLoopBlockedMs: 1500 });
  assert.equal(est.cause(), 'box-busy', 'fresh meta, box busy ⇒ box-busy');
});

test('bounded: at most 256 estimators, the least-recently-observed evicted first; onTierChange fires on a change only', () => {
  const c = clock();
  for (let i = 0; i < lq.MAX_MACHINES; i += 1) lq.forMachine(`m-${i}`, c);
  lq.forMachine('m-0', c).observeInbound(1); // m-0 is now the most recent
  lq.forMachine('m-new', c);
  assert.ok(lq.peek('m-0'), 'the touched entry survives');
  assert.equal(lq.peek('m-1'), null, 'the least-recently-observed entry was evicted');

  const est = lq.forMachine(BOX, c);
  const seen = [];
  const off = est.onTierChange((snap) => seen.push(snap.tier));
  est.observeRtt(100, { generation: 1, currentGeneration: 1 });
  est.noteProbeOverdue(true);
  est.noteProbeOverdue(true);
  assert.deepEqual(seen, ['poor'], 'one callback per CHANGE');
  off();
  est.noteDialFailed();
  assert.deepEqual(seen, ['poor'], 'unsubscribed');
});

// ---------------------------------------------------------------------------------------------
// The relay-link-state frame
// ---------------------------------------------------------------------------------------------

function viewerLink(c) {
  const frames = [];
  const ctx = { ws: { readyState: 1 } };
  const link = { machineInstanceId: BOX, viewers: new Map([['S1', new Set([ctx])]]) };
  const d = { now: c.now, sendFrame: (_ctx, frame) => frames.push(frame) };
  return { link, frames, d };
}

test('flag ON adds tier/srttMs/rtoMs/cause/boxLoad1 and the slow state; flag OFF adds no key at all', () => {
  const c = clock();
  const est = lq.forMachine(BOX, c);
  est.observeRtt(2000, { generation: 1, currentGeneration: 1 });
  est.observeBoxMeta({ load1: 19.6, mainLoopBlockedMs: 1805 });

  const on = viewerLink(c);
  linkState.noteState(on.link, { state: linkState.LINK_STATE.SLOW, silentForMs: 3000 }, on.d);
  assert.equal(on.frames.length, 1);
  const frame = on.frames[0];
  assert.equal(frame.state, 'slow');
  assert.equal(frame.tier, 'poor');
  assert.equal(frame.srttMs, 2000);
  assert.equal(frame.rtoMs, 6000);
  assert.equal(frame.cause, 'box-busy');
  assert.equal(frame.boxLoad1, 19.6);

  // Slow cadence: at most one frame per second while slow (the existing silent cadence).
  linkState.noteState(on.link, { state: linkState.LINK_STATE.SLOW, silentForMs: 3500 }, on.d);
  assert.equal(on.frames.length, 1, 'no second frame inside 1 s');
  c.advance(1000);
  linkState.noteState(on.link, { state: linkState.LINK_STATE.SLOW, silentForMs: 4000 }, on.d);
  assert.equal(on.frames.length, 2, 'one frame per second while slow');
  linkState.noteState(on.link, { state: linkState.LINK_STATE.OPEN }, on.d);
  assert.equal(on.frames[2].state, 'open', 'slow clears to open on the pong, exactly as silent does');

  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  linkState.resetForTests();
  const off = viewerLink(c);
  linkState.noteState(off.link, { state: linkState.LINK_STATE.SILENT, silentForMs: 4000 }, off.d);
  assert.equal(off.frames.length, 1);
  for (const key of ['tier', 'srttMs', 'rtoMs', 'cause', 'boxLoad1']) {
    assert.equal(Object.prototype.hasOwnProperty.call(off.frames[0], key), false, `flag OFF: no ${key} key`);
  }
});

test('a tier change alone pushes a frame; a first record starts at the current tier and says nothing', () => {
  const c = clock();
  const est = lq.forMachine(BOX, c);
  const v = viewerLink(c);
  linkState.noteState(v.link, { state: linkState.LINK_STATE.OPEN }, v.d);
  assert.deepEqual(v.frames, [], 'a healthy first-ever link says nothing (its record starts at the current tier)');
  est.noteProbeOverdue(true); // fair -> poor
  linkState.noteState(v.link, {}, v.d);
  assert.equal(v.frames.length, 1, 'the tier change is news');
  assert.equal(v.frames[0].state, 'open');
  assert.equal(v.frames[0].tier, 'poor');
  linkState.noteState(v.link, {}, v.d);
  assert.equal(v.frames.length, 1, 'no change, no frame');
});

// =================================================================================================
// The estimate starts a
// new epoch on a wake/network change, leaves `down` on the evidence of a link hello, and
// logs each applied tier change. The page only ever sees these through the REAL wiring +
// lib/relay-link-state.js, so the tests below drive both, not the estimator alone.
// =================================================================================================

const BOX_A = 'box-a';

/** A fake page: the ctx shape lib/relay-link-state.js `deliver` fans a frame out to, recording each. */
function pageViewer(c) {
  const frames = [];
  const viewer = { ws: { readyState: 1 } };
  const d = { now: c.now, sendFrame: (_ctx, frame) => frames.push({ frame, at: c.now() }) };
  const link = () => ({ machineInstanceId: BOX_A, viewers: new Map([['s1', new Set([viewer])]]) });
  return { frames, d, link };
}

test('after a 507 s wake the page leaves `down` within 1 s of the hello', () => {
  const c = clock();
  const p = pageViewer(c);

  // Two links (control, viewer) open with inbound frames: the healthy pre-sleep state.
  const control = p.link();
  const viewer = p.link();
  for (const l of [control, viewer]) {
    wiring.noteHello(l, p.d);
    linkState.noteState(l, { state: linkState.LINK_STATE.OPEN }, p.d);
    wiring.noteInbound(l, Buffer.from('x'), p.d);
  }
  assert.deepEqual(p.frames, [], 'a healthy first-ever link says nothing');

  // a long gap with no inbound: the probe deadline reconnects and the pages
  // are told the box is down.
  c.advance(507_441);
  for (const l of [control, viewer]) linkState.noteState(l, { state: linkState.LINK_STATE.SILENT, silentForMs: 507_441 }, p.d);
  assert.equal(lq.peek(BOX_A).tier(), 'down', '45 s with no inbound is down');
  assert.equal(p.frames[p.frames.length - 1].frame.tier, 'down', 'the pages now show down');

  // The pong that was armed before the sleep reports the SLEEP as its RTT: on macOS Node's monotonic
  // clock includes suspend (libuv darwin.c uses mach_continuous_time), so a multi-minute totalMs is one
  // "RTT" sample. No epoch has been declared here, so cannot drop it: this is its case alone.
  wiring.estimatorFor(control, p.d).observeRtt(507_441, { generation: 1, currentGeneration: 1 });

  // 9 redials with no hello since the previous dial: failed dials ('down'), churn ('poor').
  for (let i = 0; i < 4; i += 1) {
    wiring.noteReconnect(control, 'probe-deadline', p.d);
    wiring.noteReconnect(viewer, 'probe-deadline', p.d);
  }
  wiring.noteReconnect(control, 'probe-deadline', p.d); // the 9th
  wiring.noteRetry(control, p.d);
  wiring.noteRetry(control, p.d); // a redial with no hello since: the dial failed (down)
  const churn = lq.peek(BOX_A).snapshot();
  assert.equal(churn.reconnects5m, 9, 'the reconnects are on the record');
  assert.equal(churn.tier, 'down', 'and the estimate is down');

  // The box is back: a hello on the NEW links (the relay recreates them), then inbound every second.
  const helloAt = c.now();
  const newControl = p.link();
  const newViewer = p.link();
  for (const l of [newControl, newViewer]) {
    wiring.noteHello(l, p.d);
    linkState.noteState(l, { state: linkState.LINK_STATE.OPEN }, p.d);
  }
  for (let s = 0; s < 5; s += 1) {
    for (const l of [newControl, newViewer]) wiring.noteInbound(l, Buffer.from('y'), p.d);
    c.advance(1000);
  }

  const last = p.frames[p.frames.length - 1];
  assert.notEqual(last.frame.tier, 'down', 'a hello + inbound is proof of life, so the page stops showing down');
  assert.ok(last.at - helloAt <= 1000, `the non-down frame reached the page within 1 s of the hello (was ${last.at - helloAt} ms)`);
});

test('a `down` estimate leaves down at once on evidence; every other upgrade keeps the 20 s hold', () => {
  const c = clock();

  // down + raw poor -> poor immediately (no 20 s hold).
  const poorOut = lq.forMachine('box-down-poor', c);
  poorOut.observeRtt(2000, { generation: 1, currentGeneration: 1 }); // rto 6000: raw poor
  poorOut.noteDialFailed();
  assert.equal(poorOut.tier(), 'down');
  poorOut.noteOpen();
  assert.equal(poorOut.tier(), 'poor', 'down + raw poor applies poor at once');

  // down + raw good -> fair immediately, never good (its "never down -> good in one step").
  const goodOut = lq.forMachine('box-down-good', c);
  goodOut.observeRtt(150, { generation: 1, currentGeneration: 1 }); // rto 450: raw good
  goodOut.noteDialFailed();
  assert.equal(goodOut.tier(), 'down');
  goodOut.noteOpen();
  assert.equal(goodOut.tier(), 'fair', 'down + raw good lands on fair at once');

  // poor + raw good still waits the full 20 s: only the exit from `down` skips the hold.
  const poorUp = lq.forMachine('box-poor-good', c);
  poorUp.observeRtt(150, { generation: 1, currentGeneration: 1 });
  poorUp.noteProbeOverdue(true);
  assert.equal(poorUp.tier(), 'poor');
  poorUp.noteProbeOverdue(false); // raw good from here; the hold starts now
  c.advance(19_999);
  assert.equal(poorUp.tier(), 'poor', '19 999 ms is not 20 000 ms');
  c.advance(1);
  assert.equal(poorUp.tier(), 'good', 'poor -> good after exactly 20 000 ms');
});

test('resetEpoch starts every estimator over — fair, no samples, no churn — and drops a pre-epoch probe', () => {
  const c = clock();
  const est = lq.forMachine(BOX_A, c);
  est.observeRtt(300, { generation: 1, currentGeneration: 1 });
  est.observeReconnect('x'); est.observeReconnect('x'); est.observeReconnect('x');
  est.noteProbeOverdue(true);
  est.noteDialFailed();
  const metaBox = lq.forMachine('box-meta', c);
  metaBox.observeBoxMeta({ load1: 1.5, mainLoopBlockedMs: 0 });
  metaBox.noteOpenLinks(2);
  assert.equal(est.snapshot().tier, 'down');
  assert.equal(est.snapshot().reconnects5m, 3);

  const reset = lq.resetEpoch('wake');
  assert.equal(reset, 2, 'every estimator in the registry was reset');
  const snap = est.snapshot();
  assert.equal(snap.tier, 'fair', 'no samples reads as fair');
  assert.equal(snap.samples, 0, 'srtt/rttvar/samples cleared');
  assert.equal(snap.reconnects5m, 0, 'the reconnect history cleared');
  assert.equal(snap.rtoMs, 2500, 'back to the no-sample floor');
  assert.equal(est.epochStartedAt, c.now(), 'the epoch starts now');
  assert.equal(metaBox.snapshot().boxLoad1, 1.5, 'box meta survives the epoch');
  assert.equal(metaBox.snapshot().tier, 'fair');

  // Karn: a probe armed BEFORE the epoch is ambiguous — its RTT may be the sleep — so it is dropped.
  c.advance(1000);
  est.observeRtt(6000, { generation: 1, currentGeneration: 1 }); // armed at now - 6000, before the epoch
  assert.equal(est.snapshot().samples, 0, 'a pre-epoch probe is not a sample');
  // A probe armed after the epoch counts.
  c.advance(20_000);
  est.observeRtt(150, { generation: 1, currentGeneration: 1 }); // armed at now - 150, after the epoch
  assert.equal(est.snapshot().samples, 1);
  assert.equal(est.snapshot().srttMs, 150);
});

test('exactly one [link-quality] tier line per applied change, none without a change', () => {
  const c = clock();
  const lines = [];
  lq._setLogForTests((line) => lines.push(line));
  try {
    const est = lq.forMachine(BOX_A, c);
    est.observeRtt(150, { generation: 1, currentGeneration: 1 }); // raw good, held at fair
    assert.equal(est.tier(), 'fair');
    assert.deepEqual(lines, [], 'no applied change, no line');
    est.noteProbeOverdue(true); // fair -> poor: fast down
    assert.deepEqual(lines, [`[link-quality] tier id=${BOX_A} from=fair to=poor rtoMs=450 reason=evaluate`]);
    est.noteProbeOverdue(true); // no change
    assert.equal(lines.length, 1, 'the same tier again is not news');
    lq.resetEpoch('wake'); // poor -> fair, reason epoch
    assert.deepEqual(lines, [
      `[link-quality] tier id=${BOX_A} from=fair to=poor rtoMs=450 reason=evaluate`,
      `[link-quality] tier id=${BOX_A} from=poor to=fair rtoMs=2500 reason=epoch`,
    ], 'the epoch reset logs exactly one line, naming reason=epoch');
  } finally {
    lq._setLogForTests(null);
  }
});

// =================================================================================================
// The tier is ONE estimator per
// machine, but "what the pages were told" was per LINK: `_syncTier` compares the link's
// own record and `deliver` fans out only to `link.viewers`, which a CONTROL link never has. So six
// classes of applied tier change told NO page, and a replacement link seeded at the current
// tier said nothing. The change announces every applied change on every viewer-bearing link of the machine;
// makes "what the pages were told" per MACHINE; snapshots the current frame to one attaching
// viewer. The tests below fail on the base commit (no subscription, no per-machine told map).
// =================================================================================================

const TIER_OTHER_BOX = 'box-b';

/**
 * its fan-out is deferred by ONE MICROTASK (`lib/link-quality-wiring.js` `_announceTier`, the
 * `lib/reach-links.js:109` idiom: a listener never runs inside the call that published it). Drain it
 * before asserting — no clock moves, no timer is involved.
 */
const drainAnnounce = () => Promise.resolve();

/** One viewer-bearing link of `machine`, with its own page ctx. `ctx.machine` names the link in the sink. */
function viewLink(machine) {
  const viewer = { ws: { readyState: 1 }, machine };
  return { viewer, link: { machineInstanceId: machine, viewers: new Map([['s1', new Set([viewer])]]) } };
}

test('recovery evidence on a viewerless CONTROL link reaches the page on the viewer link within 1 s', async () => {
  const c = clock();
  const p = pageViewer(c);
  const control = p.link(); control.viewers = new Map(); // a CONTROL link: no viewers, ever
  const viewer = p.link();                              // the page's own viewer link
  const links = [control, viewer];
  const d = { ...p.d, listLinks: () => links };

  // Healthy pre-sleep state: both links open with inbound (the page is told nothing yet).
  for (const l of links) {
    wiring.noteHello(l, d);
    linkState.noteState(l, { state: linkState.LINK_STATE.OPEN }, d);
    wiring.noteInbound(l, Buffer.from('x'), d);
  }
  await drainAnnounce();
  assert.deepEqual(p.frames, [], 'a healthy first-ever link says nothing');

  // a long gap with no inbound: the probe deadline reconnects the viewer
  // link and the pages are told the box is down.
  c.advance(507_441);
  linkState.noteState(viewer, { state: linkState.LINK_STATE.SILENT, silentForMs: 507_441 }, d);
  assert.equal(lq.peek(BOX_A).tier(), 'down', '45 s with no inbound is down');
  assert.equal(p.frames[p.frames.length - 1].frame.tier, 'down', 'the page now shows down');

  // Recovery evidence arrives ONLY on the control link (an EMPTY viewers map): a hello + inbound, every
  // second. No other call reaches the page's own link.
  const helloAt = c.now();
  for (let s = 0; s < 5; s += 1) {
    wiring.noteHello(control, d);
    wiring.noteInbound(control, Buffer.from('y'), d);
    await drainAnnounce();
    c.advance(1000);
  }

  const last = p.frames[p.frames.length - 1];
  assert.notEqual(last.frame.tier, 'down', 'the recovery the control link saw reaches the page on the viewer link');
  assert.ok(last.at - helloAt <= 1000, `the non-down frame reached the page within 1 s of the hello (was ${last.at - helloAt} ms)`);
});

test('each silent class of applied tier change delivers exactly one frame per viewer-bearing link of THAT machine', async () => {
  const c = clock();

  /** box-a has TWO viewer-bearing links; box-b has one (a link the box-a announce must never touch). */
  const fresh = () => {
    lq._resetForTests(); wiring._resetForTests(); linkState.resetForTests();
    const sent = [];
    const a1 = viewLink(BOX_A);
    const a2 = viewLink(BOX_A);
    const b1 = viewLink(TIER_OTHER_BOX);
    const links = [a1.link, a2.link, b1.link];
    const d = { now: c.now, listLinks: () => links, sendFrame: (ctx, frame) => sent.push({ machine: ctx.machine, frame, at: c.now() }) };
    for (const l of links) {
      wiring.noteHello(l, d);
      linkState.noteState(l, { state: linkState.LINK_STATE.OPEN }, d);
      wiring.noteInbound(l, Buffer.from('i'), d);
    }
    return { sent, links, a1, a2, b1, d };
  };
  const framesFor = (h, machine) => h.sent.filter((f) => f.machine === machine);
  const oneEach = (h, label) => {
    assert.equal(framesFor(h, BOX_A).length, 2, `${label}: exactly one frame per viewer-bearing link of box-a`);
    assert.equal(framesFor(h, TIER_OTHER_BOX).length, 0, `${label}: none to a viewer-bearing link of box-b`);
  };

  // (1) resetEpoch('wake'): poor -> fair.
  {
    const h = fresh();
    lq.forMachine(BOX_A, c).noteProbeOverdue(true); // fair -> poor (itself an announce)
    await drainAnnounce();
    h.sent.length = 0;
    lq.resetEpoch('wake');
    await drainAnnounce();
    oneEach(h, 'resetEpoch');
    assert.equal(framesFor(h, BOX_A)[0].frame.tier, 'fair');
  }

  // (2) noteRetry with no hello since the previous dial: the dial failed -> down.
  {
    const h = fresh();
    wiring.noteLinkClosed(h.a1.link, h.d);
    wiring.noteLinkClosed(h.a2.link, h.d); // the box's open-link set is now empty
    await drainAnnounce();
    h.sent.length = 0;
    wiring.noteRetry({ machineInstanceId: BOX_A, viewers: new Map(), lqHelloSinceDial: false }, h.d);
    await drainAnnounce();
    oneEach(h, 'noteRetry -> dial failed');
    assert.equal(framesFor(h, BOX_A)[0].frame.tier, 'down');
  }

  // (3) noteReconnect x3: churn -> poor.
  {
    const h = fresh();
    await drainAnnounce();
    h.sent.length = 0;
    for (let i = 0; i < 3; i += 1) wiring.noteReconnect(h.a1.link, 'probe-deadline', h.d);
    await drainAnnounce();
    oneEach(h, 'noteReconnect x3 -> churn poor');
    assert.equal(framesFor(h, BOX_A)[0].frame.tier, 'poor');
  }

  // (4) a pong (bytes read) after a failed dial: down -> fair.
  {
    const h = fresh();
    wiring.noteLinkClosed(h.a1.link, h.d);
    wiring.noteLinkClosed(h.a2.link, h.d);
    wiring.noteRetry({ machineInstanceId: BOX_A, viewers: new Map(), lqHelloSinceDial: false }, h.d);
    assert.equal(lq.peek(BOX_A).tier(), 'down');
    await drainAnnounce();
    h.sent.length = 0;
    wiring.notePongInbound(h.a1.link, h.d);
    await drainAnnounce();
    oneEach(h, 'notePongInbound -> up');
    assert.notEqual(framesFor(h, BOX_A)[0].frame.tier, 'down');
  }
});

test('a replacement viewer link announces the recovery its pages were never told', async () => {
  const c = clock();
  const sent = [];
  const v1 = viewLink(BOX_A); // the OLD viewer link (has a page)
  const links = [v1.link];
  const d = { now: c.now, listLinks: () => links, sendFrame: (ctx, frame) => sent.push({ machine: ctx.machine, frame, at: c.now() }) };

  wiring.noteHello(v1.link, d);
  linkState.noteState(v1.link, { state: linkState.LINK_STATE.OPEN }, d);
  wiring.noteInbound(v1.link, Buffer.from('i'), d);
  await drainAnnounce();
  assert.deepEqual(sent, [], 'a healthy first-ever link says nothing');

  // The dial fails: the page is told `down` on the TIER axis alone (the link state stays open, so the
  // `_openPending` banner map is NOT the mechanism here — its missing per-machine TIER news is).
  wiring.noteReconnect(v1.link, 'probe-deadline', d);
  wiring.noteRetry(v1.link, d);
  wiring.noteRetry(v1.link, d);
  await drainAnnounce();
  assert.equal(lq.peek(BOX_A).tier(), 'down', 'the estimator is down');
  assert.ok(sent.length >= 1, 'the page was told the box went down');
  assert.equal(sent[sent.length - 1].frame.tier, 'down', 'the page was told down');
  assert.equal(sent[sent.length - 1].frame.state, 'open', 'no state banner — this is the tier axis alone');
  assert.equal(linkState.tierTold(BOX_A), 'down', 'the machine\'s pages were told down');

  // The old link is DESTROYED (the box is dialed again as a NEW object on the next hello).
  links.length = 0;
  wiring.noteLinkClosed(v1.link, d);

  // The estimator recovers on a viewerless CONTROL link: its frames reach no page.
  const control = { machineInstanceId: BOX_A, viewers: new Map() };
  links.push(control);
  wiring.noteHello(control, d);
  await drainAnnounce();
  assert.notEqual(lq.peek(BOX_A).tier(), 'down', 'the estimator recovered');
  const before = sent.length;

  // A NEW viewer-bearing link says hello: seeds its record from what the pages were TOLD.
  const v2 = viewLink(BOX_A);
  links.push(v2.link);
  wiring.noteHello(v2.link, d);
  linkState.noteState(v2.link, { state: linkState.LINK_STATE.OPEN }, d);
  await drainAnnounce();

  const reached = sent.slice(before).filter((f) => f.machine === BOX_A);
  assert.equal(reached.length, 1, 'exactly one frame reaches the new link\'s viewers');
  assert.notEqual(reached[0].frame.tier, 'down', 'and it is the recovery, not another down');
});

test('snapshot on attach sends ONE frame to the attaching viewer and nothing to the link\'s other viewer', () => {
  const c = clock();
  linkState.resetForTests(); // a hub restart: the module maps (_openPending, _tierTold) are empty
  const est = lq.forMachine(BOX_A, c);
  est.observeRtt(2000, { generation: 1, currentGeneration: 1 }); // rto 6000 -> raw poor
  assert.equal(est.tier(), 'poor');

  const frames = [];
  const d = { now: c.now, sendFrame: (ctx, frame) => frames.push({ ctx, frame }) };
  const attaching = { ws: { readyState: 1 } };
  const other = { ws: { readyState: 1 } };
  const l = { machineInstanceId: BOX_A, viewers: new Map([['s1', new Set([attaching])], ['s2', new Set([other])]]) };
  linkState.noteState(l, { state: linkState.LINK_STATE.OPEN }, d);
  assert.deepEqual(frames, [], 'a first-ever open link says nothing on its own');

  assert.equal(linkState.noteViewerAttached(l, attaching, d), true, 'the attaching viewer is sent the snapshot');
  assert.equal(frames.length, 1, 'exactly one frame');
  assert.equal(frames[0].ctx, attaching);
  assert.equal(frames[0].frame.state, 'open');
  assert.equal(frames[0].frame.tier, 'poor', 'the current tier rides the snapshot');
  assert.equal(frames.filter((f) => f.ctx === other).length, 0, 'the link\'s other viewer gets nothing');
});

// ---------------------------------------------------------------------------------------------
// The wiring's flag gate and its registry/catalog answers
// ---------------------------------------------------------------------------------------------

test('wiring flag OFF: noteHello is exactly `attempts = 0`, and every registry/catalog answer is today\'s', () => {
  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  const c = clock();
  const link = { machineInstanceId: BOX, attempts: 4, generation: 1 };
  wiring.noteHello(link, c);
  assert.equal(link.attempts, 0);
  assert.equal(lq.peek(BOX), null, 'flag OFF never creates an estimator');
  wiring.noteInbound(link, Buffer.from('x'), c);
  assert.equal(lq.peek(BOX), null);
  assert.equal(wiring.linkReachDetail(BOX, c.now()), '');
  assert.equal(wiring.probeTimeoutMs(BOX, 3000), 3000);
  assert.equal(wiring.keepsLiveRows(BOX, 'unknown'), false);
  assert.equal(wiring.onHeartbeat(link, c, () => assert.fail('no reconnect')), false);
  const lines = [];
  wiring._setLogForTests((line) => lines.push(line));
  wiring.logHealthChange({ instanceId: BOX, from: 'reachable', to: 'unknown', cause: 'probe' });
  assert.deepEqual(lines, []);
});

test('wiring flag ON: an open link with recent inbound is reach; the probe timeout follows the RTO; unknown keeps live rows unless down', () => {
  const c = clock();
  const link = { machineInstanceId: BOX, attempts: 3, generation: 1 };
  assert.equal(wiring.linkReachDetail(BOX, c.now()), '', 'no link, no reach');
  wiring.noteInbound(link, Buffer.from('hello'), c);
  wiring.noteHello(link, c);
  assert.equal(link.attempts, 3, 'the hello does NOT reset the ladder');
  assert.equal(wiring.linkReachDetail(BOX, c.now()), 'link-inbound');
  c.advance(44_999);
  assert.equal(wiring.linkReachDetail(BOX, c.now()), 'link-inbound');
  c.advance(1);
  assert.equal(wiring.linkReachDetail(BOX, c.now()), '', '45 s of silence is not reach');

  assert.equal(wiring.probeTimeoutMs(BOX, 3000), 3000, 'no RTT samples: the constant');
  lq.forMachine(BOX, c).observeRtt(3000, { generation: 1, currentGeneration: 1 }); // rto 9000
  assert.equal(wiring.probeTimeoutMs(BOX, 3000), 15000, 'clamp(2·9000, 3000, 15000)');

  assert.equal(wiring.keepsLiveRows(BOX, 'reachable'), false, 'only the unknown case is new');
  assert.equal(wiring.keepsLiveRows('no-estimator', 'unknown'), false, 'no estimator: today\'s parked rows');
  const fresh = { machineInstanceId: 'fresh-box', attempts: 0, generation: 1 };
  wiring.noteInbound(fresh, Buffer.from('x'), c);
  wiring.noteHello(fresh, c);
  assert.equal(wiring.keepsLiveRows('fresh-box', 'unknown'), true, 'unknown + tier fair: live rows');
  lq.forMachine('fresh-box', c).noteDialFailed();
  wiring.noteReconnect(fresh, 'x', c);
  wiring.noteRetry(fresh, c);
  wiring.noteRetry(fresh, c); // a second redial with no hello since: the dial failed
  assert.equal(lq.peek('fresh-box').tier(), 'down');
  assert.equal(wiring.keepsLiveRows('fresh-box', 'unknown'), false, 'tier down: parked rows as today');
});

test('(format): one [machine-registry] health line per transition event', () => {
  const lines = [];
  wiring._setLogForTests((line) => lines.push(line));
  wiring.logHealthChange({ instanceId: 'box-b', from: 'reachable', to: 'unknown', cause: 'probe' });
  assert.deepEqual(lines, ['[machine-registry] health id=box-b from=reachable to=unknown cause=probe']);
});

// =================================================================================================
// The former `link-quality-phone-parity` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
describe('link-quality-phone-parity', () => {
  // Link-quality ("Parity with the
  // phone estimator"): the hub's estimator (lib/link-quality.js) is a PORT of the phone's
  // RFC 6298 liveness estimator (public/m/reconnect-policy.js createWsLiveness). The phone file is a
  // browser IIFE that lib/ must not require, so this test loads it the way a browser does — in a `vm`
  // context with no `module`, reading `CtmReconnectPolicy` off the sandbox global — and pins that the
  // same RTT sequence gives the same deadline from both: phone pongDeadlineMs() === hub slowAfterMs().
  // A change to either estimator without the other fails here.
  //
  // Deterministic: a seeded PRNG (mulberry32) generates the 50 sequences; no clock, no timers.
  //

  const PHONE_FILE = path.join(__dirname, '..', 'public', 'm', 'reconnect-policy.js');

  /** Load the phone policy exactly as the browser does: no CommonJS `module`, the IIFE writes the global. */
  function loadPhonePolicy() {
    const sandbox = { console };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(PHONE_FILE, 'utf8'), sandbox, { filename: PHONE_FILE });
    assert.ok(sandbox.CtmReconnectPolicy, 'the phone IIFE published CtmReconnectPolicy on its global');
    return sandbox.CtmReconnectPolicy;
  }

  /** mulberry32: a tiny deterministic PRNG so the 50 sequences are the same on every run. */
  function prng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  afterEach(() => lq._resetForTests());

  test('the phone file loads in a vm context and its constants match the hub DEFAULTS', () => {
    const phone = loadPhonePolicy();
    assert.equal(phone.WS_MIN_PONG_DEADLINE_MS, lq.DEFAULTS.slowMinMs);
    assert.equal(phone.WS_MAX_PONG_DEADLINE_MS, lq.DEFAULTS.slowMaxMs);
    assert.equal(phone.WS_DEAD_AFTER_MS, lq.DEFAULTS.deadAfterMs);
    const fresh = phone.createWsLiveness();
    assert.equal(fresh.pongDeadlineMs(), lq.forMachine('fresh', { now: () => 0 }).slowAfterMs(), 'no samples: both answer the floor');
  });

  test('50 random RTT sequences give equal deadlines from createWsLiveness().pongDeadlineMs() and slowAfterMs()', () => {
    const phone = loadPhonePolicy();
    const rand = prng(20261123);
    let compared = 0;
    for (let seq = 0; seq < 50; seq += 1) {
      const liveness = phone.createWsLiveness();
      const est = lq.forMachine(`parity-${seq}`, { now: () => 0 });
      const length = 1 + Math.floor(rand() * 40);
      // Mixed regimes: LAN (20-300 ms), a slow link (p50 ~750 ms, tail to 9 s), and spikes.
      const regime = seq % 3;
      for (let i = 0; i < length; i += 1) {
        const r = rand();
        const rtt = regime === 0 ? 20 + r * 280
          : regime === 1 ? (r < 0.5 ? 200 + r * 1100 : r < 0.95 ? 750 + (r - 0.5) * 6800 : 3800 + (r - 0.95) * 104000)
            : Math.round(r * 12000);
        liveness.observePong(rtt);
        est.observeRtt(rtt, { generation: 1, currentGeneration: 1 });
        assert.equal(est.slowAfterMs(), liveness.pongDeadlineMs(), `sequence ${seq}, sample ${i} (rtt ${rtt})`);
        compared += 1;
      }
      const phoneSnap = liveness.snapshot();
      const hubSnap = est.snapshot();
      assert.equal(hubSnap.srttMs, phoneSnap.srttMs, `sequence ${seq}: SRTT`);
      assert.equal(hubSnap.rttvarMs, phoneSnap.rttvarMs, `sequence ${seq}: RTTVAR`);
    }
    assert.ok(compared >= 50, `every sequence compared at least once (${compared} comparisons)`);
  });
});

// =================================================================================================
// The former tests/remote-machine-link-byte-liveness.test.js, folded in to stay under the test-file
// ceiling. Every case keeps its name; its hooks are scoped to this describe (they do not run for this
// file's other cases).
//
// Inbound BYTE progress on the underlying transport counts as liveness.
//
// The regression this pins: a box's multi-MiB catalog frame takes many seconds
// to cross a slow relay. While it is in flight no COMPLETE ws message and no pong land, so the hub's
// 15 s x 2 ping-miss rule (lib/remote-machine-link/parts/01-configure.js heartbeatTick) and the
// link-quality `inbound-dead` bound (lib/link-quality-wiring.js onHeartbeat, 45 s) both forced a
// reconnect on a link that was demonstrably receiving bytes.
//
// Hermetic by construction, exactly like tests/remote-machine-link.test.js: an injected WebSocket, an
// injected clock (`deps.now`) and injected timers, so the 15 s / 45 s / 120 s windows are SIMULATED
// time and the run never sleeps. The socket counter is the real `ws` shape — the upgraded transport
// at `ws._socket.bytesRead`.
// =================================================================================================
describe('remote-machine-link byte liveness', () => {
  const HEARTBEAT_MS = 15000; // lib/remote-machine-link.js HEARTBEAT_MS
  const DEAD_AFTER_MS = 45000; // lib/link-quality.js DEFAULTS.deadAfterMs (== wiring.DEAD_AFTER_MS)

  /** The fixtures' deps plus a mutable clock the link reads through `d.now`. */
  function clockedDeps(overrides = {}) {
    const h = makeDeps(overrides);
    const clock = { t: 1_700_000_000_000 };
    h.clock = clock;
    h.deps.now = () => clock.t;
    return h;
  }

  /** A live ws transport counter of the shape `ws` exposes on its upgraded socket. */
  function transport(bytesRead = 0) {
    return { _socket: { bytesRead } };
  }

  beforeEach(() => {
    FakeBoxSocket.reset();
    link._resetForTests();
    wiring._resetForTests();
  });

  afterEach(() => {
    delete process.env.CTM_LINK_BYTE_LIVENESS;
    delete process.env.CTM_LINK_QUALITY_ADAPT;
    wiring._resetForTests();
  });

  // ---------------------------------------------------------------------------------------------
  // The relay rule, driven through heartbeatTick
  // ---------------------------------------------------------------------------------------------

  test('inbound bytes grow while pongs are withheld for 120 s — the link is NOT reconnected', () => {
    const h = clockedDeps();
    const { link: l, socket } = readyLink(h);
    const t = transport(1000);
    socket._socket = t._socket;

    const ticks = 120000 / HEARTBEAT_MS; // 8 ticks == 120 s
    for (let i = 0; i < ticks; i += 1) {
      h.clock.t += HEARTBEAT_MS;
      t._socket.bytesRead += 4096; // bytes keep arriving; no complete frame, no pong
      link.heartbeatTick(l, h.deps);
    }

    assert.equal(l.ready, true, 'still up after 120 s of byte progress (no pong, no complete frame)');
    assert.equal(socket.terminated, false, 'never reconnected');
    assert.equal(l.pingMisses, 1, 'byte progress reset the miss count every tick, so it never reached the limit');
    assert.ok(socket.pings >= ticks, 'the heartbeat kept probing throughout');
    assert.equal(h.timers.intervalCount(), 1, 'the liveness interval is still the one opened at hello');
  });

  test('zero byte growth and no pong — reconnect at the existing 45 s bound', () => {
    const h = clockedDeps();
    const { link: l, socket } = readyLink(h);
    socket._socket = transport(1000)._socket; // a static counter: nothing arrives

    let firstTerminatedMs = null;
    for (let i = 1; i <= 5; i += 1) {
      h.clock.t += HEARTBEAT_MS;
      link.heartbeatTick(l, h.deps);
      if (socket.terminated && firstTerminatedMs === null) firstTerminatedMs = i * HEARTBEAT_MS;
    }

    assert.equal(firstTerminatedMs, DEAD_AFTER_MS, 'inbound-dead fires at exactly 45 s (3 x 15 s)');
    assert.equal(l.ready, false, 'and the link left the ready state');
  });

  test('a transport with no byte counter is unaffected — the ping-miss rule still reconnects', () => {
    const h = clockedDeps();
    const { link: l, socket } = readyLink(h); // FakeBoxSocket exposes no `_socket`

    let firstTerminatedMs = null;
    for (let i = 1; i <= 5; i += 1) {
      h.clock.t += HEARTBEAT_MS;
      link.heartbeatTick(l, h.deps);
      if (socket.terminated && firstTerminatedMs === null) firstTerminatedMs = i * HEARTBEAT_MS;
    }

    assert.equal(firstTerminatedMs, DEAD_AFTER_MS, 'no counter: today\'s bounds, unchanged');
  });

  test('CTM_LINK_BYTE_LIVENESS=0 restores pongs-only — growing bytes no longer hold the link open', () => {
    process.env.CTM_LINK_BYTE_LIVENESS = '0';
    const h = clockedDeps();
    const { link: l, socket } = readyLink(h);
    const t = transport(1000);
    socket._socket = t._socket;

    let firstTerminatedMs = null;
    for (let i = 1; i <= 5; i += 1) {
      h.clock.t += HEARTBEAT_MS;
      t._socket.bytesRead += 4096; // bytes ARE arriving — the kill switch says ignore them
      link.heartbeatTick(l, h.deps);
      if (socket.terminated && firstTerminatedMs === null) firstTerminatedMs = i * HEARTBEAT_MS;
    }

    assert.equal(firstTerminatedMs, DEAD_AFTER_MS, 'flag OFF: inbound byte progress is not liveness');
  });

  // ---------------------------------------------------------------------------------------------
  // The wiring entry points in isolation (lib/link-quality-wiring.js)
  // ---------------------------------------------------------------------------------------------

  test('inboundBytesOf: reads ws._socket.bytesRead, a bare duplex .bytesRead, and null with neither', () => {
    assert.equal(wiring.inboundBytesOf({ socket: { _socket: { bytesRead: 7 } } }), 7, 'ws client: the upgraded socket');
    assert.equal(wiring.inboundBytesOf({ socket: { socket: { bytesRead: 9 } } }), 9, 'a duplex: its own transport');
    assert.equal(wiring.inboundBytesOf({ socket: { bytesRead: 11 } }), 11, 'a bare net.Socket: itself');
    assert.equal(wiring.inboundBytesOf({ socket: {} }), null, 'no counter: null, never 0');
    assert.equal(wiring.inboundBytesOf({ socket: { _socket: { bytesRead: 'x' } } }), null, 'a non-number is not a counter');
    assert.equal(wiring.inboundBytesOf(null), null);
    assert.equal(wiring.inboundBytesOf({}), null);
  });

  test('noteByteProgress: the first sample is not growth; growth is true once; equal/decrease is false', () => {
    const d = { now: () => 1000 };
    const l = { socket: { _socket: { bytesRead: 100 } } };
    assert.equal(wiring.noteByteProgress(l, d), false, 'first sample only remembers the counter');
    assert.equal(l.lqBytesRead, 100);
    assert.equal(wiring.noteByteProgress(l, d), false, 'an unchanged counter is not progress');
    l.socket._socket.bytesRead = 250;
    assert.equal(wiring.noteByteProgress(l, d), true, 'growth is progress');
    assert.equal(l.lqPongAt, 1000, 'and it stamps the link-quality inbound time like a pong');
    assert.equal(wiring.noteByteProgress(l, d), false, 'the same counter again is not progress');
    l.socket._socket.bytesRead = 200;
    assert.equal(wiring.noteByteProgress(l, d), false, 'a counter that went backwards is not progress');
  });

  test('noteByteProgress: no counter, or the flag off, is a no-op', () => {
    const d = { now: () => 1000 };
    assert.equal(wiring.noteByteProgress({ socket: {} }, d), false, 'no counter, no progress');
    process.env.CTM_LINK_BYTE_LIVENESS = '0';
    const l = { socket: { _socket: { bytesRead: 5 } } };
    wiring.noteByteProgress(l, d);
    l.socket._socket.bytesRead = 500;
    assert.equal(wiring.noteByteProgress(l, d), false, 'flag OFF: never reports progress');
    assert.equal(l.lqPongAt, undefined, 'and never stamps');
  });

  // ---------------------------------------------------------------------------------------------
  // The REAL hub TUNNEL transport shape (the path a hub log names `path=via… reason=tunnel`)
  //
  // On a LAN dial the hub's link goes out through the tunnel: lib/peer-path.js openTunnel resolves a
  // `ws.createWebSocketStream(ws)` Duplex, and lib/peer-transport/parts/01-note-socket.js
  // _startPinnedAttempt then wraps THAT Duplex in pinned TLS — `tls.connect({ ...options, socket: duplex,
  // rejectUnauthorized:false, checkServerIdentity })` (lines 375-419) — and hands the resulting socket to
  // the ws client via `createConnection` (line 624, `pinnedDialOptions`). So the link's `ws._socket` is a
  // TLSSocket, NOT the raw Duplex. This test builds that exact composition (a real ws tunnel + a real
  // pinned-TLS-over-Duplex handshake + `new WebSocket(url, { createConnection })`) against a real leaf
  // from lib/lan-tls.js, and proves `inboundBytesOf` reads a GROWING numeric counter while a large payload
  // is still incomplete.
  // ---------------------------------------------------------------------------------------------

  /** A throwaway data dir for the LAN leaf (outside the repo — no in-tree writes). */
  function _tmpDataDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-byte-liveness-'));
  }

  /**
   * Bring up the hub tunnel path end to end, in-process:
   *   hub ws client --createConnection--> TLSSocket --socket: hubDuplex-->[real ws tunnel]--> boxDuplex
   *   box: new tls.TLSSocket(boxDuplex, {isServer:true}) feeds an HTTP server that serves the ws upgrade.
   * `samples` records `hubWs._socket.bytesRead` every 2 ms until the payload completes.
   */
  function startTunnelLink(material, { chunks = 48, chunkBytes = 64 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      const secureContext = tls.createSecureContext({ key: material.keyPem, cert: material.certPem });
      const relay = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
      const state = { hubDuplex: null, boxDuplex: null, tlsClient: null, hubWs: null, delivered: 0, samples: [], chunks };
      const bail = (err) => { state.close(); reject(err); };
      state.close = () => {
        if (state.timer) clearInterval(state.timer);
        for (const ws of relay.clients) { try { ws.terminate(); } catch { /* expected: already gone */ } }
        try { state.hubWs && state.hubWs.terminate(); } catch { /* expected: already gone */ }
        try { relay.close(); } catch { /* expected: already closing */ }
      };
      relay.once('listening', () => {
        const port = relay.address().port;
        const hubTunnelWs = new WebSocket(`ws://127.0.0.1:${port}/tunnel`, { perMessageDeflate: false });
        hubTunnelWs.on('error', bail);
        hubTunnelWs.on('open', () => {
          const hubDuplex = createWebSocketStream(hubTunnelWs); // <-- lib/peer-path.js openTunnel's resolution
          state.hubDuplex = hubDuplex;
          const tlsClient = tls.connect({ socket: hubDuplex, rejectUnauthorized: false, servername: 'box.test' });
          state.tlsClient = tlsClient;
          tlsClient.on('error', bail);
          // NB the URL host MUST be loopback: the repo's test network guard (packages/shared/network/
          // external-network-guard.js) patches http/https.request and refuses any non-loopback host by
          // NAME before node:http ever reaches `createConnection` — a `wss://box.test/` url throws
          // CTM_EXTERNAL_NETWORK_DISABLED in the test environment. The TLS identity is unchanged: the
          // socket is already the pinned TLSSocket below, and SNI stays `box.test`.
          const hubWs = new WebSocket(`wss://127.0.0.1:${port}/`, {
            rejectUnauthorized: false,
            perMessageDeflate: false,
            createConnection: (_o, cb) => { cb(null, tlsClient); return undefined; }, // <-- the link's dial prologue
          });
          state.hubWs = hubWs;
          hubWs.on('error', bail);
          hubWs.on('message', () => {
            state.delivered += 1;
            if (state.delivered >= chunks) { clearInterval(state.timer); resolve(state); }
          });
          state.timer = setInterval(() => {
            if (hubWs._socket) state.samples.push({ delivered: state.delivered, bytesRead: hubWs._socket.bytesRead });
          }, 2);
        });
      });
      relay.on('connection', (boxTunnelWs) => {
        const boxDuplex = createWebSocketStream(boxTunnelWs);
        state.boxDuplex = boxDuplex;
        const tlsServer = new tls.TLSSocket(boxDuplex, { isServer: true, secureContext, requestCert: false });
        tlsServer.on('error', () => { /* expected: a torn-down fixture */ });
        const httpServer = http.createServer();
        const wss = new WebSocketServer({ noServer: true });
        httpServer.on('upgrade', (req, socket, head) => {
          wss.handleUpgrade(req, socket, head, (ws) => {
            let n = 0;
            const send = () => { if (n >= chunks) return; ws.send(Buffer.alloc(chunkBytes, 0x42)); n += 1; setTimeout(send, 1); };
            send();
          });
        });
        httpServer.emit('connection', tlsServer);
      });
      setTimeout(() => { if (state.delivered < chunks) { state.close(); reject(new Error('tunnel fixture timed out')); } }, 8000).unref?.();
    });
  }

  test('on the hub TUNNEL path the link socket is a TLSSocket over the tunnel Duplex, and bytesRead grows while a large frame is incomplete', async () => {
    const material = await ensureLanTlsMaterial({ dataDir: _tmpDataDir(), hostname: 'box.test', ips: ['127.0.0.1'] });
    const state = await startTunnelLink(material);
    try {
      assert.equal(typeof state.hubDuplex.bytesRead, 'undefined', 'the tunnel Duplex itself has NO byte counter');
      assert.equal(state.boxDuplex.constructor.name, 'Duplex', 'and neither end is a net/TLS socket on its own');
      assert.equal(state.hubWs._socket, state.tlsClient, 'the ws client sits on the TLSSocket the pinned dial handed over');
      assert.equal(state.hubWs._socket.constructor.name, 'TLSSocket', 'ws._socket is a TLSSocket, not the raw Duplex');

      const link = { socket: state.hubWs };
      assert.equal(typeof wiring.inboundBytesOf(link), 'number', 'inboundBytesOf reads a numeric counter on the tunnel path');
      assert.ok(wiring.inboundBytesOf(link) > 0, 'and the counter has counted the bytes already received');

      const grewWhileIncomplete = state.samples.some((s) => typeof s.bytesRead === 'number' && s.bytesRead > 0 && s.delivered < state.chunks);
      assert.ok(grewWhileIncomplete, 'bytesRead grew while the payload was still incomplete');
      assert.ok(state.samples.length >= 2, 'the sampler saw the counter more than once');
      const first = state.samples[0];
      const last = state.samples[state.samples.length - 1];
      assert.ok(last.bytesRead > first.bytesRead, 'it kept growing across samples (not a frozen counter)');

      // End-to-end on this transport. NB `TLSSocket.bytesRead` is a GETTER ONLY (a real assignment
      // throws "Cannot set property bytesRead of #<Socket> which has only a getter" — probe 7), so the
      // "previous tick" is expressed by seeding lqBytesRead with a REAL counter observed mid-stream.
      const d = { now: () => 1000 };
      const l = { socket: state.hubWs };
      l.lqBytesRead = wiring.inboundBytesOf(l);
      assert.equal(wiring.noteByteProgress(l, d), false, 'no new bytes since the last tick is not progress');
      l.lqBytesRead = first.bytesRead; // an earlier real counter, seen while the payload was still in flight
      assert.equal(wiring.noteByteProgress(l, d), true, 'bytes that really arrived after that tick are progress on the tunnel path');
      assert.equal(l.lqPongAt, 1000, 'and it stamps the inbound time like a pong');
      assert.equal(wiring.noteByteProgress(l, d), false, 'and the tick after that, with nothing new, is not progress again');
    } finally {
      state.close();
    }
  });
});
