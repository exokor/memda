'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const { coldSeedSatisfied } = require('../public/js/state-sync-client');

const source = readDashboardClientSource(path.join(__dirname, '..'));
// _afterWarmSessionSelectionPaint waits through a two-frame requestOwnerFrame slot
// (core/frame-slot.js). The contexts below stub requestAnimationFrame as synchronous, so the
// primitive compiled over the same stub runs the slotted callback synchronously too.
const FRAME_SLOT_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8');
function frameSlotSync() {
  // eslint-disable-next-line no-new-func
  return new Function('requestAnimationFrame', 'cancelAnimationFrame', `${FRAME_SLOT_SRC}\nreturn { requestOwnerFrame, cancelOwnerFrame };`)((fn) => fn(), () => {});
}
const runtime16Source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
const runtime13Source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-13.js'), 'utf8');

// Final review: this used to be a hand-rolled brace walker that
// tracked quotes but NOT comments, so an ordinary apostrophe in any `//` comment anywhere after
// the requested function opened a phantom string literal and swallowed every brace until the
// next apostrophe -- reported as `unterminated <name>`, i.e. a source edit hundreds of lines
// away could break this file. The shared slicer masks non-code first (tools/source-slice.js via
// tests/helpers/source-slice.js, the same helper ~85 other test files use).
function functionSource(name) {
  return extractFunctionSource(source, name, { kind: 'function' }).text;
}
function runtime16FunctionSource(name) { return extractFunctionSource(runtime16Source, name, { kind: 'function' }).text; }
function runtime13FunctionSource(name) { return extractFunctionSource(runtime13Source, name, { kind: 'function' }).text; }

function warmEligibility(target, activeId = 'active') {
  const context = {
    state: {
      activeTab: activeId,
      splitRoot: null,
      sessions: new Map([['target', target]]),
    },
    window: { CtmSessionSurfaceRuntime: {} },
    _getSessionSurfaceRuntime() {
      return { hasWarm: (id) => id === 'target' || id === activeId };
    },
    _sessionRestoreDeferred(session) {
      return session._restoreDeferred === true
        || session.meta?.restoreDeferred === true
        || session.meta?.restore_deferred === true;
    },
    _isResumeStillLoading(session) { return session._resumeStillLoading === true; },
    _terminalBufferHasMeaningfulContent() { return true; },
  };
  // eslint-disable-next-line no-new-func
  const eligible = new Function('context', `with (context) { return (${functionSource('_warmSessionSwitchEligible')}); }`)(context);
  return eligible('target');
}

function stampWarmPresentation(realLedger, viewLedger) {
  const session = { _viewState: { render: viewLedger } };
  const context = {
    Date: { now: () => 12345 },
    _terminalRenderLedger: () => realLedger,
  };
  // eslint-disable-next-line no-new-func
  const stamp = new Function('context', `with (context) { return (${functionSource('_stampWarmSessionPresentation')}); }`)(context);
  stamp(session);
  return session;
}

test('warm presentation stamps the authoritative render ledger, not its view snapshot copy', () => {
  const real = { fullyRendered: true, paintSettledAt: 0 };
  const snapshot = { fullyRendered: true, paintSettledAt: 0 };
  const session = stampWarmPresentation(real, snapshot);
  assert.equal(real.paintSettledAt, 12345);
  assert.equal(snapshot.paintSettledAt, 0, 'snapshot is diagnostic-only and must not become a readiness authority');
  assert.equal(session._viewState.phase, 'ready');
});

test('warm presentation refuses a stale fully-rendered snapshot when the authoritative ledger is not rendered', () => {
  const real = { fullyRendered: false, paintSettledAt: 0 };
  const snapshot = { fullyRendered: true, paintSettledAt: 0 };
  const session = stampWarmPresentation(real, snapshot);
  assert.equal(real.paintSettledAt, 0);
  assert.equal(session._viewState.phase, undefined);
});

