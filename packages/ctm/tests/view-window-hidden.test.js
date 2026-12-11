'use strict';

// A hidden window stops being a frame viewer WITHOUT leaving the user's open sessions
// unprotected. Drives the REAL lib/ws/lifecycle.js handleView (via dispatchWs, same harness as
// tests/effective-visibility.test.js -- handleView itself is not exported) and asserts:
//   * a visible declaration records ws.viewing AND ws.declaredShownIds;
//   * a window-hidden declaration ({ ids: [], shownIds }) runs the existing lose path (frames
//     stop), records the shown set, and keeps it;
//   * the visible re-declaration runs the existing gain path;
//   * shownIds naming an unknown session is pruned;
//   * impliedView (a keystroke/keyframe-req for a session this socket never declared) ADDS its id
//     to the shown set instead of erasing what the hidden window declared;
//   * sessionIsDeclaredShown is the pure predicate park protection now reads.
//
// The behavioral half of the hidden-window rule (a view with isActiveTab:true is not selected as a park victim while
// an otherwise identical isActiveTab:false view is) is already proven by
// tests/session-park-eligibility.test.js 'a visible streaming session survives critical-pressure
// victim selection' (protection string 'active-tab'); the source-shape half -- that
// _sessionLifecycleView computes isActiveTab from _sessionIsDeclaredShown -- lives below.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');

function noop() {}

function makeHeadlessWorker() {
  const messageListeners = new Set();
  const serializeRequests = [];
  return {
    serializeRequests,
    postMessage(message) {
      if (message?.type !== 'serialize') return;
      serializeRequests.push(message);
      // _attachOrPostSerialize installs its listener before it posts. Reply through the
      // actual listener path so every test-owned pre-cache request settles its timers.
      queueMicrotask(() => {
        for (const listener of messageListeners) {
          listener({ type: 'serialized', requestId: message.requestId, data: '' });
        }
      });
    },
    on(event, listener) {
      if (event === 'message') messageListeners.add(listener);
    },
    off(event, listener) {
      if (event === 'message') messageListeners.delete(listener);
    },
    messageListenerCount() {
      return messageListeners.size;
    },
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
      applyVisibleSet(socket, desired) {
        socket.viewing = new Set(desired);
        return { added: [], removed: [], rejected: [], skippedRetired: 0 };
      },
    },
    send: noop,
  };
}

test('a hidden window declares ids [] + shownIds; the shown set survives', async () => {
  const gained = [];
  const detached = [];
  const forgotten = [];
  const pushes = [];
  lifecycle.configure(makeDeps({
    _subscribeStateSyncClient: (ws, id) => { gained.push(id); return true; },
    _notifyStateSyncClientDetached: (id) => detached.push(id),
    _forgetViewer: (ws, id) => forgotten.push(id),
    _pushViewingToWorker: () => pushes.push('push'),
  }));
  lifecycle.register(); // once per process: WsRouter rejects a duplicate 'view' type

  const sessions = new Map([['a', makeSession('a')], ['b', makeSession('b')]]);
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  // (1) a visible declaration records both the frame subscription and the shown set.
  assert.equal(await dispatchWs(ctx, { type: 'view', ids: ['a', 'b'], activeId: 'a', reason: 'activate' }), true);
  assert.deepEqual([...ws.viewing].sort(), ['a', 'b']);
  assert.ok(ws.declaredShownIds instanceof Set);
  assert.deepEqual([...ws.declaredShownIds].sort(), ['a', 'b']);
  assert.equal(ws.declaredActiveId, 'a');
  assert.equal(ws.focused, 'a');
  assert.deepEqual(gained.sort(), ['a', 'b']);

  // (2) the window goes hidden: frames stop (the existing lose path runs for both ids), the
  //     shown set is recorded and not lost. No new message type, no socket close.
  gained.length = 0;
  pushes.length = 0;
  await dispatchWs(ctx, { type: 'view', ids: [], activeId: 'a', shownIds: ['a', 'b'], reason: 'window-hidden' });
  assert.equal(ws.viewing.size, 0, 'a hidden window is not a frame viewer');
  assert.deepEqual(detached.sort(), ['a', 'b'], 'the existing view-loss path ran for both ids');
  assert.deepEqual(forgotten.sort(), ['a', 'b']);
  assert.ok(pushes.length >= 1, 'the worker viewing push still ran (the single writer)');
  assert.deepEqual([...ws.declaredShownIds].sort(), ['a', 'b'], 'the shown set is what the user has open');
  assert.equal(ws.declaredActiveId, 'a');
  assert.equal(ws.focused, '');

  // (3) the window comes back: the existing gain path runs (one keyframe per gained viewer).
  gained.length = 0;
  await dispatchWs(ctx, { type: 'view', ids: ['a', 'b'], activeId: 'a', reason: 'activate' });
  assert.deepEqual([...ws.viewing].sort(), ['a', 'b']);
  assert.deepEqual(gained.sort(), ['a', 'b'], 'the visible re-declaration runs the gain path');
  assert.equal(ws.focused, 'a');

  // (4) shownIds naming a session the server does not know is pruned.
  await dispatchWs(ctx, { type: 'view', ids: [], activeId: '', shownIds: ['a', 'ghost'], reason: 'window-hidden' });
  assert.deepEqual([...ws.declaredShownIds], ['a']);
  await new Promise(resolve => setImmediate(resolve));
});

