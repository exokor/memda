'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/peer-path.js ../lib/peer-request-status.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/lan-shared.js ../lib/peer-transport/

// A DEMOTED LAN origin keeps its tunnel.
//
// The bug this pins: `_pinnedFetch` refused a demoted origin BEFORE any socket — even when a proven
// tunnel via existed and had answered 11 s earlier. A demotion removes the DIRECT candidate; it must
// never veto the rest of the race (RFC 8305 section 5). The gate now refuses pre-wire ONLY when the
// path layer has no tunnel plan with a proven via; a plan it does have is raced tunnel-only
// (`omitDirect`), so the demoted origin is never dialled directly.
//
//   * demoted + a proven via ⇒ NO direct socket is opened, the request succeeds over the tunnel, and
//     its `[peer-request]` line reads `path=tunnel`.
//   * demoted + no via ⇒ refused pre-wire with `machine_origin_demoted`, `path=none`, zero sockets
//     (today's behaviour, pinned).
//   * a tunnel success CLEARS the demotion for the same origin key — the existing "a response clears
//     the origin" rule (`lib/peer-request-status.js` `clearOrigin`, called by `_pinnedFetch`'s
//     response handler), even though the tunnel itself did not touch the direct origin. A tunnel
//     FAILURE neither extends nor clears it.
//   * the neighbouring peer-transport / peer-path / peer-request-status suites are unchanged by this
//     fix (they are their own files; this one adds cases, it does not edit theirs).
//
// TWO SYNTHETIC SPELLINGS ARE DELIBERATELY LOCAL, and neither weakens production:
//
//   * the land `isLanHost` seam (`lib/peer-transport.js` `_isLanDial`, already the LAN-dial test
//     seam) makes a loopback dial take the private-LAN branch;
//   * `lib/lan-shared.js`'s `isPrivateLanIPv4` — the ONE classifier the demotion store reads
//     (`lib/peer-request-status.js` `isDemotableOrigin`) — also accepts loopback HERE, in this
//     process only, exactly as the child preload `tests/helpers/lan-loopback-preload.js` does it for
//     the integration suite. It is required because every test child runs `CTM_NETWORK_MODE=local-only`
//     (`packages/shared/network/external-network-guard.js`), where a non-loopback host is refused
//     `CTM_EXTERNAL_NETWORK_DISABLED` BEFORE the pinned `createConnection` is ever consulted — so a
//     TEST-NET/RFC1918 literal cannot exercise this code path in-process at all, and the peer under
//     test is LOOPBACK, not a real private LAN address.
//
// Everything else is real: a REAL TLS listener on loopback stands in for the peer, and the tunnel's
// byte stream is a REAL loopback TCP connection to it (never a relay — the WebSocket is the only
// stand-in). The `tls.connect` spy below REFUSES and COUNTS every direct dial, so a regression that
// races the demoted direct attempt to the wire is a loud failure, not a slow one. The member id, the
// relay name and the pin are placeholders; no real machine, relay, address or credential appears.

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const LOOPBACK = '127.0.0.1';

// The LAN-over-loopback substitution (see the header). It MUST run before `lib/peer-request-status.js`
// captures the classifier — `isDemotableOrigin` reads the destructured binding, so a patch applied
// after this module loads would change nothing about demotability.
const lanShared = require('../lib/lan-shared');
const realIsPrivateLanIPv4 = lanShared.isPrivateLanIPv4;
lanShared.isPrivateLanIPv4 = function isPrivateLanIPv4OrLoopback(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim();
  return raw === LOOPBACK || realIsPrivateLanIPv4(value);
};

const lanListener = require('../lib/lan-listener');
const peerPath = require('../lib/peer-path');
const peerTransport = require('../lib/peer-transport');
const originStatus = require('../lib/peer-request-status');

