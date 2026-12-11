// @test-inputs: ../public/index.html ../public/js/core/away-banner.js ../public/js/index/

'use strict';

// An unpaired desktop must stop polling authenticated APIs. The page decides "this browser
// is not paired with this computer yet" in _showDesktopPairingRequired(); while that banner is up
// (index.html ~line 36200) about a dozen boot pollers kept firing authenticated /api reads, every
// one a 401.
//
// This test loads the REAL poller code — index.html's inline functions and public/js/core/away-banner.js
// — out of the composed client source (readDashboardClientSource, the same read the shipped page is
// built from) and runs each in a vm realm with a stubbed fetch, stubbed timers and an injected clock.
// No real sleeps: the chains are drained with microtask turns (setImmediate-free), so the
// test-timing lint has nothing to flag.
//
// The gate is one page-level object, window.CtmDesktopAuthGate, whose ONLY writers are the desktop
// banner functions. It defaults to `unpaired:false`, so a paired / owner / legacy-loopback / device
// page — anything that never reaches _showDesktopPairingRequired — behaves exactly as before.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const DASH = readDashboardClientSource(ROOT); // composed index.html + its js/index/* part files
const AWAY_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'away-banner.js'), 'utf8');

// ── helpers ───────────────────────────────────────────────────────────────────────────────────────

/** A `/api/*` body rich enough that pollServiceStatus() runs to its reschedule without throwing. */
function apiBody() {
  return { instance: {}, sync: null, ctm: { pid: 1, uptime: 0 }, memda: { running: false } };
}

/** A permissive DOM element: every property read/write the pollers do lands here. */
function domElement() {
  return {
    style: {}, dataset: {}, className: '', textContent: '', innerHTML: '', hidden: false,
    classList: { contains: () => false, add() {}, remove() {} },
    setAttribute() {}, appendChild() {}, children: [],
  };
}

/** The document the pollers render into — permissive, but no real timers or network. */
function makeDoc() {
  return {
    hidden: false,
    visibilityState: 'visible',
    readyState: 'complete',
    getElementById() { return domElement(); },
    querySelector() { return null; },
    createElement() { return domElement(); },
    addEventListener() {},
    removeEventListener() {},
  };
}

/**
 * A page realm: the sandbox globals the inline script's pollers reach, plus counters for every
 * fetch and every timer they ask for (nothing fires until the test fires it).
 */
function makePage() {
  const calls = { fetch: [], timeout: [], timeoutFns: [], clearTimeout: [], interval: [], intervalFns: [], sweep: 0, grants: 0, ownerAsks: 0 };
  const window = {};
  const sandbox = {
    window,
    console,
    Promise, Object, Array, Number, String, Math, Date, Error, JSON, Boolean, Set, Map, RegExp, Symbol, Function,
    encodeURIComponent, decodeURIComponent,
    setTimeout: (fn, ms) => { calls.timeout.push(ms); calls.timeoutFns.push(fn); return calls.timeout.length; },
    clearTimeout: (id) => { calls.clearTimeout.push(id); },
    setInterval: (fn, ms) => { calls.interval.push(ms); calls.intervalFns.push(fn); return calls.interval.length; },
    clearInterval: () => {},
    document: makeDoc(),
    fetch: (url) => { calls.fetch.push(String(url)); return Promise.resolve({ ok: true, status: 200, json: async () => apiBody() }); },
    state: { token: 'tok-page', sessions: new Map() },
    _svcPollTimer: null,
    GLOBAL_BANNER_POLL_MS: 20000,
    updateInstanceBadge: () => {}, formatUptime: () => '0s', _renderInstanceProfileMenu: () => {},
    renderGlobalIncidentBanner: () => {}, setMemdaRestartFacts: () => {}, renderProviderRoutingNotice: () => {},
    applyUploadBannerDecision: () => {},
    _runSessionStatusTagSweep: () => { calls.sweep += 1; },
    syncProgramGrantCards: () => { calls.grants += 1; },
  };
  sandbox.CtmOwnerAsks = { sync: () => { calls.ownerAsks += 1; } };
  // public/js/app/restart-banner.js (not loaded here) supplies the `&restart_id=` suffix pollServiceStatus
  // appends for a pending restart press; with none pending it is the empty string.
  sandbox._pendingRestartStatusQuery = () => '';
  const ctx = vm.createContext(sandbox);
  return { sandbox, window, calls, ctx };
}

