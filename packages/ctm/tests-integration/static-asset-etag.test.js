'use strict';
// The static-asset ETag cache decision and its RED-proof procedure.
//
// RED-PROOF PROCEDURE (documented here since the fix lives partly in a pure lib
// module and partly as request/response wiring in server.js's static-serving site):
//   1. Unit layer (this file's first three tests): exercises
//      `lib/static-asset-etag.js#decideStaticAssetCacheResponse` directly. Before
//      the fix, this module did not exist — `require('../lib/static-asset-etag')`
//      itself would throw `Cannot find module`, which IS the red state. After
//      `git checkout <pre-fix-sha> -- lib/static-asset-etag.js` (the pre-fix commit),
//      running `node --test tests/static-asset-etag.test.js` fails with exactly that
//      MODULE_NOT_FOUND — confirmed by running:
//        `git show <pre-fix-sha>:packages/ctm/lib/static-asset-etag.js` -> fatal:
//        path 'packages/ctm/lib/static-asset-etag.js' does not exist in
//        the pre-fix revision (the file is net-new).
//   2. Integration layer (the fourth test, `real server response ...`): boots
//      server.js as an isolated child process on a random port (same harness as
//      tests/server-boot-smoke.test.js — never touches 3456/3457) and fetches a real
//      static asset. Re-running this exact test body against
//      `git show <pre-fix-sha>:packages/ctm/server.js` (copied over the worktree's
//      server.js) fails both assertions: no `etag` response header is present at all
//      (`assert.ok(res.headers.get('etag'))` throws `AssertionError [ERR_ASSERTION]:
//      The expression evaluated to a falsy value`), and the pre-fix Cache-Control is
//      literally `no-cache, no-store, must-revalidate` (fails
//      `assert.equal(res.headers.get('cache-control'), 'no-cache')`). That is the red
//      state for the integration layer.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../tests/helpers/server-fixture');

const { decideStaticAssetCacheResponse, computeStaticAssetETag } = require('../lib/static-asset-etag');
const { testFetch } = require('../../../tools/test-http');

test('computeStaticAssetETag: strong, quoted, keyed to the boot identity', () => {
  assert.equal(computeStaticAssetETag('abc123'), '"abc123"');
  assert.equal(computeStaticAssetETag(''), null);
  assert.equal(computeStaticAssetETag(null), null);
});

test('decideStaticAssetCacheResponse: fresh request (no If-None-Match) -> 200 with ETag + Cache-Control no-cache', () => {
  const decision = decideStaticAssetCacheResponse('deadbeef', undefined);
  assert.equal(decision.status, 200);
  assert.equal(decision.headers.ETag, '"deadbeef"');
  assert.equal(decision.headers['Cache-Control'], 'no-cache');
});

test('decideStaticAssetCacheResponse: matching If-None-Match -> 304, same validator headers, caller sends no body', () => {
  const decision = decideStaticAssetCacheResponse('deadbeef', '"deadbeef"');
  assert.equal(decision.status, 304);
  assert.equal(decision.headers.ETag, '"deadbeef"');
  assert.equal(decision.headers['Cache-Control'], 'no-cache');
});

test('decideStaticAssetCacheResponse: stale/mismatched If-None-Match -> 200 fresh, new ETag value', () => {
  const decision = decideStaticAssetCacheResponse('deadbeef', '"stale-from-prior-boot"');
  assert.equal(decision.status, 200);
  assert.equal(decision.headers.ETag, '"deadbeef"');
});

// --- Integration: real server, real static response, real headers -------------------
// Boots server.js via the shared server-fixture on the
// port the scheduler leased for this file (H-3: never Math.random() a port),
// isolated tmp CTM_DATA_DIR, never binds 3456/3457.
let DATA_DIR;
let server = null;
let BASE_URL;

