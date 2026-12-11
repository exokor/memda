'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const DesktopOwnerAccessModule = require('../public/js/desktop-auth-bootstrap');

const root = path.join(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const Core = require('../public/js/client-health-core');
const { sanitizeClientHealthEnvelope } = require('../lib/client-health-ingest');
const SCOPED_HEALTH_DB = `ctm-private-v1-${'a'.repeat(64)}-client-health`;

async function createPrivateContextFixture(label) {
  const auth = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: `performance-health-owner-${label}`,
    ownerGeneration: 1,
  };
  const instanceId = `performance-health-instance-${label}`;
  const location = {
    origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test',
    pathname: '/', hostname: 'ctm.example.test', assign() {},
  };
  const fetch = async input => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
    if (url.pathname === '/api/auth/owner/status') return { ok: true, status: 200, json: async () => ({ configured: true, state: 'bound' }) };
    if (url.pathname === '/api/auth/owner/session') return {
      ok: true, status: 200,
      json: async () => ({ csrfToken: `csrf-${label}`, sessionId: `session-${label}`, displayLabel: 'Owner' }),
    };
    if (url.pathname === '/api/auth/ws-ticket') return { ok: true, status: 200, json: async () => ({ ticket: `ticket-${label}` }) };
    if (url.pathname === '/api/auth/identity') {
      return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, identity: { instanceId }, instanceId } }) };
    }
    throw new Error(`unexpected private-scope endpoint: ${url.pathname}`);
  };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const window = {
    location,
    URL,
    Headers,
    Request,
    fetch,
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    crypto: require('node:crypto').webcrypto,
    localStorage,
    setTimeout: () => 1,
    clearTimeout() {},
    console: { warn() {}, error() {} },
  };
  const desktopAccess = DesktopOwnerAccessModule.createDesktopOwnerAccess({ window, fetch });
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({ window, desktopAccess, scopeApi: PrivateStateScope });
  const lease = await runtime.prepare();
  assert.ok(lease && runtime.isCurrent(lease), 'scope lease comes from actual owner preparation and valid auth/manifest responses');
  return {
    runtime,
    privateContext: Object.freeze({
      isCurrent: () => runtime.isCurrent(lease),
      databaseName: name => runtime.databaseName(name, lease),
      sessionStorageKey: name => runtime.key(name, lease),
      registerDisposer: dispose => runtime.registerDisposer(lease, dispose),
    }),
  };
}

function createHealthWorkerHarness({ nowMs, snapshot, pingUrl = '' }) {
  const sent = [];
  const intervals = [];
  const sandbox = {
    performance: { timeOrigin: 0, now: () => nowMs.value },
    importScripts: () => {},
    setInterval: callback => { intervals.push(callback); return intervals.length; },
    fetch: async (_url, options) => {
      if (!options?.body) return { json: async () => ({ serverNow: nowMs.value + 1_000 }) };
      sent.push(JSON.parse(options.body));
      return { ok: true };
    },
    postMessage: () => {},
    self: {},
    ClientHealthCore: Core,
  };
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/client-health-worker.js'), sandbox);
  sandbox.self.onmessage({ data: { type: 'init', databaseName: SCOPED_HEALTH_DB, tabId: 'tab-1', runId: 'run-1', reportUrl: '/report', pingUrl } });
  if (snapshot) sandbox.self.onmessage({ data: { type: 'heartbeat', snapshot } });
  return {
    probeClock: () => sandbox.self.onmessage({ data: { type: 'probe-now' } }),
    sendInteraction: interaction => sandbox.self.onmessage({ data: { type: 'interaction', interaction, visibility: interaction.visibility } }),
    tick: () => intervals[0](),
    sent,
  };
}

