'use strict';

// A deferred placeholder serves its cached snapshot.
//
// Before this fix, a cold click on a deferred placeholder sends `terminal-bootstrap`; the server's
// deferred branch in `handleTerminalBootstrap` replies `terminal-bootstrap-failed
// reason:'restore-starting'` with no pixels, even though the placeholder holds the
// persisted last screen in `_cachedSnapshot`. Later `_startDeferredRestoreSessionNow`
// calls `sendCachedSnapshot(client, restored, ...)` on the freshly created session, which
// has no snapshot of its own, so `session-restore-started.cached` is always false.
//
// Part 1: `handleTerminalBootstrap`'s deferred branch now calls
// `sendDeferredRestoreStatus` (serving `session._cachedSnapshot` via `allowMismatched`/
// `allowDirty`) BEFORE replying `terminal-bootstrap-failed reason:'restore-starting'`,
// when a cached snapshot exists. `terminal-bootstrap` carries no
// cols/rows/scrollback/clientRestoreSeq of its own (parseTerminalBootstrapRequest
// allowlists only type/id/lastAppliedSeq/knownProcessGeneration/focused), so the call
// serves the placeholder's OWN geometry (`session._cachedSnapshotCols/Rows/ScrollbackRows`)
// instead of reading undefined request fields -- otherwise cachedSnapshotMatchesScrollback
// (not covered by allowMismatched) would silently refuse whenever the placeholder's stored
// scrollback differs from the library default. The single
// `if (session._cachedSnapshot) { sendDeferredRestoreStatus(...) }` call is hoisted above
// the restoreStarting split so it runs exactly once, not duplicated per branch.
//
// The real park-time placeholder (server.js parkSession /
// _createDeferredRestoreSession) sets _cachedSnapshotCols/Rows/Dirty=false/Interim=false but
// NEVER _cachedSnapshotScrollbackRows -- there is no scrollback-depth value in the DB
// restore-snapshot row it is built from to mirror. cachedSnapshotMatchesScrollback always
// returns false when that field is null, so sendCachedSnapshot (~41144) now treats "no
// recorded scrollback depth, non-interim" as a match ONLY for allowMismatched callers
// (sendDeferredRestoreStatus always sets allowMismatched:true) instead of refusing.
// cachedSnapshotMatchesScrollback itself is unchanged.
//
// `sendDeferredRestoreStatus` is now called UNCONDITIONALLY in the
// deferred branch (the earlier `if (session._cachedSnapshot)` guard was wrong) -- a
// boot-restore deferred placeholder has NO `_cachedSnapshot` until `_ensureScrollbackTailCache`
// (which `sendDeferredRestoreStatus` calls first) builds the interim tail; gating the call
// on `_cachedSnapshot` already being set would skip that build. The legacy `attach` path
// called it unconditionally too.
//
// Part 2: `_startDeferredRestoreSessionNow` captures the placeholder's cached-snapshot
// fields before `_destroySession` discards it, then copies them onto the freshly created
// `restored` session (only where the new session has none), so the existing
// `sendCachedSnapshot` loop -- and `session-restore-started.cached` -- can actually serve
// the last screen instead of always reporting `cached:false`. The
// field list is every own key prefixed `_cachedSnapshot`, not a hand-picked subset, so
// fields sendCachedSnapshot also reads (interim/composed/marker/display/renderer/
// composedAt/ageLabel) survive the handoff too.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { readLogicalSource } = require('./helpers/source-slice');
const { parseTerminalBootstrapRequest } = require('../lib/terminal-bootstrap');
const { normalizeSnapshotScrollbackRows } = require('../lib/terminal-snapshot-options');
// The deferred
// restore reserves its launch generation through the REAL
// createCodingSessionGenerationRuntime + createLaunchPlanCoordinator pair server.js wires, so
// these fixtures exercise the production signal path instead of a hand-rolled counter.
const { createCodingSessionGenerationRuntime } = require('../lib/coding-session-generation-runtime');
const { createLaunchPlanCoordinator } = require('../lib/launch-plan-pool');
const sessionCreateProvider = require('../lib/session-create/provider-process');
// The deferred
// restore's GitHub step is composed from these THREE helpers -- server/parts/55-set-deferred.js
// destructures the very same module -- so the harness binds the module's REAL exports instead of a
// stub. The DI fixture below supplies `githubSessionService: null` (a host with no account service),
// so all three take their zero-account path: no selection, no launcher install, no account or
// native IO, and the restore keeps its existing behavior byte for byte.
const {
  readGithubLaunchSpecFields, runGithubBeforeDeferredRestore, markDeferredRestoreSpawning,
} = require('../lib/github-launch-context');
// The deferred-restore path calls the
// module's REAL agent-CLI update hook. With no `agent_cli_updating` block on the plan it answers
// `handled:false` without touching the filesystem, so binding the real export keeps the preflight
// hand-off production's (no stub that could mask a changed contract).
const agentCliUpdateWait = require('../lib/agent-cli-update-wait');

// Red-first (constraint: no `git stash`): the base-commit copy of server.js is written to
// the scratchpad once, out-of-band, by a throwaway `git show` -- read only when
// CTM_TEST_BASE_SERVER_JS points at it. Absent that env override (the normal/GREEN run)
// this test exercises the live worktree file.
const SERVER_JS_PATH = process.env.CTM_TEST_BASE_SERVER_JS
  ? process.env.CTM_TEST_BASE_SERVER_JS
  : path.join(__dirname, '..', 'server.js');
// server.js is the split loader: read its PRE-SPLIT logical program. The
// CTM_TEST_BASE_SERVER_JS override still names a standalone base-commit copy, read verbatim.
const server = (process.env.CTM_TEST_BASE_SERVER_JS
  ? fs.readFileSync(SERVER_JS_PATH, 'utf8')
  : readLogicalSource('packages/ctm/server.js'))
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;

// The read-pool ADMISSION code set is production's own: server/init/05.js declares it ONCE and the
// prepare-failure catch in _startDeferredRestoreSessionNow reads it from the state bag (an
// unbound name there would mask the real prepare error). Derive the harness binding from that exact
// declaration instead of carrying a second copy of the vocabulary; the `const `/`S.` alternatives
// accept both the pre-split entry spelling and the split one.
const READ_POOL_ADMISSION_DECL = /(?:const |S\.)READ_POOL_ADMISSION_ERROR_CODES = new Set\(\[[^\]]*\]\);/.exec(server)[0];
// eslint-disable-next-line no-new-func -- evaluates this tree's own declaration slice, verbatim
const READ_POOL_ADMISSION_ERROR_CODES = new Function(
  `${READ_POOL_ADMISSION_DECL.replace(/^S\./, 'const ')}\nreturn READ_POOL_ADMISSION_ERROR_CODES;`,
)();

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

function socket(clientId, socketGeneration = 1831742233289729) {
  return { readyState: 1, clientId, socketGeneration, send() {} };
}

// ---------------------------------------------------------------------------------------
// handleTerminalBootstrap's deferred branch serves the cached snapshot before
// replying terminal-bootstrap-failed reason:'restore-starting'.
// ---------------------------------------------------------------------------------------

