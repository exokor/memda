'use strict';
// @test-inputs: ../public/m/app.js ../public/m/phone-presence.js ../public/m/reconnect-policy.js

// The app.js WIRING half of the relay phone-connection ledger.
//
// public/m/app.js is size-frozen, so every rule lives in public/m/reconnect-policy.js or
// lib/phone-socket-ledger.js and app.js only carries the call sites. These tests drive those REAL
// call sites: the functions below are sliced out of public/m/app.js verbatim and run in a vm realm
// with a fake clock, a fake socket and the real ring — never a source-text assertion, so a
// dropped recordSocketEnd() call or a stale fixed deadline fails the suite.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');
const policy = require('../public/m/reconnect-policy');

const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
const T0 = 1_700_000_000_000;
const silentConsole = { log() {}, warn() {}, error() {} };
// public/m/index.html loads these two core modules before app.js, and an app.js
// helper reads them off `window` — every realm that runs an app.js slice installs the same real modules.
const CTM_CORE_GLOBALS = {
  CTMRemoteOutcomeCodes: require('../public/js/core/remote-outcome-codes'),
  CTMSendOutcome: require('../public/m/send-outcome'),
};

function appFunctionSource(name) {
  return extractFunctionSource(APP_SOURCE, name, { kind: 'function', sourcePath: APP_PATH }).text;
}

function appLineContaining(marker) {
  const index = APP_SOURCE.indexOf(marker);
  assert.ok(index >= 0, `public/m/app.js still contains: ${marker}`);
  return APP_SOURCE.slice(APP_SOURCE.lastIndexOf('\n', index) + 1, APP_SOURCE.indexOf('\n', index));
}

function appStatement(startMarker, endMarker) {
  const start = APP_SOURCE.indexOf(startMarker);
  assert.ok(start >= 0, `public/m/app.js still contains: ${startMarker}`);
  const end = APP_SOURCE.indexOf(endMarker, start);
  assert.ok(end > start, `public/m/app.js still contains: ${endMarker}`);
  return APP_SOURCE.slice(start, end);
}

// One vm realm per harness, so the sliced app functions call each other exactly as the page does.
function loadAppFunctions(names, scope) {
  const context = vm.createContext({ console: silentConsole, ...CTM_CORE_GLOBALS, ...scope });
  for (const name of names) vm.runInContext(appFunctionSource(name), context);
  return context;
}

const resolveFn = (context, name) => vm.runInContext(name, context);

