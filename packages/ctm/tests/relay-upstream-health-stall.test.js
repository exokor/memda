'use strict';

// The delivery probe, proved against a REAL ws pair on loopback with a MOCK clock.
//
// The probe's whole claim is a WIRE fact: a ping rides the same ordered byte stream as the data
// frames written before it, so the peer's pong is the receipt for every one of them. A fake socket
// cannot prove that — it can only restate the code — so this file dials a real `ws` server and, for
// the stall cases, `pause()`s its raw socket (the shape: the far end stops reading while
// box -> hub frames still flowed). Nothing else on the hub can see that inside 4 s, which is the
// point: the 15 s x 2 heartbeat is 30 s at the earliest, and a viewer reloaded at 13 s and 25 s.
//
// The clock and every timer are the harness's, so no case sleeps 4 s; the only real waits are the
// loopback round trips (`waitFor`), and each is bounded.
//
// The relayed-input ledger suite — the hub-side ledger, the box-side dedupe +
// current-socket gate and the end-to-end replay proof — was folded in here from
// tests/relay-input-replay.test.js to stay under the test-file-count ceiling
// (lint/test-file-count-baseline.json), which is never raised (fold, do not raise). Its three describe
// blocks keep their own `before`/`after`/`beforeEach` hooks, so THIS file's own stall tests above run
// exactly as before; the module imports are merged once below (no duplicate bindings).

const { test, before, after, beforeEach, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const link = require('../lib/remote-machine-link');
const health = require('../lib/relay-upstream-health');
const relayLedger = require('../lib/relay-input-ledger');
const dedupe = require('../lib/relay-input-dedupe');
const relayHeldOrder = require('../lib/relay-held-order');
const rollup = require('../lib/relay-input-rollup');
const { makeDeps, readyLink, fakeCtx, BOX } = require('./helpers/remote-machine-link-fixtures');
const { waitFor } = require('../../../tools/wait-for');

const LOOPBACK = '127.0.0.1'; // loopback only: the external-network guard refuses anything else in this tier
const ROUND_TRIP_MS = 4000; // waitFor budget for a loopback round trip (not a sleep — a bound)

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

/** Injected timers: nothing here is real, and `armedFns` keeps the callbacks a `clearTimeoutFn`
 *  removed, so a STALE deadline can still be fired on purpose. */
function mockTimers() {
  let seq = 0;
  const timeouts = new Map();
  const intervals = new Map();
  const armedFns = [];
  return {
    setTimeoutFn(fn, ms) { const id = ++seq; timeouts.set(id, { fn, ms }); armedFns.push(fn); return id; },
    clearTimeoutFn(id) { timeouts.delete(id); },
    setIntervalFn(fn, ms) { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
    clearIntervalFn(id) { intervals.delete(id); },
    pendingDelays: () => [...timeouts.values()].map((t) => t.ms),
    pendingCount: () => timeouts.size,
    /** Fire the earliest-armed pending timeout (the probe deadline is the only one a probe arms). */
    fireNext() {
      const entry = [...timeouts.entries()][0];
      if (!entry) return false;
      timeouts.delete(entry[0]);
      entry[1].fn();
      return true;
    },
    intervalCount: () => intervals.size,
    armedFns,
  };
}

/** A REAL ws listener on an OS-assigned loopback port, recording what actually arrived, in order. */
function startBox() {
  const events = [];
  const sockets = [];
  const wss = new WebSocketServer({ host: LOOPBACK, port: 0 });
  wss.on('connection', (socket) => {
    sockets.push(socket);
    socket.on('message', (raw) => { try { events.push(`frame:${JSON.parse(String(raw)).type}`); } catch { events.push('frame:?'); } });
    socket.on('ping', () => events.push('ping'));
  });
  return new Promise((resolve) => wss.once('listening', () => resolve({ wss, events, sockets, port: wss.address().port })));
}

/** The hub-side dial log: an instance count is a reconnect count, a `ping()` count is a probe count. */
function dialer(pings) {
  return class CountingWebSocket extends WebSocket {
    constructor(...args) { super(...args); dialer.dials.push(args[0]); }
    ping(...args) { pings.count += 1; return super.ping(...args); }
  };
}
dialer.dials = [];

/** The whole injected deps object: the real ws class dials the real box, everything else is a double. */
function depsFor(box, timers, clock, rows, lines, extra = {}) {
  const pings = { count: 0 };
  const Counting = dialer(pings);
  return {
    pings,
    dials: dialer.dials,
    deps: makeDeps({
      WebSocket: Counting,
      machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box Alpha', url: `http://${LOOPBACK}:${box.port}`, enabled: true, health: 'reachable' } : null),
      now: () => clock.t,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
      log: { warn() {}, log: (line) => lines.push(line) }, env: { CTM_INSTANCE_TAG: 'ctm-hub' }, // the shared fixture turns the probe OFF for its pong-less fake box; this file runs a real ws pair, so the default (ON) applies
      ...extra,
    }).deps,
  };
}

/** Dial the box, complete its handshake, return the live link. */
async function openReadyLink(box, deps) {
  const l = link.openLink(BOX, deps);
  assert.ok(l, 'openLink dials a reachable machine');
  await waitFor(() => box.sockets.length === 1, { timeoutMs: ROUND_TRIP_MS, label: 'box accepts the dial' });
  box.sockets[0].send(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } }));
  await waitFor(() => l.ready === true, { timeoutMs: ROUND_TRIP_MS, label: 'hello makes the link ready' });
  return l;
}

function inputWrite(l, id, deps, data = 'x') {
  return link.forward(l, { type: 'input', id, data }, fakeCtx('tab').ctx, deps);
}

const boxes = [];
async function newBox() {
  const box = await startBox();
  boxes.push(box);
  return box;
}

/** Per-test isolation: the relay's link map and the drop ledger are module state (a test that throws
 *  halfway must not hand its link to the next one). */
function setup() {
  link._resetForTests();
  health.resetForTests();
  rollup._resetForTests();
  dialer.dials.length = 0;
}

before(() => { setup(); process.env.CTM_LINK_QUALITY_ADAPT = '0'; }); // this file pins the FIXED 4 s probe = the flag-OFF path; the adaptive two-timer probe is pinned in tests/relay-upstream-health-drops.test.js

after(async () => {
  for (const box of boxes) {
    for (const socket of box.sockets) { try { socket.terminate(); } catch { /* expected: an already-dead fixture socket */ } }
    try { box.wss.close(); } catch { /* expected: an already-closed fixture server */ }
  }
  link._resetForTests();
  health.resetForTests();
  rollup._resetForTests();
  delete process.env.CTM_RELAY_DELIVERY_PROBE; delete process.env.CTM_LINK_QUALITY_ADAPT;
});

/** The stall rows this file's tests look for. */
const stalls = (rows) => rows.filter((row) => row.event === 'relay-upstream-stall');

// ---------------------------------------------------------------------------------------------
// The deadline, the flag and the stale timer
// ---------------------------------------------------------------------------------------------

test('one input write to a PAUSED far end gives exactly one relay-upstream-stall row and one reconnect at 4000 ms', async () => {
  setup();
  const box = await newBox();
  const timers = mockTimers();
  const clock = { t: 1000 };
  const rows = [];
  const lines = [];
  const h = depsFor(box, timers, clock, rows, lines);
  const l = await openReadyLink(box, h.deps);
  assert.equal(h.dials.length, 1, 'one dial so far');

  // The one-way stall: the far end stops READING. The hub's socket still accepts every write, which
  // is exactly why `send()` proves nothing and why `bufferedAmount` is not the trigger.
  box.sockets[0]._socket.pause();

  assert.equal(inputWrite(l, 's1', h.deps), true, 'the write is accepted by the hub socket');
  assert.equal(h.pings.count, 1, 'the write armed ONE probe, so the hub pinged once');
  assert.deepEqual(timers.pendingDelays(), [health.PROBE_DEADLINE_MS], 'and armed the 4 s deadline on the injected timer');
  assert.equal(timers.intervalCount(), 1, 'the 15 s heartbeat is still the only interval (unchanged)');

  clock.t += health.PROBE_DEADLINE_MS;
  assert.equal(timers.fireNext(), true, 'the deadline timer fires');
  timers.fireNext(); // the reconnect backoff the deadline scheduled: dials again, arm nothing further

  const stallRows = stalls(rows);
  assert.equal(stallRows.length, 1, 'exactly one relay-upstream-stall row');
  const details = stallRows[0].details;
  assert.equal(stallRows[0].sessionId, 's1', 'the row names the session of the last write');
  assert.equal(details.machine, BOX);
  assert.equal(details.kind, 'control');
  assert.equal(details.ageMs, health.PROBE_DEADLINE_MS, 'ageMs is measured from the ping');
  assert.equal(details.writes, 1);
  assert.equal(details.firstType, 'input');
  assert.equal(details.generation, 1, 'the generation the probe was armed on');
  assert.equal(typeof details.bufferedAmount, 'number', 'bufferedAmount is RECORDED (never the trigger)');
  assert.equal(details.sinceInboundMs, health.PROBE_DEADLINE_MS, 'the last box -> hub frame is the handshake — inbound traffic still flowing is the silent-stall signature');
  assert.equal(details.linkAgeMs, health.PROBE_DEADLINE_MS);

  assert.equal(lines.filter((line) => line.startsWith('[machine-link] stall id=')).length, 1, 'exactly one stall log line');
  assert.match(lines.find((line) => line.startsWith('[machine-link] stall id=')), /^\[machine-link\] stall id=\S+ kind=control ageMs=4000 writes=1 buffered=\d+$/);
  assert.equal(h.dials.length, 2, 'exactly ONE reconnect, from the deadline the probe armed');
  assert.equal(l.probe, null, 'the probe was cleared before the record was written');
  link._resetForTests();
});

test('200 input writes to a healthy box record no stall, reconnect nothing, and send at most one ping per pong', async () => {
  setup();
  const box = await newBox();
  const timers = mockTimers();
  const clock = { t: 5000 };
  const rows = [];
  const lines = [];
  const h = depsFor(box, timers, clock, rows, lines);
  const l = await openReadyLink(box, h.deps);

  let pongs = 0;
  l.socket.on('pong', () => { pongs += 1; });
  for (let i = 0; i < 200; i += 1) inputWrite(l, 's1', h.deps, String(i));
  await waitFor(() => l.probe === null && pongs > 0, { timeoutMs: ROUND_TRIP_MS, label: 'the healthy round trips settle the probe' });

  assert.equal(stalls(rows).length, 0, 'no stall row for a healthy far end');
  assert.equal(h.dials.length, 1, 'no reconnect');
  assert.ok(h.pings.count <= pongs + 1, `at most one ping per pong round trip (pings=${h.pings.count} pongs=${pongs})`);
  assert.deepEqual(timers.pendingDelays(), [], 'every deadline was cleared by its pong — nothing is left armed');
  assert.equal(l.probe, null);
  link._resetForTests();
});

