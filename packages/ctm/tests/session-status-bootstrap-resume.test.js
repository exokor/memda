'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const SELECTORS_PATH = path.join(__dirname, '../public/js/core/session-selectors.js');
const SESSION_COMMANDS_PATH = path.join(__dirname, '../public/js/core/session-commands.js');

const INDEX_PATH = path.join(__dirname, '../public/index.html');

// The REAL onSessionsList and the helpers it reaches, as one script for vm.runInNewContext.
function inventorySources() {
  const index = fs.readFileSync(INDEX_PATH, 'utf8');
  const sources = ['onSessionsList', '_clearTerminalBootstrapAttempt', '_setSessionRestoreUiState', '_clearSessionRestoreUiState']
    .map((name) => extractFunctionSource(index, name, { kind: 'function', sourcePath: INDEX_PATH }).text);
  sources.push(extractFunctionSource(fs.readFileSync(SESSION_COMMANDS_PATH, 'utf8'), '_reconcileSessionListTabOwnership', {
    kind: 'function', sourcePath: SESSION_COMMANDS_PATH,
  }).text);
  sources.push(fs.readFileSync(SELECTORS_PATH, 'utf8'));
  return sources;
}

function inventoryHarness(session) {
  const indexPath = INDEX_PATH;
  const sources = inventorySources();
  const projections = [];
  const context = {
    Date, Set, Number, Object, clearTimeout, setTimeout,
    state: { sessions: new Map([['restore', session]]), tabOrder: ['restore'], activeTab: 'restore', _socketGeneration: 7, _lastStatusFrameAt: Date.now(), pendingCloseIds: new Map() },
    window: { _terminalBootstrapClient: { cancel() {} }, CTMSessionListDelta: require('../public/js/core/session-list-delta-client.js') },
    SessionPhase: require('../public/js/session-phase'),
    _sessionIsNativeMemda: () => false,
    _clientTimeMs: (value, fallback = 0) => Number(value) || fallback,
    normalizeLiveSessionStatus: (value) => value,
    _hydrateActiveSessionTitleMetadata() {}, _recentSessionForTabId: () => null,
    _applyTitleMirrorFromSessionRow() {}, _reconcileSessionLifecycleUi() {}, _applyLocalTranscriptMissing() {},
    _ensureCodexResumeLoadingOverlay() {}, _maybeRearmTerminalBootstrapFromInventory() {},
    _parseHashRoute: () => ({ params: {} }), _getSessionSurfaceRuntime: () => ({ markLive() {} }),
    _renderResumeChip() {}, _syncTerminalInputOwnership() {}, _resumeStateForSession: () => ({}),
    _clearServerPhaseCopy(s) { s._statusRow = null; },
    _applyMemdaLivenessBadge: (_s, value) => value,
    _applyBackgroundBadge: (_s, value) => value, _applyLoopingBadge: (_s, value) => value,
    statusAfterAttentionDismissal: (_s, value) => value,
    _memdaSessionHasRunningWork: () => false,
    _renderSessionsListProjection() { projections.push(context.getSessionStatus(session).cls); },
  };
  vm.runInNewContext(sources.join('\n') + '\nthis.api = { onSessionsList, _clearTerminalBootstrapAttempt };', context, { filename: indexPath });
  return {
    async apply(row) {
      await context.api.onSessionsList({ sessions: [{ id: 'restore', type: 'pty', phase: 'running', phaseCls: 'running', phaseAt: Date.now(), liveStatus: 'running', ...row }] }, { skipStreamStatusRefresh: true });
      assert.equal(projections.length, 1, 'the full inventory writer completes its final projection');
      return context.getSessionStatus(session);
    },
    ready() {
      assert.equal(context.api._clearTerminalBootstrapAttempt(session, 'restore', 'ready', {
        preserveRoute: true, keepCold: false, resetRetry: true, syncInput: false,
      }), true);
      return context.getSessionStatus(session);
    },
  };
}