// ---------------------------------------------------------------------------------------------
// A fake clock: app.js schedules its heartbeat/pong/reconnect work through setTimeout, so every
// deadline assertion below is arithmetic on this queue, never a real wait.
// ---------------------------------------------------------------------------------------------
function createClock(startMs = T0) {
  let now = startMs;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => now,
    pending: () => [...timers.values()].map((timer) => timer.at - now),
    setTimeout(fn, ms) {
      sequence += 1;
      timers.set(sequence, { fn, at: now + Math.max(0, Math.round(Number(ms) || 0)) });
      return sequence;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const target = now + Math.max(0, Math.round(Number(ms) || 0));
      let guard = 0;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
        if (!next) break;
        assert.ok((guard += 1) < 1000, 'timer cascade did not settle');
        timers.delete(next.id);
        now = Math.max(now, next.timer.at);
        next.timer.fn();
      }
      now = target;
      return now;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The heartbeat, the pong timer and the ONE liveness check that rides its tick.
// ---------------------------------------------------------------------------------------------
function createLivenessHarness() {
  const clock = createClock();
  const ledger = policy.createSocketLedger();
  const liveness = policy.createWsLiveness({ heartbeatMs: 25_000, minDeadlineMs: 2500 });
  const socket = {
    readyState: 1,
    sent: [],
    closed: false,
    send(text) { socket.sent.push(JSON.parse(text)); },
    close() { socket.closed = true; },
  };
  const state = {
    ws: socket, wsReady: true, wsHeartbeatTimer: null, wsPongTimer: null,
    wsPendingPingNonce: '', wsPingSentAt: 0, wsLastPongAt: 0, wsOpenedAt: T0,
  };
  const calls = { setConnection: [], scheduleWsReconnect: [] };
  const context = loadAppFunctions(
    ['clearWsLivenessTimers', 'failWsLiveness', 'sendWsPing', 'handleWsPong', 'scheduleWsHeartbeat'],
    {
      Date: { now: () => clock.now() },
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (id) => clock.clearTimeout(id),
      state,
      wsLiveness: liveness,
      WS_HEARTBEAT_MS: 25_000,
      isForeground: () => true,
      isWsOpen: (candidate) => !!candidate && candidate.readyState === 1,
      markHostReachable() {},
      navigator: { onLine: true },
      setConnection: (status, label) => calls.setConnection.push([status, label]),
      scheduleWsReconnect: (reason, delayMs, climb) => calls.scheduleWsReconnect.push([reason, delayMs, climb]),
      recordSocketEnd: (trigger, event) => ledger.record(trigger, {
        code: event?.code, reason: event?.reason, now: clock.now(), openedAt: state.wsOpenedAt, liveness: liveness.snapshot(),
      }),
    },
  );
  return { clock, ledger, liveness, socket, state, calls, context, sendWsPing: resolveFn(context, 'sendWsPing') };
}

test('a heartbeat pong 8 s late with other frames flowing keeps the socket and shows Slow connection', () => {
  const harness = createLivenessHarness();
  harness.context.scheduleWsHeartbeat();
  harness.clock.advance(25_000);
  assert.equal(harness.socket.sent.length, 1);
  assert.deepEqual({ type: harness.socket.sent[0].type, reason: harness.socket.sent[0].reason }, { type: 'ping', reason: 'heartbeat' });

  harness.liveness.observeInbound(harness.clock.now()); // other frames keep arriving while the pong is out
  harness.clock.advance(2500); // the pong deadline elapses
  assert.equal(harness.socket.closed, false, 'a late heartbeat pong never closes the socket');
  assert.deepEqual(harness.calls.setConnection, [['stale', 'Slow connection']]);
  assert.deepEqual(harness.calls.scheduleWsReconnect, [], 'a slow heartbeat is not a reconnect');
  assert.equal(harness.ledger.size(), 0, 'nothing ended the connection, so the ring stays empty');
  assert.equal(harness.state.ws.readyState, 1);

  harness.clock.advance(5500); // the pong lands, 8 s late
  harness.context.handleWsPong({ nonce: harness.socket.sent[0].nonce });
  assert.equal(harness.socket.closed, false);
  assert.equal(harness.liveness.snapshot().srttMs, 8000, 'the late pong is measured, not ignored');
  assert.deepEqual(harness.calls.scheduleWsReconnect, []);
  assert.deepEqual(harness.clock.pending(), [25_000], 'exactly one heartbeat tick is armed — no second interval');
});

test('45 s with no inbound frame closes once, with trigger pong_dead, riding the heartbeat tick', () => {
  const harness = createLivenessHarness();
  harness.liveness.observeInbound(T0); // the last frame to arrive: the socket's `hello`
  harness.context.scheduleWsHeartbeat();
  harness.clock.advance(25_000); // tick 1: 25 s of silence -> a heartbeat ping goes out
  assert.equal(harness.socket.sent[0].reason, 'heartbeat');
  harness.clock.advance(2500); // no pong -> Slow connection, and the SAME tick is re-armed
  assert.equal(harness.socket.closed, false);
  assert.equal(harness.ledger.size(), 0);

  harness.clock.advance(25_000); // tick 2 at +52.5 s: 52.5 s of silence -> verdict is `dead`
  assert.equal(harness.socket.closed, true);
  assert.deepEqual(harness.ledger.snapshot().map((item) => item.trigger), ['pong_dead']);
  assert.deepEqual(harness.calls.setConnection, [['stale', 'Slow connection'], ['stale', 'Reconnecting']]);
  assert.deepEqual(harness.calls.scheduleWsReconnect, [['pong_dead', 500, undefined]]);
});

test('a probe with no answer tears down at the MEASURED deadline, not at the old fixed 2.5 s', () => {
  const harness = createLivenessHarness();
  harness.liveness.observePong(3000); // SRTT 3000, RTTVAR 1500 -> RTO 9000
  assert.equal(harness.liveness.pongDeadlineMs(), 9000);
  assert.equal(harness.sendWsPing('visibility'), true);
  harness.clock.advance(2500);
  assert.equal(harness.socket.closed, false, 'the retired fixed 2.5 s deadline would already have torn this down');
  assert.equal(harness.ledger.size(), 0);
  harness.clock.advance(6500);
  assert.equal(harness.socket.closed, true, 'the probe teardown happens at pongDeadlineMs()');
  assert.deepEqual(harness.ledger.snapshot().map((item) => item.trigger), ['pong_dead']);
  assert.deepEqual(harness.calls.scheduleWsReconnect, [['pong_timeout', 500, undefined]]);
});

test('EVERY inbound frame proves the socket alive — even one that will not parse', () => {
  const observed = [];
  const context = vm.createContext({
    console: silentConsole,
    Date,
    window: { ...CTM_CORE_GLOBALS, ClientErrors: { report() {} } },
    wsLiveness: { observeInbound: (nowMs) => observed.push(nowMs) },
    dispatchMobileWsMessage() {},
  });
  vm.runInContext(appFunctionSource('onWsMessage'), context);
  const onWsMessage = resolveFn(context, 'onWsMessage');
  onWsMessage({ data: 'not json at all' });
  onWsMessage({ data: JSON.stringify({ type: 'pong', nonce: 'p1' }) });
  assert.equal(observed.length, 2, 'the observation happens before the parse, so no frame can be missed');
  assert.ok(observed.every((value) => Number.isFinite(value)));
});

// ---------------------------------------------------------------------------------------------
// One ring entry per close, with the right trigger.
// ---------------------------------------------------------------------------------------------
function createCloseHarness(overrides = {}) {
  const ledger = policy.createSocketLedger();
  const liveness = policy.createWsLiveness();
  const handlers = [];
  const calls = { setConnection: [], scheduleWsReconnect: [], recordAuthRecovery: [], verifyMobileAuthIdentity: [] };
  const socket = { addEventListener: (type, handler) => handlers.push({ type, handler }) };
  const state = { ws: socket, wsReady: true, wsOpenedAt: T0 };
  const source = appStatement("ws.addEventListener('close', (event) => {", "\n      ws.addEventListener('message'");
  const context = vm.createContext({
    console: silentConsole,
    ws: socket,
    state,
    lease: { current: true },
    done() {},
    privateLeaseCurrent: () => true,
    clearWsLivenessTimers() {},
    clearWsOpenResetTimer() {},
    resetFallbackRefreshLoop() {},
    wsAuthCloseCode: (event) => Number(event?.code) || 0,
    isMobileAuthClose: (event) => [4001, 4004].includes(Number(event?.code)),
    recordAuthRecovery: (...args) => calls.recordAuthRecovery.push(args),
    verifyMobileAuthIdentity: (...args) => calls.verifyMobileAuthIdentity.push(args),
    setConnection: (status, label) => calls.setConnection.push([status, label]),
    scheduleWsReconnect: (reason, delayMs, climb) => calls.scheduleWsReconnect.push([reason, delayMs, climb]),
    navigator: { onLine: true },
    window: { ...CTM_CORE_GLOBALS, CtmReconnectPolicy: policy },
    recordSocketEnd: (trigger, event) => ledger.record(trigger, {
      code: event?.code, reason: event?.reason, now: T0, openedAt: state.wsOpenedAt, liveness: liveness.snapshot(),
    }),
    ...overrides.scope,
  });
  vm.runInContext(source, context);
  const close = handlers.find((handler) => handler.type === 'close');
  assert.ok(close, 'public/m/app.js still registers the phone WS close listener');
  return { ledger, calls, fireClose: (event) => close.handler(event) };
}

test('close 1012 records restart_1012, labels Updating, retries at a fixed 1000 ms', () => {
  const harness = createCloseHarness();
  harness.fireClose({ code: 1012, reason: 'CTM restart' });
  assert.deepEqual(harness.ledger.snapshot().map((item) => item.trigger), ['restart_1012']);
  assert.equal(harness.ledger.snapshot()[0].code, 1012);
  assert.equal(harness.ledger.snapshot()[0].reason, 'CTM restart');
  assert.deepEqual(harness.calls.setConnection, [['stale', 'Updating']]);
  assert.deepEqual(harness.calls.scheduleWsReconnect, [['restart_1012', 1000, false]], 'climb:false — a planned restart never spends a ladder rung');
  assert.deepEqual(harness.calls.recordAuthRecovery, [], '1012 is a restart, not an auth failure');
});

test('an ordinary close keeps the ladder and records socket_closed', () => {
  const harness = createCloseHarness();
  harness.fireClose({ code: 1006, reason: 'abnormal closure' });
  assert.deepEqual(harness.ledger.snapshot().map((item) => item.trigger), ['socket_closed']);
  assert.deepEqual(harness.calls.setConnection, [['stale', '']]);
  assert.deepEqual(harness.calls.scheduleWsReconnect, [['socket_closed', 1200, true]]);
});

test('an offline close says offline, and an auth close records auth', () => {
  const offline = createCloseHarness();
  offline.fireClose({ code: 1006 });
  assert.deepEqual(offline.calls.setConnection, [['stale', '']]);
  const offlineHarness = createCloseHarness({ scope: { navigator: { onLine: false } } });
  offlineHarness.fireClose({ code: 1006 });
  assert.deepEqual(offlineHarness.calls.setConnection, [['offline', '']]);

  const auth = createCloseHarness();
  auth.fireClose({ code: 4001, reason: 'unauthorized' });
  assert.deepEqual(auth.ledger.snapshot().map((item) => item.trigger), ['auth']);
  assert.equal(auth.ledger.snapshot()[0].code, 4001);
  assert.deepEqual(auth.calls.setConnection, [['stale', 'Reconnecting']]);
  assert.equal(auth.calls.recordAuthRecovery.length, 1);
  assert.equal(auth.calls.verifyMobileAuthIdentity.length, 1);
});

test('the real scheduleWsReconnect spends no ladder rung for a 1012 restart and still redials', () => {
  const clock = createClock();
  const connects = [];
  const state = { wsReconnectTimer: null, wsReconnectAttempt: 3, wsReconnectLog: [] };
  const context = loadAppFunctions(['wsReconnectDelayMs', 'clearWsReconnectTimer', 'scheduleWsReconnect'], {
    Date: { now: () => clock.now() },
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    window: { ...CTM_CORE_GLOBALS, CtmReconnectPolicy: policy },
    state,
    mobilePrivateReady: true,
    privateLeaseCurrent: () => true,
    canReconnectNow: () => true,
    isEdgeBlockedNow: () => false,
    connectWs: (retry) => { connects.push(retry); return Promise.resolve(); },
    setConnection() {},
  });
  const scheduleWsReconnect = resolveFn(context, 'scheduleWsReconnect');

  scheduleWsReconnect('restart_1012', 1000, false);
  assert.equal(state.wsReconnectAttempt, 3, 'the attempt counter is untouched');
  assert.deepEqual(clock.pending(), [1000], 'the fixed delay, with no jitter');
  assert.deepEqual(state.wsReconnectLog.map((row) => row.delayMs), [1000]);
  clock.advance(999);
  assert.deepEqual(connects, []);
  clock.advance(1);
  assert.deepEqual(connects, [true], 'the phone redials after the fixed delay');

  scheduleWsReconnect('socket_closed', 1200, true);
  assert.equal(state.wsReconnectAttempt, 4, 'an ordinary close still climbs');
  const [jittered] = clock.pending();
  assert.ok(jittered >= 250 && jittered <= 1200 * 2 ** 3, `full-jitter backoff, got ${jittered}`);

  scheduleWsReconnect('socket_closed'); // the default call shape keeps climbing too
  assert.equal(state.wsReconnectAttempt, 5);
});

// ---------------------------------------------------------------------------------------------
// The report frame, sent once, right after the next `hello`.
// ---------------------------------------------------------------------------------------------
test('the unsent ring goes out as ONE client-socket-report frame, and only once', () => {
  const ledger = policy.createSocketLedger();
  const sent = [];
  const state = { wsReady: false, wsOpenedAt: T0 };
  const context = vm.createContext({
    console: silentConsole,
    window: { ...CTM_CORE_GLOBALS },
    state,
    socketLedger: ledger,
    ws: { send: (text) => sent.push(JSON.parse(text)) },
  });
  ledger.record('pong_dead', { code: 1006, reason: 'gone', now: T0, openedAt: T0 - 4000, liveness: { srttMs: 120, lastInboundAt: T0 - 100 } });
  ledger.record('hidden', { code: 4100, reason: 'hidden', now: T0, openedAt: T0, liveness: {} });
  const line = appLineContaining('{ const pending = socketLedger.takePending();');
  vm.runInContext(line, context);
  assert.equal(state.wsReady, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'client-socket-report');
  assert.deepEqual(sent[0].entries.map((item) => item.trigger), ['pong_dead', 'hidden']);
  assert.deepEqual(sent[0].entries.map((item) => item.code), [1006, 4100]);
  assert.equal(sent[0].entries[0].openMs, 4000);
  assert.equal(sent[0].entries[0].srttMs, 120);
  assert.equal(sent[0].entries[0].lastInboundAgoMs, 100);
  vm.runInContext(line, context); // a second `hello` on the same ring
  assert.equal(sent.length, 1, 'entries are never reported twice');
  ledger.record('lease', { code: 1006, now: T0, openedAt: T0, liveness: {} });
  vm.runInContext(line, context);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].entries.length, 1);
});

