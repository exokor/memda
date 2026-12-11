'use strict';

// Re-arm "when the failure cause has
// changed" -- a supervisor reset/DEGRADED transition, a session-wake-ready, a fresh
// sessions-list naming the session live, or a visibility return each re-arm at most once per
// TERMINAL_BOOTSTRAP_REARM_MIN_MS (5000ms). _maybeRearmTerminalBootstrapOnStateChange is the
// generic entry point for the non-inventory triggers; it shares its eligibility predicate
// (_terminalBootstrapRearmPreconditionsMet) with _maybeRearmTerminalBootstrapFromInventory --
// this file exercises that shared behavior end to end.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function functionSource(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} is missing`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < html.length; index += 1) {
    if (html[index] === '{') depth += 1;
    else if (html[index] === '}' && --depth === 0) return html.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function constStatementSource(name) {
  const start = html.indexOf(`const ${name} = `);
  assert.ok(start >= 0, `${name} is missing`);
  let depth = 0;
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ';' && depth === 0) return html.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function loadRearmContext(nowFn) {
  const calls = [];
  const context = {
    state: { _socketGeneration: 4, activeTab: 's1', sessions: new Map() },
    isSessionVisibleInSplit: () => false,
    normalizeLiveSessionStatus: (status) => String(status || ''),
    Date: { now: nowFn },
    _clearTerminalBootstrapAttempt: (session, id, reason, options) => {
      calls.push(['clear', id, reason, options]);
      // Mirror the real clear's resetRetry side effect so a real request can follow.
      if (options && options.resetRetry === true) {
        session._terminalBootstrapPending = false;
      }
    },
    _requestTerminalBootstrap: (session, id) => { calls.push(['request', id]); return true; },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
  };
  vm.createContext(context);
  vm.runInContext(
    `${constStatementSource('TERMINAL_BOOTSTRAP_REARM_REASONS')}\n`
    + `${constStatementSource('TERMINAL_BOOTSTRAP_REARM_MIN_MS')}\n`
    + `${functionSource('_terminalBootstrapRequestIsFocused')}\n`
    + `${functionSource('_terminalBootstrapRearmPreconditionsMet')}\n`
    + `${functionSource('_attemptTerminalBootstrapRearm')}\n`
    + `${functionSource('_maybeRearmTerminalBootstrapFromInventory')}\n`
    + `${functionSource('_maybeRearmTerminalBootstrapOnStateChange')}\n`
    + 'this.rearmFromInventory = _maybeRearmTerminalBootstrapFromInventory;\n'
    + 'this.rearmOnStateChange = _maybeRearmTerminalBootstrapOnStateChange;',
    context,
  );
  return { context, calls };
}

