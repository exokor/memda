'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const staticApi = require('../lib/api/static');
const { listRegisteredRoutes } = require('../lib/api-router');
const { resolveStaticResponseHead } = require('../lib/static-asset-etag');

test('static aliases are registered in one phase and API path classification is exact', () => {
  staticApi.configure({});
  staticApi.register();
  const rows = listRegisteredRoutes().filter((route) => route.group === 'static');
  assert.deepEqual(rows.map(({ phase, method, kind, spec }) => ({ phase, method, kind, spec })),
    ['/', '/index.html', '/m/', '/m', '/m/index.html', '/m/claim', '/m/claim.html', '/m/sw.js']
      .map((spec) => ({ phase: 'static', method: '*', kind: 'exact', spec })));
  assert.equal(staticApi.isApiPath('/api/health'), true);
  assert.equal(staticApi.isApiPath('/apix/health'), false);
});

test('static alias normalization preserves desktop, mobile, claim, and arbitrary assets', () => {
  assert.equal(staticApi.normalizeAssetPath('/'), '/index.html');
  assert.equal(staticApi.normalizeAssetPath('/m'), '/m/index.html');
  assert.equal(staticApi.normalizeAssetPath('/m/'), '/m/index.html');
  assert.equal(staticApi.normalizeAssetPath('/m/claim'), '/m/claim.html');
  assert.equal(staticApi.normalizeAssetPath('/public.js'), '/public.js');
  assert.equal(staticApi.isDesktopHtmlPath('/owner-login.html'), true);
  assert.equal(staticApi.isDesktopHtmlPath('/owner-pending.html'), true);
  assert.equal(staticApi.isDesktopHtmlPath('/pair-browser.html'), true);
  assert.equal(staticApi.isDesktopHtmlPath('/m/index.html'), false);
});

test('owner sign-in HTML receives the boot asset epoch before loading its external scripts', async () => {
  const html = '<link href="/css/owner-login.css?v=__CTM_ASSET_EPOCH__"><script src="/js/owner-login.js?v=__CTM_ASSET_EPOCH__"></script>';
  staticApi.configure({
    setup: { needsSetup: () => false },
    documentReview: { parseDocumentPathname: () => null },
    resolveStaticAssetBytes: async () => Buffer.from(html),
    pathModule: path,
    mimeTypes: { '.html': 'text/html' },
    staticIdentity: 'fixture-owner-epoch',
    resolveStaticResponseHead: () => ({ status: 200, headers: {} }),
    desktopTemplateConfig: () => ({}),
  });
  let body;
  await staticApi.handleStaticRequest({ headers: {} }, {
    writeHead: (status) => assert.equal(status, 200),
    end: (data) => { body = data.toString('utf8'); },
  }, new URL('http://localhost/owner-login.html'));
  assert.equal(body.includes('__CTM_ASSET_EPOCH__'), false);
  assert.equal(body, html.replaceAll('__CTM_ASSET_EPOCH__', 'fixture-owner-epoch'));
});

test('server owns no legacy route-chain literals after static extraction', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _handleHttpRequest(req, res)');
  const end = source.indexOf('\nconst _listenerConfigs', start);
  const handler = source.slice(start, end);
  assert.doesNotMatch(handler, /startsWith\('\/api\/'\)/);
  assert.doesNotMatch(handler, /url\.pathname === '\/'|url\.pathname === '\/index\.html'/);
  assert.doesNotMatch(handler, /url\.pathname === '\/m|filePath === '\/m/);
  assert.match(handler, /phase: 'static'/);
  assert.match(source, /staticApi\.configure\(\{/);
  assert.match(source, /staticApi\.register\(\);/);
});

// --- credential-free CORS reachability for the fixed public phone manifest --------
//
// The phone's boot-failure probe reads a PEER hub's public manifest with
// `mode: 'cors'`, `credentials: 'omit'`, `redirect: 'error'`, so a response the browser
// can actually read must carry `Access-Control-Allow-Origin: *` — and *only* the one
// fixed public manifest may. These cases drive the REAL handleStaticRequest with a
// configured deps object and a captured response sink, and the real
// lib/static-asset-etag validator decision, so every assertion is about the bytes and
// headers the server actually writes (never a source-text match).

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const MANIFEST_PATH = '/m/manifest.json';
const MANIFEST_IDENTITY = 'fixture-manifest-identity';
// The bytes the public/ tree actually boots for the phone manifest: a fixed, non-secret
// PWA manifest (id/name/icons/start_url), and deliberately > GZIP_MIN_BYTES so it has a
// gzip representation in production exactly like the other JSON/JS assets.
const MANIFEST_BYTES = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'manifest.json'));

const HTML_BYTES = Buffer.from('<html><body>phone shell</body></html>', 'utf8');
const JS_BYTES = Buffer.from(`// fixture asset\n${'const x = "payload";\n'.repeat(120)}`, 'utf8');
assert.ok(JS_BYTES.length >= 1024, `JS fixture must be gzip-eligible, got ${JS_BYTES.length}`);
const DESKTOP_MANIFEST_BYTES = Buffer.from('{"name":"Coding Task Manager","start_url":"/"}', 'utf8');

