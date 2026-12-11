'use strict';

// repurposed from the retired effective-visibility union (lib/state-sync/effective-visibility.js,
// deleted along with the visible/background claim-only union it computed). Drives the REAL
// lib/ws/lifecycle.js handleView (via dispatchWs, not a re-implementation) and asserts its
// gained/lost side effects: attach on gain, detach-side-effects on lose, ws.viewing/ws.focused
// as the single per-socket truth, and _pushViewingToWorker posting only when a session's viewer
// set actually changed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');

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

test('handleView: gained ids attach (session.clients) and set ws.viewing/ws.focused', async () => {
  const attached = [];
  lifecycle.configure(makeDeps({
    _subscribeStateSyncClient: (ws, id) => { attached.push(id); return true; },
  }));
  lifecycle.register();
  const sessions = new Map([['s1', makeSession('s1')], ['s2', makeSession('s2')]]);
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  const handled = await dispatchWs(ctx, { type: 'view', ids: ['s1', 's2'], activeId: 's1', reason: 'activate' });
  assert.equal(handled, true);
  assert.deepEqual(attached.sort(), ['s1', 's2']);
  assert.ok(ws.viewing instanceof Set);
  assert.deepEqual([...ws.viewing].sort(), ['s1', 's2']);
  assert.equal(ws.focused, 's1');
  assert.ok(sessions.get('s1').clients.includes(ws));
  assert.ok(sessions.get('s2').clients.includes(ws));
});

test('handleView: lost ids run detach side effects and are removed from session.clients', async () => {
  const detached = [];
  const headlessWorker = makeHeadlessWorker();
  lifecycle.configure(makeDeps({
    _notifyStateSyncClientDetached: (id) => detached.push(id),
    headlessWorker,
  }));
  const sessions = new Map([['s1', makeSession('s1')]]);
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);
  sessions.get('s1').clients.push(ws);

  await dispatchWs(ctx, { type: 'view', ids: ['s1'], activeId: 's1', reason: 'activate' });
  assert.ok(ws.viewing.has('s1'));

  await dispatchWs(ctx, { type: 'view', ids: [], activeId: '', reason: 'close' });
  assert.equal(ws.viewing.size, 0);
  assert.equal(ws.focused, '');
  assert.deepEqual(detached, ['s1']);
  assert.equal(sessions.get('s1').clients.includes(ws), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(headlessWorker.serializeRequests.length, 1);
  assert.equal(headlessWorker.messageListenerCount(), 0);
});

test('handleView: ids for sessions the server does not know about are pruned', async () => {
  lifecycle.configure(makeDeps());
  const sessions = new Map([['s1', makeSession('s1')]]);
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  await dispatchWs(ctx, { type: 'view', ids: ['s1', 'ghost'], activeId: 'ghost', reason: 'activate' });
  assert.deepEqual([...ws.viewing], ['s1']);
  assert.equal(ws.focused, '', 'a pruned activeId never becomes focused');
});

test('handleView: never NACKs -- always returns void/undefined, no error response sent', async () => {
  const sent = [];
  lifecycle.configure(makeDeps());
  const sessions = new Map();
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = { ...makeCtx(ws, sessions), send: (payload) => sent.push(payload) };

  await dispatchWs(ctx, { type: 'view', ids: ['unknown'], activeId: 'unknown', reason: 'activate' });
  assert.equal(sent.length, 0);
  assert.equal(ws.viewing.size, 0);
});

test('handleView: records exactly one "view" diagnostic per call with gained/lost counts and reason', async () => {
  const diagnostics = [];
  lifecycle.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const sessions = new Map([['s1', makeSession('s1')], ['s2', makeSession('s2')]]);
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  await dispatchWs(ctx, { type: 'view', ids: ['s1'], activeId: 's1', reason: 'activate' });
  await dispatchWs(ctx, { type: 'view', ids: ['s2'], activeId: 's2', reason: 'split' });

  const views = diagnostics.filter((d) => d.event === 'view');
  assert.equal(views.length, 2);
  assert.equal(views[0].details.gained, 1);
  assert.equal(views[0].details.lost, 0);
  assert.equal(views[0].details.reason, 'activate');
  assert.equal(views[1].details.gained, 1);
  assert.equal(views[1].details.lost, 1);
  assert.equal(views[1].details.reason, 'split');
});

test('a view touching no known session records no \'\' row; pruned unknown ids are counted', async () => {
  const diagnostics = [];
  lifecycle.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const sessions = new Map([['s1', makeSession('s1')]]);
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, sessions);

  await dispatchWs(ctx, { type: 'view', ids: [], activeId: '', reason: 'socket-open' });
  await dispatchWs(ctx, { type: 'view', ids: ['ghost'], activeId: 'ghost', reason: 'activate' });
  assert.equal(diagnostics.filter((d) => d.event === 'view').length, 0, 'no session to hang the row on -> no row');

  await dispatchWs(ctx, { type: 'view', ids: ['s1', 'ghost'], activeId: 's1', reason: 'activate' });
  await dispatchWs(ctx, { type: 'view', ids: [], activeId: '', reason: 'close' });
  const views = diagnostics.filter((d) => d.event === 'view');
  assert.deepEqual(views.map((v) => v.sessionId), ['s1', 's1'], 'a lost-only declaration hangs on the dropped id');
  assert.equal(views[0].details.pruned, 1);
  assert.equal(views[1].details.lost, 1);
  assert.ok(views.every((v) => v.sessionId !== ''));
});

