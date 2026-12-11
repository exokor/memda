'use strict';

//
// A box `view` row filed under the focused id and carrying neither ids nor clientId was read as
// "the box dropped the session" — the lost id was the PREVIOUS tab. Two halves here:
//
//   The BOX row (lib/ws/lifecycle.js `handleView`) now names the socket and the ids the
//                declaration kept and lost. Driven through the REAL handler via `dispatchWs`, the same
//                way tests/effective-visibility.test.js does.
//   The HUB relays the page's own reason upstream as `sourceReason`
//                (lib/remote-machine-link.js `_reconcileView`), driven through `interceptRelay` with an
//                injected WebSocket — the harness of tests/remote-machine-link-view-intercept.test.js.
//
// Hermetic: no db.js / server.js, no real socket, no real timer.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');
const link = require('../lib/remote-machine-link');

// The WS router is a process singleton: register the lifecycle handlers exactly once, here.
lifecycle.register();

function noop() {}

// ---------------------------------------------------------------------------------------------
// The box `view` row names the socket, the kept ids and the lost ids
// ---------------------------------------------------------------------------------------------

function makeHeadlessWorker() {
  const messageListeners = new Set();
  return {
    serializeRequests: [],
    postMessage(message) {
      if (message?.type !== 'serialize') return;
      this.serializeRequests.push(message);
      queueMicrotask(() => {
        for (const listener of messageListeners) listener({ type: 'serialized', requestId: message.requestId, data: '' });
      });
    },
    on(event, listener) { if (event === 'message') messageListeners.add(listener); },
    off(event, listener) { if (event === 'message') messageListeners.delete(listener); },
    messageListenerCount() { return messageListeners.size; },
  };
}

function makeDeps(overrides = {}) {
  return {
    _subscribeStateSyncClient: () => true,
    _runtimeWorkSnapshotForSession: () => ({}),
    _notifyStateSyncClientDetached: noop,
    _clearKeyframeFloorTimers: noop,
    _forgetViewer: noop,
    _handoffGeometryFocusAfterDeparture: () => false,
    _viewerArbitration: noop,
    _broadcastViewerRoles: noop,
    _flowOnViewerChange: noop,
    normalizeSnapshotScrollbackRows: () => 0,
    _snapshotOutputMarker: () => '',
    _codexRolloutHistoryActive: () => false,
    headlessWorker: makeHeadlessWorker(),
    _liveRolloutSnapshotComposeDecision: () => ({}),
    _composeCodexRolloutResp: () => ({}),
    _cacheSerializedSnapshot: noop,
    recordSessionDiagnostic: noop,
    hostHealth: {},
    sessionHostManager: {},
    _reviveUnresponsiveHost: noop,
    CTM_STALE_GRID_EMBARGO_ENABLED: false,
    _stateSyncClientLedger: { noteSubscription: noop },
    _lifecycleVisibilityObserved: new Set(),
    _lifecycleVisibilityGrace: new Map(),
    _cancelGeometryRevokeGrace: noop,
    _revokeTerminalGeometryOwnerForIneligibleViewer: noop,
    _markLifecycleFocus: noop,
    _pushViewingToWorker: noop,
    replayParkedGeometryClaim: noop,
    ...overrides,
  };
}

function makeSession(id) {
  return { id, clients: [] };
}

function makeCtx(ws, sessions) {
  return {
    ws,
    getSession: (id) => sessions.get(id),
    sessionPaint: {
      applyVisibleSet(socket, desired) { socket.viewing = new Set(desired); return { added: [], removed: [], rejected: [], skippedRetired: 0 }; },
    },
    send: noop,
  };
}