const ASSET_BYTES = new Map([
  [MANIFEST_PATH, MANIFEST_BYTES],
  ['/manifest.json', DESKTOP_MANIFEST_BYTES],
  ['/index.html', HTML_BYTES],
  ['/m/index.html', HTML_BYTES],
  ['/m/claim.html', HTML_BYTES],
  ['/js/app.js', JS_BYTES],
]);

function makeResponseSink() {
  const sink = {
    status: null,
    headers: null,
    body: null,
    ended: false,
    writeHead(status, headers) { sink.status = status; sink.headers = headers || {}; },
    end(body) {
      sink.body = (body === undefined || body === null) ? null : Buffer.from(body);
      sink.ended = true;
    },
  };
  return sink;
}

/**
 * Runs the real handler against a boot-map-shaped resolver. `method: null` omits the
 * property entirely: the pre-existing fixtures in this repo call the handler with a bare
 * `{ headers }` stand-in and the static route is registered `method: '*'`, so an absent
 * verb must behave as a read rather than losing the manifest's reachability header.
 * A HEAD response's body is stripped by Node's HTTP layer, not by this handler, so the
 * HEAD cases assert headers only.
 */
async function dispatchStatic({
  method = 'GET', url = MANIFEST_PATH, headers = {}, identity = MANIFEST_IDENTITY,
} = {}) {
  staticApi.configure({
    setup: { needsSetup: () => false },
    documentReview: { parseDocumentPathname: () => null },
    resolveStaticAssetBytes: async (assetPath) => ASSET_BYTES.get(assetPath) || null,
    pathModule: path,
    mimeTypes: MIME_TYPES,
    staticIdentity: identity,
    resolveStaticResponseHead,
    crypto: { randomBytes: (size) => Buffer.alloc(size, 7) },
    applySecurityHeaders: () => {},
    desktopTemplateConfig: () => ({}),
  });
  const req = { headers };
  if (method !== null) req.method = method;
  const sink = makeResponseSink();
  await staticApi.handleStaticRequest(req, sink, new URL(`http://test.invalid${url}`));
  return sink;
}

test('only GET/HEAD on exactly /m/manifest.json is CORS-readable', async () => {
  const cases = [
    { label: 'GET manifest', method: 'GET', url: MANIFEST_PATH, status: 200, cors: true },
    { label: 'HEAD manifest', method: 'HEAD', url: MANIFEST_PATH, status: 200, cors: true },
    { label: 'fixture with no method property at all', method: null, url: MANIFEST_PATH, status: 200, cors: true },
    { label: 'query string is not part of the path', method: 'GET', url: `${MANIFEST_PATH}?v=1`, status: 200, cors: true },
    { label: 'POST manifest', method: 'POST', url: MANIFEST_PATH, status: 200, cors: false },
    { label: 'PUT manifest', method: 'PUT', url: MANIFEST_PATH, status: 200, cors: false },
    { label: 'OPTIONS manifest', method: 'OPTIONS', url: MANIFEST_PATH, status: 200, cors: false },
    { label: 'alias /m', method: 'GET', url: '/m', status: 200, cors: false },
    { label: 'alias /m/', method: 'GET', url: '/m/', status: 200, cors: false },
    { label: 'alias /m/claim', method: 'GET', url: '/m/claim', status: 200, cors: false },
    { label: 'canonical mobile html', method: 'GET', url: '/m/index.html', status: 200, cors: false },
    { label: 'canonical claim html', method: 'GET', url: '/m/claim.html', status: 200, cors: false },
    { label: 'desktop shell html', method: 'GET', url: '/index.html', status: 200, cors: false },
    { label: 'sibling js asset', method: 'GET', url: '/js/app.js', status: 200, cors: false },
    { label: 'the DESKTOP manifest is a different fixed asset', method: 'GET', url: '/manifest.json', status: 200, cors: false },
    { label: 'suffix on the manifest path', method: 'GET', url: `${MANIFEST_PATH}.bak`, status: 404, cors: false },
    { label: 'subpath under the manifest path', method: 'GET', url: `${MANIFEST_PATH}/extra`, status: 404, cors: false },
    { label: 'extensionless manifest alias', method: 'GET', url: '/m/manifest', status: 404, cors: false },
    // WHATWG URL normalization turns the encoded dot segment into a plain one, so this
    // spelling IS the desktop manifest — served 200 like any other asset, and granted
    // nothing: the phone grant belongs to the literal /m/manifest.json path only.
    { label: 'dot segment normalizes to the desktop manifest, no phone CORS grant', method: 'GET', url: '/m/%2e%2e/manifest.json', status: 200, cors: false, pathname: '/manifest.json' },
    { label: 'api path (production answers /api/ at the auth wall first)', method: 'GET', url: '/api/instance/manifest', status: 404, cors: false },
  ];
  for (const c of cases) {
    if (c.pathname) {
      assert.equal(new URL(`http://test.invalid${c.url}`).pathname, c.pathname, `${c.label}: URL normalization`);
    }
    const sink = await dispatchStatic({ method: c.method, url: c.url });
    assert.equal(sink.status, c.status, `${c.label}: status`);
    assert.equal(sink.headers['Access-Control-Allow-Origin'], c.cors ? '*' : undefined, `${c.label}: allow-origin`);
    assert.equal(sink.headers['Access-Control-Allow-Credentials'], undefined, `${c.label}: no credentials`);
  }
});