test('pausing the far end only AFTER the first pong still catches the stall', async () => {
  setup();
  const box = await newBox();
  const timers = mockTimers();
  const clock = { t: 9000 };
  const rows = [];
  const lines = [];
  const h = depsFor(box, timers, clock, rows, lines);
  const l = await openReadyLink(box, h.deps);

  let pongs = 0;
  l.socket.on('pong', () => { pongs += 1; });
  inputWrite(l, 's1', h.deps, 'a');
  await waitFor(() => pongs >= 1 && l.probe === null, { timeoutMs: ROUND_TRIP_MS, label: 'the first probe is acknowledged' });
  assert.equal(stalls(rows).length, 0, 'the first write was acknowledged in time');

  box.sockets[0]._socket.pause(); // the stall begins mid-session, after a healthy exchange
  inputWrite(l, 's1', h.deps, 'b');
  await waitFor(() => l.probe !== null, { timeoutMs: ROUND_TRIP_MS, label: 'the second write arms a fresh probe' });

  clock.t += health.PROBE_DEADLINE_MS;
  timers.fireNext(); // the deadline
  timers.fireNext(); // the reconnect backoff it scheduled
  assert.equal(stalls(rows).length, 1, 'the stall after the first pong is still caught');
  assert.equal(h.dials.length, 2, 'and recovered exactly once');
  link._resetForTests();
});

test('CTM_RELAY_DELIVERY_PROBE=0 disables the pings and the deadline (default, unset, is ON)', async () => {
  setup();
  const box = await newBox();
  const timers = mockTimers();
  const clock = { t: 100 };
  const rows = [];
  const lines = [];
  let h = depsFor(box, timers, clock, rows, lines, { env: process.env });
  assert.equal(health.probeEnabled(process.env), true, 'the default, with the variable unset, is ON');
  process.env.CTM_RELAY_DELIVERY_PROBE = '0';
  try {
    assert.equal(health.probeEnabled(process.env), false);
    const l = await openReadyLink(box, h.deps);
    assert.equal(inputWrite(l, 's1', h.deps), true, 'the write still goes out — only the probe is off');
    assert.equal(h.pings.count, 0, 'no ping');
    assert.deepEqual(timers.pendingDelays(), [], 'no deadline');
    assert.ok(!l.probe, 'no probe is armed');
    assert.equal(box.events.filter((event) => event === 'ping').length, 0);
    assert.equal(stalls(rows).length, 0);
    link._resetForTests();
  } finally {
    delete process.env.CTM_RELAY_DELIVERY_PROBE;
  }
});