test('warm selection is a pure retained-surface switch before afterPaint', () => {
  const activate = functionSource('activateTab');
  assert.match(activate, /^function activateTab\(id\)\s*\{\s*if \(!_selectWarmSession\(id\)\) _activateTabWithSurfaceResumePolicy\(id\);/,
    'activateTab must make warm selection its first executable action');
  const select = functionSource('_selectWarmSession');
  for (const forbidden of [
    'fetch(', 'send(', '_subscribeVisibleSessions', '_beginTerminalActivation',
    '_sendTerminalRestoreRequest', '_restoreSnapshotData', '_fitTerminal',
    '_repaintTerminalViewport', '_forceTerminalPaint', 'requestAnimationFrame',
    'setTimeout', 'clearTextureAtlas', 'fontSize', '_showLoadingOverlay',
    'snapshot', 'keyframe', 'watchdog', 'reload', '_syncTerminalInputOwnership',
    '_flushSafeModeTelemetry', 'savePref(',
  ]) {
    assert.equal(select.includes(forbidden), false,
      `warm selection must not perform ${forbidden} before afterPaint`);
  }
  assert.match(select, /window\.CtmSessionSurfaceRuntime/,
    'registered warm terminals must select through the surface runtime');
  assert.match(select, /_projectWarmSessionChromeFromCache\(id\)/,
    'queue/session chrome must project cached state synchronously on selection');
  assert.match(select, /_sessionGeometryRuntimeFor\(s\)\?\.setCorrectionFence\(0\)[\s\S]*_terminalGeometryCorrectionTarget = null[\s\S]*_terminalGeometryCorrectionQueued = false/,
    'the neutral geometry runtime, rather than the deleted V2 field, clears the warm correction fence');
  assert.doesNotMatch(select, /_presentationStore\.setActiveSession/,
    'presentation-store activation must wait until retained paint');
});

test('after-paint warm work waits for a retained frame and stays limited to visibility and geometry', () => {
  const afterPaint = functionSource('_afterWarmSessionSelectionPaint');
  assert.match(afterPaint, /requestOwnerFrame\([^;]*'_warmSelectionPaintRaf'[\s\S]*\{ frames: 2 \}\);/,
    'after-paint work must wait through one retained browser paint (a two-frame owner slot)');
  // The view declaration
  // moved to _selectWarmSession itself (synchronous, right after state.activeTab = id) --
  // after-paint no longer owns any part of it.
  assert.doesNotMatch(afterPaint, /_subscribeVisibleSessions/,
    'the deleted subscription function must not be reintroduced here');
  assert.doesNotMatch(afterPaint, /_declareView\(/,
    'the view declaration belongs to _selectWarmSession, not the after-paint continuation');
  assert.doesNotMatch(afterPaint, /safeMode|reducedGraphics/i,
    'post-paint selection remains free of the removed reduced-graphics machinery');
  assert.match(afterPaint, /savePref\('active_session', id\)/,
    'post-paint callback owns active-session persistence');
  assert.match(afterPaint, /_stampWarmSessionPresentation\(s\)/);
  assert.match(afterPaint, /_presentationStore\.setActiveSession\(id\)/);
  for (const forbidden of [
    '_scheduleActivationRenderCheck', '_repaintTerminalViewport', '_forceTerminalPaint',
    '_showLoadingOverlay', '_sendTerminalRestoreRequest', '_restoreSnapshotData',
    '_beginTerminalActivation', 'snapshot', 'keyframe', 'watchdog', 'reload',
    '_syncTerminalInputOwnership',
    '_terminalRenderCheckFullyRendered', '_recordTerminalPaintSettled', '_maybeMarkTerminalViewReady',
  ]) {
    assert.equal(afterPaint.includes(forbidden), false,
      `after-paint warm work must not start ${forbidden}`);
  }
});

test('a retained projection from the previous socket cannot suppress deferred bootstrap', () => {
  const bootstrapRequests = [];
  const subscriptions = [];
  const session = {
    _id: 'sess-1',
    _exited: false,
    needsAttach: true,
    _stateSyncSequenceSocketGeneration: 4,
    _stateSyncLastRenderedSeq: 19,
  };
  const context = {
    requestAnimationFrame: (fn) => fn(),
    ...frameSlotSync(),
    window: { StateSyncClient: { coldSeedSatisfied } },
    state: {
      _socketGeneration: 5,
      sessions: new Map([['sess-1', session]]),
      activeTab: 'sess-1',
    },
    _stampWarmSessionPresentation() {},
    _presentationStore: { setActiveSession() {} },
    _subscribeVisibleSessions: () => subscriptions.push('subscribe'),
    savePref() {},
    _terminalBootstrapRequired: () => true,
    _shouldDeferTerminalRestoreForConversation: () => false,
    _releaseTerminalBootstrapReservation: () => false,
    _requestTerminalBootstrap: (s, id) => {
      bootstrapRequests.push({ s, id });
      return true;
    },
    _sessionGeometrySnapshot: () => ({ access: 'owner' }),
    _sendTerminalGeometryClaimV2() {},
  };
  // eslint-disable-next-line no-new-func
  const afterPaint = new Function(
    'context',
    'with (context) { return (' + functionSource('_afterWarmSessionSelectionPaint') + '); }',
  )(context);
  const callback = () => {};
  callback.context = { id: 'sess-1' };

  afterPaint(callback);

  assert.equal(bootstrapRequests.length, 1,
    'old pixels remain visible but are not current-socket projection proof');
  assert.equal(subscriptions.length, 0,
    'the cold bootstrap transaction retains exclusive subscription ownership');
});

test('warm selection has no late activateTab wrapper or queue fetch', () => {
  assert.doesNotMatch(source, /const _origActivateTab\s*=\s*activateTab/,
    'activateTab must not be replaced by a late wrapper');
  assert.doesNotMatch(source, /fetch\(`\/api\/queues\/\$\{encodeURIComponent\(id\)\}`/,
    'selection must project cached queue state instead of fetching it');
});

test('activateTab is only the selection boundary and delegates cold work to the resume policy', () => {
  const activate = functionSource('activateTab');
  assert.match(activate, /_activateTabWithSurfaceResumePolicy\(id\)/,
    'cold, recreated, and needs-attach work belongs to the named resume-policy continuation');
  assert.equal(activate.split('\n').length <= 100, true,
    'the selection boundary stays small enough to audit as a synchronous operation');
});

test('activateTab resumes a deferred authoritative recovery after warm and cold selection', () => {
  const run = (warm) => {
    const session = { _stateSyncAuthoritativeRecovery: { requestToken: 'authoritative-v2:test' } };
    const calls = [];
    const context = {
      state: { sessions: new Map([['target', session]]) },
      _selectWarmSession: () => warm,
      _activateTabWithSurfaceResumePolicy: (id) => calls.push(['cold', id]),
      _resumeStateSyncAuthoritativeRecovery: (_session, id) => calls.push(['resume', id]),
      // activateTab now also calls this tray-sync helper.
      _syncPromptOutboxTrayToViewedSession: () => {},
      // activateTab also warms the continuous-history prefetch for the selected tab.
      _prefetchContinuousForSession: () => {},
    };
    // eslint-disable-next-line no-new-func
    const activate = new Function('context', `with (context) { return (${functionSource('activateTab')}); }`)(context);
    activate('target');
    return calls;
  };
  assert.deepEqual(run(true), [['resume', 'target']]);
  assert.deepEqual(run(false), [['cold', 'target'], ['resume', 'target']]);
});

test('clean activation delegates to the recovery guard without creating recovery work', () => {
  const functions = functionSource('activateTab') + '\n' + runtime16FunctionSource('_resumeStateSyncAuthoritativeRecovery');
  for (const warm of [true, false]) {
    for (const pending of [undefined, null, false, 0, '']) {
      const session = { _stateSyncAuthoritativeRecovery: pending };
      const calls = [];
      const context = {
        state: { sessions: new Map([['target', session]]) },
        _selectWarmSession: () => { calls.push('select'); return warm; },
        _activateTabWithSurfaceResumePolicy: () => calls.push('cold'),
        _syncPromptOutboxTrayToViewedSession: () => {},
        _prefetchContinuousForSession: () => {},
      };
      // The real helper must return before consulting browser/transport globals.
      const activate = new Function('context', `with (context) { ${functions}; return activateTab; }`)(context);
      activate('target');
      assert.deepEqual(calls, warm ? ['select'] : ['select', 'cold']);
      assert.deepEqual(session, { _stateSyncAuthoritativeRecovery: pending });
    }
  }
});

// An earlier revision deleted the visibility-return retry: `_resumeStateSyncAuthoritativeRecovery`
// no longer calls `_requestStateSyncKeyframe` at all -- it returns false with no call when the
// pending dims already equal the term dims (a request on a live socket is not lost), and only
// re-requests, via `_requestStateSyncAuthoritativeRecovery(s, id, 'terminal-grid-changed', {cols,
// rows})`, when a resize landed while recovery was pending (the terminal-grid-changed
// branch survives unchanged).
test('deferred recovery holds bootstrap and socket fences; re-requests only on a grid change', () => {
  const calls = [];
  const pending = { requestToken: 'authoritative-v2:7:1:test', socketGeneration: 7, processGeneration: 3, cols: 80, rows: 24 };
  const context = { document: { visibilityState: 'visible' }, state: { activeTab: 'sid', _socketGeneration: 7 }, isSessionVisibleInSplit: () => false,
    _markStateSyncAuthoritativeRecoveryDebt: () => {},
    _requestStateSyncAuthoritativeRecovery: (s, id, reason, dims) => { calls.push({ id, reason, dims }); return true; } };
  // eslint-disable-next-line no-new-func
  const resume = new Function('context', `with (context) { return (${runtime16FunctionSource('_resumeStateSyncAuthoritativeRecovery')}); }`)(context);
  const session = { _stateSyncAuthoritativeRecovery: pending, _terminalProcessGeneration: 3, term: { cols: 80, rows: 24 } };
  assert.equal(resume({ ...session, _terminalBootstrapPending: true }, 'sid'), false);
  assert.equal(resume({}, 'sid'), false);
  assert.equal(resume({ ...session, _stateSyncAuthoritativeRecovery: { ...pending, socketGeneration: 8 } }, 'sid'), false);
  assert.deepEqual(calls, []);

  // Dims already match (pending.cols/rows === term.cols/rows) -- no grid change, no call at all.
  assert.equal(resume(session, 'sid'), false);
  assert.deepEqual(calls, [], 'no _requestStateSyncAuthoritativeRecovery call when dims already match');

  // A resize landed while recovery was pending -- re-requests with the CURRENT term dims.
  const resized = { ...session, term: { cols: 100, rows: 40 } };
  assert.equal(resume(resized, 'sid'), true);
  assert.deepEqual(calls, [{ id: 'sid', reason: 'terminal-grid-changed', dims: { cols: 100, rows: 40 } }]);
});

test('warm selection ignores recovery bookkeeping once a retained projection is paintable', () => {
  const base = () => ({ term: {}, meta: {} });
  assert.equal(warmEligibility(base()), true, 'a retained live terminal stays eligible');
  for (const patch of [
    { needsAttach: true },
    { _snapshotPending: 1 },
    { _snapshotInterimPendingAt: 1 },
    { _snapshotRestoreInProgress: true },
    { _restorePlaceholderActive: true },
    { _restoreStarting: true },
    { _restoreResuming: true },
    { _restoreDeferredStarting: true },
    { _restoreDeferred: true },
    { meta: { restoreDeferred: true } },
    { _resumeStillLoading: true },
    { _stateSyncAuthoritativeRecovery: {} },
    { _secondarySnapshotRecovery: {} },
    { _needsAuthoritativeSnapshot: true },
    { _needsDeltaCatchup: true },
    { _switchKeyframePending: true },
  ]) {
    assert.equal(warmEligibility({ ...base(), ...patch }), true,
      `presentation selection must ignore ${Object.keys(patch)[0]}`);
  }
});

test('a special panel may synchronously select a registered warm terminal', () => {
  assert.equal(warmEligibility({ term: {}, meta: {} }, 'setup'), true,
    'warm target eligibility is target-owned; the prior panel has no terminal surface to require');
  const select = functionSource('_selectWarmSession');
  for (const forbidden of ['_requestTerminalBootstrap', '_fitTerminal', '_repaintTerminalViewport', 'term.write']) {
    assert.equal(select.includes(forbidden), false, `panel-to-warm selection performs no ${forbidden}`);
  }
});

// Geometry access is re-arbitrated on selection. Read-only
// access is latched per socket generation and nothing else re-arbitrates it on a tab switch
// (onViewerRole returns early when the role hasn't changed) -- a session switched TO while
// read-only stayed read-only forever. _afterWarmSessionSelectionPaint now sends one
// 'selection'-intent geometry claim exactly when the session is both read-only AND not a
// secondary viewer (a real secondary must stay read-only).
function runAfterWarmSessionSelectionPaint(session, geometrySnapshot) {
  const claims = [];
  const context = {
    requestAnimationFrame: (fn) => fn(),
    ...frameSlotSync(),
    window: { StateSyncClient: { coldSeedSatisfied } },
    state: { sessions: new Map([['sess-1', session]]), activeTab: 'sess-1' },
    _stampWarmSessionPresentation() {},
    _presentationStore: { setActiveSession() {} },
    _subscribeVisibleSessions() {},
    savePref() {},
    _terminalBootstrapRequired: () => false,
    _shouldDeferTerminalRestoreForConversation: () => false,
    _releaseTerminalBootstrapReservation: () => false,
    _requestTerminalBootstrap() {},
    _sessionGeometrySnapshot: () => geometrySnapshot,
    _sendTerminalGeometryClaimV2: (s, id, intent) => { claims.push({ id, intent }); },
  };
  // eslint-disable-next-line no-new-func
  const afterPaint = new Function('context', `with (context) { return (${functionSource('_afterWarmSessionSelectionPaint')}); }`)(context);
  const callback = () => {};
  callback.context = { id: 'sess-1' };
  afterPaint(callback);
  return claims;
}

test('a read-only, non-secondary viewer re-claims geometry with intent selection on paint', () => {
  const claims = runAfterWarmSessionSelectionPaint(
    { _exited: false, _viewerRole: 'primary' },
    { access: 'read-only' },
  );
  assert.equal(claims.length, 1);
  assert.equal(claims[0].id, 'sess-1');
  assert.equal(claims[0].intent, 'selection');
});

test('an owner-access viewer sends no re-claim', () => {
  const claims = runAfterWarmSessionSelectionPaint(
    { _exited: false, _viewerRole: 'primary' },
    { access: 'owner' },
  );
  assert.equal(claims.length, 0);
});

test('a genuine secondary viewer stays read-only -- no re-claim even while read-only', () => {
  const claims = runAfterWarmSessionSelectionPaint(
    { _exited: false, _viewerRole: 'secondary' },
    { access: 'read-only' },
  );
  assert.equal(claims.length, 0);
});

// The
// revoke handler (runtime-01.js) defers a re-claim to "the next visibility/switch-in consumer"
// by arming `s._geometryReclaimOnVisible` -- an in-page warm switch never fires
// document.visibilitychange, so _afterWarmSessionSelectionPaint must be that consumer.
function runAfterWarmSessionSelectionPaintWithReclaim(session, geometrySnapshot, reclaimResult = true) {
  const claims = [];
  const reclaims = [];
  const sent = [];
  const context = {
    requestAnimationFrame: (fn) => fn(),
    ...frameSlotSync(),
    window: { StateSyncClient: { coldSeedSatisfied } },
    state: { sessions: new Map([['sess-1', session]]), activeTab: 'sess-1' },
    _stampWarmSessionPresentation() {},
    _presentationStore: { setActiveSession() {} },
    _subscribeVisibleSessions() {},
    savePref() {},
    _terminalBootstrapRequired: () => false,
    _shouldDeferTerminalRestoreForConversation: () => false,
    _releaseTerminalBootstrapReservation: () => false,
    _requestTerminalBootstrap() {},
    _sessionGeometrySnapshot: () => geometrySnapshot,
    _sendTerminalGeometryClaimV2: (s, id, intent) => { claims.push({ id, intent }); },
    _reclaimGeometryAfterRevoke: (s, id, reason) => { reclaims.push({ id, reason }); return reclaimResult; },
    send: (msg) => sent.push(msg),
  };
  // eslint-disable-next-line no-new-func
  const afterPaint = new Function('context', `with (context) { return (${functionSource('_afterWarmSessionSelectionPaint')}); }`)(context);
  const callback = () => {};
  callback.context = { id: 'sess-1' };
  afterPaint(callback);
  return { claims, reclaims, sent };
}

test('case A: a switch-in handoff retains debt until its ACK, sends one client-diag, and sends no selection claim', () => {
  const session = { _exited: false, _viewerRole: 'primary', _geometryReclaimOnVisible: true };
  const { claims, reclaims, sent } = runAfterWarmSessionSelectionPaintWithReclaim(session, { access: 'owner' });
  assert.equal(reclaims.length, 1, 'exactly one reclaim');
  assert.equal(reclaims[0].id, 'sess-1');
  assert.equal(reclaims[0].reason, 'switch-in');
  assert.equal(session._geometryReclaimOnVisible, true, 'the deferred debt waits for the accepted ACK');
  assert.ok(Number(session._geometryReclaimOnVisibleSince || 0) >= 0);
  assert.equal(sent.length, 1, 'exactly one client-diag beacon');
  assert.equal(sent[0].type, 'client-diag');
  assert.equal(sent[0].event, 'geometry-reclaim-switch-in');
  assert.equal(claims.length, 0, 'owner access means no selection claim is sent');
});

test('case A2: deferred-reclaim armed AND read-only (the deferred shape) -- the reclaim is the only claim; the selection path does not send a second one', () => {
  const session = { _exited: false, _viewerRole: 'primary', _geometryReclaimOnVisible: true };
  const { claims, reclaims, sent } = runAfterWarmSessionSelectionPaintWithReclaim(session, { access: 'read-only' });
  assert.equal(reclaims.length, 1, 'exactly one reclaim');
  assert.equal(sent.length, 1, 'exactly one client-diag beacon');
  assert.equal(claims.length, 0, 'the reclaim path already claims via the fit measurement; the selection path must not double it');
});

test('case A3: failed or rate-limited switch-in reclaim retains debt instead of pretending a claim was sent', () => {
  const session = {
    _exited: false,
    _viewerRole: 'primary',
    _geometryReclaimOnVisible: true,
    _geometryReclaimOnVisibleSince: 1000,
  };
  const { claims, reclaims, sent } = runAfterWarmSessionSelectionPaintWithReclaim(
    session,
    { access: 'read-only' },
    false,
  );
  assert.equal(reclaims.length, 1, 'selection makes one best-effort reclaim attempt');
  assert.equal(session._geometryReclaimOnVisible, true, 'failed reclaim leaves recovery debt for the next visible selection');
  assert.equal(session._geometryReclaimOnVisibleSince, 1000, 'failed reclaim does not erase its original recovery debt');
  assert.equal(claims.length, 0, 'do not emit a duplicate selection claim without a valid current measurement');
  assert.equal(sent.length, 0, 'do not report switch-in reclaim completion when no proof/claim was created');
});

test('case B: no deferred flag, read-only, primary viewer -- one selection claim, no reclaim', () => {
  const session = { _exited: false, _viewerRole: 'primary', _geometryReclaimOnVisible: false };
  const { claims, reclaims, sent } = runAfterWarmSessionSelectionPaintWithReclaim(session, { access: 'read-only' });
  assert.equal(reclaims.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].id, 'sess-1');
  assert.equal(claims[0].intent, 'selection');
});

test('case C: a genuine secondary viewer sends no claim even when read-only', () => {
  const session = { _exited: false, _viewerRole: 'secondary', _geometryReclaimOnVisible: false };
  const { claims, reclaims, sent } = runAfterWarmSessionSelectionPaintWithReclaim(session, { access: 'read-only' });
  assert.equal(reclaims.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(claims.length, 0);
});

test('session-list reconciliation materializes every live PTY and inventories all warm surfaces', () => {
  const ensure = functionSource('_ensureTerminalSessionClientShape');
  assert.match(ensure, /createTerminal\(id, \{ active: false[ ,}]/,
    'live list entries must have retained xterm/DOM identity before selection');
  assert.match(ensure, /liveStatus !== 'stopped' && liveStatus !== 'exited'/);
  const ready = functionSource('onServerReady');
  assert.match(ready, /_sendSessionTransportInventory\(state\.ws\)/,
    'the authoritative list must republish one all-session inventory after surfaces exist');
  const inventoryStart = source.indexOf('async function onSessionsList');
  const inventoryEnd = source.indexOf('\nfunction liveStatusResult', inventoryStart);
  assert.ok(inventoryStart >= 0 && inventoryEnd > inventoryStart,
    'onSessionsList source region must be discoverable');
  const inventory = source.slice(inventoryStart, inventoryEnd);
  assert.match(inventory,
    /serverRestoreDeferred[\s\S]*serverProjectionCurrent[\s\S]*existing\._restoreDeferred = true;[\s\S]*existing\.needsAttach = true;/,
    'deferred inventory must re-arm cold attach even when retained pre-restart pixels exist');
  assert.match(inventory,
    /deferredInventoryFromReplacement[\s\S]*_stateSyncSequenceSocketGeneration[\s\S]*existing\._exited = false;/,
    'stale exit state may clear only across a restoring or replacement-socket inventory');
  assert.doesNotMatch(source, /hidden-snapshot-prewarm|_queueHiddenSessionSnapshotPrewarm/,
    'hidden live sessions stay warm through inventory, never snapshot prewarm');
});

test('warm selection sweeps stale active panes and re-syncs the tab-strip toolbar (Memda pane left active by the cold path)', () => {
  const sweepCalls = [];
  const toolbarCalls = [];
  const state = {
    sessions: new Map([['perm', { term: {}, meta: { type: 'pty' } }]]),
    tabOrder: ['perm'],
    activeTab: 'memda-1',
  };
  const context = {
    state,
    window: { CtmSessionSurfaceRuntime: {} },
    _getSessionSurfaceRuntime: () => ({ select: () => ({ selected: true }) }),
    _sessionGeometryRuntimeFor: () => null,
    _showWarmSessionShell() {},
    _renderActiveSessionAttachmentTray() {},
    _projectWarmSessionChromeFromCache() {},
    document: { querySelectorAll: () => [] },
    history: { replaceState() {} },
    _syncSessionViewModeOnActivation() {},
    _writeSessionHash() {},
    location: { pathname: '/', search: '' },
    _clearStaleActiveSessionSurfaces(reason) { sweepCalls.push([reason, state.activeTab]); },
    _syncTabbarSessionControls() { toolbarCalls.push(true); }, _projectTabStripSelection() {},
    _warmSessionSwitchEligible: () => true,
    _settleSwitchPaintEpisode() {},
    _stampActivationClick() {},
    _projectSessionListSelection() {},
    _declareView: () => true,
    // _selectWarmSession now calls _reserveColdSurfaceBootstrap
    // (via _canReuseHotTerminalOnActivation) and reads _lastDeclaredView before declaring.
    _reserveColdSurfaceBootstrap: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _markClientActivationStatusPreservation: () => {},
    _lastDeclaredView: { ids: new Set() },
  };
  // eslint-disable-next-line no-new-func
  const selectWarmSession = new Function('context', `with (context) { return (${functionSource('_selectWarmSession')}); }`)(context);

  const result = selectWarmSession('perm');

  assert.equal(result, true, 'warm selection of a registered terminal must still succeed');
  assert.equal(sweepCalls.length, 1, 'the warm path must sweep stale active surfaces exactly once');
  assert.match(sweepCalls[0][0], /^warm-select:/, 'the sweep reason must identify the warm path');
  assert.equal(sweepCalls[0][1], 'perm', 'the sweep must run after state.activeTab is updated to the new id');
  assert.equal(toolbarCalls.length, 1, 'the warm path must re-sync the tab-strip toolbar exactly once');
});

// The warm switch path never projected the sidebar
// selection, so #session-list .session-item.active lagged the actual active session.
// The projection helper is called synchronously, with the new id, after state.activeTab
// has already been updated.
test('warm selection projects the sidebar via _projectSessionListSelection with the new id', () => {
  const calls = [];
  const state = {
    sessions: new Map([['perm', { term: {}, meta: { type: 'pty' } }]]),
    tabOrder: ['perm'],
    activeTab: 'memda-1',
  };
  const context = {
    state,
    window: { CtmSessionSurfaceRuntime: {} },
    _getSessionSurfaceRuntime: () => ({ select: () => ({ selected: true }) }),
    _sessionGeometryRuntimeFor: () => null,
    _showWarmSessionShell() {},
    _renderActiveSessionAttachmentTray() {},
    _projectWarmSessionChromeFromCache() {},
    document: { querySelectorAll: () => [] },
    history: { replaceState() {} },
    _syncSessionViewModeOnActivation() {},
    _writeSessionHash() {},
    location: { pathname: '/', search: '' },
    _clearStaleActiveSessionSurfaces() {},
    _syncTabbarSessionControls() {}, _projectTabStripSelection() {},
    _warmSessionSwitchEligible: () => true,
    _settleSwitchPaintEpisode() {},
    _stampActivationClick() {},
    _projectSessionListSelection(id) { calls.push([id, state.activeTab]); },
    _declareView: () => true,
    // _selectWarmSession now calls _reserveColdSurfaceBootstrap
    // (via _canReuseHotTerminalOnActivation) and reads _lastDeclaredView before declaring.
    _reserveColdSurfaceBootstrap: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _markClientActivationStatusPreservation: () => {},
    _lastDeclaredView: { ids: new Set() },
  };
  // eslint-disable-next-line no-new-func
  const selectWarmSession = new Function('context', `with (context) { return (${functionSource('_selectWarmSession')}); }`)(context);

  selectWarmSession('perm');

  assert.equal(calls.length, 1, 'the projection helper must be called exactly once');
  assert.equal(calls[0][0], 'perm', 'the projection helper must receive the new active id');
  assert.equal(calls[0][1], 'perm', 'state.activeTab must already be the new id when the helper is called');
});

function makeSelectionRow(id, active) {
  const row = { dataset: { sessionId: id }, _active: !!active };
  row.classList = {
    toggle(cls, on) {
      if (cls !== 'active') return;
      row._active = !!on;
    },
    contains(cls) { return cls === 'active' && row._active; },
  };
  return row;
}

function buildSelectWarmSessionWithProjection(context) {
  // eslint-disable-next-line no-new-func
  return new Function('context', `with (context) {
    ${functionSource('_projectSessionListSelection')}
    ${functionSource('_selectWarmSession')}
    return _selectWarmSession;
  }`)(context);
}

// RED before Change 2 (the helper is never called, so the stale 'prev' rows stay
// .active and 'perm' never gains it). GREEN after Change 2.
test('warm selection toggles .active on the sidebar rows for the new session', () => {
  const renders = [];
  const rows = [
    makeSelectionRow('prev', true),
    makeSelectionRow('prev', true),
    makeSelectionRow('perm', false),
    makeSelectionRow('perm', false),
  ];
  const state = {
    sessions: new Map([['perm', { term: {}, meta: { type: 'pty' } }]]),
    tabOrder: ['perm'],
    activeTab: 'prev',
  };
  const context = {
    state,
    window: { CtmSessionSurfaceRuntime: {} },
    _getSessionSurfaceRuntime: () => ({ select: () => ({ selected: true }) }),
    _sessionGeometryRuntimeFor: () => null,
    _showWarmSessionShell() {},
    _renderActiveSessionAttachmentTray() {},
    _projectWarmSessionChromeFromCache() {},
    document: {
      getElementById: (id) => (id === 'session-list' ? { querySelectorAll: () => rows } : null),
      querySelectorAll: () => [],
    },
    history: { replaceState() {} },
    _syncSessionViewModeOnActivation() {},
    _writeSessionHash() {},
    location: { pathname: '/', search: '' },
    _clearStaleActiveSessionSurfaces() {},
    _syncTabbarSessionControls() {}, _projectTabStripSelection() {},
    _warmSessionSwitchEligible: () => true,
    _settleSwitchPaintEpisode() {},
    _stampActivationClick() {},
    _declareView: () => true,
    // _selectWarmSession now calls _reserveColdSurfaceBootstrap
    // (via _canReuseHotTerminalOnActivation) and reads _lastDeclaredView before declaring.
    _reserveColdSurfaceBootstrap: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _markClientActivationStatusPreservation: () => {},
    _lastDeclaredView: { ids: new Set() },
    renderSessionList(force) { renders.push(force); },
  };
  const selectWarmSession = buildSelectWarmSessionWithProjection(context);

  selectWarmSession('perm');

  assert.equal(rows[0].classList.contains('active'), false, 'stale prev group row must lose .active');
  assert.equal(rows[1].classList.contains('active'), false, 'stale prev item row must lose .active');
  assert.equal(rows[2].classList.contains('active'), true, 'new perm group row must gain .active');
  assert.equal(rows[3].classList.contains('active'), true, 'new perm item row must gain .active');
  assert.deepEqual(renders, [undefined], 'exactly one non-forced renderSessionList call');
});

// Pin the row template so a future refactor of renderSessionList cannot silently drop
// the data-session-id / active-class markers the projection helper depends on.
test('the sidebar row template carries data-session-id and the active class on both rows', () => {
  // Active-sessions tree: renderSessionList hands every row to _activeSessionRowHtml through
  // flattenActiveSessionTree, so the template is pinned where it now lives.
  const render = functionSource('renderSessionList');
  assert.ok(render.includes('rowHtml: rowHtml') && render.includes('_activeSessionRowHtml('),
    'renderSessionList must build its rows with _activeSessionRowHtml');
  const row = functionSource('_activeSessionRowHtml');
  assert.ok(
    row.includes('class="session-group${isActive ? \' active\' : \'\'}" data-session-id="${id}"'),
    'the session-group row must carry the isActive class toggle and data-session-id',
  );
  assert.ok(
    row.includes('class="session-item ${isActive ? \'active\' : \'\'} ')
      && /" data-session-id="\$\{id\}"[^>]*data-agent="\$\{agentType\}"/.test(row),
    'the session-item row must carry the isActive class toggle and data-session-id',
  );
});

// meta-test -- 200 alternating warm selections must keep the projected selection exact
// and the render cadence at exactly one non-forced call per selection, with no drift or
// leaked state across iterations.
test('200 alternating warm selections keep sidebar selection and render cadence exact', () => {
  const renders = [];
  const rows = [
    makeSelectionRow('prev', true),
    makeSelectionRow('prev', true),
    makeSelectionRow('perm', false),
    makeSelectionRow('perm', false),
  ];
  const state = {
    sessions: new Map([
      ['prev', { term: {}, meta: { type: 'pty' } }],
      ['perm', { term: {}, meta: { type: 'pty' } }],
    ]),
    tabOrder: ['prev', 'perm'],
    activeTab: 'prev',
  };
  const context = {
    state,
    window: { CtmSessionSurfaceRuntime: {} },
    _getSessionSurfaceRuntime: () => ({ select: () => ({ selected: true }) }),
    _sessionGeometryRuntimeFor: () => null,
    _showWarmSessionShell() {},
    _renderActiveSessionAttachmentTray() {},
    _projectWarmSessionChromeFromCache() {},
    document: {
      getElementById: (id) => (id === 'session-list'
        ? { querySelectorAll: () => rows, querySelector: () => true }
        : null),
      querySelectorAll: () => [],
    },
    history: { replaceState() {} },
    _syncSessionViewModeOnActivation() {},
    _writeSessionHash() {},
    location: { pathname: '/', search: '' },
    _clearStaleActiveSessionSurfaces() {},
    _syncTabbarSessionControls() {}, _projectTabStripSelection() {},
    _warmSessionSwitchEligible: () => true,
    _settleSwitchPaintEpisode() {},
    _stampActivationClick() {},
    _declareView: () => true,
    // _selectWarmSession now calls _reserveColdSurfaceBootstrap
    // (via _canReuseHotTerminalOnActivation) and reads _lastDeclaredView before declaring.
    _reserveColdSurfaceBootstrap: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _markClientActivationStatusPreservation: () => {},
    _lastDeclaredView: { ids: new Set() },
    renderSessionList(force) { renders.push(force); },
  };
  const selectWarmSession = buildSelectWarmSessionWithProjection(context);

  for (let i = 0; i < 200; i += 1) {
    const target = i % 2 === 0 ? 'perm' : 'prev';
    selectWarmSession(target);
    const activeIds = rows.filter((row) => row.classList.contains('active')).map((row) => row.dataset.sessionId);
    assert.equal(activeIds.length, 2, `iteration ${i} must leave exactly two rows active`);
    assert.ok(activeIds.every((id) => id === target), `iteration ${i} must leave only ${target} rows active`);
  }
  assert.equal(renders.length, 200, 'every selection triggers exactly one renderSessionList call');
  assert.ok(renders.every((force) => force === undefined), 'every renderSessionList call is non-forced');
});


test('a correlated recovery response retargets a changed terminal grid before rejecting old request dimensions', () => {
  const runtime = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-06.js'), 'utf8');
  const functions = ['_markStateSyncAuthoritativeRecoveryDebt', '_requestStateSyncAuthoritativeRecovery', '_clearStateSyncAuthoritativeRecovery', '_completeStateSyncAuthoritativeRecovery']
    .map(name => extractFunctionSource(runtime, name, { kind: 'function' }).text).join('\n');
  const requests = [];
  let settled = 0;
  const context = {
    state: { _socketGeneration: 9 },
    Date: { now: () => 1000 },
    _stateSyncRecoveryMinimumFrameSeq: () => 5,
    _sendTerminalResizeIfChanged: () => true,
    _clearStateSyncKeyframeRequest: () => {},
    _requestStateSyncKeyframe: (id, request) => { requests.push({ id, ...request }); return true; },
    _clearAuthoritativeSnapshotRecovery: () => {},
    _terminalRenderCheckFullyRendered: () => { settled += 1; },
  };
  const complete = new Function('context', `with (context) { ${functions}; return _completeStateSyncAuthoritativeRecovery; }`)(context);
  const session = {
    _id: 'target', term: { cols: 148, rows: 44 }, writer: { _queueTruncated: true },
    _stateSyncSequenceSocketGeneration: 9, _terminalProcessGeneration: 1,
    _stateSyncAuthoritativeRecoveryDebtGeneration: 1,
    _stateSyncAuthoritativeRecovery: { requestToken: 'old', socketGeneration: 9, processGeneration: 1,
      cols: 148, rows: 42, debtGeneration: 1, minimumFrameSeq: 4, waitingForVisibility: true },
    _serverDroppedOutput: true, _needsAuthoritativeSnapshot: true,
  };
  const response = { id: 'target', baseSeq: 0, seq: 5, requestToken: 'old', socketGeneration: 9, processGeneration: 1, cols: 148, rows: 44 };
  for (const rejected of [{ requestToken: 'unrelated' }, { socketGeneration: 8 }, { processGeneration: 2 }]) {
    assert.equal(complete(session, { ...response, ...rejected }), false);
    assert.equal(requests.length, 0, 'unrelated authority cannot trigger a retarget');
  }
  assert.equal(complete(session, response), false, 'the old request cannot settle a new grid');
  assert.equal(requests.length, 1, 'matching authority must request the current grid instead of stranding debt');
  assert.deepEqual([session._stateSyncAuthoritativeRecovery.cols, session._stateSyncAuthoritativeRecovery.rows], [148, 44]);
  assert.notEqual(requests[0].requestToken, 'old');
  assert.equal(session._serverDroppedOutput, true);
  assert.equal(settled, 0);
  assert.equal(complete(session, { ...response, seq: 6, requestToken: requests[0].requestToken }), true);
  assert.equal(session._stateSyncAuthoritativeRecovery, null);
  assert.equal(session._serverDroppedOutput, false);
  assert.equal(session._needsAuthoritativeSnapshot, false);
  assert.equal(session.writer._queueTruncated, false);
  assert.equal(settled, 1);
});

// An IDEMPOTENT warm select (the surface was already the runtime's
// selection -- back from a panel such as Insights, or a re-click) schedules no afterPaint from
// the runtime, yet _selectWarmSession may take the reservation; without running the same
// promote-or-release decision every frame is refused gate-base until another activation.
// Drives the REAL _selectWarmSession + _afterWarmSessionSelectionPaint + reservation helpers over
// the REAL surface runtime and bootstrap client; everything else is an inert stub.
function loadWarmSelectWorld({ bootstrapRequired }) {
  const { createSessionSurfaceRuntime } = require('../public/js/session-surface-runtime');
  const { createTerminalBootstrapClient } = require('../public/js/terminal-bootstrap-client');
  const constSource = (name) => {
    const start = source.indexOf(`const ${name} = `);
    assert.ok(start >= 0, `${name} missing`);
    return source.slice(start, source.indexOf(';', start) + 1);
  };
  const declared = ['_selectWarmSession', '_afterWarmSessionSelectionPaint', '_reserveColdSurfaceBootstrap',
    '_reserveTerminalBootstrap', '_releaseTerminalBootstrapReservation', '_noteBootstrapReservationRefusal'];
  const bootstrapClient = createTerminalBootstrapClient();
  const session = { _id: 'A', term: {}, meta: { type: 'shell' }, _exited: false };
  const requests = [];
  const world = {
    state: { activeTab: 'A', splitRoot: null, sessions: new Map([['A', session]]), tabOrder: ['A'], _socketGeneration: 3 },
    _lastDeclaredView: { ids: new Set(['A']), activeId: 'A' },
    window: { CtmSessionSurfaceRuntime: {}, _terminalBootstrapClient: bootstrapClient, StateSyncClient: { coldSeedSatisfied } },
    document: { querySelectorAll: () => [] },
    requestAnimationFrame: (fn) => fn(),
    ...frameSlotSync(),
    _canReuseHotTerminalOnActivation: () => false,
    _terminalBootstrapRequired: () => bootstrapRequired,
    _shouldDeferTerminalRestoreForConversation: () => false,
    _requestTerminalBootstrap: (s, id) => { requests.push(id); bootstrapClient.request(id, 0, 0); s._terminalBootstrapPending = true; return true; },
    _requestStateSyncKeyframe: (id, opts) => requests.push(`keyframe:${opts.reason}`),
    _declareView: () => true,
    _warmSessionSwitchEligible: () => true,
  };
  let runtime = null;
  world._getSessionSurfaceRuntime = () => runtime;
  // An inert stand-in for every other global: callable (returns undefined) and property-safe.
  const noop = new Proxy(function inert() {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => '' : noop), apply: () => undefined });
  const proxy = new Proxy(world, {
    has: (target, key) => typeof key === 'string' && !declared.includes(key) && key !== '_bootstrapReservationRefusals',
    get: (target, key) => {
      if (key === Symbol.unscopables) return undefined; // `with` must not treat any name as unscopable
      return key in target ? target[key] : (key in globalThis ? globalThis[key] : noop);
    },
  });
  // eslint-disable-next-line no-new-func
  const api = new Function('ctx', `with (ctx) { ${constSource('_bootstrapReservationRefusals')}\n${declared.map(functionSource).join('\n')}\nreturn { ${declared.join(', ')} }; }`)(proxy);
  runtime = createSessionSurfaceRuntime({ afterPaint: api._afterWarmSessionSelectionPaint });
  runtime.register({ id: 'A', live: true });
  return { api, runtime, world, bootstrapClient, requests };
}

for (const bootstrapRequired of [false, true]) {
  test(`an idempotent warm select (back from a panel) runs the reservation decision (bootstrapRequired=${bootstrapRequired})`, () => {
    const { api, world, bootstrapClient, requests } = loadWarmSelectWorld({ bootstrapRequired });
    assert.equal(api._selectWarmSession('A'), true, 'first select');
    // A panel (Insights) became active: the runtime's selection stays on A, the view no longer holds A.
    world.state.activeTab = 'insights';
    world._lastDeclaredView = { ids: new Set(), activeId: '' };
    bootstrapClient.cancel('A');
    world.state.sessions.get('A')._terminalBootstrapPending = false;
    requests.length = 0;
    assert.equal(api._selectWarmSession('A'), true, 'second select is idempotent in the runtime');
    const phase = bootstrapClient.snapshot('A');
    if (bootstrapRequired) {
      assert.deepEqual(requests, ['A'], 'the decision promoted the reservation with a bootstrap request');
      assert.equal(phase.phase, 'await-result');
    } else {
      assert.equal(phase, null, 'the decision released the reservation -- no gate-base refusal persists');
    }
    assert.equal(bootstrapClient.validateDelta('A', {}) === 'gate-base' && !bootstrapRequired, false);
  });
}

test('status-only output suppression is armed before the warm view declaration (same as the cold path)', () => {
  const select = functionSource('_selectWarmSession');
  const mark = select.indexOf('_markClientUiRefreshOutputSuppression(s)');
  assert.ok(mark > 0 && mark < select.indexOf("_declareView('activate')"));
  const cold = functionSource('_commitSurfaceVisibility');
  assert.ok(cold.indexOf('_markClientUiRefreshOutputSuppression(') < cold.indexOf("_declareView('activate')"));
});

// This replaces the earlier "activation status preservation" behaviour:
// a tab switch no longer preserves a client-side Running status. The preservation mark, its 15 s
// hold and _isStaleServerNonRunningStatusForCodex are deleted; the status is the server's verdict
// row, which a tab switch cannot change (viewer evidence never opens or extends a turn).
test('warm selection no longer marks activation status preservation (hold deleted)', () => {
  const select = functionSource('_selectWarmSession');
  assert.doesNotMatch(select, /_markClientActivationStatusPreservation/);
  assert.ok(select.indexOf('_markClientUiRefreshOutputSuppression(s)') > 0, 'the paint-side suppression stays');
});

test('cold surface resume no longer marks activation status preservation either', () => {
  const resume = functionSource('_prepareSurfaceResume');
  assert.doesNotMatch(resume, /_markClientActivationStatusPreservation/);
});

// The COLD-path half of "park the outgoing tab's reader" -- the WARM
// path parks inline in _selectWarmSession (tested above, indirectly, via its own park call
// against window.TerminalHistoryViewport); _cleanupOutgoingTabForSurfaceResume is the other
// half, called from _activateTabWithSurfaceResumePolicy for a session that is NOT warm-
// eligible. An earlier revision regressed this exact path: the reader was neither
// parked nor exited at all (worse than the earlier behaviour, where a plain exit() ran here).
test('_cleanupOutgoingTabForSurfaceResume (cold path) parks the outgoing tab reader, before its own teardown', () => {
  const calls = [];
  const context = {
    state: {
      sessions: new Map([['prev-sess', { term: {}, meta: {} }]]),
      splitRoot: null,
      lastActiveWorkSessionId: null,
    },
    window: { TerminalHistoryViewport: { park: (id, reason) => calls.push(['park', id, reason]) } },
    isSessionVisibleInSplit: () => false,
    _flowReset: () => calls.push('flowReset'),
    _touchTerminalHotCache: () => calls.push('touchHotCache'),
    Date,
  };
  // eslint-disable-next-line no-new-func
  const cleanup = new Function('context', `with (context) { return (${functionSource('_cleanupOutgoingTabForSurfaceResume')}); }`)(context);

  cleanup('next-sess', 'prev-sess');

  assert.deepEqual(calls[0], ['park', 'prev-sess', 'activateTab'], 'park() must run, and run FIRST -- before the rest of this function\'s own teardown');
  assert.ok(calls.includes('flowReset'), 'the rest of the cold-path teardown must still run');
});

test('_cleanupOutgoingTabForSurfaceResume never parks when there is no real switch (same id, or no previous tab)', () => {
  const calls = [];
  const context = {
    state: { sessions: new Map(), splitRoot: null, lastActiveWorkSessionId: null },
    window: { TerminalHistoryViewport: { park: (id, reason) => calls.push(['park', id, reason]) } },
    isSessionVisibleInSplit: () => false,
    _flowReset: () => {},
    _touchTerminalHotCache: () => {},
    Date,
  };
  // eslint-disable-next-line no-new-func
  const cleanup = new Function('context', `with (context) { return (${functionSource('_cleanupOutgoingTabForSurfaceResume')}); }`)(context);

  cleanup('same-sess', 'same-sess');
  cleanup('next-sess', null);

  assert.deepEqual(calls, []);
});

// A warm tab switch is the same user action as a cold one, so it must stamp the activation click
// (t0 for ctm_resume_time_to_input in _observeResumeInputEdges). Only the cold path used to stamp
// it, so a live session in deferred restore emitted no time-to-input beacon.
test('warm selection stamps the activation click on a real switch only, with the 256-entry cap', () => {
  const stamps = new Map();
  const state = {
    sessions: new Map([['perm', { term: {}, meta: { type: 'pty' } }]]),
    tabOrder: ['perm'],
    activeTab: 'prev',
  };
  const context = {
    state,
    _activationClickTimestamps: stamps,
    _now: () => 4242,
    window: { CtmSessionSurfaceRuntime: {} },
    _getSessionSurfaceRuntime: () => ({ select: () => ({ selected: true }) }),
    _sessionGeometryRuntimeFor: () => null,
    _showWarmSessionShell() {},
    _renderActiveSessionAttachmentTray() {},
    _projectWarmSessionChromeFromCache() {},
    document: { querySelectorAll: () => [] },
    history: { replaceState() {} },
    _syncSessionViewModeOnActivation() {},
    _writeSessionHash() {},
    location: { pathname: '/', search: '' },
    _clearStaleActiveSessionSurfaces() {},
    _syncTabbarSessionControls() {}, _projectTabStripSelection() {},
    _warmSessionSwitchEligible: () => true,
    _settleSwitchPaintEpisode() {},
    _projectSessionListSelection() {},
    _declareView: () => true,
    _reserveColdSurfaceBootstrap: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _lastDeclaredView: { ids: new Set() },
  };
  // eslint-disable-next-line no-new-func
  const api = new Function('context', `with (context) { ${functionSource('_stampActivationClick')}\n${functionSource('_selectWarmSession')}\nreturn { _stampActivationClick, _selectWarmSession }; }`)(context);

  assert.equal(api._selectWarmSession('perm'), true);
  assert.equal(stamps.get('perm'), 4242, 'a real warm switch stamps the click');

  stamps.clear();
  assert.equal(api._selectWarmSession('perm'), true);
  assert.equal(stamps.size, 0, 'an idempotent re-select of the active tab is not a click to measure');

  for (let i = 0; i < 300; i += 1) api._stampActivationClick(`s${i}`);
  assert.equal(stamps.size, 256, 'the stamp map stays capped at 256 entries');
  assert.equal(stamps.has('s0'), false, 'the oldest entry is evicted first');
  assert.equal(stamps.has('s299'), true);
});

// Conv/CLI is a PAGE-scoped intent carried across session switches. The warm path used to
// apply it only when it was 'conversation', so a 'terminal' intent never reached a session whose
// cached view was Conv. It must be applied in both directions, and skipped when the intent already
// matches the cache AND the pane already renders it.
//
// conv-view-sticky (owner correction): the gate is no longer the bare
// `navIntent !== getPreferredSessionView(id)` cache comparison -- that read the cache and skipped a
// pane that had drifted back to the xterm, and running the sync unconditionally is not free (the
// conversation branch subscribes the stream, the terminal branch reconciles the lifecycle). It is
// now `navIntent && _sessionViewNeedsSync(id, navIntent)`, whose first arm IS that comparison and
// whose second arm asks the DOM. The harness runs the REAL helper compiled from runtime-13.js, not
// a stub, so these cases pin both arms; a DOM whose conversation pane is already shown keeps the
// "skip" case skipping.
function warmSelectSyncCalls(intent, preferred, { paneShowsConversation = true } = {}) {
  const synced = [];
  const state = {
    sessions: new Map([['perm', { term: {}, meta: { type: 'pty' } }]]),
    tabOrder: ['perm'],
    activeTab: 'prev',
  };
  const pane = (display) => ({ display });
  const context = {
    state,
    window: { CtmSessionSurfaceRuntime: {} },
    _getSessionSurfaceRuntime: () => ({ select: () => ({ selected: true }) }),
    _sessionGeometryRuntimeFor: () => null,
    _showWarmSessionShell() {},
    _renderActiveSessionAttachmentTray() {},
    _projectWarmSessionChromeFromCache() {},
    CSS: { escape: (value) => value },
    getComputedStyle: (el) => el,
    document: {
      querySelectorAll: () => [{
        querySelector: (sel) => (sel === '.conversation-view'
          ? pane(paneShowsConversation ? 'block' : 'none')
          : pane(paneShowsConversation ? 'none' : 'block')),
      }],
    },
    history: { replaceState() {} },
    getSessionNavigationView: () => intent,
    getPreferredSessionView: () => preferred,
    _syncSessionViewModeOnActivation(id) { synced.push(id); },
    _writeSessionHash() {},
    location: { pathname: '/', search: '' },
    _clearStaleActiveSessionSurfaces() {},
    _syncTabbarSessionControls() {}, _projectTabStripSelection() {},
    _warmSessionSwitchEligible: () => true,
    _settleSwitchPaintEpisode() {},
    _stampActivationClick() {},
    _projectSessionListSelection() {},
    _declareView: () => true,
    _reserveColdSurfaceBootstrap: () => {},
    _markClientUiRefreshOutputSuppression() {},
    _markClientActivationStatusPreservation() {},
    _lastDeclaredView: { ids: new Set() },
  };
  // The production gate itself (runtime-13.js), compiled against this same context so its own
  // getPreferredSessionView / document / getComputedStyle reads land in the harness DOM. The
  // test reads production text, so it executes it (the identifier below holds the NewExpression).
  // eslint-disable-next-line no-new-func
  const makeNeedsSync = new Function('context', `with (context) { return (${runtime13FunctionSource('_sessionViewNeedsSync')}); }`);
  context._sessionViewNeedsSync = makeNeedsSync(context);
  // eslint-disable-next-line no-new-func
  const selectWarmSession = new Function('context', `with (context) { return (${functionSource('_selectWarmSession')}); }`)(context);
  selectWarmSession('perm');
  return synced;
}

test('warm selection applies a terminal intent to a session whose view is conversation', () => {
  assert.deepEqual(warmSelectSyncCalls('terminal', 'conversation'), ['perm']);
});

test('warm selection applies a conversation intent to a session whose view is terminal', () => {
  assert.deepEqual(warmSelectSyncCalls('conversation', 'terminal'), ['perm']);
});

test('warm selection skips the sync when the intent matches the session view and the pane already shows it', () => {
  assert.deepEqual(warmSelectSyncCalls('terminal', 'terminal'), []);
  assert.deepEqual(warmSelectSyncCalls('conversation', 'conversation'), []);
  assert.deepEqual(warmSelectSyncCalls('', 'conversation'), []);
});

test('the cache agreeing is not enough -- a pane still showing the xterm is re-synced', () => {
  // conv-view-sticky: the cached activeView said 'conversation', so the old differs-from-preferred
  // gate skipped the sync, yet the DOM rendered the xterm. The corrected gate re-asserts.
  assert.deepEqual(
    warmSelectSyncCalls('conversation', 'conversation', { paneShowsConversation: false }),
    ['perm'],
  );
});

test('warm and cold activation share the one DOM-aware gate', () => {
  const gate = /if \(navIntent && _sessionViewNeedsSync\(id, navIntent\)\) \{\n\s+_syncSessionViewModeOnActivation\(id\);/;
  assert.match(functionSource('_selectWarmSession'), gate, 'warm selection must consult the DOM-aware gate');
  assert.match(functionSource('_commitSurfaceVisibility'), gate, 'cold surface commit must consult the same DOM-aware gate');
  assert.doesNotMatch(functionSource('_selectWarmSession'), /navIntent && navIntent !== getPreferredSessionView\(id\)/);
  assert.doesNotMatch(functionSource('_commitSurfaceVisibility'), /navIntent && navIntent !== getPreferredSessionView\(id\)/);
  assert.doesNotMatch(functionSource('_commitSurfaceVisibility'), /getSessionNavigationView\(\) === 'conversation'/);
});

// The view-ready backstop (public/js/terminal/runtime-03.js) must never die on a stale epoch tuple.
//
// Proven defect (tests/rendering/scenarios/idle-stale-frame-heal.spec.js, load ~6): a 10 s timer was
// armed at contentEpoch=1; the epoch moved to 2 while it was pending; the second arm call returned
// early (kept the stale tuple); the timer fired, saw a tuple mismatch, returned false and nothing
// re-armed -- so a visible, blocked terminal sat in `paint-settling` forever.
//
// Invariant pinned here: while a view is visible, blocked and not excluded, exactly one backstop is
// pending, armed with the current epoch tuple.
//
// setTimeout/clearTimeout are fakes driven by hand: no real timers, no sleeps.


const VIEW_READY_BACKSTOP_MS = 10000;
const VIEW_READY_FORCED_EXPIRY_MS = 10001;
const VIEW_READY_BACKSTOP_FUNCTIONS = [
  '_clearTerminalViewReadyBackstop',
  '_forceTerminalViewReadyFromBackstop',
  '_armTerminalViewReadyBackstop',
];

function loadViewReadyBackstop() {
  const clientSource = readDashboardClientSource(path.join(__dirname, '..'));
  const text = VIEW_READY_BACKSTOP_FUNCTIONS.map((name) => extractFunctionSource(clientSource, name, { kind: 'function' }).text).join('\n');
  const timers = new Map();
  let nextId = 1;
  const world = {
    view: { contentEpoch: 1, layoutEpoch: 0, rendererEpoch: 0, attachEpoch: 0, restoreEpoch: 0, phase: 'paint-settling', blockers: [] },
    visibility: 'visible',
    excluded: false,
    blockersNow: ['render-ledger', 'needsAuthoritativeSnapshot'],
    timers,
    clearCalls: [],
    phases: [],
    beacons: [],
    pendingBackstops() { return [...timers.entries()].filter(([, t]) => t.ms !== VIEW_READY_FORCED_EXPIRY_MS); },
    fire(id) {
      const timer = timers.get(id);
      assert.ok(timer, 'timer ' + id + ' is pending');
      timers.delete(id);
      timer.fn();
    },
  };
  const context = {
    Date,
    Number,
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { world.clearCalls.push(id); timers.delete(id); },
    _sessionViewState: () => world.view,
    _viewReadyBackstopMs: () => VIEW_READY_BACKSTOP_MS,
    _terminalReadinessBackstopExcluded: () => world.excluded,
    _sessionVisibility: () => world.visibility,
    _terminalBufferHasMeaningfulContent: () => true,
    _terminalEpochTuple: (v) => ({
      contentEpoch: v.contentEpoch, layoutEpoch: v.layoutEpoch, rendererEpoch: v.rendererEpoch,
      attachEpoch: v.attachEpoch, restoreEpoch: v.restoreEpoch,
    }),
    _terminalEpochTuplesEqual: (a, b) => !!a && !!b
      && ['contentEpoch', 'layoutEpoch', 'rendererEpoch', 'attachEpoch', 'restoreEpoch']
        .every((key) => Number(a[key] || 0) === Number(b[key] || 0)),
    _terminalViewReadyBlockers: () => world.blockersNow.slice(),
    _maybeMarkTerminalViewReady: () => false,
    _terminalRestorePhases: () => ({ READY: 'ready' }),
    _setTerminalViewPhase: (s, phase, reason) => { world.view.phase = phase; world.phases.push([phase, reason]); },
    _dismissLoadingOverlay: () => {},
    _maybeDismissRestartOverlay: () => {},
    _reportRenderRecoveryObservation: () => {},
    _reportResumeBeacon: (...args) => { world.beacons.push(args); },
  };
  vm.createContext(context);
  vm.runInContext(text, context, { filename: 'dashboard-client#view-ready-backstop' });
  world.arm = (s) => context._armTerminalViewReadyBackstop(s, world.blockersNow);
  world.force = (s, tuple) => context._forceTerminalViewReadyFromBackstop(s, tuple);
  return world;
}

const VIEW_READY_BACKSTOP_SESSION = { _id: 'sess-backstop' };

test('view-ready backstop: epoch changes after the first arm -> the re-arm replaces the stale timer and the fire forces READY', () => {
  const w = loadViewReadyBackstop();
  assert.equal(w.arm(VIEW_READY_BACKSTOP_SESSION), true);
  const [[firstId]] = w.pendingBackstops();
  w.view.contentEpoch = 2;
  assert.equal(w.arm(VIEW_READY_BACKSTOP_SESSION), true);
  const pending = w.pendingBackstops();
  assert.equal(pending.length, 1, 'exactly one backstop is pending at fire time');
  w.fire(pending[0][0]);
  assert.equal(w.view.phase, 'ready');
  assert.deepEqual(w.phases.at(-1), ['ready', 'viewready-backstop']);
  assert.notEqual(pending[0][0], firstId, 'the stale timer was replaced');
  assert.ok(w.clearCalls.includes(firstId), 'the stale timer was cleared');
});

test('view-ready backstop: the blocked-since stamp of the FIRST arm survives a re-arm (beacon measures total blocked time)', () => {
  const w = loadViewReadyBackstop();
  w.arm(VIEW_READY_BACKSTOP_SESSION);
  w.view._viewReadyBlockedSince = 12345;
  w.view.contentEpoch = 2;
  w.arm(VIEW_READY_BACKSTOP_SESSION);
  assert.equal(w.view._viewReadyBlockedSince, 12345);
  // A mismatched fire (timer already consumed) re-arms without resetting it either.
  w.view.contentEpoch = 3;
  const [[id]] = w.pendingBackstops();
  w.fire(id);
  assert.equal(w.view._viewReadyBlockedSince, 12345);
});

test('view-ready backstop: epoch changes with NO second arm -> the fire returns false, forces nothing, and re-arms with the new tuple', () => {
  const w = loadViewReadyBackstop();
  w.arm(VIEW_READY_BACKSTOP_SESSION);
  const armedTuple = { ...w.view._viewReadyBackstopTuple };
  assert.equal(armedTuple.contentEpoch, 1);
  w.view.contentEpoch = 2;
  const [[firstId]] = w.pendingBackstops();
  w.fire(firstId);
  assert.equal(w.view.phase, 'paint-settling', 'a mismatched fire must not force READY');
  assert.deepEqual(w.phases, []);
  const pending = w.pendingBackstops();
  assert.equal(pending.length, 1, 'a new backstop is pending after the mismatched fire');
  assert.equal(pending[0][1].ms, VIEW_READY_BACKSTOP_MS, 'the new timer has a full window');
  assert.equal(w.view._viewReadyBackstopTuple.contentEpoch, 2);
  w.fire(pending[0][0]);
  assert.equal(w.view.phase, 'ready');
  assert.deepEqual(w.phases.at(-1), ['ready', 'viewready-backstop']);
});

test('view-ready backstop: _forceTerminalViewReadyFromBackstop on a stale tuple returns false and leaves a pending backstop for the current tuple', () => {
  const w = loadViewReadyBackstop();
  w.arm(VIEW_READY_BACKSTOP_SESSION);
  const stale = { ...w.view._viewReadyBackstopTuple };
  w.view.contentEpoch = 3;
  assert.equal(w.force(VIEW_READY_BACKSTOP_SESSION, stale), false);
  assert.equal(w.view.phase, 'paint-settling');
  assert.equal(w.pendingBackstops().length, 1);
  assert.equal(w.view._viewReadyBackstopTuple.contentEpoch, 3);
});

test('view-ready backstop: arming twice with an unchanged tuple does not churn (same timer, no clearTimeout)', () => {
  const w = loadViewReadyBackstop();
  w.arm(VIEW_READY_BACKSTOP_SESSION);
  const [[firstId]] = w.pendingBackstops();
  assert.equal(w.arm(VIEW_READY_BACKSTOP_SESSION), true);
  const pending = w.pendingBackstops();
  assert.equal(pending.length, 1);
  assert.equal(pending[0][0], firstId);
  assert.deepEqual(w.clearCalls, []);
});

test('view-ready backstop: hidden or excluded views get no backstop, and clearing drops the stored tuple', () => {
  const hidden = loadViewReadyBackstop();
  hidden.visibility = 'hidden';
  assert.equal(hidden.arm(VIEW_READY_BACKSTOP_SESSION), false);
  assert.equal(hidden.pendingBackstops().length, 0);

  const excluded = loadViewReadyBackstop();
  excluded.excluded = true;
  assert.equal(excluded.arm(VIEW_READY_BACKSTOP_SESSION), false);
  assert.equal(excluded.pendingBackstops().length, 0);

  const w = loadViewReadyBackstop();
  w.arm(VIEW_READY_BACKSTOP_SESSION);
  w.visibility = 'hidden';
  assert.equal(w.arm(VIEW_READY_BACKSTOP_SESSION), false);
  assert.equal(w.pendingBackstops().length, 0);
  assert.equal(w.view._viewReadyBackstopTimer, null);
  assert.equal(w.view._viewReadyBackstopTuple, null);
});

// ---------------------------------------------------------------------------
// conv-view-sticky (owner report): `index.html#session=<id>&view=conv` showed the
// Term/Conv toggle on Conv and kept `view=conv` in the URL, but the pane rendered the xterm. Two
// seams keep the toggle, the URL and the rendered pane agreeing across every session switch:
//
//  1. `_reapplyActiveSessionViewAfterBuild` (runtime-13.js, non-frozen) -- re-asserts the resolved
//     view on a `.term-container` built AFTER the view was chosen, so a late `createTerminal` cannot
//     leave the xterm showing while the cache says Conv. It re-asserts through the exception-aware
//     resolver (`applySessionSurfacePreference`), so the resume-requires-terminal force, the
//     blocked default and a session with no 'conv' surface all still win, and it never remembers.
//  2. `_sessionViewNeedsSync` (runtime-13.js) -- the DOM-aware cost guard the warm/cold activation
//     paths use so the page intent is re-applied only when the cache or the pane disagrees with it.
// ---------------------------------------------------------------------------

// Run the production `_reapplyActiveSessionViewAfterBuild` under a bare context. Test hygiene:
// requires a test that reads production text to execute it, so the extracted source is compiled and
// called here rather than only pattern-matched.
function runReapply(context, ...args) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('context', `with (context) { return (${runtime13FunctionSource('_reapplyActiveSessionViewAfterBuild')}); }`);
  const reapply = factory(context);
  return reapply(...args);
}

function reapplyContext(overrides = {}) {
  const calls = [];
  const context = {
    setSessionView: (...args) => { calls.push(args); return 'applied'; },
    getPreferredSessionView: () => 'conversation',
    ...overrides,
  };
  return { context, calls };
}

test('conv-view-sticky: re-applies conversation to a container built after the view was chosen', () => {
  const { context, calls } = reapplyContext();
  const built = { term: 'built' };
  assert.equal(runReapply(context, 's1', built), built, 'must return the built surface untouched');
  assert.deepEqual(calls, [['s1', 'conversation', { remember: false, skipTerminalRestore: true }]],
    'setSessionView must be called with remember:false so re-applying never rewrites the hash or preference');
});

test('conv-view-sticky: is a no-op for a terminal view (the create-time default)', () => {
  const { context, calls } = reapplyContext({ getPreferredSessionView: () => 'terminal' });
  assert.deepEqual(runReapply(context, 's1', null), null);
  assert.equal(calls.length, 0, 'terminal needs no re-assert');
});

test('conv-view-sticky: is a no-op without a session id or without a setter', () => {
  const { context, calls } = reapplyContext();
  const built = {};
  assert.equal(runReapply(context, '', built), built);
  const { context: bare, calls: bareCalls } = reapplyContext({ setSessionView: undefined });
  runReapply(bare, 's1', built);
  assert.equal(calls.length + bareCalls.length, 0, 'nothing to re-apply without an id or a setter');
});

test('conv-view-sticky: a throwing re-assert never loses the built surface', () => {
  const built = { term: 'built' };
  const { context } = reapplyContext({ setSessionView: () => { throw new Error('boom'); } });
  assert.equal(runReapply(context, 's1', built), built, 'the terminal build must survive a failed view re-assert');
});

test('conv-view-sticky: prefers the exception-aware resolver, so a terminal-forced session is never forced onto Conv', () => {
  const applied = [];
  const { context, calls } = reapplyContext({
    applySessionSurfacePreference: (...args) => { applied.push(args); return 'applied'; },
  });
  assert.equal(runReapply(context, 's1', null), null);
  assert.deepEqual(applied, [['s1', { source: 'surface-build', skipTerminalRestore: true }]],
    'the re-assert must go through applySessionSurfacePreference, whose resume-requires-terminal / no-conv-surface exceptions still win');
  assert.equal(calls.length, 0, 'a raw setSessionView is only the fallback when the resolver is absent');
});

// Run the production `_sessionViewNeedsSync` under a bare context. Same test-hygiene contract as above.
function runNeedsSync({ dom, id = 's1', navIntent = 'conversation', cached = 'conversation' } = {}) {
  const context = {
    CSS: { escape: (value) => value },
    getComputedStyle: (el) => el,
    getPreferredSessionView: () => cached,
  };
  if (dom !== undefined) context.document = dom;
  // eslint-disable-next-line no-new-func
  const factory = new Function('context', `with (context) { return (${runtime13FunctionSource('_sessionViewNeedsSync')}); }`);
  const needs = factory(context);
  return needs(id, navIntent);
}

// A single `.term-container` whose two panes carry the given computed displays.
const paneDom = ({ xterm = 'none', conversation = 'block', container = true } = {}) => ({
  querySelectorAll: () => (container ? [{
    querySelector: (sel) => ({ display: sel === '.conversation-view' ? conversation : xterm }),
  }] : []),
});

test('conv-view-sticky: _sessionViewNeedsSync syncs when the intent and the cache disagree', () => {
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'terminal' }), true);
  assert.equal(runNeedsSync({ navIntent: 'terminal', cached: 'conversation' }), true);
});

