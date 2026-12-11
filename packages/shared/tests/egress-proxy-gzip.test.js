'use strict';

// Peer HTTP dials ask for gzip. `directFetch` is the raw `http(s).request` escape from Node's
// env proxy, and — unlike global fetch — it does NOT decode a `content-encoding: gzip` body. This file
// pins the decode (packages/shared/network/gzip-response.js) and the decoded-size cap on it.
//
// Hermetic by construction: every server is a local `http` server on 127.0.0.1 port 0 in THIS process.
// No case reads `~/.memda` and no case dials a real host.

const http = require('node:http');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const { directFetch } = require('../network/egress-proxy');
const {
  DEFAULT_MAX_DECODED_BYTES,
  GzipResponseError,
  isGzipCoded,
  decodeGzipReadable,
} = require('../network/gzip-response');

const openServers = [];
after(() => { for (const server of openServers) server.close(); });

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** A synthetic JSON document (NOT a real pool-config payload — shape only). */
const SYNTHETIC = Object.freeze({
  ok: true,
  rows: Array.from({ length: 40 }, (_, index) => ({ id: `member-${index}`, label: 'x'.repeat(30) })),
});
const SYNTHETIC_TEXT = JSON.stringify(SYNTHETIC);

/** A server that answers `/json` gzip-coded (as the CTM listener would) and `/plain` uncoded. */
function codedServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/json') {
      const gz = zlib.gzipSync(Buffer.from(SYNTHETIC_TEXT));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
      res.end(gz);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(SYNTHETIC_TEXT);
  });
  openServers.push(server);
  return server;
}

// --- isGzipCoded ----------------------------------------------------------------------------

test('isGzipCoded: names the gzip alias, ignores identity and unrelated codings', () => {
  assert.equal(isGzipCoded({ 'content-encoding': 'gzip' }), true);
  assert.equal(isGzipCoded({ 'content-encoding': 'x-gzip' }), true);
  assert.equal(isGzipCoded({ 'Content-Encoding': 'GZIP' }), true);
  assert.equal(isGzipCoded({ 'content-encoding': 'identity' }), false);
  assert.equal(isGzipCoded({ 'content-encoding': 'br' }), false);
  assert.equal(isGzipCoded({}), false);
  assert.equal(isGzipCoded(null), false);
  assert.equal(isGzipCoded({ get: (name) => (name === 'content-encoding' ? 'gzip' : null) }), true);
});

// --- first half: directFetch decodes

test('directFetch decodes a gzip body and drops the coded content-encoding/content-length', async () => {
  const port = await listen(codedServer());
  const response = await directFetch(`http://127.0.0.1:${port}/json`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null, 'the caller sees decoded bytes');
  assert.equal(response.headers.get('content-length'), null, 'the coded length never rides the decoded body');
  assert.deepEqual(await response.json(), SYNTHETIC);
});

test('directFetch: an uncoded body is byte-identical to before (no decode, headers untouched)', async () => {
  const port = await listen(codedServer());
  const response = await directFetch(`http://127.0.0.1:${port}/plain`);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(await response.text(), SYNTHETIC_TEXT);
});

// --- second half: the DECODED-length cap

test('directFetch refuses a body whose DECODED length exceeds the cap', async () => {
  // A gzip BOMB: the wire length is tiny, the decoded length is over the cap.
  const over = Buffer.alloc(DEFAULT_MAX_DECODED_BYTES + 4096, 0x61);
  const gz = zlib.gzipSync(over, { level: 1 });
  assert.ok(gz.length < 64 * 1024, `the coded body stays tiny (${gz.length} B) so the refusal is about the DECODED size`);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    res.end(gz);
  });
  openServers.push(server);
  const port = await listen(server);
  const response = await directFetch(`http://127.0.0.1:${port}/bomb`, { headers: { 'accept-encoding': 'gzip' } });
  await assert.rejects(
    () => response.arrayBuffer(),
    (error) => error instanceof GzipResponseError && error.code === 'response_too_large',
  );
});

test('decodeGzipReadable: a corrupt gzip body rejects (never hangs)', async () => {
  const source = Readable.from([Buffer.from('not gzip at all')]);
  const decoded = decodeGzipReadable(source);
  await assert.rejects(() => new Promise((resolve, reject) => {
    const chunks = [];
    decoded.on('data', (chunk) => chunks.push(chunk));
    decoded.on('end', () => resolve(Buffer.concat(chunks)));
    decoded.on('error', reject);
  }));
});

test('decodeGzipReadable: honors an explicit maxBytes on the decoded length', async () => {
  const decoded = decodeGzipReadable(Readable.from([zlib.gzipSync(Buffer.from('a'.repeat(4096)))]), { maxBytes: 1024 });
  await assert.rejects(
    () => new Promise((resolve, reject) => {
      decoded.on('data', () => {});
      decoded.on('end', resolve);
      decoded.on('error', reject);
    }),
    (error) => error instanceof GzipResponseError && error.code === 'response_too_large',
  );
});

test('decodeGzipReadable: does not read the coded source until the decoded body is read', async () => {
  let pulls = 0;
  const source = new Readable({
    read() { pulls += 1; this.push(zlib.gzipSync(Buffer.from('lazy'))); this.push(null); },
  });
  const decoded = decodeGzipReadable(source);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pulls, 0, 'constructing the decoder must not start draining the source');

  const text = await new Promise((resolve, reject) => {
    const chunks = [];
    decoded.on('data', (chunk) => chunks.push(chunk));
    decoded.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    decoded.on('error', reject);
  });
  assert.equal(text, 'lazy');
  assert.ok(pulls >= 1, 'the first read started the pipeline');
});

test('decodeGzipReadable: a source that errors before any read reports on the decoded stream (no unhandled throw)', async () => {
  const source = new Readable({ read() {} });
  const decoded = decodeGzipReadable(source);
  const failed = new Promise((resolve, reject) => decoded.on('error', reject).on('end', resolve));
  source.destroy(new Error('synthetic socket reset'));
  await assert.rejects(() => failed, /synthetic socket reset/);
});
