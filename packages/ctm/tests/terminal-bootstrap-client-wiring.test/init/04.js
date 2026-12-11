// @test-inputs: ../../../public/js/terminal/runtime-13.js ../../../public/js/terminal/runtime-13-b.js
'use strict';
const S = require('../state');
const createRoot = require('../parts/01-create-root');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



test('in-flight: a same-generation bootstrap already pending retires the wait without a noop or a second request', () => {
  const reqs = [];
  const { context, calls } = createRoot.loadAwaitingLiveContext({
    _requestTerminalBootstrap: (...a) => { reqs.push(a); return false; },
  });
  const session = { _terminalBootstrapPending: true, _terminalBootstrapRequestSocketGeneration: context.state._socketGeneration };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  calls.length = 0;

  assert.equal(context.resolve('s1'), true);
  assert.equal(session._terminalBootstrapAwaitingLive, null);
  assert.equal(reqs.length, 0, 'no second bootstrap request');
  assert.equal(calls.some(([name, msg]) => name === 'send' && msg?.type === 'client-diag'), false, 'no client-diag beacon');
});

test('in-flight: a pending request from an older socket generation is not trusted', () => {
  const { context, calls } = createRoot.loadAwaitingLiveContext({
    _requestTerminalBootstrap: () => false,
  });
  const session = { _terminalBootstrapPending: true, _terminalBootstrapRequestSocketGeneration: context.state._socketGeneration - 1 };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  calls.length = 0;

  assert.equal(context.resolve('s1'), false);
  assert.notEqual(session._terminalBootstrapAwaitingLive, null, 'wait stays armed');
  assert.equal(calls.some(([name, msg]) => name === 'send' && msg?.event === 'terminal-bootstrap-awaiting-live-noop'), true);
});

// A backgrounded/switched-away tab is not lying about liveness by
// staying parked -- retire the wait quietly (no request, no markLive) instead of leaving it
// armed to fire a false 'restore-timeout' later.
test('a liveness signal for a tab that is not the active/visible one retires the wait quietly', () => {
  const { context, calls, timers } = createRoot.loadAwaitingLiveContext({
    state: { _socketGeneration: 5, activeTab: 'OTHER-TAB', sessions: new Map() },
    isSessionVisibleInSplit: () => false,
    _requestTerminalBootstrap: () => { throw new Error('must not request bootstrap for a backgrounded tab'); },
  });
  const session = { _terminalBootstrapPending: true };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  calls.length = 0;

  const resolved = context.resolve('s1');
  assert.equal(resolved, false);
  assert.equal(session._terminalBootstrapAwaitingLive, null, 'wait is retired, not left to time out');
  assert.equal(timers.size, 0, 'the deadline timer is cancelled too');
  assert.equal(calls.some(([name]) => name === 'markLive'), false,
    'switching away must never claim the session is dead');
  assert.equal(calls.some(([name]) => name === 'clear'), false, 'no bootstrap-attempt clear either -- just the wait');
});

test('the background-tab not-focused branch resets the stale bootstrap-retryable flag and repaints the chip -- this session is confirmed live and will bootstrap on focus, so the earlier transitional clear\'s retryable=true is stale by construction', () => {
  const { context, calls } = createRoot.loadAwaitingLiveContext({
    state: { _socketGeneration: 5, activeTab: 'OTHER-TAB', sessions: new Map() },
    isSessionVisibleInSplit: () => false,
    _requestTerminalBootstrap: () => { throw new Error('must not request bootstrap for a backgrounded tab'); },
    _setSessionRestoreUiState: (s) => calls.push(['setSessionRestoreUiState', s]),
    _renderResumeChip: (s) => calls.push(['renderResumeChip', s]),
  });
  const session = {
    _terminalBootstrapPending: true,
    _restoreStarting: true,
    _terminalBootstrapRetryable: true,
    _terminalBootstrapFailureReason: 'restore-starting',
  };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  calls.length = 0;

  const resolved = context.resolve('s1');
  assert.equal(resolved, false);
  assert.equal(session._terminalBootstrapRetryable, false,
    'this branch retires the wait BECAUSE the session is live -- the stale retryable=true left ' +
    'by the earlier in-flight transitional clear must not survive it');
  assert.equal(session._terminalBootstrapFailureReason, '');
  assert.deepEqual(
    calls.filter(([name]) => name === 'setSessionRestoreUiState' || name === 'renderResumeChip'),
    [['setSessionRestoreUiState', session], ['renderResumeChip', session]],
    '_setSessionRestoreUiState(s, false) then _renderResumeChip(s), in that order',
  );
});

test('the background-tab reset is scoped to the not-focused branch only -- the ACTIVE tab is untouched by it', () => {
  const { context, calls } = createRoot.loadAwaitingLiveContext({
    _requestTerminalBootstrap: (session, id) => { calls.push(['request', id]); return true; },
    _setSessionRestoreUiState: (s) => calls.push(['setSessionRestoreUiState', s]),
    _renderResumeChip: (s) => calls.push(['renderResumeChip', s]),
  });
  const session = {
    _terminalBootstrapPending: true,
    _restoreStarting: true,
    _terminalBootstrapRetryable: true,
    _terminalBootstrapFailureReason: 'restore-starting',
  };
  context.state.sessions.set('s1', session); // context.state.activeTab === 's1' by default
  context.arm(session, 's1');
  calls.length = 0;

  const resolved = context.resolve('s1');
  assert.equal(resolved, true);
  assert.equal(session._terminalBootstrapRetryable, true,
    'the active tab goes through the real _requestTerminalBootstrap path, not the background-tab reset');
  assert.equal(session._terminalBootstrapFailureReason, 'restore-starting');
  assert.equal(calls.some(([name]) => name === 'setSessionRestoreUiState'), false);
  assert.equal(calls.some(([name]) => name === 'renderResumeChip'), false);
});

test('split-view visibility keeps the wait active even when it is not the primary active tab', () => {
  const { context, calls } = createRoot.loadAwaitingLiveContext({
    state: { _socketGeneration: 5, activeTab: 'OTHER-TAB', sessions: new Map() },
    isSessionVisibleInSplit: (id) => id === 's1',
    _requestTerminalBootstrap: (session, id) => { calls.push(['request', id]); return true; },
  });
  const session = { _terminalBootstrapPending: true };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  calls.length = 0;
  const resolved = context.resolve('s1');
  assert.equal(resolved, true);
  assert.deepEqual(calls, [['request', 's1']]);
});