// The latched 'restore-deferred' attempt must be released by each of the
// three START/WAKE signals, and ONLY by them. This loader wires the REAL signal handlers
// (onSessionRestoreStarted / onSessionLifecycleEvent / onSessionLifecycleResult) and the REAL rearm
// ladder + _requestTerminalBootstrap, so "exactly one terminal-bootstrap" is counted on the wire
// rather than asserted against a stub. Every UI/overlay/telemetry side effect is a no-op.
function loadWakeSignalContext() {
  const calls = { sent: [], timers: [] };
  const now = 9_000_000;
  const bootstrapClient = require('../public/js/terminal-bootstrap-client');
  const context = {
    console: { warn() {}, log() {} },
    Map, Set, Number, String, Boolean, Array, Math, JSON,
    Date: { now: () => now },
    WebSocket: { OPEN: 1 },
    state: {
      _socketGeneration: 8, activeTab: 's1', sessions: new Map(),
      ws: { readyState: 1, _ctmHelloReceived: true },
    },
    setTimeout: (callback, ms) => { calls.timers.push({ callback, ms }); return calls.timers.length; },
    clearTimeout: () => {},
    send: (msg) => { calls.sent.push(msg); return true; },
    isSessionVisibleInSplit: () => false,
    normalizeLiveSessionStatus: (status) => String(status || ''),
    _shouldDeferTerminalRestoreForConversation: () => false,
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
    renderSessionList: () => {},
    renderTabs: () => {},
    _renderResumeChip: () => {},
    _getSessionSurfaceRuntime: () => ({ markLive: () => {} }),
    _settleTerminalBootstrapRecovery: () => {},
    _subscribeVisibleSessions: () => {},
    focusTerminalIfSafe: () => {},
    _armTerminalActivationGridCorrectionIfNeeded: () => {},
    _queueTerminalActivationGridCorrection: () => {},
    terminalBootstrapRetryDelayMs: bootstrapClient.terminalBootstrapRetryDelayMs,
    TERMINAL_BOOTSTRAP_CLIENT_ATTEMPT_TIMEOUT_MS: 12_000,
    // Referenced as an ARGUMENT by onSessionRestoreStarted before the (stubbed) callee is called.
    STATE_SYNC_VISIBLE_SCROLLBACK_RETRY_MS: 5_000,
    // onSessionRestoreStarted's UI/overlay side effects:
    _clearExhaustedResumeBlock: () => false,
    _clearRestoreRetryNarration: () => false,
    _hasPaintedCachedResumeSnapshot: () => false,
    _dismissLoadingOverlay: () => {},
    _showLoadingOverlay: () => {},
    _setLoadingOverlayLabel: () => {},
    _maybeSeedStateSyncResumeScrollback: () => {},
    _scheduleStateSyncVisibleScrollbackHealth: () => {},
    _terminalBufferHasMeaningfulContent: () => true,
    _maybeMarkTerminalViewReady: () => {},
    requestOwnerFrame: () => {},
    _terminalRenderCheckFullyRendered: () => {},
    // onSessionLifecycleEvent / onSessionLifecycleResult side effects:
    _clearSessionLifecycle: () => {},
    _setSessionLifecycleBanner: () => {},
    _ackLifecycleWakeTuiPaintedAfterFrame: () => {},
    _resolveTerminalBootstrapAwaitingLive: () => false,
    _releaseLifecycleWakeRequest: () => {},
    toast: () => {},
    window: {
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
      TerminalBootstrapClient: bootstrapClient,
      _terminalBootstrapClient: {
        request: (id, lastAppliedSeq, processGeneration) => ({ type: 'terminal-bootstrap', id, lastAppliedSeq, processGeneration }),
        cancel: () => {},
      },
    },
  };
  vm.createContext(context);
  vm.runInContext([
    constStatementSource('TERMINAL_BOOTSTRAP_REARM_REASONS'),
    constStatementSource('TERMINAL_BOOTSTRAP_RETRY_BUDGET'),
    constStatementSource('TERMINAL_BOOTSTRAP_REARM_MIN_MS'),
    functionSource('_sendTerminalBootstrapAttemptClearedDiag'),
    functionSource('_clearTerminalBootstrapAttempt'),
    functionSource('_armTerminalBootstrapAttemptDeadline'),
    functionSource('_terminalBootstrapRequestIsFocused'),
    functionSource('_terminalBootstrapRequired'),
    functionSource('_requestTerminalBootstrap'),
    functionSource('_terminalBootstrapRearmPreconditionsMet'),
    functionSource('_attemptTerminalBootstrapRearm'),
    functionSource('_maybeRearmTerminalBootstrapOnStateChange'),
    functionSource('_applySessionLifecycleState'),
    functionSource('onSessionLifecycleEvent'),
    functionSource('onSessionRestoreStarted'),
    functionSource('onSessionLifecycleResult'),
    'this.onLifecycleEvent = onSessionLifecycleEvent;',
    'this.onRestoreStarted = onSessionRestoreStarted;',
    'this.onLifecycleResult = onSessionLifecycleResult;',
    'this.rearm = _maybeRearmTerminalBootstrapOnStateChange;',
  ].join('\n'), context);
  return {
    context,
    calls,
    // A focused session already latched by a non-starting session-restore-deferred frame.
    session: () => {
      const s = {
        _id: 's1', term: {}, meta: {}, needsAttach: false,
        _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'restore-deferred',
      };
      context.state.sessions.set('s1', s);
      return s;
    },
    bootstrapRequests: () => calls.sent.filter((m) => m && m.type === 'terminal-bootstrap'),
  };
}