test('the manifest grant is a bare wildcard — no reflection, no credentials, no Vary: Origin', async () => {
  const withOrigin = await dispatchStatic({ headers: { origin: 'https://peer.example' } });
  assert.equal(withOrigin.status, 200);
  const corsKeys = Object.keys(withOrigin.headers).filter((name) => name.toLowerCase().startsWith('access-control-'));
  assert.deepEqual(corsKeys, ['Access-Control-Allow-Origin'], 'exactly one CORS header, and no preflight-only ones');
  assert.equal(withOrigin.headers['Access-Control-Allow-Origin'], '*', 'a wildcard, never the request Origin');
  assert.equal(withOrigin.headers['Access-Control-Allow-Credentials'], undefined);
  assert.equal(withOrigin.headers['Set-Cookie'], undefined);
  assert.equal(withOrigin.headers.Vary, 'Accept-Encoding', 'the response never starts varying by Origin');

  const withoutOrigin = await dispatchStatic({ headers: {}, method: 'HEAD' });
  assert.equal(withoutOrigin.status, 200);
  assert.equal(withoutOrigin.headers['Access-Control-Allow-Origin'], '*', 'the grant does not depend on the request Origin');
});

test('manifest 200 identity keeps ETag/Cache-Control/Vary and serves the public bytes', async () => {
  assert.ok(MANIFEST_BYTES.length >= 1024,
    `the public manifest is a gzip-eligible JSON boot asset (${MANIFEST_BYTES.length} bytes); the gzip cases below rely on it`);
  const sink = await dispatchStatic({ headers: {} });
  assert.equal(sink.status, 200);
  assert.equal(sink.headers['Content-Type'], 'application/json');
  assert.equal(sink.headers.ETag, `"${MANIFEST_IDENTITY}"`);
  assert.equal(sink.headers['Cache-Control'], 'no-cache');
  assert.equal(sink.headers['Vary'], 'Accept-Encoding');
  assert.equal(sink.headers['Access-Control-Allow-Origin'], '*');
  assert.ok(sink.body.equals(MANIFEST_BYTES), 'the served bytes are the on-disk public manifest');

  // The wildcard grant is safe BECAUSE this asset is fixed and public: no machine,
  // session, token or roster field may ever appear in it.
  const parsed = JSON.parse(sink.body.toString('utf8'));
  assert.equal(parsed.start_url, '/m/');
  for (const key of ['token', 'deviceToken', 'machine', 'machines', 'session', 'sessions', 'instances', 'owner']) {
    assert.equal(parsed[key], undefined, `manifest must not carry ${key}`);
  }
});

