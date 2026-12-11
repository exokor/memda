// @test-inputs: ../../../public/js/app/approvals-ui.js ../../../public/js/terminal-bootstrap-client.js ../../../public/js/terminal/runtime-13.js ../../../public/js/terminal/runtime-13-b.js ../../../public/js/terminal/runtime-16.js ../../../public/js/terminal/runtime-18.js ../../../public/js/terminal/runtime-18-b.js ../../../public/js/terminal/runtime-20.js ../../../public/js/terminal/runtime-21.js ../../../public/js/terminal/runtime-23.js
'use strict';
const S = require('../state');
const createRoot = require('../parts/01-create-root');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



test('actual root retirement clears its captured wake episode without replay or network work', async () => {
  const state = {
    ws: { readyState: 1, close() {} }, sessions: new Map(), _wakeState: { stage: 'status', owner: 'A' },
    _wakeManifest: { sessionListPayload: { sessions: ['private-A'] } }, _wakeTimeoutTimer: 0,
    _wakeIdleTasks: [], _wakeIdleGeneration: 12, _wakeIdleDrainScheduled: true,
  };
  let clearTimerCalls = 0;
  let queueClearCalls = 0;
  let composerReplayCalls = 0;
  let networkCalls = 0;
  const wakeTask = () => {};
  wakeTask._ctmOnWakeIdleQueueClear = () => { queueClearCalls += 1; };
  state._wakeIdleTasks.push(wakeTask);
  const context = {
    state,
    _rootWakeLifetime: null,
    window: { __ctmAwayWakeActive: true, clearTimeout: () => { clearTimerCalls += 1; }, console },
    location: { hash: '' },
    history: { replaceState() {} },
    clearTimeout: () => { clearTimerCalls += 1; },
    _flushDeferredCodexComposerMaintenance: () => { composerReplayCalls += 1; },
    _sendSessionTransportInventory: () => { networkCalls += 1; },
    loadRecentSessions: () => { networkCalls += 1; },
    refreshSessionPrompts: () => { networkCalls += 1; },
  };
  vm.createContext(context);
  vm.runInContext(`
    let _initialSidebarBootstrapStarted = false;
    let _prefsBackgroundRetryScheduled = false;
    let _prefsBackgroundRetryTimer = null;
    let _recentStaleRepollTimer = null;
    let _initialSidebarBootstrapTimer = null;
    let _reviewClickTimer = null;
    function _cancelReviewCatchUp() {}
    function closeReviewSearch() {}
    function _setReviewPromptCountUnverified() {}
    ${createRoot.functionSource('_retireRootPrivateStateResources')}
    this.retireRoot = _retireRootPrivateStateResources;
  `, context);
  const fixture = createRoot.createRootRuntimeFixture({ onRetire: lease => context.retireRoot(lease) });
  Object.assign(fixture.window, {
    __ctmAwayWakeActive: true,
    clearTimeout: () => { clearTimerCalls += 1; },
    _ws: state.ws,
  });
  context.window = fixture.window;
  const leaseA = await fixture.runtime.prepare();
  context._rootWakeLifetime = fixture.runtime.createWakeLifetime(state, () => state.ws);
  assert.ok(context._rootWakeLifetime.capture(state._wakeState, leaseA, state.ws));
  fixture.runtime.storageFor(leaseA).setItem('kept-bytes', 'A-value');
  const leaseB = await fixture.runtime.prepare();

  assert.notEqual(leaseA, leaseB);
  assert.equal(state._wakeState, null);
  assert.equal(state._wakeManifest, null);
  assert.equal(state._wakeTimeoutTimer, null);
  assert.deepEqual(state._wakeIdleTasks, []);
  assert.ok(state._wakeIdleGeneration > 12);
  assert.equal(state._wakeIdleDrainScheduled, false);
  assert.equal(context.window.__ctmAwayWakeActive, false);
  assert.equal(clearTimerCalls, 1, 'the zero-valued owned wake timer is cleared');
  assert.equal(queueClearCalls, 1, 'queued work receives its existing clear callback');
  assert.equal(composerReplayCalls, 0, 'private retirement does not replay composer maintenance');
  assert.equal(networkCalls, 0, 'private retirement does not send inventory or refresh network data');
  assert.equal(fixture.runtime.storageFor(leaseB).getItem('kept-bytes'), 'A-value');
  fixture.runtime.invalidate();
});

test('actual wake owner clears a zero-valued timeout without ending its active episode', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  const socket = {};
  const wakeState = { stage: 'active' };
  const state = { ws: socket, _wakeState: wakeState, _wakeTimeoutTimer: 0, _wakeIdleGeneration: 4 };
  const lease = await fixture.runtime.prepare();
  const cleared = [];
  fixture.window.clearTimeout = handle => cleared.push(handle);
  fixture.window._ws = socket;
  const lifetime = fixture.runtime.createWakeLifetime(state, () => state.ws);
  const owner = lifetime.capture(wakeState, lease, socket);

  assert.equal(lifetime.clearTimeout(owner), true);
  assert.deepEqual(cleared, [0]);
  assert.equal(state._wakeTimeoutTimer, null);
  assert.equal(state._wakeState, wakeState, 'clearing the fallback timer preserves the owned wake stage');
  assert.equal(lifetime.isCurrent(owner), true);
  fixture.runtime.invalidate();
});

test('wake generation invalidation detaches an old scheduled drain before new wake work', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  const socket = {};
  const state = {
    ws: socket, _wakeState: null, _wakeIdleGeneration: 3,
    _wakeIdleTasks: [], _wakeIdleDrainScheduled: false,
  };
  const lease = await fixture.runtime.prepare();
  fixture.window._ws = socket;
  const lifetime = fixture.runtime.createWakeLifetime(state, () => state.ws);
  const idleCallbacks = [];
  const ran = [];
  let clearedOldWork = 0;
  const idleOwner = lifetime.capture(null, lease, socket);
  const oldTask = () => ran.push('old');
  oldTask._ctmOnWakeIdleQueueClear = () => { clearedOldWork += 1; };
  assert.equal(lifetime.queueTask(oldTask, idleOwner), true);
  assert.equal(lifetime.scheduleDrain(idleOwner, callback => idleCallbacks.push(callback), 8, () => 0), true);
  const oldDrain = idleCallbacks.shift();

  const paintState = { stage: 'paint' };
  state._wakeState = paintState;
  lifetime.clearIdleTasks();
  assert.equal(clearedOldWork, 1, 'generation invalidation preserves the existing queue-clear callback');
  assert.equal(state._wakeIdleDrainScheduled, false, 'a new generation is schedulable before the old callback runs');

  const paintOwner = lifetime.capture(paintState, lease, socket);
  assert.equal(lifetime.queueTask(() => ran.push('paint'), paintOwner), true);
  assert.equal(lifetime.scheduleDrain(paintOwner, callback => idleCallbacks.push(callback), 8, () => 0), true);
  const paintDrain = idleCallbacks.shift();
  assert.equal(state._wakeIdleDrainScheduled, true);
  await oldDrain({ didTimeout: true, timeRemaining: () => 50 });
  assert.equal(state._wakeIdleDrainScheduled, true, 'stale old callback cannot clear the new drain flag');
  assert.equal(state._wakeIdleTasks.length, 1, 'stale old callback cannot consume new-generation work');
  assert.deepEqual(ran, []);
  await paintDrain({ didTimeout: true, timeRemaining: () => 50 });
  assert.deepEqual(ran, ['paint']);
  assert.equal(state._wakeIdleDrainScheduled, false);
  fixture.runtime.invalidate();
});

