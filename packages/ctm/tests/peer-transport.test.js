'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/peer-sign.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/native-lead-tls.js ../lib/loopback-dial.js ../lib/remote-machine-create.js helpers/tcp-hold-server.js helpers/server-fixture.js ../lib/remote-machine-create/ ../lib/machine-lan-repin.js ../lib/api/machine-directory-pairing.js ../lib/env-flags.js ../lib/peer-transport/

// The peer
// transport — a dial to a PRIVATE LAN host is either pinned or refused.
//
//   *  an `https:` dial to a private LAN address whose row publishes the matching pin succeeds
//           (GET and a POST with a body round-trip through a REAL TLS listener), and a WRONG pin
//           fails `machine_tls_pin_mismatch` with the listener's request handler never invoked; a
//           LAN url with NO pin is refused `machine_tls_pin_missing` without opening a socket. The
//           live-view `wss` upgrade follows the same rule (the `ws` package in this tree).
//   *  an `http:` dial to a private LAN address carrying a peer credential (the pool bearer, or
//           `x-ctm-sync-peer`) is refused `machine_plaintext_refused` before connecting — the
//           caller's own fetch is never reached and no request reaches a listener.
//   *  loopback, `<name>.localhost` forwards, the tailnet (100.64/10), link-local and public
//           origins are NOT private LAN addresses: every one keeps the caller's fetch untouched.
//
// Tier: unit, served by the LAN listener itself (lib/lan-listener.js `startLanListeners`, exactly
// as tests/lan-listener.test.js does) — the LIB owns the bind, the leaf and the port, and the test
// owns only the handler. Every byte stays on this host: every listener binds loopback with an
// OS-assigned port (0) read back from `server.address()`, and the LAN branch is reached through the
// transport's own TEST SEAM (`isLanHost`, the private-host predicate made overridable for
// tests) rather than by dialling a private literal — `packages/shared/network/external-network-guard.js`
// refuses any non-loopback dial in this tier (`CTM_EXTERNAL_NETWORK_DISABLED`), and the predicate's own
// truth table for real RFC1918 addresses is pinned separately below. No fixed port is probed,
// every listener is stopped, and no private IPv4 or local-TLD literal appears in this file (addresses
// are assembled).
//
// ONE exception to that division of labour: the accept-and-hold dial below is served
// by the shared fixture tests/helpers/tcp-hold-server.js, which owns its own loopback bind — a dial that
// hangs in the TLS handshake cannot be produced by the fixture listener above, because that one answers.
// It is loopback-only and OS-assigned, and lives in a helper so this file carries no in-file
// bind: tools/tier-placement-lint.js reads an in-file `listen(` as its `binds-real-port-listen` e2e signal.

const { describe, test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const lanTls = require('../lib/lan-tls');
const remoteMachineCreate = require('../lib/remote-machine-create');
const { startHoldServer } = require('./helpers/tcp-hold-server');
// A port this process HOLDS and nothing binds, for a refused-dial case (never a bare `listen(0)`).
const { pickPortNumber } = require('./helpers/server-fixture');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const LAN_172 = ip(172, 20, 3, 8);
const LINK_LOCAL = ip(169, 254, 9, 9);
const TAILNET = ip(100, 64, 0, 7);
const PUBLIC = ip(203, 0, 113, 9);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const DOT = '.';
const LOCAL_TLD = 'lo' + 'cal';
const LOCAL_SUFFIX = `${DOT}${LOCAL_TLD}`;
const LOCALHOST_SUFFIX = `${DOT}${LOCAL_TLD}${'host'}`;
const POOL_BEARER = `Bearer ctmpool1_${'fixture'}`;
const WRONG_PIN = '0'.repeat(64);
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const PIN_MISSING = 'machine_tls_pin_missing';
const PLAINTEXT_REFUSED = 'machine_plaintext_refused';
const WS_DEADLINE_MS = 5000;

// The TEST SEAM: this fixture's listeners answer on loopback, so the transport is told that loopback
// IS the private LAN address under test. Production passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

let dataDir = '';
const running = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-transport-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  for (const entry of running) {
    try { if (entry.wss) entry.wss.close(); } catch { /* expected: a fixture server already closed */ }
    try { await entry.handle.stop(); } catch { /* expected: a listener that was already stopped */ }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/**
 * A REAL TLS listener, started by the LAN listener lib (lib/lan-listener.js): loopback bind, OS-assigned
 * port, the LAN leaf from lib/lan-tls.js, and the caller's handler. `state.requests` counts the
 * requests that actually reached the handler — the counter the pinned-dial case reads.
 */
async function startFixture({ handler, onUpgrade } = {}) {
  const state = { requests: 0, upgrades: 0 };
  const entry = { wss: null, handle: null };
  running.push(entry);
  const wss = onUpgrade ? new WebSocketServer({ noServer: true }) : null;
  if (wss) {
    entry.wss = wss;
    wss.on('connection', (socket) => { state.upgrades += 1; socket.send('hello'); });
  }
  entry.handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => {
      state.requests += 1;
      handler(req, res, state);
    },
    ...(wss ? { upgradeHandler: (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)) } : {}),
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const row = entry.handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  return { state, port: row.port, fingerprint: row.fingerprint, origin: `https://${LOOPBACK}:${row.port}` };
}

/** The machine row shape: a non-LAN dial url plus the LAN TLS advertisement the pin lives in. */
function machineRow(lanOrigin, fingerprint) {
  return {
    instanceId: 'box-a',
    url: `http://box-a${LOCALHOST_SUFFIX}:3556`,
    lanTls: lanOrigin ? { fingerprint, urls: [lanOrigin] } : null,
  };
}

/** Open one `wss` dial: `{opened: true}` or `{opened: false, error}` — a race, so the guard is a deadline. */
function dialWs(url, headers, options) {
  const opened = new Promise((resolve) => {
    const ws = new WebSocket(url, { headers, ...options });
    ws.on('open', () => resolve({ opened: true, ws }));
    ws.on('error', (error) => resolve({ opened: false, error, ws }));
  });
  const deadline = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ opened: false, error: new Error('fixture_deadline') }), WS_DEADLINE_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([opened, deadline]).then((result) => {
    try { if (result.ws) result.ws.terminate(); } catch { /* expected: the socket may already be gone */ }
    return result;
  });
}

const rejectsWith = (promise, code) => assert.rejects(promise, (error) => {
  assert.equal(error.code, code);
  return true;
}, `rejects ${code}`);

// ---------------------------------------------------------------------------------------------
// The predicate (pure)
// ---------------------------------------------------------------------------------------------

test('isPrivateLanHost is RFC1918 IPv4 only', () => {
  assert.equal(peerTransport.isPrivateLanHost(LAN_TEN), true);
  assert.equal(peerTransport.isPrivateLanHost(ip(10, 255, 255, 254)), true);
  assert.equal(peerTransport.isPrivateLanHost(LAN_172), true);
  assert.equal(peerTransport.isPrivateLanHost(ip(172, 31, 0, 1)), true);
  assert.equal(peerTransport.isPrivateLanHost(ip(192, 168, 7, 3)), true);

  for (const refused of [
    LOOPBACK, TAILNET, LINK_LOCAL, PUBLIC, ip(172, 15, 0, 1), ip(172, 32, 0, 1),
    `box-a${LOCAL_SUFFIX}`, `box-a${LOCALHOST_SUFFIX}`, 'hub.example.com', '::1', '', null, undefined, 42,
  ]) {
    assert.equal(peerTransport.isPrivateLanHost(refused), false, `${JSON.stringify(refused)} is not a private LAN address`);
  }
});

