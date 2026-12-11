'use strict';

// Reverse reach transport primitives: H-side ingress (lib/reach-ingress.js),
// the h2c-over-WebSocket transport, the reach trust mark and the
// core-only rule.
//
// Clock-free by construction: no sleeps, no elapsed-time budgets, no per-test
// timeouts. Reads and waits are event promises or the
// repo waitFor. Every listener is on 127.0.0.1 port 0 and every server is closed
// by the harness; ports 3456/3457 are never touched.
//
// Topology:
//   B — an http.Server with a WebSocketServer at /api/reach/attach, an h2c CLIENT
//       over its side of the WebSocket, and an egress net.Server on 127.0.0.1:0
//       where every accepted TCP socket opens one `CONNECT` stream.
//   H — an http.Server that never listens, served by `serveLink` over its side of
//       the WebSocket H dialed, plus a raw-emit variant.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const http2 = require('node:http2');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { WebSocket, WebSocketServer, createWebSocketStream } = require('ws');
const { waitFor } = require('../../../tools/wait-for');
const { REACH_INGRESS, reachIngressOf, serveLink } = require('../lib/reach-ingress');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

const LINK_ID = 'link-r1';
const GRANT_ID = 'grant-r1';

// 1 MiB of non-uniform bytes: a zero-fill bug cannot survive the sha256.
const BIG = Buffer.allocUnsafe(1 << 20);
for (let i = 0; i < BIG.length; i += 1) BIG[i] = (i * 31 + 7) & 0xff;
const BIG_SHA = crypto.createHash('sha256').update(BIG).digest('hex');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * One B↔H link. `mode: 'raw'` emits the un-wrapped `Http2Stream` into H's app
 * server (the deliberate negative case); `wrapAfterOpen` models a caller
 * that creates the WebSocket stream late (the deliberate negative case).
 */
