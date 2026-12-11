'use strict';

// Repurposed
// from the retired client-visibility contradiction/expiry resolver (lib/client-visibility.js,
// deleted -- the server infers nothing about a client any more). A keyframe request or a
// keystroke for a session the socket is not currently viewing is a client bug, not a refusal:
// the server adds the session to ws.viewing, serves the request, and records the bug via a
// 'view-implied' diagnostic so it stays visible. Drives the REAL lib/ws/state-sync.js
// handleKeyframeReq (see tests/state-sync-nack-telemetry.test.js for why server.js/live
// sockets are never required in these tests) plus a source-shape pin for the input half
// (server.js's _handleInputPrepared, which is not separately exported).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const stateSync = require('../lib/ws/state-sync');

const root = path.join(__dirname, '..');

// server.js's viewer-push helpers, evaluated from their REAL source over an
// injected wss/sessions/headlessWorker (server.js itself is never required in unit tests), so a
// keyframe-req's implied view can be asserted all the way to the worker's set-viewing post.
function _serverFunctionSource(server, name) {
  const start = server.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in server.js`);
  const braceStart = server.indexOf(') {', start) + 2; // the body brace, past any destructured params
  let depth = 0;
  for (let i = braceStart; i < server.length; i += 1) {
    if (server[i] === '{') depth += 1;
    else if (server[i] === '}' && --depth === 0) return server.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
// Server.js registers its host-replaced listener as an
// inline arrow function, so _serverFunctionSource (which needs `function name(`) cannot slice it. Take the
// arrow EXPRESSION itself -- from just past the marker to the brace-balanced end of its body -- so a test
// can call the real listener body over the injected helpers.
function _serverArrowHandlerSource(server, marker) {
  const at = server.indexOf(marker);
  assert.notEqual(at, -1, `${marker} must exist in server.js`);
  const arrow = server.indexOf('=>', at);
  assert.notEqual(arrow, -1, `${marker} must be an arrow function`);
  const braceStart = server.indexOf('{', arrow);
  assert.notEqual(braceStart, -1, `${marker} must have a block body`);
  let depth = 0;
  for (let i = braceStart; i < server.length; i += 1) {
    if (server[i] === '{') depth += 1;
    else if (server[i] === '}' && --depth === 0) return server.slice(at + marker.length, i + 1);
  }
  throw new Error(`unterminated handler after ${marker}`);
}
function loadServerViewing({ clients = [], sessionIds = ['s1'], sessions: sessionMap } = {}) {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;
  const names = ['_viewersForSession', '_sendStateSyncVisibility', '_pushViewingToWorker',
    '_forgetViewingKey', '_resyncViewingForSession', '_impliedView'];
  const posted = [];
  const diagnostics = [];
  const body = 'const _stateSyncViewingKeys = new Map();\n'
    + names.map((name) => _serverFunctionSource(server, name)).join('\n')
    + `\nreturn { ${names.join(', ')}, _stateSyncViewingKeys };`;
  // eslint-disable-next-line no-new-func
  const api = new Function('wss', 'sessions', 'headlessWorker', 'recordSessionDiagnostic', 'wsLifecycleApi', body)(
    { clients: new Set(clients) },
    sessionMap || new Map(sessionIds.map((id) => [id, { id }])),
    { postMessage: (msg) => posted.push(msg) },
    (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    require('../lib/ws/lifecycle'),
  );
  return { api, posted, diagnostics };
}

function makeDeps(overrides = {}) {
  return {
    _subscribeStateSyncClient: () => {},
    _noteKeyframeReqDropped: () => {},
    _impliedView: (ws, id, type) => {
      if (!(ws.viewing instanceof Set)) ws.viewing = new Set();
      if (ws.viewing.has(id)) return;
      ws.viewing.add(id);
      overrides.recordSessionDiagnostic?.(id, 'view-implied', { type });
    },
    FRAME_PROTOCOL_V2: 'v2',
    isV2ContentRecoveryConsumed: () => false,
    _requestKeyframeGrant: () => {},
    recordSessionDiagnostic: () => {},
    ...overrides,
  };
}

function makeCtx({ getSession = () => ({ id: 's1' }), viewing } = {}) {
  return {
    ws: {
      clientId: 'client-a',
      socketGeneration: 1,
      viewing: viewing instanceof Set ? viewing : undefined,
      _lastFrameSurfaceEpochBySession: new Map(),
    },
    getSession,
  };
}

test('a keyframe-req from a non-viewing socket is served and records view-implied', () => {
  const grants = [];
  const diagnostics = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const ctx = makeCtx({ viewing: new Set() });
  stateSync.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-1' });

  assert.equal(grants.length, 1, 'the request is served, never refused');
  assert.equal(grants[0].sessionId, 's1');
  assert.ok(ctx.ws.viewing.has('s1'), 'the session is added to ws.viewing');
  const implied = diagnostics.filter((d) => d.event === 'view-implied');
  assert.equal(implied.length, 1);
  assert.deepEqual(implied[0], { sessionId: 's1', event: 'view-implied', details: { type: 'keyframe-req' } });
});

// The implied view runs the REAL gained-view path (lib/ws/lifecycle.js handleView via
// impliedView) -- the worker gets a set-viewing naming this viewer AND the socket is a fan-out
// client of the session. A bare ws.viewing write (the old shape) did neither: one keyframe, then
// every frame suppressed.
test('a keyframe-req from an undeclared session pushes set-viewing with that viewer to the worker', () => {
  const lifecycle = require('../lib/ws/lifecycle');
  const session = { id: 's1', clients: [] };
  const sessionMap = new Map([['s1', session]]);
  const ws = { clientId: 'client-a', socketGeneration: 7, readyState: 1, viewing: new Set(), focused: '', _lastFrameSurfaceEpochBySession: new Map() };
  ws._ctmWsCtx = {
    ws,
    getSession: (id) => sessionMap.get(id),
    send: () => {},
    sessionPaint: { applyVisibleSet(socket, desired) { socket.viewing = new Set(desired); return { added: [], removed: [], rejected: [], skippedRetired: 0 }; } },
  };
  const { api, posted, diagnostics } = loadServerViewing({ clients: [ws], sessions: sessionMap });
  const noop = () => {};
  lifecycle.configure({
    _subscribeStateSyncClient: () => true, _runtimeWorkSnapshotForSession: () => ({}),
    _notifyStateSyncClientDetached: noop, _clearKeyframeFloorTimers: noop, _forgetViewer: noop,
    _handoffGeometryFocusAfterDeparture: () => false, _viewerArbitration: noop, _broadcastViewerRoles: noop,
    _flowOnViewerChange: noop, recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    _stateSyncClientLedger: { noteSubscription: noop }, _lifecycleVisibilityObserved: new Set(),
    _lifecycleVisibilityGrace: new Map(), _cancelGeometryRevokeGrace: noop,
    _revokeTerminalGeometryOwnerForIneligibleViewer: noop, _markLifecycleFocus: noop,
    _pushViewingToWorker: api._pushViewingToWorker, replayParkedGeometryClaim: noop,
  });
  const grants = [];
  stateSync.configure(makeDeps({
    _impliedView: api._impliedView,
    _requestKeyframeGrant: (socket, sessionId) => grants.push(sessionId),
  }));
  stateSync.handleKeyframeReq({ ws, getSession: (id) => sessionMap.get(id) }, { id: 's1', requestToken: 'tok-s1' });

  assert.deepEqual(grants, ['s1'], 'the request is still served');
  assert.ok(ws.viewing.has('s1'));
  assert.ok(session.clients.includes(ws), 'the socket is a fan-out client of the session (deliverable)');
  const setViewing = posted.filter((m) => m.type === 'set-viewing' && m.sessionId === 's1');
  assert.equal(setViewing.length, 1, `expected one set-viewing post, got ${JSON.stringify(posted)}`);
  assert.deepEqual(setViewing[0].viewers, [{ clientId: 'client-a', socketGeneration: 7 }]);
  assert.deepEqual(diagnostics.filter((d) => d.event === 'view-implied'),
    [{ sessionId: 's1', event: 'view-implied', details: { type: 'keyframe-req' } }]);
  // A pseudo-socket with no dispatch ctx (HTTP remote input) implies nothing.
  const pseudo = { auth: {} };
  api._impliedView(pseudo, 's1', 'input');
  assert.equal(pseudo.viewing, undefined);
});

// Shared world for the implied-view path (real lifecycle + real server helpers).
function impliedViewWorld({ readyState = 1 } = {}) {
  const lifecycle = require('../lib/ws/lifecycle');
  const session = { id: 's1', clients: [] };
  const sessionMap = new Map([['s1', session]]);
  const ws = { clientId: 'client-a', socketGeneration: 7, readyState, viewing: new Set(), focused: '' };
  ws._ctmWsCtx = {
    ws, getSession: (id) => sessionMap.get(id), send: () => {},
    sessionPaint: { applyVisibleSet(socket, desired) { socket.viewing = new Set(desired); return { added: [], removed: [], rejected: [], skippedRetired: 0 }; } },
  };
  const { api, posted, diagnostics } = loadServerViewing({ clients: [ws], sessions: sessionMap });
  const subscribes = [];
  const noop = () => {};
  lifecycle.configure({
    _subscribeStateSyncClient: (socket, id, source, opts) => { subscribes.push({ id, source, opts }); return true; },
    _runtimeWorkSnapshotForSession: () => ({}), _notifyStateSyncClientDetached: noop, _clearKeyframeFloorTimers: noop,
    _forgetViewer: noop, _handoffGeometryFocusAfterDeparture: () => false, _viewerArbitration: noop,
    _broadcastViewerRoles: noop, _flowOnViewerChange: noop, recordSessionDiagnostic: noop,
    _stateSyncClientLedger: { noteSubscription: noop }, _lifecycleVisibilityObserved: new Set(),
    _lifecycleVisibilityGrace: new Map(), _cancelGeometryRevokeGrace: noop,
    _revokeTerminalGeometryOwnerForIneligibleViewer: noop, _markLifecycleFocus: noop,
    _pushViewingToWorker: api._pushViewingToWorker, replayParkedGeometryClaim: noop,
  });
  return { api, ws, session, posted, diagnostics, subscribes };
}

test('a socket that closed never becomes an implied viewer', () => {
  const { api, ws, session, posted, diagnostics, subscribes } = impliedViewWorld({ readyState: 3 });
  api._impliedView(ws, 's1', 'input');
  assert.equal(session.clients.includes(ws), false, 'a closed socket never enters session.clients');
  assert.equal(ws.viewing.size, 0);
  assert.equal(subscribes.length, 0);
  assert.equal(posted.length, 0);
  assert.equal(diagnostics.length, 0);
});

test('a terminal-bootstrap-implied view posts no worker client-attached', () => {
  const { api, ws, session, subscribes } = impliedViewWorld();
  api._impliedView(ws, 's1', 'terminal-bootstrap', { skipWorkerAttach: true });
  assert.ok(session.clients.includes(ws), 'still a deliverable viewer');
  assert.deepEqual(subscribes, [{ id: 's1', source: 'view', opts: { skipWorkerAttach: true } }],
    'the subscribe carries skipWorkerAttach, so _notifyStateSyncClientAttached never fires');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;
  assert.match(server, /_impliedView\(ws, request\.id, 'terminal-bootstrap', \{ skipWorkerAttach: true, markShown: request\.focused === true \}\)/);
  // An ordinary implied view (input / keyframe-req) keeps the worker attach.
  const other = impliedViewWorld();
  other.api._impliedView(other.ws, 's1', 'input');
  assert.deepEqual(other.subscribes[0].opts, {});
});

test('a forgotten viewer key re-posts an UNCHANGED viewer set after a recreate', () => {
  const ws = { clientId: 'client-b', socketGeneration: 3, readyState: 1, viewing: new Set(['s1']) };
  const { api, posted } = loadServerViewing({ clients: [ws], sessionIds: ['s1'] });
  api._pushViewingToWorker();
  assert.equal(posted.length, 1, 'first push posts the set');
  api._pushViewingToWorker();
  assert.equal(posted.length, 1, 'an unchanged set is deduped');
  // Destroy wiped the worker's viewer state; the same-id recreate must be told again.
  api._resyncViewingForSession('s1');
  assert.equal(posted.length, 2, 'resync after forget re-posts the unchanged set');
  assert.deepEqual(posted[1], { type: 'set-viewing', sessionId: 's1', viewers: [{ clientId: 'client-b', socketGeneration: 3 }] });
  api._forgetViewingKey('s1');
  assert.equal(api._stateSyncViewingKeys.has('s1'), false);
});

// A handoff successor starts with an EMPTY viewer
// set, but an unchanged viewer set is swallowed by the _stateSyncViewingKeys dedupe. The host-replaced
// listener is what breaks the tie: it forgets the moved sessions' keys and pushes again. The meta-assertion
// (a bare push after the first, with the key cached, posts nothing) is the bug this listener exists to fix.
test('the host-replaced listener re-posts an UNCHANGED viewer set to the handoff successor', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const handler = _serverArrowHandlerSource(server, "sessionHostManager.on('host-replaced', ");
  const ws = { clientId: 'client-b', socketGeneration: 3, readyState: 1, viewing: new Set(['s1']) };
  const { api, posted } = loadServerViewing({ clients: [ws], sessionIds: ['s1'] });
  // eslint-disable-next-line no-new-func
  const onHostReplaced = new Function('_forgetViewingKey', '_pushViewingToWorker', `return (${handler});`)(
    api._forgetViewingKey, api._pushViewingToWorker,
  );

  api._pushViewingToWorker();
  assert.equal(posted.length, 1, 'the first push posts the set and caches its key');
  // Meta-assertion: with the key still cached, a push alone posts NOTHING -- the successor is never told.
  api._pushViewingToWorker();
  assert.equal(posted.length, 1, 'an unchanged set is deduped: without forgetting the key, no post happens');

  onHostReplaced({ sessionIds: ['s1'] });
  assert.equal(posted.length, 2, 'host-replaced forgets the moved key, so the unchanged set is re-posted');
  assert.deepEqual(posted[1], { type: 'set-viewing', sessionId: 's1', viewers: [{ clientId: 'client-b', socketGeneration: 3 }] });
  assert.equal(api._stateSyncViewingKeys.has('s1'), true, 'the re-post re-caches the key');

  api._pushViewingToWorker();
  assert.equal(posted.length, 2, 'the re-cached unchanged set is deduped again');
});

test('_destroySession, host-exit and the create path all invalidate the viewer key', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;
  assert.match(_serverFunctionSource(server, '_destroySession'), /_forgetViewingKey\(sessionId\)/);
  const hostExit = server.slice(server.indexOf("sessionHostManager.on('host-exit'"), server.indexOf("sessionHostManager.on('host-exit'") + 600);
  assert.match(hostExit, /_stateSyncViewingKeys\.clear\(\)/);
  // The handoff successor path -- the listener must exist and forget the moved keys.
  const hostReplacedAt = server.indexOf("sessionHostManager.on('host-replaced'");
  assert.notEqual(hostReplacedAt, -1, "server.js must register a 'host-replaced' listener");
  const hostReplaced = server.slice(hostReplacedAt, hostReplacedAt + 400);
  assert.match(hostReplaced, /_forgetViewingKey\(id\)/, 'the host-replaced listener must forget the moved sessions\' keys');
  assert.match(hostReplaced, /_pushViewingToWorker\(\)/, 'and re-post them to the successor');
  const provider = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'session-create', 'provider-process.js')));
  assert.match(provider, /_resyncViewingForSession\(id\)/);
});

// The terminal-delivery follow-ups: the
// PTY's own onExit already executes an armed geometry-revoke grace so it never
// outlives the process it guarded -- but _destroySession can run without ever reaching onExit
// (a pooled/hosted destroy, or a session with no live PTY at all), leaving the grace to fire
// later against an id `sessions` no longer has. _destroySession executes any armed
// grace itself, BEFORE `sessions.delete` -- after the delete, _revokeTerminalGeometryOwnerNow's
// `sessions.get(sessionId)` guard would find no session to act on and silently no-op.
test('_destroySession executes an armed geometry-revoke grace before sessions.delete', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;
  const body = _serverFunctionSource(server, '_destroySession');
  const graceCallIdx = body.indexOf('_executeGeometryRevokeGraceForSession(sessionId)');
  const deleteIdx = body.indexOf('sessions.delete(sessionId)');
  assert.ok(graceCallIdx >= 0, '_destroySession must execute the armed geometry-revoke grace');
  assert.ok(deleteIdx >= 0, '_destroySession must delete the session');
  assert.ok(graceCallIdx < deleteIdx,
    'the grace must execute before the session is deleted -- executing after finds no session to revoke against');
});

test('a keyframe-req from an already-viewing socket never records view-implied', () => {
  const grants = [];
  const diagnostics = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const ctx = makeCtx({ viewing: new Set(['s1']) });
  stateSync.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-2' });

  assert.equal(grants.length, 1);
  assert.equal(diagnostics.filter((d) => d.event === 'view-implied').length, 0);
});

test('a keyframe-req for an unknown session is dropped, never added to ws.viewing', () => {
  const dropped = [];
  stateSync.configure(makeDeps({
    getSession: () => undefined,
    _noteKeyframeReqDropped: (sessionId, ws, reason) => dropped.push({ sessionId, reason }),
  }));
  const ctx = makeCtx({ getSession: () => undefined, viewing: new Set() });
  stateSync.handleKeyframeReq(ctx, { id: 'unknown', requestToken: 'tok-3' });

  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].reason, 'unknown-session');
  assert.equal(ctx.ws.viewing.size, 0);
});

test('ws.viewing is the only per-socket view-set field a keyframe-req\'s implied view writes', () => {
  stateSync.configure(makeDeps());
  const ctx = makeCtx({ viewing: new Set() });
  stateSync.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-4' });
  assert.ok(ctx.ws.viewing.has('s1'));
});

// Input half (server.js's _handleInputPrepared is not separately exported -- source-shape pin,
// same pattern tests/create-subscribe-race.test.js uses for handleCreate). The implied-view
// behavior is shared with the terminal-bootstrap route through one _impliedView(ws, id, type)
// helper (also pinned here) rather than duplicated inline at each call site.
test('_handleInputPrepared adds an implied view for input via the shared _impliedView helper', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '') /* moved _handleInputPrepared */;
  const fnStart = server.indexOf('async function _handleInputPrepared(ws, msg, existingInput, options = {}) {');
  assert.notEqual(fnStart, -1, '_handleInputPrepared must exist');
  const body = server.slice(fnStart, fnStart + 1200);
  assert.match(body, /_impliedView\(ws, msg\.id, 'input'\)/);
});

test("_impliedView runs the declared-view gain path (never a bare ws.viewing write) and records view-implied", () => {
  const body = _serverFunctionSource(require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */, '_impliedView');
  assert.match(body, /wsLifecycleApi\.impliedView\(ws\._ctmWsCtx, id, options\)/);
  assert.doesNotMatch(body, /ws\.viewing\.add\(/);
  assert.match(body, /recordSessionDiagnostic\(id, 'view-implied', \{ type \}\)/);
});

test('handleTerminalBootstrap also implies view through the same helper (bootstrap IS a view request)', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;
  const fnStart = server.indexOf('function handleTerminalBootstrap(ws, msg) {');
  assert.notEqual(fnStart, -1, 'handleTerminalBootstrap must exist');
  const braceStart = server.indexOf('{', fnStart);
  let depth = 0, end = -1;
  for (let i = braceStart; i < server.length; i++) {
    if (server[i] === '{') depth++;
    else if (server[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.notEqual(end, -1, 'unterminated handleTerminalBootstrap');
  const body = server.slice(fnStart, end);
  assert.match(body, /_impliedView\(ws, request\.id, 'terminal-bootstrap', \{ skipWorkerAttach: true, markShown: request\.focused === true \}\)/);
});