test('session-restore-started releases the restore-deferred latch with exactly one terminal-bootstrap', () => {
  const h = loadWakeSignalContext();
  h.session();
  assert.equal(h.context.onRestoreStarted({ id: 's1' }), undefined);
  assert.equal(h.bootstrapRequests().length, 1, 'the started signal must send exactly one bootstrap');
  assert.equal(h.bootstrapRequests()[0].id, 's1');
  assert.equal(h.calls.sent.filter((m) => m.type === 'terminal-bootstrap').length, 1,
    'no second request may follow the release');
});

test('session-wake-ready releases the restore-deferred latch with exactly one terminal-bootstrap', () => {
  const h = loadWakeSignalContext();
  h.session();
  h.context.onLifecycleEvent({ type: 'session-wake-ready', id: 's1' });
  assert.equal(h.bootstrapRequests().length, 1, 'session-wake-ready must release the latch once');
  assert.equal(h.bootstrapRequests()[0].id, 's1');
});

test('a successful wake verdict (action:wake ok:true status:started) releases the latch with exactly one terminal-bootstrap', () => {
  const h = loadWakeSignalContext();
  h.session();
  h.context.onLifecycleResult({ id: 's1', action: 'wake', ok: true, status: 'started' });
  assert.equal(h.bootstrapRequests().length, 1, 'the wake-started verdict must release the latch once');
  assert.equal(h.bootstrapRequests()[0].id, 's1');
});

test('a non-starting deferred session is never revived by inventory refreshes or generic state changes', () => {
  let now = 4_000_000;
  const { context, calls } = loadRearmContext(() => now);
  // The live shape of the parked frame: retryable latch, reason 'restore-deferred', nothing
  // starting, focused tab, no in-flight request.
  const session = {
    _id: 's1', _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'restore-deferred',
  };
  context.state.sessions.set('s1', session);

  // Inventory refreshes (a parked session keeps appearing in the list) -- zero requests.
  for (let i = 0; i < 3; i += 1) {
    now += 7_000;
    assert.equal(context.rearmFromInventory(session, { id: 's1', liveStatus: 'parked' }, { restoring: false }), false);
  }
  // Generic state-change triggers (visibility return, supervisor reset) -- zero requests.
  assert.equal(context.rearmOnStateChange(session, 'visibility-return'), false);
  assert.equal(context.rearmOnStateChange(session, 'supervisor-reset'), false);
  assert.deepEqual(calls, [], 'a truly parked session must keep the chip and its Resume affordance');

  // And even a START signal cannot revive it while the session is still classified deferred: the
  // explicit _restoreDeferred gate outranks opts.startSignaled.
  session._restoreDeferred = true;
  assert.equal(context.rearmOnStateChange(session, 'session-wake-ready', { startSignaled: true }), false);
  assert.deepEqual(calls, []);
});

test('an unfocused latched restore-deferred session sends nothing, start signal or not', () => {
  const h = loadWakeSignalContext();
  const s = h.session();
  h.context.state.activeTab = 'other-tab';
  h.context.onRestoreStarted({ id: 's1' });
  h.context.onLifecycleResult({ id: 's1', action: 'wake', ok: true, status: 'started' });
  assert.equal(h.bootstrapRequests().length, 0, 'a background tab must not be re-armed by a start signal');
  assert.equal(s._terminalBootstrapRetryable, true);
  assert.equal(s._terminalBootstrapFailureReason, 'restore-deferred');
});

test('two start signals for the same session produce exactly one bootstrap request', () => {
  const h = loadWakeSignalContext();
  h.session();
  h.context.onRestoreStarted({ id: 's1' });
  h.context.onLifecycleResult({ id: 's1', action: 'wake', ok: true, status: 'started' });
  h.context.onLifecycleEvent({ type: 'session-wake-ready', id: 's1' });
  assert.equal(h.bootstrapRequests().length, 1,
    'the release is idempotent -- one request per latched attempt, never a storm');
});

