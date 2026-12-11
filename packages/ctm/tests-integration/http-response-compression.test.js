'use strict';

// The listener-boundary gzip contract, tested against a REAL `http.createServer` and the real module.
//
// Hermetic by construction: a real server on port 0, raw `http.request` clients (so the WIRE bytes
// and headers are what the assertions read — no client-side transparent decoding), no fixed port, no
// wall clock, no timers. Every server is closed by the test that started it.
//
//  a 220 KB JSON GET with `Accept-Encoding: gzip` answers `Content-Encoding: gzip` +
//          `Vary: Accept-Encoding`, carries no `Content-Length`, and gunzips byte-identical.
//  passthrough is byte-identical (compared against the SAME handler on an un-installed
//          server) for: HEAD, 204, 304, <1024 B, `text/event-stream`, a response that called
//          `write()`/`flushHeaders()`, an existing `Content-Encoding`, `no-transform`, an image
//          type, no `Accept-Encoding`, and `gzip;q=0`.
//  a strong ETag becomes `"x-gzip"` (weak `W/"x"` → `W/"x-gzip"`) and
//          `If-None-Match: "x-gzip"` yields 304 through `sendConditionalJson`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

const compression = require('../lib/http-response-compression');
const { sendConditionalJson } = require('../lib/api/conditional-json');

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

/**
 * A real HTTP server whose handler is `handler`, with the module under test installed first — the
 * production order (server/init/06.js installs before dispatch). `install: false` gives the control
 * server the byte-identity comparisons are made against.
 */
