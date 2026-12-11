'use strict';

// Boot gates (a blank tab must paint first, then recover):
// pins the "no unbounded await gates first render" contract — loadPrefs' bounded
// timeout+resolve shape, the _awaitPrefsBounded race at the onSessionsList await
// site, refreshStreamStatuses' unconditional deadline, the onSessionsList
// rejection-visibility handler, and the restart-overlay unconditional backstop
// — plus the CTM_BOOT_GATE_BOUNDS kill switch. Slices a contiguous function block out of
// index.html and drives it with mocked collaborators, and uses the require-under-Node pattern
// already used by tests/stream-view-fingerprint-telemetry.test.js for stream-view.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const PromptOutbox = require('../public/js/prompt-outbox');
const PromptSubmissionClient = require('../public/js/prompt-submission-client');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const ClientErrorSink = require('../public/js/client-error-sink');
const { extractFunctionSource } = require('./helpers/source-slice');

const indexHtmlPath = path.join(__dirname, '..', 'public', 'index.html');
const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');

function sliceIndexHtml(startMarker, endMarker) {
  const start = indexHtml.indexOf(startMarker);
  assert.ok(start > 0, `expected to find start marker: ${startMarker}`);
  const end = indexHtml.indexOf(endMarker, start);
  assert.ok(end > start, `expected to find end marker: ${endMarker}`);
  return indexHtml.slice(start, end);
}

// --- loadPrefs (bounded timeout + resolve-shaped failure) --------------------------

async function loadLoadPrefsHelpers(overrides = {}) {
  const src = sliceIndexHtml(
    'function showPrefsLoadError(error) {',
    '// --- Cross-browser UI prefs sync ---',
  );
  const timers = [];
  let timerId = 0;
  const elements = new Map();
  function el(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        classList: { add() {}, remove() {}, contains() { return false; } },
        querySelector: () => null,
        disabled: false,
        textContent: '',
      });
    }
    return elements.get(id);
  }
  const window = {
    CTM_BOOT_GATE_BOUNDS: overrides.boundsFlag,
    location: { origin: 'https://boot-gates.example' }, crypto: webcrypto,
    CTMPromptOutboxFactory: PromptOutbox,
    PromptSubmissionClient,
    CTMNetReliability: { delayFor: () => 0 },
    _ctmPromptOutboxTrayIds: new Set(),
    toast() {},
    MemdaSession: {},
  };
  const auth = { authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'boot-gates-owner', ownerGeneration: 6 };
  const scope = PrivateStateScope.createPrivateStateScope({
    fetch: async url => url === '/api/auth/identity'
      ? { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, instanceId: 'boot-gates-instance', identity: { instanceId: 'boot-gates-instance' } } }) }
      : { ok: true, status: 200, json: async () => ({ auth }) },
    location: window.location, crypto: webcrypto, storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => async () => null },
    scopeApi: { createPrivateStateScope: () => scope },
  });
  const lease = overrides.prepare === false ? null : await runtime.prepare();
  const context = {
    window,
    _rootPrivateRuntime: runtime,
    _isRootPrivateLeaseCurrent: candidate => runtime.isCurrent(candidate),
    state: { token: 'tok', _prefsLoadError: '' },
    document: { documentElement: { dataset: { themeMode: 'dark', theme: 'dark' } }, getElementById: (id) => el(id) },
    localStorage: { getItem: () => null, removeItem: () => {} },
    pinnedSessionIds: overrides.pinnedSessionIds || ['already-has-one'],
    savePinnedSessions: () => {},
    initThemePreferenceControl: () => {},
    initResumeModeControl: () => {},
    initAgentWebRunningSendModeControl: () => {},
    renderSessionList: () => {},
    AbortController: typeof AbortController !== 'undefined' ? AbortController : undefined,
    fetch: overrides.fetch,
    setTimeout: (fn, ms) => { const id = ++timerId; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: (id) => { const entry = timers.find((t) => t.id === id); if (entry) entry.cleared = true; },
    console,
    initThemePreferenceControl() {}, initResumeModeControl() {}, initAgentWebRunningSendModeControl() {},
    updateThemePreferenceControl() {}, applyThemePreference() {},
    sanitizeResumeMode: value => value || 'default', updateResumeModeControl() {},
    sanitizeAgentWebRunningSendMode: value => value || 'default', updateAgentWebRunningSendModeControl() {},
    normalizeActiveProjectCollapsedKeys: value => value,
    renderSessionList() {},
  };
  vm.createContext(context);
  vm.runInContext(src, context, { filename: 'index.html#load-prefs' });
  return { context, timers, el, runtime, lease };
}

function neverSettlingAbortableFetch() {
  return (url, init) => new Promise((resolve, reject) => {
    const signal = init && init.signal;
    if (signal) {
      signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }
    // otherwise never settles
  });
}