/** Load the REAL named functions from the composed client source into the realm. */
function loadFns(ctx, names) {
  for (const name of names) {
    vm.runInContext(extractFunctionSource(DASH, name, { kind: 'function' }).text, ctx);
  }
}

/** Install the real gate (its own factory, run in-realm) plus its banner-flip writers. */
function installGate(page) {
  loadFns(page.ctx, ['_createCtmDesktopAuthGate', '_fillDesktopAuthRequired', '_showDesktopPairingRequired', '_hideDesktopOwnerAuthRequired']);
  const gate = vm.runInContext('_createCtmDesktopAuthGate()', page.ctx);
  page.window.CtmDesktopAuthGate = gate;
  return gate;
}

/** A slice of the composed source between two anchors, end anchor included. */
function sliceBlock(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor);
  assert.ok(start >= 0, `missing anchor: ${startAnchor}`);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  assert.ok(end > start, `missing end anchor: ${endAnchor}`);
  return source.slice(start, end + endAnchor.length);
}

/** Drain the promise chains (fetch → json → render → reschedule) with microtask turns only. */
async function drain() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

const res = (status, payload) => ({ status, ok: status >= 200 && status < 300, json: async () => payload });

// ── The gate object and its only writers ───────────────────────────────────────────────────

test('the gate defaults to paired, flips on the pairing banner only, and back on the auth reset', () => {
  const page = makePage();
  const gate = installGate(page);

  assert.equal(gate.unpaired, false, 'defaults to "not unpaired" so a normal page is untouched');

  vm.runInContext("_showDesktopPairingRequired('pair_required')", page.ctx);
  assert.equal(gate.unpaired, true, 'the pairing banner is the one writer that sets unpaired');

  vm.runInContext('_hideDesktopOwnerAuthRequired()', page.ctx);
  assert.equal(gate.unpaired, false, 'the shared auth-reset clears it');
});

test('ready resolves once the page first knows its auth state; whenPaired runs now or on flip-back', async () => {
  const page = makePage();
  const gate = installGate(page);
  let readySettled = false;
  gate.ready.then(() => { readySettled = true; });
  await drain();
  assert.equal(readySettled, false, 'ready is pending until the page decides');

  let resumed = 0;
  gate.whenPaired(() => { resumed += 1; });
  assert.equal(resumed, 1, 'already paired: the resume hook runs immediately (a callback, not a timer)');

  vm.runInContext("_showDesktopPairingRequired('pair_required')", page.ctx);
  await drain();
  assert.equal(readySettled, true, 'the first decision settles ready');

  let deferred = 0;
  gate.whenPaired(() => { deferred += 1; });
  assert.equal(deferred, 0, 'while unpaired the hook is held, not run');

  vm.runInContext('_hideDesktopOwnerAuthRequired()', page.ctx);
  assert.equal(deferred, 1, 'flipping back to paired runs the held hook exactly once');
});

// ── The index.html boot pollers ───────────────────────────────────────────────────────────

const INDEX_POLLERS = [
  { name: 'pollServiceStatus', url: '/api/services/status' },
  { name: 'pollProviderRoutingNotice', url: '/api/models/health' },
  { name: 'pollUploadDegradedStatus', url: '/api/diagnostics/uploads' },
];