test('a deadline armed on generation N never acts on generation N+1', async () => {
  setup();
  // (i) the real path: a link closed after arming leaves a timer the harness still holds.
  const box = await newBox();
  const timers = mockTimers();
  const clock = { t: 200 };
  const rows = [];
  const lines = [];
  const h = depsFor(box, timers, clock, rows, lines);
  const l = await openReadyLink(box, h.deps);
  box.sockets[0]._socket.pause();
  inputWrite(l, 's1', h.deps);
  const staleProbe = l.probe;
  assert.ok(staleProbe, 'a probe is in flight');
  link.closeLink(l, h.deps); // bumps the generation and clears the probe

  clock.t += health.PROBE_DEADLINE_MS;
  timers.armedFns[timers.armedFns.length - 1](); // fire the deadline that belonged to the OLD generation
  assert.equal(stalls(rows).length, 0, 'a stale deadline records nothing');
  assert.equal(lines.filter((line) => line.includes('reason=probe-deadline')).length, 0, 'and reconnects nothing');
  assert.equal(h.dials.length, 1);

  // (ii) the same guard, driven directly: `onProbeDeadline` is exported for exactly this.
  const reconnects = [];
  const live = { machineInstanceId: BOX, kind: 'control', generation: 5, socket: null, lastInboundAt: 0, openedAt: 0 };
  health.onProbeDeadline(live, h.deps, (target, _d, reason) => reconnects.push(reason), { ...staleProbe, generation: 4 });
  assert.deepEqual(reconnects, [], 'an old-generation probe is a no-op');
  health.onProbeDeadline(live, h.deps, (target, _d, reason) => reconnects.push(reason), { ...staleProbe, generation: 5 });
  assert.deepEqual(reconnects, ['probe-deadline'], 'the CURRENT generation still recovers');
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Ordering proof — pins the ordering to ws 8.22
// ---------------------------------------------------------------------------------------------

test('ordering proof: the hub ping for a write arrives at the far end AFTER the frames written before it', async () => {
  setup();
  const box = await newBox();
  const timers = mockTimers();
  const clock = { t: 42 };
  const rows = [];
  const lines = [];
  const h = depsFor(box, timers, clock, rows, lines);
  const l = await openReadyLink(box, h.deps);
  box.events.length = 0;

  inputWrite(l, 's1', h.deps, 'A');
  inputWrite(l, 's1', h.deps, 'B');
  inputWrite(l, 's1', h.deps, 'C');
  await waitFor(() => box.events.filter((event) => event === 'ping').length >= 2, { timeoutMs: ROUND_TRIP_MS, label: 'the reprobe ping reaches the far end' });

  const frames = box.events.filter((event) => event.startsWith('frame:'));
  assert.deepEqual(frames, ['frame:input', 'frame:input', 'frame:input'], 'all three writes crossed, in order');
  const lastPing = box.events.lastIndexOf('ping');
  const lastFrame = box.events.lastIndexOf('frame:input');
  assert.ok(lastPing > lastFrame, `the covering ping is after the last frame (${box.events.join(',')})`);
  assert.deepEqual(box.events.slice(0, 2), ['frame:input', 'ping'], 'the first write arms the probe immediately — the ping rides behind it');
  link._resetForTests();
});

// =============================================================================================
// The hub-side input ledger, unit-level (was tests/relay-input-ledger.test.js)
//
// Pins the seq/mark/confirm/replay contract and the "a replay is never re-stamped" rule.
// Pins the three bounds (256 frames / 256 KiB / 60 s) — each refused exactly once and never sent
// later. The structure is the proof: `socket.send(` occurs once in lib/remote-machine-link.js, inside
// `_sendUpstream`, so no unstamped write path can bypass the ledger.
// =============================================================================================

describe('relay-input-ledger — hub side (unit)', () => {
  const {
    createRelayInputLedger,
    relayInputReplayEnabled,
    RELAY_INPUT_LEDGER_MAX_FRAMES,
    RELAY_INPUT_LEDGER_MAX_BYTES,
    RELAY_INPUT_REPLAY_MAX_AGE_MS,
  } = relayLedger;

  /** A fresh ledger over an injectable clock and a refusal sink that records what was refused. */
  function makeLedger() {
    const refusals = [];
    const clock = { t: 1000 };
    const l = createRelayInputLedger({
      lineage: 'ctm-hub:box-1:deadbeef',
      now: () => clock.t,
      onRefuse: (entries, reason) => refusals.push({ entries, reason }),
    });
    return { l, refusals, clock };
  }

  const input = (id, data) => ({ type: 'input', id, data });

  // ---------------------------------------------------------------------------------------------
  // The seq / mark / confirm / replay contract
  // ---------------------------------------------------------------------------------------------

  test('stamp assigns monotonic seq from 1, records the frame, and leaves non-input frames untouched', () => {
    const { l } = makeLedger();
    const a = l.stamp(input('s1', 'a'));
    const b = l.stamp(input('s1', 'b'));
    assert.deepEqual(a.relayInput, { lineage: 'ctm-hub:box-1:deadbeef', seq: 1 });
    assert.deepEqual(b.relayInput, { lineage: 'ctm-hub:box-1:deadbeef', seq: 2 });
    assert.equal(a.data, 'a', 'the frame keeps its payload');
    const resize = { type: 'resize', id: 's1', cols: 80 };
    assert.equal(l.stamp(resize), resize, 'a non-input frame is returned as-is (identity)');
    assert.equal(resize.relayInput, undefined, 'and is never stamped');
    assert.deepEqual(l.stats(), { held: 2, bytes: l.stats().bytes, stamped: 2, confirmed: 0, replayed: 0, refused: 0, discarded: 0 });
  });

  test('markForProbe is the last stamped seq and confirmThrough frees everything at or below it', () => {
    const { l } = makeLedger();
    assert.equal(l.markForProbe(), 0, 'nothing stamped yet');
    l.stamp(input('s1', 'a'));
    l.stamp(input('s1', 'b'));
    l.stamp(input('s1', 'c'));
    const mark = l.markForProbe();
    assert.equal(mark, 3, 'markForProbe names the ping-written boundary');
    assert.equal(l.confirmThrough(2), 2, 'frees only the entries with seq <= 2');
    assert.equal(l.stats().held, 1, 'seq 3 is still held');
    assert.equal(l.confirmThrough(mark), 1, 'the rest are freed by the covering mark');
    assert.equal(l.stats().held, 0);
    assert.equal(l.stats().confirmed, 3);
  });

  test('takeReplay returns the unconfirmed frames in seq order and never re-stamps a replayed frame', () => {
    const { l } = makeLedger();
    l.stamp(input('s1', 'a'));
    l.stamp(input('s1', 'b'));
    l.stamp(input('s1', 'c'));
    l.confirmThrough(1); // 'a' acknowledged
    const replay = l.takeReplay();
    assert.deepEqual(replay.map((f) => f.data), ['b', 'c'], 'unconfirmed frames, in seq order');
    assert.deepEqual(replay.map((f) => f.relayInput.seq), [2, 3]);
    // The replay goes back out through _sendUpstream -> stamp(); a second stamp must keep the seq.
    const again = l.stamp(replay[0]);
    assert.deepEqual(again.relayInput, { lineage: 'ctm-hub:box-1:deadbeef', seq: 2 }, 'a replayed frame keeps its original seq');
    assert.equal(again, replay[0], 'stamp returns the same object for an already-stamped frame');
    assert.equal(l.stats().stamped, 3, 'no new seq was minted for the replay');
    assert.equal(l.stats().replayed, 2);
    // And the replayed entries are still held (a replay is itself confirmed or replayed again).
    assert.equal(l.stats().held, 2);
  });

  test('seq never resets across repeated reconnects (refuseAll then more stamps keep counting)', () => {
    const { l } = makeLedger();
    l.stamp(input('s1', 'a'));
    l.stamp(input('s1', 'b'));
    assert.equal(l.refuseAll('relay_link_lost'), 2);
    const c = l.stamp(input('s1', 'c'));
    assert.equal(c.relayInput.seq, 3, 'seq continues, never restarts at 1');
  });

  // ---------------------------------------------------------------------------------------------
  // The three bounds
  // ---------------------------------------------------------------------------------------------

  test('the 257th held frame evicts and refuses the OLDEST exactly once', () => {
    const { l, refusals } = makeLedger();
    for (let i = 0; i < RELAY_INPUT_LEDGER_MAX_FRAMES; i += 1) l.stamp(input('s1', 'x'));
    assert.equal(l.stats().held, RELAY_INPUT_LEDGER_MAX_FRAMES);
    assert.equal(refusals.length, 0, 'nothing refused at the cap');
    l.stamp(input('s1', 'x')); // the 257th
    assert.equal(l.stats().held, RELAY_INPUT_LEDGER_MAX_FRAMES, 'held stays at the cap');
    assert.equal(refusals.length, 1, 'exactly one refusal batch');
    assert.equal(refusals[0].reason, 'relay_replay_overflow');
    assert.equal(refusals[0].entries.length, 1);
    assert.equal(refusals[0].entries[0].seq, 1, 'the oldest (seq 1) was evicted');
    // A refused entry is never sent later: the replay holds only the surviving seqs.
    const seqs = l.takeReplay().map((f) => f.relayInput.seq);
    assert.equal(seqs.includes(1), false, 'the evicted seq is not in the replay');
    assert.deepEqual(refusals.map((r) => r.reason), ['relay_replay_overflow'], 'refused once, not repeatedly');
  });

  test('crossing the byte bound evicts the OLDEST frames, each refused exactly once', () => {
    const { l, refusals } = makeLedger();
    const chunk = 'z'.repeat(32 * 1024); // 32 KiB/frame: the 256 KiB bound trips after ~8 frames, well before the 256-frame cap
    const N = 40;
    for (let i = 0; i < N; i += 1) l.stamp(input('s1', chunk));
    assert.ok(l.stats().bytes <= RELAY_INPUT_LEDGER_MAX_BYTES, 'held bytes stay within the bound');
    assert.ok(l.stats().held > 1 && l.stats().held < N, `the bound evicted, but never down to nothing (held=${l.stats().held})`);
    assert.ok(refusals.length >= 1, 'the evictions were refused');
    assert.ok(refusals.every((r) => r.reason === 'relay_replay_overflow'));
    const refusedSeqs = refusals.flatMap((r) => r.entries.map((e) => e.seq));
    assert.equal(new Set(refusedSeqs).size, refusedSeqs.length, 'no entry is refused twice');
    assert.deepEqual(refusedSeqs, refusedSeqs.slice().sort((a, b) => a - b), 'evicted oldest-first');
    assert.deepEqual(refusedSeqs, Array.from({ length: N - l.stats().held }, (_, i) => i + 1), 'exactly the oldest seqs were evicted');
    const replaySeqs = l.takeReplay().map((f) => f.relayInput.seq);
    assert.equal(replaySeqs.some((seq) => refusedSeqs.includes(seq)), false, 'an evicted seq is never sent later');
  });

  test('an entry older than 60 s is refused at replay time and never sent later', () => {
    const { l, refusals, clock } = makeLedger();
    l.stamp(input('s1', 'old'));
    clock.t += RELAY_INPUT_REPLAY_MAX_AGE_MS + 1;
    l.stamp(input('s1', 'new'));
    const replay = l.takeReplay();
    assert.deepEqual(replay.map((f) => f.data), ['new'], 'only the fresh frame is replayed');
    assert.equal(refusals.length, 1);
    assert.equal(refusals[0].reason, 'relay_link_lost');
    assert.deepEqual(refusals[0].entries.map((e) => e.seq), [1]);
    assert.deepEqual(l.takeReplay().map((f) => f.data), ['new'], 'the expired frame is gone — never sent later');
    assert.equal(refusals.length, 1, 'refused once, not again');
  });

  // ---------------------------------------------------------------------------------------------
  // The flag
  // ---------------------------------------------------------------------------------------------

  test('relayInputReplayEnabled defaults ON and only the literal "0" turns it off', () => {
    assert.equal(relayInputReplayEnabled({}), true, 'unset is ON');
    assert.equal(relayInputReplayEnabled({ CTM_RELAY_INPUT_REPLAY: '1' }), true);
    assert.equal(relayInputReplayEnabled({ CTM_RELAY_INPUT_REPLAY: '0' }), false, 'only the literal 0 is OFF');
    assert.equal(relayInputReplayEnabled({ CTM_RELAY_INPUT_REPLAY: 'false' }), true, 'a falsy token is NOT the switch (the polarity is !== "0")');
  });

  test('CTM_RELAY_INPUT_REPLAY=0 gives the link no ledger — a relayed input carries no relayInput', () => {
    const inputOn = (env) => {
      link._resetForTests();
      const machine = makeDeps({ env });
      const { link: l, socket } = readyLink(machine);
      link.forward(l, { type: 'input', id: 's1', data: 'a' }, fakeCtx('tab').ctx, machine.deps);
      const frame = socket.sent.filter((f) => f.type === 'input').pop();
      link._resetForTests();
      return { ledger: l.inputLedger, frame };
    };
    const off = inputOn({ CTM_INSTANCE_TAG: 'ctm-hub', CTM_RELAY_INPUT_REPLAY: '0' });
    assert.equal(off.ledger, null, 'the flag OFF builds no ledger');
    assert.equal(off.frame.data, 'a', 'the keystroke still reaches the box');
    assert.equal(off.frame.relayInput, undefined, 'and its wire bytes are the pre-ledger shape');
    const on = inputOn({ CTM_INSTANCE_TAG: 'ctm-hub' });
    assert.ok(on.ledger, 'the default (unset) builds the ledger');
    assert.deepEqual(on.frame.relayInput, { lineage: on.ledger.lineage, seq: 1 }, 'and stamps the frame');
  });

  // ---------------------------------------------------------------------------------------------
  // One write path
  // ---------------------------------------------------------------------------------------------

  test('`socket.send(` occurs exactly once in lib/remote-machine-link.js', () => {
    const source = require('./helpers/source-slice').readLogicalSource(path.join(__dirname, '..', 'lib', 'remote-machine-link.js')); // a split entry: read the whole module
    const hits = source.split('socket.send(').length - 1;
    assert.equal(hits, 1, `expected exactly one socket.send( call site, found ${hits}`);
  });
});

// =============================================================================================
// The BOX-side dedupe + current-socket gate, unit-level (was tests/relay-input-dedupe.test.js)
//
// The load-bearing case: a frame with NO `relayInput` must take the byte-identical legacy path
// — the module must return `{accept:true}`, touch nothing on the frame, and never even create the
// per-session hwm map. The rest pin the hwm LRU (≤32 lineages) and the current-socket gate.
// =============================================================================================

describe('relay-input-dedupe — box side (unit)', () => {
  const { admitRelayedInput, consumeRelayedInput, noteCurrentRelaySocket, currentSocketFor, MAX_LINEAGES, MAX_CURRENT_SOCKETS, stats, _resetForTests } = dedupe;

  const LINEAGE = 'ctm-hub:box-1:deadbeef';

  /** A socket double that can hold `close` listeners — real ws objects emit `close`, plain objects do not. */
  function sock() {
    const handlers = new Map();
    return {
      handlers,
      once(name, fn) { handlers.set(name, fn); },
      close() { const fn = handlers.get('close'); if (fn) fn(); },
    };
  }

  /** A box session double: nothing but the lazily-attached hwm map. */
  const session = () => ({});

  beforeEach(() => _resetForTests());

  // ---------------------------------------------------------------------------------------------
  // The byte-identical legacy path
  // ---------------------------------------------------------------------------------------------

  test('a frame with no relayInput is accepted untouched and creates no state', () => {
    const s = session();
    const ws = sock();
    const msg = { type: 'input', id: 's1', data: 'a\b', clientMessageId: 7, socketGeneration: 3 };
    const before = JSON.stringify(msg);
    assert.deepEqual(admitRelayedInput(s, ws, msg), { accept: true }, 'accepted');
    assert.equal(JSON.stringify(msg), before, 'the frame is byte-identical — never mutated');
    assert.equal(s._relayInputHwm, undefined, 'not even the hwm map is created for a local page / older hub');
    assert.deepEqual(stats(), { dup: 0, staleSocket: 0, malformed: 0, gap: 0 }, 'no counter moves');
    // A null/undefined/non-object relayInput is the same path.
    assert.deepEqual(admitRelayedInput(s, ws, { type: 'input', id: 's1', relayInput: null }), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, { type: 'input', id: 's1', relayInput: 'nope' }), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, null), { accept: true }, 'a missing frame is not an error');
    assert.equal(s._relayInputHwm, undefined);
  });

  // ---------------------------------------------------------------------------------------------
  // The high-water mark
  // ---------------------------------------------------------------------------------------------

  test('seq advances the hwm; a seq at or below it is a dup; a gap is accepted and counted', () => {
    const s = session();
    const ws = sock();
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    assert.deepEqual(admitRelayedInput(s, ws, frame(1)), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, frame(2)), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, frame(2)), { accept: false, reason: 'dup' }, 'a repeat is dropped');
    assert.deepEqual(admitRelayedInput(s, ws, frame(1)), { accept: false, reason: 'dup' }, 'an old seq is dropped');
    // A gap (a legitimate gap) is accepted, not dropped — and counted.
    assert.deepEqual(admitRelayedInput(s, ws, frame(5)), { accept: true });
    assert.equal(stats().dup, 2);
    assert.equal(stats().gap, 1, 'exactly one gap (2 -> 5)');
    assert.deepEqual(admitRelayedInput(s, ws, frame(4)), { accept: false, reason: 'dup' }, 'a late fill of the gap is a dup now that the hwm passed it');
  });

  test('the hwm is per lineage — two lineages on one session never mask each other', () => {
    const s = session();
    const ws = sock();
    const frame = (lineage, seq) => ({ type: 'input', id: 's1', relayInput: { lineage, seq } });
    assert.deepEqual(admitRelayedInput(s, ws, frame('L1', 9)), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, frame('L2', 1)), { accept: true }, 'a fresh hub lineage starts at its own hwm');
    assert.equal(s._relayInputHwm.size, 2);
  });

  test('the hwm holds at most 32 lineages, evicting the oldest (LRU) — and only accepted seqs are recorded', () => {
    const s = session();
    const ws = sock();
    for (let i = 0; i < MAX_LINEAGES; i += 1) assert.deepEqual(admitRelayedInput(s, ws, { type: 'input', id: 's1', relayInput: { lineage: `L${i}`, seq: 1 } }), { accept: true });
    assert.equal(s._relayInputHwm.size, MAX_LINEAGES);
    assert.deepEqual(admitRelayedInput(s, ws, { type: 'input', id: 's1', relayInput: { lineage: 'L0', seq: 1 } }), { accept: false, reason: 'dup' }, 'L0 is still resident (recently used)');
    admitRelayedInput(s, ws, { type: 'input', id: 's1', relayInput: { lineage: 'L99', seq: 1 } }); // pushes the size to 33 -> evict LRU
    assert.equal(s._relayInputHwm.size, MAX_LINEAGES, 'still at the cap');
    // L0 was the oldest, so it was evicted: a seq 1 for it looks fresh again.
    assert.deepEqual(admitRelayedInput(s, ws, { type: 'input', id: 's1', relayInput: { lineage: 'L0', seq: 1 } }), { accept: true }, 'the LRU lineage was evicted');
    assert.equal(s._relayInputHwm.size, MAX_LINEAGES);
  });

  // ---------------------------------------------------------------------------------------------
  // The gap counter is per LINEAGE (link), not per session
  // ---------------------------------------------------------------------------------------------

  test('interleaved sessions A,B,A,B on ONE lineage count ZERO gaps', () => {
    // The hub stamps ONE seq counter per link ledger, shared by every session that link views
    // (lib/relay-input-ledger.js). So each session sees only a SUBSEQUENCE (A: 1,3; B: 2,4) — the
    // pre-fix per-session comparison (gap iff seq > sessionHwm + 1) counted BOTH switches as gaps —
    // every box relay-input-rollup row read gap: 1. Per-lineage, the link's seqs 1,2,3,4 are contiguous.
    const a = session();
    const b = session();
    const ws = sock();
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    const order = [a, b, a, b];
    for (let i = 0; i < 4; i += 1) assert.deepEqual(admitRelayedInput(order[i], ws, frame(i + 1)), { accept: true }, `seq ${i + 1}`);
    assert.equal(stats().gap, 0, 'no gap — 1,2,3,4 are contiguous on the LINK even though no single session saw them all');
    assert.equal(stats().dup, 0, 'and nothing was dropped');
  });

  test('a skipped seq on the link is still exactly ONE gap (loss is not hidden)', () => {
    const a = session();
    const b = session();
    const ws = sock();
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    for (const [sid, seq] of [[a, 1], [b, 2], [a, 3], [b, 4], [a, 6]]) assert.deepEqual(admitRelayedInput(sid, ws, frame(seq)), { accept: true }, `seq ${seq}`);
    assert.equal(stats().gap, 1, 'seq 5 is missing on the link (not the session): exactly one gap');
    // The next contiguous seq after 6 is not a gap even though session B has never seen a seq above 4.
    assert.deepEqual(admitRelayedInput(b, ws, frame(7)), { accept: true });
    assert.equal(stats().gap, 1, 'seq 7 continues the link hwm — no second gap');
  });

  test('a replayed old seq after a higher one is a dup, never a gap', () => {
    const s = session();
    const ws = sock();
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    assert.deepEqual(admitRelayedInput(s, ws, frame(1)), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, frame(2)), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, frame(9)), { accept: true }, 'a real gap (2 -> 9)');
    assert.equal(stats().gap, 1);
    // The hub replays 1 and 2 on a fresh socket (both <= the link hwm) — duplicates, and the gap count is untouched.
    assert.deepEqual(admitRelayedInput(s, ws, frame(1)), { accept: false, reason: 'dup' });
    assert.deepEqual(admitRelayedInput(s, ws, frame(2)), { accept: false, reason: 'dup' });
    assert.equal(stats().dup, 2, 'both replays were dropped as dup');
    assert.equal(stats().gap, 1, 'a replay never adds a gap');
  });

  test('a first-seen lineage at seq 500 is NOT a gap (its seq is not guaranteed to start at 1)', () => {
    // A lineage is `${hubInstanceTag}:${machineInstanceId}:${hubBootNonce}:${linkSerial}` (lib/remote-machine-link.js):
    // the boot nonce and serial are the HUB process's, and the hub's ledger keeps nextSeq across a box
    // restart and across every reconnect, so after a box restart the first frame on a live link can carry
    // any seq. Counting that as a gap is exactly the failure to avoid; the box seeds the link hwm instead.
    const s = session();
    const ws = sock();
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    assert.deepEqual(admitRelayedInput(s, ws, frame(500)), { accept: true }, 'first sight: accepted');
    assert.equal(stats().gap, 0, 'a first-seen lineage is never a gap');
    assert.deepEqual(admitRelayedInput(s, ws, frame(501)), { accept: true });
    assert.deepEqual(admitRelayedInput(s, ws, frame(503)), { accept: true }, 'a real loss after the seed is still counted');
    assert.equal(stats().gap, 1, 'once seeded, the link hwm reports a genuine gap');
  });

  test('_resetForTests clears the per-lineage link hwm (a reseen lineage is first-seen again)', () => {
    const s = session();
    const ws = sock();
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    assert.deepEqual(admitRelayedInput(s, ws, frame(1)), { accept: true });
    _resetForTests();
    // A fresh process (or a test) must not inherit the old link hwm: seq 1 is contiguous, and seq 9 is a gap.
    assert.deepEqual(admitRelayedInput(session(), ws, frame(1)), { accept: true });
    assert.equal(stats().gap, 0);
    assert.deepEqual(admitRelayedInput(session(), ws, frame(9)), { accept: true });
    assert.equal(stats().gap, 1, 'the link hwm restarted at 1, so 9 is a gap');
  });



  // ---------------------------------------------------------------------------------------------
  // The current-socket gate
  // ---------------------------------------------------------------------------------------------

  test('a relayed input on a NON-current socket is dropped staleSocket; the current socket is admitted', () => {
    const s = session();
    const oldWs = sock();
    const newWs = sock();
    noteCurrentRelaySocket(LINEAGE, oldWs);
    assert.equal(currentSocketFor(LINEAGE), oldWs);
    noteCurrentRelaySocket(LINEAGE, newWs); // the hub's client-info on the new socket supersedes
    assert.equal(currentSocketFor(LINEAGE), newWs);
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    assert.deepEqual(admitRelayedInput(s, oldWs, frame(5)), { accept: false, reason: 'staleSocket' }, 'a half-open old socket cannot advance the hwm');
    assert.equal(stats().staleSocket, 1);
    assert.deepEqual(admitRelayedInput(s, newWs, frame(5)), { accept: true }, 'the replay on the current socket applies seq 5 exactly once');
    assert.deepEqual(admitRelayedInput(s, newWs, frame(5)), { accept: false, reason: 'dup' });
  });

  test('a lineage with no recorded current socket is not gated (an older hub never client-infos a lineage)', () => {
    const s = session();
    assert.equal(currentSocketFor('never-seen'), null);
    assert.deepEqual(admitRelayedInput(s, sock(), { type: 'input', id: 's1', relayInput: { lineage: 'never-seen', seq: 1 } }), { accept: true });
  });

  test('a closed current socket is forgotten (WeakRef + the close hook), and a blank lineage is a no-op', () => {
    const ws = sock();
    noteCurrentRelaySocket(LINEAGE, ws);
    ws.close();
    assert.equal(currentSocketFor(LINEAGE), null, 'the close hook dropped the entry');
    noteCurrentRelaySocket('', ws);
    noteCurrentRelaySocket('   ', ws);
    noteCurrentRelaySocket(LINEAGE, null);
    assert.equal(currentSocketFor(''), null);
  });

  test('noting more than 32 distinct lineages on distinct sockets keeps ALL of them current', () => {
    // The process-wide current-socket map has its OWN cap (MAX_CURRENT_SOCKETS), decoupled from the
    // per-session hwm LRU (MAX_LINEAGES = 32). 40 lineages is > 32, so the OLD code (which trimmed with
    // MAX_LINEAGES) would have evicted the first 8 — silently turning the current-socket gate OFF for them.
    const n = 40;
    assert.ok(n > MAX_LINEAGES, 'the sample is deliberately larger than the hwm cap');
    const sockets = [];
    for (let i = 0; i < n; i += 1) { const ws = sock(); sockets.push(ws); noteCurrentRelaySocket(`S${i}`, ws); }
    for (let i = 0; i < n; i += 1) assert.equal(currentSocketFor(`S${i}`), sockets[i], `S${i} is still current`);
    // ...and a non-current socket for one of them is still gated.
    assert.deepEqual(
      admitRelayedInput({}, sock(), { type: 'input', id: 's1', relayInput: { lineage: 'S0', seq: 1 } }),
      { accept: false, reason: 'staleSocket' },
      'the gate is still ON for a lineage past the hwm cap',
    );
  });

  test('noting MAX_CURRENT_SOCKETS + 1 lineages evicts only the OLDEST', () => {
    const n = MAX_CURRENT_SOCKETS;
    const first = sock();
    noteCurrentRelaySocket('OLDEST', first);
    for (let i = 0; i < n; i += 1) noteCurrentRelaySocket(`K${i}`, sock());
    assert.equal(currentSocketFor('OLDEST'), null, 'the oldest lineage was evicted');
    assert.ok(currentSocketFor('K0'), 'the next-oldest survives (only ONE eviction)');
    assert.ok(currentSocketFor(`K${n - 1}`), 'the newest is resident');
  });

  // ---------------------------------------------------------------------------------------------
  // malformed
  // ---------------------------------------------------------------------------------------------

  test('a malformed relayInput (blank lineage / non-positive or non-integer seq) is refused, never applied', () => {
    const s = session();
    const ws = sock();
    const bad = [
      { lineage: '', seq: 1 },
      { lineage: LINEAGE, seq: 0 },
      { lineage: LINEAGE, seq: -3 },
      { lineage: LINEAGE, seq: 1.5 },
      { lineage: LINEAGE, seq: 'x' },
      { seq: 4 },
    ];
    for (const relayInput of bad) {
      assert.deepEqual(admitRelayedInput(s, ws, { type: 'input', id: 's1', relayInput }), { accept: false, reason: 'malformed' }, JSON.stringify(relayInput));
    }
    assert.equal(stats().malformed, bad.length);
    assert.equal(s._relayInputHwm, undefined, 'nothing was recorded');
  });

  test('deps.currentSocketFor overrides the module map (the box passes its own resolver)', () => {
    const s = session();
    const mine = sock();
    const other = sock();
    const frame = { type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq: 1 } };
    assert.deepEqual(admitRelayedInput(s, other, frame, { currentSocketFor: () => mine }), { accept: false, reason: 'staleSocket' });
    assert.deepEqual(admitRelayedInput(s, mine, frame, { currentSocketFor: () => mine }), { accept: true });
  });

  test('consumeRelayedInput advances BOTH hwms — a re-send is a `dup`, the gap counter unmoved', () => {
    const s = session(), ws = sock();
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: LINEAGE, seq } });
    assert.equal(consumeRelayedInput(s, LINEAGE, 1), true); assert.equal(consumeRelayedInput(s, LINEAGE, 2), true); assert.equal(consumeRelayedInput(s, LINEAGE, 3), true);
    assert.equal(s._relayInputHwm.get(LINEAGE), 3, 'the per-(session, lineage) dedupe hwm advanced');
    assert.deepEqual(admitRelayedInput(s, ws, frame(3)), { accept: false, reason: 'dup' }, 'a re-send of a consumed seq is a dup');
    assert.deepEqual(admitRelayedInput(s, ws, frame(4)), { accept: true }, 'seq 4 follows the consumed 3 — the LINK hwm advanced too');
    assert.equal(stats().gap, 0, 'the gap counter never moved for a consumed seq'); assert.equal(stats().dup, 1, 'a re-send is a dup');
    assert.equal(consumeRelayedInput(s, '', 9), false); assert.equal(consumeRelayedInput(s, LINEAGE, 0), false); assert.equal(consumeRelayedInput(s, LINEAGE, 2.5), false); assert.equal(consumeRelayedInput(null, LINEAGE, 9), false);
  });
});

