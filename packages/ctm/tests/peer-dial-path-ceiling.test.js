'use strict';

// @test-inputs: ../lib/peer-path.js ../lib/peer-transport.js ../lib/link-quality-wiring.js ../lib/link-quality.js ../lib/member-dial-candidates.js ../lib/peer-transport/

// The per-PATH
// dial ceiling, and a freshly failed direct path dropped from the race.
//
//   *      after 20 tunnel samples at RTO 6 s, a direct attempt's ceiling is 10 000 ms, not 30 000 ms.
//          The first case is the META-TEST: it feeds the samples through the production feed
//          (`lqWiring.estimatorFor(link).observeRtt`, the call lib/relay-upstream-health.js notePong
//          makes) on a link whose socket won through the tunnel, then reads the DIRECT attempt's real
//          socket ceiling. Before this change the per-box estimate made that 30 000 ms, so the case fails there.
//   *      a promote-probe direct failure 10 s ago + a proven via => the plan has no direct attempt; a
//          successful promote-probe brings direct back.
//   *      with no proven via the direct attempt is still made (LAN-only boxes do not regress).
//
// Every transport is a FAKE (the tests/peer-path.test.js technique): `node:tls`'s `connect` is replaced
// for the file, `ws` is never constructed, and the registry is a plain array.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tls = require('node:tls');

const peerPath = require('../lib/peer-path');
const peerTransport = require('../lib/peer-transport');
const lq = require('../lib/link-quality');
const lqWiring = require('../lib/link-quality-wiring');

const LAN_URL = 'https://198.51.100.9:3466';
const ORIGIN = 'https://198.51.100.9:3466';
const PIN = 'ab'.repeat(32);
const fingerprintOf = (hex) => (hex.match(/../g) || []).join(':').toUpperCase();
const TARGET = 'ctm-b-1';
const VIA = `via:${TARGET}`;
// lib/peer-transport.js PIN_HANDSHAKE_TIMEOUT_MS / PIN_HANDSHAKE_BUDGET (the floor, 5 RTO, the 30 s cap).
const FLOOR_MS = 10_000;
const BUDGET = { rtts: 5, ceilingMs: 30_000 };
// 20 identical samples of 5 900 ms: SRTT 5 900, RTTVAR decays below the 100 ms granularity => RTO 6 000.
const TUNNEL_RTT_MS = 5_900;

class FakeSocket extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.destroyCalls = 0;
    this.destroyed = false;
    this.cert = null;
    this.timeouts = [];
  }

  setTimeout(ms) {
    this.timeouts.push(ms);
    return this;
  }

  getPeerCertificate() {
    return this.cert;
  }

  destroy(error) {
    this.destroyCalls += 1;
    if (this.destroyed) return this;
    this.destroyed = true;
    if (error) this.emit('error', error);
    this.emit('close');
    return this;
  }
}

class FakeWebSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.terminated = false;
    tunnels.push(this);
    setImmediate(() => this.emit('open'));
  }

  terminate() {
    this.terminated = true;
  }
}

