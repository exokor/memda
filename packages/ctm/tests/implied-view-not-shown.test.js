'use strict';

// an IMPLIED view never marks its id SHOWN.
//
// The failure: a session cap refused a resume because many live sessions carried the `active-tab`
// park protection while none of them were on screen. `impliedView` ran the full gained-view path for a
// keystroke / keyframe-req / terminal-bootstrap that named a session the socket never declared, and
// `handleView` unioned `nextVisible` into `declaredShownIds` — the one field park protection reads
// (`sessionIsDeclaredShown` -> `_sessionLifecycleView.isActiveTab`). The hub's browser-reconnect
// `session-inventory` fan-out makes one implied viewer per tab, which is how those viewers appear.
//
// The rule pinned here: for an implied call, `shown` is the ids the socket ALREADY declared (a
// hidden window's layout is never erased) plus the implied id ONLY when the caller said it is really
// on screen (`options.markShown`, wired from `request.focused` in lib/terminal-attach-geometry.js).
// A real `view` frame (no `options.impliedId`) is unchanged.
//
// are driven through the REAL production chain — lib/terminal-attach-geometry.js
// `handleTerminalBootstrap` -> `_impliedView` (the server/parts/27-state-sync.js delegate) ->
// lib/ws/lifecycle.js `impliedView` -> `handleView` — so the `request.focused` -> `markShown` wiring
// is exercised, not asserted from source text.
//
// Hermetic: injected deps only; no db.js / server.js, no socket, no timers left armed.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');
const attachGeometry = require('../lib/terminal-attach-geometry');
const { parseTerminalBootstrapRequest } = require('../lib/terminal-bootstrap');

function noop() {}

// WsRouter rejects a duplicate type registration, so register() runs once per process (the same
// convention as tests/view-window-hidden.test.js / tests/lifecycle-wake-refusal.test.js).
let registered = false;
function ensureRegistered() {
  if (!registered) { lifecycle.register(); registered = true; }
}

function makeHeadlessWorker() {
  const messageListeners = new Set();
  return {
    postMessage(message) {
      if (message?.type !== 'serialize') return;
      queueMicrotask(() => {
        for (const listener of messageListeners) {
          listener({ type: 'serialized', requestId: message.requestId, data: '' });
        }
      });
    },
    on(event, listener) { if (event === 'message') messageListeners.add(listener); },
    off(event, listener) { if (event === 'message') messageListeners.delete(listener); },
  };
}

// The lifecycle deps every `view` / implied-view route touches (the shape
// tests/view-window-hidden.test.js already pins). Anything a case does not care about is a no-op.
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

/**
 * A world with LIVE sessions, one hub socket, and the REAL lib/terminal-attach-geometry.js
 * `handleTerminalBootstrap` wired to the real lifecycle implied-view path (the same delegation
 * server/parts/27-state-sync.js `_impliedView` performs).
 */
function makeWorld(ids = ['s1', 's2', 's3', 's4']) {
  const sessions = new Map(ids.map(id => [id, { id, type: 'claude', ptyProcess: {}, clients: [], createdAt: 1 }]));
  const ws = { clientId: 'c1', socketGeneration: 1, readyState: 1, viewing: new Set() };
  const ctx = {
    ws,
    getSession: id => sessions.get(String(id)) || null,
    sessionPaint: {
      applyVisibleSet(socket, desired) {
        socket.viewing = new Set(desired);
        return { added: [], removed: [], rejected: [], skippedRetired: 0 };
      },
    },
    send: noop,
  };
  ws._ctmWsCtx = ctx;
  const gates = new Map();
  attachGeometry.configure({
    parseTerminalBootstrapRequest,
    sessions,
    _restoreWindowPending: () => false,
    isMemdaLikeSession: () => false,
    _terminalBootstrapGatesFor: () => gates,
    isSubscribed: () => false,
    _detachTerminalBootstrapSocket: noop,
    _postWorkerClientDetached: noop,
    _recordClientAttachDiagnostic: noop,
    _subscribeStateSyncClient: () => true,
    _replayRestoreWakeVerdict: noop,
    _impliedView: (socket, id, type, options) => lifecycle.impliedView(socket._ctmWsCtx, id, options),
    _terminalProcessGeneration: () => 1,
    TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS: 60_000,
    _armTerminalBootstrapGateDeadline: noop, // no real timer: the gate deadline is not under test here
    normalizeSnapshotScrollbackRows: () => 0,
    headlessWorker: makeHeadlessWorker(),
  });
  return { sessions, ws, ctx };
}

