'use strict';

// @test-inputs: ../lib/peer-path.js ../lib/peer-tunnel.js ../lib/peer-transport.js ../lib/peer-identity.js ../lib/lan-tls.js ../lib/peer-transport/

// End to end:
// the WHOLE off-LAN mechanism in one process, with real sockets and real crypto.
//
// The story this file measures:
//
//   * the LAN address is a BLACK HOLE — a real TCP acceptor that completes the handshake and then
//     never answers TLS, exactly the off-LAN case the module is for. The direct pinned attempt cannot
//     win from it (control test below proves it cannot, rather than assuming it);
//   * a relay-reachable member (here: the coordinator alias origin) carries a REAL signed WebSocket
//     byte tunnel (`GET /api/hub-bridge/tunnel?target=…`) to the target's own LAN TLS listener;
//   * under the pin, `lib/peer-transport.js` races the two and the tunnel wins — then the pin is
//     proved at the far end of the tunnel (the client's TLS session terminates at the listener, not
//     at the via), the HTTP response comes back, and `lib/peer-path.js` remembers `via:<id>`;
//   * a listener presenting a DIFFERENT key is refused `machine_tls_pin_mismatch` — the tunnel is a
//     byte pipe, never a way around the pin (the path changes UNDER TLS).
//
// The CONTROL LINK is a WebSocket, not an HTTP GET — so the same LAN listener
// also speaks a WebSocket upgrade and the file proves the `ws` dial rides the tunnel too:
//
//   * the pinned WebSocket dial (dialer #1's builder: `boundedPeerWsOptions` → `peerWsOptions` →
//     `pinnedDialOptions`) handshakes through the tunnel, echoes one message, dials the black hole
//     exactly once, and remembers `via:<id>`; `ws` carries the pin's `createConnection` into
//     `https.request` with no agent, so it reaches the pinned factory by the same seam `_pinnedFetch`
//     uses — the control link is pinned by one implementation, never a second;
//   * with no via the same dial to the black hole fails and remembers no path (the control).
//
// Nothing here boots CTM, opens a db, or touches the registry: the tunnel route's dependency set is
// the documented injection seam, and the client's row/proof/signer are the `install()` seams.
//
// TWO SPELLINGS ARE DELIBERATELY LOCAL, and neither weakens production:
//   * the row's LAN origin is a loopback BLACK HOLE (a silent acceptor on its own OS-assigned port) rather than
//     the TEST-NET-1 `192.0.2.1:3466`: every test child runs `CTM_NETWORK_MODE=local-only`
//     (packages/shared/network/external-network-guard.js), where a non-loopback host is refused with
//     `CTM_EXTERNAL_NETWORK_DISABLED` BEFORE the pinned `createConnection` is ever consulted — so a
//     TEST-NET address cannot exercise this code path in-process at all. The pinned-dial seam
//     `isLanHost` (lib/peer-transport.js `_isLanDial`, already the LAN-dial test seam) makes 127.0.0.1
//     take the private-LAN branch;
//   * the via is the coordinator ALIAS (`http://127.0.0.1:<tunnel port>`), admitted by the
//     `acceptsOrigin` seam. That is the same door lib/member-dial-candidates.js documents: an alias
//     origin is "configuration-derived … an http origin is a harness spelling, not a hostile claim",
//     while a `peer.relayOrigins` entry is another box's CLAIM and is held to `https:` by that file.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { WebSocket, WebSocketServer } = require('ws');

const lanTls = require('../lib/lan-tls');
const peerPath = require('../lib/peer-path');
const peerTunnel = require('../lib/peer-tunnel');
const peerTransport = require('../lib/peer-transport');
const { signatureBase, verifyRequest } = require('../lib/peer-identity');

