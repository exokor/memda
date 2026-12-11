'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Core = require('../public/js/client-health-core');
const { readServerWithSessionCreate } = require('./helpers/session-create-source');

const root = path.join(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
function boundedAfter(source, anchor, width = 12000) {
  const start = source.indexOf(anchor);
  assert.ok(start >= 0, `missing anchor: ${anchor}`);
  return source.slice(start, start + width);
}

// apiDiagnosticsClientHealth moved VERBATIM out of server.js into
// lib/api/diagnostics.js, so its body now reads server.js bindings as `_deps.<name>`. Tests that
// assert against that body read the module with the seam prefix stripped and appended to the
// server source (same convention as tests/memda-history-request-contract.test.js).
function readServerWithClientHealth() {
  const moduleSource = fs.readFileSync(path.join(root, 'lib', 'api', 'diagnostics.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '')
    .replace(/require\('\.\.\//g, "require('./lib/");
  return `${readServerWithSessionCreate(root)}\n${moduleSource}`;
}

test('browser health runtime replaces the legacy synchronous sampler without recovery actions', () => {
  const html = read('public/index.html');
  const main = read('public/js/client-health-main.js');
  const worker = read('public/js/client-health-worker.js');
  const rootRuntime = read('public/js/root-private-state-runtime.js');
  assert.match(html, /client-health-core\.js/);
  assert.match(html, /client-health-main\.js/);
  assert.match(html, /startClientHealth:\s*_startFreezeRecorder/);
  assert.match(html, /_rootPrivateRuntime\.startClientHealth\(lease, state,/,
    'the inline page passes the captured lease and state into the extracted health starter');
  assert.match(rootRuntime, /function startClientHealth\(lease, state, healthCallbacks = \{\}\)/);
  assert.match(rootRuntime, /const privateContext = createClientHealthContext\(lease\)/);
  assert.match(rootRuntime, /return win\.ClientHealth\.start\(\{[\s\S]{0,160}privateContext,/,
    'the runtime starts health with the exact immutable context created from that lease');
  assert.doesNotMatch(html, /CTM_INPUT_LATENCY_TELEMETRY/);
  assert.doesNotMatch(html, /ctm_freeze_trace_v1|performance\.memory|getElementsByTagName\(['"]\*['"]\)/);
  assert.doesNotMatch(html, /INERT \(|BLOCKED by memory|BLOCKED \(thread stopped/);
  assert.doesNotMatch(`${main}\n${worker}`, /location\.reload|window\.close|sessionStorage\.clear/);
  assert.match(main, /collectorP99Ms/);
  assert.match(main, /getActiveSessionId/);
  assert.match(main, /getLastWebSocketMessageAt/);
  assert.match(main, /probeServer/);
  assert.match(main, /sentPerformanceEvidenceVersion/);
  assert.match(main, /forcedStyleAndLayoutDuration/);
  assert.match(main, /sourceFunctionName/);
  assert.match(main, /recordRenderSpan/);
  assert.match(main, /function recordWake\(/);
  assert.match(main, /function recordError\(/);
  assert.match(main, /type: 'interaction'/);
  assert.match(main, /keyboardInteractionTracker\.capture/);
  assert.match(main, /keyboardInteractionTracker\.observe/);
  assert.match(main, /inputLatencyTelemetryEnabled/);
  assert.match(main, /wake:\s*wake/);
  assert.match(main, /const key = `\$\{clientId\}:\$\{socketGeneration\}:\$\{sessionId\}`/);
  assert.match(main, /readTabLease/);
  assert.doesNotMatch(main, /SafeMode|safeMode|reducedGraphics/);
  assert.match(worker, /db\.transaction\(STORE_NAME, 'readwrite'\)/,
    'worker owns best-effort diagnostics persistence');
  assert.match(main, /runtimeErrorRollup/);
  assert.match(worker, /message\.type === 'heartbeat'/);
  assert.match(worker, /ClientHealthCore\.classifyWatchdogTick/);
  assert.match(worker, /ClientHealthCore\.classifyPaintLiveness/);
  assert.match(worker, /workerTickDeltaMs/);
});

test('server health ingest uses merged state-sync boundaries and exposes bounded diagnostics', () => {
  const server = readServerWithClientHealth();
  const staticApi = read('lib/api/static.js');
  const clientDiagHandler = read('lib/client-diag-handler.js');
  // The route registration for this path moved to
  // lib/api/diagnostics.js (handler body/dispatch-only extraction); the handler body itself
  // (apiDiagnosticsClientHealth) was then moved VERBATIM into that module, so `server` above
  // already carries its source with the `_deps.` seam prefix stripped.
  const diagnosticsApi = read('lib/api/diagnostics.js');
  assert.match(diagnosticsApi, /\/api\/diagnostics\/client-health\/recent/);
  // snapshotForClient(...) was only called by the ack-stall heal ladder's worker-message
  // handler, deleted by the delivery-path reset -- latestForSession is this endpoint's
  // own real merge path and stays.
  assert.match(server, /latestForSession\(/);
  assert.match(server, /processLanes/);
  assert.match(server, /performance: envelope\.performance/);
  assert.match(server, /summarizePerformanceEvidence\(envelope\.performance\)/);
  assert.match(server, /formatInputPerformanceHeadline\(performanceSummary/);
  assert.match(staticApi, /__CTM_INPUT_LATENCY_TELEMETRY__/);
  assert.match(server, /CTM_INPUT_LATENCY_TELEMETRY\s*\?\s*_perfWrap\('pty:onData:raw'/);
  assert.match(server, /loafScript=/);
  assert.match(server, /stateSync: mergedRows/);
  assert.match(server, /serverBootId/);
  assert.match(server, /CTM_TEST_DIAGNOSTICS/);
  assert.match(clientDiagHandler, /\^\[a-z0-9\]\[a-z0-9_-\]\{0,39\}\$/,
    'safe_mode telemetry names must pass the bounded client-diag event validator');
  assert.match(clientDiagHandler, /Array\.isArray\(value\)[\s\S]*values\.every\(\(item\) => typeof item === 'string'\)/,
    'bounded evidence code arrays must survive the client-diag sanitizer');
});

test('input telemetry fields, incident allowlist, and browser kill switch stay wired end to end', () => {
  const html = read('public/index.html');
  const main = read('public/js/client-health-main.js');
  const core = read('public/js/client-health-core.js');
  const ingest = read('lib/client-health-ingest.js');
  const server = readServerWithClientHealth();

  assert.match(main, /firstUIEventTimestamp:\s*entry\.firstUIEventTimestamp/);
  assert.match(core, /kind:\s*'interaction_stall'/);
  assert.match(ingest, /CLIENT_INCIDENT_KINDS[\s\S]*'interaction_stall'/);
  assert.match(ingest, /firstUIEventTimestamp=/);
  assert.match(boundedAfter(server, 'formatInputPerformanceHeadline(performanceSummary'), /enabled:\s*_typingInteractionTelemetryEnabled/);
  assert.doesNotMatch(html, /CTM_INPUT_LATENCY_TELEMETRY/);
});

test('client health worker persists run lifecycle and never reports timer age as a memory cause', () => {
  const worker = read('public/js/client-health-worker.js');
  const sendEnvelope = worker.match(/async function sendEnvelope\(envelope\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(worker, /recordType: 'run'/);
  assert.match(worker, /message\.type === 'lifecycle-transition'/);
  assert.doesNotMatch(worker, /armSafeModeIfNeeded|suspensionStreak|suspension-streak/);
  assert.match(sendEnvelope, /retries\.push\(envelope\);/,
    'diagnostic transport failure is bounded locally rather than causing recovery');
  assert.match(worker, /const rows = retries\.splice\(0, retries\.length\)/);
  assert.match(worker, /activeIncident\.kind !== result\.kind/);
  assert.doesNotMatch(worker, /heap|memory|INERT/);
});

test('lifecycle beacons reuse client-health ingest with bounded event-id dedupe only', () => {
  const server = readServerWithClientHealth();
  const start = server.indexOf("if (raw?.recordType === 'lifecycle')");
  const end = server.indexOf('const envelope = sanitizeClientHealthEnvelope(raw);', start);
  const lifecycleRoute = server.slice(start, end);
  assert.ok(start > 0 && end > start, 'lifecycle branch must precede legacy incident sanitization');
  assert.match(lifecycleRoute, /sanitizeClientHealthLifecycleEnvelope\(raw\)/);
  assert.match(lifecycleRoute, /prior\.events\.has\(lifecycle\.eventId\)/);
  assert.match(lifecycleRoute, /prior\.count >= 20/);
  assert.match(lifecycleRoute, /_recentClientHealthLifecycleEvents\.upsert\(lifecycle\)/);
  assert.doesNotMatch(lifecycleRoute, /recordSessionDiagnostic|telemetry\.track|raw\.(tabId|runId|reason)/);
  assert.match(server, /lifecycleEvents:\s*_recentClientHealthLifecycleEvents\.list\(\)/);
});

// The diagnostics beacon must never issue a token-authenticated request when no token is
// available. `start()` builds the fallback transport URL from `options.token`; an empty token used
// to yield a literal `?token=`, which the server rule (`lib/auth-rules/init/02.js:870` requires a
// token) rejects with a 400 -- a console error the render suite treats as fatal. These cases pin the
// fix: no token => no token-query transport at all; a token => the beacon still fires and carries it.
function frozenPrivateContext() {
  return Object.freeze({
    isCurrent: () => true,
    databaseName: () => `ctm-private-v1-${'a'.repeat(64)}-client-health`,
    sessionStorageKey: () => 'ctm-private-v1-test-client-health-tab',
    registerDisposer: () => true,
  });
}

function createBeaconHarness() {
  const beaconUrls = [];
  const workers = [];
  const storage = new Map();
  const document = {
    visibilityState: 'visible', wasDiscarded: false,
    addEventListener() {}, removeEventListener() {},
  };
  const window = {
    location: { origin: 'https://ctm.example.test' },
    document,
    ClientHealthCore: Core,
    navigator: { sendBeacon: url => { beaconUrls.push(String(url)); return true; } },
    __ctmBootErrors: [],
    send() {},
    addEventListener() {}, removeEventListener() {},
    DesktopOwnerAccess: { handleAuthFailure() {} },
  };
  class FakeWorker {
    constructor() { this.messages = []; this.terminated = false; workers.push(this); }
    postMessage(message) { this.messages.push(message); }
    terminate() { this.terminated = true; }
  }
  class FakeObserver { observe() {} disconnect() {} }
  const noop = () => 0;
  const sandbox = {
    module: { exports: {} }, window, document, navigator: window.navigator,
    ClientHealthCore: Core, Worker: FakeWorker, PerformanceObserver: FakeObserver, AbortController, Blob, URL,
    performance: { now: () => 0, timeOrigin: 0, getEntriesByType: () => [] },
    crypto: require('node:crypto').webcrypto,
    sessionStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    localStorage: { getItem: () => null },
    fetch: async () => ({ ok: true, status: 204 }),
    setTimeout: noop, clearTimeout() {}, setInterval: noop, clearInterval() {},
    requestAnimationFrame: noop, cancelAnimationFrame() {},
    console: { warn() {}, error() {} },
  };
  window.window = window;
  Object.assign(window, {
    setTimeout: sandbox.setTimeout, clearTimeout: sandbox.clearTimeout,
    setInterval: sandbox.setInterval, clearInterval: sandbox.clearInterval,
    requestAnimationFrame: sandbox.requestAnimationFrame, cancelAnimationFrame: sandbox.cancelAnimationFrame,
    PerformanceObserver: FakeObserver, performance: sandbox.performance, sessionStorage: sandbox.sessionStorage,
  });
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/client-health-main.js'), sandbox, { filename: 'client-health-main.js' });
  return { health: sandbox.module.exports, window, workers, beaconUrls };
}

test('with no token the beacon rides the bare same-origin path and never an empty token= query', async () => {
  const harness = createBeaconHarness();
  const run = await harness.health.start({ privateContext: frozenPrivateContext(), inputLatencyTelemetryEnabled: false });
  assert.ok(run && run.tabId, 'the run still starts; the transport is the bare loopback-trusted path');
  const init = harness.workers[0].messages.find(message => message.type === 'init');
  // A token-less health beacon was once withheld entirely, which suppressed a report the server
  // DOES accept: the route is loopback-trusted, so a token-less same-origin POST is authorized
  // (public/js/terminal/runtime-13.js:986 already posts `_reportResumeBeacon` to this exact path
  // with no token, and the same loopback-trust rule admits the token-less GET uploads route).
  assert.equal(init.reportUrl, '/api/diagnostics/client-health',
    'no token yields the bare path -- never a `?token=` query, and never a withheld beacon');
  assert.equal(init.pingUrl, '/api/diagnostics/client-health/ping');
  assert.equal(init.reportUrl.includes('token='), false, 'an empty token must never be serialized into the URL');
  harness.window.__ctmClientHealth.flushFinalEnvelope();
  assert.equal(harness.beaconUrls.length, 1, 'the loopback-trusted beacon is issued');
  assert.equal(harness.beaconUrls[0], '/api/diagnostics/client-health');
  assert.equal(harness.beaconUrls.some(url => /[?&]token=(&|$)/.test(url)), false,
    'no beacon request carries an empty token= query');
});

test('the owner CSRF transport still wins over the token-less fallback', async () => {
  const harness = createBeaconHarness();
  const run = await harness.health.start({
    privateContext: frozenPrivateContext(),
    diagnosticTransport: { reportUrl: '/api/diagnostics/client-health', pingUrl: '/api/diagnostics/client-health/ping', headers: { 'X-CTM-CSRF': 'csrf-tok' } },
    inputLatencyTelemetryEnabled: false,
  });
  const init = harness.workers[0].messages.find(message => message.type === 'init');
  assert.equal(init.ownerMode, true);
  assert.equal(init.reportUrl, '/api/diagnostics/client-health');
  assert.equal(init.reportUrl.includes('token='), false, 'the owner transport never serializes a token query');
  assert.equal(init.requestHeaders['X-CTM-CSRF'], 'csrf-tok');
});

test('a real token still enables the beacon and its URL carries that token', async () => {
  const harness = createBeaconHarness();
  const run = await harness.health.start({ privateContext: frozenPrivateContext(), token: 'owner-tok-42', inputLatencyTelemetryEnabled: false });
  assert.ok(run && run.tabId);
  const init = harness.workers[0].messages.find(message => message.type === 'init');
  assert.equal(init.reportUrl, '/api/diagnostics/client-health?token=owner-tok-42');
  assert.equal(init.pingUrl, '/api/diagnostics/client-health/ping?token=owner-tok-42');
  harness.window.__ctmClientHealth.flushFinalEnvelope();
  assert.equal(harness.beaconUrls.length, 1, 'the authenticated beacon is still issued');
  assert.equal(harness.beaconUrls[0], '/api/diagnostics/client-health?token=owner-tok-42');
});