for (const poller of INDEX_POLLERS) {
  test(`${poller.name} issues no request once the browser is known unpaired`, async () => {
    const page = makePage();
    const gate = installGate(page);
    loadFns(page.ctx, ['_ctmDesktopAuthGateBlocked', '_ctmDesktopAuthGateWhenPaired', '_rescheduleServiceStatusPoll',
      'pollServiceStatus', 'pollProviderRoutingNotice', 'pollUploadDegradedStatus', 'refreshProviderRoutingNoticeOnce']);

    // The page has decided: pairing required (the server's own 401 answer).
    vm.runInContext("_showDesktopPairingRequired('pair_required')", page.ctx);
    assert.equal(gate.unpaired, true);

    vm.runInContext(`${poller.name}()`, page.ctx);
    await drain();
    assert.deepEqual(page.calls.fetch, [], `${poller.name} must fetch nothing while unpaired`);
    assert.deepEqual(page.calls.timeout, [], `${poller.name} must schedule nothing while unpaired`);
  });

  test(`${poller.name} runs unchanged when the gate is not unpaired`, async () => {
    const page = makePage();
    installGate(page);
    loadFns(page.ctx, ['_ctmDesktopAuthGateBlocked', '_ctmDesktopAuthGateWhenPaired', '_rescheduleServiceStatusPoll',
      'pollServiceStatus', 'pollProviderRoutingNotice', 'pollUploadDegradedStatus', 'refreshProviderRoutingNoticeOnce']);

    assert.equal(page.window.CtmDesktopAuthGate.unpaired, false, 'default: not unpaired');
    await vm.runInContext(`${poller.name}()`, page.ctx);
    await drain();
    assert.ok(page.calls.fetch.length >= 1, `${poller.name} must still reach the network`);
    assert.ok(page.calls.fetch[0].startsWith(poller.url), `expected a ${poller.url} read, got ${page.calls.fetch[0]}`);
  });
}

test('the owner-asks / grant-card interval fetches nothing while unpaired, and resumes on the normal path once paired', async () => {
  const page = makePage();
  const gate = installGate(page);
  loadFns(page.ctx, ['_ctmDesktopAuthGateBlocked']);

  // The real boot interval (index.html ~line 27418), run so its callback is captured by our stub.
  vm.runInContext(sliceBlock(DASH,
    'setInterval(() => { if (_ctmDesktopAuthGateBlocked()) return;',
    '}, 3000);'), page.ctx);
  assert.equal(page.calls.intervalFns.length, 1, 'the boot interval registered exactly one callback');

  const tick = page.calls.intervalFns[0];
  vm.runInContext("_showDesktopPairingRequired('pair_required')", page.ctx);
  tick();
  assert.equal(page.calls.ownerAsks, 0, 'no /api/owner-asks read while unpaired');
  assert.equal(page.calls.grants, 0, 'no program-grant read while unpaired');
  assert.equal(page.calls.sweep, 0, 'no private-state sweep while unpaired');

  vm.runInContext('_hideDesktopOwnerAuthRequired()', page.ctx);
  tick();
  assert.equal(page.calls.ownerAsks, 1, 'resumes on the interval\'s own normal path once paired');
  assert.equal(page.calls.grants, 1);
  assert.equal(page.calls.sweep, 1);
});

test('the service-status poller resumes on the normal path when the gate flips back', async () => {
  const page = makePage();
  const gate = installGate(page);
  loadFns(page.ctx, ['_ctmDesktopAuthGateBlocked', '_ctmDesktopAuthGateWhenPaired', '_rescheduleServiceStatusPoll',
    'pollServiceStatus', 'refreshProviderRoutingNoticeOnce', 'pollProviderRoutingNotice', 'pollUploadDegradedStatus']);

  vm.runInContext("_showDesktopPairingRequired('pair_required')", page.ctx);
  vm.runInContext('pollServiceStatus()', page.ctx);
  await drain();
  assert.deepEqual(page.calls.fetch, [], 'nothing fetched while unpaired');

  vm.runInContext('_hideDesktopOwnerAuthRequired()', page.ctx);
  await drain();
  assert.ok(page.calls.timeout.length >= 1, 'the resume hook re-armed the poller on the normal path');
  page.calls.timeoutFns.forEach((fn) => fn());
  await drain();
  assert.ok(page.calls.fetch.length >= 1, 'and the re-armed poll then read /api/services/status');
  assert.ok(page.calls.fetch[0].startsWith('/api/services/status'), `got ${page.calls.fetch[0]}`);
});

// ── the sidebar's /api/machines reader (public/js/core/away-banner.js) ─────────

/** A captured timer chain: nothing fires until the test says so. */
function makeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    pending,
    setTimeoutFn(fn, ms) { seq += 1; pending.set(seq, { fn, ms }); return seq; },
    clearTimeoutFn(id) { pending.delete(id); },
    next() {
      const [id, entry] = [...pending.entries()][0] || [];
      assert.ok(entry, 'expected a pending timer');
      pending.delete(id);
      entry.fn();
      return entry.ms;
    },
    delays() { return [...pending.values()].map((entry) => entry.ms); },
  };
}

