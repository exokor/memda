// @test-inputs: ../lib/relay-link-state.js ../lib/remote-machine-link.js ../lib/relay-input-ledger.js ../lib/relay-input-rollup.js ../lib/env-flags.js ../lib/remote-machine-link/ helpers/remote-machine-link-fixtures.js

'use strict';

// The hub's `relay-link-state` FRAME: which
// sessions get one, what `held`/`refused` carry, how refusals accumulate and coalesce, and the
// flag-off seven-field shape.
//
// These tests were MOVED here verbatim from tests/relay-held-keys-render.test.js (which had grown past
// the 1500-line cap) — same assertions, same helpers, no loosening. They were originally moved THERE
// from tests/remote-machine-link-upstream-refused.test.js, because they pin the seven-field frame
// which the held-keys design deliberately changes by owner ruling: they stay pinned to the flag-ON
// nine-field frame exactly as it was, and the three additive ints (`replayedKeys`,
// `heldExpiresInMs`, `discardedKeys`) are asserted as additive (an int >= 0), never silently absent.
//
// Hermetic: an injected clock, an injected sender, an injected socket and an injected flush scheduler;
// nothing here loads db.js / server.js, binds a port, or touches a real timer.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const hub = require('../lib/relay-link-state');
const link = require('../lib/remote-machine-link');
const rollup = require('../lib/relay-input-rollup');

beforeEach(() => {
  hub.resetForTests();
  rollup._resetForTests();
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Harness (copied from tests/relay-held-keys-render.test.js; the hub tests there use the same shapes)
// ---------------------------------------------------------------------------------------------

/** A mutable injected clock (the module's ONE clock is `d.now`). */
function unitClock(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, set: (t) => { state.t = t; }, advance: (ms) => { state.t += ms; } };
}

/** A viewer ctx (the relay's per-socket handle; here just an identity). */
function unitViewer(id) { return { id }; }

/** A deps object whose `sendFrame` records `{ctx, frame}` and whose refusal window is drained by hand. */
function unitSender(clk) {
  const sent = [];
  const flush = flushQueue();
  return {
    sent,
    flush,
    d: {
      now: clk.now,
      scheduleFlush: flush.schedule,
      sendFrame: (c, frame) => { sent.push({ ctx: c, frame }); },
    },
  };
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

/**
 * A viewer link keyed per (machine, hub socket): `viewers` is sessionId -> Set<ctx>. `ledger` is a real
 * ledger; `held` is the count-only stub the moved tests use (no text source, so `held`/`refused`
 * are null on every frame those tests see).
 */
function unitLink({ machine = 'box-h2', viewers = [], ledger = null, held = null } = {}) {
  const map = new Map();
  for (const [sessionId, ctxs] of viewers) map.set(sessionId, new Set(ctxs));
  const inputLedger = ledger || (held == null ? null : { stats: () => ({ held }) });
  return { machineInstanceId: machine, viewers: map, inputLedger };
}

/**
 * The hub half adds three integer fields to
 * the flag-ON frame — `replayedKeys`, `heldExpiresInMs`, `discardedKeys`.
 * The link-quality layer adds five more additive fields —
 * `tier`/`srttMs`/`rtoMs`/`cause`/`boxLoad1`. The assertions below pin the nine fields that group
 * owns, so these helpers drop BOTH additive groups to keep the pin exact, and then prove each additive
 * group is present as specified, never silently absent.
 */
const LEDGER_ADDITIVE = ['replayedKeys', 'heldExpiresInMs', 'discardedKeys'];
/** The five additive link-quality fields: `tier`/`cause` are strings, the rest numbers. */
const LINK_QUALITY_ADDITIVE = ['tier', 'srttMs', 'rtoMs', 'cause', 'boxLoad1'];
const ADDITIVE = [...LEDGER_ADDITIVE, ...LINK_QUALITY_ADDITIVE];

function stripAdditive(frame) {
  const out = {};
  for (const k of Object.keys(frame)) if (!ADDITIVE.includes(k)) out[k] = frame[k];
  return out;
}

/** The five quality fields ride the frame (flag ON, the default) with their own shapes. */
function assertLinkQualityAdditive(frame) {
  for (const k of LINK_QUALITY_ADDITIVE) {
    assert.equal(Object.prototype.hasOwnProperty.call(frame, k), true, `${k} rides the frame when CTM_LINK_QUALITY_ADAPT is on`);
  }
  assert.equal(['good', 'fair', 'poor', 'down'].includes(frame.tier), true, 'tier is one of good|fair|poor|down');
  assert.equal(Number.isInteger(frame.srttMs) && frame.srttMs >= 0, true, 'srttMs is an int >= 0');
  assert.equal(Number.isInteger(frame.rtoMs) && frame.rtoMs >= 0, true, 'rtoMs is an int >= 0');
  assert.equal(['', 'network', 'box-busy'].includes(frame.cause), true, 'cause is one of ""|network|box-busy');
  assert.equal(frame.boxLoad1 === null || (Number.isFinite(frame.boxLoad1) && frame.boxLoad1 >= 0), true, 'boxLoad1 is a number >= 0 or null');
}

/** The nine-field pin, tolerating exactly the three additive ints and the five quality fields. */
function assertFrameShape(frame, expected, msg) {
  assert.deepEqual(stripAdditive(frame), expected, msg);
  for (const k of LEDGER_ADDITIVE) {
    assert.equal(Number.isInteger(frame[k]) && frame[k] >= 0, true, `${k} rides the frame as an int >= 0`);
  }
  assertLinkQualityAdditive(frame);
}

// =============================================================================================
// The frame-shape tests, MOVED here from tests/remote-machine-link-upstream-refused.test.js and
//    updated to the new shape. The held-keys change moves that frame by owner ruling — one frame
//    per VIEWED session, `held`/`refused`, `relay_superseded` among the reasons — so the pinned
//    literals moved with it. EVERY count, the cumulative-sum rule, the coalescing rule, the "a planned
//    restart is not news" rule and the replacement-link rule are kept exactly as they were.
// =============================================================================================

const BOX = 'box-instance-a0';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

/** The frame: the nine fields, `held`/`refused` present (null when the link has no text). */
function hubFrame(fields) {
  return {
    type: 'relay-link-state', machine: BOX, state: 'open', silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '',
    held: null, refused: null,
    ...fields,
  };
}

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.pings = 0;
    this.closed = false;
    this.terminated = false;
    FakeBoxSocket.instances.push(this);
  }

  send(raw) { this.sent.push(JSON.parse(raw)); }

  ping() { this.pings += 1; }

  close() { this.closed = true; this.emit('close'); }

  terminate() { this.terminated = true; }

  /** Drive the box's own handshake the way a real box does. */
  hello(terminalProtocol = 7, assetEpoch = 'epoch-1') {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol, appVersion: { assetEpoch } })));
  }

  frame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

