'use strict';

// LIVE INCIDENT 19:53 (c0de0015): the client re-sent its session inventory for a
// tab whose socket already held a live route on the session. `handleTerminalBootstrap`
// treated that re-bootstrap exactly like a departure: `_detachTerminalBootstrapSocket`
// dispatched `viewer-disconnected` into the attachment aggregate, which silently wiped the
// tab's geometry lease, primary role, and measured dims -- ten seconds later a role
// broadcast with no electable primary told every viewer 'secondary', locking input.
//
// Fix: a bootstrap from an ALREADY-ATTACHED socket (session.clients includes it AND
// sessionAttachmentAuthority still reports it subscribed) is a route reset, not a
// departure -- only the worker-side route posts 'client-detached'; attachment authority,
// session.clients membership, and the geometry lease/primary/dims are left untouched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { parseTerminalBootstrapRequest } = require('../lib/terminal-bootstrap');
const { normalizeSnapshotScrollbackRows } = require('../lib/terminal-snapshot-options');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionAttachmentAuthority } = require('../lib/session-runtime/attachment-authority');
const { createSessionGeometryAuthority } = require('../lib/session-runtime/geometry-authority');
const {
  createSessionGeometryAuthorityAdapter,
} = require('../lib/session-runtime/geometry-authority-adapter');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;

function sliceFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const paramsOpen = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsClose = -1;
  for (let index = paramsOpen; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    if (source[index] === ')') {
      paramsDepth -= 1;
      if (paramsDepth === 0) {
        paramsClose = index;
        break;
      }
    }
  }
  assert.notEqual(paramsClose, -1, `unterminated parameters for ${name}`);
  const brace = source.indexOf('{', paramsClose);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

const pendingTimers = new Set();

test.afterEach(() => {
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
});