// The failed re-request test (init/03.js) stubs
// _requestTerminalBootstrap, so it never exercises the REAL gate that made the wait
// necessary in the first place. This drives _resolveTerminalBootstrapAwaitingLive
// through the real _requestTerminalBootstrap -> real _terminalBootstrapRequired chain.
//
// Retargeted: _terminalBootstrapRequired no longer excludes a still-restoring/deferred session
// (that exclusion predated the server-side revive path -- see the comment at the
// predicate's definition; it now used to be true here that `_restoreStarting === true`
// made the real gate refuse, but the revive path needs exactly this case to REQUEST bootstrap so the
// server can answer 'restore-starting' and actually kick off the revive). The real "wait
// stays armed, no wire request goes out" cause this test now drives is
// `_requestTerminalBootstrap`'s own re-entrancy guard (`s._terminalBootstrapPending`,
// public/index.html ~19854) -- a session-wake-ready that lands while a request is
// already in flight for this session must still be refused and beacon a noop, then
// succeed once that in-flight request clears.
test('session-wake-ready re-checks the real bootstrap-required gate against an in-flight request', () => {
  const calls = [];
  const timers = createRoot.fakeTimerQueue();
  const sentRequests = [];
  const context = {
    state: { _socketGeneration: 5, activeTab: 's1', sessions: new Map(), ws: { readyState: 1, _ctmHelloReceived: true } },
    window: { _terminalBootstrapClient: { request: (id, lastAppliedSeq, processGeneration) => ({ type: 'terminal-bootstrap-request', id, lastAppliedSeq, processGeneration }) } },
    WebSocket: { OPEN: 1 },
    Date, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    isSessionVisibleInSplit: () => false,
    send: (msg) => { sentRequests.push(msg); calls.push(['send', msg]); return true; },
    _sessionRestoreDeferred: () => false,
    _shouldDeferTerminalRestoreForConversation: () => false,
    _syncTerminalInputOwnership: (...args) => calls.push(['sync', args]),
    _resumeStateForSession: () => ({}),
    _armTerminalBootstrapAttemptDeadline: (...args) => calls.push(['deadline', args[1]]),
    _clearTerminalBootstrapAttempt: (session, id, reason) => calls.push(['clear', id, reason]),
    _getSessionSurfaceRuntime: () => ({ markLive: (...args) => calls.push(['markLive', ...args]) }),
    _setSessionRestoreUiState: () => {},
    renderSessionList: () => {},
    _renderResumeChip: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_terminalBootstrapRequired')}\n`
      + `${createRoot.functionSource('_terminalBootstrapRequestIsFocused')}\n`
      + `${createRoot.functionSource('_requestTerminalBootstrap')}\n`
      + `${createRoot.functionSource('_armTerminalBootstrapAwaitingLive')}\n`
      + `${createRoot.functionSource('_resolveTerminalBootstrapAwaitingLive')}\n`
      + 'this.arm = _armTerminalBootstrapAwaitingLive; this.resolve = _resolveTerminalBootstrapAwaitingLive;'
      + 'this._requestTerminalBootstrap = _requestTerminalBootstrap;',
    context,
  );
  const session = {
    _id: 's1', term: {}, needsAttach: true, _restoreStarting: true, _terminalBootstrapPending: true,
  };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  assert.equal(timers.size, 1, 'the 60s absolute deadline is armed');
  calls.length = 0;

  // session-wake-ready fires while a bootstrap request is already in flight
  // (_terminalBootstrapPending true): the REAL _requestTerminalBootstrap re-entrancy guard
  // must refuse a second request, the wait must stay armed, and a diag noop records why
  // nothing was sent. (_restoreStarting stays true here too, but no longer gates anything
  // in _terminalBootstrapRequired itself.)
  const firstResolved = context.resolve('s1');
  assert.equal(firstResolved, false, 'a session with an already in-flight request must not spend a second one');
  assert.equal(sentRequests.filter((msg) => msg.type === 'terminal-bootstrap-request').length, 0,
    'no wire request goes out while a bootstrap request is already in flight');
  assert.notEqual(session._terminalBootstrapAwaitingLive, null, 'wait stays armed on the noop signal');
  assert.equal(timers.size, 1, 'the 60s absolute deadline keeps running');
  assert.equal(calls.some(([name, msg]) => name === 'send' && msg?.type === 'client-diag'
    && msg.event === 'terminal-bootstrap-awaiting-live-noop' && msg.id === 's1'), true,
    'a diag beacon records the in-flight-request noop');

  // Once the in-flight request clears, a repeat session-wake-ready signal must let the
  // real gate through and actually issue the bootstrap request, clearing the wait.
  session._terminalBootstrapPending = false;
  const secondResolved = context.resolve('s1');
  assert.equal(secondResolved, true, 'the second signal succeeds once the in-flight request clears');
  assert.equal(sentRequests.filter((msg) => msg.type === 'terminal-bootstrap-request').length, 1,
    'the bootstrap request finally goes out over the wire');
  assert.equal(session._terminalBootstrapAwaitingLive, null, 'the wait clears once the request is sent');
  assert.equal(session._terminalBootstrapPending, true);
});