test('sessions-list naming an ack-failed session live re-arms, and a second inventory 2s later does not (min 5s)', () => {
  let now = 1_000_000;
  const { context, calls } = loadRearmContext(() => now);
  const session = {
    _id: 's1', _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'ack-failed',
  };
  context.state.sessions.set('s1', session);
  const sess = { id: 's1', liveStatus: 'live' };

  assert.equal(context.rearmFromInventory(session, sess, { restoring: false }), true,
    'ack-failed is in TERMINAL_BOOTSTRAP_REARM_REASONS -- widened the set');
  assert.deepEqual(calls.map((c) => c[0]), ['clear', 'request']);
  assert.equal(session._terminalBootstrapRearmAt, now);

  // 2s later -- still within the 5s minimum interval.
  calls.length = 0;
  now += 2_000;
  session._terminalBootstrapRetryable = true; // a caller re-marks retryable after the next failure
  session._terminalBootstrapFailureReason = 'ack-failed';
  assert.equal(context.rearmFromInventory(session, sess, { restoring: false }), false,
    'a second inventory 2s later must not re-arm again -- rate-limited to once per 5s');
  assert.deepEqual(calls, []);

  // 5s after the FIRST re-arm (i.e. 3s after the second attempt) -- the window has elapsed.
  now += 3_000;
  assert.equal(context.rearmFromInventory(session, sess, { restoring: false }), true,
    'once TERMINAL_BOOTSTRAP_REARM_MIN_MS has elapsed, a re-arm is allowed again');
});

test('a supervisor-reset state-change event re-arms a write-canceled/write-timeout/send-failed bootstrap the same way', () => {
  for (const reason of ['write-canceled', 'write-timeout', 'send-failed']) {
    let now = 5_000_000;
    const { context, calls } = loadRearmContext(() => now);
    const session = { _id: 's1', _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: reason };
    context.state.sessions.set('s1', session);

    assert.equal(context.rearmOnStateChange(session, 'supervisor-reset'), true, reason);
    assert.deepEqual(calls.map((c) => c[0]), ['clear', 'request'], reason);
    assert.equal(calls[0][2], 'rearm-supervisor-reset', reason);
  }
});

test('a state-change re-arm is a no-op for a non-retryable session, an unrecognized reason, or a background tab', () => {
  const cases = [
    { label: 'not retryable', overrides: { _terminalBootstrapRetryable: false } },
    { label: 'unrecognized reason', overrides: { _terminalBootstrapFailureReason: 'server-failed' } },
    { label: 'background tab', overrides: {}, activeTab: 'other-tab' },
  ];
  for (const { label, overrides, activeTab } of cases) {
    const { context, calls } = loadRearmContext(() => Date.now());
    if (activeTab) context.state.activeTab = activeTab;
    const session = {
      _id: 's1', _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'ack-failed',
      ...overrides,
    };
    context.state.sessions.set('s1', session);
    assert.equal(context.rearmOnStateChange(session, 'session-wake-ready'), false, label);
    assert.deepEqual(calls, [], label);
  }
});

test('terminalBootstrapRetryDelayMs(n) is drawn from [0, min(30_000, 1_000*2^n))', () => {
  const { terminalBootstrapRetryDelayMs } = require('../public/js/terminal-bootstrap-client');
  for (const n of [0, 1, 2, 3, 4, 5, 20]) {
    for (let sample = 0; sample < 25; sample += 1) {
      const delay = terminalBootstrapRetryDelayMs(n);
      const cap = Math.min(30_000, 1_000 * (2 ** n));
      assert.ok(delay >= 0 && delay < cap, `attempt ${n}: ${delay} not in [0, ${cap})`);
    }
  }
});

