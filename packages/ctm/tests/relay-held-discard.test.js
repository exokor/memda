// @test-inputs: ../lib/relay-input-ledger.js ../lib/relay-link-state.js ../lib/relay-held-discard.js ../lib/remote-machine-link.js ../lib/env-flags.js ../lib/relay-input-dedupe.js ../lib/remote-machine-link/

'use strict';

// The hub's discard truth and the three new frame facts.
//
// Everything here is hermetic: an injected WALL clock and an injected MONO clock (`now`/`monoNow`),
// an injected sender, and a FakeBoxSocket. Nothing loads db.js / server.js, nothing uses a real timer,
// and no test sets `process.env` at module top level (the one flag case sets and restores it inside the
// test body).
//
// discardSession removes ONE session's entries, keeps the rest in seq order, never calls onRefuse
// the OPEN frame that closes a held run carries `replayedKeys`; the next frame carries 0
// a silent frame carries `heldExpiresInMs` from the session's OLDEST held entry; an open frame 0
// relay-held-discard from a viewing ctx ⇒ ONE frame to that ctx; a non-viewer gets nothing; the
// box receives nothing
// CTM_RELAY_HELD_KEYS=0 ⇒ the seven-field frame, and a discard frame is ignored
// a 256-entry ledger with a discard mid-replay: takeReplay returns none of the discarded seqs
// and onRefuse was never called

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const hub = require('../lib/relay-link-state');
const link = require('../lib/remote-machine-link');
const wsRouter = require('../lib/ws-router');
const discard = require('../lib/relay-held-discard');
const { createRelayInputLedger, RELAY_INPUT_REPLAY_MAX_AGE_MS } = require('../lib/relay-input-ledger');
const dedupe = require('../lib/relay-input-dedupe');

// The frame-shape pins below are the held-keys ones. The link-quality fields (tier, srttMs, rtoMs,
// cause, boxLoad1) ride the frame only with CTM_LINK_QUALITY_ADAPT on; that shape is pinned in
// tests/link-quality.test.js, so this file runs
// the link-quality flag OFF (set in beforeEach, restored in afterEach).
let prevLinkQualityAdapt;
beforeEach(() => {
  prevLinkQualityAdapt = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  hub.resetForTests();
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Harness — the same shapes tests/relay-held-keys-render.test.js uses (copied, never shared by edit:
// each test file keeps its own harness).
// ---------------------------------------------------------------------------------------------

function clockHarness(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
}

function monoHarness(start = 0) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
}

/** A drainable scheduler for the 250 ms refusal window: never a real timer, never a real wait. */
function flushQueue() {
  const q = new Map();
  let seq = 0;
  return {
    schedule: (fn) => { const id = (seq += 1); q.set(id, fn); return () => { q.delete(id); }; },
    drain: () => { const pending = [...q.values()]; q.clear(); for (const fn of pending) fn(); },
    size: () => q.size,
  };
}

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
    clearIntervalFn: (id) => { intervals.delete(id); },
  };
}

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url; this.options = options; this.sent = []; this.pings = 0; this.closed = false; this.terminated = false;
    FakeBoxSocket.instances.push(this);
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  ping() { this.pings += 1; }
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.terminated = true; }
  hello(terminalProtocol = 7, assetEpoch = 'epoch-1') {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol, appVersion: { assetEpoch } })));
  }
  frame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

const BOX = 'box-instance-l1';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

let _ctxSeq = 0;
function fakeCtx(id = 'tab-1') {
  _ctxSeq += 1;
  const frames = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.clientId = `client-${id}`;
  ws.socketGeneration = _ctxSeq;
  ws.bufferedAmount = 0;
  ws.send = (payload) => { frames.push(JSON.parse(payload)); };
  return { id, frames, ctx: { ws, send: (payload) => frames.push(JSON.parse(payload)) }, ws };
}

function makeDeps(clock, mono, overrides = {}) {
  const flush = flushQueue();
  const mirrors = new Map();
  const deps = {
    env: { CTM_INSTANCE_TAG: 'ctm-hub' },
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => HUB_PEER,
    machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box Alpha', url: BOX_URL, enabled: true, health: 'reachable' } : null),
    mirrorFor: (id) => mirrors.get(id) || null,
    now: clock.now,
    monoNow: mono.now,
    scheduleFlush: flush.schedule,
    log: { warn() {} },
    ...timerHarness(),
    ...overrides,
  };
  return { flush, mirrors, deps };
}

