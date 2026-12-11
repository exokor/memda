'use strict';

// A static asset requested with THIS boot's `?v=<staticIdentity>` is a pure
// boot-snapshot URL — the query token names the exact bytes — so it is served
// `public, max-age=31536000, immutable` and never revalidates over the relay.
//
// Red-before-green evidence: the pre-change `resolveStaticResponseHead` has no
// `immutable` behaviour at all and no `IMMUTABLE_CACHE_CONTROL` export, so every
// `{immutable:true}` assertion below fails against it (and `require` of the export
// is `undefined`). The PRE-change heads captured straight from the committed module
// (`git show HEAD:packages/ctm/lib/static-asset-etag.js`) are:
//   .js  200 -> {status:200, headers:{'Content-Type':'text/javascript','Cache-Control':'no-cache','ETag':'"id1"'}, etag:'"id1"'}
//   .js  304 -> same object with status 304
//   gzip 200 -> ETag '"id1-gz"', Cache-Control 'no-cache'
//   legacy string options 'gzip' -> identical to the object form
//   no identity -> {status:200, headers:{'Content-Type':...,'Cache-Control':'no-cache'}, etag:null}
//   .html -> {status:200, headers:{'Content-Type':...,'Cache-Control':'no-cache, no-store, must-revalidate',Pragma:'no-cache',Expires:'0'}}
// Pins exactly those objects for the immutable-absent/false paths.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const staticApi = require('../lib/api/static');
const {
  resolveStaticResponseHead,
  IMMUTABLE_CACHE_CONTROL,
} = require('../lib/static-asset-etag');

const JS = ['.js', 'text/javascript'];
const IMMUTABLE = 'public, max-age=31536000, immutable';

test('IMMUTABLE_CACHE_CONTROL is the one-year public immutable directive', () => {
  assert.equal(IMMUTABLE_CACHE_CONTROL, IMMUTABLE);
});

test('{immutable:true} + .js 200 carries the immutable head and its ETag', () => {
  const head = resolveStaticResponseHead('id1', undefined, ...JS, { immutable: true });
  assert.deepEqual(head, {
    status: 200,
    headers: {
      'Content-Type': 'text/javascript',
      'Cache-Control': IMMUTABLE,
      ETag: '"id1"',
    },
    etag: '"id1"',
  });
});

test('{immutable:true} + .js 304 keeps the ETag and 304 logic, only the directive changes', () => {
  const head = resolveStaticResponseHead('id1', '"id1"', ...JS, { immutable: true });
  assert.deepEqual(head, {
    status: 304,
    headers: {
      'Content-Type': 'text/javascript',
      'Cache-Control': IMMUTABLE,
      ETag: '"id1"',
    },
    etag: '"id1"',
  });
});

test('{immutable:true} + a non-matching If-None-Match is still 200 with immutable head', () => {
  const head = resolveStaticResponseHead('id1', '"other"', ...JS, { immutable: true });
  assert.equal(head.status, 200);
  assert.equal(head.headers['Cache-Control'], IMMUTABLE);
  assert.equal(head.headers.ETag, '"id1"');
});

test('{immutable:true} keeps the per-representation gzip validator', () => {
  const head = resolveStaticResponseHead('id1', undefined, ...JS, { encoding: 'gzip', immutable: true });
  assert.deepEqual(head, {
    status: 200,
    headers: {
      'Content-Type': 'text/javascript',
      'Cache-Control': IMMUTABLE,
      ETag: '"id1-gz"',
    },
    etag: '"id1-gz"',
  });
});

