'use strict';

// Mode 2 (outbound-only-pool-member): an
// outbound-only MEMBER dials its COORDINATOR from OUTSIDE the home LAN. The coordinator's row on the
// member carries a dead LAN-like address FIRST (the LAN listener the join recorded) and the
// coordinator's off-LAN RELAY ORIGIN last. This file proves the WALK: with the LAN candidate
// black-holed, the SHIPPED dial loop (`lib/reach-dialer.js`) spends one bounded handshake, backs off,
// dials the next candidate, and comes up on the relay origin — over REAL sockets, no injected
// transport.
//
// TOPOLOGY (one process, three real endpoints on 127.0.0.1 — no child process, nothing in-tree):
//
//   dead-1  a BLACK-HOLE listener: it accepts the TCP connection and never answers, so the WS opening
//           handshake hangs until the dial's own `handshakeTimeout` fires (the mode-2 LAN candidate).
//   dead-2  a CLOSED port: the dial is refused immediately (TCP RST) — the second dead candidate.
//   relay   a real `ws` server standing in for the coordinator's RELAY ORIGIN (the local origin that
//           fronts the real coordinator). It completes the upgrade, so the loop links.
//
// The dial loop is the production `createReachDialer` verbatim; the only test departure is the
// per-candidate `handshakeTimeout` (1.2 s instead of the 10 s `REACH_DIAL_HANDSHAKE_MS`) so the walk
// is measured in seconds, not in tens. `REACH_DIAL_HANDSHAKE_MS` itself is pinned below, so the
// production bound is asserted, not just the shortened one.
//
// Tier: integration. Real sockets on ephemeral 127.0.0.1 ports (H-8: no fixed-port probe).

// @test-inputs: ../lib/reach-dialer.js ../lib/member-dial-candidates.js

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');

const WebSocket = require('ws');
const { WebSocketServer } = require('ws');

const { waitFor } = require('../../../tools/wait-for');
const { createReachDialer, REACH_DIAL_HANDSHAKE_MS } = require('../lib/reach-dialer');
const dial = require('../lib/member-dial-candidates');

// The shortened per-candidate bound. The walk is what is measured; its LENGTH is a scale, not the fact.
const HANDSHAKE_MS = 1200;
// Full jitter is pinned to 0, so every backoff is exactly BACKOFF_MIN_MS (1 s).
const TEST_STEP_BUDGET_MS = 30000; // generous: 2 dead candidates ≈ 1.2 s hang + 1 s backoff each

const sockets = new Set();
const servers = [];
function trackSocket(socket) {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  return socket;
}

