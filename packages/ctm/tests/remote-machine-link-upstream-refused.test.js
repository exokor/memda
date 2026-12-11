// @test-inputs: ../lib/relay-link-state.js ../lib/env-flags.js ../public/js/terminal/relay-link-state.js ../public/js/terminal/relay-held-keys.js

'use strict';

// The hub counts every box `auth-error` that refuses a frame nobody is waiting for. A later
// change widened the reach: the verdict is recorded whatever type it NAMES, not
// just a RELAY_TYPES member.
//
// Why this is the silent case: a rate-limited `ack` is never remembered as pending
// (`REMEMBER_TYPES` deliberately excludes keystroke/ack traffic), so `_routeAuthError`'s
// `_takePending` finds nothing and the verdict was dropped on the floor — the hub browser waited
// out the fixed lost-ack sweep with no evidence that the box had refused its ack.
//
// Hermetic by construction, exactly like tests/remote-machine-link.test.js: an injected WebSocket,
// an injected timer harness and an injected clock, so this file never loads db.js / server.js.
// The reply-routing behaviour itself is unchanged by the counter; the pending-origin test below is the guard for
// that (a refusal that DOES match a pending entry is still delivered, and is not counted).

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const link = require('../lib/remote-machine-link');
// The relay link state also has a PURE state machine (lib/relay-link-state.js) and the page's banner
// module (public/js/terminal/relay-link-state.js); both are exercised in the link-state block at the end
// of this file (folded here rather than in a new test file, per the test-file-count ceiling).
const hub = require('../lib/relay-link-state');
// The one policy that decides what looks like a machine id, so the refusal sentence can be
// asserted to speak a name and never an id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');
const banner = require('../public/js/terminal/relay-link-state.js');
const renderer = require('../public/js/terminal/relay-held-keys.js');

const BOX = 'box-instance-refused';
// A machine the hub has no row for: the relay diagnostics block below resolves no link for it.
const BOX_DOWN = 'box-instance-no-row';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

// ---------------------------------------------------------------------------------------------
// Harness (the same shapes tests/remote-machine-link.test.js uses)
// ---------------------------------------------------------------------------------------------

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

/** A controllable clock, injected as `d.now` (the module's ONE clock). */
function clockHarness(start = 1_000_000) {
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
  ws.bufferedAmount = 0; // the relay diagnostics block below hands frames off through this socket
  ws.send = (payload) => { frames.push(JSON.parse(payload)); };
  return { id, frames, ctx: { ws, send: (payload) => frames.push(JSON.parse(payload)) }, ws };
}

// A drainable scheduler for the link-state refusal window: the module arms exactly ONE 250 ms timer per
// quiet period and a test drives it explicitly here — never a real timer, never a real wait. The
// canceller it returns is what the module calls when the link tears down (or a frame just carried the
// count the window owed).
function flushQueue() {
  const q = new Map();
  let seq = 0;
  return {
    schedule: (fn) => { const id = (seq += 1); q.set(id, fn); return () => { q.delete(id); }; },
    drain: () => { const pending = [...q.values()]; q.clear(); for (const fn of pending) fn(); },
    size: () => q.size,
  };
}

// One deps factory for the whole file (the relay diagnostics block below builds its own overrides
// through it); the host block's link always carries the injected clock and the s1 mirror.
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

const AUTH_ERROR = Object.freeze({ type: 'auth-error', messageType: 'ack', code: 'rate_limited', id: 'S1' });

/** The same harness, except the box's registry row reads `unreachable` (the undialable case). */
function unreachableHarness(clock) {
  const h = harness(clock);
  h.deps.machineRow = (id) => (id === BOX
    ? { instanceId: BOX, displayName: 'Box Alpha', url: BOX_URL, enabled: true, health: 'unreachable' }
    : null);
  return h;
}

// ---------------------------------------------------------------------------------------------

