'use strict';

// Client frame-stall probe (frame timing, main-thread heartbeat, visibility
// during the frame, receipt-time host snapshot). A stalled-frame row could not tell an
// idle renderer main thread that Chrome starved of frames from a main thread that was itself
// descheduled, and its `visibility`/`sinceVisibleMs` were read when the burst was REPORTED rather
// than when the frame ran. These fields are the answer — measurement only, no behaviour change and
// no new env flag.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const Core = require('../public/js/client-health-core');
const { createClientDiagHandler } = require('../lib/client-diag-handler');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');

const root = path.join(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

// A synthetic stalled frame carrying the probe inputs (measurement only).
const STALLED_FRAME = {
  startTime: 1_000,
  duration: 30_000,
  renderStart: 31_000,
  styleAndLayoutStart: 31_001,
  firstUIEventTimestamp: 0,
  timeOrigin: 5_000_000,
  heartbeatTicks: 60,
  heartbeatMaxGapMs: 400,
  visibilityChangedInFrame: 1,
  visibilityAtStart: 'hidden',
  scriptsAllCount: 1,
  scriptsAllSumMs: 50,
  scripts: [{
    fn: 'handleActiveSessionListPointerDown',
    source: 'index.html',
    duration: 50,
    forcedStyleAndLayoutDuration: 12,
  }],
};

test('a stalled frame reports 30,000ms from frame start to render beside 50ms of script time', () => {
  const burst = Core.createLoafBurstTracker().record(STALLED_FRAME, 1_000_000);
  assert.ok(burst, 'a 30s frame completes a burst alone');
  const [entry] = burst.entries;

  assert.equal(entry.renderDelayMs, 30_000, 'renderStart 31000 - startTime 1000');
  assert.equal(entry.startMs, 1_000);
  assert.equal(entry.dur, 30_000);
  assert.equal(entry.scriptsAllSumMs, 50, 'the main thread ran 50ms of script inside a 30s frame');
  assert.equal(entry.firstUIEventMs, -1, 'firstUIEventTimestamp 0 means "no first UI event"');
  assert.equal(entry.wallStartAt, 5_001_000, 'timeOrigin 5,000,000 + startTime 1,000');
  assert.equal(entry.heartbeatTicks, 60);
  assert.equal(entry.heartbeatMaxGapMs, 400);
  assert.equal(entry.visibilityChangedInFrame, 1);
  assert.equal(entry.visibilityAtStart, 'hidden');
  // The pre-existing fields are untouched beside them.
  assert.equal(entry.renderStartMs, 31_000);
  assert.equal(entry.styleLayoutStartMs, 31_001);
  assert.equal(entry.fn, 'handleActiveSessionListPointerDown');
});

test('a real first UI event is reported as a rounded integer', () => {
  const [entry] = Core.createLoafBurstTracker()
    .record({ ...STALLED_FRAME, firstUIEventTimestamp: 12_345.6 }, 1_000_000).entries;
  assert.equal(entry.firstUIEventMs, 12_346);
});

test('a frame carrying none of the probe inputs degrades to the -1/0 fallbacks', () => {
  const [entry] = Core.createLoafBurstTracker().record({ duration: 6_000 }, 1_000_000).entries;
  assert.equal(entry.startMs, 0);
  assert.equal(entry.renderDelayMs, -1, 'no renderStart -> no render delay claim');
  assert.equal(entry.firstUIEventMs, -1);
  assert.equal(entry.wallStartAt, -1, 'the core never reads performance.timeOrigin itself');
  assert.equal(entry.heartbeatTicks, -1);
  assert.equal(entry.heartbeatMaxGapMs, -1);
  assert.equal(entry.visibilityChangedInFrame, 0);
  assert.equal(entry.visibilityAtStart, '');
});

test('ticks at the 500ms cadence mean the main thread was free — the frame was starved upstream', () => {
  const ticks = [];
  for (let at = 0; at <= 40_000; at += 500) ticks.push(at);
  const idle = Core.summarizeHeartbeatGap(ticks, 1_000, 30_000);
  assert.equal(idle.ticks, 61, 'every 500ms tick inside [1000, 31000]');
  assert.equal(idle.maxGapMs, 500, 'no gap wider than the cadence: the main thread was running');

  // The same window with one late tick reports that one gap (540ms) instead of
  // claiming the main thread was blocked.
  const jittered = ticks.map(at => (at === 20_000 ? 20_040 : at));
  assert.equal(Core.summarizeHeartbeatGap(jittered, 1_000, 30_000).maxGapMs, 540);
});

test('a window with no ticks reports a gap as wide as the frame itself', () => {
  const blocked = Core.summarizeHeartbeatGap([], 1_000, 30_000);
  assert.equal(blocked.ticks, 0);
  assert.equal(blocked.maxGapMs, 30_000, 'nothing ticked for the whole frame: the main thread was not running');
});

test('the gap is seeded from the last tick BEFORE the window and closed at the window end', () => {
  // The thread stopped before the frame began: the leading gap is real evidence, so it is measured.
  const seeded = Core.summarizeHeartbeatGap([0, 500], 1_000, 6_000);
  assert.equal(seeded.ticks, 0);
  assert.equal(seeded.maxGapMs, 6_500, 'from the last pre-window tick (500) to the window end (7,000)');

  const oneTick = Core.summarizeHeartbeatGap([1_500], 1_000, 6_000);
  assert.equal(oneTick.ticks, 1);
  assert.equal(oneTick.maxGapMs, 5_500, 'the tail from the last tick to the frame end is a gap too');

  const garbage = Core.summarizeHeartbeatGap(null, 1_000, 6_000);
  assert.deepEqual(garbage, { ticks: 0, maxGapMs: 6_000 }, 'a missing ring is an unmeasured one, not a crash');
});

test('a visibility change inside the frame flips the state the frame started under', () => {
  const flipped = Core.resolveVisibilityInWindow({
    startTime: 1_000, duration: 30_000, lastChangeAt: 30_000, current: 'hidden',
  });
  assert.deepEqual(flipped, { visibilityChangedInFrame: 1, visibilityAtStart: 'visible' });

  const flippedBack = Core.resolveVisibilityInWindow({
    startTime: 1_000, duration: 30_000, lastChangeAt: 30_000, current: 'visible',
  });
  assert.deepEqual(flippedBack, { visibilityChangedInFrame: 1, visibilityAtStart: 'hidden' });

  const before = Core.resolveVisibilityInWindow({
    startTime: 1_000, duration: 30_000, lastChangeAt: 900, current: 'hidden',
  });
  assert.deepEqual(before, { visibilityChangedInFrame: 0, visibilityAtStart: 'hidden' });

  const after = Core.resolveVisibilityInWindow({
    startTime: 1_000, duration: 30_000, lastChangeAt: 99_000, current: 'visible',
  });
  assert.deepEqual(after, { visibilityChangedInFrame: 0, visibilityAtStart: 'visible' });

  const never = Core.resolveVisibilityInWindow({ startTime: 1_000, duration: 30_000 });
  assert.deepEqual(never, { visibilityChangedInFrame: 0, visibilityAtStart: '' });
});

test('the window edges count as inside it', () => {
  assert.equal(Core.resolveVisibilityInWindow({
    startTime: 1_000, duration: 30_000, lastChangeAt: 1_000, current: 'hidden',
  }).visibilityChangedInFrame, 1, 'a change at the frame start is inside the frame');
  assert.equal(Core.resolveVisibilityInWindow({
    startTime: 1_000, duration: 30_000, lastChangeAt: 31_000, current: 'hidden',
  }).visibilityChangedInFrame, 1, 'a change at the frame end is inside the frame');
});

// The receipt-time host snapshot on the loaf-burst row.

function diagHarness() {
  const session = {};
  const records = [];
  const handle = createClientDiagHandler({
    getSession: id => (id === 's1' ? session : null),
    recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
    routeLoafBurst: entries => (Array.isArray(entries) && entries.length
      ? { entries, top: entries[0] }
      : null),
  });
  return { handle, records };
}

test('a loaf-burst row carries the server-side host snapshot taken at receipt', () => {
  const before = Date.now();
  const h = diagHarness();
  h.handle({}, { id: 's1', event: 'loaf-burst', details: { entries: [{ fn: 'f', dur: 30_000 }] } });
  const after = Date.now();

  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].event, 'client-loaf-burst');
  assert.deepEqual(h.records[0].details.entries, [{ fn: 'f', dur: 30_000 }], 'the entries are untouched');
  const host = h.records[0].details.host;
  assert.deepEqual(Object.keys(host).sort(), ['freeMemPct', 'loadPerCore', 'receivedAt', 'serverRssMB']);
  assert.equal(host.loadPerCore, Math.round(host.loadPerCore * 100) / 100, 'load per core, 2dp');
  assert.equal(host.freeMemPct, Math.round(host.freeMemPct * 10) / 10, 'free memory percent, 1dp');
  assert.equal(Number.isInteger(host.serverRssMB), true, 'RSS in whole MB');
  assert.ok(host.serverRssMB > 0);
  assert.ok(host.freeMemPct >= 0 && host.freeMemPct <= 100);
  assert.ok(host.loadPerCore >= 0);
  assert.ok(host.receivedAt >= before && host.receivedAt <= after, 'the row carries the server clock, not the client one');
});