test('{immutable:false} and no options are byte-for-byte today\'s heads', () => {
  const TODAY = [
    [undefined, 'text/javascript', undefined, '"id1"'],
    [undefined, 'text/javascript', { immutable: false }, '"id1"'],
    [undefined, 'text/javascript', { encoding: 'identity' }, '"id1"'],
    [undefined, 'text/javascript', 'identity', '"id1"'],
    [undefined, 'text/javascript', { encoding: 'gzip' }, '"id1-gz"'],
    [undefined, 'text/javascript', 'gzip', '"id1-gz"'],
    [undefined, 'text/javascript', { encoding: 'gzip', immutable: false }, '"id1-gz"'],
  ];
  for (const [ifNoneMatch, contentType, options, etag] of TODAY) {
    const head = resolveStaticResponseHead('id1', ifNoneMatch, '.js', contentType, options);
    assert.deepEqual(head, {
      status: 200,
      headers: { 'Content-Type': contentType, 'Cache-Control': 'no-cache', ETag: etag },
      etag,
    }, JSON.stringify(options));
  }
  // 304 path, same discipline: the head object is today's verbatim.
  for (const options of [undefined, { immutable: false }, { encoding: 'identity', immutable: false }]) {
    assert.deepEqual(resolveStaticResponseHead('id1', '"id1"', ...JS, options), {
      status: 304,
      headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache', ETag: '"id1"' },
      etag: '"id1"',
    }, JSON.stringify(options));
  }
  // No-identity degenerate head is unchanged for both options shapes.
  for (const options of [undefined, { immutable: false }]) {
    assert.deepEqual(resolveStaticResponseHead('', undefined, ...JS, options), {
      status: 200,
      headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache' },
      etag: null,
    }, JSON.stringify(options));
  }
});

test('.html ignores the immutable option entirely', () => {
  const expected = {
    status: 200,
    headers: {
      'Content-Type': 'text/html',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    },
  };
  for (const options of [undefined, { immutable: true }, { immutable: false }, { encoding: 'gzip', immutable: true }]) {
    assert.deepEqual(resolveStaticResponseHead('id1', '"id1"', '.html', 'text/html', options), expected,
      JSON.stringify(options));
  }
});

test('only the exact boolean true enables immutable', () => {
  for (const value of [1, 'true', 'immutable', {}, [], null, 0]) {
    const head = resolveStaticResponseHead('id1', undefined, ...JS, { immutable: value });
    assert.equal(head.headers['Cache-Control'], 'no-cache', JSON.stringify(value));
  }
});

// --- (call-site wiring, in-process): the flag the handler computes ---------------
//
// `immutable` is decided in lib/api/static.js from the request URL, the live-reload role
// and templating; the module tests above cannot see any of that. These cases drive the
// REAL handleStaticRequest (only its byte source and boot map are faked) so the exact
// `!liveReload && !isTemplated && url.searchParams.get('v') === String(staticIdentity)` rule
// is pinned.

const IDENTITY = 'boot-identity-abcdef';
const JS_BYTES = Buffer.from('// fixture\nconst x = 1;\n'.repeat(80), 'utf8');

function makeResponseSink() {
  const sink = {
    status: null, headers: null, body: null,
    writeHead(status, headers) { sink.status = status; sink.headers = headers; },
    end(body) { sink.body = body === undefined ? null : Buffer.from(body); },
  };
  return sink;
}

function configure({ bytes = JS_BYTES, identity = IDENTITY, mimeTypes, bootBytes } = {}) {
  const deps = {
    setup: { needsSetup: () => false },
    documentReview: { parseDocumentPathname: () => null },
    resolveStaticAssetBytes: async () => bytes,
    pathModule: path,
    mimeTypes: mimeTypes || { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' },
    staticIdentity: identity,
    resolveStaticResponseHead,
    crypto: { randomBytes: () => Buffer.from('0'.repeat(16)) },
    applySecurityHeaders: () => {},
    desktopTemplateConfig: () => ({}),
  };
  if (bootBytes !== undefined) {
    deps.staticLiveReload = true;
    deps.bootStaticAsset = () => bootBytes;
  }
  staticApi.configure(deps);
  return async function request(rawUrl, headers = {}) {
    const sink = makeResponseSink();
    await staticApi.handleStaticRequest({ headers }, sink, new URL(`http://test.invalid${rawUrl}`));
    return sink;
  };
}

test('wiring: ?v=<staticIdentity> on a .js asset is immutable (200 and 304)', async () => {
  const request = configure();
  const hit = await request(`/js/app.js?v=${IDENTITY}`);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers['Cache-Control'], IMMUTABLE);
  assert.equal(hit.headers.ETag, `"${IDENTITY}"`);
  const revalidated = await request(`/js/app.js?v=${IDENTITY}`, { 'if-none-match': `"${IDENTITY}"` });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers['Cache-Control'], IMMUTABLE);
  assert.equal(revalidated.headers.ETag, `"${IDENTITY}"`);
});