test('an `auth-error` for a RELAYED type with no pending origin is counted and reported once, naming the session and the machine', () => {
  const clock = clockHarness();
  // The production recordDiagnostic dep with no reporter installed is covered below; here the module
  // sink is the reporter, exactly like the relay-frame-undelivered tests.
  const h = refusedHarness(clock);
  try {
    assert.deepEqual(link.upstreamRefusedCounters(), [], 'nothing counted before the refusal');

    h.socket.frame(AUTH_ERROR);

    assert.deepEqual(h.reports, [{
      sessionId: 'S1',
      event: 'relay-upstream-refused',
      details: { messageType: 'ack', code: 'rate_limited', count: 1, machineInstanceId: BOX },
    }], 'the first refusal reports immediately, naming the session, the type, the code and the box');

    assert.deepEqual(link.upstreamRefusedCounters(), [{
      machineInstanceId: BOX, sessionId: 'S1', messageType: 'ack', code: 'rate_limited', count: 0, total: 1,
    }], 'the counter keeps the lifetime total; the window count resets after the report');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('further refusals inside the same window are counted but not re-reported; the next window reports the accumulation', () => {
  const clock = clockHarness();
  const h = refusedHarness(clock);
  try {
    h.socket.frame(AUTH_ERROR);
    assert.equal(h.reports.length, 1, 'the window opens with one report');

    h.socket.frame(AUTH_ERROR);
    h.socket.frame(AUTH_ERROR);
    assert.equal(h.reports.length, 1, 'two more refusals inside the window add exactly NO report');
    assert.deepEqual(link.upstreamRefusedCounters(), [{
      machineInstanceId: BOX, sessionId: 'S1', messageType: 'ack', code: 'rate_limited', count: 2, total: 3,
    }], 'the window count accumulates and the lifetime total keeps every refusal');

    clock.advance(link.UNDELIVERED_REPORT_INTERVAL_MS);
    assert.equal(link.UNDELIVERED_REPORT_INTERVAL_MS, 10000, 'the shared report interval is 10 s');
    h.socket.frame(AUTH_ERROR);
    assert.equal(h.reports.length, 2, 'the next window reports exactly once');
    assert.deepEqual(h.reports[1].details, {
      messageType: 'ack', code: 'rate_limited', count: 3, machineInstanceId: BOX,
    }, 'the report carries the whole accumulation (2 counted + the one that reopens the window)');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('the `auth-error` carries the refused session in `id` — the very field the hub keys the refusal on', () => {
  // The seam that makes the refusal counter useful: the box's `_sendWsAuthFailure(ws, decision, msgType, sessionId)`
  // emits `{type, messageType, code, id}` (server.js), and the hub's `_frameSessionId(frame)` reads
  // `frame.id || frame.sessionId`. Pin both ends to that field name, then drive the hub with exactly
  // the payload the box now sends — a frame whose ONLY session field is `id`.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(server, /if \(sessionId\) payload\.id = String\(sessionId\)/,
    'the box names the session as `id` in the refusal payload');
  const hubSource = fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'remote-machine-link-helpers.js'), 'utf8');
  assert.match(hubSource, /return _string\(frame\.id \|\| frame\.sessionId \|\| frame\.ctmSessionId, 200\)/,
    'the hub reads the session from `frame.id` first — the same field (then sessionId, then ctmSessionId)');

  const clock = clockHarness();
  const h = refusedHarness(clock);
  try {
    assert.equal(Object.prototype.hasOwnProperty.call(AUTH_ERROR, 'sessionId'), false,
      'the fixture is the box\'s real shape: `id`, never `sessionId`');

    h.socket.frame(AUTH_ERROR);

    assert.deepEqual(h.reports.map((r) => r.sessionId), ['S1'],
      'an `auth-error` carrying id:\'S1\' reports sessionId \'S1\' — not the empty string the counter was once blind to');
    assert.deepEqual(link.upstreamRefusedCounters().map((r) => [r.machineInstanceId, r.sessionId, r.messageType]),
      [[BOX, 'S1', 'ack']], 'and the counter is keyed on that session, not on \'\'');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('a `messageType` outside RELAY_TYPES IS recorded once, and an `auth-error` with no messageType stays noise', () => {
  // The old `RELAY_TYPES.has` filter
  // was the blind spot. The box refuses `client-info` (and, in the field, `view`) with the very same
  // `{messageType, code}` verdict shape, and those namings were exactly the ones nothing recorded —
  // 8 000+ refused frames since. Every verdict that NAMES a type is recorded now; a
  // verdict that names none identifies no frame and is still ignored.
  const clock = clockHarness();
  const h = refusedHarness(clock);
  try {
    h.socket.frame({ type: 'auth-error', messageType: 'client-info', code: 'insufficient_scope', id: 'S1' });
    h.socket.frame({ type: 'auth-error', messageType: 'not-a-relay-type', code: 'forbidden', id: 'S1' });
    h.socket.frame({ type: 'auth-error', code: 'insufficient_scope' });
    h.socket.frame({ type: 'auth-error', messageType: '', code: 'forbidden' });

    assert.deepEqual(h.reports, [
      { sessionId: 'S1', event: 'relay-upstream-refused', details: { messageType: 'client-info', code: 'insufficient_scope', count: 1, machineInstanceId: BOX } },
      { sessionId: 'S1', event: 'relay-upstream-refused', details: { messageType: 'not-a-relay-type', code: 'forbidden', count: 1, machineInstanceId: BOX } },
    ], 'the two NAMED refusals are recorded; the two nameless ones carry no type and are not');
    assert.deepEqual(link.upstreamRefusedCounters().map((r) => [r.messageType, r.code, r.total]),
      [['client-info', 'insufficient_scope', 1], ['not-a-relay-type', 'forbidden', 1]],
      'and the counter is keyed on the refused type — RELAY_TYPES member or not');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('a refusal that MATCHES a pending origin is delivered to that socket (as a typed relay status for submit-prompt) and is not counted', () => {
  const clock = clockHarness();
  FakeBoxSocket.reset();
  link._resetForTests();
  const reports = [];
  link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const h = harness(clock);
  const viewer = fakeCtx('tab-viewer');
  try {
    // A remembered request (`submit-prompt`) from ONE hub viewer, so there is a pending entry whose
    // `requestType` is a relayed type — the exact case the counter must NOT count. Its own link's socket is
    // the one the box answers on (the viewer lane, not the control lane).
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1' }, h.deps), true);
    const viewerSocket = FakeBoxSocket.last();
    viewerSocket.hello();

    viewerSocket.frame({ type: 'auth-error', messageType: 'submit-prompt', code: 'forbidden', id: 's1' });

    assert.deepEqual(viewer.frames, [{
      type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'needs_attention',
      signal: 'relay', reason: 'relay_refused', code: 'forbidden', retryable: false,
      recoveryAction: 'review', source: 'web',
      message: "The session's machine refused the prompt.",
    }], 'the box verdict reaches the asking socket as the status vocabulary the browser reads');
    assert.deepEqual(reports, [], 'a delivered refusal is not an upstream refusal');
    assert.deepEqual(link.upstreamRefusedCounters(), []);
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('a diagnostics-sink fault is swallowed — the counter is the contract, and relayed frames are never broken by it', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  link.setDiagnosticsSink(() => { throw new Error('diagnostics sink down'); });
  const clock = clockHarness();
  const h = harness(clock);
  try {
    const l = link.openLink(BOX, h.deps);
    assert.ok(l);
    FakeBoxSocket.last().hello();

    assert.doesNotThrow(() => FakeBoxSocket.last().frame(AUTH_ERROR));
    assert.deepEqual(link.upstreamRefusedCounters().map((r) => [r.messageType, r.code, r.total]),
      [['ack', 'rate_limited', 1]], 'the refusal is counted even though the sink threw');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// A refused relayed keystroke is never
// silent. The box charges a viewer's `input` to the per-(principal, session) `terminal-input` rate
// kind, and `input` is deliberately NOT in REMEMBER_TYPES, so a refusal has no pending
// origin to route to: `_routeAuthError` must hand it to the coalescing router instead (behaviour now
// in lib/remote-machine-link-input-dropped.js — extracted for the 1500-line cap). This is the same
// `auth-error` harness the refusal-counter cases above drive, plus a registered viewer.
// ---------------------------------------------------------------------------------------------

test('a refused relayed `input` reaches every viewer of that session as ONE coalesced `input-dropped`, never a non-viewer', () => {
  const clock = clockHarness();
  const h = refusedHarness(clock); // openLink + hello; the link views nothing yet
  try {
    const viewer = fakeCtx('tab-1'); // ws carries the per-(session, socket) coalesce stamp
    const other = fakeCtx('tab-2');
    link.viewSession(h.link, 'S1', viewer.ctx, h.deps);
    link.viewSession(h.link, 'S2', other.ctx, h.deps);
    const INPUT_REFUSED = { type: 'auth-error', messageType: 'input', code: 'rate_limited', id: 'S1' };
    // The link-state push sends a SECOND, differently-typed frame on the same refusal — the
    // page's persistent link-state sentence. This test's contract is the COALESCING of `input-dropped`, so
    // it is asserted on those frames alone (the link-state frames are pinned by their own tests below).
    const dropped = (c) => c.frames.filter((f) => f.type === 'input-dropped');

    for (let i = 0; i < 100; i += 1) h.socket.frame(INPUT_REFUSED); // a paste refused inside one tick
    assert.deepEqual(dropped(viewer), [{ type: 'input-dropped', id: 'S1', reason: 'rate_limited' }],
      'one frame per (session, socket) per second — a burst must not become 100 frames');
    assert.deepEqual(dropped(other), [], 'a socket viewing ANOTHER session hears nothing');

    clock.advance(1001);
    h.socket.frame(INPUT_REFUSED);
    assert.equal(dropped(viewer).length, 2, 'the next second re-opens the coalescing window');
    clock.advance(500);
    h.socket.frame(INPUT_REFUSED);
    assert.equal(dropped(viewer).length, 2, 'inside the window it stays coalesced');

    h.socket.frame({ ...INPUT_REFUSED, messageType: 'ack' });
    h.socket.frame({ ...INPUT_REFUSED, id: 'S-unknown' });
    assert.equal(dropped(viewer).length, 2,
      'a non-`input` refusal and a refusal naming an unviewed session never emit `input-dropped`');
    // Counting is unchanged (the refusal-counter contract the tests above pin): every refusal is still counted, whether
    // or not it produced an `input-dropped` (100 + the two windowed refusals = 102 for S1/input).
    assert.equal(
      link.upstreamRefusedCounters().find((r) => r.sessionId === 'S1' && r.messageType === 'input').total,
      102,
      'the refusal counter still sees every refusal the coalescer collapsed'
    );
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

// The relay module (and the fake-socket registry) is ONE instance for this whole file: these two
// blocks ran in separate processes before the fold, so reset both before EVERY test -- neither
// block can then leak its counters, diagnostics sink or sockets into the other.
beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
});

// =============================================================================================
// The hub relay's relay diagnostics, unit half.
//
// Every relayed `keyframe-req` increments EXACTLY ONE of
// forwarded / queuedNotReady / swallowedFirstView / noLink, and `lastBySession` holds the outcome
// plus `haveSeq`, insertion-ordered and capped at 64.
// A box content frame delivered to a hub browser socket records arrival -> hand-off and the
// socket's `bufferedAmount`; a slow hand-off (>= 250 ms or >= 256 KiB queued) lands in `lastSlow`
// (capped at 16).
//
// Hermetic by construction (the same harness shape as tests/remote-machine-link-submit-route.test.js):
// an injected WebSocket, an injected timer harness (NO real sleep) and an injected mirror lookup, so
// this file never loads db.js / server.js and never opens a socket. The clock is injected, so there
// is NO wall-clock timing assert anywhere here.

// ---------------------------------------------------------------------------------------------
// Helpers the relay diagnostics block adds (the relay harness above is shared)
// ---------------------------------------------------------------------------------------------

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

function counters() {
  const d = link.relayDiagnostics();
  return d.keyframeReq;
}

// ---------------------------------------------------------------------------------------------
// One counter per relayed keyframe-req; lastBySession holds outcome + haveSeq
// ---------------------------------------------------------------------------------------------

test('a keyframe-req for a session nobody views, link READY, is the first-view swallow (swallowedFirstView only)', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  h.mirrors.set('s0', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  // Open A's viewer link and make it READY without registering a viewer for s1: `view s0` dials,
  // `hello` completes the handshake. s1 therefore has NO viewer yet when its keyframe-req arrives.
  assert.equal(link.interceptRelay(a.ctx, { type: 'view', ids: ['s0'] }, h.deps), true);
  FakeBoxSocket.last().hello();

  assert.equal(link.interceptRelay(a.ctx, { type: 'keyframe-req', id: 's1', haveSeq: 12, reason: 'desync' }, h.deps), true);
  assert.deepEqual(
    { ...counters(), lastBySession: undefined },
    { forwarded: 0, queuedNotReady: 0, swallowedFirstView: 1, noLink: 0, lastBySession: undefined },
    'exactly one counter moved — swallowedFirstView, the "first view" continue',
  );
  const entry = new Map(counters().lastBySession.map((e) => [e.sessionId, e])).get('s1');
  assert.equal(entry.outcome, 'swallowedFirstView');
  assert.equal(entry.haveSeq, 12);
  assert.equal(entry.reason, 'desync');
  assert.equal(typeof entry.at, 'number', 'stamped from the injected clock');
  link._resetForTests();
});

test('a SECOND keyframe-req for the same session, link READY, forwards upstream (forwarded only)', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  h.mirrors.set('s0', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  link.interceptRelay(a.ctx, { type: 'view', ids: ['s0'] }, h.deps);
  const socket = FakeBoxSocket.last();
  socket.hello();

  link.interceptRelay(a.ctx, { type: 'keyframe-req', id: 's1', haveSeq: 3 }, h.deps); // first view -> swallow
  link.interceptRelay(a.ctx, { type: 'keyframe-req', id: 's1', haveSeq: 3 }, h.deps); // second view -> forward
  const c = counters();
  assert.equal(c.swallowedFirstView, 1);
  assert.equal(c.forwarded, 1, 'the repeat request crosses to the box');
  assert.equal(c.queuedNotReady, 0);
  assert.equal(c.noLink, 0);
  assert.ok(socket.sent.filter((f) => f.type === 'keyframe-req' && f.id === 's1').length >= 1,
    'the relayed request reached the box socket');
  link._resetForTests();
});

test('a keyframe-req while the link is NOT ready is queued (queuedNotReady only)', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const b = fakeCtx('b');
  // `view s1` dials the link and registers the viewer; the box never says hello, so the link is not
  // ready. The keyframe-req is therefore not a "first view" (the viewer already exists) — it queues.
  link.interceptRelay(b.ctx, { type: 'view', ids: ['s1'] }, h.deps);
  const l = link.linkFor(BOX, b.ctx);
  assert.equal(l.ready, false, 'the link is still dialing');
  assert.equal(link.interceptRelay(b.ctx, { type: 'keyframe-req', id: 's1', haveSeq: 9 }, h.deps), true);
  assert.deepEqual(
    { ...counters(), lastBySession: undefined },
    { forwarded: 0, queuedNotReady: 1, swallowedFirstView: 0, noLink: 0, lastBySession: undefined },
    'exactly one counter moved — queuedNotReady',
  );
  assert.equal(l.pendingSends.length, 1, 'the frame is queued for the hello flush');
  const entry = new Map(counters().lastBySession.map((e) => [e.sessionId, e])).get('s1');
  assert.equal(entry.outcome, 'queuedNotReady');
  assert.equal(entry.haveSeq, 9);
  link._resetForTests();
});

test('a keyframe-req for a mirror whose machine has no row resolves no link (noLink only)', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  h.mirrors.set('s-down', { machineInstanceId: BOX_DOWN, machineName: 'Down Box' });
  const c = fakeCtx('c');
  // No link resolves, so the frame is handled=false (it falls through to the local handler).
  assert.equal(link.interceptRelay(c.ctx, { type: 'keyframe-req', id: 's-down', haveSeq: 0, reason: 'x' }, h.deps), false);
  assert.deepEqual(
    { ...counters(), lastBySession: undefined },
    { forwarded: 0, queuedNotReady: 0, swallowedFirstView: 0, noLink: 1, lastBySession: undefined },
    'exactly one counter moved — noLink',
  );
  assert.equal(counters().lastBySession[0].outcome, 'noLink');
  link._resetForTests();
});

test('lastBySession is insertion-ordered and capped at 64 — 70 sessions leave the newest 64', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  const c = fakeCtx('c');
  for (let i = 0; i < 70; i += 1) {
    h.mirrors.set(`s${i}`, { machineInstanceId: BOX_DOWN, machineName: 'Down Box' }); // no machine row -> noLink
    link.interceptRelay(c.ctx, { type: 'keyframe-req', id: `s${i}`, haveSeq: i }, h.deps);
  }
  const c2 = counters();
  assert.equal(c2.noLink, 70, 'every request was counted');
  assert.equal(c2.lastBySession.length, 64, 'capped at 64');
  assert.equal(c2.lastBySession[0].sessionId, 's6', 'the oldest six entries were evicted first');
  assert.equal(c2.lastBySession[63].sessionId, 's69', 'the newest entry is present');
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Arrival -> hand-off and bufferedAmount on the box -> browser leg
// ---------------------------------------------------------------------------------------------

test('a box frame handed off 300 ms after arrival on a socket with bufferedAmount 300000 lands in lastSlow with those values', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  // Injected clock: the hub content path reads now() once to stamp arrival and once at hand-off, so
  // the pair encodes a 300 ms hub leg with no wall clock.
  let t = 1000;
  const now = () => { const value = t; t += 300; return value; };
  const h = makeDeps({ now });
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  a.ws.bufferedAmount = 300000;
  link.interceptRelay(a.ctx, { type: 'view', ids: ['s1'] }, h.deps);
  FakeBoxSocket.last().hello();

  FakeBoxSocket.last().frame({ type: 'frame', id: 's1', seq: 7, cols: 80, rows: 24 });

  const d = link.relayDiagnostics();
  assert.equal(d.frames.count, 1, 'the hand-off was counted');
  assert.equal(d.frames.maxArriveToSendMs, 300, 'arrival -> hand-off is 300 ms (injected clock only)');
  assert.equal(d.frames.lastSlow.length, 1);
  assert.equal(d.frames.lastSlow[0].sessionId, 's1');
  assert.equal(d.frames.lastSlow[0].seq, 7);
  assert.equal(d.frames.lastSlow[0].arriveToSendMs, 300);
  assert.equal(d.frames.lastSlow[0].bufferedAmount, 300000);
  assert.ok(d.frames.lastSlow[0].bytes > 0, 'the framed byte count is recorded');
  assert.equal(typeof d.frames.lastSlow[0].at, 'number', 'stamped from the injected clock');
  link._resetForTests();
});

test('lastSlow is capped at 16 — 20 slow frames leave the newest 16', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  let t = 5000;
  const now = () => { const value = t; t += 300; return value; };
  const h = makeDeps({ now });
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  a.ws.bufferedAmount = 0; // the delay ALONE makes these slow (arriveToSendMs >= 250)
  link.interceptRelay(a.ctx, { type: 'view', ids: ['s1'] }, h.deps);
  const socket = FakeBoxSocket.last();
  socket.hello();
  for (let seq = 0; seq < 20; seq += 1) socket.frame({ type: 'frame', id: 's1', seq });

  const d = link.relayDiagnostics();
  assert.equal(d.frames.count, 20, 'every hand-off was counted');
  assert.equal(d.frames.lastSlow.length, 16, 'capped at 16');
  assert.equal(d.frames.lastSlow[0].seq, 4, 'the oldest four were dropped');
  assert.equal(d.frames.lastSlow[15].seq, 19, 'the newest entry is present');
  link._resetForTests();
});

test('a fast hand-off on an empty socket is counted but NOT slow-recorded', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const now = () => 4242; // no passage of time
  const h = makeDeps({ now });
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  a.ws.bufferedAmount = 0;
  link.interceptRelay(a.ctx, { type: 'view', ids: ['s1'] }, h.deps);
  FakeBoxSocket.last().hello();
  FakeBoxSocket.last().frame({ type: 'frame', id: 's1', seq: 1 });

  const d = link.relayDiagnostics();
  assert.equal(d.frames.count, 1);
  assert.equal(d.frames.maxArriveToSendMs, 0);
  assert.deepEqual(d.frames.lastSlow, [], 'neither threshold was crossed');
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// A relayed lifecycle frame for a box the hub cannot dial is answered by the HUB with a
// typed `machine_unreachable` refusal. Before the fix the null viewer link meant `handled = false`,
// so the frame reached the hub's OWN `handleWake`, whose `session_not_found` is a lie: the session
// exists, the box is merely undialable.
// ---------------------------------------------------------------------------------------------

const WAKE_REFUSAL = Object.freeze({
  type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, code: 'machine_unreachable',
  machineName: 'Box Alpha', error: 'Box Alpha is unreachable — Resume will work when it is back',
});

test('an unreachable box answers a relayed wake with exactly ONE typed refusal, so the hub never reaches its own session_not_found', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = unreachableHarness(clockHarness());
  const viewer = fakeCtx('tab-unreachable');
  try {
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'wake', id: 's1' }, h.deps), true,
      'the relay handles the frame itself — `true` is what suppresses the local handleWake');
    assert.deepEqual(viewer.frames, [WAKE_REFUSAL],
      'exactly one frame: ok:false, code:machine_unreachable, naming the machine and promising Resume works when it is back');
    assert.equal(FakeBoxSocket.instances.length, 0, 'and no upstream socket was dialed for an unreachable box');
  } finally {
    link._resetForTests();
  }
});

test('a relayed `park` gets the identical typed refusal, with `action` echoing the frame', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = unreachableHarness(clockHarness());
  const viewer = fakeCtx('tab-unreachable-park');
  try {
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'park', id: 's1' }, h.deps), true);
    assert.deepEqual(viewer.frames, [{ ...WAKE_REFUSAL, action: 'park' }], 'the same refusal with action:park');
  } finally {
    link._resetForTests();
  }
});

test('a submit-prompt with no link is answered here with relay_no_link, never handed to the hub-local handler', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = unreachableHarness(clockHarness());
  const viewer = fakeCtx('tab-unreachable-submit');
  try {
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'submit-prompt', id: 's1' }, h.deps), true,
      'the hub has no session for a mirror id');
    assert.deepEqual(viewer.frames.map((f) => [f.type, f.reason, f.recoveryAction]),
      [['submit-prompt-status', 'relay_no_link', 'retry']], 'exactly one typed relay status was sent to the socket');
  } finally {
    link._resetForTests();
  }
});

test('a LOCAL (non-mirror) wake takes the byte-identical existing path — `false`, nothing sent, no upstream dial', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = unreachableHarness(clockHarness());
  const viewer = fakeCtx('tab-local');
  try {
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'wake', id: 'local-session-1' }, h.deps), false,
      'a local session is untouched by the unreachable-box refusal');
    assert.deepEqual(viewer.frames, [], 'no refusal frame for a local session');
    assert.equal(FakeBoxSocket.instances.length, 0);
  } finally {
    link._resetForTests();
  }
});