function buildBootstrapHarness() {
  const recorded = { events: [], diagnostics: [] };
  const sessions = new Map();

  const context = {
    _ownerRecovery: { admissionResult: () => null },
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
    normalizeSnapshotScrollbackRows,
    sessions,
    isSubscribed: () => true,
    isMemdaLikeSession: () => false,
    _stateSyncSessionIsVisible: () => true,
    _restoreWindowPending: () => false,
    _retainRestoreAwaitingSocket() {},
    _recordClientAttachDiagnostic() {},
    _maybeAutoStartDeferredRestore: () => false,
    _terminalBootstrapGatesFor(ws) {
      if (!ws._terminalBootstrapGates) ws._terminalBootstrapGates = new Map();
      return ws._terminalBootstrapGates;
    },
    _detachTerminalBootstrapSocket() {},
    recordSessionDiagnostic(sessionId, event, details) {
      recorded.diagnostics.push({ sessionId, event, details });
    },
    // sendCachedSnapshot dependencies -- neutralized so the real serve logic in
    // sendCachedSnapshot runs on a plain string `_cachedSnapshot` without needing the
    // full codex-rollout/stale-grid machinery. Overridable per-test: a real
    // boot-restore placeholder has no _cachedSnapshot until THIS builds the interim tail.
    _ensureScrollbackTailCache() {},
    _coalesceSnapshotSynchronizedFrames: (data) => data,
    neuterQueries: (data) => data,
    _snapshotContainsUnsafeCursorRedraw: () => false,
    _isCodexTranscriptPagerSnapshot: () => false,
    _clearCachedSnapshot() {},
    // NOT stubbed to a constant true -- sliced in for real below:
    // the gate must pass BY CONSTRUCTION because handleTerminalBootstrap now serves the
    // placeholder's OWN _cachedSnapshotScrollbackRows, not a request-derived default.
    cachedSnapshotMatchesAuthority: () => true,
    CTM_STALE_GRID_EMBARGO_ENABLED: false,
    decideServeGrid: () => ({ coerced: false }),
    _frameOwnedCacheReplayDecision: () => 'serve',
    cachedSnapshotDimensionsKnown: () => true,
    CTM_SNAPSHOT_PTY_GRID_ENABLED: false,
    // _codexRolloutHistoryActive moved to lib/codex-rollout-history.js, so
    // sendCachedSnapshot (sliced out of server.js) reaches it through the module object.
    codexRolloutHistory: { _codexRolloutHistoryActive: () => false },
    _cachedSnapshotServeDecision: () => 'serve',
    _wsClientAsset: () => null,
    _wsSend(ws, payload) {
      const parsed = JSON.parse(payload);
      recorded.events.push(parsed);
    },
    _sendTerminalBootstrapFailed(ws, id, reason, retryable = true) {
      recorded.events.push({ type: 'terminal-bootstrap-failed', id, reason, retryable });
      return true;
    },
    // Not exercised by the deferred/no-pty branch under test, but referenced elsewhere in
    // handleTerminalBootstrap -- provide inert stubs so an unrelated code path never throws.
    _terminalProcessGeneration: () => 1,
    _armTerminalBootstrapGateDeadline() {},
    _clearTerminalBootstrapGate() {},
    TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS: 60000,
    CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS: 60000,
    TERMINAL_BOOTSTRAP_ACK_TIMEOUT_MS: 60000,
    TERMINAL_BOOTSTRAP_INSTALL_TIMEOUT_MS: 60000,
    TERMINAL_BOOTSTRAP_FLUSH_TIMEOUT_MS: 60000,
    _notifyStateSyncClientAttached() {},
    _forgetViewer() {},
    _viewerArbitration() { return { primaryWs: null, secondaries: [] }; },
    _broadcastViewerRoles() {},
    _flowOnViewerChange() {},
    _handoffGeometryFocusAfterDeparture() { return false; },
    _reportWorkerIpc() {},
    truncateBootstrapAnsi: (data, cb) => cb(data),
    composeTerminalBootstrapResult: () => ({ type: 'terminal-bootstrap-result' }),
  };
  vm.createContext(context);

  const source = [
    sliceFunction(server, 'cachedSnapshotMatchesScrollback'),
    sliceFunction(server, 'sendCachedSnapshot'),
    sliceFunction(server, 'sendDeferredRestoreStatus'),
    sliceFunction(server, 'handleTerminalBootstrap'),
    'module.exports = { handleTerminalBootstrap, sendDeferredRestoreStatus, sendCachedSnapshot, cachedSnapshotMatchesScrollback };',
  ].join('\n\n');

  vm.runInContext(source, context);

  return { ...context.module.exports, sessions, recorded, context };
}

test('deferred session with a cached snapshot serves it before terminal-bootstrap-failed', () => {
  const harness = buildBootstrapHarness();
  const { sessions, recorded } = harness;
  const id = 'sess-deferred-cached';
  const ws = socket('a1');
  const session = {
    id,
    clients: [],
    ptyProcess: null,
    _exited: false,
    _restoreDeferred: true,
    _restoreStarting: false,
    _cachedSnapshot: 'X',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotScrollbackRows: 10000,
  };
  sessions.set(id, session);
  // The auto-start attempt reports 'starting' (this scenario: _restoreDeferred true,
  // _restoreStarting false, so handleTerminalBootstrap takes the auto-start branch).
  harness.context._maybeAutoStartDeferredRestore = () => true;

  harness.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  });

  // sendCachedSnapshot (inside sendDeferredRestoreStatus) also emits the actual pixel
  // 'snapshot' frame -- this contract is about the ORDER of session-restore-deferred
  // vs. terminal-bootstrap-failed, not the total frame count.
  const deferredIndex = recorded.events.findIndex(e => e.type === 'session-restore-deferred');
  const failedIndex = recorded.events.findIndex(e => e.type === 'terminal-bootstrap-failed');
  const snapshotFrame = recorded.events.find(e => e.type === 'snapshot');
  assert.notEqual(deferredIndex, -1, 'a session-restore-deferred frame must be sent');
  assert.notEqual(failedIndex, -1, 'a terminal-bootstrap-failed frame must be sent');
  assert.ok(deferredIndex < failedIndex, 'session-restore-deferred must precede terminal-bootstrap-failed');
  assert.ok(snapshotFrame, 'the cached snapshot pixels must actually be served');
  assert.equal(snapshotFrame.data, 'X');

  const deferredFrame = recorded.events[deferredIndex];
  assert.equal(deferredFrame.cached, true);
  assert.equal(deferredFrame.starting, true);

  const failedFrame = recorded.events[failedIndex];
  assert.equal(failedFrame.reason, 'restore-starting');

  const deferredStatusDiag = recorded.diagnostics.find(d => d.event === 'terminal-bootstrap-deferred-status-send');
  assert.ok(deferredStatusDiag, 'sendDeferredRestoreStatus must record its diagnostic');
  assert.equal(deferredStatusDiag.details.cached, true);
});