test('live find 2026-09-06: the cold-selection request carries focused:true for the active tab (and split panes), never for a background id', () => {
  const requests = [];
  const context = {
    state: { _socketGeneration: 5, activeTab: 'active', sessions: new Map(), ws: { readyState: 1, _ctmHelloReceived: true } },
    window: { _terminalBootstrapClient: { request: (id, lastAppliedSeq, processGeneration, options) => { requests.push({ id, options }); return { type: 'terminal-bootstrap', id }; } } },
    WebSocket: { OPEN: 1 },
    isSessionVisibleInSplit: (id) => id === 'split',
    send: () => true,
    _sessionRestoreDeferred: () => false,
    _shouldDeferTerminalRestoreForConversation: () => false,
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _armTerminalBootstrapAttemptDeadline: () => {},
    _clearTerminalBootstrapAttempt: () => {},
    _setSessionRestoreUiState: () => {},
    renderSessionList: () => {},
    _renderResumeChip: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_terminalBootstrapRequired')}\n${createRoot.functionSource('_terminalBootstrapRequestIsFocused')}\n`
      + `${createRoot.functionSource('_requestTerminalBootstrap')}\nthis.request = _requestTerminalBootstrap;`,
    context,
  );
  const mk = (id) => { const s = { _id: id, term: {}, needsAttach: true }; context.state.sessions.set(id, s); return s; };
  assert.equal(context.request(mk('active'), 'active'), true);
  assert.equal(context.request(mk('split'), 'split'), true);
  assert.equal(context.request(mk('background'), 'background'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [ // vm-realm objects: compare by value
    { id: 'active', options: { focused: true, clientBufferLength: 0 } },
    { id: 'split', options: { focused: true, clientBufferLength: 0 } },
    { id: 'background', options: { focused: false, clientBufferLength: 0 } },
  ], 'the client states focus in-band only for the active tab or a split-visible pane');
});

test('bootstrap failure marks the runtime not-live only for a genuinely dead session, never mid-restore', () => {
  const calls = [];
  const context = {
    state: { _socketGeneration: 5, sessions: new Map() },
    Date, setTimeout, clearTimeout,
    _clearTerminalBootstrapAttempt: (session, id, reason) => calls.push(['clear', id, reason]),
    _armTerminalBootstrapAwaitingLive: (session, id) => calls.push(['arm', id]),
    _retryTerminalBootstrapAfterAckFailure: (...args) => calls.push(['retry', args[1]?.id, args[2]]),
    _getSessionSurfaceRuntime: () => ({ markLive: (...args) => calls.push(['markLive', ...args]) }),
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'this.handleFailed = _handleTerminalBootstrapFailed;',
    context,
  );
  const makeSession = () => ({ _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5, _terminalBootstrapRetryCount: 0 });

  context.state.sessions.set('a', makeSession());
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 'a', reason: 'restore-blocked', retryable: false });
  assert.deepEqual(calls.filter(c => c[0] === 'markLive'), [['markLive', 'a', false]]);

  calls.length = 0;
  context.state.sessions.set('b', makeSession());
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 'b', reason: 'session-exited', retryable: true });
  // Retryable now ALWAYS delegates to _retryTerminalBootstrapAfterAckFailure (which owns
  // the whole 5-attempt budget/give-up decision itself, tested directly elsewhere) -- this
  // handler never marks not-live for a retryable reason, regardless of retryCount.
  assert.equal(calls.some(c => c[0] === 'markLive'), false);
  assert.deepEqual(calls.filter(c => c[0] === 'retry'), [['retry', 'b', 'session-exited']]);

  // A retryable failure delegates even when the budget is ALREADY exhausted -- the
  // give-up/markLive decision for that case belongs to _retryTerminalBootstrapAfterAckFailure,
  // not to this handler re-implementing the budget check.
  calls.length = 0;
  const exhaustedButStillRetryable = { ...makeSession(), _terminalBootstrapRetryCount: 5 };
  context.state.sessions.set('c', exhaustedButStillRetryable);
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 'c', reason: 'session-exited', retryable: true });
  assert.deepEqual(calls.filter(c => c[0] === 'retry'), [['retry', 'c', 'session-exited']]);
  assert.equal(calls.some(c => c[0] === 'markLive'), false,
    'this handler itself never marks not-live for retryable=true -- give-up is the retry owner\'s job');
});

// _terminalBootstrapFailureReason was written but read nowhere --
// the blocker notice is keyed on blockerCode (runtime-12.js's _terminalInputOwnershipForSession),
// and a deferred-restore surface shows the generic 'route_unavailable' blocker while it waits.
// The notice text for exactly that blocker must fold in the bootstrap failure reason so
// "Restoring..." reads differently from a genuine "Restore timed out" or "Restore blocked".
S.runtime13 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-13.js'), 'utf8')
  + fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-13-b.js'), 'utf8');

test('route_unavailable blocker notice folds in the bootstrap failure reason label', () => {
  const cases = [
    ['restore-starting', 'Restoring…'],
    ['restore-timeout', 'Restore timed out — retry'],
    ['restore-blocked', 'Restore blocked'],
    ['restore-deferred', 'Session is parked — press Resume'],
    ['manual-retry-unavailable', 'Retry unavailable'],
  ];
  for (const [reason, label] of cases) {
    const { note, toasts } = createRoot.loadNoteTerminalInputRefused();
    const s = { id: `s-${reason}`, _terminalInputOwnership: { blockerCode: 'route_unavailable' }, _terminalBootstrapFailureReason: reason };
    note(s, 'key');
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].text, /Input is locked while CTM verifies the live terminal/);
    assert.ok(toasts[0].text.includes(label), `expected "${label}" in "${toasts[0].text}"`);
  }
});

test('route_unavailable with no bootstrap failure reason keeps the original generic copy', () => {
  const { note, toasts } = createRoot.loadNoteTerminalInputRefused();
  const s = { id: 's1', _terminalInputOwnership: { blockerCode: 'route_unavailable' } };
  note(s, 'key');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].text, 'Input is locked while CTM verifies the live terminal.');
});

test('other blocker codes are unaffected by the bootstrap failure reason', () => {
  const { note, toasts } = createRoot.loadNoteTerminalInputRefused();
  const s = { id: 's1', _terminalInputOwnership: { blockerCode: 'socket_disconnected' }, _terminalBootstrapFailureReason: 'restore-timeout' };
  note(s, 'key');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].text, 'Input is locked because CTM is disconnected. Nothing was queued.');
});

test('a real failure reason sends a client-diag beacon with the exact wire shape', () => {
  const { clearAttempt, sent } = createRoot.loadClearedDiagAttempt();
  const session = {
    needsAttach: true,
    _terminalBootstrapRetryCount: 1,
    _terminalBootstrapSocketGeneration: 4,
    _terminalBootstrapPendingSince: 1_000_000 - 250,
  };
  clearAttempt(session, 'sess-1', 'socket-closed');
  assert.equal(sent.length, 1);
  // The message object is built INSIDE the vm-sliced function, so it carries that sandbox
  // realm's Object.prototype -- spread (nested details too) into fresh outer-realm objects
  // before deepEqual, or a structurally-identical value still fails as "not reference-equal".
  assert.deepEqual({ ...sent[0], details: { ...sent[0].details } }, {
    type: 'client-diag',
    id: 'sess-1',
    event: 'terminal-bootstrap-attempt-cleared',
    details: {
      reason: 'socket-closed', retryCount: 1, socketGeneration: 4, pendingMs: 250,
      // Absent on this session
      // stub -- writeResult defaults to '' and supervisor to null.
      writeResult: '', supervisor: null,
      // This session has no client state, no actual pending flag and no armed wait -- the
      // three nullable facts stay null (unknown, NOT 0) and pending is false.
      phase: null, baseSeq: null, pending: false, awaitingLiveAgeMs: null, awaitingLiveSocketGeneration: null,
    },
  });
});