// The BOX-side held-key arbiter: an INJECTED monotonic clock, so nothing here sleeps.
describe('relay-held-order — box arbiter (unit)', () => {
  const { decide, noteDirectInput, directSourceKey, directMonoFor, isHeldRunSuperseded, markHeldRunSuperseded, MAX_DIRECT_SOURCES, MAX_SUPERSEDED_RUNS, DEFAULT_RTT_MS } = relayHeldOrder;
  const LINEAGE = 'ctm-hub:box-1:deadbeef', OTHER = 'ctm-hub:box-1:cafef00d', RUN1 = 'boot-7:box-1:1', RUN2 = 'boot-7:box-1:2';
  const RECV = 20_000, TRANSIT = 500, RTT = 1000, SUP = { apply: false, reason: 'relay_superseded' }, OK = { apply: true, reason: 'applied' };
  const session = () => ({}), at = (t) => ({ monoNow: () => t });
  // typedAt = the true box instant the key was typed, so ageMs = recvMono - typedAt and the window is [typedAt, typedAt + rttMs].
  const held = ({ seq = 1, lineage = LINEAGE, recvMono = RECV, typedAt, rttMs = RTT, heldRunId } = {}) => ({ type: 'input', id: 's1', data: 'x', relayInput: { lineage, seq, held: true, ageMs: recvMono - typedAt, rttMs, ...(heldRunId ? { heldRunId } : {}) } });

  test('one run — k1..k5 all superseded; the same table with no heldRunId keeps k4,k5 applied', () => {
    const A = { k1: 3000, k2: 4000, k3: 5000, k4: 6500, k5: 7000 }; // a direct input at box-mono t3 = 5000
    const run = session(); noteDirectInput(run, 'page', 5000);
    const kr = (t) => decide(run, held({ typedAt: t + TRANSIT, heldRunId: RUN1 }), at(RECV));
    assert.deepEqual(kr(A.k1), SUP, 'k1: upper 3500 < 5000'); assert.equal(isHeldRunSuperseded(run, RUN1), true, 'marked by the first loser');
    assert.deepEqual(kr(A.k2), SUP, 'k2: run member'); assert.deepEqual(kr(A.k3), SUP, 'k3: window [4500,5500] straddles t3');
    assert.deepEqual(kr(A.k4), SUP, 'k4: provably after t3, but the run lost'); assert.deepEqual(kr(A.k5), SUP, 'k5: run member');
    const key = session(); noteDirectInput(key, 'page', 5000); // no heldRunId → the per-key table
    const kk = (t) => decide(key, held({ typedAt: t + TRANSIT }), at(RECV));
    assert.deepEqual(kk(A.k1), SUP); assert.deepEqual(kk(A.k2), SUP); assert.deepEqual(kk(A.k3), SUP);
    assert.deepEqual(kk(A.k4), OK, 'lower 6000 > 5000'); assert.deepEqual(kk(A.k5), OK, 'lower 6500 > 5000, in order');
  });
  test('a programmatic (session-ask / internal) write after the held keys supersedes nothing', () => {
    const s = session();
    assert.equal(directSourceKey({ id: 's1', data: 'x\n' }, { authenticatedRemote: true, automatedSource: 'session-ask' }), '', 'session-ask never counts');
    assert.equal(directSourceKey({ id: 's1', data: 'y' }, { authenticatedRemote: true, automatedSource: 'program-events' }), '', 'program-events never counts');
    assert.equal(directSourceKey({ id: 's1', data: 'y' }, { trustedInternal: true }), '', 'an approval / internal write never counts');
    assert.deepEqual(decide(s, held({ typedAt: 3500 }), at(RECV)), OK, 'the programmatic write stamped nothing'); assert.equal(directMonoFor(s, ''), null);
    noteDirectInput(s, 'page', 6000); // contrast: a REAL owner keystroke does supersede
    assert.deepEqual(decide(s, held({ typedAt: 3500 }), at(RECV)), SUP);
  });
  test('relayed input from a second lineage supersedes; the same lineage never does', () => {
    const s = session(); noteDirectInput(s, `lineage:${OTHER}`, 5000);
    const from = (lineage, t) => held({ lineage, typedAt: t + TRANSIT });
    assert.deepEqual(decide(s, from(LINEAGE, 3000), at(RECV)), SUP, 'a DIFFERENT lineage is the later write');
    assert.deepEqual(decide(s, from(OTHER, 3000), at(RECV)), OK, 'its own lineage key is excluded');
    assert.equal(directSourceKey({ id: 's1', data: 'x', relayInput: { lineage: LINEAGE, seq: 1 } }, {}), `lineage:${LINEAGE}`, 'a relayed key is its own source');
  });
  test('a frame with no `held` is never judged, even with a much newer direct input', () => {
    const s = session(); noteDirectInput(s, 'page', 1_000_000);
    assert.deepEqual(decide(s, { type: 'input', id: 's1', data: 'a', relayInput: { lineage: LINEAGE, seq: 9 } }, at(0)), OK, 'a live relay is not judged');
    assert.deepEqual(decide(s, { type: 'input', id: 's1', data: 'a' }, at(0)), OK, 'a local page frame is not judged');
    assert.deepEqual(decide(s, { type: 'input', id: 's1', data: 'a', relayInput: { lineage: LINEAGE, seq: 1, held: false } }, at(0)), OK, 'held:false is not held');
    assert.deepEqual(decide(session(), held({ recvMono: 100, typedAt: 90 }), at(100)), OK, 'no direct input → applied');
  });

  test('directSourceKey keys and skips, the map is LRU-bounded, rttMs defaults to 1000', () => {
    assert.equal(directSourceKey({ id: 's1', data: 'a' }, {}), 'page'); assert.equal(directSourceKey({ id: 's1', data: '\r' }, { authenticatedRemote: true }), 'phone');
    assert.equal(directSourceKey({ id: 's1', data: 'a' }, { trustedInternal: true }), ''); assert.equal(directSourceKey({ id: 's1', data: '\x1b[<64;10;5M' }, {}), '', 'a pure SGR mouse report is not typing');
    const s = session();
    for (let i = 0; i < MAX_DIRECT_SOURCES; i += 1) noteDirectInput(s, `lineage:L${i}`, 1000 + i);
    noteDirectInput(s, 'lineage:overflow', 9999);
    assert.equal(s._directInputMono.size, MAX_DIRECT_SOURCES); assert.equal(s._directInputMono.has('lineage:L0'), false, 'the least-recently-stamped source was evicted');
    assert.equal(s._directInputMono.has('lineage:overflow'), true);
    const r = session(); noteDirectInput(r, 'page', 5000);
    assert.deepEqual(decide(r, { type: 'input', id: 's1', data: 'x', relayInput: { lineage: LINEAGE, seq: 1, held: true, ageMs: 10_000 - 5000 } }, at(10_000)), SUP, 'no rttMs → default 1000 → [4500,5500] straddles');
    assert.deepEqual(decide(r, { type: 'input', id: 's1', data: 'x', relayInput: { lineage: LINEAGE, seq: 1, held: true, ageMs: 10_000 - 3000, rttMs: 100_000 } }, at(10_000)), SUP, 'an older key never becomes provably later');
  });

  test('held "hello wor" (9 keys, one run) with direct input after "hello" — nothing applied, 9 replies', () => {
    const s = session(), ws = {}, dup0 = dedupe.stats().dup, gap0 = dedupe.stats().gap; const replies = [];
    const typed = [3000, 3500, 4000, 4500, 5000, 6500, 7000, 7500, 8000]; // h e l l o ␠ w o r
    noteDirectInput(s, 'page', 5500); // a direct input lands after the "hello" group, before " wor"
    const admitted = typed.map((t, i) => {
      const frame = held({ seq: i + 1, typedAt: t + TRANSIT, heldRunId: RUN1 });
      assert.deepEqual(dedupe.admitRelayedInput(s, ws, frame), { accept: true }, `seq ${i + 1} admitted`);
      const v = decide(s, frame, at(RECV));
      if (!v.apply) { dedupe.consumeRelayedInput(s, LINEAGE, i + 1); replies.push(v.reason); }
      return v;
    });
    assert.equal(admitted.every((v) => v.apply === false), true, 'nothing applied');
    assert.equal(replies.length, 9, '9 input-dropped relay_superseded replies'); assert.equal(replies.every((x) => x === 'relay_superseded'), true);
    assert.equal(s._relayInputHwm.get(LINEAGE), 9, 'both hwms advanced to the last seq');
    assert.deepEqual(dedupe.admitRelayedInput(s, ws, held({ seq: 9, typedAt: 8000 + TRANSIT, heldRunId: RUN1 })), { accept: false, reason: 'dup' }, 'a re-send is a dup');
    assert.equal(dedupe.stats().gap - gap0, 0, 'the gap counter is unchanged'); assert.equal(dedupe.stats().dup - dup0, 1, 'exactly the one re-send is a dup');
  });

  test('a held frame of a LATER run is judged on its own, and the run set is LRU-bounded', () => {
    const s = session(); noteDirectInput(s, 'page', 5500);
    assert.deepEqual(decide(s, held({ typedAt: 3000 + TRANSIT, heldRunId: RUN1 }), at(RECV)), SUP, 'run 1 loses → marked');
    assert.equal(isHeldRunSuperseded(s, RUN1), true); assert.equal(isHeldRunSuperseded(s, RUN2), false);
    assert.deepEqual(decide(s, held({ typedAt: 9000 + TRANSIT, heldRunId: RUN2 }), at(RECV)), OK, 'run 2 typed after → applied on its own');
    assert.equal(isHeldRunSuperseded(s, RUN2), false, 'an applied run is never marked');
    const b = session(); for (let i = 0; i < MAX_SUPERSEDED_RUNS; i += 1) markHeldRunSuperseded(b, `run-${i}`);
    markHeldRunSuperseded(b, 'run-overflow');
    assert.equal(b._supersededHeldRuns.size, MAX_SUPERSEDED_RUNS); assert.equal(isHeldRunSuperseded(b, 'run-0'), false, 'the least-recently-marked run was evicted');
    assert.equal(isHeldRunSuperseded(b, 'run-overflow'), true);
  });
});

