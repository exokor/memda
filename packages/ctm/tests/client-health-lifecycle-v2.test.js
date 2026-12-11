'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Health = require('../public/js/client-health-core');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const { sanitizeClientHealthLifecycleEnvelope } = require('../lib/client-health-ingest');

const root = path.join(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

async function createPrivateOwner(label) {
  const calls = [];
  const auth = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: `health-${label}` };
  const instanceId = `health-instance-${label}`;
  const fetch = async url => {
    calls.push(String(url));
    if (url === '/api/auth/identity') {
      return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, identity: { instanceId }, instanceId } }) };
    }
    throw new Error(`unexpected private-scope endpoint: ${url}`);
  };
  const values = new Map();
  const localStorage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
  const window = {
    location: { origin: 'https://ctm.example.test' },
    crypto: require('node:crypto').webcrypto,
    localStorage,
    console: { warn() {}, error() {} },
  };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'device' }),
    getRawFetch: () => fetch,
    isMutationBlocked: () => false,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    desktopAccess,
    scopeApi: PrivateStateScope,
  });
  const lease = await runtime.prepare();
  assert.ok(lease && runtime.isCurrent(lease), 'real private scope produces a current lease from auth and manifest fixtures');
  const disposers = [];
  const privateContext = Object.freeze({
    isCurrent: () => runtime.isCurrent(lease),
    databaseName: logicalName => runtime.databaseName(logicalName, lease),
    sessionStorageKey: logicalName => runtime.key(logicalName, lease),
    registerDisposer: dispose => {
      disposers.push(dispose);
      return runtime.registerDisposer(lease, dispose);
    },
  });
  return { runtime, lease, privateContext, disposers, calls };
}

function createMainHarness() {
  const workers = [];
  const listeners = [];
  const observers = [];
  const removedListeners = [];
  const clearedIntervals = [];
  const clearedTimeouts = [];
  const cancelledFrames = [];
  const storageCalls = [];
  const storage = new Map();
  const timerCallbacks = [];
  const fetchCalls = [];
  let nextTimer = 0;
  let nextFrame = 0;
  const document = {
    visibilityState: 'visible',
    wasDiscarded: false,
    addEventListener(type, callback, options) { listeners.push({ target: 'document', type, callback, options }); },
    removeEventListener(type, callback, options) { removedListeners.push({ target: 'document', type, callback, options }); },
  };
  const window = {
    location: { origin: 'https://ctm.example.test' },
    document,
    ClientHealthCore: Health,
    navigator: { sendBeacon: () => true },
    __ctmBootErrors: [],
    addEventListener(type, callback, options) { listeners.push({ target: 'window', type, callback, options }); },
    removeEventListener(type, callback, options) { removedListeners.push({ target: 'window', type, callback, options }); },
    DesktopOwnerAccess: { handleAuthFailure: error => fetchCalls.push({ authFailure: error }) },
  };
  class FakeWorker {
    constructor(url) { this.url = url; this.messages = []; this.terminated = false; workers.push(this); }
    postMessage(message) { this.messages.push(message); }
    terminate() { this.terminated = true; }
  }
  class FakeObserver {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(options) { this.observeOptions = options; }
    disconnect() { this.disconnected = true; }
  }
  const sandbox = {
    module: { exports: {} }, window, document, navigator: window.navigator,
    ClientHealthCore: Health, Worker: FakeWorker, PerformanceObserver: FakeObserver,
    AbortController,
    performance: { now: () => 10, timeOrigin: 1_000, getEntriesByType: () => [] },
    crypto: require('node:crypto').webcrypto,
    sessionStorage: {
      getItem(key) { storageCalls.push(['get', key]); return storage.get(key) || null; },
      setItem(key, value) { storageCalls.push(['set', key]); storage.set(key, value); },
      removeItem(key) { storageCalls.push(['remove', key]); storage.delete(key); },
    },
    localStorage: { getItem() { storageCalls.push(['local-get']); return null; } },
    fetch: async (url, init) => { fetchCalls.push({ url: String(url), init }); return { ok: true, status: 204 }; },
    Blob,
    URL,
    setTimeout(callback, delay) { timerCallbacks.push({ callback, delay }); return nextTimer++; },
    clearTimeout(handle) { clearedTimeouts.push(handle); },
    setInterval(callback, delay) { timerCallbacks.push({ callback, delay, interval: true }); return nextTimer++; },
    clearInterval(handle) { clearedIntervals.push(handle); },
    requestAnimationFrame(callback) { timerCallbacks.push({ callback, frame: true }); return nextFrame++; },
    cancelAnimationFrame(handle) { cancelledFrames.push(handle); },
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    console: { warn() {}, error() {} },
  };
  window.window = window;
  Object.assign(window, {
    setTimeout: sandbox.setTimeout,
    clearTimeout: sandbox.clearTimeout,
    setInterval: sandbox.setInterval,
    clearInterval: sandbox.clearInterval,
    requestAnimationFrame: sandbox.requestAnimationFrame,
    cancelAnimationFrame: sandbox.cancelAnimationFrame,
    PerformanceObserver: FakeObserver,
    performance: sandbox.performance,
    sessionStorage: sandbox.sessionStorage,
  });
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/client-health-main.js'), sandbox, { filename: 'client-health-main.js' });

  return {
    health: sandbox.module.exports, window, document, workers, listeners, observers,
    removedListeners, clearedIntervals, clearedTimeouts, cancelledFrames, storageCalls,
    timerCallbacks, fetchCalls, storage,
    sandbox,
  };
}