test('the machine name falls back from the mirror to the registry row, then to the neutral word, never the instance id', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = unreachableHarness(clockHarness());
  const viewer = fakeCtx('tab-unreachable-name');
  try {
    // (1) a mirror with no recorded `machineName`: the registry row's displayName is the name read.
    h.deps.mirrorFor = (id) => (id === 's1' ? { machineInstanceId: BOX } : null);
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'wake', id: 's1' }, h.deps), true);
    assert.equal(viewer.frames[0].machineName, 'Box Alpha');
    assert.equal(viewer.frames[0].error, 'Box Alpha is unreachable — Resume will work when it is back');

    // (2) no registry row at all: a reference to an id with no name is the neutral word ("another
    // machine"), never the id. The sentence still reads.
    h.deps.machineRow = () => null;
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'wake', id: 's1' }, h.deps), true);
    assert.equal(viewer.frames[1].machineName, 'another machine');
    assert.equal(viewer.frames[1].error, 'another machine is unreachable — Resume will work when it is back');
    assert.equal(looksLikeMachineId(viewer.frames[1].machineName), false,
      'the sentence never speaks an id: the neutral word is not id-shaped');
  } finally {
    link._resetForTests();
  }
});

// =============================================================================================
// The composer's relay LINK-STATE, at the relay's two wiring exits.
//
// lib/relay-link-state.js owns the state machine; its unit expectations are folded into THIS file
// (the bottom block) rather than a separate test file, so it adds nothing to the test-file count. What is
// pinned HERE, at the top of the block, is the WIRING: which of the relay's exits
// produce which frame, driven through the real input ledger and the real rollup, so the frame the
// page renders is the frame the relay actually pushes.
//
// Why the dropped-socket push is on THIS exit: the 4 s delivery probe is the silent-detector, but it
// is cleared one line above this push (the probe died with its socket), so a KILLED box instance —
// measured live at ~0.55 s from stop to the viewer socket's close — never reaches the probe deadline.
// `_onSocketGone` is therefore the exit that must push, or the composer stays blank for exactly the
// incident this change exists to stop.
// =============================================================================================