function fakeClock() {
  let now = 0;
  let seq = 0;
  const queue = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      queue.set(id, { fn, at: now + (Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) {
      queue.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (let guard = 0; guard < 1000; guard += 1) {
        let bestId = null;
        let best = null;
        for (const [id, entry] of queue) {
          if (entry.at <= target && (best === null || entry.at < best.at)) {
            best = entry;
            bestId = id;
          }
        }
        if (!best) break;
        queue.delete(bestId);
        now = best.at;
        best.fn();
      }
      now = target;
    },
  };
}

function fakeIntervals() {
  const state = { sweep: null };
  return {
    state,
    setInterval(fn) {
      state.sweep = fn;
      return { unref() {} };
    },
    clearInterval() {},
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

const realTlsConnect = tls.connect;
let savedFlag;
let sockets = [];
let tunnels = [];
let clock = null;

function rowFor({ relayOrigins = ['https://b.r.memda.sh'] } = {}) {
  return { instanceId: TARGET, enabled: true, url: LAN_URL, lanTls: { fingerprint: PIN, urls: [LAN_URL] }, peer: { relayOrigins } };
}

function installPath({ rows, isOriginProven = () => true, probeDirect = null, intervals = null } = {}) {
  const ivals = intervals || fakeIntervals();
  return peerPath.install({
    rowForOrigin: peerTransport.rowForOrigin,
    rows: () => rows,
    coordinatorId: '',
    isOriginProven,
    signRequest: () => ({ 'signature-input': 'sig1=()', signature: 'sig1=::', 'content-digest': 'sha-256=::' }),
    selfInstanceId: () => 'ctm-self-1',
    linkWatch: { stop() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: ivals.setInterval,
    clearInterval: ivals.clearInterval,
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: (ws) => ({ wrapped: ws, destroy() {} }),
    ...(probeDirect ? { probeDirect } : {}),
  });
}

/** Dial ONCE through the pinned factory; resolves `{error, socket}` at its first settle. */
function dial(createConnection, options = {}) {
  return new Promise((resolve) => {
    let calls = 0;
    createConnection({ host: '198.51.100.9', port: 3466, servername: 'peer', ...options }, (error, socket) => {
      calls += 1;
      if (calls === 1) resolve({ error, socket });
    });
  });
}

function pin(socket) {
  socket.cert = { fingerprint256: fingerprintOf(PIN) };
  return socket;
}

/** The relay's machine link as lib/relay-upstream-health.js sees it: `link.socket` is the ws, `_socket` the won TLS socket. */
function linkOn(wonSocket) {
  return { machineInstanceId: TARGET, socket: { _socket: wonSocket } };
}

/** 20 probe-pong samples through the production feed (relay-upstream-health notePong's exact call). */
function feedSamples(link, rttMs, count = 20) {
  for (let i = 0; i < count; i += 1) lqWiring.estimatorFor(link).observeRtt(rttMs);
}

/** One dial through the race in which the TUNNEL wins; returns the won TLS socket. */
async function winThroughTunnel(row) {
  const options = peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true });
  const pending = dial(options.createConnection);
  clock.advance(peerPath.HEAD_START_MS);
  await tick();
  const tunnelTls = pin(sockets[sockets.length - 1]);
  tunnelTls.emit('secureConnect');
  const { error, socket } = await pending;
  assert.equal(error, null);
  assert.equal(socket, tunnelTls, 'the tunnel attempt won');
  return socket;
}

before(() => {
  savedFlag = process.env.CTM_LINK_QUALITY_ADAPT;
  delete process.env.CTM_LINK_QUALITY_ADAPT; // default ON
  tls.connect = function fakeConnect(options = {}) {
    const socket = new FakeSocket(options);
    sockets.push(socket);
    return socket;
  };
});

after(() => {
  tls.connect = realTlsConnect;
  if (savedFlag === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT;
  else process.env.CTM_LINK_QUALITY_ADAPT = savedFlag;
  peerPath._resetForTests();
  lq._resetForTests();
  lqWiring._resetForTests();
});

beforeEach(() => {
  clock = fakeClock();
  sockets = [];
  tunnels = [];
  peerPath._resetForTests();
  lq._resetForTests();
  lqWiring._resetForTests();
});

// ------------------------------------------------------------------------------------------------
// The ceiling of an attempt follows ITS path's estimate
// ------------------------------------------------------------------------------------------------

test('tunnel samples at RTO 6 s no longer stretch the DIRECT attempt\'s socket ceiling (10 000 ms, not 30 000)', async () => {
  const row = rowFor();
  installPath({ rows: [row] });
  const won = await winThroughTunnel(row);
  feedSamples(linkOn(won), TUNNEL_RTT_MS);
  assert.equal(lq.peek(TARGET).snapshot().rtoMs, 6_000, 'the box estimate saw every tunnel sample (RTO 6 s)');

  sockets = [];
  tunnels = [];
  const options = peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true });
  const pending = dial(options.createConnection);
  const direct = sockets[0];
  assert.equal(direct.options.host, '198.51.100.9', 'ordinal 0 is the direct LAN attempt');
  assert.equal(direct.timeouts[0], 10_000, 'the dead direct attempt is held 10 s (the floor), not the tunnel\'s 30 s');
  await tick(); // the remembered tunnel win starts the tunnel at t=0
  const tunnelTls = sockets[1];
  assert.equal(tunnelTls.timeouts[0], 30_000, 'the tunnel attempt keeps ITS measured 5 RTO = 30 s');
  pin(tunnelTls).emit('secureConnect');
  assert.equal((await pending).error, null);
});

test('linkBudgetMs reads the path\'s own estimate; an unmeasured path is the floor; no path keeps the per-box estimate', async () => {
  const row = rowFor();
  installPath({ rows: [row] });
  const won = await winThroughTunnel(row);
  feedSamples(linkOn(won), TUNNEL_RTT_MS);
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: 'direct' }), 10_000, 'direct never measured: the floor');
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: VIA }), 30_000, 'the via: 5 × 6 000 capped at 30 s');
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: 'via:ctm-other' }), 10_000, 'another via is unmeasured: the floor');
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: 'tunnel' }), 10_000, 'a malformed path is never another path');
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET), 30_000, 'no path (a caller that cannot know it): the per-box estimate, as before');
  assert.equal(peerTransport.pinHandshakeCeilingMs(row, 'direct'), 10_000);
  assert.equal(peerTransport.pinHandshakeCeilingMs(row, VIA), 30_000);
  assert.equal(peerTransport.pinHandshakeCeilingMs(row), 30_000, 'the path-less helper keeps the per-box value');
  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  try {
    assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: VIA }), FLOOR_MS, 'flag off: the floor on every path');
  } finally {
    delete process.env.CTM_LINK_QUALITY_ADAPT;
  }
});

