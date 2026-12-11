'use strict';

// @test-inputs: ../server.js ../lib/transport-security.js ../lib/tunnel-egress-ledger.js ../lib/tunnel-ws-compression.js ../tests/helpers/server-fixture.js ../server/

// The deployed Dev Tunnel delivers a request
// on a LOOPBACK socket with `Host: localhost:<port>` and the tunnel named only in
// `x-forwarded-host`. This boots the REAL server and sends that shape, so the three gates that
// used to test `req.headers.host` (HTTP ledger, WS ledger, permessage-deflate admission) are
// exercised end to end instead of only in unit space:
//   (a) forwarded-shaped GET   -> counted as tunnel traffic, Host class 'loopback'
//   (b) public-Host GET        -> counted as tunnel traffic, Host class 'public'
//   (c) plain loopback GET     -> NEVER counted (local traffic stays out of the ledger)
//   + a WebSocket upgrade shaped like (a) negotiates permessage-deflate; shaped like (c) does not.
//
// The WS half mints its ticket THROUGH the tunnel shape: a ws ticket is bound to
// `requestOrigin(req)` (`x-forwarded-proto` + `x-forwarded-host`), so a tunnel-shaped upgrade can
// only authenticate against a tunnel-shaped mint — exactly how the phone does it, and the reason
// the old Host-gated gates never saw a real tunnel request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');

// A managed-tunnel-shaped host: the production classifier (lib/transport-security.js
// isManagedHttpsTunnelHost) decides kind==='tunnel' from a `*.devtunnels.ms` suffix, so the
// synthetic host must keep that public service suffix to exercise the tunnel branch.
const TUNNEL_HOST = 'example-tunnel.usw2.devtunnels.ms';

// Raw HTTP so the caller owns Host and the forwarded headers exactly (fetch() refuses to set them).
function rawRequest(baseUrl, requestPath, { method = 'GET', headers = {} } = {}) {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: target.hostname,
      port: Number(target.port),
      method,
      path: requestPath,
      headers,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
    request.end();
  });
}

async function readHealth(baseUrl) {
  const response = await rawRequest(baseUrl, '/api/setup/connection-health', {
    headers: { host: new URL(baseUrl).host, accept: 'application/json' },
  });
  assert.equal(response.status, 200, response.text.slice(0, 400));
  return JSON.parse(response.text);
}

// The connection-health payload is cached for 10s (server.js `_pairingHealthCache`), so a
// sequence of reads needs the test-diagnostics cache reset between them.
async function clearHealthCache(baseUrl) {
  const response = await rawRequest(baseUrl, '/api/diagnostics/test/pairable-origins', {
    method: 'DELETE',
    headers: { host: new URL(baseUrl).host },
  });
  assert.equal(response.status, 200, `cache reset refused: ${response.status} ${response.text.slice(0, 200)}`);
}

function requestCounts(health, cls) {
  return Number(health?.tunnel_egress?.by_class?.[cls]?.requests) || 0;
}

// Bounded socket waits: waitFor's default in a test file is 90% of the TIER budget (810s for
// e2e), so a handshake that never lands would park this file for 13.5 minutes instead of
// failing with a label.
const WS_OPEN_TIMEOUT_MS = 30_000;

async function openSocket(port, headers, protocols) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, protocols, { headers });
  const state = { extensions: '', failure: null, hello: null, closeCode: null };
  ws.once('upgrade', (response) => { state.extensions = String(response.headers['sec-websocket-extensions'] || ''); });
  // An accepted ticket is answered with the server's `hello`; a refused one with a 4xxx close.
  ws.once('message', (raw) => { try { const m = JSON.parse(String(raw)); if (m.type === 'hello') state.hello = m; } catch { /* expected: a non-JSON frame is not the hello */ } });
  ws.once('close', (code) => { state.closeCode = code; });
  ws.once('error', (error) => { state.failure = state.failure || error; });
  // A refused ticket is NOT an 'error': the handshake succeeds and the server then closes with an
  // application code (4001 ws_ticket_origin_mismatch). Without this the wait would poll a CLOSED
  // socket until the deadline instead of reporting the refusal.
  let closeInfo = '';
  ws.once('close', (code, reason) => { closeInfo = `${code} ${String(reason || '')}`.trim(); });
  try {
    await waitFor(() => {
      if (ws.readyState === WebSocket.OPEN) return true;
      if (state.failure) throw state.failure;
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        throw new Error(`ws closed before open on :${port}${closeInfo ? ` (${closeInfo})` : ''}`);
      }
      return false;
    }, { intervalMs: 25, timeoutMs: WS_OPEN_TIMEOUT_MS, label: `ws open :${port}` });
  } catch (error) {
    try { ws.terminate(); } catch { /* expected: already gone — the open failure is the verdict */ }
    throw error;
  }
  return { ws, state };
}

