'use strict';

const test = require('node:test');
const { describe, it, before, after } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const pluginHost = require('@memda/shared/plugin-host');
const brain = require('../brain');
const { drainResolutions } = require('../llm/portkey-resolve');
const { handleModelAdminApi } = require('../http/model-admin');

// A fictional plugin whose credential detector reads `<home>/.acme/gateway.json`. It is a plugin
// DIRECTORY: the host requires the package.json manifest, so a
// bare module file is refused before its detector registers.
function writeAcmePlugin(dir) {
  const pluginDir = path.join(dir, 'acme-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'acme-plugin', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  const file = path.join(pluginDir, 'index.js');
  fs.writeFileSync(file, `module.exports = { id: 'acme', apiVersion: 1, activate(api) {
    api.auth.registerMethod({ id: 'acme', label: 'Acme gateway' });
    api.credentials.registerDetector({ id: 'acme-gateway', label: 'Acme', authMethod: 'acme', gateway: 'portkey',
      detect({ home }) {
        try { return JSON.parse(require('fs').readFileSync(require('path').join(home, '.acme', 'gateway.json'), 'utf8')); }
        catch { return null; }
      } });
  } };`);
  return pluginDir;
}

// POST /api/models/gateways/import/:detectorId reads a
// plugin-detected credential and writes the gateway row server-side — the key
// never leaves the server, and the old read-only GET route is gone.
function makeJsonReq(method, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers: {},
    body: '',
    done,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; },
    end(chunk) { if (chunk) this.body += chunk.toString(); resolveDone(); },
  };
}

async function dispatch(pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return { status: res.statusCode, body: res.body };
}

function writeFixtureAcmeCredential(home) {
  fs.mkdirSync(path.join(home, '.acme'), { recursive: true });
  fs.writeFileSync(path.join(home, '.acme', 'gateway.json'), JSON.stringify({
    baseUrl: 'https://gateway.example.internal/v1',
    headers: { 'x-portkey-api-key': 'pk-unit-import-acme-key', 'x-portkey-provider': '@provider-example' },
    source: 'acme gateway file',
  }));
}

describe('POST /api/models/gateways/import/:detectorId', () => {
  // One initDb per file, in before(); each test only swaps HOME.
  let baseDir = null;
  let oldHome = null;
  before(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-detected-import-'));
    oldHome = process.env.HOME;
    pluginHost.loadPlugins({ host: 'test', force: true, env: { MEMDA_PLUGINS: writeAcmePlugin(baseDir) }, home: baseDir, logger: { log() {}, warn() {}, error() {} } });
    brain.closeDb(true);
    brain.initDb(path.join(baseDir, 'brain.db'));
  });
  after(async () => {
    process.env.HOME = oldHome;
    pluginHost.resetPluginHost();
    await drainResolutions();
    brain.closeDb(true);
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('creates portkey-gateway-acme-gateway server-side, never returns the key, and updates on a second POST', async () => {
    const home = path.join(baseDir, 'home-with-credential');
    fs.mkdirSync(home, { recursive: true });
    writeFixtureAcmeCredential(home);
    process.env.HOME = home;

    const first = await dispatch('/api/models/gateways/import/acme-gateway', 'POST');
    assert.equal(first.status, 200);
    assert.equal(first.body.includes('pk-unit-import-acme-key'), false, 'response must never contain the fixture key');
    const parsedFirst = JSON.parse(first.body);
    assert.equal(parsedFirst.gateway.id, 'portkey-gateway-acme-gateway');

    const second = await dispatch('/api/models/gateways/import/acme-gateway', 'POST');
    assert.equal(second.status, 200);
    assert.equal(second.body.includes('pk-unit-import-acme-key'), false);
    const parsedSecond = JSON.parse(second.body);
    assert.equal(parsedSecond.gateway.id, 'portkey-gateway-acme-gateway');

    const rows = brain.listModelProviders().filter((row) => row.type === 'portkey_gateway');
    assert.equal(rows.length, 1, 'a second import updates the same row rather than duplicating it');

    const missing = await dispatch('/api/models/gateways/portkey/import-claude-code', 'GET');
    assert.equal(missing.status, 404);
  });

  it('answers 404 when nothing is detected or the detector is unknown', async () => {
    const home = path.join(baseDir, 'home-without-credential');
    fs.mkdirSync(home, { recursive: true }); // no .acme directory at all
    process.env.HOME = home;
    const unknown = await dispatch('/api/models/gateways/import/no-such-detector', 'POST');
    assert.equal(unknown.status, 404);
    const res = await dispatch('/api/models/gateways/import/acme-gateway', 'POST');
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).error, 'detected credential not found: acme-gateway');
  });
});