// Synthetic names only: a member id, a public relay origin, and an interface name a test fixture owns.
const TARGET = 'ctm-b-1';
const RELAY = 'https://relay.example';
const TEST_IFNAME = 'ctmtest0';
const WILDCARD_MASK = '255.255.255.0';
// The one interface table this fixture is allowed to serve: loopback, declared non-internal (see the
// header). Never the host's own interfaces — a test must not bind this machine's real addresses.
const INTERFACE_TABLE = {
  [TEST_IFNAME]: [{ address: LOOPBACK, netmask: WILDCARD_MASK, family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '127.0.0.1/8' }],
};
// The fabricated interface above is not one this host's interface registry knows — "unknown" keeps
// every address, which is exactly how the registry answers on a host with no readable one.
const UNKNOWN_REGISTRY = { known: false, hardwareBacked: () => null, rank: () => 0 };

let dataDir = '';
let peerPort = 0;
let pin = '';
let devOrigin = '';
let lines = [];
let tunnels = [];
let directDials = 0;
const state = { requests: 0, urls: [] };
const running = [];

const realTlsConnect = tls.connect;

// A `tls.connect` spy: a DIRECT dial (no `socket` option — the pinned direct attempt) is COUNTED and
// REFUSED, so a regression that races the demoted direct attempt fails loudly instead of hanging on a
// black hole. A TUNNEL attempt (a `socket` option) is the REAL connect, so the pinned TLS handshake
// over the tunnel genuinely happens.
function installDialSpy() {
  tls.connect = function spyConnect(options, ...rest) {
    if (!(options && options.socket)) {
      directDials += 1;
      throw Object.assign(new Error('test fixture: a direct dial to the demoted origin is not allowed'), { code: 'ETESTNODIRECTDIAL' });
    }
    return realTlsConnect.call(this, options, ...rest);
  };
}

class FakeWebSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    tunnels.push(this);
    setImmediate(() => this.emit('open'));
  }

  terminate() {}
}

/** The row a member registry would publish for the peer, pinned to the loopback LAN url. */
function rowFor({ relayOrigins = [RELAY] } = {}) {
  return {
    instanceId: TARGET,
    enabled: true,
    transport: 'direct',
    url: devOrigin,
    urls: [devOrigin],
    lanTls: { fingerprint: pin, urls: [devOrigin] },
    peer: { memberKey: 'ctm-b-1-key', relayOrigins },
  };
}