// `terminal-bootstrap` carries no scrollback of its own, so the old
// code passed `normalizeSnapshotScrollbackRows(undefined)` (the library default, 10000)
// as the requested scrollback -- whenever the placeholder's OWN stored
// `_cachedSnapshotScrollbackRows` differed from that default, the REAL
// `cachedSnapshotMatchesScrollback` gate (not covered by `allowMismatched`) silently
// refused to serve. The fix passes the placeholder's own `_cachedSnapshotScrollbackRows`
// as the requested value, so the gate passes by construction regardless of what that
// value is.
test('a cached snapshot with non-default scrollback rows is still served (real cachedSnapshotMatchesScrollback, not stubbed)', () => {
  const harness = buildBootstrapHarness();
  const { sessions, recorded } = harness;
  const id = 'sess-deferred-cached-nondefault-scrollback';
  const ws = socket('a3');
  const session = {
    id,
    clients: [],
    ptyProcess: null,
    _exited: false,
    _restoreDeferred: true,
    _restoreStarting: false,
    _cachedSnapshot: 'X',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    // Deliberately NOT the library default (10000) that a request-derived scrollbackRows
    // would have produced.
    _cachedSnapshotScrollbackRows: 300,
  };
  sessions.set(id, session);
  harness.context._maybeAutoStartDeferredRestore = () => true;

  harness.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  });

  const snapshotFrame = recorded.events.find(e => e.type === 'snapshot');
  const deferredFrame = recorded.events.find(e => e.type === 'session-restore-deferred');
  assert.ok(snapshotFrame, 'a scrollback mismatch against the library default must not block the serve');
  assert.equal(snapshotFrame.data, 'X');
  assert.equal(deferredFrame?.cached, true);
});

// The real park-time placeholder shape -- _cachedSnapshotCols/Rows
// set, _cachedSnapshotDirty:false, _cachedSnapshotInterim:false, but NO
// _cachedSnapshotScrollbackRows at all (server.js parkSession never sets it). Proves the
// sendCachedSnapshot gate change (treat "no recorded scrollback depth" as a match for
// allowMismatched callers) actually covers this real shape, not just a hypothetical one.
test('the real park-placeholder field shape (no _cachedSnapshotScrollbackRows) is still served', () => {
  const harness = buildBootstrapHarness();
  const { sessions, recorded } = harness;
  const id = 'sess-deferred-park-shape';
  const ws = socket('a4');
  const session = {
    id,
    clients: [],
    ptyProcess: null,
    _exited: false,
    _restoreDeferred: true,
    _restoreStarting: false,
    _cachedSnapshot: 'PARKED SCREEN',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotDirty: false,
    _cachedSnapshotInterim: false,
    // Deliberately absent: _cachedSnapshotScrollbackRows.
  };
  sessions.set(id, session);
  harness.context._maybeAutoStartDeferredRestore = () => true;

  harness.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  });

  const snapshotFrame = recorded.events.find(e => e.type === 'snapshot');
  const deferredFrame = recorded.events.find(e => e.type === 'session-restore-deferred');
  assert.ok(snapshotFrame, 'a real park placeholder (no scrollback-rows field) must still be served');
  assert.equal(snapshotFrame.data, 'PARKED SCREEN');
  assert.equal(snapshotFrame.interim, false,
    'a validated persisted parked screen is sent as a geometry-recorded snapshot');
  assert.equal(session._cachedSnapshotInterim, false,
    'wire classification must not mutate the stored cache semantics');
  assert.equal(deferredFrame?.cached, true);
});

test('sendCachedSnapshot keeps an ordinary matching live cache non-interim', () => {
  const harness = buildBootstrapHarness();
  const ws = socket('live-cache');
  const session = {
    id: 'sess-live-cache',
    _cachedSnapshot: 'LIVE SCREEN',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotScrollbackRows: 10000,
    _cachedSnapshotDirty: false,
    _cachedSnapshotInterim: false,
  };
  assert.equal(harness.sendCachedSnapshot(
    ws, session, session.id, 80, 24, 'ordinary-live', { scrollbackRows: 10000 },
  ), true);
  const snapshotFrame = harness.recorded.events.find(e => e.type === 'snapshot');
  assert.ok(snapshotFrame);
  assert.equal(snapshotFrame.interim, false);
  assert.equal(session._cachedSnapshotInterim, false);
});

// sendDeferredRestoreStatus now runs UNCONDITIONALLY -- a
// boot-restore deferred placeholder has no _cachedSnapshot until _ensureScrollbackTailCache
// (which sendDeferredRestoreStatus calls first) builds one. With a stub that installs
// nothing (the real no-tail-available case), cached:false but the deferred frame is still
// sent.
test('no cached snapshot and no interim tail built -- session-restore-deferred cached:false, then failed', () => {
  const harness = buildBootstrapHarness();
  const { sessions, recorded } = harness;
  const id = 'sess-deferred-nocache';
  const ws = socket('a2');
  const session = {
    id,
    clients: [],
    ptyProcess: null,
    _exited: false,
    _restoreDeferred: true,
    _restoreStarting: false,
  };
  sessions.set(id, session);
  harness.context._maybeAutoStartDeferredRestore = () => true;
  // Default _ensureScrollbackTailCache is already a no-op that installs nothing.

  harness.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  });

  const deferredIndex = recorded.events.findIndex(e => e.type === 'session-restore-deferred');
  const failedIndex = recorded.events.findIndex(e => e.type === 'terminal-bootstrap-failed');
  assert.notEqual(deferredIndex, -1, 'session-restore-deferred must still be sent even with nothing to serve');
  assert.notEqual(failedIndex, -1);
  assert.ok(deferredIndex < failedIndex);
  assert.equal(recorded.events[deferredIndex].cached, false);
  assert.equal(recorded.events[deferredIndex].starting, true);
  assert.equal(recorded.events[failedIndex].reason, 'restore-starting');
  assert.equal(recorded.events.find(e => e.type === 'snapshot'), undefined, 'nothing to serve -- no snapshot frame');
});

// Positive case: when _ensureScrollbackTailCache DOES build an
// interim tail (the real behavior for a boot-restore placeholder whose headless mirror is
// still warm), session-restore-deferred reports cached:true.
test('_ensureScrollbackTailCache interim tail is withheld until a fresh snapshot exists', () => {
  const harness = buildBootstrapHarness();
  const { sessions, recorded } = harness;
  const id = 'sess-deferred-interim-tail';
  const ws = socket('a5');
  const session = {
    id,
    clients: [],
    ptyProcess: null,
    _exited: false,
    _restoreDeferred: true,
    _restoreStarting: false,
  };
  sessions.set(id, session);
  harness.context._maybeAutoStartDeferredRestore = () => true;
  harness.context._ensureScrollbackTailCache = (s) => {
    s._cachedSnapshot = 'TAIL';
    s._cachedSnapshotCols = 80;
    s._cachedSnapshotRows = 24;
    s._cachedSnapshotInterim = true;
    s._cachedSnapshotScrollbackRows = null;
  };

  harness.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  });

  const snapshotFrame = recorded.events.find(e => e.type === 'snapshot');
  const deferredFrame = recorded.events.find(e => e.type === 'session-restore-deferred');
  assert.equal(snapshotFrame, undefined, 'raw interim tail must not be sent as a terminal snapshot');
  assert.equal(deferredFrame?.cached, false);
});