// The retry budget must be per (session, SOCKET GENERATION). It wasn't:
// _attemptTerminalBootstrapRearm cleared with resetRetry:true and called straight into
// _requestTerminalBootstrap, which zeroed _terminalBootstrapRetryCount on EVERY request -- so
// every 5s re-arm trigger (a visibility return, a sessions-list, a supervisor reset) restarted
// the ladder at 0. retryCount never reached TERMINAL_BOOTSTRAP_RETRY_BUDGET, the give-up never
// fired, and the chip never latched "Terminal sync unavailable - Retry": the tab retried forever
// with no end and no affordance.
//
// The harness above stubs _requestTerminalBootstrap/_clearTerminalBootstrapAttempt -- which is
// exactly what this finding is about -- so this one drives the REAL ladder end to end:
// _requestTerminalBootstrap -> _retryTerminalBootstrapAfterAckFailure -> its delayed retry ->
// the re-arm path -> _finalizeTerminalBootstrap, plus the real chip predicate from
// terminal-bootstrap-client.js.
function loadLadderContext() {
  const calls = { sent: [], diags: [], timers: [] };
  let now = 7_000_000;
  const bootstrapClient = require('../public/js/terminal-bootstrap-client');
  const context = {
    console: { warn() {}, log() {} },
    Map, Set, Number, String, Boolean, Array, Math, JSON,
    Date: { now: () => now },
    WebSocket: { OPEN: 1 },
    state: {
      _socketGeneration: 4,
      activeTab: 's1',
      sessions: new Map(),
      ws: { readyState: 1, _ctmHelloReceived: true },
    },
    setTimeout: (callback, ms) => { calls.timers.push({ callback, ms }); return calls.timers.length; },
    clearTimeout: () => {},
    send: (msg) => {
      calls.sent.push(msg);
      if (msg?.type === 'client-diag') calls.diags.push(msg);
      return true;
    },
    isSessionVisibleInSplit: () => false,
    normalizeLiveSessionStatus: (status) => String(status || ''),
    _shouldDeferTerminalRestoreForConversation: () => false,
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
    renderSessionList: () => {},
    _renderResumeChip: () => {},
    _getSessionSurfaceRuntime: () => ({ markLive: () => {} }),
    _settleTerminalBootstrapRecovery: () => {},
    _subscribeVisibleSessions: () => {},
    focusTerminalIfSafe: () => {},
    // _finalizeTerminalBootstrap now arms the once-per-activation grid correction here (the
    // modern equivalent of the deleted onTerminalActivationReady) -- not under test in this
    // file, so no-op stubs; see tests/activation-grid-reports-resize.test.js for coverage.
    _armTerminalActivationGridCorrectionIfNeeded: () => {},
    _queueTerminalActivationGridCorrection: () => {},
    terminalBootstrapRetryDelayMs: bootstrapClient.terminalBootstrapRetryDelayMs,
    TERMINAL_BOOTSTRAP_CLIENT_ATTEMPT_TIMEOUT_MS: 12_000,
    window: {
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
      TerminalBootstrapClient: bootstrapClient,
      _terminalBootstrapClient: {
        request: (id, lastAppliedSeq, processGeneration) => ({
          type: 'terminal-bootstrap', id, lastAppliedSeq, processGeneration,
        }),
        cancel: () => {},
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(
    [
      constStatementSource('TERMINAL_BOOTSTRAP_REARM_REASONS'),
      constStatementSource('TERMINAL_BOOTSTRAP_RETRY_BUDGET'),
      constStatementSource('TERMINAL_BOOTSTRAP_REARM_MIN_MS'),
      functionSource('_sendTerminalBootstrapAttemptClearedDiag'),
      functionSource('_clearTerminalBootstrapAttempt'),
      functionSource('_armTerminalBootstrapAttemptDeadline'),
      functionSource('_terminalBootstrapRequestIsFocused'),
      functionSource('_terminalBootstrapRequired'),
      functionSource('_requestTerminalBootstrap'),
      functionSource('_retryTerminalBootstrapAfterAckFailure'),
      functionSource('_terminalBootstrapRearmPreconditionsMet'),
      functionSource('_attemptTerminalBootstrapRearm'),
      functionSource('_maybeRearmTerminalBootstrapOnStateChange'),
      functionSource('_finalizeTerminalBootstrap'),
      'this.request = _requestTerminalBootstrap;',
      'this.failAttempt = _retryTerminalBootstrapAfterAckFailure;',
      'this.rearm = _maybeRearmTerminalBootstrapOnStateChange;',
      'this.finalize = _finalizeTerminalBootstrap;',
    ].join('\n'),
    context,
  );
  const harness = {
    context,
    calls,
    advance: (ms) => { now += ms; },
    // A failure schedules its delayed retry LAST, so the newest timer is that retry. Firing it
    // re-sends the request and re-stamps the socket generations the next failure checks.
    fireDelayedRetry: () => {
      const timer = calls.timers[calls.timers.length - 1];
      assert.ok(timer, 'expected a delayed retry to be scheduled');
      timer.callback();
    },
    chipState: (s) => bootstrapClient.terminalBootstrapChipState({
      retryable: s._terminalBootstrapRetryable === true,
      retryCount: s._terminalBootstrapRetryCount,
      budget: context.window.TERMINAL_BOOTSTRAP_RETRY_BUDGET,
    }),
    session: () => {
      const s = { _id: 's1', term: {}, needsAttach: true, meta: {} };
      context.state.sessions.set('s1', s);
      return s;
    },
  };
  // Climb the ladder to `target` failures, firing each delayed retry so the next failure sees a
  // live route (as it does in production).
  harness.failTo = (s, target) => {
    for (let i = Number(s._terminalBootstrapRetryCount || 0) + 1; i <= target; i += 1) {
      if (i > 1) harness.fireDelayedRetry();
      context.failAttempt(s, { id: 's1', baseSeq: 0 }, 'ack-failed');
      assert.equal(s._terminalBootstrapRetryCount, i, `expected retryCount ${i}`);
    }
  };
  return harness;
}

test('3 failures + a visibility-return re-arm + 2 more on the SAME socket generation exhaust the budget', () => {
  const h = loadLadderContext();
  const s = h.session();

  assert.equal(h.context.request(s, 's1'), true, 'the first bootstrap request goes out');
  assert.equal(s._terminalBootstrapRetryCount, 0);

  h.failTo(s, 3);
  assert.equal(h.chipState(s).exhausted, false, 'mid-ladder the chip must NOT say unavailable');
  assert.equal(h.chipState(s).text, 'Synchronizing terminal…');

  // A visibility-return re-arm 6s later -- the whole point. This must NOT reset the
  // ladder: it is the next rung of the same ladder, not a new one.
  h.advance(6_000);
  assert.equal(h.context.rearm(s, 'visibility-return'), true, 're-arm must be allowed mid-budget');
  assert.equal(s._terminalBootstrapRetryCount, 3,
    'a re-arm on the same socket generation must NOT reset the retry count');

  // Two more failures reach the budget.
  h.failTo(s, 5);
  assert.equal(h.chipState(s).exhausted, true,
    'at the budget the chip must latch "Terminal sync unavailable - Retry"');
  assert.equal(h.chipState(s).text, 'Terminal sync unavailable - Retry');

  // A 6th re-arm is refused BY THE BUDGET -- the automatic ladder is over and the exhausted chip
  // (with its manual Retry) is the only remaining affordance.
  h.advance(6_000);
  assert.equal(h.context.rearm(s, 'visibility-return'), false,
    'a re-arm past the budget must be refused, not silently restart the ladder');
  assert.equal(s._terminalBootstrapRetryCount, 5);
  assert.equal(h.chipState(s).exhausted, true, 'the chip must stay exhausted after the refusal');
});

test('a socket-generation change is a FRESH budget', () => {
  const h = loadLadderContext();
  const s = h.session();
  h.context.request(s, 's1');
  h.failTo(s, 5);

  // A reconnect rotates the socket generation: genuinely new transport, so a fresh budget.
  h.context.state._socketGeneration = 5;
  assert.equal(h.context.request(s, 's1'), true);
  assert.equal(s._terminalBootstrapRetryCount, 0, 'a new socket generation resets the budget');
  assert.equal(s._terminalBootstrapRetrySocketGeneration, 5);
});

test('bootstrap completion (_finalizeTerminalBootstrap) resets the budget to 0', () => {
  const h = loadLadderContext();
  const s = h.session();
  h.context.request(s, 's1');
  h.failTo(s, 5);
  assert.equal(h.chipState(s).exhausted, true);

  h.context.finalize(s, { baseSeq: 12 });
  assert.equal(s._terminalBootstrapRetryCount, 0,
    'a completed bootstrap is the one signal that ends the ladder successfully');
  assert.equal(s._terminalBootstrapRetryable, false);
  assert.equal(h.chipState(s).exhausted, false);
});
