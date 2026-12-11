'use strict';

// tests/reach-dialer-link-change.test.js — a WAKE or NETWORK CHANGE, which the reach dialer already notices
// (tests/reach-dialer-link-watch.test.js), now also notifies its owner through an optional
// `onLinkChange(reason)`. The pool uplink wires that callback to re-read its plan at once and clear the
// coordinator's transport-class FAIL verdicts, so a proof runs within one tick instead of waiting out
// the verdict window (no 30 s wait).
//
// The callback is OPTIONAL and GUARDED: a dialer built without it behaves exactly as before, and a
// throwing handler never breaks the probe or the immediate redial.
//
// Tier: unit, hermetic by construction — the injected clock owns every timer, the injected interval
// owns the watch tick, and the interface map is a plain object. Nothing binds a port, spawns a
// process, sleeps, or writes inside the tree.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { createReachDialer, WAKE_GAP_MS, WAKE_PONG_DEADLINE_MS, PROVEN_BACKOFF_MAX_MS, CANDIDATE_CONNECT_MS } = require('../lib/reach-dialer');

const GRANT_A = 'grant-wwwwwww1';
const HUB_URL = 'http://127.0.0.1:1';
const ATTACH_TOKEN = 'ctmattach1_' + 'fixtureid0002.' + 'y'.repeat(12) + '';

function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { at: now + Math.max(0, Number(ms) || 0), seq, fn }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    delays() { return [...timers.values()].sort((a, b) => a.seq - b.seq).map((t) => t.at - now); },
    pending: () => timers.size,
    fireNext() {
      let best = null;
      for (const [id, t] of timers) if (!best || t.at < best.t.at || (t.at === best.t.at && t.seq < best.t.seq)) best = { id, t };
      if (!best) return false;
      timers.delete(best.id);
      now = best.t.at;
      best.t.fn();
      return true;
    },
    advance(ms) { now += ms; return now; },
  };
}

/** setInterval/clearInterval the test drives by hand: the watch's tick is `tick()`. */
function makeWatchInterval() {
  const handles = [];
  return {
    handles,
    setIntervalImpl(fn, ms) { const h = { fn, ms, clearCalls: 0, unref() {} }; handles.push(h); return h; },
    clearIntervalImpl(h) { h.clearCalls += 1; },
    get handle() { return handles[handles.length - 1] || null; },
    tick() { return this.handle.fn(); },
  };
}

class FakeWebSocket {
  static instances = [];
  static reset() { FakeWebSocket.instances = []; }
  static get last() { return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]; }
  constructor(url, options) {
    this.url = url; this.options = options; this.pingCalls = 0; this.terminateCalls = 0;
    this._handlers = new Map();
    FakeWebSocket.instances.push(this);
  }
  on(event, fn) { const l = this._handlers.get(event) || []; l.push(fn); this._handlers.set(event, l); return this; }
  emit(event, ...args) { for (const fn of [...(this._handlers.get(event) || [])]) fn(...args); return this; }
  ping() { this.pingCalls += 1; }
  open() { return this.emit('open'); }
  close() { /* no-op */ }
  terminate() { this.terminateCalls += 1; this.emit('close', 1006, ''); }
}

function makeDialer({ onLinkChange, urls = [HUB_URL], maxBackoffMs } = {}) {
  const clock = makeClock();
  const watch = makeWatchInterval();
  const interfaces = { current: { en0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] } };
  const record = () => ({ grantId: GRANT_A, attachToken: ATTACH_TOKEN, revokedAt: null, orphanedAt: null, expiresAt: null, urls: [...urls] });
  const grants = {
    get: (id) => (String(id) === GRANT_A ? record() : null),
    list: () => [record()],
    markOrphaned: () => {}, flush: () => Promise.resolve(),
  };
  const deps = {
    grants,
    httpServer: null,
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => ({ on() {}, pipe() {}, destroy() {} }),
    serveLink: () => ({ close() {} }),
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    random: () => 0.5,
    setIntervalImpl: (fn, ms) => watch.setIntervalImpl(fn, ms),
    clearIntervalImpl: (h) => watch.clearIntervalImpl(h),
    interfaces: () => interfaces.current,
  };
  if (onLinkChange) deps.onLinkChange = onLinkChange;
  if (maxBackoffMs !== undefined) deps.maxBackoffMs = maxBackoffMs;
  const dialer = createReachDialer(deps);
  return { dialer, clock, watch, interfaces };
}

const WAKE_ADVANCE_MS = WAKE_GAP_MS + 1_000;

beforeEach(() => { FakeWebSocket.reset(); });

test('a wake notifies onLinkChange with reason "wake", after the probe is armed', () => {
  const calls = [];
  const { dialer, clock, watch } = makeDialer({ onLinkChange: (reason) => calls.push(reason) });
  dialer.start();
  FakeWebSocket.last.open();

  clock.advance(WAKE_ADVANCE_MS);
  assert.equal(watch.tick(), 'wake');
  assert.deepEqual(calls, ['wake'], 'the wake was reported once');
  // The existing probe behaviour is untouched: the 3 s deadline is still armed.
  assert.equal(clock.delays().filter((d) => d === WAKE_PONG_DEADLINE_MS).length, 1);
  dialer.stop();
});

test('a changed interface map notifies onLinkChange with reason "network_change"', () => {
  const calls = [];
  const { dialer, watch, interfaces } = makeDialer({ onLinkChange: (reason) => calls.push(reason) });
  dialer.start();
  FakeWebSocket.last.open();

  interfaces.current = { en0: [{ address: '198.51.100.7', family: 'IPv4', internal: false }] };
  assert.equal(watch.tick(), 'network_change');
  assert.deepEqual(calls, ['network_change']);
  dialer.stop();
});

