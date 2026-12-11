'use strict';

// @test-inputs: ../lib/reach-dialer.js ../lib/reach-links.js

// A failure mode: the hub's reach dial loop reported
// `{"state":"connected","lastError":"ping_timeout"}` while the box had no link, so
// every hub session vanished from the phone until a CTM restart.
//
// Two teardown holes, one per side:
//
//   H (lib/reach-dialer.js)  the ping-timeout branch called `_closeSocket()`, which nulls `loop.ws`
//                            BEFORE `ws.close()`. The socket's own `'close'` handler (the ONE
//                            teardown path: clear the ping timer, drop the h2 session, walk the URL
//                            roster, `_armReconnect`) starts with `if (loop.ws !== ws) return;` — so it
//                            returned, no reconnect was ever armed, `status()` stayed `'connected'`
//                            and `kick()` refused a new dial (`loops.has(key)`). And `close()` on a
//                            peer that just missed two pongs waits for a handshake that never arrives.
//   B (lib/reach-links.js)   `detach()` destroyed the h2 session and the egress listener but left the
//                            attach WebSocket open, so a box-side link death left H's socket up and
//                            pinging.
//
// Fail on the pre-fix lib/reach-dialer.js and lib/reach-links.js.
//
// Tier: unit, hermetic by construction — the injected clock owns every timer, the injected WebSocket
// records what the loop did to it, and the link store runs over a mkdtemp'd data dir with fake
// `http2`/`net`. Nothing binds a port, spawns a process or writes inside the tree.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createReachDialer,
  PING_INTERVAL_MS,
  MAX_MISSED_PONGS,
  BACKOFF_MIN_MS,
  CLOSE_REVOKED,
  CLOSE_EXPIRED,
  REASON_REVOKED,
  REASON_EXPIRED,
} = require('../lib/reach-dialer');
const reachLinks = require('../lib/reach-links');

const GRANT_ID = 'grant-aaaaaaa1';
const HUB_URL = 'http://127.0.0.1:1';
const ATTACH_TOKEN = 'ctmattach1_' + 'fixtureid0001.' + 'x'.repeat(12) + '';

// =============================================================================================
// The fakes: an injected clock, an injected WebSocket, an injected h2c serveLink.
// =============================================================================================

/** A timer queue the test drives by hand; `now` moves only when a timer fires or advance() is called. */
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
    /** The delays of every armed timer, relative to now (insertion order for equal deadlines). */
    delays() {
      return [...timers.values()].sort((a, b) => a.seq - b.seq).map((t) => t.at - now);
    },
    pending: () => timers.size,
    /** Run the earliest armed timer; false when nothing is armed. */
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
    /** Move the clock WITHOUT running timers (so an expiry check sees the new instant). */
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

/**
 * The `ws` shape lib/reach-dialer.js uses. `terminate()` is a DEAD peer: the socket dies at once and
 * the `'close'` event arrives (with 1006). `close()` is a LIVE-peer handshake: the frame is written
 * and no `'close'` is emitted here — which is exactly why `close()` can never be the ping-timeout
 * teardown.
 */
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

  /** The peer answered the upgrade. */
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

/** The h2c ingress lib/reach-dialer.js hands the wrapped duplex to (lib/reach-ingress.js serveLink). */
function makeServeLink() {
  const streams = [];
  const serve = () => {
    const stream = { closeCalls: 0, closeArgs: null, close(code, reason) { this.closeCalls += 1; this.closeArgs = [code, reason]; } };
    streams.push(stream);
    return stream;
  };
  serve.streams = streams;
  return serve;
}

function grantRecord(overrides = {}) {
  return {
    grantId: GRANT_ID,
    attachToken: ATTACH_TOKEN,
    revokedAt: null,
    orphanedAt: null,
    expiresAt: null,
    urls: [HUB_URL],
    ...overrides,
  };
}