test('the beacon carries the client snapshot taken BEFORE the clear cancels it', () => {
  const { clearAttempt, sent, client, cancels } = createRoot.loadClearedDiagAttempt();
  // A real in-flight attempt, as _requestTerminalBootstrap leaves it: phase await-result at the
  // baseSeq it asked from, actually pending, and armed on a waiting-live restore (250ms ago, on
  // socket generation 3 of the socket it was armed for).
  client.request('sess-phase', 12, 0);
  const session = {
    needsAttach: true,
    _terminalBootstrapPending: true,
    _terminalBootstrapAwaitingLive: { since: 1_000_000 - 250, socketGeneration: 3 },
  };
  clearAttempt(session, 'sess-phase', 'socket-closed');

  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0].details }, {
    phase: 'await-result',
    baseSeq: 12,
    pending: true,
    awaitingLiveAgeMs: 250,
    awaitingLiveSocketGeneration: 3,
    reason: 'socket-closed', retryCount: 0, socketGeneration: 0, pendingMs: 0,
    writeResult: '', supervisor: null,
  });
  // The client state the beacon just reported is gone the instant the clear cancels it,
  // so a non-null phase/baseSeq above can only have been read before that cancel ran.
  assert.deepEqual(cancels, ['sess-phase']);
  assert.equal(client.snapshot('sess-phase'), null, 'the clear still owns the cancel');
  // The details are FLAT -- the pre-flight probe on the real handler showed a nested awaitingLive
  // object is dropped before persistence, which is why these are five scalars.
  assert.equal(Object.prototype.hasOwnProperty.call(sent[0].details, 'awaitingLive'), false);
});

test('pending reports the ACTUAL attempt state, not the presence of a timer', () => {
  const { clearAttempt, sent } = createRoot.loadClearedDiagAttempt();
  // A leftover timer handle with no actual pending attempt (the authority `bootstrapAttempt.
  // pending` fact is timer presence, which is exactly what this field must not duplicate)...
  clearAttempt(
    { needsAttach: true, _terminalBootstrapAttemptTimer: 4242, _terminalBootstrapPending: false },
    'sess-timer-only',
    'socket-mismatch',
  );
  // ...and a genuinely pending attempt with no timer handle at all.
  clearAttempt({ needsAttach: true, _terminalBootstrapPending: true }, 'sess-pending-no-timer', 'socket-mismatch');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].details.pending, false, 'a timer without a pending attempt is not pending');
  assert.equal(sent[1].details.pending, true, 'a pending attempt without a timer is still pending');
});

test('absent, malformed and zeroed awaiting-live state each report their own nullable facts', () => {
  const { clearAttempt, sent } = createRoot.loadClearedDiagAttempt();
  clearAttempt({ needsAttach: true, _terminalBootstrapPending: true }, 'sess-no-wait', 'restore-timeout');
  clearAttempt(
    { needsAttach: true, _terminalBootstrapPending: true, _terminalBootstrapAwaitingLive: { since: 'x' } },
    'sess-bad-wait',
    'restore-timeout',
  );
  clearAttempt(
    { needsAttach: true, _terminalBootstrapPending: true, _terminalBootstrapAwaitingLive: { since: 1_000_000 - 5, socketGeneration: 0 } },
    'sess-zero-gen',
    'restore-timeout',
  );
  assert.equal(sent.length, 3);
  // No wait at all: both facts unknown, never a manufactured 0/NaN identity.
  assert.deepEqual(
    [sent[0].details.awaitingLiveAgeMs, sent[0].details.awaitingLiveSocketGeneration],
    [null, null],
  );
  // A malformed `since` costs only the age; with no generation either, both stay unknown.
  assert.deepEqual(
    [sent[1].details.awaitingLiveAgeMs, sent[1].details.awaitingLiveSocketGeneration],
    [null, null],
  );
  // A genuine generation 0 is a known fact and survives as 0, with a real 5ms age beside it.
  assert.deepEqual(
    [sent[2].details.awaitingLiveAgeMs, sent[2].details.awaitingLiveSocketGeneration],
    [5, 0],
  );
});

// Roundtrip half: the flat-field choice is only correct if the REAL server-side filter
// keeps these scalars. lib/client-diag-handler.js's generic branch drops nested objects and null
// values, so the captured client message is fed to the actual handler here -- a nested
// awaitingLive would disappear, and an omitted null wire value means "unknown" in the stored row.
test('the actual client-diag handler forwards the five known scalars and omits unknown nulls', () => {
  const rows = [];
  const session = {};
  const handler = S.createClientDiagHandler({
    getSession: () => session,
    recordDiagnostic: (id, event, details) => rows.push({ id, event, details }),
    now: () => 10_000,
  });
  const { clearAttempt, sent, client } = createRoot.loadClearedDiagAttempt();

  client.request('sess-wire', 5, 0);
  clearAttempt(
    {
      needsAttach: true,
      _terminalBootstrapPending: true,
      _terminalBootstrapAwaitingLive: { since: 1_000_000 - 40, socketGeneration: 2 },
    },
    'sess-wire',
    'socket-closed',
  );
  clearAttempt({ needsAttach: true, _terminalBootstrapPending: false }, 'sess-wire-unknown', 'socket-closed');
  assert.equal(sent.length, 2);
  for (const message of sent) handler({ clientId: 'fixture' }, message);

  assert.equal(rows.length, 2, 'both beacons were recorded by the real handler');
  assert.equal(rows[0].id, 'sess-wire');
  assert.equal(rows[0].event, 'client-terminal-bootstrap-attempt-cleared');
  assert.equal(rows[0].details.phase, 'await-result');
  assert.equal(rows[0].details.baseSeq, 5);
  assert.equal(rows[0].details.pending, true);
  assert.equal(rows[0].details.awaitingLiveAgeMs, 40);
  assert.equal(rows[0].details.awaitingLiveSocketGeneration, 2);
  assert.equal(rows[0].details.reason, 'socket-closed');
  assert.equal(rows[0].details.awaitingLive, undefined, 'the nested object form would have been dropped');

  assert.equal(rows[1].id, 'sess-wire-unknown');
  assert.equal(rows[1].details.phase, undefined, 'an unknown phase is omitted from the stored row, not stored as 0/false');
  assert.equal(rows[1].details.baseSeq, undefined);
  assert.equal(rows[1].details.awaitingLiveAgeMs, undefined);
  assert.equal(rows[1].details.awaitingLiveSocketGeneration, undefined);
  assert.equal(rows[1].details.pending, false, 'a known boolean false is stored as false');
});

test('a cached older bundle without the formatter keeps the old beacon shape and never throws', () => {
  const { clearAttempt, sent } = createRoot.loadClearedDiagAttempt({ staleModule: true });
  const session = {
    needsAttach: true,
    _terminalBootstrapPending: true,
    _terminalBootstrapAwaitingLive: { since: 1_000_000 - 10, socketGeneration: 1 },
  };
  clearAttempt(session, 'sess-stale', 'socket-closed');
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0], details: { ...sent[0].details } }, {
    type: 'client-diag',
    id: 'sess-stale',
    event: 'terminal-bootstrap-attempt-cleared',
    details: {
      reason: 'socket-closed', retryCount: 0, socketGeneration: 0, pendingMs: 0,
      writeResult: '', supervisor: null,
    },
  });
});

