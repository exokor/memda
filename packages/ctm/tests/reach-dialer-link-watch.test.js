'use strict';

// @test-inputs: ../lib/reach-dialer.js ../../shared/network/link-watch.js

// The reach dial loop notices a WAKE or a NETWORK
// CHANGE and probes the link at once, instead of waiting out its 25 s ping (A `MAX_MISSED_PONGS`
// = 2 ladder is 50 s of blindness, and the backoff it would then wait is longer still).
//
//   * the probe is one WebSocket PING per CONNECTED loop, with a 3 s deadline;
//   * a pong cancels the deadline — the ordinary ping cadence is not touched;
//   * a deadline that expires means the peer is unreachable while the socket still looks open, so
//     the socket is TERMINATED (never `close()`d: the peer is gone, the handshake never comes)
//     and the redial is IMMEDIATE — delay 0, attempt reset — not the next rung of the ladder;
//   * "immediate" is consumed once: the next ordinary drop is a ladder step again.
//
// Tier: unit, hermetic by construction — the injected clock owns every timer, the injected
// interval owns the watch tick, and the interface map is a plain object. Nothing binds a port,
// spawns a process, sleeps, or writes inside the tree.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  createReachDialer,
  PING_INTERVAL_MS,
  WAKE_TICK_MS,
  WAKE_GAP_MS,
  WAKE_PONG_DEADLINE_MS,
  BACKOFF_MIN_MS,
} = require('../lib/reach-dialer');

const GRANT_A = 'grant-wwwwwww1';
const GRANT_B = 'grant-wwwwwww2';
const HUB_URL = 'http://127.0.0.1:1';
const ATTACH_TOKEN = 'ctmattach1_' + 'fixtureid0002.' + 'y'.repeat(12) + '';

// =============================================================================================
// fakes: the clock, the WebSocket, the watch's interval, the interface map
// =============================================================================================

/** A timer queue the test drives by hand, exactly as reach-dialer-ping-timeout.test.js does. */
function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      seq += 1;
      timers.set(seq, { at: now + Math.max(0, Number(ms) || 0), seq, fn });
      return seq;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    delays() {
      return [...timers.values()].sort((a, b) => a.seq - b.seq).map((t) => t.at - now);
    },
    pending: () => timers.size,
    fireNext() {
      let best = null;
      for (const [id, t] of timers) {
        if (!best || t.at < best.t.at || (t.at === best.t.at && t.seq < best.t.seq)) best = { id, t };
      }
      if (!best) return false;
      timers.delete(best.id);
      now = best.t.at;
      best.t.fn();
      return true;
    },
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

/** setInterval/clearInterval the test drives by hand: the watch's tick is `tick()`. */
function makeWatchInterval() {
  const handles = [];
  return {
    handles,
    setIntervalImpl(fn, ms) {
      const handle = { fn, ms, unrefCalls: 0, clearCalls: 0, unref() { this.unrefCalls += 1; } };
      handles.push(handle);
      return handle;
    },
    clearIntervalImpl(handle) {
      handle.clearCalls += 1;
    },
    get handle() {
      return handles[handles.length - 1] || null;
    },
    /** Run one watch tick. */
    tick() {
      const handle = this.handle;
      if (!handle) throw new Error('the link watch armed no interval');
      return handle.fn();
    },
  };
}

/** The `ws` shape lib/reach-dialer.js uses (see the ping-timeout test for the rationale). */
class FakeWebSocket {
  static instances = [];

  static reset() {
    FakeWebSocket.instances = [];
  }

  static get last() {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  }

  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.pingCalls = 0;
    this.terminateCalls = 0;
    this.closeCalls = 0;
    this.closeArgs = null;
    this._handlers = new Map();
    FakeWebSocket.instances.push(this);
  }

  on(event, fn) {
    const list = this._handlers.get(event) || [];
    list.push(fn);
    this._handlers.set(event, list);
    return this;
  }

  emit(event, ...args) {
    for (const fn of [...(this._handlers.get(event) || [])]) fn(...args);
    return this;
  }

  ping() {
    this.pingCalls += 1;
  }

  open() {
    return this.emit('open');
  }

  pong() {
    return this.emit('pong');
  }

  close(code, reason) {
    this.closeCalls += 1;
    this.closeArgs = [code, reason];
  }

  terminate() {
    this.terminateCalls += 1;
    this.emit('close', 1006, '');
  }
}

function grantRecord(grantId, overrides = {}) {
  return {
    grantId,
    attachToken: ATTACH_TOKEN,
    revokedAt: null,
    orphanedAt: null,
    expiresAt: null,
    urls: [HUB_URL],
    ...overrides,
  };
}

