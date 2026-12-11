'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseFile } = require('../../../tools/test-impact-graph');
const ClientHealthCore = require('../public/js/client-health-core');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const DesktopOwnerAccessModule = require('../public/js/desktop-auth-bootstrap');
const ClientHealth = require('../public/js/client-health-main');
const { sanitizeClientHealthMemorySample } = require('../lib/client-health-ingest');
const SCOPED_HEALTH_DB = `ctm-private-v1-${'a'.repeat(64)}-client-health`;
const root = path.join(__dirname, '..');
// Literal source owners are visible to both the selection graph and the cache
// fingerprint. An argument-driven read helper hid these product dependencies.
const readDbSource = () => require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'db.js')));
// apiDiagnosticsClientHealth moved VERBATIM out of server.js into
// lib/api/diagnostics.js, so its body now reads its server.js bindings as `_deps.<name>`. The
// route-wiring assertion below reads the module with that seam prefix stripped and appended to
// server.js.
const readDiagnosticsApiSource = () => fs.readFileSync(path.join(root, 'lib', 'api', 'diagnostics.js'), 'utf8')
  .replace(/\b_deps\./g, '')
  .replace(/\nmodule\.exports = [\s\S]*$/, '')
  .replace(/require\('\.\.\//g, "require('./lib/");
const readServerSource = () => require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + readDiagnosticsApiSource();
const readClientHealthMainSource = () => fs.readFileSync(path.join(root, 'public/js/client-health-main.js'), 'utf8');
const readClientHealthWorkerSource = () => fs.readFileSync(path.join(root, 'public/js/client-health-worker.js'), 'utf8');
async function createPrivateContextFixture(label) {
  const auth = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: `memory-health-${label}` };
  const instanceId = `memory-health-instance-${label}`;
  const fetch = async url => {
    if (url === '/api/auth/identity') {
      return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, identity: { instanceId }, instanceId } }) };
    }
    throw new Error(`unexpected private-scope endpoint: ${url}`);
  };
  const values = new Map();
  const localStorage = {
    getItem(key) { return values.get(key) || null; },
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
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({ window, desktopAccess, scopeApi: PrivateStateScope });
  const lease = await runtime.prepare();
  assert.ok(lease && runtime.isCurrent(lease));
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
function createOwnerTransportFixture({ omitInitialFetch = false } = {}) {
  const calls = [];
  const listeners = [];
  const removedListeners = [];
  const timers = [];
  const clearedTimers = [];
  const hooks = {
    authRequired: [], deviceAuthRequired: [], retryable: [], deviceRetryable: [],
    ownerReady: [], deviceReady: [], requestError: [], logout: [], logoutError: [],
  };
  const sockets = [];
  const elements = new Map();
  let phase = 'A';
  let interceptor = null;
  let nextTimer = 0;
  const location = {
    origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test',
    pathname: '/', hostname: 'ctm.example.test', assigned: '',
    assign(value) { this.assigned = value; },
  };
  const document = {
    visibilityState: 'visible',
    addEventListener(type, callback, options) { listeners.push({ type, callback, options }); },
    removeEventListener(type, callback, options) { removedListeners.push({ type, callback, options }); },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        id, hidden: false, disabled: false, value: '', textContent: '', style: {}, dataset: {},
        classList: { remove() {}, add() {} }, options: [],
        appendChild() {}, removeChild() {},
      });
      return elements.get(id);
    },
    createElement(tag) { return { tag, dataset: {}, classList: { add() {}, remove() {} } }; },
  };
  const response = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });
  const rawFetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
    const call = { url, input, init, phase };
    calls.push(call);
    const intercepted = interceptor?.(call);
    if (intercepted !== undefined) return intercepted;
    if (url.pathname === '/api/auth/owner/status') return response({ configured: true, state: 'bound' });
    if (url.pathname === '/api/auth/me') return response({ auth: {
      authenticated: true,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      ownerSessionId: 'owner-shared-session',
      ownerGeneration: 7,
    } });
    if (url.pathname === '/api/auth/owner/session') return response({
      csrfToken: `csrf-${phase}`,
      sessionId: 'same-session-id',
      displayLabel: `Owner ${phase}`,
    });
    if (url.pathname === '/api/auth/ws-ticket') return response({ ticket: `ticket-${phase}` });
    if (url.pathname === '/api/auth/owner/activity') return response({}, 204);
    if (url.pathname === '/api/auth/microsoft/logout') return response({}, 204);
    return response({ ok: true }, 200);
  };
  const window = {
    location,
    document,
    URL,
    Headers,
    Request,
    fetch: rawFetch,
    setTimeout(callback, delay) { const id = nextTimer++; timers.push({ id, callback, delay }); return id; },
    clearTimeout(id) { clearedTimers.push(id); },
    confirm: () => true,
    WebSocket: class FakeWebSocket {
      constructor(url, protocols) { this.url = url; this.protocols = protocols; sockets.push(this); }
    },
  };
  const accessOptions = {
    window,
    legacyToken: 'fixture-legacy-token',
    onAuthRequired: value => hooks.authRequired.push(value),
    onDeviceAuthRequired: value => hooks.deviceAuthRequired.push(value),
    onRetryableFailure: value => hooks.retryable.push(value),
    onDeviceRetryableFailure: value => hooks.deviceRetryable.push(value),
    onOwnerReady: value => hooks.ownerReady.push(value),
    onDeviceReady: value => hooks.deviceReady.push(value),
    onRequestError: value => hooks.requestError.push(value),
    onLogout: () => hooks.logout.push('logout'),
    onLogoutError: value => hooks.logoutError.push(value),
  };
  if (!omitInitialFetch) accessOptions.fetch = rawFetch;
  const access = DesktopOwnerAccessModule.createDesktopOwnerAccess(accessOptions);
  return {
    access, calls, listeners, removedListeners, timers, clearedTimers, hooks, location, window, sockets,
    rawFetch,
    setPhase(value) { phase = value; },
    setInterceptor(value) { interceptor = value; },
    response,
  };
}
function deferredResult() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
test('source readers expose every product-text dependency to selection and cache identity', () => {
  const parsed = parseFile('packages/ctm/tests/client-health-memory.test.js', fs.readFileSync(__filename, 'utf8'));
  assert.equal(parsed.scanError, null);
  const reads = parsed.readEdges.map(source => path.posix.normalize(source));
  for (const source of ['../db.js', '../server.js', '../lib/api/diagnostics.js', '../public/js/client-health-main.js', '../public/js/client-health-worker.js']) {
    assert.ok(reads.includes(source), `source-text dependency is not visible: ${source}`);
  }
});
// ── (a) Poisson scheduling stays inside the clamp across many draws ──────────

