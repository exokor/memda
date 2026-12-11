'use strict';

// A deferred
// (parked-PTY) session's `terminal-bootstrap` request used to answer 'session-not-live'
// and never start the restore, stranding the client after its one client-side retry.
// `handleTerminalBootstrap` must now kick the deferred restore itself (the same way
// attach/snapshot/reflow already do) and tell the client to wait for liveness instead --
// but only for a focused/visible request, and it must retain the requesting
// socket as a lifecycle listener BEFORE promising 'restore-starting' or the liveness signal
// that promise depends on can never reach it. This first phase is not yet a state-sync
// input route. Memda-like sessions stay out of scope
// -- the revive targets Codex/Claude PTY sessions only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { parseTerminalBootstrapRequest } = require('../lib/terminal-bootstrap');
const { isMemdaLikeSession, shouldAutoStartDeferredRestore } = require('../lib/memda-history-hydration');
const { normalizeSnapshotScrollbackRows } = require('../lib/terminal-snapshot-options');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;

function sliceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `could not find ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadHandleTerminalBootstrap(overrides = {}) {
  const calls = { sendFailed: [], autoStart: [], attachDiagnostic: [], stateSyncSubscribe: [] };
  const context = {
    module: { exports: null },
    _replayRestoreWakeVerdict() {},
    parseTerminalBootstrapRequest,
    normalizeSnapshotScrollbackRows,
    isMemdaLikeSession,
    _sessionHasViewer: overrides.stateSyncSessionIsVisible || (() => false),
    _sendTerminalBootstrapFailed: (ws, id, reason, retryable) => {
      calls.sendFailed.push({ id, reason, retryable });
      return true;
    },
    _maybeAutoStartDeferredRestore: (session, msg, source, ws) => {
      calls.autoStart.push({ session, msg, source, ws });
      return overrides.autoStartReturns !== undefined ? overrides.autoStartReturns : true;
    },
    _recordClientAttachDiagnostic: (session, id, ws) => calls.attachDiagnostic.push({ id, ws }),
    // handleTerminalBootstrap's deferred branch now calls this
    // unconditionally (serving a placeholder's cached snapshot, if any, before replying
    // restore-starting) -- none of these tests care about that frame, so stub it inert.
    sendDeferredRestoreStatus: () => false,
    _subscribeStateSyncClient: (ws, id, source) => {
      calls.stateSyncSubscribe.push({ ws, id, source });
      return true;
    },
    // Never reached in these tests -- every case below returns before the gate machinery.
    _terminalBootstrapGatesFor: () => { throw new Error('gate machinery must not run for a dead PTY'); },
    ...overrides.context,
  };
  context.sessions = overrides.sessions || new Map();
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction(server, 'handleTerminalBootstrap')}\nmodule.exports = handleTerminalBootstrap;`,
    context,
  );
  return { handle: context.module.exports, calls };
}

function focusedWs(id) {
  return { readyState: 1, viewing: new Set([id]) };
}
function backgroundWs() {
  return { readyState: 1, viewing: new Set() };
}

test('a focused deferred session revives instead of answering session-not-live', () => {
  const session = { _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions, autoStartReturns: true });
  const ws = focusedWs('sess-1');
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.equal(calls.autoStart.length, 1, 'autostart is requested exactly once');
  assert.equal(calls.autoStart[0].source, 'terminal-bootstrap');
  assert.equal(calls.autoStart[0].msg.autoStartRestore, true);
  assert.equal(calls.autoStart[0].msg.focused, true);
  assert.equal(calls.autoStart[0].msg.type, 'terminal-bootstrap');
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'restore-starting', retryable: true }]);
});