test('20 distinct sessions cleared once each send at most 20 beacons', () => {
  const { clearAttempt, sent } = createRoot.loadClearedDiagAttempt();
  for (let i = 0; i < 20; i += 1) {
    clearAttempt({ needsAttach: true }, `sess-${i}`, 'socket-closed');
  }
  assert.equal(sent.length, 20);
  assert.ok(sent.every((m) => m.type === 'client-diag' && m.event === 'terminal-bootstrap-attempt-cleared'));
});

test('the same session+reason twice within 10s sends only 1 beacon; a new window allows another', () => {
  const { clearAttempt, sent, advance } = createRoot.loadClearedDiagAttempt();
  const session = { needsAttach: true };
  clearAttempt(session, 'sess-x', 'socket-closed');
  clearAttempt(session, 'sess-x', 'socket-closed');
  assert.equal(sent.length, 1, 'second clear within the 10s window is throttled');

  advance(10_000);
  clearAttempt(session, 'sess-x', 'socket-closed');
  assert.equal(sent.length, 2, 'a clear at/after the 10s boundary sends again');
});

test("reason 'ready' or 'manual-retry' never sends a beacon", () => {
  const { clearAttempt, sent } = createRoot.loadClearedDiagAttempt();
  const session = { needsAttach: true };
  clearAttempt(session, 'sess-y', 'ready', { resetRetry: true });
  clearAttempt(session, 'sess-y', 'manual-retry');
  assert.equal(sent.length, 0);
});

test('an inventory row never answered flips to retryable=true reason=deadline instead of staying pending forever', () => {
  const { context, timers } = createRoot.loadInventoryDeadlineContext();
  const session = { _id: 's1', term: {}, needsAttach: true };
  context.state.sessions.set('s1', session);

  const sent = context.sendInventory(context.state.ws);
  assert.equal(sent, true);
  assert.equal(session._terminalBootstrapPending, true);
  // The inventory row must arm the same 12s client attempt deadline a direct
  // _requestTerminalBootstrap call gets. Before this fix, nothing was armed here at all -- this
  // row would sit `_terminalBootstrapPending = true` forever with no timer to notice.
  assert.equal(timers.size, 1, 'inventory must arm a client attempt deadline for this row');
  assert.equal(timers.lastMs(), 12_000);

  const RETRY_BUDGET = 5; // TERMINAL_BOOTSTRAP_RETRY_BUDGET, injected above.
  for (let round = 0; round < RETRY_BUDGET; round += 1) {
    // The 12s deadline elapses with no server answer -- the retry budget means this clears the
    // attempt (not a pretend in-flight owner) and schedules a DELAYED retry, not a synchronous
    // one; the resend only happens once that delayed timer itself fires.
    timers.fireAll();
    assert.equal(session._terminalBootstrapPending, false,
      `round ${round}: the clear runs before the delayed retry send`);
    assert.equal(timers.size, 1, `round ${round}: the delayed retry timer is armed`);

    // The delayed retry fires -- it actually resends and re-arms the 12s attempt deadline.
    // Retries #1..#5 are all scheduled and sent; only a 6th failure gives up.
    timers.fireAll();
    assert.equal(session._terminalBootstrapPending, true,
      `round ${round}: the delayed resend keeps the row in flight`);
    assert.equal(session._terminalBootstrapRetryCount, round + 1);
    assert.equal(timers.size, 1, `round ${round}: the resend re-arms its own 12s deadline`);
  }

  // The 6th failure: the budget is spent, so this clear gives up and schedules no further retry.
  timers.fireAll();
  assert.equal(timers.size, 0, 'no further retry is scheduled once the budget is spent');
  assert.equal(session._terminalBootstrapPending, false);
  assert.equal(session._terminalBootstrapRetryable, true);
  assert.equal(session._terminalBootstrapFailureReason, 'deadline');
  assert.equal(session._terminalBootstrapRetryCount, RETRY_BUDGET);
});

test('a session already routed on this socket generation with no attempt in flight is skipped from the inventory', () => {
  const { context, calls, armed } = createRoot.loadSkipRoutedSessionsContext();
  const routed = {
    _id: 'routed', term: {}, _terminalRouteBootstrapSocketGeneration: 7, _terminalBootstrapPending: false,
  };
  const cold = { _id: 'cold', term: {}, _terminalRouteBootstrapSocketGeneration: 0, _terminalBootstrapPending: false };
  const stale = { _id: 'stale', term: {}, _terminalRouteBootstrapSocketGeneration: 6, _terminalBootstrapPending: false };
  // A routed-on-this-generation row whose
  // attempt is still IN FLIGHT (`_terminalBootstrapPending: true`) must stay in the inventory --
  // this is the `&& session._terminalBootstrapPending !== true` half of the skip predicate, which
  // no prior fixture here ever exercised (deleting that clause left this test, and the rest of the
  // file, green).
  const routedPending = {
    _id: 'routedPending', term: {},
    _terminalRouteBootstrapSocketGeneration: 7, _terminalBootstrapPending: true,
  };
  context.state.sessions.set('routed', routed);
  context.state.sessions.set('cold', cold);
  context.state.sessions.set('stale', stale);
  context.state.sessions.set('routedPending', routedPending);

  const sent = context.sendInventory(context.state.ws);
  assert.equal(sent, true);

  const wsSend = calls.find((c) => c[0] === 'ws-send');
  assert.ok(wsSend, 'inventory must still be sent for the non-routed rows');
  const sentIds = wsSend[1].sessions.map((row) => row.id).sort();
  assert.deepEqual(sentIds, ['cold', 'routedPending', 'stale'],
    'a session already proven live on this socket generation must not be re-sent, but one with an '
    + 'in-flight attempt must stay in the inventory');

  assert.equal(routed._terminalBootstrapPending, false, 'a skipped row must not be marked pending');
  assert.deepEqual(armed.sort(), ['cold', 'routedPending', 'stale'],
    'a deadline is armed for every row actually sent, including the in-flight routed row');
  assert.ok(!calls.some((c) => c[0] === 'request' && c[1] === 'routed'),
    'no bootstrap-client request must be made for a skipped row');
});