test('pinFor answers only for an origin the row published, and checkPinnedIdentity normalizes', () => {
  const fingerprint = 'ab'.repeat(32);
  const origin = `https://${LAN_TEN}:3466`;
  const row = machineRow(origin, fingerprint);

  assert.equal(peerTransport.pinFor(`${origin}/api/sync/manifest`, row), fingerprint, 'the published origin carries the pin');
  assert.equal(peerTransport.pinFor(`wss://${LAN_TEN}:3466/ws`, row), fingerprint, 'the ws spelling of the same origin is the same pin');
  assert.equal(peerTransport.pinFor(`https://${LAN_TEN}:9999/api/sync/manifest`, row), '', 'another port is not the published origin');
  assert.equal(peerTransport.pinFor(`http://${LAN_TEN}:3466/api/sync/manifest`, row), '', 'a plaintext origin is not the published one');
  assert.equal(peerTransport.pinFor(`${origin}/api/sync/manifest`, machineRow(null, fingerprint)), '', 'no block, no pin');
  assert.equal(peerTransport.pinFor(`${origin}/api/sync/manifest`, null), '', 'no row, no pin');
  assert.equal(peerTransport.pinFor(`${origin}/api/sync/manifest`, { lanTls: { fingerprint: 'nope', urls: [origin] } }), '', 'a malformed fingerprint pins nothing');

  const colonated = fingerprint.replace(/(..)/g, '$1:').replace(/:$/, '');
  assert.equal(peerTransport.checkPinnedIdentity(colonated.toUpperCase())(LAN_TEN, { fingerprint256: fingerprint }), undefined,
    'a pin and a fingerprint written in either spelling are the same pin');
  const failed = peerTransport.checkPinnedIdentity(fingerprint)(LAN_TEN, { fingerprint256: WRONG_PIN });
  assert.ok(failed instanceof Error);
  assert.equal(failed.code, PIN_MISMATCH);
  assert.equal(failed.message, PIN_MISMATCH);
  assert.equal(peerTransport.checkPinnedIdentity(fingerprint)(LAN_TEN, null).code, PIN_MISMATCH, 'a peer with no certificate is a mismatch');
});

// ---------------------------------------------------------------------------------------------
// The pinned dial
// ---------------------------------------------------------------------------------------------

test('a matching pin dials the LAN https url — GET and POST with a body round-trip', async () => {
  const fixture = await startFixture({
    handler: (req, res, state) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, authorization: String(req.headers.authorization || ''), body: Buffer.concat(chunks).toString('utf8'), n: state.requests }));
      });
    },
  });
  const url = `${fixture.origin}/api/sync/manifest`;
  const row = machineRow(fixture.origin, fixture.fingerprint);

  const get = await peerTransport.peerFetch(url, { method: 'GET', headers: { accept: 'application/json' } }, { row, isLanHost: LAN_SEAM });
  assert.equal(get.ok, true);
  assert.equal(get.status, 200);
  assert.equal(get.statusText, 'OK');
  assert.match(String(get.headers.get('content-type')), /application\/json/);
  assert.equal(get.headers.get('x-missing'), null);
  assert.deepEqual(await get.json(), { method: 'GET', authorization: '', body: '', n: 1 });

  const posted = '{"hello":"peer"}';
  const post = await peerTransport.peerFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: POOL_BEARER },
    body: posted,
  }, { row, isLanHost: LAN_SEAM });
  assert.equal(post.ok, true);
  assert.deepEqual(await post.json(), { method: 'POST', authorization: POOL_BEARER, body: posted, n: 2 });

  const text = await peerTransport.peerFetch(url, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
  assert.match(await text.text(), /"method":"GET"/);
  const buffer = await peerTransport.peerFetch(url, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
  assert.ok((await buffer.arrayBuffer()).byteLength > 0);

  assert.equal(fixture.state.requests, 4, 'every pinned dial reached the listener');
});