/** lib/reach-grants.js' read surface, in memory (the dialer reads, never writes, on this path). */
function makeGrantStore(record) {
  const rows = new Map([[record.grantId, record]]);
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

function makeDialer({ record = grantRecord(), clock = makeClock(), deps = {} } = {}) {
  const grants = makeGrantStore(record);
  const serve = makeServeLink();
  const dialer = createReachDialer({
    grants,
    httpServer: null,
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => ({ on() {}, pipe() {}, destroy() {} }),
    serveLink: serve,
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    random: () => 0.5,
    ...deps,
  });
  return { dialer, clock, grants, serve, row: grants.get(record.grantId) };
}

function rowFor(dialer, grantId = GRANT_ID) {
  return dialer.status().find((row) => row.grantId === grantId) || null;
}

/** Fire every armed timer until none is left (bounded), returning how many ran. */
function drain(clock, limit = 16) {
  let fired = 0;
  while (fired < limit && clock.fireNext()) fired += 1;
  return fired;
}

beforeEach(() => {
  FakeWebSocket.reset();
});

// =============================================================================================
// The ping timeout: the loop stops claiming "connected", redials once after the backoff,
// and a pong-answering peer is reported connected again.
// =============================================================================================

test('after MAX_MISSED_PONGS the loop is no longer connected, then redials and reconnects', () => {
  const { dialer, clock } = makeDialer();

  assert.equal(dialer.kick(GRANT_ID), true, 'the loop starts');
  assert.equal(FakeWebSocket.instances.length, 1, 'one dial so far');
  const first = FakeWebSocket.last;
  assert.equal(first.url, 'ws://127.0.0.1:1/api/reach/attach', 'http:// is rewritten to ws://');

  first.open();
  assert.equal(rowFor(dialer).state, 'connected');
  assert.deepEqual(clock.delays(), [PING_INTERVAL_MS], 'the ping tick is armed on open');

  // Tick 1: a ping goes out, no pong comes back.
  clock.fireNext();
  assert.equal(first.pingCalls, 1, 'the first tick pings');
  assert.equal(first.terminateCalls, 0, 'one missed pong is not a timeout');

  // Tick 2: MAX_MISSED_PONGS reached — the peer is gone.
  clock.fireNext();
  assert.equal(first.terminateCalls, 1, 'a dead peer is terminated, never gracefully closed');
  assert.equal(first.closeCalls, 0, 'close() would wait for a handshake that never arrives');
  assert.equal(first.closeArgs, null);
  const after = rowFor(dialer);
  assert.ok(after, 'the loop is still tracked (it is backing off, not forgotten)');
  assert.notEqual(after.state, 'connected', 'the state can no longer claim a live link');
  assert.equal(after.state, 'backoff');
  assert.equal(after.lastError, 'ping_timeout');
  assert.deepEqual(clock.delays(), [BACKOFF_MIN_MS], 'exactly one redial is armed, after the backoff');

  // The backoff elapses: a NEW dial to the same roster entry.
  clock.fireNext();
  assert.equal(FakeWebSocket.instances.length, 2, 'the redial happened');
  const second = FakeWebSocket.last;
  assert.notEqual(second, first, 'a genuinely new socket');
  assert.equal(rowFor(dialer).state, 'connecting');

  second.open();
  assert.equal(rowFor(dialer).state, 'connected', 'a pong-answering peer is connected again');
  assert.equal(rowFor(dialer).lastError, null);
  assert.deepEqual(clock.delays(), [PING_INTERVAL_MS], 'and it is pinging the new socket');

  // A pong resets the miss counter: the ticks after it keep pinging and kill nothing.
  clock.fireNext(); // tick 1: one ping, pendingPings = 1
  assert.equal(second.pingCalls, 1);
  second.pong(); // the peer answers
  clock.fireNext(); // tick 2: the counter was reset, so this is ping #2, not a timeout
  assert.equal(second.pingCalls, 2);
  assert.equal(second.terminateCalls, 0, 'a pong keeps the socket alive across ticks');
  second.pong();
  clock.fireNext();
  assert.equal(second.pingCalls, 3);
  assert.equal(second.terminateCalls, 0);
});

test('the reconnect is armed exactly ONCE per ping timeout (no double dial)', () => {
  const { dialer, clock } = makeDialer();
  dialer.kick(GRANT_ID);
  FakeWebSocket.last.open();

  clock.fireNext(); // ping 1
  clock.fireNext(); // ping timeout
  assert.deepEqual(clock.delays(), [BACKOFF_MIN_MS], 'one timer, not two');

  clock.fireNext(); // the redial
  assert.equal(FakeWebSocket.instances.length, 2, 'exactly one new dial');

  // The dead socket's own event arrival after the fact must not arm a second reconnect: its late
  // 'close' finds loop.ws already moved on.
  const dead = FakeWebSocket.instances[0];
  dead.emit('close', 1006, '');
  assert.deepEqual(clock.delays().filter((d) => d < PING_INTERVAL_MS), [], 'no extra redial was armed');
});

// =============================================================================================
// Revoke / expiry / stop still END the loop, with no redial (the paths that rely on
// _closeSocket's nulling keep it).
// =============================================================================================

test('close(…4403) ends the loop with the revoke code and never redials', () => {
  const { dialer, clock } = makeDialer();
  dialer.kick(GRANT_ID);
  FakeWebSocket.last.open();

  assert.equal(dialer.close(GRANT_ID, CLOSE_REVOKED, REASON_REVOKED), true);
  const ws = FakeWebSocket.last;
  assert.equal(ws.closeCalls, 1, 'the revoke writes the close frame');
  assert.deepEqual(ws.closeArgs, [CLOSE_REVOKED, REASON_REVOKED], 'the 4403 code the hub reads on B');
  assert.equal(ws.terminateCalls, 0, 'revoke is a polite close, never terminate');
  assert.deepEqual(dialer.status(), [], 'the loop is forgotten');
  assert.equal(clock.pending(), 0, 'no timer survives the revoke');
  assert.equal(drain(clock), 0, 'and nothing arms a redial');
  assert.equal(FakeWebSocket.instances.length, 1, 'no second dial');
});

test('stop() closes every loop with 1001/shutdown and refuses a new dial', () => {
  const { dialer, clock } = makeDialer();
  dialer.kick(GRANT_ID);
  FakeWebSocket.last.open();

  dialer.stop();
  const ws = FakeWebSocket.last;
  assert.equal(ws.closeCalls, 1);
  assert.deepEqual(ws.closeArgs, [1001, 'shutdown']);
  assert.deepEqual(dialer.status(), []);
  assert.equal(drain(clock), 0, 'no redial after a shutdown');
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(dialer.kick(GRANT_ID), false, 'a stopped dialer dials nothing');
});

test('an expiry closes the link on the ping tick (4410) and never redials', () => {
  const record = grantRecord({ expiresAt: 1_000_000 + 1 });
  const { dialer, clock } = makeDialer({ record });
  dialer.kick(GRANT_ID);
  FakeWebSocket.last.open();
  assert.equal(rowFor(dialer).state, 'connected');

  clock.advance(2); // past expiresAt, before the ping tick fires
  clock.fireNext();
  const ws = FakeWebSocket.last;
  assert.equal(ws.closeCalls, 1);
  assert.deepEqual(ws.closeArgs, [CLOSE_EXPIRED, REASON_EXPIRED]);
  assert.equal(ws.terminateCalls, 0);
  assert.deepEqual(dialer.status(), []);
  assert.equal(drain(clock), 0, 'an expired grant is never redialled');
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('a revoke that arrives during the backoff cancels the pending redial', () => {
  const { dialer, clock } = makeDialer();
  dialer.kick(GRANT_ID);
  FakeWebSocket.last.open();

  clock.fireNext(); // ping 1
  clock.fireNext(); // ping timeout -> backoff, one redial armed
  assert.equal(rowFor(dialer).state, 'backoff');
  assert.deepEqual(clock.delays(), [BACKOFF_MIN_MS]);

  assert.equal(dialer.close(GRANT_ID, CLOSE_REVOKED, REASON_REVOKED), true);
  assert.equal(clock.pending(), 0, 'the redial timer was cleared');
  assert.equal(drain(clock), 0);
  assert.equal(FakeWebSocket.instances.length, 1, 'the cancelled redial never dialled');
});

test('a non-4403 peer close still redials (the reconnect contract is unchanged)', () => {
  const { dialer, clock } = makeDialer();
  dialer.kick(GRANT_ID);
  const ws = FakeWebSocket.last;
  ws.open();

  ws.emit('close', 1006, ''); // the peer vanished without a revoke
  assert.equal(rowFor(dialer).state, 'backoff');
  assert.deepEqual(clock.delays(), [BACKOFF_MIN_MS]);
  clock.fireNext();
  assert.equal(FakeWebSocket.instances.length, 2, 'the ordinary teardown still redials');
});

// =============================================================================================
// The BOX side: detach() kills the attach WebSocket too, once, and re-entry is safe.
// =============================================================================================

/** The `ws` shape lib/reach-links.js records and terminates. */
function fakeAttachWs() {
  const handlers = new Map();
  return {
    terminateCalls: 0,
    closeCalls: 0,
    closeArgs: null,
    on(event, fn) {
      const list = handlers.get(event) || [];
      list.push(fn);
      handlers.set(event, list);
      return this;
    },
    emit(event, ...args) {
      for (const fn of [...(handlers.get(event) || [])]) fn(...args);
      return this;
    },
    terminate() {
      this.terminateCalls += 1;
    },
    close(code, reason) {
      this.closeCalls += 1;
      this.closeArgs = [code, reason];
    },
  };
}

/** A link store over a temp dir with fake `http2`/`net`: no port is ever bound. */
function makeLinkStore(dir) {
  const session = {
    destroyed: false,
    destroyCalls: 0,
    on() { return this; },
    destroy() { this.destroyCalls += 1; this.destroyed = true; },
    request() { throw new Error('no stream is opened in this test'); },
  };
  const servers = [];
  const store = reachLinks.createLinkStore({
    dataDir: dir,
    now: () => 1_000_000,
    randomBytes: (n) => Buffer.alloc(n, 7),
    atomicWrite: () => {},
    readFile: async () => '',
    http2: { connect: () => session },
    net: {
      createServer: (handler) => {
        const server = {
          handler,
          closeCalls: 0,
          _handlers: new Map(),
          on(event, fn) { const list = this._handlers.get(event) || []; list.push(fn); this._handlers.set(event, list); return this; },
          once(event, fn) { this._handlers.set(event, [fn]); return this; },
          removeListener(event, fn) {
            const list = this._handlers.get(event) || [];
            this._handlers.set(event, list.filter((entry) => entry !== fn));
            return this;
          },
          listen() {
            const pending = this._handlers.get('listening') || [];
            this._handlers.set('listening', []);
            for (const fn of pending) fn();
            return this;
          },
          address: () => ({ port: 54321 }),
          close() { this.closeCalls += 1; return this; },
        };
        servers.push(server);
        return server;
      },
    },
  });
  return { store, session, servers };
}

test('detach() terminates the attach WebSocket (and still closes the session + listener)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-detach-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } });
  const { store, session, servers } = makeLinkStore(dir);
  await store.load();

  const created = store.create({ grantorInstanceId: 'hub-1', grantorName: 'Hub' });
  const link = store.get(created.linkId);
  const ws = fakeAttachWs();
  const attached = await store.attach(link, { on() {}, pipe() {}, destroy() {} }, ws);
  assert.equal(attached.egressUrl, 'http://127.0.0.1:54321');
  assert.ok(store.live('hub-1'), 'the link is live');
  assert.equal(ws.terminateCalls, 0, 'a live attach owns its socket');
  assert.equal(session.destroyCalls, 0);

  assert.equal(store.detach(created.linkId), true);
  assert.equal(ws.terminateCalls, 1, 'the attach WebSocket dies with the link');
  assert.equal(ws.closeCalls, 0, 'terminate, never a close frame the dead peer never answers');
  assert.equal(session.destroyCalls, 1, 'the h2 session is still destroyed');
  assert.equal(servers[0].closeCalls, 1, 'the egress listener is still closed');
  assert.equal(store.live('hub-1'), null, 'the link is no longer live');
  assert.ok(store.get(created.linkId), 'detach never forgets the record (forget()\'s job)');

  // Re-entry: the ws 'close' handler itself calls detach. It must find the already-deleted state and
  // do nothing — never a second teardown, never a thrown error.
  ws.emit('close', 1006, '');
  assert.equal(ws.terminateCalls, 1, 'no second terminate');
  assert.equal(store.detach(created.linkId), false, 'a second detach is a no-op');

  await store.flush();
});

test('a ws-initiated close tears the live attach (and its own socket) down, without forgetting', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-wsclose-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } });
  const { store, session, servers } = makeLinkStore(dir);
  await store.load();

  const created = store.create({ grantorInstanceId: 'hub-2', grantorName: 'Hub' });
  const ws = fakeAttachWs();
  await store.attach(store.get(created.linkId), { on() {}, pipe() {}, destroy() {} }, ws);
  assert.ok(store.live('hub-2'));

  ws.emit('close', 1006, 'the box-side link died'); // no 4403: a transient teardown
  assert.equal(store.live('hub-2'), null, 'the dead socket\'s own close detaches the attach');
  assert.equal(ws.terminateCalls, 1, 'detach terminated the socket that closed');
  assert.equal(session.destroyCalls, 1);
  assert.equal(servers[0].closeCalls, 1);
  assert.ok(store.get(created.linkId), 'the record stays — H re-dials');

  await store.flush();
});