test('no old subscribe/unsubscribe/set-visible handlers remain registered', async () => {
  lifecycle.configure(makeDeps());
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const ctx = makeCtx(ws, new Map());
  for (const type of ['subscribe', 'unsubscribe', 'set-visible']) {
    const handled = await dispatchWs(ctx, { type, id: 's1' });
    assert.equal(handled, false, `${type} must not be a registered WS type any more`);
  }
});

// wiring: server.js's worker push is the single writer of the 'set-viewing' IPC message and
// only posts when a session's viewer set actually changed (source-shape -- server.js is not
// require()-able in a unit test: module-scope side effects boot real listeners).
test('wiring: server.js posts set-viewing (not set-visibility) and skips unchanged viewer sets', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(server, /type: 'set-viewing', sessionId: id, viewers: _viewersForSession\(id\)/);
  assert.doesNotMatch(server, /type: 'set-visibility'/);
  const fnStart = server.indexOf('function _pushViewingToWorker()');
  assert.notEqual(fnStart, -1);
  const body = server.slice(fnStart, fnStart + 700);
  assert.match(body, /_stateSyncViewingKeys\.get\(id\) === key\) continue/, 'unchanged viewer sets must be skipped');
});

// The geometry revoke GRACE is unchanged, so
// the reason the view-loss path passes must be the exact reason the server's grace branch
// matches -- a mismatch silently turns every switch-away into an immediate lease revoke.
test('the view-loss revoke reason is the one the server grace branch defers', () => {
  const lifecycleSrc = fs.readFileSync(path.join(root, 'lib', 'ws', 'lifecycle.js'), 'utf8');
  const m = lifecycleSrc.match(/_revokeTerminalGeometryOwnerForIneligibleViewer\(ctx\.ws, id, '([^']+)'\)/);
  assert.ok(m, '_viewLoseId must revoke with a literal reason');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('function _revokeTerminalGeometryOwnerForIneligibleViewer(');
  const body = server.slice(start, server.indexOf('\n}\n', start));
  assert.match(body, new RegExp(`if \\(reason === '${m[1]}'\\) \\{`), `grace branch must match '${m[1]}'`);
  assert.match(body, /_geometryRevokeGraceTracker\.defer\(/);
});

// Dropping an OWNED session from the view runs the 'view-hidden' grace
// revoke FIRST; when it defers, the immediate departure handoff (which revokes the lease at once)
// must not run -- a quick switch back keeps ownerGeneration. When it does not defer (not the
// owner), the departure handoff runs as before. The expiry-side handoff lives in server.js.
test('a view drop defers the geometry revoke (grace) and skips the immediate handoff', async () => {
  for (const deferred of [true, false]) {
    const calls = [];
    lifecycle.configure(makeDeps({
      _revokeTerminalGeometryOwnerForIneligibleViewer: (socket, id, reason) => { calls.push(`revoke:${reason}`); return deferred; },
      _handoffGeometryFocusAfterDeparture: () => { calls.push('handoff'); return true; },
      _notifyStateSyncClientDetached: () => calls.push('detach'),
    }));
    const sessions = new Map([['s1', makeSession('s1')]]);
    const ws = { clientId: 'c1', socketGeneration: 1 };
    const ctx = makeCtx(ws, sessions);
    await dispatchWs(ctx, { type: 'view', ids: ['s1'], activeId: 's1', reason: 'activate' });
    calls.length = 0;
    await dispatchWs(ctx, { type: 'view', ids: [], activeId: '', reason: 'switch-away' });
    assert.deepEqual(calls, deferred ? ['revoke:view-hidden'] : ['revoke:view-hidden', 'handoff', 'detach'],
      `deferred=${deferred}: grace first; the immediate handoff + detach (which clears the aggregate owner) only when nothing was deferred`);
  }
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('function _onGeometryRevokeGraceExecute(');
  const body = server.slice(start, server.indexOf('\n}\n', start));
  assert.match(body, /_revokeTerminalGeometryOwnerNow\(ws, sessionId, reason/);
  assert.match(body, /session\.clients\.includes\(ws\)[\s\S]*_handoffGeometryFocusAfterDeparture\(session, sessionId, ws, reason\)/,
    'grace expiry runs the deferred departure handoff for a socket that left the view');
  assert.match(body, /_notifyStateSyncClientDetached\(sessionId, ws/, 'and the deferred detach');
});