/** A REAL TLS listener on loopback — the peer the tunnel's byte stream terminates at. */
async function startPeerTls() {
  const handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: INTERFACE_TABLE,
    interfaceRegistry: UNKNOWN_REGISTRY,
    handler: (req, res) => {
      state.requests += 1;
      state.urls.push(String(req.url || ''));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  running.push(handle);
  const listener = handle.listeners[0];
  assert.ok(listener && listener.port > 0, 'fixture: the peer TLS listener bound an OS-assigned port');
  return listener;
}

/** Install the path layer with a FAKE ws whose stream wrapper is a REAL loopback TCP connection to the
 *  peer TLS listener — the tunnel carries real TLS bytes to the peer without a relay. */
function installPath({ rows = null, isOriginProven = () => true } = {}) {
  return peerPath.install({
    rowForOrigin: peerTransport.rowForOrigin,
    rows: () => (rows === null ? [rowFor()] : rows),
    coordinatorId: '',
    isOriginProven,
    signRequest: () => ({ 'signature-input': 'sig1=()', signature: 'sig1=::', 'content-digest': 'sha-256=::' }),
    selfInstanceId: () => 'ctm-self-1',
    linkWatch: { stop() {} },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => net.createConnection({ host: LOOPBACK, port: peerPort }),
  });
}

// The two counters the "fails fast" proof reads: the gate's NO-DIAL question (`hasProvenVia`) and any
// real plan build (`dialer`). A refusal that never builds a plan started no attempt — a causal barrier,
// never a wall-clock budget.
let planBuilds = 0;
let provenViaQueries = 0;

/**
 * Install the path layer, then interpose a COUNTING dialer over the one `install()` installed, so a test
 * can prove WHERE the refusal happened: on the no-dial query, with no plan built and no attempt started.
 * `hasProvenVia` is forwarded, so the gate's seam behaves exactly as in production.
 */
function installCountingPath(opts) {
  const api = installPath(opts);
  const real = api.dialer;
  const counting = (origin, ctx) => { planBuilds += 1; return real(origin, ctx); };
  counting.hasProvenVia = (origin) => { provenViaQueries += 1; return real.hasProvenVia(origin); };
  peerTransport.setTunnelDialer(counting);
  return api;
}

const fetchOpts = (row) => ({ row, isLanHost: () => true, remainingMs: 3000 });
const park = () => assert.equal(originStatus.demoteOrigin(devOrigin, { code: 'machine_connect_deadline' }) > 0, true, 'fixture: the origin is parked');

function lastPeerLine() {
  return lines.filter((entry) => entry.startsWith('[peer-request]')).pop();
}

function statusOf(promise) {
  return promise.then(() => null, (error) => error);
}

before(async () => {
  installDialSpy();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-demoted-tunnel-'));
  fs.chmodSync(dataDir, 0o700);
  const listener = await startPeerTls();
  peerPort = listener.port;
  pin = listener.fingerprint;
  devOrigin = `https://${LOOPBACK}:${peerPort}`;
});

after(async () => {
  tls.connect = realTlsConnect;
  for (const handle of running) {
    try { await handle.stop(); } catch { /* expected: an already-stopped listener has nothing to close */ }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  lines = [];
  tunnels = [];
  directDials = 0;
  planBuilds = 0;
  provenViaQueries = 0;
  state.requests = 0;
  state.urls = [];
  peerTransport._setPeerRequestLogForTests((line) => lines.push(String(line)));
  peerPath._resetForTests();
  originStatus._resetOriginStatusForTests();
});

afterEach(() => {
  peerTransport._setPeerRequestLogForTests(null);
  peerPath._resetForTests();
  originStatus._resetOriginStatusForTests();
  // A pooled pinned socket would otherwise sit in the (origin, pin) agent for PEER_KEEPALIVE_IDLE_MS.
  peerTransport._resetKeepAliveForTests();
});

// =============================================================================================
// demoted + a proven via: no direct dial, the tunnel wins, path=tunnel
// =============================================================================================

test('a demoted origin with a proven via dials no direct socket and succeeds over the tunnel', async () => {
  installPath();
  park();
  assert.equal(originStatus.isOriginDemoted(devOrigin), true, 'fixture: demoted');

  const response = await peerTransport.peerFetch(
    `${devOrigin}/api/x`,
    { method: 'GET', purpose: 'session-forward:image-drafts' },
    fetchOpts(rowFor()),
  );
  assert.equal(response.status, 200, 'the request succeeds over the tunnel');
  assert.equal(await response.text(), '{"ok":true}', 'the tunnel carried the real response body');

  assert.equal(directDials, 0, 'NO direct socket was opened — the demoted candidate is omitted, not vetoed');
  assert.equal(tunnels.length, 1, 'exactly one tunnel attempt was opened');
  assert.equal(state.requests, 1, 'exactly one request reached the peer TLS listener');
  assert.deepEqual(state.urls, ['/api/x'], 'and it is the request that was asked for');
  assert.match(lastPeerLine(), / path=tunnel /, 'the [peer-request] line names the tunnel path');
  assert.match(lastPeerLine(), / status=200$/, 'and the tunnel dial succeeded');
});

// =============================================================================================
// demoted + no via: refused pre-wire (today's behaviour, pinned)
// =============================================================================================

test('a demoted origin with no proven via is refused pre-wire with machine_origin_demoted', async () => {
  // A row with NO relay origin at all: the path layer has no candidate, so no tunnel plan exists.
  installCountingPath({ rows: [rowFor({ relayOrigins: [] })] });
  park();

  const error = await statusOf(peerTransport.peerFetch(
    `${devOrigin}/api/x`,
    { method: 'GET', purpose: 'session-forward:image-drafts-freeze' },
    fetchOpts(rowFor({ relayOrigins: [] })),
  ));

  assert.equal(error && error.code, 'machine_origin_demoted', 'refused with the demotion code');
  assert.equal(directDials, 0, 'no direct socket');
  assert.equal(tunnels.length, 0, 'no tunnel opened either — there was no plan to race');
  assert.equal(state.requests, 0, 'nothing reached the peer');
  // The deterministic proof of "fails fast, not in a connect deadline": the gate answered on the
  // NO-DIAL query and never built a plan, so no attempt, timer or socket could have been started.
  assert.equal(provenViaQueries, 1, 'the gate asked the no-dial query exactly once');
  assert.equal(planBuilds, 0, 'the plan builder was never consulted — no attempt was ever started');
  assert.match(lastPeerLine(), / path=none /, 'no socket won, so the line says so');
  assert.match(lastPeerLine(), / status=err:machine_origin_demoted$/, 'and names the refusal');
});

// =============================================================================================
// the demotion entry: cleared by a tunnel success, untouched by a tunnel failure
// =============================================================================================

test('the tunnel success clears the SAME origin key (the existing "a response clears" rule)', async () => {
  installPath();
  park();
  const before = originStatus._originDemotionForTests(devOrigin);
  assert.ok(before.failures >= 1 && before.until > 0, 'fixture: the origin carries a demotion');

  const response = await peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor()));
  assert.equal(response.status, 200, 'the tunnel answered');

  // The response handler calls `clearOrigin(origin)` with the REQUEST origin — the same key the
  // demotion was recorded under — so a completed handshake + response through the TUNNEL clears it.
  assert.equal(originStatus.isOriginDemoted(devOrigin), false, 'the demotion is cleared for that key');
  assert.deepEqual(originStatus._originDemotionForTests(devOrigin), { failures: 0, until: 0, code: '' }, 'the record is gone, not merely expired');
});