/** Open a control link with BOTH clocks injected and a mirror for `s1`; the link dials until a hello. */
function heldLink(clock, mono, overrides = {}) {
  FakeBoxSocket.reset();
  const h = makeDeps(clock, mono, overrides);
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const l = link.openLink(BOX, h.deps);
  assert.ok(l && l.inputLedger, 'the link carries an input ledger (replay + probe flags on)');
  return { h, l, socket: FakeBoxSocket.last(), flush: h.flush, deps: h.deps };
}

/** A bare unit link: `viewers` is sessionId -> Set<ctx>, `inputLedger` a real ledger. */
function unitLink({ machine = BOX, viewers = [], ledger = null } = {}) {
  const map = new Map();
  for (const [sid, ctxs] of viewers) map.set(sid, new Set(ctxs));
  return { machineInstanceId: machine, viewers: map, inputLedger: ledger };
}

/** A sender deps object recording `{ctx, frame}` and draining the refusal window by hand. */
function unitSender(clk) {
  const sent = [];
  const flush = flushQueue();
  return { sent, flush, d: { now: clk.now, scheduleFlush: flush.schedule, sendFrame: (c, frame) => sent.push({ ctx: c, frame }) } };
}

// =============================================================================================
// discardSession
// =============================================================================================

test('discardSession removes exactly that session, keeps the others in seq order, returns the count, never calls onRefuse', () => {
  const clk = clockHarness();
  const refusals = [];
  const led = createRelayInputLedger({ lineage: 'l-l1', now: clk.now, monoNow: clk.now, onRefuse: (entries, reason) => refusals.push({ entries, reason }) });

  // Interleave two sessions so a naive "keep only the last" would be visible in the order.
  for (let i = 0; i < 5; i += 1) {
    led.stamp({ type: 'input', id: 's1', data: `a${i}` });
    led.stamp({ type: 'input', id: 's2', data: `b${i}` });
  }
  assert.equal(led.stats().held, 10);

  const removed = led.discardSession('s1');
  assert.equal(removed, 5, 'discardSession returns the count it removed');
  assert.equal(led.stats().held, 5, 'the other session\'s five entries stay held');
  assert.equal(led.stats().discarded, 5, 'the removal is counted as DISCARDED, not refused');
  assert.equal(led.stats().refused, 0, 'a discard is not a refusal');
  assert.equal(refusals.length, 0, 'onRefuse was never called for a discard');

  // The survivors are the s2 entries, in their original seq order.
  const held = led.heldForSession('s2', { maxBytes: 4096 });
  assert.deepEqual(held.keys.map((k) => k.data), ['b0', 'b1', 'b2', 'b3', 'b4'], 'other sessions are untouched and stay in seq order');
  assert.equal(led.heldForSession('s1', { maxBytes: 4096 }).total, 0, 'the discarded session holds nothing');

  // heldBytes is adjusted: the byte total is now exactly the survivors'.
  assert.equal(led.discardSession('s1'), 0, 'a second discard of an empty session is a no-op returning 0');
  assert.equal(led.discardSession(''), 0, 'an empty id removes nothing');
  assert.equal(led.discardSession(null), 0, 'a null id removes nothing');
});

test('oldestHeldAgeMs is the MONO age of the oldest entry for the session, 0 when none', () => {
  const clk = clockHarness(1_000_000);
  const mono = monoHarness(0);
  const led = createRelayInputLedger({ lineage: 'l-l1', now: clk.now, monoNow: mono.now });

  assert.equal(led.oldestHeldAgeMs('s1'), 0, 'no entries ⇒ 0');
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  mono.advance(12000); // mono, not wall: the wall clock advances too, but the age must ride MONO
  clk.advance(50000);
  led.stamp({ type: 'input', id: 's1', data: 'b' });
  assert.equal(led.oldestHeldAgeMs('s1'), 12000, 'the OLDEST entry\'s mono age, not the newest');
  assert.equal(led.oldestHeldAgeMs('s2'), 0, 'a session with no entries is 0');
});

// =============================================================================================
// ReplayedKeys on the OPEN that closes a held run
// =============================================================================================