// The inventory dedupe signature must be
// computed over the ELIGIBLE set (before the routed-skip), not the sent set. Otherwise a set
// change that only adds/removes an already-routed session leaves the signature over a still-failed
// row unchanged, so its automatic re-request is silently dropped. Live sequence: session A is
// cold, inventory sends ['A'] and never gets answered; the user opens session D, which is routed
// immediately -- the eligible set genuinely changed (A, D) but the SENT set did not (still just A),
// so a signature built from the sent set alone falsely believes nothing changed.
test('an eligible-set change hidden behind an already-routed session still re-sends the unanswered row', () => {
  const { context, calls } = createRoot.loadSkipRoutedSessionsContext();
  const A = { _id: 'A', term: {}, _terminalRouteBootstrapSocketGeneration: 0, _terminalBootstrapPending: false };
  context.state.sessions.set('A', A);

  // Call 1: only A exists, cold -> sent.
  assert.equal(context.sendInventory(context.state.ws), true);
  let wsSend = calls.filter((c) => c[0] === 'ws-send');
  assert.equal(wsSend.length, 1);
  assert.deepEqual(wsSend[0][1].sessions.map((row) => row.id), ['A']);

  // A user opens session D, which is immediately routed on this socket generation (e.g. 'created'
  // marks it routed synchronously) -- D itself needs no bootstrap, but the eligible set changed.
  const D = { _id: 'D', term: {}, _terminalRouteBootstrapSocketGeneration: 7, _terminalBootstrapPending: false };
  context.state.sessions.set('D', D);
  // A is still cold/unanswered.
  A._terminalBootstrapPending = false;

  // Call 2 (same socket generation): the eligible set is now {A, D}; D is skipped from the sent
  // rows (already routed) but the signature must still change so A gets re-requested.
  assert.equal(context.sendInventory(context.state.ws), true,
    'a change to the eligible set (D appearing, even though only-routed) must trigger a re-send');
  wsSend = calls.filter((c) => c[0] === 'ws-send');
  assert.equal(wsSend.length, 2, 'a second inventory must actually be sent');
  assert.deepEqual(wsSend[1][1].sessions.map((row) => row.id), ['A']);

  // Call 3: identical eligible set (still {A, D}) -- dedupe must still suppress a redundant send.
  A._terminalBootstrapPending = false;
  assert.equal(context.sendInventory(context.state.ws), false,
    'an unchanged eligible set must still dedupe');
  wsSend = calls.filter((c) => c[0] === 'ws-send');
  assert.equal(wsSend.length, 2, 'no third inventory should have been sent');
});

test('after inventory, _terminalRouteBootstrapSocketGeneration stays 0 until a result for that socket arrives', () => {
  const context = createRoot.loadInventoryRouteHonestyContext();
  const session = { _id: 's1', term: {}, _exited: false, _terminalRouteBootstrapSocketGeneration: 0 };
  context.state.sessions.set('s1', session);

  const sent = context.sendInventory(context.state.ws);
  assert.equal(sent, true);
  assert.equal(Number(session._terminalRouteBootstrapSocketGeneration || 0), 0,
    'inventory is a request, not a server proof -- only _handleTerminalBootstrapResult may set this');

  // The route proof arriving later (a real terminal-bootstrap-result for this socket) is what
  // finally flips it -- simulated here rather than re-deriving _handleTerminalBootstrapResult.
  session._terminalRouteBootstrapSocketGeneration = 3;
  assert.equal(session._terminalRouteBootstrapSocketGeneration, 3);
});

test('a keystroke is HELD, never forwarded, by the route-pending input hold while the route is unproven after inventory', () => {
  const context = createRoot.loadInventoryRouteHonestyContext();
  const session = { _id: 's1', term: {}, _exited: false };
  context.state.sessions.set('s1', session);
  context.sendInventory(context.state.ws);

  // Inventory leaves the route unproven right after it is sent -- the shared input-ownership gate
  // (runtime-12.js _terminalInputOwnershipForSession, consulted by the real keydown handler)
  // reports the route unproven AND route-pending, so runtime-10.js HOLDS the keystroke (raw input
  // stays enabled) instead of refusing and swallowing it; a proven route holds nothing.
  const ownership = context.ownership(session, {});
  assert.equal(ownership.routeLive, false, 'inventory is a request, not a server proof');
  assert.equal(ownership.routePending, true);
  assert.equal(ownership.hold, true, 'the keystroke is held, never forwarded, until the result lands');
  assert.equal(ownership.rawTerminalInputEnabled, true);
  assert.equal(ownership.blockerCode, null);
  session._terminalRouteBootstrapSocketGeneration = context.state._socketGeneration;
  assert.equal(context.ownership(session, {}).hold, false, 'a proven route holds nothing');
});

test('a non-restoring sessions-list naming the visible active tab live while retryable reason=session-not-found re-requests bootstrap, rate-limited to once per TERMINAL_BOOTSTRAP_REARM_MIN_MS', () => {
  const { context, calls } = createRoot.loadMaybeRearmContext();
  const existing = {
    _id: 's1', _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'session-not-found',
  };
  context.state.sessions.set('s1', existing);
  const sess = { id: 's1', liveStatus: 'live' };

  assert.equal(context.rearm(existing, sess, { restoring: false }), true);
  // The clear options object is built inside the vm-sliced function, so it carries that
  // sandbox realm's Object.prototype -- round-trip through JSON before deepEqual, or a
  // structurally-identical value still fails as "not reference-equal".
  // resetRetry is FALSE here. A re-arm is the next rung of the same retry
  // ladder, not a new ladder -- resetRetry:true zeroed _terminalBootstrapRetryCount, so every 5s
  // re-arm trigger restarted the budget and the give-up/exhausted chip never fired. See
  // tests/terminal-bootstrap-rearm.test.js for the end-to-end ladder proof.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['clear', 's1', 'sessions-list-rearm', { resetRetry: false, syncInput: false }],
    ['request', 's1'],
  ]);
  assert.ok(existing._terminalBootstrapRearmAt > 0);

  // A second, identical sessions-list immediately after (well within the 5s min interval)
  // must send none -- the re-arm veto is now time-based, not socket-generation-based.
  calls.length = 0;
  assert.equal(context.rearm(existing, sess, { restoring: false }), false);
  assert.deepEqual(calls, []);
});

