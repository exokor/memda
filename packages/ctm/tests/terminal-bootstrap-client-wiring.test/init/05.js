// @test-inputs: ../../../public/js/terminal/revived-chip.js ../../../public/js/terminal/runtime-21.js
'use strict';
const S = require('../state');
const createRoot = require('../parts/01-create-root');
const ifElse = require('../parts/02-if-else');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



// Sub-part (c)'s restore-starting narration was undone in the SAME
// synchronous call by (d)'s original unconditional clear, because
// _armTerminalBootstrapAwaitingLive's own transitional clear (reason 'restore-starting',
// keepAwaitingLive:true, preserveRoute:true) fell into the same "any non-ready reason clears
// restore-UI" branch. That test above did not catch it because it stubs
// _armTerminalBootstrapAwaitingLive instead of exercising the real function. This test drives
// the REAL _armTerminalBootstrapAwaitingLive + real _clearTerminalBootstrapAttempt chain end
// to end: a restore-starting failure must leave the narration standing, and only the 60s
// absolute awaiting-live deadline (a genuine give-up, (d) giveUp:true) may clear it.
test('restore-starting narration survives the real awaiting-live arm, and only the 60s give-up deadline clears it', () => {
  const timers = createRoot.fakeTimerQueue();
  const markLiveCalls = [];
  const context = {
    state: { _socketGeneration: 5, sessions: new Map() },
    Date, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    window: { _terminalBootstrapClient: { cancel: () => {} } },
    send: () => true,
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('restore-starting must never retry'); },
    _getSessionSurfaceRuntime: () => ({ markLive: (...args) => markLiveCalls.push(args) }),
    _applyServerRestoreStartingPhase: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_setSessionRestoreUiState')}\n`
      + `${createRoot.functionSource('_sendTerminalBootstrapAttemptClearedDiag')}\n`
      + `${createRoot.functionSource('_clearTerminalBootstrapAttempt')}\n`
      + `${createRoot.functionSource('_armTerminalBootstrapAwaitingLive')}\n`
      + 'let _lastDeclaredView = { ids: { has: () => true } };\n'
      + `${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n`
      + `${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'this.handleFailed = _handleTerminalBootstrapFailed;',
    context,
  );

  const session = {
    _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5, _terminalBootstrapRetryCount: 0,
  };
  context.state.sessions.set('s1', session);
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 's1', reason: 'restore-starting', retryable: true });

  // (c) wrote the narration; (d)'s transitional clear (inside the real
  // _armTerminalBootstrapAwaitingLive this handler just called) must not have undone it.
  assert.equal(session._restoreStarting, true,
    'the real awaiting-live arm must not undo the restore-starting narration (c) just wrote');
  assert.ok(session._restoreUiStartedAt > 0,
    'the real awaiting-live arm must not zero the restore-UI start timestamp');
  assert.equal(session._terminalBootstrapAwaitingLive?.socketGeneration, 5, 'the wait is armed');
  assert.equal(timers.size, 1, 'the 60s absolute deadline is armed');

  // The 60s absolute deadline fires with no liveness signal: a genuine give-up.
  timers.fireAll();
  assert.equal(session._restoreStarting, false, 'the 60s give-up deadline must clear the restore-starting narration');
  assert.equal(session._restoreUiStartedAt, 0, 'the 60s give-up deadline must zero the restore-UI start timestamp');
  assert.equal(session._terminalBootstrapAwaitingLive, null);
  assert.deepEqual(markLiveCalls, [['s1', false]], 'the give-up deadline is also the liveness-false signal');
});

test('_clearTerminalBootstrapAttempt clears restore-UI state on ready and on a real give-up, but never on a transitional clear', () => {
  const showLoadingOverlayCalls = [];
  const context = {
    clearTimeout: () => {},
    window: { _terminalBootstrapClient: { cancel: () => {} } },
    Date,
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _sendTerminalBootstrapAttemptClearedDiag: () => {},
    _showLoadingOverlay: (...args) => showLoadingOverlayCalls.push(args),
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_setSessionRestoreUiState')}\n${createRoot.functionSource('_clearTerminalBootstrapAttempt')}; this.clearAttempt = _clearTerminalBootstrapAttempt;`,
    context,
  );

  const readySession = { _restoreStarting: true, _restoreUiStartedAt: 999, _terminalBootstrapPending: true };
  context.clearAttempt(readySession, 'session-1', 'ready', { preserveRoute: true, keepCold: false, resetRetry: true });
  assert.equal(readySession._restoreStarting, false);
  assert.equal(readySession._restoreUiStartedAt, 0);

  // A real give-up: the caller asserts (via options.giveUp) that no further automatic
  // retry/re-request follows -- exactly what every real give-up call site now passes
  const giveUpSession = { _restoreStarting: true, _restoreUiStartedAt: 999, _terminalBootstrapPending: true };
  context.clearAttempt(giveUpSession, 'session-2', 'session-not-live', { giveUp: true });
  assert.equal(giveUpSession._terminalBootstrapRetryable, true, 'the give-up site is the one that sets retryable=true');
  assert.equal(giveUpSession._restoreStarting, false);
  assert.equal(giveUpSession._restoreUiStartedAt, 0);

  // A transitional clear (no options.giveUp, e.g. a mid-flight retry or the awaiting-live
  // arm's own reset) must NEVER undo standing restore-UI narration -- this is the exact
  // The regression this task fixed.
  const transitionalSession = { _restoreStarting: true, _restoreUiStartedAt: 999, _terminalBootstrapPending: true };
  context.clearAttempt(transitionalSession, 'session-3', 'restore-starting', {
    keepCold: true, preserveRoute: true, keepAwaitingLive: true,
  });
  assert.equal(transitionalSession._restoreStarting, true,
    'a transitional clear (no giveUp) must not undo the restore-starting narration');
  assert.equal(transitionalSession._restoreUiStartedAt, 999,
    'a transitional clear must not zero the restore-UI start timestamp');

  assert.equal(showLoadingOverlayCalls.length, 0, '_clearTerminalBootstrapAttempt must never show the full cover');
});