test('a link that won DIRECT feeds the direct estimate only — the via stays at the floor', async () => {
  const row = rowFor({ relayOrigins: [] }); // no via: the single direct attempt
  installPath({ rows: [row] });
  const options = peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true });
  const pending = dial(options.createConnection);
  pin(sockets[0]).emit('secureConnect');
  const { socket } = await pending;
  feedSamples(linkOn(socket), 2_000); // RTO ≈ 2 100
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: 'direct' }), 10_500);
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: VIA }), FLOOR_MS);
});

test('a link whose socket names no path (not a pinned dial) feeds the box estimate alone', () => {
  feedSamples({ machineInstanceId: TARGET, socket: { _socket: {} } }, TUNNEL_RTT_MS);
  feedSamples({ machineInstanceId: TARGET, socket: null }, TUNNEL_RTT_MS);
  assert.equal(lq.peek(TARGET).snapshot().samples, 40);
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: 'direct' }), FLOOR_MS);
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: VIA }), FLOOR_MS);
  const ws = {};
  lqWiring.notePinnedSocketPath(ws, 'tunnel'); // malformed: ignored
  lqWiring.notePinnedSocketPath(ws, VIA);
  feedSamples({ machineInstanceId: TARGET, socket: ws }, TUNNEL_RTT_MS);
  assert.equal(lqWiring.linkBudgetMs(TARGET, FLOOR_MS, BUDGET, { path: VIA }), 30_000, 'a tagged ws object is read directly too');
});

// ------------------------------------------------------------------------------------------------
// A freshly failed direct path is dropped from the race while a proven via exists
// ------------------------------------------------------------------------------------------------

test('a failed promote-probe drops the direct attempt; a successful one brings it back', async () => {
  const row = rowFor();
  let probeAnswers = false;
  const intervals = fakeIntervals();
  installPath({ rows: [row], probeDirect: () => Promise.resolve(probeAnswers), intervals });
  peerPath.recordWin(ORIGIN, VIA, 'tunnel');
  intervals.state.sweep();
  await tick();
  assert.equal(peerPath.directRecentlyFailed(ORIGIN), true, 'the failed probe is remembered');
  assert.equal(peerPath.directRecentlyFailed(ORIGIN, Date.now() + 10_000), true, '…10 s later still');
  assert.equal(peerPath.directRecentlyFailed(ORIGIN, Date.now() + peerPath.DIRECT_FAIL_MEMORY_MS + 1), false, '…but not past one probe period');
  peerPath.noteDirectFailure(ORIGIN); // the read above forgot the expired entry; stamp it again

  const options = peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true });
  const pending = dial(options.createConnection);
  assert.equal(sockets.length, 0, 'no direct LAN connect is made');
  await tick();
  assert.equal(tunnels.length, 1, 'the first via opens at t=0 (no head start for an omitted direct)');
  pin(sockets[0]).emit('secureConnect');
  const { error, socket } = await pending;
  assert.equal(error, null);
  assert.equal(socket, sockets[0]);

  probeAnswers = true;
  intervals.state.sweep();
  await tick();
  assert.equal(peerPath.lastPath(ORIGIN).path, 'direct', 'the probe promoted the origin');
  assert.equal(peerPath.directRecentlyFailed(ORIGIN), false, 'a promote-probe success re-admits direct');
  sockets = [];
  const again = dial(peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true }).createConnection);
  assert.equal(sockets.length, 1, 'the direct attempt is back at t=0');
  assert.equal(sockets[0].options.host, '198.51.100.9');
  pin(sockets[0]).emit('secureConnect');
  assert.equal((await again).error, null);
});