// =============================================================================================
// The end-to-end proof (was tests-integration/relay-input-replay.test.js)
//
// Run on the REAL ws pair; the seeded chaos meta-test drives it.
// =============================================================================================

describe('relay-input-replay — the ledger and dedupe end to end (real ws pair)', () => {
  const { createRelayInputLedger } = relayLedger;

  const LOOPBACK = '127.0.0.1';
  const ROUND_TRIP_MS = 4000;

  // ---------------------------------------------------------------------------------------------
  // Harness — the interplay of mock timers + a real loopback ws pair (see the stall test's header).
  // ---------------------------------------------------------------------------------------------

  function mockTimers() {
    let seq = 0;
    const timeouts = new Map();
    const intervals = new Map();
    return {
      setTimeoutFn(fn, ms) { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
      clearTimeoutFn(id) { timeouts.delete(id); },
      setIntervalFn(fn, ms) { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
      clearIntervalFn(id) { intervals.delete(id); },
      pendingDelays: () => [...timeouts.values()].map((t) => t.ms),
      pendingCount: () => timeouts.size,
      fireNext() {
        const entry = [...timeouts.entries()][0];
        if (!entry) return false;
        timeouts.delete(entry[0]);
        entry[1].fn();
        return true;
      },
      intervalCount: () => intervals.size,
    };
  }

  /**
   * The BOX side: a real ws listener whose message handler is the REAL wiring —
   *   client-info -> relay-input-dedupe.noteCurrentRelaySocket(lineage, socket)
   *   input      -> relay-input-dedupe.admitRelayedInput(session, socket, msg)
   * and an accepted frame is pushed to `sink` (the box's PTY in this test).
   */
  function startBox() {
    const sink = []; // accepted input frames, in the order the box applied them
    const sessions = new Map(); // sessionId -> session double (holds the hwm)
    const sockets = [];
    const clientInfos = []; // lineages the hub announced, in arrival order
    const wss = new WebSocketServer({ host: LOOPBACK, port: 0 });
    const sessionFor = (id) => { let s = sessions.get(id); if (!s) { s = {}; sessions.set(id, s); } return s; };
    function routeFrame(socket, msg) {
      if (!msg || typeof msg !== 'object') return { ok: true };
      if (msg.type === 'client-info') {
        const lineage = msg.terminalCapabilities && msg.terminalCapabilities.relayInputLineage;
        if (lineage) { clientInfos.push(lineage); dedupe.noteCurrentRelaySocket(lineage, socket); }
        return { ok: true };
      }
      if (msg.type === 'input') {
        const admit = dedupe.admitRelayedInput(sessionFor(String(msg.id || '')), socket, msg, { currentSocketFor: dedupe.currentSocketFor });
        if (!admit.accept) return { ok: false, dropped: admit.reason };
        sink.push(msg);
        return { ok: true };
      }
      return { ok: true };
    }
    wss.on('connection', (socket) => {
      sockets.push(socket);
      socket.on('message', (raw) => { let msg = null; try { msg = JSON.parse(String(raw)); } catch { return; } routeFrame(socket, msg); });
    });
    return new Promise((resolve) => wss.once('listening', () => resolve({
      wss, sink, sessions, sockets, clientInfos, routeFrame, sessionFor, port: wss.address().port,
    })));
  }

  const helloFrame = (generation, dedupeOn) => JSON.stringify({
    type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, socketGeneration: generation,
    ...(dedupeOn ? { relayInputDedupe: 1 } : {}),
  });

  /** The whole injected deps object: the real ws class dials the real box, timers/clock are doubles. */
  function depsFor(box, timers, clock, rows, lines, extra = {}) {
    const deps = makeDeps({
      WebSocket,
      machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box Alpha', url: `http://${LOOPBACK}:${box.port}`, enabled: true, health: 'reachable' } : null),
      now: () => clock.t,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
      log: { warn() {}, log: (line) => lines.push(line) },
      // The shared fixture turns the probe OFF for its pong-less fake box; this file runs a real ws pair,
      // so the default (ON) applies — the ledger needs the probe to be on.
      env: { CTM_INSTANCE_TAG: 'ctm-hub' },
      ...extra,
    }).deps;
    return { deps };
  }

  async function openReadyLink(box, deps, generation = 1, dedupeOn = true) {
    const l = link.openLink(BOX, deps);
    assert.ok(l, 'openLink dials a reachable machine');
    await waitFor(() => box.sockets.length === 1, { timeoutMs: ROUND_TRIP_MS, label: 'box accepts the dial' });
    box.sockets[0].send(helloFrame(generation, dedupeOn));
    await waitFor(() => l.ready === true, { timeoutMs: ROUND_TRIP_MS, label: 'hello makes the link ready' });
    return l;
  }

  const inputWrite = (l, id, deps, data) => link.forward(l, { type: 'input', id, data }, fakeCtx('tab').ctx, deps);

  /** Fire the probe deadline and the reconnect backoff it schedules (mock timers, no sleep). */
  function failTheProbe(timers, clock) {
    clock.t += health.PROBE_DEADLINE_MS;
    assert.equal(timers.fireNext(), true, 'the probe deadline fired');
    assert.equal(timers.fireNext(), true, 'the reconnect backoff it scheduled fired');
  }

  const boxes = [];
  async function newBox() { const box = await startBox(); boxes.push(box); return box; }

  function setup() {
    link._resetForTests();
    health.resetForTests();
    dedupe._resetForTests();
    rollup._resetForTests();
  }

  before(() => setup());

  after(async () => {
    for (const box of boxes) {
      for (const socket of box.sockets) { try { socket.terminate(); } catch { /* expected: an already-dead fixture socket */ } }
      try { box.wss.close(); } catch { /* expected: an already-closed fixture server */ }
    }
    link._resetForTests();
    health.resetForTests();
    dedupe._resetForTests();
    rollup._resetForTests();
  });

  /** 20 distinct keystroke payloads (each a distinguishable token, so a reorder cannot hide). */
  const TYPED = Array.from({ length: 20 }, (_, i) => `k${i.toString(36)}`);
  const SEQ_1_TO_20 = Array.from({ length: 20 }, (_, i) => i + 1);

  // ---------------------------------------------------------------------------------------------
  // The incident, end to end
  // ---------------------------------------------------------------------------------------------

  test('20 keystrokes typed into a PAUSED far end reach the box sink once, in order, after the probe reconnects', async () => {
    setup();
    const box = await newBox();
    const timers = mockTimers();
    const clock = { t: 1000 };
    const rows = [];
    const lines = [];
    const h = depsFor(box, timers, clock, rows, lines);
    const l = await openReadyLink(box, h.deps);
    assert.ok(l.inputLedger, 'the link holds an input ledger (flag ON, probe ON)');
    assert.equal(box.clientInfos[0], l.inputLedger.lineage, 'the hub named its lineage in client-info');

    // The far end stops READING (the shape): every write is accepted by the hub socket and
    // buffered, and the covering ping never comes back.
    box.sockets[0]._socket.pause();
    for (const data of TYPED) assert.equal(inputWrite(l, 's1', h.deps, data), true, `write ${data} accepted`);
    assert.equal(box.sink.length, 0, 'nothing reached the box while it was not reading');
    assert.equal(l.inputLedger.stats().held, TYPED.length, 'all 20 frames are held unconfirmed');

    failTheProbe(timers, clock);
    await waitFor(() => box.sockets.length === 2, { timeoutMs: ROUND_TRIP_MS, label: 'the reconnect dial reaches the box' });
    assert.equal(box.sink.length, 0, 'the abandoned socket carried nothing across');
    box.sockets[1].send(helloFrame(2, true));

    await waitFor(() => box.sink.length >= TYPED.length, { timeoutMs: ROUND_TRIP_MS, label: 'the replay lands on the new socket' });
    assert.deepEqual(box.sink.map((f) => f.data), TYPED, 'the exact keystrokes, in order, once');
    assert.deepEqual(box.sink.map((f) => f.relayInput.seq), SEQ_1_TO_20, 'in seq order — the replay never re-stamps');
    assert.equal(box.sink.length, TYPED.length, 'no duplicate');
    assert.equal(dedupe.stats().dup, 0, 'the box saw no duplicate');
    assert.equal(lines.filter((line) => line.startsWith('[machine-link] stall id=')).length, 1, 'exactly one stall line for the incident');
    link._resetForTests();
  });

  // ---------------------------------------------------------------------------------------------
  // pong-lost duplicate (the dedupe drops it)
  // ---------------------------------------------------------------------------------------------

  test('the box receives every frame but the pongs are lost — the replay is deduped, sink still exact once', async () => {
    setup();
    const box = await newBox();
    const timers = mockTimers();
    const clock = { t: 2000 };
    const h = depsFor(box, timers, clock, [], []);
    const l = await openReadyLink(box, h.deps);

    // The HUB stops reading: the box pools (autoPong) but the hub never observes a pong.
    l.socket._socket.pause();
    for (const data of TYPED) inputWrite(l, 's1', h.deps, data);
    await waitFor(() => box.sink.length === TYPED.length, { timeoutMs: ROUND_TRIP_MS, label: 'all 20 frames reached the box' });
    assert.equal(l.inputLedger.stats().held, TYPED.length, 'the hub still holds all 20 — no pong confirmed them');
    assert.ok(l.probe, 'the probe is still in flight (the pongs never arrived)');

    failTheProbe(timers, clock);
    assert.equal(l.probe, null, 'the deadline cleared the probe — the recovery came from the timer, not a pong');
    await waitFor(() => box.sockets.length === 2, { timeoutMs: ROUND_TRIP_MS, label: 'the reconnect dial reaches the box' });
    box.sockets[1].send(helloFrame(2, true));

    await waitFor(() => dedupe.stats().dup >= TYPED.length, { timeoutMs: ROUND_TRIP_MS, label: 'the box deduped the whole replay' });
    assert.equal(box.sink.length, TYPED.length, 'still exactly one copy of each keystroke');
    assert.deepEqual(box.sink.map((f) => f.data), TYPED, 'byte-exact, in order');
    assert.equal(dedupe.stats().dup, TYPED.length, 'every replayed frame was recognised as a dup');
    assert.equal(l.inputLedger.stats().held, 0, 'a fresh pong on the new socket confirmed the replayed tail');
    link._resetForTests();
  });

  // ---------------------------------------------------------------------------------------------
  // An old box (no relayInputDedupe) is REFUSED, never replayed
  // ---------------------------------------------------------------------------------------------

  test('a box whose hello lacks relayInputDedupe gets no replay and one input-dropped per viewing socket', async () => {
    setup();
    const box = await newBox();
    const timers = mockTimers();
    const clock = { t: 3000 };
    const h = depsFor(box, timers, clock, [], []);
    const l = await openReadyLink(box, h.deps);
    const viewer = fakeCtx('viewer');
    assert.equal(link.viewSession(l, 's1', viewer.ctx, h.deps), true, 'a hub socket views s1');

    box.sockets[0]._socket.pause();
    for (const data of TYPED) inputWrite(l, 's1', h.deps, data);
    assert.equal(l.inputLedger.stats().held, TYPED.length);
    failTheProbe(timers, clock);
    await waitFor(() => box.sockets.length === 2, { timeoutMs: ROUND_TRIP_MS, label: 'the reconnect dial reaches the box' });
    box.sockets[1].send(helloFrame(2, false)); // an OLD box: no relayInputDedupe

    await waitFor(() => viewer.frames.some((f) => f.type === 'input-dropped'), { timeoutMs: ROUND_TRIP_MS, label: 'the refusal reaches the viewing socket' });
    const dropped = viewer.frames.filter((f) => f.type === 'input-dropped');
    assert.equal(dropped.length, 1, 'exactly ONE input-dropped for the batch (the coalescer: per session per socket per second)');
    assert.equal(dropped[0].id, 's1');
    assert.equal(dropped[0].reason, 'relay_box_no_dedupe', 'the refusal names what happened');
    assert.equal(box.sink.length, 0, 'NOTHING was replayed to a box that cannot dedupe');
    assert.equal(l.inputLedger.stats().refused, TYPED.length, 'all 20 were refused exactly once');
    link._resetForTests();
  });

  // ---------------------------------------------------------------------------------------------
  // The current-socket gate
  // ---------------------------------------------------------------------------------------------

  test('a late frame on the abandoned socket is dropped staleSocket; the current socket applies it once', async () => {
    setup();
    const box = await newBox();
    const timers = mockTimers();
    const clock = { t: 4000 };
    const h = depsFor(box, timers, clock, [], []);
    const l = await openReadyLink(box, h.deps);
    const lineage = l.inputLedger.lineage;
    assert.equal(box.clientInfos[0], lineage);

    // Force a reconnect with the hub's OWN recovery action (the heartbeat's missed-pings path), driven by
    // the injected timers — no real 15 s tick, no real dial.
    l.pingMisses = link.PING_MISS_LIMIT;
    link.heartbeatTick(l, h.deps);
    timers.fireNext(); // the reconnect backoff
    await waitFor(() => box.sockets.length === 2, { timeoutMs: ROUND_TRIP_MS, label: 'the new socket dials' });
    box.sockets[1].send(helloFrame(1, true));
    await waitFor(() => box.clientInfos.length >= 2 && dedupe.currentSocketFor(lineage) === box.sockets[1], { timeoutMs: ROUND_TRIP_MS, label: 'the new client-info supersedes the old socket' });

    const late = { type: 'input', id: 's1', data: '5', relayInput: { lineage, seq: 5 } };
    assert.deepEqual(box.routeFrame(box.sockets[0], late), { ok: false, dropped: 'staleSocket' }, 'the half-open OLD socket is refused before any PTY write');
    assert.equal(box.sink.length, 0, 'it applied nothing');
    assert.deepEqual(box.routeFrame(box.sockets[1], late), { ok: true }, 'the current socket applies seq 5');
    assert.equal(box.sink.length, 1);
    assert.deepEqual(box.routeFrame(box.sockets[1], late), { ok: false, dropped: 'dup' }, 'and only once');
    assert.equal(box.sink.length, 1, 'seq 5 was applied exactly once');
    assert.equal(dedupe.stats().staleSocket, 1);
    link._resetForTests();
  });

  // ---------------------------------------------------------------------------------------------
  // Two links, ONE machine
  //
  // Two hub sockets (two browser tabs) viewing one box hold TWO viewer links (distinct `_viewerKey`),
  // each with its OWN seq counter. Before the per-link serial both lineages were identical, so the
  // box dropped one tab's keys: `staleSocket` on the non-current socket, or `dup` once the shared hwm
  // passed them. This is the proof that the lineages differ and interleaved keys arrive exactly once.
  // ---------------------------------------------------------------------------------------------

  test('two viewer links to one machine get distinct lineages; interleaved keys arrive exactly once', () => {
    setup();
    // The REAL remote-machine-link forms both lineages (mirrorFor is what routes an `attach` onto a viewer
    // link); the box side below is the REAL dedupe. Only the machine row is the fixture's fake box.
    const machine = makeDeps({
      mirrorFor: (id) => (id === 's1' ? { machineInstanceId: BOX, machineName: 'Box Alpha' } : null),
      env: { CTM_INSTANCE_TAG: 'ctm-hub' },
    });
    const ctxA = fakeCtx('tabA').ctx;
    const ctxB = fakeCtx('tabB').ctx;
    assert.equal(link.interceptRelay(ctxA, { type: 'attach', id: 's1' }, machine.deps), true, 'tab A attaches s1');
    assert.equal(link.interceptRelay(ctxB, { type: 'attach', id: 's1' }, machine.deps), true, 'tab B attaches s1');
    const viewers = link.listLinks().filter((l) => l.kind === 'viewer');
    assert.equal(viewers.length, 2, 'two hub sockets -> two viewer links for the SAME machine');
    const byCtx = new Map(viewers.map((l) => [l.viewerCtx, l]));
    const la = byCtx.get(ctxA);
    const lb = byCtx.get(ctxB);
    assert.ok(la && lb && la !== lb, 'one link per tab');
    assert.ok(la.inputLedger && lb.inputLedger, 'each link owns a ledger');
    const linA = la.inputLedger.lineage;
    const linB = lb.inputLedger.lineage;
    // The fix: same hub tag, same machine, same boot nonce — DIFFERENT serial.
    assert.notEqual(linA, linB, 'the two links do NOT share a lineage');
    const segA = linA.split(':');
    const segB = linB.split(':');
    assert.equal(segA.length, 4, 'lineage is `${hubInstanceId}:${machineInstanceId}:${bootNonce}:${serial}`');
    assert.deepEqual(segA.slice(0, 3), segB.slice(0, 3), 'same hub tag, machine and boot nonce');
    assert.notEqual(segA[3], segB[3], 'only the serial differs');

    // The box's real dedupe + current-socket gate: one socket per tab, each announcing its own lineage.
    const wsA = { once() {} };
    const wsB = { once() {} };
    dedupe.noteCurrentRelaySocket(linA, wsA);
    dedupe.noteCurrentRelaySocket(linB, wsB);
    const session = {};
    const sink = [];
    const deliver = (ledger, ws, data) => {
      const frame = ledger.stamp({ type: 'input', id: 's1', data });
      assert.deepEqual(dedupe.admitRelayedInput(session, ws, frame, { currentSocketFor: dedupe.currentSocketFor }), { accept: true }, `admit ${data}`);
      sink.push(frame.data);
    };

    // Interleaved typing: A1 B1 A2 B2 ... — the exact shape that broke with a shared lineage.
    const N = 6;
    for (let i = 1; i <= N; i += 1) { deliver(la.inputLedger, wsA, `A${i}`); deliver(lb.inputLedger, wsB, `B${i}`); }
    assert.deepEqual(sink, ['A1', 'B1', 'A2', 'B2', 'A3', 'B3', 'A4', 'B4', 'A5', 'B5', 'A6', 'B6'], 'every key once, in per-link order');
    assert.equal(dedupe.stats().dup, 0, 'zero dup');
    assert.equal(dedupe.stats().staleSocket, 0, 'zero staleSocket (a shared lineage would report 6 here — see the regression)');
    la.inputLedger.confirmThrough(N);
    lb.inputLedger.confirmThrough(N);

    // Link A force-reconnects with 3 UNCONFIRMED frames: they are abandoned with the socket (the ledger is
    // deliberately untouched — see _forceReconnect) and replayed on the fresh socket, exactly as _onHello
    // would. B never sees a single stale/dup frame throughout.
    for (let i = 1; i <= 3; i += 1) la.inputLedger.stamp({ type: 'input', id: 's1', data: `A${N + i}` }); // held, not yet delivered
    // `forceReconnect` resolves its own production deps (whose `log` is `console`), so a no-op log sink is
    // installed through the module's own test seam for the one call that would otherwise print to the TAP run.
    link.configure({ log: { log() {}, warn() {} } });
    try { link.forceReconnect(la, 'c1-reconnect'); } finally { link.configure(null); }
    const wsA2 = { once() {} };
    dedupe.noteCurrentRelaySocket(linA, wsA2); // the new client-info lands FIRST
    assert.equal(dedupe.currentSocketFor(linA), wsA2, 'the new socket is current for A');
    const replay = la.inputLedger.takeReplay();
    assert.deepEqual(replay.map((f) => f.data), ['A7', 'A8', 'A9'], 'the unconfirmed tail, in seq order');
    for (const frame of replay) {
      assert.deepEqual(dedupe.admitRelayedInput(session, wsA2, frame, { currentSocketFor: dedupe.currentSocketFor }), { accept: true }, `replay ${frame.data}`);
      sink.push(frame.data);
    }
    deliver(lb.inputLedger, wsB, 'B7'); // B kept typing, on its own lineage/socket — unaffected
    assert.deepEqual(sink, ['A1', 'B1', 'A2', 'B2', 'A3', 'B3', 'A4', 'B4', 'A5', 'B5', 'A6', 'B6', 'A7', 'A8', 'A9', 'B7'], 'A replayed exactly once; B unaffected');
    assert.equal(sink.filter((d) => d.startsWith('A')).length, 9, 'all 9 A keys applied exactly once');
    assert.equal(sink.filter((d) => d.startsWith('B')).length, 7, 'all 7 B keys applied exactly once');
    assert.equal(dedupe.stats().dup, 0, 'still zero dup');
    assert.equal(dedupe.stats().staleSocket, 0, 'still zero staleSocket');
    link._resetForTests();
  });

  // ---------------------------------------------------------------------------------------------
  // chaos: the two real modules under seeded pause/terminate/resume
  // ---------------------------------------------------------------------------------------------

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * One seeded chaos run. The hub writes every keystroke through the REAL ledger; the wire is a modeled
   * ordered stream that a seeded schedule pauses (far end stops reading), abandons (the hub's recovery: the
   * unconfirmed tail is replayed on a fresh socket, in seq order) or resumes — an abuse event every
   * 50-400 ms, as the chaos scenario prescribes. The box side is the REAL dedupe, keyed to the modeled current socket.
   *
   * A pause is capped at 1500 ms here. That is deliberate and it is a FINDING, not a convenience: the
   * ledger bound is 256 frames, which at the prescribed 12 ms/char is only ~3.07 s of typing, while the
   * probe does not reconnect until PROBE_DEADLINE_MS = 4 s. A stall in that 3.07 s..4 s window therefore
   * evicts (and visibly refuses) the oldest keys before the probe can replay them. The chaos scenario keeps every stall
   * under the bound so the mechanism is provable; the design tension itself is reported, not hidden.
   */
  function simulateChaos(seed, typed) {
    dedupe._resetForTests();
    const rand = mulberry32(seed);
    let clock = 0;
    const refusals = [];
    const ledger = createRelayInputLedger({ lineage: `chaos-${seed}`, now: () => clock, onRefuse: (entries, reason) => refusals.push({ count: entries.length, reason }) });
    const lineage = ledger.lineage;
    const session = {};
    const sink = [];
    let generation = 0;
    let cur = { generation };
    dedupe.noteCurrentRelaySocket(lineage, cur); // the first socket's client-info
    let paused = false;
    let pausedAt = 0;
    let nextEventAt = 50 + Math.floor(rand() * 350);
    let wire = [];
    let probe = null;

    const boxDeliver = (frame, socket) => {
      const admit = dedupe.admitRelayedInput(session, socket, frame, { currentSocketFor: dedupe.currentSocketFor });
      if (admit.accept) sink.push(frame);
    };
    const flush = () => { if (!paused) { while (wire.length) boxDeliver(wire.shift(), cur); } };
    const write = (frame) => { wire.push(frame); flush(); if (!probe) probe = { markSeq: ledger.markForProbe(), at: clock }; };
    const pong = () => { if (probe && !paused) { ledger.confirmThrough(probe.markSeq); probe = null; } };

    /** Abandon the socket: the undelivered wire dies with it; the hub's own recovery replays the tail. */
    const abandon = () => {
      const leftover = wire;
      wire = [];
      probe = null;
      paused = false;
      const old = cur;
      generation += 1;
      cur = { generation };
      dedupe.noteCurrentRelaySocket(lineage, cur); // the new client-info lands FIRST
      // A frame the abandoned socket still had buffered arrives late -> the gate must refuse it.
      if (leftover.length && rand() < 0.7) boxDeliver(leftover[0], old);
      // ...and the hub replays its unconfirmed tail, in seq order, on the NEW socket.
      const replay = ledger.takeReplay();
      for (const frame of replay) wire.push(frame);
      flush();
      if (replay.length) probe = { markSeq: ledger.markForProbe(), at: clock };
    };

    /** The seeded abuse: pause / resume / terminate, one event every 50-400 ms. */
    const linkEvent = () => {
      const roll = rand();
      if (roll < 0.34) { if (!paused) { paused = true; pausedAt = clock; } }
      else if (roll < 0.68) paused = false;
      else abandon();
    };

    for (let i = 0; i < typed.length; i += 1) {
      clock += 12 + Math.floor(rand() * 4); // ~12 ms/char (the prescribed cadence)
      if (paused && clock - pausedAt >= 1500) paused = false; // a stall never outlives the ledger bound (see the header)
      if (clock >= nextEventAt) { linkEvent(); nextEventAt = clock + 50 + Math.floor(rand() * 350); }
      if (probe && clock - probe.at >= health.PROBE_DEADLINE_MS) abandon(); // the probe catches a stall that outlives its deadline
      write(ledger.stamp({ type: 'input', id: 's1', data: typed[i] }));
      if (probe && !paused && rand() < 0.6) pong();
    }
    paused = false;
    flush();
    abandon(); // a final full-tail replay: the box must dedupe everything it already has
    flush();

    return { sinkData: sink.map((f) => f.data), sinkSeq: sink.map((f) => f.relayInput.seq), refusals, ledger, abandoned: generation };
  }

  test('chaos — 2,000 keystrokes survive seeded pause/terminate/resume byte-exact across 5 seeds', () => {
    const typed = Array.from({ length: 2000 }, (_, i) => `${i.toString(36)}:${String.fromCharCode(0x61 + (i % 26))}`);
    for (const seed of [1, 7, 42, 1337, 90210]) {
      const run = simulateChaos(seed, typed);
      assert.equal(run.sinkData.length, typed.length, `seed ${seed}: the box applied every keystroke (abandoned=${run.abandoned})`);
      assert.deepEqual(run.sinkData, typed, `seed ${seed}: byte-exact, in order, once`);
      assert.deepEqual(run.sinkSeq, [...run.sinkSeq].sort((a, b) => a - b), `seed ${seed}: seq order is monotonic (a re-stamp would break it)`);
      assert.deepEqual(run.refusals, [], `seed ${seed}: nothing was refused — the bounds were never hit`);
      assert.equal(run.ledger.stats().replayed > 0, true, `seed ${seed}: at least one replay happened (the chaos actually exercised it)`);
    }
  });
});

// =============================================================================================
// One row per (link, session) minute: the hub's ledger deltas, and the box's admit
// outcomes. Unit tests drive `noteRelayInputRollup` directly; the wired hub drives the REAL link so the wiring
// (ledger onEvent -> rollup -> d.recordDiagnostic) is proved, not restated.
// =============================================================================================

describe('relay-input-rollup — hub/box rows (unit + the wired hub)', () => {
  const { noteRelayInputRollup, flushRelayInputRollups, ROLLUP_BUCKET_MS, ROLLUP_MAX_BUCKETS, _resetForTests } = rollup;

  /** A recording sink over an injectable clock — the deps object the module takes. */
  function collector() {
    const rows = [];
    const clock = { t: 10_000 };
    const deps = { now: () => clock.t, recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }) };
    return { rows, clock, deps };
  }

  beforeEach(() => _resetForTests());

  test('one hub minute rolls over into ONE row with the counter deltas and the refused-by-reason map', () => {
    const { rows, clock, deps } = collector();
    noteRelayInputRollup(deps, { side: 'hub', machine: 'box-1', lineage: 'L1', sessionId: 's1', kind: 'stamped', n: 3 });
    noteRelayInputRollup(deps, { side: 'hub', machine: 'box-1', lineage: 'L1', sessionId: 's1', kind: 'replayed', n: 2 });
    noteRelayInputRollup(deps, { side: 'hub', machine: 'box-1', lineage: 'L1', sessionId: 's1', kind: 'confirmed', n: 1 });
    noteRelayInputRollup(deps, { side: 'hub', machine: 'box-1', lineage: 'L1', sessionId: 's1', kind: 'refused', n: 2, reason: 'relay_box_no_dedupe' });
    assert.equal(rows.length, 0, 'nothing is written while the minute is open');
    clock.t += ROLLUP_BUCKET_MS;
    assert.equal(flushRelayInputRollups(), 1, 'exactly one row once the minute has elapsed');
    assert.deepEqual(rows[0], {
      sessionId: 's1',
      event: 'relay-input-rollup',
      details: { side: 'hub', machine: 'box-1', lineage: 'L1', stamped: 3, confirmed: 1, replayed: 2, refused: { relay_link_lost: 0, relay_replay_overflow: 0, relay_box_no_dedupe: 2 } },
    });
  });

  test('a bucket closes on the NEXT event after its minute — a later minute is its own row', () => {
    const { rows, clock, deps } = collector();
    noteRelayInputRollup(deps, { side: 'hub', machine: 'm', lineage: 'L', sessionId: 's1', kind: 'stamped', n: 5 });
    clock.t += ROLLUP_BUCKET_MS + 1;
    noteRelayInputRollup(deps, { side: 'hub', machine: 'm', lineage: 'L', sessionId: 's1', kind: 'stamped', n: 1 });
    assert.equal(rows.length, 1, 'the next event flushed the closed minute');
    assert.equal(rows[0].details.stamped, 5, 'the closed bucket holds only its own minute');
    clock.t += ROLLUP_BUCKET_MS;
    flushRelayInputRollups();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].details.stamped, 1, 'the second minute is its own row');
  });

  test('an idle link writes nothing — no bucket exists without a moved counter', () => {
    const { rows, clock, deps } = collector();
    clock.t += 10 * ROLLUP_BUCKET_MS;
    assert.equal(flushRelayInputRollups(), 0);
    assert.deepEqual(rows, [], 'no idle rows');
  });

  test('a kind the side does not count is dropped (never a crash, never a phantom row)', () => {
    const { rows, clock, deps } = collector();
    noteRelayInputRollup(deps, { side: 'box', machine: 'm', lineage: 'L', sessionId: 's1', kind: 'stamped', n: 1 }); // hub kind on the box
    noteRelayInputRollup(deps, { side: 'hub', machine: 'm', lineage: 'L', sessionId: 's1', kind: 'nonsense', n: 1 });
    clock.t += ROLLUP_BUCKET_MS;
    assert.equal(flushRelayInputRollups(), 0);
    assert.deepEqual(rows, []);
  });

  test('open buckets are capped — the oldest are written early (never dropped), never unbounded', () => {
    const { rows, clock, deps } = collector();
    for (let i = 0; i < ROLLUP_MAX_BUCKETS + 5; i += 1) noteRelayInputRollup(deps, { side: 'hub', machine: 'm', lineage: 'L', sessionId: `s${i}`, kind: 'stamped', n: 1 });
    assert.deepEqual(rows.map((r) => r.sessionId), ['s0', 's1', 's2', 's3', 's4'], 'the 5 oldest were evicted by writing their partial minute, not by dropping it');
    clock.t += ROLLUP_BUCKET_MS;
    assert.equal(flushRelayInputRollups(), ROLLUP_MAX_BUCKETS, 'only the cap was still open');
    assert.equal(rows.length, ROLLUP_MAX_BUCKETS + 5, 'every bucket produced exactly one row');
    assert.equal(new Set(rows.map((r) => r.sessionId)).size, ROLLUP_MAX_BUCKETS + 5, 'no session written twice');
  });

  test('box outcomes (dup / gap / staleSocket) roll up into ONE box row and never change the admit return', () => {
    dedupe._resetForTests();
    const { rows, clock, deps } = collector();
    const onEvent = (kind, lineage) => noteRelayInputRollup(deps, { side: 'box', lineage, sessionId: 's1', kind, n: 1 });
    const current = { once() {} };
    const old = { once() {} };
    dedupe.noteCurrentRelaySocket('L', current);
    const session = {};
    const frame = (seq) => ({ type: 'input', id: 's1', relayInput: { lineage: 'L', seq } });
    assert.deepEqual(dedupe.admitRelayedInput(session, current, frame(1), { onEvent }), { accept: true }, 'accepted — the return shape is unchanged');
    assert.deepEqual(dedupe.admitRelayedInput(session, current, frame(1), { onEvent }), { accept: false, reason: 'dup' });
    assert.deepEqual(dedupe.admitRelayedInput(session, current, frame(4), { onEvent }), { accept: true }, 'a gap is accepted');
    assert.deepEqual(dedupe.admitRelayedInput(session, old, frame(5), { onEvent }), { accept: false, reason: 'staleSocket' });
    clock.t += ROLLUP_BUCKET_MS;
    flushRelayInputRollups();
    assert.deepEqual(rows, [
      { sessionId: 's1', event: 'relay-input-rollup', details: { side: 'box', lineage: 'L', dup: 1, staleSocket: 1, gap: 1, malformed: 0 } },
    ]);
    dedupe._resetForTests();
  });

  test('(wired): a forced reconnect that replays writes ONE hub relay-input-rollup row with replayed>=1', async () => {
    setup();
    const box = await newBox();
    const timers = mockTimers();
    const clock = { t: 1000 };
    const rows = [];
    const lines = [];
    const h = depsFor(box, timers, clock, rows, lines);
    const l = await openReadyLink(box, h.deps);
    assert.ok(l.inputLedger, 'the link holds a ledger (probe ON)');

    // The incident shape: the far end stops reading, the covering ping never returns, the probe
    // reconnects, and the unconfirmed tail is replayed on the fresh socket.
    box.sockets[0]._socket.pause();
    for (const data of ['k0', 'k1', 'k2']) inputWrite(l, 's1', h.deps, data);
    clock.t += health.PROBE_DEADLINE_MS;
    assert.equal(timers.fireNext(), true, 'the probe deadline fired');
    assert.equal(timers.fireNext(), true, 'the reconnect backoff it scheduled fired');
    await waitFor(() => box.sockets.length === 2, { timeoutMs: ROUND_TRIP_MS, label: 'the reconnect dial reaches the box' });
    box.sockets[1].send(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, socketGeneration: 2, relayInputDedupe: 1 }));
    await waitFor(() => l.inputLedger.stats().replayed >= 3, { timeoutMs: ROUND_TRIP_MS, label: 'the unconfirmed tail replayed on the new socket' });

    assert.equal(rows.filter((row) => row.event === 'relay-input-rollup').length, 0, 'nothing written while the minute is open');
    clock.t += ROLLUP_BUCKET_MS;
    assert.equal(flushRelayInputRollups(), 1, 'exactly one hub minute row');
    const rollupRows = rows.filter((row) => row.event === 'relay-input-rollup');
    assert.equal(rollupRows.length, 1);
    assert.equal(rollupRows[0].sessionId, 's1', 'keyed by the session id, so it lands in that session_diagnostics');
    assert.equal(rollupRows[0].details.side, 'hub');
    assert.equal(rollupRows[0].details.machine, BOX);
    assert.equal(rollupRows[0].details.lineage, l.inputLedger.lineage);
    assert.ok(rollupRows[0].details.replayed >= 1, 'replayed >= 1 — the incident signature');
    assert.ok(rollupRows[0].details.stamped >= 3, 'and the keystrokes it stamped');
    assert.deepEqual(rollupRows[0].details.refused, { relay_link_lost: 0, relay_replay_overflow: 0, relay_box_no_dedupe: 0 }, 'a fresh box deduped, so nothing was refused');
    link._resetForTests();
  });
});