test('stays silent until there is something to report', () => {
  const ledger = policy.createSocketLedger();
  const sent = [];
  const context = vm.createContext({
    console: silentConsole,
    window: { ...CTM_CORE_GLOBALS },
    state: { wsReady: false, wsOpenedAt: T0 },
    socketLedger: ledger,
    ws: { send: (text) => sent.push(text) },
  });
  vm.runInContext(appLineContaining('{ const pending = socketLedger.takePending();'), context);
  assert.deepEqual(sent, [], 'a clean connect sends no frame at all');
});

// ---------------------------------------------------------------------------------------------
// The hidden close (4100), attributed where the cause is known.
// ---------------------------------------------------------------------------------------------
test('the hidden close appends exactly one entry with trigger hidden', () => {
  const { createPhonePresence, WS_CLOSE_HIDDEN } = require('../public/m/phone-presence');
  const recorded = [];
  const closes = [];
  const presence = createPhonePresence({
    getWs: () => ({ close: (code, reason) => closes.push([code, reason]) }),
    setWsReady() {},
    clearFallbackRefreshTimer() {},
    clearWsReconnectTimer() {},
    unsubscribeActiveStream() {},
    getDocument: () => null,
    recordSocketEnd: (trigger, event) => recorded.push({ trigger, code: event?.code, reason: event?.reason }),
    setTimer: (fn) => { fn(); return 1; },
    clearTimer() {},
    isForeground: () => false,
  });
  presence.handleHidden();
  assert.deepEqual(recorded, [{ trigger: 'hidden', code: WS_CLOSE_HIDDEN, reason: 'hidden' }]);
  assert.deepEqual(closes, [[WS_CLOSE_HIDDEN, 'hidden']], 'the close behaviour itself is unchanged');
});