test('a host snapshot that cannot be sampled records host: null instead of dropping the row', () => {
  const original = os.loadavg;
  os.loadavg = () => { throw new Error('loadavg unavailable'); };
  try {
    const h = diagHarness();
    h.handle({}, { id: 's1', event: 'loaf-burst', details: { entries: [{ fn: 'f', dur: 1_200 }] } });
    assert.equal(h.records.length, 1, 'the diagnostic row survives a failed host sample');
    assert.equal(h.records[0].details.host, null);
  } finally {
    os.loadavg = original;
  }
});

// Wiring: the run-scoped 500ms ticker, its teardown, and the frame fields it feeds.

async function createPrivateOwner(label) {
  const auth = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: `probe-${label}` };
  const instanceId = `probe-instance-${label}`;
  const fetch = async url => {
    if (url === '/api/auth/identity') {
      return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, identity: { instanceId }, instanceId } }) };
    }
    throw new Error(`unexpected private-scope endpoint: ${url}`);
  };
  const values = new Map();
  const window = {
    location: { origin: 'https://ctm.example.test' },
    crypto: require('node:crypto').webcrypto,
    localStorage: {
      getItem: key => (values.has(key) ? values.get(key) : null),
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    },
    console: { warn() {}, error() {} },
  };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'device' }),
    getRawFetch: () => fetch,
    isMutationBlocked: () => false,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, desktopAccess, scopeApi: PrivateStateScope,
  });
  const lease = await runtime.prepare();
  assert.ok(lease && runtime.isCurrent(lease), 'the fixture private scope is current');
  const privateContext = Object.freeze({
    isCurrent: () => runtime.isCurrent(lease),
    databaseName: name => runtime.databaseName(name, lease),
    sessionStorageKey: name => runtime.key(name, lease),
    registerDisposer: dispose => runtime.registerDisposer(lease, dispose),
  });
  return { runtime, privateContext };
}

