'use strict';

// The Memda
// agent-host dispatcher for plugin HTTP routes: access enforcement (local-only vs public-cors),
// preflight answered core-side from the plugin's declared origins, unknown paths 404'd, and the
// public-path gate + Origin reflection in http/auth.js. A FIXTURE plugin (never the relay) supplies
// the routes, so the test proves core's rules, not any particular plugin's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pluginHost = require('@memda/shared/plugin-host');
const { handlePluginRoutes } = require('../http/plugin-routes');
const { getAllowedOrigin, isAuthorizedRequest, isPublicRoute, requireBearer } = require('../http/auth');

const SITE_ORIGIN = 'https://site.example.test';
const PLUGIN_ID = 'fixture-routes';
const VIEWS = `/api/plugins/${PLUGIN_ID}/views`;
const ADMIN = `/api/plugins/${PLUGIN_ID}/admin`;

const silent = { log() {}, warn() {}, error() {} };

function fakeReq({ method = 'GET', url = '/', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  return { method, url, headers, socket: { remoteAddress } };
}

function fakeRes() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    writeHead(code, headers) {
      this.statusCode = code;
      for (const [name, value] of Object.entries(headers || {})) this.headers[String(name).toLowerCase()] = value;
      this.headersSent = true;
      return this;
    },
    end(chunk) { this.body += chunk == null ? '' : String(chunk); this.writableEnded = true; },
  };
}