// `sendDeferredRestoreStatus(..., { starting: true })` used to run
// BEFORE `_maybeAutoStartDeferredRestore`, so a blocked auto-start told the client
// `session-restore-deferred {starting:true}` (mounting the "Resuming session…" cover)
// immediately followed by `terminal-bootstrap-failed restore-blocked` — a direct
// contradiction. With `_maybeAutoStartDeferredRestore` stubbed to return false, the deferred
// frame must now report `starting:false` and the failed frame's reason must be
// 'restore-blocked'.
test('a blocked auto-start reports starting:false and reason restore-blocked (no contradiction)', () => {
  const harness = buildBootstrapHarness();
  const { sessions, recorded } = harness;
  const id = 'sess-deferred-blocked';
  const ws = socket('a6');
  const session = {
    id,
    clients: [],
    ptyProcess: null,
    _exited: false,
    _restoreDeferred: true,
    _restoreStarting: false,
    _cachedSnapshot: 'X',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotScrollbackRows: 10000,
  };
  sessions.set(id, session);
  harness.context._maybeAutoStartDeferredRestore = () => false;

  harness.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  });

  const deferredFrame = recorded.events.find(e => e.type === 'session-restore-deferred');
  const failedFrame = recorded.events.find(e => e.type === 'terminal-bootstrap-failed');
  assert.ok(deferredFrame, 'a session-restore-deferred frame must still be sent');
  assert.equal(deferredFrame.starting, false, 'a blocked auto-start must not claim starting:true');
  assert.ok(failedFrame, 'a terminal-bootstrap-failed frame must be sent');
  assert.equal(failedFrame.reason, 'restore-blocked');
  assert.equal(failedFrame.retryable, false);
});

// The deferred serve had no `session.type !== 'memda'` guard, unlike
// the removed attach-resuming block and handleAttach's cache serve. A `type:'memda'` deferred
// session must get ONLY the failed frame (no session-restore-deferred, no snapshot).
test('a memda-typed deferred session gets only the failed frame, no deferred serve', () => {
  const harness = buildBootstrapHarness();
  const { sessions, recorded } = harness;
  const id = 'sess-deferred-memda';
  const ws = socket('a7');
  const session = {
    id,
    type: 'memda',
    clients: [],
    ptyProcess: null,
    _exited: false,
    _restoreDeferred: true,
    _restoreStarting: false,
    _cachedSnapshot: 'X',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotScrollbackRows: 10000,
  };
  sessions.set(id, session);

  harness.handleTerminalBootstrap(ws, {
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  });

  assert.equal(recorded.events.find(e => e.type === 'session-restore-deferred'), undefined,
    'a memda session must not get a session-restore-deferred frame here');
  assert.equal(recorded.events.find(e => e.type === 'snapshot'), undefined,
    'a memda session must not get a snapshot frame here');
  const failedFrame = recorded.events.find(e => e.type === 'terminal-bootstrap-failed');
  assert.ok(failedFrame, 'a terminal-bootstrap-failed frame must still be sent');
});

// ---------------------------------------------------------------------------------------
// _startDeferredRestoreSessionNow copies the placeholder's cached-snapshot fields
// onto the freshly created session so session-restore-started reports cached:true.
// ---------------------------------------------------------------------------------------

const DEFERRED_RESTORE_GENERATION_START = 61;

function deferredStep() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// The durable owner op's contract, in memory: strictly increasing per session, never below the
// requested floor, never a clock value.
function sequenceOwnerOp(start) {
  const calls = [];
  let counter = start - 1;
  return {
    calls,
    peek: () => counter,
    op: async (operation, payload) => {
      calls.push({ operation, payload });
      counter = Math.max(counter, Number(payload.minimumGeneration) || 0) + 1;
      return { generation: counter };
    },
  };
}

// An owner op the TEST settles: `entered.promise` resolves the instant the reservation is
// requested and nothing settles until the test resolves/rejects `released` -- no sleeps and no
// elapsed-time assertions anywhere in this file.
function gatedOwnerOp({ start, mode = 'resolve' } = {}) {
  const calls = [];
  const entered = deferredStep();
  const released = deferredStep();
  let counter = start - 1;
  return {
    calls, entered, released,
    peek: () => counter,
    op: async (operation, payload) => {
      calls.push({ operation, payload });
      counter = Math.max(counter, Number(payload.minimumGeneration) || 0) + 1;
      entered.resolve(calls.length);
      await released.promise;
      if (mode === 'reject') throw Object.assign(new Error('durable reservation unavailable'), { code: 'ECONNRESET' });
      // Not strictly above the floor the runtime asked for: the runtime's own strict check must
      // turn this into a typed refusal (never a coerced value).
      if (mode === 'invalid') return { generation: Number(payload.minimumGeneration) || 0 };
      return { generation: counter };
    },
  };
}