test('a tunnel FAILURE neither clears nor extends the demotion record', async () => {
  // The tunnel attempt rejects with a non-unreachable code: `fail` records nothing, and the demotion
  // window is left exactly as it was (the store is only ever touched by a real unreachability proof).
  const failure = Object.assign(new Error('peer_tunnel_refused'), { code: 'peer_tunnel_refused', status: 502 });
  const dialer = () => ({ attempts: [Promise.reject(failure)], omitDirect: true, record() {}, dispose() {} });
  dialer.hasProvenVia = () => true;
  peerTransport.setTunnelDialer(dialer);
  park();
  const before = originStatus._originDemotionForTests(devOrigin);

  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(error && error.code, 'peer_tunnel_refused', 'the tunnel failure is the verdict (no direct fallback)');
  assert.equal(directDials, 0, 'still no direct socket');
  assert.deepEqual(originStatus._originDemotionForTests(devOrigin), before, 'the demotion record is untouched');
});

// =============================================================================================
// The gate's seam: it asks, it never dials to decide, and it hands the race a tunnel-only plan
// =============================================================================================

test('the gate asks the no-dial query and opens NOTHING to decide (a demoted origin with no proven via)', async () => {
  const calls = { asked: 0, dialed: 0 };
  const dialer = () => { calls.dialed += 1; return null; };
  dialer.hasProvenVia = () => { calls.asked += 1; return false; };
  peerTransport.setTunnelDialer(dialer);
  park();

  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(error && error.code, 'machine_origin_demoted', 'no proven via ⇒ refused pre-wire');
  assert.equal(calls.asked, 1, 'the query was asked exactly once');
  assert.equal(calls.dialed, 0, 'and the plan builder was never called — no tunnel is opened just to decide');
  assert.equal(tunnels.length, 0, 'nothing was opened');
});

