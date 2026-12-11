'use strict';

// The `/api/plugins/*`
// dispatch must sit in `routeMemdaApi`, NOT inside the frozen `handleMemdaApi` — that body's
// `/api/memda` prefix guard returns first for every `/api/plugins/...` path, so the in-body dispatch
// was unreachable over real HTTP (every plugin route 404'd). `tests/plugin-routes.test.js` calls
// `handlePluginRoutes` directly, so it never saw that guard.
//
// These tests therefore drive a REAL `http.createServer` wrapping `api.routeMemdaApi` — the same call
// shape `server.js` uses — and speak real HTTP to the listening port. Nothing here is a fake req.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const api = require('../api-memda.js');
const pluginHost = require('@memda/shared/plugin-host');

const SITE_ORIGIN = 'https://site.example.test';
const PLUGIN_ID = 'fixture-routes-http';
const VIEWS = `/api/plugins/${PLUGIN_ID}/views`;

const silent = { log() {}, warn() {}, error() {} };

// One real request against the listening port. Returns the status, the raw
// (lower-cased) response headers and the parsed JSON body (or null when empty —
// a 204 preflight has no body).
function request(method, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = text; }
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

let fixtureDir;
let server;
let port;

describe('agent-host plugin routes are reachable over real HTTP', () => {
  before(async () => {
    // The same fixture plugin `tests/plugin-routes.test.js` uses: one public-cors GET route that
    // declares its allowed Origin. Written to a mkdtemp dir so no repo file is touched.
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-routes-http-'));
    // The manifest value is required, so the fixture declares it too.
    fs.writeFileSync(path.join(fixtureDir, 'package.json'), JSON.stringify({ name: PLUGIN_ID, version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
    fs.writeFileSync(path.join(fixtureDir, 'index.js'), `module.exports = { id: ${JSON.stringify(PLUGIN_ID)}, apiVersion: 1, activate(api) {
      api.http.registerRoutes({ host: 'agent', access: 'public-cors', cors: { origins: [${JSON.stringify(SITE_ORIGIN)}] },
        routes: [{ method: 'GET', path: '/views', handler: (req, res, ctx) => ctx.json(res, 200, { ok: true }) }] });
    } };`);
    const status = pluginHost.loadPlugins({ host: 'memda', env: { MEMDA_PLUGINS: fixtureDir }, home: fixtureDir, repoRoot: fixtureDir, logger: silent, force: true });
    assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [[PLUGIN_ID, 'active']]);

    // The server is in-process, so it binds port 0 and reads back the kernel-assigned port: no
    // probe-close-rebind window for another process to take the number (EADDRINUSE flake), and
    // nothing is left sitting idle.
    server = http.createServer((req, res) => {
      const handled = api.routeMemdaApi(req, res, new URL(req.url, 'http://localhost'), {});
      if (handled === false) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    port = server.address().port;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    pluginHost.resetPluginHost();
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('an agent-host plugin route answers over real HTTP', async () => {
    const res = await request('GET', VIEWS, { Origin: SITE_ORIGIN });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.equal(res.headers['access-control-allow-origin'], SITE_ORIGIN);
  });

  it('the preflight is answered over real HTTP', async () => {
    const res = await request('OPTIONS', VIEWS, { Origin: SITE_ORIGIN });
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], SITE_ORIGIN);
    assert.equal(res.headers['access-control-allow-methods'], 'GET');
  });

  it('an unknown plugin path 404s and /api/memda/* still reaches the built-in dispatcher', async () => {
    const missing = await request('GET', '/api/plugins/nope/x', {});
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: 'not found' });

    // The built-in /api/memda/health branch (api-memda.js `handleMemdaApi`) answers 200 — proof
    // the plugin dispatch above did not swallow the /api/memda/* prefix (its early `return false`
    // is what lets handleMemdaApi run) and that the guard order is still right.
    const health = await request('GET', '/api/memda/health', {});
    assert.notEqual(health.status, 404);
    assert.equal(health.status, 200);
    assert.equal(health.body?.status, 'ok');
  });
});