// The WS request is counted at track time (before the handshake completes), but the socket must
// still be gone before the server stops so the file's event loop drains.
async function closeSocket(ws) {
  if (!ws || ws.readyState === WebSocket.CLOSED) return;
  ws.close();
  await waitFor(() => ws.readyState === WebSocket.CLOSED, { label: 'socket close handshake' })
    .catch(() => { /* expected: a peer that never answers the close frame is terminated below */ });
  try { ws.terminate(); } catch { /* expected: already closed — nothing left to tear down */ }
}

test('the real server counts forwarded-shaped traffic and keeps local traffic out', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tunnel-classification-'));
  const server = await startServer({
    dataDir,
    env: (port, url) => ({
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
      CTM_ALLOWED_ORIGINS: url,
      CTM_AUTH_TEST_TOKENS: JSON.stringify({ [`phone-token-${port}`]: { label: 'test-phone', scopes: ['read'] } }),
      // The test-diagnostics guard (CTM_TEST_DIAGNOSTICS + a non-primary DEV_CTM_PORT) is what
      // lets this test reset the 10s connection-health cache between reads.
      CTM_TEST_DIAGNOSTICS: '1',
      DEV_CTM_PORT: String(port),
    }),
  });
  const baseUrl = server.url;
  const loopbackHost = `localhost:${server.port}`;
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // --- baseline: nothing tunnel-shaped has arrived yet -------------------------------------
  const baseline = await readHealth(baseUrl);
  const baselineWitness = baseline.tunnel_egress.witness.length;
  assert.equal(baseline.tunnel_egress.host_header_observed, 'none',
    `no tunnel-shaped request yet: ${JSON.stringify(baseline.tunnel_egress.witness)}`);
  assert.equal(baseline.tunnel_host_header_mismatch, false, 'no loopback witness -> no advisory');
  assert.equal(baseline.tunnel_host_header_note, '');

  // --- (a) the PRODUCTION shape: loopback socket, Host localhost, tunnel in x-forwarded-host --
  const forwarded = await rawRequest(baseUrl, '/m/manifest.json', {
    headers: {
      host: loopbackHost,
      'x-forwarded-host': TUNNEL_HOST,
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.9',
    },
  });
  assert.equal(forwarded.status, 200, forwarded.text.slice(0, 400));

  await clearHealthCache(baseUrl);
  const afterA = await readHealth(baseUrl);
  assert.equal(afterA.tunnel_egress.host_header_observed, 'loopback',
    `(a) alone must be witnessed as a loopback Host: ${JSON.stringify(afterA.tunnel_egress.witness)}`);
  assert.equal(afterA.tunnel_egress.witness.length, baselineWitness + 1);
  assert.deepEqual(afterA.tunnel_egress.witness[afterA.tunnel_egress.witness.length - 1], {
    at: afterA.tunnel_egress.witness[afterA.tunnel_egress.witness.length - 1].at,
    kind: 'tunnel',
    hostSeen: 'loopback',
    xfh: true,
    proto: 'https',
    cls: 'static',
  });
  assert.equal(requestCounts(afterA, 'static'), requestCounts(baseline, 'static') + 1,
    '(a) is counted through the forwarded-header classification');
  assert.equal(afterA.tunnel_host_header_mismatch, false,
    'this hermetic server runs no managed tunnel, so even a loopback witness is not a mismatch');

  // --- (b) the tunnel Host IS the direct Host (the shape the old gate assumed) ---------------
  // `/m/` is the mobile shell entry: 200 without credentials, and its own route class.
  const publicHost = await rawRequest(baseUrl, '/m/', { headers: { host: TUNNEL_HOST } });
  assert.equal(publicHost.status, 200, publicHost.text.slice(0, 400));
  // --- (c) plain on-box traffic: never counted ----------------------------------------------
  // `/favicon.ico` needs no credentials and is NOT a route class of its own ('other'), so its
  // absence from by_class is proof the local request never reached the ledger at all.
  const localOnly = await rawRequest(baseUrl, '/favicon.ico', {
    headers: { host: `127.0.0.1:${server.port}` },
  });
  assert.equal(localOnly.status, 200, localOnly.text.slice(0, 400));

  await clearHealthCache(baseUrl);
  const afterC = await readHealth(baseUrl);
  assert.equal(requestCounts(afterC, 'm-html'), requestCounts(afterA, 'm-html') + 1, '(b) is counted');
  assert.deepEqual(Object.keys(afterC.tunnel_egress.by_class).sort(), ['m-html', 'static'],
    `only (a) and (b) may be counted: ${JSON.stringify(afterC.tunnel_egress.by_class)}`);
  assert.equal('other' in afterC.tunnel_egress.by_class, false,
    '(c) must NOT be counted at all (local traffic stays out of the ledger)');
  assert.equal(requestCounts(afterC, 'static'), requestCounts(afterA, 'static'), '(c) adds nothing to (a)\'s class');
  assert.equal(afterC.tunnel_egress.witness.length, afterA.tunnel_egress.witness.length + 1,
    'only (b) is witnessed; (c) is not');
  // One loopback witness and one public witness: no majority, and a tie reports
  // 'other' rather than flipping a coin between the two tunnel shapes.
  assert.equal(afterC.tunnel_egress.host_header_observed, 'other',
    JSON.stringify(afterC.tunnel_egress.witness));
});