function createMainHarness() {
  const probes = [];
  const workers = [];
  const observers = [];
  const listeners = [];
  const removedListeners = [];
  const intervals = [];
  const clearedIntervals = [];
  const storage = new Map();
  const clock = { now: 0 };
  let nextTimer = 0;
  const document = {
    visibilityState: 'visible',
    wasDiscarded: false,
    addEventListener(type, callback, options) { listeners.push({ target: 'document', type, callback, options }); },
    removeEventListener(type, callback, options) { removedListeners.push({ target: 'document', type, callback, options }); },
  };
  const window = {
    location: { origin: 'https://ctm.example.test' },
    document,
    ClientHealthCore: Core,
    navigator: { sendBeacon: () => true },
    __ctmBootErrors: [],
    send: payload => probes.push(payload),
    addEventListener(type, callback, options) { listeners.push({ target: 'window', type, callback, options }); },
    removeEventListener(type, callback, options) { removedListeners.push({ target: 'window', type, callback, options }); },
    DesktopOwnerAccess: { handleAuthFailure() {} },
  };
  class FakeWorker {
    constructor() { this.messages = []; this.terminated = false; workers.push(this); }
    postMessage(message) { this.messages.push(message); }
    terminate() { this.terminated = true; }
  }
  class FakeObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(options) { this.observeOptions = options; }
    disconnect() { this.disconnected = true; }
  }
  const sandbox = {
    module: { exports: {} },
    window,
    document,
    navigator: window.navigator,
    ClientHealthCore: Core,
    Worker: FakeWorker,
    PerformanceObserver: FakeObserver,
    AbortController,
    performance: { now: () => clock.now, timeOrigin: 1_000, getEntriesByType: () => [] },
    crypto: require('node:crypto').webcrypto,
    sessionStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    localStorage: { getItem: () => null },
    fetch: async () => ({ ok: true, status: 204 }),
    Blob,
    URL,
    setTimeout: () => nextTimer++,
    clearTimeout() {},
    setInterval(callback, delay) {
      const handle = nextTimer++;
      intervals.push({ callback, delay, handle });
      return handle;
    },
    clearInterval(handle) { clearedIntervals.push(handle); },
    requestAnimationFrame: () => nextTimer++,
    cancelAnimationFrame() {},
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
  return { health: sandbox.module.exports, probes, workers, observers, listeners, removedListeners, intervals, clearedIntervals, document, clock };
}