test('sessions-list inventory merge preserves stamped verdicts while still applying ordinary row metadata', () => {
  const stamped = {
    status: 'running', reason: 'accepted-reason', verdictAt: 1000, phaseReason: 'accepted-phase',
  };
  const existing = {
    _statusRow: stamped,
    _serverLiveStatus: 'running',
    meta: { liveStatus: 'running', status: 'running', label: 'old label' },
  };
  const sess = { id: 'stamped-missing-status', label: 'fresh label', inventoryOnly: 'refreshed' };
  const { context, titleMirrorCalls } = ifElse.executeSessionsListStatusMerge(existing, sess);

  assert.equal(existing._statusRow, stamped, 'a missing list verdict leaves the existing stamped row object intact');
  assert.equal(existing._statusRow.status, 'running');
  assert.equal(existing._statusRow.reason, 'accepted-reason');
  assert.equal(existing._statusRow.verdictAt, 1000);
  assert.equal(existing.meta.liveStatus, 'running');
  assert.equal(existing.meta.status, 'running');
  assert.equal(existing.meta.label, 'fresh label', 'ordinary inventory metadata still follows the list row');
  assert.equal(existing.meta.inventoryOnly, 'refreshed');
  assert.equal(context.acceptedStatusVerdict, false);
  assert.deepEqual(titleMirrorCalls, [[sess.id, existing, sess]], 'the real per-row merge still processes the title-mirror row');
});

test('stale list verdict is rejected, newer verdict replaces it, and a new legacy row may clear', () => {
  const prior = { status: 'running', reason: 'accepted-reason', verdictAt: 1000, phaseReason: 'accepted-phase' };
  const existing = {
    _statusRow: prior,
    _serverLiveStatus: 'running',
    meta: { liveStatus: 'running', status: 'running' },
  };
  const stale = { id: 'stamped-stale', label: 'stale inventory still applies', liveStatus: 'exited', verdictAt: 900, liveStatusAt: 1100 };
  const staleRun = ifElse.executeSessionsListStatusMerge(existing, stale);
  assert.equal(staleRun.context.acceptedStatusVerdict, false);
  assert.equal(existing._statusRow.status, 'running');
  assert.equal(existing._statusRow.reason, 'accepted-reason');
  assert.equal(existing._statusRow.verdictAt, 1000);
  assert.equal(existing._statusRow.phaseReason, 'accepted-phase');
  assert.equal(existing._serverLiveStatus, 'running', 'a rejected exited verdict cannot run exit side effects');
  assert.equal(existing.meta.liveStatus, 'running');
  assert.equal(existing.meta.status, 'running');
  assert.equal(existing.meta.label, 'stale inventory still applies');
  assert.deepEqual(staleRun.titleMirrorCalls, [[stale.id, existing, stale]]);

  const newer = { id: 'stamped-stale', label: 'new verdict', liveStatus: 'waiting', verdictAt: 1100, statusReason: 'new-reason' };
  const newerRun = ifElse.executeSessionsListStatusMerge(existing, newer);
  assert.equal(newerRun.context.acceptedStatusVerdict, true);
  assert.notEqual(existing._statusRow, prior, 'a newer accepted verdict replaces the stored row');
  assert.equal(existing._statusRow.status, 'waiting');
  assert.equal(existing._statusRow.reason, 'new-reason');
  assert.equal(existing._statusRow.verdictAt, 1100);
  assert.equal(existing.meta.liveStatus, 'waiting');
  assert.equal(existing.meta.label, 'new verdict');

  const legacy = { _statusRow: { status: 'idle' }, meta: { label: 'legacy' } };
  const unknown = { id: 'new-legacy-row', label: 'new inventory row', inventoryOnly: 'kept' };
  const legacyRun = ifElse.executeSessionsListStatusMerge(legacy, unknown);
  assert.equal(legacyRun.context.acceptedStatusVerdict, false);
  assert.equal(legacy._statusRow, null, 'a missing-status row may clear only the unstamped legacy copy');
  assert.equal(legacy.meta.label, 'new inventory row');
  assert.equal(legacy.meta.inventoryOnly, 'kept');
  assert.deepEqual(legacyRun.titleMirrorCalls, [[unknown.id, legacy, unknown]]);
});

test('ws.onopen zeroes only the verdict row on every known session before any other reconnect work -- terminal write/geometry clocks survive', () => {
  const onopenBlock = ifElse.arrowBlockSourceFrom(S.html, 'ws.onopen = () => {');
  const clearIndex = onopenBlock.indexOf('_clearServerPhaseCopy');
  assert.ok(clearIndex >= 0, 'ws.onopen must invoke _clearServerPhaseCopy');
  assert.equal(onopenBlock.includes('_invalidateLifecycleRunningState'), false,
    'ws.onopen must not call _invalidateLifecycleRunningState -- that also zeroes local-activity ' +
    'clocks (_lastOutputAt/meta.lastPtyActivity), which the terminal geometry/quiet guards read');
  const memdaIndex = onopenBlock.indexOf('MemdaSession');
  assert.ok(memdaIndex < 0 || clearIndex < memdaIndex,
    'the server-phase clear loop must be the first statement, before any MemdaSession work');

  const calls = [];
  let socketCurrent = false;
  const context = {
    state: { sessions: new Map() },
    ownsSocket: () => socketCurrent,
    window: {
      MemdaSession: {
        reconcilePromptOutbox: (...args) => calls.push(['reconcile', ...args]),
        drainPromptOutboxes: (...args) => calls.push(['drain', ...args]),
      },
    },
    qpRevalidateStaleDraft: (...args) => calls.push(['qp', ...args]),
  };
  // Use the REAL _clearServerPhaseCopy so this test proves the copy is actually zeroed, not just
  // that some function got called.
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_clearServerPhaseCopy')}\n`
      + `${createRoot.functionSource('_clearRestoreRetryNarration')}\n`
      + `const ws = {}; ${onopenBlock}; this.onopen = ws.onopen;`,
    context,
  );

  const staleSession = { _statusRow: { status: 'running', verdictAt: 1 } };
  context.state.sessions.set('stale-socket', staleSession);
  context.onopen();
  assert.equal(staleSession._statusRow.status, 'running', 'a retired lease/socket cannot apply open effects');
  assert.deepEqual(calls, [], 'a stale socket cannot reconcile prompts or revalidate drafts');
  context.state.sessions.clear();
  socketCurrent = true;

  const now = Date.now();
  const freshSession = {
    _statusRow: { status: 'running', verdictAt: now - 1000 },
    _lastOutputAt: now - 200,
    meta: { lastPtyActivity: now - 200 },
  };
  context.state.sessions.set('s1', freshSession);
  context.onopen();

  assert.equal(freshSession._statusRow, null);
  // The terminal's own write/geometry clocks must survive a reconnect untouched -- only the
  // verdict row is (b)'s job.
  assert.equal(freshSession._lastOutputAt, now - 200,
    '_lastOutputAt must not be zeroed by ws.onopen');
  assert.equal(freshSession.meta.lastPtyActivity, now - 200,
    'meta.lastPtyActivity must not be zeroed by ws.onopen');
});