test('no onLinkChange is optional — a wake probes exactly as before', () => {
  const { dialer, clock, watch } = makeDialer();
  dialer.start();
  const ws = FakeWebSocket.last;
  ws.open();
  clock.advance(WAKE_ADVANCE_MS);
  assert.doesNotThrow(() => watch.tick(), 'a suspect event without a callback is a no-op');
  assert.equal(ws.pingCalls, 1, 'the probe still ran');
  dialer.stop();
});

test('a throwing onLinkChange never breaks the probe or the immediate redial', () => {
  let calls = 0;
  const { dialer, clock, watch } = makeDialer({ onLinkChange: () => { calls += 1; throw new Error('handler boom'); } });
  dialer.start();
  const ws = FakeWebSocket.last;
  ws.open();

  clock.advance(WAKE_ADVANCE_MS);
  assert.doesNotThrow(() => watch.tick(), 'the handler fault is swallowed');
  assert.equal(calls, 1, 'the handler ran');
  assert.equal(ws.pingCalls, 1, 'the probe still pinged');

  // The wake deadline still terminates the socket and redials IMMEDIATELY (delay 0).
  assert.equal(clock.fireNext(), true);
  assert.equal(ws.terminateCalls, 1);
  assert.deepEqual(clock.delays(), [0], 'the immediate redial is unaffected by the handler fault');
  dialer.stop();
});

// =============================================================================================
// A hold release re-dials within 3 s, and
// a dead-LAN-first roster reaches the relay within ~3 s. Live evidence: a member's first
// `outbound_only` dial sat ~10 s in `dialing` on the dead LAN origin (the 10 s `REACH_DIAL_HANDSHAKE_MS`
// handshake budget) before the relay was even tried.
// =============================================================================================

const LAN = 'https://lan.example.test:3656';
const RELAY = 'https://relay.example';

test('A linked socket that closes re-dials within PROVEN_BACKOFF_MAX_MS while a candidate is proven', () => {
  FakeWebSocket.reset();
  const { dialer, clock } = makeDialer({ urls: [LAN, RELAY], maxBackoffMs: () => PROVEN_BACKOFF_MAX_MS });
  dialer.start();
  const ws = FakeWebSocket.last;
  ws.open(); // the link is UP
  assert.equal(dialer.status()[0].state, 'connected');

  // The linked attach drops. The loop must re-dial on its OWN timer, promptly — not wait for any
  // external tick (the pool uplink's 30 s tick is not in this path at all).
  ws.emit('close', 1006, '');
  const delays = clock.delays();
  assert.ok(delays.length >= 1, 'the close armed a reconnect');
  assert.ok(Math.max(...delays) <= PROVEN_BACKOFF_MAX_MS,
    `the proven reconnect delay stays ≤ ${PROVEN_BACKOFF_MAX_MS} (got ${delays.join(',')})`);

  // Firing that timer dials again at once — a real close never adds a 30 s rung on top.
  const before = FakeWebSocket.instances.length;
  assert.equal(clock.fireNext(), true);
  assert.equal(FakeWebSocket.instances.length, before + 1, 'the reconnect dialled on its own timer');
  dialer.stop();
});

test('A dead-LAN-first roster reaches the relay within CANDIDATE_CONNECT_MS while a candidate is proven', () => {
  FakeWebSocket.reset();
  const { dialer, clock } = makeDialer({ urls: [LAN, RELAY], maxBackoffMs: () => PROVEN_BACKOFF_MAX_MS });
  dialer.start();

  // The roster is walked LAN first: the first dial is the dead LAN origin, which ACCEPTS the TCP
  // connect but never completes the TLS handshake + attach, so it never fires `'open'`.
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(FakeWebSocket.last.url, 'wss://lan.example.test:3656/api/reach/attach');

  // The per-candidate connect budget (CANDIDATE_CONNECT_MS) kills the never-opened socket...
  const startedAt = clock.now();
  assert.equal(clock.fireNext(), true, 'the connect budget timer fired');
  assert.equal(FakeWebSocket.last.terminateCalls, 1, 'the un-opened LAN socket was terminated');
  assert.equal(FakeWebSocket.instances.length, 1, 'the next dial is armed, not synchronous');

  // ...and the next candidate is dialled AT ONCE (immediate redial, delay 0) — the relay.
  assert.equal(clock.fireNext(), true, 'the immediate redial timer fired');
  assert.equal(FakeWebSocket.instances.length, 2, 'the relay was dialled');
  assert.equal(FakeWebSocket.last.url, 'wss://relay.example/api/reach/attach');
  assert.ok(clock.now() - startedAt <= CANDIDATE_CONNECT_MS,
    `the relay was reached within ~${CANDIDATE_CONNECT_MS} ms (took ${clock.now() - startedAt} ms)`);
  dialer.stop();
});

test('With nothing proven the connect budget is NOT applied — a merely slow origin is not cut off', () => {
  FakeWebSocket.reset();
  const { dialer, clock } = makeDialer({ urls: [LAN, RELAY] }); // no maxBackoffMs ⇒ nothing proven
  dialer.start();
  assert.equal(FakeWebSocket.instances.length, 1);

  // No per-candidate connect timer is armed: the loop holds the LAN candidate until its own handshake
  // budget (the injected WebSocket never opens, so nothing kills it here).
  clock.advance(CANDIDATE_CONNECT_MS + 1);
  assert.equal(clock.fireNext(), false, 'no connect-budget timer was armed');
  assert.equal(FakeWebSocket.instances.length, 1, 'the LAN candidate was not walked away from');
  assert.equal(FakeWebSocket.last.terminateCalls, 0);
  dialer.stop();
});