test('the OPEN frame that closes a held run carries replayedKeys = the confirmed delta; the next frame carries 0', () => {
  const clk = clockHarness();
  const led = createRelayInputLedger({ lineage: 'l-l1', now: clk.now, monoNow: clk.now });
  const viewer = { id: 'tab-1' };
  const l = unitLink({ viewers: [['s1', [viewer]]], ledger: led });
  const { sent, flush, d } = unitSender(clk);

  // The run opens (silent) with nothing yet confirmed — the baseline is 0.
  hub.noteState(l, { state: 'silent', silentForMs: 100 }, d);
  for (let i = 0; i < 9; i += 1) led.stamp({ type: 'input', id: 's1', data: `k${i}` });
  // The box confirms all nine (its pong frees them).
  assert.equal(led.confirmThrough(9), 9, 'the box confirmed the nine held entries');
  assert.equal(led.stats().confirmed, 9);

  // The link comes back: the OPEN frame that closes the run reports the nine.
  hub.noteState(l, { state: 'open' }, d);
  const open = sent.at(-1).frame;
  assert.equal(open.state, 'open');
  assert.equal(open.replayedKeys, 9, 'the OPEN frame carries the confirmed delta of the run');

  // The NEXT frame (a new outage) reports 0 — the run's delta rode only its closing frame.
  hub.noteState(l, { state: 'silent', silentForMs: 500 }, d);
  assert.equal(sent.at(-1).frame.replayedKeys, 0, 'the next frame carries 0');
  flush.drain();
});

test('a run with nothing held reports replayedKeys 0', () => {
  const clk = clockHarness();
  const led = createRelayInputLedger({ lineage: 'l-l1', now: clk.now, monoNow: clk.now });
  const viewer = { id: 'tab-1' };
  const l = unitLink({ viewers: [['s1', [viewer]]], ledger: led });
  const { sent, d } = unitSender(clk);

  hub.noteState(l, { state: 'closed', refusedReason: 'relay_link_lost' }, d); // opens a run, nothing held/confirmed
  hub.noteState(l, { state: 'open' }, d);
  assert.equal(sent.at(-1).frame.replayedKeys, 0, 'nothing was confirmed across the run ⇒ 0');
});

// =============================================================================================
// heldExpiresInMs
// =============================================================================================

test('a silent frame carries heldExpiresInMs from the OLDEST held entry; an open frame carries 0', () => {
  const clk = clockHarness(1_000_000);
  const mono = monoHarness(0);
  const led = createRelayInputLedger({ lineage: 'l-l1', now: clk.now, monoNow: mono.now });
  const viewer = { id: 'tab-1' };
  const l = unitLink({ viewers: [['s1', [viewer]]], ledger: led });
  const { sent, d } = unitSender(clk);

  led.stamp({ type: 'input', id: 's1', data: 'a' }); // atMono 0
  mono.advance(12000);                                 // the oldest entry is now 12 s old on the mono clock
  clk.advance(12000);

  hub.noteState(l, { state: 'silent', silentForMs: 12000 }, d);
  const silent = sent.at(-1).frame;
  assert.equal(silent.state, 'silent');
  assert.equal(silent.heldKeys, 1);
  assert.ok(Math.abs(silent.heldExpiresInMs - 48000) <= 1000,
    `60000 - 12000 = 48000 (±1000), got ${silent.heldExpiresInMs}`);

  // A frame with nothing held for this session carries 0.
  const l2 = unitLink({ viewers: [['s2', [viewer]]], ledger: led });
  hub.noteState(l2, { state: 'silent', silentForMs: 12000 }, d);
  assert.equal(sent.at(-1).frame.heldExpiresInMs, 0, 'a session with no held entries carries 0');

  // An OPEN frame carries 0 even if a stale count lingers.
  hub.noteState(l, { state: 'open' }, d);
  assert.equal(sent.at(-1).frame.heldExpiresInMs, 0, 'an open frame carries 0');
});

// =============================================================================================
// The relay-held-discard frame
// =============================================================================================