test('loadPrefs arms a 4s abort timer by default and resolves a defaults-shaped result once it fires', async () => {
  const { context, timers, lease } = await loadLoadPrefsHelpers({ fetch: neverSettlingAbortableFetch() });
  const resultPromise = context.loadPrefs({ lease });
  assert.equal(timers.length, 1, 'expected exactly one abort timer armed');
  assert.equal(timers[0].ms, 4000, 'default timeoutMs must be 4000');
  timers[0].fn(); // simulate the deadline firing
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.defaults, true);
});

test('loadPrefs honors a timeoutMs override (above the 500ms floor) and never hangs', async () => {
  const { context, timers, lease } = await loadLoadPrefsHelpers({ fetch: neverSettlingAbortableFetch() });
  const resultPromise = context.loadPrefs({ timeoutMs: 1200, lease });
  assert.equal(timers[0].ms, 1200);
  timers[0].fn();
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.defaults, true);
});

test('loadPrefs: a sub-floor timeoutMs is clamped to a 500ms minimum, not silently unbounded', async () => {
  const { context, timers, lease } = await loadLoadPrefsHelpers({ fetch: neverSettlingAbortableFetch() });
  context.loadPrefs({ timeoutMs: 10, lease });
  assert.equal(timers[0].ms, 500);
});

test('root lease required: unprepared and retired loadPrefs calls fetch nothing and arm no abort timer', async () => {
  let requests = 0;
  const fixture = await loadLoadPrefsHelpers({ prepare: false, fetch: async () => { requests += 1; return { ok: true, json: async () => ({}) }; } });
  const unprepared = await fixture.context.loadPrefs();
  assert.equal(unprepared.ok, false);
  assert.equal(unprepared.paused, true);
  assert.equal(requests, 0);
  assert.equal(fixture.timers.length, 0);
  const lease = await fixture.runtime.prepare();
  fixture.runtime.retire();
  const stale = await fixture.context.loadPrefs({ lease });
  assert.equal(stale.ok, false);
  assert.equal(stale.paused, true);
  assert.equal(requests, 0);
  assert.equal(fixture.timers.length, 0);
});

test('on failure loadPrefs shows the prefs-load-error affordance and schedules exactly one background retry', async () => {
  const { context, timers, lease } = await loadLoadPrefsHelpers({ fetch: neverSettlingAbortableFetch() });
  const resultPromise = context.loadPrefs({ timeoutMs: 500, lease });
  timers.find((t) => t.ms === 500).fn();
  await resultPromise;
  assert.ok(context.state._prefsLoadError, 'showPrefsLoadError must have recorded an error message');
  const backgroundTimersBefore = timers.filter((t) => t.ms === 10000).length;
  assert.equal(backgroundTimersBefore, 1, 'expected exactly one background-retry timer scheduled');
  // A second failure must not arm a second background-retry timer.
  const secondResult = context.loadPrefs({ timeoutMs: 500, lease });
  timers.filter((t) => t.ms === 500)[1].fn();
  await secondResult;
  const backgroundTimersAfter = timers.filter((t) => t.ms === 10000).length;
  assert.equal(backgroundTimersAfter, 1, 'a second failure must not schedule a second background retry');
});

test('kill switch: CTM_BOOT_GATE_BOUNDS === false reverts loadPrefs to the unbounded/throw legacy behavior', async () => {
  const { context, timers, lease } = await loadLoadPrefsHelpers({
    boundsFlag: false,
    fetch: () => new Promise(() => {}), // never settles; no AbortController wired in legacy mode
  });
  assert.equal(timers.length, 0, 'legacy mode must not arm any abort timer');
  let threw = false;
  const raced = Promise.race([
    context.loadPrefs({ lease }).catch(() => { threw = true; }),
    new Promise((resolve) => setImmediate(resolve)),
  ]);
  await raced;
  // Legacy mode makes an unbounded fetch that never settles — loadPrefs() itself must
  // still be pending (neither resolved nor rejected) after a macrotask tick.
  assert.equal(threw, false, 'legacy mode must not synchronously resolve/reject a hung fetch');
});

// --- _awaitPrefsBounded (the race at the onSessionsList await site) ----------------

function loadAwaitPrefsBoundedHelper(overrides = {}) {
  const src = sliceIndexHtml(
    'function _awaitPrefsBounded(prefsPromise, timeoutMs) {',
    '// Rejection visibility:',
  );
  const timers = [];
  let timerId = 0;
  const context = {
    window: { CTM_BOOT_GATE_BOUNDS: overrides.boundsFlag },
    setTimeout: (fn, ms) => { const id = ++timerId; timers.push({ id, fn, ms }); return id; },
    console,
  };
  vm.createContext(context);
  vm.runInContext(src, context, { filename: 'index.html#await-prefs-bounded' });
  return { context, timers };
}