/** A controllable clock, injected as `d.now` (the relay's ONE wall clock). */
function clockHarness(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
}

/** The hub MONOTONIC source (`d.monoNow`), separate from the wall clock to prove `ageMs` is a duration. */
function monoHarness(start = 0) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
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

function makeDeps(overrides = {}) {
  const mirrors = new Map();
  return {
    mirrors,
    deps: {
      env: { CTM_INSTANCE_TAG: 'ctm-hub' },
      random: () => 0.5,
      WebSocket: FakeBoxSocket,
      authHeaders: () => HUB_PEER,
      machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box Alpha', url: BOX_URL, enabled: true, health: 'reachable' } : null),
      mirrorFor: (id) => mirrors.get(id) || null,
      log: { warn() {} },
      ...timerHarness(),
      ...overrides,
    },
  };
}

function harness(clock) {
  const flush = flushQueue();
  const h = makeDeps({ now: clock.now, scheduleFlush: flush.schedule });
  h.flush = flush;
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  return h;
}

/** Open a link, complete the handshake, install a diagnostics sink and return the reports. */
function refusedHarness(clock) {
  FakeBoxSocket.reset();
  link._resetForTests();
  const reports = [];
  link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const h = harness(clock);
  const l = link.openLink(BOX, h.deps);
  assert.ok(l, 'openLink returns a link for a reachable registered machine');
  const socket = FakeBoxSocket.last();
  socket.hello();
  return { link: l, socket, reports, deps: h.deps, flush: h.flush };
}

/** Open a control link with BOTH clocks injected; the link is dialing (`!ready`) until a hello. */
function heldLink(clock, mono, overrides = {}) {
  const flush = flushQueue();
  const h = makeDeps({ now: clock.now, monoNow: mono.now, scheduleFlush: flush.schedule, ...overrides });
  h.flush = flush;
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const l = link.openLink(BOX, h.deps);
  assert.ok(l && l.inputLedger, 'the link carries an input ledger (replay + probe flags on)');
  return { h, l, socket: FakeBoxSocket.last(), flush, deps: h.deps };
}

/** The box handshake, with the two capability bits a held-keys box advertises on its hello. */
function sendHello(socket, { dedupe = true, heldOrder = false } = {}) {
  socket.frame({
    type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, socketGeneration: 1,
    relayInputDedupe: dedupe ? 1 : 0, relayHeldOrder: heldOrder ? 1 : 0,
  });
}