function buildDeferredRestoreHarness(options = {}) {
  const ownerOp = options.ownerOp || sequenceOwnerOp(options.generationStart || DEFERRED_RESTORE_GENERATION_START);
  const rungHook = options.rungHook || { restored: false, preflight: undefined };
  const record = {
    prepareCalls: [], destroyCalls: [], createCalls: [], latchWrites: [], budgetReleases: [], trustedPlans: [],
    // _startDeferredRestoreSessionNow now
    // funnels the placeholder's queued input through the two module-scope restore-identity siblings
    // below. These tests are about snapshot inheritance and the generation contract, so the harness
    // records those calls instead of draining a real queue; the queue/flush/refuse behavior itself is
    // covered by its own focused tests.
    refuseInputsCalls: [], flushInputsCalls: [],
  };
  const sent = []; // { client, payload }
  const sessions = new Map();
  const diagnostics = [];

  // The wiring server.js uses verbatim: the runtime reserves THROUGH the coordinator and the
  // coordinator allocates THROUGH the runtime's durable owner op. Both closures are lazy, so the
  // declaration order below cannot matter (server.js relies on exactly that ordering).
  let runtime; let coordinator;
  runtime = createCodingSessionGenerationRuntime({
    requestOwner: ownerOp.op,
    getSession: (id) => sessions.get(id),
    sessionCreateProvider,
    reportDiagnostic: ({ reason, sessionId, detail }) => {
      // Recorded RAW: the runtime's reasons already carry their own namespace
      // ('generation-reserve-failed', 'generation-invalid', 'generation-superseded', ...), so a
      // fixture-side prefix would assert on a name production never emits.
      diagnostics.push({ sessionId, reason: String(reason || ''), details: { detail } });
    },
    reserve: (sessionId, minimumGeneration) => coordinator.reserveGeneration(sessionId, minimumGeneration),
  });
  if (typeof options.wrapReserve === 'function') {
    runtime.reserveSessionGeneration = options.wrapReserve(runtime.reserveSessionGeneration.bind(runtime));
  }
  coordinator = createLaunchPlanCoordinator({
    prepare: async (spec) => {
      record.prepareCalls.push(spec);
      if (typeof options.prepare === 'function') return options.prepare(spec, record.prepareCalls.length);
      return {
        agentType: 'codex',
        args: Array.isArray(spec.args) ? spec.args : [],
        cwd: spec.cwd,
        projectEnv: {},
        resume: {},
        blockReason: null,
        prepareIndex: record.prepareCalls.length,
      };
    },
    allocateGeneration: (request) => runtime.allocateGeneration(request),
  });

  const context = {
    // The sliced function now runs the deferred restore's GitHub step, so the harness
    // binds the module's REAL exports (see the require above) -- never a stub that answers `true`
    // for the owned-launcher install, which would hide a real refusal. `githubSessionService: null`
    // is the zero-account host: readGithubLaunchSpecFields reports "no service" and
    // runGithubBeforeDeferredRestore installs nothing and pins no selection, so no account, HOME or
    // network is touched. `READ_POOL_ADMISSION_ERROR_CODES` is the production declaration derived
    // above, read by this function's prepare-failure catch.
    readGithubLaunchSpecFields,
    runGithubBeforeDeferredRestore,
    markDeferredRestoreSpawning,
    githubSessionService: null,
    READ_POOL_ADMISSION_ERROR_CODES,
    agentCliUpdateWait,
    // server/parts/55-set-deferred.js binds `restoreIdentity` to
    // server/parts/45-restore-identity.js at module scope and the sliced function now reaches both
    // deferred-input siblings through it -- an unbound `restoreIdentity` is a ReferenceError the
    // moment the restore reaches its live-PTY or refusal point. The harness supplies recording
    // stubs (the "unexpected deferred restore dependency" require above would not name them): a
    // case that naturally reaches the live-PTY path asserts the flush is called once for the
    // restored session with the generation production also stamps on it.
    restoreIdentity: {
      _refuseDeferredRestoreInputs: (placeholder, target, reason) => {
        record.refuseInputsCalls.push({ placeholder, target, reason });
        return 0;
      },
      _flushDeferredRestoreInputs: (placeholder, target, generation) => {
        record.flushInputsCalls.push({ placeholder, target, generation });
        return 0;
      },
    },
    _ownerRecovery: { admissionResult: () => null },
    module: { exports: null },
    require: (name) => {
      if (name === './lib/lead-model-restore-reconciliation') return require('../lib/lead-model-restore-reconciliation');
      if (name === './lib/deferred-restore-attempt') return require('../lib/deferred-restore-attempt');
      throw new Error(`unexpected deferred restore dependency: ${name}`);
    },
    console,
    process: { env: {} },
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      pendingTimers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      pendingTimers.delete(timer);
      clearTimeout(timer);
    },
    sessions,
    // Module-scope mutable counters _startDeferredRestoreSessionNow reads/writes directly.
    _deferredRestoreBroadcastDepth: 0,
    _deferredRestoreBroadcastPending: false,
    recordSessionDiagnostic(sessionId, event, details) {
      diagnostics.push({ sessionId, event, details });
    },
    _wsSend(client, payload) {
      sent.push({ client, payload: JSON.parse(payload) });
    },
    getSessionResumeBlocked: () => null,
    // _startDeferredRestoreSessionNow's claim/release writes now funnel through
    // this helper (heartbeat-push behavior is covered separately in
    // deferred-restore-starting-push.test.js) -- these tests only care about the snapshot-inherit
    // behavior downstream, so this stub just reproduces the flag write -- and records every
    // write so a test can prove the claim/release ORDER (claim on entry, release on refusal).
    _setDeferredRestoreStarting: (session, value, reason) => {
      record.latchWrites.push({ sessionId: String(session?.id || ''), value: value === true, reason: String(reason || '') });
      if (session) session._restoreStarting = value === true;
      return true;
    },
    _restoreBurstYield: async () => {},
    detectAgentType: () => 'codex',
    extractResumeTarget: () => null,
    _runReadPoolOp: async () => ({}),
    dbModule: { getDbPath: () => '' },
    _cacheSessionOwnershipProjection() {},
    _sessionMcpProfileSetting: () => '',
    _launchPlanWarmInputs: async () => ({}),
    serverConfig: { HOME: '/tmp', CTM_CODEX_MCP_TRANSPORT_GUARD: '0' },
    AGENT_CLI_CACHE_FILE: '',
    codexPaths: { codexHome: () => '' },
    MEMDA_PORT: 0,
    // _startDeferredRestoreSessionNow's _launchPlanCoordinator.prepare()
    // call now passes `transcriptTrashRoot: SESSION_TRANSCRIPT_TRASH_ROOT` -- a
    // module-scope const the sandbox must supply like every other one above, or the sliced
    // function throws a ReferenceError the moment it's invoked.
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/ctm-test-transcript-trash',
    // The REAL coordinator (real reservation ledger, real markSpawning/live/blocked
    // transitions, real frozen plans). A hand-rolled counter here would have made "one
    // allocation, one prepare, same generation" unprovable.
    _launchPlanCoordinator: coordinator,
    _codingSessionGenerationRuntime: runtime,
    _noteLaunchPlanReadinessGeneration() {},
    _readScrollbackSnapshotForRestoreAsync: async () => null,
    _expectedRestoredScrollbackAgentSessionId: () => null,
    agentSessionKernel: { hasSessionCache: () => true },
    _hydrateCanonicalAgentEventCaches: async () => true,
    activationOriginForSource: () => 'user-click',
    RESUME_STORM_BUDGET_ENABLED: false,
    _resumeStormBudget: { admit: async () => ({ gated: false, queued: false, promoted: false, ticket: null }), release() {} },
    _notifyResumeStormQueueState() {},
    _promotePendingResumeStormAdmission() {},
    _geometryLease: () => null,
    _geometryOwnerClient: () => null,
    _trustedLaunchPlans: {
      add: (plan) => { record.trustedPlans.push(plan); },
      has: (plan) => record.trustedPlans.includes(plan),
      delete: () => true,
    },
    _destroySession: async (sessionId) => { record.destroyCalls.push(String(sessionId || '')); },
    _newPtyStartupAttempt: () => ({}),
    // Stub handleCreate to insert a session WITHOUT any snapshot fields --
    // this is what proves the fix copies the placeholder's snapshot rather than relying on
    // handleCreate to have produced one.
    handleCreate: async (ws, msg) => {
      record.createCalls.push(msg);
      sessions.set(msg.id, {
        id: msg.id,
        clients: [],
        ptyProcess: {},
        type: msg.agentType === 'memda' ? 'memda' : 'codex',
        _restoreDeferred: false,
      });
    },
    ptyStartupCommitComplete: () => true,
    _rollbackPtyStartupAttempt: async () => ({ closed: true }),
    // The held storm-budget slot is OBSERVED here (and mirrors production's own flag write) so
    // a refusal can be proven to hand its slot back instead of leaking it.
    _releaseResumeStormBudgetIfHeld: (session) => {
      record.budgetReleases.push(String(session?.id || ''));
      if (session) { session._resumeStormBudgetHeld = false; session._resumeStormBudgetTicket = null; }
    },
    _announceRestoredSessionLive() {},
    _stampWorkerMarkers() {},
    copyWorkerMarkers() { return false; },
    _recordRuntimeSessionLifecycle() {},
    parseSessionStartMs: () => 0,
    _RESTORE_BACKOFF_ENABLED: false,
    _RESTORE_BACKOFF_MAX_AUTO: 4,
    // _startDeferredRestoreSessionNow now awaits the
    // server-side codex MCP-gateway readiness wait before storm admission. These tests are about
    // snapshot inheritance, so the wait resolves immediately here (ready, nothing waited) and
    // the announcer is a no-op; the wait itself is covered by codex-launch-mcp-gate.test.js.
    _awaitCodexMcpReadinessForPlan: async () => ({ ready: true, waitedMs: 0 }),
    _resolveMissingTranscriptRung: async () => rungHook,
    mcpWaitAnnouncer: () => () => {},
    _announceDeferredRestoreRetry() {},
    _pendingRemoteSubmissionsBySession: new Map(),
    _drainPendingRemoteSubmissions: async () => {},
    _stateSyncHoldRestoreFrames() {},
    drainDeferredInputs: () => ({ stale: [], entries: [] }),
    _dropDeferredRuntimeInputs() {},
    _sendMemdaSessionCreated() {},
    _queueRestoredScrollbackForSession: async () => 0,
    _stateSyncReleaseRestoreFrameHold() {},
    // Stubbed rather than sliced: these tests only assert that session-restore-started reports
    // cached:true once the restored session has inherited the placeholder's snapshot --
    // sendCachedSnapshot's own serve-decision internals are already covered by the bootstrap tests above.
    sendCachedSnapshot: (ws, session) => !!session._cachedSnapshot,
    broadcastSessionList() {},
  };
  vm.createContext(context);

  const source = [
    // The sliced function now calls these two module-scope siblings, so the
    // sandbox has to carry their real bodies too (they are pure functions of their arguments -- the
    // senders arrive as call arguments, never as module-scope identifiers).
    sliceFunction(server, '_deferredRestoreStartedClients'),
    sliceFunction(server, '_announceDeferredRestoreStarted'),
    sliceFunction(server, '_startDeferredRestoreSessionNow'),
    'module.exports = { _startDeferredRestoreSessionNow };',
  ].join('\n\n');
  vm.runInContext(source, context);

  return {
    ...context.module.exports,
    sessions, sent, diagnostics, context,
    runtime, coordinator, ownerOp, rungHook,
    ...record,
  };
}

