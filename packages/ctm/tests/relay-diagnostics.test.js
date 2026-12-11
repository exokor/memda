'use strict';

// The hub relay's diagnostics for the two halves of this change:
//   EVERY box `auth-error` on a hub link is a refused upstream frame. It is counted here by
//        `${type}|${code}` (`relayDiagnostics().upstreamRefused`) — the `client-info
//        insufficient_scope` verdict the old code treated as "routine noise" is counted like any
//        other. The `relay-upstream-refused` SESSION row has exactly ONE emitter (the delivery
//        module's `_noteUpstreamRefused`), so `noteRefusedFrame` on this module is COUNTER-ONLY:
//        it never records a diagnostic of its own.
//   A box CONTENT frame for a session this link declares no viewer for is counted
//        (`frameNoViewer`), and the link's last full-set `view` is re-sent (≤1 per 2 s per link).
//
// Hermetic by construction, exactly like tests/remote-machine-link-upstream-refused.test.js: an
// injected WebSocket, an injected timer harness (NO real sleep) and an injected clock, so this file
// never loads db.js / server.js and never opens a socket.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const link = require('../lib/remote-machine-link');
const relayDiag = require('../lib/relay-diagnostics');
const relayLinkState = require('../lib/relay-link-state');

const BOX = 'box-instance-diag';
const BOX2 = 'box-instance-diag-2';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };
const S1 = 'sess-rd-a';

// ---------------------------------------------------------------------------------------------
// Harness (the same shapes tests/remote-machine-link-upstream-refused.test.js uses)
// ---------------------------------------------------------------------------------------------

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    this.terminated = false;
    FakeBoxSocket.instances.push(this);
  }

  send(raw) { this.sent.push(JSON.parse(raw)); }

  ping() {}

  close() { this.closed = true; this.emit('close'); }

  terminate() { this.terminated = true; }

  hello() { this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'e1' } }))); }

  frame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

/** A controllable clock, injected as `d.now` (the module's ONE clock). */
function clockHarness(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, advance: (ms) => { state.t += ms; } };
}

function timerHarness() {
  let seq = 0;
  return {
    setTimeoutFn: () => { seq += 1; return seq; },
    clearTimeoutFn: () => {},
    setIntervalFn: () => { seq += 1; return seq; },
    clearIntervalFn: () => {},
  };
}