/** One client `terminal-bootstrap` frame through the real handler (`focused` optional, as on the wire). */
function bootstrap(ws, id, extra = {}) {
  attachGeometry.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, ...extra,
  });
}

const settle = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  lifecycle.configure(makeDeps());
});

// ---------------------------------------------------------------------------------------------
// only implied views declare nothing shown
// ---------------------------------------------------------------------------------------------

test('three implied views (terminal-bootstrap without focused / keyframe-req / input) leave declaredShownIds empty', () => {
  ensureRegistered();
  const { ws, ctx } = makeWorld();

  // terminal-bootstrap with NO focused (what the browser-reconnect session-inventory fan-out sends)
  bootstrap(ws, 's1');
  // keyframe-req, then input: both reach the same shared implied-view path (lib/ws/state-sync.js:726
  // and lib/terminal-input-prepared.js:112 call the identical helper with no options).
  lifecycle.impliedView(ctx, 's2');
  lifecycle.impliedView(ctx, 's3');

  assert.deepEqual([...ws.viewing].sort(), ['s1', 's2', 's3'], 'every implied view still gains its frames');
  for (const id of ['s1', 's2', 's3']) {
    assert.equal(lifecycle.sessionIsDeclaredShown([ws], id), false,
      `${id} is a frame viewer but NOT declared shown — this is the phantom-viewer bug`);
    assert.equal(ws.viewing.has(id), true, `${id} is in ws.viewing (the two sets are independent)`);
  }
  assert.deepEqual([...ws.declaredShownIds], [], 'nothing was ever declared on screen');
});

// ---------------------------------------------------------------------------------------------
// the client's own in-band "this is my active tab"
// ---------------------------------------------------------------------------------------------

test('a terminal-bootstrap with focused:true marks its id shown before any view', () => {
  ensureRegistered();
  const { ws } = makeWorld();

  bootstrap(ws, 's4', { focused: true });

  assert.equal(lifecycle.sessionIsDeclaredShown([ws], 's4'), true,
    'request.focused -> markShown -> declaredShownIds (the active-tab statement the client already sends)');
  assert.deepEqual([...ws.declaredShownIds], ['s4']);
  // The negative control, same code path, one field apart: this is exactly the session-inventory row.
  const other = makeWorld(['s5']).ws;
  bootstrap(other, 's5');
  assert.deepEqual([...other.declaredShownIds], [], 'without focused, nothing is declared shown');
});

// ---------------------------------------------------------------------------------------------
// a real view frame is unchanged
// ---------------------------------------------------------------------------------------------

test('a later real view declaring one id makes exactly that id shown', async () => {
  ensureRegistered();
  const { ws, ctx } = makeWorld();

  bootstrap(ws, 's1');
  lifecycle.impliedView(ctx, 's2');
  bootstrap(ws, 's3');
  assert.deepEqual([...ws.declaredShownIds], [], 'precondition: implied views declared nothing');

  await dispatchWs(ctx, { type: 'view', ids: ['s1'], activeId: 's1' });

  assert.deepEqual([...ws.declaredShownIds], ['s1'], 'a real declaration still unions its own id');
  assert.deepEqual([...ws.viewing], ['s1'], 'and it still releases the ids it stopped showing');
  await settle();
});

// ---------------------------------------------------------------------------------------------
// survives: an implied view never ERASES a hidden window's layout
// ---------------------------------------------------------------------------------------------

test('a hidden window\'s shownIds survive an implied view, which adds nothing of its own', async () => {
  ensureRegistered();
  const { ws, ctx } = makeWorld(['s1', 's2']);

  // A hidden window: frames for nothing, but it still SHOWS s1.
  await dispatchWs(ctx, { type: 'view', ids: [], activeId: '', shownIds: ['s1'], reason: 'window-hidden' });
  assert.deepEqual([...ws.declaredShownIds], ['s1']);
  assert.equal(ws.viewing.size, 0);

  // A keystroke for s2 while hidden: frames for s2, but s1 stays the only shown id and s2 is NOT
  // added (it was never declared on screen).
  lifecycle.impliedView(ctx, 's2');

  assert.deepEqual([...ws.declaredShownIds], ['s1'], 'the hidden window\'s shown set is preserved, not replaced');
  assert.deepEqual([...ws.viewing], ['s2'], 'while the touched session still gets frames');
  await settle();
});