test('a relay-held-discard from a viewing ctx yields exactly one frame to that ctx; a non-viewer gets nothing; the box receives nothing', () => {
  const clock = clockHarness();
  const mono = monoHarness();
  const { h, l, socket } = heldLink(clock, mono);

  const va = fakeCtx('tab-a'); // views S1
  const vb = fakeCtx('tab-b'); // views S2 only
  link.viewSession(l, 'S1', va.ctx, h.deps);
  link.viewSession(l, 'S2', vb.ctx, h.deps);

  // Three keys for and two for sit in the ledger (the link is dialing, so nothing reached the box).
  for (const [sid, data] of [['S1', 'x'], ['S1', 'y'], ['S1', 'z'], ['S2', 'p'], ['S2', 'q']]) {
    l.inputLedger.stamp({ type: 'input', id: sid, data });
  }
  assert.equal(l.inputLedger.stats().held, 5);

  const boxBefore = socket.sent.length;
  const deps = {
    getDeps: () => h.deps,
    mirrorFor: () => ({ machineInstanceId: BOX }),
    linkFor: () => l,
    sendFrame: (ctx, frame) => ctx.ws.send(JSON.stringify(frame)),
  };

  // The viewer of discards.
  assert.equal(discard.interceptDiscard(va.ctx, { type: 'relay-held-discard', id: 'S1' }, deps), true);
  const states = va.frames.filter((f) => f.type === 'relay-link-state');
  assert.equal(states.length, 1, 'exactly ONE frame answers the discard');
  assert.equal(states[0].discardedKeys, 3, 'the frame carries the discarded count');
  assert.equal(states[0].heldKeys, 2, 'heldKeys is reduced to the surviving sessions\' count');
  assert.equal(l.inputLedger.stats().held, 2, 'only S1\'s entries were removed');
  assert.equal(l.inputLedger.stats().discarded, 3);
  assert.equal(l.inputLedger.stats().refused, 0, 'a discard is never a refusal');

  // A ctx that does NOT view gets nothing, even though it views on the same link.
  const before = vb.frames.length;
  assert.equal(discard.interceptDiscard(vb.ctx, { type: 'relay-held-discard', id: 'S1' }, deps), true);
  assert.equal(vb.frames.length, before, 'a session this ctx does not view yields NO frame');
  assert.equal(l.inputLedger.stats().held, 2, 'and removes nothing');

  // The box never heard about any of it.
  assert.equal(socket.sent.length, boxBefore, 'the discard is never forwarded to the box');
  assert.equal(socket.sent.some((f) => f.type === 'relay-held-discard'), false, 'no relay-held-discard ever crosses the hop');

  // A local (unmirrored) id and a session with no entries are handled the same way — one frame, count 0.
  const localDeps = { ...deps, mirrorFor: () => null };
  assert.equal(discard.interceptDiscard(va.ctx, { type: 'relay-held-discard', id: 'local-1' }, localDeps), true);
  assert.equal(va.frames.filter((f) => f.type === 'relay-link-state').length, 1, 'a local id yields no frame');
});

// The discard answer NAMES the session it is for (`discardedFor`), so a page
// holding an episode for one session can recognise ITS confirmation among a machine's other frames.
// Only `noteDiscard` sets it: every `frameOf` frame (state change, refusal, attach snapshot) is
// unchanged, which is what keeps a third-party consumer's frame-shape pin byte-identical.
test('the noteDiscard answer frame carries `discardedFor`; every frameOf frame does not', () => {
  const clock = clockHarness();
  const mono = monoHarness();
  const { h, l, socket } = heldLink(clock, mono);
  const va = fakeCtx('tab-a');
  link.viewSession(l, 'S1', va.ctx, h.deps);
  for (const data of ['x', 'y']) l.inputLedger.stamp({ type: 'input', id: 'S1', data });
  const deps = {
    getDeps: () => h.deps, mirrorFor: () => ({ machineInstanceId: BOX }), linkFor: () => l,
    sendFrame: (ctx, frame) => ctx.ws.send(JSON.stringify(frame)),
  };
  assert.equal(discard.interceptDiscard(va.ctx, { type: 'relay-held-discard', id: 'S1' }, deps), true);
  const answers = va.frames.filter((f) => f.type === 'relay-link-state');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].discardedFor, 'S1', 'the ONE discard answer names its session');
  assert.equal(answers[0].discardedKeys, 2, 'and still carries the count');

  // A plain frame (the one frameOf builds for a state change) never carries the key.
  const plain = hub.frameOf(l, hub.stateOf(l), 'S1');
  assert.equal(Object.prototype.hasOwnProperty.call(plain, 'discardedFor'), false,
    'frameOf is untouched: only noteDiscard adds discardedFor');
  assert.equal(socket.sent.some((f) => f.type === 'relay-held-discard'), false, 'still never crosses the hop');
});

