'use strict';

// The
// extracted streaming primitive, lib/peer-stream-forward.js, tested on its own.
//
// Hermetic by construction: a REAL `http.createServer` stub box on port 0 (so bytes, headers and
// aborts are observed on a real socket) and a real hub-side http server on port 0 whose handler is
// `streamForward` with an INJECTED peer credential, header allowlists and timer harness. Nothing here
// loads db.js / server.js, no fixed port is bound, no wall clock is read and no real `setTimeout` is
// used for synchronisation: every wait is an event (a response, a first data chunk, a socket close)
// and the injected deadline timer is fired by hand.
//
//   A 3 MiB random binary POST body reaches the stub byte-identical (sha256) and a 3 MiB
//          binary response comes back byte-identical.
//   `overrideResponseHeaders` output replaces a box header of the same name, matched
//          case-insensitively (the client sees ONE header, the override's value); a box `set-cookie`
//          never reaches the client.
//   A client that destroys its socket before the headers arrive aborts the upstream fetch —
//          the stub box observes its request aborted.
//   The headers deadline (injected timer, fired manually, default FORWARD_DEADLINE_MS)
//          calls refuse('timeout') and aborts the upstream fetch.
//   Load meta: 50 concurrent forwards, 5 clients destroying their sockets mid-flight —
//          the other 45 bodies byte-correct, the 5 upstream requests aborted, every server closed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const peer = require('../lib/peer-stream-forward');

const PEER_HEADERS = Object.freeze({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' });
// The session allowlists as the production caller passes them, plus the two review additions
// (RESPONSE_HEADERS) so the test can prove a same-name override replaces a copied header.
const REQUEST_HEADERS = peer.SESSION_REQUEST_HEADERS;
const RESPONSE_HEADERS = Object.freeze([...peer.SESSION_RESPONSE_HEADERS, 'content-security-policy', 'referrer-policy']);

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function stop(server) {
  if (!server || !server.listening) return Promise.resolve();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** The deadline timer is INJECTED and only ever fired by hand — no real time passes in this file. */
function timerHarness() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((t) => t.ms),
    fireAll: () => {
      for (const [id, timer] of [...timers.entries()]) { timers.delete(id); timer.fn(); }
    },
  };
}

/** A stub box: real server on port 0, its handler receives (req, res, state). */
async function startBox(handler) {
  const state = { requests: 0, errors: [] };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    try {
      handler(req, res, state);
    } catch (error) {
      state.errors.push(error);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('box handler threw');
    }
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}`, state };
}

/**
 * A real hub-side http server whose handler is `streamForward` with the caller's options. `optionsFor`
 * receives (req, url, timers) and returns the stream options; the harness supplies the refusal
 * callback (the shape a real caller owns) so the test can assert both the callback and the wire.
 */
async function startHub(optionsFor, timers = timerHarness()) {
  // `refusals` records every refuse(detail) call; `writes` counts the ones that actually reached the
  // wire (a client that already hung up has a destroyed res, so its refusal is silently dropped).
  const seen = { calls: 0, results: [], errors: [], refusals: [], writes: 0 };
  const server = http.createServer((req, res) => {
    seen.calls += 1;
    const url = new URL(req.url, 'http://127.0.0.1');
    const refuse = (detail) => {
      seen.refusals.push(detail);
      // The refusal body belongs to the caller; this is the session forwarder's shape.
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        seen.writes += 1;
        const body = JSON.stringify({ ok: false, code: 'machine_unreachable', detail });
        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Retry-After': '2' });
        res.end(body);
      }
      return true;
    };
    Promise.resolve()
      .then(() => peer.streamForward(req, res, { ...optionsFor(req, url, timers), refuse }))
      .then((handled) => { seen.results.push(handled); })
      .catch((error) => {
        seen.errors.push(error);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'hook_threw', error: String(error && error.message) }));
      });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}`, seen, timers };
}

/** The stream options for a forward to `box.url`: target built by the exported helper. */
function optionsFor(box, timers, extra = {}) {
  return (req, url) => ({
    targetUrl: peer.buildTargetUrl(box.url, url),
    peerHeaders: PEER_HEADERS,
    requestHeaders: REQUEST_HEADERS,
    responseHeaders: RESPONSE_HEADERS,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    ...extra,
  });
}

function callHub(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body === null ? undefined : body);
  });
}

function jsonOf(response) {
  return JSON.parse(response.body.toString('utf8'));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function collectBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function reply(res, status, buffer, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buffer.length), ...extraHeaders });
  res.end(buffer);
}

// ---------------------------------------------------------------------------------------------
// 3 MiB of binary, both directions
// ---------------------------------------------------------------------------------------------

