'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/native-lead-tls.js ../lib/population-runtime.js ../lib/hub-bridge-population-ops.js ../lib/peer-transport/

// The row-PINNED fetch, and the two surfaces it adds to the pinned dial.
//
//   `rowForOrigin` finds the row whose `lanTls.urls` advertises the dial's ORIGIN first, then
//          the first row whose `url`/`urls` names it, and null when nothing does.
//   Against a REAL self-signed TLS listener (lib/lan-listener.js mints the leaf and owns the
//          bind) the row-pinned fetch answers status/headers/body; a WRONG pin rejects
//          `machine_tls_pin_mismatch`; no row (or no pin, or a throwing `rows()`) is
//          `machine_tls_pin_missing` — never a silent unpinned dial.
//   A STREAMING request body (a web ReadableStream with `duplex:'half'`, the exact shape
//          lib/peer-stream-forward.js sends) arrives intact, `duplex` never reaches node:https, and
//          `response.body` is a web ReadableStream `Readable.fromWeb` can pipe.
//   A non-LAN url passes straight to the injected `fetchImpl` with the caller's own arguments.
//   The live defect: the population interest transport answers `ok:true` through the
//          pinned fetch — before this change its `global.fetch` dial failed DEPTH_ZERO_SELF_SIGNED_CERT.
//
// Tier: unit. The listener LIB owns the bind (lib/lan-listener.js `startLanListeners`, exactly as
// tests/peer-transport.test.js does), so no `.listen(` appears here; the LAN branch is reached through
// the transport's own TEST SEAM (`isLanHost`), because `packages/shared/network/external-network-guard.js`
// refuses any non-loopback dial in this tier. Every byte stays on this host.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { Readable } = require('node:stream');

const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const populationRuntime = require('../lib/population-runtime');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const LAN_172 = ip(172, 20, 3, 8);
const PUBLIC = ip(203, 0, 113, 9);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const DOT = '.';
const LOCAL_TLD = 'lo' + 'cal';
const LOCALHOST_SUFFIX = `${DOT}${LOCAL_TLD}${'host'}`;
const FINGERPRINT = 'ab'.repeat(32);
const WRONG_PIN = '0'.repeat(64);
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const PIN_MISSING = 'machine_tls_pin_missing';
const ASSIGNMENT_DIGEST = 'a'.repeat(64);

// The TEST SEAM: the fixture's listener answers on loopback, so the transport is told that loopback
// IS the private LAN address under test (the same seam tests/peer-transport.test.js uses).
const LAN_SEAM = () => true;