test('race helper: a hung prefs promise does not prevent code after the await from running', async () => {
  const { context, timers } = loadAwaitPrefsBoundedHelper();
  const neverSettles = new Promise(() => {});
  const raced = context._awaitPrefsBounded(neverSettles, 4500);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 4500);
  timers[0].fn();
  const result = await raced;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'race-timeout');
});

test('race helper: a promise that resolves before the deadline wins the race normally', async () => {
  const { context } = loadAwaitPrefsBoundedHelper();
  const result = await context._awaitPrefsBounded(Promise.resolve({ ok: true }), 4500);
  assert.deepEqual(result, { ok: true });
});

test('kill switch: CTM_BOOT_GATE_BOUNDS === false makes _awaitPrefsBounded pass the promise through unraced', () => {
  const { context, timers } = loadAwaitPrefsBoundedHelper({ boundsFlag: false });
  const neverSettles = new Promise(() => {});
  const returned = context._awaitPrefsBounded(neverSettles, 4500);
  assert.equal(returned, neverSettles, 'legacy mode must return the exact same promise, unwrapped');
  assert.equal(timers.length, 0, 'legacy mode must not arm a race timer');
});

// --- _handleSessionsListRejection (onSessionsList rejection visibility) ------------

function loadHandleSessionsListRejectionHelper(overrides = {}) {
  const src = sliceIndexHtml(
    'function _handleSessionsListRejection(error) {',
    'function _renderSessionsListProjection() {',
  );
  const calls = { clientErrorReports: [], toasts: [], renderProjectionCalls: 0, consoleErrors: [] };
  // the REAL sink, so report() returns its { first, count, fingerprint } verdict.
  const sink = ClientErrorSink.createClientErrorSink({ console: { warn() {} } });
  const report = overrides.reportThrows
    ? () => { throw new Error('sink not initialized'); }
    : (scope, error, details) => { calls.clientErrorReports.push({ scope, error, details }); return sink.report(scope, error, details); };
  const context = {
    window: { ClientErrors: { report } },
    showToast: (message, color, duration) => { calls.toasts.push({ message, color, duration }); },
    _renderSessionsListProjection: () => {
      calls.renderProjectionCalls += 1;
      if (overrides.renderThrows) throw new Error('render also failed');
    },
    console: { error: (...args) => calls.consoleErrors.push(args), warn: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(src, context, { filename: 'index.html#sessions-list-rejection' });
  return { context, calls };
}

test('a rejecting onSessionsList body triggers the fallback render + error report', () => {
  const { context, calls } = loadHandleSessionsListRejectionHelper();
  const err = new Error('boom');
  context._handleSessionsListRejection(err);
  assert.equal(calls.clientErrorReports.length, 1);
  assert.equal(calls.clientErrorReports[0].scope, 'sessions-list-handler');
  assert.equal(calls.clientErrorReports[0].error, err);
  assert.equal(calls.toasts.length, 1, 'the failure must be visible via a toast, not silent');
  assert.equal(calls.renderProjectionCalls, 1, 'a fallback render must still be attempted');
  assert.ok(calls.consoleErrors.length >= 1);
});

test('the rejection handler never throws, even when the fallback render itself throws', () => {
  const { context, calls } = loadHandleSessionsListRejectionHelper({ renderThrows: true });
  assert.doesNotThrow(() => context._handleSessionsListRejection(new Error('boom')));
  assert.equal(calls.renderProjectionCalls, 1);
});

// Console dedupe: a failure
// that repeats on every list frame printed one console.error per pass.
test('10 rejections with the same error print exactly one console.error line (gated on report().first)', () => {
  const { context, calls } = loadHandleSessionsListRejectionHelper();
  for (let pass = 0; pass < 10; pass += 1) {
    context._handleSessionsListRejection(new ReferenceError('FitAddon is not defined'));
  }
  assert.equal(calls.consoleErrors.length, 1, 'exactly one console line for 10 identical rejections');
  assert.match(String(calls.consoleErrors[0][0]), /onSessionsList rejected/);
  assert.equal(calls.clientErrorReports.length, 10, 'every rejection is still counted by the sink');
  assert.equal(calls.renderProjectionCalls, 10, 'every rejection still runs the fallback render');
  context._handleSessionsListRejection(new TypeError('a different failure'));
  assert.equal(calls.consoleErrors.length, 2, 'a new fingerprint prints its own first line');
});

test('a throwing sink still prints the console line (the failure is never silent)', () => {
  const { context, calls } = loadHandleSessionsListRejectionHelper({ reportThrows: true });
  assert.doesNotThrow(() => context._handleSessionsListRejection(new Error('boom')));
  assert.equal(calls.consoleErrors.length, 1);
  assert.equal(calls.renderProjectionCalls, 1);
});

// Wake path: the wake path awaited onSessionsList inside
// queueOwnedWakeBatch, whose try/finally has no catch — a throw skipped the render callback and never
// reached the rejection handler. Harness: the REAL _runWakeStatusStage and _handleSessionsListRejection
// from index.html, driven through the REAL root runtime's queueOwnedWakeBatch.
test('a throwing onSessionsList on the wake path reaches _handleSessionsListRejection', async () => {
  const { runtime, lease, context: prefsContext } = await loadLoadPrefsHelpers();
  const socket = {};
  prefsContext.window._ws = socket;
  const wakeState = { stage: 'status' };
  const state = { _wakeState: wakeState, _wakeManifest: { sessionListPayload: { sessions: [{ id: 'row-1' }] } },
    ws: socket, _wakeBatching: false, sessions: new Map(), activeTab: null };
  const wakeLifetime = runtime.createWakeLifetime(state, () => state.ws);
  assert.ok(wakeLifetime.capture(wakeState, lease, socket), 'the wake owner is captured');
  const queued = [];
  const effects = { reports: [], toasts: 0, projections: 0, chrome: 0, consoleErrors: 0 };
  const listError = new ReferenceError('FitAddon is not defined');
  const context = {
    state,
    window: { ...prefsContext.window, ClientErrors: { report: (scope, error) => { effects.reports.push({ scope, error }); return { first: true }; } } },
    console: { error: () => { effects.consoleErrors += 1; } },
    _rootPrivateRuntime: runtime,
    _rootWakeLifetime: wakeLifetime,
    AwayWakeClient: { STAGES: { STATUS: 'status' }, normalizeWakeDigest: () => ({ events: [], fullResync: false, bulkDirty: false }) },
    _queueWakeIdleTask: (task) => queued.push(task),
    _requestWakeIdleCallback: (callback) => callback(),
    onSessionsList: async () => { throw listError; },
    showToast: () => { effects.toasts += 1; },
    _renderSessionsListProjection: () => { effects.projections += 1; },
    renderSessionStatusChrome: () => { effects.chrome += 1; },
    currentActiveSort: 'manual',
    scheduleStandupRefresh() {},
    loadRecentSessions: async () => {},
    _promptScanCache: {},
    _ctmCodexPromptViewportAnalysisCooperative: async () => {},
    refreshSessionPrompts: async () => {},
    _redriveWakeDirtyStreams() {},
    performance: { now: () => 0 },
  };
  vm.createContext(context);
  const sources = ['_runWakeStatusStage', '_handleSessionsListRejection']
    .map((name) => extractFunctionSource(indexHtml, name, { kind: 'function', sourcePath: indexHtmlPath }).text);
  vm.runInContext(`${sources.join('\n')}\nthis.runStage = _runWakeStatusStage;`, context, { filename: 'index.html#wake-status' });
  context.runStage();
  assert.ok(queued.length >= 1, 'the wake batch was queued');
  await queued.shift()();
  assert.deepEqual(effects.reports.map((report) => report.scope), ['sessions-list-handler'],
    'the wake-path throw is reported through the rejection handler');
  assert.equal(effects.reports[0].error, listError);
  assert.equal(effects.toasts, 1, 'the rejection handler’s toast is shown');
  assert.ok(effects.projections >= 1, 'the fallback projection render ran');
  assert.equal(effects.consoleErrors, 1);
  assert.equal(state._wakeBatching, false, 'the batch flag is still released by the runtime’s finally');
});

// --- rejection wiring: the dispatch case still resolves the barrier on rejection --------------

test('wiring: sessions dispatch delegates rejection and barrier settlement to the root runtime', async () => {
  const caseSrc = sliceIndexHtml("case 'sessions': {", "case 'session-restore-deferred':");
  assert.match(caseSrc, /settleSessionsListOperation\(\s*listDone, ownsRoot, _handleSessionsListRejection, resolveSessionsListBarrier,/);
  const { context } = await loadLoadPrefsHelpers();
  const settled = context._rootPrivateRuntime.settleSessionsListOperation;
  const effects = [];
  let barrierCount = 0;
  const staleError = new Error('A-private-sessions-sentinel');
  const staleResult = await settled(Promise.reject(staleError), () => false,
    error => effects.push(error), () => { barrierCount += 1; });
  assert.equal(staleResult, false);
  assert.deepEqual(effects, [], 'a stale rejected list cannot surface its A-private error under B');
  assert.equal(barrierCount, 1, 'the startup barrier still settles on rejection');

  const currentError = new Error('current sessions failure');
  const currentResult = await settled(Promise.reject(currentError), () => true,
    error => effects.push(error), () => { barrierCount += 1; });
  assert.equal(currentResult, false);
  assert.deepEqual(effects, [currentError]);
  assert.equal(barrierCount, 2);
});

// --- refreshStreamStatuses / _boundedStreamStatusResult (unconditional deadline) ---

let SV;
test('stream-view setup: stream-view.js loads under Node', () => {
  if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;
  SV = require(path.resolve(__dirname, '..', 'public', 'js', 'stream-view.js'));
  assert.equal(typeof SV._boundedStreamStatusResult, 'function');
  assert.equal(typeof SV.refreshStreamStatuses, 'function');
});

test('_boundedStreamStatusResult resolves false at the deadline even though the wrapped promise never settles', async (t) => {
  // Mock the timer instead of asserting a wall-clock upper bound: this proves the deadline
  // fired (the promise resolved false once the mocked 20ms timer was ticked), not merely
  // that the real clock happened to be fast enough this run.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const neverSettles = new Promise(() => {});
  const resultPromise = SV._boundedStreamStatusResult(neverSettles, { timeoutMs: 20 });
  t.mock.timers.tick(20);
  const result = await resultPromise;
  assert.equal(result, false);
});

test('stream status: a promise that settles before the deadline wins the race normally', async () => {
  const result = await SV._boundedStreamStatusResult(Promise.resolve(true), { timeoutMs: 3000 });
  assert.equal(result, true);
});

test('kill switch: CTM_BOOT_GATE_BOUNDS === false makes _boundedStreamStatusResult pass the promise through unraced', async () => {
  globalThis.window.CTM_BOOT_GATE_BOUNDS = false;
  try {
    const p = Promise.resolve('real-value');
    const result = await SV._boundedStreamStatusResult(p, { timeoutMs: 20 });
    assert.equal(result, 'real-value');
  } finally {
    delete globalThis.window.CTM_BOOT_GATE_BOUNDS;
  }
});

// --- overlayBackstopDecision (pure) + _dismissRestartOverlayWithBanner -----------

function loadOverlayBackstopDecision() {
  const src = sliceIndexHtml(
    'function overlayBackstopDecision({ shownAt, now, stillActive }) {',
    'function _dismissRestartOverlayWithBanner() {',
  );
  const context = {};
  vm.createContext(context);
  vm.runInContext(src, context, { filename: 'index.html#overlay-backstop-decision' });
  return context.overlayBackstopDecision;
}

test('overlayBackstopDecision waits before 20s and before the overlay is inactive', () => {
  const decide = loadOverlayBackstopDecision();
  assert.equal(decide({ shownAt: 0, now: 19999, stillActive: true }), 'wait');
  assert.equal(decide({ shownAt: 0, now: 25000, stillActive: false }), 'wait');
});

test('overlayBackstopDecision dismisses-with-banner at/after 20s while still active', () => {
  const decide = loadOverlayBackstopDecision();
  assert.equal(decide({ shownAt: 0, now: 20000, stillActive: true }), 'dismiss-with-banner');
  assert.equal(decide({ shownAt: 1000, now: 25000, stillActive: true }), 'dismiss-with-banner');
});

function loadDismissRestartOverlayWithBannerHelper() {
  const src = sliceIndexHtml(
    'function _dismissRestartOverlayWithBanner() {',
    '// Helper: apply saved tab order',
  );
  const overlayEl = {
    _active: true,
    classList: {
      remove(cls) { if (cls === 'active') overlayEl._active = false; },
      add(cls) { if (cls === 'active') overlayEl._active = true; },
      contains(cls) { return cls === 'active' && overlayEl._active; },
    },
  };
  const calls = { toasts: [] };
  const context = {
    document: { getElementById: (id) => (id === 'reconnect-overlay' ? overlayEl : null) },
    _renderSessionTransportStatus: (snapshot) => {
      if (snapshot.state === 'READY') overlayEl.classList.remove('active');
    },
    showToast: (message, color, duration) => calls.toasts.push({ message, color, duration }),
    console,
  };
  vm.createContext(context);
  vm.runInContext(src, context, { filename: 'index.html#dismiss-restart-overlay-with-banner' });
  return { context, overlayEl, calls };
}

test('_dismissRestartOverlayWithBanner hides the full-viewport cover and shows a dismissible toast', () => {
  const { context, overlayEl, calls } = loadDismissRestartOverlayWithBannerHelper();
  context._dismissRestartOverlayWithBanner();
  assert.equal(overlayEl._active, false, 'the full-viewport overlay must be hidden');
  assert.equal(calls.toasts.length, 1);
  assert.match(calls.toasts[0].message, /still loading/i);
});

// --- backstop wiring: the post-restart boot block arms the 20s backstop --------------------

function loadRestartOverlayBootBlock(overrides = {}) {
  const decisionSrc = sliceIndexHtml(
    'function overlayBackstopDecision({ shownAt, now, stillActive }) {',
    'function _dismissRestartOverlayWithBanner() {',
  );
  const bootSrc = sliceIndexHtml(
    'let _postRestartMarker = false;',
    'captureInitialSessionHashIntent();',
  );
  const timers = [];
  let timerId = 0;
  let fakeNow = 1_000_000;
  const overlayEl = {
    _active: false,
    classList: {
      add(cls) { if (cls === 'active') overlayEl._active = true; },
      remove(cls) { if (cls === 'active') overlayEl._active = false; },
      contains(cls) { return cls === 'active' && overlayEl._active; },
    },
    textContent: '',
  };
  const els = { 'reconnect-overlay': overlayEl, 'reconnect-msg': { textContent: '' } };
  const calls = { dismissWithBanner: 0 };
  const context = {
    sessionStorage: {
      _store: { ctm_restarting: overrides.restarting !== false ? '1' : undefined },
      getItem(k) { return this._store[k] === undefined ? null : this._store[k]; },
      removeItem(k) { delete this._store[k]; },
    },
    state: {},
    document: { getElementById: (id) => els[id] },
    window: { CTM_BOOT_GATE_BOUNDS: overrides.boundsFlag },
    setTimeout: (fn, ms) => { const id = ++timerId; timers.push({ id, fn, ms }); return id; },
    clearTimeout: () => {},
    Date: { now: () => fakeNow },
    console,
    captureInitialSessionHashIntent: () => {},
    _renderSessionTransportStatus: (snapshot) => {
      if (snapshot.state === 'CONNECTING') overlayEl.classList.add('active');
      if (snapshot.state === 'READY') overlayEl.classList.remove('active');
    },
    _dismissRestartOverlayWithBanner: () => { calls.dismissWithBanner += 1; },
  };
  vm.createContext(context);
  vm.runInContext(`${decisionSrc}\n${bootSrc}`, context, { filename: 'index.html#restart-overlay-boot' });
  return { context, timers, overlayEl, calls, setNow: (ms) => { fakeNow = ms; } };
}

test('backstop wiring: post-restart boot arms both the 30s readyTimeout and the 20s backstop', () => {
  const { timers } = loadRestartOverlayBootBlock();
  const ms = timers.map((t) => t.ms).sort((a, b) => a - b);
  assert.deepEqual(ms, [20000, 30000]);
});

test('backstop wiring: firing the 20s backstop while still active dismisses with a banner', () => {
  const { timers, overlayEl, calls, setNow } = loadRestartOverlayBootBlock();
  assert.ok(overlayEl._active, 'overlay must be armed active at boot');
  const backstop = timers.find((t) => t.ms === 20000);
  setNow(1_000_000 + 20000);
  backstop.fn();
  assert.equal(calls.dismissWithBanner, 1);
});

test('backstop wiring: firing the 20s backstop after the overlay was already dismissed elsewhere is a no-op', () => {
  const { timers, overlayEl, calls, setNow } = loadRestartOverlayBootBlock();
  overlayEl.classList.remove('active'); // e.g. server-ready arrived first
  const backstop = timers.find((t) => t.ms === 20000);
  setNow(1_000_000 + 20000);
  backstop.fn();
  assert.equal(calls.dismissWithBanner, 0);
});

test('kill switch: CTM_BOOT_GATE_BOUNDS === false does not arm the 20s backstop (30s readyTimeout unaffected)', () => {
  const { timers } = loadRestartOverlayBootBlock({ boundsFlag: false });
  const ms = timers.map((t) => t.ms).sort((a, b) => a - b);
  assert.deepEqual(ms, [30000], 'legacy mode: only the pre-existing 30s safety timeout, no new backstop');
});

// --- transient callbacks request recovery, terminal callbacks stay terminal ------

test('recovery wiring: only the transient owner/device callbacks request recovery', () => {
  const recoverable = indexHtml.match(/_rootPrivateRuntime\?\.invalidate\?\.\(\{\s*recover:\s*true\s*\}\)/g) || [];
  // the third site is the silent local
  // browser claim -- it recovers ONLY after the server answered claimed === true, never on refusal.
  assert.equal(recoverable.length, 3, 'onDeviceRetryableFailure, onRetryableFailure and a successful local browser claim');
  const claimPath = sliceIndexHtml('function _showDesktopPairingRequired() {', 'function _showDesktopDeviceAuthRequired(');
  assert.match(claimPath, /r\.claimed === true\) \{ _rootPrivateRuntime\?\.invalidate\?\.\(\{ recover: true \}\)/);
  assert.equal((claimPath.match(/recover: true/g) || []).length, 1);
  const deviceCallback = sliceIndexHtml('onDeviceRetryableFailure: () => {', 'onAuthRequired: ({ code }) => {');
  assert.match(deviceCallback, /invalidate\?\.\(\{ recover: true \}\)/);
  const retryCallback = sliceIndexHtml('onRetryableFailure: ({ code }) => {', 'onLogoutError: ({ code }) => {');
  assert.match(retryCallback, /invalidate\?\.\(\{ recover: true \}\)/);
  // The three terminal callbacks keep the plain, non-recovering invalidate -- onAuthRequired and
  // onPairingRequired through the ONE shared teardown helper, onLogout inline.
  for (const [start, end] of [
    ['onAuthRequired: ({ code }) => {', 'onRetryableFailure: ({ code }) => {'],
    ['onLogout: () => {', '});'],
  ]) {
    const block = sliceIndexHtml(start, end);
    assert.match(block, /_rootPrivateRuntime\?\.invalidate\?\.\(\);|_desktopOwnerAuthTeardown\(/);
    assert.doesNotMatch(block, /recover: true/);
  }
  // The helper the two owner-auth callbacks share is the one place that plain, non-recovering
  // invalidate now lives, so the guarantee above is not merely moved out of sight.
  const teardown = sliceIndexHtml('function _desktopOwnerAuthTeardown(reason) {', 'window.DesktopOwnerAccess.configure({');
  assert.match(teardown, /_rootPrivateRuntime\?\.invalidate\?\.\(\);/);
  assert.doesNotMatch(teardown, /recover: true/);
});

test('startBootstrap cancels a queued automatic retry so preparation is single-owner', async () => {
  const values = new Map();
  const storage = {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  let outage = false;
  const timers = new Map();
  let timerSeq = 0;
  let connects = 0;
  const reads = { inFlight: 0, max: 0 };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'retry-boot-gates-owner', ownerGeneration: 2 };
  const rawFetch = async url => {
    reads.inFlight += 1;
    reads.max = Math.max(reads.max, reads.inFlight);
    try {
      await Promise.resolve();
      // Reconnect-storm fix: a verification
      // read that ends with NO response (status 0) no longer retires the scope, so a queued
      // automatic retry is seeded here with a RESPONSE-BEARING transient failure on the
      // identity read — which still retires the scope and asks the runtime for exactly one
      // recovery. The single-owner guarantee this test proves is unchanged.
      //
      // The status is 502, not 503: an image-upload hard rule (unverified is not
      // stale) has the desktop scope opt into `transientVerifyKeepsReady`, so an ANSWERED
      // 503/429 now fails the operation while the scope stays ready and queues nothing
      // (tests/ctm-uploader-authority.test.js). Every other 5xx still reaches rejectFor
      // and is the transient trigger that retires + queues here (private-state-scope.js:875-879).
      if (outage) return { ok: false, status: 502, headers: { get: () => null }, json: async () => ({ ok: false, error: 'unavailable' }) };
      return url === '/api/auth/identity'
        ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner,
          manifest: { ok: true, instanceId: 'retry-boot-instance', identity: { instanceId: 'retry-boot-instance' } } }) }
        : { ok: true, status: 200, json: async () => ({ auth: owner }) };
    } finally {
      reads.inFlight -= 1;
    }
  };
  const state = { sessions: new Map(), tabOrder: [] };
  const window = {
    location: { origin: 'https://retry-boot-gates.example' }, crypto: webcrypto, localStorage: storage,
    console, WebSocket: { CLOSING: 2, OPEN: 1, CLOSED: 3 }, document: { getElementById: () => null },
    CTMPromptOutboxFactory: PromptOutbox, PromptSubmissionClient,
    CTMNetReliability: { delayFor: () => 0 }, _ctmPromptOutboxTrayIds: new Set(), toast() {}, MemdaSession: {},
    setTimeout(fn, ms) { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    scopeApi: PrivateStateScope,
    desktopAccess: {
      prepareDesktopAccess: async () => ({ mode: 'owner' }),
      getRawFetch: () => rawFetch,
      isMutationBlocked: () => false,
    },
    rootResources: { state, getTimers: () => [], stopReconnect() {} },
    bootstrap: {
      state,
      loadPrefs: async () => {},
      startClientHealth: async () => {},
      connect: () => { connects += 1; },
    },
  });
  const lease = await runtime.prepare();
  outage = true;
  assert.equal(await runtime.verifyCurrent(lease), false);
  assert.equal(timers.size, 1, 'the transient verification owns one queued retry');
  outage = false;
  const staleTimer = Array.from(timers.values())[0];
  assert.ok(staleTimer, 'the transient verification holds one queued retry');
  const boot = runtime.startBootstrap();
  await Promise.all([boot.ready, boot.clientHealth]);
  await boot.prefs;
  assert.equal(timers.size, 0, 'startBootstrap takes ownership and cancels the queued automatic retry');
  // Force-running the canceled callback must be inert: it cannot start a second
  // preparation, connect, or reschedule. Await its real return, not a turn count.
  assert.equal(await staleTimer.fn(), undefined, 'the canceled timer callback is refused');
  assert.equal(connects, 1, 'exactly one connect happens across automatic and start preparation');
  assert.equal(timers.size, 0, 'the refused callback schedules nothing');
  assert.equal(reads.max, 1, 'the canceled automatic retry never overlaps a live startBootstrap read');
});

// A 429 backoff must GROW across recoveries that reach connect
// (a change that dropped it with the recovery record would livelock against the refill).
function rateLimitHarness({ random, retryAfterMs } = {}) {
  const values = new Map();
  const storage = {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const clock = { now: 1_000_000 };
  const harness = { limited: false, connects: 0, clock, timers: new Map() };
  let timerSeq = 0;
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'rl-owner', ownerGeneration: 2 };
  const rawFetch = async url => {
    await Promise.resolve();
    if (harness.limited) {
      // `Retry-After: 0` when the test does not name one: the scope's own identity-read backpressure
      // (private-state-scope.js:709-715) is someone else's contract, so a zero delay keeps this
      // harness's own concern — the RUNTIME's 429 backoff — from paying a real inline wait per retry.
      return { ok: false, status: 429, headers: { get: () => (retryAfterMs ? String(retryAfterMs / 1000) : '0') },
        json: async () => ({ ok: false, error: 'rate_limited' }) };
    }
    return url === '/api/auth/identity'
      ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner,
        manifest: { ok: true, instanceId: 'rl-instance', identity: { instanceId: 'rl-instance' } } }) }
      : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  };
  const state = { sessions: new Map(), tabOrder: [] };
  const window = {
    location: { origin: 'https://rl.example' }, crypto: webcrypto, localStorage: storage,
    console, WebSocket: { CLOSING: 2, OPEN: 1, CLOSED: 3 }, document: { getElementById: () => null },
    CTMPromptOutboxFactory: PromptOutbox, PromptSubmissionClient,
    CTMNetReliability: { delayFor: () => 0 }, _ctmPromptOutboxTrayIds: new Set(), toast() {}, MemdaSession: {},
    setTimeout(fn, ms) { const id = ++timerSeq; harness.timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { harness.timers.delete(id); },
  };
  harness.runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    scopeApi: PrivateStateScope,
    now: () => clock.now,
    random: () => random,
    desktopAccess: {
      prepareDesktopAccess: async () => ({ mode: 'owner' }),
      getRawFetch: () => rawFetch,
      isMutationBlocked: () => false,
    },
    rootResources: { state, getTimers: () => [], stopReconnect() {} },
    bootstrap: { state, loadPrefs: async () => {}, startClientHealth: async () => {}, connect: () => { harness.connects += 1; } },
  });
  // One 429-caused recovery: a rate-limited PREPARATION read stamps the scope 429 and schedules the
  // delay; then the bucket refills and the recovery runs to connect (which drops the recovery record).
  // The trigger is a preparation, not a verification: the desktop scope opts into
  // `transientVerifyKeepsReady` (an unverified image upload is not stale), so
  // a verify-time 429/503 fails the operation while the scope stays ready and defers to the caller's
  // own retry loop — it never reaches the runtime's one recovery owner. Every other route (a
  // preparation read, or any other 5xx) still retires and queues here (root-private-state-runtime.js:352).
  harness.limitedRecovery = async () => {
    harness.limited = true;
    assert.equal(await harness.runtime.prepare(), null, 'the 429 preparation read yields no lease');
    assert.equal(harness.timers.size, 1, 'exactly one recovery is queued');
    const [retry] = Array.from(harness.timers.values());
    harness.limited = false;
    harness.timers.clear();
    const before = harness.connects;
    await retry.fn();
    assert.equal(harness.connects, before + 1, 'the recovery reached connect');
    return retry.ms;
  };
  return harness;
}