test('client-health retains pure lifecycle/watchdog diagnostics after recovery removal', () => {
  const visible = Health.classifyWatchdogTick({
    visible: true, lifecycleActive: true, lastTickAtMs: 100, nowMs: 200,
  });
  const hidden = Health.classifyWatchdogTick({
    visible: false, lifecycleActive: false, lastTickAtMs: 100, nowMs: 200,
  });
  assert.equal(typeof visible, 'object');
  assert.equal(typeof hidden, 'object');
  assert.equal(typeof Health.createKeyboardInteractionTracker, 'function');
});

test('main start denies missing, mutable, and stale private contexts before browser side effects', async () => {
  const harness = createMainHarness();
  assert.equal(await harness.health.start({ token: 'must-not-read' }), null);
  const mutableOwner = await createPrivateOwner('mutable');
  assert.equal(await harness.health.start({ privateContext: { ...mutableOwner.privateContext } }), null);
  mutableOwner.runtime.invalidate();
  const staleOwner = await createPrivateOwner('stale');
  staleOwner.runtime.invalidate();
  assert.equal(await harness.health.start({ privateContext: staleOwner.privateContext }), null);
  assert.equal(harness.storageCalls.length, 0);
  assert.equal(harness.fetchCalls.length, 0);
  assert.equal(harness.workers.length, 0);
  assert.equal(harness.listeners.length, 0);
  assert.equal(harness.observers.length, 0);
});