test('conv-view-sticky: _sessionViewNeedsSync does not sync when the cache is terminal and matches', () => {
  assert.equal(runNeedsSync({ navIntent: 'terminal', cached: 'terminal' }), false);
  assert.equal(runNeedsSync({ navIntent: 'terminal', cached: 'terminal', dom: paneDom({ xterm: 'block' }) }), false);
});

test('conv-view-sticky: _sessionViewNeedsSync syncs when the cache says Conv but the DOM does not show it', () => {
  // The late-build / drifted-pane cases: cache says conversation, no container yet.
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'conversation' }), true, 'missing container => sync');
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'conversation', dom: paneDom({ container: false }) }), true);
  // A container whose xterm is visible (the pane drifted back to the terminal).
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'conversation', dom: paneDom({ xterm: 'block', conversation: 'none' }) }), true);
  // A container whose conversation surface is hidden.
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'conversation', dom: paneDom({ xterm: 'none', conversation: 'none' }) }), true);
  // A document that cannot be queried at all.
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'conversation', dom: {} }), true);
});

test('conv-view-sticky: _sessionViewNeedsSync does not sync when the pane already shows Conv', () => {
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'conversation', dom: paneDom() }), false);
});

test('conv-view-sticky: _sessionViewNeedsSync is false without an id and falls back to sync on an unreadable pane', () => {
  assert.equal(runNeedsSync({ id: '', navIntent: 'conversation', cached: 'terminal' }), false);
  const throwing = { querySelectorAll: () => { throw new Error('detached'); } };
  assert.equal(runNeedsSync({ navIntent: 'conversation', cached: 'conversation', dom: throwing }), true);
});

test('conv-view-sticky: createTerminal re-applies the view to a surface built after activation', () => {
  assert.match(source, /typeof _reapplyActiveSessionViewAfterBuild === 'function' \? _reapplyActiveSessionViewAfterBuild\(id, _createTerminalPtySurface\(id, opts\)\)/,
    'createTerminalGated must re-apply the active view to a surface created after activation');
});
