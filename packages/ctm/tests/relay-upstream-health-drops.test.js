'use strict';

// The exit census.
//
// Four exit paths where a box lane drops a frame silently: a closed link,
// a full not-ready queue, a mirror miss and no link at all. Each now records one
// throttled `relay-upstream-drop {machine, site, type, dropped}` row for an owner-input type, and the
// four link-lifecycle events log one `[machine-link] close|reconnect` line each.
//
// Fixture: tests/helpers/remote-machine-link-fixtures.js (the same injected timers / fake box socket
// the frozen remote-machine-link.test.js parts use). Nothing here opens a socket or touches a clock.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const link = require('../lib/remote-machine-link');
const health = require('../lib/relay-upstream-health');
const { makeDeps, fakeCtx, BOX, FakeBoxSocket } = require('./helpers/remote-machine-link-fixtures');

// PENDING_SEND_MAX (lib/remote-machine-link.js) is 64 and is deliberately not exported: the census
// needs "the queue is full", not the number.
const OVER_FULL = 70;

let clock = { t: 0 };
let rows = [];
let lines = [];

/** The fixtures' own deps, plus the clock and the two recorders this census reads. */
function harness(overrides = {}) {
  return makeDeps({
    now: () => clock.t,
    recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
    log: { warn() {}, log: (line) => lines.push(line) },
    ...overrides,
  });
}

function setup() {
  clock = { t: 1000 };
  rows = [];
  lines = [];
  link._resetForTests();
  health.resetForTests();
  FakeBoxSocket.reset();
}

/** Dial the box and complete its handshake, so the link is ready (and owns a live fake socket). */
function readyLink() {
  const h = harness();
  const l = link.openLink(BOX, h.deps);
  assert.ok(l, 'a reachable machine dials');
  FakeBoxSocket.last().hello();
  assert.equal(l.ready, true, 'the box handshake makes the link ready');
  return { l, h };
}

before(() => setup());
after(() => { link._resetForTests(); health.resetForTests(); });

const dropRows = () => rows.filter((row) => row.event === 'relay-upstream-drop');
const bySite = (site) => dropRows().filter((row) => row.details.site === site).map((row) => row.details);

/** Fill a link's not-ready queue past its cap. */
function fillQueue(l) {
  for (let i = 0; i < OVER_FULL; i += 1) l.pendingSends.push({ type: 'input', id: 'filler', seq: i });
}

// ---------------------------------------------------------------------------------------------
// One row per site
// ---------------------------------------------------------------------------------------------

test('a closed link, a full queue, a mirror miss and no link each record their site', () => {
  setup();

  // A CLOSED link.
  const h1 = harness();
  const closed = link.openLink(BOX, h1.deps);
  link.closeLink(closed, h1.deps);
  assert.equal(link.forward(closed, { type: 'input', id: 's1', data: 'x' }, fakeCtx('c1').ctx, h1.deps), false);
  assert.deepEqual(bySite('link-closed'), [{ machine: BOX, site: 'link-closed', type: 'input', dropped: 1 }]);

  // A full not-ready queue.
  const h2 = harness();
  const dialing = link.openLink(BOX, h2.deps);
  assert.equal(dialing.ready, false, 'the link has not said hello yet');
  fillQueue(dialing);
  assert.equal(link.forward(dialing, { type: 'input', id: 's1', data: 'x' }, fakeCtx('c2').ctx, h2.deps), false,
    'forward() no longer reports success for a frame it dropped');
  assert.deepEqual(bySite('queue-full'), [{ machine: BOX, site: 'queue-full', type: 'input', dropped: 1 }]);

  // A mirror miss: neither a mirror nor one of this hub's own sessions. There is no link and no
  // mirror row at this site, so `machine` is empty — the row still names session, type and site.
  const h3 = harness({ mirrorFor: () => null, localSession: () => null });
  assert.equal(link.interceptRelay(fakeCtx('c3').ctx, { type: 'input', id: 'ghost', data: 'x' }, h3.deps), false,
    'an id this hub does not own falls through to the local handler (unchanged)');
  assert.deepEqual(bySite('mirror-miss'), [{ machine: '', site: 'mirror-miss', type: 'input', dropped: 1 }]);

  // No link at all: the mirror row exists, the machine cannot be dialed, so nobody carries it.
  const h4 = harness({
    mirrorFor: (id) => (id === 'm1' ? { machineInstanceId: 'box-offline' } : null),
    machineRow: () => null,
  });
  assert.equal(link.interceptRelay(fakeCtx('c4').ctx, { type: 'input', id: 'm1', data: 'x' }, h4.deps), false);
  assert.deepEqual(bySite('no-link'), [{ machine: 'box-offline', site: 'no-link', type: 'input', dropped: 1 }]);

  assert.equal(dropRows().length, 4, 'exactly one row per site');
});