// Load the fixture plugin once for the file; every test after this sees its two agent routes.
function loadFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-routes-'));
  t.after(() => {
    pluginHost.resetPluginHost();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The manifest value is required, so the fixture declares it too.
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: PLUGIN_ID, version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(PLUGIN_ID)}, apiVersion: 1, activate(api) {
    api.http.registerRoutes({ host: 'agent', access: 'public-cors', cors: { origins: [${JSON.stringify(SITE_ORIGIN)}] },
      routes: [{ method: 'GET', path: '/views', handler: (req, res, ctx) => ctx.json(res, 200, { ok: true, dataDir: typeof ctx.dataDir }) }] });
    api.http.registerRoutes({ host: 'agent', access: 'local-only',
      routes: [{ method: 'POST', path: '/admin', handler: (req, res, ctx) => ctx.json(res, 200, { ran: true }) }] });
  } };`);
  const status = pluginHost.loadPlugins({ host: 'memda', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [[PLUGIN_ID, 'active']]);
  return dir;
}

test('a public-cors agent route answers GET and reflects its declared Origin', async (t) => {
  loadFixture(t);
  const url = new URL(VIEWS, 'http://localhost');

  const res = fakeRes();
  const handled = await handlePluginRoutes(fakeReq({ url: VIEWS, headers: { origin: SITE_ORIGIN } }), res, url, { dataDir: '/tmp/whatever' });
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], SITE_ORIGIN);
  assert.equal(res.headers.vary, 'Origin');
  assert.deepEqual(JSON.parse(res.body), { ok: true, dataDir: 'string' });

  // An unlisted Origin still gets the response (public-cors is not origin-gated for serving), but
  // no ACAO — so the browser blocks the caller from reading it.
  const evil = fakeRes();
  await handlePluginRoutes(fakeReq({ url: VIEWS, headers: { origin: 'https://evil.example.test' } }), evil, url, {});
  assert.equal(evil.statusCode, 200);
  assert.equal('access-control-allow-origin' in evil.headers, false);
  assert.equal('vary' in evil.headers, false);
});

test('the preflight is answered core-side from the route declaration', async (t) => {
  loadFixture(t);
  const url = new URL(VIEWS, 'http://localhost');

  const res = fakeRes();
  const handled = await handlePluginRoutes(fakeReq({ method: 'OPTIONS', url: VIEWS, headers: { origin: SITE_ORIGIN } }), res, url, {});
  assert.equal(handled, true);
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['access-control-allow-origin'], SITE_ORIGIN);
  assert.equal(res.headers['access-control-allow-methods'], 'GET');
  assert.equal(res.headers['access-control-allow-headers'], 'Content-Type');
  assert.equal(res.headers['access-control-max-age'], '600');
  assert.equal(res.headers.vary, 'Origin');

  // Unlisted Origin → 204 with no CORS headers at all.
  const evil = fakeRes();
  await handlePluginRoutes(fakeReq({ method: 'OPTIONS', url: VIEWS, headers: { origin: 'https://evil.example.test' } }), evil, url, {});
  assert.equal(evil.statusCode, 204);
  assert.equal('access-control-allow-origin' in evil.headers, false);
  assert.equal('access-control-allow-methods' in evil.headers, false);
});

test('a local-only agent route is loopback-gated by provenance, not the socket address', async (t) => {
  loadFixture(t);
  const url = new URL(ADMIN, 'http://localhost');

  const remote = fakeRes();
  const handled = await handlePluginRoutes(fakeReq({ method: 'POST', url: ADMIN, remoteAddress: '203.0.113.9' }), remote, url, {});
  assert.equal(handled, true);
  assert.equal(remote.statusCode, 403);
  assert.deepEqual(JSON.parse(remote.body), { error: 'local only' });

  const local = fakeRes();
  await handlePluginRoutes(fakeReq({ method: 'POST', url: ADMIN, headers: { host: 'localhost' }, remoteAddress: '127.0.0.1' }), local, url, {});
  assert.equal(local.statusCode, 200);
  assert.deepEqual(JSON.parse(local.body), { ran: true });
});

test('an unknown plugin path 404s and a non-plugin path is declined', async (t) => {
  loadFixture(t);
  const missing = fakeRes();
  const unknown = '/api/plugins/none/x';
  const handled = await handlePluginRoutes(fakeReq({ url: unknown }), missing, new URL(unknown, 'http://localhost'), {});
  assert.equal(handled, true);
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(JSON.parse(missing.body), { error: 'not found' });

  const other = fakeRes();
  const declined = await handlePluginRoutes(fakeReq({ url: '/api/memda/health' }), other, new URL('/api/memda/health', 'http://localhost'), {});
  assert.equal(declined, false);
  assert.equal(other.statusCode, null);
});

test('auth.js opens the public-path gate and reflects the route Origin', async (t) => {
  loadFixture(t);
  assert.equal(isPublicRoute(VIEWS, 'GET'), true);
  assert.equal(isPublicRoute(VIEWS, 'OPTIONS'), true);
  assert.equal(isPublicRoute(ADMIN, 'POST'), false);
  assert.equal(isPublicRoute('/api/memda/nope', 'GET'), false);

  // The public-cors route authorizes an off-box caller that carries a valid Origin.
  const remote = fakeReq({ url: VIEWS, headers: { origin: SITE_ORIGIN, host: 'memda.example.test' }, remoteAddress: '203.0.113.9' });
  assert.equal(isAuthorizedRequest(remote, VIEWS, ''), true);
  assert.equal(getAllowedOrigin(fakeReq({ url: VIEWS, headers: { origin: SITE_ORIGIN } })), SITE_ORIGIN);
  assert.match(getAllowedOrigin(fakeReq({ url: VIEWS, headers: { origin: 'https://evil.example.test' } })), /^http:\/\/127\.0\.0\.1:\d+$/);
});

// The bearer check is constant-time (sha256 + timingSafeEqual) and accepts EXACTLY
// `Bearer <token>`. It must never throw on an odd header shape, and a non-string header (a
// duplicate `Authorization` header arrives as an array) is never a match.
test('requireBearer matches only `Bearer <token>` and is robust to non-string headers', () => {
  const token = 's3cret-token';
  const req = (authorization) => (authorization === undefined
    ? { headers: {} }
    : { headers: { authorization } });

  assert.equal(requireBearer(req(`Bearer ${token}`), token), true, 'the exact header matches');
  assert.equal(requireBearer(req(`Bearer ${token}x`), token), false, 'a longer token does not match');
  assert.equal(requireBearer(req(`Bearer ${token.slice(0, -1)}`), token), false, 'a shorter token does not match');
  assert.equal(requireBearer(req(`bearer ${token}`), token), false, 'the scheme is case-sensitive, as before');
  assert.equal(requireBearer(req(`Bearer  ${token}`), token), false, 'two spaces are not the one-space form');
  assert.equal(requireBearer(req(`Basic ${token}`), token), false, 'a different scheme is refused');
  assert.equal(requireBearer(req(undefined), token), false, 'a missing header is refused');
  assert.equal(requireBearer(req(token), token), false, 'the bare token is refused');

  // Odd shapes must not throw: an array header (duplicated header) and a non-string header value.
  assert.equal(requireBearer({ headers: { authorization: [`Bearer ${token}`] } }, token), false, 'an array header is never a match');
  assert.equal(requireBearer({ headers: { authorization: 42 } }, token), false, 'a numeric header is never a match');

  // An empty/absent token is never accepted, even when the header is exactly `Bearer `.
  assert.equal(requireBearer(req('Bearer '), ''), false, 'an empty expected token never matches');
  assert.equal(requireBearer(req('Bearer '), undefined), false, 'an undefined expected token never matches');
});