async function startHarness({ mode = 'plain', wrapAfterOpen = false, withWs = true } = {}) {
  const events = [];
  const seen = [];
  const sockets = new Set();
  const connectErrors = [];
  const egressStreams = [];
  let rawEmitError = null;

  // ---- H: the app server, never listened on TCP ----
  const hApp = http.createServer((req, res) => {
    seen.push({
      url: req.url,
      ingress: reachIngressOf(req),
      markOnSocket: req.socket?.[REACH_INGRESS] ?? null,
      remoteAddress: req.socket.remoteAddress ?? null,
    });
    if (req.url === '/big') { res.end(BIG); return; }
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  if (withWs) {
    const appWss = new WebSocketServer({ server: hApp });
    appWss.on('connection', (ws) => { ws.on('message', (m) => ws.send(`echo:${m}`)); });
  }

  // ---- B: accepts the attach WebSocket, runs the h2c client, exposes egress ----
  const bServer = http.createServer();
  const bWss = new WebSocketServer({ server: bServer, path: '/api/reach/attach' });
  let session = null;
  const sessionReady = new Promise((resolve) => {
    bWss.on('connection', (ws) => {
      const duplex = createWebSocketStream(ws);
      // B writes its HTTP/2 preface the moment it accepts.
      session = http2.connect('http://reach.invalid', { createConnection: () => duplex });
      events.push('b-preface');
      // Ready = the session is up, or the peer refused it (GOAWAY/close): both are
      // real states a caller can observe, and neither may hang the harness.
      let settled = false;
      const settle = () => { if (!settled) { settled = true; resolve(session); } };
      session.on('connect', settle);
      session.on('goaway', settle);
      session.on('close', settle);
      session.on('error', () => { /* teardown path; callers observe 'close' */ });
    });
  });
  await new Promise((resolve) => bServer.listen(0, '127.0.0.1', resolve));

  // ---- H dials out (H is the outbound-only machine) ----
  const hws = new WebSocket(`ws://127.0.0.1:${bServer.address().port}/api/reach/attach`);
  hws.on('error', () => { /* teardown path */ });
  const hOpen = once(hws, 'open');
  hws.on('open', () => events.push('h-open'));
  // B's HTTP/2 client preface, observed at H as the first ws message. Registered
  // before 'open' resolves because B writes the preface in the same turn the
  // handshake completes.
  let prefaceSeen;
  const hPreface = new Promise((resolve) => { prefaceSeen = resolve; });
  hws.once('message', (data) => prefaceSeen(data));
  let hDuplex = null;
  if (wrapAfterOpen) {
    // Deterministic rehearsal of the late wrap: wait until B's preface has already
    // been DELIVERED as a ws message — with no stream attached it is dropped, exactly
    // as a wrapper created after 'open' loses it.
    await hOpen;
    events.push(`h-preface-dropped:${(await hPreface).subarray(0, 4).toString('latin1')}`);
    hDuplex = createWebSocketStream(hws);
  } else {
    // Wrap SYNCHRONOUSLY at construction, before 'open'.
    hDuplex = createWebSocketStream(hws);
  }
  hDuplex.on('error', () => { /* teardown path */ });

  let link = null;
  let rawH2 = null;
  if (mode === 'raw') {
    rawH2 = http2.createServer({ settings: { maxConcurrentStreams: 512 } });
    rawH2.on('session', (s) => s.on('error', () => { /* teardown path */ }));
    rawH2.on('stream', (stream, headers) => {
      if (headers[':method'] !== 'CONNECT') { stream.respond({ ':status': 405 }); stream.end(); return; }
      stream.respond({ ':status': 200 });
      try {
        hApp.emit('connection', stream); // deliberately NOT wrapped
      } catch (err) {
        rawEmitError = err;
      }
    });
    rawH2.emit('connection', hDuplex);
  } else {
    link = serveLink({ duplex: hDuplex, httpServer: hApp, linkId: LINK_ID, grantId: GRANT_ID });
  }

  await hOpen;
  await sessionReady;

  // ---- B's egress port: every TCP connection becomes one CONNECT stream ----
  const egress = net.createServer((clientSocket) => {
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    clientSocket.on('error', () => { /* client-side reset is the failure mode under test */ });
    let stream;
    try {
      stream = session.request({ ':method': 'CONNECT', ':authority': 'reach.invalid:80' });
    } catch (err) {
      connectErrors.push(err.code || err.message); // session gone or refused by maxConcurrentStreams
      clientSocket.destroy(err);
      return;
    }
    stream.on('error', () => clientSocket.destroy());
    stream.on('close', () => clientSocket.destroy());
    stream.on('response', () => { clientSocket.pipe(stream); stream.pipe(clientSocket); });
    clientSocket.on('close', () => { if (!stream.closed) stream.close(); }); // the tunnel's end frees its stream
    egressStreams.push(stream);
  });
  await new Promise((resolve) => egress.listen(0, '127.0.0.1', resolve));

  async function stop() {
    for (const s of sockets) s.destroy();
    sockets.clear();
    await new Promise((resolve) => egress.close(() => resolve()));
    for (const client of bWss.clients) client.terminate();
    hws.terminate();
    if (link) link.close();
    if (rawH2) rawH2.close();
    if (session && !session.destroyed) session.destroy();
    bWss.close();
    bServer.closeAllConnections?.();
    await new Promise((resolve) => bServer.close(() => resolve()));
    hApp.closeAllConnections?.();
    hApp.close();
    await waitFor(() => hws.readyState === WebSocket.CLOSED, { label: 'H ws closed' });
  }

  return {
    base: `http://127.0.0.1:${egress.address().port}`,
    egressPort: egress.address().port,
    events,
    seen,
    session,
    link,
    hApp,
    connectErrors,
    egressStreams,
    rawEmitError: () => rawEmitError,
    stop,
  };
}

async function withHarness(options, fn) {
  const harness = await startHarness(options);
  try { return await fn(harness); } finally { await harness.stop(); }
}

// One raw HTTP/1.1 request over a fresh TCP connection to B's egress port.
// `firstData` is registered before the write, so the first response byte is never missed.
function rawRequest(port, urlPath) {
  const sock = net.connect({ host: '127.0.0.1', port });
  const record = { sock, chunks: [], closed: false, error: null };
  sock.on('data', (chunk) => record.chunks.push(chunk));
  sock.on('error', (err) => { record.error = err.code || err.message; });
  sock.on('close', () => { record.closed = true; });
  record.firstData = once(sock, 'data');
  sock.write(`GET ${urlPath} HTTP/1.1\r\nHost: reach.invalid\r\nConnection: keep-alive\r\n\r\n`);
  return record;
}

test('fetch, 1 MiB byte-exact, 50 parallel, WS upgrade echo, and the reach mark', async () => {
  await withHarness({}, async ({ base, seen, link }) => {
    const json = await (await fetch(`${base}/api/reach/hello`)).json();
    assert.deepEqual(json, { ok: true, url: '/api/reach/hello' });

    const big = Buffer.from(await (await fetch(`${base}/big`)).arrayBuffer());
    assert.equal(big.length, 1 << 20);
    assert.equal(sha256(big), BIG_SHA, '1 MiB body is byte-exact');

    const parallel = await Promise.all(
      Array.from({ length: 50 }, (_, i) => fetch(`${base}/p${i}`).then((r) => r.json())),
    );
    assert.equal(parallel.length, 50);
    assert.ok(parallel.every((p) => p.ok === true), 'all 50 parallel fetches succeeded');

    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    const echo = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send('hi'));
      ws.on('message', (m) => resolve(String(m)));
      ws.on('error', reject);
    });
    ws.close();
    assert.equal(echo, 'echo:hi');

    await waitFor(() => seen.length >= 52, { label: 'all reach requests reached H' });
    // `serveLink` mints
    // ONE `linkInstanceId` per uplink connection and stamps it into the frozen mark of
    // every CONNECT stream that connection carried, so the record is
    // `{ linkId, grantId, linkInstanceId }` — never a two-field shape. Pin both the
    // 32-hex shape and the exact id this link exposed.
    assert.match(link.linkInstanceId, /^[0-9a-f]{32}$/, 'the link minted a 16-byte hex instance id');
    for (const entry of seen) {
      assert.deepEqual(entry.ingress,
        { linkId: LINK_ID, grantId: GRANT_ID, linkInstanceId: link.linkInstanceId },
        `reach ingress record on ${entry.url}`);
      assert.equal(entry.remoteAddress, null, `reach request ${entry.url} has no socket peer`);
    }
  });
});

