'use strict';

// The hub holds its last reconciled full-set `view` on the viewer link (`lastView`) and replays it
// once on the next hello, so the box's picture of what this hub socket shows is never lost to a dial
// that had not finished when the tab changed (`_sendUpstream` returns false while the link is
// dialing). Plus the two view-reconcile counters.
//
// A forward-only inventory lane was considered and dropped: with no hub viewer the box's
// bootstrap reply and base frames for a background tab are dropped by `_fanout`, so the tab would sit
// on its 12 s deadline. The box side already stops implied views from counting as on screen.
//
// Hermetic by construction, exactly like tests/remote-machine-link-view-intercept.test.js: an injected
// WebSocket, injected timers (NO real sleep) and an injected mirror lookup — no db.js / server.js, no
// real socket.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const link = require('../lib/remote-machine-link');
const relayDiagnostics = require('../lib/relay-diagnostics');

const M = 'box-instance-view-replay';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    FakeBoxSocket.instances.push(this);
  }

  send(raw) { this.sent.push(JSON.parse(raw)); }

  ping() {}

  close() { this.closed = true; this.emit('close'); }

  terminate() {}

  /** Drive the box's own handshake, exactly like a real box does. */
  hello() { this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'e1' } }))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearIntervalFn: (id) => { timeouts.delete(id); },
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

/**
 * `mirrorFor` answers for MIRROR ids (`m0`..`m199`); anything else is a LOCAL session. `machineRow`
 * answers for M only.
 */
function makeDeps() {
  return {
    env: { CTM_INSTANCE_TAG: 'ctm-hub' },
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => HUB_PEER,
    machineRow: (id) => (id === M
      ? { instanceId: id, displayName: 'Box', url: BOX_URL, enabled: true, health: 'reachable' }
      : null),
    mirrorFor: (id) => (/^m\d+$/.test(String(id)) ? { machineInstanceId: M, machineName: 'Box' } : null),
    log: { warn() {} },
    ...timerHarness(),
  };
}

/** The one `terminal-bootstrap` frame the box received for `id`, or null. */
function bootstraps(socket) {
  return socket.sent.filter((f) => f.type === 'terminal-bootstrap');
}

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
  relayDiagnostics.resetRelayDiagnostics();
});

test('a view reconciled while the link is not ready is replayed exactly once on hello', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-not-ready');

  // Dial the viewer link (an attach opens it) but do NOT complete the handshake.
  assert.equal(link.interceptRelay(tab.ctx, { type: 'attach', id: 'm1' }, deps), true);
  const socket = FakeBoxSocket.last();
  assert.equal(bootstraps(socket).length, 0, 'nothing crossed yet: the link is still dialing');

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['m2'], activeId: 'm2' }, deps), true);

  const viewerLink = link.linkFor(M, tab.ctx);
  assert.deepEqual(viewerLink.lastView, { type: 'view', ids: ['m2'], activeId: 'm2', reason: 'hub-view' },
    'the frame the box never received is held on the link');
  assert.deepEqual(relayDiagnostics.relayDiagnostics().viewReconcile,
    { sent: 0, droppedNotReady: 1, replayedOnHello: 0 }, 'the drop is counted');
  assert.equal(socket.sent.filter((f) => f.type === 'view').length, 0, 'no view reached the box while dialing');

  socket.hello();

  const views = socket.sent.filter((f) => f.type === 'view');
  assert.equal(views.length, 1, 'exactly one replay on hello');
  assert.deepEqual(views[0], { type: 'view', ids: ['m2'], activeId: 'm2', reason: 'hub-view' });
  assert.deepEqual(relayDiagnostics.relayDiagnostics().viewReconcile,
    { sent: 0, droppedNotReady: 1, replayedOnHello: 1 }, 'and the replay is counted');
});

test('an already-ready link sends the view once and HOLDS it (sent, no replay)', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-ready');
  assert.equal(link.interceptRelay(tab.ctx, { type: 'attach', id: 'm1' }, deps), true);
  const socket = FakeBoxSocket.last();
  socket.hello();
  socket.sent.length = 0;

  link.interceptRelay(tab.ctx, { type: 'view', ids: ['m2'], activeId: 'm2' }, deps);

  assert.deepEqual(relayDiagnostics.relayDiagnostics().viewReconcile,
    { sent: 1, droppedNotReady: 0, replayedOnHello: 0 });
  assert.equal(socket.sent.filter((f) => f.type === 'view').length, 1);
});