test('client-memory Poisson delay draws land inside [15s, 600s] across 1000 samples', () => {
  let sawNearMean = false;
  for (let i = 0; i < 1000; i += 1) {
    // Spread the random draws deterministically across (0, 1) instead of Math.random()
    // so the test is reproducible and still exercises the full range of the exponential.
    const r = (i + 0.5) / 1000;
    const delay = ClientHealth.computeClientMemoryDelayMs(r);
    assert.ok(delay >= 15_000, `delay ${delay} below floor at draw ${i}`);
    assert.ok(delay <= 600_000, `delay ${delay} above ceiling at draw ${i}`);
    if (delay > 60_000 && delay < 180_000) sawNearMean = true;
  }
  assert.ok(sawNearMean, 'expected some draws near the 120s mean');
});
test('client-memory delay clamps extreme random draws at both ends', () => {
  // random -> 0 gives the minimum possible exponential draw (0ms), clamped to the floor.
  assert.equal(ClientHealth.computeClientMemoryDelayMs(0), 15_000);
  // random -> 1 (post-clamp to 0.999999999) gives a huge draw, clamped to the ceiling.
  assert.equal(ClientHealth.computeClientMemoryDelayMs(0.999999999), 600_000);
});
// ── (b) sample shape when performance.memory is present ──────────────────────

test('sampler builds a trend sample from performance.memory + the hot-cache probe', async () => {
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => ({ usedJSHeapSize: 12_345_678.4, totalJSHeapSize: 50_000_000, jsHeapSizeLimit: 4_000_000_000 }),
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    getProbe: () => ({ liveTerminals: 3, cachedSnapshotBytes: 987_654 }),
    getSessionId: () => 'session-abc',
  });
  const sample = await sampler.takeSample();
  assert.deepEqual(sample, {
    kind: 'trend',
    usedJSHeapSize: 12_345_678,
    totalJSHeapSize: 50_000_000,
    jsHeapSizeLimit: 4_000_000_000,
    liveTerminals: 3,
    cachedSnapshotBytes: 987_654,
  });
});
test('sampler labels kind uasm and includes uasmBytes when cross-origin isolated', async () => {
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => ({ usedJSHeapSize: 1, totalJSHeapSize: 2, jsHeapSizeLimit: 3 }),
    isCrossOriginIsolated: () => true,
    hasUasmApi: () => true,
    measureUasm: async () => ({ bytes: 42_000_000.9 }),
    getProbe: () => ({ liveTerminals: 1, cachedSnapshotBytes: 0 }),
    getSessionId: () => 'session-abc',
  });
  const sample = await sampler.takeSample();
  assert.equal(sample.kind, 'uasm');
  assert.equal(sample.uasmBytes, 42_000_001);
});
test('sampler downgrades to trend and drops uasmBytes when measureUserAgentSpecificMemory rejects', async () => {
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => ({ usedJSHeapSize: 1, totalJSHeapSize: 2, jsHeapSizeLimit: 3 }),
    isCrossOriginIsolated: () => true,
    hasUasmApi: () => true,
    measureUasm: async () => { throw new Error('permission denied'); },
    getProbe: () => null,
    getSessionId: () => 'session-abc',
  });
  const sample = await sampler.takeSample();
  assert.equal(sample.kind, 'trend');
  assert.equal('uasmBytes' in sample, false);
  assert.equal(sample.liveTerminals, null);
  assert.equal(sample.cachedSnapshotBytes, null);
});
// ── (c) absent-API path: no sample, no throw, nothing scheduled ──────────────