const CALLER_ID = 'ctm-caller-offlan';
const TARGET_ID = 'ctm-target-offlan';
const COORD_ID = 'ctm-coord-offlan';
const LAN_BODY = 'lan-listener-ok';
// The control link is a WebSocket dial: the path the LAN listener serves an upgrade on, and the
// one payload the round trip proves (the listener echoes it back prefixed, byte for byte).
const WS_PATH = '/ws';
const WS_PING = 'pinned-ws-ping';
const WS_ECHO_PREFIX = 'echo:';
// The `isLanHost` test seam (lib/peer-transport.js `_isLanDial`): a loopback address stands in
// for a private-LAN one, because every test child runs `CTM_NETWORK_MODE=local-only` (see the header).
const isLanHost = (host) => host === '127.0.0.1';
// The mark the tree's upgrade routers put on a socket a plugin ingress handed on.
const INGRESS_PLUGIN = Symbol.for('ctm.ingress.plugin');

// ONE Ed25519 identity for the file: the public half is what the tunnel route's `keyFor`
// resolves, the private half signs the upgrade exactly as lib/peer-identity.js `signRequest` would.
const { publicKey: CALLER_PUBLIC, privateKey: CALLER_PRIVATE } = crypto.generateKeyPairSync('ed25519');
const CALLER_PUBLIC_B64 = CALLER_PUBLIC.export({ format: 'der', type: 'spki' }).toString('base64');

/** Sign a GET upgrade over the path EXACTLY as sent (query included), empty body. */
function signUpgrade(requestPath, { keyid = CALLER_ID, created, nonce } = {}) {
  const at = created === undefined ? Math.floor(Date.now() / 1000) : created;
  const n = nonce || crypto.randomBytes(12).toString('base64url');
  const digest = `sha-256=:${crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64')}:`;
  const base = signatureBase({ method: 'GET', path: requestPath, contentDigest: digest, created: at, nonce: n, keyid });
  const signature = crypto.sign(null, Buffer.from(base, 'utf8'), CALLER_PRIVATE).toString('base64');
  return {
    'content-digest': digest,
    'signature-input': `peer=("@method" "@path" "content-digest");created=${at};nonce="${n}";keyid="${keyid}";alg="ed25519"`,
    signature: `peer=:${signature}:`,
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
}

/**
 * A `net.Server` keeps no registry a fixture can sweep (`closeAllConnections` is an http/https method),
 * and a server-side socket the fixture never READ — the black hole consumes nothing — does not tear
 * itself down when the peer destroys its end: the arrived FIN is never consumed, so no 'close' fires and
 * `server.close()` waits on a connection that is already dead. Track them so the fixture can end them.
 */
function trackSockets(server) {
  const live = new Set();
  server.on('connection', (socket) => {
    live.add(socket);
    socket.on('close', () => live.delete(socket));
    socket.on('error', () => {}); // expected: a peer that destroys its half makes the fixture socket error
  });
  server.destroySockets = () => {
    for (const socket of live) socket.destroy();
  };
  return server;
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      if (typeof server.destroySockets === 'function') server.destroySockets();
      // A live tunnel holds both ends open; ending them is what lets `close` finish.
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    } catch {
      resolve(); // expected: an already-closed fixture server is done
    }
  });
}

/** A real self-signed LAN identity (the production mint path), in a fresh temp dataDir. */
async function mintCert(tag) {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `ctm-offlan-e2e-${tag}-`));
  const material = await lanTls.ensureLanTlsMaterial({ dataDir, ips: ['127.0.0.1'], hostname: 'ctm-offlan-fixture' });
  return { dataDir, certPem: material.certPem, keyPem: material.keyPem };
}

/** The pin the row publishes: the cert-DER fingerprint, `:`-free and lowercase. */
function fingerprintOf(certPem) {
  return new crypto.X509Certificate(certPem).fingerprint256.replace(/[:]/g, '').toLowerCase();
}