test('retiring one main run fences late startup, APIs, listeners, observers, and its disposer from the next run', async () => {
  const harness = createMainHarness();
  const ownerA = await createPrivateOwner('a');
  const contextA = ownerA.privateContext;
  const startA = harness.health.start({ privateContext: contextA, inputLatencyTelemetryEnabled: true });
  assert.equal(ownerA.disposers.length, 1, 'the owner disposer is registered synchronously before identity await');
  const apiAResult = await startA;
  const apiA = harness.window.__ctmClientHealth;
  const workerA = harness.workers[0];
  const workerAHandler = workerA.onmessage;
  const listenersA = harness.listeners.slice();
  const observersA = harness.observers.slice();
  assert.ok(apiAResult && apiA && workerA);
  const initA = workerA.messages.find(message => message.type === 'init');
  assert.equal(initA.databaseName, contextA.databaseName('client-health'));
  assert.match(initA.databaseName, /^ctm-private-v1-[a-f0-9]{64}-client-health$/u);
  assert.ok(harness.storageCalls.some(([operation, key]) => operation === 'set'
    && key === contextA.sessionStorageKey('ctm_client_health_tab_id')));
  assert.equal(harness.storageCalls.some(([, key]) => key === 'ctm_client_health_tab_id'), false,
    'identity storage never reads or writes the unscoped legacy key');
  assert.strictEqual(await harness.health.start({ privateContext: contextA, inputLatencyTelemetryEnabled: false, token: 'ignored-rebind' }), apiAResult,
    'same current scope is idempotent and cannot replace run options');
  const ownerRebind = await createPrivateOwner('rebind');
  assert.equal(await harness.health.start({ privateContext: ownerRebind.privateContext, token: 'new-owner' }), null,
    'a still-current run rejects an attempt to bind a different context');
  assert.equal(harness.workers.length, 1);

  ownerA.runtime.invalidate();
  const ownerB = await createPrivateOwner('b');
  const contextB = ownerB.privateContext;
  const startB = harness.health.start({ privateContext: contextB, inputLatencyTelemetryEnabled: true });
  const apiBResult = await startB;
  const apiB = harness.window.__ctmClientHealth;
  const workerB = harness.workers[1];
  assert.ok(apiBResult && apiB && workerB);
  assert.equal(workerA.terminated, true, 'starting B retires the stale A run');

  const bMessagesBefore = workerB.messages.length;
  const bErrorsBefore = harness.health._errorSnapshot().length;
  apiA.sendHeartbeat();
  apiA.probeServer();
  apiA.recordRuntimeError('late-a', 'Error', 'stale run', '');
  apiA.stop();
  ownerA.disposers[0]();
  workerAHandler({ data: { type: 'incident-reported', incidentId: 'late-a' } });
  workerAHandler({ data: { type: 'owner-auth-failure', status: 401, code: 'late-a' } });
  for (const row of listenersA) row.callback({ type: row.type, message: 'late A event', reason: new Error('late A') });
  for (const observer of observersA) observer.callback({ getEntries: () => [{ duration: 999, startTime: 1 }] });

  assert.equal(workerB.terminated, false, 'the old API and disposer cannot stop B');
  assert.equal(harness.window.__ctmClientHealth, apiB, 'A cleanup cannot clear B global APIs');
  assert.equal(workerB.messages.length, bMessagesBefore, 'old methods/listeners/observers cannot message B');
  assert.equal(harness.window.__ctmClientHealthLastIncident, undefined, 'late A worker reports cannot publish under B');
  assert.equal(harness.fetchCalls.some(call => call.authFailure), false, 'late A auth errors cannot stop B');
  assert.equal(harness.health._errorSnapshot().length, bErrorsBefore, 'old listeners cannot append to B diagnostics');
  assert.ok(listenersA.every(row => harness.removedListeners.some(removed => (
    removed.target === row.target && removed.type === row.type
      && removed.callback === row.callback && removed.options === row.options
  ))), 'retirement removes each original listener with its original capture options');
  assert.ok(observersA.every(observer => observer.disconnected), 'retirement disconnects every original observer');

  const bListeners = harness.listeners.slice(listenersA.length);
  const bObservers = harness.observers.slice(observersA.length);
  const bApi = apiB;
  const bWorker = workerB;
  const bMessages = bWorker.messages.length;
  const bApiObject = harness.window.__ctmClientHealth;
  assert.equal(harness.health.stop(contextB), true);
  assert.equal(bWorker.terminated, true);
  assert.equal(harness.window.__ctmClientHealth, undefined, 'current owned API clears on stop');
  assert.equal(bWorker.messages.length, bMessages, 'stop does not send clean-close after retirement');
  for (const row of bListeners) row.callback({ type: row.type, message: 'late B event', reason: new Error('late B') });
  for (const observer of bObservers) observer.callback({ getEntries: () => [{ duration: 999, startTime: 2 }] });
  bApi.sendHeartbeat();
  bApi.probeServer();
  bApi.stop();
  assert.notEqual(harness.window.__ctmClientHealth, bApiObject);
  assert.equal(harness.health._errorSnapshot().length, 0, 'stopped callbacks do not restore retired diagnostics');
  assert.ok(harness.clearedIntervals.includes(0), 'timer handle zero is retired');
  assert.ok(harness.cancelledFrames.includes(0), 'animation-frame handle zero is retired');
  ownerA.runtime.invalidate();
  ownerB.runtime.invalidate();
  ownerRebind.runtime.invalidate();
});