test('phone-presence tolerates a caller that injects no recorder (the rule is unchanged)', () => {
  const { createPhonePresence, WS_CLOSE_HIDDEN } = require('../public/m/phone-presence');
  const closes = [];
  const presence = createPhonePresence({
    getWs: () => ({ close: (code, reason) => closes.push([code, reason]) }),
    setWsReady() {},
    clearFallbackRefreshTimer() {},
    clearWsReconnectTimer() {},
    unsubscribeActiveStream() {},
    getDocument: () => null,
    setTimer: (fn) => { fn(); return 1; },
    clearTimer() {},
    isForeground: () => false,
  });
  presence.handleHidden();
  assert.deepEqual(closes, [[WS_CLOSE_HIDDEN, 'hidden']]);
});

// ---------------------------------------------------------------------------------------------
// EXACTLY ONE entry per socket, first cause wins.
//
// The phone now attributes several ends itself (`pong_dead`, `socket_error`, `hidden`) and then
// still fires again through app.js's own listeners — a deliberate close reaches the `close`
// listener, and the browser follows every `error` with a `close`. Recording both would count every
// teardown as a `socket_closed` too and inflate the exact number this test exists to measure, so the
// ring keeps the FIRST cause and drops the echo. These tests drive the REAL `recordSocketEnd` line
// and the REAL listener statements sliced out of public/m/app.js against the REAL ring.
// ---------------------------------------------------------------------------------------------
function createEndToEndHarness() {
  const clock = createClock();
  const ledger = policy.createSocketLedger();
  const liveness = policy.createWsLiveness({ heartbeatMs: 25_000, minDeadlineMs: 2500 });
  const listeners = [];
  const calls = { setConnection: [], scheduleWsReconnect: [] };
  const socket = {
    readyState: 1,
    sent: [],
    closedWith: null,
    addEventListener: (type, handler) => listeners.push({ type, handler }),
    send(text) { socket.sent.push(JSON.parse(text)); },
    close(code, reason) {
      socket.closedWith = [code, reason];
      // The browser fires `close` after every phone-initiated close; a real WebSocket does the same.
      fire('close', { code: code == null ? 1005 : code, reason: reason || '' });
    },
  };
  const state = {
    ws: socket, wsReady: true, wsHeartbeatTimer: null, wsPongTimer: null,
    wsPendingPingNonce: '', wsPingSentAt: 0, wsOpenedAt: T0,
  };
  const context = vm.createContext({
    console: silentConsole,
    Date: { now: () => clock.now() },
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    state,
    ws: socket,
    lease: { current: true },
    wsLiveness: liveness,
    socketLedger: ledger,
    WS_HEARTBEAT_MS: 25_000,
    WS_FOREGROUND_PONG_TIMEOUT_MS: 2500,
    window: { ...CTM_CORE_GLOBALS, CtmReconnectPolicy: policy, ClientErrors: { report() {} } },
    navigator: { onLine: true },
    isForeground: () => true,
    isWsOpen: (candidate) => !!candidate && candidate.readyState === 1,
    markHostReachable() {},
    mobilePrivateReady: true,
    privateLeaseCurrent: () => true,
    canReconnectNow: () => true,
    isEdgeBlockedNow: () => false,
    done() {},
    clearWsOpenResetTimer() {},
    resetFallbackRefreshLoop() {},
    setConnection: (status, label) => calls.setConnection.push([status, label]),
    scheduleWsReconnect: (reason, delayMs, climb) => calls.scheduleWsReconnect.push([reason, delayMs, climb]),
    wsAuthCloseCode: (event) => Number(event?.code) || 0,
    isMobileAuthClose: (event) => [4001, 4004].includes(Number(event?.code)),
    recordAuthRecovery: () => {},
    verifyMobileAuthIdentity: () => {},
  });
  // The real wiring line, then the real listeners — never a re-implementation of either.
  vm.runInContext(appLineContaining('const recordSocketEnd ='), context);
  vm.runInContext(appStatement("ws.addEventListener('close', (event) => {", "\n      ws.addEventListener('message'"), context);
  // The terminator is the NEXT statement in app.js: appStatement() stops AT the marker, so ending on
  // the listener's own `}, { once: true });` would hand the vm an unclosed function body.
  vm.runInContext(appStatement("ws.addEventListener('error', () => {", "\n      setTimeout(done, 1800);"), context);
  for (const name of ['clearWsLivenessTimers', 'failWsLiveness']) vm.runInContext(appFunctionSource(name), context);
  function fire(type, event) {
    const listener = listeners.find((item) => item.type === type);
    assert.ok(listener, `public/m/app.js still registers the phone WS ${type} listener`);
    listener.handler(event);
  }
  return {
    clock, ledger, liveness, socket, state, calls, context, fire,
    recordSocketEnd: resolveFn(context, 'recordSocketEnd'),
    failWsLiveness: resolveFn(context, 'failWsLiveness'),
  };
}