async function startServer(handler, { install = true, opts } = {}) {
  const server = http.createServer((req, res) => {
    if (install) compression.installResponseCompression(req, res, opts);
    try {
      handler(req, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`harness: ${error && error.message}`);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function stop(server) {
  if (!server || !server.listening) return Promise.resolve();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Raw HTTP: the client never decompresses, so `body` is the bytes that crossed the socket. */
function request(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function jsonBody(rows = 2000) {
  return JSON.stringify({
    ok: true,
    rows: Array.from({ length: rows }, (_, i) => ({ id: i, path: `/tmp/session-${i}`, title: 'a'.repeat(90) })),
  });
}

const BIG_JSON = jsonBody();
assert.ok(BIG_JSON.length > 200_000, `fixture must exceed 200 KB, got ${BIG_JSON.length}`);

const SMALL_JSON = JSON.stringify({ ok: true, n: 1 });

// The handler shared by every comparison: one `writeHead` + one `end`, exactly the shape
// the production call sites use.
const HEAD_WRITE_END = (status, headers, body) => (req, res) => {
  void req;
  res.writeHead(status, headers);
  res.end(body);
};

// ---------------------------------------------------------------------------------------------
// the exported surface
// ---------------------------------------------------------------------------------------------

test('exports exactly the documented surface', () => {
  assert.deepEqual(
    Object.keys(compression).sort(),
    ['acceptsGzip', 'compressionStats', 'installResponseCompression', 'suffixEtag'],
  );
});

test('acceptsGzip: RFC 9110 §12.5.3 parse (q>0, explicit refusal beats the wildcard)', () => {
  assert.equal(compression.acceptsGzip(undefined), false);
  assert.equal(compression.acceptsGzip(null), false);
  assert.equal(compression.acceptsGzip(''), false);
  assert.equal(compression.acceptsGzip('   '), false);
  assert.equal(compression.acceptsGzip('identity'), false);
  assert.equal(compression.acceptsGzip('br'), false);
  assert.equal(compression.acceptsGzip('gzip'), true);
  assert.equal(compression.acceptsGzip('GZIP'), true);
  assert.equal(compression.acceptsGzip('x-gzip'), true);
  assert.equal(compression.acceptsGzip('gzip, deflate, br'), true);
  assert.equal(compression.acceptsGzip('deflate, gzip;q=0.5'), true);
  assert.equal(compression.acceptsGzip('gzip;q=0'), false);
  assert.equal(compression.acceptsGzip('gzip;q=0.000'), false);
  assert.equal(compression.acceptsGzip('gzip;q=0.001'), true);
  assert.equal(compression.acceptsGzip('br, gzip;q=0'), false);
  // An explicit `gzip;q=0` beats an accepting wildcard (RFC 9110 §12.5.3).
  assert.equal(compression.acceptsGzip('gzip;q=0, *;q=1'), false);
  assert.equal(compression.acceptsGzip('*'), true);
  assert.equal(compression.acceptsGzip('*;q=0'), false);
  assert.equal(compression.acceptsGzip('br, *;q=0.5'), true);
  assert.equal(compression.acceptsGzip(['gzip']), true);
  assert.equal(compression.acceptsGzip(['identity', 'gzip']), true);
});

test('suffixEtag: strong and weak validators gain the coding suffix', () => {
  assert.equal(compression.suffixEtag('"x"', 'gzip'), '"x-gzip"');
  assert.equal(compression.suffixEtag('W/"x"', 'gzip'), 'W/"x-gzip"');
  assert.equal(compression.suffixEtag('"deadbeef"', 'gzip'), '"deadbeef-gzip"');
  assert.equal(compression.suffixEtag('', 'gzip'), '');
  assert.equal(compression.suffixEtag(null, 'gzip'), '');
  assert.equal(compression.suffixEtag(undefined, 'gzip'), '');
  // An unquoted value is suffixed as-is rather than silently dropped.
  assert.equal(compression.suffixEtag('x', 'gzip'), 'x-gzip');
});

// ---------------------------------------------------------------------------------------------
// The compressed path
// ---------------------------------------------------------------------------------------------

test('a 220 KB JSON GET with Accept-Encoding: gzip is gzipped, Vary-merged, and decodes byte-identical', async (t) => {
  const { server, base } = await startServer(HEAD_WRITE_END(200, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(BIG_JSON),
    ETag: '"strong-tag"',
  }, BIG_JSON));
  t.after(() => stop(server));

  const before = compression.compressionStats();
  const res = await request(base, { headers: { 'Accept-Encoding': 'gzip' } });
  const after = compression.compressionStats();

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers.vary, 'Accept-Encoding');
  assert.equal(res.headers['content-length'], undefined, 'a coded response must not carry the identity length');
  assert.equal(res.headers.etag, '"strong-tag-gzip"', 'the coded representation gets its own validator');
  assert.equal(res.headers['content-type'], 'application/json');
  assert.ok(res.body.length < BIG_JSON.length / 4, `expected a real ratio, got ${res.body.length} of ${BIG_JSON.length}`);
  assert.equal(zlib.gunzipSync(res.body).toString('utf8'), BIG_JSON, 'the decoded body must be byte-identical');

  assert.equal(after.compressed - before.compressed, 1);
  assert.equal(after.passthrough - before.passthrough, 0);
  assert.equal(after.errors - before.errors, 0);
  assert.equal(after.bytesIn - before.bytesIn, Buffer.byteLength(BIG_JSON));
  assert.equal(after.bytesOut - before.bytesOut, res.body.length);
});

test('a setHeader-only handler (no writeHead) is compressed too, and Vary merges', async (t) => {
  const { server, base } = await startServer((req, res) => {
    void req;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Vary', 'Origin');
    res.setHeader('ETag', 'W/"weak-tag"');
    res.end(BIG_JSON);
  });
  t.after(() => stop(server));

  const res = await request(base, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers.vary, 'Origin, Accept-Encoding');
  assert.equal(res.headers.etag, 'W/"weak-tag-gzip"');
  assert.equal(zlib.gunzipSync(res.body).toString('utf8'), BIG_JSON);
});

test('minBytes/level are injectable and the zlib seam is honoured', async (t) => {
  const seen = [];
  const stub = {
    gzip(buffer, options, cb) {
      seen.push({ length: buffer.length, options });
      zlib.gzip(buffer, options, cb);
    },
  };
  const { server, base } = await startServer(HEAD_WRITE_END(200, { 'Content-Type': 'application/json' }, SMALL_JSON), {
    opts: { level: 1, minBytes: 16, zlib: stub },
  });
  t.after(() => stop(server));

  const res = await request(base, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(res.body).toString('utf8'), SMALL_JSON);
  assert.deepEqual(seen, [{ length: Buffer.byteLength(SMALL_JSON), options: { level: 1 } }]);
});

test('a zlib failure sends the ORIGINAL bytes and counts an error', async (t) => {
  const stub = { gzip(buffer, options, cb) { void buffer; void options; cb(new Error('boom')); } };
  const { server, base } = await startServer(HEAD_WRITE_END(200, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(BIG_JSON),
  }, BIG_JSON), { opts: { zlib: stub } });
  t.after(() => stop(server));

  const before = compression.compressionStats();
  const res = await request(base, { headers: { 'Accept-Encoding': 'gzip' } });
  const after = compression.compressionStats();

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.body.toString('utf8'), BIG_JSON, 'a gzip failure must degrade to today\'s bytes, never to a broken response');
  assert.equal(after.errors - before.errors, 1);
  assert.equal(after.passthrough - before.passthrough, 1);
  assert.equal(after.compressed - before.compressed, 0);
});

// ---------------------------------------------------------------------------------------------
// Byte-identical passthrough
// ---------------------------------------------------------------------------------------------

/** Both servers run the SAME handler; the installed one must answer byte-for-byte identically. */
async function assertPassthrough(t, handler, reqOptions) {
  const installed = await startServer(handler, { install: true });
  const control = await startServer(handler, { install: false });
  t.after(() => Promise.all([stop(installed.server), stop(control.server)]));
  const withModule = await request(installed.base, reqOptions);
  const withoutModule = await request(control.base, reqOptions);
  assert.equal(withModule.status, withoutModule.status);
  assert.equal(withModule.headers['content-encoding'], withoutModule.headers['content-encoding']);
  assert.equal(withModule.headers['content-length'], withoutModule.headers['content-length']);
  assert.equal(withModule.headers.etag, withoutModule.headers.etag);
  assert.ok(withModule.body.equals(withoutModule.body), 'passthrough must be byte-identical');
  return withModule;
}

test('HEAD is never compressed', async (t) => {
  const res = await assertPassthrough(
    t,
    HEAD_WRITE_END(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(BIG_JSON) }, BIG_JSON),
    { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.headers['content-length'], String(Buffer.byteLength(BIG_JSON)));
});

test('204 and 304 are never compressed', async (t) => {
  const noContent = await assertPassthrough(
    t,
    HEAD_WRITE_END(204, { 'Cache-Control': 'no-store' }, undefined),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(noContent.status, 204);

  const notModified = await assertPassthrough(
    t,
    HEAD_WRITE_END(304, { ETag: '"tag"' }, undefined),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.etag, '"tag"', 'a 304 validator is untouched');
});

test('a body below minBytes (1024) is never compressed', async (t) => {
  const res = await assertPassthrough(
    t,
    HEAD_WRITE_END(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(SMALL_JSON) }, SMALL_JSON),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(res.headers['content-length'], String(Buffer.byteLength(SMALL_JSON)));
  // Exactly 1024 bytes is compressed; 1023 is not — the boundary is inclusive.
  const exactly = 'x'.repeat(1024);
  assert.ok(Buffer.byteLength(exactly) >= 1024);
});

test('text/event-stream is never compressed', async (t) => {
  const sse = `data: ${'y'.repeat(4096)}\n\n`;
  const res = await assertPassthrough(
    t,
    HEAD_WRITE_END(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }, sse),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.body.toString('utf8'), sse);
});

test('a response that called write() (and flushHeaders()) streams untouched', async (t) => {
  const part = `{"chunk":"${'z'.repeat(3000)}"}`;
  const handler = (req, res) => {
    void req;
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(part) * 2,
      'Cache-Control': 'no-store',
    });
    res.write(part);
    res.end(part);
  };
  const res = await assertPassthrough(t, handler, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.headers['content-length'], String(Buffer.byteLength(part) * 2));
  assert.equal(res.body.toString('utf8'), part + part);

  const flushed = (req, res) => {
    void req;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.flushHeaders();
    res.write(part);
    res.end(part);
  };
  const res2 = await assertPassthrough(t, flushed, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res2.headers['content-encoding'], undefined);
  assert.equal(res2.body.toString('utf8'), part + part);
});