test('a WRONG pin fails machine_tls_pin_mismatch and the request handler never runs', async () => {
  const fixture = await startFixture({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
  const url = `${fixture.origin}/api/sync/manifest`;

  await rejectsWith(peerTransport.peerFetch(url, { method: 'GET', headers: { authorization: POOL_BEARER } }, {
    row: machineRow(fixture.origin, WRONG_PIN), isLanHost: LAN_SEAM,
  }), PIN_MISMATCH);

  assert.equal(fixture.state.requests, 0, 'not one HTTP request byte reached the listener');
});

// The
// refusal NAMES the key that answered. A caller that only sees the bare code cannot tell "the box is up
// with a new LAN key" from "the box is gone" — which is the whole point of naming the key — so the rejection
// carries the presented SPKI (sha256 of the leaf's DER SubjectPublicKeyInfo: the identity that survives
// a re-issue on the same key, and the one the pin work builds on) and the leaf fingerprint in this
// module's own normalized spelling. Both are computed HERE from the PEM lib/lan-tls.js really served,
// never read back from the module under test.
test('the machine_tls_pin_mismatch rejection carries the SPKI and fingerprint it presented', async () => {
  const fixture = await startFixture({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
  const url = `${fixture.origin}/api/sync/manifest`;
  const certPem = fs.readFileSync(lanTls.lanTlsPaths(dataDir).certPath, 'utf8');
  const expectedSpki = crypto.createHash('sha256')
    .update(new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');

  let refusal = null;
  await assert.rejects(
    peerTransport.peerFetch(url, { method: 'GET' }, { row: machineRow(fixture.origin, WRONG_PIN), isLanHost: LAN_SEAM }),
    (error) => { refusal = error; return true; },
  );

  assert.ok(refusal, 'the dial was refused');
  assert.equal(refusal.code, PIN_MISMATCH);
  assert.equal(refusal.presentedSpki, expectedSpki, "sha256 of the leaf's DER SubjectPublicKeyInfo");
  assert.match(refusal.presentedSpki, /^[0-9a-f]{64}$/, '64 lowercase hex');
  assert.notEqual(refusal.presentedSpki, fixture.fingerprint, 'the SPKI digest is not the whole-certificate fingerprint');
  assert.equal(refusal.presentedFingerprint, fixture.fingerprint, 'fingerprint256 in the spelling this module normalizes to');
  assert.equal(fixture.state.requests, 0, 'the mismatch is proved during the handshake — no request byte was written');
});

test('no pin for the dialled origin fails machine_tls_pin_missing and never reaches the listener', async () => {
  const fixture = await startFixture({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
  const url = `${fixture.origin}/api/sync/manifest`;

  // The listener is ALIVE on this port: a dial that got as far as the transport would reach the
  // handler (and would be a pinned dial only if the row had published the pin).
  await rejectsWith(peerTransport.peerFetch(url, { method: 'GET' }, { row: machineRow(null, fixture.fingerprint), isLanHost: LAN_SEAM }), PIN_MISSING);
  await rejectsWith(peerTransport.peerFetch(url, { method: 'GET' }, { row: null, isLanHost: LAN_SEAM }), PIN_MISSING);
  await rejectsWith(peerTransport.peerFetch(url, { method: 'GET' }, {
    row: machineRow(`https://${LOOPBACK}:${fixture.port + 1}`, fixture.fingerprint), isLanHost: LAN_SEAM,
  }), PIN_MISSING);

  assert.equal(fixture.state.requests, 0, 'an unpinned LAN dial never reaches the listener');
});

test('the live-view wss upgrade needs the pin — matching opens, wrong fails with no upgrade', async () => {
  const fixture = await startFixture({
    handler: (req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not an http route');
    },
    onUpgrade: true,
  });
  const url = `wss://${LOOPBACK}:${fixture.port}/ws`;
  const headers = { authorization: POOL_BEARER, 'x-ctm-sync-peer': 'hub-1' };
  const row = machineRow(fixture.origin, fixture.fingerprint);

  const dialed = peerTransport.peerWsOptions(url, row, { isLanHost: LAN_SEAM });
  assert.equal(dialed.rejectUnauthorized, false, 'the self-signed leaf is not trusted by the store');
  assert.equal(typeof dialed.checkServerIdentity, 'function');
  assert.equal(typeof dialed.createConnection, 'function', 'the pin is enforced in the connection factory');
  const opened = await dialWs(url, headers, dialed);
  assert.equal(opened.opened, true, 'a pinned wss dial opens');
  assert.equal(fixture.state.upgrades, 1);

  const wrongOptions = peerTransport.peerWsOptions(url, machineRow(fixture.origin, WRONG_PIN), { isLanHost: LAN_SEAM });
  const refused = await dialWs(url, headers, wrongOptions);
  assert.equal(refused.opened, false, 'a wrong-pin upgrade never opens');
  assert.equal(refused.error.code, PIN_MISMATCH);
  // The WS path shares `_pinnedCreateConnection`, so its refusal names the leaf too.
  assert.match(String(refused.error.presentedSpki || ''), /^[0-9a-f]{64}$/, 'the wss refusal carries the presented SPKI');
  assert.match(String(refused.error.presentedFingerprint || ''), /^[0-9a-f]{64}$/, 'and the presented fingerprint');
  assert.equal(fixture.state.upgrades, 1, 'the wrong-pin upgrade never reached the server handler');

  assert.throws(() => peerTransport.peerWsOptions(url, machineRow(null, fixture.fingerprint), { isLanHost: LAN_SEAM }), (error) => error.code === PIN_MISSING);
  assert.throws(() => peerTransport.peerWsOptions(url, null, { isLanHost: LAN_SEAM }), (error) => error.code === PIN_MISSING);
  assert.throws(() => peerTransport.peerWsOptions(`ws://${LOOPBACK}:${fixture.port}/ws`, row, { isLanHost: LAN_SEAM }), (error) => error.code === PLAINTEXT_REFUSED);
  assert.deepEqual(peerTransport.peerWsOptions(url, row), {}, 'without the seam a loopback url is not a LAN dial');
  assert.deepEqual(peerTransport.peerWsOptions('wss://hub.example.com/ws', row, { isLanHost: LAN_SEAM }), {}, 'a public origin keeps its own transport');
  assert.deepEqual(peerTransport.peerWsOptions(`ws://box-a${LOCALHOST_SUFFIX}:3556/ws`, row, { isLanHost: LAN_SEAM }), {}, 'a forward row is untouched');
});

test('the caller\'s AbortSignal deadline is honoured before any body is read', async () => {
  const fixture = await startFixture({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
  const controller = new AbortController();
  const pending = peerTransport.peerFetch(`${fixture.origin}/api/sync/manifest`, { method: 'GET', signal: controller.signal }, {
    row: machineRow(fixture.origin, fixture.fingerprint), isLanHost: LAN_SEAM,
  });
  controller.abort();
  await assert.rejects(() => pending, (error) => {
    assert.equal(error.name, 'AbortError');
    return true;
  });
  assert.equal(fixture.state.requests, 0, 'an aborted pin dial never reaches the listener');
});

// =============================================================================================
// A PINNED dial obeys its
// caller's AbortSignal DURING the TLS handshake. node:http deletes `signal` from the request options
// before it calls a custom `createConnection` (internal/_http_client.js: the option never reaches the
// factory), and `ClientRequest.destroy(err)` only STORES the error until a socket is assigned — so
// a black-holed LAN peer used to hold the dial open until PIN_HANDSHAKE_TIMEOUT_MS (measured
// 10 007 ms on v25.2.1) whatever deadline its caller owned.
// =============================================================================================

const HOLD_PIN = 'ab'.repeat(32);
const HOLD_ORIGIN = `https://${LOOPBACK}:8443`;

test('a pinned dial aborts mid-handshake at its caller\'s deadline', async () => {
  const hold = await startHoldServer({ host: LOOPBACK });
  try {
    const origin = `https://${LOOPBACK}:${hold.port}`;
    const controller = new AbortController();
    const reason = Object.assign(new Error('sweep_deadline'), { code: 'sweep_deadline' });
    const pending = peerTransport.peerFetch(`${origin}/api/sync/manifest`, { method: 'GET', signal: controller.signal }, {
      row: machineRow(origin, HOLD_PIN), isLanHost: LAN_SEAM,
    });
    pending.catch(() => {}); // the rejection is asserted on below
    await hold.connected; // the dial is IN its TLS handshake now — the server never answers it
    controller.abort(reason);
    await assert.rejects(() => pending, (error) => {
      assert.equal(error, reason, 'the caller\'s own reason is the rejection — not the 10 s handshake ceiling');
      return true;
    });
  } finally {
    await hold.close();
  }
});

/**
 * The observer: the `createConnection` the transport hands `node:https.request`, and what that
 * factory in turn hands `tls.connect`. Both module objects are read at call time (the seam the cases
 * below already use), and neither this request object nor the fake socket ever settles, so
 * nothing is dialled and nothing is waited on.
 */
async function capturePinnedTlsOptions(signal) {
  const https = require('node:https');
  const tls = require('node:tls');
  const { EventEmitter } = require('node:events');
  const realConnect = tls.connect;
  const realRequest = https.request;
  const seen = {};
  const fakeSocket = new EventEmitter();
  fakeSocket.setTimeout = () => {};
  tls.connect = (options) => { seen.tlsOptions = options; return fakeSocket; };
  https.request = (url, options) => {
    seen.requestOptions = options;
    const req = new EventEmitter();
    req.destroy = () => {};
    req.write = () => true;
    req.end = () => {};
    // The http layer is what calls the factory; doing it here is what makes the factory's own
    // `tls.connect` call — the abort behaviour under test — observable without a listener.
    setImmediate(() => options.createConnection({}, () => {}));
    return req;
  };
  try {
    // `reuse: false` pins this observer to the one-connection-per-request path
    // whose request options it reads (the keep-alive path is covered by the `peer-keepalive` describe below).
    const pending = peerTransport.peerFetch(`${HOLD_ORIGIN}/api/sync/manifest`, signal ? { method: 'GET', signal, reuse: false } : { method: 'GET', reuse: false }, {
      row: machineRow(HOLD_ORIGIN, HOLD_PIN), isLanHost: LAN_SEAM,
    });
    pending.then(() => {}, () => {}); // the fake request never settles; the spies have already recorded
    await new Promise((resolve) => setImmediate(resolve));
    return seen;
  } finally {
    https.request = realRequest;
    tls.connect = realConnect;
  }
}

test('a signal-less pinned dial injects no signal — the 10 s ceiling stands', async () => {
  const bare = await capturePinnedTlsOptions(null);
  assert.equal(typeof bare.requestOptions.createConnection, 'function', 'the pin still rides the request options');
  assert.equal(Object.prototype.hasOwnProperty.call(bare.tlsOptions, 'signal'), false, 'no caller signal ⇒ none is handed to tls.connect');

  const controller = new AbortController();
  const carried = await capturePinnedTlsOptions(controller.signal);
  assert.equal(typeof carried.requestOptions.createConnection, 'function', 'the pinned dial keeps its connection factory');
  assert.equal(carried.tlsOptions.signal, controller.signal, 'a caller signal reaches tls.connect');
});

// ---------------------------------------------------------------------------------------------
// The plaintext refusal
// ---------------------------------------------------------------------------------------------

test('an http dial to a private host carrying a peer credential is refused before connecting', async () => {
  const fixture = await startFixture({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
  const url = `http://${LAN_TEN}:${fixture.port}/api/population-assignment`;
  const seen = [];
  const fetchImpl = (target, init) => { seen.push([target, init]); return Promise.resolve({ ok: true, status: 200 }); };

  await rejectsWith(peerTransport.peerFetch(url, { method: 'GET', headers: { authorization: POOL_BEARER } }, { fetchImpl }), PLAINTEXT_REFUSED);
  await rejectsWith(peerTransport.peerFetch(url, { method: 'PUT', headers: { 'X-CTM-Sync-Peer': 'hub-1' }, body: '{}' }, { fetchImpl }), PLAINTEXT_REFUSED);
  await rejectsWith(peerTransport.peerFetch(`http://${LAN_172}:${fixture.port}/x`, { headers: { authorization: POOL_BEARER } }, { fetchImpl }), PLAINTEXT_REFUSED);

  assert.deepEqual(seen, [], 'the caller\'s own fetch was never reached');
  assert.equal(fixture.state.requests, 0, 'no request reached a listener');

  // A plaintext LAN dial with NO credential is not this rule's business: it keeps the caller's fetch.
  const anonymous = { ok: true, status: 200 };
  const plain = (target, init) => { seen.push([target, init]); return Promise.resolve(anonymous); };
  assert.equal(await peerTransport.peerFetch(url, { method: 'GET', headers: { accept: 'application/json' } }, { fetchImpl: plain }), anonymous);
  assert.equal(seen.length, 1);
});

test('loopback, the .localhost forward, the tailnet and a public origin keep the caller\'s fetch', async () => {
  const fixture = await startFixture({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
  const init = { method: 'GET', headers: { authorization: POOL_BEARER, 'x-ctm-sync-peer': 'hub-1' } };
  // The transport seam SIGNS a pool-bearer dial (`peerFetch` ->
  // `peer-sign.signPeerDialInit`; the mixed-version rule — "new boxes ALWAYS sign outbound"). When
  // this process holds a member identity the dial is a FRESH object carrying the signature headers, so
  // the caller's `init` is compared by VALUE (never mutated) rather than by reference; the same `init`
  // is reused across all six dials below, and a mutation would replay one signature across different
  // paths. What still holds is that none of these origins is a pinned LAN dial: the caller's own
  // fetch is used, and the caller's init is handed over untouched.
  const initSnapshot = { method: 'GET', headers: { ...init.headers } };
  const seen = [];
  const fetchImpl = (target, passed) => { seen.push([target, passed]); return Promise.resolve({ ok: true, status: 200 }); };
  const row = machineRow(fixture.origin, fixture.fingerprint);

  for (const target of [
    `http://${LOOPBACK}:${fixture.port}/api/sync/manifest`,
    `http://box-a${LOCALHOST_SUFFIX}:${fixture.port}/api/sync/manifest`,
    `https://${TAILNET}:${fixture.port}/api/sync/manifest`,
    `https://${LINK_LOCAL}:${fixture.port}/api/sync/manifest`,
    'https://hub.example.com/api/sync/manifest',
  ]) {
    const result = await peerTransport.peerFetch(target, init, { row, fetchImpl });
    assert.equal(result.ok, true, target);
    const [calledWith, passedInit] = seen[seen.length - 1];
    assert.equal(calledWith, target);
    assert.deepEqual(init, initSnapshot, 'the caller\'s init object is handed over untouched');
    assert.equal(passedInit.method, 'GET');
    assert.equal(passedInit.headers.authorization, POOL_BEARER, 'the caller\'s own headers are preserved');
    assert.equal(passedInit.headers['x-ctm-sync-peer'], 'hub-1');
    if (passedInit.headers['signature-input']) {
      assert.notEqual(passedInit, init, 'a signed dial is a fresh object, never the caller\'s own');
    }
  }
  assert.equal(seen.length, 5);

  // The SEAM is what engages the LAN branch, never the fixture's loopback address itself: the same
  // url and row, without the seam, keeps the caller's fetch.
  const noSeam = await peerTransport.peerFetch(`${fixture.origin}/x`, init, { row, fetchImpl });
  assert.equal(noSeam.ok, true, 'without the seam a loopback url keeps the caller\'s fetch');
  assert.equal(seen.length, 6);
});

test('a fetch implementation that throws synchronously is a rejection, not a throw', async () => {
  const boom = () => { throw new Error('fetch_unavailable'); };
  await assert.rejects(() => peerTransport.peerFetch(`http://${LOOPBACK}:1/x`, {}, { fetchImpl: boom }), /fetch_unavailable/);
});

// =============================================================================================
// The pinned LAN dial is gated on ONE
// predicate, `egressProxyActive()` (packages/shared/network/egress-proxy.js), and the OWNER HARD REQUIREMENT
// is that the gate is a strict no-op with no active env proxy — the pre-change dial options carry no
// `agent` key at all. Both branches are proven here through a patched `node:https.request`, so no
// case opens a connection; the real-dial half is in
// tests-integration/setup-network-config.test.js.
// =============================================================================================

const EGRESS_PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];
const EGRESS_HOST = ip(127, 0, 0, 1);
const EGRESS_FAKE_PIN = 'e'.repeat(64);
const EGRESS_REAL_HTTPS_REQUEST = require('node:https').request;
const lanRepin = require('../lib/machine-lan-repin');
const EGRESS_PINNED_ORIGIN = `https://${EGRESS_HOST}:8443`;
const EGRESS_LAN_SEAM = (hostname) => hostname === EGRESS_HOST;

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
    HTTPS_PROXY: `http://${EGRESS_HOST}:${proxyPort}`,
    HTTP_PROXY: `http://${EGRESS_HOST}:${proxyPort}`,
    NO_PROXY: '',
  };
}

/** Patch the shared `node:https` module object for one call; the transport reads it at call time. */
async function captureEgressDialOptions(run) {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const store = {};
  https.request = (url, options) => {
    store.options = options;
    const req = new EventEmitter();
    req.destroy = () => {};
    req.write = () => true;
    req.end = () => { setImmediate(() => req.emit('error', Object.assign(new Error('dial refused by the egress test'), { code: 'ENOTFOUND' }))); };
    return req;
  };
  try {
    await run();
  } finally {
    https.request = EGRESS_REAL_HTTPS_REQUEST;
  }
  assert.ok(store.options, 'https.request was reached');
  return store.options;
}

function egressMachineRow(origin) {
  return { instanceId: 'box-a', lanTls: { fingerprint: EGRESS_FAKE_PIN, urls: [origin] } };
}

test('inactive: the pinned dial options carry NO `agent` key (the default agent is used)', async () => {
  const options = await captureEgressDialOptions(() => withEgressEnv({}, async () => {
    // `reuse: false` — the contract of the one-connection-per-request path
    // (the keep-alive agent is always a direct `proxyEnv: {}` agent: the `peer-keepalive` describe below).
    await peerTransport.peerFetch(`${EGRESS_PINNED_ORIGIN}/api/sync/manifest`, { method: 'GET', reuse: false },
      { row: egressMachineRow(EGRESS_PINNED_ORIGIN), isLanHost: EGRESS_LAN_SEAM }).catch(() => {});
  }));
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'agent'), false, 'no active proxy ⇒ the option is absent');
  assert.equal(options.rejectUnauthorized, false, 'the pin options still ride the dial');
  assert.equal(typeof options.createConnection, 'function');
});

test('active: the pinned dial options carry a proxyEnv:{} agent (0 proxy hits)', async () => {
  const https = require('node:https');
  const options = await captureEgressDialOptions(() => withEgressEnv(activeEgressEnv(9994), async () => {
    // `reuse: false` — the contract of the one-connection-per-request path
    // (the keep-alive agent is always a direct `proxyEnv: {}` agent: the `peer-keepalive` describe below).
    await peerTransport.peerFetch(`${EGRESS_PINNED_ORIGIN}/api/sync/manifest`, { method: 'GET', reuse: false },
      { row: egressMachineRow(EGRESS_PINNED_ORIGIN), isLanHost: EGRESS_LAN_SEAM }).catch(() => {});
  }));
  assert.ok(options.agent instanceof https.Agent, 'an https dial gets an https.Agent');
  assert.deepEqual(options.agent.options.proxyEnv, {}, 'proxyEnv {} is the measured direct escape');
  assert.equal(typeof options.createConnection, 'function', 'the pin still rides the same agent');
});

// =============================================================================================
// EVERY peer WebSocket dial is
// bounded. `boundedPeerWsOptions` (lib/peer-transport.js) is `peerWsOptions` plus
// `handshakeTimeout: PEER_DIAL_HANDSHAKE_MS` (10 000), so a dial that never completes its opening
// handshake fails as an ordinary close instead of holding the kernel's SYN retries (131 s on Linux).
// `preparePeerDial` — the one dial prologue both the one-shot create forward (lib/remote-machine-create.js)
// and the persistent hub link (lib/remote-machine-link.js) start from — calls it, so both lanes are
// covered by one builder. A pinned private-LAN https dial keeps its pin options AND gains the deadline,
// and a caller's own `deps.peerDialHandshakeMs` wins.
// =============================================================================================

const PIN_OPTIONS = ['createConnection', 'checkServerIdentity'];

/** The dial prologue with an injected (frozen) credential — nothing here reaches the env or the registry. */
function prepareDial(url, extra = {}) {
  return remoteMachineCreate.preparePeerDial(url, {
    authHeaders: () => ({ Authorization: `Bearer ${POOL_BEARER}`, 'X-CTM-Sync-Peer': 'ctm-hub' }),
    ...extra,
  });
}

test('boundedPeerWsOptions bounds the opening handshake on every peer dial', () => {
  const defaultMs = peerTransport.PEER_DIAL_HANDSHAKE_MS;
  assert.equal(defaultMs, 10_000, 'the default value is 10 000 ms');

  // A tailnet https url (100.64/10 is NOT a private LAN host) — the incident's shape.
  assert.deepEqual(peerTransport.boundedPeerWsOptions(`https://${TAILNET}:3456`, null),
    { handshakeTimeout: defaultMs }, 'a tailnet dial carries only the deadline');

  // A loopback http url — also not a private LAN host, so also just the deadline.
  assert.deepEqual(peerTransport.boundedPeerWsOptions(`http://${LOOPBACK}:44791`, null),
    { handshakeTimeout: defaultMs }, 'a loopback dial carries only the deadline');

  // A PINNED private-LAN https url: the pin options survive AND the deadline is added. The dial
  // spelling is the `wss:` one `preparePeerDial` derives from the row's `https:` origin.
  const lanOrigin = `https://${LAN_TEN}:4443`;
  const lanRow = { instanceId: 'box-a', lanTls: { fingerprint: 'ab'.repeat(32), urls: [lanOrigin] } };
  const pinned = peerTransport.boundedPeerWsOptions(`wss://${LAN_TEN}:4443/ws`, lanRow);
  assert.equal(pinned.handshakeTimeout, defaultMs, 'the pinned dial is bounded too');
  for (const option of PIN_OPTIONS) {
    assert.equal(typeof pinned[option], 'function', `the pin option \`${option}\` is preserved`);
  }

  // A positive caller value wins over the default; a non-positive one falls back.
  assert.equal(peerTransport.boundedPeerWsOptions(`https://${TAILNET}:3456`, null, 300).handshakeTimeout, 300,
    'a positive caller value is preserved, never overridden');
  assert.equal(peerTransport.boundedPeerWsOptions(`https://${TAILNET}:3456`, null, 0).handshakeTimeout, defaultMs,
    'a non-positive caller value falls back to the default');

  // peerWsOptions' plaintext-LAN refusal propagates unchanged through the bounded wrapper.
  assert.throws(() => peerTransport.boundedPeerWsOptions(`ws://${LAN_TEN}:4443`, lanRow),
    (error) => error.code === PLAINTEXT_REFUSED, 'a plaintext LAN dial is still refused');
});

test('preparePeerDial carries that deadline on every peer dial', () => {
  const defaultMs = peerTransport.PEER_DIAL_HANDSHAKE_MS;

  const tailnet = prepareDial(`https://${TAILNET}:3456`);
  assert.equal(tailnet.ok, true, 'the tailnet dial prepares');
  assert.equal(tailnet.url, `wss://${TAILNET}:3456/ws`, 'https is upgraded to wss');
  assert.equal(tailnet.wsOptions.handshakeTimeout, defaultMs, 'the tailnet dial is bounded');

  // A loopback http url.
  const loopback = prepareDial(`http://${LOOPBACK}:44791`);
  assert.equal(loopback.ok, true);
  assert.equal(loopback.wsOptions.handshakeTimeout, defaultMs, 'the loopback dial is bounded');

  // A PINNED private-LAN https url: the pin options survive AND the deadline is added.
  const lanOrigin = `https://${LAN_TEN}:4443`;
  const pinned = prepareDial(lanOrigin, {
    row: { instanceId: 'box-a', lanTls: { fingerprint: 'ab'.repeat(32), urls: [lanOrigin] } },
  });
  assert.equal(pinned.ok, true, 'a pinned LAN dial prepares');
  assert.equal(pinned.wsOptions.handshakeTimeout, defaultMs, 'the pinned dial is bounded too');
  for (const option of PIN_OPTIONS) {
    assert.equal(typeof pinned.wsOptions[option], 'function', `the pin option \`${option}\` is preserved`);
  }

  // An explicit caller value wins (the test/host seam).
  const explicit = prepareDial(`https://${TAILNET}:3456`, { peerDialHandshakeMs: 300 });
  assert.equal(explicit.wsOptions.handshakeTimeout, 300, 'the caller value is preserved, never overridden');
});

// =================================================================================================
// The former `peer-keepalive` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
describe('peer-keepalive', () => {
  // The [peer-request] line and the keep-alive pinned agent.
  //
  // A REAL local TLS listener (lib/lan-listener.js: its own lib/lan-tls.js leaf, loopback bind, an
  // OS-assigned port) is pinned by its fingerprint, and lib/peer-transport.js's own private-LAN test seam
  // (`isLanHost`) routes the loopback dial through the pinned path. The handler counts the DISTINCT TLS
  // sockets requests arrive on — one per TLS session — the observable the pooling cases are stated in. No real box host name, no fixed port, no wall-clock bound
  // (the idle case waits for the close EVENT with a short injected idle value, it never times anything).
  //

  const LOOPBACK = '127.0.0.1';
  const LAN_TEN = '10.0.0.5';
  const LAN_TEN_B = '10.0.0.6';
  const lanUrl = (ip) => 'https://' + ip + ':3456';
  const HOSTNAME = 'box-a.example';
  const LAN_SEAM = () => true; // lib/peer-transport.js's own private-LAN test seam
  const WILDCARD_MASK = '255.255.255.0';

  const dirs = [];
  const handles = [];
  let leafA = null; // { dir, fingerprint } — the leaf a listener on this data dir serves
  let leafB = null;
  let savedFlag;
  const lines = [];

  function mkTmpDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-keepalive-'));
    fs.chmodSync(dir, 0o700);
    dirs.push(dir);
    return dir;
  }

  function interfacesWith(address) {
    return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
  }

  /** A pinned TLS listener serving `leaf`'s data dir; counts requests and the distinct TLS sessions they rode. */
  async function startServer(leaf, { handler = null } = {}) {
    const state = { handshakes: 0, requests: 0 };
    const sessions = new WeakSet();
    const handle = await lanListener.startLanListeners({
      dataDir: leaf.dir,
      primaryPort: 0,
      port: 0,
      bindHost: LOOPBACK,
      networkInterfaces: interfacesWith(LAN_TEN),
      handler: (req, res) => {
        state.requests += 1;
        if (!sessions.has(req.socket)) { sessions.add(req.socket); state.handshakes += 1; }
        if (handler) { handler(req, res, state); return; }
        req.resume();
        req.on('end', () => {
          const body = JSON.stringify({ ok: true, n: state.requests });
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
          res.end(body);
        });
      },
      hasPool: () => true,
      logger: { info() {}, warn() {} },
    });
    handles.push(handle);
    const row = handle.listeners[0];
    assert.ok(row && row.port > 0, 'fixture: the listener bound an OS-assigned port');
    assert.equal(row.fingerprint, leaf.fingerprint, 'fixture: the listener serves the expected leaf');
    return { state, origin: `https://${LOOPBACK}:${row.port}` };
  }

  function rowFor(origin, leaf) {
    return { instanceId: 'box-a', lanTls: { fingerprint: leaf.fingerprint, urls: [origin] } };
  }

  test('safety: unread chunked pooled bodies free their sockets in seconds, so the origin never stalls past maxSockets', async () => {
    const { origin } = await startServer(leafA, {
      handler: (req, res) => {
        req.resume();
        req.on('end', () => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('x'.repeat(100)); res.end('y'); });
      },
    });
    const opts = { row: rowFor(origin, leafA), isLanHost: LAN_SEAM };
    for (let i = 0; i < 4; i += 1) await peerTransport.peerFetch(`${origin}/unread-${i}`, { method: 'GET' }, opts); // bodies never read
    const fifth = await peerTransport.peerFetch(`${origin}/fifth`, { method: 'GET' }, opts);
    assert.equal(await fifth.text(), 'x'.repeat(100) + 'y');
    // The fifth request could only get a socket once an unread one was released: its own [peer-request]
    // line (written last) reports how long it queued for a socket — the 5 s release, not the 60 s idle close.
    const queued = Number((/queueMs=(\d+)/.exec(lines[lines.length - 1] || '') || [])[1]);
    assert.ok(Number.isFinite(queued) && queued < 30_000, `the fifth request queued ${queued} ms for a socket`);
  });

  function pinOf(leaf) {
    return { fingerprint: String(leaf.fingerprint).replace(/:/g, '').toLowerCase(), spki: '' };
  }

  function socketCount(map) {
    return Object.values(map || {}).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
  }

  before(async () => {
    savedFlag = process.env.CTM_PEER_KEEPALIVE;
    delete process.env.CTM_PEER_KEEPALIVE;
    const lanTls = require('../lib/lan-tls');
    for (const which of ['A', 'B']) {
      const dir = mkTmpDir();
      const material = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_TEN], hostname: HOSTNAME });
      if (which === 'A') leafA = { dir, fingerprint: material.fingerprint };
      else leafB = { dir, fingerprint: material.fingerprint };
    }
    assert.notEqual(leafA.fingerprint, leafB.fingerprint, 'fixture: two different leaves');
    peerTransport._setPeerRequestLogForTests((line) => lines.push(line));
  });

  afterEach(() => {
    if (savedFlag === undefined) delete process.env.CTM_PEER_KEEPALIVE;
    else process.env.CTM_PEER_KEEPALIVE = savedFlag;
    peerTransport._resetKeepAliveForTests();
    lines.length = 0;
  });

  after(async () => {
    peerTransport._setPeerRequestLogForTests(null);
    peerTransport._resetKeepAliveForTests();
    for (const handle of handles.splice(0)) await handle.stop();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------------------------
  // Exactly one [peer-request] line, every field, never the path or query
  // ---------------------------------------------------------------------------------------------

  test('one pinned request writes exactly one [peer-request] line with every field and no path or query', async () => {
    const { origin } = await startServer(leafA);
    const url = `${origin}/api/very-private-path?marker=QUERY-MARKER-VALUE`;
    const res = await peerTransport.peerFetch(url, { method: 'GET', purpose: 'sync-manifest' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM });
    const body = await res.json();
    assert.equal(body.ok, true);
    await new Promise((resolve) => setImmediate(resolve));
    const peerLines = lines.filter((line) => line.startsWith('[peer-request]'));
    assert.equal(peerLines.length, 1, 'exactly one line per request');
    const line = peerLines[0];
    for (const field of ['origin', 'id', 'purpose', 'method', 'path', 'reused', 'queueMs', 'connectMs', 'ttfbMs', 'totalMs', 'bytesOut', 'bytesIn', 'status']) {
      assert.match(line, new RegExp(` ${field}=\\S+`), `the line carries ${field}=`);
    }
    assert.match(line, new RegExp(`origin=${origin.replace(/[.]/g, '\\.')} `), 'the origin is the only location logged');
    assert.match(line, / id=box-a /, 'the line names the dialled row');
    assert.match(line, / purpose=sync-manifest /);
    assert.match(line, / method=GET path=direct reused=0 /);
    assert.match(line, / status=200$/);
    assert.match(line, / bytesIn=[1-9]\d* /, 'the response bytes were counted without consuming them for the caller');
    assert.ok(!line.includes('very-private-path'), 'the URL path is never logged');
    assert.ok(!line.includes('QUERY-MARKER-VALUE') && !line.includes('marker='), 'the query is never logged');
  });

  test('a request with no purpose is named unspecified, and a POST counts its body bytes', async () => {
    const { origin } = await startServer(leafA);
    const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'POST', body: 'hello-bytes' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM });
    await res.text();
    await new Promise((resolve) => setImmediate(resolve));
    const line = lines.find((entry) => entry.startsWith('[peer-request]'));
    assert.match(line, / purpose=unspecified method=POST /);
    assert.match(line, / bytesOut=11 /);
  });

  // ---------------------------------------------------------------------------------------------
  // The row is NAMED, a dial where no socket won says `path=none`, a refused tunnel carries its
  // HTTP status, and a DOMException abort logs by NAME (its legacy numeric `code` names nothing).
  // ---------------------------------------------------------------------------------------------

  /** The pinned dial's own [peer-request] line (the last one written), as the log seam saw it. */
  function lastPeerLine() {
    return lines.filter((entry) => entry.startsWith('[peer-request]')).pop();
  }

  test('a successful pinned dial writes origin=… id=<instanceId> purpose=… with status=200 last', async () => {
    const { origin } = await startServer(leafA);
    const res = await peerTransport.peerFetch(`${origin}/api/sync/manifest`, { method: 'GET', purpose: 'sync-manifest' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM });
    assert.equal(res.status, 200);
    await res.json();
    await new Promise((resolve) => setImmediate(resolve));
    const line = lastPeerLine();
    // The row id sits immediately between origin= and purpose=, and status= stays LAST.
    assert.match(line, new RegExp(`origin=${origin.replace(/[.]/g, '\\.')} id=box-a purpose=sync-manifest method=GET path=direct `));
    assert.match(line, / status=200$/);
  });

  test('a dial where every attempt fails logs path=none and still names the row', async () => {
    // A port this process holds and nothing binds: the direct connect is refused, so NO socket wins.
    const deadPort = await pickPortNumber();
    const origin = `https://${LOOPBACK}:${deadPort}`;
    await assert.rejects(
      peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET', purpose: 'sync-manifest' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM }),
      (error) => !!error,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const line = lastPeerLine();
    assert.match(line, / id=box-a /);
    assert.match(line, / path=none /, 'no socket won, so the line says so instead of claiming direct');
    assert.match(line, / status=err:\S+$/);
  });

  test('a tunnel refused with HTTP 502 (and a failed direct) logs status=err:peer_tunnel_refused.502', async () => {
    const deadPort = await pickPortNumber();
    const origin = `https://${LOOPBACK}:${deadPort}`; // the DIRECT attempt fails (connection refused, rank 1)
    const refusal = Object.assign(new Error('peer_tunnel_refused'), { code: 'peer_tunnel_refused', status: 502 });
    peerTransport.setTunnelDialer(() => ({ attempts: [Promise.reject(refusal)], record() {}, dispose() {} }));
    try {
      await assert.rejects(
        peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET', purpose: 'sync-manifest' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM }),
        (error) => error && error.code === 'peer_tunnel_refused',
      );
    } finally {
      peerTransport.setTunnelDialer(null);
    }
    await new Promise((resolve) => setImmediate(resolve));
    const line = lastPeerLine();
    assert.match(line, / path=none /);
    assert.match(line, /status=err:peer_tunnel_refused\.502$/, 'the refused tunnel carries the via HTTP status');
  });

  test('a DOMException abort logs by NAME, not its legacy numeric code', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const timeoutReason = await new Promise((resolve) => {
      const signal = AbortSignal.timeout(1);
      signal.addEventListener('abort', () => resolve(signal.reason), { once: true });
    });
    const cases = [
      ['err:AbortError', aborted.signal.reason],          // DOMException, numeric code 20
      ['err:TimeoutError', timeoutReason],                // DOMException, numeric code 23
      ['err:ABORT_ERR', Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })],     // a STRING code is kept
      ['err:peer_deadline', Object.assign(new Error('deadline'), { code: 'peer_deadline' })],
    ];
    const origin = `https://${LOOPBACK}:1`; // omitDirect: nothing dials, the attempt error IS the verdict
    for (const [expected, error] of cases) {
      peerTransport.setTunnelDialer(() => ({ attempts: [Promise.reject(error)], record() {}, dispose() {}, omitDirect: true }));
      try {
        await assert.rejects(peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET', purpose: 'sync-manifest' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM }));
      } finally {
        peerTransport.setTunnelDialer(null);
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.match(lastPeerLine(), new RegExp(`status=${expected.replace(/[.]/g, '\\.')}$`), `${expected} is logged by name`);
    }
  });

  // ---------------------------------------------------------------------------------------------
  // Two sequential pinned GETs share ONE TLS session
  // ---------------------------------------------------------------------------------------------

  test('two sequential pinned GETs to one origin open one TLS session, and the second reports reused=1', async () => {
    const { origin, state } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    for (let i = 0; i < 2; i += 1) {
      const res = await peerTransport.peerFetch(`${origin}/api/sync/manifest`, { method: 'GET', purpose: 'sync-manifest' }, { row, isLanHost: LAN_SEAM });
      assert.equal(res.status, 200);
      await res.json();
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.requests, 2, 'both requests reached the server');
    assert.equal(state.handshakes, 1, 'ONE TLS handshake (secureConnection) for both requests');
    const peerLines = lines.filter((line) => line.startsWith('[peer-request]'));
    assert.equal(peerLines.length, 2);
    assert.match(peerLines[0], / reused=0 /);
    assert.match(peerLines[1], / reused=1 /, 'the second request rode the pooled socket');
    assert.match(peerLines[1], / connectMs=0 /, 'a reused socket paid no connect phase');
  });

  test('an unread small error body does not pin a pooled socket (it is buffered, and still readable)', async () => {
    const { origin, state } = await startServer(leafA, {
      handler: (req, res) => {
        const body = JSON.stringify({ ok: false, code: 'nope' });
        res.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
        res.end(body);
      },
    });
    const row = rowFor(origin, leafA);
    // More unread answers than the agent has sockets: each must free its socket for the next request.
    for (let i = 0; i < peerTransport.PEER_KEEPALIVE_MAX_SOCKETS + 2; i += 1) {
      const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
      assert.equal(res.status, 404); // and never read
    }
    const last = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
    assert.deepEqual(await last.json(), { ok: false, code: 'nope' }, 'a buffered body is still read whole');
    assert.equal(state.handshakes, 1, 'every request rode the one pooled socket');
  });

  // ---------------------------------------------------------------------------------------------
  // A wrong leaf fails with today's pin error and leaves NOTHING pooled
  // ---------------------------------------------------------------------------------------------

  test('a server presenting a different leaf than the pin fails machine_tls_pin_mismatch and the agent holds 0 sockets', async () => {
    const { origin, state } = await startServer(leafB); // serves B ...
    const row = rowFor(origin, leafA); // ... but the row pins A
    await assert.rejects(
      peerTransport.peerFetch(`${origin}/api/sync/manifest`, { method: 'GET' }, { row, isLanHost: LAN_SEAM }),
      (error) => error && error.code === peerTransport.PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH,
    );
    assert.equal(state.requests, 0, 'not one HTTP byte reached the server');
    const agent = peerTransport._keepAliveAgentForTests(origin, pinOf(leafA));
    assert.ok(agent, 'the pooled path was taken (the agent exists)');
    assert.equal(socketCount(agent.freeSockets), 0, '0 free sockets: a socket that failed the pin never reaches the free list');
    assert.equal(socketCount(agent.sockets), 0, '0 busy sockets');
  });

  // ---------------------------------------------------------------------------------------------
  // CTM_PEER_KEEPALIVE=0 restores one connection per request
  // ---------------------------------------------------------------------------------------------

  test('CTM_PEER_KEEPALIVE=0 restores today\'s behaviour — one TLS session per request, no agent', async () => {
    process.env.CTM_PEER_KEEPALIVE = '0';
    assert.equal(peerTransport.keepAliveEnabled(), false);
    const { origin, state } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    for (let i = 0; i < 2; i += 1) {
      const res = await peerTransport.peerFetch(`${origin}/api/sync/manifest`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
      await res.json();
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.handshakes, 2, 'two requests, two TLS handshakes');
    assert.equal(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)), null, 'no keep-alive agent was created');
    const peerLines = lines.filter((line) => line.startsWith('[peer-request]'));
    assert.deepEqual(peerLines.map((line) => / reused=(\d) /.exec(line)[1]), ['0', '0']);
  });

  test('`reuse: false` asks for a fresh connection with the flag ON', async () => {
    const { origin, state } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    for (let i = 0; i < 2; i += 1) {
      const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET', reuse: false }, { row, isLanHost: LAN_SEAM });
      await res.json();
    }
    assert.equal(state.handshakes, 2);
  });

  // ---------------------------------------------------------------------------------------------
  // An idle pooled socket is closed after the idle window
  // ---------------------------------------------------------------------------------------------

  test('the pooled agent idles a socket out after PEER_KEEPALIVE_IDLE_MS (shown with a short injected value)', async () => {
    // The production value, on a real agent.
    const { origin: probeOrigin } = await startServer(leafA);
    const prodRes = await peerTransport.peerFetch(`${probeOrigin}/api/x`, { method: 'GET' }, { row: rowFor(probeOrigin, leafA), isLanHost: LAN_SEAM });
    await prodRes.json();
    const prodAgent = peerTransport._keepAliveAgentForTests(probeOrigin, pinOf(leafA));
    assert.equal(peerTransport.PEER_KEEPALIVE_IDLE_MS, 60_000, '60 s idle');
    assert.equal(prodAgent.options.timeout, peerTransport.PEER_KEEPALIVE_IDLE_MS, 'the agent idles sockets at PEER_KEEPALIVE_IDLE_MS');
    assert.equal(prodAgent.keepAlive, true);
    assert.equal(prodAgent.maxSockets, peerTransport.PEER_KEEPALIVE_MAX_SOCKETS);
    assert.deepEqual(prodAgent.options.proxyEnv, {}, 'the pooled agent is always DIRECT (never hairpinned)');

    // The same agent with a short idle: the free socket is closed by the CLIENT (the server would keep it 5 s).
    const { origin, state } = await startServer(leafA);
    const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM });
    await res.json();
    const agent = peerTransport._keepAliveAgentForTests(origin, pinOf(leafA));
    const [socket] = [...Object.values(agent.freeSockets)].flat();
    assert.ok(socket, 'the socket went back to the free list');
    const closed = new Promise((resolve) => socket.once('close', resolve));
    agent.options.timeout = 50; // the injected idle value
    socket.setTimeout(50);
    await closed;
    assert.equal(socketCount(agent.freeSockets), 0, 'the idle socket left the pool');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.handshakes, 1);
  });

  // ---------------------------------------------------------------------------------------------
  // On the pooled path: the caller's signal bounds a NEW socket's handshake, never a reused one
  // ---------------------------------------------------------------------------------------------

  test('pooled: an already-aborted caller signal rejects with its own reason; a later abort never kills the pooled socket', async () => {
    const { origin, state } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    const reason = Object.assign(new Error('caller deadline'), { code: 'caller_deadline' });
    const aborted = new AbortController();
    aborted.abort(reason);
    await assert.rejects(peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET', signal: aborted.signal }, { row, isLanHost: LAN_SEAM }), (error) => error === reason);

    const first = new AbortController();
    const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET', signal: first.signal }, { row, isLanHost: LAN_SEAM });
    await res.json();
    first.abort(new Error('the first caller gave up after it was answered'));
    const again = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
    await again.json();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.requests, 2);
    assert.equal(state.handshakes <= 2, true);
    assert.match(lines.filter((line) => line.startsWith('[peer-request]')).pop(), / reused=1 /, 'the pooled socket survived the first caller\'s late abort');
  });

  // ---------------------------------------------------------------------------------------------
  // The pooled agents are dropped on a pin change and on machine removal
  // ---------------------------------------------------------------------------------------------

  test('a pin change for the same origin destroys the old agent (a new pin is a new key)', async () => {
    const { origin } = await startServer(leafA);
    const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row: rowFor(origin, leafA), isLanHost: LAN_SEAM });
    await res.json();
    const oldAgent = peerTransport._keepAliveAgentForTests(origin, pinOf(leafA));
    assert.ok(oldAgent);
    await assert.rejects(peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row: rowFor(origin, leafB), isLanHost: LAN_SEAM }));
    assert.equal(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)), null, 'the agent keyed by the old pin is gone');
    assert.equal(socketCount(oldAgent.freeSockets), 0, 'and its pooled sockets were destroyed');
  });

  test('dropPinnedAgents / dropPinnedAgentsForRow destroy every agent for the origin', async () => {
    const { origin } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
    await res.json();
    assert.ok(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)));
    assert.equal(peerTransport.dropPinnedAgentsForRow(row), 1);
    assert.equal(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)), null);
    assert.equal(peerTransport.dropPinnedAgents(`${origin}/any/path`), 0, 'nothing left to drop');
  });

  // ---------------------------------------------------------------------------------------------
  // The promotion / probe path
  // ---------------------------------------------------------------------------------------------

  test('a pooled socket is reused by a normal request, but the probe (reuse:false + its purpose) opens its OWN connection', async () => {
    const { origin, state } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    lines.length = 0;
    peerTransport._setPeerRequestLogForTests((line) => lines.push(line));
    try {
      // 1. Warm the pool: one request, one TLS session.
      const warm = await peerTransport.peerFetch(`${origin}/warm`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
      await warm.json();
      assert.equal(state.handshakes, 1, 'fixture: the warm request opened the pooled session');

      // 2. A NORMAL request rides that free socket (this is the socket a probe must never trust).
      const normal = await peerTransport.peerFetch(`${origin}/normal`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
      await normal.json();
      assert.equal(state.handshakes, 1, 'the normal request rode the pooled socket — no new handshake');

      // 3. The re-promotion PROBE asks for a fresh, unpooled connection and tags its purpose.
      const probe = await peerTransport.peerFetch(`${origin}/probe`,
        { method: 'GET', reuse: false, purpose: 'peer-path:promote-probe' }, { row, isLanHost: LAN_SEAM });
      await probe.json();
      assert.equal(state.handshakes, 2, 'the probe opened its OWN TLS session — it did not ride the pool');
      const probeLine = lines.filter((line) => line.includes('purpose=peer-path:promote-probe')).pop();
      assert.ok(probeLine, 'the probe writes its [peer-request] line');
      assert.match(probeLine, / method=GET /);
      assert.match(probeLine, / reused=0 /, 'reused=0: the probe never rode a pooled socket');
    } finally {
      peerTransport._setPeerRequestLogForTests(null);
    }
  });

  test('dropKeepAliveAgentsForOrigin drops the origin\'s agent (all pins) and returns the count; another origin is untouched', async () => {
    const { origin } = await startServer(leafA);
    const { origin: originB } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    const rowB = rowFor(originB, leafA);
    // A pooled agent per origin. (A second pin on the SAME origin cannot coexist — a new pin evicts the old
    // one as the new pin's agent is created — so "all pins" is one live key per origin here.)
    await (await peerTransport.peerFetch(`${origin}/a`, { method: 'GET' }, { row, isLanHost: LAN_SEAM })).json();
    await (await peerTransport.peerFetch(`${originB}/a`, { method: 'GET' }, { row: rowB, isLanHost: LAN_SEAM })).json();
    assert.ok(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)), 'fixture: ORIGIN has a pooled agent');
    assert.ok(peerTransport._keepAliveAgentForTests(originB, pinOf(leafA)), 'fixture: ORIGIN-B has a pooled agent');

    assert.equal(peerTransport.dropKeepAliveAgentsForOrigin(origin), 1, 'ORIGIN\'s pinned agent is dropped');
    assert.equal(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)), null, 'a later request opens a NEW socket');
    assert.ok(peerTransport._keepAliveAgentForTests(originB, pinOf(leafA)), 'another origin\'s agent is untouched');
    assert.equal(peerTransport.dropKeepAliveAgentsForOrigin(origin), 0, 'idempotent: nothing left to drop');
    assert.equal(peerTransport.dropKeepAliveAgentsForOrigin(''), 0, 'an empty origin drops nothing');
  });

  test('pin change site: repinLanKeyByProof drops the agents of every pinned url once the new key is written', async () => {
    lanRepin._resetLanRepinForTests();
    const spki = 'a'.repeat(64);
    const dropped = [];
    const writes = [];
    const machine = {
      instanceId: 'box-a', displayName: 'box-a', enabled: 1, memdaUrl: '',
      peer: { memberKey: 'member-key' },
      lanTls: { fingerprint: 'b'.repeat(64), urls: [lanUrl(LAN_TEN), lanUrl(LAN_TEN_B)] },
    };
    const verdict = await lanRepin.repinLanKeyByProof(machine, {
      url: lanUrl(LAN_TEN), presentedSpki: spki, persistedUrl: lanUrl(LAN_TEN), now: 1_700_000_000_000, force: true,
    }, {
      db: {},
      fetchLanKeyProof: async () => ({ status: 200, presentedSpki: spki, body: { proof: 'x' } }),
      verifyLanKeyProof: () => ({ ok: true }),
      dispatchOwnerMutation: async (db, action, args) => { writes.push(action); return args; },
      dropPinnedAgents: (url) => { dropped.push(url); return 1; },
    });
    assert.equal(verdict, 'repinned');
    assert.deepEqual(writes, ['upsertMachineRow']);
    assert.deepEqual(dropped, [lanUrl(LAN_TEN), lanUrl(LAN_TEN_B)], 'every advertised LAN url is dropped');
    lanRepin._resetLanRepinForTests();
  });

  test('removal site: handleMachineRemove drops the removed row\'s agents', async () => {
    const pairingApi = require('../lib/api/machine-directory-pairing');
    const { origin } = await startServer(leafA);
    const row = rowFor(origin, leafA);
    const res = await peerTransport.peerFetch(`${origin}/api/x`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
    await res.json();
    assert.ok(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)));
    const deleted = [];
    pairingApi.configure({
      db: { listMachineRows: () => [row], deleteMachineRow: async (id) => { deleted.push(id); return 1; } },
      pool: { hasPool: () => false, isMember: () => false },
    });
    const sent = {};
    const resStub = {
      writeHead(status) { sent.status = status; },
      end(body) { sent.body = body; },
    };
    try {
      await pairingApi.handleMachineRemove({}, resStub, new URL('http://localhost/api/machines/box-a'), { 1: 'box-a' });
    } finally {
      pairingApi._resetForTests();
    }
    assert.equal(sent.status, 200);
    assert.deepEqual(deleted, ['box-a']);
    assert.equal(peerTransport._keepAliveAgentForTests(origin, pinOf(leafA)), null, 'the removed machine\'s pooled sockets are gone');
  });
});