test('(a): pong_dead then the socket\'s own close event records exactly ONE entry', () => {
  const harness = createEndToEndHarness();
  harness.liveness.observeInbound(T0);
  harness.failWsLiveness('pong_dead');
  assert.ok(harness.socket.closedWith, 'the liveness teardown still closes the socket');
  assert.deepEqual(harness.ledger.snapshot().map((item) => item.trigger), ['pong_dead'],
    'the close listener\'s echo of the same socket is NOT a second `socket_closed` entry');
  assert.equal(harness.ledger.size(), 1);
  assert.equal(harness.ledger.suppressed(), 1, 'the echo is counted as suppressed, not as a socket end');
  // The connection state and the reconnect ladder are untouched by the dedupe (unchanged pre-existing
  // behaviour): the teardown's own label first, then the close listener's generic one. `stale.close()`
  // dispatches its close event synchronously, so the listener's schedule is logged BEFORE the
  // teardown's own — and it is the teardown's 500 ms that survives, since scheduleWsReconnect clears
  // the pending timer before re-arming.
  assert.deepEqual(harness.calls.setConnection, [['stale', 'Reconnecting'], ['stale', '']]);
  assert.deepEqual(harness.calls.scheduleWsReconnect, [['socket_closed', 1200, true], ['pong_dead', 500, undefined]]);
});