test('a placeholder cached snapshot survives into session-restore-started.cached', async () => {
  const harness = buildDeferredRestoreHarness();
  const { sessions, sent } = harness;
  const id = 'sess-restore-now';
  const client = socket('c1');
  const task = { session_id: id, cmd: 'codex', args: [], cwd: '/tmp' };
  const session = {
    id,
    clients: [client],
    _restoreDeferred: true,
    _restoreStarting: false,
    _restoreTask: task,
    _cachedSnapshot: 'LAST SCREEN',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotDirty: false,
  };
  sessions.set(id, session);

  const ok = await harness._startDeferredRestoreSessionNow(session, { source: 'terminal-bootstrap' });
  assert.equal(ok, true);

  const restored = sessions.get(id);
  assert.notEqual(restored, session, 'handleCreate stub must have replaced the placeholder');
  assert.equal(restored._cachedSnapshot, 'LAST SCREEN', 'restored session must inherit the placeholder snapshot');

  const startedFrame = sent.find(s => s.payload.type === 'session-restore-started');
  assert.ok(startedFrame, 'session-restore-started must be sent to the connected client');
  assert.equal(startedFrame.payload.cached, true, 'cached must be true once the placeholder snapshot is inherited');
});

test('without a placeholder cached snapshot, session-restore-started.cached stays false', async () => {
  const harness = buildDeferredRestoreHarness();
  const { sessions, sent } = harness;
  const id = 'sess-restore-now-nocache';
  const client = socket('c2');
  const task = { session_id: id, cmd: 'codex', args: [], cwd: '/tmp' };
  const session = {
    id,
    clients: [client],
    _restoreDeferred: true,
    _restoreStarting: false,
    _restoreTask: task,
  };
  sessions.set(id, session);

  const ok = await harness._startDeferredRestoreSessionNow(session, { source: 'terminal-bootstrap' });
  assert.equal(ok, true);

  const startedFrame = sent.find(s => s.payload.type === 'session-restore-started');
  assert.ok(startedFrame);
  assert.equal(startedFrame.payload.cached, false);
});

// The field list used to be a hand-picked subset (cols/rows/dirty/
// scrollbackRows/storedAt/reason) that omitted _cachedSnapshotInterim, _cachedSnapshotComposed,
// and the marker/display/renderer/composedAt/ageLabel fields sendCachedSnapshot also reads.
// The fix copies every own `_cachedSnapshot*`-prefixed key instead of a fixed list.
test('fields beyond the original hand-picked list (interim, composed) also survive onto the restored session', async () => {
  const harness = buildDeferredRestoreHarness();
  const { sessions } = harness;
  const id = 'sess-restore-now-extra-fields';
  const client = socket('c3');
  const task = { session_id: id, cmd: 'codex', args: [], cwd: '/tmp' };
  const session = {
    id,
    clients: [client],
    _restoreDeferred: true,
    _restoreStarting: false,
    _restoreTask: task,
    _cachedSnapshot: 'LAST SCREEN',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotInterim: true,
    _cachedSnapshotComposed: 'x',
  };
  sessions.set(id, session);

  const ok = await harness._startDeferredRestoreSessionNow(session, { source: 'terminal-bootstrap' });
  assert.equal(ok, true);

  const restored = sessions.get(id);
  assert.notEqual(restored, session);
  assert.equal(restored._cachedSnapshotInterim, true, 'a field beyond the old hand-picked list must survive');
  assert.equal(restored._cachedSnapshotComposed, 'x', 'a field beyond the old hand-picked list must survive');
});

// ---------------------------------------------------------------------------------------
// The durable
// generation contract at the deferred-restore boundary. The harness above is wired to the REAL
// createCodingSessionGenerationRuntime + createLaunchPlanCoordinator pair, so every assertion
// below is a claim about production behavior, not about a fixture-local counter.
// ---------------------------------------------------------------------------------------

function deferredRestorePlaceholder(id, client) {
  return {
    id,
    clients: [client],
    _restoreDeferred: true,
    _restoreStarting: false,
    _restoreTask: { session_id: id, cmd: 'codex', args: ['resume', `thread-${id}`], cwd: '/tmp', label: id },
  };
}

test('a supplied prepared plan is reused verbatim -- one allocation, one prepare, one generation all the way to the PTY owner', async () => {
  const harness = buildDeferredRestoreHarness({ generationStart: 61 });
  const { sessions, coordinator, ownerOp } = harness;
  const id = 'sess-supplied-prepared-plan';
  const session = deferredRestorePlaceholder(id, socket('s1'));
  sessions.set(id, session);

  // ONE durable allocation and ONE real coordinator prepare, before the restore is asked to run.
  const generation = await coordinator.reserveGeneration(id, 0);
  assert.equal(generation, 61);
  const prepared = await coordinator.prepare(id, generation, { cmd: 'codex', args: session._restoreTask.args, cwd: '/tmp' });
  assert.equal(prepared.status, 'ready');
  const plan = prepared.plan;
  assert.equal(plan.generation, generation);
  assert.equal(plan.sessionId, id);
  assert.ok(Object.isFrozen(plan), 'the coordinator hands out a frozen plan');
  assert.equal(ownerOp.calls.length, 1);
  assert.equal(harness.prepareCalls.length, 1);

  const reservedGenerations = [];
  const ok = await harness._startDeferredRestoreSessionNow(session, {
    source: 'terminal-bootstrap',
    preparedLaunchPlan: plan,
    onLaunchGenerationReserved: (value) => reservedGenerations.push(value),
  });

  assert.equal(ok, true);
  assert.deepEqual(reservedGenerations, [generation], 'the reserved generation is announced exactly once');
  assert.equal(session._launchPlanGeneration, generation);
  assert.equal(ownerOp.calls.length, 1, 'reusing a supplied plan must not reserve a second generation');
  assert.equal(harness.prepareCalls.length, 1, 'reusing a supplied plan must not re-plan');
  assert.equal(harness.createCalls.length, 1, 'the restore reaches the PTY owner exactly once');
  assert.equal(harness.createCalls[0]._preparedLaunchPlan, plan, 'the exact same frozen plan object reaches handleCreate');
  assert.equal(harness.createCalls[0]._preparedLaunchPlan.generation, generation);
  assert.deepEqual(harness.trustedPlans, [plan]);
  assert.equal(coordinator.getState(id).generation, generation);
  assert.equal(coordinator.getState(id).status, 'live', 'the same generation owns spawning -> live');
  assert.ok(harness.latchWrites.some((write) => write.value === true && write.reason === 'claim'));
  // This restore reached its live-PTY point, so the placeholder's queued input is flushed
  // exactly once, for the freshly created live session, under the generation production also
  // stamps on that session. The stub records the call; the queue/flush behavior itself is covered
  // by its own focused tests.
  const restored = sessions.get(id);
  assert.equal(harness.flushInputsCalls.length, 1, 'the queued input is flushed exactly once at the live-PTY point');
  assert.equal(harness.flushInputsCalls[0].placeholder, session, 'the flush names the placeholder that queued the bytes');
  assert.equal(harness.flushInputsCalls[0].target, restored, 'the flush writes through the freshly created live session');
  assert.equal(harness.flushInputsCalls[0].generation, restored._deferredInputGeneration,
    'the flush carries the generation production stamped on the live session');
  assert.deepEqual(harness.refuseInputsCalls, [], 'a restore that reached a live PTY refuses nothing');
});

