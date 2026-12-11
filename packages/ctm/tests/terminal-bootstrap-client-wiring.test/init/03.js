// @test-inputs: ../../../public/js/dashboard-client-function-order.json ../../../public/js/terminal/runtime-16.js
'use strict';
const S = require('../state');
const createRoot = require('../parts/01-create-root');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



test('successful bootstrap cleanup clears the real session cold debt', () => {
  const context = {
    clearTimeout: () => {},
    window: { _terminalBootstrapClient: { cancel: () => {} } },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_clearTerminalBootstrapAttempt')}; this.clearAttempt = _clearTerminalBootstrapAttempt;`,
    context,
  );
  const session = {
    needsAttach: true,
    _terminalBootstrapPending: true,
    _terminalBootstrapAttemptTimer: 1,
  };

  context.clearAttempt(session, 'session-1', 'ready', {
    preserveRoute: true,
    keepCold: false,
    resetRetry: true,
  });

  assert.equal(session.needsAttach, false,
    'ready is the one transition that retires the cold attach requirement');
});

test('a real end-of-attempt clear (ready or give-up) repaints the resume chip so it clears on a BACKGROUND tab too', () => {
  // _renderResumeChip's own NARRATION_MIN_MS gate only re-evaluates `if (foreground && ...)`
  // (public/js/terminal/runtime-20.js) -- a session that is not the active tab is never
  // re-rendered by that path, so without an explicit call here a background tab's chip could
  // outlive the session's actual readiness (live finding: 2/3 background chips still visible
  // 5s after ready in packages/ctm/tests/rendering/scenarios/resume-narration.spec.js).
  const calls = [];
  const context = {
    clearTimeout: () => {},
    window: { _terminalBootstrapClient: { cancel: () => {} } },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: (s) => calls.push(['setSessionRestoreUiState', s]),
    _renderResumeChip: (s) => calls.push(['renderResumeChip', s]),
    _sendTerminalBootstrapAttemptClearedDiag: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_clearTerminalBootstrapAttempt')}; this.clearAttempt = _clearTerminalBootstrapAttempt;`,
    context,
  );

  const readySession = { needsAttach: true, _terminalBootstrapPending: true };
  context.clearAttempt(readySession, 'session-ready', 'ready', {
    preserveRoute: true, keepCold: false, resetRetry: true,
  });
  assert.deepEqual(
    calls.filter(([, s]) => s === readySession).map(([name]) => name),
    ['setSessionRestoreUiState', 'renderResumeChip'],
    '_renderResumeChip must be called right after _setSessionRestoreUiState on a ready clear',
  );

  calls.length = 0;
  const giveUpSession = { needsAttach: true, _terminalBootstrapPending: true };
  context.clearAttempt(giveUpSession, 'session-giveup', 'server-failed', { giveUp: true });
  assert.deepEqual(
    calls.filter(([, s]) => s === giveUpSession).map(([name]) => name),
    ['setSessionRestoreUiState', 'renderResumeChip'],
    '_renderResumeChip must be called right after _setSessionRestoreUiState on a give-up clear',
  );

  calls.length = 0;
  const transitionalSession = { needsAttach: true, _terminalBootstrapPending: true };
  context.clearAttempt(transitionalSession, 'session-transitional', 'restore-starting', {
    keepAwaitingLive: true, preserveRoute: true,
  });
  assert.deepEqual(
    calls.filter(([, s]) => s === transitionalSession),
    [],
    'a transitional (non-ready, non-give-up) clear must not repaint the chip -- it is not the end of the attempt',
  );
});

test('_clearSessionRestoreUiState repaints the chip but must NOT touch _terminalBootstrapRetryable -- it is reachable from liveStatus/authoritative-status callers unrelated to a confirmed live route, and resetting it there could silently hide a real "Terminal sync unavailable — Retry" affordance', () => {
  const calls = [];
  const context = { _renderResumeChip: (s) => calls.push(s) };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_setSessionRestoreUiState')};`
    + `${createRoot.functionSource('_clearSessionRestoreUiState')};`
    + 'this.clearRestoreUiState = _clearSessionRestoreUiState;',
    context,
  );

  const session = {
    _restoreStarting: true,
    _restoreResuming: true,
    // A genuinely broken route's retryable=true (e.g. from _maybeRearmTerminalBootstrapFromInventory's
    // deadline/session-not-found classification) -- must survive this call.
    _terminalBootstrapRetryable: true,
    _terminalBootstrapFailureReason: 'restore-timeout',
  };

  context.clearRestoreUiState(session);

  assert.equal(session._restoreStarting, false, 'restore-starting must clear');
  assert.equal(session._restoreResuming, false, 'restore-resuming must clear');
  assert.equal(session._terminalBootstrapRetryable, true,
    'this wrapper must not decide the route is fine -- only _resolveTerminalBootstrapAwaitingLive\'s ' +
    'F4 branch (a confirmed live session that will bootstrap on focus) may reset retryable');
  assert.equal(session._terminalBootstrapFailureReason, 'restore-timeout');
  assert.deepEqual(calls, [session], '_renderResumeChip must still be called with the session');
});

test('terminal bootstrap cleanup is invoked for exit, socket close, and live restore-created replacement', () => {
  const exit = createRoot.functionSource('onExit');
  // resetRetry:true so an
  // exited session never shows a stale Retry affordance from whatever attempt was in flight.
  assert.match(exit, /_clearTerminalBootstrapAttempt\(s, msg[.]id, 'exit', \{ resetRetry: true, giveUp: true \}\)/);
  const closeStart = S.html.indexOf('ws.onclose = (closeEvent) =>');
  const close = S.html.slice(closeStart, S.html.indexOf('// Guard: only one reconnect loop', closeStart));
  assert.match(close, /_clearTerminalBootstrapAttempt\(s, id, 'socket-closed'\)/);
  const created = createRoot.functionSource('onCreated');
  assert.match(created, /s[.]_exited = false/);
  assert.match(created, /s[.]needsAttach = true/);
  assert.doesNotMatch(S.html, /_reserveTerminalActivationBeforeSubscription/,
    'deleted activation reservation cannot intercept subscribe or visible attach');
  const order = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'dashboard-client-function-order.json'), 'utf8');
  assert.doesNotMatch(order, /_reserveTerminalActivationBeforeSubscription/,
    'deleted activation reservation cannot survive in function-order metadata');
});