test('onSessionRestoreDeferred applies the server-authored resuming phase only when starting is true', () => {
  const context = {
    Date, clearTimeout: () => {}, requestAnimationFrame: () => {},
    SessionPhase: ifElse.stubSessionPhase(),
    state: { sessions: new Map() },
    _terminalBufferLooksLikeRestorePlaceholder: () => false,
    _terminalBufferHasMeaningfulContent: () => true,
    _setSessionRestoreUiState: () => {},
    _dismissLoadingOverlay: () => {},
    _applySessionLifecycleState: () => {},
    _setSessionLifecycleBanner: () => {},
    _projectSessionParked: () => {},
    sessionLifecycleView: () => ({ state: 'idle' }),
    _setSessionWakingUi: () => {},
    _clearSessionLifecycle: () => {},
    // Clears the client-owned restore_retries_exhausted block at
    // the top of the handler, before it shows the cover.
    _clearExhaustedResumeBlock: () => {},
    _showLoadingOverlay: () => {},
    // The starting:true branch now
    // resets the cover label via this helper after mounting/upgrading the overlay.
    _setLoadingOverlayLabel: () => {},
    _terminalWriteTracked: () => {},
    // A non-starting frame retires the route before anything else.
    _clearTerminalBootstrapAttempt: () => {},
  };
  context.applyStatusRow = ifElse.loadApplyStatusRow().applyStatusRow;
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.frameSlotSource()}\n`
      + `${createRoot.functionSource('_applyServerRestoreStartingPhase')}\n`
      + `${createRoot.functionSource('_clearRestoreRetryNarration')}\n`
      + `${createRoot.functionSource('onSessionRestoreDeferred')}; this.onDeferred = onSessionRestoreDeferred;`,
    context,
  );

  const startingSession = {};
  context.state.sessions.set('s1', startingSession);
  context.onDeferred({ type: 'session-restore-deferred', id: 's1', starting: true });
  assert.equal(startingSession._statusRow.status, 'resuming');
  assert.equal(startingSession._statusRow.reason, 'restore:starting');
  assert.ok(startingSession._statusRow.verdictAt > 0);

  const notStartingSession = {};
  context.state.sessions.set('s2', notStartingSession);
  context.onDeferred({ type: 'session-restore-deferred', id: 's2', starting: false, message: '' });
  assert.equal(notStartingSession._statusRow, undefined,
    'starting:false must not touch the verdict row');
});

test('terminal-bootstrap-failed reason restore-starting applies the resuming phase; restore-blocked does not', () => {
  const calls = [];
  const context = {
    state: { _socketGeneration: 5, sessions: new Map() },
    Date, setTimeout, clearTimeout,
    SessionPhase: ifElse.stubSessionPhase(),
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    _clearTerminalBootstrapAttempt: (session, id, reason, options) => {
      calls.push(['clear', id, reason, options]);
      session._terminalBootstrapPending = false;
    },
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('must not retry in this test'); },
    _getSessionSurfaceRuntime: () => ({ markLive: (...args) => calls.push(['markLive', ...args]) }),
    _setSessionRestoreUiState: () => {},
  };
  context.applyStatusRow = ifElse.loadApplyStatusRow().applyStatusRow;
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_applyServerRestoreStartingPhase')}\n`
      + `${createRoot.functionSource('_armTerminalBootstrapAwaitingLive')}\n`
      + 'let _lastDeclaredView = { ids: { has: () => true } };\n'
      + `${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n`
      + `${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'this.handleFailed = _handleTerminalBootstrapFailed;',
    context,
  );

  const startingSession = { _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5 };
  context.state.sessions.set('s1', startingSession);
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 's1', reason: 'restore-starting', retryable: true });
  clearTimeout(startingSession._terminalBootstrapAwaitingLiveTimer);
  assert.equal(startingSession._statusRow.status, 'resuming');
  assert.equal(startingSession._statusRow.reason, 'restore:starting');
  assert.ok(startingSession._statusRow.verdictAt > 0);

  const blockedSession = { _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5 };
  context.state.sessions.set('s2', blockedSession);
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 's2', reason: 'restore-blocked', retryable: false });
  assert.equal(blockedSession._statusRow, undefined, 'restore-blocked must not touch the verdict row');
});

test('server restore-starting repaints the sidebar once across deferred and failed frames, and failed-only still repaints', () => {
  const renders = [];
  const context = {
    Date, setTimeout, clearTimeout, requestAnimationFrame: () => {},
    SessionPhase: ifElse.stubSessionPhase(),
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    applyStatusRow: ifElse.loadApplyStatusRow().applyStatusRow,
    state: { _socketGeneration: 5, sessions: new Map() },
    renderSessionList: (...args) => renders.push(args),
    _terminalBufferLooksLikeRestorePlaceholder: () => false,
    _terminalBufferHasMeaningfulContent: () => true,
    _setSessionRestoreUiState: () => {},
    _dismissLoadingOverlay: () => {},
    _applySessionLifecycleState: () => {},
    _setSessionLifecycleBanner: () => {},
    _projectSessionParked: () => {},
    sessionLifecycleView: () => ({ state: 'idle' }),
    _setSessionWakingUi: () => {},
    _clearSessionLifecycle: () => {},
    _clearExhaustedResumeBlock: () => {},
    _showLoadingOverlay: () => {},
    _setLoadingOverlayLabel: () => {},
    _terminalWriteTracked: () => {},
    _clearTerminalBootstrapAttempt: (session) => { session._terminalBootstrapPending = false; },
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('must not retry in this test'); },
    _getSessionSurfaceRuntime: () => ({ markLive: () => {} }),
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_applyServerRestoreStartingPhase')}\n`
      + `${createRoot.functionSource('_clearRestoreRetryNarration')}\n`
      + `${createRoot.functionSource('onSessionRestoreDeferred')}\n`
      + `${createRoot.functionSource('_armTerminalBootstrapAwaitingLive')}\n`
      + 'let _lastDeclaredView = { ids: { has: () => true } };\n'
      + `${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n`
      + `${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'this.onDeferred = onSessionRestoreDeferred; this.onFailed = _handleTerminalBootstrapFailed;',
    context,
  );

  const paired = { _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5 };
  context.state.sessions.set('paired', paired);
  context.onDeferred({ type: 'session-restore-deferred', id: 'paired', starting: true });
  context.onFailed({ type: 'terminal-bootstrap-failed', id: 'paired', reason: 'restore-starting', retryable: true });
  clearTimeout(paired._terminalBootstrapAwaitingLiveTimer);
  assert.deepEqual(renders, [[true]], 'the second restore-starting frame must not duplicate the full sidebar render');

  const failedOnly = { _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5 };
  context.state.sessions.set('failed-only', failedOnly);
  context.onFailed({ type: 'terminal-bootstrap-failed', id: 'failed-only', reason: 'restore-starting', retryable: true });
  clearTimeout(failedOnly._terminalBootstrapAwaitingLiveTimer);
  assert.deepEqual(renders, [[true], [true]], 'a failed-only restore-starting frame must still repaint');

  const stale = {
    _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5,
    _statusRow: { status: 'resuming', reason: 'restore:starting', verdictAt: Date.now() },
  };
  context.state._lastStatusFrameAt = Date.now() - 15_001; // feed silent > 15 s: the row renders Stale
  context.state.sessions.set('stale', stale);
  context.onFailed({ type: 'terminal-bootstrap-failed', id: 'stale', reason: 'restore-starting', retryable: true });
  clearTimeout(stale._terminalBootstrapAwaitingLiveTimer);
  assert.deepEqual(renders, [[true], [true], [true]],
    'renewing an identical row while the feed is stale (> 15 s) must repaint because the effective status changes from Stale');
});


test('work-start event retains restore narration until terminal bootstrap completes', () => {
  const runtime = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-21.js'), 'utf8');
  const SessionPhase = require('../../../public/js/session-phase');
  const session = { _terminalBootstrapPending: true, _restoreStarting: true, _restoreResuming: true };
  let clears = 0;
  const waiting = [];
  const context = {
    state: { sessions: new Map([['session', session]]) }, SessionPhase,
    clearCompactBannerForActivity() {},
    _clearSessionRestoreUiState(s) { clears += 1; s._restoreStarting = false; s._restoreResuming = false; },
    clearWaitingState(id, options) { waiting.push({ id, ...options }); },
  };
  vm.runInNewContext(createRoot.functionSourceFrom(runtime, 'onSessionResumed'), context);
  context.onSessionResumed({ id: 'session', timestamp: 11 });
  assert.equal(clears, 0, 'a work-start event must not clear pending terminal restore narration');
  assert.equal(session._activeTurnOpen, undefined, 'the client keeps no local turn state');
  assert.equal(waiting[0].markWorking, true);
  session._terminalBootstrapPending = false;
  context.onSessionResumed({ id: 'session', timestamp: 12 });
  assert.equal(clears, 1, 'normal resumed bookkeeping clears narration after readiness');
});

test('late restore-starting for an id outside the committed view cannot arm a deadline or rewrite provider state', () => {
  const timers = createRoot.fakeTimerQueue();
  const cancelled = [];
  const attemptTimer = timers.setTimeout(() => { throw new Error('departed attempt deadline must be cleared'); }, 12_000);
  const session = {
    _id: 'background', term: {}, needsAttach: true,
    _terminalBootstrapPending: true,
    _terminalBootstrapSocketGeneration: 5,
    _terminalBootstrapRequestSocketGeneration: 5,
    _terminalBootstrapRequestProcessGeneration: 17,
    _terminalBootstrapBaseSeq: 31,
    _terminalBootstrapAttemptTimer: attemptTimer,
    _terminalBootstrapRetryable: false,
    meta: { liveStatus: 'idle', lifecycleState: 'live' },
    _restoreStarting: false,
  };
  const context = {
    state: {
      _socketGeneration: 5,
      testLastDeclaredView: { ids: new Set(), activeId: '' },
      sessions: new Map([['background', session]]),
    },
    Date: { now: () => 1_000_000 },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    window: { _terminalBootstrapClient: { cancel: id => cancelled.push(id) } },
    _applyServerRestoreStartingPhase: () => { throw new Error('late background reply must not project resuming'); },
    _setSessionRestoreUiState: () => { throw new Error('late background reply must not alter restore UI'); },
    _clearTerminalBootstrapAttempt: (s) => { s._terminalBootstrapPending = false; },
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('restore-starting never retries'); },
    _getSessionSurfaceRuntime: () => ({ markLive: () => { throw new Error('no liveness claim'); } }),
  };
  vm.createContext(context);
  vm.runInContext(
    'let _lastDeclaredView = state.testLastDeclaredView;\n'
      + `${createRoot.functionSource('_armTerminalBootstrapAwaitingLive')}\n`
      + `${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n`
      + `${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'this.handleFailed = _handleTerminalBootstrapFailed;',
    context,
  );

  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 'background', reason: 'restore-starting', retryable: true });
  assert.equal(timers.size, 0, 'a departed view cannot receive a new 60s visual deadline');
  assert.equal(session._terminalBootstrapAwaitingLive, undefined);
  assert.deepEqual(cancelled, ['background'], 'the current client request is cancelled');
  assert.equal(session._terminalBootstrapAttemptTimer, null, 'the in-flight attempt deadline is cleared');
  assert.equal(session._terminalBootstrapPending, false);
  assert.equal(session._terminalBootstrapRequestSocketGeneration, 0);
  assert.equal(session._terminalBootstrapRequestProcessGeneration, 0);
  assert.equal(session._terminalBootstrapSocketGeneration, 0);
  assert.equal(session._terminalBootstrapBaseSeq, 0);
  assert.equal(session.needsAttach, true);
  assert.deepEqual(session.meta, { liveStatus: 'idle', lifecycleState: 'live' });
  assert.equal(session._restoreStarting, false);
});