// The three WIRING tests that pinned the older seven-field frame here (dropped-socket silent,
// cumulative refusal count, box-refusal count) moved to tests/relay-held-keys-render.test.js with
// the held-keys frame shape — that frame changed by owner ruling, so the pinned literals moved
// with it. The state machine itself is still exercised below.

// =============================================================================================
// Link-state unit half — lib/relay-link-state.js (the pure state machine) and
// public/js/terminal/relay-link-state.js (the page banner).
//
// Both modules are pure and dependency-injected, so this block needs no db.js / server.js / socket
// and no real timer: the hub half is driven with an injected clock, an injected per-viewer sender and
// an injected flush scheduler (`d.scheduleFlush`); the client half with an injected fake document, an
// injected clock and an injected interval.
//
// The no-typed-characters anti-goal is asserted, not assumed: the pushed frame's COUNT fields cannot
// carry a character (the held-keys `held`/`refused` text fields, and the exact frame shape on both flag settings, are pinned
// in tests/relay-held-keys-render.test.js); the banner writes textContent only (its source contains no
// `innerHTML`), and neither module has any path to a terminal. No typed character is ever drawn.
// =============================================================================================

const ENV_FLAGS_SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'env-flags.js'), 'utf8');
const BANNER_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'relay-link-state.js'), 'utf8');

/** A mutable injected clock (the module's ONE clock is `d.now`). */
function unitClock(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, set: (t) => { state.t = t; }, advance: (ms) => { state.t += ms; } };
}

/** A viewer ctx (the relay's per-socket handle; here just an identity with a captured frame list). */
function unitViewer(id) { return { id, frames: [] }; }

/** A deps object whose `sendFrame` records `{ctx, frame}`, can throw for one ctx, and drains flushes. */
function unitSender(clk, throwFor) {
  const sent = [];
  const flush = flushQueue();
  return {
    sent,
    flush,
    d: {
      now: clk.now,
      scheduleFlush: flush.schedule,
      sendFrame: (c, frame) => {
        if (throwFor && c === throwFor) throw new Error('viewer socket down');
        sent.push({ ctx: c, frame });
      },
    },
  };
}

/** A viewer link keyed per (machine, hub socket): `viewers` is sessionId -> Set<ctx>. */
function unitLink({ held = 0, viewers = [] } = {}) {
  const map = new Map();
  for (const [sessionId, ctxs] of viewers) map.set(sessionId, new Set(ctxs));
  return { machineInstanceId: 'box-instance-link', viewers: map, inputLedger: { stats: () => ({ held }) } };
}

/**
 * A minimal DOM double with what the link-state strip touches: `parentNode`-aware appendChild/removeChild,
 * setAttribute/getAttribute/removeAttribute, addEventListener + click, `disabled`, `focus`, `querySelector`
 * and `getElementById` (the controller's DEFAULT `findPane`).
 */
function makeEl(tag, doc) {
  return {
    tagName: String(tag || '').toUpperCase(), ownerDocument: doc, parentNode: null,
    children: [], style: {}, attributes: {}, listeners: {}, focusCount: 0,
    id: '', className: '', type: '', textContent: '', disabled: false,
    setAttribute(k, v) { this.attributes[k] = v; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
    removeAttribute(k) { delete this.attributes[k]; },
    appendChild(c) { if (c.parentNode && typeof c.parentNode.removeChild === 'function') c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    click() { if (typeof this.listeners.click === 'function') this.listeners.click({ target: this }); },
    focus() { this.focusCount += 1; if (doc) doc.activeElement = this; },
    querySelector(sel) {
      const wanted = String(sel).replace(/^\./, '');
      const walk = (node) => {
        for (const child of node.children) {
          if (String(sel).startsWith('.') && String(child.className || '').split(/\s+/).includes(wanted)) return child;
          if (wanted === child.tagName.toLowerCase()) return child;
          const hit = walk(child);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    },
  };
}

function fakeDocument() {
  const created = [];
  const panes = new Map();
  const doc = {
    body: null, activeElement: null, _created: created,
    createElement(tag) { const el = makeEl(tag, doc); created.push(el); return el; },
    getElementById(id) { if (panes.has(id)) return panes.get(id); return created.find((e) => e.id === id) || null; },
    /** The page's session pane (`#term-<id>`) the strip must mount into and never leave for `body`. */
    addPane(sessionId) {
      const pane = makeEl('div', doc);
      pane.id = `term-${sessionId}`;
      pane.className = 'term-container';
      const ta = makeEl('textarea', doc);
      ta.className = 'xterm-helper-textarea';
      pane.appendChild(ta);
      panes.set(pane.id, pane);
      created.push(pane);
      return pane;
    },
    byId(id) { return created.find((e) => e.id === id) || null; },
  };
  doc.body = makeEl('div', doc);
  doc.body.id = 'body';
  return doc;
}

/** A fake `window._ctmState` with one focused session `S1` on `machine`. */
function ctmState(machine) {
  const sessions = new Map();
  sessions.set('S1', { meta: { machine, machineName: 'Box Alpha' } });
  return { activeTab: 'S1', sessions };
}

/**
 * Build a controller whose timer is captured — its 1 s tick, and the 4 s transient read off the injected
 * clock as a DEADLINE (the controller owns no `setTimeout`) — and whose discard frames are recorded.
 */
function bannerController(fakeWindow, doc, clk, presentMachine) {
  const timers = { tick: null, ticks: 0 };
  const sent = [];
  const c = banner.createBannerController({
    root: fakeWindow,
    document: doc,
    now: clk.now,
    setInterval: (fn) => { timers.tick = fn; return 1; },
    clearInterval: () => { timers.tick = null; },
    presentMachine,
    relayHeldKeys: renderer,
    send: (frame) => sent.push(frame),
  });
  /** One of the controller's own 1 s ticks (its ONLY timer surface). */
  function tick() { if (typeof c.render === 'function') c.render(); timers.ticks += 1; }
  return { c, timers, sent, tick };
}

test('silent push rate-limited to <= 1 frame/s (SILENT_UPDATE_MIN_MS=1000)', () => {
  const clk = unitClock(1000);
  const link = unitLink({ held: 1, viewers: [['s1', [unitViewer('tab-1')]]] });
  const { sent, d } = unitSender(clk);

  hub.noteState(link, { state: 'silent', silentForMs: 4000 }, d);
  assert.equal(sent.length, 1, 'the state CHANGE emits immediately');
  assert.equal(hub.SILENT_UPDATE_MIN_MS, 1000);

  clk.advance(500);
  hub.noteState(link, { state: 'silent', silentForMs: 4500 }, d);
  assert.equal(sent.length, 1, 'inside the window a still-silent link emits nothing (the page ticks locally)');

  clk.advance(500); // now 2000, exactly one window after the first emit
  hub.noteState(link, { state: 'silent', silentForMs: 5000 }, d);
  assert.equal(sent.length, 2, 'the next window re-opens the push');
  assert.equal(sent[1].frame.silentForMs, 5000);
});

test('the held count clears only on confirmation', () => {
  const clk = unitClock(1000);
  let held = 5;
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]] });
  link.inputLedger = { stats: () => ({ held }) };
  const { sent, d } = unitSender(clk);

  hub.noteState(link, { state: 'silent', silentForMs: 4000 }, d);
  assert.equal(sent[0].frame.heldKeys, 5, 'five unconfirmed keys are reported as held');
  clk.advance(1000);
  hub.noteState(link, { state: 'silent', silentForMs: 5000 }, d);
  assert.equal(sent[1].frame.heldKeys, 5, 'a second silent reading does not clear them');

  // The pong confirms the entries: the ledger drops to 0, and the next 'open' reports 0 held.
  held = 0;
  hub.noteState(link, { state: 'open' }, d);
  assert.equal(sent[2].frame.state, 'open');
  assert.equal(sent[2].frame.heldKeys, 0, 'held clears ONLY on the confirming open');
  assert.equal(sent[2].frame.silentForMs, 0);
});