test('a NON-owner-input type records nothing at any site (the gate is the type, not the exit)', () => {
  setup();
  const h = harness();
  const l = link.openLink(BOX, h.deps);
  link.closeLink(l, h.deps);
  assert.equal(link.forward(l, { type: 'flow', id: 's1' }, fakeCtx('n1').ctx, h.deps), false, 'the frame still does not cross');
  assert.deepEqual(dropRows(), [], 'a content/control frame is not a relay exit worth a row');
});

test('the row is throttled per (machine, session, type, site) per 60 s and `dropped` counts the frames since the last row', () => {
  setup();
  const h = harness();
  const l = link.openLink(BOX, h.deps);
  link.closeLink(l, h.deps);
  const ctx = fakeCtx('thr').ctx;

  link.forward(l, { type: 'input', id: 's9' }, ctx, h.deps); // t=1000 -> reports
  link.forward(l, { type: 'input', id: 's9' }, ctx, h.deps); // same 60 s -> suppressed
  clock.t += health.DROP_THROTTLE_MS + 1;
  link.forward(l, { type: 'input', id: 's9' }, ctx, h.deps); // -> reports what accumulated

  assert.deepEqual(bySite('link-closed'), [
    { machine: BOX, site: 'link-closed', type: 'input', dropped: 1 },
    { machine: BOX, site: 'link-closed', type: 'input', dropped: 2 },
  ], 'two rows a minute apart, the second carrying both frames');

  // A DIFFERENT session is a different key: it reports immediately.
  link.forward(l, { type: 'input', id: 's10' }, ctx, h.deps);
  assert.equal(dropRows().length, 3, 'the throttle key includes the session');
});

// ---------------------------------------------------------------------------------------------
// A full queue stops reporting success, and the relayed frame stays HANDLED
// ---------------------------------------------------------------------------------------------

test('a full queue does not report success, but interceptRelay still treats the remote id as handled', () => {
  setup();
  const h = harness({ mirrorFor: (id) => (id === 'm1' ? { machineInstanceId: BOX, machineName: 'Box Alpha' } : null) });
  const ctx = fakeCtx('viewer').ctx;

  assert.equal(link.interceptRelay(ctx, { type: 'input', id: 'm1', data: 'a' }, h.deps), true, 'first relay opens the viewer link');
  const viewer = link.linkFor(BOX, ctx);
  assert.ok(viewer, 'the viewer link exists for this socket');
  fillQueue(viewer);

  assert.equal(link.interceptRelay(ctx, { type: 'input', id: 'm1', data: 'b' }, h.deps), true,
    'a relayed remote id is HANDLED even when its frame was dropped — it must never fall to the local handler');
  assert.equal(bySite('queue-full').length, 1, 'and the exit is recorded');
  assert.equal(link.forward(viewer, { type: 'input', id: 'm1', data: 'c' }, ctx, h.deps), false,
    'forward() itself reports the drop truthfully');
});

// ---------------------------------------------------------------------------------------------
// The local-session path records nothing
// ---------------------------------------------------------------------------------------------