// The held episode's own engage discard (`owned:true`) MUST be answered on every
// ignore path, or the page's release stalls to a false "Not sent" waiting for a confirmation that never
// comes. The answer is MINIMAL: `discardedFor` + `discardedKeys:0` and NO `state` field, so the page
// settles the held record and nothing else. `machine` is '' when even the machine cannot be resolved.
test('an `owned:true` discard is ALWAYS answered — flag OFF / no mirror / no link / non-viewer each yield ONE bare answer', () => {
  const clock = clockHarness();
  const mono = monoHarness();
  const { h, l } = heldLink(clock, mono);
  const va = fakeCtx('tab-a'); // views S1
  const vb = fakeCtx('tab-b'); // views nothing
  link.viewSession(l, 'S1', va.ctx, h.deps);
  for (const data of ['q', 'r']) l.inputLedger.stamp({ type: 'input', id: 'S1', data });
  const deps = {
    getDeps: () => h.deps, mirrorFor: () => ({ machineInstanceId: BOX }), linkFor: () => l,
    sendFrame: (ctx, frame) => ctx.ws.send(JSON.stringify(frame)),
  };
  const answers = (ctx) => ctx.frames.filter((f) => f.type === 'relay-link-state');
  const own = (ctx, id, over) => discard.interceptDiscard(ctx, { type: 'relay-held-discard', id, owned: true }, { ...deps, ...over });

  // (a) no mirror (a LOCAL session): machine unresolvable -> machine '' bare answer.
  assert.equal(own(vb.ctx, 'local-1', { mirrorFor: () => null }), true, 'the type is still OURS');
  assert.deepEqual(answers(vb), [{ type: 'relay-link-state', machine: '', discardedKeys: 0, discardedFor: 'local-1' }],
    'a local id -> ONE bare answer, machine ""');

  // (b) no viewer link for THIS socket: machine resolved -> the bare answer names it.
  assert.equal(own(vb.ctx, 'S1', { linkFor: () => null }), true);
  assert.equal(answers(vb).length, 2, 'exactly one more answer');
  assert.deepEqual(answers(vb)[1], { type: 'relay-link-state', machine: BOX, discardedKeys: 0, discardedFor: 'S1' });

  // (c) the socket does NOT view the session: machine resolved -> bare answer, and NOTHING was discarded.
  const heldBefore = l.inputLedger.stats().held;
  assert.equal(own(vb.ctx, 'S1', {}), true);
  assert.equal(answers(vb).length, 3, 'exactly one more answer');
  assert.deepEqual(answers(vb)[2], { type: 'relay-link-state', machine: BOX, discardedKeys: 0, discardedFor: 'S1' });
  assert.equal(l.inputLedger.stats().held, heldBefore, 'a non-viewer discard removes nothing');

  // (d) flag OFF: short-circuited before any machine resolution -> machine '' bare answer, nothing discarded.
  const prevFlag = process.env.CTM_RELAY_HELD_KEYS;
  try {
    process.env.CTM_RELAY_HELD_KEYS = '0';
    assert.equal(own(vb.ctx, 'S1', {}), true);
    assert.equal(answers(vb).length, 4, 'flag OFF still answers an owned discard');
    assert.deepEqual(answers(vb)[3], { type: 'relay-link-state', machine: '', discardedKeys: 0, discardedFor: 'S1' });
    assert.equal(l.inputLedger.stats().held, heldBefore, 'flag OFF discards nothing');
  } finally {
    if (prevFlag === undefined) delete process.env.CTM_RELAY_HELD_KEYS; else process.env.CTM_RELAY_HELD_KEYS = prevFlag;
  }

  // The box never heard about any of it.
  assert.equal(FakeBoxSocket.last().sent.some((f) => f.type === 'relay-held-discard' || f.type === 'relay-link-state'), false,
    'no bare answer ever crosses to the box');
});

test('WITHOUT `owned`, every ignore path still answers nothing (today\'s behaviour)', () => {
  const clock = clockHarness();
  const mono = monoHarness();
  const { h, l } = heldLink(clock, mono);
  const vb = fakeCtx('tab-b'); // views nothing
  const deps = {
    getDeps: () => h.deps, mirrorFor: () => ({ machineInstanceId: BOX }), linkFor: () => l,
    sendFrame: (ctx, frame) => ctx.ws.send(JSON.stringify(frame)),
  };
  const noOwn = (ctx, id, over) => discard.interceptDiscard(ctx, { type: 'relay-held-discard', id }, { ...deps, ...over });
  assert.equal(noOwn(vb.ctx, 'local-1', { mirrorFor: () => null }), true);
  assert.equal(noOwn(vb.ctx, 'S1', { linkFor: () => null }), true);
  assert.equal(noOwn(vb.ctx, 'S1', {}), true); // non-viewer
  const prevFlag = process.env.CTM_RELAY_HELD_KEYS;
  try {
    process.env.CTM_RELAY_HELD_KEYS = '0';
    assert.equal(noOwn(vb.ctx, 'S1', {}), true);
  } finally {
    if (prevFlag === undefined) delete process.env.CTM_RELAY_HELD_KEYS; else process.env.CTM_RELAY_HELD_KEYS = prevFlag;
  }
  assert.equal(vb.frames.length, 0, 'no `owned` -> every ignore path stays silent (byte-identical to today)');
});