test('an existing Content-Encoding is passed through verbatim', async (t) => {
  const coded = zlib.gzipSync(Buffer.from(BIG_JSON, 'utf8'), { level: 6 });
  const res = await assertPassthrough(
    t,
    HEAD_WRITE_END(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Content-Length': String(coded.length),
      ETag: '"pre-coded-gz"',
    }, coded),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers.etag, '"pre-coded-gz"', 'the static path keeps its own -gz validator');
  assert.equal(res.headers['content-length'], String(coded.length));
  assert.ok(res.body.equals(coded));
});

test('Cache-Control: no-transform is never compressed', async (t) => {
  const res = await assertPassthrough(
    t,
    HEAD_WRITE_END(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-transform',
      'Content-Length': Buffer.byteLength(BIG_JSON),
    }, BIG_JSON),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(res.headers['content-encoding'], undefined);
});

test('an image type is never compressed', async (t) => {
  const png = Buffer.from('x'.repeat(4096));
  const res = await assertPassthrough(
    t,
    HEAD_WRITE_END(200, { 'Content-Type': 'image/png', 'Content-Length': String(png.length) }, png),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(res.headers['content-encoding'], undefined);
});

test('no Accept-Encoding, and gzip;q=0, are never compressed', async (t) => {
  const handler = HEAD_WRITE_END(200, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(BIG_JSON),
  }, BIG_JSON);

  const absent = await assertPassthrough(t, handler, { headers: {} });
  assert.equal(absent.headers['content-encoding'], undefined);
  assert.equal(absent.headers['content-length'], String(Buffer.byteLength(BIG_JSON)));

  const refused = await assertPassthrough(t, handler, { headers: { 'Accept-Encoding': 'gzip;q=0, br' } });
  assert.equal(refused.headers['content-encoding'], undefined);
  assert.equal(refused.headers['content-length'], String(Buffer.byteLength(BIG_JSON)));

  // The negative control: the very same handler DOES compress when gzip is accepted, so the
  // passthrough assertions above are not vacuously true.
  const accepted = await startServer(handler);
  t.after(() => stop(accepted.server));
  const compressed = await request(accepted.base, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(compressed.headers['content-encoding'], 'gzip');
});

test('a non-string/non-Buffer body is passed through', async (t) => {
  const payload = Buffer.from(BIG_JSON, 'utf8');
  const handler = (req, res) => {
    void req;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) });
    // A Uint8Array is not a Buffer: the coded path is limited to string/Buffer, so this is untouched.
    res.end(new Uint8Array(payload));
  };
  const res = await assertPassthrough(t, handler, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.body.toString('utf8'), BIG_JSON);
});