test('worker converts nested main heartbeat facts into sanitizer-compatible watchdog, paint, and keyboard incidents', async () => {
  const earlyInteraction = createHealthWorkerHarness({ nowMs: { value: 1_000 } });
  earlyInteraction.sendInteraction({ at: 1_000, type: 'keydown', duration: 260, interactionId: 1, visibility: 'visible' });
  await Promise.resolve();
  assert.equal(earlyInteraction.sent.length, 0, 'an interaction before its first heartbeat has no valid diagnostic context');

  const watchdogNow = { value: 5_000 };
  const watchdog = createHealthWorkerHarness({
    nowMs: watchdogNow,
    pingUrl: '/ping',
    snapshot: {
      at: 1_000,
      lifecycle: { visibility: 'visible', state: 'active' },
      websocket: { readyState: 1, bufferedAmount: 9, clientId: 'client-1', socketGeneration: 2 },
      clientBuild: { loadedAsset: 'asset-1' },
      stateSync: [{ sessionId: 'session-1', deliveredSeq: 7 }],
      performance: { events: [{ at: 999, type: 'keydown', duration: 250, interactionId: 4 }] },
      paint: { count: 3, lastPresentedAtMs: 900, visibleSinceMs: 800, lifecycleActive: true },
      renderer: { sessions: 1 },
      wake: { at: 700, reason: 'visible' },
    },
  });
  watchdog.probeClock();
  await new Promise(setImmediate);
  watchdog.tick();
  await Promise.resolve();
  const watchdogEnvelope = sanitizeClientHealthEnvelope(watchdog.sent.at(-1));
  assert.equal(watchdogEnvelope.incident.kind, 'renderer_main_stall');
  assert.equal(watchdogEnvelope.lifecycle.visibility, 'visible');
  assert.equal(watchdogEnvelope.websocket.clientId, 'client-1');
  assert.equal(watchdogEnvelope.clientBuild.loadedAsset, 'asset-1');
  assert.equal(watchdogEnvelope.stateSync[0].sessionId, 'session-1');
  assert.equal(watchdogEnvelope.performance.events[0].duration, 250);
  assert.equal(watchdogEnvelope.paint.count, 3);
  assert.equal(watchdogEnvelope.renderer.sessions, 1);
  assert.equal(watchdogEnvelope.wake.reason, 'visible');
  assert.equal(watchdogEnvelope.clock.offsetMs, 1_000);
  assert.equal(watchdogEnvelope.incident.startedAt, 1_000);
  assert.equal(watchdogEnvelope.incident.startedAt + watchdogEnvelope.incident.mainGapMs, 5_000);

  const paintNow = { value: 20_000 };
  const paint = createHealthWorkerHarness({
    nowMs: paintNow,
    snapshot: {
      at: 19_900,
      lifecycle: { visibility: 'visible', state: 'active' },
      performance: {},
      paint: { count: 0, lastPresentedAtMs: 0, visibleSinceMs: 1_000, lifecycleActive: true },
    },
  });
  paint.tick();
  await Promise.resolve();
  const paintEnvelope = sanitizeClientHealthEnvelope(paint.sent.at(-1));
  assert.equal(paintEnvelope.incident.kind, 'paint_drought');
  assert.equal(paintEnvelope.paint.lastPresentedAtMs, 0);

  const frozenNow = { value: 20_000 };
  const frozen = createHealthWorkerHarness({
    nowMs: frozenNow,
    snapshot: {
      at: 19_900,
      lifecycle: { visibility: 'visible', state: 'frozen' },
      performance: {},
      paint: { count: 1, lastPresentedAtMs: 1_000, lifecycleActive: true },
    },
  });
  frozen.tick();
  await Promise.resolve();
  assert.equal(frozen.sent.length, 0, 'a stale paint flag must not override frozen lifecycle state');

  const interactionNow = { value: 2_000 };
  const interaction = createHealthWorkerHarness({
    nowMs: interactionNow,
    snapshot: {
      at: 1_900,
      lifecycle: { visibility: 'visible', state: 'active' },
      performance: { events: [{ at: 1_900, type: 'keydown', duration: 260, interactionId: 5 }] },
      paint: { count: 1, lastPresentedAtMs: 1_900, lifecycleActive: true },
    },
  });
  interaction.sendInteraction({ at: 1_900, type: 'keydown', duration: 260, interactionId: 5, visibility: 'visible' });
  await Promise.resolve();
  const interactionEnvelope = sanitizeClientHealthEnvelope(interaction.sent.at(-1));
  assert.equal(interactionEnvelope.incident.kind, 'interaction_stall');
  assert.equal(interactionEnvelope.incident.mainGapMs, 260);
  assert.equal(interactionEnvelope.incident.startedAt, 1_640);
  assert.equal(interactionEnvelope.incident.startedAt + interactionEnvelope.incident.mainGapMs, 1_900);
  assert.equal(interactionEnvelope.performance.events[0].interactionId, 5);
  interaction.tick();
  await Promise.resolve();
  assert.equal(interaction.sent.length, 1, 'a generic healthy watchdog tick must not recover a keyboard incident');
  interaction.sendInteraction({ at: 2_000, type: 'keydown', duration: 100, interactionId: 6, visibility: 'visible' });
  await Promise.resolve();
  assert.equal(interaction.sent.at(-1).phase, 'recovered');
});