function makeGrantStore(records) {
  const rows = new Map(records.map((record) => [record.grantId, record]));
  return {
    get: (id) => rows.get(String(id || '')) || null,
    list: () => [...rows.values()],
    markOrphaned: (id) => {
      const row = rows.get(String(id || ''));
      if (row) row.orphanedAt = 1;
    },
    flush: () => Promise.resolve(),
  };
}

const LAN_A = { en0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] };
const LAN_B = { en0: [{ address: '198.51.100.7', family: 'IPv4', internal: false }] };

function makeDialer({ records = [grantRecord(GRANT_A)], clock = makeClock() } = {}) {
  const grants = makeGrantStore(records);
  const watch = makeWatchInterval();
  const interfaces = { current: LAN_A };
  const dialer = createReachDialer({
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
    clearIntervalImpl: (handle) => watch.clearIntervalImpl(handle),
    interfaces: () => interfaces.current,
  });
  return { dialer, clock, watch, interfaces, grants };
}

function rowFor(dialer, grantId = GRANT_A) {
  return dialer.status().find((row) => row.grantId === grantId) || null;
}

function loopFor(dialer, grantId) {
  return dialer._loops.get(grantId) || null;
}

/** One ordinary drop: the peer vanishes without a revoke, so the ladder arm is `_backoffMs(attempt)`. */
function dropOnce(dialer, clock) {
  FakeWebSocket.last.emit('close', 1006, '');
  return clock.delays();
}

/** How far the test moves the clock to make a wake happen: any gap strictly over WAKE_GAP_MS. */
const WAKE_ADVANCE_MS = WAKE_GAP_MS + 1_000;
/** What is left of an untouched 25 s ping tick once the clock has jumped WAKE_ADVANCE_MS. */
const PING_REMAINING_MS = PING_INTERVAL_MS - WAKE_ADVANCE_MS;

/** A wake: move the wall clock past the gap and run the watch's tick. */
function fireWake(clock, watch) {
  clock.advance(WAKE_ADVANCE_MS);
  return watch.tick();
}

beforeEach(() => {
  FakeWebSocket.reset();
});

// =============================================================================================
// the probe
// =============================================================================================

test('a wake probes every connected loop at once and arms the 3 s deadline', () => {
  const { dialer, clock, watch } = makeDialer({ records: [grantRecord(GRANT_A), grantRecord(GRANT_B)] });
  dialer.start();
  assert.equal(FakeWebSocket.instances.length, 2, 'both grants dial on start()');
  for (const ws of FakeWebSocket.instances) ws.open();
  assert.equal(rowFor(dialer, GRANT_A).state, 'connected');
  assert.equal(rowFor(dialer, GRANT_B).state, 'connected');
  assert.deepEqual(clock.delays(), [PING_INTERVAL_MS, PING_INTERVAL_MS], 'the steady-state cadence is unchanged');
  assert.equal(watch.handle.ms, WAKE_TICK_MS, 'the watch ticks every 5 s');
  assert.equal(watch.handle.unrefCalls, 1, 'the watch never holds the process open');

  assert.equal(fireWake(clock, watch), 'wake', 'the gap is reported as a wake');
  for (const ws of FakeWebSocket.instances) assert.equal(ws.pingCalls, 1, 'each live link was probed at once');
  // The probe deadline is armed per loop; the ping timers were NOT re-armed, so what is left of
  // each is the original 25 s minus the jump the wake test made.
  const delays = clock.delays();
  assert.equal(delays.filter((d) => d === WAKE_PONG_DEADLINE_MS).length, 2, 'one 3 s deadline per connected loop');
  assert.equal(delays.filter((d) => d === PING_REMAINING_MS).length, 2, 'and the two ping timers are untouched');
});