test('an invalid PRESENT supplied plan is refused before the latch/budget claim -- zero reservation, planning, destroy or spawn', async () => {
  const id = 'sess-invalid-supplied-plan';
  const invalidPlans = [
    ['a plan for a different session', { sessionId: 'some-other-session', generation: 41 }],
    ['a plan with no session identity', { generation: 41 }],
    ['a plan with an empty session identity', { sessionId: '', generation: 41 }],
    ['a plan with a null session identity', { sessionId: null, generation: 41 }],
    ['a plan with a zero generation', { sessionId: id, generation: 0 }],
    ['a plan with a negative generation', { sessionId: id, generation: -3 }],
    ['a plan with a fractional generation', { sessionId: id, generation: 1.5 }],
    ['a plan with an unsafe generation', { sessionId: id, generation: Number.MAX_SAFE_INTEGER + 2 }],
    ['a plan with a numeric-string generation', { sessionId: id, generation: '41' }],
    ['a plan with a NaN generation', { sessionId: id, generation: Number.NaN }],
    ['a plan with an Infinity generation', { sessionId: id, generation: Infinity }],
    ['a plan with no generation at all', { sessionId: id }],
    ['an array in place of a plan', []],
    ['a bare string in place of a plan', 'plan'],
    // Falsy and non-object PRIMITIVES are PRESENT values, not absent ones. The server call site
    // currently normalizes `opts.preparedLaunchPlan || null` (server.js:56161) BEFORE the strict
    // helper sees them, so today these take the ordinary-allocation path and the refusal
    // assertions below fail -- that is the intended regression evidence until the production
    // worker stops normalizing and lets the settled strict contract decide. Only `undefined` and
    // `null` are absent (see the case right after this loop).
    ['a boolean false in place of a plan', false],
    ['a zero in place of a plan', 0],
    ['an empty string in place of a plan', ''],
    ['a NaN in place of a plan', Number.NaN],
    ['a boolean true in place of a plan', true],
    ['a number in place of a plan', 42],
    ['a symbol in place of a plan', Symbol('plan')],
  ];
  for (const [label, plan] of invalidPlans) {
    const harness = buildDeferredRestoreHarness({ generationStart: 101 });
    const session = deferredRestorePlaceholder(id, socket('bad'));
    session._resumeStormBudgetHeld = true;
    session._resumeStormBudgetTicket = 'held-ticket';
    harness.sessions.set(id, session);

    const ok = await harness._startDeferredRestoreSessionNow(session, { source: 'terminal-bootstrap', preparedLaunchPlan: plan });

    assert.equal(ok, false, `${label}: must be refused`);
    assert.equal(harness.sessions.get(id), session, `${label}: the original placeholder is retained`);
    assert.equal(session._restoreStarting, false, `${label}: the latch is never claimed`);
    assert.deepEqual(harness.latchWrites, [], `${label}: no latch write happens at all`);
    assert.equal(session._resumeStormBudgetHeld, false, `${label}: the held budget is released`);
    assert.deepEqual(harness.budgetReleases, [id], `${label}: exactly one release, for this placeholder`);
    assert.deepEqual(harness.ownerOp.calls, [], `${label}: nothing is reserved`);
    assert.deepEqual(harness.prepareCalls, [], `${label}: nothing is planned`);
    assert.deepEqual(harness.destroyCalls, [], `${label}: nothing is destroyed`);
    assert.deepEqual(harness.createCalls, [], `${label}: nothing is spawned`);
    assert.deepEqual(harness.sent, [], `${label}: nothing is sent to the client`);
    assert.ok(harness.diagnostics.some((row) => row.event === 'launch-plan-invalid'), `${label}: refused on the typed diagnostic path`);
  }
});

test('an ABSENT supplied plan is ordinary allocation -- undefined and null are the only absent values', async () => {
  for (const plan of [undefined, null]) {
    const harness = buildDeferredRestoreHarness({ generationStart: 101 });
    const id = 'sess-absent-supplied-plan';
    const session = deferredRestorePlaceholder(id, socket('absent'));
    harness.sessions.set(id, session);

    const reservedGenerations = [];
    const ok = await harness._startDeferredRestoreSessionNow(session, {
      source: 'terminal-bootstrap',
      preparedLaunchPlan: plan,
      onLaunchGenerationReserved: (value) => reservedGenerations.push(value),
    });

    assert.equal(ok, true, `plan ${String(plan)} must restore normally`);
    assert.deepEqual(harness.ownerOp.calls.map((call) => call.operation), ['reserveCodingSessionGeneration']);
    assert.equal(harness.ownerOp.calls[0].payload.ctmSessionId, id);
    assert.deepEqual(reservedGenerations, [101]);
    assert.equal(harness.prepareCalls.length, 1);
    assert.equal(harness.prepareCalls[0].generation, 101, 'the prepared spec carries the reserved generation');
    assert.equal(harness.createCalls.length, 1);
  }
});