test('a retired identity await cannot construct a worker after a newer run starts', async () => {
  const harness = createMainHarness();
  const ownerA = await createPrivateOwner('pending-a');
  const ownerB = await createPrivateOwner('ready-b');
  const contextA = ownerA.privateContext;
  const startA = harness.health.start({ privateContext: contextA, inputLatencyTelemetryEnabled: false, token: 'run-a' });
  ownerA.runtime.invalidate();
  const contextB = ownerB.privateContext;
  const startB = harness.health.start({ privateContext: contextB, inputLatencyTelemetryEnabled: false, token: 'run-b' });
  await Promise.all([startA, startB]);
  assert.equal(harness.workers.length, 1, 'only B reaches Worker construction');
  assert.match(harness.workers[0].messages.find(message => message.type === 'init').reportUrl, /token=run-b$/);
  assert.equal(harness.window.__ctmClientHealth.identity.runId.startsWith('run-'), true);
  assert.equal(ownerA.disposers.length, 1);
  assert.equal(ownerB.disposers.length, 1);
  ownerB.runtime.invalidate();
});

test('a held A diagnostic response after retirement cannot block or notify B', async () => {
  const harness = createMainHarness();
  let resolveA;
  let signalA = null;
  harness.sandbox.fetch = (_url, init) => {
    signalA = init.signal;
    return new Promise(resolve => { resolveA = resolve; });
  };
  const transport = {
    reportUrl: '/api/diagnostics/client-health',
    pingUrl: '/api/diagnostics/client-health/ping',
    headers: { 'X-CTM-CSRF': 'fixture-csrf' },
  };
  const ownerA = await createPrivateOwner('http-a');
  const ownerB = await createPrivateOwner('http-b');
  const contextA = ownerA.privateContext;
  await harness.health.start({ privateContext: contextA, diagnosticTransport: transport, inputLatencyTelemetryEnabled: false });
  const apiA = harness.window.__ctmClientHealth;
  assert.equal(apiA.flushFinalEnvelope(), true);
  assert.ok(signalA);

  ownerA.runtime.invalidate();
  const contextB = ownerB.privateContext;
  await harness.health.start({ privateContext: contextB, diagnosticTransport: transport, inputLatencyTelemetryEnabled: false });
  const apiB = harness.window.__ctmClientHealth;
  const workerB = harness.workers.at(-1);
  assert.equal(signalA.aborted, true, 'A request is aborted when its run retires');
  resolveA({
    ok: false,
    status: 401,
    clone: () => ({ json: async () => ({ error: 'owner_session_expired' }) }),
  });
  await new Promise(setImmediate);
  assert.equal(harness.fetchCalls.some(call => call.authFailure), false);
  assert.equal(workerB.messages.some(message => message.type === 'owner-auth-blocked'), false);
  assert.equal(harness.window.__ctmClientHealth, apiB);
  ownerA.runtime.invalidate();
  ownerB.runtime.invalidate();
});