test('the 500ms main-thread heartbeat feeds the frame row and is cleared with its run', async () => {
  const harness = createMainHarness();
  const owner = await createPrivateOwner('probe');
  await harness.health.start({ privateContext: owner.privateContext, inputLatencyTelemetryEnabled: false });

  const tick = harness.intervals.find(row => row.delay === 500);
  assert.ok(tick, 'the run starts one 500ms heartbeat interval');
  assert.equal(harness.intervals.filter(row => row.delay === 500).length, 1, 'exactly one ticker');
  const loaf = harness.observers.find(row => row.observeOptions?.type === 'long-animation-frame');
  assert.ok(loaf, 'the long-animation-frame observer is installed');
  const frameEntry = () => ({
    startTime: 1_000, duration: 30_000, renderStart: 31_000, firstUIEventTimestamp: 0, scripts: [],
  });

  for (const at of [1_000, 1_500, 2_000]) { harness.clock.now = at; tick.callback(); }
  harness.clock.now = 31_000;
  loaf.callback({ getEntries: () => [frameEntry()] });

  const beacon = harness.probes.at(-1);
  assert.equal(beacon.event, 'loaf-burst');
  const [entry] = beacon.details.entries;
  assert.equal(entry.startMs, 1_000);
  assert.equal(entry.renderDelayMs, 30_000);
  assert.equal(entry.wallStartAt, 2_000, 'timeOrigin 1,000 + startTime 1,000');
  assert.equal(entry.heartbeatTicks, 3, 'the three ticks inside the frame window');
  assert.equal(entry.heartbeatMaxGapMs, 29_000, 'nothing ticked for the last 29,000ms of the frame');
  assert.equal(entry.visibilityChangedInFrame, 0, 'no visibility change happened during this frame');
  assert.equal(entry.visibilityAtStart, 'visible');

  // A hidden transition INSIDE the frame is attributed to the frame, not to report time.
  const visibility = harness.listeners.find(row => row.type === 'visibilitychange');
  harness.document.visibilityState = 'hidden';
  harness.clock.now = 30_000;
  visibility.callback();
  harness.clock.now = 100_000;
  loaf.callback({ getEntries: () => [frameEntry()] });

  const second = harness.probes.at(-1).details.entries[0];
  assert.equal(second.visibilityChangedInFrame, 1);
  assert.equal(second.visibilityAtStart, 'visible', 'the frame started visible and went hidden inside it');

  assert.equal(harness.health.stop(owner.privateContext), true);
  assert.ok(harness.clearedIntervals.includes(tick.handle), 'teardown clears the heartbeat interval');

  const probesAfterStop = harness.probes.length;
  harness.clock.now = 200_000;
  tick.callback();
  loaf.callback({ getEntries: () => [frameEntry()] });
  assert.equal(harness.probes.length, probesAfterStop, 'a retired run records no further evidence');
  owner.runtime.invalidate();
});

test('the heartbeat ring is per-run — a second run does not inherit the first run’s ticks', async () => {
  const harness = createMainHarness();
  const ownerA = await createPrivateOwner('a');
  await harness.health.start({ privateContext: ownerA.privateContext, inputLatencyTelemetryEnabled: false });
  const tickA = harness.intervals.find(row => row.delay === 500);
  harness.clock.now = 1_500;
  tickA.callback();
  harness.health.stop(ownerA.privateContext);
  ownerA.runtime.invalidate();

  const ownerB = await createPrivateOwner('b');
  await harness.health.start({ privateContext: ownerB.privateContext, inputLatencyTelemetryEnabled: false });
  const tickB = harness.intervals.filter(row => row.delay === 500).at(-1);
  assert.notEqual(tickB.handle, tickA.handle, 'a fresh run gets a fresh ticker');
  harness.clock.now = 31_000;
  const loafB = harness.observers.filter(row => row.observeOptions?.type === 'long-animation-frame').at(-1);
  loafB.callback({ getEntries: () => [{
    startTime: 1_000, duration: 30_000, renderStart: 31_000, firstUIEventTimestamp: 0, scripts: [],
  }] });
  const entry = harness.probes.at(-1).details.entries[0];
  assert.equal(entry.heartbeatTicks, 0, 'the retired run’s tick is not attributed to the new one');
  assert.equal(entry.heartbeatMaxGapMs, 30_000);
  ownerB.runtime.invalidate();
});