test('sampler takes no sample and throws nothing when performance.memory and UASM are both absent', async () => {
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => null,
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    getSessionId: () => 'session-abc',
  });
  assert.equal(sampler.featureAvailable(), false);
  const sample = await sampler.takeSample();
  assert.equal(sample, null);
});
test('sampler.start() schedules nothing when the feature is absent (Firefox/Safari path)', () => {
  const scheduled = [];
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => null,
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    getSessionId: () => 'session-abc',
    setTimeout: (fn, delay) => { scheduled.push({ fn, delay }); return 1; },
  });
  assert.doesNotThrow(() => sampler.start());
  assert.equal(scheduled.length, 0);
});
test('sampler.start() schedules the first sample ~10s after load when the feature is present', () => {
  const scheduled = [];
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => ({ usedJSHeapSize: 1 }),
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    getSessionId: () => 'session-abc',
    setTimeout: (fn, delay) => { scheduled.push({ fn, delay }); return 1; },
  });
  sampler.start();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 10_000);
});
test('sampler.takeSample() never throws even when every dependency throws', async () => {
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => { throw new Error('boom'); },
    isCrossOriginIsolated: () => { throw new Error('boom'); },
    hasUasmApi: () => { throw new Error('boom'); },
    getProbe: () => { throw new Error('boom'); },
    getSessionId: () => 'session-abc',
  });
  await assert.doesNotReject(() => sampler.takeSample());
});
test('error rollup disposal clears handle zero, drops pending rows, and fences stale socket access', () => {
  const callbacks = [];
  const cleared = [];
  const sent = [];
  let current = true;
  let socketReads = 0;
  const socket = { readyState: 1, send: value => sent.push(value) };
  const rollup = ClientHealth.createClientErrorRollup({
    isCurrent: () => current,
    getWebSocket: () => { socketReads += 1; return socket; },
    setTimeout: callback => { callbacks.push(callback); return 0; },
    clearTimeout: handle => cleared.push(handle),
  });

  rollup.record({ kind: 'runtime-error', message: 'A only' });
  assert.equal(rollup.snapshot().length, 1);
  rollup.dispose();
  assert.deepEqual(cleared, [0], 'timer handle zero is cleared');
  assert.deepEqual(rollup.snapshot(), []);
  callbacks[0]();
  current = false;
  rollup.record({ kind: 'runtime-error', message: 'late A' });
  assert.equal(socketReads, 0, 'disposed/stale batches never read the current global socket');
  assert.equal(sent.length, 0);
});
test('memory sampler disposal fences held UASM completion and does not disturb a newer sampler', async () => {
  const oldCallbacks = [];
  const oldClears = [];
  const oldSent = [];
  let current = true;
  let probeReads = 0;
  let sessionReads = 0;
  let resolveMeasure;
  const heldMeasure = new Promise(resolve => { resolveMeasure = resolve; });
  const oldSampler = ClientHealth.createClientMemorySampler({
    isCurrent: () => current,
    random: () => 0.5,
    setTimeout: callback => { oldCallbacks.push(callback); return 7; },
    clearTimeout: handle => oldClears.push(handle),
    getMemoryInfo: () => ({ usedJSHeapSize: 1 }),
    isCrossOriginIsolated: () => true,
    hasUasmApi: () => true,
    measureUasm: () => heldMeasure,
    getProbe: () => { probeReads += 1; return { liveTerminals: 1, cachedSnapshotBytes: 2 }; },
    getSessionId: () => { sessionReads += 1; return 'A'; },
    send: sample => { oldSent.push(sample); return true; },
  });

  oldSampler.start();
  assert.equal(oldCallbacks.length, 1);
  oldCallbacks[0]();
  oldSampler.dispose();
  current = false;
  resolveMeasure({ bytes: 100 });
  await new Promise(setImmediate);
  assert.deepEqual(oldClears, [], 'the already-fired held-sample timer is not cleared as pending');
  assert.equal(probeReads, 0, 'stale completion does not read the private probe');
  assert.equal(sessionReads, 1, 'the session was captured before the held UASM await and is not reread after retirement');
  assert.equal(oldSent.length, 0);
  assert.equal(oldCallbacks.length, 1, 'stale completion does not schedule another sample');

  const zeroTimerClears = [];
  const zeroTimerSampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => ({ usedJSHeapSize: 1 }),
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    setTimeout: () => 0,
    clearTimeout: handle => zeroTimerClears.push(handle),
  });
  zeroTimerSampler.start();
  zeroTimerSampler.dispose();
  assert.deepEqual(zeroTimerClears, [0], 'timer handle zero is cleared on disposal');

  let newerCurrent = true;
  const newerSent = [];
  const newerCallbacks = [];
  const newerSampler = ClientHealth.createClientMemorySampler({
    isCurrent: () => newerCurrent,
    setTimeout: callback => { newerCallbacks.push(callback); return 1; },
    getMemoryInfo: () => ({ usedJSHeapSize: 7 }),
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    getSessionId: () => 'B',
    send: sample => { newerSent.push(sample); return true; },
  });
  newerSampler.start();
  newerCallbacks[0]();
  await new Promise(setImmediate);
  assert.equal(newerSent.length, 1, 'disposing A does not disable a separately owned B sampler');
  newerCurrent = false;

  let rejectMeasure;
  let rejectCurrent = true;
  let rejectedProbeReads = 0;
  const rejectingSampler = ClientHealth.createClientMemorySampler({
    isCurrent: () => rejectCurrent,
    getMemoryInfo: () => ({ usedJSHeapSize: 1 }),
    isCrossOriginIsolated: () => true,
    hasUasmApi: () => true,
    measureUasm: () => new Promise((_resolve, reject) => { rejectMeasure = reject; }),
    getProbe: () => { rejectedProbeReads += 1; return null; },
  });
  const rejectedSample = rejectingSampler.takeSample();
  rejectingSampler.dispose();
  rejectCurrent = false;
  rejectMeasure(new Error('late A rejection'));
  assert.equal(await rejectedSample, null);
  assert.equal(rejectedProbeReads, 0, 'held UASM rejection after retirement does not read the probe');
});
test('worker closes a late A database open without writing into A or B', async () => {
  const opens = [];
  let transactions = 0;
  let closes = 0;
  const self = { postMessage() {} };
  const context = vm.createContext({
    self,
    postMessage() {},
    ClientHealthCore,
    importScripts() {},
    performance: { now: () => 10, timeOrigin: 1000 },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    indexedDB: { open(name, version) { const request = { name, version }; opens.push(request); return request; } },
    fetch: async () => ({ ok: true, status: 204 }),
  });
  vm.runInContext(readClientHealthWorkerSource(), context, { filename: 'client-health-worker.js' });
  const dbNameA = `ctm-private-v1-${'a'.repeat(64)}-client-health`;
  const dbNameB = `ctm-private-v1-${'b'.repeat(64)}-client-health`;
  self.onmessage({ data: { type: 'init', databaseName: dbNameA, tabId: 'a', runId: 'a' } });
  const writeA = vm.runInContext('persist({ incidentId: "late-a" })', context);
  assert.equal(opens[0].name, dbNameA);
  const requestA = opens[1];
  self.onmessage({ data: { type: 'init', databaseName: dbNameB, tabId: 'b', runId: 'b' } });
  const dbA = {
    objectStoreNames: { contains: () => true },
    transaction() { transactions += 1; return { objectStore: () => ({ put() {} }), oncomplete: null, onerror: null }; },
    close() { closes += 1; },
  };
  requestA.result = dbA;
  requestA.onsuccess();
  await writeA;
  assert.equal(transactions, 0, 'A cannot begin a write transaction after B reinitializes the worker');
  assert.equal(closes, 1, 'late A database handles are closed');
  assert.equal(opens[2].name, dbNameB, 'the new configuration uses its own scoped database');
});
// ── (d) server-side: sanitizer + recordSessionDiagnostic wiring ──────────────