test('no re-arm for a background tab, restoreDeferred, exited, a non-recoverable reason, resuming liveStatus, or a restoring payload', () => {
  const cases = [
    { label: 'background tab', overrides: {}, sess: { id: 's1', liveStatus: 'live' }, opts: {}, activeTab: 'other-tab' },
    { label: 'restoreDeferred', overrides: { _restoreDeferred: true }, sess: { id: 's1', liveStatus: 'live' }, opts: {} },
    { label: 'exited', overrides: { _exited: true }, sess: { id: 's1', liveStatus: 'live' }, opts: {} },
    { label: 'reason restore-starting', overrides: { _terminalBootstrapFailureReason: 'restore-starting' }, sess: { id: 's1', liveStatus: 'live' }, opts: {} },
    { label: 'liveStatus resuming', overrides: {}, sess: { id: 's1', liveStatus: 'resuming' }, opts: {} },
    { label: 'restoring payload', overrides: {}, sess: { id: 's1', liveStatus: 'live' }, opts: { restoring: true } },
  ];
  for (const { label, overrides, sess, opts, activeTab } of cases) {
    const { context, calls } = createRoot.loadMaybeRearmContext();
    if (activeTab) context.state.activeTab = activeTab;
    const existing = {
      _id: 's1', _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'session-not-found',
      ...overrides,
    };
    context.state.sessions.set('s1', existing);
    assert.equal(context.rearm(existing, sess, opts), false, label);
    assert.deepEqual(calls, [], label);
  }
});

test('a re-arm attempt that never actually sends (_requestTerminalBootstrap returns false) rolls back the retry latch, route generations, and re-syncs input ownership', () => {
  const { context, calls } = createRoot.loadMaybeRearmContextWithRealClear(false);
  const existing = {
    _id: 's1', _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'session-not-found',
    _terminalRouteBootstrapSocketGeneration: 7, _stateSyncSequenceSocketGeneration: 7,
  };
  context.state.sessions.set('s1', existing);
  const sess = { id: 's1', liveStatus: 'live' };

  assert.equal(context.rearm(existing, sess, { restoring: false }), false);
  assert.equal(existing._terminalBootstrapRetryable, true,
    'a request that never went out must not silently drop the Retry affordance');
  assert.equal(existing._terminalBootstrapFailureReason, 'session-not-found',
    'the original failure reason must survive a rearm attempt that never sent');
  assert.equal(existing._terminalRouteBootstrapSocketGeneration, 7,
    'the route generation proof must not be erased by an attempt that never sent');
  assert.equal(existing._stateSyncSequenceSocketGeneration, 7);
  // The rearm marker is now a timestamp, not a socket-generation flag -- it is set
  // BEFORE the attempt (so a burst of triggers around one failure can't spam requests) and is
  // intentionally NOT rolled back on a request that never sent; the next re-arm trigger is
  // still gated by the same TERMINAL_BOOTSTRAP_REARM_MIN_MS window either way.
  assert.ok(existing._terminalBootstrapRearmAt > 0);
  assert.ok(calls.some((c) => c[0] === 'sync-input' && c[1] === 's1'),
    'blocker copy must be re-derived after the rollback');
});