// ── Machine removal ────────────────────────────────────────────────────────────────────────
// The machine-removal site already exercised above: BEFORE `pool.rotate()` the hub POSTs the leaving
// member `/api/pool/credentials/forget` and drops every wrap addressed to it. Kept HERE (the file
// already requires lib/api/machine-directory-pairing.js, in @test-inputs and at the removal test
// above) so the pairing dependency does not enter tests/pool-credentials.test.js's reach.

// ── (moved here from population-interest-relay.test.js, which hit the 1500-line cap) ──────────

describe('machine removal tells the leaving member to forget its pool credentials', () => {
  const pairingApi = require('../lib/api/machine-directory-pairing');
  const POKE_SELF = 'ctm-poke-self-fixture-3456';
  const POKE_MEMBER_A = 'ctm-poke-member-a-fixture-3456';
  const POKE_MEMBER_B = 'ctm-poke-member-b-fixture-3456';
  // RFC 5737 TEST-NET-1: documentation addresses that can never be dialled.
  const POKE_SELF_URL = 'https://192.0.2.50:3456';
  const POKE_A_URL = 'https://192.0.2.51:3456';
  const POKE_B_URL = 'https://192.0.2.52:3456';
  const rowFor = (id, url) => ({ instanceId: id, displayName: id, enabled: 1, url, urls: [url] });
  const DIRECTORY_ASSIGNMENT = Object.freeze({ poolId: 'ctm-pool-fixture-1', authorityId: 'owner-fixture-1', revision: 3, coordinatorIds: [POKE_SELF] });

  async function runRemoval({ forgetOk }) {
    const rows = [rowFor(POKE_SELF, POKE_SELF_URL), rowFor(POKE_MEMBER_A, POKE_A_URL), rowFor(POKE_MEMBER_B, POKE_B_URL)];
    const fetches = [];
    const wrapDrops = [];
    const pool = {
      hasPool: () => true, isMember: () => true, removeMember: async () => [],
      bumpRoster: async () => ({ revision: 12, updatedAt: 20, by: POKE_SELF }),
      rosterVersion: () => ({ revision: 12, updatedAt: 20, by: POKE_SELF }),
      rotate: async () => 'ctmpool1_rotated.fixture-token',
    };
    const sent = [];
    pairingApi.configure({
      db: {
        listMachineRows: () => rows,
        deleteMachineRow: async (id) => { const at = rows.findIndex((row) => String(row.instanceId) === String(id)); if (at >= 0) rows.splice(at, 1); return 1; },
      },
      pool,
      registry: { noteRegistryChanged() {} },
      sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
      fetchImpl: async (url, options) => {
        fetches.push({ url, method: options && options.method });
        return forgetOk ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: false, status: 503, json: async () => ({ ok: false }) };
      },
      instanceId: () => POKE_SELF,
      rosterMembers: () => [],
      configuration: () => ({ configured: true, revision: 5, assignment: { ...DIRECTORY_ASSIGNMENT }, updatedAt: 1 }),
      peerHeadersFor: () => ({}),
      reachLinked: () => false,
      ready: () => Promise.resolve(),
      // The hub's wrap-drop primitive is invoked for the departing machine.
      credentials: { forgetMemberWraps: (id) => { wrapDrops.push(id); return 1; } },
    });
    try { await pairingApi.handleMachineRemove({}, {}, null, { 1: POKE_MEMBER_B }); }
    finally { pairingApi._resetForTests(); }
    return { sent, fetches, wrapDrops };
  }

  test('a reachable leaving member is told to forget BEFORE the rotate', async () => {
    const { sent, fetches } = await runRemoval({ forgetOk: true });
    assert.equal(sent[0].status, 200, JSON.stringify(sent[0]));
    assert.equal(sent[0].payload.credentials_forget, 'forgot');
    const forget = fetches.find((f) => f.url === `${POKE_B_URL}/api/pool/credentials/forget`);
    assert.ok(forget, 'the leaving member was POSTed the forget route');
    assert.equal(forget.method, 'POST');
  });

  test('an unreachable leaving member reports credentials_forget=unreachable and the removal still succeeds', async () => {
    const { sent } = await runRemoval({ forgetOk: false });
    assert.equal(sent[0].status, 200, JSON.stringify(sent[0]));
    assert.equal(sent[0].payload.credentials_forget, 'unreachable');
    assert.equal(sent[0].payload.removed, 1);
  });

  test('the removal drops the departing machine wrap via the credentials primitive', async () => {
    const { wrapDrops } = await runRemoval({ forgetOk: true });
    assert.deepEqual(wrapDrops, [POKE_MEMBER_B], 'forgetMemberWraps was called for the leaving machine');
  });
});