test('a direct failure recorded 10 s ago yields a plan that omits ordinal 0; one past the window does not', () => {
  const row = rowFor();
  const handle = installPath({ rows: [row] });
  peerPath.noteDirectFailure(ORIGIN, Date.now() - 10_000);
  const plan = handle.dialer(ORIGIN, {});
  assert.equal(plan.omitDirect, true);
  assert.equal(plan.pathOf(0), 'direct');
  assert.equal(plan.pathOf(1), VIA);
  assert.equal(plan.pathOf(3), '');
  plan.dispose();
  peerPath.noteDirectFailure(ORIGIN, Date.now() - peerPath.DIRECT_FAIL_MEMORY_MS - 1);
  const later = handle.dialer(ORIGIN, {});
  assert.equal(later.omitDirect, false, 'the memory lasts one promote-probe period');
  later.dispose();
  assert.equal(peerPath.DIRECT_FAIL_MEMORY_MS, peerPath.PROMOTE_INTERVAL_MS + peerPath.PROMOTE_PROBE_BUDGET_MS);
});

test('a network reset re-admits direct at once', () => {
  installPath({ rows: [rowFor()] });
  peerPath.noteDirectFailure(ORIGIN);
  peerPath.reset('network_change');
  assert.equal(peerPath.directRecentlyFailed(ORIGIN), false);
});

test('a direct attempt that FAILS in a live race is remembered; a loser destroyed by the winner, or an aborted dial, is not', async () => {
  const row = rowFor();
  installPath({ rows: [row] });
  // A direct LAN path refused while the race is live.
  let pending = dial(peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true }).createConnection);
  sockets[0].emit('error', Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }));
  await tick();
  pin(sockets[1]).emit('secureConnect');
  assert.equal((await pending).error, null);
  assert.equal(peerPath.directRecentlyFailed(ORIGIN), true);

  // A direct attempt that merely LOST (the tunnel won first) is not a failure.
  peerPath._resetForTests();
  installPath({ rows: [row] });
  sockets = [];
  pending = dial(peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true }).createConnection);
  clock.advance(peerPath.HEAD_START_MS);
  await tick();
  pin(sockets[1]).emit('secureConnect');
  assert.equal((await pending).error, null);
  sockets[0].destroy(Object.assign(new Error('late'), { code: 'machine_tls_handshake_timeout' }));
  assert.equal(peerPath.directRecentlyFailed(ORIGIN), false, 'the destroyed loser did not fail');

  // The caller's own abort proves nothing about the path.
  peerPath._resetForTests();
  installPath({ rows: [row] });
  sockets = [];
  const controller = new AbortController();
  pending = dial(peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true }).createConnection, { signal: controller.signal });
  controller.abort(Object.assign(new Error('caller deadline'), { code: 'machine_connect_deadline' }));
  sockets[0].destroy(Object.assign(new Error('machine_connect_deadline'), { code: 'machine_connect_deadline' }));
  clock.advance(peerPath.HEAD_START_MS);
  await tick();
  await tick();
  if (sockets[1]) sockets[1].destroy(Object.assign(new Error('aborted'), { code: 'machine_connect_deadline' }));
  await pending;
  assert.equal(peerPath.directRecentlyFailed(ORIGIN), false, 'an aborted dial records no direct failure');
});

// ------------------------------------------------------------------------------------------------
// No proven via: the direct attempt is still made
// ------------------------------------------------------------------------------------------------

test('with a recent direct failure but NO proven via, the direct attempt is still made (LAN-only boxes)', async () => {
  const row = rowFor();
  installPath({ rows: [row], isOriginProven: () => false });
  peerPath.noteDirectFailure(ORIGIN);
  const pending = dial(peerTransport.pinnedDialOptions(LAN_URL, row, { isLanHost: () => true }).createConnection);
  assert.equal(sockets.length, 1, 'the one direct attempt');
  assert.equal(sockets[0].options.host, '198.51.100.9');
  assert.equal(sockets[0].timeouts[0], 10_000);
  clock.advance(peerPath.HEAD_START_MS * 4);
  await tick();
  assert.equal(tunnels.length, 0, 'no unproven via is ever dialled');
  pin(sockets[0]).emit('secureConnect');
  assert.equal((await pending).error, null);
});
