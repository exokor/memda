'use strict';

// Peer HTTP dials ask for gzip. A peer dial now advertises `Accept-Encoding: gzip`
// (lib/remote-machine-proxy.js `forwardMachineHttp`, lib/machine-registry/parts/01-probe-agent.js
// `_getJsonBox`), the box's listener gzips its JSON (lib/http-response-compression.js), and every
// transport under the dial decodes it.
//
// This file runs the REAL listener boundary against a real `http` server on 127.0.0.1 port 0 in THIS
// process — no port 3456/3457, no `~/.memda`, no real machine name or address anywhere (the synthetic
// fixture and the `.invalid` names below carry the shape only).
//
// The dialer asks for gzip; a >=1024 B JSON body comes back coded; the caller gets decoded JSON.
// An If-None-Match carrying the `-gzip` coded tag yields 304.
// A synthetic ~700 KB pool-config-shaped JSON moves <= 15% of its raw bytes on the wire.
// CTM_PEER_GZIP=0 restores today's headers exactly.

const http = require('node:http');
const zlib = require('node:zlib');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const { installResponseCompression } = require('../lib/http-response-compression');
const { sendConditionalJson } = require('../lib/api/conditional-json');
const { directFetch } = require('@memda/shared/network/egress-proxy');
const { forwardMachineHttp } = require('../lib/remote-machine-proxy');
const noteSocket = require('../lib/peer-transport/parts/01-note-socket');

// =============================================================================================
// the synthetic pool-config-shaped fixture (shape only — NOT a real pool payload)
// =============================================================================================

const POOL_CONFIG_PATH = '/api/pool/config';

/** One synthetic register row: the shape lib/pool-config.js `snapshot()` serializes. */
function syntheticRegister(index) {
  return {
    key: `ctm.synthetic-member-${index}.setting`,
    value: { enabled: true, limit: index % 7, label: `synthetic member ${index} on synthetic-box`, tags: ['synthetic', 'pool-config', `row-${index % 32}`] },
    store: { origin: 'synthetic-box', revision: index, updatedAt: 1_700_000_000_000 + index },
    rev: index,
    originInstanceId: 'synthetic-box',
    override: null,
    status: 'ok',
    statusCode: 200,
    statusDetail: '',
    updatedAt: 1_700_000_000_000 + index,
  };
}

/** A synthetic pool-config snapshot at (or just over) `targetBytes` of raw JSON. */
function syntheticPoolConfig(targetBytes = 700 * 1024) {
  const registers = [];
  for (;;) {
    if (registers.length && Buffer.byteLength(JSON.stringify({ instanceId: 'synthetic-box', isHub: true, registers })) >= targetBytes) break;
    registers.push(syntheticRegister(registers.length));
  }
  return { instanceId: 'synthetic-box', isHub: true, registers };
}

const SYNTHETIC = syntheticPoolConfig();
const SYNTHETIC_TEXT = JSON.stringify(SYNTHETIC);
const SMALL_JSON = { ok: true, sessions: Array.from({ length: 40 }, (_, index) => ({ id: `s${index}`, label: 'y'.repeat(40) })) };
const SMALL_TEXT = JSON.stringify(SMALL_JSON);

// =============================================================================================
// the real listener boundary + the raw (undecoded) dial used to observe the wire
// =============================================================================================

const openServers = [];
after(() => { for (const server of openServers) server.close(); });

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** The real boundary module, as server/init/06.js installs it — before dispatch, per request. */
function listenerServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    installResponseCompression(req, res);
    seen.push({ url: req.url, acceptEncoding: req.headers['accept-encoding'], ifNoneMatch: req.headers['if-none-match'] });
    if (req.url === POOL_CONFIG_PATH) {
      sendConditionalJson(req, res, 200, SYNTHETIC);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"synthetic-small"' });
    res.end(SMALL_TEXT);
  });
  openServers.push(server);
  return { server, seen };
}