test('the happy path with `owned:true` still discards and answers ONCE, naming the session', () => {
  const clock = clockHarness();
  const mono = monoHarness();
  const { h, l } = heldLink(clock, mono);
  const va = fakeCtx('tab-a'); // views S1
  link.viewSession(l, 'S1', va.ctx, h.deps);
  for (const data of ['x', 'y']) l.inputLedger.stamp({ type: 'input', id: 'S1', data });
  const deps = {
    getDeps: () => h.deps, mirrorFor: () => ({ machineInstanceId: BOX }), linkFor: () => l,
    sendFrame: (ctx, frame) => ctx.ws.send(JSON.stringify(frame)),
  };
  assert.equal(discard.interceptDiscard(va.ctx, { type: 'relay-held-discard', id: 'S1', owned: true }, deps), true);
  const states = va.frames.filter((f) => f.type === 'relay-link-state');
  assert.equal(states.length, 1, 'the viewer is answered exactly once');
  assert.equal(states[0].discardedFor, 'S1', 'and the answer names the session');
  assert.equal(states[0].discardedKeys, 2, 'with the real discarded count');
  assert.equal(states[0].state, 'open', 'the happy-path answer still carries the link state (frameOf)');
  assert.equal(l.inputLedger.stats().held, 0, 'the keys were discarded');
});

test('an owned discard whose sender throws (or is absent) is still claimed and never breaks the relay', () => {
  const clock = clockHarness();
  const mono = monoHarness();
  const { h } = heldLink(clock, mono);
  const ctx = fakeCtx('tab-throw').ctx;
  // The bare answer's own send throws (a dead viewer socket): the outer catch swallows it, the type is ours.
  const throwing = {
    getDeps: () => h.deps, mirrorFor: () => ({ machineInstanceId: BOX }), linkFor: () => null,
    sendFrame: () => { throw new Error('dead socket'); },
  };
  assert.equal(discard.interceptDiscard(ctx, { type: 'relay-held-discard', id: 'S1', owned: true }, throwing), true,
    'a send fault is swallowed — the frame is still claimed, never handed to a local handler');
  // No sender at all: `answer` no-ops, and the frame is still claimed.
  const noSender = { getDeps: () => h.deps, mirrorFor: () => null };
  assert.equal(discard.interceptDiscard(ctx, { type: 'relay-held-discard', id: 'S1', owned: true }, noSender), true);
});

test('wiring: installIntercept registers the discard pre-dispatch hook', () => {
  link.installIntercept();
  assert.ok(wsRouter.listWsPreDispatchHooks().includes('remote-machine-link-discard'),
    'the relay-held-discard hook is registered on the ws pre-dispatch seam');
  // A non-discard frame is not claimed by this module.
  assert.equal(discard.interceptDiscard({}, { type: 'input' }, {}), false);
  assert.equal(discard.interceptDiscard(null, null, {}), false);
});

// =============================================================================================
// flag OFF
// =============================================================================================