test('B writes its preface before H\'s open; wrapping at construction still works', async () => {
  await withHarness({}, async ({ base, events }) => {
    const json = await (await fetch(`${base}/api/reach/json`)).json();
    assert.deepEqual(json, { ok: true, url: '/api/reach/json' });
    const bAt = events.indexOf('b-preface');
    const hAt = events.indexOf('h-open');
    assert.ok(bAt >= 0 && hAt >= 0, `both transport events observed: ${events.join(',')}`);
    assert.ok(bAt < hAt, `B writes the preface before H's open (${events.join(',')})`);
  });
});

test('negative: a WebSocket stream wrapped after \'open\' loses the preface and the fetch fails', async () => {
  await withHarness({ wrapAfterOpen: true }, async ({ base, events }) => {
    console.error(`[late wrap] ${events.join(' ')}`);
    assert.ok(events.some((entry) => entry.startsWith('h-preface-dropped:PRI ')),
      `B's HTTP/2 client preface was delivered and dropped before the late wrap (${events.join(' ')})`);
    await assert.rejects(
      () => fetch(`${base}/api/reach/late`),
      'fetch over a link whose wrapper missed B\'s preface must reject',
    );
  });
});

test('plainDuplex delivers real HTTP/1.1 bytes; the raw Http2Stream does not', async () => {
  await withHarness({}, async ({ egressPort }) => {
    const ok = rawRequest(egressPort, '/api/reach/raw-bytes');
    const [first] = await ok.firstData;
    assert.equal(first.subarray(0, 9).toString('latin1'), 'HTTP/1.1 ');
    ok.sock.destroy();
  });

  await withHarness({ mode: 'raw' }, async ({ egressPort, rawEmitError, seen }) => {
    const raw = rawRequest(egressPort, '/api/reach/raw-bytes');
    const outcome = await new Promise((resolve) => {
      raw.firstData.then(([chunk]) => resolve({ kind: 'data', chunk }), (err) => resolve({ kind: 'rejected', err }));
      raw.sock.once('close', () => resolve({ kind: 'close' }));
    });
    const prefix = outcome.kind === 'data' ? outcome.chunk.subarray(0, 9).toString('latin1') : '';
    // Node's fast path for stream-like sockets changes across releases: assert the
    // *rule* (the raw Http2Stream never produces a valid HTTP/1.1 response) and
    // record exactly what this Node observed.
    assert.notEqual(prefix, 'HTTP/1.1 ',
      `raw Http2Stream must not produce HTTP/1.1 bytes (observed: ${JSON.stringify(prefix)})`);
    assert.ok(seen.every((entry) => entry.ingress === null && entry.markOnSocket === null),
      'a connection emitted un-wrapped never carries the reach mark');
    const emitError = rawEmitError();
    console.error(`[raw] outcome=${outcome.kind} prefix=${JSON.stringify(prefix)} ` +
      `bytes=${outcome.kind === 'data' ? outcome.chunk.length : 0} ` +
      `emitError=${emitError ? emitError.code || emitError.message : 'none'} appRequests=${seen.length}`);
    raw.sock.destroy();
  });
});