test('wiring: every other URL shape keeps today\'s revalidating head', async () => {
  const request = configure();
  const cases = [
    ['/js/app.js?v=stale', 'a stale boot identity must still revalidate'],
    ['/js/app.js', 'no ?v= at all'],
    ['/js/app.js?v=', 'an empty ?v= is not the identity'],
    ['/js/app.js?v=', `${IDENTITY} `],
  ];
  for (const [rawUrl, why] of cases) {
    const sink = await request(rawUrl);
    assert.equal(sink.headers['Cache-Control'], 'no-cache', `${rawUrl} (${why})`);
    assert.equal(sink.headers.ETag, `"${IDENTITY}"`, rawUrl);
  }
  // /m/sw.js is templated (per-request substitution) → never immutable, even with ?v=<identity>.
  const sw = await request(`/m/sw.js?v=${IDENTITY}`);
  assert.equal(sw.headers['Cache-Control'], 'no-cache');
  // Templated HTML keeps the no-store trio whatever the query string says.
  const html = await request(`/m/?v=${IDENTITY}`, {});
  assert.equal(html.headers['Cache-Control'], 'no-cache, no-store, must-revalidate');
});

test('wiring: live reload disables immutable for the same ?v=<identity> URL', async () => {
  // `staticLiveReload: true` is set by passing a boot snapshot (the only role in which the
  // handler reads the boot map), which is exactly the mode whose bytes change under one identity.
  const request = configure({ bootBytes: JS_BYTES });
  for (const rawUrl of [`/js/app.js?v=${IDENTITY}`, '/js/app.js']) {
    const sink = await request(rawUrl);
    assert.equal(sink.headers['Cache-Control'], 'no-cache', `${rawUrl} must never be immutable under live reload`);
    assert.equal(sink.headers.ETag, `"${IDENTITY}"`, rawUrl);
  }
});

test('wiring: a gzip-negotiated ?v=<staticIdentity> asset is immutable with its own validator', async () => {
  const request = configure();
  const sink = await request(`/js/app.js?v=${IDENTITY}`, { 'accept-encoding': 'gzip' });
  assert.equal(sink.status, 200);
  assert.equal(sink.headers['Cache-Control'], IMMUTABLE);
  assert.equal(sink.headers.ETag, `"${IDENTITY}-gz"`);
  assert.equal(sink.headers['Vary'], 'Accept-Encoding');
});

test('wiring: the gzip-failure identity fallback keeps the immutable head', async () => {
  // The fallback re-resolves its own head for the SAME url/bytes, so it must carry the
  // immutable directive forward rather than silently dropping back to a revalidating head.
  // lib/api/static.js calls zlib.gzip off the shared core module, so a scoped patch forces
  // the failure path; a unique asset path keeps the success path out of the gzip cache.
  const zlib = require('node:zlib');
  const realGzip = zlib.gzip;
  const request = configure();
  zlib.gzip = (buf, opts, cb) => cb(new Error('forced gzip failure'));
  let sink;
  try {
    sink = await request(`/js/gzip-fallback.js?v=${IDENTITY}`, { 'accept-encoding': 'gzip' });
  } finally {
    zlib.gzip = realGzip;
  }
  assert.equal(sink.status, 200, 'a compression failure must never 500 the asset');
  assert.equal(sink.headers['Cache-Control'], IMMUTABLE);
  assert.equal(sink.headers.ETag, `"${IDENTITY}"`);
  assert.equal(sink.headers['Vary'], 'Accept-Encoding');
  assert.equal(sink.headers['Content-Encoding'], undefined);
});