test('a 4403 close detaches AND forgets the link, terminating the socket once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-4403-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } });
  const { store } = makeLinkStore(dir);
  await store.load();

  const created = store.create({ grantorInstanceId: 'hub-3', grantorName: 'Hub' });
  const ws = fakeAttachWs();
  await store.attach(store.get(created.linkId), { on() {}, pipe() {}, destroy() {} }, ws);

  ws.emit('close', 4403, 'reach_revoked');
  assert.equal(store.live('hub-3'), null);
  assert.equal(store.get(created.linkId), null, 'a revoked link is forgotten');
  assert.equal(ws.terminateCalls, 1, 'exactly one teardown, even though detach and forget both run');

  await store.flush();
});

test('detach on an unknown link is a false no-op', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-unknown-'));
  try {
    const { store } = makeLinkStore(dir);
    assert.equal(store.detach('no-such-link'), false);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

// =============================================================================================
// The constants these tests encode (a change here is a design change, not a test fix).
// =============================================================================================

test('the ping/timeout contract is unchanged', () => {
  assert.equal(PING_INTERVAL_MS, 25_000);
  assert.equal(MAX_MISSED_PONGS, 2);
  assert.equal(reachLinks.ATTACH_PATH, '/api/reach/attach');
});

// =============================================================================================
// The attach dial's opening
// handshake is bounded. `deps.handshakeTimeoutMs` rides EVERY dial the loop makes, and the socket
// event `ws` produces when that deadline fires — 'error' ("Opening handshake has timed out") then
// 'close' 1006, no 'open' — leaves 'connecting' for 'backoff' and walks to the NEXT url in the
// roster. The fake drives that event pair directly: no port is bound, no real timer is waited on, and
// nothing asserts on a measured duration (the injected clock owns every timer, as in the rest of the
// file). The real-socket proof (a genuine `ws` dial to a black-holing `net` server) lives in
// tests/remote-machine-link.test/init/03.js.
// =============================================================================================

test('handshakeTimeoutMs rides every dial, and a handshake timeout backs off to the next url', () => {
  const record = grantRecord({ urls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'] });
  const { dialer, clock } = makeDialer({ record, deps: { handshakeTimeoutMs: 300 } });

  assert.equal(dialer.kick(GRANT_ID), true, 'the loop starts');
  assert.equal(FakeWebSocket.instances.length, 1, 'exactly one dial so far');
  const first = FakeWebSocket.last;
  assert.equal(first.url, 'ws://127.0.0.1:1/api/reach/attach', 'the first attempt dials the first roster url');
  assert.equal(first.options.handshakeTimeout, 300, 'the dial carries the injected handshake deadline');
  assert.equal(rowFor(dialer).state, 'connecting', 'a fresh dial is connecting');

  // What `ws` does when `handshakeTimeout` fires: an 'error' ("Opening handshake has timed out") then a
  // 'close' with code 1006, and never an 'open'.
  first.emit('error', Object.assign(new Error('Opening handshake has timed out'), { code: 'ETIMEDOUT' }));
  first.emit('close', 1006, '');

  const after = rowFor(dialer);
  assert.ok(after, 'the loop is still tracked — it is backing off, not forgotten');
  assert.equal(after.state, 'backoff', 'the abandoned dial leaves connecting for backoff');
  assert.equal(after.lastError, 'ws_error:ETIMEDOUT', 'the handshake failure is recorded as the last error');
  assert.deepEqual(clock.delays(), [BACKOFF_MIN_MS], 'exactly one redial is armed, after the backoff');

  clock.fireNext(); // the backoff elapses → the next roster url
  assert.equal(FakeWebSocket.instances.length, 2, 'the redial happened');
  const second = FakeWebSocket.last;
  assert.notEqual(second, first, 'a genuinely new socket');
  assert.equal(second.url, 'ws://127.0.0.1:2/api/reach/attach', 'the next attempt walks to the NEXT roster url');
  assert.equal(second.options.handshakeTimeout, 300, 'the deadline rides every attempt');
  assert.equal(rowFor(dialer).state, 'connecting', 'the new dial is connecting');
});

// =============================================================================================
// A roster url that REFUSES the upgrade is a refusal of THAT url, never of the link.
//
// The reach roster (`lib/member-dial-candidates.js` `bearerDialCandidates`) puts a member's
// advertised LAN url FIRST (`lanTls.urls`, `https://<lan-ip>:<port>` → folded to `wss:`) and its
// loopback LAST. A LAN listener serves machine routes only and refuses `/api/reach/attach` with its
// own 403 — while the loopback url is the one a reach attach is served on. `unexpected-response` used
// to `_endLoop('backoff')` on any non-401, which DELETED the dial loop: `status()` went empty, the
// loopback url was never tried and nothing re-kicked, so the link never came up — observed as
// tests-integration/phone-access-probes.test.js path M's `A link live (path M)` timing out.
// 401 ("B has no such link") stays terminal; every other refusal walks, exactly like `close` 1006.
// =============================================================================================

test('a non-401 upgrade refusal walks to the next roster url instead of ending the loop', () => {
  const record = grantRecord({ urls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'] });
  const { dialer, clock } = makeDialer({ record });

  assert.equal(dialer.kick(GRANT_ID), true, 'the loop starts');
  assert.equal(FakeWebSocket.instances.length, 1, 'the first roster url is dialled');
  const first = FakeWebSocket.last;
  assert.equal(first.url, 'ws://127.0.0.1:1/api/reach/attach');

  // The url refuses the upgrade with its own 403 (a LAN listener serving machine routes only).
  first.emit('unexpected-response', {}, { statusCode: 403 });

  const mid = rowFor(dialer);
  assert.ok(mid, 'the loop is STILL tracked after a non-401 refusal — it is walking, not forgotten');
  assert.equal(mid.state, 'backoff', 'a refused url backs off');
  assert.equal(mid.lastError, 'attach_403', 'the refusal is recorded as the last error');

  assert.equal(drain(clock), 1, 'exactly one backoff timer fired');
  assert.equal(FakeWebSocket.instances.length, 2, 'the walk reached the next roster url');
  assert.equal(FakeWebSocket.last.url, 'ws://127.0.0.1:2/api/reach/attach', 'the walk tries the next url');

  FakeWebSocket.last.open();
  assert.equal(rowFor(dialer).state, 'connected', 'the refused first url did not cost the link');
});

test('a 401 refusal stays terminal — the grant is orphaned and the loop stops', () => {
  const record = grantRecord({ urls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'] });
  const { dialer, grants } = makeDialer({ record });

  assert.equal(dialer.kick(GRANT_ID), true, 'the loop starts');
  FakeWebSocket.last.emit('unexpected-response', {}, { statusCode: 401 });

  assert.equal(grants.get(GRANT_ID).orphanedAt, 1, 'a 401 orphans the grant');
  assert.equal(rowFor(dialer), null, 'a 401 is not walked — the loop is gone');
});