test('the reach mark is never loopback, before the relay check', () => {
  const marked = {
    socket: { remoteAddress: '127.0.0.1', [Symbol.for('ctm.ingress.reach')]: { linkId: 'l', grantId: 'g' } },
    headers: { host: 'localhost' },
  };
  assert.equal(isLoopbackRequest(marked), false);

  const control = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost' },
  };
  assert.equal(isLoopbackRequest(control), true);
});

test('close() kills B\'s session and the next fetch rejects', async () => {
  await withHarness({}, async ({ base, session, link }) => {
    const before = await (await fetch(`${base}/api/reach/before`)).json();
    assert.deepEqual(before, { ok: true, url: '/api/reach/before' });

    const sessionClosed = once(session, 'close');
    link.close(1000, 'test teardown');
    await sessionClosed;

    await assert.rejects(() => fetch(`${base}/api/reach/after`),
      'the next fetch over the revoked link must reject');
  });
});

// Clock-free bound: run N turns of the event loop (no timer, no wall clock). A
// loopback round trip completes in a handful of turns; a stream the peer's
// maxConcurrentStreams refused delivers nothing, ever.
async function eventLoopTurns(n) {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('load: 512 concurrent CONNECT streams are served; the 513th is refused', async () => {
  await withHarness({}, async ({ egressPort, seen, session, egressStreams, connectErrors }) => {
    // H's SETTINGS arrive just after B's 'connect': wait for the frame, not a clock.
    await waitFor(() => session.remoteSettings.maxConcurrentStreams === 512,
      { label: 'H advertises maxConcurrentStreams 512' });

    const held = [];
    for (let i = 0; i < 512; i += 1) {
      const record = rawRequest(egressPort, `/api/reach/load-${i}`);
      held.push(record);
      const [first] = await record.firstData;
      assert.equal(first.subarray(0, 9).toString('latin1'), 'HTTP/1.1 ', `stream ${i} served`);
    }
    assert.equal(held.length, 512);
    await waitFor(() => seen.length >= 512, { label: '512 CONNECT streams reached H' });
    assert.equal(egressStreams.length, 512);
    assert.ok(egressStreams.every((stream) => stream.pending === false),
      'all 512 streams were sent (assigned a stream id) and held open');

    // The 513th, with all 512 slots exhausted. Observed on Node v25.2.1:
    // `session.request()` does NOT throw ERR_HTTP2_OUT_OF_STREAMS — the local session
    // holds the stream back (no HEADERS on the wire, no bytes, no error, no close),
    // and H never surfaces it to the app.
    const extra = rawRequest(egressPort, '/api/reach/load-513');
    await eventLoopTurns(200);
    const extraStream = egressStreams[512];
    console.error(`[513th] chunks=${extra.chunks.length} error=${extra.error} closed=${extra.closed} ` +
      `pending=${extraStream && extraStream.pending} id=${extraStream && extraStream.id} ` +
      `appRequests=${seen.length} connectErrors=${JSON.stringify(connectErrors)}`);

    assert.equal(extra.chunks.length, 0, 'the 513th stream delivered no bytes while the limit is exhausted');
    assert.equal(seen.length, 512, 'H never saw a 513th connection');
    assert.equal(extra.error, null, 'the refusal is silent at the TCP layer too');

    // Load-bearing proof that the 513th was refused *by the limit* and not merely
    // slow: free one slot and the held-back stream goes through.
    // Wait for the condition, not a turn count: under load the destroy -> stream close ->
    // queued-stream dispatch chain can outlast a fixed turn count.
    held[0].sock.destroy();
    await waitFor(() => seen.length >= 513 && extra.chunks.length > 0,
      { label: 'a freed slot lets the queued 513th stream reach H and be served' });
    assert.equal(seen.length, 513, 'a freed slot lets the 513th connection reach H');
    assert.ok(extra.chunks.length > 0, 'the queued 513th stream was served once a slot freed');
    assert.equal(extra.chunks[0].subarray(0, 9).toString('latin1'), 'HTTP/1.1 ');

    for (const record of held) record.sock.destroy();
    extra.sock.destroy();
  });
});

test('core-only: lib/reach-ingress.js requires no relay code', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'reach-ingress.js'), 'utf8');
  const requires = [...source.matchAll(/require\((['"`])([^'"`]+)\1\)/g)].map((m) => m[2]);
  assert.ok(requires.length > 0, 'the source still has at least one require to check');
  for (const specifier of requires) {
    assert.ok(!specifier.includes('ctm-relay') && !specifier.includes('relay-'),
      `reach-ingress must not require relay code: ${specifier}`);
    assert.ok(specifier.startsWith('node:') || specifier === 'stream' || specifier === 'http2',
      `reach-ingress is node built-ins only: ${specifier}`);
  }
});