function buildHarness() {
  const registry = createSessionRuntimeRegistry();
  const attachmentRegistry = createSessionAttachmentRegistry({ registry });
  const sessionAttachmentAuthority = createSessionAttachmentAuthority({ attachmentRegistry });
  const geometryAuthority = createSessionGeometryAuthority({ registry });
  const sessionGeometry = createSessionGeometryAuthorityAdapter({ authority: geometryAuthority });

  const recorded = {
    viewerRoles: [], // { ws, role }
    sendFailed: [],
    diagnostics: [],
    workerIpcErrors: [],
  };

  const sessions = new Map();
  const headlessWorker = {
    posts: [],
    postMessage(msg) { this.posts.push(msg); },
    on() {},
    off() {},
  };

  const policy = {
    focusOwnerEnabled: true,
    hysteresisEnabled: true,
    gridProvenance: true,
    mayHoldFocus: (row) => row.source === 'measured',
    staleOwnerDecision: () => ({ allowed: true, reason: 'eligible' }),
  };

  function _viewerArbitration(session, sessionId) {
    return sessionGeometry.arbitrate(session, sessionId, policy);
  }

  function _wsSend(ws, payload) {
    if (payload && payload.type === 'viewer-role') {
      recorded.viewerRoles.push({ ws, role: payload.role });
    }
    return true;
  }

  function _notifyViewerRole(ws, sessionId, role) {
    _wsSend(ws, { type: 'viewer-role', id: sessionId, role });
  }

  function _broadcastViewerRoles(session, sessionId) {
    const arb = _viewerArbitration(session, sessionId);
    if (arb.primaryWs) _notifyViewerRole(arb.primaryWs, sessionId, 'primary');
    for (const v of arb.secondaries) _notifyViewerRole(v.ws, sessionId, 'secondary');
  }

  const context = {
    module: { exports: null },
    _replayRestoreWakeVerdict() {},
    console,
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      pendingTimers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      pendingTimers.delete(timer);
      clearTimeout(timer);
    },
    parseTerminalBootstrapRequest,
    // Reload regression: handleTerminalBootstrap's
    // serialize-bootstrap post now reads the normalized client scrollback cap instead of a
    // hardcoded 0 -- provide the real helper so this sandboxed extraction resolves it.
    normalizeSnapshotScrollbackRows,
    sessions,
    sessionAttachmentAuthority,
    sessionGeometry,
    sessionPaint: { reapplyForAttach() {} },
    headlessWorker,
    isSubscribed: (client, sessionId) => sessionAttachmentAuthority.isSubscribed(client, sessionId),
    isMemdaLikeSession: () => false,
    _stateSyncSessionIsVisible: () => true,
    _restoreWindowPending: () => false,
    _retainRestoreAwaitingSocket() {},
    _maybeAutoStartDeferredRestore() {},
    _recordClientAttachDiagnostic() {},
    _terminalBootstrapGatesFor(ws) {
      if (!ws._terminalBootstrapGates) ws._terminalBootstrapGates = new Map();
      return ws._terminalBootstrapGates;
    },
    _terminalProcessGeneration: () => 1,
    _armTerminalBootstrapGateDeadline(ws, id, gate, phase) { gate.phase = phase; },
    _clearTerminalBootstrapGate() {},
    TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS: 60000,
    CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS: 60000,
    TERMINAL_BOOTSTRAP_ACK_TIMEOUT_MS: 60000,
    TERMINAL_BOOTSTRAP_INSTALL_TIMEOUT_MS: 60000,
    TERMINAL_BOOTSTRAP_FLUSH_TIMEOUT_MS: 60000,
    _notifyStateSyncClientAttached() {},
    _forgetViewer() {},
    _viewerArbitration,
    _broadcastViewerRoles,
    _flowOnViewerChange() {},
    _handoffGeometryFocusAfterDeparture() { return false; },
    recordSessionDiagnostic(sessionId, event, details) {
      recorded.diagnostics.push({ sessionId, event, details });
    },
    _reportWorkerIpc(kind, error, sessionId) {
      recorded.workerIpcErrors.push({ kind, error, sessionId });
    },
    _sendTerminalBootstrapFailed(ws, id, reason, retryable = true) {
      recorded.sendFailed.push({ ws, id, reason, retryable });
      return true;
    },
    truncateBootstrapAnsi: (data, cb) => cb(data),
    composeTerminalBootstrapResult: () => ({ type: 'terminal-bootstrap-result' }),
    // Warm-switch geometry claim convergence: _subscribeStateSyncClient
    // now replays any geometry claim parked for this (ws, sessionId) after a successful
    // subscribe. This harness has no parked-claim scenario, so a no-op stub is enough.
    sessionGeometryAuthorityHandler: { replayParkedGeometryClaim() {} },
    // Terminal deliveries contract simplification: handleTerminalBootstrap
    // implies view for its socket the same way an input/keyframe-req does -- this harness has
    // no ws.viewing assertions of its own, so a minimal real implementation (not a no-op) is
    // enough to keep it faithful to production without pulling in the rest of server.js.
    _impliedView(ws, id) {
      if (!ws || !id) return;
      if (!(ws.viewing instanceof Set)) ws.viewing = new Set();
      ws.viewing.add(id);
    },
  };
  vm.createContext(context);

  const source = [
    sliceFunction(server, 'isSubscribed'),
    sliceFunction(server, '_postWorkerClientDetached'),
    sliceFunction(server, '_notifyStateSyncClientDetached'),
    sliceFunction(server, '_subscribeStateSyncClient'),
    sliceFunction(server, '_detachTerminalBootstrapSocket'),
    sliceFunction(server, 'handleTerminalBootstrap'),
    'module.exports = { handleTerminalBootstrap, _detachTerminalBootstrapSocket, _notifyStateSyncClientDetached, _postWorkerClientDetached, _subscribeStateSyncClient, isSubscribed };',
  ].join('\n\n');

  vm.runInContext(source, context);

  return { ...context.module.exports, sessions, headlessWorker, sessionAttachmentAuthority, sessionGeometry, recorded };
}

