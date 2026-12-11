'use strict';

// @test-inputs: ../lib/reach-dialer.js ../lib/peer-transport.js ../lib/lan-listener.js ../lib/peer-row-fetch.js ../lib/peer-transport/

// The reach dialer is the LAST machine-row dial that did not go through the LAN pin. lib/peer-transport.js is the
// one pin rule (`peerFetch` for HTTP, `peerWsOptions`/`boundedPeerWsOptions` for WebSockets), and
// lib/reach-dialer.js `_dial` opened `wss://<lan-ip>:<port>/api/reach/attach` with the attach bearer
// and NO pin — every other machine-row dial was pinned. This suite pins the reach dialer to that rule.
//
// The LAN channel stays authenticated. The reach attach always carries a credential
// (`_attachHeaders`: the pool bearer / attach token), so a LAN `ws:` dial is exactly the plaintext dial
// the pin rule refuses, and a LAN `wss:` dial with no provable pin is refused before any byte is written.
//
// MEASUREMENT (a): the attach url list CAN carry a private-LAN `wss:` url in production — the pool
// uplink's dial list is lib/member-dial-candidates.js `memberDialCandidates`, whose FIRST candidate
// group is the coordinator row's `lanTls.urls` (published by lib/api/machine-pool.js `selfUrls()` /
// `_lanTlsFromListeners` as `https://<lan-ip>:<port>`), and lib/reach-dialer.js `attachUrlFor` folds
// `https` → `wss` keeping host and port. Every LAN candidate is therefore a `wss:` attach url.
//
// MEASUREMENT (b): TODAY that dial carries `{headers, perMessageDeflate:false, handshakeTimeout,
// ...wsDirectAgentOption(url)}` and no pin. `ws` defaults `rejectUnauthorized` to true, so a
// self-signed LAN leaf fails closed — the credential never reaches the peer (good), but the LAN url
// can never succeed and the loop keeps retrying it (bad). The first test below is that measurement,
// taken over a REAL handshake against the LAN leaf lib/lan-listener.js mints for this fixture.
//
// MEASUREMENT (c) — the pin combined with the direct agent: `peerWsOptions`' pin does NOT combine
// cleanly with `wsDirectAgentOption`. MEASURED on node v25 / ws 8.x, `node:http` prefers an explicit
// `agent`'s own connection over `options.createConnection` (a probe with `createConnection` +
// `agent: new https.Agent({})` ran the factory 0 times), and the pinned options set
// `rejectUnauthorized:false`, under which a self-signed leaf never has `checkServerIdentity` called —
// so an agent spread alongside the pin silently disables it AND accepts any leaf unverified. The
// reach dialer therefore adds the direct agent only to dials that carry no pin; a pinned
// dial is direct by construction (its factory is a raw `tls.connect`, which the env proxy never sees).
//
// Tier: unit. The REAL-handshake cases bind loopback only (the peer-transport `isLanHost` seam pattern
// makes 127.0.0.1 count as the private LAN address under test); the refusal cases never open a socket.
// The injected clock owns every timer, so nothing sleeps and no redial storm is possible.

const { test, before, after } = require('node:test');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const { createReachDialer, REACH_DIAL_HANDSHAKE_MS } = require('../lib/reach-dialer');
const lanListener = require('../lib/lan-listener');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const GRANT_ID = 'grant-aaaaaaa1';
const ATTACH_TOKEN = `ctmattach1_${'fixtureid0001'}.${'x'.repeat(12)}`;
const WRONG_PIN = '0'.repeat(64);
const RELAY_URL = 'https://relay.example.test:443';
const RELAY_ATTACH_URL = 'wss://relay.example.test:443/api/reach/attach';
const PIN_MISSING = 'machine_tls_pin_missing';
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const PLAINTEXT_REFUSED = 'machine_plaintext_refused';

// The TEST SEAM (lib/peer-transport.js:236-244's precedent): this fixture's listener answers on
// loopback, so the dialer is told that loopback IS the private LAN address under test.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