test('switching A -> B on ONE socket records keptIds [B], lostIds [A] under B with that socket clientId', async () => {
  const diagnostics = [];
  lifecycle.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const sessions = new Map([['A', makeSession('A')], ['B', makeSession('B')]]);
  const ws = { clientId: 'sock-1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  await dispatchWs(ctx, { type: 'view', ids: ['A'], activeId: 'A', reason: 'activate' });
  await dispatchWs(ctx, { type: 'view', ids: ['B'], activeId: 'B', reason: 'activate' });

  const views = diagnostics.filter((row) => row.event === 'view');
  assert.equal(views.length, 2, 'one view row per declaration');
  const first = views[0].details;
  assert.equal(views[0].sessionId, 'A');
  assert.equal(first.clientId, 'sock-1');
  assert.deepEqual(first.keptIds, ['A'], 'the first declaration keeps A');
  assert.deepEqual(first.lostIds, []);
  assert.equal(first.activeId, 'A');

  const second = views[1].details;
  assert.equal(views[1].sessionId, 'B', 'the row is filed under the declaration active id');
  assert.deepEqual(second.keptIds, ['B'], 'the kept id is named, so a switch is not read as a drop');
  assert.deepEqual(second.lostIds, ['A'], 'the lost id is named');
  assert.equal(second.clientId, 'sock-1', 'every view row names its socket');
  assert.equal(second.activeId, 'B');
  assert.equal(second.reason, 'activate');
  assert.equal(second.gained, 1);
  assert.equal(second.lost, 1);
});

test('a two-id declaration names both kept ids, and prunes the unknown ones', async () => {
  const diagnostics = [];
  lifecycle.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const sessions = new Map([['A', makeSession('A')], ['B', makeSession('B')]]);
  const ws = { clientId: 'sock-2', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  await dispatchWs(ctx, { type: 'view', ids: ['A', 'B', 'ghost'], activeId: 'A', reason: 'split' });

  const row = diagnostics.find((r) => r.event === 'view');
  assert.equal(row.sessionId, 'A');
  assert.deepEqual(row.details.keptIds, ['A', 'B']);
  assert.equal(row.details.pruned, 1);
  assert.equal(row.details.clientId, 'sock-2');
});

test('ids beyond the first eight are truncated (the row stays bounded)', async () => {
  const diagnostics = [];
  lifecycle.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const ids = ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9'];
  const sessions = new Map(ids.map((id) => [id, makeSession(id)]));
  const ws = { clientId: 'sock-3', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  await dispatchWs(ctx, { type: 'view', ids, activeId: 's0', reason: 'overview' });

  const row = diagnostics.find((r) => r.event === 'view');
  assert.equal(row.details.keptIds.length, 8);
  assert.deepEqual(row.details.keptIds, ids.slice(0, 8));
  assert.equal(row.details.lostIds.length, 0);
});

// ---------------------------------------------------------------------------------------------
// The finished-subagent auto-clear behaviour — the
// `reviewIds` declaration: the socket says which read-only review tab(s) it has open, the box keeps
// that in `ws.reviewing` (the predicate's input) and, for a FAILED worker newly declared, stamps
// the owner-open fact required before the hide may be armed.
// ---------------------------------------------------------------------------------------------

test('a view frame declares its open review tabs in ws.reviewing; entries this box cannot name are dropped, and a frame without the field leaves it empty', async () => {
  const rows = new Map([['w-1', { ctm_session_id: 'w-1', generation: 1, terminal_status: 'report_ready', runtime_json: '' }]]);
  lifecycle.configure(makeDeps({
    dbModule: { getWorkerSession: (id) => rows.get(id) || null },
    workerRetention: { isFailedRow: () => false, rearmRetention: noop },
  }));
  const sessions = new Map([['L1', makeSession('L1')]]);
  const ws = { clientId: 'sock-r1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  // Absent field: an old client declares nothing -> an EMPTY set, never undefined.
  await dispatchWs(ctx, { type: 'view', ids: ['L1'], activeId: 'L1', reason: 'activate' });
  assert.ok(ws.reviewing instanceof Set, 'a frame without reviewIds still writes an empty set');
  assert.equal(ws.reviewing.size, 0);

  // A worker row, a native key whose lead resolves; everything else is not a declaration.
  await dispatchWs(ctx, {
    type: 'view', ids: ['L1'], activeId: 'L1', reason: 'activate',
    reviewIds: ['w-1', 'native:L1:review%3Aabc', 'ghost-worker', 'native:L9:missing-lead', 'native:short', 42, null, ''],
  });
  assert.deepEqual([...ws.reviewing].sort(), ['native:L1:review%3Aabc', 'w-1'],
    'only entries that name something this box knows survive (worker row, or native key with a resolving lead)');

  // Dropping the declaration empties the set again (the reader closed the tab).
  await dispatchWs(ctx, { type: 'view', ids: ['L1'], activeId: 'L1', reason: 'activate', reviewIds: [] });
  assert.equal(ws.reviewing.size, 0);
});

test('the declaration stays bounded at 32 entries', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `w-${i}`);
  const rows = new Map(ids.map((id) => [id, { ctm_session_id: id, generation: 1, terminal_status: 'report_ready', runtime_json: '' }]));
  lifecycle.configure(makeDeps({
    dbModule: { getWorkerSession: (id) => rows.get(id) || null },
    workerRetention: { isFailedRow: () => false, rearmRetention: noop },
  }));
  const ws = { clientId: 'sock-r2', socketGeneration: 1 };
  const ctx = makeCtx(ws, new Map([['A', makeSession('A')]]));

  await dispatchWs(ctx, { type: 'view', ids: ['A'], activeId: 'A', reason: 'overview', reviewIds: ids });

  assert.equal(ws.reviewing.size, 32, 'only the first 32 entries are examined');
  assert.deepEqual([...ws.reviewing], ids.slice(0, 32));
});

test('the FIRST declaration of a failed worker stamps owner_opened_at_ms once and re-arms; a ready worker is untouched', async () => {
  const rows = new Map([
    ['w-failed', { ctm_session_id: 'w-failed', generation: 2, terminal_status: 'failed', runtime_json: JSON.stringify({ keep: 'me' }) }],
    ['w-ready', { ctm_session_id: 'w-ready', generation: 1, terminal_status: 'report_ready', runtime_json: '' }],
  ]);
  const rearms = [];
  const nativeDiffs = [];
  lifecycle.configure(makeDeps({
    dbModule: {
      getWorkerSession: (id) => rows.get(id) || null,
      updateWorkerSession: (id, patch) => { Object.assign(rows.get(id), patch); return true; },
    },
    workerRetention: { isFailedRow: (row) => row.terminal_status === 'failed', rearmRetention: (id) => rearms.push(id) },
    onReviewKeysChanged: (gained, lost) => nativeDiffs.push({ gained, lost }),
  }));
  const realNow = Date.now;
  let clock = 1_760_000_000_000;
  Date.now = () => clock;
  try {
    const ws = { clientId: 'sock-r3', socketGeneration: 1 };
    const ctx = makeCtx(ws, new Map([['L1', makeSession('L1')]]));

    await dispatchWs(ctx, { type: 'view', ids: ['L1'], activeId: 'L1', reason: 'activate', reviewIds: ['w-failed', 'w-ready', 'native:L1:key-1'] });
    assert.deepEqual(rearms, ['w-failed'], 'only the FAILED worker re-arms retention');
    const runtime = JSON.parse(rows.get('w-failed').runtime_json);
    assert.deepEqual(runtime.owner_opened_at_ms, { generation: 2, at_ms: clock }, 'the owner-open fact is generation-matched');
    assert.equal(runtime.keep, 'me', 'every other runtime key survives the merge');
    assert.equal(JSON.parse(rows.get('w-ready').runtime_json || '{}').owner_opened_at_ms, undefined, 'a ready worker is not owner-opened by a review tab');
    assert.deepEqual(nativeDiffs, [{ gained: ['native:L1:key-1'], lost: [] }], 'the native hook point sees the gained key');

    // A later declaration of the same failed worker does not move the stamp...
    clock += 60_000;
    await dispatchWs(ctx, { type: 'view', ids: ['L1'], activeId: 'L1', reason: 'activate', reviewIds: ['w-ready'] });
    await dispatchWs(ctx, { type: 'view', ids: ['L1'], activeId: 'L1', reason: 'activate', reviewIds: ['w-failed'] });
    assert.deepEqual(JSON.parse(rows.get('w-failed').runtime_json).owner_opened_at_ms, { generation: 2, at_ms: 1_760_000_000_000 }, 'the first declaration wins');
    assert.deepEqual(rearms, ['w-failed'], 'and nothing re-arms a second time');
    assert.deepEqual(nativeDiffs.at(-1), { gained: [], lost: ['native:L1:key-1'] }, 'dropping the native key is reported as lost');
  } finally {
    Date.now = realNow;
  }
});

// ---------------------------------------------------------------------------------------------
// The hub relays the page's own reason upstream as `sourceReason`
// ---------------------------------------------------------------------------------------------

const M = 'box-instance-view-row-identity';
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
  hello() { this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'e1' } }))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  return {
    setTimeoutFn: (fn) => { const id = ++seq; timeouts.set(id, fn); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn) => { const id = ++seq; timeouts.set(id, fn); return id; },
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

function makeLinkDeps() {
  const mirrors = new Map([
    ['A', { machineInstanceId: M, machineName: 'Box Alpha' }],
    ['B', { machineInstanceId: M, machineName: 'Box Alpha' }],
    ['E', { machineInstanceId: M, machineName: 'Box Alpha' }],
  ]);
  return {
    env: { CTM_INSTANCE_TAG: 'ctm-hub' },
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => HUB_PEER,
    machineRow: (id) => (id === M ? { instanceId: M, displayName: 'Box', url: BOX_URL, enabled: true, health: 'reachable' } : null),
    mirrorFor: (id) => mirrors.get(id) || null,
    log: { warn() {} },
    ...timerHarness(),
  };
}

function views(socket) {
  return socket.sent.filter((frame) => frame.type === 'view');
}

/** Dial the viewer link for M with a forward-only frame, complete the handshake, then clear it. */
function readyLink(ctx, deps) {
  assert.equal(link.interceptRelay(ctx, { type: 'wake', id: 'E' }, deps), true, 'the forward-only frame dials');
  const socket = FakeBoxSocket.last();
  socket.hello();
  socket.sent.length = 0;
  return socket;
}

test('the hub view frame carries the page reason as sourceReason', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const deps = makeLinkDeps();
  const tab = fakeCtx('tab-a');
  const socket = readyLink(tab.ctx, deps);

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A', reason: 'activate' }, deps), true);

  const frames = views(socket);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'view');
  assert.equal(frames[0].reason, 'hub-view', 'the hub reason is unchanged');
  assert.equal(frames[0].sourceReason, 'activate', 'the page reason is forwarded verbatim');
  assert.deepEqual(frames[0].ids, ['A']);
});

test('sourceReason is bounded to 48 chars and a reason-less declaration stays unchanged', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const deps = makeLinkDeps();
  const tab = fakeCtx('tab-b');
  const socket = readyLink(tab.ctx, deps);

  link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A', reason: 'x'.repeat(120) }, deps);
  const longFrame = views(socket)[0];
  assert.equal(longFrame.sourceReason.length, 48);
  socket.sent.length = 0;

  link.interceptRelay(tab.ctx, { type: 'view', ids: ['B'], activeId: 'B' }, deps);
  const bare = views(socket)[0];
  assert.equal(Object.prototype.hasOwnProperty.call(bare, 'sourceReason'), false,
    'no page reason -> the frame shape is unchanged (the pinned relay view frames carry none)');
});
