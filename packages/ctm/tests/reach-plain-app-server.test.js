'use strict';

// @test-inputs: ../lib/reach-ingress.js ../lib/pool-uplink-boot.js ../lib/api/reach.js ../server/init/06.js ../server/init/08.js

// The tunnel into a member whose CTM listens over TLS.
//
// The live failure: a pool member hands every tunnelled reach CONNECT stream to its TLS LISTENER
// (`lib/pool-uplink-boot.js` passed `listening.server`, an `https.Server` from server/init/06.js),
// while the coordinator's egress speaks PLAIN HTTP by construction
// (`http://127.0.0.1:<port>`, lib/reach-links.js). Plain bytes into a TLS server ⇒ the peer sees
// "Empty reply from server" and the coordinator can never reach or replicate to that member.
// lib/reach-ingress.js's own JSDoc names the contract: the target is an app server that NEVER listens
// on TCP.
//
// What each case asserts, and why it is the seam it is:
//   The unbound app server (built exactly as server/init/06.js builds it) answers a plain HTTP
//          GET that arrived over a real h2 CONNECT stream with 200 — and the SAME request into the
//          TLS listener produces no bytes at all, with the TLS layer rejecting it. That
//          second half IS the bug, so this file fails on the base behaviour.
//   An `Upgrade: websocket` request over the same stream reaches the app server's 'upgrade'
//          handler (the one server/init/08.js attaches), and its 101 handshake comes back through the
//          CONNECT stream. Reach ingress carries WebSockets, so a target without that handler is the
//          other half of the same wiring bug.
//   Boot really wires it: the `S._reachAppServer` assignment in server/init/06.js, the
//          'upgrade' attach in server/init/08.js and the `httpServer:` the pool uplink dials with are
//          read off the MASKED logical source, so a comment mentioning the name cannot pass.
//
// Tier: UNIT. No port is bound (both fixtures are unbound — `emit('connection', …)` needs no listening
// state, which is the whole point), no child process, no clock wait: every wait is an event on the
// stream under test. Nothing is written anywhere. The TLS fixture carries NO certificate and NO key:
// the rejection it must produce happens at the TLS record header, long before a certificate is ever
// looked at, so `https.createServer({})` is enough to BE a TLS server — no openssl binary, no
// checked-in PEM and no embedded private key. TLS verification is never disabled anywhere (nothing
// dials the fixture over TLS; it only has to reject the plain-HTTP bytes the tunnel carries).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const http2 = require('node:http2');
const { Duplex } = require('node:stream');
const { once } = require('node:events');
const path = require('node:path');

const { serveLink } = require('../lib/reach-ingress');
// The two constants the coordinator's egress side dials with (lib/reach-links.js `attach()`): the h2
// `:authority` is a name that resolves to nothing, because the session is handed its connection.
const { REACH_ORIGIN, REACH_AUTHORITY } = require('../lib/reach-links');
const { readLogicalSource, maskStringsAndComments } = require('./helpers/source-slice');
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = path.join(REPO_ROOT, projectDirs().ctm);

/**
 * A plain in-memory duplex pair (the `duplexpair` pattern): what one half writes, the other reads.
 * This is the transport the WebSocket-wrapped duplex stands in for — pitfall A of lib/reach-ingress.js
 * is about WHEN that wrapper is created, which is not what this file measures.
 */
function createDuplexPair() {
  const half = () => new Duplex({
    read() {
      const release = this._releaseWriter;
      this._releaseWriter = null;
      if (release) release();
      if (this.other && !this.other.destroyed && typeof this.other.resume === 'function') this.other.resume();
    },
    write(chunk, encoding, callback) {
      const other = this.other;
      if (!other || other.destroyed) return callback();
      if (other.push(chunk)) return callback();
      other._releaseWriter = callback;
      return undefined;
    },
    final(callback) {
      const other = this.other;
      if (other && !other.destroyed) other.push(null);
      callback();
    },
    destroy(error, callback) {
      const other = this.other;
      if (other && !other.destroyed) other.destroy();
      callback(error);
    },
  });
  const client = half();
  const server = half();
  client.other = server;
  server.other = client;
  return [client, server];
}

/**
 * The unbound reach app server, BUILT EXACTLY AS server/init/06.js builds it:
 * `http.createServer(S._ledgeredHttpHandler)` — never `listen()`ed, so it owns no port and no TLS
 * context. The production wiring is pinned elsewhere; this is the same two lines for the behaviour below.
 */
function buildAppServerLikeBoot(handler) {
  return http.createServer(handler);
}