test('a demoted origin hands the path layer a TUNNEL-ONLY plan (omitDirect) — the direct attempt is never built', async () => {
  const seen = [];
  const dialer = (origin, ctx) => { seen.push({ origin, ctx }); return null; };
  dialer.hasProvenVia = () => true;
  peerTransport.setTunnelDialer(dialer);
  park();

  // The spy returns no plan, so the transport falls through to its own single direct attempt — which
  // the `tls.connect` spy refuses. The assertion is about what the gate ASKED FOR, before that.
  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(seen.length, 1, 'the plan builder was called once');
  assert.equal(seen[0].origin, devOrigin, 'for the dial\'s own origin');
  assert.equal(seen[0].ctx.omitDirect, true, 'with the direct attempt omitted — a demoted origin never dials direct');
  assert.equal(typeof seen[0].ctx.budgetMs, 'number', 'and the caller\'s connect budget rides along');
  assert.equal(directDials, 1, 'the fall-through direct attempt is the only dial, and the spy refused it');
  assert.equal(error && error.code, 'ETESTNODIRECTDIAL', 'so the request fails on the refused direct dial, not on a tunnel');
});

test('a NON-demoted origin still races the direct attempt (the fix changes nothing there)', async () => {
  installPath();
  assert.equal(originStatus.isOriginDemoted(devOrigin), false, 'fixture: not demoted');

  const response = await peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor()));
  assert.equal(response.status, 200, 'the tunnel wins after the direct attempt is refused');
  assert.equal(directDials, 1, 'the direct attempt is still raced when the origin is not demoted');
  assert.equal(tunnels.length, 1, 'and the tunnel is raced beside it');
});

// =============================================================================================
// Failure paths of the new query (the gate must refuse, never throw, on every one)
// =============================================================================================

test('an UNPROVEN-only candidate is not a tunnel plan: refused pre-wire', async () => {
  installPath({ isOriginProven: () => false });
  park();

  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(error && error.code, 'machine_origin_demoted', 'a candidate no proof passes is not a plan');
  assert.equal(directDials, 0, 'no direct socket');
  assert.equal(tunnels.length, 0, 'and no tunnel was opened to test the proof');
});

test('a proof reader that THROWS yields no via — refused pre-wire, never a crash', async () => {
  installPath({ isOriginProven: () => { throw new Error('test fixture: proof reader fault'); } });
  park();

  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(error && error.code, 'machine_origin_demoted', 'a faulting proof reader proves nothing');
  assert.equal(directDials, 0, 'no direct socket');
});

test('a row that vanished between the demotion and the request is no plan: refused pre-wire', async () => {
  installPath({ rows: [] });
  park();

  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(error && error.code, 'machine_origin_demoted', 'an origin no row owns has no via');
  assert.equal(directDials, 0, 'no direct socket');
});

test('the demotion gate refuses pre-wire when the query itself throws (failure path)', async () => {
  const dialer = () => null;
  dialer.hasProvenVia = () => { throw new Error('test fixture: path layer fault'); };
  peerTransport.setTunnelDialer(dialer);
  park();

  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(error && error.code, 'machine_origin_demoted', 'a query that throws has no plan — refuse pre-wire');
  assert.equal(directDials, 0, 'and no direct socket');
});

test('with no path layer installed the demoted origin is still refused pre-wire', async () => {
  peerTransport.setTunnelDialer(null);
  park();

  const error = await statusOf(peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor())));
  assert.equal(error && error.code, 'machine_origin_demoted', 'no path layer ⇒ no plan');
  assert.equal(directDials, 0, 'no direct socket');
  assert.equal(tunnels.length, 0, 'and nothing was opened');
});

test('the tunnel win is remembered as the origin\'s path (a second dial needs no proof race)', async () => {
  installPath();
  park();
  const first = await peerTransport.peerFetch(`${devOrigin}/api/x`, { method: 'GET' }, fetchOpts(rowFor()));
  assert.equal(first.status, 200, 'the first request rode the tunnel');
  const remembered = peerPath.lastPath(devOrigin);
  assert.ok(remembered, 'the path table remembered the win');
  assert.match(String(remembered.path), /^via:/, 'and it names the via the request won on, not the direct path');
});