test('a keystroke on a LOCAL session records zero rows (byte-identical path, no diagnostic)', () => {
  setup();
  const locals = new Set(['local-1']);
  const h = harness({ mirrorFor: () => null, localSession: (id) => (locals.has(id) ? { id } : null) });
  const ctx = fakeCtx('local').ctx;

  assert.equal(link.interceptRelay(ctx, { type: 'input', id: 'local-1', data: 'x' }, h.deps), false, 'the local handler keeps the frame');
  assert.equal(link.interceptRelay(ctx, { type: 'resize', id: 'local-1', cols: 80, rows: 24 }, h.deps), false);
  assert.deepEqual(dropRows(), [], 'no row for a session this hub owns');

  // A sessions map that THROWS is not proof of a drop: the reader fails CLOSED (record nothing).
  const throwing = harness({ mirrorFor: () => null, localSession: () => { throw new Error('sessions map unreadable'); } });
  assert.equal(link.interceptRelay(fakeCtx('boom').ctx, { type: 'input', id: 'local-1', data: 'x' }, throwing.deps), false);
  assert.deepEqual(dropRows(), [], 'an unreadable sessions map records nothing rather than a false drop');
});

// ---------------------------------------------------------------------------------------------
// The three lifecycle log lines
// ---------------------------------------------------------------------------------------------

test('_onSocketGone logs one [machine-link] close line when the box socket goes away', () => {
  setup();
  const { l } = readyLink();
  clock.t += 500;
  FakeBoxSocket.last().close();
  assert.equal(l.socket, null, 'the relay dropped its socket reference');
  const closeLine = lines.find((line) => line.startsWith('[machine-link] close id='));
  assert.ok(closeLine, 'the close is logged');
  assert.match(closeLine, /^\[machine-link\] close id=\S+ kind=control reason=\S+ ageMs=500$/);
});

test('_forceReconnect logs one [machine-link] reconnect line naming its reason', () => {
  setup();
  const { l, h } = readyLink();
  clock.t += 250;
  l.pingMisses = link.PING_MISS_LIMIT; // the heartbeat's own verdict (the rule is unchanged)
  link.heartbeatTick(l, h.deps);
  const reconLine = lines.find((line) => line.startsWith('[machine-link] reconnect id='));
  assert.ok(reconLine, 'the reconnect is logged');
  assert.match(reconLine, /^\[machine-link\] reconnect id=\S+ kind=control reason=missed-pings ageMs=250 attempts=0$/);
});

test('closeLink logs one [machine-link] close line, named for the caller', () => {
  setup();
  const { l, h } = readyLink();
  clock.t += 125;
  link.closeLink(l, h.deps);
  const closeLine = lines.find((line) => line.startsWith('[machine-link] close id='));
  assert.ok(closeLine, 'an explicit close is logged too');
  assert.match(closeLine, /^\[machine-link\] close id=\S+ kind=control reason=closed ageMs=125$/);
});

// =============================================================================================
// Link quality: the ADAPTIVE two-timer probe, with CTM_LINK_QUALITY_ADAPT on.
//
// The flag-OFF probe (one fixed 4000 ms deadline) stays pinned by tests/relay-upstream-health-stall.test.js.
// Here every timer runs on a VIRTUAL clock (`virtualTime`): a timer fires when the test advances the
// clock past its due time, in due order — so the 13-minute slow-link replay takes milliseconds and no case
// ever sleeps. The box is a FakeBoxSocket that records each ping's payload and answers it (or not) on
// that clock, FIFO, exactly like a real socket: a pong can never overtake an earlier one.
// =============================================================================================

const lq = require('../lib/link-quality');
const lqWiring = require('../lib/link-quality-wiring');
const linkStateMod = require('../lib/relay-link-state');