let dataDir = '';
const running = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-pin-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  for (const entry of running) {
    try { entry.wss.close(); } catch { /* expected: a fixture server already closed */ }
    try { await entry.handle.stop(); } catch { /* expected: a listener that was already stopped */ }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/**
 * A REAL self-signed-TLS listener + WebSocket router, from lib/lan-listener.js (the LAN HTTPS server
 * side). `state.upgrades` counts the upgrades that reached the WS router — the counter the authentication check turns on:
 * a refused dial must leave it at 0 and `state.lastHeaders` null.
 */
async function startFixture() {
  const state = { upgrades: 0, requests: 0, lastHeaders: null };
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (socket, req) => {
    state.upgrades += 1;
    state.lastHeaders = req.headers;
    socket.send('reach-fixture');
  });
  const entry = { wss, handle: null };
  running.push(entry);
  entry.handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => { state.requests += 1; res.writeHead(200); res.end('ok'); },
    upgradeHandler: (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)),
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const row = entry.handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  return { state, port: row.port, fingerprint: row.fingerprint, origin: `https://${LOOPBACK}:${row.port}`, wss };
}

/** The machine-row shape: the LAN dial origin plus the LAN TLS advertisement the pin lives in. */
function lanRow(origin, fingerprint) {
  return { instanceId: 'ctm-pin-1', url: origin, urls: [origin], lanTls: { fingerprint, urls: [origin] } };
}

/** A timer queue the test drives by hand — nothing sleeps, and no redial ever fires on its own. */
function makeTimers() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn) { seq += 1; timers.set(seq, fn); return seq; },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    /** Run the earliest armed timer once; false when nothing is armed. */
    fire() {
      const first = timers.keys().next();
      if (first.done) return false;
      const fn = timers.get(first.value);
      timers.delete(first.value);
      fn();
      return true;
    },
  };
}

/** The `ws` shape the dialer uses, recording what it was constructed with and emitting nothing. */
class SpyWebSocket {
  static instances = [];
  constructor(url, options) {
    this.url = url;
    this.options = options;
    SpyWebSocket.instances.push(this);
  }
  on() { return this; }
  ping() {}
  close() {}
  terminate() {}
}
SpyWebSocket.instances = [];

function grantRecord(overrides = {}) {
  return {
    grantId: GRANT_ID,
    attachToken: ATTACH_TOKEN,
    revokedAt: null,
    orphanedAt: null,
    expiresAt: null,
    urls: [RELAY_URL],
    ...overrides,
  };
}

function makeDialer({ record, WebSocketImpl, rowForUrl, isLanHost }) {
  const timers = makeTimers();
  const dialer = createReachDialer({
    grants: { get: (id) => (String(id) === record.grantId ? record : null), list: () => [record] },
    httpServer: null,
    WebSocketImpl,
    createWebSocketStream: () => ({ on() {}, pipe() {}, destroy() {} }),
    serveLink: () => ({ close() {} }),
    now: () => 1_000_000,
    setTimeout: (fn) => timers.setTimeout(fn),
    clearTimeout: (id) => timers.clearTimeout(id),
    random: () => 0.5,
    ...(typeof rowForUrl === 'function' ? { rowForUrl } : {}),
    ...(typeof isLanHost === 'function' ? { isLanHost } : {}),
  });
  return { dialer, timers };
}

const rowFor = (dialer) => dialer.status().find((entry) => entry.grantId === GRANT_ID) || null;

// The shared wait helper (tools/wait-for.js): polls under the file's hang guard and rejects naming the
// condition, so a hang fails loudly instead of racing a short local deadline.
async function waitFor(predicate, label = 'dialer state') {
  await sharedWaitFor(predicate, { label });
  return true;
}

const PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];

/** The measured shape of an active env proxy: the switch AND a proxy URL, NO_PROXY empty. */
function activeEgressEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://${LOOPBACK}:${proxyPort}`,
    HTTP_PROXY: `http://${LOOPBACK}:${proxyPort}`,
    NO_PROXY: '',
  };
}