/**
 * The WebSocket spelling of the ONE pinned dial: dialer #1 (`lib/remote-machine-link.js`
 * `preparePeerDial`) builds its options with `boundedPeerWsOptions` (lib/peer-transport.js:946).
 * That function does NOT take the `isLanHost` test seam, and this rig's LAN address is loopback (see
 * the header — a non-loopback host cannot reach the pinned `createConnection` in-process), so
 * `peerWsOptions` needs the seam injected or it would take its `{}` branch and the pin would never
 * be built. This composes the exact two pieces `boundedPeerWsOptions` documents — the
 * opening-handshake deadline, then the pin options spread LAST — with the seam threaded through.
 * Production passes no seam, so `boundedPeerWsOptions` remains the one builder there.
 */
function pinnedWsOptions(url, row, handshakeMs, remainingMs) {
  return { handshakeTimeout: handshakeMs, ...peerTransport.peerWsOptions(url, row, { isLanHost, remainingMs }) };
}

/** Dial `url` with `options`, send ONE message, and resolve the echo — or reject on any close/fault. */
function wsRoundTrip(url, options, payload = WS_PING) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    let settled = false;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      try {
        socket.terminate();
      } catch {
        /* expected: a client that never opened (or already closed) has nothing to end */
      }
      if (error) reject(error);
      else resolve(value);
    };
    socket.on('open', () => socket.send(payload));
    socket.on('message', (data) => settle(null, Buffer.from(data).toString('utf8')));
    socket.on('error', (error) => settle(error));
    // A handshake that dies without an 'error' (ws closes with a code) must not hang the test.
    socket.on('close', () => settle(Object.assign(new Error('ws_closed_before_echo'), { code: 'ws_closed_before_echo' })));
  });
}

/**
 * The rig. `listenerCert` is the identity the LAN TLS listener really presents; `pinCert` is the one
 * the client's row PINS (the same cert in the happy path, a different one to prove the pin is
 * enforced at the far end of the tunnel). `withVia: false` installs the path layer with no via at all
 * — the control that proves the direct dial to the black hole cannot serve this request.
 */