test('a 3 MiB binary request body reaches the stub box byte-identical', async () => {
  const box = await startBox((req, res, state) => {
    state.headers = req.headers;
    collectBody(req).then((body) => {
      state.body = body;
      reply(res, 200, Buffer.from(JSON.stringify({ ok: true, size: body.length })));
    });
  });
  const payload = crypto.randomBytes(3 * 1024 * 1024);
  const timers = timerHarness();
  const hub = await startHub(optionsFor(box, timers), timers);
  try {
    const response = await callHub(`${hub.url}/api/reviews/file?token=HUBTOKEN&path=a.js`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
        // Both of these belong to the FIRST hop and must never reach the box.
        Cookie: 'ctm_token=HUBTOKEN',
        Authorization: 'Bearer hub-device-token',
      },
      body: payload,
    });

    assert.equal(response.status, 200);
    assert.deepEqual(jsonOf(response), { ok: true, size: payload.length });
    assert.deepEqual(hub.seen.results, [true]);
    assert.equal(box.state.requests, 1);

    // Bytes: identical, whole, and the same length the browser sent.
    assert.equal(box.state.body.length, payload.length);
    assert.equal(sha256(box.state.body), sha256(payload));

    // The peer credential replaced the browser's; the cookie never crossed.
    assert.equal(box.state.headers.authorization, PEER_HEADERS.Authorization);
    assert.equal(box.state.headers['x-ctm-sync-peer'], PEER_HEADERS['X-CTM-Sync-Peer']);
    assert.equal(box.state.headers.cookie, undefined, 'the hub cookie must never be forwarded');
    assert.equal(box.state.headers['content-type'], 'application/octet-stream');

    // The hub token is stripped; the rest of the query is the box's business.
    assert.equal(hub.seen.refusals.length, 0, 'no refusal for a forward that answered');
    assert.deepEqual(hub.seen.errors, []);
    assert.deepEqual(timers.pending(), [], 'the deadline timer is cleared once the response started');
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('a 3 MiB binary box response reaches the client byte-identical', async () => {
  const payload = crypto.randomBytes(3 * 1024 * 1024);
  const box = await startBox((req, res) => reply(res, 200, payload, { ETag: '"rev-1"' }));
  const timers = timerHarness();
  const hub = await startHub(optionsFor(box, timers), timers);
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-raw?path=a.png`);
    assert.equal(response.status, 200);
    assert.equal(response.body.length, payload.length);
    assert.equal(sha256(response.body), sha256(payload));
    assert.equal(response.headers['content-length'], String(payload.length));
    assert.equal(response.headers.etag, '"rev-1"');
    assert.deepEqual(hub.seen.results, [true]);
    assert.deepEqual(hub.seen.errors, []);
    assert.deepEqual(timers.pending(), []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// overrideResponseHeaders replaces, and the allowlist stays closed
// ---------------------------------------------------------------------------------------------

test('overrideResponseHeaders replaces a same-name box header (case-insensitively) and a box set-cookie never reaches the client', async () => {
  const payload = Buffer.from('secret bytes');
  const box = await startBox((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/plain',
      'Content-Length': String(payload.length),
      'Content-Security-Policy': 'default-src *', // A: the box's own policy for its own origin
      'Set-Cookie': 'box_only=1; HttpOnly',
      'X-Box-Internal': 'must-not-cross',
    });
    res.end(payload);
  });
  const timers = timerHarness();
  const hub = await startHub(optionsFor(box, timers, {
    overrideResponseHeaders: (status, boxHeaders) => {
      assert.equal(status, 200);
      assert.equal(typeof boxHeaders.get, 'function', 'the box Headers object is handed to the override');
      return { 'Content-Security-Policy': 'default-src \'none\'; frame-src http://hub.test', 'X-CTM-Hub-Owned': 'yes' };
    },
  }));
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-preview`);
    assert.equal(response.status, 200);
    assert.equal(response.body.toString('utf8'), 'secret bytes');

    // The override's value is the ONLY content-security-policy on the wire (same name replaced,
    // case-insensitively — the box wrote `Content-Security-Policy`, the override spells it the same
    // way, and a lower-case spelling must also replace it; the copied key is lower-case).
    const cspHeaders = response.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'content-security-policy');
    assert.deepEqual(cspHeaders, ['Content-Security-Policy'], 'exactly one CSP header survives');
    assert.equal(response.headers['content-security-policy'], 'default-src \'none\'; frame-src http://hub.test');
    assert.notEqual(response.headers['content-security-policy'], 'default-src *');

    // A header the override adds (not on the allowlist) crosses; the closed allowlist still drops
    // everything the box decided to send itself.
    assert.equal(response.headers['x-ctm-hub-owned'], 'yes');
    assert.equal(response.headers['set-cookie'], undefined, 'a box set-cookie never reaches the client');
    assert.equal(response.headers['x-box-internal'], undefined, 'the response allowlist is closed');
    assert.equal(response.headers['content-type'], 'text/plain', 'a copied header with no override survives');
    assert.deepEqual(timers.pending(), [], 'the deadline timer is cleared once the response started');
    assert.equal(hub.seen.writes, 0, 'a box answer is never a refusal');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// A client that goes away aborts the upstream fetch
// ---------------------------------------------------------------------------------------------

test('a client that destroys its socket before the headers aborts the upstream fetch at the box', async () => {
  const boxSawChunk = deferred();
  const boxAborted = deferred();
  const box = await startBox((req, res, state) => {
    state.abortSeen = false;
    state.bytes = 0;
    req.on('aborted', () => { state.abortSeen = true; boxAborted.resolve(); });
    res.on('close', () => { if (!res.writableEnded) { state.abortSeen = true; boxAborted.resolve(); } });
    req.on('data', (chunk) => { state.bytes += chunk.length; boxSawChunk.resolve(); });
    // Never answers: the client is the one that goes away.
  });
  const hub = await startHub(optionsFor(box, timerHarness()));
  const total = 3 * 1024 * 1024;
  const clientReq = http.request(`${hub.url}/api/reviews/file`, {
    method: 'POST',
    agent: false,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(total) },
  });
  clientReq.on('error', () => { /* expected: the client tears its own socket down mid-upload */ });
  try {
    clientReq.write(crypto.randomBytes(64 * 1024));
    await boxSawChunk.promise; // the bytes are on the wire, so the upstream request really started
    clientReq.destroy(); // the browser tab went away mid-upload

    await boxAborted.promise;
    assert.equal(box.state.abortSeen, true, 'the box must observe the upstream request aborted');
    assert.ok(box.state.bytes < total, 'the box must not have received the whole body');
    assert.deepEqual(hub.seen.errors, [], 'streamForward must not reject out of the caller');
    // The abort reaches streamForward as a rejected fetch, so the caller's refusal runs — but the
    // client's res is already destroyed, so nothing is written back to it.
    assert.equal(hub.seen.writes, 0, 'a hung-up client is never answered with a refusal body');
  } finally {
    clientReq.destroy();
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// The headers deadline (injected timer)
// ---------------------------------------------------------------------------------------------

test('the injected headers deadline (default FORWARD_DEADLINE_MS) calls refuse(timeout) and aborts upstream', async () => {
  const boxSeen = deferred();
  const boxAborted = deferred();
  const box = await startBox((req, res, state) => {
    state.abortSeen = false;
    req.on('aborted', () => { state.abortSeen = true; boxAborted.resolve(); });
    res.on('close', () => { if (!res.writableEnded) { state.abortSeen = true; boxAborted.resolve(); } });
    boxSeen.resolve();
    // Never answers: this box is the "headers never arrive" case.
  });
  const timers = timerHarness();
  const hub = await startHub(optionsFor(box, timers), timers);
  try {
    assert.equal(peer.FORWARD_DEADLINE_MS, 30_000);
    const clientPromise = callHub(`${hub.url}/api/reviews/file-raw?path=a.png`);
    await boxSeen.promise;
    assert.deepEqual(timers.pending(), [30_000], 'one headers deadline, at exactly FORWARD_DEADLINE_MS');

    timers.fireAll(); // the deadline expires — no real time passes

    const response = await clientPromise;
    assert.equal(response.status, 503);
    const body = jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.detail, 'timeout');
    assert.equal(response.headers['retry-after'], '2');
    assert.deepEqual(hub.seen.refusals, ['timeout'], 'the caller\'s refusal ran exactly once, with detail "timeout"');
    assert.equal(hub.seen.writes, 1);

    await boxAborted.promise;
    assert.equal(box.state.abortSeen, true, 'the box must observe its request aborted');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// Load meta: 50 concurrent forwards, 5 clients gone mid-flight
// ---------------------------------------------------------------------------------------------

test('50 concurrent forwards with 5 client hang-ups — the other 45 land byte-correct, the 5 are aborted', async () => {
  const TOTAL = 50;
  const ABORT_IDS = ['abort-1', 'abort-2', 'abort-3', 'abort-4', 'abort-5'];
  const abortSet = new Set(ABORT_IDS);
  const ids = [...Array.from({ length: TOTAL - ABORT_IDS.length }, (_, i) => `ok-${i}`), ...ABORT_IDS];
  const sawChunk = new Map(ABORT_IDS.map((id) => [id, deferred()]));
  const aborted = new Map(ids.map((id) => [id, deferred()]));

  const box = await startBox((req, res, state) => {
    const rid = new URL(req.url, 'http://box').searchParams.get('request_id');
    if (!state.per) state.per = {};
    const record = state.per[rid] = { bytes: 0, aborted: false, completed: false };
    req.on('aborted', () => { record.aborted = true; aborted.get(rid).resolve(); });
    res.on('close', () => { if (!res.writableEnded) { record.aborted = true; aborted.get(rid).resolve(); } });
    req.on('data', (chunk) => {
      record.bytes += chunk.length;
      if (sawChunk.has(rid)) sawChunk.get(rid).resolve();
    });
    // The abort ids never answer (the client goes away mid-upload); every other id answers only once
    // its request body really ended, so a completed record is the box's own "whole body arrived".
    req.on('end', () => {
      if (abortSet.has(rid)) return;
      record.completed = true;
      reply(res, 200, Buffer.from(`payload:${rid}:${record.bytes}`));
    });
  });
  const hub = await startHub(optionsFor(box, timerHarness()));
  const SIZE = 1024 * 1024;

  // 45 forwards that must complete, with a distinct body per id.
  const completing = ids.filter((id) => !abortSet.has(id)).map((rid) => callHub(`${hub.url}/api/reviews/file?request_id=${rid}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(SIZE) },
    body: crypto.randomBytes(SIZE).fill(rid.charCodeAt(0)),
  }));

  // 5 clients that write a little and then destroy their socket.
  const hungUp = ABORT_IDS.map((rid) => {
    const clientReq = http.request(`${hub.url}/api/reviews/file?request_id=${rid}`, {
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(SIZE) },
    });
    clientReq.on('error', () => { /* expected: this client tears its own socket down mid-upload */ });
    clientReq.write(crypto.randomBytes(64 * 1024));
    return { rid, clientReq };
  });

  try {
    for (const { rid } of hungUp) await sawChunk.get(rid).promise; // the upstream request really started
    for (const { clientReq } of hungUp) clientReq.destroy();

    const results = await Promise.all(completing);
    for (const [index, response] of results.entries()) {
      const rid = ids.filter((id) => !abortSet.has(id))[index];
      assert.equal(response.status, 200, `${rid} must complete`);
      assert.equal(response.body.toString('utf8'), `payload:${rid}:${SIZE}`, `${rid} body is the box's own, whole`);
    }

    await Promise.all(ABORT_IDS.map((rid) => aborted.get(rid).promise));
    for (const rid of ABORT_IDS) {
      assert.equal(box.state.per[rid].aborted, true, `${rid} upstream request is observed aborted at the box`);
      assert.equal(box.state.per[rid].completed, false, `${rid} never completed on the box`);
    }
    for (const rid of ids.filter((id) => !abortSet.has(id))) {
      assert.equal(box.state.per[rid].completed, true, `${rid} arrived whole at the box`);
    }

    assert.equal(box.state.requests, TOTAL, 'every forward reached the box exactly once');
    assert.deepEqual(box.state.errors, [], 'the stub box handler never threw');
    assert.deepEqual(hub.seen.errors, [], 'no forward threw out of streamForward');
    assert.equal(hub.seen.writes, 0, 'the 45 answered normally and the 5 hung-up clients were never written to');
  } finally {
    for (const { clientReq } of hungUp) clientReq.destroy();
    await stop(hub.server);
    await stop(box.server);
    // No handle leak: both servers are fully closed before the file's process can stay alive.
    assert.equal(hub.server.listening, false);
    assert.equal(box.server.listening, false);
  }
});

// ---------------------------------------------------------------------------------------------
// Exports the module promises, and buildTargetUrl's malformed branch
// ---------------------------------------------------------------------------------------------

test('the module exports exactly the streaming primitive, the two session allowlists and the URL helper', () => {
  // Low-connectivity work added the idle-deadline constants, the route-key helper the
  // [session-forward] line uses, and its log seam.
  assert.deepEqual(Object.keys(peer).sort(), [
    'FORWARD_ABSOLUTE_CAP_MS', 'FORWARD_DEADLINE_MS', 'FORWARD_IDLE_FLOOR_MS', 'SESSION_REQUEST_HEADERS', 'SESSION_RESPONSE_HEADERS',
    'STRIPPED_QUERY_PARAMS', '_setForwardLogForTests', 'buildTargetUrl', 'routeKeyOf', 'streamForward',
  ]);
  assert.equal(peer.FORWARD_IDLE_FLOOR_MS, peer.FORWARD_DEADLINE_MS);
  assert.equal(peer.FORWARD_ABSOLUTE_CAP_MS, 600_000);
  assert.equal(typeof peer.streamForward, 'function');
  assert.equal(peer.FORWARD_DEADLINE_MS, 30_000);
  assert.deepEqual(peer.STRIPPED_QUERY_PARAMS, ['token', 'machine']);
  assert.deepEqual(peer.SESSION_REQUEST_HEADERS, ['content-type', 'content-length', 'if-match', 'x-ctm-upload-request-id']);
  assert.deepEqual(peer.SESSION_RESPONSE_HEADERS, ['content-type', 'content-length', 'etag', 'cache-control', 'retry-after', 'x-content-type-options']);
  assert.ok(Object.isFrozen(peer.STRIPPED_QUERY_PARAMS));
  assert.ok(Object.isFrozen(peer.SESSION_REQUEST_HEADERS));
  assert.ok(Object.isFrozen(peer.SESSION_RESPONSE_HEADERS));

  // buildTargetUrl: same path + query, minus the first hop's params.
  const url = new URL('http://hub.test/api/reviews/file?path=a.js&token=HUB&machine=box-1&mode=token');
  const target = peer.buildTargetUrl('http://127.0.0.1:3456/', url);
  assert.equal(target.pathname, '/api/reviews/file');
  assert.deepEqual([...target.searchParams.keys()], ['path', 'mode']);
  assert.equal(target.searchParams.get('mode'), 'token', 'a non-stripped parameter whose VALUE is "token" survives');

  // A malformed base url is null (the caller refuses with 'machine_url_invalid').
  assert.equal(peer.buildTargetUrl('', url), null);
  assert.equal(peer.buildTargetUrl('not-a-url', url), null);
  assert.equal(peer.buildTargetUrl(undefined, url), null);
});

// ---------------------------------------------------------------------------------------------
// A CODED upstream
// ---------------------------------------------------------------------------------------------
//
// `fetch` (undici) decodes a `Content-Encoding: gzip` body transparently, so the `content-length` the
// box advertised describes bytes the hub no longer holds. Copying it onto the decoded body truncates
// every client read. Harmless while nothing was compressed; every box response is compressed, so
// the forwarder drops the coded length. `content-encoding` is not on the response
// allowlist at all, so it can never ride along either.

test('a gzip box response reaches the client with every decoded byte and no upstream content-length', async () => {
  const decoded = Buffer.from(JSON.stringify({
    ok: true,
    rows: Array.from({ length: 400 }, (_, i) => ({ id: `row-${i}`, text: 'x'.repeat(40) })),
  }), 'utf8');
  const coded = zlib.gzipSync(decoded, { level: 1 });
  assert.ok(coded.length < decoded.length, 'the fixture must actually compress');

  const box = await startBox((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Content-Length': String(coded.length), // the CODED length — invalid for the decoded body
      ETag: '"rows-gzip"',
      'Cache-Control': 'no-cache',
    });
    res.end(coded);
  });
  const timers = timerHarness();
  const hub = await startHub(optionsFor(box, timers), timers);
  try {
    const response = await callHub(`${hub.url}/api/recent-sessions?limit=50`);
    assert.equal(response.status, 200);
    assert.equal(response.body.length, decoded.length, 'the full decoded body must arrive');
    assert.ok(response.body.equals(decoded), 'the client body must be byte-identical to the decoded upstream');
    assert.equal(response.headers['content-encoding'], undefined,
      'the hub already decoded the body; the client must not be told it is coded');
    assert.notEqual(response.headers['content-length'], String(coded.length),
      'the coded upstream length must never be copied onto the decoded body');
    assert.equal(response.headers['content-type'], 'application/json');
    assert.equal(response.headers.etag, '"rows-gzip"');
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.deepEqual(hub.seen.errors, []);
    assert.deepEqual(hub.seen.results, [true]);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('an identity upstream keeps its content-length exactly as before', async () => {
  const decoded = Buffer.from(JSON.stringify({ ok: true, rows: [1, 2, 3] }), 'utf8');
  const box = await startBox((req, res) => reply(res, 200, decoded, { ETag: '"plain"' }));
  const timers = timerHarness();
  const hub = await startHub(optionsFor(box, timers), timers);
  try {
    const response = await callHub(`${hub.url}/api/recent-sessions?limit=50`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-length'], String(decoded.length),
      'an uncoded upstream keeps its length (the copy is unchanged)');
    assert.ok(response.body.equals(decoded));
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});