test('429 recovery delays grow 500/1000/2000 across recoveries that reach connect', async () => {
  const h = rateLimitHarness({ random: 0 });
  assert.equal(await h.limitedRecovery(), 500);
  h.clock.now += 1000;
  assert.equal(await h.limitedRecovery(), 1000);
  h.clock.now += 1000;
  assert.equal(await h.limitedRecovery(), 2000);
});

test('the 429 strike count decays after 30 s without a 429', async () => {
  const h = rateLimitHarness({ random: 0 });
  assert.equal(await h.limitedRecovery(), 500);
  h.clock.now += 1000;
  assert.equal(await h.limitedRecovery(), 1000);
  h.clock.now += 30_001;
  assert.equal(await h.limitedRecovery(), 500);
});

test('a 429 Retry-After larger than the backoff wins', async () => {
  const h = rateLimitHarness({ random: 0, retryAfterMs: 5000 });
  assert.equal(await h.limitedRecovery(), 5000);
});

test('a 429 backoff never exceeds the 30 s cap', async () => {
  const h = rateLimitHarness({ random: 0.999 });
  for (let i = 0; i < 9; i += 1) {
    const delay = await h.limitedRecovery();
    assert.ok(delay <= 30000, `delay ${delay} exceeds the cap`);
    h.clock.now += 1000;
  }
});