/** Timers on a virtual clock: setTimeout/setInterval doubles that fire in due order on `advanceTo`. */
function virtualTime(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map(); // id -> { at, fn, every, order }
  const add = (fn, ms, every) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, every, order: id }); return id; };
  return {
    now: () => now,
    setTimeoutFn: (fn, ms) => add(fn, ms, 0),
    clearTimeoutFn: (id) => { timers.delete(id); },
    setIntervalFn: (fn, ms) => add(fn, ms, Math.max(1, Number(ms) || 1)),
    clearIntervalFn: (id) => { timers.delete(id); },
    /** Run every timer due at or before `t`, in (due, arm order) order, then park the clock at `t`. */
    advanceTo(t) {
      for (;;) {
        let nextId = null;
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at > t) continue;
          if (!next || timer.at < next.at || (timer.at === next.at && timer.order < next.order)) { next = timer; nextId = id; }
        }
        if (!next) break;
        now = next.at;
        if (next.every) { next.at += next.every; next.order = ++seq; } else timers.delete(nextId);
        next.fn();
      }
      now = Math.max(now, t);
    },
    advance(ms) { this.advanceTo(now + ms); },
    pendingDelays: () => [...timers.values()].filter((x) => !x.every).map((x) => x.at - now),
  };
}

/**
 * A box socket that records ping payloads and answers on the virtual clock. `rttFor(kind)` returns the
 * round trip for a 'probe' ping (payload 'p') or a 'heartbeat' ping (no payload), or null for "never
 * answers". Pongs are FIFO, as on one TCP stream.
 */
function boxClass(vt, rttFor) {
  return class AnsweringBox extends FakeBoxSocket {
    constructor(...args) { super(...args); this.pingPayloads = []; this.lastPongAt = 0; }
    ping(data) {
      super.ping();
      const payload = data === undefined ? '' : String(data);
      this.pingPayloads.push(payload);
      const rtt = rttFor(payload === health.PROBE_PING_PAYLOAD ? 'probe' : 'heartbeat', this);
      if (rtt == null) return;
      const at = Math.max(vt.now() + rtt, this.lastPongAt);
      this.lastPongAt = at;
      vt.setTimeoutFn(() => { if (!this.terminated && !this.closed) this.emit('pong', Buffer.from(payload)); }, at - vt.now());
    }
  };
}