// The bootstrap-gate frame refusal is KEPT -- it is not a heal, it is the bootstrap
// base transaction's exclusivity. Instrumented proof (8 captured runs): with the gate
// deleted, a pre-bootstrap keyframe applied while the bootstrap transaction was open, xterm
// adopted the pre-bootstrap grid, the server converged to it, the grid lease was never
// released, and every later geometry claim was rejected owner-generation-mismatch (the
// column-reflow regression). onStateSyncFrame calls validateDelta and refuses via
// _refuseStateSyncFrameForBootstrapGate while a bootstrap is open; frames outside an open
// bootstrap transaction still go to _dispatchStateSyncFrame unconditionally.
test('onStateSyncFrame still gates frames on the open bootstrap base transaction', () => {
  const start = S.html.indexOf('function onStateSyncFrame(msg)');
  const end = S.html.indexOf('\nfunction ', start + 40);
  const body = S.html.slice(start, end);
  assert.match(body, /validateDelta/);
  assert.match(body, /_refuseStateSyncFrameForBootstrapGate/);
  assert.match(body, /_dispatchStateSyncFrame\(s, msg\)/);
});

test('_refuseStateSyncFrameForBootstrapGate is defined exactly once, in runtime-16.js, without the dead _ctmQosAdmitted settle branch', () => {
  const runtime16 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
  const matches = runtime16.match(/function _refuseStateSyncFrameForBootstrapGate\(/g) || [];
  assert.equal(matches.length, 1);
  const start = runtime16.indexOf('function _refuseStateSyncFrameForBootstrapGate(');
  const end = runtime16.indexOf('\nfunction ', start + 40);
  const body = runtime16.slice(start, end);
  assert.match(body, /terminal-bootstrap-delta-refused/);
  assert.doesNotMatch(body, /_ctmQosAdmitted/, 'the dead _ctmQosAdmitted settle branch stays deleted (no setter anywhere)');
});

// The cold surface's base transaction is RESERVED synchronously,
// before the view declaration, so the keyframes the declaration triggers one worker round-trip
// later are gated instead of applied as 'unmanaged'. Widened WS instrumentation (8 captured
// runs) proved HEAD hits this same race 3/4 runs, masked only by the liveness-watchdog's 30 s
// keyframe heal (correctly deleted) -- deleting the heal unmasked an existing race,
// it did not introduce one.
test('terminal-bootstrap-client: reserve gates as gate-base, request proceeds from reserved, release only clears a reserved (never in-flight) state', () => {
  const { createTerminalBootstrapClient } = require('../../../public/js/terminal-bootstrap-client');
  const client = createTerminalBootstrapClient();

  // reserve() gates exactly like await-result, with no wire message.
  assert.equal(client.reserve('s1'), true);
  assert.equal(client.validateDelta('s1', {}), 'gate-base');
  assert.deepEqual(client.snapshot('s1'), { phase: 'reserved', baseSeq: 0 });

  // request() proceeds from 'reserved' exactly as it would from unmanaged -- no special case.
  const wire = client.request('s1', 5, 0, {});
  assert.equal(wire.type, 'terminal-bootstrap');
  assert.equal(client.snapshot('s1').phase, 'await-result');
  assert.equal(client.validateDelta('s1', {}), 'gate-base');

  // release() only clears a reservation still in phase 'reserved' -- it never cancels an
  // in-flight request (the promoted 's1' above must survive a release() call).
  assert.equal(client.release('s1'), false, 'release must not clear an in-flight await-result state');
  assert.equal(client.snapshot('s1').phase, 'await-result', 'the in-flight request must survive');

  assert.equal(client.reserve('s2'), true);
  assert.equal(client.release('s2'), true);
  assert.equal(client.snapshot('s2'), null, 'a still-reserved (never promoted) state is cleared');
  assert.equal(client.validateDelta('s2', {}), 'unmanaged');
});

test('activateTab source pin: _commitSurfaceVisibility reserves the cold-surface base transaction (via _reserveColdSurfaceBootstrap) immediately before _declareView(\'activate\')', () => {
  const body = createRoot.functionSource('_commitSurfaceVisibility');
  const reserveIndex = body.indexOf('_reserveColdSurfaceBootstrap(');
  const declareIndex = body.indexOf("_declareView('activate')");
  assert.ok(reserveIndex >= 0, '_reserveColdSurfaceBootstrap( call missing from _commitSurfaceVisibility');
  assert.ok(declareIndex >= 0, "_declareView('activate') call missing from _commitSurfaceVisibility");
  assert.ok(reserveIndex < declareIndex,
    '_reserveColdSurfaceBootstrap( must be called BEFORE _declareView(\'activate\') -- source order proves the reservation exists before the keyframes the declaration triggers can arrive');
  const helper = createRoot.functionSource('_reserveColdSurfaceBootstrap');
  assert.match(helper, /_canReuseHotTerminalOnActivation/,
    'must reuse the SAME reuse predicate the rAF bootstrap decision uses, not a different rule');
  assert.match(helper, /_reserveTerminalBootstrap\(id\)/);
});

test('_resumeSessionSurface promotes or releases the reservation depending on the bootstrap decision', () => {
  const body = createRoot.functionSource('_resumeSessionSurface');
  assert.match(body, /_releaseTerminalBootstrapReservation\(id\)/,
    'the not-required (or request-returned-false-without-pending/retry) path must release the reservation');
  const bootstrapRequiredIndex = body.indexOf('const bootstrapRequired');
  const releaseIndex = body.indexOf('_releaseTerminalBootstrapReservation(id)', bootstrapRequiredIndex);
  assert.ok(bootstrapRequiredIndex >= 0 && releaseIndex > bootstrapRequiredIndex,
    'the release decision must come after bootstrapRequired is computed');
  assert.match(body, /if \(_requestTerminalBootstrap\(sReal, id\)\) return;/,
    'a request that actually goes out still returns early -- promotion is request()\'s own job');
});

// A leaked 'reserved' phase refuses every frame for that session. Every `return`
// between the reservation and the promote/release decision must release first -- on both
// activation paths (warm: _afterWarmSessionSelectionPaint; cold: _resumeSessionSurface, whose
// reservation _commitSurfaceVisibility took just before).
test('every early return between the reservation and its promote/release decision releases it', () => {
  const cases = [
    { fn: '_afterWarmSessionSelectionPaint', decision: 'const bootstrapRequired' },
    { fn: '_resumeSessionSurface', decision: 'const bootstrapRequired' },
  ];
  for (const { fn, decision } of cases) {
    const body = createRoot.functionSource(fn);
    const decisionIndex = body.indexOf(decision);
    assert.ok(decisionIndex > 0, `${fn}: decision anchor missing`);
    const region = body.slice(0, decisionIndex);
    const returns = [...region.matchAll(/\breturn\b/g)].map((m) => m.index);
    assert.ok(returns.length >= 1, `${fn}: expected at least one early return to check`);
    for (const index of returns) {
      const line = region.slice(region.lastIndexOf('\n', index) + 1, region.indexOf('\n', index));
      assert.match(line, /_releaseTerminalBootstrapReservation\(id\); return;/,
        `${fn}: early return must release the reservation first -- line: ${line.trim()}`);
    }
  }
});

// Observed under load: a resume can outlive its session record -- activateTab
// then read `s.meta` of undefined. Run the REAL sliced function (its guard is the first statement,
// so nothing else in the body is reached) and prove it warns, releases the reservation and returns.
test('_resumeSessionSurface warns, releases and returns when the session record is gone', () => {
  const released = [];
  const warnings = [];
  const context = {
    state: { sessions: new Map() },
    _releaseTerminalBootstrapReservation: (id) => { released.push(id); },
    console: { warn: (...args) => warnings.push(args) },
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_resumeSessionSurface')}\nthis.resumeSurface = _resumeSessionSurface;`, context);
  const result = context.resumeSurface('missing-session', true, false);
  assert.equal(result, undefined, 'a missing session record is a no-op, not a TypeError');
  assert.deepEqual(released, ['missing-session'], 'the reservation _commitSurfaceVisibility took is released');
  assert.equal(warnings.length, 1, 'exactly one warning explains the missing session');
  assert.equal(warnings[0][0], '[surface-resume] session missing at resume');
  // JSON round-trip: the object was built inside the vm realm, so its prototype differs.
  assert.equal(JSON.stringify(warnings[0][1]), JSON.stringify({ id: 'missing-session', sessions: 0 }));
});

// The warm path's decision is scheduled by the surface runtime's
// afterPaint -- which an IDEMPOTENT select skips. Every runtime.select( result must therefore
// reach _afterWarmSessionSelectionPaint when it is idempotent.
test('an idempotent runtime.select( result still reaches the promote/release decision', () => {
  const body = createRoot.functionSource('_selectWarmSession');
  const selects = [...S.html.matchAll(/runtime\.select\(/g)];
  assert.equal(selects.length, 1, 'runtime.select( is called only from _selectWarmSession');
  assert.match(body, /const selection = runtime\.select\(id\);/);
  const reserve = body.indexOf('_reserveColdSurfaceBootstrap(');
  const decision = body.indexOf('if (selection.idempotent) _afterWarmSessionSelectionPaint(');
  assert.ok(reserve > 0 && decision > reserve, 'the idempotent branch runs the decision after the reservation');
});

test('releasing a reservation that refused frames requests exactly one keyframe (reason reservation-released)', () => {
  const { api, client, sent } = createRoot.loadReservationRuntime();
  assert.equal(api._reserveTerminalBootstrap('s1'), true);
  api._refuseStateSyncFrameForBootstrapGate({ id: 's1', seq: 4 }, client.validateDelta('s1', {}));
  api._refuseStateSyncFrameForBootstrapGate({ id: 's1', seq: 5 }, client.validateDelta('s1', {}));
  assert.equal(api._releaseTerminalBootstrapReservation('s1'), true);
  const keyframes = sent.filter((m) => m.type === 'keyframe-req');
  assert.equal(keyframes.length, 1, 'exactly one keyframe for any number of refusals');
  assert.equal(keyframes[0].id, 's1');
  assert.equal(keyframes[0].reason, 'reservation-released');
  // A second release is a no-op (nothing reserved any more).
  assert.equal(api._releaseTerminalBootstrapReservation('s1'), false);
  assert.equal(sent.filter((m) => m.type === 'keyframe-req').length, 1);
});

test('no keyframe on release without refusals, after promotion, or for an undeclared session', () => {
  {
    const { api, sent } = createRoot.loadReservationRuntime();
    api._reserveTerminalBootstrap('s1');
    assert.equal(api._releaseTerminalBootstrapReservation('s1'), true);
    assert.equal(sent.filter((m) => m.type === 'keyframe-req').length, 0, 'nothing refused -> nothing to ask for');
  }
  {
    const { api, client, sent } = createRoot.loadReservationRuntime();
    api._reserveTerminalBootstrap('s1');
    api._refuseStateSyncFrameForBootstrapGate({ id: 's1', seq: 1 }, 'gate-base');
    client.request('s1', 0, 0); // promoted: the bootstrap base supersedes what was refused
    api._refuseStateSyncFrameForBootstrapGate({ id: 's1', seq: 2 }, 'gate-base');
    assert.equal(api._releaseTerminalBootstrapReservation('s1'), false);
    assert.equal(sent.filter((m) => m.type === 'keyframe-req').length, 0);
    // A later fresh reservation starts from zero refusals.
    client.cancel('s1');
    api._reserveTerminalBootstrap('s1');
    assert.equal(api._releaseTerminalBootstrapReservation('s1'), true);
    assert.equal(sent.filter((m) => m.type === 'keyframe-req').length, 0, 'stale refusals never leak into a new reservation');
  }
  {
    const { api, sent } = createRoot.loadReservationRuntime({ declared: [] });
    api._reserveTerminalBootstrap('s1');
    api._refuseStateSyncFrameForBootstrapGate({ id: 's1', seq: 1 }, 'gate-base');
    assert.equal(api._releaseTerminalBootstrapReservation('s1'), true);
    assert.equal(sent.filter((m) => m.type === 'keyframe-req').length, 0,
      'a session that left the view gets its keyframe on regain, never an undeclared keyframe-req');
  }
});

test('bootstrap result is fenced to its request socket and delegates a failed tracked base write to the bounded retry owner', () => {
  const result = createRoot.functionSource('_handleTerminalBootstrapResult');
  assert.match(result, /_terminalBootstrapSocketGeneration/);
  assert.match(result, /state\._socketGeneration/);
  assert.match(result, /_retryTerminalBootstrapAfterAckFailure\(s, wire\)/);
});

test('bootstrap cursor seed advances only the parsed base cursor without changing route ownership', () => {
  const calls = [];
  const stateSyncClient = require('../../../public/js/state-sync-client');
  const context = {
    state: { _socketGeneration: 73, activeTab: 's1' },
    window: { StateSyncClient: stateSyncClient },
    _syncTerminalInputOwnership: (...args) => calls.push(['sync', args]),
    _resumeStateForSession: session => ({ session }),
    focusTerminalIfSafe: (...args) => calls.push(['focus', args]),
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_seedTerminalBootstrapSequence')}; this.seed = _seedTerminalBootstrapSequence;`, context);
  const session = {
    _id: 's1', _localSeq: 1, _serverSeq: 2, needsAttach: true, _terminalBootstrapPending: true,
    _needsAuthoritativeSnapshot: true, _serverDroppedOutput: true,
    // The seed is now a reset (clears apply-pending) followed by a commit -- this is no
    // longer the shape where the seed left apply-pending state untouched.
    _stateSyncFrameApplyPending: true, _stateSyncFrameApplyPendingSeq: 11,
  };
  context.seed(session, { baseSeq: 19, socketGeneration: 73, gridRevision: 4, surfaceEpoch: 1 });

  // The seed commits the ONE tuple (not 8 independent seq fields); the
  // OBSERVE-only clocks it also stamps directly stay.
  assert.deepEqual(session._stateSyncBaseline, { seq: 19, gridRevision: 4, surfaceEpoch: 1, socketGeneration: 73 });
  for (const field of [
    '_stateSyncLastReceivedSeq', '_stateSyncLastRenderedSeq', '_contentAppliedSeq',
    '_stateSyncLastContentAppliedSeqObserved',
  ]) {
    assert.equal(session[field], 19, field);
  }
  assert.equal(session.needsAttach, true);
  assert.equal(session._terminalBootstrapPending, true);
  assert.equal(session._needsAuthoritativeSnapshot, true);
  assert.equal(session._serverDroppedOutput, true);
  assert.equal(session._stateSyncSequenceSocketGeneration, undefined);
  assert.equal(session._terminalRouteBootstrapSocketGeneration, undefined);
  // resetFrameApplyState (now part of the seed) DOES clear apply-pending state -- that is
  // exactly the "stale apply-pending debt" fixes, not a field this seed leaves alone.
  assert.equal(session._stateSyncFrameApplyPending, false);
  assert.equal(session._stateSyncFrameApplyPendingSeq, 0);
  assert.equal(Object.hasOwn(session, '_stateSyncContentAppliedSeq'), false);
  assert.equal(Object.hasOwn(session, '_stateSyncLastContentAppliedSeq'), false);
  assert.equal(Object.hasOwn(session, '_stateSyncSocketGeneration'), false);
  assert.equal(calls.filter(([name]) => name === 'sync').length, 0);
  assert.equal(calls.filter(([name]) => name === 'focus').length, 0);
});

test('bootstrap finalization warms route and clears cold debt only after ACK delivery', () => {
  const calls = [];
  const context = {
    state: { _socketGeneration: 73, activeTab: 's1' },
    _clearTerminalBootstrapAttempt: (session, id, reason, options) => {
      calls.push(['clear', [session, id, reason, options]]);
      session._terminalBootstrapPending = false;
      session.needsAttach = false;
    },
    _settleTerminalBootstrapRecovery: session => { session._settled = true; },
    _syncTerminalInputOwnership: (...args) => calls.push(['sync', args]),
    _subscribeVisibleSessions: () => calls.push(['subscribe']),
    _resumeStateForSession: session => ({ session }),
    focusTerminalIfSafe: (...args) => calls.push(['focus', args]),
    _getSessionSurfaceRuntime: () => ({ markLive: (...args) => calls.push(['markLive', args]) }),
    // _finalizeTerminalBootstrap now arms the once-per-activation grid correction here (the
    // modern equivalent of the deleted onTerminalActivationReady) -- not under test in this
    // file, so no-op stubs; see tests/activation-grid-reports-resize.test.js for coverage.
    _armTerminalActivationGridCorrectionIfNeeded: (...args) => calls.push(['armGrid', args]),
    _queueTerminalActivationGridCorrection: (...args) => calls.push(['queueGrid', args]),
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_finalizeTerminalBootstrap')}; this.finalize = _finalizeTerminalBootstrap;`, context);
  const session = { _id: 's1', needsAttach: true, _terminalBootstrapPending: true };
  context.finalize(session, { baseSeq: 19 });
  assert.deepEqual(calls.filter(([name]) => name === 'markLive').map(([, args]) => args), [['s1', true]],
    'ready is the liveness truth signal');
  assert.equal(session._settled, true);
  assert.equal(session.needsAttach, false);
  assert.equal(session._terminalBootstrapPending, false);
  assert.equal(session._stateSyncSequenceSocketGeneration, 73);
  assert.equal(session._terminalRouteBootstrapSocketGeneration, 73);
  assert.deepEqual(JSON.parse(JSON.stringify(session._terminalBootstrapGridLease)), {
    socketGeneration: 73,
    processGeneration: 0,
    baseSeq: 19,
  });
  assert.equal(calls.filter(([name]) => name === 'sync').length, 1);
  assert.equal(calls.filter(([name]) => name === 'focus').length, 1);
  assert.equal(calls.filter(([name]) => name === 'clear').length, 1);
});

test('terminal-bootstrap flush-complete releases an idle grid lease only after its rendered watermark', () => {
  const runtime16 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
  const fitCalls = [];
  const session = {
    _id: 's1', term: {}, fitAddon: {}, _terminalProcessGeneration: 3,
    _stateSyncSequenceSocketGeneration: 7,
    _stateSyncBaseline: { seq: 11, socketGeneration: 7 },
    _stateSyncLastRenderedSeq: 11,
    _terminalBootstrapGridLease: { socketGeneration: 7, processGeneration: 3, baseSeq: 11 },
  };
  const context = {
    state: { _socketGeneration: 7, activeTab: 's1', sessions: new Map([['s1', session]]) },
    isSessionVisibleInSplit: () => false,
    _scheduleTerminalActivationSettleFit: (...args) => fitCalls.push(args),
    window: { CTMStateSyncReceiptTestHook: null, CTM_FRAME_NACK: false },
    _isStateSyncTerminalDisposition: () => false,
    _stateSyncReceiptsEnabled: () => false,
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_terminalBootstrapGridLeaseActive')};`
      + `${createRoot.functionSource('_terminalBootstrapWireFlushComplete')};`
      + `${createRoot.functionSourceFrom(runtime16, '_releaseTerminalBootstrapGridLeaseAtRenderedWatermark')};`
      + `${createRoot.functionSourceFrom(runtime16, '_handleTerminalBootstrapFlushComplete')};`
      + `${createRoot.functionSourceFrom(runtime16, '_sendStateSyncFrameReceipt')};`
      + 'this.handleFlushComplete = _handleTerminalBootstrapFlushComplete;'
      + 'this.sendReceipt = _sendStateSyncFrameReceipt;',
    context,
  );

  context.handleFlushComplete({
    type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 11, throughSeq: 11,
  });
  assert.equal(session._terminalBootstrapGridLease, null,
    'an idle bootstrap has no applied tail but its rendered base reaches the flush watermark');
  assert.deepEqual(fitCalls, [[session, 's1']], 'visible idle session settles once');

  session._terminalBootstrapGridLease = {
    socketGeneration: 7, processGeneration: 3, baseSeq: 11,
  };
  session._stateSyncBaseline = { seq: 11, socketGeneration: 7 };
  session._stateSyncLastRenderedSeq = 12;
  context.handleFlushComplete({
    type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 11, throughSeq: 15,
  });
  assert.equal(session._terminalBootstrapGridLease.throughSeq, 15,
    'a tail keeps the lease until the rendered watermark arrives');
  assert.equal(fitCalls.length, 1);

  session._stateSyncLastRenderedSeq = 15;
  context.sendReceipt(session, { id: 's1', seq: 15, socketGeneration: 7 }, 'applied');
  assert.equal(session._terminalBootstrapGridLease, null, 'the rendered tail releases at the watermark');
  assert.equal(fitCalls.length, 2);

  session._terminalBootstrapGridLease = { socketGeneration: 7, processGeneration: 3, baseSeq: 11 };
  context.sendReceipt(session, { id: 's1', seq: 15, socketGeneration: 6 }, 'applied');
  assert.ok(session._terminalBootstrapGridLease, 'a stale applied callback cannot release a fresh legacy lease');
});

test('terminal-bootstrap flush-complete ignores malformed, stale, mismatched, and duplicate controls', () => {
  const runtime16 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
  const fitCalls = [];
  const session = {
    _id: 's1', term: {}, fitAddon: {}, _terminalProcessGeneration: 3,
    _stateSyncSequenceSocketGeneration: 7,
    _stateSyncBaseline: { seq: 10, socketGeneration: 7 }, _stateSyncLastRenderedSeq: 10,
    _terminalBootstrapGridLease: { socketGeneration: 7, processGeneration: 3, baseSeq: 10 },
  };
  const context = {
    state: { _socketGeneration: 7, activeTab: 'other', sessions: new Map([['s1', session]]) },
    isSessionVisibleInSplit: () => true,
    _scheduleTerminalActivationSettleFit: (...args) => fitCalls.push(args),
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_terminalBootstrapGridLeaseActive')};`
      + `${createRoot.functionSource('_terminalBootstrapWireFlushComplete')};`
      + `${createRoot.functionSourceFrom(runtime16, '_releaseTerminalBootstrapGridLeaseAtRenderedWatermark')};`
      + `${createRoot.functionSourceFrom(runtime16, '_handleTerminalBootstrapFlushComplete')};`
      + 'this.parse = _terminalBootstrapWireFlushComplete; this.handle = _handleTerminalBootstrapFlushComplete;',
    context,
  );

  for (const message of [
    null,
    { type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 10, throughSeq: 9 },
    { type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 10.5, throughSeq: 11 },
    { type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 10, throughSeq: 11, extra: true },
  ]) {
    assert.equal(context.parse(message), null, 'strict control parser rejects invalid shape');
    context.handle(message);
  }
  assert.ok(session._terminalBootstrapGridLease, 'invalid controls do not alter the lease');

  context.handle({ type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 9, throughSeq: 10 });
  assert.ok(session._terminalBootstrapGridLease, 'base mismatch is ignored');
  session._terminalProcessGeneration = 4;
  context.handle({ type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 10, throughSeq: 10 });
  assert.ok(session._terminalBootstrapGridLease, 'a stale process control leaves the lease unchanged');
  assert.equal(fitCalls.length, 0);

  session._terminalProcessGeneration = 3;
  session._terminalBootstrapGridLease = { socketGeneration: 6, processGeneration: 3, baseSeq: 10 };
  context.handle({ type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 10, throughSeq: 10 });
  assert.equal(session._terminalBootstrapGridLease.socketGeneration, 6,
    'a stale socket control leaves the lease unchanged');
  session._terminalBootstrapGridLease = { socketGeneration: 7, processGeneration: 3, baseSeq: 10 };
  session._stateSyncLastRenderedSeq = 10;
  context.handle({ type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 10, throughSeq: 12 });
  context.handle({ type: 'terminal-bootstrap-flush-complete', id: 's1', baseSeq: 10, throughSeq: 12 });
  assert.equal(session._terminalBootstrapGridLease.throughSeq, 12, 'duplicate control does not weaken the watermark');
  assert.equal(fitCalls.length, 0, 'duplicate held control schedules no extra fit');
});

test('bootstrap result wire clone strips transport-only metadata before strict validation', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_terminalBootstrapWireResult')}; this.clean = _terminalBootstrapWireResult;`, context);
  const result = JSON.parse(JSON.stringify(context.clean({
    type: 'terminal-bootstrap-result',
    id: 'session-1',
    mode: 'base',
    baseSeq: 41,
    cols: 80,
    rows: 24,
    ansi: 'ready',
    _ctmSocketReceivedAt: 1234,
  })));
  assert.deepStrictEqual(result, {
    type: 'terminal-bootstrap-result',
    id: 'session-1',
    mode: 'base',
    baseSeq: 41,
    cols: 80,
    rows: 24,
    ansi: 'ready',
  });
});

// The same clone path must accept mode:'keyframe' with the identical shape.
test('bootstrap result wire clone accepts mode:keyframe with the same grid shape', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_terminalBootstrapWireResult')}; this.clean = _terminalBootstrapWireResult;`, context);
  const result = JSON.parse(JSON.stringify(context.clean({
    type: 'terminal-bootstrap-result',
    id: 'session-1',
    mode: 'keyframe',
    baseSeq: 41,
    cols: 80,
    rows: 24,
    ansi: 'repaint',
    _ctmSocketReceivedAt: 1234,
  })));
  assert.deepStrictEqual(result, {
    type: 'terminal-bootstrap-result',
    id: 'session-1',
    mode: 'keyframe',
    baseSeq: 41,
    cols: 80,
    rows: 24,
    ansi: 'repaint',
  });
});

test('bootstrap base proves and records the exact wire grid through a suppressed local resize', () => {
  const resizeCalls = [];
  const term = {
    cols: 80,
    rows: 24,
    resize(cols, rows) {
      resizeCalls.push([cols, rows]);
      this.cols = cols;
      this.rows = rows;
    },
  };
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_applyTerminalBootstrapGrid')}; this.applyGrid = _applyTerminalBootstrapGrid;`, context);
  const session = { term, _suppressResize: false };
  assert.equal(context.applyGrid(session, { cols: 101, rows: 37 }), true);
  assert.deepEqual(resizeCalls, [[101, 37]]);
  assert.equal(session._suppressResize, false);
  assert.equal(session._terminalBootstrapApplyingGrid, false);
  assert.deepEqual({ cols: session._lastResizeSentCols, rows: session._lastResizeSentRows }, { cols: 101, rows: 37 });
  assert.deepEqual(JSON.parse(JSON.stringify(session._stateSyncMirrorGrid)), { cols: 101, rows: 37 });
});

// The switch-catchup ladder (_switchKeyframe* fields) and
// _stateSyncForceNextKeyframe are deleted -- _settleTerminalBootstrapRecovery no longer resets
// them (nothing left to reset) and no longer clears a switch-keyframe timer.
test('bootstrap seed settles stale cold recovery debt', () => {
  const cleared = [];
  const calls = [];
  const context = {
    clearTimeout: value => cleared.push(value),
    _clearTerminalSnapshotPendingState: (session, reason) => calls.push(['snapshot', session, reason]),
    _clearAuthoritativeSnapshotRecovery: session => calls.push(['authority', session]),
    _clearSecondarySnapshotRecovery: session => calls.push(['secondary', session]),
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_settleTerminalBootstrapRecovery')}; this.settle = _settleTerminalBootstrapRecovery;`, context);
  const session = {
    _needsAuthoritativeSnapshot: true, _serverDroppedOutput: true, _needsLifecycleSnapshot: true,
    _needsDeltaCatchup: true,
    _snapshotInterimPendingAt: 123, _snapshotRestoreInProgress: true,
    _snapshotRetryTimer: 'snapshot',
    writer: { _queueTruncated: true },
  };
  context.settle(session);
  for (const field of [
    '_needsAuthoritativeSnapshot', '_serverDroppedOutput', '_needsLifecycleSnapshot', '_needsDeltaCatchup',
    '_snapshotRestoreInProgress',
  ]) assert.equal(session[field], false, field);
  assert.equal(session._snapshotInterimPendingAt, 0);
  assert.equal(session.writer._queueTruncated, false);
  assert.deepEqual(cleared, [], 'the snapshot timer clear is delegated to the stubbed helper, not called directly');
  assert.deepEqual(calls.map(([name]) => name), ['snapshot', 'authority', 'secondary']);
});

test('failed ACK send retries from the stored pre-bootstrap cursor on the current socket, delayed and budgeted', () => {
  const sent = [];
  const calls = [];
  const timers = createRoot.fakeTimerQueue();
  const context = {
    WebSocket: { OPEN: 1 },
    state: { _socketGeneration: 9, ws: { readyState: 1, _ctmHelloReceived: true }, sessions: new Map() },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
    terminalBootstrapRetryDelayMs: () => 0,
    window: {
      _terminalBootstrapClient: {
        cancel: id => calls.push(['cancel', id]),
        request: (...args) => {
          calls.push(['request', ...args]);
          return { type: 'terminal-bootstrap', id: args[0], lastAppliedSeq: args[1], knownProcessGeneration: args[2] };
        },
      },
    },
    send: message => { sent.push(message); return true; },
    _clearTerminalBootstrapAttempt: (session, id, reason, options = {}) => {
      context.window._terminalBootstrapClient.cancel(id);
      session._terminalBootstrapPending = false;
      session._terminalBootstrapRequestLastAppliedSeq = 0;
      session._terminalBootstrapRequestSocketGeneration = 0;
      session._terminalBootstrapRequestProcessGeneration = 0;
      session._terminalBootstrapSocketGeneration = 0;
      session._terminalBootstrapRetryable = true;
      if (options.preserveRoute !== true) session._terminalRouteBootstrapSocketGeneration = 0;
    },
    _armTerminalBootstrapAttemptDeadline: (session, id) => calls.push(['arm', id]),
    _syncTerminalInputOwnership: (session) => calls.push(['sync-input', session._terminalRouteBootstrapSocketGeneration]),
    _resumeStateForSession: () => ({}),
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_terminalBootstrapRequestIsFocused')}\n${createRoot.functionSource('_retryTerminalBootstrapAfterAckFailure')}; this.retry = _retryTerminalBootstrapAfterAckFailure;`, context);
  const session = {
    _terminalBootstrapSocketGeneration: 9, _terminalProcessGeneration: 6, _terminalBootstrapPending: true,
    // The retry re-derives lastAppliedSeq from the ONE committed baseline
    // tuple, not a separately-stored copy of what the original request sent.
    _stateSyncBaseline: { seq: 7, gridRevision: 3, surfaceEpoch: 1, socketGeneration: 9 },
    _terminalBootstrapRequestSocketGeneration: 9,
    _terminalBootstrapRequestProcessGeneration: 0,
    _terminalRouteBootstrapSocketGeneration: 9,
    needsAttach: true, _needsAuthoritativeSnapshot: true,
  };
  context.state.sessions.set('session-1', session);
  // The retry is a scheduled timer, not a synchronous send -- calling retry() returns
  // true (a retry WILL follow) but only clears the failed attempt synchronously.
  assert.equal(context.retry(session, { id: 'session-1', baseSeq: 44 }), true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['cancel', 'session-1']]);
  assert.equal(session._terminalBootstrapPending, false, 'the clear runs before the delayed retry send');
  assert.equal(session._terminalBootstrapRetryCount, 1);
  assert.equal(timers.size, 1, 'the delayed retry timer is armed');

  timers.fireAll();
  // JSON round-trip: the options object is created inside the vm realm (different Object prototype).
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['cancel', 'session-1'], ['request', 'session-1', 7, 0, { focused: false, clientBufferLength: 0 }], ['arm', 'session-1'], ['sync-input', 9],
  ]);
  assert.deepEqual(sent, [{ type: 'terminal-bootstrap', id: 'session-1', lastAppliedSeq: 7, knownProcessGeneration: 0 }]);
  assert.equal(session._terminalBootstrapPending, true);

  // Spend the rest of the budget (retries #2..#5 -- retryCount 1..4 -- all still schedule).
  for (let n = 1; n < 5; n += 1) {
    assert.equal(context.retry(session, { id: 'session-1', baseSeq: 44 }), true, `retry ${n + 1} of 5 still scheduled`);
    timers.fireAll();
  }
  assert.equal(session._terminalBootstrapRetryCount, 5);

  // The 6th failure exhausts the budget: no further retry is scheduled.
  assert.equal(context.retry(session, { id: 'session-1', baseSeq: 44 }), false, 'retry budget is 5');
  assert.equal(timers.size, 0, 'no further retry is scheduled once the budget is spent');
  assert.equal(session._terminalBootstrapPending, false, 'retry exhaustion leaves no pretend in-flight owner');
  assert.equal(session._terminalRouteBootstrapSocketGeneration, 9,
    'visual bootstrap exhaustion must not revoke a route proven by the accepted result');
  assert.equal(session.needsAttach, true, 'retry exhaustion remains cold for reconnect ownership');
  assert.equal(session._needsAuthoritativeSnapshot, true, 'retry exhaustion preserves recovery truth');

  const unproven = {
    _terminalBootstrapSocketGeneration: 9,
    _terminalBootstrapRequestLastAppliedSeq: 0,
    _terminalBootstrapRequestSocketGeneration: 9,
    _terminalBootstrapRequestProcessGeneration: 0,
    _terminalRouteBootstrapSocketGeneration: 0,
    _terminalBootstrapRetryCount: 0,
    needsAttach: true,
  };
  context.state.sessions.set('session-2', unproven);
  assert.equal(context.retry(unproven, { id: 'session-2', baseSeq: 0 }, 'deadline'), true);
  timers.fireAll();
  assert.equal(unproven._terminalRouteBootstrapSocketGeneration, 0,
    'a no-response deadline retry preserves zero instead of inventing route authority');
});

// Review finding 1 (in scope for the server-driven path too): the live incident was the
// server's terminal-bootstrap-failed {reason:'deadline'} branch (post-await-ack timeout) --
// _handleTerminalBootstrapFailed used to gate its call into _retryTerminalBootstrapAfterAckFailure
// with a LOCAL one-shot `retryCount < 1` check, so this exact path never got the
// 5-attempt budget/backoff added everywhere else. This wires the REAL
// _handleTerminalBootstrapFailed + REAL _retryTerminalBootstrapAfterAckFailure together (not
// stubs) and drives five consecutive server terminal-bootstrap-failed{reason:'deadline',
// retryable:true} messages on the SAME socket generation.
test('five consecutive server terminal-bootstrap-failed{reason:deadline,retryable:true} on the same socket schedule five jittered retries; the sixth exhausts the budget', () => {
  const sent = [];
  const timers = createRoot.fakeTimerQueue();
  const context = {
    WebSocket: { OPEN: 1 },
    state: { _socketGeneration: 9, ws: { readyState: 1, _ctmHelloReceived: true }, sessions: new Map() },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    Date,
    TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
    terminalBootstrapRetryDelayMs: () => 0,
    window: {
      _terminalBootstrapClient: {
        cancel: () => {},
        request: (id, seq, procGen, opts) => (
          { type: 'terminal-bootstrap', id, lastAppliedSeq: seq, knownProcessGeneration: procGen, ...opts }
        ),
      },
    },
    send: (message) => { sent.push(message); return true; },
    _armTerminalBootstrapAttemptDeadline: () => {},
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
    _renderResumeChip: () => {},
    _sendTerminalBootstrapAttemptClearedDiag: () => {},
    _getSessionSurfaceRuntime: () => ({ markLive: () => {} }),
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_terminalBootstrapRequestIsFocused')}\n`
      + `${createRoot.functionSource('_clearTerminalBootstrapAttempt')}\n`
      + `${createRoot.functionSource('_retryTerminalBootstrapAfterAckFailure')}\n`
      + `${createRoot.functionSource('_terminalBootstrapWireFailed')}\n`
      + 'let _lastDeclaredView = { ids: { has: () => true } };\n'
      + `${createRoot.functionSource('_handleTerminalBootstrapFailed')}\n`
      + 'this.handleFailed = _handleTerminalBootstrapFailed;',
    context,
  );

  const session = {
    _id: 's1',
    _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 9,
    _terminalBootstrapRequestSocketGeneration: 9, _terminalBootstrapRequestProcessGeneration: 0,
    _terminalBootstrapRequestLastAppliedSeq: 3,
  };
  context.state.sessions.set('s1', session);

  for (let n = 0; n < 5; n += 1) {
    session._terminalBootstrapPending = true; // the server can only fail an attempt in flight
    context.handleFailed({ type: 'terminal-bootstrap-failed', id: 's1', reason: 'deadline', retryable: true });
    assert.equal(timers.size, 1, `retry ${n + 1}/5 is scheduled (jittered delay)`);
    timers.fireAll();
    assert.equal(session._terminalBootstrapRetryCount, n + 1, `retryCount after retry ${n + 1}`);
    assert.equal(session._terminalBootstrapPending, true, `retry ${n + 1} resent and left the attempt pending`);
  }
  assert.equal(sent.filter((m) => m.type === 'terminal-bootstrap').length, 5,
    'all five budgeted retries actually sent a request');

  // The 6th failure exhausts the budget: no further retry, chip-exhausted condition is true.
  session._terminalBootstrapPending = true;
  context.handleFailed({ type: 'terminal-bootstrap-failed', id: 's1', reason: 'deadline', retryable: true });
  assert.equal(timers.size, 0, 'the budget is spent -- no 6th retry is scheduled');
  assert.equal(session._terminalBootstrapPending, false);
  assert.equal(session._terminalBootstrapRetryable, true);
  assert.equal(session._terminalBootstrapFailureReason, 'deadline');
  assert.equal(session._terminalBootstrapRetryCount, 5);
  const chipExhausted = session._terminalBootstrapRetryable === true
    && Number(session._terminalBootstrapRetryCount || 0) >= 5;
  assert.equal(chipExhausted, true, 'chip condition: retryable && retryCount >= budget');
});

// A deferred
// (parked-PTY) session revives on selection instead of stranding the pane blank forever.

test('restore-starting does not spend the retry budget and arms an awaiting-live wait instead', () => {
  const calls = [];
  const context = {
    state: { _socketGeneration: 5, sessions: new Map() },
    Date, setTimeout, clearTimeout,
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    _clearTerminalBootstrapAttempt: (session, id, reason, options) => {
      calls.push(['clear', id, reason, options]);
      session._terminalBootstrapPending = false;
    },
    _retryTerminalBootstrapAfterAckFailure: (...args) => calls.push(['retry', ...args]),
    _getSessionSurfaceRuntime: () => ({ markLive: (...args) => calls.push(['markLive', ...args]) }),
    _setSessionRestoreUiState: () => {},
    _applyServerRestoreStartingPhase: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${createRoot.functionSource('_armTerminalBootstrapAwaitingLive')}\n`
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

  assert.equal(calls.filter(([name]) => name === 'retry').length, 0,
    'restore-starting must never spend the one-shot retry budget');
  assert.equal(calls.filter(([name]) => name === 'markLive').length, 0,
    'restore-starting is neither known-live nor known-dead');
  assert.equal(calls[0][0], 'clear');
  assert.equal(calls[0][1], 's1');
  assert.equal(calls[0][2], 'restore-starting');
  assert.equal(calls[0][3].keepCold, true);
  assert.equal(calls[0][3].preserveRoute, true);
  assert.equal(calls[0][3].keepAwaitingLive, true, 'F6: an options flag, not a reason-string coupling');
  assert.equal(session._terminalBootstrapAwaitingLive.socketGeneration, 5);
  assert.ok(session._terminalBootstrapAwaitingLive.since > 0);
  assert.ok(session._terminalBootstrapAwaitingLiveTimer, 'a bounded absolute-deadline timer is armed');
  clearTimeout(session._terminalBootstrapAwaitingLiveTimer); // real timer in this test; never let it fire for real
});

test('a liveness signal re-requests bootstrap for the tab awaiting one, and the 60s deadline yields restore-timeout', () => {
  const { context, calls, timers } = createRoot.loadAwaitingLiveContext({
    _requestTerminalBootstrap: (session, id) => { calls.push(['request', id]); return true; },
  });
  const session = { _terminalBootstrapPending: true };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  assert.equal(timers.size, 1, 'the 60s absolute deadline is armed');
  calls.length = 0;

  const resolved = context.resolve('s1');
  assert.equal(resolved, true);
  assert.deepEqual(calls, [['request', 's1']], 'liveness for the awaited id re-requests bootstrap, not a retry');
  assert.equal(session._terminalBootstrapAwaitingLive, null);
  assert.equal(timers.size, 0, 'the deadline timer is cancelled once liveness resolves it');

  // Re-arm and let the absolute deadline elapse without a liveness signal.
  context.arm(session, 's1');
  calls.length = 0;
  timers.fireAll();
  assert.deepEqual(calls, [['clear', 's1', 'restore-timeout'], ['markLive', 's1', false]]);
  assert.equal(session._terminalBootstrapAwaitingLive, null);
});

// (final review): re-arming an id that is ALREADY awaiting-live (same socket generation)
// must preserve the original `since` -- otherwise a caller that re-arms repeatedly (e.g. a
// retried bootstrap request while still waiting on the same deferred restore) resets the clock
// to a fresh full 60s every time and the deadline is never actually absolute.
test('re-arming an already-waiting id preserves `since` and shortens the remaining timer, not resets it', () => {
  const { context, timers } = createRoot.loadAwaitingLiveContext();
  const session = { _terminalBootstrapPending: true };
  context.state.sessions.set('s1', session);

  context.arm(session, 's1');
  assert.equal(timers.lastMs(), 60_000, 'first arm schedules the full 60s budget');
  const firstSince = session._terminalBootstrapAwaitingLive.since;

  // Simulate 40s of elapsed wall-clock time by backdating `since` directly (no real sleep).
  const backdatedSince = firstSince - 40_000;
  session._terminalBootstrapAwaitingLive.since = backdatedSince;

  context.arm(session, 's1'); // re-arm: same session, same socket generation, still waiting
  assert.equal(session._terminalBootstrapAwaitingLive.since, backdatedSince,
    '`since` must be preserved across a re-arm, not reset to now');
  assert.ok(timers.lastMs() <= 20_000 && timers.lastMs() > 0,
    `the re-armed timer must reflect the remaining budget (~20s), not a fresh full 60s (got ${timers.lastMs()})`);
});

test('re-arming for a NEW socket generation resets `since` -- a fresh generation is a fresh wait', () => {
  const { context, timers } = createRoot.loadAwaitingLiveContext();
  const session = { _terminalBootstrapPending: true };
  context.state.sessions.set('s1', session);

  context.arm(session, 's1');
  session._terminalBootstrapAwaitingLive.since -= 40_000; // pretend 40s elapsed

  context.state._socketGeneration = 6; // reconnect: a new socket generation
  context.arm(session, 's1');
  assert.equal(session._terminalBootstrapAwaitingLive.socketGeneration, 6);
  assert.equal(timers.lastMs(), 60_000, 'a new socket generation starts its own fresh 60s budget');
});

// _requestTerminalBootstrap can return false (e.g. a stale
// needsAttach/_restoreStarting flag onSessionRestoreStarted already cleared) -- the wait must
// stay armed, not be silently dropped, so the next session-wake-ready phase (or the 60s
// deadline) still gets a chance.
test('a liveness signal that fails to re-request leaves the wait armed and beacons a noop, never clears it', () => {
  const { context, calls, timers } = createRoot.loadAwaitingLiveContext({
    _requestTerminalBootstrap: () => false,
  });
  const session = { _terminalBootstrapPending: false };
  context.state.sessions.set('s1', session);
  context.arm(session, 's1');
  calls.length = 0;

  const resolved = context.resolve('s1');
  assert.equal(resolved, false);
  assert.notEqual(session._terminalBootstrapAwaitingLive, null, 'wait stays armed on a failed re-request');
  assert.equal(timers.size, 1, 'the 60s absolute deadline keeps running');
  assert.equal(calls.filter(([name]) => name === 'clear').length, 0, 'no premature clear');
  assert.equal(calls.some(([name, msg]) => name === 'send' && msg?.type === 'client-diag'
    && msg.event === 'terminal-bootstrap-awaiting-live-noop' && msg.id === 's1'), true,
    'a diag beacon records why nothing was sent');

  // The wait being still armed means a second session-wake-ready (prompt-ready phase) can
  // succeed once the stale flag catches up -- same vm context, the request now succeeds.
  context._requestTerminalBootstrap = () => true;
  const secondResolved = context.resolve('s1');
  assert.equal(secondResolved, true, 'a later successful liveness signal still closes the loop');
  assert.equal(session._terminalBootstrapAwaitingLive, null);
});