async function startRig({ listenerCert, pinCert, withVia = true }) {
  // (1) the black hole: a real acceptor that never answers TLS. The off-LAN LAN address.
  let blackHoleHits = 0;
  // Deliberately never reads and never writes a byte: the handshake dies on the caller's own budget.
  const blackHole = trackSockets(net.createServer(() => {
    blackHoleHits += 1;
  }));
  // Preference (1): every number below is read back from the atomic bind (`.address().port`) and
  // only ever used in-process (the row's origin, the via alias), so the OS assigns AND HOLDS it -- no
  // lease-then-bind window for a foreign process. The 2026-12-05 full gate failed the first case with
  // `listen EADDRINUSE 127.0.0.1:30064`, this file's leased port, because `pickPortNumber()`'s lease
  // tier hands the number out un-probed (server-fixture.js pickPort()).
  await listen(blackHole, 0);
  const blackHolePort = blackHole.address().port;
  const origin = `https://127.0.0.1:${blackHolePort}`;

  // (2) the target's own LAN TLS listener — a real https server.
  const lan = https.createServer({ key: listenerCert.keyPem, cert: listenerCert.certPem }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(LAN_BODY);
  });
  // (2b) the SAME listener also accepts a WebSocket upgrade (the control link is a `ws` dial, not
  // an HTTP GET): a no-server WSS attached to the https server's `upgrade` event echoes one message.
  // The GET handler above is untouched — the two share the TLS listener, nothing else.
  const lanWs = new WebSocketServer({ noServer: true });
  lanWs.on('connection', (socket) => {
    socket.on('message', (data) => socket.send(`${WS_ECHO_PREFIX}${Buffer.from(data).toString('utf8')}`));
  });
  lan.on('upgrade', (req, socket, head) => {
    lanWs.handleUpgrade(req, socket, head, (client) => lanWs.emit('connection', client, req));
  });
  await listen(lan, 0);
  const lanPort = lan.address().port;

  // (3) the real tunnel route, on its own OS-assigned port (bound `0`, read back below). It
  // resolves `target` from ITS OWN view — here the target is this box (the is-this-me branch), so
  // `target` can only ever be the listener.
  const deps = {
    verifyRequest,
    keyFor: (keyid) => (keyid === CALLER_ID ? CALLER_PUBLIC_B64 : ''),
    selfInstanceId: () => TARGET_ID,
    lanListeners: () => [{ ip: '127.0.0.1', port: lanPort }],
    machineRow: () => null,
    netConnect: (port, host) => net.connect(port, host),
    logger: { info: () => {}, warn: () => {} },
    now: () => Date.now(),
  };
  const tunnel = http.createServer((req, res) => {
    res.writeHead(426);
    res.end();
  });
  const upgrade = peerTunnel.wrapUpgradeHandler((req, socket) => socket.destroy(), deps);
  tunnel.on('upgrade', (req, socket, head) => {
    socket[INGRESS_PLUGIN] = true;
    upgrade(req, socket, head);
  });
  await listen(tunnel, 0);
  const tunnelPort = tunnel.address().port;

  // (4) the path layer, installed exactly as lib/peer-path-boot.js installs it: the ONE row reader,
  // the ONE origin→row reader, the coordinator alias, the signature, and the always-proven proof.
  const row = {
    instanceId: TARGET_ID,
    enabled: 1,
    // The pin (fingerprint AND spki — `_pinMatches` prefers the SPKI when the row carries one).
    lanTls: { fingerprint: fingerprintOf(pinCert.certPem), spki: lanTls.spkiSha256(pinCert.certPem), urls: [origin] },
  };
  const handle = peerPath.install({
    rows: () => [row],
    rowForOrigin: peerTransport.rowForOrigin,
    coordinatorId: withVia ? COORD_ID : '',
    aliasOrigin: withVia ? `http://127.0.0.1:${tunnelPort}` : '',
    acceptsOrigin: (value) => /^https?:\/\//i.test(value), // the seam the header above documents
    isOriginProven: () => true,
    signRequest: ({ path: signed }) => signUpgrade(signed),
    selfInstanceId: () => CALLER_ID,
    linkWatch: { stop() {} }, // the real watch is not this file's subject
  });

  return {
    origin,
    // (control link): the row's LAN origin spelled as a `wss:` url — the form dialer #1 dials.
    wsUrl: `wss://127.0.0.1:${blackHolePort}${WS_PATH}`,
    row,
    tunnelPort,
    hits: () => blackHoleHits,
    fetch: (remainingMs) => peerTransport.peerFetch(`${origin}/x`, { method: 'GET' }, { row, isLanHost, remainingMs }),
    async close() {
      handle.stop();
      peerPath._resetForTests();
      peerTunnel._resetForTests();
      for (const client of lanWs.clients) client.terminate();
      lanWs.close();
      await closeServer(tunnel);
      await closeServer(lan);
      await closeServer(blackHole);
      await fs.promises.rm(listenerCert.dataDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------------------------

test('control: the pinned direct dial to the black-hole LAN address cannot serve the request', async () => {
  const cert = await mintCert('control');
  const rig = await startRig({ listenerCert: cert, pinCert: cert, withVia: false });
  try {
    await assert.rejects(rig.fetch(1000), (error) => error.code === 'machine_connect_deadline', 'the LAN address never answers, so the caller\'s own budget ends the dial');
    assert.equal(rig.hits(), 1, 'the direct attempt really dialled the black hole');
    assert.deepEqual(peerPath.status(), [], 'nothing reached the pin, so no path was remembered');
  } finally {
    await rig.close();
  }
});

test('the pinned dial rides the signed tunnel to the LAN listener and remembers via:<via id>', async () => {
  const cert = await mintCert('happy');
  const rig = await startRig({ listenerCert: cert, pinCert: cert });
  try {
    const response = await rig.fetch(3000);
    assert.equal(response.status, 200, 'the request came back through the tunnel');
    assert.equal(await response.text(), LAN_BODY, 'the body is the LAN listener\'s own, byte for byte');
    assert.equal(rig.hits(), 1, 'the direct attempt was raced (and lost) exactly once');

    const table = peerPath.status();
    assert.equal(table.length, 1, 'exactly one origin is remembered');
    assert.equal(table[0].origin, rig.origin, 'the LAN origin is the key');
    assert.equal(table[0].targetId, TARGET_ID, 'the row that owns the origin names the target');
    assert.equal(table[0].path, `via:${COORD_ID}`, 'the path is the via, never a url');
    assert.equal(table[0].reason, 'tunnel');
    assert.equal(peerPath.remembersTunnel(rig.origin), true, 'a young tunnel win starts the tunnel at t=0 next dial');
  } finally {
    await rig.close();
  }
});

test('a LAN listener presenting a DIFFERENT key is refused machine_tls_pin_mismatch (the tunnel never bypasses the pin)', async () => {
  const pinned = await mintCert('pinned');
  const served = await mintCert('served');
  const rig = await startRig({ listenerCert: served, pinCert: pinned });
  try {
    await assert.rejects(rig.fetch(1000), (error) => error.code === 'machine_tls_pin_mismatch', 'the leaf the tunnel delivered is not the pinned one');
    assert.deepEqual(peerPath.status(), [], 'a refused dial remembers no path');
  } finally {
    await rig.close(); // removes `served` (the listener cert); the pinned-only cert is ours to remove
    await fs.promises.rm(pinned.dataDir, { recursive: true, force: true });
  }
});

test('a pinned WebSocket dial (the control link\'s builder) rides the signed tunnel and remembers via:<via id>', async () => {
  const cert = await mintCert('ws');
  const rig = await startRig({ listenerCert: cert, pinCert: cert });
  try {
    // Dialer #1's builder, with the rig's loopback LAN seam (see pinnedWsOptions) and the same 3 s
    // opening-handshake deadline `boundedPeerWsOptions(url, row, 3000)` carries.
    const echoed = await wsRoundTrip(rig.wsUrl, pinnedWsOptions(rig.wsUrl, rig.row, 3000, 3000));
    assert.equal(echoed, `${WS_ECHO_PREFIX}${WS_PING}`, 'the message round-tripped through the tunnel to the LAN listener');
    assert.equal(rig.hits(), 1, 'the direct attempt was raced (and lost) exactly once');

    const table = peerPath.status();
    assert.equal(table.length, 1, 'exactly one origin is remembered');
    assert.equal(table[0].origin, rig.origin, 'the wss url folds to the same origin the pin is published for');
    assert.equal(table[0].targetId, TARGET_ID, 'the row that owns the origin names the target');
    assert.equal(table[0].path, `via:${COORD_ID}`, 'the path is the via, never a url');
    assert.equal(table[0].reason, 'tunnel');
  } finally {
    await rig.close();
  }
});

test('control: with no via a pinned WebSocket dial to the black hole fails and remembers no path', async () => {
  const cert = await mintCert('ws-control');
  const rig = await startRig({ listenerCert: cert, pinCert: cert, withVia: false });
  try {
    // The direct attempt's own connect budget ends the dial — the black hole never
    // finishes the handshake, so `ws` never opens and reports the pinned factory's refusal.
    await assert.rejects(
      wsRoundTrip(rig.wsUrl, pinnedWsOptions(rig.wsUrl, rig.row, 1000, 2000)),
      (error) => error.code === 'machine_connect_deadline' || /timed out/i.test(String(error.message)),
      'the LAN address never answers, so the caller\'s own budget ends the ws dial',
    );
    assert.equal(rig.hits(), 1, 'the direct attempt really dialled the black hole');
    assert.deepEqual(peerPath.status(), [], 'nothing reached the pin, so no path was remembered');
  } finally {
    await rig.close();
  }
});