test('permessage-deflate is negotiated for the forwarded shape and refused for local', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tunnel-deflate-'));
  const tunnelOrigin = `https://${TUNNEL_HOST}`;
  const server = await startServer({
    dataDir,
    env: (port, url) => ({
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
      // The tunnel origin is an allowed browser origin (the phone loads the app from it).
      CTM_ALLOWED_ORIGINS: `${url},${tunnelOrigin}`,
      CTM_AUTH_TEST_TOKENS: JSON.stringify({ [`phone-token-${port}`]: { label: 'test-phone', scopes: ['read'] } }),
      CTM_TEST_DIAGNOSTICS: '1',
      DEV_CTM_PORT: String(port),
    }),
  });
  const baseUrl = server.url;
  const token = `phone-token-${server.port}`;
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // A ws ticket is bound to `requestOrigin(req)`, so the tunnel shape must mint its OWN ticket
  // through the tunnel shape — that is the deployed flow, and it is why the Host-gated predicates
  // never saw a real tunnel request in the first place.
  const forwardedShape = {
    host: `localhost:${server.port}`,
    origin: tunnelOrigin,
    'x-ctm-test-remote': '1',
    'x-forwarded-host': TUNNEL_HOST,
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.9',
  };
  const mintTicket = async (headers) => {
    const response = await rawRequest(baseUrl, '/api/auth/ws-ticket', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    });
    assert.equal(response.status, 200, response.text.slice(0, 400));
    const ticket = JSON.parse(response.text).ticket;
    assert.match(ticket, /^[A-Za-z0-9_-]+$/);
    return ticket;
  };
  const protocolsFor = (ticket) => ['ctm-ws-ticket', `ctm-ticket.${ticket}`];

  // (a) forwarded shape: the deflate offer must SURVIVE into the 101 response.
  const forwarded = await openSocket(server.port, forwardedShape, protocolsFor(await mintTicket(forwardedShape)));
  assert.match(forwarded.state.extensions, /permessage-deflate/, 'the tunnel socket negotiates compression');
  // The 101 lands before the ticket decision: an accepted ticket is answered with `hello`, a
  // refused one with a 4001 close — wait for whichever the server sends, never a fixed delay.
  await waitFor(() => forwarded.state.hello !== null || forwarded.state.closeCode !== null, { intervalMs: 25, timeoutMs: WS_OPEN_TIMEOUT_MS, label: 'ticket decision (hello or close)' });
  assert.equal(forwarded.state.closeCode, null, `the tunnelled socket stays open (ticket accepted); close=${forwarded.state.closeCode}`);
  assert.equal(forwarded.ws.readyState, WebSocket.OPEN, 'the tunnelled socket stays open (ticket accepted)');
  await closeSocket(forwarded.ws);

  // (c) plain loopback: the offer is deleted before the handshake, so it is never negotiated.
  const localShape = { host: `127.0.0.1:${server.port}`, origin: baseUrl, 'x-ctm-test-remote': '1' };
  const local = await openSocket(server.port, localShape, protocolsFor(await mintTicket(localShape)));
  assert.equal(/permessage-deflate/.test(local.state.extensions), false,
    `local socket must not negotiate compression (got "${local.state.extensions}")`);
  await closeSocket(local.ws);

  // The tunnel-shaped mint and upgrade are counted; the on-box pair is not.
  await clearHealthCache(baseUrl);
  const health = await readHealth(baseUrl);
  assert.deepEqual(Object.keys(health.tunnel_egress.by_class).sort(), ['api:auth', 'ws'],
    `only the tunnel-shaped traffic is counted: ${JSON.stringify(health.tunnel_egress.by_class)}`);
  assert.equal(requestCounts(health, 'ws'), 1, JSON.stringify(health.tunnel_egress.by_class));
  assert.equal(requestCounts(health, 'api:auth'), 1, 'the tunnel-shaped ticket mint is counted too');
  assert.equal('fwd:ws' in health.tunnel_egress.by_class, false,
    'a loopback Host + tunnel forwarded headers classifies as a managed tunnel, not a bare relay');
  const wsWitness = health.tunnel_egress.witness.filter((entry) => entry.cls === 'ws');
  assert.equal(wsWitness.length, 1, JSON.stringify(health.tunnel_egress.witness));
  assert.equal(wsWitness[0].hostSeen, 'loopback');
  assert.equal(health.tunnel_egress.host_header_observed, 'loopback');
});