test('sanitizeClientHealthMemorySample clamps numbers and rejects malformed envelopes', () => {
  const good = sanitizeClientHealthMemorySample({
    schemaVersion: 1,
    recordType: 'client-memory',
    sessionId: 'sess-1',
    kind: 'trend',
    usedJSHeapSize: 1_000.7,
    totalJSHeapSize: 2_000,
    jsHeapSizeLimit: 3_000,
    liveTerminals: 4.9,
    cachedSnapshotBytes: 5_000,
    // free-form string fields must never survive into the recorded row
    prompt: 'private prompt text should be dropped',
  });
  assert.deepEqual(good, {
    sessionId: 'sess-1',
    sample: {
      kind: 'trend',
      usedJSHeapSize: 1_001,
      totalJSHeapSize: 2_000,
      jsHeapSizeLimit: 3_000,
      liveTerminals: 5,
      cachedSnapshotBytes: 5_000,
    },
  });
  assert.equal('prompt' in good.sample, false);

  assert.equal(sanitizeClientHealthMemorySample({ recordType: 'client-memory', schemaVersion: 1 }), null, 'missing sessionId rejected');
  assert.equal(sanitizeClientHealthMemorySample({ recordType: 'lifecycle', schemaVersion: 1, sessionId: 'x' }), null, 'wrong recordType rejected');
  // added schemaVersion 2 as a valid, accepted version (beacon v2) — only an
  // unrecognized version (neither 1 nor 2) is rejected now.
  assert.equal(sanitizeClientHealthMemorySample({ recordType: 'client-memory', schemaVersion: 3, sessionId: 'x' }), null, 'unrecognized schemaVersion rejected');
  assert.notEqual(sanitizeClientHealthMemorySample({ recordType: 'client-memory', schemaVersion: 2, sessionId: 'x' }), null, 'schemaVersion 2 (beacon v2) is now accepted');

  const badKind = sanitizeClientHealthMemorySample({
    schemaVersion: 1, recordType: 'client-memory', sessionId: 'sess-2', kind: 'not-a-real-kind',
  });
  assert.equal(badKind.sample.kind, 'trend', 'unrecognized kind falls back to trend');

  const withUasm = sanitizeClientHealthMemorySample({
    schemaVersion: 1, recordType: 'client-memory', sessionId: 'sess-3', kind: 'uasm', uasmBytes: 123.6,
  });
  assert.equal(withUasm.sample.uasmBytes, 124);
});
test('server route wires client-memory reports to recordSessionDiagnostic(sessionId, "client-memory", sample)', () => {
  // Booting the full server on a real port is unnecessary here (and the port-3456/3457
  // primary must never be touched) — the extracted sanitizer above proves the payload
  // shape, and this proves the route dispatches it to the same durable sink every other
  // session_diagnostics writer uses, following the pattern of the existing lifecycle
  // wiring assertion in tests/client-health-wiring.test.js.
  const server = readServerSource();
  const start = server.indexOf("if (raw?.recordType === 'client-memory')");
  const end = server.indexOf('const envelope = sanitizeClientHealthEnvelope(raw);', start);
  assert.ok(start > 0 && end > start, 'client-memory branch must precede legacy incident sanitization');
  const route = server.slice(start, end);
  assert.match(route, /sanitizeClientHealthMemorySample\(raw\)/);
  assert.match(route, /recordSessionDiagnostic\(memorySample\.sessionId, 'client-memory', memorySample\.sample\)/);
  assert.doesNotMatch(route, /telemetry\.track|raw\.(tabId|runId|prompt|terminalText)/);
  // review fix: 'client-memory'
  // is NOT added to db.js's protected-event allowlist (SESSION_DIAGNOSTIC_PROTECTED_SQL)
  // an earlier version of this work did that, and it reproduced the very regression this guards: the
  // protected reserve is ONE shared pool, and a beacon writing steadily would fill it
  // and evict the actual resume-attempt/lifecycle rows the reserve exists to protect (see the
  // protected-reserve trim's own comment). Instead 'client-memory' gets its OWN reserve
  // (SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE) — a third lane, independent of both the
  // protected reserve and the generic unprotected budget.
  const dbSource = readDbSource();
  assert.doesNotMatch(dbSource, /SESSION_DIAGNOSTIC_PROTECTED_SQL\s*=\s*`\([^`]*event = 'client-memory'/,
    "'client-memory' must NOT be folded into SESSION_DIAGNOSTIC_PROTECTED_SQL — see the "
    + 'regression this replaces (a shared-pool reserve a beacon burst can starve)');
  assert.match(dbSource, /const SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE = 96;/);
  assert.match(dbSource, /const SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL = `\(event = 'client-memory'\)`;/);
  assert.match(dbSource, /trimClientMemory: d\.prepare/,
    "client-memory rows need their own retention statement (trimClientMemory), not a fold-in "
    + 'to the protected-reserve trim');
});
test("seam beacons get their OWN fourth retention lane", () => {
  // Same reasoning as the client-memory assertions just above, one lane later: the reader-seam
  // beacons ('client-history-seam-crossing') are the acceptance evidence of the reader seam
  // designs, and folding them into SESSION_DIAGNOSTIC_PROTECTED_SQL would make them compete with
  // every lifecycle row in the ONE shared 150-row pool. They get their own 64-row reserve instead
  // (db.js:trimSeam), swept before the unprotected budget is computed.
  const dbSource = readDbSource();
  assert.match(dbSource, /const SESSION_DIAGNOSTIC_SEAM_RESERVE = 64;/);
  assert.match(dbSource, /const SESSION_DIAGNOSTIC_SEAM_SQL = `\(event = 'client-history-seam-crossing'\)`;/);
  assert.match(dbSource, /trimSeam: d\.prepare/,
    'seam rows need their own retention statement (trimSeam), not a fold-in to the protected-reserve trim');
  assert.doesNotMatch(dbSource, /SESSION_DIAGNOSTIC_PROTECTED_SQL\s*=\s*`[^`]*event = 'client-history-seam-crossing'/,
    "'client-history-seam-crossing' must NOT be folded into SESSION_DIAGNOSTIC_PROTECTED_SQL — the shared "
    + 'protected pool a beacon burst can starve is the regression the per-beacon lanes exist to avoid');
});
// A FIFTH retention lane
// for the four reader incident beacons, one lane later than the seam pin above. Same reasoning
// folding them into the shared 150-row protected pool is the regression, and the seam lane is
// already full (64/64) in the busiest seam sessions. The lane's membership is the four NAMED events
// (never a 'client-history-%' glob, which would swallow the seam lane and the scroll-latency metric).
//
// The stale-failure mode this pins: renaming a beacon CLIENT-side (e.g. dropping
// `history-page-fetch`) silently drops that event back into the unprotected pool, where the flood
// evicts it within minutes — exactly the reader-jump failure this guards against. So each stored name is checked
// against its emitter file, string literal by string literal.
test('the four reader beacons get their OWN fifth retention lane', () => {
  const dbSource = readDbSource();
  assert.match(dbSource, /const SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE = 10;/,
    'the reader lane keeps its newest 10 rows PER EVENT');
  assert.match(dbSource, /trimReader: d\.prepare/,
    'reader rows need their own retention statement (trimReader), not a fold-in to the protected-reserve trim');
  // One lane, four NAMED events — each must be in the lane's SQL fragment.
  const readerLane = {
    'client-history-reader-scroll-write': 'public/js/history-scroller.js',
    'client-history-reader-chain-advance': 'public/js/history-scroller.js',
    'client-history-page-fetch': 'public/js/history-page-fetch.js',
    'client-history-reader-parked': 'public/js/history-reader-park.js',
  };
  // The protected lane's own fragment, sliced out of db.js's source (no regex escaping games) — none
  // of the four reader events may be inside it.
  const protectedStart = dbSource.indexOf('const SESSION_DIAGNOSTIC_PROTECTED_SQL = `');
  assert.ok(protectedStart > 0, 'SESSION_DIAGNOSTIC_PROTECTED_SQL must still be in db.js');
  const protectedSql = dbSource.slice(protectedStart, dbSource.indexOf('`;', protectedStart));
  for (const name of Object.keys(readerLane)) {
    assert.ok(dbSource.includes(`'${name}'`),
      `SESSION_DIAGNOSTIC_READER_SQL must name '${name}' verbatim (never a glob)`);
    assert.ok(!protectedSql.includes(`'${name}'`),
      `'${name}' must NOT be folded into SESSION_DIAGNOSTIC_PROTECTED_SQL — the shared protected pool a `
      + 'beacon burst can starve is the regression the per-beacon lanes exist to avoid');
    // ...and the stored name must still be what the client actually emits, minus the 'client-' prefix
    // lib/client-diag-handler.js adds.
    const emitter = fs.readFileSync(path.join(root, readerLane[name]), 'utf8');
    assert.ok(emitter.includes(`'${name.replace(/^client-/, '')}'`),
      `${readerLane[name]} must still emit '${name.replace(/^client-/, '')}' — a client-side rename would `
      + `silently drop '${name}' back into the unprotected pool the flood evicts`);
  }
  // An explicit event list, never a LIKE glob, and nothing ELSE rides along: the seam lane
  // ('client-history-seam-crossing') and the latency metric ('client-history-scroll-latency') stay out
  const fragment = dbSource.match(/const SESSION_DIAGNOSTIC_READER_SQL = `([^`]*)`;/);
  assert.ok(fragment, 'SESSION_DIAGNOSTIC_READER_SQL must be a one-line template literal in db.js');
  assert.doesNotMatch(fragment[1], /LIKE/,
    'the reader lane must be an explicit event list, never a LIKE glob');
  assert.deepEqual(
    [...fragment[1].matchAll(/'([^']+)'/g)].map((match) => match[1]).sort(),
    Object.keys(readerLane).sort(),
    'the reader lane holds exactly the four named reader events — nothing else',
  );
});
// ── (e) beacon v2 — terminals/evictedRecordBytes/savedScrollbackBytes ─────

test('v2 beacon round-trips terminals[]/evictedRecordBytes/savedScrollbackBytes intact', () => {
  const result = sanitizeClientHealthMemorySample({
    schemaVersion: 2,
    recordType: 'client-memory',
    sessionId: 'sess-v2',
    kind: 'trend',
    usedJSHeapSize: 1000,
    totalJSHeapSize: 2000,
    jsHeapSizeLimit: 3000,
    liveTerminals: 2,
    cachedSnapshotBytes: 500,
    terminals: [
      { sessionId: 'a', cols: 120, rows: 40, scrollback: 10000, bufferBytes: 60_000_000.6 },
      { sessionId: 'b', cols: 80, rows: 24, scrollback: 0, bufferBytes: 23_040 },
    ],
    evictedRecordBytes: 1_234.4,
    savedScrollbackBytes: 5_678.6,
  });
  assert.notEqual(result, null);
  assert.deepEqual(result.sample.terminals, [
    { sessionId: 'a', cols: 120, rows: 40, scrollback: 10000, bufferBytes: 60_000_001 },
    { sessionId: 'b', cols: 80, rows: 24, scrollback: 0, bufferBytes: 23_040 },
  ]);
  assert.equal(result.sample.evictedRecordBytes, 1234);
  assert.equal(result.sample.savedScrollbackBytes, 5679);
});
test('v2 beacon caps terminals[] at 64 entries and drops unknown keys off each entry', () => {
  const terminals = [];
  for (let i = 0; i < 65; i += 1) {
    terminals.push({ sessionId: `s${i}`, cols: 80, rows: 24, scrollback: 0, bufferBytes: 1, prompt: 'private text' });
  }
  const result = sanitizeClientHealthMemorySample({
    schemaVersion: 2, recordType: 'client-memory', sessionId: 'sess-cap', terminals,
  });
  assert.equal(result.sample.terminals.length, 64, '65 entries must be capped to 64');
  assert.equal('prompt' in result.sample.terminals[0], false, 'unknown keys must be dropped');
});
test('v1 beacon rows are still accepted (no terminals/evictedRecordBytes/savedScrollbackBytes)', () => {
  const result = sanitizeClientHealthMemorySample({
    schemaVersion: 1, recordType: 'client-memory', sessionId: 'sess-v1', kind: 'trend', liveTerminals: 1,
  });
  assert.notEqual(result, null);
  assert.equal('terminals' in result.sample, false);
  assert.equal('evictedRecordBytes' in result.sample, false);
  assert.equal('savedScrollbackBytes' in result.sample, false);
});
test('the client sampler delivers schemaVersion 2 (source pin: deliver() is not exported)', () => {
  const source = readClientHealthMainSource();
  assert.match(source, /schemaVersion: 2,\s*\n\s*recordType: 'client-memory',/,
    'deliver() must send schemaVersion 2 so the server sanitizer treats terminals[]/'
    + 'evictedRecordBytes/savedScrollbackBytes as present, not stripped as unknown v1 keys');
});
test('takeSample() forwards probe.terminals/evictedRecordBytes/savedScrollbackBytes onto the sample', async () => {
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => ({ usedJSHeapSize: 1, totalJSHeapSize: 2, jsHeapSizeLimit: 3 }),
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    getProbe: () => ({
      liveTerminals: 1,
      cachedSnapshotBytes: 0,
      terminals: [{ sessionId: 'a', cols: 80, rows: 24, scrollback: 0, bufferBytes: 1 }],
      evictedRecordBytes: 42,
      savedScrollbackBytes: 7,
    }),
    getSessionId: () => 'session-abc',
  });
  const sample = await sampler.takeSample();
  assert.deepEqual(sample.terminals, [{ sessionId: 'a', cols: 80, rows: 24, scrollback: 0, bufferBytes: 1 }]);
  assert.equal(sample.evictedRecordBytes, 42);
  assert.equal(sample.savedScrollbackBytes, 7);
});
test('takeSample() omits v2 fields when the probe does not supply them (older/mocked probe)', async () => {
  const sampler = ClientHealth.createClientMemorySampler({
    getMemoryInfo: () => ({ usedJSHeapSize: 1, totalJSHeapSize: 2, jsHeapSizeLimit: 3 }),
    isCrossOriginIsolated: () => false,
    hasUasmApi: () => false,
    getProbe: () => ({ liveTerminals: 1, cachedSnapshotBytes: 0 }),
    getSessionId: () => 'session-abc',
  });
  const sample = await sampler.takeSample();
  assert.equal('terminals' in sample, false);
  assert.equal('evictedRecordBytes' in sample, false);
  assert.equal('savedScrollbackBytes' in sample, false);
});
test('actual client-health main module sends owner final and memory reports with CSRF keepalive', async () => {
  const requests = [];
  const timers = [];
  const workers = [];
  let resolveMemoryPost;
  const memoryPost = new Promise((resolve) => { resolveMemoryPost = resolve; });
  const authFailures = [];
  let diagnosticResponse = { ok: true, status: 204 };
  let beacons = 0;
  const storage = { getItem: () => '', setItem: () => {} };
  const document = {
    visibilityState: 'hidden', wasDiscarded: false,
    addEventListener: () => {}, removeEventListener: () => {},
  };
  const performance = {
    now: () => 25, timeOrigin: 1000,
    memory: { usedJSHeapSize: 12, totalJSHeapSize: 24, jsHeapSizeLimit: 48 },
    getEntriesByType: () => [],
  };
  const window = {
    ClientHealthCore,
    location: { origin: 'https://ctm.example.test' },
    addEventListener: () => {}, removeEventListener: () => {},
    __ctmBootErrors: [], _ws: null,
    DesktopOwnerAccess: { handleAuthFailure: (error) => authFailures.push(error) },
  };
  window.document = document;
  window.navigator = { sendBeacon: () => { beacons += 1; return true; } };
  window.performance = performance;
  class FakeWorker {
    constructor(url) { this.url = url; this.messages = []; workers.push(this); }
    postMessage(message) { this.messages.push(message); }
  }
  const fetch = async (url, init = {}) => {
    const call = { url: String(url), init };
    requests.push(call);
    if (init.method === 'POST' && JSON.parse(init.body).recordType === 'client-memory') resolveMemoryPost(call);
    return diagnosticResponse;
  };
  const context = vm.createContext({
    module: { exports: {} }, window, document, navigator: window.navigator,
    ClientHealthCore, Worker: FakeWorker, fetch, performance, sessionStorage: storage, localStorage: storage,
    crypto: require('node:crypto').webcrypto, Blob, URL, setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
    addEventListener: () => {}, removeEventListener: () => {}, console: { warn: () => {}, error: () => {} },
  });
  vm.runInContext(readClientHealthMainSource(), context, { filename: 'client-health-main.js' });
  const health = context.module.exports;
  const ownerFixture = await createPrivateContextFixture('csrf-owner');
  await health.start({
    privateContext: ownerFixture.privateContext,
    token: 'legacy-token-must-not-escape',
    diagnosticTransport: {
      reportUrl: '/api/diagnostics/client-health',
      pingUrl: '/api/diagnostics/client-health/ping',
      headers: { 'X-CTM-CSRF': 'vm-csrf' },
    },
    inputLatencyTelemetryEnabled: false,
    getActiveSessionId: () => 'vm-session',
  });
  const publishedHealth = window.__ctmClientHealth;
  assert.ok(publishedHealth, 'the actual client-health runtime API is published on window');
  const flushFinalEnvelope = () => publishedHealth.flushFinalEnvelope();
  const init = workers[0].messages.find((message) => message.type === 'init');
  assert.equal(init.ownerMode, true);
  assert.equal(init.reportUrl, '/api/diagnostics/client-health');
  assert.equal(init.pingUrl, '/api/diagnostics/client-health/ping');
  assert.equal(init.requestHeaders['X-CTM-CSRF'], 'vm-csrf');
  assert.equal(JSON.stringify(init).includes('legacy-token-must-not-escape'), false);
  assert.equal(flushFinalEnvelope(), true);
  const finalRequest = requests.find((call) => call.init.method === 'POST');
  assert.equal(finalRequest.url.includes('token='), false);
  assert.equal(finalRequest.init.keepalive, true);
  assert.equal(finalRequest.init.credentials, 'same-origin');
  assert.equal(new Headers(finalRequest.init.headers).get('x-ctm-csrf'), 'vm-csrf');
  assert.equal(JSON.stringify(finalRequest.init.body).includes('vm-csrf'), false);
  assert.equal(beacons, 0);

  const memoryTimer = timers.find((timer) => timer.delay === 10_000);
  assert.ok(memoryTimer, 'the actual memory sampler schedules its existing initial sample');
  memoryTimer.fn();
  const memoryRequest = await memoryPost;
  assert.equal(JSON.parse(memoryRequest.init.body).recordType, 'client-memory');
  assert.equal(new Headers(memoryRequest.init.headers).get('x-ctm-csrf'), 'vm-csrf');
  assert.equal(memoryRequest.init.keepalive, true);
  assert.equal(beacons, 0);

  diagnosticResponse = {
    ok: false, status: 403,
    clone: () => ({ json: async () => ({ error: 'owner_action_denied' }) }),
  };
  const requestsBeforeActionDenial = requests.length;
  flushFinalEnvelope();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(authFailures.length, 0, 'an action-specific 403 must not expire the owner context');
  assert.equal(requests.length, requestsBeforeActionDenial + 1, 'health reporting remains active after an action denial');

  diagnosticResponse = {
    ok: false, status: 401,
    clone: () => ({ json: async () => ({ error: 'owner_session_expired' }) }),
  };
  const requestsBeforeExpiry = requests.length;
  flushFinalEnvelope();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(authFailures.map(({ status, code }) => ({ status, code })), [
    { status: 401, code: 'owner_session_expired' },
  ]);
  assert.equal(requests.length, requestsBeforeExpiry + 1);
  const terminalRequestCount = requests.length;
  assert.equal(flushFinalEnvelope(), false);
  assert.equal(requests.length, terminalRequestCount, 'terminal auth blocks later health reports');
  ownerFixture.runtime.invalidate();
});
test('actual client-health worker posts owner CSRF privately and drops terminal auth failures', async () => {
  const requests = [];
  const messages = [];
  let nextResponse = { ok: true, status: 204 };
  const self = {
    postMessage: (message) => messages.push(message),
    addEventListener: () => {},
  };
  const context = vm.createContext({
    self,
    postMessage: (message) => messages.push(message),
    ClientHealthCore,
    importScripts: () => {},
    performance: { now: () => 20, timeOrigin: 1000 },
    setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
    indexedDB: undefined,
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init });
      if (init.method === 'POST') return nextResponse;
      return { ok: true, status: 200, json: async () => ({ serverNow: 1020 }) };
    },
  });
  vm.runInContext(readClientHealthWorkerSource(), context, { filename: 'client-health-worker.js' });
  self.onmessage({ data: {
    type: 'init', databaseName: SCOPED_HEALTH_DB, tabId: 'vm-tab', runId: 'vm-run', ownerMode: true,
    reportUrl: '/api/diagnostics/client-health', pingUrl: '/api/diagnostics/client-health/ping',
    requestHeaders: { 'X-CTM-CSRF': 'worker-csrf' },
  } });
  await vm.runInContext('measureClock()', context);
  const ping = requests.find((call) => call.init.method !== 'POST');
  assert.equal(ping.url.includes('token='), false);
  assert.equal(new Headers(ping.init.headers).has('x-ctm-csrf'), false);

  await vm.runInContext('sendEnvelope({ recordType: "incident", incidentId: "vm-incident" })', context);
  const report = requests.find((call) => call.init.method === 'POST');
  assert.equal(report.url.includes('token='), false);
  assert.equal(report.init.keepalive, true);
  assert.equal(report.init.credentials, 'same-origin');
  assert.equal(new Headers(report.init.headers).get('x-ctm-csrf'), 'worker-csrf');
  assert.equal(String(report.init.body).includes('worker-csrf'), false);

  nextResponse = { ok: false, status: 403, clone: () => ({ json: async () => ({ error: 'owner_scope_required' }) }) };
  await vm.runInContext('sendEnvelope({ recordType: "incident", incidentId: "action-denied" })', context);
  assert.equal(vm.runInContext('config.ownerAuthBlocked', context), false);
  assert.equal(messages.at(-1).code, 'owner_scope_required');

  nextResponse = { ok: false, status: 401, clone: () => ({ json: async () => ({ error: 'owner_session_expired' }) }) };
  await vm.runInContext('sendEnvelope({ recordType: "incident", incidentId: "expired" })', context);
  assert.equal(vm.runInContext('config.ownerAuthBlocked', context), true);
  assert.equal(vm.runInContext('retries.length', context), 0);
  const requestCount = requests.length;
  await vm.runInContext('sendEnvelope({ recordType: "incident", incidentId: "must-drop" })', context);
  assert.equal(requests.length, requestCount);
});
test('actual owner fetch wrapper fences held A 401, 403 clone, and rejection after same-session B preparation', async () => {
  const scenarios = [
    {
      name: '401 response',
      install(fixture, entered) {
        const responseGate = deferredResult();
        fixture.setInterceptor(call => {
          if (call.url.pathname !== '/api/private/health') return undefined;
          entered.resolve();
          return responseGate.promise;
        });
        return { release: () => responseGate.resolve(fixture.response({ error: 'owner_session_expired' }, 401)) };
      },
    },
    {
      name: '403 cloned body',
      install(fixture, entered) {
        const bodyGate = deferredResult();
        const bodyEntered = deferredResult();
        fixture.setInterceptor(call => {
          if (call.url.pathname !== '/api/private/health') return undefined;
          entered.resolve();
          return Promise.resolve({
            ok: false,
            status: 403,
            clone: () => ({ json: () => { bodyEntered.resolve(); return bodyGate.promise; } }),
            json: async () => ({ error: 'owner_session_expired' }),
          });
        });
        return { bodyEntered: bodyEntered.promise, release: () => bodyGate.resolve({ error: 'owner_session_expired' }) };
      },
    },
    {
      name: '403 cloned body rejection',
      install(fixture, entered) {
        const bodyGate = deferredResult();
        const bodyEntered = deferredResult();
        fixture.setInterceptor(call => {
          if (call.url.pathname !== '/api/private/health') return undefined;
          entered.resolve();
          return Promise.resolve({
            ok: false,
            status: 403,
            clone: () => ({ json: () => { bodyEntered.resolve(); return bodyGate.promise; } }),
            json: async () => ({ error: 'owner_session_expired' }),
          });
        });
        return { bodyEntered: bodyEntered.promise, release: () => bodyGate.reject(new Error('late clone parse failure')) };
      },
    },
    {
      name: 'fetch rejection',
      install(fixture, entered) {
        const fetchGate = deferredResult();
        fixture.setInterceptor(call => {
          if (call.url.pathname !== '/api/private/health') return undefined;
          entered.resolve();
          return fetchGate.promise;
        });
        return { release: () => fetchGate.reject(new Error('late transport rejection')) };
      },
    },
  ];

  for (const scenario of scenarios) {
    const fixture = createOwnerTransportFixture();
    await fixture.access.prepareDesktopAccess();
    assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-A');
    const entered = deferredResult();
    const release = scenario.install(fixture, entered);
    const request = fixture.window.fetch('/api/private/health', { method: 'GET' });
    await entered.promise;
    if (release.bodyEntered) await release.bodyEntered;
    fixture.setPhase('B');
    await fixture.access.prepareDesktopAccess();
    assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-B');
    assert.equal(fixture.access.isMutationBlocked(), false);
    release.release();
    if (scenario.name === 'fetch rejection') {
      await assert.rejects(request, /late transport rejection/);
    } else {
      await request;
    }
    assert.deepEqual(fixture.hooks.authRequired, [], `${scenario.name} from A cannot notify B`);
    assert.deepEqual(fixture.hooks.retryable, []);
    assert.equal(fixture.access.isMutationBlocked(), false);
    assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-B');
    assert.equal(fixture.calls.filter(call => call.url.pathname === '/api/auth/owner/session')[0].url.pathname, '/api/auth/owner/session');
    assert.equal(fixture.calls.find(call => call.url.pathname === '/api/auth/owner/session' && call.phase === 'A').url.pathname,
      fixture.calls.find(call => call.url.pathname === '/api/auth/owner/session' && call.phase === 'B').url.pathname,
      'B was freshly prepared with the same owner session path');
    assert.match(fixture.access.openWebSocket().protocols[1], /^ctm-ticket\.ticket-B$/u,
      `${scenario.name} from A cannot clear B ticket state`);
  }
});
test('actual owner activity listeners and timers are rebound to B and stale A bodies cannot report', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const listenersA = fixture.listeners.slice();
  const activityBody = deferredResult();
  const activityBodyEntered = deferredResult();
  const requestEntered = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname !== '/api/auth/owner/activity' || call.phase !== 'A') return undefined;
    requestEntered.resolve();
    return Promise.resolve({
      ok: false,
      status: 401,
      json: () => { activityBodyEntered.resolve(); return activityBody.promise; },
    });
  });

  const pointerA = listenersA.find(row => row.type === 'pointerdown').callback;
  const keydownA = listenersA.find(row => row.type === 'keydown').callback;
  pointerA({ isTrusted: true });
  await requestEntered.promise;
  keydownA({ isTrusted: true });
  await activityBodyEntered.promise;
  assert.ok(fixture.timers.some(timer => timer.id === 0), 'A owns a scheduled timer with handle zero');

  fixture.setPhase('B');
  await fixture.access.prepareDesktopAccess();
  assert.ok(fixture.clearedTimers.includes(0), 'fresh B preparation cancels A timer handle zero');
  assert.equal(fixture.removedListeners.length, 3, 'fresh B preparation removes all old activity listeners');
  const listenersB = fixture.listeners.slice(listenersA.length);
  assert.equal(listenersB.length, 3, 'fresh B installs its own activity listeners');

  activityBody.resolve({ error: 'owner_session_expired' });
  await new Promise(setImmediate);
  assert.deepEqual(fixture.hooks.requestError, [], 'late A activity body is discarded before request hook');
  assert.deepEqual(fixture.hooks.authRequired, [], 'late A activity body cannot notify B');
  const callCountBeforeOldEvent = fixture.calls.length;
  pointerA({ isTrusted: true });
  await Promise.resolve();
  assert.equal(fixture.calls.length, callCountBeforeOldEvent, 'a retained A listener cannot send B activity');

  listenersB.find(row => row.type === 'pointerdown').callback({ isTrusted: true });
  await new Promise(setImmediate);
  const bActivity = fixture.calls.findLast(call => call.url.pathname === '/api/auth/owner/activity');
  assert.equal(new Headers(bActivity.init.headers).get('x-ctm-csrf'), 'csrf-B');
  assert.equal(fixture.access.isOwnerActive(), true);
  await fixture.access.logout();
});