test('a held A diagnostic response body cannot run auth effects after B starts', async () => {
  const harness = createMainHarness();
  let resolveBody;
  harness.sandbox.fetch = async () => ({
    ok: false,
    status: 401,
    clone: () => ({ json: () => new Promise(resolve => { resolveBody = resolve; }) }),
  });
  const transport = {
    reportUrl: '/api/diagnostics/client-health',
    pingUrl: '/api/diagnostics/client-health/ping',
    headers: { 'X-CTM-CSRF': 'fixture-csrf' },
  };
  const ownerA = await createPrivateOwner('body-a');
  const ownerB = await createPrivateOwner('body-b');
  await harness.health.start({ privateContext: ownerA.privateContext, diagnosticTransport: transport, inputLatencyTelemetryEnabled: false });
  assert.equal(harness.window.__ctmClientHealth.flushFinalEnvelope(), true);
  await new Promise(setImmediate);
  assert.equal(typeof resolveBody, 'function', 'the owner response body is held after the real fetch response');

  ownerA.runtime.invalidate();
  await harness.health.start({ privateContext: ownerB.privateContext, diagnosticTransport: transport, inputLatencyTelemetryEnabled: false });
  const workerB = harness.workers.at(-1);
  resolveBody({ error: 'owner_session_expired' });
  await new Promise(setImmediate);
  assert.equal(harness.fetchCalls.some(call => call.authFailure), false);
  assert.equal(workerB.messages.some(message => message.type === 'owner-auth-blocked'), false);
  assert.equal(harness.window.__ctmClientHealthLastIncident, undefined);
  ownerA.runtime.invalidate();
  ownerB.runtime.invalidate();
});

// Regression (browser repair, tab-switch-queue.spec.js:1669 -> the lone unexpected
// `POST /api/diagnostics/client-health 400 {"error":"invalid lifecycle envelope"}`): the client's
// lifecycle marker must satisfy the server's real contract, 16 LOWERCASE hex characters
// (the ingest route's own schema:
// lib/client-health-ingest.js's /^[0-9a-f]{16}$/). diagnosticHash emitted 8 hex, so every
// visibility transition was rejected by the ingest route. This drives the REAL producer
// (a document visibilitychange through the run's own listener) and feeds its envelope to the
// ingest sanitizer.
test('the lifecycle marker producer emits the 16-hex envelope the ingest sanitizer accepts', async () => {
  const harness = createMainHarness();
  const owner = await createPrivateOwner('lifecycle-envelope');
  const transport = {
    reportUrl: '/api/diagnostics/client-health',
    pingUrl: '/api/diagnostics/client-health/ping',
    headers: { 'X-CTM-CSRF': 'fixture-csrf' },
  };
  assert.ok(await harness.health.start({
    privateContext: owner.privateContext, diagnosticTransport: transport, inputLatencyTelemetryEnabled: false,
  }), 'the run starts on a current private context');

  const row = harness.listeners.find(entry => entry.target === 'document' && entry.type === 'visibilitychange');
  assert.ok(row, 'the run registers a document visibilitychange listener');
  harness.document.visibilityState = 'hidden';
  row.callback();

  const call = harness.fetchCalls.find(entry => String(entry.url) === '/api/diagnostics/client-health');
  assert.ok(call, 'the lifecycle marker reached the owner diagnostics endpoint');
  const envelope = JSON.parse(call.init.body);
  assert.equal(envelope.recordType, 'lifecycle', 'the marker is a lifecycle record');
  assert.equal(envelope.schemaVersion, 2);
  for (const field of ['eventId', 'tabIdHash', 'runIdHash']) {
    assert.match(String(envelope[field]), /^[0-9a-f]{16}$/u,
      `${field} must be the 16 lowercase hex characters the ingest route enforces`);
  }
  assert.notEqual(sanitizeClientHealthLifecycleEnvelope(envelope), null,
    'the real producer satisfies the ingest sanitizer instead of a 400');
  owner.runtime.invalidate();
});