test('a dropped box socket pushes `relay-link-state` silent with the held keys still counted; a PLANNED restart is not news', () => {
  const clock = clockHarness();
  const h = refusedHarness(clock); // openLink + hello: the link is READY
  try {
    const viewer = fakeCtx('tab-1-link');
    link.viewSession(h.link, 'S1', viewer.ctx, h.deps);

    // Attaching hands THIS
    // viewer the link's CURRENT frame — healthy here, so the one `open` snapshot — and nothing else.
    assert.equal(viewer.frames.length, 1, 'attach sends exactly one frame: the attach snapshot');
    assertFrameShape(viewer.frames[0], hubFrame({ state: 'open' }),
      'the attach snapshot is the link\'s current state/tier, sent to the viewer that just joined');

    // Three keys cross the relay with no box receipt yet, so the ledger holds them.
    for (const data of ['a', 'b', 'c']) {
      assert.equal(link.forward(h.link, { type: 'input', id: 'S1', data }, viewer.ctx, h.deps), true);
    }
    assert.equal(h.link.inputLedger.stats().held, 3, 'three keys are unconfirmed in the ledger');
    assert.equal(viewer.frames.length, 1, 'a healthy link says nothing MORE about its transport — no frame per held key');

    // The box instance is STOPPED: its socket dies unexpectedly (1006, not a planned-restart code).
    h.socket.emit('close', 1006, Buffer.from(''));

    const states = viewer.frames.filter((f) => f.type === 'relay-link-state');
    assert.equal(states.length, 2, 'the attach snapshot + exactly one state frame for the one viewed session — not one per held key');
    assertFrameShape(states.at(-1), hubFrame({
      machine: BOX, state: 'silent', silentForMs: 0, heldKeys: 3,
      held: { sessionId: 'S1', keys: [{ seq: 1, data: 'a' }, { seq: 2, data: 'b' }, { seq: 3, data: 'c' }], total: 3, truncated: false },
      refused: null,
    }), 'the composer reads the transport line ("not responding · Ns · 3 keys waiting: 3 characters") with its own held text: a dropped socket REPLAYS its keys, it never refuses them');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }

  // A PLANNED restart (1012 'CTM restart') is ordinary and brief, so the same exit must stay quiet.
  const clock2 = clockHarness();
  const h2 = refusedHarness(clock2);
  try {
    const viewer = fakeCtx('tab-1-planned');
    link.viewSession(h2.link, 'S1', viewer.ctx, h2.deps);
    link.forward(h2.link, { type: 'input', id: 'S1', data: 'x' }, viewer.ctx, h2.deps);
    assert.equal(h2.link.inputLedger.stats().held, 1, 'the key is held across the planned restart');
    h2.socket.emit('close', 1012, Buffer.from('CTM restart'));
    assert.equal(viewer.frames.length, 1,
      'a planned restart is not news: the attach snapshot is the only frame — no banner and no count for a routine, brief restart');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('a refused key moves the CUMULATIVE count on every later frame, and the page count IS the hub rollup\'s refused sum', () => {
  const clock = clockHarness();
  rollup._resetForTests();
  const h = refusedHarness(clock);
  try {
    const viewer = fakeCtx('tab-1-refused');
    link.viewSession(h.link, 'S1', viewer.ctx, h.deps);
    const states = () => viewer.frames.filter((f) => f.type === 'relay-link-state');

    // 257 unconfirmed keys in one turn: the ledger's 256-frame bound evicts the oldest and
    // REFUSES it — the one refusal a hub can produce with no box cooperation at all.
    for (let i = 0; i < 257; i += 1) {
      link.forward(h.link, { type: 'input', id: 'S1', data: 'z' }, viewer.ctx, h.deps);
    }
    assert.deepEqual(
      { held: h.link.inputLedger.stats().held, refused: h.link.inputLedger.stats().refused },
      { held: 256, refused: 1 },
      'one entry was evicted and refused; the rest stay held',
    );
    h.flush.drain(); // the refusal is COALESCED: it lands at the end of the turn, as ONE frame
    // The attach snapshot is frame #1, so the 257-key turn adds exactly ONE more frame — the
    // refusal — never one per eviction.
    assert.equal(states().length, 2, 'the attach snapshot + one refusal frame for the whole 257-key turn');
    assert.equal(states()[0].state, 'open', 'frame #1 is the attach snapshot');
    assertFrameShape(states().at(-1), hubFrame({
      machine: BOX, state: 'open', silentForMs: 0, heldKeys: 256, refusedKeys: 1, refusedReason: 'relay_replay_overflow',
      held: null,
      refused: { sessionId: 'S1', keys: [{ seq: 1, data: 'z' }], total: 1, truncated: false },
    }), 'the page learns the refusal at the turn\'s end, with its reason and the refused key\'s own character');

    // The link then dies: the count is NOT reset by the death — those keys still never arrived.
    h.socket.emit('close', 1006, Buffer.from(''));
    const afterDrop = states().at(-1);
    assert.equal(afterDrop.state, 'silent');
    assert.equal(afterDrop.refusedKeys, 1, 'a dropped socket keeps the refusal count — only the user\'s dismiss clears it');

    // The arithmetic, in-process: the page's M is the hub rollup's `refused` sum for this link.
    clock.advance(rollup.ROLLUP_BUCKET_MS + 1);
    assert.equal(rollup.flushRelayInputRollups(), 1, 'the minute closed and wrote exactly one hub row');
    const row = h.reports.find((r) => r.event === 'relay-input-rollup');
    assert.ok(row, 'the hub wrote its relay-input-rollup row through the diagnostics sink');
    assert.equal(row.details.side, 'hub');
    assert.equal(row.sessionId, 'S1');
    const refusedSum = Object.values(row.details.refused).reduce((a, b) => a + b, 0);
    assert.equal(refusedSum, afterDrop.refusedKeys,
      'M (the page\'s "M keys not delivered") === the sum of `refused` in the hub rollup row');
    assert.equal(row.details.refused.relay_replay_overflow, 1);
  } finally {
    rollup._resetForTests();
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('a box-refused relayed input (an `auth-error` the ledger never saw) moves the same count, cumulatively', () => {
  const clock = clockHarness();
  const h = refusedHarness(clock);
  try {
    const viewer = fakeCtx('tab-1-authrefused');
    link.viewSession(h.link, 'S1', viewer.ctx, h.deps);
    const INPUT_REFUSED = { type: 'auth-error', messageType: 'input', code: 'rate_limited', id: 'S1' };
    const states = () => viewer.frames.filter((f) => f.type === 'relay-link-state');
    // The attach snapshot is frame #1 (state 'open', refusedKeys 0); every count below is
    // measured from there, so a refusal frame is never confused with the snapshot.
    assert.equal(states().length, 1, 'the attach snapshot on attach');
    assert.equal(states()[0].state, 'open', 'and it is the healthy link\'s current state');
    assert.equal(states()[0].refusedKeys, 0, 'with no refusals counted yet');

    h.socket.frame(INPUT_REFUSED);
    h.flush.drain();
    assertFrameShape(states().at(-1), hubFrame({
      machine: BOX, state: 'open', silentForMs: 0, heldKeys: 0, refusedKeys: 1, refusedReason: 'rate_limited',
    }), 'a box-side refusal the ledger never saw moves the same page count — and, having no ledger entry, carries no text');

    h.socket.frame(INPUT_REFUSED);
    h.flush.drain();
    assert.equal(states().at(-1).refusedKeys, 2, 'the count is CUMULATIVE — the composer shows the sum, never just the last batch');

    // Two refusals inside the same 250 ms window coalesce into a single frame carrying the sum (item 3).
    h.socket.frame(INPUT_REFUSED);
    h.socket.frame(INPUT_REFUSED);
    assert.equal(states().length, 3, 'nothing is on the wire inside the window — the frame is deferred to its close (snapshot + 2 refusals)');
    h.flush.drain();
    assert.equal(states().length, 4, 'the window closes with exactly ONE more frame for its two refusals (snapshot + 3)');
    assert.equal(states().at(-1).refusedKeys, 4, 'and it carries the cumulative sum of every refusal so far');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('silent frame: one per VIEWED session, held counts from the ledger, exact nine-field shape (no character field)', () => {
  const clk = unitClock(1000);
  const tab1 = unitViewer('tab-1');
  const tab2 = unitViewer('tab-2');
  // tab-1 views two sessions on the machine: the hub sends one frame per SESSION, so it gets two.
  const link = unitLink({ machine: 'box-instance-a1', held: 3, viewers: [['s1', [tab1, tab2]], ['s2', [tab1]]] });
  const { sent, d } = unitSender(clk);

  hub.noteState(link, { state: 'silent', silentForMs: 4200 }, d);

  assert.equal(sent.length, 3, 'one frame per viewed session: tab-1 views two, tab-2 views one');
  assert.deepEqual(sent.map((s) => s.ctx.id).sort(), ['tab-1', 'tab-1', 'tab-2']);
  for (const { frame } of sent) {
    assertFrameShape(frame, hubFrame({
      machine: 'box-instance-a1', state: 'silent', silentForMs: 4200, heldKeys: 3,
    }), 'the count is READ from the ledger and the shape is exactly the nine fields (the stub ledger has no text to give)');
    assert.equal(Object.keys(stripAdditive(frame)).length, 9, 'exactly the nine fields once both additive groups are stripped');
    for (const k of ['data', 'text', 'chars', 'input', 'keys', 'keyText']) {
      assert.equal(Object.prototype.hasOwnProperty.call(frame, k), false, `no ${k} field exists on the frame`);
    }
  }
});

test('refusals accumulate (page count = sum) and coalesce to one frame per 250 ms window; closed carries the count + reason', () => {
  const clk = unitClock(1000);
  const link = unitLink({ held: 2, viewers: [['s1', [unitViewer('tab-1')]]] });
  const { sent, flush, d } = unitSender(clk);

  hub.noteRefusal(link, 3, 'relay_replay_overflow', d);
  hub.noteRefusal(link, 2, 'relay_replay_overflow', d); // same window -> coalesced
  assert.equal(sent.length, 0, 'a refusal is deferred to the close of its window');
  flush.drain();
  assert.equal(sent.length, 1, 'both refusals in the window are ONE frame');
  assert.equal(sent[0].frame.refusedKeys, 5, 'the count is cumulative — the sum of this link\'s refusals');
  assert.equal(sent[0].frame.refusedReason, 'relay_replay_overflow');

  hub.noteRefusal(link, 1, 'relay_replay_overflow', d); // a later window adds another frame
  flush.drain();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].frame.refusedKeys, 6, 'the next window keeps accumulating on top');

  hub.noteState(link, { state: 'closed', refusedReason: 'relay_link_lost' }, d);
  const closed = sent.at(-1).frame;
  assert.equal(closed.state, 'closed');
  assert.equal(closed.refusedKeys, 6, 'the close frame carries the same cumulative count');
  assert.equal(closed.refusedReason, 'relay_link_lost');
  assert.deepEqual(hub.REFUSAL_REASONS,
    ['relay_link_lost', 'relay_replay_overflow', 'relay_box_no_dedupe', 'relay_superseded'],
    '`relay_superseded` is a known reason (the page only has to render the string)');
});

test('with the flag OFF the frame is exactly the seven fields — no held, no refused, no character', () => {
  const clk = unitClock(1000);
  const link = unitLink({ held: 3, viewers: [['s1', [unitViewer('tab-1')]]] });
  const { sent, flush, d } = unitSender(clk);

  const prevHeld = process.env.CTM_RELAY_HELD_KEYS;
  const prevQuality = process.env.CTM_LINK_QUALITY_ADAPT;
  try {
    process.env.CTM_RELAY_HELD_KEYS = '0';
    // The link-quality flag rides its five quality fields on the SAME frame, gated by CTM_LINK_QUALITY_ADAPT
    // (default ON). Turn it off too so the byte-identity claim below is exactly the seven fields; the
    // flag-ON additive shape is proven by `assertFrameShape` in every other case here.
    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    hub.noteState(link, { state: 'silent', silentForMs: 4200 }, d);
    hub.noteRefusal(link, 2, 'relay_link_lost', d);
    flush.drain();
    assert.equal(sent.length, 2, 'the counts still ride their frames');
    for (const { frame } of sent) {
      assert.deepEqual(Object.keys(frame),
        ['type', 'machine', 'state', 'silentForMs', 'heldKeys', 'refusedKeys', 'refusedReason'],
        'with BOTH flags off the frame is byte-identical to the original — the seven-field frame, no text field at all');
    }
    assert.equal(sent[0].frame.heldKeys, 3, 'the held count is still the ledger\'s reading');
    assert.equal(sent[1].frame.refusedKeys, 2, 'and so is the refusal count');
  } finally {
    if (prevHeld === undefined) delete process.env.CTM_RELAY_HELD_KEYS; else process.env.CTM_RELAY_HELD_KEYS = prevHeld;
    if (prevQuality === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevQuality;
  }
});

test('a replacement link for the same machine announces open at hello, so a closed banner cannot strand; a first-ever link stays quiet', () => {
  hub.resetForTests();
  try {
    const clock = clockHarness();
    const a = heldLink(clock, monoHarness());
    const va = fakeCtx('tab-recreate-a'); link.viewSession(a.l, 's1', va.ctx, a.deps);
    sendHello(a.socket, { dedupe: true, heldOrder: true });
    const statesOf = (v) => v.frames.filter((f) => f.type === 'relay-link-state');
    assert.deepEqual(statesOf(va), [], 'a first-ever link says nothing at hello');
    link.closeLink(a.l, a.deps); // destroyed: its closed frame goes out before the link leaves the map
    assert.equal(statesOf(va).at(-1).state, 'closed', 'the pages of a destroyed link show the banner');

    const b = heldLink(clock, monoHarness()); // a NEW link object for the SAME machine
    const vb = fakeCtx('tab-recreate-b'); link.viewSession(b.l, 's1', vb.ctx, b.deps);
    sendHello(b.socket, { dedupe: true, heldOrder: true });
    assert.equal(statesOf(vb).length, 1, 'exactly one frame: the open that clears the stranded banner');
    assertFrameShape(statesOf(vb)[0], hubFrame({ machine: BOX, state: 'open' }),
      'the new shape, counts only — an open link has nothing held and nothing refused to carry');
  } finally { hub.resetForTests(); }
});

// ---- (hub half): the relay's state choice and the frame shape for a dying VIEWER link (folded in to keep the test-file count and test-reach ratchets flat) ----
{

  // HUB half. A member off the LAN reaches the coordinator only through a relay that REFUSES NEW
  // connections; the already-open control link survives, but every per-session viewer link re-dials and
  // dies ~200 ms in (`code=1006`), so the page claimed the MACHINE was unreachable although the hub was
  // talking to it fine. The hub now reports the new `stream_unavailable` state for exactly that shape.
  //
  // Hermetic: the shared fixture harness (`tests/helpers/remote-machine-link-fixtures.js`) injects the
  // WebSocket, the timers and the clock — nothing here loads db.js / server.js, binds a port or waits on
  // a real timer.
  //
  // Viewer close with a ready control link -> one `stream_unavailable` frame, never `silent`
  // Viewer close with NO ready control link -> `silent` exactly as today
  // control-link close -> unchanged (`silent`)
  // A later viewer OPEN clears the state

  // Tier: UNIT.

  const hub = require('../lib/relay-link-state');
  const link = require('../lib/remote-machine-link');
  const { BOX, FakeBoxSocket, makeDeps, fakeCtx } = require('./helpers/remote-machine-link-fixtures');

  // ---------------------------------------------------------------------------------------------
  // Harness
  // ---------------------------------------------------------------------------------------------
  /** A mutable injected clock (the relay's ONE clock is `d.now`). */
  function unitClock(start = 1_000_000) {
    const state = { t: start };
    return { now: () => state.t, set: (t) => { state.t = t; }, advance: (ms) => { state.t += ms; } };
  }

  /** The fixture deps + this file's clock. `mirrorFor` reads the returned `mirrors` map. */
  function harness(overrides = {}) {
    const clock = unitClock();
    const h = makeDeps({ now: clock.now, ...overrides });
    return { h, clock, deps: h.deps };
  }

  /** The machine's CONTROL link, dialled and opened (the box's own handshake). */
  function readyControlLink(deps) {
    const control = link.openLink(BOX, deps);
    assert.ok(control, 'openLink returns a link for a reachable registered machine');
    const socket = FakeBoxSocket.last();
    socket.hello();
    assert.equal(control.ready, true, 'the control link is READY (the exact predicate the relay reads)');
    return { control, socket };
  }

  /** A hub socket viewing session `A` on BOX: its OWN viewer link + the socket that dialled it. */
  function viewerFor(deps, h, id = 'tab-1') {
    h.mirrors.set('A', { machineInstanceId: BOX, machineName: 'Box A' });
    const tab = fakeCtx(id);
    assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps), true, 'the view frame is relayed');
    const viewer = link.linkFor(BOX, tab.ctx);
    assert.ok(viewer, 'the socket got its own viewer link');
    assert.equal(viewer.kind, 'viewer', '…and it is a VIEWER link (a control link keeps today\'s SILENT)');
    const socket = FakeBoxSocket.last();
    tab.frames.length = 0; // the attach snapshot (if any) is not what this file measures
    return { tab, viewer, socket };
  }

  /** The relay's refusal of a NEW connection, as node surfaces it: the TLS upgrade never completes. */
  function tlsRefusedError() {
    return Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' });
  }

  function statesOf(tab) { return tab.frames.filter((f) => f && f.type === 'relay-link-state'); }

  // =============================================================================================
  // 1. HUB — the relay's state choice
  // =============================================================================================

  test('a viewer link that dies while the control link is READY pushes one stream_unavailable frame — never silent', () => {
    const { h, deps } = harness();
    readyControlLink(deps);
    const { tab, socket } = viewerFor(deps, h);

    socket.emit('error', tlsRefusedError());
    socket.emit('close', 1006, Buffer.from(''));

    const states = statesOf(tab);
    assert.equal(states.length, 1, 'exactly one state frame for the one viewed session');
    assert.equal(states[0].machine, BOX);
    assert.equal(states[0].state, 'stream_unavailable', 'the machine is NOT reported silent — the hub link is up');
    assert.equal(states[0].cause, 'tls_refused', 'the socket\'s own error names the relay\'s refusal');
    assert.equal(typeof states[0].silentForMs, 'number', 'the reconnect counter still rides the frame');
    assert.equal(states.some((f) => f.state === 'silent'), false, 'no SILENT frame at all');
  });

  test('the cause is optional — a viewer failure that names nothing carries cause: null but stays stream_unavailable', () => {
    const { h, deps } = harness();
    readyControlLink(deps);
    const { tab, socket } = viewerFor(deps, h, 'tab-generic');

    socket.emit('error', Object.assign(new Error('read ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    socket.emit('close', 1006, Buffer.from(''));

    const states = statesOf(tab);
    assert.equal(states.length, 1);
    assert.equal(states[0].state, 'stream_unavailable');
    assert.equal(states[0].cause, null, 'a generic failure claims no cause rather than a wrong one');
  });

  test('a viewer link with NO ready control link keeps today\'s silent frame', () => {
    const { h, deps } = harness();
    const { tab, socket } = viewerFor(deps, h); // deliberately no control link

    socket.emit('error', tlsRefusedError());
    socket.emit('close', 1006, Buffer.from(''));

    const states = statesOf(tab);
    assert.equal(states.length, 1);
    assert.equal(states[0].state, 'silent', 'with no ready control link the machine verdict is unchanged');
    assert.equal(states.some((f) => f.state === 'stream_unavailable'), false);
  });

  test('a control link that is still DIALING (not ready) does not count either', () => {
    const { h, deps } = harness();
    const control = link.openLink(BOX, deps);
    assert.equal(control.ready, false, 'no hello yet, so the control link is not ready');
    const { tab, socket } = viewerFor(deps, h, 'tab-dialing');

    socket.emit('close', 1006, Buffer.from(''));

    const states = statesOf(tab);
    assert.equal(states.length, 1);
    assert.equal(states[0].state, 'silent', 'ready is the exact predicate — a dialing control link proves nothing');
  });

  test('a CONTROL link\'s close is unchanged (silent) even while a viewer link for the same machine exists', () => {
    const { h, deps } = harness();
    const { control, socket: controlSocket } = readyControlLink(deps);
    const { tab } = viewerFor(deps, h, 'tab-2');
    link.viewSession(control, 'A', tab.ctx, deps); // the same socket also views on the control link
    tab.frames.length = 0;

    controlSocket.emit('close', 1006, Buffer.from(''));

    const states = statesOf(tab);
    assert.equal(states.length, 1, 'one frame — the control link\'s own state');
    assert.equal(states[0].state, 'silent', 'a control link\'s loss IS the machine verdict');
    assert.equal(states.some((f) => f.state === 'stream_unavailable'), false);
  });

  test('the viewer\'s own later OPEN clears the stream state', () => {
    const { h, deps } = harness();
    readyControlLink(deps);
    const { tab, socket } = viewerFor(deps, h, 'tab-3');

    socket.emit('error', tlsRefusedError());
    socket.emit('close', 1006, Buffer.from(''));
    assert.equal(statesOf(tab).at(-1).state, 'stream_unavailable');

    // The redial the relay already scheduled runs, and the box's hello opens the link — exactly the edge
    // that clears SILENT.
    assert.equal(h.timers.fireNextTimeout(), true, 'the viewer link armed its redial');
    const redialed = FakeBoxSocket.last();
    assert.notEqual(redialed, socket, 'the redial is a NEW socket');
    redialed.hello();

    const states = statesOf(tab);
    assert.equal(states.at(-1).state, 'open', 'the viewer\'s open retires the stream bar');
  });

  // =============================================================================================
  // 2. HUB — the frame shape (whitelisted cause, flag on and off)
  // =============================================================================================

  test('frameOf: the stream cause is whitelisted and rides ONLY stream_unavailable (flag off: no key on any other state)', () => {
    // hub-frame has no file-wide flag hook (render's beforeEach/afterEach own that), so — exactly like
    // the quality test above — this test saves and restores the flag itself. The default is ON
    // (lib/env-flags.js), so the flag-off shape has to be asked for explicitly.
    const prevQuality = process.env.CTM_LINK_QUALITY_ADAPT;
    try {
      process.env.CTM_LINK_QUALITY_ADAPT = '0';
      const l = { machineInstanceId: 'box-a-frame', viewers: new Map() };
      const st = hub.stateOf(l);
      const t = { now: () => 1 };

      hub.noteState(l, { state: hub.LINK_STATE.SILENT }, t);
      assert.equal(Object.prototype.hasOwnProperty.call(hub.frameOf(l, st, 's1'), 'cause'), false,
        'flag off: a silent frame is exactly today\'s seven fields');

      hub.noteState(l, { state: hub.LINK_STATE.STREAM_UNAVAILABLE, cause: 'gremlins' }, t);
      const bad = hub.frameOf(l, st, 's1');
      assert.equal(bad.state, 'stream_unavailable');
      assert.equal(bad.cause, null, 'an unknown cause normalises to null, never the raw string');

      hub.noteState(l, { state: hub.LINK_STATE.STREAM_UNAVAILABLE, cause: 'tls_refused' }, t);
      assert.equal(hub.frameOf(l, st, 's1').cause, 'tls_refused');

      hub.noteState(l, { state: hub.LINK_STATE.OPEN }, t);
      const open = hub.frameOf(l, st, 's1');
      assert.equal(open.state, 'open');
      assert.equal(Object.prototype.hasOwnProperty.call(open, 'cause'), false, 'the later open clears the cause with the state');
    } finally {
      if (prevQuality === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevQuality;
    }
  });

  test('frameOf/probe: with the quality flag ON the stream cause still WINS over the congestion cause', () => {
    const prevQuality = process.env.CTM_LINK_QUALITY_ADAPT;
    try {
      process.env.CTM_LINK_QUALITY_ADAPT = '1';
      const l = { machineInstanceId: 'box-a-flag', viewers: new Map() };
      const st = hub.stateOf(l);
      hub.noteState(l, { state: hub.LINK_STATE.STREAM_UNAVAILABLE, cause: null }, { now: () => 1 });
      const frame = hub.frameOf(l, st, 's1');
      for (const k of ['tier', 'srttMs', 'rtoMs', 'boxLoad1']) {
        assert.equal(Object.prototype.hasOwnProperty.call(frame, k), true, `${k} still rides the frame`);
      }
      assert.equal(frame.cause, null, 'the viewer-stream cause is the frame\'s ONE cause for this state');
      hub.noteState(l, { state: hub.LINK_STATE.SILENT }, { now: () => 2 });
      assert.equal(hub.frameOf(l, st, 's1').cause, '', 'every other state keeps the quality field\'s own value');
    } finally {
      if (prevQuality === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevQuality;
    }
  });

  test('readyControlLink: only a READY CONTROL link of THAT machine counts', () => {
    const mk = (kind, ready, id = 'm1') => ({ kind, ready, machineInstanceId: id });
    assert.equal(hub.readyControlLink([], 'm1'), false);
    assert.equal(hub.readyControlLink(null, 'm1'), false);
    assert.equal(hub.readyControlLink([mk('control', true)], ''), false, 'no machine id -> nothing to match');
    assert.equal(hub.readyControlLink([mk('control', true)], 'm2'), false, 'a different machine is not this machine');
    assert.equal(hub.readyControlLink([mk('viewer', true)], 'm1'), false, 'a VIEWER link is never the control link');
    assert.equal(hub.readyControlLink([mk('control', false)], 'm1'), false, 'a dialing control link is not ready');
    assert.equal(hub.readyControlLink([mk('control', true)], 'm1'), true);
    assert.equal(hub.readyControlLink([mk('viewer', true), mk('control', true)], 'm1'), true, 'found among others');
  });

  test('viewerStreamState: only a viewer link whose machine has a ready control link moves off silent', () => {
    const links = [{ kind: 'control', ready: true, machineInstanceId: 'm1' }];
    assert.equal(hub.viewerStreamState(null, links), null);
    assert.equal(hub.viewerStreamState({ kind: 'control', machineInstanceId: 'm1' }, links), null, 'a control link keeps silent');
    assert.equal(hub.viewerStreamState({ kind: 'viewer', machineInstanceId: 'm2' }, links), null, 'no ready control link for that machine');
    assert.deepEqual(hub.viewerStreamState({ kind: 'viewer', machineInstanceId: 'm1' }, links),
      { state: 'stream_unavailable', cause: null }, 'no recorded error -> the state, no invented cause');
    assert.deepEqual(
      hub.viewerStreamState({ kind: 'viewer', machineInstanceId: 'm1', lastSocketError: { code: 'econnreset' } }, links),
      { state: 'stream_unavailable', cause: 'tls_refused' }, 'the code alone is enough (case-insensitive)');
    assert.deepEqual(
      hub.viewerStreamState({ kind: 'viewer', machineInstanceId: 'm1', lastSocketError: { message: 'CLIENT NETWORK SOCKET DISCONNECTED BEFORE SECURE TLS CONNECTION WAS ESTABLISHED' } }, links),
      { state: 'stream_unavailable', cause: 'tls_refused' }, 'the message alone is enough (case-insensitive)');
    assert.deepEqual(
      hub.viewerStreamState({ kind: 'viewer', machineInstanceId: 'm1', lastSocketError: { message: 'secure tls connection', code: '' } }, links),
      { state: 'stream_unavailable', cause: 'tls_refused' });
    assert.deepEqual(
      hub.viewerStreamState({ kind: 'viewer', machineInstanceId: 'm1', lastSocketError: { message: 'connect ETIMEDOUT', code: 'ETIMEDOUT' } }, links),
      { state: 'stream_unavailable', cause: null }, 'a generic failure claims no cause');
  });
}