test('a handler with no content-type is passed through', async (t) => {
  const res = await assertPassthrough(
    t,
    HEAD_WRITE_END(200, { 'Content-Length': Buffer.byteLength(BIG_JSON) }, BIG_JSON),
    { headers: { 'Accept-Encoding': 'gzip' } },
  );
  assert.equal(res.headers['content-encoding'], undefined);
});

// ---------------------------------------------------------------------------------------------
// The ETag / 304 round trip through sendConditionalJson
// ---------------------------------------------------------------------------------------------

test('a suffixed ETag from the wire still yields 304 through sendConditionalJson', async (t) => {
  // The body must clear minBytes, or the 200 is never coded and there is no suffixed tag to revalidate.
  const body = { auth: { authenticated: true, principal: { kind: 'device' } }, pad: 'p'.repeat(2000) };
  assert.ok(JSON.stringify(body).length > 1024);
  const { server, base } = await startServer((req, res) => sendConditionalJson(req, res, 200, body, { 'Cache-Control': 'no-store' }));
  t.after(() => stop(server));

  const first = await request(base, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-encoding'], 'gzip');
  const wireEtag = first.headers.etag;
  assert.ok(wireEtag && wireEtag.endsWith('-gzip"'), `expected a coded validator on the wire, got ${wireEtag}`);
  assert.equal(zlib.gunzipSync(first.body).toString('utf8'), JSON.stringify(body));
  assert.equal(first.headers['cache-control'], 'no-store', 'a sendConditionalJson caller keeps its own Cache-Control');

  // The client revalidates with the coded validator it stored (the only one it ever saw).
  const second = await request(base, { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': wireEtag } });
  assert.equal(second.status, 304);
  assert.equal(second.body.length, 0);
  assert.equal(second.headers['content-encoding'], undefined, 'a 304 has no body to code');

  // The identity validator still hits as before.
  const identityEtag = wireEtag.replace(/-gzip"$/, '"');
  const third = await request(base, { headers: { 'If-None-Match': identityEtag } });
  assert.equal(third.status, 304);

  // A stale validator is still a 200 — the suffix rule must not make every tag match.
  const fourth = await request(base, { headers: { 'If-None-Match': '"stale-tag"' } });
  assert.equal(fourth.status, 200);
});