/** A real gate (index.html's own factory, run in this realm) plus a flipper the test drives. */
function awayGate() {
  const ctx = vm.createContext({ Promise, Object, Number, String, Array, Math, Date, Error, Set });
  vm.runInContext(extractFunctionSource(DASH, '_createCtmDesktopAuthGate', { kind: 'function' }).text, ctx);
  const gate = vm.runInContext('_createCtmDesktopAuthGate()', ctx);
  return { gate, flip: (unpaired) => gate._setUnpaired(unpaired) };
}

/** The away-banner module in a bare realm (no window/document) with an injected clock + timers. */
function awayRealm(options) {
  const timers = makeTimers();
  const reads = [];
  const sandbox = {
    setTimeout: timers.setTimeoutFn,
    clearTimeout: timers.clearTimeoutFn,
    fetch: (url) => { reads.push(String(url)); return Promise.resolve({ status: 401, ok: false, json: async () => ({}) }); },
    Promise, Object, Number, String, Array, Math, Date, Error, JSON, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(AWAY_SRC, sandbox);
  const controller = vm.runInContext('startAwayBanner', sandbox)(Object.assign({
    fetchImpl: sandbox.fetch,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    token: 'tok-away',
    now: () => 1750000000000,
  }, options || {}));
  return { timers, reads, controller };
}

test('the sidebar /api/machines reader starts nothing while the page is unpaired', () => {
  const { gate } = awayGate();
  gate._setUnpaired(true);
  const realm = awayRealm({ authGate: gate });
  assert.deepEqual(realm.timers.delays(), [], 'no timer scheduled');
  assert.deepEqual(realm.reads, [], 'no read issued');
});

test('the sidebar reader runs unchanged when not unpaired, and pauses then resumes on the gate flip', async () => {
  const { gate } = awayGate();
  const realm = awayRealm({ authGate: gate });
  // Normal (paired) start: the first read is scheduled, and firing it reads /api/machines.
  // Each tick ALSO fires its own
  // fire-and-forget `/api/owner-presence` read FIRST (public/js/core/away-banner.js readPresence()),
  // so the away sentence can name the host the owner is actually on. The /api/machines read itself is
  // unchanged; the presence read is advisory and never gates the banner.
  assert.equal(realm.timers.delays().length, 1, 'one pending timer');
  realm.timers.next();
  await drain();
  assert.deepEqual(realm.reads, ['/api/owner-presence?token=tok-away', '/api/machines?token=tok-away'],
    'the away reader reads owner-presence then /api/machines');

  // Now the page decides "unpaired": the next tick pauses instead of reading.
  gate._setUnpaired(true);
  realm.timers.next(); // the chain's own reschedule (10 min idle cadence after a 401)
  await drain();
  assert.equal(realm.reads.length, 2, 'paused: no further read');
  assert.deepEqual(realm.timers.delays(), [], 'paused: nothing scheduled');

  // Pairing succeeds: the gate runs the held resume hook, which re-enters the normal path.
  gate._setUnpaired(false);
  assert.equal(realm.timers.delays().length, 1, 'resumed on the normal path');
  realm.timers.next();
  await drain();
  assert.equal(realm.reads.length, 4, 'the reader reads again after the flip');
});

test('in a page realm the auto-start schedules nothing while unpaired', () => {
  const listeners = [];
  const timers = makeTimers();
  const gate = { unpaired: true, whenPaired() {} };
  const sandbox = {
    window: {},
    document: { readyState: 'loading', visibilityState: 'visible', addEventListener(type, fn) { listeners.push({ type, fn }); }, getElementById: () => null, createElement: () => domElement() },
    setTimeout: timers.setTimeoutFn,
    clearTimeout: timers.clearTimeoutFn,
    state: { token: 'tok-9' },
    fetch: () => Promise.resolve(res(401, {})),
    CtmDesktopAuthGate: gate,
    Promise, Object, Number, String, Array, Math, Date, Error, JSON, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(AWAY_SRC, sandbox);
  assert.deepEqual(listeners.map((entry) => entry.type), ['DOMContentLoaded'], 'one listener');
  listeners[0].fn();
  assert.deepEqual(timers.delays(), [], 'unpaired page: the sidebar reader schedules no read');
});