let _ctxSeq = 0;
function fakeCtx(id = 'tab-rd') {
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

function makeDeps(clock, overrides = {}) {
  const mirrors = new Map();
  return {
    mirrors,
    deps: {
      env: { CTM_INSTANCE_TAG: 'ctm-hub' },
      random: () => 0.5,
      WebSocket: FakeBoxSocket,
      authHeaders: () => HUB_PEER,
      machineRow: (id) => (id === BOX || id === BOX2
        ? { instanceId: id, displayName: 'Diag Box', url: BOX_URL, enabled: true, health: 'reachable' }
        : null),
      mirrorFor: (id) => mirrors.get(id) || null,
      log: { warn() {} },
      now: clock.now,
      ...timerHarness(),
      ...overrides,
    },
  };
}

/** Open a control link, complete the handshake, install a diagnostics sink, and return the reports. */
function refusedHarness(clock, machineId = BOX) {
  FakeBoxSocket.reset();
  link._resetForTests();
  const reports = [];
  link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const h = makeDeps(clock);
  const l = link.openLink(machineId, h.deps);
  assert.ok(l, 'openLink returns a link for a reachable registered machine');
  const socket = FakeBoxSocket.last();
  socket.hello();
  return { link: l, socket, reports, deps: h.deps };
}

/**
 * A retired-shape `relay-upstream-refused` row (`{type, code, machine}`) — the shape this module
 * used to emit beside the delivery module's `{messageType, code, count, machineInstanceId}`. It is
 * always empty now: ONE emitter, one shape.
 */
const retiredShapeRefusals = (reports) => reports.filter((r) => r.event === 'relay-upstream-refused' && r.details.type !== undefined);

// ---------------------------------------------------------------------------------------------
// The counter itself (relay-diagnostics' own surface, no link involved)
// ---------------------------------------------------------------------------------------------

test('noteUpstreamRefused counts by `${type}|${code}` and keeps the newest 32 in insertion order', () => {
  relayDiag.resetRelayDiagnostics();
  relayDiag.noteUpstreamRefused({ machineInstanceId: BOX, type: 'view', code: 'insufficient_scope' }, 111);
  relayDiag.noteUpstreamRefused({ machineInstanceId: BOX, type: 'view', code: 'insufficient_scope' }, 222);
  relayDiag.noteUpstreamRefused({ machineInstanceId: BOX2, type: 'client-info', code: 'insufficient_scope' }, 333);

  const { upstreamRefused } = relayDiag.relayDiagnostics();
  assert.deepEqual(upstreamRefused.byKey, { 'view|insufficient_scope': 2, 'client-info|insufficient_scope': 1 });
  assert.deepEqual(upstreamRefused.last, [
    { at: 111, machineInstanceId: BOX, type: 'view', code: 'insufficient_scope' },
    { at: 222, machineInstanceId: BOX, type: 'view', code: 'insufficient_scope' },
    { at: 333, machineInstanceId: BOX2, type: 'client-info', code: 'insufficient_scope' },
  ]);

  for (let i = 0; i < 40; i += 1) relayDiag.noteUpstreamRefused({ machineInstanceId: BOX, type: 'ack', code: 'rate_limited' }, i);
  const after = relayDiag.relayDiagnostics().upstreamRefused;
  assert.equal(after.last.length, 32, 'the ring is capped at 32');
  assert.equal(after.last[31].at, 39, 'the newest refusal is present');
  assert.equal(after.last[0].at, 8, 'the oldest 8 of the 40 fell out first');
  assert.equal(after.byKey['ack|rate_limited'], 40, 'the counter itself is never capped');
  relayDiag.resetRelayDiagnostics();
});

test('resetRelayDiagnostics clears both new blocks', () => {
  relayDiag.noteUpstreamRefused({ machineInstanceId: BOX, type: 'view', code: 'forbidden' }, 1);
  relayDiag.noteFrameNoViewer({ machineInstanceId: BOX, sessionId: S1, now: 2 });
  relayDiag.noteFrameReasserted();
  assert.deepEqual(relayDiag.relayDiagnostics().frameNoViewer,
    { count: 1, reasserted: 1, last: { at: 2, machineInstanceId: BOX, sessionId: S1 } });

  relayDiag.resetRelayDiagnostics();
  assert.deepEqual(relayDiag.relayDiagnostics().upstreamRefused, { byKey: {}, last: [] });
  assert.deepEqual(relayDiag.relayDiagnostics().frameNoViewer, { count: 0, reasserted: 0, last: null });
});

// ---------------------------------------------------------------------------------------------
// Every box refusal on a link is recorded
// ---------------------------------------------------------------------------------------------

test('a `view` and a `client-info` refusal are counted by `${type}|${code}`, kept in the ring, and record NO diagnostic from this module', () => {
  const clock = clockHarness();
  const h = refusedHarness(clock);
  try {
    h.socket.frame({ type: 'auth-error', code: 'insufficient_scope', messageType: 'view', id: S1 });
    h.socket.frame({ type: 'auth-error', code: 'insufficient_scope', messageType: 'client-info' });

    const { upstreamRefused } = link.relayDiagnostics();
    assert.equal(upstreamRefused.byKey['view|insufficient_scope'], 1,
      'the `view` verdict is counted (it is a RELAY_TYPES member, so the old code counted it too)');
    assert.equal(upstreamRefused.byKey['client-info|insufficient_scope'], 1,
      '`client-info` is no longer "routine noise" — it went unrecorded before');
    assert.deepEqual(upstreamRefused.last.map((e) => [e.machineInstanceId, e.type, e.code]),
      [[BOX, 'view', 'insufficient_scope'], [BOX, 'client-info', 'insufficient_scope']],
      'the ring keeps both refusals in arrival order, naming the box that refused');

    // The single-emitter contract: every row on this link is the delivery module's shape
    // `{messageType, code, count, machineInstanceId}` (10 s window per machine+session+type).
    assert.deepEqual(h.reports, [
      { sessionId: S1, event: 'relay-upstream-refused', details: { messageType: 'view', code: 'insufficient_scope', count: 1, machineInstanceId: BOX } },
      { sessionId: '', event: 'relay-upstream-refused', details: { messageType: 'client-info', code: 'insufficient_scope', count: 1, machineInstanceId: BOX } },
    ], 'one row shape in the tree — noteRefusedFrame itself records NO diagnostic');
    assert.deepEqual(retiredShapeRefusals(h.reports), [], 'and never the retired `{type, code, machine}` shape');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('a verdict that names a RELAYED type is still routed to its origin (`_routeAuthError` unchanged); its counter moves, its session row does not', () => {
  const clock = clockHarness();
  FakeBoxSocket.reset();
  link._resetForTests();
  const reports = [];
  link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const h = makeDeps(clock);
  h.mirrors.set(S1, { machineInstanceId: BOX, machineName: 'Diag Box' });
  const viewer = fakeCtx('tab-submit');
  try {
    assert.equal(link.interceptRelay(viewer.ctx, { type: 'submit-prompt', id: S1, clientMessageId: 'cm-rd-1' }, h.deps), true);
    const viewerSocket = FakeBoxSocket.last();
    viewerSocket.hello();

    viewerSocket.frame({ type: 'auth-error', messageType: 'submit-prompt', code: 'forbidden', id: S1 });

    assert.deepEqual(viewer.frames.map((f) => [f.type, f.reason, f.code]),
      [['submit-prompt-status', 'relay_refused', 'forbidden']], 'the refusal still reaches the asking socket');
    assert.deepEqual(reports, [],
      'a delivered refusal is not an upstream refusal ROW (the delivery emitter runs only for the unclaimed ones)');
    assert.equal(link.relayDiagnostics().upstreamRefused.byKey['submit-prompt|forbidden'], 1,
      'but the relayDiag counter — fed by noteRefusedFrame, which records no diagnostic itself — still sees it');
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

test('a throwing diagnostics sink never breaks the refusal counter', () => {
  const clock = clockHarness();
  FakeBoxSocket.reset();
  link._resetForTests();
  link.setDiagnosticsSink(() => { throw new Error('diagnostics sink down'); });
  const h = makeDeps(clock);
  try {
    link.openLink(BOX, h.deps);
    const socket = FakeBoxSocket.last();
    socket.hello();

    assert.doesNotThrow(() => socket.frame({ type: 'auth-error', code: 'insufficient_scope', messageType: 'client-info' }));
    assert.deepEqual(link.relayDiagnostics().upstreamRefused.byKey, { 'client-info|insufficient_scope': 1 });
  } finally {
    link.setDiagnosticsSink(null);
    link._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// A content frame for a session this link does not view re-asserts `lastView`
// ---------------------------------------------------------------------------------------------

/** A viewer link for BOX whose socket has said hello, with S1 declared and then released. */
function releasedViewerHarness(clock) {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps(clock);
  h.mirrors.set(S1, { machineInstanceId: BOX, machineName: 'Diag Box' });
  const viewer = fakeCtx('tab-viewer');
  link.interceptRelay(viewer.ctx, { type: 'view', ids: [S1], activeId: S1 }, h.deps);
  const socket = FakeBoxSocket.last();
  socket.hello();
  const l = link.linkFor(BOX, viewer.ctx);
  assert.ok(l, 'the viewer link exists');
  assert.ok(l.lastView, 'the reconcile armed lastView');
  link.releaseViewer(l, S1, viewer.ctx, h.deps);
  assert.equal(l.viewers.size, 0, 'the viewer released the session');
  return { h, socket, l, viewer, sentViews: () => socket.sent.filter((f) => f.type === 'view').length };
}

test('a content frame for a released session re-sends `lastView` once, is silent within 2000 ms, and sends again after it', () => {
  const clock = clockHarness();
  const { socket, sentViews } = releasedViewerHarness(clock);
  try {
    const before = sentViews();

    socket.frame({ type: 'frame', id: S1, seq: 1, cols: 80, rows: 24 });
    assert.equal(sentViews(), before + 1, 'the stray content frame re-asserts the link\'s last full-set view');
    assert.equal(link.relayDiagnostics().frameNoViewer.count, 1);
    assert.equal(link.relayDiagnostics().frameNoViewer.reasserted, 1);
    assert.deepEqual(link.relayDiagnostics().frameNoViewer.last,
      { at: clock.now(), machineInstanceId: BOX, sessionId: S1 });

    clock.advance(1999);
    socket.frame({ type: 'frame', id: S1, seq: 2, cols: 80, rows: 24 });
    assert.equal(sentViews(), before + 1, 'inside the 2 s window nothing is re-sent');
    assert.equal(link.relayDiagnostics().frameNoViewer.count, 2, 'but the stray frame is still counted');
    assert.equal(link.relayDiagnostics().frameNoViewer.reasserted, 1);

    clock.advance(1);
    socket.frame({ type: 'frame-v2', id: S1, seq: 3 });
    assert.equal(sentViews(), before + 2, 'at 2000 ms the next stray frame re-asserts again');
    assert.equal(link.relayDiagnostics().frameNoViewer.reasserted, 2);
  } finally {
    link._resetForTests();
  }
});

test('a NON-content type on the same stray session sends nothing and is not counted', () => {
  const clock = clockHarness();
  const { socket, sentViews } = releasedViewerHarness(clock);
  try {
    const before = sentViews();
    socket.frame({ type: 'terminal-dirty', id: S1, seq: 1 });
    socket.frame({ type: 'resize-result', id: S1, cols: 80, rows: 24 });

    assert.equal(sentViews(), before, 'only `frame`/`frame-v2` mean "the box thinks you watch it"');
    assert.equal(link.relayDiagnostics().frameNoViewer.count, 0, 'other types keep the plain return');
  } finally {
    link._resetForTests();
  }
});

test('a viewer that still views the session is fanned out as before — no re-assert, no count', () => {
  const clock = clockHarness();
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps(clock);
  h.mirrors.set(S1, { machineInstanceId: BOX, machineName: 'Diag Box' });
  const viewer = fakeCtx('tab-live');
  try {
    link.interceptRelay(viewer.ctx, { type: 'view', ids: [S1], activeId: S1 }, h.deps);
    const socket = FakeBoxSocket.last();
    socket.hello();
    const before = socket.sent.filter((f) => f.type === 'view').length;

    socket.frame({ type: 'frame', id: S1, seq: 1, cols: 80, rows: 24 });

    assert.equal(socket.sent.filter((f) => f.type === 'view').length, before, 'nothing re-asserted');
    assert.equal(link.relayDiagnostics().frameNoViewer.count, 0, 'and nothing counted');
    assert.equal(viewer.frames.length, 1, 'the frame went to its viewer through the normal path');
  } finally {
    link._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The stuck "not responding" banner
//
// A machine link is DESTROYED and recreated as a NEW object on a reconnect. The new link's hello
// calls `noteState(link, {state: OPEN})` (lib/remote-machine-link.js:763) BEFORE any page
// re-registers via `viewSession()`, so `deliver()` has no viewers and sends nothing — while `_emit`
// used to delete the machine's `_openPending` banner record and fold `lastState = OPEN` regardless.
// Every later pong then says nothing changed, so the page never gets the frame that clears the
// banner and `silentForMs` ticks up for ever while output keeps flowing. The OPEN must only clear the
// pending banner when a viewer received it.
// ---------------------------------------------------------------------------------------------

test('an OPEN that reached NO viewer keeps the banner pending, so the next pong (viewer attached) clears it exactly once', () => {
  relayLinkState.resetForTests();
  const machine = 'box-reattach-rd';
  const frames = [];
  const d = { sendFrame: (ctx, frame) => frames.push(frame) };

  // Link A (the OLD link) has a viewer and goes SILENT — its pages now show the banner.
  const viewerA = { ws: { readyState: 1 } };
  const A = { machineInstanceId: machine, viewers: new Map([['s1', new Set([viewerA])]]) };
  relayLinkState.noteState(A, { state: relayLinkState.LINK_STATE.SILENT, silentForMs: 1000 }, d);
  assert.equal(frames.filter((f) => f.state === 'silent').length, 1, 'the OLD link\'s viewer received the silent frame');

  // Link B (the NEW link, same machine) is created with NO viewers; its hello\'s OPEN reaches nobody.
  const B = { machineInstanceId: machine, viewers: new Map() };
  relayLinkState.noteState(B, { state: relayLinkState.LINK_STATE.OPEN }, d);
  frames.length = 0; // the hello delivered nothing (no viewers) — nothing to check yet

  // A page re-registers on B, then the NEXT pong arrives.
  const viewerB = { ws: { readyState: 1 } };
  B.viewers.set('s1', new Set([viewerB]));
  relayLinkState.noteState(B, { state: relayLinkState.LINK_STATE.OPEN }, d);

  const opens = frames.filter((f) => f.state === 'open');
  assert.equal(opens.length, 1, 'the viewer attached to B receives EXACTLY one OPEN frame (the banner clears)');
  assert.equal(opens[0].machine, machine);

  // A further pong says nothing more.
  frames.length = 0;
  relayLinkState.noteState(B, { state: relayLinkState.LINK_STATE.OPEN }, d);
  assert.equal(frames.length, 0, 'a further pong sends nothing — one clearing frame is enough');
});

test('a FIRST-EVER healthy link still pushes NO frame for its hello (no pending banner)', () => {
  relayLinkState.resetForTests();
  const frames = [];
  const d = { sendFrame: (ctx, frame) => frames.push(frame) };
  const viewer = { ws: { readyState: 1 } };
  const fresh = { machineInstanceId: 'box-fresh-rd', viewers: new Map([['s1', new Set([viewer])]]) };
  relayLinkState.noteState(fresh, { state: relayLinkState.LINK_STATE.OPEN }, d);
  assert.equal(frames.length, 0, 'a healthy first-ever link says nothing about its transport');
});

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
  relayLinkState.resetForTests();
});