function socket(clientId, socketGeneration = 1831742233289729) {
  return { readyState: 1, clientId, socketGeneration, send() {} };
}

test('re-bootstrap on an already-attached socket keeps geometry authority (route reset, not departure)', () => {
  const harness = buildHarness();
  const { sessions, sessionAttachmentAuthority, sessionGeometry, headlessWorker, recorded } = harness;
  const id = 'sess-live';
  const A = socket('a210611e');
  const session = { id, clients: [], ptyProcess: {}, _exited: false };
  sessions.set(id, session);

  // Preconditions: A is a fully live viewer holding the lease and primary role.
  assert.equal(sessionAttachmentAuthority.subscribe(A, id, { source: 'test' }), true);
  sessionGeometry.recordDimensions(A, id, 203, 47, 'measured');
  sessionGeometry.commitLease(session, id, {
    clientId: 'a210611e', socketGeneration: A.socketGeneration, ownerGeneration: 1,
    measurementId: 1, layoutEpoch: 1, cols: 203, rows: 47, claimedAtMs: Date.now(),
  });
  sessionGeometry.selectPrimary(id, A, Date.now());
  session.clients.push(A);

  assert.equal(sessionGeometry.lease(session, id).clientId, 'a210611e');
  assert.equal(sessionGeometry.focusClient(session, id), A);
  assert.equal(sessionGeometry.dimensions(A, id).source, 'measured');

  harness.handleTerminalBootstrap(A, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 5, knownProcessGeneration: 0,
  });

  assert.equal(sessionGeometry.lease(session, id).clientId, 'a210611e', 'lease must survive a re-bootstrap of an already-attached socket');
  assert.equal(sessionGeometry.focusClient(session, id), A, 'primary/focus must survive');
  assert.deepEqual(
    { cols: sessionGeometry.dimensions(A, id).cols, rows: sessionGeometry.dimensions(A, id).rows, source: sessionGeometry.dimensions(A, id).source },
    { cols: 203, rows: 47, source: 'measured' },
  );
  assert.equal(session.clients.includes(A), true);
  assert.equal(harness.isSubscribed(A, id), true);
  assert.equal(recorded.viewerRoles.some(r => r.ws === A), false, 'no viewer-role message sent to A');

  const clientDetachedPosts = headlessWorker.posts.filter(p => p.type === 'client-detached');
  assert.equal(clientDetachedPosts.length, 1, 'exactly one client-detached post (worker-side route reset retained)');
  assert.equal(clientDetachedPosts[0].clientId, 'a210611e');
  const reservationPosts = headlessWorker.posts.filter(p => p.type === 'serialize-bootstrap');
  assert.equal(reservationPosts.length, 1, 'exactly one terminal-bootstrap reservation posted');

  const gate = A._terminalBootstrapGates.get(id);
  assert.ok(gate, 'gate must be armed');
  assert.equal(gate.provisionalAttached, false, 'a re-bootstrap of an already-live socket must not mark provisional attachment');
});

test('first attach (not previously subscribed) is unchanged: attaches and marks provisional', () => {
  const harness = buildHarness();
  const { sessions } = harness;
  const id = 'sess-live-2';
  const B = socket('b310722f', 42);
  const session = { id, clients: [], ptyProcess: {}, _exited: false };
  sessions.set(id, session);

  assert.equal(harness.isSubscribed(B, id), false);
  assert.equal(session.clients.includes(B), false);

  harness.handleTerminalBootstrap(B, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0,
  });

  assert.equal(session.clients.includes(B), true);
  assert.equal(harness.isSubscribed(B, id), true);
  const gate = B._terminalBootstrapGates.get(id);
  assert.ok(gate);
  assert.equal(gate.provisionalAttached, true, 'first attach still marks provisional so a failed handshake detaches cleanly');
});