/** A ready control link with one viewer of S1, the probe ON (the fixture default turns it off). */
function adaptiveLink(t, opts = {}) {
  const { rttFor = () => null, start, random } = opts;
  const prev = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = '1';
  t.after(() => { if (prev === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prev; });
  setup();
  lq._resetForTests();
  lqWiring._resetForTests();
  linkStateMod.resetForTests();
  const vt = virtualTime(start);
  const Box = boxClass(vt, rttFor);
  const h = makeDeps({
    WebSocket: Box,
    env: { CTM_INSTANCE_TAG: 'ctm-hub' }, // probe ON
    now: vt.now,
    setTimeoutFn: vt.setTimeoutFn,
    clearTimeoutFn: vt.clearTimeoutFn,
    setIntervalFn: vt.setIntervalFn,
    clearIntervalFn: vt.clearIntervalFn,
    recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
    log: { warn() {}, log: (line) => lines.push(line) },
    ...(random ? { random } : {}),
  });
  const l = link.openLink(BOX, h.deps);
  assert.ok(l, 'a reachable machine dials');
  FakeBoxSocket.last().frame({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, relayInputDedupe: 1 });
  assert.equal(l.ready, true);
  const viewer = fakeCtx('tab-lq');
  link.viewSession(l, 'S1', viewer.ctx, h.deps);
  t.after(() => { link._resetForTests(); lq._resetForTests(); lqWiring._resetForTests(); });
  return { l, deps: h.deps, vt, viewer, socket: () => FakeBoxSocket.last() };
}

const states = (viewer) => viewer.frames.filter((f) => f.type === 'relay-link-state');
const reconnectLines = () => lines.filter((line) => line.startsWith('[machine-link] reconnect id='));
const typeKey = (env, data = 'x') => link.forward(env.l, { type: 'input', id: 'S1', data }, env.viewer.ctx, env.deps);

test('link-quality: a probe unanswered for slowAfterMs pushes state slow and does NOT reconnect', (t) => {
  const env = adaptiveLink(t, { rttFor: (kind) => (kind === 'heartbeat' ? 50 : null) });
  const t0 = env.vt.now();
  assert.equal(typeKey(env), true);
  assert.deepEqual(env.socket().pingPayloads, ['p'], 'the adaptive probe pings with its payload');
  const probe = env.l.probe;
  assert.ok(probe && probe.adaptive, 'one adaptive probe in flight');
  assert.equal(probe.slowAfterMs, 2500, 'no samples yet: slowAfterMs = 2500');
  assert.equal(probe.hardAfterMs, 12000, 'and hardAfterMs = 12000');

  env.vt.advanceTo(t0 + 2499);
  // `viewSession` above handed this viewer the link's current frame on attach, so before the slow deadline there is exactly that one
  // snapshot (state 'open') — and nothing about the in-flight probe.
  assert.equal(states(env.viewer).length, 1, 'only the attach snapshot before the slow deadline');
  assert.equal(states(env.viewer)[0].state, 'open', 'and it is the pre-probe healthy snapshot');
  env.vt.advanceTo(t0 + 2500);
  const slow = states(env.viewer).filter((f) => f.state === 'slow');
  assert.equal(slow.length, 1, 'one frame at slowAfterMs');
  assert.equal(slow[0].state, 'slow');
  assert.equal(slow[0].tier, 'poor', 'a probe past slowAfterMs makes the tier poor');
  assert.equal(slow[0].heldKeys, 1, 'the key is held and shown');
  assert.equal(rows.filter((r) => r.event === 'relay-upstream-slow').length, 1, 'one relay-upstream-slow row');
  assert.equal(rows.filter((r) => r.event === 'relay-upstream-stall').length, 0, 'no stall row');
  assert.equal(reconnectLines().length, 0, 'NO reconnect');
  assert.equal(FakeBoxSocket.instances.length, 1, 'no second dial');
  assert.equal(env.l.probe, probe, 'the probe stays armed');
});

test('link-quality: the same probe unanswered at hardAfterMs reconnects exactly once (probe-hard-deadline); held keys replay after hello', (t) => {
  // The one-way stall: box -> hub keeps flowing, the probe pongs stop after an owner input.
  let answering = true;
  const env = adaptiveLink(t, { rttFor: (kind) => (kind === 'heartbeat' || answering ? 800 : null) });
  // Warm the estimator with five 800 ms round trips (pongs answered), then the upstream stalls.
  for (let i = 0; i < 5; i += 1) { typeKey(env, `w${i}`); env.vt.advance(1000); }
  const est = lq.peek(BOX);
  assert.equal(est.snapshot().samples, 5);
  answering = false;
  const t0 = env.vt.now();
  typeKey(env, 'k1');
  typeKey(env, 'k2');
  const probe = env.l.probe;
  const { slowAfterMs, hardAfterMs } = probe;
  assert.ok(slowAfterMs <= 10000 && hardAfterMs <= 30000, `deadlines are bounded (slow ${slowAfterMs}, hard ${hardAfterMs})`);
  // Inbound keeps flowing every second — it must not hide the stall.
  for (let at = t0 + 1000; at < t0 + hardAfterMs; at += 1000) {
    env.vt.advanceTo(at);
    env.socket().frame({ type: 'pong-free-chatter', id: 'S1' });
  }
  const slowFrame = states(env.viewer).find((f) => f.state === 'slow');
  assert.ok(slowFrame, `slow was pushed by slowAfterMs (${slowAfterMs} ms <= 10 s)`);
  assert.equal(reconnectLines().length, 0, 'no reconnect before hardAfterMs');
  env.vt.advanceTo(t0 + hardAfterMs);
  const recon = reconnectLines();
  assert.equal(recon.length, 1, 'exactly ONE reconnect');
  assert.match(recon[0], /reason=probe-hard-deadline /, 'named for the hard cap');
  const stall = rows.filter((r) => r.event === 'relay-upstream-stall');
  assert.equal(stall.length, 1);
  assert.equal(stall[0].details.ageMs, hardAfterMs, 'at hardAfterMs exactly');
  assert.ok(stall[0].details.sinceInboundMs <= 1000, `inbound was still flowing when the stall was recovered (${stall[0].details.sinceInboundMs} ms)`);

  // The redial (backoff on the virtual clock) and the box's hello: the held keys replay first.
  env.vt.advance(1000);
  assert.equal(FakeBoxSocket.instances.length, 2, 'the one reconnect dialled once');
  const next = env.socket();
  next.frame({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, relayInputDedupe: 1 });
  const replayed = next.sent.filter((f) => f.type === 'input').map((f) => f.data);
  assert.deepEqual(replayed.slice(0, 2), ['k1', 'k2'], 'the held keys replay after the hello (the unchanged ledger contract)');
});

test('link-quality: a pong after slow pushes open, frees the ledger through markSeq, and is sampled (Karn: same generation)', (t) => {
  let probeRtt = 6000;
  const env = adaptiveLink(t, { rttFor: (kind) => (kind === 'heartbeat' ? 50 : probeRtt) });
  const t0 = env.vt.now();
  typeKey(env, 'a');
  typeKey(env, 'b'); // covered by the reprobe after the first pong
  env.vt.advanceTo(t0 + 2500);
  assert.equal(states(env.viewer).at(-1).state, 'slow');
  assert.equal(env.l.inputLedger.stats().held, 2, 'both keys are held while slow');
  probeRtt = 100;
  env.vt.advanceTo(t0 + 6000); // the late pong lands
  const open = states(env.viewer).at(-1);
  assert.equal(open.state, 'open', 'the late pong clears slow to open');
  assert.equal(reconnectLines().length, 0, 'never reconnected');
  const est = lq.peek(BOX);
  assert.equal(est.snapshot().samples, 1, 'the late probe IS sampled (dropping it biases the RTO low)');
  assert.equal(est.snapshot().srttMs, 6000);
  assert.equal(open.srttMs, 6000, 'the open frame carries the new estimate');
  env.vt.advance(200); // the reprobe for 'b' (rtt 100) confirms it
  assert.equal(env.l.inputLedger.stats().held, 0, 'every entry through markSeq was freed');

  // Karn, on the real path: a pong arriving after the link moved to a newer generation is no sample.
  const before = est.snapshot().samples;
  const stale = { pingAt: env.vt.now() - 500, generation: env.l.generation - 1, adaptive: true, markSeq: 0, writes: 1 };
  env.l.probe = stale;
  health.notePong(env.l, env.deps, Buffer.from(health.PROBE_PING_PAYLOAD));
  assert.equal(est.snapshot().samples, before, 'a probe armed on an older generation is never sampled');
});

test('link-quality: writing keyframe-req arms nothing; the flag-OFF probe still arms on it', (t) => {
  const env = adaptiveLink(t, { rttFor: () => 50 });
  link.forward(env.l, { type: 'keyframe-req', id: 'S1', requestToken: 'x' }, env.viewer.ctx, env.deps);
  assert.equal(env.l.probe || null, null, 'no probe');
  assert.deepEqual(env.socket().pingPayloads, [], 'no ping');
  // A heartbeat pong while a probe is in flight is not the probe's receipt.
  typeKey(env, 'z');
  const probe = env.l.probe;
  health.notePong(env.l, env.deps, Buffer.alloc(0));
  assert.equal(env.l.probe, probe, 'an empty-payload (heartbeat) pong leaves the probe armed');

  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  const flagOff = { machineInstanceId: BOX, kind: 'control', generation: 1, socket: { ping() { flagOff.pinged += 1; } }, pinged: 0 };
  health.noteUpstreamWrite(flagOff, { type: 'keyframe-req', id: 'S1' }, { env: {}, now: () => 0, setTimeoutFn: () => 1, clearTimeoutFn() {} });
  assert.equal(flagOff.pinged, 1, 'flag OFF: keyframe-req is still a probed type (today)');
  assert.ok(flagOff.probe && !flagOff.probe.adaptive && flagOff.probe.deadlineTimer === 1, 'one fixed 4 s timer');
});

test('link-quality: a slow-link trace (RTT p50 ~750 ms, p95 ~3.8 s, tail 9 s; box blocked 1805 ms) never reconnects', (t) => {
  // The trace's points, in order, cycled through the window: p50s, p95s, one 9 s tail.
  const TRACE = [783, 3803, 1402, 230, 749, 2167, 1489, 750, 6677, 271, 783, 3803, 9000, 230, 750, 1402, 749, 2167, 783, 3000];
  let next = 0;
  let recovered = false;
  const env = adaptiveLink(t, { rttFor: () => (recovered ? 150 : TRACE[(next++) % TRACE.length]) });
  const est = lq.peek(BOX) || lq.forMachine(BOX, env.deps);
  const tiers = [];
  est.onTierChange((snap) => tiers.push({ at: env.vt.now(), tier: snap.tier, samples: snap.samples }));
  const t0 = env.vt.now();
  // Deterministic inbound gaps of 0.3–3 s and a key every 400 ms; each content frame carries the box meta.
  const GAPS = [300, 1200, 3000, 700, 2500, 450, 1800, 900, 2200, 600];
  let gap = 0;
  let nextFrameAt = t0 + GAPS[0];
  let firstPoorSamples = null;
  const end = t0 + 13 * 60_000;
  for (let at = t0 + 400; at <= end; at += 400) {
    while (nextFrameAt <= at) {
      env.vt.advanceTo(nextFrameAt);
      env.socket().frame({ type: 'frame', id: 'S1', boxMeta: { load1: 25.2, mainLoopBlockedMs: 1805 } });
      nextFrameAt += GAPS[(++gap) % GAPS.length];
    }
    env.vt.advanceTo(at);
    typeKey(env, 'k');
    if (firstPoorSamples === null && est.tier() === 'poor') firstPoorSamples = est.snapshot().samples;
  }
  assert.equal(reconnectLines().length, 0, 'ZERO reconnects in 13 minutes of a slow, busy, live link');
  assert.equal(FakeBoxSocket.instances.length, 1, 'one dial, ever');
  assert.equal(rows.filter((r) => r.event === 'relay-upstream-stall').length, 0, 'no stall row');
  assert.ok(firstPoorSamples !== null && firstPoorSamples <= 3, `tier reaches poor within 3 samples (at ${firstPoorSamples})`);
  assert.ok(est.snapshot().samples > 100, `the probe kept measuring all along (${est.snapshot().samples} samples)`);
  assert.ok(states(env.viewer).some((f) => f.state === 'slow'), 'late pongs were SHOWN as slow (never torn down)');
  assert.equal(est.cause(), 'box-busy', 'the slowness is attributed to the box');
  assert.ok(!tiers.some((x) => x.tier === 'down'), 'never down');

  // RTT recovers to 150 ms: fair no sooner than 20 s after the recovery.
  recovered = true;
  const recoveredAt = env.vt.now();
  for (let at = recoveredAt + 400; at <= recoveredAt + 120_000; at += 400) {
    while (nextFrameAt <= at) { env.vt.advanceTo(nextFrameAt); env.socket().frame({ type: 'frame', id: 'S1' }); nextFrameAt += 1000; }
    env.vt.advanceTo(at);
    typeKey(env, 'k');
  }
  const fair = tiers.find((x) => x.at >= recoveredAt && x.tier === 'fair');
  assert.ok(fair, `the tier climbs back to fair (${JSON.stringify(tiers.slice(-4))})`);
  assert.ok(fair.at - recoveredAt >= 20_000, `no sooner than 20 s after recovery (${fair.at - recoveredAt} ms)`);
  assert.equal(reconnectLines().length, 0, 'still zero reconnects');
});