test('coalescing: 100 refusals delivered one per turn inside the 250 ms window are ONE frame carrying refusedKeys 100', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); // the module's own timer — never a real wait
  const clk = unitClock(1000);
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]] });
  const sent = [];
  // No `scheduleFlush`: the module's production scheduler (an unref'd 250 ms timer) is exercised here.
  const d = { now: clk.now, sendFrame: (c, frame) => sent.push({ ctx: c, frame }) };
  assert.equal(hub.REFUSAL_COALESCE_MS, 250, 'the window is 250 ms');

  // The box refuses one key per socket message (lib/remote-machine-link.js:856), so the burst arrives
  // over MANY event-loop turns — the case a per-turn coalescer could not collapse.
  for (let i = 0; i < 100; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve); }); // one real turn per key
    hub.noteRefusal(link, 1, 'rate_limited', d);
    t.mock.timers.tick(1); // 100 turns = 100 ms, still INSIDE the window
  }
  assert.equal(sent.length, 0, '100 turns inside the window put nothing on the wire');

  t.mock.timers.tick(hub.REFUSAL_COALESCE_MS); // cross the window edge
  assert.equal(sent.length, 1, 'the window closes with ONE frame for the whole burst, not 100');
  assert.equal(sent[0].frame.refusedKeys, 100, 'carrying the FINAL cumulative count — the burst\'s last key included');
  assert.equal(sent[0].frame.refusedReason, 'rate_limited');
  assert.equal(hub.stateOf(link).refusalTimer, null, 'the window left no armed handle behind');
});

test('coalescing: a second burst after the window opens a new one and emits the cumulative 200', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clk = unitClock(1000);
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]] });
  const sent = [];
  const d = { now: clk.now, sendFrame: (c, frame) => sent.push({ ctx: c, frame }) };

  for (let i = 0; i < 100; i += 1) hub.noteRefusal(link, 1, 'rate_limited', d);
  t.mock.timers.tick(hub.REFUSAL_COALESCE_MS);
  assert.equal(sent.length, 1, 'the first window emitted its frame');

  // A second burst, wider than one window apart, is news again — and its frame is still cumulative.
  for (let i = 0; i < 100; i += 1) hub.noteRefusal(link, 1, 'rate_limited', d);
  t.mock.timers.tick(hub.REFUSAL_COALESCE_MS);
  assert.equal(sent.length, 2, 'the second window emits exactly one more frame');
  assert.equal(sent[1].frame.refusedKeys, 200, 'carrying the CUMULATIVE 200, never just the second burst');
  assert.equal(hub.stateOf(link).refusalTimer, null);
});

test('coalescing: teardown with an armed window emits the close frame only — no later frame, no armed handle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clk = unitClock(1000);
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]] });
  const sent = [];
  const d = { now: clk.now, sendFrame: (c, frame) => sent.push({ ctx: c, frame }) };

  hub.noteRefusal(link, 7, 'relay_link_lost', d); // arms the window
  assert.equal(typeof hub.stateOf(link).refusalTimer, 'function', 'the window is armed');
  assert.equal(sent.length, 0);

  hub.noteState(link, { state: 'closed', refusedReason: 'relay_link_lost' }, d); // the teardown
  assert.equal(sent.length, 1, 'the close frame is the frame — it carries the count the window owed');
  assert.equal(sent[0].frame.state, 'closed');
  assert.equal(sent[0].frame.refusedKeys, 7, 'the refused count survives the teardown');
  assert.equal(hub.stateOf(link).refusalTimer, null, 'the link closed: the window was cancelled, no leaked handle');

  t.mock.timers.tick(5_000); // well past every window; a leaked timer would fire here
  assert.equal(sent.length, 1, 'nothing else was emitted after the close');
});

test('a later open does not clear the refusal count', () => {
  const clk = unitClock(1000);
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]] });
  const { sent, flush, d } = unitSender(clk);

  hub.noteState(link, { state: 'silent', silentForMs: 4000 }, d); // the link goes silent (one emit)
  hub.noteRefusal(link, 4, 'relay_link_lost', d);                 // four keys are refused (deferred)
  hub.noteState(link, { state: 'open' }, d);                      // the link reopens — a distinct emit
  const frame = sent.at(-1).frame;
  assert.equal(frame.state, 'open');
  assert.equal(frame.refusedKeys, 4, 'an open frame keeps the refusal count — only the page\'s dismiss clears it');
  assert.equal(frame.refusedReason, 'relay_link_lost', 'and the reason rides along');

  flush.drain();
  assert.equal(sent.length, 2, 'the pending refusal flush adds nothing: the open frame already carried the count');
});

test('an unknown state is not news; counts clamped; no viewers -> no frame', () => {
  const clk = unitClock(1000);
  const link = unitLink({ held: 1, viewers: [['s1', [unitViewer('tab-1')]]] });
  const { sent, d } = unitSender(clk);

  const st = hub.noteState(link, { state: 'nonsense' }, d);
  assert.equal(st.state, 'open', 'the state is unchanged');
  assert.equal(sent.length, 0, 'a caller typo never moves the page');

  const frame = hub.frameOf(link, { state: 'open', silentForMs: -5, heldKeys: -2, refusedKeys: 3.9, refusedReason: 'x'.repeat(100) });
  assert.equal(frame.silentForMs, 0);
  assert.equal(frame.heldKeys, 0);
  assert.equal(frame.refusedKeys, 3);
  assert.equal(frame.refusedReason.length, 40, 'the reason is bounded');

  const lonely = unitLink({ viewers: [] });
  hub.noteState(lonely, { state: 'silent', silentForMs: 4000 }, d);
  assert.equal(sent.length, 0, 'nothing to send to -> no frame at all');
});

test('one viewer socket throwing does not stop the others', () => {
  const clk = unitClock(1000);
  const bad = unitViewer('tab-bad');
  const good = unitViewer('tab-good');
  const link = unitLink({ held: 1, viewers: [['s1', [bad, good]]] });
  const { sent, d } = unitSender(clk, bad);

  assert.doesNotThrow(() => hub.noteState(link, { state: 'silent', silentForMs: 4000 }, d));
  assert.deepEqual(sent.map((s) => s.ctx.id), ['tab-good'], 'the healthy viewer still got its frame');
});