before(async () => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-static-etag-'));
  server = await startServer({ dataDir: DATA_DIR });
  BASE_URL = server.url;
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  if (DATA_DIR) fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

// A real non-HTML boot asset. HTML is deliberately EXCLUDED from ETag/304 handling
// because index.html is template-substituted per request with process-env flag values
// and /m/ HTML gets a per-request CSP nonce — a tree-identity ETag cannot represent
// either, so templated HTML keeps the legacy no-store trio (asserted below).
const JS_ASSET = '/js/resume-state.js';

test('real server response: non-HTML static asset carries strong ETag + Cache-Control: no-cache', async () => {
  const res = await fetch(`${BASE_URL}${JS_ASSET}`);
  assert.equal(res.status, 200);
  const etag = res.headers.get('etag');
  assert.ok(etag, 'expected an ETag header, got none');
  // Undici fetch() sends `Accept-Encoding: gzip, deflate` by default, so
  // this response is the GZIP representation of the boot asset and carries the
  // per-encoding validator `"<identity>-gz"`. Both representations share the same
  // quoted-hex boot identity; only the suffix differs.
  assert.match(etag, /^"[0-9a-f]{10,}(-gz)?"$/, `expected a strong quoted hex ETag, got ${etag}`);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.equal(res.headers.get('vary'), 'Accept-Encoding');

  if (res.headers.get('content-encoding') === 'gzip') {
    assert.ok(etag.endsWith('-gz"'), `a gzip response must carry the gzip validator, got ${etag}`);
  }

  // An explicit identity negotiation must get the identity representation: no
  // Content-Encoding, and the identity validator without the -gz suffix.
  const identityRes = await testFetch(`${BASE_URL}${JS_ASSET}`, {
    headers: { 'Accept-Encoding': 'identity' },
  });
  assert.equal(identityRes.status, 200);
  assert.equal(identityRes.headers.get('content-encoding'), null,
    'an identity request must never receive a Content-Encoding');
  const identityEtag = identityRes.headers.get('etag');
  assert.ok(identityEtag, 'expected an identity ETag, got none');
  assert.doesNotMatch(identityEtag, /-gz"$/, 'an identity response must carry the identity validator');

  if (res.headers.get('content-encoding') === 'gzip') {
    // The decoded gzip body must equal the identity bytes. undici's fetch()
    // transparently decompresses the gzip body (arrayBuffer() already yields the
    // decoded payload) while still exposing the Content-Encoding header — so the
    // decoded response IS the gunzipped representation.
    const identityBody = Buffer.from(await identityRes.arrayBuffer());
    const decoded = Buffer.from(await res.arrayBuffer());
    assert.ok(decoded.equals(identityBody),
      'the decoded gzip representation must equal the identity bytes for the same boot asset');
  }
});

test('real server response: matching If-None-Match -> 304 with empty body, same ETag echoed back', async () => {
  const first = await testFetch(`${BASE_URL}${JS_ASSET}`);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  const second = await testFetch(`${BASE_URL}${JS_ASSET}`, { headers: { 'If-None-Match': etag } });
  assert.equal(second.status, 304);
  assert.equal(second.headers.get('etag'), etag);
  const body = await second.text();
  assert.equal(body, '');
});

test('real server response: stale If-None-Match -> 200 with fresh bytes and current ETag', async () => {
  const res = await testFetch(`${BASE_URL}${JS_ASSET}`, {
    headers: { 'If-None-Match': '"stale-value-from-a-prior-boot"' },
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.length > 0, 'expected full fresh body on ETag mismatch');
  assert.ok(res.headers.get('etag'));
});

test('real server response: templated HTML is excluded — no ETag, legacy no-store retained, never 304', async () => {
  const res = await testFetch(`${BASE_URL}/index.html`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), null,
    'index.html is per-request template-substituted; a tree-identity ETag must not cover it');
  assert.equal(res.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  const probe = await testFetch(`${BASE_URL}/index.html`, {
    headers: { 'If-None-Match': `"${'0'.repeat(16)}"` },
  });
  assert.equal(probe.status, 200, 'HTML must never be answered 304');
});