test('the requesting socket is retained for lifecycle events before restore-starting, without claiming a state-sync route', () => {
  const session = { _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({
    sessions, autoStartReturns: true,
    context: {
      // Fails the test if restore-starting is sent before the client subscription happened.
      _sendTerminalBootstrapFailed: (ws, id, reason, retryable) => {
        assert.ok(session.clients.includes(ws), 'ws must already be a session client when restore-starting is sent');
        calls.sendFailed.push({ id, reason, retryable });
        return true;
      },
    },
  });
  const ws = focusedWs('sess-1');
  assert.equal(session.clients.includes(ws), false, 'not yet subscribed before the request');
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });
  assert.equal(session.clients.includes(ws), true);
  assert.deepEqual(calls.attachDiagnostic, [{ id: 'sess-1', ws }]);
  assert.equal(calls.stateSyncSubscribe.length, 0,
    'deferred restore-starting is lifecycle reachability, not input-route authority');

  // A second terminal-bootstrap request from the SAME socket while still deferred must not
  // double-push it onto session.clients.
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });
  assert.equal(session.clients.filter(c => c === ws).length, 1, 'no double subscription');
});

test('an already-restoring session also retains the requesting lifecycle listener', () => {
  const session = { _restoreDeferred: true, _restoreStarting: true, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions });
  const ws = focusedWs('sess-1');
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.equal(calls.autoStart.length, 0, 'no second autostart while one is already in flight');
  assert.equal(session.clients.includes(ws), true, 'socket subscribed so it can hear session-wake-ready');
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'restore-starting', retryable: true }]);
});

test('a background (non-visible) deferred session never autostarts or retains the socket', () => {
  const session = { _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions, stateSyncSessionIsVisible: () => false });
  const ws = backgroundWs();
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.equal(calls.autoStart.length, 0, 'a background id must not force-start a restore');
  assert.equal(session.clients.includes(ws), false);
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'session-not-live', retryable: false }]);
});

test('session-inventory fan-out (up to 128 ids) autostarts only the one visible deferred id', () => {
  const rows = [
    { id: 'bg-1', _restoreDeferred: true, ptyProcess: null, type: 'claude', clients: [] },
    { id: 'visible', _restoreDeferred: true, ptyProcess: null, type: 'claude', clients: [] },
    { id: 'bg-2', _restoreDeferred: true, ptyProcess: null, type: 'claude', clients: [] },
  ];
  const sessions = new Map(rows.map(row => [row.id, row]));
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions, autoStartReturns: true });
  const ws = focusedWs('visible'); // ws.viewing only names the one visible tab
  const inventoryStart = server.indexOf('function handleSessionInventory(ws, msg, ctx) {');
  assert.ok(inventoryStart >= 0);
  // handleTerminalBootstrap moved into lib/terminal-attach-geometry.js, and
  // handleSessionInventory now reaches it as `attachGeometry.handleTerminalBootstrap(...)`; the
  // end boundary is the next declaration that still follows it in server.js.
  const inventorySource = server.slice(inventoryStart, server.indexOf('\nfunction _rebootstrapRoute', inventoryStart));

  // The fan-out now offers each row to the relay pre-dispatch hooks first. This test
  // drives the no-ctx local path, so the hook chain is stubbed "nothing claimed" (false).
  const context = {
    handleTerminalBootstrap: handle, attachGeometry: { handleTerminalBootstrap: handle },
    runWsPreDispatchHooks: () => false, module: { exports: null },
  };
  vm.createContext(context);
  vm.runInContext(`${inventorySource}\nmodule.exports = handleSessionInventory;`, context);
  context.module.exports(ws, {
    sessions: rows.map(row => ({ id: row.id, lastAppliedSeq: 0 })),
  });

  assert.equal(calls.autoStart.length, 1, 'exactly one autostart for the one visible id');
  assert.equal(calls.autoStart[0].session, sessions.get('visible'));
  const byId = Object.fromEntries(calls.sendFailed.map(c => [c.id, c]));
  assert.deepEqual(byId['bg-1'], { id: 'bg-1', reason: 'session-not-live', retryable: false });
  assert.deepEqual(byId['bg-2'], { id: 'bg-2', reason: 'session-not-live', retryable: false });
  assert.deepEqual(byId['visible'], { id: 'visible', reason: 'restore-starting', retryable: true });
});