test('a committed viewer still arms restore-starting and a later focused bootstrap uses the ordinary request path', () => {
  const timers = createRoot.fakeTimerQueue();
  const sent = [];
  const session = {
    _id: 'returning', term: {}, needsAttach: true,
    _terminalBootstrapPending: true,
    _terminalBootstrapSocketGeneration: 5,
    _terminalBootstrapRequestSocketGeneration: 5,
  };
  const context = {
    state: {
      _socketGeneration: 5, activeTab: 'returning',
      testLastDeclaredView: { ids: new Set(['returning']), activeId: 'returning' },
      ws: { readyState: 1, _ctmHelloReceived: true },
      sessions: new Map([['returning', session]]),
    },
    WebSocket: { OPEN: 1 },
    Date: { now: () => 1_000_000 },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    window: { _terminalBootstrapClient: { request: id => ({ type: 'terminal-bootstrap', id }) } },
    send: message => { sent.push(message); return true; },
    isSessionVisibleInSplit: () => false,
    _applyServerRestoreStartingPhase: () => {}, _setSessionRestoreUiState: () => {},
    _clearTerminalBootstrapAttempt: (s) => { s._terminalBootstrapPending = false; },
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('restore-starting never retries'); },
    _getSessionSurfaceRuntime: () => ({ markLive: () => {} }),
    _shouldDeferTerminalRestoreForConversation: () => false,
    _armTerminalBootstrapAttemptDeadline: () => {}, _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}), renderSessionList: () => {}, _renderResumeChip: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    'let _lastDeclaredView = state.testLastDeclaredView;\n'
      + `${createRoot.functionSource('_terminalBootstrapRequired')}\n`
      + `${createRoot.functionSource('_terminalBootstrapRequestIsFocused')}\n`
      + `${createRoot.functionSource('_requestTerminalBootstrap')}\n`
      + `${createRoot.functionSource('_armTerminalBootstrapAwaitingLive')}\n`
      + `${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n`
      + `${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'this.handleFailed = _handleTerminalBootstrapFailed; this.request = _requestTerminalBootstrap;',
    context,
  );

  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 'returning', reason: 'restore-starting', retryable: true });
  assert.equal(timers.size, 1, 'a committed viewer retains the existing await-live behavior');
  assert.equal(context.request(session, 'returning'), true);
  assert.deepEqual(sent.map(message => message.type), ['terminal-bootstrap'],
    'cold re-entry uses the ordinary focused bootstrap request');
});

// Source-contract check (this file's established idiom for index.html functions; onSessionsList
// has no require()/DOM harness). A session the user closed must not be preserved as an "Exited"
// tab in another window: onExit records the server's `intentional` flag and the stale-session
// cleanup preserves an exited session only when it was not a user close.
test('a user-closed (intentional) exit is not preserved as an Exited tab by the sessions-list cleanup', () => {
  const exit = createRoot.functionSource('onExit');
  assert.match(exit, /s[.]_exitIntentional = msg[.]intentional === true/);
  // functionSource() stops at the `{}` default parameter of onSessionsList, so slice by signature.
  const listStart = S.html.indexOf('async function onSessionsList(msg, options = {}) {');
  assert.ok(listStart >= 0, 'onSessionsList is missing');
  const list = S.html.slice(listStart, S.html.indexOf('\nfunction ', listStart + 1));
  assert.match(list, /if \(s[.]_exited && !s[.]_exitIntentional && !_isWorkerSession\(s\)\) \{\s*preservedExitedIds[.]add\(id\);/);
  // A delegated worker is never preserved as a ghost: its output lives in its report + transcript.
  const worker = createRoot.functionSource('_isWorkerSession');
  assert.match(worker, /agentRole \|\| s\?[.]meta\?[.]agent_role/);
  assert.match(worker, /=== 'worker'/);
});
S.REVIVED_FRAME = (id, at) => ({ type: 'session-wake-ready', id, source: 'revived', interruption: { interrupted: true, at } });

test('revived chip: show mounts the chip inside the session pane, never on body', () => {
  const f = ifElse.makeRevivedChipFakeRoot();
  const pane = f.addPane('a');
  const chip = ifElse.loadFreshRevivedChip(f.root);
  assert.equal(chip.show('a', 5), true);
  const el = pane.children.find((c) => c.className === 'ctm-revived-chip');
  assert.ok(el, 'chip is a child of #term-a');
  assert.equal(f.body.children.length, 0);
  assert.equal(el.textContent === 'turn interrupted by restart' || el.children.length > 0, true);
});

test('revived chip: a missing pane is remembered and mounted once by mountPending', () => {
  const f = ifElse.makeRevivedChipFakeRoot();
  const chip = ifElse.loadFreshRevivedChip(f.root);
  assert.equal(chip.show('b', 123), true);
  assert.equal(f.body.children.length, 0);
  assert.equal(chip.mountPending('b'), false, 'pane still absent');
  const pane = f.addPane('b');
  assert.equal(chip.mountPending('b'), true);
  assert.equal(pane.children.filter((c) => c.className === 'ctm-revived-chip').length, 1);
  assert.equal(chip.mountPending('b'), false);
});

test('revived chip: dismiss removes the chip, remembers id, and a different at shows again', () => {
  const f = ifElse.makeRevivedChipFakeRoot();
  const pane = f.addPane('b');
  const chip = ifElse.loadFreshRevivedChip(f.root);
  assert.equal(chip.onWakeReady(S.REVIVED_FRAME('b', 123)), true);
  const el = pane.children.find((c) => c.className === 'ctm-revived-chip');
  const btn = el.children.find((c) => c.className === 'ctm-revived-chip-dismiss');
  assert.ok(btn, 'dismiss button exists');
  assert.equal(btn.attrs['aria-label'], 'Dismiss');
  (btn.onclick || (() => { throw new Error('no onclick'); }))({ stopPropagation() {} });
  assert.equal(pane.children.some((c) => c.className === 'ctm-revived-chip'), false);
  assert.ok(String(f.store.get('ctm.revivedChip.dismissed')).includes('b:123'));
  const again = ifElse.loadFreshRevivedChip(f.root);
  assert.equal(again.shouldShow(S.REVIVED_FRAME('b', 123)), false);
  assert.equal(again.onWakeReady(S.REVIVED_FRAME('b', 123)), false);
  assert.equal(again.onWakeReady(S.REVIVED_FRAME('b', 456)), true);
});

test('revived chip: onSessionBusy clears the chip and the busy hooks are wired', () => {
  const f = ifElse.makeRevivedChipFakeRoot();
  const pane = f.addPane('a');
  const chip = ifElse.loadFreshRevivedChip(f.root);
  chip.show('a');
  assert.equal(chip.onSessionBusy('a'), true);
  assert.equal(pane.children.length, 0);
  const rt21 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-21.js'), 'utf8');
  const fnBody = (src, name) => { const i = src.indexOf('function ' + name + '('); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\nfunction ', i + 1)); };
  assert.match(fnBody(rt21, 'onSessionResumed'), /onSessionBusy\(/);
  assert.match(fnBody(S.html, 'onAuthoritativeStatus'), /onSessionBusy\(/);
  assert.match(fnBody(S.html, 'onSessionActivity'), /onSessionBusy\(/);
  assert.match(fnBody(S.html, 'setPaneVisible'), /mountPending\(/);
});

test('revived chip: throwing localStorage never throws out of the API', () => {
  const f = ifElse.makeRevivedChipFakeRoot({ storageThrows: true });
  f.addPane('a');
  const chip = ifElse.loadFreshRevivedChip(f.root);
  assert.doesNotThrow(() => {
    chip.shouldShow(S.REVIVED_FRAME('a', 1));
    chip.onWakeReady(S.REVIVED_FRAME('a', 1));
    chip.dismiss('a');
    chip.onSessionBusy('a');
    chip.mountPending('a');
  });
});

test('revived chip: module never appends to body or uses position:fixed', () => {
  const src = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'revived-chip.js'), 'utf8');
  assert.doesNotMatch(src, /body\.appendChild/);
  assert.doesNotMatch(src, /position:\s*fixed/);
});

test('revived chip: mountPending(id, pane) mounts into a detached pane that getElementById cannot see', () => {
  const f = ifElse.makeRevivedChipFakeRoot();
  const chip = ifElse.loadFreshRevivedChip(f.root);
  assert.equal(chip.show('c', 9), true);
  const detached = f.root.document.createElement('div'); // never registered by id
  assert.equal(f.root.document.getElementById('term-c'), null);
  assert.equal(chip.mountPending('c', detached), true);
  assert.equal(detached.children.filter((c) => c.className === 'ctm-revived-chip').length, 1);
  assert.equal(chip.onSessionBusy('c'), true);
  assert.equal(detached.children.length, 0, 'clear removes a chip mounted in a detached pane');
});

test('root draft initialization retains ambiguous local bytes instead of importing or deleting them', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const key = 'ctm:terminal-attachment-draft:legacy-instance:legacy-session';
  fixture.storage.setItem(key, JSON.stringify({ attachments: [{ attachmentId: 'legacy-private-row' }] }));
  const session = {};
  const state = { sessions: new Map([['legacy-session', session]]) };
  const queued = [];
  let restoreCalls = 0;
  const context = {
    state,
    window: { TerminalAttachmentDraft: {
      createDraft: () => ({ attachments: [], submission: null }),
      hydrateDraft: value => JSON.parse(value),
    } },
    localStorage: fixture.storage,
    _terminalRestoreDraftFromServer: () => { restoreCalls += 1; },
    queueMicrotask: callback => queued.push(callback),
    _terminalRootDraftLifetime: S.RootDraftLifetime.createRootDraftLifetime({
      access: fixture.runtime.createAccessFacade(), sessions: state.sessions,
      setTimeout, clearTimeout,
    }),
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_terminalAttachmentDraftState')}\nthis.initDraft = _terminalAttachmentDraftState;`, context);

  const draft = context.initDraft('legacy-session');

  assert.equal(fixture.storage.getItem(key), JSON.stringify({ attachments: [{ attachmentId: 'legacy-private-row' }] }));
  assert.deepEqual(Array.from(draft.attachments), []);
  assert.equal(queued.length, 1);
  fixture.runtime.invalidate();
  queued[0]();
  assert.equal(restoreCalls, 0, 'a hydration dispatch queued by A is suppressed after its lease retires');
});