test('no pong within 3 s terminates the socket and redials IMMEDIATELY, not on the ladder', () => {
  const { dialer, clock, watch } = makeDialer();
  dialer.start();
  const first = FakeWebSocket.last;
  first.open();

  fireWake(clock, watch);
  assert.equal(first.pingCalls, 1);
  assert.equal(first.terminateCalls, 0, 'the deadline has not expired yet');

  // The 3 s deadline is the EARLIEST armed timer (the ping tick is 25 s away), so this is the probe.
  assert.equal(clock.fireNext(), true);
  assert.equal(first.terminateCalls, 1, 'a peer that missed the probe is terminated, never gracefully closed');
  assert.equal(first.closeCalls, 0, 'close() would wait for a handshake that never arrives');
  assert.equal(first.closeArgs, null, 'nothing was written to a socket whose peer is gone');

  const row = rowFor(dialer);
  assert.ok(row, 'the loop is still tracked — it is backing off');
  assert.equal(row.state, 'backoff');
  assert.equal(row.lastError, 'wake_no_pong');
  assert.deepEqual(clock.delays(), [0], 'the redial is armed at delay 0, not at a rung of the ladder');
  assert.equal(loopFor(dialer, GRANT_A).attempt, 0, 'and the ladder starts over');

  // Delay 0 means the redial runs on the next tick of the loop, with no waiting at all.
  assert.equal(clock.fireNext(), true);
  assert.equal(FakeWebSocket.instances.length, 2, 'a genuinely new dial');
  assert.equal(rowFor(dialer).state, 'connecting');
  FakeWebSocket.last.open();
  assert.equal(rowFor(dialer).state, 'connected', 'the loop is back up');
  assert.equal(rowFor(dialer).lastError, null);
  assert.deepEqual(clock.delays(), [PING_INTERVAL_MS], 'and pinging normally again');
});

test('the immediate redial is consumed ONCE — the next ordinary drop is a ladder step', () => {
  const { dialer, clock, watch } = makeDialer();
  dialer.start();
  FakeWebSocket.last.open();

  fireWake(clock, watch);
  clock.fireNext(); // terminate the probed socket -> delay 0
  clock.fireNext(); // the immediate redial
  FakeWebSocket.last.open();
  assert.equal(rowFor(dialer).state, 'connected');

  // A plain drop now: no wake involved, so the ladder applies again (attempt 0 -> 1 s floor).
  FakeWebSocket.last.emit('close', 1006, '');
  assert.equal(rowFor(dialer).state, 'backoff');
  assert.deepEqual(clock.delays(), [BACKOFF_MIN_MS], 'the flag was consumed; this is a normal rung');
  clock.fireNext();
  assert.equal(FakeWebSocket.instances.length, 3, 'and it still redials');
});

test('a pong cancels the deadline — the socket survives and the probe is spent', () => {
  const { dialer, clock, watch } = makeDialer();
  dialer.start();
  const ws = FakeWebSocket.last;
  ws.open();

  fireWake(clock, watch);
  assert.equal(ws.pingCalls, 1);
  assert.equal(clock.delays().filter((d) => d === WAKE_PONG_DEADLINE_MS).length, 1, 'the deadline is armed');

  ws.pong();
  assert.equal(clock.delays().some((d) => d === WAKE_PONG_DEADLINE_MS), false, 'the pong cleared it');
  assert.deepEqual(clock.delays(), [PING_REMAINING_MS], 'only the ordinary ping tick is left');
  // Firing everything that is left must not kill a socket that answered.
  clock.fireNext(); // the ping tick
  clock.fireNext(); // the second missed pong -> the ordinary timeout path
  assert.equal(ws.terminateCalls, 1, 'only the ordinary ping timeout ever terminates it');
  assert.ok(clock.delays().includes(BACKOFF_MIN_MS), '...and that path uses the ladder, as before');
});

// =============================================================================================
// The network-change half, and the loops the probe must leave alone
// =============================================================================================

test('a changed interface map probes without any clock gap at all', () => {
  const { dialer, clock, watch, interfaces } = makeDialer();
  dialer.start();
  const ws = FakeWebSocket.last;
  ws.open();

  // Same instant, different addresses: the machine moved networks (Wi-Fi -> hotspot).
  interfaces.current = LAN_B;
  assert.equal(watch.tick(), 'network_change');
  assert.equal(ws.pingCalls, 1, 'the link is probed immediately');
  assert.equal(clock.delays().filter((d) => d === WAKE_PONG_DEADLINE_MS).length, 1, 'with the same 3 s deadline');

  // An unchanged map on the next tick is not an event.
  assert.equal(watch.tick(), null);
  assert.equal(ws.pingCalls, 1, 'no second probe');
});