/**
 * The member's TCP listener from server/init/06.js when its CTM listens over TLS: an `https.Server`.
 * Unbound on purpose (`emit('connection', …)` needs no listening state) — it exists here only to BE a
 * TLS server, so the plain-HTTP bytes the tunnel carries are rejected by the TLS layer.
 *
 * No certificate and no key: the record header is rejected before any certificate is consulted, so an
 * empty secure context reproduces the listener's whole contribution to the failure — the socket speaks
 * TLS, the bytes on it are HTTP. Verified against a real self-signed listener as well: both give no
 * reply at all and one `tlsClientError`.
 */
function buildTlsListener(handler) {
  return https.createServer({}, handler);
}

/**
 * The coordinator's half of a reach link: an h2c client session whose connection factory hands the
 * session the client half of a duplex pair, exactly as lib/reach-links.js `attach()` does over its
 * egress TCP socket (`http2.connect(REACH_ORIGIN, { createConnection: () => duplex })`). H's half is
 * fed to lib/reach-ingress.js `serveLink` with the target under test.
 *
 * @returns {Promise<{stream: object, link: object, session: object, write(bytes: string): void,
 *                    response: {bytes(): string, ended: Promise<void>}}>}
 */
async function connectThroughIngress(target) {
  const [clientHalf, serverHalf] = createDuplexPair();
  const link = serveLink({ duplex: serverHalf, httpServer: target, linkId: 'plain-app-server', grantId: 'g1' });
  const session = http2.connect(REACH_ORIGIN, { createConnection: () => clientHalf });
  session.on('error', () => { /* expected: the teardown under test is observed on the stream */ });
  const stream = session.request({ ':method': 'CONNECT', ':authority': REACH_AUTHORITY });
  const chunks = [];
  let failure = null;
  // The recorders are attached BEFORE anything is written, so no byte can arrive unobserved.
  stream.on('data', (chunk) => chunks.push(chunk));
  stream.on('aborted', () => { /* expected: a torn-down tunnel aborts the CONNECT stream */ });
  stream.on('error', (error) => { failure = error; });
  const ended = once(stream, 'end');
  const response = { bytes: () => Buffer.concat(chunks).toString('utf8'), failure: () => failure, ended };
  await once(stream, 'response');
  return {
    stream,
    link,
    session,
    response,
    write: (text) => { stream.write(text); },
    close: () => {
      try { link.close(); } catch { /* expected: the session may already be gone */ }
      try { session.destroy(); } catch { /* expected: the session may already be gone */ }
    },
  };
}

const GET_HEALTH = 'GET /api/health HTTP/1.1\r\nHost: reach.invalid\r\nConnection: close\r\n\r\n';
// A WebSocket handshake for the app server's upgrade path. The `Sec-WebSocket-Key` nonce is 16 random
// bytes, as RFC 6455 requires, built here rather than written as a literal: a fixed opaque value on a
// header whose name says "key" is a secret-shaped string nothing in this test needs.
const wsUpgrade = () => 'GET /api/reach/attach HTTP/1.1\r\nHost: reach.invalid\r\n'
  + 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n'
  + `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n\r\n`;

// ---------------------------------------------------------------------------------------------
// Plain HTTP through the CONNECT stream reaches the UNBOUND app server (and not a TLS one).
// ---------------------------------------------------------------------------------------------

test('a plain HTTP GET over the CONNECT stream is answered 200 by the unbound app server', async (t) => {
  const seen = [];
  const appServer = buildAppServerLikeBoot((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('reach-app-server');
  });
  const wire = await connectThroughIngress(appServer);
  t.after(() => wire.close());

  wire.write(GET_HEALTH);
  await wire.response.ended;

  const raw = wire.response.bytes();
  assert.match(raw, /^HTTP\/1\.1 200 OK\r\n/, `the app server answered, not empty: ${JSON.stringify(raw)}`);
  assert.match(raw, /reach-app-server/, 'the app server body came back through the tunnel');
  assert.deepEqual(seen, ['/api/health'], 'the request reached the app server’s request handler');
});