test('root draft initializer does not adopt an unbranded prior session draft into a current lease', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const oldDraft = { attachments: [{ attachmentId: 'old-unbranded-private-row', status: 'ready' }] };
  const session = { _terminalAttachmentDraft: oldDraft };
  const state = { sessions: new Map([['same-id', session]]) };
  const context = {
    state,
    window: { TerminalAttachmentDraft: { createDraft: () => ({ attachments: [], submission: null }) } },
    queueMicrotask() {},
    _terminalRestoreDraftFromServer() {},
    _terminalRootDraftLifetime: S.RootDraftLifetime.createRootDraftLifetime({
      access: fixture.runtime.createAccessFacade(), sessions: state.sessions, setTimeout, clearTimeout,
    }),
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_terminalAttachmentDraftState')}\nthis.initDraft = _terminalAttachmentDraftState;`, context);

  const currentDraft = context.initDraft('same-id');

  assert.notEqual(currentDraft, oldDraft, 'new authority gets a fresh empty draft with no inherited private rows');
  assert.deepEqual(Array.from(currentDraft.attachments), []);
  assert.equal(oldDraft.attachments[0].attachmentId, 'old-unbranded-private-row', 'the old object is left untouched');
  fixture.runtime.invalidate();
});

test('root draft restore aborts held A body and hydrates a same-id B session under its own context', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const session = {};
  const sessions = new Map([['same-id', session]]);
  let releaseBody;
  let requestSignal;
  let renders = 0;
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions, setTimeout, clearTimeout,
  });
  const contextA = lifetime.createDraft('same-id', session, () => ({ attachments: [] }));
  const browser = {
    state: { sessions, token: 'A-token' },
    window: { CTM_IMAGE_SERVER_DELIVERY: true, TerminalAttachmentDraft: {}, console },
    _terminalRootDraftLifetime: lifetime,
    fetch: async (_url, options) => {
      if (requestSignal) return { ok: true, json: async () => ({ images: [] }) };
      requestSignal = options.signal;
      return { ok: true, json: () => new Promise(resolve => { releaseBody = resolve; }) };
    },
    _terminalRenderAttachmentDraft: () => { renders += 1; },
    _terminalReconcileAttachmentState() {},
    _terminalScheduleDraftRecoverySweep() {},
  };
  vm.createContext(browser);
  const restoreFunctions = `${createRoot.maskedFunctionSourceFrom(S.rawHtml, '_terminalRestoreDraftFromServer')}\n`
    + createRoot.maskedFunctionSourceFrom(S.rawHtml, '_terminalRestoreDraftFromServerOwned');
  vm.runInContext(`${restoreFunctions}\nthis.restore = _terminalRestoreDraftFromServer;`, browser);

  const pending = browser.restore('same-id', contextA.draft, contextA);
  while (!releaseBody) await new Promise(resolve => setImmediate(resolve));
  const sessionB = {};
  sessions.set('same-id', sessionB);
  const contextB = lifetime.createDraft('same-id', sessionB, () => ({ attachments: [] }));
  const abortedBeforeBodyRelease = requestSignal.aborted;
  assert.ok(contextB, 'the current B session receives its own fresh draft context');
  assert.equal(await browser.restore('same-id', contextB.draft, contextB), true);
  releaseBody({ images: [] });
  await pending;

  assert.equal(abortedBeforeBodyRelease, true, 'the fetch signal stays owned through response.json()');
  assert.equal(renders, 1, 'B hydration renders once and late A body completion does not render again');
  assert.equal(lifetime.current(contextA), false);
  fixture.runtime.invalidate();
});