/** One raw, UNdecoded GET: `body` is exactly the bytes on the wire (payload, headers excluded). */
function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** The same dial, but resolving the raw IncomingMessage (for the pinned transport's own reader). */
function rawStream(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, (res) => resolve(res));
    req.on('error', reject);
    req.end();
  });
}

// =============================================================================================
// The dialer asks for gzip; the caller gets decoded JSON
// =============================================================================================

test('a gzip dial against the real listener returns the DECODED JSON (directFetch)', async () => {
  const { server, seen } = listenerServer();
  const port = await listen(server);
  const response = await directFetch(`http://127.0.0.1:${port}${POOL_CONFIG_PATH}`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(seen[0].acceptEncoding, 'gzip', 'the dial really asked for gzip');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null, 'the caller sees decoded bytes');
  assert.equal(response.headers.get('content-length'), null, 'the coded length never rides the decoded body');
  assert.deepEqual(await response.json(), SYNTHETIC);
});

test('the wire really carried gzip (raw dial) and global fetch decodes it natively', async () => {
  const { server } = listenerServer();
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}${POOL_CONFIG_PATH}`;

  const raw = await rawGet(url, { 'accept-encoding': 'gzip' });
  assert.equal(raw.headers['content-encoding'], 'gzip');
  assert.match(String(raw.headers.vary || ''), /accept-encoding/i);
  assert.equal(raw.headers['content-length'], undefined, 'a coded response carries no coded length');
  assert.deepEqual(JSON.parse(zlib.gunzipSync(raw.body).toString('utf8')), SYNTHETIC);

  const viaFetch = await fetch(url, { headers: { 'accept-encoding': 'gzip' } });
  assert.deepEqual(await viaFetch.json(), SYNTHETIC);
});

test('the pinned peer transport (`_fetchLikeResponse`) decodes too', async () => {
  const { server } = listenerServer();
  const port = await listen(server);
  const res = await rawStream(`http://127.0.0.1:${port}${POOL_CONFIG_PATH}`, { 'accept-encoding': 'gzip' });
  const response = noteSocket._fetchLikeResponse(res);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('content-length'), null);
  assert.deepEqual(await response.json(), SYNTHETIC);
});

test('an uncoded response keeps today\'s shape (no decode, headers untouched)', async () => {
  const { server } = listenerServer();
  const port = await listen(server);
  const response = await directFetch(`http://127.0.0.1:${port}/api/sessions`);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(await response.text(), SMALL_TEXT);
});

// =============================================================================================
// The coded validator revalidates
// =============================================================================================

test('the listener suffixes a strong ETag with -gzip and If-None-Match carries it to a 304', async () => {
  const { server } = listenerServer();
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}${POOL_CONFIG_PATH}`;

  const first = await rawGet(url, { 'accept-encoding': 'gzip' });
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-encoding'], 'gzip');
  const coded = first.headers.etag;
  assert.ok(coded && coded.endsWith('-gzip"'), `the coded validator is the stored one (${coded})`);

  const revalidated = await rawGet(url, { 'accept-encoding': 'gzip', 'if-none-match': coded });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.body.length, 0);
});

test('the coded tag also revalidates through the DECODED dial (directFetch)', async () => {
  const { server } = listenerServer();
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}${POOL_CONFIG_PATH}`;
  const first = await directFetch(url, { headers: { 'accept-encoding': 'gzip' } });
  const coded = first.headers.get('etag');
  assert.ok(coded && coded.endsWith('-gzip"'), `directFetch exposes the coded validator (${coded})`);
  const second = await directFetch(url, { headers: { 'accept-encoding': 'gzip', 'if-none-match': coded } });
  assert.equal(second.status, 304);
});

// =============================================================================================
// The ~700 KB synthetic payload moves <= 15% of its raw bytes
// =============================================================================================