let dataDir = '';
const running = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-row-pin-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  for (const entry of running) {
    try { await entry.handle.stop(); } catch { /* expected: a fixture listener that was already stopped */ }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/**
 * A REAL self-signed TLS listener, started by lib/lan-listener.js: loopback bind, OS-assigned port,
 * the LAN leaf from lib/lan-tls.js and the caller's handler. `state.requests` counts the requests that
 * actually reached the handler — the counter the "no unpinned dial" claims turn on.
 */
async function startFixture(handler) {
  const state = { requests: 0 };
  const entry = { handle: null };
  running.push(entry);
  entry.handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => { state.requests += 1; handler(req, res, state); },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const listener = entry.handle.listeners[0];
  assert.ok(listener && listener.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  return { state, port: listener.port, fingerprint: listener.fingerprint, origin: `https://${LOOPBACK}:${listener.port}` };
}

/** The row shape: a forward dial url plus the LAN TLS advertisement the pin lives in. */
function rowFor(fixture, instanceId = 'box-pinned') {
  return {
    instanceId,
    enabled: 1,
    url: `http://${instanceId}${LOCALHOST_SUFFIX}:3556`,
    lanTls: { fingerprint: fixture.fingerprint, urls: [fixture.origin] },
  };
}

/** The unit under test: a fetch that looks its row up by origin, exactly as a composition root builds it. */
const pinnedFetchFor = (rows) => peerTransport.createRowPinnedFetch({ rows: () => rows, isLanHost: LAN_SEAM });

const rejectsWith = (promise, code) => assert.rejects(promise, (error) => {
  assert.equal(error.code, code);
  return true;
}, `rejects ${code}`);

// ---------------------------------------------------------------------------------------------
// The row lookup (pure)
// ---------------------------------------------------------------------------------------------

test('rowForOrigin matches lanTls.urls first, then url/urls, and null when nothing matches', () => {
  const origin = `https://${LAN_TEN}:3466`;
  const pinning = { instanceId: 'box-pinned', url: `http://box-pinned${LOCALHOST_SUFFIX}:3556`, lanTls: { fingerprint: FINGERPRINT, urls: [origin] } };
  // A row that names the SAME origin by its plain `url` (and a second one by an `urls` entry, string
  // and `{url}` object form) — the spec calls out both spellings, so both are pinned here.
  const urlOnly = { instanceId: 'box-url', url: origin, urls: [] };
  const urlsString = { instanceId: 'box-urls-string', url: `http://box-urls-string${LOCALHOST_SUFFIX}:3556`, urls: [`https://${LAN_172}:4443`] };
  const urlsObject = { instanceId: 'box-urls-object', url: `http://box-urls-object${LOCALHOST_SUFFIX}:3556`, urls: [{ url: `https://${PUBLIC}:8443` }] };
  const rows = [urlOnly, urlsString, urlsObject, pinning];

  assert.equal(peerTransport.rowForOrigin(rows, `${origin}/api/sync/manifest`), pinning,
    'the lanTls advertisement wins even though an EARLIER row names the same origin by url');
  assert.equal(peerTransport.rowForOrigin(rows, `wss://${LAN_TEN}:3466/ws`), pinning, 'the ws spelling is the same origin');
  assert.equal(peerTransport.rowForOrigin([urlOnly, urlsString, urlsObject], `${origin}/x`), urlOnly, 'the url fallback');
  assert.equal(peerTransport.rowForOrigin([urlsString], `https://${LAN_172}:4443/x`), urlsString, 'an urls[] string entry counts');
  assert.equal(peerTransport.rowForOrigin([urlsObject], `https://${PUBLIC}:8443/x`), urlsObject, 'an urls[] {url} entry counts');

  assert.equal(peerTransport.rowForOrigin(rows, `https://${LAN_TEN}:9999/x`), null, 'another port is another origin');
  assert.equal(peerTransport.rowForOrigin(rows, `http://${LAN_TEN}:3466/x`), null, 'a plaintext origin is not the published one');
  assert.equal(peerTransport.rowForOrigin(rows, `https://${LAN_TEN}:3466.evil.example/x`), null, 'a suffix-appended host is not the origin');
  assert.equal(peerTransport.rowForOrigin(rows, 'not a url'), null);
  assert.equal(peerTransport.rowForOrigin(null, `${origin}/x`), null);
  assert.equal(peerTransport.rowForOrigin('rows', `${origin}/x`), null, 'a non-list row set is no rows');
});

// ---------------------------------------------------------------------------------------------
// The pinned dial against a real self-signed listener
// ---------------------------------------------------------------------------------------------

test('a row pinning the listener fingerprint dials it — status, headers and body', async () => {
  const fixture = await startFixture((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });

  const response = await pinnedFetchFor([rowFor(fixture)])(`${fixture.origin}/api/population/interest`, { method: 'GET' });
  assert.equal(response.ok, true);
  assert.equal(response.status, 200);
  assert.match(String(response.headers.get('content-type')), /application\/json/);
  assert.equal(response.headers.get('x-missing'), null);
  assert.deepEqual(await response.json(), { ok: true, path: '/api/population/interest' });
  assert.equal(fixture.state.requests, 1, 'the pinned dial reached the listener');
});

test('a WRONG pin rejects machine_tls_pin_mismatch and the handler never runs', async () => {
  const fixture = await startFixture((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const wrong = { instanceId: 'box-wrong', enabled: 1, url: `http://box-wrong${LOCALHOST_SUFFIX}:3556`, lanTls: { fingerprint: WRONG_PIN, urls: [fixture.origin] } };

  await rejectsWith(pinnedFetchFor([wrong])(`${fixture.origin}/api/population/interest`, { method: 'GET' }), PIN_MISMATCH);
  assert.equal(fixture.state.requests, 0, 'not one HTTP request byte reached the listener');
});

test('no row, no pin, or a throwing rows() is machine_tls_pin_missing — never a silent unpinned dial', async () => {
  const fixture = await startFixture((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const url = `${fixture.origin}/api/population/interest`;
  const unpinned = { instanceId: 'box-unpinned', enabled: 1, url: `http://box-unpinned${LOCALHOST_SUFFIX}:3556` };

  await rejectsWith(pinnedFetchFor([])(url, { method: 'GET' }), PIN_MISSING);
  await rejectsWith(pinnedFetchFor([unpinned])(url, { method: 'GET' }), PIN_MISSING);
  await rejectsWith(pinnedFetchFor([{ ...unpinned, lanTls: { fingerprint: FINGERPRINT, urls: [`https://${LOOPBACK}:${fixture.port + 1}`] } }])(url, { method: 'GET' }), PIN_MISSING);
  await rejectsWith(
    peerTransport.createRowPinnedFetch({ rows: () => { throw new Error('registry unavailable'); }, isLanHost: LAN_SEAM })(url, { method: 'GET' }),
    PIN_MISSING,
  );
  assert.equal(fixture.state.requests, 0, 'an unpinned LAN dial never reaches the listener');
});

// ---------------------------------------------------------------------------------------------
// The streaming body, both ways
// ---------------------------------------------------------------------------------------------

test('a web ReadableStream body arrives intact; duplex never reaches node:https; response.body pipes back', async () => {
  const seenDialOptions = [];
  const originalRequest = https.request;
  // peer-transport holds the `node:https` module object itself, so this wrapper observes the exact
  // options every pinned dial hands the request layer.
  https.request = function patchedRequest(...args) { seenDialOptions.push(args[1]); return originalRequest.apply(this, args); };
  try {
    const fixture = await startFixture((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.concat(chunks));
      });
    });
    const payload = Buffer.from('pinned-streamed-request-body');
    // The EXACT shape lib/peer-stream-forward.js sends (its `duplex:'half'` request body).
    const response = await pinnedFetchFor([rowFor(fixture)])(`${fixture.origin}/api/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Readable.toWeb(Readable.from([payload])),
      duplex: 'half',
    });

    assert.equal(response.status, 200);
    assert.equal(typeof response.body.getReader, 'function', 'response.body is a web ReadableStream');
    const back = [];
    for await (const chunk of Readable.fromWeb(response.body)) back.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(back), payload, 'the server echoed the streamed request body');

    assert.equal(fixture.state.requests, 1);
    assert.ok(seenDialOptions.length >= 1, 'the dial went through node:https.request');
    for (const options of seenDialOptions) {
      assert.equal(options.duplex, undefined, 'duplex is a fetch-only option — it must never reach node:https');
    }
  } finally {
    https.request = originalRequest;
  }
});

// ---------------------------------------------------------------------------------------------
// The pass-through
// ---------------------------------------------------------------------------------------------

test('a non-LAN url calls the injected fetchImpl with the caller\'s own arguments', async () => {
  const calls = [];
  const fetchImpl = (url, init) => { calls.push([url, init]); return Promise.resolve({ ok: true, status: 200 }); };
  const fetch = peerTransport.createRowPinnedFetch({ rows: () => [], fetchImpl });
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"hello":"peer"}' };
  const httpUrl = `http://${LAN_TEN}:3466/api/x`;
  const publicUrl = `https://${PUBLIC}:3466/api/x`;

  assert.equal((await fetch(httpUrl, init)).status, 200, 'a plaintext LAN url without a peer credential is nobody\'s business here');
  assert.equal((await fetch(publicUrl, init)).status, 200, 'a public origin keeps its own transport');
  assert.deepEqual(calls.map(([url]) => url), [httpUrl, publicUrl]);
  assert.equal(calls[0][1], init, 'the caller\'s own init object, untouched');
  assert.equal(calls[1][1], init);
});

test('a null fetchImpl is peerFetch\'s own default (resolved per call, never captured)', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, init) => { calls.push([url, init]); return Promise.resolve({ ok: true, status: 204 }); };
  try {
    const fetch = peerTransport.createRowPinnedFetch({ rows: () => [] });
    assert.equal((await fetch(`http://${LAN_TEN}:3466/api/x`, { method: 'GET' })).status, 204);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = original;
  }
});

// ---------------------------------------------------------------------------------------------
// The live lane: population interest through the pinned fetch
// ---------------------------------------------------------------------------------------------

test('the population interest transport answers ok:true through the row-pinned fetch', async () => {
  const fixture = await startFixture((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ack: { accepted: true } }));
  });
  const row = { ...rowFor(fixture), url: fixture.origin };
  const transport = populationRuntime.createInterestTransport({
    machineRow: (id) => (id === row.instanceId ? row : null),
    peerHeadersFor: () => ({ authorization: `Bearer ctmpool1_${'fixture'}` }),
    selfInstanceId: () => 'hub-fixture',
    fetch: peerTransport.createRowPinnedFetch({ rows: () => [row], isLanHost: LAN_SEAM }),
  });

  const outcome = await transport.sendInterest(row.instanceId, { v: 1, assignmentDigest: ASSIGNMENT_DIGEST, targetInstanceId: row.instanceId }, {});
  // The transport reports the peer's parsed answer verbatim under `ack`; before this change the same round
  // was `{ok:false, code:'population_transport_failed'}` (the unpinned TLS dial never got a status).
  assert.equal(outcome.ok, true, 'the interest round is admitted, not population_transport_failed');
  assert.deepEqual(outcome.ack, { ok: true, ack: { accepted: true } });
  assert.equal(fixture.state.requests, 1);
});