test('an implied view ADDS its id to the declared shown set', async () => {
  // The 'view' handler is registered once per process (WsRouter rejects a duplicate type);
  // configure() is per-test, exactly as tests/effective-visibility.test.js does it.
  lifecycle.configure(makeDeps());
  const sessions = new Map([['a', makeSession('a')], ['b', makeSession('b')]]);
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  await dispatchWs(ctx, { type: 'view', ids: [], activeId: 'a', shownIds: ['a', 'b'], reason: 'window-hidden' });
  assert.equal(ws.viewing.size, 0);
  assert.deepEqual([...ws.declaredShownIds].sort(), ['a', 'b']);

  // A keystroke / keyframe-req for 'a' while hidden must not erase the shown layout.
  lifecycle.impliedView(ctx, 'a');
  assert.ok(ws.viewing.has('a'), 'the implied view still gains its id (frames for the session being touched)');
  assert.deepEqual([...ws.declaredShownIds].sort(), ['a', 'b'], 'the hidden window\'s shown set is preserved, not replaced by {a}');
  await new Promise(resolve => setImmediate(resolve));
});

test('sessionIsDeclaredShown is the pure park predicate', () => {
  const open = { readyState: 1, declaredShownIds: new Set(['a']) };
  const closed = { readyState: 3, declaredShownIds: new Set(['a']) };
  const noField = { readyState: 1 };
  const legacyViewingOnly = { readyState: 1, viewing: new Set(['a']) };
  assert.equal(lifecycle.sessionIsDeclaredShown([open], 'a'), true);
  assert.equal(lifecycle.sessionIsDeclaredShown([open], 'b'), false);
  assert.equal(lifecycle.sessionIsDeclaredShown([closed], 'a'), false, 'a closing socket is not a declaration');
  assert.equal(lifecycle.sessionIsDeclaredShown([noField], 'a'), false);
  assert.equal(lifecycle.sessionIsDeclaredShown([legacyViewingOnly], 'a'), false, 'viewing is not the shown set');
  assert.equal(lifecycle.sessionIsDeclaredShown([open, closed], 'a'), true);
  assert.equal(lifecycle.sessionIsDeclaredShown([], 'a'), false);
  assert.equal(lifecycle.sessionIsDeclaredShown(null, 'a'), false);
});

test('_sessionLifecycleView computes isActiveTab from _sessionIsDeclaredShown', () => {
  const serverPath = path.join(root, 'server.js');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const view = extractFunctionSource(server, '_sessionLifecycleView', { sourcePath: serverPath }).text;
  assert.match(view, /isActiveTab:\s*!!\(session\?\.id && _sessionIsDeclaredShown\(session\.id\)\)/,
    'park protection asks what the user has open, not who receives frames');
  assert.doesNotMatch(view, /isActiveTab:[^\n]*_sessionHasViewer/,
    'the viewer-membership form must not remain in the park view');
  const helper = extractFunctionSource(server, '_sessionIsDeclaredShown', { sourcePath: serverPath }).text;
  assert.match(helper, /wsLifecycleApi\.sessionIsDeclaredShown\(wss\.clients, id\)/,
    'the server helper delegates to the exported pure predicate (no new require)');
});