test('worker preserves omitted evidence across metadata heartbeats but explicit empty arrays clear it', () => {
  const observed = [];
  const intervals = [];
  const sandbox = {
    performance: { timeOrigin: 1_000, now: () => 10 },
    importScripts: () => {},
    setInterval: callback => { intervals.push(callback); return intervals.length; },
    fetch: async () => ({ ok: true, json: async () => ({ now: 1_010 }) }),
    self: {},
    ClientHealthCore: {
      classifyWatchdogTick: snapshot => { observed.push(snapshot); return null; },
      classifyPaintLiveness: () => null,
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/client-health-worker.js'), sandbox);

  sandbox.self.onmessage({ data: { type: 'init', databaseName: SCOPED_HEALTH_DB, tabId: 'tab-first', runId: 'run-first' } });

  const tick = intervals[0];
  sandbox.self.onmessage({ data: {
    type: 'heartbeat',
    snapshot: { at: 1_010, performance: { events: [{ type: 'pointerdown', duration: 18 }], renderSpans: [{ name: 'render.terminal', duration: 9 }] } },
  } });
  tick();
  assert.deepEqual(JSON.parse(JSON.stringify(observed.at(-1).performance.events)), [{ type: 'pointerdown', duration: 18 }]);

  sandbox.self.onmessage({ data: { type: 'heartbeat', snapshot: { at: 1_020, performance: { collectorSamples: 2 } } } });
  tick();
  assert.deepEqual(JSON.parse(JSON.stringify(observed.at(-1).performance.events)), [{ type: 'pointerdown', duration: 18 }], 'metadata-only heartbeat retains evidence');
  assert.deepEqual(JSON.parse(JSON.stringify(observed.at(-1).performance.renderSpans)), [{ name: 'render.terminal', duration: 9 }]);

  sandbox.self.onmessage({ data: { type: 'heartbeat', snapshot: { at: 1_030, performance: { events: [] } } } });
  tick();
  assert.deepEqual(JSON.parse(JSON.stringify(observed.at(-1).performance.events)), [], 'an explicit empty array clears that evidence kind');
  assert.deepEqual(JSON.parse(JSON.stringify(observed.at(-1).performance.renderSpans)), [{ name: 'render.terminal', duration: 9 }], 'other omitted evidence remains intact');

  const observedBeforeNewRun = observed.length;
  sandbox.self.onmessage({ data: { type: 'init', databaseName: `ctm-private-v1-${'b'.repeat(64)}-client-health`, tabId: 'tab-new', runId: 'run-new' } });
  tick();
  assert.equal(observed.length, observedBeforeNewRun, 'a new worker run must not replay retained evidence');
});

test('final envelope includes current evidence after a heartbeat has already consumed its version', async () => {
  const messages = [];
  const beacons = [];
  const listeners = new Map();
  const documentListeners = new Map();
  const storage = new Map();
  const sandbox = {
    ClientHealthCore: Core,
    performance: { timeOrigin: 1_000, now: () => 10 },
    crypto: { randomUUID: () => 'fixed-id' },
    Worker: class {
      postMessage(message) { messages.push(message); }
    },
    Blob: class { constructor(parts) { this.text = parts.join(''); } },
    navigator: { sendBeacon: (_url, blob) => { beacons.push(JSON.parse(blob.text)); return true; } },
    document: {
      visibilityState: 'visible',
      wasDiscarded: false,
      addEventListener: (type, callback) => documentListeners.set(type, callback),
    },
    sessionStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    addEventListener: (type, callback) => listeners.set(type, callback),
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/client-health-main.js'), sandbox);

  const ownerFixture = await createPrivateContextFixture('evidence');
  await sandbox.ClientHealth.start({ token: 'test', privateContext: ownerFixture.privateContext });
  sandbox.__ctmClientHealth.recordRenderSpan('render.terminal', 1);
  listeners.get('pointerdown')({ timeStamp: 3 });
  sandbox.__ctmClientHealth.sendHeartbeat();
  sandbox.__ctmClientHealth.sendHeartbeat();
  assert.equal(messages.at(-1).snapshot.performance.events, undefined, 'unchanged heartbeat remains metadata-only');

  assert.equal(sandbox.__ctmClientHealth.flushFinalEnvelope(), true);
  assert.deepEqual(beacons.at(-1).performance.events, [{ at: 1_010, type: 'pointerdown', duration: 0, interactionId: 0 }]);
  assert.deepEqual(beacons.at(-1).performance.renderSpans, [{ name: 'render.terminal', at: 1_010, duration: 9 }]);
  ownerFixture.runtime.invalidate();
});

test('worker reinit aborts A requests and fences its late 401 from B auth state', async () => {
  const messages = [];
  let resolveA;
  let requestSignalA = null;
  const self = { postMessage: message => messages.push(message) };
  const context = vm.createContext({
    self,
    postMessage: message => messages.push(message),
    ClientHealthCore: Core,
    importScripts() {},
    performance: { now: () => 10, timeOrigin: 1000 },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    AbortController,
    fetch: (url, init = {}) => {
      if (init.method === 'POST' && url === '/report-a') {
        requestSignalA = init.signal;
        return new Promise(resolve => { resolveA = resolve; });
      }
      return Promise.resolve({ ok: true, status: 204, json: async () => ({ serverNow: 1010 }) });
    },
  });
  vm.runInContext(read('public/js/client-health-worker.js'), context, { filename: 'client-health-worker.js' });
  const dbA = `ctm-private-v1-${'a'.repeat(64)}-client-health`;
  const dbB = `ctm-private-v1-${'b'.repeat(64)}-client-health`;
  self.onmessage({ data: {
    type: 'init', databaseName: dbA, tabId: 'a', runId: 'a', ownerMode: true,
    reportUrl: '/report-a', pingUrl: '/ping-a', requestHeaders: { 'X-CTM-CSRF': 'csrf-a' },
  } });
  const sendA = vm.runInContext('sendEnvelope({ recordType: "incident", incidentId: "A" })', context);
  self.onmessage({ data: {
    type: 'init', databaseName: dbB, tabId: 'b', runId: 'b', ownerMode: true,
    reportUrl: '/report-b', pingUrl: '/ping-b', requestHeaders: { 'X-CTM-CSRF': 'csrf-b' },
  } });
  assert.equal(requestSignalA?.aborted, true, 'reinit aborts requests owned by the retired config');
  resolveA({
    ok: false,
    status: 401,
    clone: () => ({ json: async () => ({ error: 'owner_session_expired' }) }),
  });
  await sendA;
  assert.equal(vm.runInContext('config.ownerAuthBlocked', context), false, 'A response cannot block B');
  assert.equal(vm.runInContext('config.reportUrl', context), '/report-b');
  assert.equal(vm.runInContext('retries.length', context), 0, 'A cannot append stale rows to B retry state');
  assert.equal(messages.some(message => message.type === 'owner-auth-failure'), false);
});

test('worker refuses an unscoped database name without opening storage or fetching', async () => {
  const opens = [];
  const requests = [];
  const self = { postMessage() {} };
  const context = vm.createContext({
    self,
    postMessage() {},
    ClientHealthCore: Core,
    importScripts() {},
    performance: { now: () => 10, timeOrigin: 1000 },
    setInterval: () => 1,
    clearInterval() {},
    indexedDB: { open(...args) { opens.push(args); return {}; } },
    fetch: async (...args) => { requests.push(args); return { ok: true, json: async () => ({ now: 1010 }) }; },
  });
  vm.runInContext(read('public/js/client-health-worker.js'), context, { filename: 'client-health-worker.js' });
  self.onmessage({ data: {
    type: 'init', databaseName: 'ctm-client-health', tabId: 'tab', runId: 'run',
    reportUrl: '/report', pingUrl: '/ping',
  } });
  assert.equal(await vm.runInContext('sendEnvelope({ recordType: "incident" })', context), false);
  assert.equal(vm.runInContext('config', context), null);
  assert.equal(opens.length, 0);
  assert.equal(requests.length, 0);
});

test('worker response clone completing after reinit cannot block the new configuration', async () => {
  let resolveBody;
  let resolveCloneEntered;
  const cloneEntered = new Promise(resolve => { resolveCloneEntered = resolve; });
  const messages = [];
  const self = { postMessage: message => messages.push(message) };
  const context = vm.createContext({
    self,
    postMessage: message => messages.push(message),
    ClientHealthCore: Core,
    importScripts() {},
    performance: { now: () => 10, timeOrigin: 1000 },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    AbortController,
    fetch: async (_url, init = {}) => init.method === 'POST' ? ({
      ok: false,
      status: 401,
      clone: () => ({ json: () => {
        resolveCloneEntered();
        return new Promise(resolve => { resolveBody = resolve; });
      } }),
    }) : ({ ok: true, status: 204, json: async () => ({ now: 1010 }) }),
  });
  vm.runInContext(read('public/js/client-health-worker.js'), context, { filename: 'client-health-worker.js' });
  const databaseName = `ctm-private-v1-${'a'.repeat(64)}-client-health`;
  self.onmessage({ data: {
    type: 'init', databaseName, tabId: 'a', runId: 'a', ownerMode: true,
    reportUrl: '/report-a', pingUrl: '/ping-a', requestHeaders: { 'X-CTM-CSRF': 'csrf-a' },
  } });
  const sendA = vm.runInContext('sendEnvelope({ recordType: "incident", incidentId: "held-body-a" })', context);
  await cloneEntered;
  assert.equal(typeof resolveBody, 'function');
  self.onmessage({ data: {
    type: 'init', databaseName: `ctm-private-v1-${'b'.repeat(64)}-client-health`,
    tabId: 'b', runId: 'b', ownerMode: true, reportUrl: '/report-b', pingUrl: '/ping-b',
  } });
  resolveBody({ error: 'owner_session_expired' });
  await sendA;
  assert.equal(vm.runInContext('config.ownerAuthBlocked', context), false);
  assert.equal(vm.runInContext('config.reportUrl', context), '/report-b');
  assert.equal(messages.some(message => message.type === 'owner-auth-failure'), false);
});

test('worker closes a same-config database handle that succeeds after the blocked open already rejected', async () => {
  const opens = [];
  let transactionCount = 0;
  let writeCount = 0;
  let closeCount = 0;
  let upgradeAbortCount = 0;
  let storeCreateCount = 0;
  const messages = [];
  const self = { postMessage: message => messages.push(message) };
  const context = vm.createContext({
    self,
    postMessage: message => messages.push(message),
    ClientHealthCore: Core,
    importScripts() {},
    performance: { now: () => 10, timeOrigin: 1000 },
    setInterval: () => 1,
    clearInterval() {},
    indexedDB: undefined,
    fetch: async () => ({ ok: true, status: 204 }),
  });
  vm.runInContext(read('public/js/client-health-worker.js'), context, { filename: 'client-health-worker.js' });
  self.onmessage({ data: {
    type: 'init', databaseName: `ctm-private-v1-${'c'.repeat(64)}-client-health`,
    tabId: 'same-config', runId: 'same-config', reportUrl: '/report',
  } });
  context.indexedDB = {
    open(name, version) {
      const request = { name, version };
      opens.push(request);
      return request;
    },
  };
  const pending = vm.runInContext('persist({ incidentId: "blocked-late-success" })', context);
  const request = opens[0];
  const lateDb = {
    objectStoreNames: { contains: () => false },
    createObjectStore() { storeCreateCount += 1; },
    transaction() {
      transactionCount += 1;
      return { objectStore: () => ({ put() { writeCount += 1; } }) };
    },
    close() { closeCount += 1; },
  };
  request.result = lateDb;
  request.transaction = { abort() { upgradeAbortCount += 1; } };
  request.onblocked();
  assert.equal(await pending, false, 'blocked open already settles persistence as a bounded failure');
  request.onupgradeneeded();
  request.onsuccess();

  assert.equal(upgradeAbortCount, 1, 'late upgrade callback aborts only its request-owned transaction');
  assert.equal(storeCreateCount, 0, 'a settled request cannot create the scoped object store');
  assert.equal(closeCount, 1, 'late success closes its unowned database handle');
  assert.equal(transactionCount, 0, 'late success cannot begin a transaction');
  assert.equal(writeCount, 0, 'late success cannot write');
  assert.equal(vm.runInContext('config.databases.size', context), 0, 'late success is never registered as a live handle');
  assert.equal(vm.runInContext('config.transactions.size', context), 0);
  assert.equal(messages.length, 0, 'late success has no report or worker-message side effect');
});

test('worker closes its database after a successful scoped persistence transaction', async () => {
  let closeCount = 0;
  let writeCount = 0;
  const storesCreated = [];
  let request;
  const context = vm.createContext({
    self: { postMessage() {} },
    postMessage() {},
    ClientHealthCore: Core,
    importScripts() {},
    performance: { now: () => 10, timeOrigin: 1000 },
    setInterval: () => 1,
    clearInterval() {},
    indexedDB: undefined,
    queueMicrotask,
  });
  vm.runInContext(read('public/js/client-health-worker.js'), context, { filename: 'client-health-worker.js' });
  context.self.onmessage({ data: {
    type: 'init', databaseName: `ctm-private-v1-${'d'.repeat(64)}-client-health`,
    tabId: 'persist', runId: 'persist',
  } });
  context.indexedDB = {
    open() { request = {}; return request; },
  };
  const db = {
    objectStoreNames: { contains: () => false },
    createObjectStore(name, options) { storesCreated.push({ name: String(name), keyPath: String(options.keyPath) }); },
    transaction() {
      const transaction = {
        objectStore: () => ({ put() { writeCount += 1; queueMicrotask(() => transaction.oncomplete()); } }),
      };
      return transaction;
    },
    close() { closeCount += 1; },
  };
  const pending = vm.runInContext('persist({ incidentId: "successful-write" })', context);
  request.result = db;
  request.transaction = { abort() {} };
  request.onupgradeneeded();
  request.onsuccess();

  assert.equal(await pending, true);
  assert.deepEqual(storesCreated, [{ name: 'incidents', keyPath: 'incidentId' }],
    'an unsettled current upgrade creates the original scoped incidents schema');
  assert.equal(writeCount, 1);
  assert.equal(closeCount, 1, 'ordinary persistence closes its own database handle');
  assert.equal(vm.runInContext('config.databases.size', context), 0);
  assert.equal(vm.runInContext('config.transactions.size', context), 0);
});