test('CTM_RELAY_LINK_STATE=0 stops the push and schedules nothing; default ON in source', () => {
  const clk = unitClock(1000);
  const link = unitLink({ held: 1, viewers: [['s1', [unitViewer('tab-1')]]] });
  const { sent, flush, d } = unitSender(clk);

  const prev = process.env.CTM_RELAY_LINK_STATE;
  try {
    process.env.CTM_RELAY_LINK_STATE = '0';
    hub.noteState(link, { state: 'silent', silentForMs: 4000 }, d);
    hub.noteRefusal(link, 2, 'relay_link_lost', d);
    assert.equal(sent.length, 0, 'the flag stops the push entirely');
    assert.equal(flush.size(), 0, 'and nothing is even scheduled');
  } finally {
    if (prev === undefined) delete process.env.CTM_RELAY_LINK_STATE; else process.env.CTM_RELAY_LINK_STATE = prev;
  }

  assert.match(ENV_FLAGS_SRC, /flags\.relayLinkStateEnabled = \(\) => flags\.boolFlag\('CTM_RELAY_LINK_STATE', true\)/,
    'the flag is registered in lib/env-flags.js with default true (never a raw process.env read)');
  assert.match(ENV_FLAGS_SRC, /flags\.registerFlag\('CTM_RELAY_LINK_STATE'/);
});

test('L1/L2 view: state, tone, count and action, with the seconds ticking locally', () => {
  const clk = unitClock(1000);
  const entry = banner.normalizeFrame(
    { type: 'relay-link-state', machine: 'box-instance-link', state: 'silent', silentForMs: 4200, heldKeys: 3 }, clk.now());

  assert.equal(banner.silentSeconds(entry, 1000), 4, 'the hub reading alone is 4 s');
  const view = banner.bannerFor(entry, 1000, 'Box Alpha');
  assert.equal(view.state, 'waiting', 'L2: 3 keys are held for the viewed session');
  assert.equal(view.tone, 'warn', 'waiting is yellow');
  assert.equal(view.count, 3);
  assert.equal(view.action, 'discard', 'the waiting state offers a real Discard');
  assert.equal(view.expiresInSec, null, 'a hub that never said how long is left gets no countdown');
  assert.equal(view.machine, 'Box Alpha', 'the label the machine chip shows, never the raw id');
  assert.equal(renderer.stripText({ ...view, seconds: view.seconds }),
    'Box Alpha not responding · 4s · 3 keys waiting — sent in order when it reconnects', 'L2 sentence');

  clk.set(3200); // 2.2 s later, no new frame
  assert.equal(banner.silentSeconds(entry, 3200), 6, 'the seconds count on locally');
  assert.equal(renderer.stripText({ ...banner.bannerFor(entry, 3200, 'Box Alpha'), seconds: 6 }),
    'Box Alpha not responding · 6s · 3 keys waiting — sent in order when it reconnects');

  // L1: the same state with nothing held for the session — no count, no Discard.
  const l1 = banner.bannerFor({ ...entry, heldKeys: 0 }, 1000, 'Box Alpha');
  assert.equal(renderer.stripText({ ...l1, seconds: l1.seconds }), 'Box Alpha not responding — reconnecting · 4s', 'L1 sentence');

  // L1 (closed): the SAME count-free line, led by the link's own state — a closed link is not
  // merely "not responding" (this is the line an L3 leaves behind once it is dismissed).
  const l1closed = banner.bannerFor({ ...entry, state: 'closed', heldKeys: 0 }, 1000, 'Box Alpha');
  assert.equal(l1closed.linkState, 'closed', 'the view carries the frame\'s own link state');
  assert.equal(renderer.stripText({ ...l1closed, seconds: l1closed.seconds }),
    'Link to Box Alpha closed — reconnecting · 4s', 'L1 (closed) sentence');
});

test('L3/L4 — a refusal is news until dismissed (a later open keeps it; an unknown reason is L4)', () => {
  const now = 1000;
  const refuse = { machine: 'box-instance-link', state: 'closed', silentForMs: 0, heldKeys: 0, refusedKeys: 4, refusedReason: 'relay_link_lost', receivedAt: now };
  const closed = banner.bannerFor(refuse, now, 'Box Alpha');
  assert.equal(closed.state, 'closed', '`relay_link_lost` reads as "Link to … closed"');
  assert.equal(closed.tone, 'error', 'not sent is red');
  assert.equal(closed.count, 4);
  assert.equal(closed.action, 'dismiss');

  const reopened = { ...refuse, state: 'open' };
  assert.equal(banner.bannerFor(reopened, now, 'Box Alpha').count, 4,
    'a later open does not clear an undismissed refusal');

  // Dismissing is not "hide everything" — the link is still closed, so the transport line remains
  // (L1's own condition is "`closed`-before-refusal, nothing held for this session"); an OPEN link, where
  // the transport is fine again, has nothing to say at all.
  const afterDismiss = banner.bannerFor(refuse, now, 'Box Alpha', 4);
  assert.equal(afterDismiss.state, 'waiting', 'a dismissed refusal leaves the transport line');
  assert.equal(renderer.stripText(afterDismiss), 'Link to Box Alpha closed — reconnecting · 0s', 'L1 (closed) sentence');
  assert.equal(banner.bannerFor(reopened, now, 'Box Alpha', 4), null, 'and an open link then has nothing to say');

  const superseded = { ...refuse, state: 'open', refusedReason: 'relay_superseded' };
  assert.equal(banner.bannerFor(superseded, now, 'Box Alpha').state, 'refused', 'any other reason is L4');
});

test('junk frames are never news; machine label from the session rows else the neutral word', () => {
  assert.equal(banner.normalizeFrame(null, 0), null);
  assert.equal(banner.normalizeFrame({}, 0), null, 'no machine -> no entry');
  assert.equal(banner.normalizeFrame({ machine: '   ' }, 0), null);

  const sessions = new Map([['S1', { meta: { machine: 'box-instance-link', machineName: 'Box Alpha' } }]]);
  assert.equal(banner.labelFor('box-instance-link', sessions), 'Box Alpha', 'the session row\'s label is used');
  assert.equal(banner.labelFor('box-instance-link', sessions, () => ({ name: 'Chip Name' })), 'Chip Name',
    'the machine-chip view wins when present');
  assert.equal(banner.labelFor('box-instance-nope', sessions), 'another machine', 'unknown machine -> the neutral word, never the id');
  assert.equal(banner.labelFor('', sessions), '');
});

test('controller: textContent-only strip in the focused pane, local tick, Discard then Dismiss', () => {
  const clk = unitClock(1000);
  const w = { _ctmState: ctmState('box-instance-link') };
  const doc = fakeDocument();
  const pane = doc.addPane('S1');
  const { c, timers, sent } = bannerController(w, doc, clk, () => ({ name: 'Box Alpha' }));

  assert.equal(c.handleMessage({ type: 'relay-link-state', machine: 'box-instance-link', state: 'silent', silentForMs: 4200, heldKeys: 3 }), true);
  const el = doc.byId(banner.BANNER_ID);
  assert.ok(el, 'the strip is its own node');
  assert.equal(el.parentNode, pane, 'mounted in the focused session\'s own pane');
  assert.equal(doc.body.children.includes(el), false, 'never a child of document.body');
  assert.equal(el.className, 'relay-link-strip');
  assert.equal(el.attributes.role, 'status');
  assert.equal(el.attributes['aria-live'], 'polite');
  assert.equal(el.attributes['data-tone'], 'warn');
  assert.equal(el.children[0].textContent, 'Box Alpha not responding · 4s · 3 keys waiting — sent in order when it reconnects');
  assert.equal(el.children[0].innerHTML, undefined, 'only textContent is ever written');
  assert.equal(el.style.display, '');
  assert.equal(el.children[1].textContent, 'Discard', 'the waiting state offers a real Discard');
  assert.equal(el.children[1].style.display, '');

  clk.set(3200);
  timers.tick();
  assert.equal(el.children[0].textContent, 'Box Alpha not responding · 6s · 3 keys waiting — sent in order when it reconnects',
    'the local tick advances the seconds');

  // Discard asks the hub, ONCE, and L6 shows only when the hub's own frame confirms it.
  el.children[1].listeners.click();
  assert.deepEqual(sent, [{ type: 'relay-held-discard', id: 'S1' }], 'the page asks the hub to drop the entries');
  assert.equal(el.children[1].textContent, 'Discarding…');
  el.children[1].listeners.click();
  assert.equal(sent.length, 1, 'the discard frame is sent once');

  c.handleMessage({ type: 'relay-link-state', machine: 'box-instance-link', state: 'open', discardedKeys: 3 });
  assert.equal(el.children[0].textContent, 'Discarded 3 waiting keys — nothing will be sent', 'L6 on the hub\'s confirmation');
  assert.equal(el.attributes['data-tone'], 'muted');

  // A refusal then shows the Dismiss control (L3) …
  c.handleMessage({ type: 'relay-link-state', machine: 'box-instance-link', state: 'closed', refusedKeys: 4, refusedReason: 'relay_link_lost' });
  assert.equal(el.children[0].textContent, 'Link to Box Alpha closed · 4 keys not sent — retype after it reconnects');
  assert.equal(el.attributes['data-tone'], 'error');
  assert.equal(el.children[1].textContent, 'Dismiss');
  assert.equal(el.children[1].style.display, '');

  el.children[1].listeners.click(); // the dismiss control
  assert.equal(el.children[0].textContent, 'Link to Box Alpha closed — reconnecting · 0s',
    'L1: dismissing the refusal leaves the transport line for the still-closed link — and it says CLOSED');
  assert.equal(el.attributes['data-tone'], 'warn');
  assert.equal(el.children[1].style.display, 'none', 'the transport line carries no action');

  // No innerHTML anywhere in the module, and the label is the ONE textContent write.
  assert.doesNotMatch(BANNER_SRC, /innerHTML/, 'the strip never writes markup');
  assert.match(BANNER_SRC, /label\.textContent = view\.text \|\| ''/, 'the one DOM write is textContent');
});

test('a replacement link (count went backwards) resets a stale dismissal', () => {
  const clk = unitClock(1000);
  const w = { _ctmState: ctmState('box-instance-link') };
  const doc = fakeDocument();
  doc.addPane('S1');
  const { c } = bannerController(w, doc, clk, () => ({ name: 'Box Alpha' }));

  c.handleMessage({ type: 'relay-link-state', machine: 'box-instance-link', state: 'closed', refusedKeys: 4, refusedReason: 'relay_link_lost' });
  assert.equal(c.dismissCurrent(), true);
  assert.equal(c._dismissedAt.get('box-instance-link'), 4, 'the dismissal records the count it hid');

  c.handleMessage({ type: 'relay-link-state', machine: 'box-instance-link', state: 'silent', silentForMs: 1000, refusedKeys: 0 });
  assert.equal(c._dismissedAt.has('box-instance-link'), false,
    'a count that went backwards is a replacement link: the old dismissal no longer applies');

  c.handleMessage({ type: 'relay-link-state', machine: 'box-instance-link', state: 'closed', refusedKeys: 2, refusedReason: 'relay_link_lost' });
  const el = doc.byId(banner.BANNER_ID);
  assert.equal(el.children[0].textContent, 'Link to Box Alpha closed · 2 keys not sent — retype after it reconnects',
    'the new link\'s refusal is shown, not hidden');
});

// =============================================================================================
// The HUB side of held keys, folded into this file. Hermetic: the harness
// above is reused and BOTH clocks are injected (`d.now` wall, `d.monoNow` monotonic).
// =============================================================================================

/** The hub MONOTONIC source (`d.monoNow`), driven apart from the wall clock to prove `ageMs` is a duration. */
function monoHarness(start = 0) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
}