test('lastView === null means no view rides the hello', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-no-view');
  assert.equal(link.interceptRelay(tab.ctx, { type: 'attach', id: 'm1' }, deps), true);
  const socket = FakeBoxSocket.last();

  assert.equal(link.linkFor(M, tab.ctx).lastView, null, 'a freshly dialled link holds no view');

  socket.hello();

  assert.equal(socket.sent.filter((f) => f.type === 'view').length, 0, 'nothing to replay');
  assert.deepEqual(relayDiagnostics.relayDiagnostics().viewReconcile,
    { sent: 0, droppedNotReady: 0, replayedOnHello: 0 }, 'no outcome is invented');
});


describe('the two counters', () => {
  /** A minimal host for /api/diagnostics/session-viewers (the route is otherwise self-contained). */
  function viewersWorld() {
    const S = require('../server/state');
    const declared = { readyState: 1, clientId: 'a', socketGeneration: 1, viewing: new Set(['s1', 's2']), declaredShownIds: new Set(['s1']) };
    const implied = { readyState: 1, clientId: 'b', socketGeneration: 2, viewing: new Set(['s1']), declaredShownIds: new Set() };
    const closed = { readyState: 3, clientId: 'c', socketGeneration: 3, viewing: new Set(['s1']), declaredShownIds: new Set(['s1']) };
    S.sessions = new Map([
      ['s1', { id: 's1', title: 'one', clients: [declared, implied] }],
      ['s2', { id: 's2', title: 'two', clients: [declared] }],
    ]);
    S.wss = { clients: new Set([declared, implied, closed]) };
    S._viewerArbitration = () => ({ viewerCount: 1, viewers: [{ cols: 80, rows: 24 }], secondaries: [], primaryWs: null, primaryCols: 80, primaryRows: 24 });
    S.sessionRuntime = { registry: { projection: () => null }, attachmentRegistry: { status: () => ({}) }, paint: { status: () => ({}) } };
    S.sessionGeometryAuthority = { publicProjection: () => ({ viewers: [], geometryOwner: null, viewerCount: 0 }), status: () => ({}) };
    S.sessionBaselineAuthority = { status: () => ({}) };
    S.sessionInputAuthority = { status: () => ({}) };
    return { S, declared, implied, closed };
  }

  test('session-viewers rows carry integer declaredShown and impliedOnly', async () => {
    viewersWorld();
    const pdbOwner = require('../server/parts/05-db-owner');
    const original = pdbOwner.isSubscribed;
    const api = require('../server/parts/59-api-diagnostics-2');
    let body;
    try {
      pdbOwner.isSubscribed = () => true;
      await api.apiDiagnosticsSessionViewers({}, { writeHead() {}, end(text) { body = JSON.parse(text); } }, {});
    } finally {
      pdbOwner.isSubscribed = original;
    }

    const rows = new Map(body.sessions.map((row) => [row.id, row]));
    // s1: socket A declares it, socket B only VIEWS it (an implied viewer) -> 1 declared, 1 implied.
    assert.equal(rows.get('s1').declaredShown, 1);
    assert.equal(rows.get('s1').impliedOnly, 1);
    // s2: nobody declares it, socket A only views it.
    assert.equal(rows.get('s2').declaredShown, 0);
    assert.equal(rows.get('s2').impliedOnly, 1);
    for (const row of body.sessions) {
      assert.equal(Number.isInteger(row.declaredShown), true, 'declaredShown is an integer');
      assert.equal(Number.isInteger(row.impliedOnly), true, 'impliedOnly is an integer');
    }
    // A CLOSED socket declares nothing (sessionIsDeclaredShown's own rule) — the counts above are
    // 1/0 precisely because the readyState 3 socket was skipped.
    assert.equal(rows.get('s1').declaredShown + rows.get('s1').impliedOnly, 2, 'only the two OPEN sockets count');
  });

  test('the relay snapshot publishes viewReconcile {sent, droppedNotReady, replayedOnHello}', () => {
    relayDiagnostics.noteViewReconcile('sent');
    relayDiagnostics.noteViewReconcile('droppedNotReady');
    relayDiagnostics.noteViewReconcile('droppedNotReady');
    relayDiagnostics.noteViewReconcile('replayedOnHello');

    assert.deepEqual(relayDiagnostics.relayDiagnostics().viewReconcile,
      { sent: 1, droppedNotReady: 2, replayedOnHello: 1 }, 'beside keyframeReq on the same snapshot');

    relayDiagnostics.resetRelayDiagnostics();
    assert.deepEqual(relayDiagnostics.relayDiagnostics().viewReconcile,
      { sent: 0, droppedNotReady: 0, replayedOnHello: 0 }, 'and the test reset clears it too');

    assert.throws(() => relayDiagnostics.noteViewReconcile('nonsense'), /unknown view-reconcile outcome/);
  });
});