/** Run `fn` with `values` overlaid on the 7 proxy env keys, restoring the exact bytes afterwards. */
async function withEgressEnv(values, fn) {
  const saved = new Map(PROXY_KEYS.map((key) => [key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null]));
  try {
    for (const key of PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Run `fn` with the env-proxy keys cleared, restoring the exact bytes afterwards. */
function withoutProxy(fn) {
  return withEgressEnv({}, fn);
}

// =============================================================================================
// MEASUREMENT (b) — today's option shape has no pin, so a self-signed LAN leaf cannot open.
// =============================================================================================

test('MEASUREMENT (b): today\'s reach-dialer options fail closed against the LAN leaf (no pin)', async () => {
  const fixture = await startFixture();
  const url = `wss://${LOOPBACK}:${fixture.port}/api/reach/attach`;
  // Exactly what lib/reach-dialer.js passed before the pin rule: headers + the two transport options, no pin.
  const options = { headers: { authorization: `Bearer ${ATTACH_TOKEN}` }, perMessageDeflate: false, handshakeTimeout: REACH_DIAL_HANDSHAKE_MS };
  const result = await new Promise((resolve) => {
    const ws = new WebSocket(url, options);
    ws.on('open', () => resolve({ opened: true, ws }));
    ws.on('error', (error) => resolve({ opened: false, error, ws }));
  });
  try { result.ws.terminate(); } catch { /* expected: the socket may already be gone */ }
  assert.equal(result.opened, false, 'ws defaults rejectUnauthorized:true, so a self-signed leaf fails closed');
  assert.match(String(result.error && (result.error.code || result.error.message)), /SELF_SIGNED|self.signed|DEPTH_ZERO/i,
    'the failure is the self-signed-leaf verification, never a silent success');
  assert.equal(fixture.state.upgrades, 0, 'and the attach headers never reached the peer\'s upgrade handler');
});

// =============================================================================================
// A LAN wss: attach url is dialled under its row pin, over a REAL TLS handshake.
// =============================================================================================

test('a LAN wss attach url dialled under its row pin opens the link (real handshake)', async () => {
  const fixture = await startFixture();
  const origin = fixture.origin;
  const record = grantRecord({ urls: [origin] });
  const seen = [];
  class RecordingWebSocket extends WebSocket {
    constructor(url, options) {
      super(url, options);
      seen.push({ url, options });
    }
  }
  const { dialer } = makeDialer({
    record,
    WebSocketImpl: RecordingWebSocket,
    rowForUrl: (url) => lanRow(origin, fixture.fingerprint),
    isLanHost: LAN_SEAM,
  });

  assert.equal(dialer.kick(GRANT_ID), true, 'the loop starts');
  assert.equal(seen.length, 1, 'one dial, to the LAN url');
  assert.equal(seen[0].url, `wss://${LOOPBACK}:${fixture.port}/api/reach/attach`, 'https:// is rewritten to wss://');
  assert.equal(typeof seen[0].options.createConnection, 'function', 'the pinned connection factory rides the dial');
  assert.equal(typeof seen[0].options.checkServerIdentity, 'function', 'alongside the pin comparator');

  const connected = await waitFor(() => { const row = rowFor(dialer); return !!row && row.state === 'connected'; });
  assert.equal(connected, true, 'the pinned handshake completed and the link is up');
  assert.equal(rowFor(dialer).lastError, null);
  assert.equal(fixture.state.upgrades, 1, 'the peer accepted exactly one upgrade');
  assert.equal(fixture.state.lastHeaders.authorization, `Bearer ${ATTACH_TOKEN}`, 'and the attach bearer arrived');
  dialer.stop();
});

test('a WRONG pin fails machine_tls_pin_mismatch and the peer never sees the attach headers', async () => {
  const fixture = await startFixture();
  const origin = fixture.origin;
  const record = grantRecord({ urls: [origin] });
  const { dialer, timers } = makeDialer({
    record,
    // The real `ws` implementation: the pinned connection factory is what fails the dial.
    rowForUrl: () => lanRow(origin, WRONG_PIN),
    isLanHost: LAN_SEAM,
  });

  assert.equal(dialer.kick(GRANT_ID), true);
  const failed = await waitFor(() => { const row = rowFor(dialer); return !!row && row.state === 'backoff'; });
  assert.equal(failed, true, 'the dial left connecting for backoff');
  assert.match(String(rowFor(dialer).lastError), new RegExp(PIN_MISMATCH), 'the verdict names the pin mismatch');
  assert.equal(fixture.state.upgrades, 0, 'the peer\'s upgrade handler never ran — no byte of the attach reached it');
  assert.equal(fixture.state.lastHeaders, null, 'so it never saw the attach headers');
  assert.equal(timers.pending() >= 1, true, 'and the loop armed its redial');

  // Advancing is a dial verdict: after the backoff the loop walks to the NEXT roster url.
  dialer.stop();
});

// =============================================================================================
// A LAN url with no pin is refused `machine_tls_pin_missing` and the loop moves on.
// =============================================================================================

test('no row / no pin refuses the LAN wss url with machine_tls_pin_missing and dials the next url', async () => {
  SpyWebSocket.instances = [];
  const lanOrigin = `https://${LOOPBACK}:4443`;
  const record = grantRecord({ urls: [lanOrigin, RELAY_URL] });
  const { dialer, timers } = makeDialer({ record, WebSocketImpl: SpyWebSocket, rowForUrl: () => null, isLanHost: LAN_SEAM });

  assert.equal(dialer.kick(GRANT_ID), true);
  assert.equal(SpyWebSocket.instances.length, 0, 'the unpinned LAN url opens NO socket at all');
  const refused = rowFor(dialer);
  assert.equal(refused.state, 'backoff', 'a refusal is a dial verdict, not a stuck loop');
  assert.equal(refused.lastError, `dial_failed:${PIN_MISSING}`, 'and it is named exactly');

  assert.equal(timers.fire(), true, 'the backoff elapses → the next roster url');
  assert.equal(SpyWebSocket.instances.length, 1, 'exactly one new dial');
  assert.equal(SpyWebSocket.instances[0].url, RELAY_ATTACH_URL, 'the non-LAN url is dialled');
  dialer.stop();
});

test('a row that does not publish the dialled origin pins nothing → machine_tls_pin_missing', async () => {
  SpyWebSocket.instances = [];
  const lanOrigin = `https://${LOOPBACK}:4443`;
  const record = grantRecord({ urls: [lanOrigin, RELAY_URL] });
  const { dialer } = makeDialer({
    record,
    WebSocketImpl: SpyWebSocket,
    // A row for another address on the same machine: the pin is evidence about ONE address only.
    rowForUrl: () => lanRow(`https://${LOOPBACK}:9999`, 'ab'.repeat(32)),
    isLanHost: LAN_SEAM,
  });
  dialer.kick(GRANT_ID);
  assert.equal(SpyWebSocket.instances.length, 0);
  assert.equal(rowFor(dialer).lastError, `dial_failed:${PIN_MISSING}`);
  dialer.stop();
});

// =============================================================================================
// A LAN plaintext ws: attach url carries a credential, so it is refused outright.
// =============================================================================================

test('a LAN ws: attach url carrying attach headers is refused machine_plaintext_refused', async () => {
  SpyWebSocket.instances = [];
  const record = grantRecord({ urls: [`http://${LOOPBACK}:4443`, RELAY_URL] });
  const { dialer, timers } = makeDialer({
    record,
    WebSocketImpl: SpyWebSocket,
    rowForUrl: () => lanRow(`https://${LOOPBACK}:4443`, 'ab'.repeat(32)),
    isLanHost: LAN_SEAM,
  });

  assert.equal(dialer.kick(GRANT_ID), true);
  assert.equal(SpyWebSocket.instances.length, 0, 'the plaintext LAN dial opens NO socket — the bearer never leaves');
  assert.equal(rowFor(dialer).lastError, `dial_failed:${PLAINTEXT_REFUSED}`);

  assert.equal(timers.fire(), true);
  assert.equal(SpyWebSocket.instances[0].url, RELAY_ATTACH_URL, 'and the loop walks to the next url');
  dialer.stop();
});

// =============================================================================================
// A non-LAN url is untouched: byte-for-byte the options of today (including the direct agent).
// =============================================================================================

test('a non-LAN url gets exactly today\'s options (no pin, no row lookup)', async () => {
  SpyWebSocket.instances = [];
  const record = grantRecord({ urls: [RELAY_URL] });
  const looked = [];
  const { dialer } = makeDialer({
    record,
    WebSocketImpl: SpyWebSocket,
    // The registry must never be consulted for a non-LAN url — a throwing reader proves it is not.
    rowForUrl: (url) => { looked.push(url); throw new Error('the row reader must not run for a non-LAN url'); },
    isLanHost: LAN_SEAM,
  });

  await withoutProxy(async () => {
    dialer.kick(GRANT_ID);
    assert.equal(SpyWebSocket.instances.length, 1);
    const dial = SpyWebSocket.instances[0];
    assert.equal(dial.url, RELAY_ATTACH_URL);
    assert.deepEqual(dial.options, {
      headers: { authorization: `Bearer ${ATTACH_TOKEN}` },
      perMessageDeflate: false,
      handshakeTimeout: REACH_DIAL_HANDSHAKE_MS,
    }, 'exactly the unpinned option shape — no pin, no extra key');
  });
  assert.deepEqual(looked, [], 'a non-LAN url never consults the registry');
  dialer.stop();
});

test('a PINNED LAN dial keeps the pin and omits the direct agent (the agent would bypass it)', async () => {
  SpyWebSocket.instances = [];
  const lanOrigin = `https://${LOOPBACK}:4443`;
  const record = grantRecord({ urls: [lanOrigin] });
  const { dialer } = makeDialer({
    record,
    WebSocketImpl: SpyWebSocket,
    rowForUrl: () => lanRow(lanOrigin, 'ab'.repeat(32)),
    isLanHost: LAN_SEAM,
  });

  await withEgressEnv(activeEgressEnv(9993), async () => {
    dialer.kick(GRANT_ID);
    const dial = SpyWebSocket.instances[0];
    assert.equal(typeof dial.options.createConnection, 'function', 'the pin factory is present');
    // MEASURED (node v25, ws 8.x): node:http prefers an explicit `agent`'s connection over
    // `options.createConnection`, so an agent here would disable the pin — and with
    // `rejectUnauthorized:false` (the pinned options) the dial would accept ANY leaf unverified.
    assert.equal(Object.prototype.hasOwnProperty.call(dial.options, 'agent'), false,
      'no agent rides a pinned dial: it would silently disable the pin');
    assert.equal(dial.options.rejectUnauthorized, false, 'the pin, not the trust store, is the subject');
  });
  dialer.stop();
});

test('a NON-pinned dial still gets the direct agent while the proxy is active', async () => {
  SpyWebSocket.instances = [];
  const record = grantRecord({ urls: [RELAY_URL] });
  const { dialer } = makeDialer({ record, WebSocketImpl: SpyWebSocket, isLanHost: LAN_SEAM });

  await withEgressEnv(activeEgressEnv(9993), async () => {
    dialer.kick(GRANT_ID);
    const dial = SpyWebSocket.instances[0];
    assert.equal(Object.prototype.hasOwnProperty.call(dial.options, 'createConnection'), false, 'no pin on a non-LAN dial');
    assert.ok(dial.options.agent instanceof http.Agent, 'the direct agent is unchanged');
    assert.deepEqual(dial.options.agent.options.proxyEnv, {}, 'the agent is pinned direct (proxyEnv:{})');
  });
  dialer.stop();
});

// =============================================================================================
// A dial refused BEFORE any socket exists — the WebSocket CONSTRUCTOR throws — must walk the roster
// exactly like every other refusal.
//
// The anchor's row had gained its advertised LAN url (`https://<lan>:30010`; the dial-candidate order puts a row url
// FIRST and the loopback LAST), so the grant carried [LAN, loopback] and the dialer tried the LAN address first. In the
// hermetic test world that dial is refused by the net-guard, which THROWS
// `CTM_EXTERNAL_NETWORK_DISABLED` out of `https.request` inside `new WebSocketImpl(...)` — the
// catch that had no `loop.urlIndex += 1`, so the loop re-dialled the SAME refused address for ever
// (net-guard stack: lib/reach-dialer.js:508 <- :364) while the loopback url that carries the attach
// sat un-tried. The two neighbouring refusals (`_dialOptionsFor` above, `ws.on('close')` below) both
// walk; this is the one that did not.
// =============================================================================================

/** The `ws` shape whose CONSTRUCTOR throws for the urls this seam names — the refused-dial case. */
class ThrowingWebSocket extends SpyWebSocket {
  static throwFor = new Set();
  constructor(url, options) {
    if (ThrowingWebSocket.throwFor.has(url)) {
      const error = new Error('refused before any socket existed');
      error.code = 'CTM_EXTERNAL_NETWORK_DISABLED';
      throw error;
    }
    super(url, options);
  }
}

test('reach-dialer: a WebSocket constructor that throws for one roster url is walked past, not retried for ever', async () => {
  SpyWebSocket.instances = [];
  ThrowingWebSocket.throwFor = new Set([RELAY_ATTACH_URL]);
  const loopbackUrl = `http://${LOOPBACK}:30000`;
  const record = grantRecord({ urls: [RELAY_URL, loopbackUrl] });
  const { dialer, timers } = makeDialer({ record, WebSocketImpl: ThrowingWebSocket });

  assert.equal(dialer.kick(GRANT_ID), true);
  const refused = rowFor(dialer);
  assert.equal(refused.state, 'backoff', 'a constructor throw is a dial verdict, not a stuck loop');
  assert.equal(refused.lastError, 'dial_failed:CTM_EXTERNAL_NETWORK_DISABLED', 'named exactly as the guard codes it');
  assert.equal(refused.url, RELAY_ATTACH_URL, 'the FIRST roster url was the one tried');
  assert.equal(SpyWebSocket.instances.length, 0, 'no socket existed for the refused url');

  assert.equal(timers.fire(), true, 'the backoff elapses -> the NEXT roster url');
  assert.equal(SpyWebSocket.instances.length, 1, 'the walk reached the url that CAN carry the attach');
  assert.equal(SpyWebSocket.instances[0].url, `ws://${LOOPBACK}:30000/api/reach/attach`, 'and it is the loopback url');
  dialer.stop();
});