/** dead-1: accept and never answer, so the WS opening handshake hangs out its own deadline. */
function startBlackHole() {
  const server = net.createServer((socket) => { trackSocket(socket); /* hold it open, say nothing */ });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** dead-2: a port with no listener — a dial is refused (`ECONNREFUSED`) at once. */
function freeClosedPort() {
  const server = net.createServer();
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/** relay: the fake RELAY ORIGIN in front of the coordinator — it completes the attach upgrade. */
function startRelayOrigin() {
  const server = http.createServer((req, res) => {
    // The reach dial only needs the WS upgrade; a plain request is a 404 the dial never reads.
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    trackSocket(socket);
    wss.handleUpgrade(req, socket, head, (ws) => { trackSocket(ws); /* keep it: a live attach */ });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server, wss, port: server.address().port, origin: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

/** Every url the dial loop really opened, in order. */
const dialed = [];
class RecordingWebSocket extends WebSocket {
  constructor(url, options) {
    dialed.push(url);
    super(url, options);
  }
}

after(async () => {
  for (const socket of sockets) { try { socket.destroy(); } catch { /* expected: best-effort teardown */ } }
  for (const server of servers) {
    try { if (server.closeAllConnections) server.closeAllConnections(); } catch { /* expected: not a ws/http server */ }
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

const makeGrantStore = (record) => ({
  get: (id) => (String(id) === record.grantId ? record : null),
  list: () => [record],
  markOrphaned() {},
  flush: () => Promise.resolve(),
});

const attachOf = (base) => `${String(base).replace(/^http/i, 'ws')}/api/reach/attach`;

test('the production per-candidate bound is 10 s (the shortened test bound is a scale, not the fact)', () => {
  assert.equal(REACH_DIAL_HANDSHAKE_MS, 10000, 'REACH_DIAL_HANDSHAKE_MS bounds each candidate');
});

test('a black-holed LAN candidate falls through to the relay origin, which links (real sockets)', async () => {
  dialed.length = 0;
  const blackHole = await startBlackHole();
  const refusedPort = await freeClosedPort();
  const relay = await startRelayOrigin();

  const deadLanUrl = `http://127.0.0.1:${blackHole.port}`;       // hangs
  const deadRefusedUrl = `http://127.0.0.1:${refusedPort}`;      // refused
  const relayUrl = relay.origin;                                  // links
  const record = {
    grantId: 'offlan-real',
    attachToken: 'ctmattach1_offlan.real-secret',
    revokedAt: null,
    orphanedAt: null,
    expiresAt: null,
    urls: [deadLanUrl, deadRefusedUrl, relayUrl],
  };
  const dialer = createReachDialer({
    grants: makeGrantStore(record),
    WebSocketImpl: RecordingWebSocket,
    // The dial wraps and "serves" the socket in the same tick; the transport is what is measured, so a
    // pass-through wrapper and a no-op link stand in for the h2c serve.
    createWebSocketStream: (ws) => ws,
    serveLink: () => ({ close() {} }),
    handshakeTimeoutMs: HANDSHAKE_MS,
    random: () => 0, // no jitter: every backoff is exactly BACKOFF_MIN_MS
  });

  const startedAt = Date.now();
  assert.equal(dialer.kick(record.grantId), true, 'the loop starts');

  const live = await waitFor(() => {
    const row = dialer.status()[0];
    return row && row.state === 'connected' ? row : false;
  }, { timeoutMs: TEST_STEP_BUDGET_MS, intervalMs: 50, label: 'the member links at the relay origin' });
  const elapsedMs = Date.now() - startedAt;

  // The WALK order: the dead LAN candidate first, the refused one next, the relay origin last.
  assert.deepEqual(dialed, [
    attachOf(deadLanUrl), attachOf(deadRefusedUrl), attachOf(relayUrl),
  ], 'the loop dialled each candidate once, in roster order');

  // It LINKED, and on the relay origin — the off-LAN candidate — not on the dead LAN address.
  assert.equal(live.state, 'connected', 'the member linked');
  assert.equal(live.url, attachOf(relayUrl), 'the live attach is the relay origin');
  assert.equal(live.lastError, null, 'a live loop carries no error');
  assert.match(live.remote, /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1):\d+$/, 'the row names the REAL peer address:port of the attached socket');

  // Timing, loosely: the black hole really hung (the handshake bound was paid), and the walk finished
  // well inside the two-dead-candidate budget (each dead candidate ≈ handshake + one 1 s backoff).
  assert.ok(elapsedMs >= HANDSHAKE_MS,
    `the black-holed candidate spent its handshake bound (elapsed ${elapsedMs} ms)`);
  assert.ok(elapsedMs < TEST_STEP_BUDGET_MS,
    `the walk to the relay origin finished inside the budget (elapsed ${elapsedMs} ms)`);
  process.stdout.write(`# off-LAN walk: 2 dead candidates → relay origin linked in ${elapsedMs} ms\n`);

  dialer.stop();
});

test('the off-LAN candidate is the coordinator relay origin the member row names (the plan shape)', () => {
  // The member's stored coordinator row: dead LAN-like urls FIRST, its advertised relay origin LAST.
  const row = {
    instanceId: 'ctm-coordinator-3456',
    url: 'https://192.0.2.1:3466',
    urls: ['https://192.0.2.1:3466', 'https://192.0.2.1:3467', 'https://c.r.example.test'],
    peer: { memberKey: 'k', relayOrigins: ['https://c.r.example.test'] },
  };
  // No pinned LAN fingerprint ⇒ the relay candidate survives `bootstrap:true`. A pinned row needs
  // the uplink plan's `keepRelayWhenPinned` opt-in (the deferred wiring noted in the report).
  const urls = dial.applicationDialUrlsOf(row, { aliasOrigin: '', bootstrap: true });
  assert.deepEqual(urls, [
    'https://192.0.2.1:3466', 'https://192.0.2.1:3467', 'https://c.r.example.test',
  ], 'the relay origin is the LAST dial candidate — the address that works off the LAN');
});