for (const route of ['pending', 'awaiting-live']) {
  for (const [owner, local, meta] of [
    ['local resuming', { _restoreResuming: true }, {}],
    ['local starting', { _restoreStarting: true }, {}],
    ['metadata resuming', {}, { restoreResuming: true }],
    ['metadata snake starting', {}, { restore_starting: true }],
  ]) {
    for (const fields of ['false', 'absent']) {
      test(`actual inventory retains ${owner} ownership for ${route} route with ${fields} server restore fields`, async () => {
        const awaiting = route === 'awaiting-live' ? { since: 1, socketGeneration: 7 } : null;
        const session = { _id: 'restore', _terminalBootstrapPending: route === 'pending', _terminalBootstrapAwaitingLive: awaiting, ...local, meta };
        const harness = inventoryHarness(session);
        const incoming = fields === 'false' ? { restoreResuming: false, restoreStarting: false, restoreStatus: '' } : {};
        const status = await harness.apply(incoming);
        assert.equal(status.cls, 'running', 'fresh server verdict owns the badge during local restore');
        assert.equal(session._statusRow.status, 'running', 'inventory installs the fresh server verdict row');
        assert.equal(session._terminalBootstrapPending, route === 'pending');
        assert.equal(session._terminalBootstrapAwaitingLive, awaiting, 'the exact awaiting-live route is preserved');
        assert.equal(session.meta.liveStatus, 'running', 'incoming server metadata still updates');
        assert.equal(session._restoreResuming, owner.includes('resuming'), 'resuming ownership survives inventory metadata replacement');
        assert.equal(session._restoreStarting, owner.includes('starting'), 'starting ownership survives inventory metadata replacement');
        assert.equal(harness.ready().cls, 'running', 'ready-clear leaves the server verdict in charge');
        assert.equal(session._terminalBootstrapPending, false);
        assert.equal(session._terminalBootstrapAwaitingLive, null);
        assert.equal(session._restoreResuming, false);
        assert.equal(session._restoreStarting, false);
      });
    }
  }
}

for (const [name, session, row, expected] of [
  ['ordinary pending bootstrap', { _terminalBootstrapPending: true, meta: {} }, {}, 'running'],
  ['completed restore route', { _restoreResuming: true, meta: {} }, {}, 'running'],
  ['server Needs You', { _terminalBootstrapPending: true, _restoreResuming: true, meta: {} }, { liveStatus: 'waiting', phase: 'waiting', phaseCls: 'waiting' }, 'waiting'],
  ['server Exited', { _terminalBootstrapPending: true, _restoreResuming: true, meta: {} }, { liveStatus: 'exited', phase: 'exited', phaseCls: 'exited' }, 'exited'],
]) {
  test(`actual inventory preserves ${name} precedence`, async () => {
    assert.equal((await inventoryHarness({ _id: 'restore', ...session }).apply(row)).cls, expected);
  });
}

// Row isolation:
// one throwing row costs that row only. Before, a throw on row k skipped rows k+1..N AND the final
// machine-chip refresh + projection render, so a warm row whose terminal build threw emptied the sidebar.
test('a row that throws inside the real onSessionsList loop costs that row only', async () => {
  const projections = [];
  const chipRefreshes = [];
  const reports = [];
  const context = {
    Date, Set, Number, Object, clearTimeout, setTimeout,
    state: { sessions: new Map(), tabOrder: [], activeTab: null, _socketGeneration: 7, _lastStatusFrameAt: Date.now(), pendingCloseIds: new Map() },
    window: {
      _terminalBootstrapClient: { cancel() {} },
      CTMSessionListDelta: require('../public/js/core/session-list-delta-client.js'),
      ClientErrors: { report: (scope, error, details) => { reports.push({ scope, error, details }); return { first: reports.length === 1 }; } },
    },
    SessionPhase: require('../public/js/session-phase'),
    _sessionIsNativeMemda: () => false,
    _ensureTerminalSessionClientShape(id, meta) {
      context.state.sessions.set(id, { _id: id, term: null, needsTerminal: true, meta: { ...meta } });
    },
    _clientTimeMs: (value, fallback = 0) => Number(value) || fallback,
    normalizeLiveSessionStatus: (value) => value,
    _hydrateActiveSessionTitleMetadata(id) {
      if (id === 'row-2') throw new ReferenceError('FitAddon is not defined');
    },
    _recentSessionForTabId: () => null,
    _applyTitleMirrorFromSessionRow() {}, _reconcileSessionLifecycleUi() {},
    _ensureCodexResumeLoadingOverlay() {}, _maybeRearmTerminalBootstrapFromInventory() {},
    _parseHashRoute: () => ({ params: {} }), _getSessionSurfaceRuntime: () => ({ markLive() {}, remove() {} }),
    _clearServerPhaseCopy(s) { s._statusRow = null; },
    _applyMemdaLivenessBadge: (_s, value) => value,
    _applyBackgroundBadge: (_s, value) => value, _applyLoopingBadge: (_s, value) => value,
    statusAfterAttentionDismissal: (_s, value) => value,
    _memdaSessionHasRunningWork: () => false,
    refreshSessionMachineChips(rows) { chipRefreshes.push(rows.map((row) => row.id)); },
    _renderSessionsListProjection() { projections.push(Array.from(context.state.sessions.keys())); },
  };
  vm.runInNewContext(inventorySources().join('\n') + '\nthis.api = { onSessionsList };', context, { filename: INDEX_PATH });
  const rows = ['row-1', 'row-2', 'row-3'].map((id) => ({ id, type: 'pty' }));

  await context.api.onSessionsList({ sessions: rows }, { skipStreamStatusRefresh: true });

  assert.ok(context.state.sessions.has('row-1'), 'row 1 (before the throw) is in state.sessions');
  assert.ok(context.state.sessions.has('row-3'), 'row 3 (after the throw) is still processed');
  assert.ok(context.state.sessions.get('row-3').meta, 'row 3 got its metadata adoption');
  assert.deepEqual(context.state.tabOrder, ['row-1', 'row-2', 'row-3'], 'every row keeps its tab-order slot');
  assert.equal(projections.length, 1, '_renderSessionsListProjection runs once (the normal render, not skipped)');
  assert.equal(chipRefreshes.length, 1, 'refreshSessionMachineChips runs once');
  assert.deepEqual(reports.map((report) => report.scope), ['sessions-list-row'], 'one sessions-list-row report');
  assert.equal(reports[0].details.sessionId, 'row-2', 'the report names the failed row');
  assert.match(String(reports[0].error && reports[0].error.message), /FitAddon is not defined/);
});