test('exit clears the bootstrap retry latch (resetRetry:true) so an exited session never shows a stale Retry', () => {
  const onExitSource = createRoot.functionSource('onExit');
  assert.match(onExitSource, /_clearTerminalBootstrapAttempt\(s, msg\.id, 'exit', \{ resetRetry: true, giveUp: true \}\)/,
    'onExit must pass resetRetry:true, not a bare reason string');

  const context = {
    Date, clearTimeout: () => {},
    window: { _terminalBootstrapClient: { cancel: () => {} } },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    send: () => true,
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSourceFrom(S.html, '_sendTerminalBootstrapAttemptClearedDiag')}\n`
    + `${createRoot.functionSourceFrom(S.html, '_clearTerminalBootstrapAttempt')}\n`
    + 'this.clearAttempt = _clearTerminalBootstrapAttempt;',
    context,
  );
  const session = {
    needsAttach: true,
    _terminalBootstrapRetryable: true,
    _terminalBootstrapFailureReason: 'session-not-found',
  };
  context.clearAttempt(session, 's1', 'exit', { resetRetry: true });
  assert.equal(session._terminalBootstrapRetryable, false, '_terminalBootstrapRetryable === false after exit');
  assert.equal(session._terminalBootstrapFailureReason, '');
});

test("session-wake-ready phase:'restored' source:'deferred-placeholder' does not project live/banner/overlay, only resolves the awaiting-live wait", () => {
  const { context, calls } = createRoot.loadSessionLifecycleEventContext();
  context.state.sessions.set('s1', { meta: {} });
  context.dispatch({ type: 'session-wake-ready', id: 's1', phase: 'restored', source: 'deferred-placeholder' });
  assert.ok(!calls.some((c) => c[0] === 'apply-lifecycle'), 'must not project lifecycle live for a parked/deferred-placeholder restore');
  assert.ok(!calls.some((c) => c[0] === 'dismiss-overlay'), 'must not dismiss the loading overlay for a false-live restored phase');
  assert.ok(!calls.some((c) => c[0] === 'banner'), 'must not clear the park banner for a false-live restored phase');
  assert.deepEqual(calls, [['resolve-awaiting-live', 's1']],
    'the only effect must be re-requesting bootstrap via the awaiting-live resolver');
});

test("session-wake-ready phase:'restored' source:'adopted' still applies the full live projection", () => {
  const { context, calls } = createRoot.loadSessionLifecycleEventContext();
  context.state.sessions.set('s1', { meta: {} });
  context.dispatch({ type: 'session-wake-ready', id: 's1', phase: 'restored', source: 'adopted' });
  assert.ok(calls.some((c) => c[0] === 'apply-lifecycle' && c[1] === 'live'));
  assert.ok(calls.some((c) => c[0] === 'dismiss-overlay'));
  assert.ok(calls.some((c) => c[0] === 'banner'));
  assert.ok(calls.some((c) => c[0] === 'resolve-awaiting-live' && c[1] === 's1'));
});

// The server now replays the revived verdict to every late-attaching socket, so the client
// can see the same frame twice (attach + bootstrap). The chip is one-shot per id (revived-chip.js) and the
// frame only re-enters the bootstrap path through the resolver, whose in-flight guard
// (_requestTerminalBootstrap's _terminalBootstrapPending) is pinned by the in-flight request test above. The harness
// stubs the resolver, so this pins what it can express: onWakeReady runs per frame, the real chip shows once.
test("a replayed session-wake-ready source:'revived' reaches the chip on each frame but shows it once and requests bootstrap via the resolver only", () => {
  const { context, calls } = createRoot.loadSessionLifecycleEventContext();
  const chip = require('../../../public/js/terminal/revived-chip');
  chip._resetForTest();
  const shown = [];
  context.CtmRevivedChip = { onWakeReady: (msg) => { const r = chip.onWakeReady(msg); shown.push(r); return r; } };
  context.state.sessions.set('s1', { meta: {}, _terminalBootstrapPending: true });
  const frame = { type: 'session-wake-ready', id: 's1', phase: 'restored', source: 'revived', interruption: { interrupted: true, kind: 'tool_result' } };
  context.dispatch({ ...frame });
  context.dispatch({ ...frame });
  assert.deepEqual(shown, [true, false], 'the chip is one-shot per id even when the verdict is replayed');
  assert.deepEqual(calls.filter((c) => c[0] === 'resolve-awaiting-live'), [['resolve-awaiting-live', 's1'], ['resolve-awaiting-live', 's1']],
    'the only bootstrap re-entry is the guarded resolver, never a direct request');
  chip._resetForTest();
});

// ---------------------------------------------------------------------------
// The restore narration writer on the
// client. _setSessionRestoreUiState is the one writer of restore-UI state; these
// tests pin the three call sites that must invoke it (plus renderSessionList()/
// _renderResumeChip()) the moment a bootstrap is requested/pending, and the two
// sites that must clear it (ready, give-up). The cover assertions pin that none of these three
// writer sites ever calls _showLoadingOverlay (the full cover is not part of
// this narration).
// ---------------------------------------------------------------------------

test('_requestTerminalBootstrap immediately narrates restore-starting UI', () => {
  const sent = [];
  const renderSessionListCalls = [];
  const renderChipCalls = [];
  const showLoadingOverlayCalls = [];
  const context = {
    state: {
      _socketGeneration: 5,
      activeTab: 's1',
      ws: { readyState: 1, _ctmHelloReceived: true },
    },
    WebSocket: { OPEN: 1 },
    window: {
      _terminalBootstrapClient: {
        request: (id, lastAppliedSeq, processGeneration, options) => ({
          type: 'terminal-bootstrap', id, lastAppliedSeq, processGeneration, ...options,
        }),
      },
    },
    Date,
    send: message => { sent.push(message); return true; },
    _shouldDeferTerminalRestoreForConversation: () => false,
    _armTerminalBootstrapAttemptDeadline: () => {},
    _clearTerminalBootstrapAttempt: () => { throw new Error('request should not fail'); },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    isSessionVisibleInSplit: () => false,
    renderSessionList: (...args) => renderSessionListCalls.push(args),
    _renderResumeChip: (...args) => renderChipCalls.push(args),
    _showLoadingOverlay: (...args) => showLoadingOverlayCalls.push(args),
  };
  vm.createContext(context);
  vm.runInContext(
    createRoot.functionSource('_terminalBootstrapRequired') + ';'
      + createRoot.functionSource('_terminalBootstrapRequestIsFocused') + ';'
      + createRoot.functionSource('_setSessionRestoreUiState') + ';'
      + createRoot.functionSource('_requestTerminalBootstrap') + ';'
      + 'this.requestBootstrap = _requestTerminalBootstrap;',
    context,
  );
  const session = { _id: 's1', term: {}, needsAttach: true };

  assert.equal(context.requestBootstrap(session, 's1'), true);
  assert.equal(session._restoreStarting, true);
  assert.ok(session._restoreUiStartedAt > 0);
  assert.equal(renderSessionListCalls.length, 1, 'renderSessionList must run exactly once');
  // The badge must flip SYNCHRONOUSLY at the click, so the
  // click path must force renderSessionList's immediate render, not its 100ms-debounced default.
  assert.deepEqual(renderSessionListCalls[0], [true], 'the click path must force an immediate render, not the 100ms-debounced default');
  assert.equal(renderChipCalls.length, 1, '_renderResumeChip must run exactly once');
  assert.equal(renderChipCalls[0][0], session, '_renderResumeChip must be called with the session');
  assert.equal(showLoadingOverlayCalls.length, 0, 'the bootstrap request site must never show the full cover');
});

test('the reconnect inventory narrates every newly-pending session, but renders the sidebar once per pass', () => {
  const { context, renderSessionListCalls, renderChipCalls, showLoadingOverlayCalls } = createRoot.loadInventoryNarrationContext();
  const ws = { readyState: 1, send: () => {} };
  context.state.ws = ws;
  const s1 = { _id: 's1', term: {} };
  const s2 = { _id: 's2', term: {} };
  context.state.sessions.set('s1', s1);
  context.state.sessions.set('s2', s2);

  assert.equal(context.sendInventory(ws), true);
  assert.equal(s1._restoreStarting, true);
  assert.ok(s1._restoreUiStartedAt > 0);
  assert.equal(s2._restoreStarting, true);
  assert.ok(s2._restoreUiStartedAt > 0);
  assert.equal(renderSessionListCalls.length, 1, 'renderSessionList must run once per inventory pass, not once per session');
  assert.equal(renderChipCalls.length, 2, '_renderResumeChip runs once per newly-pending session');
  assert.deepEqual(renderChipCalls.map(c => c[0]), [s1, s2]);
  assert.equal(showLoadingOverlayCalls.length, 0, 'the inventory pending-mark site must never show the full cover');
});

test('terminal-bootstrap-failed reason restore-starting writes state once and leaves an already-started session unchanged', () => {
  const calls = [];
  const showLoadingOverlayCalls = [];
  const context = {
    state: { _socketGeneration: 5, sessions: new Map() },
    Date,
    _armTerminalBootstrapAwaitingLive: (session, id) => calls.push(['arm', id]),
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('restore-starting must never retry'); },
    _clearTerminalBootstrapAttempt: () => { throw new Error('restore-starting must not clear the attempt'); },
    _getSessionSurfaceRuntime: () => ({ markLive: () => { throw new Error('restore-starting must not markLive'); } }),
    _showLoadingOverlay: (...args) => showLoadingOverlayCalls.push(args),
    _applyServerRestoreStartingPhase: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    'let _lastDeclaredView = { ids: { has: () => true } };\n'
      + `${createRoot.functionSource('_setSessionRestoreUiState')}\n${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'this.handleFailed = _handleTerminalBootstrapFailed;',
    context,
  );

  const fresh = { _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5 };
  context.state.sessions.set('fresh', fresh);
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 'fresh', reason: 'restore-starting', retryable: true });
  assert.equal(fresh._restoreStarting, true);
  assert.ok(fresh._restoreUiStartedAt > 0);

  const already = {
    _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5,
    _restoreStarting: true, _restoreUiStartedAt: 12345,
  };
  context.state.sessions.set('already', already);
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 'already', reason: 'restore-starting', retryable: true });
  assert.equal(already._restoreUiStartedAt, 12345, 'a session already marked restore-starting keeps its original timestamp');
  assert.equal(showLoadingOverlayCalls.length, 0, 'the restore-starting failure branch must never show the full cover');
});