test('same root wake owner is reused across default queue capture and phase advancement', async () => {
  const AwayWakeClient = require('../../../public/js/away-wake-client');
  const fixture = createRoot.createRootRuntimeFixture();
  const socket = {};
  const wakeState = { stage: AwayWakeClient.STAGES.PAINT };
  const state = { ws: socket, _wakeState: wakeState, _wakeIdleGeneration: 5, _wakeIdleTasks: [] };
  const lease = await fixture.runtime.prepare();
  fixture.window._ws = socket;
  const lifetime = fixture.runtime.createWakeLifetime(state, () => state.ws);
  const ran = [];
  const idleCallbacks = [];
  const context = {
    state,
    window: fixture.window,
    AwayWakeClient,
    _rootPrivateRuntime: fixture.runtime,
    _rootWakeLifetime: lifetime,
    WAKE_IDLE_SLICE_MS: 8,
    _requestWakeIdleCallback: callback => idleCallbacks.push(callback),
    _flushDeferredCodexComposerMaintenance() {},
    performance: { now: () => 0 },
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_scheduleWakeIdleDrain')}\n${createRoot.functionSource('_queueWakeIdleTask')}`
    + '\nthis.queueWakeIdleTask = _queueWakeIdleTask;', context);
  context.queueWakeIdleTask(() => ran.push('paint task'));
  const originalOwner = lifetime.currentOwner();
  context.queueWakeIdleTask(() => ran.push('same-paint-episode task'));

  const sameTupleOwner = lifetime.currentOwner();
  assert.strictEqual(sameTupleOwner, originalOwner, 'same lease/socket/state/generation reuses its current owner');
  assert.equal(lifetime.advance(originalOwner, { ...wakeState, stage: AwayWakeClient.STAGES.ACTIVE }), true);
  const advancedOwner = lifetime.currentOwner();
  assert.strictEqual(advancedOwner, originalOwner, 'phase advance preserves queued work ownership');
  assert.equal(lifetime.advance(advancedOwner, { ...state._wakeState, stage: AwayWakeClient.STAGES.STATUS }), true);
  context.queueWakeIdleTask(() => ran.push('status task'));
  assert.strictEqual(lifetime.currentOwner(), originalOwner, 'status queue work keeps the same wake episode owner');
  const drain = idleCallbacks.shift();
  await drain({ didTimeout: true, timeRemaining: () => 50 });
  assert.deepEqual(ran, ['paint task', 'same-paint-episode task', 'status task']);
  assert.equal(state._wakeState.stage, AwayWakeClient.STAGES.LAZY);

  lifetime.clearIdleTasks();
  const nextGenerationOwner = lifetime.capture(state._wakeState, lease, socket);
  assert.notStrictEqual(nextGenerationOwner, originalOwner);
  assert.equal(lifetime.isCurrent(originalOwner), false, 'idle-generation replacement still fences the prior owner');
  fixture.runtime.invalidate();
});

test('wake timer fallback uses global clearTimeout when the injected window has none', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  const socket = {};
  const wakeState = { stage: 'active' };
  const state = { ws: socket, _wakeState: wakeState, _wakeTimeoutTimer: 0, _wakeIdleGeneration: 4 };
  const lease = await fixture.runtime.prepare();
  fixture.window._ws = socket;
  delete fixture.window.clearTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const nativeClears = [];
  globalThis.clearTimeout = handle => nativeClears.push(handle);
  try {
    const lifetime = fixture.runtime.createWakeLifetime(state, () => state.ws);
    const owner = lifetime.capture(wakeState, lease, socket);
    assert.equal(lifetime.clearTimeout(owner), true);
    assert.deepEqual(nativeClears, [0], 'the native fallback receives the exact owned timer handle');
    assert.equal(state._wakeTimeoutTimer, null);
  } finally {
    globalThis.clearTimeout = originalClearTimeout;
    fixture.runtime.invalidate();
  }
});