test('a visible request also autostarts via _sessionHasViewer when ws.viewing is absent', () => {
  const session = { _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({
    sessions, autoStartReturns: true, stateSyncSessionIsVisible: (id) => id === 'sess-1',
  });
  const ws = { readyState: 1 }; // no viewing set at all
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });
  assert.equal(calls.autoStart.length, 1);
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'restore-starting', retryable: true }]);
});

test('a cold-selection request carrying focused:true revives BEFORE any server visibility record exists', () => {
  // The request can reach the server before any subscription/visibility message for
  // the new tab has arrived, so _sessionHasViewer is false and ws.viewing is never
  // populated server-side. The client's own in-band statement must satisfy the gate.
  const session = { _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions, autoStartReturns: true, stateSyncSessionIsVisible: () => false });
  const ws = { readyState: 1 }; // no visibility record of any kind
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true });
  assert.equal(calls.autoStart.length, 1, 'the deferred restore is kicked');
  assert.equal(session.clients.includes(ws), true, 'the socket is subscribed before restore-starting');
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'restore-starting', retryable: true }]);
});

test('without the focused hint and without a visibility record the gate still answers session-not-live (no fan-out storm)', () => {
  const session = { _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions, autoStartReturns: true, stateSyncSessionIsVisible: () => false });
  handle({ readyState: 1 }, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0, focused: false });
  assert.equal(calls.autoStart.length, 0);
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'session-not-live', retryable: false }]);
});

test('autostart refusal (quarantined/blocked deferred session) replies restore-blocked, non-retryable', () => {
  const session = { _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions, autoStartReturns: false });
  handle(focusedWs('sess-1'), { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.equal(calls.autoStart.length, 1);
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'restore-blocked', retryable: false }]);
});

test('a non-deferred dead session still answers session-not-live, non-retryable', () => {
  const session = { _restoreDeferred: false, _restoreStarting: false, ptyProcess: null, type: 'claude', clients: [] };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions });
  handle(focusedWs('sess-1'), { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.equal(calls.autoStart.length, 0);
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'session-not-live', retryable: false }]);
});

test('a Memda-like session (chatSessionId set, type not literally memda) never autostarts', () => {
  const session = {
    _restoreDeferred: true, _restoreStarting: false, ptyProcess: null, type: 'claude',
    chatSessionId: 'chat-1', clients: [],
  };
  assert.equal(isMemdaLikeSession(session), true, 'test fixture sanity: this IS memda-like');
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({ sessions, autoStartReturns: true });
  handle(focusedWs('sess-1'), { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.equal(calls.autoStart.length, 0, 'the deferred revive is scoped to Codex/Claude PTY sessions, not Memda');
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'session-not-live', retryable: false }]);
});

test('a live session (ptyProcess present) never reaches the dead-PTY branch', () => {
  const session = { _restoreDeferred: false, ptyProcess: {}, type: 'claude', clients: [], _exited: false };
  const sessions = new Map([['sess-1', session]]);
  const { handle, calls } = loadHandleTerminalBootstrap({
    sessions,
    // The real gate machinery is not stubbed in for this case; a throw would surface as a
    // test failure, proving the ptyProcess branch never runs.
    context: { _terminalBootstrapGatesFor: () => { throw new Error('reached gate machinery'); } },
  });
  assert.throws(() => handle(focusedWs('sess-1'), {
    type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0,
  }), /reached gate machinery/);
  assert.equal(calls.sendFailed.length, 0);
});

test('shouldAutoStartDeferredRestore still requires attach for Memda-like sessions (unchanged)', () => {
  const deferredMemda = { _restoreDeferred: true, type: 'memda' };
  assert.equal(shouldAutoStartDeferredRestore(deferredMemda, { autoStartRestore: true }, 'terminal-bootstrap'), false,
    'terminal-bootstrap must NOT be accepted for Memda-like sessions -- attach only');
  assert.equal(shouldAutoStartDeferredRestore(deferredMemda, { autoStartRestore: true }, 'attach'), true);
});