test('a ~700 KB synthetic pool-config JSON moves <= 15% of its raw bytes', async () => {
  const rawBytes = Buffer.byteLength(SYNTHETIC_TEXT);
  assert.ok(rawBytes >= 700 * 1024, `the fixture is ~700 KB (${rawBytes} B)`);
  const { server } = listenerServer();
  const port = await listen(server);
  const raw = await rawGet(`http://127.0.0.1:${port}${POOL_CONFIG_PATH}`, { 'accept-encoding': 'gzip' });
  assert.equal(raw.headers['content-encoding'], 'gzip');
  const ratio = raw.body.length / rawBytes;
  assert.ok(ratio <= 0.15, `coded ${raw.body.length} B of ${rawBytes} B raw (${(ratio * 100).toFixed(1)}%)`);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(raw.body).toString('utf8')), SYNTHETIC);
});

// =============================================================================================
// CTM_PEER_GZIP=0 restores today's headers exactly
// =============================================================================================

/** Dial a synthetic remote row with a capturing fetch impl, under `CTM_PEER_GZIP`. */
async function dialHeaders(flagValue, { urls = ['http://synthetic-box.invalid:3556'], failFirst = false } = {}) {
  const saved = process.env.CTM_PEER_GZIP;
  if (flagValue === undefined) delete process.env.CTM_PEER_GZIP;
  else process.env.CTM_PEER_GZIP = flagValue;
  try {
    const captured = [];
    const fetchImpl = async (url, init) => {
      captured.push(init);
      // A connect(2) refusal before any byte was written — the walk re-mints its headers and dials
      // the row's next address (lib/remote-machine-proxy.js `headersForAttempt`), the SECOND site
      // this dial adds the header to.
      if (failFirst && captured.length === 1) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' };
    };
    const out = await forwardMachineHttp({
      machine: {
        instanceId: 'synthetic-box',
        displayName: 'Synthetic Box',
        url: urls[0],
        urls,
      },
      pathname: '/api/projects',
      method: 'GET',
      // The bearer headers are stubbed so the walk reaches the dial list (their own suite is the proxy's).
      deps: { fetchImpl, buildPeerControlHeaders: () => ({ 'x-ctm-machine': 'synthetic-box' }) },
    });
    return { out, captured, headers: captured.length ? captured[captured.length - 1].headers : null };
  } finally {
    if (saved === undefined) delete process.env.CTM_PEER_GZIP;
    else process.env.CTM_PEER_GZIP = saved;
  }
}

function lowerHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) out[String(key).toLowerCase()] = value;
  return out;
}

test('the dial advertises gzip by default and CTM_PEER_GZIP=0 restores today\'s headers exactly', async () => {
  const on = await dialHeaders(undefined);
  assert.equal(on.out.ok, true, 'the dial reached the transport');
  assert.equal(lowerHeaders(on.headers)['accept-encoding'], 'gzip');

  const off = await dialHeaders('0');
  const offHeaders = lowerHeaders(off.headers);
  assert.equal(offHeaders['accept-encoding'], undefined, 'flag off: no Accept-Encoding at all');

  // Exactly one header differs between the two runs — nothing else about the dial changed.
  const onKeys = Object.keys(lowerHeaders(on.headers)).sort();
  const offKeys = Object.keys(offHeaders).sort();
  assert.deepEqual(onKeys, [...offKeys, 'accept-encoding'].sort());
  for (const key of offKeys) assert.deepEqual(lowerHeaders(on.headers)[key], offHeaders[key], `${key} unchanged`);
});

test('the RETRY header set (a second dial address) carries the same flag', async () => {
  const urls = ['http://synthetic-box.invalid:3556', 'http://synthetic-box-two.invalid:3556'];
  const on = await dialHeaders(undefined, { urls, failFirst: true });
  assert.ok(on.captured.length >= 2, `the walk retried (${on.captured.length} attempts)`);
  assert.equal(lowerHeaders(on.headers)['accept-encoding'], 'gzip', 'the re-minted header set keeps gzip');

  const off = await dialHeaders('0', { urls, failFirst: true });
  assert.ok(off.captured.length >= 2);
  assert.equal(lowerHeaders(off.headers)['accept-encoding'], undefined, 'flag off: the retry set keeps today\'s headers too');
});