/** A wall clock stepping one coalesce window per read, so the 1000 ms (session, socket) `input-dropped` coalescer cannot hide a SECOND route. */
function steppingClock(step = 1000, start = 1700000000000) {
  const state = { t: start };
  return { now: () => (state.t += step), at: () => state.t };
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

const RUN_ID_RE = /^[0-9a-f]{8}:box-instance-refused:\d+$/; // `${_BOOT_NONCE}:${machineId}:${runCounter}`

test('70 keys typed while the link is !ready are ALL held (none dropped at the 64-frame queue bound) and replay in seq order with the held fields toward a relayHeldOrder box', () => {
  const clock = clockHarness(); const mono = monoHarness();
  const { h, l, socket } = heldLink(clock, mono);
  const viewer = fakeCtx('tab-held-replay'); link.viewSession(l, 's1', viewer.ctx, h.deps);
  assert.equal(l.ready, false, 'the link is still dialing — not ready');

  const N = 70; // past PENDING_SEND_MAX (64): the held-keys ledger raises the effective bound to its 256
  for (let i = 0; i < N; i += 1) assert.equal(link.forward(l, { type: 'input', id: 's1', data: `k${i}` }, viewer.ctx, h.deps), true, `key ${i} accepted`);
  assert.equal(l.pendingSends.length, 0, 'no `input` went to the ≤64 pendingSends queue — the ledger holds them');
  assert.equal(l.inputLedger.stats().held, N, `all ${N} keys are held: none is dropped at 64`);
  assert.equal(l.inputLedger.isRunOpen(), true, 'the outage run is open while the link is !ready');

  mono.advance(250); // the owner typed these 250 ms ago (monotonic)
  sendHello(socket, { dedupe: true, heldOrder: true });

  const sent = socket.sent.filter((f) => f.type === 'input');
  assert.equal(sent.length, N, 'every held key replayed exactly once');
  assert.deepEqual(sent.map((f) => f.relayInput.seq), Array.from({ length: N }, (_, i) => i + 1), 'replayed in seq order 1..70');
  assert.deepEqual(sent.map((f) => f.data), Array.from({ length: N }, (_, i) => `k${i}`), 'byte-exact payloads, in order');
  assert.ok(sent.every((f) => f.relayInput.held === true), 'each replayed frame is marked held');
  const runIds = new Set(sent.map((f) => f.relayInput.heldRunId));
  assert.equal(runIds.size, 1, 'one outage = one run id for the whole replay');
  assert.match([...runIds][0], RUN_ID_RE, 'heldRunId is <BOOT_NONCE>:<machineId>:<runCounter> with runCounter 1');
  assert.ok(sent.every((f) => f.relayInput.ageMs >= 250), 'ageMs is the monotonic age (>= 250 ms)');
  assert.ok(sent.every((f) => f.relayInput.rttMs === 1000), 'rttMs falls back to 1000 with no probe pong measured yet');
});

test('`ageMs` and the 60 s replay expiry BOTH ride the MONOTONIC clock — a +10 min WALL step mid-hold neither ages nor expires a 1 s-old key, while 61 s of MONOTONIC hold is refused relay_link_lost with the wall clock still', () => {
  const { RELAY_INPUT_REPLAY_MAX_AGE_MS } = require('../lib/relay-input-ledger');
  const clock = clockHarness(1700000000000); const mono = monoHarness(0); // wall epoch-sized, monotonic small
  const wall0 = clock.at();
  const { h, l, socket } = heldLink(clock, mono);
  const viewer = fakeCtx('tab-held-mono'); link.viewSession(l, 's1', viewer.ctx, h.deps);
  for (const data of ['a', 'b', 'c']) link.forward(l, { type: 'input', id: 's1', data }, viewer.ctx, h.deps);

  mono.advance(1000); clock.advance(10 * 60 * 1000); // 1 s monotonic; the wall clock jumps +10 min (an NTP step)
  assert.equal(clock.at() - wall0, 10 * 60 * 1000, 'the wall clock really moved +10 min');
  sendHello(socket, { dedupe: true, heldOrder: true });
  const sent = socket.sent.filter((f) => f.type === 'input');
  assert.equal(sent.length, 3, 'a +10 min wall step must NOT expire a key that is 1 s old on the monotonic clock');
  for (const f of sent) assert.ok(Math.abs(f.relayInput.ageMs - 1000) <= 5, `ageMs ≈ 1000 ms (monotonic), got ${f.relayInput.ageMs}`);

  // The regression this pins: `takeReplay` compared `mono()` with the entry's WALL stamp (`at`), so in
  // production (`performance.now()` vs `Date.now()`) the difference was hugely negative and NOTHING ever
  // expired — a key older than 60 s would have been typed late. 61 s of MONOTONIC hold, wall clock still.
  mono.advance(RELAY_INPUT_REPLAY_MAX_AGE_MS + 1000);
  sendHello(socket, { dedupe: true, heldOrder: true });
  assert.equal(clock.at() - wall0, 10 * 60 * 1000, 'the wall clock still has not moved');
  assert.equal(socket.sent.filter((f) => f.type === 'input').length, 3, 'nothing more is typed: the expired entries are not replayed');
  const s = l.inputLedger.stats();
  assert.deepEqual([s.held, s.refused, s.replayed], [0, 3, 3], 'all three expired entries were refused relay_link_lost, never sent late');
  const refused = viewer.frames.filter((f) => f.type === 'input-dropped');
  assert.equal(refused[refused.length - 1].reason, 'relay_link_lost', 'and the refusal names the ledger\'s expiry reason');
});

test('heldForSession returns only that session, in seq order, byte-bounded, and never the frame or its byte count', () => {
  const { createRelayInputLedger } = require('../lib/relay-input-ledger');
  const l = createRelayInputLedger({ lineage: 'L' });
  l.stamp({ type: 'input', id: 's1', data: 'aa' });
  l.stamp({ type: 'input', id: 's2', data: 'zz' });
  l.stamp({ type: 'input', id: 's1', data: 'bb' });

  const view = l.heldForSession('s1');
  assert.deepEqual(view.keys, [{ seq: 1, data: 'aa' }, { seq: 3, data: 'bb' }], 'only s1, oldest first, {seq,data} only');
  assert.deepEqual([view.total, view.truncated], [2, false], 'total counts the session\'s entries; nothing was clipped');
  for (const k of view.keys) assert.deepEqual(Object.keys(k), ['seq', 'data'], 'never the frame and never a byte count');
  assert.equal('frame' in view.keys[0] || 'bytes' in view.keys[0], false, 'no payload/byte field can leak');

  const clipped = l.heldForSession('s1', { maxBytes: 3 });
  assert.equal(clipped.truncated, true, 'the byte budget is enforced');
  assert.deepEqual([clipped.keys.length, clipped.total], [2, 2], 'the key that crossed the budget is returned, then truncation stops; total counts every match');
  assert.equal(l.heldForSession('nobody').total, 0, 'an unheld session returns nothing');
});

test('refuseSeq frees exactly ONE seq as refused (never confirmed) and emits onRefuse; an unknown or already-freed seq is a no-op', () => {
  const { createRelayInputLedger } = require('../lib/relay-input-ledger');
  const refusals = [];
  const l = createRelayInputLedger({ lineage: 'L', runIdPrefix: 'N:m', onRefuse: (entries, reason) => refusals.push({ seqs: entries.map((e) => e.seq), reason }) });
  for (const data of ['a', 'b', 'c']) l.stamp({ type: 'input', id: 's1', data });

  assert.equal(l.refuseSeq(2, 'relay_superseded'), true);
  assert.deepEqual(refusals, [{ seqs: [2], reason: 'relay_superseded' }], 'the refusal names the one freed seq and the box verdict');
  const s1 = l.stats();
  assert.deepEqual([s1.held, s1.refused, s1.confirmed], [2, 1, 0], 'freed exactly one as refused; the confirmed count is untouched');
  assert.deepEqual(l.heldForSession('s1').keys.map((k) => k.seq), [1, 3], 'seq 2 is gone; 1 and 3 stay held');
  assert.deepEqual([l.refuseSeq(2, 'relay_superseded'), l.refuseSeq(99, 'relay_superseded'), l.stats().refused], [false, false, 1], 'an already-freed or unknown seq is a no-op that never moves the count');
});

test('the held run opens when the link leaves the healthy state and closes on the first post-replay pong; runCounter increments per run', () => {
  const clock = clockHarness(); const mono = monoHarness();
  const health = require('../lib/relay-upstream-health');
  const { h, l, socket } = heldLink(clock, mono);
  const viewer = fakeCtx('tab-run'); link.viewSession(l, 's1', viewer.ctx, h.deps);
  assert.equal(l.inputLedger.isRunOpen(), false, 'a fresh dialing link holds no run');

  for (const data of ['x', 'y']) link.forward(l, { type: 'input', id: 's1', data }, viewer.ctx, h.deps);
  const firstRun = l.inputLedger.currentRunId();
  assert.match(firstRun, RUN_ID_RE, 'the first run is runCounter 1');
  assert.ok(firstRun.endsWith(':1'));

  sendHello(socket, { dedupe: true, heldOrder: true }); // replay: the entries stay unconfirmed, so the run stays OPEN
  assert.equal(l.inputLedger.stats().held, 2, 'the replayed keys are still unconfirmed');
  assert.equal(l.inputLedger.isRunOpen(), true, 'the run stays open until the pong that receipts the replay');

  l.probe = { markSeq: 2, pingAt: clock.at() }; // the FIRST post-replay pong receipts seq 1..2 and marks the link OPEN
  health.notePong(l, h.deps);
  const s2 = l.inputLedger.stats();
  assert.deepEqual([s2.held, s2.confirmed, l.inputLedger.isRunOpen()], [0, 2, false], 'the pong confirmed the replayed seqs and closed the run');

  link.forward(l, { type: 'input', id: 's1', data: 'z' }, viewer.ctx, h.deps); // a healthy link: NO held fields
  const live = socket.sent.filter((f) => f.type === 'input' && f.data === 'z').pop();
  assert.deepEqual(live.relayInput, { lineage: l.inputLedger.lineage, seq: 3 }, 'a healthy-link keystroke takes today\'s envelope');

  hub.noteState(l, { state: hub.LINK_STATE.SILENT, silentForMs: 0 }, h.deps); // a SECOND outage mints a NEW run id
  assert.equal(l.inputLedger.isRunOpen(), true, 'leaving the healthy state opens a run again');
  assert.match(l.inputLedger.currentRunId(), RUN_ID_RE);
  assert.ok(l.inputLedger.currentRunId().endsWith(':2'), 'the counter increments per run, never reused');
  link.forward(l, { type: 'input', id: 's1', data: 'w' }, viewer.ctx, h.deps);
  const heldAgain = socket.sent.filter((f) => f.type === 'input' && f.data === 'w').pop();
  assert.deepEqual([heldAgain.relayInput.held, heldAgain.relayInput.heldRunId], [true, l.inputLedger.currentRunId()], 'a key typed during the second outage is held and belongs to the new run');
});

test('held fields go ONLY toward a box whose hello advertised relayHeldOrder — an older box gets today\'s envelope', () => {
  const clock = clockHarness(); const mono = monoHarness();
  const { h, l, socket } = heldLink(clock, mono);
  const viewer = fakeCtx('tab-held-old-box'); link.viewSession(l, 's1', viewer.ctx, h.deps);
  for (const data of ['a', 'b']) link.forward(l, { type: 'input', id: 's1', data }, viewer.ctx, h.deps);
  sendHello(socket, { dedupe: true, heldOrder: false }); // an older box: dedupe yes, heldOrder no

  const sent = socket.sent.filter((f) => f.type === 'input');
  assert.equal(sent.length, 2, 'the replay still happens (dedupe is advertised)');
  for (const f of sent) assert.deepEqual(f.relayInput, { lineage: l.inputLedger.lineage, seq: f.relayInput.seq }, 'no held/heldRunId/ageMs/rttMs toward a box that did not advertise relayHeldOrder');
});

test('a box `input-dropped` carrying relayInput.seq routes to the viewer EXACTLY ONCE (the ledger refusal routes it, not the inbound branch again) and is never fanned out verbatim', () => {
  // The stepping clock defeats the 1000 ms (session, socket) coalescer, so a SECOND route of the same
  // refusal would show up as two frames — the only way to pin the double route the coalescer hides.
  const clock = steppingClock(); const mono = monoHarness();
  const { h, l, socket } = heldLink(clock, mono);
  const viewer = fakeCtx('tab-dropped'); link.viewSession(l, 's1', viewer.ctx, h.deps);
  for (const data of ['a', 'b']) link.forward(l, { type: 'input', id: 's1', data }, viewer.ctx, h.deps);
  sendHello(socket, { dedupe: true, heldOrder: true });
  assert.equal(l.inputLedger.stats().held, 2, 'both replayed keys are still unconfirmed');

  let before = viewer.frames.length; // (a) a seq the ledger HOLDS: the refusal routes through the ledger, exactly once
  socket.frame({ type: 'input-dropped', id: 's1', reason: 'relay_superseded', relayInput: { lineage: l.inputLedger.lineage, seq: 1 } });
  const s3 = l.inputLedger.stats();
  assert.deepEqual([s3.held, s3.refused, s3.confirmed], [1, 1, 0], 'the box verdict freed exactly seq 1 as refused — never counted confirmed');
  let routed = viewer.frames.slice(before).filter((f) => f.type === 'input-dropped');
  assert.equal(routed.length, 1, 'EXACTLY one input-dropped reaches the viewer (routed by the ledger refusal, not again by the inbound branch)');
  assert.deepEqual(routed[0], { type: 'input-dropped', id: 's1', reason: 'relay_superseded' }, 'the delivered frame is the router\'s own shape');
  assert.equal(routed[0].relayInput, undefined, 'the box frame is NOT fanned out verbatim');

  before = viewer.frames.length; // (b) a seq the ledger does NOT hold: refuseSeq is a no-op, so the branch routes it itself
  socket.frame({ type: 'input-dropped', id: 's1', reason: 'relay_superseded', relayInput: { lineage: l.inputLedger.lineage, seq: 99 } });
  routed = viewer.frames.slice(before).filter((f) => f.type === 'input-dropped');
  assert.equal(routed.length, 1, 'an unknown seq still tells the viewer once, so a refusal is never silent');
  assert.deepEqual([l.inputLedger.stats().held, l.inputLedger.stats().refused], [1, 1], '...and the ledger is untouched by the no-op');
});

test('the hub rollup a held key writes carries COUNTS only — never the held characters', () => {
  const rollup = require('../lib/relay-input-rollup');
  rollup._resetForTests();
  const clock = clockHarness(); const mono = monoHarness();
  const reports = [];
  const { h, l } = heldLink(clock, mono, { recordDiagnostic: (sessionId, event, details) => reports.push({ sessionId, event, details }) });
  const viewer = fakeCtx('tab-rollup'); link.viewSession(l, 's1', viewer.ctx, h.deps);
  link.forward(l, { type: 'input', id: 's1', data: 'super-secret-token' }, viewer.ctx, h.deps);

  clock.advance(rollup.ROLLUP_BUCKET_MS + 1);
  assert.equal(rollup.flushRelayInputRollups(), 1, 'the minute closed and wrote exactly one hub row');
  const row = reports.find((r) => r.event === 'relay-input-rollup');
  assert.ok(row, 'the hub wrote its relay-input-rollup row');
  assert.deepEqual([row.sessionId, row.details.side, row.details.stamped], ['s1', 'hub', 1], 'the row names the session/side and carries the COUNT of stamped keys');
  assert.equal(JSON.stringify(row).includes('super-secret-token'), false, 'the row never carries the typed characters');
  rollup._resetForTests();
});

// The replacement-link rule (a DESTROYED link recreated for the same machine announces open at hello,
// while a FIRST-EVER link stays quiet) now lives in tests/relay-held-keys-render.test.js, where it
// asserts the nine-field held-keys frame instead of the older seven-field one.