test('only CONNECTED loops are probed (a dialing or backing-off loop is left alone)', () => {
  const { dialer, clock, watch } = makeDialer({ records: [grantRecord(GRANT_A), grantRecord(GRANT_B)] });
  dialer.start();
  const [first, second] = FakeWebSocket.instances;
  first.open(); // A is connected
  // B is still 'connecting' — the probe must not ping a socket that has not completed its upgrade.

  fireWake(clock, watch);
  assert.equal(first.pingCalls, 1, 'the connected loop was probed');
  assert.equal(second.pingCalls, 0, 'the connecting loop was not');
  assert.equal(clock.delays().filter((d) => d === WAKE_PONG_DEADLINE_MS).length, 1, 'and only one deadline was armed');

  // A loop in backoff is not probed either.
  first.emit('close', 1006, ''); // A drops: now backing off, its socket is gone
  assert.equal(rowFor(dialer, GRANT_A).state, 'backoff');
  const before = first.pingCalls;
  fireWake(clock, watch);
  assert.equal(first.pingCalls, before, 'a loop with no socket is never pinged');
  assert.equal(clock.delays().filter((d) => d === WAKE_PONG_DEADLINE_MS).length, 0, 'and arms no deadline');
});

test('the probe skips the ladder an ordinary drop from the same state would use', () => {
  // Path 1 — an ordinary drop of a healthy link: the bottom rung (attempt 0 -> the 1 s floor).
  const plain = makeDialer();
  plain.dialer.start();
  FakeWebSocket.last.open();
  assert.deepEqual(dropOnce(plain.dialer, plain.clock), [BACKOFF_MIN_MS], 'an ordinary drop waits out the first rung');

  // Path 2 — a wake probe the peer never answers, from the identical state: delay 0.
  const probed = makeDialer();
  probed.dialer.start();
  FakeWebSocket.last.open();
  fireWake(probed.clock, probed.watch);
  probed.clock.fireNext(); // the probe deadline -> terminate
  assert.deepEqual(probed.clock.delays(), [0], 'the probe redial is immediate, not ' + BACKOFF_MIN_MS + ' ms');

  // ...and because the probe never incremented `attempt`, the link that comes back is still on
  // the bottom rung: the next ordinary drop waits the floor again, not a rung further out.
  probed.clock.fireNext(); // the immediate redial
  FakeWebSocket.last.open();
  assert.equal(loopFor(probed.dialer, GRANT_A).attempt, 0, 'the ladder starts over from the top rung');
  assert.deepEqual(dropOnce(probed.dialer, probed.clock), [BACKOFF_MIN_MS], 'the next ordinary drop is still the first rung');
});

// =============================================================================================
// lifecycle
// =============================================================================================

test('stop() clears the watch and every probe deadline, and nothing survives it', () => {
  const { dialer, clock, watch } = makeDialer();
  dialer.start();
  FakeWebSocket.last.open();
  fireWake(clock, watch);
  assert.equal(clock.delays().filter((d) => d === WAKE_PONG_DEADLINE_MS).length, 1);

  dialer.stop();
  assert.equal(watch.handle.clearCalls, 1, 'the watch interval was cleared');
  assert.deepEqual(dialer.status(), [], 'the loops are gone');
  assert.equal(clock.pending(), 0, 'no probe deadline outlived the loops it watched');
  assert.equal(clock.fireNext(), false, 'and nothing re-arms');
  // Even the watch's own late tick is inert after stop().
  assert.equal(watch.tick(), null);
  assert.equal(FakeWebSocket.last.terminateCalls, 0, 'a stopped dialer never terminates anything');
});

test('two starts arm one watch, and the steady-state constants are as expected', () => {
  const { dialer, watch } = makeDialer();
  dialer.start();
  dialer.start(); // idempotent: one monitor for the machine, not one per call
  assert.equal(watch.handles.length, 1, 'a second start() does not arm a second watch');
  dialer.stop();
  assert.equal(PING_INTERVAL_MS, 25_000, 'the steady-state ping is unchanged (it detects, it does not shorten)');
  assert.equal(WAKE_TICK_MS, 5_000);
  assert.equal(WAKE_GAP_MS, 15_000);
  assert.equal(WAKE_PONG_DEADLINE_MS, 3_000);
});

// =============================================================================================
// The attach websocket is a MESH dial, pinned
// direct while an env proxy is active, and the OWNER HARD REQUIREMENT is that the gate is a
// strict no-op with no active env proxy — the pre-change dial options carry no `agent` key at all.
// Both branches are proven here through the injected `WebSocketImpl` fake, so no socket is opened;
// the real-dial half is in tests-integration/setup-network-config.test.js, and the
// create-side half is in tests/remote-create-push-timings.test.js.
// =============================================================================================

const { EventEmitter: EgressEventEmitter } = require('node:events');
const http = require('node:http');

class EgressFakeWebSocket extends EgressEventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    EgressFakeWebSocket.instances.push(this);
  }

  ping() {}

  close() {}

  terminate() {}
}
EgressFakeWebSocket.instances = [];