test('(b): the hidden close then its 4100 close event records exactly ONE entry, trigger hidden', () => {
  const { createPhonePresence, WS_CLOSE_HIDDEN } = require('../public/m/phone-presence');
  const harness = createEndToEndHarness();
  const presence = createPhonePresence({
    getWs: () => harness.state.ws,
    setWsReady() {},
    clearFallbackRefreshTimer() {},
    clearWsReconnectTimer() {},
    unsubscribeActiveStream() {},
    getDocument: () => null,
    recordSocketEnd: harness.recordSocketEnd,
    setTimer: (fn) => { fn(); return 1; },
    clearTimer() {},
    isForeground: () => false,
  });
  presence.handleHidden();
  assert.deepEqual(harness.socket.closedWith, [WS_CLOSE_HIDDEN, 'hidden'], 'close behaviour is unchanged');
  assert.deepEqual(harness.ledger.snapshot().map((item) => [item.trigger, item.code]), [['hidden', 4100]]);
  assert.equal(harness.ledger.size(), 1, 'the 4100 close event does not add a `socket_closed` entry');
  assert.equal(harness.ledger.suppressed(), 1);
});

test('(c): a socket_error followed by the browser\'s close records exactly ONE entry', () => {
  const harness = createEndToEndHarness();
  harness.fire('error', {});
  assert.deepEqual(harness.ledger.snapshot().map((item) => item.trigger), ['socket_error']);
  harness.fire('close', { code: 1006, reason: 'abnormal closure' });
  assert.deepEqual(harness.ledger.snapshot().map((item) => item.trigger), ['socket_error'],
    'the browser always fires close after error — it is the same end, not a second one');
  assert.equal(harness.ledger.size(), 1);
  assert.equal(harness.ledger.suppressed(), 1);
  // One end, one ledger entry. The two reconnect schedules below are unchanged pre-existing
  // behaviour (scheduleWsReconnect clears the pending timer before re-arming); the dedupe is a
  // reporting rule and deliberately does not touch the recovery path.
  assert.deepEqual(harness.calls.scheduleWsReconnect, [['socket_error', 1800, undefined], ['socket_closed', 1200, true]]);
});