// The client renders the server's verdict row and holds nothing. The old
// "pending terminal bootstrap keeps Resuming over a fresh server Running" trick is deleted;
// the resume state machine's own Resuming label covers that window.
function loadGetSessionStatus(stateOverride) {
  const selectors = fs.readFileSync(SELECTORS_PATH, 'utf8');
  const context = {
    Date,
    state: { _lastStatusFrameAt: Date.now(), ...(stateOverride || {}) },
    clearTimeout,
    setTimeout,
    _applyMemdaLivenessBadge: (_session, status) => status,
    _applyBackgroundBadge: (_session, status) => status,
    _applyLoopingBadge: (_session, status) => status,
    _memdaSessionHasRunningWork: () => false,
    statusAfterAttentionDismissal: (_session, status) => status,
    SessionPhase: require('../public/js/session-phase'),
  };
  vm.runInNewContext(selectors + '\nthis.getSessionStatus = getSessionStatus;', context, { filename: SELECTORS_PATH });
  return context.getSessionStatus;
}

const freshRow = (status, extra = {}) => ({ status, verdictAt: Date.now(), ...extra });

test('a pending restore bootstrap no longer masks a fresh server Running row (old: stayed Resuming; hold deleted)', () => {
  const getSessionStatus = loadGetSessionStatus();
  const session = {
    _terminalBootstrapPending: true,
    _restoreResuming: true,
    _statusRow: freshRow('running', { reason: 'turn:hook-start' }),
    meta: { liveStatus: 'running' },
  };
  const status = getSessionStatus(session);
  assert.equal(status.cls, 'running');
  assert.equal(status.text, 'Running');

  session._terminalBootstrapPending = false;
  session._terminalBootstrapAwaitingLive = { since: Date.now(), socketGeneration: 7 };
  assert.equal(getSessionStatus(session).cls, 'running', 'the awaiting-live handoff is not a status input either');
});

test('a server resuming row renders Resuming (the restore window is the server verdict, not a client hold)', () => {
  const getSessionStatus = loadGetSessionStatus();
  const status = getSessionStatus({ _statusRow: freshRow('resuming', { reason: 'restore:starting' }), meta: {} });
  assert.equal(status.cls, 'resuming');
  assert.equal(status.text, 'Resuming');
});

test('pending restore bootstrap never masks exited or server Needs You status', () => {
  const exited = loadGetSessionStatus()({
    _exited: true,
    _terminalBootstrapPending: true,
    _restoreResuming: true,
    meta: { liveStatus: 'exited' },
  });
  assert.equal(exited.cls, 'exited');
  assert.equal(exited.text, 'Exited');

  const waiting = loadGetSessionStatus()({
    _terminalBootstrapPending: true,
    _restoreResuming: true,
    _statusRow: freshRow('waiting_input', { reason: 'waiting:approval' }),
    meta: { liveStatus: 'waiting' },
  });
  assert.equal(waiting.cls, 'waiting');
  assert.equal(waiting.text, 'Needs You');
});

test('no status frame for > 15 s renders Stale, never Running; a parked session is exempt', () => {
  const getSessionStatus = loadGetSessionStatus();
  const row = { status: 'running', verdictAt: Date.now() };
  const status = getSessionStatus({ _statusRow: row, meta: {} });
  assert.equal(status.cls, 'running', 'fresh connection');
  // Age the connection: the same row, no frames for 16 s.
  const staleCtx = loadGetSessionStatus({ _lastStatusFrameAt: Date.now() - 16000 });
  const stale = staleCtx({ _statusRow: row, meta: {} });
  assert.equal(stale.cls, 'stale');
  assert.equal(stale.text, 'Stale');
  assert.equal(staleCtx({ _statusRow: row, meta: { lifecycleState: 'parked' } }).cls, 'running', 'parked has no heartbeat verdict');
});