const EGRESS_PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];
const EGRESS_GRANT_ID = 'grant-egress-1';
const EGRESS_GRANT_URL = 'http://127.0.0.1:1';

/** Run `fn` with `values` overlaid on the 7 proxy env keys, restoring the exact bytes afterwards. */
async function withEgressEnv(values, fn) {
  const saved = new Map();
  for (const key of EGRESS_PROXY_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
  }
  try {
    for (const key of EGRESS_PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The measured shape of an active env proxy: the switch AND a proxy URL, NO_PROXY empty. */
function activeEgressEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    NO_PROXY: '',
  };
}

/** The egress dialer: one grant, one fake socket, every timer injected (nothing binds or sleeps). */
function makeEgressDialer() {
  EgressFakeWebSocket.instances = [];
  return createReachDialer({
    grants: {
      get: (id) => (String(id) === EGRESS_GRANT_ID
        ? {
          grantId: EGRESS_GRANT_ID,
          attachToken: `ctmattach1_${'z'.repeat(12)}`,
          revokedAt: null,
          orphanedAt: null,
          expiresAt: null,
          urls: [EGRESS_GRANT_URL],
        }
        : null),
      list: () => [],
    },
    httpServer: null,
    WebSocketImpl: EgressFakeWebSocket,
    createWebSocketStream: () => ({ on() {}, pipe() {}, destroy() {} }),
    serveLink: () => ({ close() {} }),
    now: () => 1_000,
    setTimeout: () => 1,
    clearTimeout: () => {},
    random: () => 0.5,
    setIntervalImpl: () => 1,
    clearIntervalImpl: () => {},
    interfaces: () => ({}),
  });
}

test('reach-dialer inactive: the attach dial passes NO `agent` option', async () => {
  const dialer = makeEgressDialer();
  await withEgressEnv({}, () => { dialer.kick(EGRESS_GRANT_ID); });
  assert.equal(EgressFakeWebSocket.instances.length, 1, 'the grant dialled');
  assert.equal(Object.prototype.hasOwnProperty.call(EgressFakeWebSocket.instances[0].options, 'agent'), false);
  dialer.stop();
});

test('reach-dialer active: the attach dial passes a proxyEnv:{} agent (0 proxy hits)', async () => {
  const dialer = makeEgressDialer();
  await withEgressEnv(activeEgressEnv(9993), () => { dialer.kick(EGRESS_GRANT_ID); });
  assert.equal(EgressFakeWebSocket.instances.length, 1);
  const agent = EgressFakeWebSocket.instances[0].options.agent;
  assert.ok(agent instanceof http.Agent, 'a ws: dial gets an http.Agent');
  assert.deepEqual(agent.options.proxyEnv, {});
  dialer.stop();
});

// =============================================================================================
// "Outbound errno plumbing":
// every `status` row names the errno its current attempt failed with. The self-restart watchdog
// reads this to tell a PROCESS-LOCAL failure (EMFILE — one of the two causes that may
// restart a machine from day one) from a network one, which must never restart anything.
// =============================================================================================

test('an EMFILE socket error surfaces as lastErrorCode on the status row', () => {
  const { dialer } = makeDialer();
  dialer.start();
  const ws = FakeWebSocket.last;
  assert.equal(rowFor(dialer).lastErrorCode, null, 'a fresh attempt carries no errno');

  ws.emit('error', Object.assign(new Error('connect EMFILE: too many open files'), { code: 'EMFILE' }));
  const row = rowFor(dialer);
  assert.equal(row.lastError, 'ws_error:EMFILE', 'the human-readable string is unchanged');
  assert.equal(row.lastErrorCode, 'EMFILE', 'and the raw errno rides beside it');
});

test('a good dial clears the code, and a failure with no errno leaves it null', () => {
  const { dialer, clock, watch } = makeDialer();
  dialer.start();
  const ws = FakeWebSocket.last;

  ws.emit('error', Object.assign(new Error('boom'), { code: 'ENFILE' }));
  assert.equal(rowFor(dialer).lastErrorCode, 'ENFILE');

  ws.open();
  assert.equal(rowFor(dialer).lastError, null);
  assert.equal(rowFor(dialer).lastErrorCode, null, 'a successful dial clears the code with the error');

  // A failure the dialer names with a plain string has no errno to report.
  fireWake(clock, watch);
  clock.fireNext(); // the 3 s probe deadline
  const row = rowFor(dialer);
  assert.equal(row.state, 'backoff');
  assert.equal(row.lastError, 'wake_no_pong');
  assert.equal(row.lastErrorCode, null, 'a string reason carries no errno');
});