test('the manifest gzip representation keeps the grant and its own validator', async () => {
  const sink = await dispatchStatic({ headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(sink.status, 200);
  assert.equal(sink.headers['Content-Encoding'], 'gzip');
  assert.equal(sink.headers.ETag, `"${MANIFEST_IDENTITY}-gz"`);
  assert.equal(sink.headers['Vary'], 'Accept-Encoding');
  assert.equal(sink.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(sink.headers['Access-Control-Allow-Credentials'], undefined);
  assert.ok(zlib.gunzipSync(sink.body).equals(MANIFEST_BYTES));
});

test('the manifest conditional 304 keeps the grant for both representations', async () => {
  const cases = [
    { label: 'identity validator', headers: { 'if-none-match': `"${MANIFEST_IDENTITY}"` }, etag: `"${MANIFEST_IDENTITY}"` },
    { label: 'gzip validator', headers: { 'if-none-match': `"${MANIFEST_IDENTITY}-gz"`, 'accept-encoding': 'gzip' }, etag: `"${MANIFEST_IDENTITY}-gz"` },
  ];
  for (const c of cases) {
    const sink = await dispatchStatic({ headers: c.headers });
    assert.equal(sink.status, 304, c.label);
    assert.equal(sink.headers['Access-Control-Allow-Origin'], '*', c.label);
    assert.equal(sink.headers['Access-Control-Allow-Credentials'], undefined, c.label);
    assert.equal(sink.headers.ETag, c.etag, c.label);
    assert.equal(sink.headers['Vary'], 'Accept-Encoding', c.label);
    assert.equal(sink.body, null, `${c.label}: 304 carries no body`);
  }
});

test('the grant survives the gzip-failure fallback (its 200 and its own 304)', async () => {
  const fallbackIdentity = 'fixture-manifest-gzip-fallback';
  const realGzip = zlib.gzip;
  const realWarn = console.warn;
  const warnings = [];
  zlib.gzip = (data, opts, cb) => cb(new Error('fixture: deflate unavailable'));
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const identitySink = await dispatchStatic({
      headers: { 'accept-encoding': 'gzip' },
      identity: fallbackIdentity,
    });
    assert.equal(identitySink.status, 200);
    assert.equal(identitySink.headers['Content-Encoding'], undefined, 'the fallback serves identity bytes');
    assert.equal(identitySink.headers.ETag, `"${fallbackIdentity}"`);
    assert.equal(identitySink.headers['Vary'], 'Accept-Encoding');
    assert.equal(identitySink.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(identitySink.headers['Access-Control-Allow-Credentials'], undefined);
    assert.ok(identitySink.body.equals(MANIFEST_BYTES));

    const notModifiedSink = await dispatchStatic({
      headers: { 'accept-encoding': 'gzip', 'if-none-match': `"${fallbackIdentity}"` },
      identity: fallbackIdentity,
    });
    assert.equal(notModifiedSink.status, 304, 'the fallback resolves its own identity validator');
    assert.equal(notModifiedSink.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(notModifiedSink.body, null);

    assert.equal(warnings.length, 2, `one REPORT line per failed compression, got ${warnings.length}`);
    assert.ok(warnings.every((line) => line.includes(MANIFEST_PATH)), warnings.join(' | '));
  } finally {
    zlib.gzip = realGzip;
    console.warn = realWarn;
  }
});

// --- the user public/ overlay -------------------------------------------------------------
//
// These cases drive the REAL serving boundary — server/parts/11-authorize-ws.js's
// _resolveStaticAssetBytes, wired into the real lib/api/static.js handler — against a real release
// boot snapshot and a real overlay snapshot, so every assertion is about the bytes and statuses the
// server would actually write (never a source-text match).

const os = require('node:os');
const {
  snapshotStaticTree, resolvePublicOverlayRoot, resolveStaticAssetIdentity,
} = require('../lib/boot-static-assets');

function writeFixtureTree(root, files) {
  for (const [relative, text] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  }
}

// The serving boundary reads INSTANCE_TAG / the boot maps / resolveStaticBytesSource off the
// process-wide generated state object (server/state.js). Held and restored so no case can leak
// state into another.
async function withServerState(values, fn) {
  const S = require('../server/state');
  const saved = Object.keys(values).map((key) => [key, S[key], Object.prototype.hasOwnProperty.call(S, key)]);
  Object.assign(S, values);
  try {
    return await fn(S);
  } finally {
    for (const [key, value, had] of saved) {
      if (had) S[key] = value; else delete S[key];
    }
  }
}

// Mirrors the production wiring at server/init/14.js: `identity` is
// S._staticAssetIdentity (server/init/01.js) and `bootStaticAsset` is overlay-first, so the
// handler here sees exactly what a booted server hands it.
function configureOverlayServing({ bootSnapshot, overlaySnapshot = null, identity, resolve }) {
  staticApi.configure({
    setup: { needsSetup: () => false },
    documentReview: { parseDocumentPathname: () => null },
    resolveStaticAssetBytes: resolve,
    bootStaticAsset: (assetPath) => overlaySnapshot?.get(assetPath) || bootSnapshot.get(assetPath),
    pathModule: path,
    mimeTypes: MIME_TYPES,
    staticIdentity: identity === undefined ? bootSnapshot.identity : identity,
    resolveStaticResponseHead,
    staticLiveReload: false,
    crypto: { randomBytes: (size) => Buffer.alloc(size, 7) },
    applySecurityHeaders: () => {},
    desktopTemplateConfig: () => ({}),
  });
}

async function getOverlayPath({ pathname, headers = {} }) {
  const sink = makeResponseSink();
  await staticApi.handleStaticRequest({ method: 'GET', headers }, sink,
    { pathname, searchParams: new URLSearchParams('') });
  return sink;
}

test('the public overlay replaces release bytes at the real serving boundary', async () => {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-release-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-data-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-outside-'));
  try {
    writeFixtureTree(path.join(releaseDir, 'public'), {
      'index.html': '<html><body>release index</body></html>',
      'css/app.css': 'release-css',
      'js/release-only.js': 'release-only',
      'm/index.html': '<html><body>release mobile</body></html>',
    });
    const overlayRoot = resolvePublicOverlayRoot(dataDir);
    writeFixtureTree(overlayRoot, {
      'index.html': '<html><body>overlay index</body></html>',
      'css/app.css': 'overlay-css',
      'js/added.js': 'overlay-added',
    });
    fs.writeFileSync(path.join(outsideDir, 'secret.js'), 'outside-secret');
    fs.symlinkSync(path.join(outsideDir, 'secret.js'), path.join(overlayRoot, 'leak.js'));

    const bootSnapshot = snapshotStaticTree(path.join(releaseDir, 'public'));
    const overlaySnapshot = snapshotStaticTree(overlayRoot);
    const { _resolveStaticAssetBytes } = require('../server/parts/11-authorize-ws');

    await withServerState({
      INSTANCE_TAG: 'primary',
      CTM_STATIC_LIVE_RELOAD_ENABLED: false,
      _bootStaticAssets: bootSnapshot,
      _overlayStaticAssets: overlaySnapshot,
      _overlayStaticRoot: overlayRoot,
      _bootStaticAssetsTime: Date.now(),
      __dirname: releaseDir,
    }, async () => {
      configureOverlayServing({ bootSnapshot, resolve: _resolveStaticAssetBytes });

      // The overlay's own index.html is what /index.html serves.
      const index = await getOverlayPath({ pathname: '/index.html' });
      assert.equal(index.status, 200);
      assert.equal(index.body.toString(), '<html><body>overlay index</body></html>');

      // The overlay wins for a path in both trees; a release-only path is byte-identical.
      assert.equal((await getOverlayPath({ pathname: '/css/app.css' })).body.toString(), 'overlay-css');
      assert.equal((await getOverlayPath({ pathname: '/js/release-only.js' })).body.toString(), 'release-only');
      assert.equal(bootSnapshot.get('/js/release-only.js').toString(), 'release-only');
      // A file the overlay ADDS serves too, and the release map is untouched by it.
      assert.equal((await getOverlayPath({ pathname: '/js/added.js' })).body.toString(), 'overlay-added');
      assert.equal(bootSnapshot.get('/js/added.js'), null);

      // The alias still resolves THROUGH the route table (it normalizes to /index.html),
      // /m/ keeps its release bytes, and API-path classification is unchanged.
      assert.equal(staticApi.normalizeAssetPath('/'), '/index.html');
      assert.equal((await getOverlayPath({ pathname: '/' })).body.toString(), '<html><body>overlay index</body></html>');
      assert.equal((await getOverlayPath({ pathname: '/m/' })).body.toString(), '<html><body>release mobile</body></html>');
      assert.equal(staticApi.isApiPath('/api/health'), true);

      // A traversal path is refused, never resolved outside the overlay root.
      for (const traversal of ['/../etc/passwd', '/a/../../b', '/..%2f..%2fetc/passwd']) {
        const refused = await getOverlayPath({ pathname: traversal });
        assert.equal(refused.status, 403, `${traversal} is refused`);
        assert.equal(refused.body.toString(), 'Forbidden');
      }
      assert.equal(await _resolveStaticAssetBytes('/../etc/passwd'), null);
      assert.equal(await _resolveStaticAssetBytes('/a/../../b'), null);

      // The overlay's symlink is skipped, so it is a plain 404 — never the outside file.
      const leak = await getOverlayPath({ pathname: '/leak.js' });
      assert.equal(leak.status, 404);
      assert.equal(leak.body.toString(), 'Not Found');
    });
  } finally {
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('an absent overlay root is a no-op and the overlay is probed before a dev-role live read', async () => {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-absent-release-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-absent-data-'));
  try {
    writeFixtureTree(path.join(releaseDir, 'public'), {
      'index.html': 'release-index-v1',
      'css/app.css': 'release-css',
    });
    const bootSnapshot = snapshotStaticTree(path.join(releaseDir, 'public'));
    const { _resolveStaticAssetBytes } = require('../server/parts/11-authorize-ws');

    // No overlay directory at all: an empty map, and boot still serves the release snapshot.
    const missingOverlay = snapshotStaticTree(resolvePublicOverlayRoot(dataDir), { optionalRoot: true });
    assert.equal(missingOverlay.size, 0);
    await withServerState({
      INSTANCE_TAG: 'primary',
      CTM_STATIC_LIVE_RELOAD_ENABLED: false,
      _bootStaticAssets: bootSnapshot,
      _overlayStaticAssets: missingOverlay,
      _bootStaticAssetsTime: Date.now(),
      __dirname: releaseDir,
    }, async () => {
      assert.equal((await _resolveStaticAssetBytes('/index.html')).toString(), 'release-index-v1');
      assert.equal((await _resolveStaticAssetBytes('/missing.js')), null);
    });

    // Dev role with live reload ON: a NEWER on-disk release file would normally win, but the
    // overlay probe runs FIRST, so an overlay entry beats the live disk read — while a path the
    // overlay does not own keeps the live-reload behaviour byte-for-byte.
    const overlayRoot = resolvePublicOverlayRoot(dataDir);
    writeFixtureTree(overlayRoot, { 'css/app.css': 'overlay-css' });
    const overlaySnapshot = snapshotStaticTree(overlayRoot);
    fs.writeFileSync(path.join(releaseDir, 'public', 'index.html'), 'release-index-v2');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(releaseDir, 'public', 'index.html'), future, future);
    fs.writeFileSync(path.join(releaseDir, 'public', 'css/app.css'), 'release-css-v2');
    fs.utimesSync(path.join(releaseDir, 'public', 'css/app.css'), future, future);

    await withServerState({
      INSTANCE_TAG: 'dev-14000',
      CTM_STATIC_LIVE_RELOAD_ENABLED: true,
      resolveStaticBytesSource: require('../lib/static-live-reload').resolveStaticBytesSource,
      _bootStaticAssets: bootSnapshot,
      _overlayStaticAssets: overlaySnapshot,
      _bootStaticAssetsTime: Date.now() - 10_000,
      __dirname: releaseDir,
    }, async () => {
      assert.equal((await _resolveStaticAssetBytes('/css/app.css')).toString(), 'overlay-css');
      assert.equal((await _resolveStaticAssetBytes('/index.html')).toString(), 'release-index-v2');
    });
  } finally {
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The validator (ETag / `?v=` immutable token / gzip validator / ASSET_EPOCH) is keyed on
// S._staticAssetIdentity (server/init/01.js, computed by resolveStaticAssetIdentity). If the overlay
// did not move it, a browser that cached the release css/js would revalidate to 304 and keep the OLD
// bytes while the server serves overlay ones — the served bytes and the validator would disagree.
test('the boot validator identity covers the overlay; an old release ETag revalidates to 200 with overlay bytes', async () => {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-etag-release-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-etag-data-'));
  try {
    writeFixtureTree(path.join(releaseDir, 'public'), {
      'index.html': 'release-index',
      'css/app.css': 'release-css',
    });
    const overlayRoot = resolvePublicOverlayRoot(dataDir);
    writeFixtureTree(overlayRoot, { 'css/app.css': 'overlay-css' });

    const bootSnapshot = snapshotStaticTree(path.join(releaseDir, 'public'));
    const overlaySnapshot = snapshotStaticTree(overlayRoot);
    const emptyOverlay = snapshotStaticTree(path.join(dataDir, 'no-such-overlay'), { optionalRoot: true });
    assert.equal(emptyOverlay.size, 0);
    const { _resolveStaticAssetBytes } = require('../server/parts/11-authorize-ws');

    // Exactly what server/init/01.js computes for S._staticAssetIdentity.
    const releaseIdentity = bootSnapshot.identity;
    const overlayIdentity = resolveStaticAssetIdentity(releaseIdentity, overlaySnapshot);
    assert.notEqual(overlayIdentity, releaseIdentity, 'a non-empty overlay moves the validator');

    await withServerState({
      INSTANCE_TAG: 'primary',
      CTM_STATIC_LIVE_RELOAD_ENABLED: false,
      _bootStaticAssets: bootSnapshot,
      _overlayStaticAssets: overlaySnapshot,
      _staticAssetIdentity: overlayIdentity,
      _bootStaticAssetsTime: Date.now(),
      __dirname: releaseDir,
    }, async () => {
      configureOverlayServing({
        bootSnapshot, overlaySnapshot, identity: overlayIdentity, resolve: _resolveStaticAssetBytes,
      });

      const asset = await getOverlayPath({ pathname: '/css/app.css' });
      assert.equal(asset.status, 200);
      assert.equal(asset.body.toString(), 'overlay-css');
      assert.equal(asset.headers.ETag, `"${overlayIdentity}"`);
      assert.notEqual(asset.headers.ETag, `"${releaseIdentity}"`);

      // The client that cached the RELEASE bytes holds the release validator. It must be re-sent the
      // overlay bytes with 200 — never answered 304 (which would keep bytes the server no longer has).
      const stale = await getOverlayPath({
        pathname: '/css/app.css', headers: { 'if-none-match': `"${releaseIdentity}"` },
      });
      assert.equal(stale.status, 200);
      assert.equal(stale.body.toString(), 'overlay-css');
      assert.equal(stale.headers.ETag, `"${overlayIdentity}"`);

      // This boot's own validator still revalidates to 304 (the cache-miss path is intact).
      const fresh = await getOverlayPath({
        pathname: '/css/app.css', headers: { 'if-none-match': `"${overlayIdentity}"` },
      });
      assert.equal(fresh.status, 304);
      assert.equal(fresh.body, null);
    });

    // NO overlay: the identity is the release identity VERBATIM, so no existing client is invalidated.
    const noOverlayIdentity = resolveStaticAssetIdentity(releaseIdentity, emptyOverlay);
    assert.equal(noOverlayIdentity, releaseIdentity);
    await withServerState({
      INSTANCE_TAG: 'primary',
      CTM_STATIC_LIVE_RELOAD_ENABLED: false,
      _bootStaticAssets: bootSnapshot,
      _overlayStaticAssets: emptyOverlay,
      _staticAssetIdentity: noOverlayIdentity,
      _bootStaticAssetsTime: Date.now(),
      __dirname: releaseDir,
    }, async () => {
      configureOverlayServing({
        bootSnapshot, overlaySnapshot: emptyOverlay, identity: noOverlayIdentity, resolve: _resolveStaticAssetBytes,
      });
      const plain = await getOverlayPath({ pathname: '/css/app.css' });
      assert.equal(plain.status, 200);
      assert.equal(plain.body.toString(), 'release-css');
      assert.equal(plain.headers.ETag, `"${releaseIdentity}"`);
      const revalidated = await getOverlayPath({
        pathname: '/css/app.css', headers: { 'if-none-match': `"${releaseIdentity}"` },
      });
      assert.equal(revalidated.status, 304);
    });
  } finally {
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The handler-level case above proves the composition; this one boots the REAL server.js, so it also
// proves the wiring in server/init/01.js + server/init/14.js — the release boot snapshot, the overlay
// snapshot in the data dir, and the identity the handler is configured with — with no fixture stand-in
// for any of the three.
test('a booted server serves overlay bytes under a validator that is not the release identity', async () => {
  const { startServer } = require('../tests/helpers/server-fixture');
  const { testFetch } = require('../../../tools/test-http');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-boot-data-'));
  let server = null;
  try {
    writeFixtureTree(resolvePublicOverlayRoot(dataDir), { 'css/app.css': 'overlay-css-from-boot' });
    // The validator a client cached BEFORE the overlay existed: the release tree's own identity,
    // computed here from the real `public/` directory this checkout boots.
    const releaseIdentity = snapshotStaticTree(path.join(__dirname, '..', 'public')).identity;

    server = await startServer({ dataDir });
    const live = await testFetch(`${server.url}/css/app.css`);
    const etag = live.headers.get('etag');
    assert.equal(live.status, 200);
    assert.equal(await live.text(), 'overlay-css-from-boot');
    assert.notEqual(etag, `"${releaseIdentity}"`, 'the boot validator must cover the overlay');

    const stale = await testFetch(`${server.url}/css/app.css`, {
      headers: { 'if-none-match': `"${releaseIdentity}"` },
    });
    assert.equal(stale.status, 200, 'a release-validator client is re-sent the overlay bytes');
    assert.equal(await stale.text(), 'overlay-css-from-boot');

    const fresh = await testFetch(`${server.url}/css/app.css`, { headers: { 'if-none-match': etag } });
    assert.equal(fresh.status, 304);
    if (fresh.body) await fresh.body.cancel();
  } finally {
    if (server) await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The page a browser loads reports the epoch the static handler embedded in it
// (`__CTM_ASSET_EPOCH__`, lib/api/static.js:334, = the handler's `staticIdentity`). The wire gate
// in server/parts/38-handle-client.js must accept exactly that value: comparing it against the
// RELEASE-only boot identity instead called every client of an overlay install stale and armed the
// reload-then-close nudge for a tab whose assets were current.
test('a client reporting the served page epoch is not asset-epoch-mismatch', async () => {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-epoch-release-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-epoch-data-'));
  try {
    writeFixtureTree(path.join(releaseDir, 'public'), {
      'index.html': '<script>window.__CTM_PAGE_EPOCH__ = "__CTM_ASSET_EPOCH__";</script>',
      'css/app.css': 'release-css',
    });
    const overlayRoot = resolvePublicOverlayRoot(dataDir);
    writeFixtureTree(overlayRoot, { 'css/app.css': 'overlay-css' });
    const bootSnapshot = snapshotStaticTree(path.join(releaseDir, 'public'));
    const overlaySnapshot = snapshotStaticTree(overlayRoot);
    const servedIdentity = resolveStaticAssetIdentity(bootSnapshot.identity, overlaySnapshot);
    assert.notEqual(servedIdentity, bootSnapshot.identity, 'the overlay moves the served epoch');
    const { _resolveStaticAssetBytes } = require('../server/parts/11-authorize-ws');

    // What a browser would actually report: the epoch the served page carries.
    let pageEpoch = '';
    await withServerState({
      INSTANCE_TAG: 'primary',
      CTM_STATIC_LIVE_RELOAD_ENABLED: false,
      _bootStaticAssets: bootSnapshot,
      _overlayStaticAssets: overlaySnapshot,
      _staticAssetIdentity: servedIdentity,
      _bootStaticAssetsTime: Date.now(),
      __dirname: releaseDir,
    }, async () => {
      configureOverlayServing({
        bootSnapshot, overlaySnapshot, identity: servedIdentity, resolve: _resolveStaticAssetBytes,
      });
      const html = await getOverlayPath({ pathname: '/index.html' });
      assert.equal(html.status, 200);
      const matched = /__CTM_PAGE_EPOCH__ = "([^"]*)"/.exec(html.body.toString());
      assert.ok(matched, 'the served page carries the substituted epoch');
      pageEpoch = matched[1];
      assert.equal(pageEpoch, servedIdentity, 'the page reports the epoch this boot served');
    });

    const { _applyClientBuildCompatibility } = require('../server/parts/38-handle-client');
    const buildInfo = require('../lib/client-build-info');
    const { negotiateFrameProtocol } = require('../lib/state-sync/frame-protocol');
    const check = (assetEpoch) => withServerState({
      sanitizeClientInfo: buildInfo.sanitizeClientInfo,
      terminalProtocolDecision: buildInfo.terminalProtocolDecision,
      TERMINAL_PROTOCOL_EPOCH: buildInfo.TERMINAL_PROTOCOL_EPOCH,
      negotiateFrameProtocol,
      _staticAssetIdentity: servedIdentity,
      _bootStaticAssets: bootSnapshot,
      _overlayStaticAssets: overlaySnapshot,
    }, async () => {
      const ws = { readyState: 1, clientBuild: null, clientId: 'fixture-client' };
      const decision = _applyClientBuildCompatibility(ws, {
        assetEpoch, terminalProtocol: buildInfo.TERMINAL_PROTOCOL_EPOCH,
      });
      return { ws, decision };
    });

    const current = await check(pageEpoch);
    assert.equal(current.decision.assetCompatible, true);
    assert.equal(current.ws.terminalProtocolReason, 'match');
    assert.equal(current.ws.terminalProtocolCompatible, true);

    // A genuinely stale tab — one that reports the RELEASE epoch — is still flagged, so the gate
    // keeps its teeth (this is exactly what the assertion above would have seen before the fix).
    const stale = await check(bootSnapshot.identity);
    assert.equal(stale.decision.assetCompatible, false);
    assert.equal(stale.ws.terminalProtocolReason, 'asset-epoch-mismatch');
  } finally {
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The static-asset-epoch watch tick hashes the RELEASE public/ dir on disk and hands that hash to
// the client-update advisory, which compares it against the epoch this boot served. Without the
// mapping, an overlay install compares an overlay-bearing epoch against a release-only hash and
// broadcasts a bogus `client-update-available` on every tick.
test('the asset-epoch watch tick invents no update advisory for an overlay install', async () => {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-tick-release-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-tick-data-'));
  try {
    writeFixtureTree(path.join(releaseDir, 'public'), { 'css/app.css': 'release-css' });
    const overlayRoot = resolvePublicOverlayRoot(dataDir);
    writeFixtureTree(overlayRoot, { 'css/app.css': 'overlay-css' });
    const bootSnapshot = snapshotStaticTree(path.join(releaseDir, 'public'));
    const overlaySnapshot = snapshotStaticTree(overlayRoot);
    const emptyOverlay = snapshotStaticTree(path.join(dataDir, 'no-such-overlay'), { optionalRoot: true });
    const servedIdentity = resolveStaticAssetIdentity(bootSnapshot.identity, overlaySnapshot);
    const diagnostics = require('../server/parts/58-api-diagnostics');
    const { buildClientUpdateAdvisory } = require('../lib/client-update-advisory');

    await withServerState({
      _staticAssetIdentity: servedIdentity,
      _overlayStaticAssets: overlaySnapshot,
      _bootStaticAssets: bootSnapshot,
      buildClientUpdateAdvisory,
      wss: { clients: [] },
      _pendingClientUpdateAdvisory: null,
      _lastClientUpdateAdvisoryIdentity: '',
    }, async () => {
      // The tick's own hash of the unchanged release tree is exactly the boot release identity;
      // mapped back it is this boot's served epoch, so the advisory comparison is a no-op.
      const diskHash = bootSnapshot.identity;
      assert.equal(diagnostics._servedEpochForDiskHash(diskHash), servedIdentity);
      assert.equal(buildClientUpdateAdvisory(servedIdentity, diagnostics._servedEpochForDiskHash(diskHash)), null);
      const refreshed = diagnostics._refreshClientUpdateAdvisory(diagnostics._servedEpochForDiskHash(diskHash));
      assert.equal(refreshed.changed, false);
      assert.equal(refreshed.cleared, true);
      assert.equal(refreshed.advisory, undefined);
    });

    // A real release-tree change still produces the advisory.
    fs.writeFileSync(path.join(releaseDir, 'public', 'css/app.css'), 'release-css-v2');
    const changedDisk = snapshotStaticTree(path.join(releaseDir, 'public')).identity;
    assert.notEqual(changedDisk, bootSnapshot.identity);
    await withServerState({
      _overlayStaticAssets: overlaySnapshot,
      _staticAssetIdentity: servedIdentity,
    }, async () => {
      const mapped = diagnostics._servedEpochForDiskHash(changedDisk);
      assert.notEqual(mapped, servedIdentity);
      const advisory = buildClientUpdateAdvisory(servedIdentity, mapped);
      assert.equal(advisory.type, 'client-update-available');
      assert.equal(advisory.currentEpoch, servedIdentity);
      assert.equal(advisory.diskEpoch, mapped);
    });

    // No overlay: the mapping is the identity function, so every value is unchanged.
    await withServerState({ _overlayStaticAssets: emptyOverlay }, async () => {
      assert.equal(diagnostics._servedEpochForDiskHash(bootSnapshot.identity), bootSnapshot.identity);
      assert.equal(diagnostics._servedEpochForDiskHash('anything-at-all'), 'anything-at-all');
    });
  } finally {
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