test('with CTM_RELAY_HELD_KEYS=0 the frame is exactly the seven fields and a discard frame is ignored', () => {
  const clk = clockHarness(1000);
  const led = createRelayInputLedger({ lineage: 'l-l1', now: clk.now, monoNow: clk.now });
  const viewer = { id: 'tab-1' };
  const l = unitLink({ viewers: [['s1', [viewer]]], ledger: led });
  const { sent, d } = unitSender(clk);

  const prev = process.env.CTM_RELAY_HELD_KEYS;
  const prevQuality = process.env.CTM_LINK_QUALITY_ADAPT;
  try {
    process.env.CTM_RELAY_HELD_KEYS = '0';
    // The link-quality layer adds five quality fields (`tier`/`srttMs`/`rtoMs`/`cause`/`boxLoad1`)
    // on the same frame, gated by CTM_LINK_QUALITY_ADAPT (default ON). Turn it off too so the
    // byte-identity claim is exactly the same seven fields.
    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    led.stamp({ type: 'input', id: 's1', data: 'a' });
    hub.noteState(l, { state: 'silent', silentForMs: 4200 }, d);
    assert.equal(sent.length, 1, 'the count frame still rides');
    assert.deepEqual(Object.keys(sent[0].frame),
      ['type', 'machine', 'state', 'silentForMs', 'heldKeys', 'refusedKeys', 'refusedReason'],
      'with BOTH flags off the frame is byte-identical to the original — no replayedKeys, no heldExpiresInMs, no discardedKeys');

    // A discard frame is ignored: no discard happens and no frame is answered.
    const before = sent.length;
    const deps = { mirrorFor: () => ({ machineInstanceId: BOX }), linkFor: () => l, sendFrame: (c, frame) => sent.push({ ctx: c, frame }) };
    assert.equal(discard.interceptDiscard(viewer, { type: 'relay-held-discard', id: 's1' }, deps), true, 'the type is still OURS (never a local handler)');
    assert.equal(sent.length, before, 'a discard frame is ignored — no frame answered');
    assert.equal(led.stats().held, 1, 'and nothing was discarded');
    assert.equal(led.stats().discarded, 0);
  } finally {
    if (prev === undefined) delete process.env.CTM_RELAY_HELD_KEYS; else process.env.CTM_RELAY_HELD_KEYS = prev;
    if (prevQuality === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevQuality;
  }
});

// =============================================================================================
// meta-test — 256-entry ledger, discard mid-replay
// =============================================================================================

test('meta: a 256-entry ledger with a discard mid-replay returns none of the discarded seqs and never calls onRefuse', () => {
  const clk = clockHarness();
  let refusedCalled = false;
  const led = createRelayInputLedger({
    lineage: 'l-meta', now: clk.now, monoNow: clk.now,
    onRefuse: () => { refusedCalled = true; },
  });

  const seqOf = new Map();
  for (let i = 0; i < 128; i += 1) {
    const f1 = led.stamp({ type: 'input', id: 's1', data: `a${i}` });
    const f2 = led.stamp({ type: 'input', id: 's2', data: `b${i}` });
    seqOf.set(`${f1.relayInput.seq}`, 's1');
    seqOf.set(`${f2.relayInput.seq}`, 's2');
  }
  assert.equal(led.stats().held, 256, 'the ledger is full-scale (256 frames)');

  // A held run is open: the first replay returns all 256 (they stay until a pong).
  led.openRun();
  const first = led.takeReplay();
  assert.equal(first.length, 256, 'the first replay returns every held frame');

  // Mid-replay, the page discards s1.
  const removed = led.discardSession('s1');
  assert.equal(removed, 128, 's1\'s 128 entries are discarded');
  assert.equal(led.stats().held, 128, 'only s2 remains');

  // The next replay returns NONE of s1's seqs, and the survivors are in seq order.
  const second = led.takeReplay();
  assert.equal(second.length, 128, 'the second replay returns only s2');
  for (const frame of second) {
    assert.notEqual(seqOf.get(`${frame.relayInput.seq}`), 's1', `seq ${frame.relayInput.seq} (discarded) must not be replayed`);
  }
  const seqs = second.map((f) => f.relayInput.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'survivors replay in seq order');

  assert.equal(refusedCalled, false, 'onRefuse was never called for the discard');
  assert.equal(led.stats().refused, 0);
  assert.equal(led.stats().discarded, 128);
});

// =============================================================================================
// A discard must not stall the box's dedupe (drives the REAL box admission)
// =============================================================================================

test('a discarded seq gap is ACCEPTED by the real box admission — never a dup, never a staleSocket', () => {
  const clk = clockHarness();
  const led = createRelayInputLedger({ lineage: 'l-d12', now: clk.now, monoNow: clk.now });
  dedupe._resetForTests();
  try {
    // The box's live socket for this lineage, recorded exactly as lib/relay-input-dedupe.js's
    // noteCurrentRelaySocket does on the real client-info path; `{}` stands in for the box session
    // that holds the per-(session, lineage) hwm.
    const boxWs = new EventEmitter();
    dedupe.noteCurrentRelaySocket('l-d12', boxWs);
    const boxSession = {};

    // Seqs 1-4 cross the relay and the box admits (and then confirms) every one of them.
    for (let i = 1; i <= 4; i += 1) {
      const frame = led.stamp({ type: 'input', id: 's1', data: `k${i}` });
      assert.equal(frame.relayInput.seq, i, `the hub stamps seq ${i}`);
      assert.deepEqual(dedupe.admitRelayedInput(boxSession, boxWs, frame), { accept: true }, `seq ${i} is applied`);
    }
    assert.equal(led.confirmThrough(4), 4, 'the box confirmed seqs 1-4');
    assert.deepEqual(dedupe.stats(), { dup: 0, staleSocket: 0, malformed: 0, gap: 0 }, 'a clean run counts nothing');

    // Seqs 5-9 are typed while the link is down (held) — then the page DISCARDS them. They are never
    // sent, so the box's link hwm stops at 4 and the next seq legitimately jumps to 10.
    for (let i = 5; i <= 9; i += 1) led.stamp({ type: 'input', id: 's1', data: `k${i}` });
    assert.equal(led.stats().held, 5, 'the five keys are held');
    assert.equal(led.discardSession('s1'), 5, 'the page\'s discard removes exactly those five');
    assert.equal(led.stats().held, 0);
    assert.equal(led.stats().refused, 0, 'a discard is never a refusal');

    // The link returns: the NEXT frame the hub stamps is seq 10. The box must ACCEPT it — the hole
    // 5..9 is a discarded gap, not a duplicate and not a stale socket (lib/relay-input-dedupe.js:20-22
    // " creates legitimate gaps; accept and count"). The gap counter moves exactly once.
    const f10 = led.stamp({ type: 'input', id: 's1', data: 'k10' });
    assert.equal(f10.relayInput.seq, 10, 'the hub resumes at seq 10 — the discarded seqs are gone, not re-issued');
    assert.deepEqual(dedupe.admitRelayedInput(boxSession, boxWs, f10), { accept: true }, 'the frame after the discard gap is ACCEPTED');
    assert.equal(dedupe.stats().gap, 1, 'the gap counter moved exactly once');
    assert.equal(dedupe.stats().dup, 0, 'a discarded seq is never judged a dup');
    assert.equal(dedupe.stats().staleSocket, 0, 'and never a staleSocket');

    // Normal typing resumes: seq 11 is accepted with no further gap.
    const f11 = led.stamp({ type: 'input', id: 's1', data: 'k11' });
    assert.equal(f11.relayInput.seq, 11);
    assert.deepEqual(dedupe.admitRelayedInput(boxSession, boxWs, f11), { accept: true });
    assert.deepEqual(dedupe.stats(), { dup: 0, staleSocket: 0, malformed: 0, gap: 1 },
      'exactly one gap for the whole outage, and no dup/stale/malformed');

    // The discarded seqs can never be replayed later and re-judged: the hub's replay has nothing of them.
    led.openRun();
    for (const frame of led.takeReplay()) {
      const seq = frame.relayInput.seq;
      assert.ok(seq < 5 || seq > 9, `discarded seq ${seq} is never replayed`);
    }
  } finally {
    dedupe._resetForTests();
  }
});

// =============================================================================================
// (production shape) — the deps object the REAL registration builds
// =============================================================================================

test('production shape: interceptDiscard with the real registration deps ({getDeps, linkFor, sendFrame}) discards', () => {
  const clock = clockHarness();
  const mono = monoHarness();
  const { h, l } = heldLink(clock, mono);
  const va = fakeCtx('tab-prod');
  link.viewSession(l, 'S1', va.ctx, h.deps);
  for (const data of ['a', 'b', 'c']) l.inputLedger.stamp({ type: 'input', id: 'S1', data });
  assert.equal(l.inputLedger.stats().held, 3);

  // Exactly the shape lib/remote-machine-link.js:1297 registers: the deps carry only getDeps/linkFor/
  // sendFrame, and `mirrorFor` comes out of `getDeps()` — the production
  // `remoteMachineCreate.getMirrorSessionMachine`, whose record is
  // `{machineInstanceId, machineName, health, source, at}` (lib/remote-machine-catalog/parts/03-on-link.js:115,137).
  const productionMirrorFor = () => ({ machineInstanceId: BOX, machineName: 'Box Alpha', health: 'reachable', source: 'create', at: 1 });
  const deps = {
    getDeps: () => ({ ...h.deps, mirrorFor: productionMirrorFor }),
    linkFor: (machine, ctx) => (machine === BOX ? l : null),
    sendFrame: (ctx, frame) => ctx.ws.send(JSON.stringify(frame)),
  };

  assert.equal(discard.interceptDiscard(va.ctx, { type: 'relay-held-discard', id: 'S1' }, deps), true,
    'the production-shaped deps claim the type');
  const states = va.frames.filter((f) => f.type === 'relay-link-state');
  assert.equal(states.length, 1, 'exactly one frame answers the discard');
  assert.equal(states[0].discardedKeys, 3, 'the frame carries the discarded count');
  assert.equal(l.inputLedger.stats().held, 0, 'the session\'s held keys are gone');
  assert.equal(l.inputLedger.stats().discarded, 3);
  assert.equal(l.inputLedger.stats().refused, 0);
});

afterEach(() => {
  hub.resetForTests();
  link._resetForTests();
  if (prevLinkQualityAdapt === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevLinkQualityAdapt;
});