test('(d): a server close 1012 with no prior record is ONE restart_1012 entry (no over-suppression)', () => {
  const harness = createEndToEndHarness();
  harness.fire('close', { code: 1012, reason: 'CTM restart' });
  assert.deepEqual(harness.ledger.snapshot().map((item) => [item.trigger, item.code]), [['restart_1012', 1012]]);
  assert.equal(harness.ledger.size(), 1);
  assert.equal(harness.ledger.suppressed(), 0, 'nothing was suppressed on a first-cause close');
});

test('the identity key is the socket OBJECT — a new socket is a new entry, a keyless caller always records', () => {
  const ledger = policy.createSocketLedger();
  const first = {};
  const second = {};
  ledger.record('socket_closed', { code: 1006, socket: first });
  ledger.record('socket_closed', { code: 1006, socket: second });
  assert.equal(ledger.size(), 2, 'two sockets are two ends');
  ledger.record('pong_dead', { code: 1006, socket: first });
  assert.equal(ledger.size(), 2, 'the same socket never records twice');
  assert.equal(ledger.suppressed(), 1);
  ledger.record('lease', { code: 1006 }); // the `replaced`/`lease` paths null state.ws first, so no key
  ledger.record('lease', { code: 1006 });
  assert.equal(ledger.size(), 4, 'a caller with no socket identity is never mistaken for a duplicate');
  assert.equal(ledger.suppressed(), 1);
  assert.deepEqual(ledger.snapshot().map((item) => item.trigger), ['socket_closed', 'socket_closed', 'lease', 'lease']);
  ledger.record('other', { socket: 'a string is not a socket object' });
  assert.equal(ledger.size(), 5, 'a primitive key can never be added to the WeakSet (and never throws)');
});