test('Root restore carries the originating context through queued legacy attach dispatch', async t => {
  await t.test('retired A attach is refused after same-id B replaces the session', async () => {
    const result = await createRoot.runRootDraftRestoreDispatch({ serverDelivery: false, replaceBeforeDispatch: true });
    assert.equal(result.bCurrent, true);
    assert.equal(result.attaches, 0, 'the queued legacy attach callback cannot dispatch with B authority');
  });
  await t.test('current false-branch dispatch keeps its original context', async () => {
    const result = await createRoot.runRootDraftRestoreDispatch({ serverDelivery: false, replaceBeforeDispatch: false });
    assert.equal(result.attaches, 1);
    assert.equal(result.attachContext, result.contextA, 'the queued callback receives the exact captured context');
  });
  await t.test('server-delivery hydration stays render-only', async () => {
    const result = await createRoot.runRootDraftRestoreDispatch({ serverDelivery: true, replaceBeforeDispatch: false });
    assert.equal(result.attaches, 0, 'server-owned rows never enter native client attach');
    assert.equal(result.rendered, 1);
  });
});

test('context-owned native attach continuations have no post-retirement side effects', async t => {
  await t.test('late native success does not attach, render, meter, or settle A into B', async () => {
    const h = await createRoot.createRootDraftAttachHarness();
    const pending = h.browser.attachNow('same-id', h.attachment, h.contextA);
    await h.waitForNative();
    const contextB = h.replaceWithB();
    h.resolveNative({ ok: true, mode: 'path' });
    assert.equal(await pending, false);
    assert.equal(h.contextA.draft.attachments[0].status, 'attaching');
    assert.equal(contextB.draft.attachments.length, 0);
    assert.deepEqual(h.counts, { renders: 1, settles: 0, reads: 0, completes: 0, metrics: 0, diagnostics: 0 });
    h.fixture.runtime.invalidate();
  });
  await t.test('late native rejection cannot read or fail a current same-id attachment', async () => {
    const h = await createRoot.createRootDraftAttachHarness();
    const pending = h.browser.attachNow('same-id', h.attachment, h.contextA);
    await h.waitForNative();
    const contextB = h.replaceWithB();
    h.rejectNative(new Error('A native attach rejected'));
    assert.equal(await pending, false);
    assert.equal(h.contextA.draft.attachments[0].status, 'attaching');
    assert.equal(contextB.draft.attachments.length, 0);
    assert.deepEqual(h.counts, { renders: 1, settles: 0, reads: 0, completes: 0, metrics: 0, diagnostics: 0 });
    h.fixture.runtime.invalidate();
  });
  await t.test('current native success keeps its established attached projection', async () => {
    const h = await createRoot.createRootDraftAttachHarness();
    const pending = h.browser.attachNow('same-id', h.attachment, h.contextA);
    await h.waitForNative();
    h.resolveNative({ ok: true, mode: 'path' });
    assert.equal(await pending, true);
    assert.equal(h.attachment.status, 'attached');
    assert.equal(h.counts.metrics, 1);
    assert.equal(h.counts.renders, 2);
    assert.equal(h.counts.settles, 1);
    h.fixture.runtime.invalidate();
  });
  await t.test('current native rejection still records the established failure projection', async () => {
    const h = await createRoot.createRootDraftAttachHarness();
    const pending = h.browser.attachNow('same-id', h.attachment, h.contextA);
    await h.waitForNative();
    h.rejectNative(new Error('current attach failure'));
    assert.equal(await pending, false);
    assert.equal(h.attachment.status, 'failed');
    assert.equal(h.counts.reads, 1);
    assert.equal(h.counts.metrics, 1);
    assert.equal(h.counts.diagnostics, 1);
    assert.equal(h.counts.renders, 2);
    assert.equal(h.counts.settles, 1);
    h.fixture.runtime.invalidate();
  });
});