test('a queued A wake drain cannot clear or run B idle tasks after real lease retirement', async () => {
  let lifetime = null;
  const fixture = createRoot.createRootRuntimeFixture({ onRetire: lease => lifetime?.retire(lease) });
  const socketA = { readyState: 1 };
  const wakeA = { stage: 'status', owner: 'A' };
  const state = {
    ws: socketA, _wakeState: wakeA, _wakeIdleGeneration: 6,
    _wakeIdleTasks: [], _wakeIdleDrainScheduled: false,
  };
  fixture.window._ws = socketA;
  const leaseA = await fixture.runtime.prepare();
  lifetime = fixture.runtime.createWakeLifetime(state, () => state.ws || fixture.window._ws);
  const ownerA = lifetime.capture(wakeA, leaseA, socketA);
  assert.ok(ownerA);
  const idleCallbacks = [];
  const ran = [];
  const context = {
    state,
    window: fixture.window,
    _rootWakeLifetime: lifetime,
    AwayWakeClient: {
      STAGES: { STATUS: 'status' },
      advanceWakeState: wake => ({ ...wake, stage: 'lazy' }),
    },
    _requestWakeIdleCallback: callback => idleCallbacks.push(callback),
    WAKE_IDLE_SLICE_MS: 8,
    _flushDeferredCodexComposerMaintenance() {},
    performance: { now: () => 0 },
    console,
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_scheduleWakeIdleDrain')}\nthis.scheduleWakeIdleDrain = _scheduleWakeIdleDrain;`, context);
  state._wakeIdleTasks.push(() => ran.push('A'));
  context.scheduleWakeIdleDrain(ownerA);
  const drainA = idleCallbacks.shift();

  const socketB = { readyState: 1 };
  const wakeB = { stage: 'status', owner: 'B' };
  const leaseB = await fixture.runtime.prepare();
  state.ws = socketB;
  fixture.window._ws = socketB;
  state._wakeState = wakeB;
  const ownerB = lifetime.capture(wakeB, leaseB, socketB);
  assert.ok(ownerB);
  state._wakeIdleTasks.push(() => ran.push('B'));
  fixture.window.__ctmAwayWakeActive = true;
  context.scheduleWakeIdleDrain(ownerB);
  const drainB = idleCallbacks.shift();
  state._wakeIdleDrainScheduled = true;

  await drainA({ didTimeout: true, timeRemaining: () => 50 });
  assert.deepEqual(ran, [], 'stale A cannot shift or execute B work');
  assert.deepEqual(state._wakeIdleTasks.length, 1);
  assert.equal(state._wakeIdleDrainScheduled, true, 'stale A cannot clear B drain ownership');
  await drainB({ didTimeout: true, timeRemaining: () => 50 });
  assert.deepEqual(ran, ['B']);
  assert.equal(state._wakeIdleDrainScheduled, false);
  assert.equal(state._wakeState.stage, 'lazy');
  assert.equal(fixture.window.__ctmAwayWakeActive, false);
  fixture.runtime.invalidate();
});

test('terminal bootstrap client loads before terminal runtimes and owns result application through tracked writer', () => {
  const bootstrapLoad = S.rawHtml.indexOf('js/terminal-bootstrap-client.js');
  const runtimeLoad = S.rawHtml.indexOf('js/terminal/runtime-12.js');
  assert.ok(bootstrapLoad >= 0 && bootstrapLoad < runtimeLoad);
  assert.match(S.html, /function _requestTerminalBootstrap\(/);
  assert.match(S.html, /case 'terminal-bootstrap-result':[\s\S]*_handleTerminalBootstrapResult/);
  assert.match(S.html, /case 'terminal-bootstrap-ready': _handleTerminalBootstrapReady\(msg\)/);
  assert.match(S.html, /function _terminalBootstrapWireResult\(/);
  // 'apply-keyframe' must NOT get the RIS/ESC[3J preamble that would wipe a
  // populated buffer -- only the legacy 'apply-base' payload is prefixed with it.
  assert.match(S.html, /const payload = action === 'apply-keyframe' \? wire\.ansi : TERMINAL_FULL_RESET_WITH_SCROLLBACK \+ wire\.ansi/);
  assert.match(S.html, /TerminalProjectionWriteAdapter\.apply\(s, payload, 'terminal-bootstrap'\)/);
  assert.match(S.html, /client\.ackBase\(wire\.id, wire\.baseSeq\)/);
  assert.match(S.html, /case 'terminal-bootstrap-failed': _handleTerminalBootstrapFailed\(msg\)/);
});

test('view-retirement bootstrap handlers have one physical runtime-23 binding and load before the main inline epoch', () => {
  const runtime23 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-23.js'), 'utf8');
  const runtime21Tag = S.rawHtml.indexOf('<script src="js/terminal/runtime-21.js?v=__CTM_ASSET_EPOCH__"></script>');
  const runtime23Tag = S.rawHtml.indexOf('<script src="js/terminal/runtime-23.js?v=__CTM_ASSET_EPOCH__"></script>');
  const mainInlineEpoch = S.rawHtml.indexOf('<script>\nconst CTM_SESSION_PROMPT_DROPDOWN_ENABLED');
  assert.equal((S.rawHtml.match(/<script src="js\/terminal\/runtime-23\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/g) || []).length, 1,
    'runtime-23 has exactly one physical script tag');
  assert.equal((runtime23.match(/^function _retireDepartedTerminalBootstrapAwaitingLive\(/gm) || []).length, 1);
  assert.equal((runtime23.match(/^function _handleTerminalBootstrapFailed\(/gm) || []).length, 1);
  assert.doesNotMatch(S.rawHtml, /^function _retireDepartedTerminalBootstrapAwaitingLive\(/m);
  assert.doesNotMatch(S.rawHtml, /^function _handleTerminalBootstrapFailed\(/m);
  assert.equal(createRoot.functionSource('_retireDepartedTerminalBootstrapAwaitingLive'),
    createRoot.functionSourceFrom(runtime23, '_retireDepartedTerminalBootstrapAwaitingLive'));
  assert.equal(createRoot.functionSource('_handleTerminalBootstrapFailed'),
    createRoot.functionSourceFrom(runtime23, '_handleTerminalBootstrapFailed'));
  assert.ok(runtime21Tag >= 0 && runtime21Tag < runtime23Tag && runtime23Tag < mainInlineEpoch,
    'runtime-23 must load once after runtime-21 and before the main inline epoch');
});

test('exhausted bootstrap remains visibly retryable and retries only the current route', () => {
  const runtime13 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-13.js'), 'utf8')
  + fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-13-b.js'), 'utf8');
  const runtime20 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-20.js'), 'utf8');
  const approvals = require('../../helpers/source-slice').readLogicalSource(path.join(S.__dirname, '..', 'public', 'js', 'app', 'approvals-ui.js'));
  const bootstrapClient = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal-bootstrap-client.js'), 'utf8');
  assert.match(runtime13, /function _retryTerminalBootstrapFromUi\(s\)[\s\S]*_clearTerminalBootstrapAttempt[\s\S]*_requestTerminalBootstrap/);
  // The "give up" text lives in the pure terminalBootstrapChipState (terminal-bootstrap-
  // client.js) now, not inline in runtime-20.js -- runtime-20 calls it with retryable/retryCount.
  assert.match(runtime20, /_terminalBootstrapRetryable[\s\S]*terminalBootstrapChipState/);
  assert.match(bootstrapClient, /function terminalBootstrapChipState\([\s\S]*Terminal sync unavailable - Retry/);
  assert.match(runtime20, /_retryTerminalBootstrapFromUi\(s\)/);
  assert.match(approvals, /_retryTerminalBootstrapFromUi\(s\)/);
  assert.doesNotMatch(`${runtime13}\n${runtime20}\n${approvals}`, /_retryTerminalActivationHandoff/);
});

// The terminal-authority report (_reportTerminalAuthority) was labelling
// a state-sync rendered-frame SEQUENCE NUMBER (`s._stateSyncLastRenderedSeq`) as
// `activationEpoch` -- a fact the server-side activation registry (deleted by the runtime
// reset) could never actually validate, which made the attachment reconciler's rung 1
// (fence-epoch) believe every rendered client was permanently "ahead" of a truth that no
// longer exists. The report must stop making that claim: no `activationEpoch:` key sourced
// from `_stateSyncLastRenderedSeq`; the frame sequence is reported under its own honest name,
// `renderedSeq`.
test('the terminal-authority report no longer mislabels the state-sync rendered-frame sequence as activationEpoch', () => {
  const runtime13 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-13.js'), 'utf8')
  + fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-13-b.js'), 'utf8');
  const report = createRoot.functionSourceFrom(runtime13, '_reportTerminalAuthority');
  assert.doesNotMatch(report, /activationEpoch:\s*Number\(s\._stateSyncLastRenderedSeq/,
    'the frame sequence must not be reported as activationEpoch');
  assert.match(report, /renderedSeq:\s*Number\(s\._stateSyncLastRenderedSeq/,
    'the frame sequence must be reported under its own name');
});

test('bootstrap keeps projection pending after ACK and derives input from server-proven route authority', () => {
  const result = createRoot.functionSource('_handleTerminalBootstrapResult');
  const ready = createRoot.functionSource('_handleTerminalBootstrapReady');
  const resultAck = result.indexOf('send(ack)');
  assert.ok(resultAck >= 0, 'result handler must send the base ACK');
  assert.equal(result.slice(resultAck).includes('_finalizeTerminalBootstrap'), false,
    'base ACK is not route readiness');
  assert.match(ready, /_terminalBootstrapPending !== true/);
  assert.match(ready, /_terminalBootstrapSocketGeneration/);
  assert.match(ready, /_terminalBootstrapRequestSocketGeneration/);
  assert.match(ready, /_terminalBootstrapBaseSeq/);
  assert.match(ready, /client\.confirmReady\(wire\.id, wire\.baseSeq\)/);
  assert.match(ready, /_finalizeTerminalBootstrap\(s, wire\)/);
  assert.match(S.html, /function _terminalBootstrapWireReady\(/);
  const request = createRoot.functionSource('_requestTerminalBootstrap');
  const resultRouteProof = result.indexOf('_terminalRouteBootstrapSocketGeneration');
  assert.ok(resultRouteProof >= 0 && resultRouteProof < resultAck,
    'a valid server result proves the route before the visual base ACK');
  assert.doesNotMatch(request, /_terminalRouteBootstrapSocketGeneration = socketGeneration/,
    'request send alone must not claim a route that the deferred server branch has not installed');
  assert.doesNotMatch(request, /_terminalRouteBootstrapSocketGeneration = 0/,
    'starting a visual bootstrap must not revoke an already server-proven input route');
});

test('client-health start receives a frozen context bound to its genuine prepared root lease', async () => {
  assert.match(createRoot.functionSource('_startFreezeRecorder'), /startClientHealth\(lease, state,/,
    'the page passes its captured prepared lease to the real root runtime health starter');
  const healthStarts = [];
  const win = {
    location: { origin: 'https://root-health.example.test' }, crypto: S.webcrypto,
    ClientHealth: { start: options => { healthStarts.push(options); return Promise.resolve('started'); } },
    DesktopOwnerAccess: {
      prepareDesktopAccess: async () => ({ mode: 'owner' }),
      // The private scope reads auth + manifest in ONE atomic request.
      getRawFetch: () => async url => url === '/api/auth/identity'
        ? { ok: true, json: async () => ({ ok: true, auth: { authenticated: true, source: 'microsoft-owner-session',
          isLoopback: false, principal: { kind: 'owner' }, ownerSessionId: 'owner-health', ownerGeneration: 3 },
          manifest: { ok: true, identity: { instanceId: 'health-instance' }, instanceId: 'health-instance' } }) }
        : { ok: true, json: async () => ({ ok: true, identity: { instanceId: 'health-instance' }, instanceId: 'health-instance' }) },
      isMutationBlocked: () => false,
      getDiagnosticTransport: () => null,
    },
  };
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win, desktopAccess: win.DesktopOwnerAccess, scopeApi: S.PrivateStateScope,
  });
  const lease = await runtime.prepare();
  assert.ok(lease, 'the health context is based on an actual prepared scope lease');
  const state = { token: 'opaque', ws: {}, _clientId: 'client-a', _socketGeneration: 3,
    activeTab: 'session-a', sessions: new Map(), appRuntime: { loaded: {} } };
  const context = {
    window: win, _rootPrivateRuntime: runtime, state,
    appClientAssetIdentity: () => 'index.html', TERMINAL_PROTOCOL_EPOCH: 'epoch-7',
    _sessionVisibility: () => 'hidden', _terminalWebglSteward: null,
  };
  vm.createContext(context);
  const start = vm.runInContext(`(${createRoot.functionSource('_startFreezeRecorder')})`, context);
  assert.equal(await start(lease), 'started');
  const healthOptions = healthStarts[0];
  assert.ok(healthOptions);
  assert.ok(Object.isFrozen(healthOptions.privateContext));
  assert.equal(healthOptions.privateContext.isCurrent(), true);
  assert.match(healthOptions.privateContext.databaseName('client-health'), /^ctm-private-v1-[a-f0-9]{64}-client-health$/u);
  assert.match(healthOptions.privateContext.sessionStorageKey('client-health-checkpoint'), /^ctm\.private\.v1\.[a-f0-9]{64}\./u);
  const build = healthOptions.getClientBuild();
  assert.equal(build.loadedAsset, 'index.html');
  assert.equal(build.terminalProtocol, 'epoch-7');
  assert.equal(build.surface, 'desktop');
  const stats = healthOptions.getRendererStats();
  assert.equal(stats.webglContexts, 0);
  assert.equal(stats.sessions, 0);
  assert.equal(stats.visibleSessions, 0);
  assert.equal(stats.hiddenTerminals, 0);
  let disposed = false;
  assert.equal(healthOptions.privateContext.registerDisposer(() => { disposed = true; }), true);
  runtime.invalidate();
  assert.equal(disposed, true, 'the registered health disposer is retired with its actual root lease');
  assert.equal(healthOptions.privateContext.isCurrent(), false);
});

test('sessions dispatcher binds list work and rejection effects to its captured root lease and socket', async () => {
  let current = true;
  let socketOwned = true;
  const lease = { epoch: 23 };
  const ws = { readyState: 1 };
  const priorListDone = Promise.resolve('B-owned');
  let resolveBarrier;
  let rejectList;
  let listOptions;
  const rejectionEffects = [];
  const barrier = new Promise(resolve => { resolveBarrier = resolve; });
  const context = {
    window: {
      CtmWsLiveDispatch: { dispatchLiveMemda: () => false },
      // The `sessions` case now runs the
      // session-list delta resolver first, so the sandbox must carry the REAL page module (the page
      // loads the same file as a <script> global) ...
      CTMSessionListDelta: require('../../../public/js/core/session-list-delta-client'),
    },
    // ... and the page's top-level `send`, which that resolver calls with `{type:'list'}` on a gap.
    send: () => {},
    state: { ws, _sessionsListDone: priorListDone },
    Promise,
    _rootPrivateRuntime: {
      settleSessionsListOperation: (work, ownsRoot, onRejected, resolve) => Promise.resolve(work).then(
        () => ownsRoot(),
        error => { if (ownsRoot()) onRejected(error); return false; },
      ).finally(resolve),
    },
    onSessionsList: (_message, options) => { listOptions = options; return new Promise((_resolve, reject) => { rejectList = reject; }); },
    _handleSessionsListRejection: error => rejectionEffects.push(error),
    _isRootPrivateLeaseCurrent: candidate => current && candidate === lease,
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_createWebSocketMessageDispatcher')}\nthis.createDispatcher = _createWebSocketMessageDispatcher;`, context);
  const ownsSocket = () => socketOwned;
  const dispatch = context.createDispatcher(ws, resolveBarrier, barrier, () => {}, lease, ownsSocket);
  dispatch({ type: 'sessions', sessions: [] });
  assert.equal(listOptions?.lease, lease);
  assert.equal(listOptions?.socket, ws);
  assert.equal(listOptions?.isCurrent(), true);
  assert.notEqual(context.state._sessionsListDone, priorListDone);
  const bListDone = Promise.resolve('B-owned');
  context.state._sessionsListDone = bListDone;
  current = false;
  socketOwned = false;
  const privateError = new Error('private A sessions payload sentinel');
  rejectList(privateError);
  await barrier;
  await Promise.resolve();
  assert.deepEqual(rejectionEffects, []);
  assert.equal(context.state._sessionsListDone, bListDone, 'stale A must not replace B list completion state');
});

test('accepted root sessions list abandons its captured lease after the prefs await', async () => {
  let resolvePrefs;
  let current = true;
  let sessionsReads = 0;
  const prefs = new Promise(resolve => { resolvePrefs = resolve; });
  const message = {};
  Object.defineProperty(message, 'sessions', { get() { sessionsReads += 1; return []; } });
  const context = {
    state: { _prefsLoaded: prefs, sessions: new Map(), tabOrder: [] },
    _awaitPrefsBounded: promise => promise,
    _clientTimeMs: value => Number(value) || 0,
    window: { _terminalBootstrapClient: { cancel() {} } },
  };
  const list = S.functionSpans(S.html).find(span => span.name === 'onSessionsList');
  assert.ok(list);
  vm.createContext(context);
  vm.runInContext(`${list.text}\nthis.applyList = onSessionsList;`, context);
  const applying = context.applyList(message, { isCurrent: () => current, skipStreamStatusRefresh: true, deferRender: true });
  current = false;
  resolvePrefs();
  assert.equal(await applying, false);
  assert.equal(sessionsReads, 0, 'A payload must not begin publication after its lease changes during prefs');
});

test('stale wake-list finally cannot clear a newer owner batch or render its private projection', async () => {
  let current = true;
  let resolveList;
  const socket = {};
  const wakeState = { stage: 'status' };
  const pendingList = new Promise(resolve => { resolveList = resolve; });
  const queued = [];
  const renders = [];
  let currentBatchOwner = null;
  const state = { _wakeState: wakeState, _wakeManifest: { sessionListPayload: {} }, ws: socket, _wakeBatching: false };
  const fixture = createRoot.createRootRuntimeFixture();
  const lease = await fixture.runtime.prepare();
  fixture.window._ws = socket;
  const wakeLifetime = fixture.runtime.createWakeLifetime(state, () => state.ws);
  assert.ok(wakeLifetime.capture(wakeState, lease, socket));
  const context = {
    state,
    window: fixture.window,
    _rootWakeLifetime: wakeLifetime,
    WAKE_IDLE_SLICE_MS: 8,
    AwayWakeClient: { STAGES: { STATUS: 'status' }, normalizeWakeDigest: () => ({ events: [], fullResync: false, bulkDirty: false }) },
    _rootPrivateRuntime: {
      capture: () => lease,
      isCurrent: candidate => current && fixture.runtime.isCurrent(candidate),
      queueOwnedWakeBatch(queue, batchState, isCurrent, work, render) {
        queue(async () => {
          if (!isCurrent()) return;
          const owner = {};
          currentBatchOwner = owner;
          batchState._wakeBatching = true;
          let projection;
          try { projection = await work(isCurrent); }
          finally {
            if (currentBatchOwner === owner) { batchState._wakeBatching = false; currentBatchOwner = null; }
          }
          if (isCurrent()) render(projection);
        });
      },
      ownedWakeQueue: (queue, isCurrent) => task => queue(() => isCurrent() ? task() : undefined),
    },
    _isRootPrivateLeaseCurrent: candidate => current && fixture.runtime.isCurrent(candidate),
    _queueWakeIdleTask: task => queued.push(task),
    _requestWakeIdleCallback: callback => callback(),
    onSessionsList: (_message, options) => { assert.equal(options.isCurrent(), true); return pendingList; },
    _renderSessionsListProjection: () => renders.push('sessions'),
    renderSessionStatusChrome: () => renders.push('chrome'),
    scheduleStandupRefresh() {},
    _promptScanCache: {},
    _ctmCodexPromptViewportAnalysisCooperative: async () => {},
    refreshSessionPrompts: async () => {},
    _resumeConversationFreshnessOnReconnect() {},
    _redriveWakeDirtyStreams() {},
    performance: { now: () => 0 },
  };
  vm.createContext(context);
  context.setBatchOwner = value => { currentBatchOwner = value; };
  context.getBatchOwner = () => currentBatchOwner;
  vm.runInContext(`${createRoot.functionSource('_runWakeStatusStage')}\nthis.runStage = _runWakeStatusStage;`, context);
  context.runStage();
  const runningA = queued.shift()();
  await Promise.resolve();
  assert.equal(state._wakeBatching, true);
  const ownerB = {};
  context.setBatchOwner(ownerB);
  state._wakeBatching = true;
  current = false;
  fixture.runtime.invalidate();
  resolveList();
  await runningA;
  assert.equal(state._wakeBatching, true);
  assert.equal(context.getBatchOwner(), ownerB);
  assert.deepEqual(renders, []);
});

test('bootstrap has no post-ready delta marker or second frame cursor in production', () => {
  assert.doesNotMatch(S.html, /_ctmBootstrapDelta/);
  assert.doesNotMatch(S.html, /(?:reserveDelta|commitDelta|rejectDelta)/);
  const bootstrapClient = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal-bootstrap-client.js'), 'utf8');
  assert.doesNotMatch(bootstrapClient, /(?:reserveDelta|commitDelta|rejectDelta|reservedSeqs|lastReservedSeq)/);
});

// The bare `if (bootstrapRequired && _requestTerminalBootstrap(...))
// return;` statement this test used to pin is now wrapped with the reservation
// promote-or-release decision (a request that goes out still returns early -- unchanged;
// promotion is request()'s own job -- but the not-required/no-pending-no-retry paths now
// release() the reservation _reserveColdSurfaceBootstrap took before the view declaration).
test('cold bootstrap interception returns synchronously from the surface-resume policy before recovery machinery', () => {
  const returnStatement = 'if (_requestTerminalBootstrap(sReal, id)) return;';
  const policy = createRoot.functionSource('_resumeSessionSurface');
  const anchor = policy.indexOf(returnStatement);
  assert.ok(anchor >= 0, 'surface-resume policy must request bootstrap after lazy creation/hot reuse evaluation');
  const lazyCreate = policy.lastIndexOf('createTerminal(id, { active: true });', anchor);
  assert.ok(lazyCreate >= 0, 'bootstrap must be reached from the same synchronous lazy-create path');
  const releaseAnchor = policy.indexOf('_releaseTerminalBootstrapReservation(id)', anchor);
  assert.ok(releaseAnchor > anchor, 'the release decision must follow the early-return request');
  const branchEnd = policy.indexOf('}', policy.indexOf('} else {', releaseAnchor)) + 1;
  const branch = policy.slice(lazyCreate, branchEnd);
  assert.match(branch, /if \(bootstrapRequired\) \{/);
  assert.match(branch, /if \(_requestTerminalBootstrap\(sReal, id\)\) return;/);
  for (const forbidden of [
    '_subscribeVisibleSessions', '_reserveTerminalActivationBeforeSubscription',
    '_tryDeltaReattach', '_sendTerminalRestoreRequest', '_requestStateSyncKeyframe',
    '_fitTerminalPreservingViewport', '_repaintTerminalViewport', '_showLoadingOverlay',
    '_markTerminalActivationRestoreScheduled', 'requestAnimationFrame',
  ]) {
    assert.equal(branch.includes(forbidden), false, `${forbidden} must not run in bootstrap branch`);
  }
});

test('bootstrap-required predicate selects only cold/recovery native terminals and excludes hot, stopped, conversation, and Memda sessions', () => {
  const context = {
    _sessionRestoreDeferred: session => session?._restoreDeferred === true || session?.meta?.restoreDeferred === true,
  };
  vm.createContext(context);
  vm.runInContext(`${createRoot.functionSource('_terminalBootstrapRequired')}; this.required = _terminalBootstrapRequired;`, context);
  const cold = { needsAttach: true, term: {} };
  assert.equal(context.required(cold, { hasReusableHotTerminal: false, conversationDeferred: false }), true);
  assert.equal(context.required({ ...cold, meta: { type: 'memda' } }, { hasReusableHotTerminal: false }), false);
  assert.equal(context.required({ ...cold, _exited: true }, { hasReusableHotTerminal: false }), false);
  // A deferred/restore-starting session with needsAttach true must
  // now REQUEST bootstrap, not be excluded -- the revive path made the server answer 'restore-starting'
  // (and kick off the real restore) for exactly this case, so refusing to send the request
  // here left a selected deferred session's pane blank forever (live-reproduced: pane painted
  // correctly, active/selected all correct, but no terminal-bootstrap request ever went out,
  // blocker stuck at route_unavailable). The old exclusion predates the revive path (before it there was no
  // revive path, so sending would have dead-ended).
  assert.equal(context.required({ ...cold, _restoreDeferred: true }, { hasReusableHotTerminal: false }), true,
    'a deferred session with needsAttach must request bootstrap so the revive path runs');
  assert.equal(context.required({ ...cold, meta: { restoreDeferred: true } }, { hasReusableHotTerminal: false }), true,
    'metadata-projected deferred sessions must request bootstrap too (same revive path)');
  assert.equal(context.required(cold, { hasReusableHotTerminal: true }), false,
    'split-visible hot surfaces remain warm and must never bootstrap');
  assert.equal(context.required(cold, { conversationDeferred: true }), false);
  assert.equal(context.required({ term: {} }, { hasReusableHotTerminal: false }), false,
    'ordinary live surface with no cold/recovery flag stays on the warm path');
});

test('sending a bootstrap request does not claim route authority before the server answers', () => {
  const sent = [];
  const syncCalls = [];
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
    send: message => { sent.push(message); return true; },
    _shouldDeferTerminalRestoreForConversation: () => false,
    _armTerminalBootstrapAttemptDeadline: () => {},
    _clearTerminalBootstrapAttempt: () => { throw new Error('request should not fail'); },
    _syncTerminalInputOwnership: (...args) => syncCalls.push(args),
    _resumeStateForSession: () => ({}),
    isSessionVisibleInSplit: () => false,
    _setSessionRestoreUiState: () => {},
    renderSessionList: () => {},
    _renderResumeChip: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    createRoot.functionSource('_terminalBootstrapRequired') + ';'
      + createRoot.functionSource('_terminalBootstrapRequestIsFocused') + ';'
      + createRoot.functionSource('_requestTerminalBootstrap') + ';'
      + 'this.requestBootstrap = _requestTerminalBootstrap;',
    context,
  );
  const session = { _id: 's1', term: {}, needsAttach: true };

  assert.equal(context.requestBootstrap(session, 's1'), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'terminal-bootstrap');
  assert.equal(session._terminalBootstrapPending, true);
  assert.equal(Number(session._terminalRouteBootstrapSocketGeneration || 0), 0,
    'request send is not proof that the deferred server branch installed a route');
  assert.equal(syncCalls.length, 1, 'input ownership is re-derived and remains locked');
});

test('deferred liveness force-starts the live bootstrap after restore clears generic attach debt', () => {
  const sent = [];
  const context = {
    state: {
      _socketGeneration: 5,
      activeTab: 's1',
      ws: { readyState: 1, _ctmHelloReceived: true },
      sessions: new Map(),
    },
    WebSocket: { OPEN: 1 },
    window: {
      _terminalBootstrapClient: {
        request: (id, lastAppliedSeq, processGeneration, options) => ({
          type: 'terminal-bootstrap', id, lastAppliedSeq, processGeneration, ...options,
        }),
      },
    },
    send: message => { sent.push(message); return true; },
    clearTimeout: () => {},
    _shouldDeferTerminalRestoreForConversation: () => false,
    _armTerminalBootstrapAttemptDeadline: () => {},
    _clearTerminalBootstrapAttempt: () => { throw new Error('request should not fail'); },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    isSessionVisibleInSplit: () => false,
    _setSessionRestoreUiState: () => {},
    renderSessionList: () => {},
    _renderResumeChip: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    createRoot.functionSource('_terminalBootstrapRequired') + ';'
      + createRoot.functionSource('_terminalBootstrapRequestIsFocused') + ';'
      + createRoot.functionSource('_requestTerminalBootstrap') + ';'
      + createRoot.functionSource('_resolveTerminalBootstrapAwaitingLive') + ';'
      + 'this.resolveAwaitingLive = _resolveTerminalBootstrapAwaitingLive;',
    context,
  );
  const session = {
    _id: 's1',
    term: {},
    // Exact live regression: onSessionRestoreDeferred(starting=true) cleared this before
    // first-output and prompt-ready each tried to close the awaiting-live bridge.
    needsAttach: false,
    _terminalBootstrapAwaitingLive: { since: Date.now(), socketGeneration: 5 },
    _terminalBootstrapAwaitingLiveTimer: 91,
  };
  context.state.sessions.set('s1', session);

  assert.equal(context.resolveAwaitingLive('s1'), true);
  assert.deepEqual(sent.map(message => message.type), ['terminal-bootstrap'],
    'liveness owns a real second request, not a noop diagnostic');
  assert.equal(session._terminalBootstrapPending, true);
  assert.equal(session._terminalBootstrapAwaitingLive, null);
  assert.equal(Number(session._terminalRouteBootstrapSocketGeneration || 0), 0,
    'the follow-up remains input-locked until the live branch answers');
});

test('a valid current-socket bootstrap result is the first route-authority proof', async () => {
  const sent = [];
  const syncCalls = [];
  const session = {
    _id: 's1',
    term: {},
    _terminalBootstrapPending: true,
    _terminalBootstrapSocketGeneration: 5,
  };
  const context = {
    state: { _socketGeneration: 5, sessions: new Map([['s1', session]]) },
    window: {
      _terminalBootstrapClient: {
        acceptResult: () => 'apply-base',
        ackBase: (id, baseSeq) => ({ type: 'terminal-bootstrap-ack', id, baseSeq }),
      },
      TerminalProjectionWriteAdapter: { apply: async () => 'complete' },
    },
    TERMINAL_FULL_RESET_WITH_SCROLLBACK: '',
    _applyTerminalBootstrapGrid: () => true,
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('valid result must not retry'); },
    _seedTerminalBootstrapSequence: (s, wire) => { s._terminalBootstrapBaseSeq = wire.baseSeq; },
    _syncTerminalInputOwnership: (...args) => syncCalls.push(args),
    _resumeStateForSession: () => ({}),
    send: message => { sent.push(message); return true; },
  };
  vm.createContext(context);
  vm.runInContext(
    createRoot.functionSource('_terminalBootstrapWireResult') + ';'
      + createRoot.functionSource('_handleTerminalBootstrapResult').replace(/^function /, 'async function ') + ';'
      + 'this.handleResult = _handleTerminalBootstrapResult;',
    context,
  );

  await context.handleResult({
    type: 'terminal-bootstrap-result', id: 's1', mode: 'base', baseSeq: 17,
    cols: 120, rows: 30, ansi: 'ready',
  });

  assert.equal(session._terminalRouteBootstrapSocketGeneration, 5,
    'the result can only arrive after the live server branch installed the route');
  assert.equal(syncCalls.length, 1, 'composer ownership is re-derived from the proven route');
  assert.deepEqual(sent, [{ type: 'terminal-bootstrap-ack', id: 's1', baseSeq: 17 }]);
});

// mode:'keyframe' -> action 'apply-keyframe' -> the write payload is
// EXACTLY wire.ansi, never prefixed with TERMINAL_FULL_RESET_WITH_SCROLLBACK (the RIS+ESC[3J
// preamble that wipes a populated client buffer -- the defect this test exists to close).
test('a keyframe result applies wire.ansi with no reset preamble and never wipes buffer length', async () => {
  const sent = [];
  const applyCalls = [];
  const session = {
    _id: 's1',
    term: {},
    _terminalBootstrapPending: true,
    _terminalBootstrapSocketGeneration: 5,
  };
  const context = {
    state: { _socketGeneration: 5, sessions: new Map([['s1', session]]) },
    window: {
      _terminalBootstrapClient: {
        acceptResult: () => 'apply-keyframe',
        ackBase: (id, baseSeq) => ({ type: 'terminal-bootstrap-ack', id, baseSeq }),
      },
      TerminalProjectionWriteAdapter: {
        apply: async (s, payload) => { applyCalls.push(payload); return 'complete'; },
      },
    },
    TERMINAL_FULL_RESET_WITH_SCROLLBACK: '\x1bc\x1b[3J',
    _applyTerminalBootstrapGrid: () => true,
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('valid keyframe result must not retry'); },
    _seedTerminalBootstrapSequence: (s, wire) => { s._terminalBootstrapBaseSeq = wire.baseSeq; },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    send: message => { sent.push(message); return true; },
  };
  vm.createContext(context);
  vm.runInContext(
    createRoot.functionSource('_terminalBootstrapWireResult') + ';'
      + createRoot.functionSource('_handleTerminalBootstrapResult').replace(/^function /, 'async function ') + ';'
      + 'this.handleResult = _handleTerminalBootstrapResult;',
    context,
  );

  await context.handleResult({
    type: 'terminal-bootstrap-result', id: 's1', mode: 'keyframe', baseSeq: 17,
    cols: 120, rows: 30, ansi: '\x1b[1;1H\x1b[0mrepaint',
  });

  assert.deepEqual(applyCalls, ['\x1b[1;1H\x1b[0mrepaint'],
    'the keyframe payload must be exactly wire.ansi -- no RIS/ESC[3J preamble');
  assert.equal(applyCalls[0].includes('\x1bc'), false, 'no RIS');
  assert.equal(applyCalls[0].includes('\x1b[3J'), false, 'no scrollback clear');
  assert.deepEqual(sent, [{ type: 'terminal-bootstrap-ack', id: 's1', baseSeq: 17 }]);
});

// Live incident -- a fence left the
// apply supervisor poisoned with a candidate, so the re-bootstrap's base write went through
// scheduleTerminalMutation's mutationIsBlocked() gate and came back {executed:false,
// queued:false, reason:'recovery'} -> 'canceled', burning the retry budget forever. The fix is
// resetting the supervisor BEFORE the write -- proven here by a supervisor stub whose apply
// outcome depends on whether reset() already ran.
test('the base install resets the apply supervisor BEFORE the write, so a poisoned/candidate supervisor can never cancel it', async () => {
  const order = [];
  let resetCalled = false;
  const session = {
    _id: 's1', term: {}, _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5,
    _terminalApplySupervisor: {
      snapshot: () => (
        resetCalled
          ? { state: 'idle', generation: 4, candidatePresent: false }
          : { state: 'poisoned', generation: 3, candidatePresent: true }
      ),
      reset: (opts) => {
        order.push(['reset', opts]);
        resetCalled = true;
        return { state: 'idle', generation: 4, reason: opts?.reason };
      },
    },
  };
  const context = {
    state: { _socketGeneration: 5, sessions: new Map([['s1', session]]) },
    window: {
      _terminalBootstrapClient: {
        acceptResult: () => 'apply-base',
        ackBase: (id, baseSeq) => ({ type: 'terminal-bootstrap-ack', id, baseSeq }),
      },
      // Stands in for TerminalProjectionWriteAdapter.apply = _terminalRawWriteTracked's real
      // mutationIsBlocked()-gated scheduleTerminalMutation() outcome: 'canceled' while
      // poisoned/candidate-present, 'complete' once reset.
      TerminalProjectionWriteAdapter: {
        apply: async (s) => {
          const snap = s._terminalApplySupervisor.snapshot();
          order.push(['apply', snap.state]);
          return snap.state === 'poisoned' ? 'canceled' : 'complete';
        },
      },
    },
    TERMINAL_FULL_RESET_WITH_SCROLLBACK: '',
    _applyTerminalBootstrapGrid: () => true,
    _retryTerminalBootstrapAfterAckFailure: () => { throw new Error('a reset write must not retry'); },
    _seedTerminalBootstrapSequence: (s, wire) => { s._terminalBootstrapBaseSeq = wire.baseSeq; },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    send: () => true,
  };
  vm.createContext(context);
  vm.runInContext(
    createRoot.functionSource('_terminalBootstrapWireResult') + ';'
      + createRoot.functionSource('_handleTerminalBootstrapResult').replace(/^function /, 'async function ') + ';'
      + 'this.handleResult = _handleTerminalBootstrapResult;',
    context,
  );

  await context.handleResult({
    type: 'terminal-bootstrap-result', id: 's1', mode: 'base', baseSeq: 17,
    cols: 120, rows: 30, ansi: 'ready',
  });

  // JSON round-trip: opts is built inside the vm realm (different Object prototype).
  assert.deepEqual(JSON.parse(JSON.stringify(order[0])), ['reset', { reason: 'terminal-bootstrap' }],
    'the supervisor is reset BEFORE the write is attempted');
  assert.deepEqual(order[1], ['apply', 'idle'], 'the write sees an idle supervisor, not the poisoned one');
  assert.equal(session._terminalBootstrapLastWriteResult, 'complete');
});

// 'canceled'/'timeout' get their own bootstrap-failure reasons (write-canceled/
// write-timeout), not the catch-all 'ack-failed' -- these feed the rearm-reasons set.
test("a write result of 'canceled' or 'timeout' retries with reason 'write-canceled'/'write-timeout', not the catch-all 'ack-failed'", async () => {
  for (const [writeResult, expectedReason] of [['canceled', 'write-canceled'], ['timeout', 'write-timeout'], ['rejected', 'ack-failed']]) {
    const retryCalls = [];
    const session = {
      _id: 's1', term: {}, _terminalBootstrapPending: true, _terminalBootstrapSocketGeneration: 5,
    };
    const context = {
      state: { _socketGeneration: 5, sessions: new Map([['s1', session]]) },
      window: {
        _terminalBootstrapClient: { acceptResult: () => 'apply-base' },
        TerminalProjectionWriteAdapter: { apply: async () => writeResult },
      },
      TERMINAL_FULL_RESET_WITH_SCROLLBACK: '',
      _applyTerminalBootstrapGrid: () => true,
      _retryTerminalBootstrapAfterAckFailure: (s, wire, reason) => { retryCalls.push(reason); },
      _syncTerminalInputOwnership: () => {},
      _resumeStateForSession: () => ({}),
      send: () => true,
    };
    vm.createContext(context);
    vm.runInContext(
      createRoot.functionSource('_terminalBootstrapWireResult') + ';'
        + createRoot.functionSource('_handleTerminalBootstrapResult').replace(/^function /, 'async function ') + ';'
        + 'this.handleResult = _handleTerminalBootstrapResult;',
      context,
    );

    await context.handleResult({
      type: 'terminal-bootstrap-result', id: 's1', mode: 'base', baseSeq: 17,
      cols: 120, rows: 30, ansi: 'ready',
    });

    assert.deepEqual(retryCalls, [expectedReason], `write result '${writeResult}'`);
  }
});

test('every client-owned bootstrap attempt has one cleanup owner and a socket-fenced bounded deadline', () => {
  const clear = createRoot.functionSource('_clearTerminalBootstrapAttempt');
  const request = createRoot.functionSource('_requestTerminalBootstrap');
  const deadline = createRoot.functionSource('_armTerminalBootstrapAttemptDeadline');
  const retry = createRoot.functionSource('_retryTerminalBootstrapAfterAckFailure');
  assert.match(clear, /clearTimeout/);
  assert.match(clear, /_terminalBootstrapAttemptTimer/);
  assert.match(clear, /_terminalBootstrapPending = false/);
  assert.match(clear, /_terminalBootstrapRequestSocketGeneration = 0/);
  assert.match(clear, /_terminalRouteBootstrapSocketGeneration = 0/);
  assert.match(clear, /_terminalBootstrapClient\?\.cancel/);
  assert.match(clear, /_syncTerminalInputOwnership/);
  assert.match(request, /_armTerminalBootstrapAttemptDeadline/);
  assert.match(request, /_terminalBootstrapSocketGeneration/);
  assert.match(deadline, /_retryTerminalBootstrapAfterAckFailure/);
  assert.match(retry, /_clearTerminalBootstrapAttempt/);
  assert.match(retry, /_terminalBootstrapRetryable/);
  const runtime16 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
  const runtime18 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-18.js'), 'utf8')
  + fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-18-b.js'), 'utf8');
  const runtime21 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-21.js'), 'utf8');
  assert.match(runtime16, /disposition === 'applied'[\s\S]*_terminalBootstrapGridLeaseActive[\s\S]*_terminalBootstrapGridLease = null/);
  assert.match(runtime18,
    /function _queueTerminalActivationGridCorrection[\s\S]*_terminalBootstrapPending === true[\s\S]*typeof _terminalBootstrapGridLeaseActive === 'function'[\s\S]*_terminalBootstrapGridLeaseActive\(s\)/);
  assert.match(runtime21, /function _fitTerminalPreservingViewport[\s\S]*_terminalBootstrapGridLeaseActive\(s\)/);
});