test('an allocation failure after the latch claim releases the latch and the held budget and never plans, destroys or spawns', async () => {
  const ownerOp = gatedOwnerOp({ start: 91, mode: 'reject' });
  const harness = buildDeferredRestoreHarness({ ownerOp });
  const id = 'sess-allocation-failure';
  const session = deferredRestorePlaceholder(id, socket('f1'));
  session._resumeStormBudgetHeld = true;
  harness.sessions.set(id, session);

  const inFlight = harness._startDeferredRestoreSessionNow(session, { source: 'terminal-bootstrap' });
  await ownerOp.entered.promise;
  assert.equal(session._restoreStarting, true, 'the attempt claims its latch BEFORE the reservation');
  assert.deepEqual(harness.latchWrites.map((write) => [write.value, write.reason]), [[true, 'claim']]);
  assert.equal(ownerOp.calls.length, 1);
  assert.equal(ownerOp.calls[0].payload.ctmSessionId, id);

  ownerOp.released.resolve();
  assert.equal(await inFlight, false);

  assert.equal(session._restoreStarting, false, 'the refused attempt releases its claim');
  assert.deepEqual(
    harness.latchWrites.map((write) => [write.value, write.reason]),
    [[true, 'claim'], [false, 'LaunchGenerationUnavailable']],
  );
  assert.equal(session._resumeStormBudgetHeld, false, 'the held budget slot goes back');
  assert.deepEqual(harness.budgetReleases, [id]);
  assert.equal(session._launchPlanGeneration, undefined, 'a refused reservation writes no generation onto the placeholder');
  assert.equal(harness.sessions.get(id), session, 'the placeholder is retained for a later retry');
  assert.deepEqual(harness.prepareCalls, []);
  assert.deepEqual(harness.destroyCalls, []);
  assert.deepEqual(harness.createCalls, []);
  const refused = harness.diagnostics.filter((row) => row.event === 'launch-generation-refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].details.code, 'coding_model_generation_unavailable', 'the refusal is TYPED, not a generic catch');
});

test('a captured session deleted while its allocation is in flight must refuse superseded, not reject with a null dereference', async () => {
  const ownerOp = gatedOwnerOp({ start: 111 });
  const harness = buildDeferredRestoreHarness({ ownerOp });
  const id = 'sess-deleted-mid-allocation';
  const session = deferredRestorePlaceholder(id, socket('d1'));
  harness.sessions.set(id, session);

  const inFlight = harness._startDeferredRestoreSessionNow(session, { source: 'terminal-bootstrap' });
  await ownerOp.entered.promise;
  harness.sessions.delete(id); // the captured lifetime vanished while the reservation was in flight
  ownerOp.released.resolve();

  // A vanished lifetime is a typed refusal the caller can route to its own retry path. Reaching
  // into `live.ptyProcess` before comparing `live === captured.session` turns it into an
  // unhandled TypeError instead -- this assertion is the negative control for that.
  const [settled] = await Promise.allSettled([inFlight]);
  assert.equal(settled.status, 'fulfilled', `expected a typed refusal, got ${settled.reason?.name}: ${settled.reason?.message}`);
  assert.equal(settled.value, false);
  assert.equal(session._launchPlanGeneration, undefined, 'a superseded attempt writes no generation');
  assert.equal(session._restoreStarting, false, 'the claimed latch is released');
  // The refusal path runs the caller's own cleanup: no budget slot is still held afterwards, and
  // the release helper is entered for this placeholder. (The fixture's release hook normalizes
  // the flag to false, which is exactly what "no slot held" means here -- asserting `undefined`
  // would only be asserting that cleanup never ran.)
  assert.equal(session._resumeStormBudgetHeld, false, 'no resume-storm budget slot is left held by a superseded attempt');
  assert.ok(harness.budgetReleases.includes(id), 'the superseded attempt returns its held budget through the release helper');
  assert.ok(harness.latchWrites.some((write) => write.value === false), 'the claim is released through the latch helper, not merely left false');
  assert.equal(ownerOp.calls.length, 1, 'the reservation itself still happened exactly once');
  assert.deepEqual(harness.prepareCalls, [], 'a superseded attempt plans nothing');
  assert.deepEqual(harness.destroyCalls, []);
  assert.deepEqual(harness.createCalls, []);
});

test('replacing the session while its allocation is in flight refuses the stale attempt without mutating, destroying or spawning the replacement', async () => {
  const ownerOp = gatedOwnerOp({ start: 81 });
  const harness = buildDeferredRestoreHarness({ ownerOp });
  const { sessions, coordinator } = harness;
  const id = 'sess-replaced-mid-allocation';
  const session = deferredRestorePlaceholder(id, socket('r1'));
  session._resumeStormBudgetHeld = true;
  sessions.set(id, session);
  const replacement = { id, clients: [], _restoreDeferred: true, _modelProcessGeneration: 9 };

  const inFlight = harness._startDeferredRestoreSessionNow(session, { source: 'terminal-bootstrap' });
  await ownerOp.entered.promise;
  sessions.set(id, replacement); // a NEW lifetime for the same id, mid-await
  ownerOp.released.resolve();

  assert.equal(await inFlight, false);
  assert.equal(replacement._launchPlanGeneration, undefined, 'the replacement never inherits the superseded reservation');
  assert.equal(replacement._restoreStarting, undefined);
  assert.equal(replacement._modelProcessGeneration, 9, 'the replacement keeps its own provider generation');
  assert.equal(session._launchPlanGeneration, undefined, 'the superseded placeholder is not stamped either');
  assert.equal(session._restoreStarting, false, 'the superseded attempt releases its claim');
  assert.equal(session._resumeStormBudgetHeld, false);
  assert.deepEqual(harness.budgetReleases, [id]);
  assert.deepEqual(harness.prepareCalls, []);
  assert.deepEqual(harness.destroyCalls, [], 'neither lifetime is destroyed');
  assert.deepEqual(harness.createCalls, [], 'no process is spawned for the superseded reservation');
  // The consumed reservation is never handed to the next lifetime: the next allocation is
  // strictly higher, proven by the number itself rather than by any elapsed time.
  assert.equal(await coordinator.reserveGeneration(id, 0), 82);
});

// A confirmed remaining production gap: the helper proves
// the captured lifetime current and RETURNS; the caller then resumes and trusts that result
// without re-proving it. A queued microtask that moves the lifetime's provider identity in
// between is therefore launched under the superseded reservation. The production fix is a
// private successful-reservation receipt plus a synchronous caller-side revalidation right after
// the await; until it lands, this test must FAIL rather than accommodate the gap.
test('regression: a provider-identity change between the helper\'s ownership proof and the caller\'s continuation must not be launched', async () => {
  const ownerOp = sequenceOwnerOp(121);
  const harness = buildDeferredRestoreHarness({
    ownerOp,
    wrapReserve: (reserve) => async (sessionId, minimumGeneration) => {
      const result = await reserve(sessionId, minimumGeneration);
      // The queued microtask: the helper has already proved the captured lifetime current and
      // the caller has not resumed yet, so this mutation is invisible to both.
      const live = harness.sessions.get(sessionId);
      if (live) {
        live._providerResumeId = 'replaced-provider-thread';
        live._claudeSessionId = 'replaced-provider-thread';
      }
      return result;
    },
  });
  const id = 'sess-identity-moved-during-await';
  const session = deferredRestorePlaceholder(id, socket('r7'));
  session._launchPlanGeneration = 5; // a distinguishable pre-existing generation the caller must NOT overwrite
  session._resumeStormBudgetHeld = true;
  harness.sessions.set(id, session);

  const reservedGenerations = [];
  const ok = await harness._startDeferredRestoreSessionNow(session, {
    source: 'terminal-bootstrap',
    onLaunchGenerationReserved: (value) => reservedGenerations.push(value),
  });

  assert.equal(ok, false, 'a lifetime that moved during the reservation await must be refused');
  assert.equal(session._launchPlanGeneration, 5, 'the superseded generation is not overwritten');
  assert.deepEqual(reservedGenerations, [], 'no generation is announced for a superseded attempt');
  assert.deepEqual(harness.prepareCalls, [], 'nothing is planned under the superseded reservation');
  assert.deepEqual(harness.destroyCalls, []);
  assert.deepEqual(harness.createCalls, [], 'no PTY is spawned for the moved lifetime');
  assert.deepEqual(harness.sent, []);
  assert.equal(session._restoreStarting, false, 'the abandoned attempt still cleans up its latch');
  assert.equal(session._resumeStormBudgetHeld, false, 'and its held budget');
  assert.equal(ownerOp.calls.length, 1, 'the reservation itself still happened exactly once');
});