test('base behaviour: the SAME request into the https listener comes back EMPTY — the live bug', async (t) => {
  const tlsErrors = [];
  const httpsListener = buildTlsListener((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('never reached');
  });
  // Node's TLS server reports the parse failure here; that is the evidence the plain-HTTP bytes really
  // arrived and were rejected by the TLS layer (rather than the tunnel silently dropping them).
  httpsListener.on('tlsClientError', (error) => tlsErrors.push(error));
  httpsListener.on('clientError', () => { /* expected: the same rejection surfaces here too */ });

  const wire = await connectThroughIngress(httpsListener);
  t.after(() => wire.close());

  wire.write(GET_HEALTH);
  await wire.response.ended;

  assert.equal(wire.response.bytes(), '', 'plain HTTP into a TLS listener yields "Empty reply from server"');
  assert.equal(tlsErrors.length >= 1, true, 'the TLS layer rejected the plain bytes it was handed');
});

// ---------------------------------------------------------------------------------------------
// A WebSocket upgrade over the CONNECT stream reaches the app server's 'upgrade' handler.
// ---------------------------------------------------------------------------------------------

test('an Upgrade request over the CONNECT stream reaches the app server’s upgrade handler', async (t) => {
  const upgrades = [];
  const appServer = buildAppServerLikeBoot((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('http-only');
  });
  // The handler server/init/08.js attaches to the app server (stateSync._handleWebSocketUpgrade);
  // answering with the 101 handshake is what proves the socket is still the tunnel's.
  appServer.on('upgrade', (req, socket, head) => {
    upgrades.push({ url: req.url, upgrade: req.headers.upgrade, head: Buffer.isBuffer(head) });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  const wire = await connectThroughIngress(appServer);
  t.after(() => wire.close());

  wire.write(wsUpgrade());
  // The handshake is the causal barrier: an upgraded HTTP/1.1 connection never ends, so waiting on
  // 'end' here would hang. Wait for the handler and the bytes it wrote.
  await once(wire.stream, 'data');

  assert.deepEqual(upgrades, [{ url: '/api/reach/attach', upgrade: 'websocket', head: true }],
    'the tunnelled upgrade reached the app server’s upgrade handler');
  assert.match(wire.response.bytes(), /^HTTP\/1\.1 101 Switching Protocols\r\n/,
    'the 101 handshake came back through the CONNECT stream');
});

// ---------------------------------------------------------------------------------------------
// The boot wiring itself — the app server exists, is an ingress target, and is unbound.
// ---------------------------------------------------------------------------------------------

test('boot creates the unbound app server, attaches the upgrade handler and dials the uplink through it', () => {
  const mask = (entry) => maskStringsAndComments(readLogicalSource(entry, { root: CTM_DIR }));

  // server/init/06.js: the ONE app server, sharing the listener's request handler.
  const init06 = mask(path.join('server', 'init', '06.js'));
  assert.match(init06, /S\._reachAppServer\s*=\s*http\.createServer\(S\._ledgeredHttpHandler\)/,
    'server/init/06.js creates S._reachAppServer from the ledgered handler');
  assert.equal(/S\._reachAppServer\.listen\(/.test(init06), false,
    'the app server is never listen()ed — it only ever receives emit(\'connection\')');

  // server/init/08.js: the same upgrade handler the listeners get, or a tunnelled WS is unanswered.
  // The masked source blanks the event-name literal, so the match is on the call shape alone.
  const init08 = mask(path.join('server', 'init', '08.js'));
  // Off-LAN peer path: the handler is the SAME one
  // the listeners get — `stateSync._handleWebSocketUpgrade` wrapped once by lib/peer-tunnel.js so the signed
  // tunnel route is answered first; every other upgrade falls through to it unchanged.
  assert.match(init08, /const _peerTunnelUpgrade = require\([^)]*\)\.wrapUpgradeHandler\(stateSync\._handleWebSocketUpgrade\b/,
    'server/init/08.js wraps the WebSocket upgrade handler with the peer tunnel route');
  assert.match(init08, /S\._reachAppServer\.on\([^,)]*,\s*_peerTunnelUpgrade\s*\)/,
    'server/init/08.js attaches the WebSocket upgrade handler to the app server');

  // lib/pool-uplink-boot.js + lib/api/reach.js: the ingress target the dialers are built with.
  const uplinkBoot = mask(path.join('lib', 'pool-uplink-boot.js'));
  assert.match(uplinkBoot, /httpServer:\s*ingressTarget/,
    'the pool uplink dialer is built with the ingress target');
  assert.match(uplinkBoot, /const ingressTarget = S\._reachAppServer/,
    'that target is the app server, with the listener only as its fallback');

  const reachApi = mask(path.join('lib', 'api', 'reach.js'));
  assert.match(reachApi, /_dialerHttpServer = appServer \|\| list\[0\] \|\| null/,
    'lib/api/reach.js boot() prefers the app server over the first listener');
});