test('context-owned delivery and read retain request ownership through response-body parsing', async t => {
  await t.test('delivery completion aborts and does not project an A preview after B replaces A', async () => {
    const result = await createRoot.runHeldRootDraftHttpBody('complete');
    assert.equal(result.abortedBeforeBodyRelease, true);
    assert.equal(result.result, null);
    assert.equal(result.contextB.session._terminalAttachmentDraft.attachments.length, 0);
  });
  await t.test('draft recovery read aborts and does not return an A image after B replaces A', async () => {
    const result = await createRoot.runHeldRootDraftHttpBody('read');
    assert.equal(result.abortedBeforeBodyRelease, true);
    assert.equal(result.result, null);
  });
});

test('context-owned retry does not begin another physical attempt after same-id replacement during backoff', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const sessions = new Map();
  const sessionA = {};
  sessions.set('same-id', sessionA);
  let releaseBackoff;
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions,
    setTimeout: callback => { releaseBackoff = callback; return 0; }, clearTimeout,
  });
  const contextA = lifetime.createDraft('same-id', sessionA, () => S.TerminalAttachmentDraft.createDraft());
  let fetchCount = 0;
  const browser = {
    _terminalRootDraftLifetime: lifetime,
    fetch: async () => { fetchCount += 1; return { ok: false, status: 503 }; },
  };
  vm.createContext(browser);
  vm.runInContext(`${createRoot.maskedFunctionSourceFrom(S.rawHtml, '_terminalFetchWithRetry')}\nthis.retry = _terminalFetchWithRetry;`, browser);
  const pending = browser.retry('/api/retry', {}, { attempts: 3, isCurrent: () => lifetime.current(contextA) });
  while (!releaseBackoff) await new Promise(resolve => setImmediate(resolve));
  const sessionB = {};
  sessions.set('same-id', sessionB);
  lifetime.createDraft('same-id', sessionB, () => S.TerminalAttachmentDraft.createDraft());
  releaseBackoff();
  const result = await pending;
  assert.equal(fetchCount, 1);
  assert.equal(result, null);
  fixture.runtime.invalidate();
});

