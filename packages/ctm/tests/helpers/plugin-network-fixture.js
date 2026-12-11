'use strict';

// Fixtures shared by the plugin-network / plugin-host-runtime tests: a throwaway data dir,
// a server-config seam that behaves like the REAL lib/server-config.js (its `override` rewrites what
// `get()` returns — the contract that used to make the origin ledger re-import its own overlay), and
// an adapter built over both. Every path is a mkdtemp under os.tmpdir(); no test here can reach
// the instance's own data dir.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const silentLogger = { log() {}, warn() {}, error() {} };

/** An operator-owned config value plus the override seam, exactly as lib/server-config.js spells it. */
function mutableServerConfig(initial = '') {
  const seam = {
    value: initial,
    published: [],
    get: () => seam.value,
    override: (name, value, reason) => { seam.published.push({ name, value, reason }); seam.value = value; },
  };
  return seam;
}

/** A throwaway data dir, removed when the test finishes. */
function makeDataDir(t, prefix = 'fixture-net-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAdapter(dataDir, serverConfig, extra = {}) {
  const pluginNetwork = require('../../lib/plugin-network');
  return pluginNetwork.createAdapter({ dataDir, serverConfig, logger: silentLogger, ...extra });
}


// ── plugin-host fixtures (the CTM plugin seams: ingress listener, public URL, origin) ──

const { EventEmitter } = require('node:events');

/** Write one fixture plugin (ingress listener + provider + origin); the caller loads them together. */
function writeFixturePlugin(dir, pluginId) {
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: pluginId, version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(pluginId)}, apiVersion: 1, requiredFeatures: ['ingress-control-v1', 'origin-ownership-v1', 'public-urls-v1'], activate(api) {
  api.ingress.registerListener({ id: 'edge', socketPath: () => '', trust: { host: () => 'edge.example.test', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true } });
  api.network.registerPublicUrlProvider('canonical', () => 'https://box.r.example.test');
  api.network.allowOrigin('https://relay.example.test');
} };`);
  return dir;
}

/** One fixture plugin loaded on its own; cleans the host + dir up when the test ends. */
function loadFixturePlugin(t, pluginId) {
  const pluginHost = require('@memda/shared/plugin-host');
  const dir = writeFixturePlugin(makeDataDir(t, `fixture-${pluginId}-`), pluginId);
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silentLogger, force: true });
  t.after(() => {
    pluginHost.resetPluginHost();
    pluginHost.clearHostAdapters();
  });
  return { dir, pluginHost };
}

/** A network adapter rooted in a throwaway dir (the default adapter writes into the REAL instance dir). */
function makeFixtureNetworkAdapter(t) {
  return makeAdapter(makeDataDir(t), mutableServerConfig(''));
}

/** The coordinator's own listener shape, so the attach hook runs without binding a socket. */
function makeFixtureListener(pathToSocket) {
  const server = new EventEmitter();
  server.listen = (p) => { server.listenCalls = (server.listenCalls || []).concat(p); return server; };
  return { id: 'ingress', path: pathToSocket, scheme: 'http', secure: false, server };
}

function makeFixtureSocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => { socket.destroyed = true; };
  return socket;
}

module.exports = {
  silentLogger, mutableServerConfig, makeDataDir, makeAdapter,
  writeFixturePlugin, loadFixturePlugin, makeFixtureNetworkAdapter, makeFixtureListener, makeFixtureSocket,
};