// The draft-DELETE lifetime: a held DELETE response that lands after the root or the
// row has been replaced is not success, and it must not remove, release, render or meter anything.
test('draft DELETE lifetime refuses a held result whose root or row was replaced', async t => {
  await t.test('a held DELETE never removes a replacement object that reuses the client id', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const pending = h.browser.removeDraft('same-id', h.attachment, 'fixture-removed');
    await h.entered;
    assert.equal(S.TerminalAttachmentDraft.removeAttachment(h.contextA.draft, h.attachment.clientId), true,
      'the local row is replaced while the DELETE is held');
    const replacement = S.TerminalAttachmentDraft.addUploading(h.contextA.draft, {
      clientId: h.attachment.clientId, attachmentId: 'server-B', etag: 'etag-B', mode: 'path', previewUrl: '/preview-B',
    });
    S.TerminalAttachmentDraft.markReady(h.contextA.draft, replacement.clientId, replacement);
    h.resolveResponse({ ok: true, status: 200 });
    assert.equal(await pending, false, 'the stale DELETE is not success for the newer row');
    assert.equal(h.contextA.draft.attachments.includes(replacement), true, 'the replacement object is retained');
    assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
    assert.deepEqual(h.warnings, [], 'a stale result logs no cleanup failure');
  });

  await t.test('a held DELETE never removes, renders or releases after its own root context is replaced', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const pending = h.browser.removeDraft('same-id', h.attachment, 'fixture-removed');
    await h.entered;
    const sessionB = {};
    h.sessions.set('same-id', sessionB);
    const contextB = h.lifetime.createDraft('same-id', sessionB, () => S.TerminalAttachmentDraft.createDraft());
    sessionB._terminalAttachmentDraftContext = contextB;
    assert.equal(h.lifetime.current(h.contextA), false, 'the retired root context cannot own the result');
    assert.equal(h.lifetime.current(contextB), true, 'the replacement root context owns the same session id');
    h.resolveResponse({ ok: true, status: 200 });
    assert.equal(await pending, false, 'the retired root context does not adopt the late DELETE result');
    assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
    assert.deepEqual(h.warnings, []);
  });

  await t.test('a live DELETE still removes exactly its own original attachment once', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const pending = h.browser.removeDraft('same-id', h.attachment, 'fixture-removed');
    await h.entered;
    h.resolveResponse({ ok: true, status: 200 });
    assert.equal(await pending, true, 'the live owner keeps its established success result');
    assert.equal(h.contextA.draft.attachments.includes(h.attachment), false, 'the original row is gone');
    assert.deepEqual(h.effects, { render: 1, metric: 1, release: 1 });
  });
});

test('draft DELETE preserves live failure and not-found behavior without releasing the wrong source', async t => {
  for (const status of [404, 409]) await t.test('HTTP ' + status, async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    h.resolveResponse({ ok: false, status });
    assert.equal(await h.browser.removeDraft('same-id', h.attachment, 'fixture-removed'), status === 404);
    assert.equal(h.contextA.draft.attachments.includes(h.attachment), status !== 404);
    assert.deepEqual(h.effects, { render: 1, metric: 1, release: status === 404 ? 1 : 0 });
    assert.equal(h.warnings.length, status === 404 ? 0 : 1);
  });
});

test('retiring the draft root aborts its actual DELETE and ignores a late rejection', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  const pending = h.browser.removeDraft('same-id', h.attachment, 'fixture-removed');
  await h.entered;
  const signal = h.readFetchSignal();
  h.fixture.runtime.invalidate();
  h.rejectResponse(Object.assign(new Error('controlled late abort'), { name: 'AbortError' }));
  assert.equal(await pending, false);
  assert.ok(signal, 'the actual fetch must receive the owning context controller signal');
  assert.equal(signal.aborted, true);
  assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
  assert.deepEqual(h.warnings, []);
});

test('draft DELETE does not retry physical HTTP work after retirement during its backoff', async t => {
  let enteredBackoff;
  let resumeBackoff;
  const backoff = new Promise(resolve => { enteredBackoff = resolve; });
  const h = await createRoot.createRootDraftDeleteHarness(t, {
    setTimeoutFn: callback => { resumeBackoff = callback; enteredBackoff(); return 0; },
    clearTimeoutFn() {},
  });
  let fetches = 0;
  h.browser.fetch = async () => ({ ok: ++fetches > 1, status: fetches === 1 ? 503 : 200 });
  const pending = h.browser.removeDraft('same-id', h.attachment, 'fixture-removed');
  await backoff;
  h.fixture.runtime.invalidate();
  resumeBackoff();
  assert.equal(await pending, false);
  assert.equal(fetches, 1);
  assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
});

test('draft DELETE snapshots its exact route, optional revision and explicit purge policy', async t => {
  for (const purge of [undefined, true, 'true']) await t.test('purge ' + String(purge), async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    h.resolveResponse({ ok: true, status: 200 });
    assert.equal(await h.browser.deleteDraft('same-id', h.attachment, { purge }), true);
    assert.equal(h.requests.length, 1);
    const request = h.requests[0];
    const url = new URL(request.url, 'https://draft.test');
    assert.equal(url.pathname, '/api/sessions/same-id/image-drafts/server-A');
    assert.equal(url.searchParams.get('purge'), purge === true ? '1' : null);
    assert.equal(url.searchParams.get('token'), 'root-A-token');
    assert.equal(request.options.method, 'DELETE');
    assert.equal(request.options.headers['If-Match'], 'etag-A');
  });
  await t.test('request-id cancellation before the durable upload response', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    h.attachment.attachmentId = '';
    h.resolveResponse({ ok: true, status: 200 });
    assert.equal(await h.browser.deleteDraft('same-id', h.attachment, { cancelRequest: true }), true);
    const url = new URL(h.requests[0].url, 'https://draft.test');
    assert.equal(url.pathname, '/api/sessions/same-id/image-drafts');
    assert.equal(url.searchParams.get('request_id'), 'client-A');
    assert.equal(url.searchParams.get('purge'), '1');
  });
});