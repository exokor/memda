'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-test-'));
const silent = { log() {}, warn() {}, error() {} };

// Every plugin needs a package.json declaring `memda.apiVersion`, so fixtures
// carry one by default; pass `manifest: null` (or your own object) to test a bad manifest.
function writePlugin(name, body, { manifest = { plugin: true, apiVersion: 1 } } = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const pkg = { name, version: '1.0.0', main: 'index.js' };
  if (manifest !== null) pkg.memda = manifest;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, 'index.js'), body);
  return dir;
}

beforeEach(() => host.resetPluginHost());
after(() => {
  host.resetPluginHost();
  delete globalThis.__pluginHostTestCaptured;
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('no plugins configured: every registry is empty and loading is a no-op', () => {
  const status = host.loadPlugins({ host: 'test', env: {}, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.loaded, true);
  assert.deepEqual(status.plugins, []);
  assert.deepEqual(host.listCredentialDetectors(), []);
  assert.deepEqual(host.getValidAuthMethods(), [...host.BUILTIN_AUTH_METHODS]);
  assert.deepEqual(host.listRestrictedHosts(), []);
  assert.deepEqual(host.listToolDefinitions(), []);
  assert.equal(host.applyDetectedCredentialEnv({ env: { HOME: tmp }, home: tmp, logger: silent }), null);
});

test('loads plugins from config.json and MEMDA_PLUGINS; registries are populated', () => {
  const a = writePlugin('a', `module.exports = { id: 'a', apiVersion: 1, activate(api) {
    api.auth.registerMethod({ id: 'corp', label: 'Corp gateway' });
    api.network.addRestrictedHosts(['secret.acme.internal']);
    api.network.addDevAllowlist(['gateway.acme.internal']);
    api.approvals.setToolRisk('mcp__acme__*', 'low');
    api.tools.register({ name: 'acme_lookup', description: 'd', handler: async () => 'ok' });
  } };`);
  const b = writePlugin('b', `module.exports = { id: 'b', apiVersion: 1, activate(api) {
    api.mcp.registerManagedServer({ name: 'acme-helpers', serverClass: 'shared', censusPattern: /acme-helpers/i });
  } };`);
  fs.mkdirSync(path.join(tmp, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.memda', 'config.json'), JSON.stringify({ plugins: [a] }));
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: b }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['a', 'active'], ['b', 'active']]);
  assert.ok(host.isValidAuthMethod('corp'));
  assert.ok(!host.isValidAuthMethod('nope'));
  assert.deepEqual(host.listRestrictedHosts(), ['secret.acme.internal']);
  assert.deepEqual(host.listDevAllowlist(), ['gateway.acme.internal']);
  assert.deepEqual(host.listToolRiskOverrides(), [{ pattern: 'mcp__acme__*', level: 'low' }]);
  assert.equal(host.getTool('acme_lookup').pluginId, 'a');
  assert.equal(host.listManagedMcpServers()[0].name, 'acme-helpers');
  fs.rmSync(path.join(tmp, '.memda'), { recursive: true, force: true });
});

// The helper-profile convention lives in plugins, not core.
test('addHelperProfile registers dir/projectId patterns and listHelperProfilePatterns reads them back', () => {
  const a = writePlugin('hp', `module.exports = { id: 'hp', apiVersion: 1, activate(api) {
    api.cliWrappers.addHelperProfile({ dirPattern: /helpers$/i, projectIdPattern: /^corp-/, label: 'X helper' });
  } };`);
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: a }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['hp', 'active']]);
  const [rule] = host.listHelperProfilePatterns();
  assert.equal(rule.label, 'X helper');
  assert.ok(rule.dirPattern.test('acme-helpers'), 'the registered dirPattern is live');
  assert.ok(rule.projectIdPattern.test('corp-x'));
});

test('addHelperProfile rejects a non-RegExp dirPattern/projectIdPattern with a TypeError', () => {
  const dir = writePlugin('hp-bad', `module.exports = { id: 'hp-bad', apiVersion: 1, activate(api) {
    globalThis.__pluginHostTestCaptured = api;
  } };`);
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
  const api = globalThis.__pluginHostTestCaptured;
  assert.throws(() => api.cliWrappers.addHelperProfile({ dirPattern: 'helpers$' }), TypeError);
  assert.throws(() => api.cliWrappers.addHelperProfile({}), TypeError);
  assert.throws(() => api.cliWrappers.addHelperProfile({ dirPattern: /helpers$/, projectIdPattern: 'corp' }), TypeError);
  assert.deepEqual(host.listHelperProfilePatterns(), [], 'a refused registration is not stored');
});

test('a throwing plugin is reported, rolled back, and does not crash the host', () => {
  const bad = writePlugin('bad', `module.exports = { id: 'bad', apiVersion: 1, activate(api) {
    api.network.addRestrictedHosts(['x.acme.internal']);
    throw new Error('boom');
  } };`);
  const missing = path.join(tmp, 'does-not-exist');
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${bad},${missing}` }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => p.status), ['failed', 'failed']);
  assert.deepEqual(host.listRestrictedHosts(), []);
  assert.equal(host.getDiagnostics().filter((d) => d.level === 'error').length, 2);
});

test('apiVersion mismatch and a restricted host on the dev allowlist are rejected', () => {
  const old = writePlugin('old', `module.exports = { id: 'old', apiVersion: 0, activate() {} };`);
  const clash = writePlugin('clash', `module.exports = { id: 'clash', apiVersion: 1, activate(api) {
    api.network.addRestrictedHosts(['x.acme.internal']);
    api.network.addDevAllowlist(['x.acme.internal']);
  } };`);
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${old},${clash}` }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => p.status), ['failed', 'failed']);
  assert.deepEqual(host.listDevAllowlist(), []);
});

test('credential detector: env injection only without a real key, describe masks secrets', () => {
  const det = writePlugin('det', `module.exports = { id: 'det', apiVersion: 1, activate(api) {
    api.credentials.registerDetector({ id: 'acme-gw', label: 'Acme gateway', authMethod: 'corp', gateway: 'portkey',
      detect: ({ home }) => ({ baseUrl: 'https://gw.acme.internal/v1', headers: { 'x-portkey-api-key': 'pk-fake-123456' }, source: 'acme file in ' + home }) });
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: det }, home: tmp, logger: silent, repoRoot: tmp });
  const withKey = { HOME: tmp, ANTHROPIC_API_KEY: 'sk-real' };
  assert.equal(host.applyDetectedCredentialEnv({ env: withKey, logger: silent }), null);
  assert.equal(withKey.ANTHROPIC_CUSTOM_HEADERS, undefined);
  const env = { HOME: tmp };
  assert.equal(host.applyDetectedCredentialEnv({ env, logger: silent }), 'acme-gw');
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, 'x-portkey-api-key: pk-fake-123456');
  assert.equal(Buffer.from(env.ANTHROPIC_CUSTOM_HEADERS_B64, 'base64').toString(), env.ANTHROPIC_CUSTOM_HEADERS);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-ant-api03-unused');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://gw.acme.internal/v1');
  const [listed] = host.describeCredentialDetectors({ env: { HOME: tmp }, home: tmp });
  assert.equal(listed.detected, true);
  assert.equal(listed.headers['x-portkey-api-key'], '\u2022\u2022\u2022\u20223456');
});

function loadOne(dir, env = {}) {
  host.resetPluginHost();
  return host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir, ...env }, home: tmp, logger: silent, repoRoot: tmp }).plugins[0];
}

function writePackagePlugin(name, { exportVersion, pkgVersion, id = name }) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const pkg = { name, version: '1.2.3', main: 'index.js' };
  // The manifest value is required. A case that only names an export version still
  // gets a manifest carrying the same number, so the "too old"/"too new"/"not an integer"
  // diagnostics stay reachable; pass neither version for a package.json with no `memda` block.
  const declared = pkgVersion !== undefined ? pkgVersion : exportVersion;
  if (declared !== undefined) pkg.memda = { apiVersion: declared };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  const exported = exportVersion === undefined ? '' : `apiVersion: ${JSON.stringify(exportVersion)}, `;
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: '${id}', ${exported}activate() {} };`);
  return dir;
}

test('apiVersion: the host supports a set; too old and too new get distinct diagnostics', () => {
  assert.deepEqual([...host.SUPPORTED_API_VERSIONS], [1]);
  assert.ok(host.SUPPORTED_API_VERSIONS.includes(host.API_VERSION));
  const ok = loadOne(writePackagePlugin('v-ok', { exportVersion: 1 }));
  assert.equal(ok.status, 'active');
  assert.equal(ok.apiVersion, 1);
  const old = loadOne(writePackagePlugin('v-old', { exportVersion: 0 }));
  assert.equal(old.status, 'failed');
  assert.match(old.error, /older than the oldest this host supports \(1\); update the plugin/);
  const newer = loadOne(writePackagePlugin('v-new', { exportVersion: 2 }));
  assert.equal(newer.status, 'failed');
  assert.match(newer.error, /newer than this host supports \(up to 1\); update Memda/);
  const bogus = loadOne(writePackagePlugin('v-bogus', { exportVersion: '1' }));
  assert.match(bogus.error, /non-negative integer/);
  assert.deepEqual(host.getStatus().supportedApiVersions, [1]);
});

test('apiVersion: package.json memda.apiVersion is accepted alone and must agree with the export', () => {
  const pkgOnly = loadOne(writePackagePlugin('p-only', { pkgVersion: 1 }));
  assert.equal(pkgOnly.status, 'active');
  assert.equal(pkgOnly.apiVersion, 1);
  const agree = loadOne(writePackagePlugin('p-agree', { exportVersion: 1, pkgVersion: 1 }));
  assert.equal(agree.status, 'active');
  const clash = loadOne(writePackagePlugin('p-clash', { exportVersion: 1, pkgVersion: 2 }));
  assert.equal(clash.status, 'failed');
  assert.match(clash.error, /memda\.apiVersion is 2; make them agree/);
  const none = loadOne(writePackagePlugin('p-none', {}));
  assert.equal(none.status, 'failed');
  assert.equal(none.code, 'plugin_api_version_missing');
  assert.match(none.error, /plugin_api_version_missing/);
  const pkgNew = loadOne(writePackagePlugin('p-new', { pkgVersion: 7 }));
  assert.match(pkgNew.error, /newer than this host supports/);
});

// The manifest value is REQUIRED — a module that exports `apiVersion` but
// whose package.json declares none is refused, with the machine-readable refusal code on both
// the plugin record and the host diagnostics (the surface `GET /api/setup/plugins` reports).
test('a plugin without package.json memda.apiVersion is refused as plugin_api_version_missing', () => {
  const dir = writePlugin('ac3a-no-manifest',
    `module.exports = { id: 'ac3a-no-manifest', apiVersion: 1, activate(api) {
      api.network.addRestrictedHosts(['never.acme.internal']);
    } };`,
    { manifest: null });
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['ac3a-no-manifest', 'failed']]);
  const [record] = status.plugins;
  assert.equal(record.code, 'plugin_api_version_missing');
  assert.match(record.error, /plugin_api_version_missing: package\.json memda\.apiVersion is missing/);
  assert.deepEqual(host.listRestrictedHosts(), [], 'a refused plugin registers nothing');
  const refused = host.getDiagnostics().filter((d) => d.code === 'plugin_api_version_missing');
  assert.equal(refused.length, 1, 'the refusal is listed in the host diagnostics');
  assert.equal(refused[0].level, 'error');
  assert.equal(refused[0].pluginId, 'ac3a-no-manifest');
  assert.equal(refused[0].source, 'env');

  // A package.json that HAS a `memda` block but no apiVersion is refused the same way.
  const partial = path.join(tmp, 'ac3a-partial-manifest');
  fs.mkdirSync(partial, { recursive: true });
  fs.writeFileSync(path.join(partial, 'package.json'), JSON.stringify({ name: 'ac3a-partial', version: '1.0.0', memda: { plugin: true } }));
  fs.writeFileSync(path.join(partial, 'index.js'), `module.exports = { id: 'ac3a-partial', apiVersion: 1, activate() {} };`);
  host.resetPluginHost();
  const partialStatus = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: partial }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(partialStatus.plugins[0].code, 'plugin_api_version_missing');
});

test('MEMDA_PLUGINS_PATH: bare package names resolve from extra dirs; unset behaves as before', () => {
  const prefix = path.join(tmp, 'plugins-prefix');
  const pkgDir = path.join(prefix, 'node_modules', '@acme', 'memda-plugin');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@acme/memda-plugin', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(pkgDir, 'index.js'), `module.exports = { id: 'acme-pkg', apiVersion: 1, activate() {} };`);
  const cfg = path.join(tmp, 'path-config', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ plugins: ['@acme/memda-plugin'] }));
  host.resetPluginHost();
  const without = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS_CONFIG: cfg }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(without.plugins[0].status, 'failed');
  assert.match(without.plugins[0].error, /cannot resolve plugin "@acme\/memda-plugin"/);
  host.resetPluginHost();
  const withPath = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS_CONFIG: cfg, MEMDA_PLUGINS_PATH: prefix }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(withPath.plugins[0].status, 'active');
  assert.equal(withPath.plugins[0].id, 'acme-pkg');
  assert.deepEqual(host.pluginSearchPaths({ MEMDA_PLUGINS_PATH: `${prefix}${path.delimiter}/x/y` }), [prefix, '/x/y']);
  assert.deepEqual(host.pluginSearchPaths({}), []);
});

// ── In-tree plugins (`<repoRoot>/plugins/*`) ───────────────────

function makeRepoRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-in-tree-'));
}

// `manifest` is the `memda` manifest object; pass null for a package.json without one.
function writeInTreePlugin(repoRoot, name, { manifest = { plugin: true, apiVersion: 1 }, id = name } = {}) {
  const dir = path.join(repoRoot, 'plugins', name);
  fs.mkdirSync(dir, { recursive: true });
  const pkg = { name, version: '1.0.0', main: 'index.js' };
  if (manifest !== null) pkg.memda = manifest;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: '${id}', apiVersion: 1, activate() {} };`);
  return dir;
}

test('in-tree: plugins/*/package.json with memda.plugin loads as a fourth source', () => {
  const repoRoot = makeRepoRoot();
  try {
    writeInTreePlugin(repoRoot, 'beta');
    writeInTreePlugin(repoRoot, 'alpha');
    writeInTreePlugin(repoRoot, 'no-manifest', { manifest: null }); // package.json without `memda`
    writeInTreePlugin(repoRoot, 'flagged-off', { manifest: { plugin: false } }); // `memda.plugin` not true
    fs.mkdirSync(path.join(repoRoot, 'plugins', 'loose-dir'), { recursive: true }); // no package.json
    assert.deepEqual(host.inTreePluginDirs({ repoRoot }).map((dir) => path.basename(dir)), ['alpha', 'beta']);
    const status = host.loadPlugins({ host: 'test', env: {}, home: tmp, logger: silent, repoRoot });
    assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['alpha', 'in-tree', 'active'], ['beta', 'in-tree', 'active']]);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('in-tree: no plugins/ directory contributes no entries', () => {
  const repoRoot = makeRepoRoot();
  try {
    assert.deepEqual(host.inTreePluginDirs({ repoRoot }), []);
    const status = host.loadPlugins({ host: 'test', env: {}, home: tmp, logger: silent, repoRoot });
    assert.equal(status.loaded, true);
    assert.deepEqual(status.plugins, []);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('in-tree: a plugin named in MEMDA_PLUGINS and under plugins/ loads once', () => {
  const repoRoot = makeRepoRoot();
  try {
    const dir = writeInTreePlugin(repoRoot, 'both');
    const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot });
    assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['both', 'env', 'active']]);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('in-tree: MEMDA_NO_PLUGINS=1 skips in-tree plugins too', () => {
  const repoRoot = makeRepoRoot();
  try {
    writeInTreePlugin(repoRoot, 'alpha');
    const status = host.loadPlugins({ host: 'test', env: { MEMDA_NO_PLUGINS: '1' }, home: tmp, logger: silent, repoRoot });
    assert.equal(status.loaded, true);
    assert.deepEqual(status.plugins, []);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

// ── Extension points ──────────────────────────────────────

test('ingress/http/access/health namespaces register data; v1 trust is fixed', () => {
  const dir = writePlugin('p3-ok', `module.exports = { id: 'p3', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.Edge.Example.test');
    api.ingress.registerListener({ id: 'edge', socketPath: () => '', markerHeader: 'X-Edge-Mark',
      trust: { host: () => 'h.edge.example.test', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true } });
    api.http.registerRoutes({ host: 'ctm', access: 'local-only', routes: [{ method: 'post', path: '/enroll/', handler() {} }] });
    api.http.registerRoutes({ host: 'agent', access: 'public-cors', cors: { origins: ['https://site.example.test'] }, routes: [{ method: 'GET', path: '/views', handler() {} }] });
    api.access.registerMethod({ id: 'edge', label: 'Edge', order: 40, status: async () => ({ state: 'not_enrolled' }),
      actions: [{ id: 'enroll', route: 'POST /enroll', fields: [{ name: 'code', type: 'secret' }] }] });
    api.health.registerProbe({ id: 'edge', run: async () => ({ method: 'edge', state: 'ok' }) });
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(host.listManagedTunnelSuffixes(), ['.edge.example.test']);
  const [listener] = host.listIngressListeners();
  assert.equal(listener.pluginId, 'p3');
  assert.equal(listener.markerHeader, 'x-edge-mark');
  assert.deepEqual({ ...listener.fsPolicy }, { dirMode: 0o700, socketMode: 0o600, ownerOnly: true });
  assert.equal(host.getIngressListener('p3', 'edge'), listener);
  assert.equal(host.matchHttpRoute('ctm', 'POST', '/api/plugins/p3/enroll').access, 'local-only');
  assert.equal(host.matchHttpRoute('ctm', 'GET', '/api/plugins/p3/enroll'), null);
  assert.equal(host.matchHttpRoute('agent', 'POST', '/api/plugins/p3/enroll'), null);
  assert.deepEqual(host.matchHttpRoute('agent', 'GET', '/api/plugins/p3/views').cors.origins, ['https://site.example.test']);
  const [method] = host.listAccessMethods();
  assert.deepEqual(method.actions.map((a) => [a.method, a.path, a.fields[0].type]), [['POST', '/api/plugins/p3/enroll', 'secret']]);
  assert.equal(host.listHealthProbes()[0].id, 'edge');
});

test('a plugin cannot widen trust or claim unsafe routes; failures roll back', () => {
  const cases = {
    'trust-ip': `api.ingress.registerListener({ id: 'e', socketPath: () => '', trust: { host: () => 'x', clientIp: 'socket', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true } });`,
    'trust-loop': `api.ingress.registerListener({ id: 'e', socketPath: () => '', trust: { host: () => 'x', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: false } });`,
    'fs-mode': `api.ingress.registerListener({ id: 'e', socketPath: () => '', fsPolicy: { socketMode: 0o666 }, trust: { host: () => 'x', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true } });`,
    'ctm-public': `api.http.registerRoutes({ host: 'ctm', access: 'public-cors', routes: [{ method: 'GET', path: '/x', handler() {} }] });`,
    'cors-auth': `api.http.registerRoutes({ host: 'agent', access: 'authenticated', cors: { origins: ['https://a.test'] }, routes: [{ method: 'GET', path: '/x', handler() {} }] });`,
    'dotdot': `api.http.registerRoutes({ host: 'agent', access: 'authenticated', routes: [{ method: 'GET', path: '/../setup', handler() {} }] });`,
    'suffix': `api.network.addManagedTunnelSuffix('com');`,
  };
  for (const [name, body] of Object.entries(cases)) {
    host.resetPluginHost();
    const dir = writePlugin(`p3-bad-${name}`, `module.exports = { id: 'bad', apiVersion: 1, activate(api) {
      api.network.addManagedTunnelSuffix('.ok.example.test'); ${body} } };`);
    const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
    assert.equal(status.plugins[0].status, 'failed', name);
    assert.deepEqual(host.listManagedTunnelSuffixes(), [], `${name}: partial registrations rolled back`);
    assert.deepEqual(host.listIngressListeners(), [], name);
    assert.deepEqual(host.listHttpRoutes(), [], name);
  }
});

test('core pseudo-plugins survive reset and MEMDA_NO_PLUGINS, never list as user plugins', () => {
  host.resetPluginHost({ includeCore: true });
  assert.equal(host.registerCorePlugin('core-fx', (api) => api.network.addManagedTunnelSuffix('.core.example.test')), true);
  assert.equal(host.registerCorePlugin('core-fx', () => {}), false, 'idempotent');
  try {
    host.resetPluginHost();
    const status = host.loadPlugins({ host: 'test', env: { MEMDA_NO_PLUGINS: '1' }, home: tmp, logger: silent, repoRoot: tmp, force: true });
    assert.deepEqual(status.plugins, []);
    assert.deepEqual(host.listManagedTunnelSuffixes(), ['.core.example.test']);
    assert.deepEqual(host.listCorePluginIds(), ['core-fx']);
  } finally {
    host.resetPluginHost({ includeCore: true });
  }
  assert.deepEqual(host.listCorePluginIds(), []);
});

// ── Plugin host surface: config / storage / jobs / search / routing / remote ──

// Load a single fixture plugin and hand back the `api` object it captured.
function loadCaptured(name, body, opts = {}) {
  const dir = writePlugin(name, body);
  host.resetPluginHost();
  const status = host.loadPlugins({
    host: 'test',
    env: { MEMDA_PLUGINS: dir, ...(opts.env || {}) },
    home: tmp,
    configPath: opts.configPath,
    logger: silent,
    repoRoot: tmp,
  });
  return { dir, status, api: globalThis.__pluginHostTestCaptured };
}

test('the four new registries accept entries and their readers list them', () => {
  const { status } = loadCaptured('wp1-full', `module.exports = { id: 'wp1', apiVersion: 1, activate(api) {
    api.jobs.register({ name: 'sweep', intervalMs: 3600000, run: async () => ({ ok: true }) });
    api.search.registerProvider({ id: 'voice', label: 'Voice', memoryTypes: ['voice_note'], search: async () => ({ results: [] }) });
    api.routing.addRule({ name: 'voice_memory', patterns: [/\\bvoice\\b/i], tools: ['search_voice'] });
    api.remote.registerOp({ name: 'list_labels', owner: () => 'hub', handler: async () => ({}) });
    api.tools.register({ name: 'voice_lookup', description: 'd', handler: async () => 'ok', mcp: { expose: true, annotation: 'read_only' } });
  } };`);
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['wp1', 'active']]);
  assert.deepEqual(host.listJobs().map((j) => [j.key, j.name, j.intervalMs, j.networkClass, j.timeoutMs]), [
    ['plugin:wp1:sweep', 'sweep', 3600000, 'external', 600000],
  ]);
  assert.deepEqual(host.listSearchProviders().map((p) => [p.id, p.label, p.memoryTypes]), [['voice', 'Voice', ['voice_note']]]);
  assert.deepEqual(host.listRouteRules().map((r) => [r.name, r.tools]), [['voice_memory', ['search_voice']]]);
  assert.deepEqual([host.getRemoteOp('wp1', 'list_labels').name, host.getRemoteOp('wp1', 'list_labels').kind], ['list_labels', 'read']);
  assert.equal(host.getRemoteOp('wp1', 'missing'), null);
  assert.deepEqual(host.listMcpTools().map((t) => [t.name, t.mcp]), [['voice_lookup', { expose: true, annotation: 'read_only' }]]);
  // The four adapter-backed features are advertised only while their host adapter is
  // installed (this test installs none), so `features` is what this process can actually serve.
  assert.deepEqual(host.getStatus().features, [
    'config', 'storage', 'jobs', 'search', 'routing', 'remote', 'tools.mcp', 'secrets',
    'access-snapshot-v1', 'access-action-body-v1', 'access-action-preview-v1',
    'hooks.pre-tool-use-v1', 'harness.v1',
  ]);
  host.setHostAdapters({
    instance: { read: () => ({ instanceId: 'x', dataDir: '/tmp', hostname: 'h' }) },
    ingress: { setEnabled: () => ({ enabled: true, closedConnections: 0 }) },
    network: {
      registerPublicUrlProvider() {}, unregisterPublicUrlProvider() {},
      allowOrigin() {}, releaseOrigin() {},
    },
  });
  assert.deepEqual(host.getStatus().features, [
    'config', 'storage', 'jobs', 'search', 'routing', 'remote', 'tools.mcp', 'secrets',
    'instance-v1', 'ingress-control-v1', 'public-urls-v1', 'origin-ownership-v1',
    'access-snapshot-v1', 'access-action-body-v1', 'access-action-preview-v1',
    'hooks.pre-tool-use-v1', 'harness.v1',
  ]);
  host.clearHostAdapters();
  assert.deepEqual(host.supportedHostFeatures(), host.getStatus().features);
});

test('invalid registrations throw with the field named', () => {
  const { api } = loadCaptured('wp1-invalid', `module.exports = { id: 'wp1bad', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  // jobs
  assert.throws(() => api.jobs.register({ name: 'Sweep', intervalMs: 60000, run() {} }), /invalid job name "Sweep"/);
  assert.throws(() => api.jobs.register({ name: 'ok', intervalMs: 59999, run() {} }), /job\.intervalMs must be an integer >= 60000/);
  assert.throws(() => api.jobs.register({ name: 'ok', intervalMs: 60000, networkClass: 'wifi', run() {} }), /job\.networkClass must be one of local, llm, external/);
  assert.throws(() => api.jobs.register({ name: 'ok', intervalMs: 60000, timeoutMs: 0, run() {} }), /job\.timeoutMs must be an integer > 0/);
  assert.throws(() => api.jobs.register({ name: 'ok', intervalMs: 60000 }), /job\.run must be a function/);
  assert.throws(() => api.jobs.register({ intervalMs: 60000, run() {} }), /job\.name must be a non-empty string/);
  // search
  assert.throws(() => api.search.registerProvider({ id: 'Bad Id', label: 'L', search() {} }), /invalid provider id/);
  assert.throws(() => api.search.registerProvider({ id: 'ok', label: '', search() {} }), /provider\.label must be a non-empty string/);
  assert.throws(() => api.search.registerProvider({ id: 'ok', label: 'L', memoryTypes: 'x', search() {} }), /provider\.memoryTypes must be an array of non-empty strings/);
  assert.throws(() => api.search.registerProvider({ id: 'ok', label: 'L', memoryTypes: [''], search() {} }), /provider\.memoryTypes must be an array of non-empty strings/);
  assert.throws(() => api.search.registerProvider({ id: 'ok', label: 'L' }), /provider\.search must be a function/);
  // routing
  assert.throws(() => api.routing.addRule({ name: 'Voice Memory', patterns: [/x/] }), /invalid rule name/);
  assert.throws(() => api.routing.addRule({ name: 'voice_memory', patterns: [] }), /rule\.patterns must be a non-empty array of RegExp/);
  assert.throws(() => api.routing.addRule({ name: 'voice_memory', patterns: ['x'] }), /rule\.patterns must be a non-empty array of RegExp/);
  assert.throws(() => api.routing.addRule({ name: 'voice_memory', patterns: [/x/], tools: ['bad tool'] }), /rule\.tools must be an array of tool names/);
  // remote
  assert.throws(() => api.remote.registerOp({ name: 'List Ops', owner() {}, handler() {} }), /invalid op name/);
  assert.throws(() => api.remote.registerOp({ name: 'ok', kind: 'destroy', owner() {}, handler() {} }), /op\.kind must be one of read, write/);
  assert.throws(() => api.remote.registerOp({ name: 'ok', handler() {} }), /op\.owner must be a function/);
  assert.throws(() => api.remote.registerOp({ name: 'ok', owner() {} }), /op\.handler must be a function/);
  // tools.mcp
  assert.throws(() => api.tools.register({ name: 't', handler() {}, mcp: { expose: true } }), /tool\.mcp\.annotation must be 'read_only' or 'idempotent_write'/);
  assert.throws(() => api.tools.register({ name: 't', handler() {}, mcp: { expose: true, annotation: 'destructive' } }), /tool\.mcp\.annotation must be 'read_only' or 'idempotent_write'/);
  assert.throws(() => api.tools.register({ name: 't', handler() {}, mcp: {} }), /tool\.mcp\.expose must be a boolean/);
  // storage
  assert.throws(() => host.pluginDataDir('Bad Id'), /invalid plugin id "Bad Id"/);
  // nothing above was actually registered
  assert.deepEqual(host.listJobs(), []);
  assert.deepEqual(host.listSearchProviders(), []);
  assert.deepEqual(host.listRouteRules(), []);
  assert.deepEqual(host.listMcpTools(), []);
});

test('a plugin that registers one of each then throws is fully rolled back', () => {
  const { status } = loadCaptured('wp1-rollback', `module.exports = { id: 'wp1rb', apiVersion: 1, activate(api) {
    api.jobs.register({ name: 'sweep', intervalMs: 60000, run: async () => ({ ok: true }) });
    api.search.registerProvider({ id: 'voice', label: 'Voice', search: async () => ({ results: [] }) });
    api.routing.addRule({ name: 'voice_memory', patterns: [/x/] });
    api.remote.registerOp({ name: 'list_labels', owner: () => 'hub', handler: async () => ({}) });
    api.tools.register({ name: 'voice_lookup', description: 'd', handler: async () => 'ok', mcp: { expose: true, annotation: 'read_only' } });
    throw new Error('boom');
  } };`);
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['wp1rb', 'failed']]);
  assert.deepEqual(host.listJobs(), []);
  assert.deepEqual(host.listSearchProviders(), []);
  assert.deepEqual(host.listRouteRules(), []);
  assert.equal(host.getRemoteOp('wp1rb', 'list_labels'), null);
  assert.deepEqual(host.listMcpTools(), []);
  assert.deepEqual(host.listToolDefinitions(), []);
});

test('MEMDA_NO_PLUGINS=1 leaves every new registry empty', () => {
  const { status } = loadCaptured('wp1-disabled', `module.exports = { id: 'wp1off', apiVersion: 1, activate(api) {
    api.jobs.register({ name: 'sweep', intervalMs: 60000, run: async () => ({ ok: true }) });
    api.search.registerProvider({ id: 'voice', label: 'Voice', search: async () => ({ results: [] }) });
    api.routing.addRule({ name: 'voice_memory', patterns: [/x/] });
    api.remote.registerOp({ name: 'list_labels', owner: () => 'hub', handler: async () => ({}) });
    api.tools.register({ name: 'voice_lookup', handler() {}, mcp: { expose: true, annotation: 'read_only' } });
  } };`, { env: { MEMDA_NO_PLUGINS: '1' } });
  assert.equal(status.loaded, true);
  assert.deepEqual(status.plugins, []);
  assert.deepEqual(host.listJobs(), []);
  assert.deepEqual(host.listSearchProviders(), []);
  assert.deepEqual(host.listRouteRules(), []);
  assert.equal(host.getRemoteOp('wp1off', 'list_labels'), null);
  assert.deepEqual(host.listMcpTools(), []);
});

test('api.config.get() re-reads on every call; missing or malformed config -> frozen {}', () => {
  const cfgDir = path.join(tmp, 'wp1-config-dir');
  const cfg = path.join(cfgDir, 'config.json');
  fs.mkdirSync(cfgDir, { recursive: true });
  const dir = writePlugin('wp1-config', `module.exports = { id: 'wp1cfg', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [dir], pluginConfig: { wp1cfg: { owner: 'hub', root: { nested: 1 } } } }));
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: {}, home: tmp, configPath: cfg, logger: silent, repoRoot: tmp });
  const api = globalThis.__pluginHostTestCaptured;
  assert.deepEqual(api.config.get(), { owner: 'hub', root: { nested: 1 } });
  assert.ok(Object.isFrozen(api.config.get()));
  assert.ok(Object.isFrozen(api.config.get().root));
  assert.deepEqual(host.getPluginConfig('wp1cfg'), { owner: 'hub', root: { nested: 1 } });
  assert.deepEqual(host.getPluginConfig('not-configured'), {});
  // No reload: the next call sees the edited file.
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [dir], pluginConfig: { wp1cfg: { owner: 'box-a' } } }));
  assert.equal(api.config.get().owner, 'box-a');
  fs.writeFileSync(cfg, '{ not json');
  assert.deepEqual(api.config.get(), {});
  assert.ok(Object.isFrozen(api.config.get()));
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [dir] }));
  assert.deepEqual(api.config.get(), {});
  fs.rmSync(cfg, { force: true });
  assert.deepEqual(api.config.get(), {});
});

test('api.storage.dataDir() honours MEMDA_DATA_DIR, falls back to <home>/.memda/data, mode 0700', () => {
  const dataRoot = path.join(tmp, 'wp1-data-root');
  const body = `module.exports = { id: 'wp1store', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`;
  const dir = writePlugin('wp1-storage', body);
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir, MEMDA_DATA_DIR: dataRoot }, home: tmp, logger: silent, repoRoot: tmp });
  const dirPath = globalThis.__pluginHostTestCaptured.storage.dataDir();
  assert.equal(dirPath, path.join(dataRoot, 'plugins', 'wp1store'));
  assert.equal(fs.statSync(dirPath).mode & 0o777, 0o700);
  assert.equal(globalThis.__pluginHostTestCaptured.storage.dataDir(), host.pluginDataDir('wp1store'));
  // blank MEMDA_DATA_DIR falls back to <home>/.memda/data
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir, MEMDA_DATA_DIR: '   ' }, home: tmp, logger: silent, repoRoot: tmp });
  const fallback = globalThis.__pluginHostTestCaptured.storage.dataDir();
  assert.equal(fallback, path.join(tmp, '.memda', 'data', 'plugins', 'wp1store'));
  assert.equal(fs.statSync(fallback).mode & 0o777, 0o700);
});

test('a chat-only tool stays out of listMcpTools() and unchanged in listToolDefinitions()', () => {
  loadCaptured('wp1-chat', `module.exports = { id: 'wp1chat', apiVersion: 1, activate(api) {
    api.tools.register({ name: 'chat_only', description: 'c', handler: async () => 1 });
    api.tools.register({ name: 'exposed', description: 'e', handler: async () => 2, mcp: { expose: true, annotation: 'idempotent_write' } });
    api.tools.register({ name: 'hidden', description: 'h', handler: async () => 3, mcp: { expose: false } });
  } };`);
  assert.deepEqual(host.listToolDefinitions().map((t) => t.name), ['chat_only', 'exposed', 'hidden']);
  assert.deepEqual(host.listToolDefinitions().map((t) => Object.keys(t).sort().join(',')), ['description,input_schema,name', 'description,input_schema,name', 'description,input_schema,name']);
  assert.deepEqual(host.listMcpTools().map((t) => t.name), ['exposed']);
  assert.deepEqual(host.listMcpTools()[0].mcp, { expose: true, annotation: 'idempotent_write' });
  assert.equal(host.getTool('chat_only').mcp, undefined);
  assert.deepEqual(host.getTool('hidden').mcp, { expose: false, annotation: undefined });
});

// ── api.remote.call() and the host-installed caller ───────────────────

test('api.remote.call() resolves remote_unavailable when no caller is installed', async () => {
  const { api } = loadCaptured('wp8a-noop', `module.exports = { id: 'wp8acall', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  host.setRemoteCaller(null);
  assert.deepEqual(await api.remote.call('search', { q: 'x' }), { ok: false, code: 'remote_unavailable' });
  // It also never claims to have run anything: the argument is a plain op name, validated.
  await assert.rejects(async () => api.remote.call('', {}), /op\.name must be a non-empty string/);
});

test('api.remote.call() delegates to the installed caller with the plugin id and the deadline', async () => {
  const { api } = loadCaptured('wp8a-call', `module.exports = { id: 'wp8acall2', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  const seen = [];
  host.setRemoteCaller(async (pluginId, name, args, opts) => {
    seen.push({ pluginId, name, args, opts });
    return { ok: true, result: { hits: 3 } };
  });
  assert.deepEqual(await api.remote.call('search', { query: 'budget' }), { ok: true, result: { hits: 3 } });
  assert.deepEqual(seen, [{ pluginId: 'wp8acall2', name: 'search', args: { query: 'budget' }, opts: { deadlineMs: host.DEFAULT_REMOTE_DEADLINE_MS } }]);
  // An explicit budget is passed through; a non-positive/invalid one falls back to the default.
  await api.remote.call('search', {}, { deadlineMs: 250 });
  assert.equal(seen[1].opts.deadlineMs, 250);
  await api.remote.call('search', {}, { deadlineMs: 0 });
  assert.equal(seen[2].opts.deadlineMs, host.DEFAULT_REMOTE_DEADLINE_MS);
  await api.remote.call('search', {}, { deadlineMs: Number.NaN });
  assert.equal(seen[3].opts.deadlineMs, host.DEFAULT_REMOTE_DEADLINE_MS);
});

test('a caller that throws or answers a foreign shape degrades to a named gap, never a rejection', async () => {
  const { api } = loadCaptured('wp8a-bad', `module.exports = { id: 'wp8acall3', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  host.setRemoteCaller(async () => { throw new Error('transport down'); });
  assert.deepEqual(await api.remote.call('search', {}), { ok: false, code: 'remote_failed', detail: 'transport down' });
  host.setRemoteCaller(async () => 'not-an-envelope');
  assert.deepEqual(await api.remote.call('search', {}), {
    ok: false, code: 'remote_failed', detail: 'the host remote caller returned an unexpected answer',
  });
  // A rejected caller promise is the same named gap (call() itself never rejects).
  host.setRemoteCaller(() => Promise.reject(new Error('boom')));
  assert.deepEqual(await api.remote.call('search', {}), { ok: false, code: 'remote_failed', detail: 'boom' });
});

test('resetPluginHost() clears the installed caller; setRemoteCaller(null) clears it too', async () => {
  const { api } = loadCaptured('wp8a-reset', `module.exports = { id: 'wp8acall4', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  host.setRemoteCaller(async () => ({ ok: true, result: 'ran' }));
  assert.deepEqual(await api.remote.call('search', {}), { ok: true, result: 'ran' });
  host.setRemoteCaller(null);
  assert.deepEqual(await api.remote.call('search', {}), { ok: false, code: 'remote_unavailable' });
  host.setRemoteCaller(async () => ({ ok: true, result: 'ran' }));
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: {}, home: tmp, logger: silent, repoRoot: tmp });
  const again = globalThis.__pluginHostTestCaptured;
  assert.deepEqual(await again.remote.call('search', {}), { ok: false, code: 'remote_unavailable' });
});

// ── A managed-tunnel suffix carries its declared provider label ─

test('managedTunnelProviderFor returns the declared label, longest suffix wins', () => {
  const dir = writePlugin('p4a-labels', `module.exports = { id: 'relay', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.Zone.Example.test', { label: 'memda' });
  } };`);
  const other = writePlugin('p4a-labels-2', `module.exports = { id: 'overlap', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.example.test');
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${dir},${other}` }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(host.listManagedTunnelSuffixes().sort(), ['.example.test', '.zone.example.test']);
  // The label is whatever the registering plugin declared; the default is the plugin id.
  assert.equal(host.managedTunnelProviderFor('mac.zone.example.test'), 'memda');
  assert.equal(host.managedTunnelProviderFor('MAC.ZONE.EXAMPLE.TEST'), 'memda', 'host matching is case-insensitive');
  assert.equal(host.managedTunnelProviderFor('other.example.test'), 'overlap', 'a suffix with no label falls back to the plugin id');
  // Longest matching suffix wins, whatever the registration order.
  assert.equal(host.managedTunnelProviderFor('a.b.zone.example.test'), 'memda');
  // No match, empty and non-string inputs are '' — never the source string back.
  assert.equal(host.managedTunnelProviderFor('example.test'), '', 'the bare zone without its leading dot is not a suffix match');
  assert.equal(host.managedTunnelProviderFor(''), '');
  assert.equal(host.managedTunnelProviderFor(undefined), '');
  assert.equal(host.managedTunnelProviderFor(null), '');
});

test('an invalid managed-tunnel label fails the plugin load and rolls back', () => {
  for (const bad of ['Memda', 'memda_relay', '-memda', '', 'w'.repeat(32)]) {
    host.resetPluginHost();
    const dir = writePlugin(`p4a-bad-label-${bad.length}-${bad.replace(/[^a-z0-9-]/gi, '_')}`, `module.exports = { id: 'bad', apiVersion: 1, activate(api) {
      api.network.addManagedTunnelSuffix('.ok.example.test', { label: ${JSON.stringify(bad)} });
    } };`);
    const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
    assert.equal(status.plugins[0].status, 'failed', `label ${JSON.stringify(bad)} must be refused`);
    assert.deepEqual(host.listManagedTunnelSuffixes(), []);
  }
});

// ── The default origin core falls back to is PLUGIN config ──────
// Core ships no default relay: with nothing registered the reader is '', and the first
// registered entry that declares one supplies it for the whole process.

test('with nothing registered there is no default origin, and reset clears it', () => {
  assert.equal(host.defaultManagedTunnelOrigin(), '');
  const dir = writePlugin('p4h-reset', `module.exports = { id: 'relay', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.r.example.test', { label: 'memda', defaultOrigin: 'https://r.example.test' });
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(host.defaultManagedTunnelOrigin(), 'https://r.example.test');
  host.resetPluginHost();
  assert.equal(host.defaultManagedTunnelOrigin(), '', 'a reset host has no plugin-supplied default');
});

test('defaultOrigin is normalized on the way in; omitting it registers no default', () => {
  const withDefault = writePlugin('p4h-origin', `module.exports = { id: 'relay', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.r.example.test', { defaultOrigin: 'https://R.Example.test/' });
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: withDefault }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(host.defaultManagedTunnelOrigin(), 'https://r.example.test', 'scheme+host lower-cased, trailing slash dropped');
  host.resetPluginHost();
  const suffixOnly = writePlugin('p4h-origin-none', `module.exports = { id: 'edge', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.edge.example.test');
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: suffixOnly }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(host.listManagedTunnelSuffixes(), ['.edge.example.test'], 'the suffix itself still registers');
  assert.equal(host.defaultManagedTunnelOrigin(), '', 'a suffix-only registration supplies no default');
});

test('the FIRST registration that declares a default wins, whatever the order', () => {
  const plain = writePlugin('p4h-plain', `module.exports = { id: 'plain', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.a.example.test');
  } };`);
  const first = writePlugin('p4h-first', `module.exports = { id: 'first', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.b.example.test', { defaultOrigin: 'https://first.example.test' });
  } };`);
  const second = writePlugin('p4h-second', `module.exports = { id: 'second', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.c.example.test', { defaultOrigin: 'https://second.example.test' });
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${plain},${first},${second}` }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(host.defaultManagedTunnelOrigin(), 'https://first.example.test', 'a suffix-only entry never shadows a later default');
  // Registration order, not alphabetical or longest-suffix order.
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${second},${first}` }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(host.defaultManagedTunnelOrigin(), 'https://second.example.test');
});

test('anything but a bare https origin fails the plugin load and rolls back', () => {
  const bad = [
    'http://r.example.test',
    'https://r.example.test/relay',
    'https://r.example.test/?a=1',
    'https://r.example.test/#frag',
    'https://user:pass@r.example.test',
    'wss://r.example.test',
    'r.example.test',
    '',
    null,
    42,
  ];
  for (const [index, value] of bad.entries()) {
    host.resetPluginHost();
    const dir = writePlugin(`p4h-bad-origin-${index}`, `module.exports = { id: 'bad', apiVersion: 1, activate(api) {
      api.network.addManagedTunnelSuffix('.ok.example.test', { defaultOrigin: ${JSON.stringify(value)} });
    } };`);
    const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
    assert.equal(status.plugins[0].status, 'failed', `defaultOrigin ${JSON.stringify(value)} must be refused`);
    assert.match(status.plugins[0].error, /managed tunnel default origin/, `defaultOrigin ${JSON.stringify(value)} must be refused with a named error`);
    assert.deepEqual(host.listManagedTunnelSuffixes(), [], `${JSON.stringify(value)}: the suffix registration rolled back too`);
    assert.equal(host.defaultManagedTunnelOrigin(), '');
  }
});

test('api.product is frozen and prefixes tool names with the host brand', () => {
  const { api } = loadCaptured('product-prefix', `module.exports = { id: 'product', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  assert.ok(Object.isFrozen(api.product));
  assert.equal(api.product.toolName('example_lookup'), 'memda_example_lookup');
  assert.equal(api.product.toolName('a'), 'memda_a');
  assert.equal(api.product.toolName('a'.repeat(61)), `memda_${'a'.repeat(61)}`);
  assert.throws(() => { api.product.toolName = () => 'changed'; }, TypeError);
});

test('api.product.homeDir returns the host product directory without creating it', (t) => {
  const { api } = loadCaptured('product-home', `module.exports = { id: 'product', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  const home = path.join(tmp, 'product-home');
  t.mock.method(os, 'homedir', () => home);
  assert.equal(api.product.homeDir(), path.join(home, '.memda'));
  assert.equal(fs.existsSync(path.join(home, '.memda')), false);
});

test('api.product.toolName rejects invalid suffixes', () => {
  const { api } = loadCaptured('product-invalid', `module.exports = { id: 'product', apiVersion: 1, activate(api) { globalThis.__pluginHostTestCaptured = api; } };`);
  for (const suffix of ['', 'Upper', '1first', '_first', 'has-dash', 'has space', 'a\n', 'a\r', 'a\u2028', 'a\u2029', 'a'.repeat(62), null, undefined, 7, {}, ['ok']]) {
    assert.throws(() => api.product.toolName(suffix), /invalid tool suffix/);
  }
});

// ── Generic host contracts ─────────────────────────────────────

function installAdapters(adapters) {
  host.setHostAdapters(adapters);
  return adapters;
}

after(() => host.clearHostAdapters());

test('an unsupported requiredFeature refuses activation with a machine-readable code', () => {
  // The host advertises the adapter-backed features only while its adapters are installed, so this
  // test installs the two it declares and the feature gate then has nothing to refuse.
  installAdapters({
    ingress: { setEnabled: () => ({ enabled: true, closedConnections: 0 }) },
    network: {
      registerPublicUrlProvider() {}, unregisterPublicUrlProvider() {},
      allowOrigin() {}, releaseOrigin() {},
    },
  });
  const good = writePlugin('feat-ok', `module.exports = { id: 'feat-ok', apiVersion: 1, requiredFeatures: ['ingress-control-v1', 'origin-ownership-v1'], activate(api) {
    api.network.addRestrictedHosts(['ok.acme.internal']);
  } };`);
  const bad = writePlugin('feat-bad', `module.exports = { id: 'feat-bad', apiVersion: 1, requiredFeatures: ['quantum-relay-v9'], activate(api) {
    api.network.addRestrictedHosts(['never.acme.internal']);
  } };`);
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${good},${bad}` }, home: tmp, logger: silent, repoRoot: tmp });
  const failed = status.plugins.find((p) => p.id === 'feat-bad');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'plugin_feature_unsupported');
  assert.match(failed.error, /plugin_feature_unsupported: requires host feature quantum-relay-v9/);
  // The refused plugin registered nothing, and core keeps running.
  assert.deepEqual(host.listRestrictedHosts(), ['ok.acme.internal']);
  assert.deepEqual(status.plugins.find((p) => p.id === 'feat-ok').requiredFeatures, ['ingress-control-v1', 'origin-ownership-v1']);
  assert.ok(host.getStatus().features.includes('access-snapshot-v1'));
});

test('requiredFeatures may come from package.json and must agree with the module export', () => {
  const dir = writePlugin('feat-pkg', `module.exports = { id: 'feat-pkg', apiVersion: 1, requiredFeatures: ['access-snapshot-v1'], activate() {} };`);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'feat-pkg', memda: { apiVersion: 1, requiredFeatures: ['access-snapshot-v1'] } }));
  host.resetPluginHost();
  let status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.plugins[0].status, 'active');

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'feat-pkg', memda: { apiVersion: 1, requiredFeatures: ['access-snapshot-v1', 'access-action-body-v1'] } }));
  host.resetPluginHost();
  status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.plugins[0].status, 'failed');
  assert.match(status.plugins[0].error, /make them agree/);
});

// ── `memda.id` is optional, and the load path refuses a disagreement ─────────

test('a module whose exported id differs from memda.id is refused plugin_id_mismatch', () => {
  const bad = writePlugin('voice-package', `module.exports = { id: 'voice', apiVersion: 1, activate() {} };`, {
    manifest: { apiVersion: 1, id: 'memda-plugin-voice' },
  });
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: bad }, home: tmp, logger: silent, repoRoot: tmp });
  // The record is keyed by the EXPORTED id — the name this host would key api.config/api.secrets
  // with — and the refusal names both sides, exactly like the apiVersion disagreement does.
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['voice', 'failed']]);
  assert.equal(status.plugins[0].code, 'plugin_id_mismatch');
  assert.equal(status.plugins[0].error, 'plugin voice: module exports id "voice" but package.json memda.id is "memda-plugin-voice"; make them agree');
  const [diagnostic] = host.getDiagnostics().filter((entry) => entry.code === 'plugin_id_mismatch');
  assert.equal(diagnostic.pluginId, 'voice');
  assert.equal(diagnostic.message, status.plugins[0].error);
});

test('memda.id is optional, and an agreeing id activates and keys api.secrets by the export', () => {
  const home = path.join(tmp, 'd10-home');
  const dir = writePlugin('memda-plugin-voice', `module.exports = { id: 'voice', apiVersion: 1, activate(api) {
    globalThis.__pluginHostTestCaptured = api;
  } };`, { manifest: { apiVersion: 1, id: 'voice' } });
  // The file the INSTALL ENGINE writes (`<pluginsDir>/secrets/plugins/<id>.json`, mode 0600) — the
  // host reads it back through api.secrets.get() keyed by the module's EXPORTED id, not the package
  // name, which is what makes the two name forms reach one file.
  fs.mkdirSync(path.join(home, 'secrets', 'plugins'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, 'secrets', 'plugins', 'voice.json'), JSON.stringify({ omiKey: 'omi_dev_d10' }), { mode: 0o600 });
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS_CONFIG: path.join(home, 'config.json'), MEMDA_PLUGINS: dir }, home, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['voice', 'active']]);
  assert.equal(globalThis.__pluginHostTestCaptured.secrets.get('omiKey'), 'omi_dev_d10');
  // No declared id: the package name is the fallback, and nothing is refused for the omission.
  delete globalThis.__pluginHostTestCaptured;
  const plain = writePlugin('no-declared-id', `module.exports = { id: 'no-declared-id', apiVersion: 1, activate(api) {
    globalThis.__pluginHostTestCaptured = api;
  } };`, { manifest: { apiVersion: 1 } });
  host.resetPluginHost();
  const second = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: plain }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(second.plugins.map((p) => [p.id, p.status]), [['no-declared-id', 'active']]);
});

test('api.instance.read is frozen, core-owned, and refuses a host without the adapter', () => {
  const { api } = loadCaptured('inst', `module.exports = { id: 'inst', apiVersion: 1, activate(api) {
    globalThis.__pluginHostTestCaptured = api;
    api.__reads = [];
    api.__reads.push({ call: 'read' });
  } };`);
  assert.throws(() => api.instance.read(), /plugin_feature_unsupported/);

  installAdapters({ instance: { read: () => ({ instanceId: 'fixture-instance', dataDir: '/tmp/data', hostname: 'box.example.test', outboundOnly: true }) } });
  const view = api.instance.read();
  assert.deepEqual(view, { instanceId: 'fixture-instance', dataDir: '/tmp/data', hostname: 'box.example.test', outboundOnly: true });
  assert.ok(Object.isFrozen(view));
  assert.equal(Object.isFrozen(api.instance), true);
  // A missing/blank field fails closed rather than inventing an identity.
  installAdapters({ instance: { read: () => ({ instanceId: '', dataDir: '/tmp/data', hostname: 'box' }) } });
  assert.throws(() => api.instance.read(), /instanceId must be a non-empty string/);
});

test('a plugin can only control its own listener; foreign ids are refused', async () => {
  const calls = [];
  installAdapters({ ingress: { setEnabled: (pluginId, listenerId, enabled) => { calls.push([pluginId, listenerId, enabled]); return { enabled, closedConnections: 2 }; } } });
  const owner = writePlugin('owner', `module.exports = { id: 'owner', apiVersion: 1, activate(api) {
    api.ingress.registerListener({ id: 'edge', socketPath: () => '', trust: { host: () => 'edge.example.test', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true } });
    globalThis.__pluginHostTestCaptured = api;
  } };`);
  const foreign = writePlugin('foreign', `module.exports = { id: 'foreign', apiVersion: 1, activate(api) {
    api.ingress.registerListener({ id: 'own', socketPath: () => '', trust: { host: () => 'own.example.test', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true } });
    globalThis.__pluginHostForeignApi = api;
  } };`);
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: `${owner},${foreign}` }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => p.status), ['active', 'active']);
  const ownerApi = globalThis.__pluginHostTestCaptured;
  const foreignApi = globalThis.__pluginHostForeignApi;
  delete globalThis.__pluginHostTestCaptured;
  delete globalThis.__pluginHostForeignApi;

  // Its own listener: delegated to core with its own plugin id, and the result is frozen.
  const result = await ownerApi.ingress.setEnabled('edge', false);
  assert.deepEqual(calls, [['owner', 'edge', false]]);
  assert.deepEqual(result, { enabled: false, closedConnections: 2 });
  assert.ok(Object.isFrozen(result));

  // A listener that belongs to ANOTHER plugin, and one that does not exist at all.
  await assert.rejects(foreignApi.ingress.setEnabled('edge', false), (error) => error.code === 'plugin_listener_unknown');
  await assert.rejects(ownerApi.ingress.setEnabled('nope', false), (error) => error.code === 'plugin_listener_unknown');
  assert.equal(calls.length, 1, 'a refused id never reaches core');
  assert.equal(await ownerApi.ingress.setEnabled('edge', true).then((r) => r.enabled), true);
});

test('api.network origins are validated by core and rolled back with the plugin', async () => {
  const allowed = [];
  const released = [];
  const providers = [];
  installAdapters({
    network: {
      allowOrigin: (pluginId, origin) => { allowed.push([pluginId, origin]); },
      releaseOrigin: (pluginId, origin) => { released.push([pluginId, origin]); },
      registerPublicUrlProvider: (pluginId, id) => { providers.push(['add', pluginId, id]); },
      unregisterPublicUrlProvider: (pluginId, id) => { providers.push(['remove', pluginId, id]); },
    },
  });
  const { api } = loadCaptured('net', `module.exports = { id: 'net', apiVersion: 1, activate(api) {
    globalThis.__pluginHostTestCaptured = api;
    api.network.registerPublicUrlProvider('canonical', () => 'https://box.r.example.test');
  } };`);
  await api.network.allowOrigin('https://relay.example.test');
  await api.network.allowOrigin('https://relay.example.test:8443');
  assert.deepEqual(allowed, [['net', 'https://relay.example.test'], ['net', 'https://relay.example.test:8443']]);
  await assert.rejects(api.network.allowOrigin('http://relay.example.test'), (error) => error.code === 'plugin_origin_invalid');
  await assert.rejects(api.network.allowOrigin('https://relay.example.test/path'), (error) => error.code === 'plugin_origin_invalid');
  await api.network.releaseOrigin('https://relay.example.test');
  assert.deepEqual(released, [['net', 'https://relay.example.test']]);

  // A plugin that registers and then throws has its origin and provider withdrawn.
  const flaky = writePlugin('net-flaky', `module.exports = { id: 'net-flaky', apiVersion: 1, activate(api) {
    api.network.registerPublicUrlProvider('canonical', () => 'https://flaky.r.example.test');
    api.network.allowOrigin('https://flaky.example.test');
    throw new Error('boom');
  } };`);
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: flaky }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.plugins[0].status, 'failed');
  assert.deepEqual(providers.filter((p) => p[1] === 'net-flaky'), [['add', 'net-flaky', 'canonical'], ['remove', 'net-flaky', 'canonical']]);
  // The rollback release is issued asynchronously (the api is promise-based); let it settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(released.filter((r) => r[0] === 'net-flaky'), [['net-flaky', 'https://flaky.example.test']]);
});

test('an access method registers a snapshot producer and validates the new action fields', () => {
  const { api, status } = loadCaptured('acc', `module.exports = { id: 'acc', apiVersion: 1, activate(api) {
    globalThis.__pluginHostTestCaptured = api;
    api.access.registerMethod({ id: 'relay', label: 'Relay', order: 40, status: async () => ({ state: 'enrolled' }),
      snapshot: async () => ({ enabled: false, revision: 3 }),
      actions: [
        { id: 'disable', label: 'Turn off', route: 'POST /enable', body: { enabled: false }, requiresRevision: true, visibleIf: { field: 'enabled', equals: true } },
        { id: 'resume', label: 'Turn on', route: 'POST /enable', body: { enabled: true }, requiresRevision: true, visibleIf: { field: 'enabled', equals: false } },
        { id: 'rotate', label: 'Rotate', route: 'POST /rotate', fields: [{ name: 'code', type: 'secret' }] },
      ] });
  } };`);
  assert.equal(status.plugins[0].status, 'active');
  const method = host.listAccessMethods()[0];
  assert.equal(typeof method.snapshot, 'function');
  assert.deepEqual(method.actions[0].body, { enabled: false });
  assert.ok(Object.isFrozen(method.actions[0].body));
  assert.equal(method.actions[0].requiresRevision, true);
  assert.deepEqual(method.actions[0].visibleIf, { field: 'enabled', equals: true });
  assert.equal(method.actions[2].requiresRevision, false);
  assert.equal(method.actions[2].visibleIf, null);
  assert.deepEqual(method.actions[2].body, {});
  assert.ok(Object.isFrozen(method.actions[2].body));
  assert.equal(typeof api.access.registerMethod, 'function');
});

test('field/body/revision conflicts, non-scalar constants and unbounded visibility are refused', () => {
  const actionCases = {
    'body-field': `body: { code: 'x' }, fields: [{ name: 'code' }]`,
    'body-revision': `body: { revision: 1 }, requiresRevision: true`,
    'field-revision': `fields: [{ name: 'revision' }], requiresRevision: true`,
    'body-array': `body: { list: [1, 2] }`,
    'body-object': `body: { nested: { a: 1 } }`,
    'body-nan': `body: { n: NaN }`,
    'visible-predicate': `visibleIf: { field: 'enabled', equals: true, fn: () => true }`,
    'visible-field': `visibleIf: { field: 'revision', equals: true }`,
    'visible-equals': `visibleIf: { field: 'enabled', equals: 'yes' }`,
  };
  const dirs = Object.entries(actionCases).map(([name, snippet]) => writePlugin(`acc-${name}`, `module.exports = { id: 'acc-${name}', apiVersion: 1, activate(api) {
    api.access.registerMethod({ id: 'relay', status: async () => ({ state: 'enrolled' }), actions: [{ id: 'a', route: 'POST /x', ${snippet} }] });
  } };`));
  dirs.push(writePlugin('acc-snapshot-not-fn', `module.exports = { id: 'acc-snapshot-not-fn', apiVersion: 1, activate(api) {
    api.access.registerMethod({ id: 'relay', snapshot: 'nope', status: async () => ({ state: 'enrolled' }), actions: [] });
  } };`));
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dirs.join(',') }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => p.status), dirs.map(() => 'failed'));
  assert.deepEqual(host.listAccessMethods(), [], 'a refused method registers nothing');
  const messages = status.plugins.map((p) => p.error);
  assert.ok(messages.some((m) => /conflicts with an editable field/.test(m)), messages.join(' | '));
  assert.ok(messages.some((m) => /body constant "revision" conflicts/.test(m)), messages.join(' | '));
  assert.ok(messages.some((m) => /editable field "revision" conflicts/.test(m)), messages.join(' | '));
  assert.ok(messages.some((m) => /must be a string, finite number, boolean or null/.test(m)), messages.join(' | '));
  assert.ok(messages.some((m) => /visibleIf.field must be "enabled"/.test(m)), messages.join(' | '));
  assert.ok(messages.some((m) => /visibleIf.equals must be a boolean/.test(m)), messages.join(' | '));
  assert.ok(messages.some((m) => /snapshot must be a function/.test(m)), messages.join(' | '));
});

test('the safe snapshot projection is a getter-safe whitelist, never a spread', async () => {
  let getterRan = 0;
  const hostile = { enabled: true, availability: 'available', connector: 'connected', service: 'stopped' };
  Object.defineProperty(hostile, 'token', { enumerable: true, get() { getterRan += 1; return 'secret-token'; } });
  Object.defineProperty(hostile, 'enrolled', { enumerable: true, get() { getterRan += 1; return true; } });
  const view = host.projectSafeAccessSnapshot(hostile, { pluginId: 'relay' });
  assert.equal(getterRan, 0, 'a hostile getter is never evaluated');
  assert.equal('token' in view, false);
  assert.deepEqual(Object.keys(view), [
    'schema', 'pluginId', 'instanceId', 'availability', 'enabled', 'enrolled', 'connector',
    'reason', 'origin', 'providerOrigin', 'service', 'checkedAt', 'certificateNotAfter',
    'revision', 'quota',
  ]);
  assert.equal(view.revision, null, 'a producer that names no revision yields null, never a guess');
  assert.equal(view.enabled, true);
  assert.equal(view.enrolled, null, 'an accessor answers null, never its value');
  assert.equal(view.instanceId, null);
  assert.ok(Object.isFrozen(view));

  // Unrecognized enum values degrade to the "unknown" spelling; a non-https origin is dropped.
  const degraded = host.projectSafeAccessSnapshot({
    availability: 'totally-fine', connector: 'ohai', service: 42, reason: 'raw stderr: boom',
    origin: 'http://relay.example.test', providerOrigin: 'https://relay.example.test/', checkedAt: 'soon',
    quota: { usedBytes: 10, limitBytes: 20, resetAt: 1, checkedAt: 2, stale: false, extra: 'drop' },
  }, { pluginId: 'relay' });
  assert.equal(degraded.availability, 'unknown');
  assert.equal(degraded.connector, 'unknown');
  assert.equal(degraded.service, 'unknown');
  assert.equal(degraded.reason, null);
  assert.equal(degraded.origin, null);
  assert.equal(degraded.providerOrigin, 'https://relay.example.test');
  assert.equal(degraded.checkedAt, null);
  assert.deepEqual(degraded.quota, { usedBytes: 10, limitBytes: 20, resetAt: 1, checkedAt: 2, stale: false });
  assert.equal(host.projectSafeAccessSnapshot(null, { pluginId: 'relay' }).availability, 'unknown');
  assert.equal(await host.readAccessMethodSnapshot('relay', 'missing', {}), null);
});

test('an adapter-backed required feature is refused while its host adapter is absent', async () => {
  const plugin = writePlugin('feat-instance', `module.exports = { id: 'feat-instance', apiVersion: 1, requiredFeatures: ['instance-v1'], activate() {} };`);
  host.clearHostAdapters();
  host.resetPluginHost();
  let status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: plugin }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.plugins[0].status, 'failed');
  assert.equal(status.plugins[0].code, 'plugin_feature_unsupported');
  assert.match(status.plugins[0].error, /requires host feature instance-v1/);

  // The same plugin activates once core installs the adapter the feature names.
  installAdapters({ instance: { read: () => ({ instanceId: 'i', dataDir: '/tmp', hostname: 'h' }) } });
  host.resetPluginHost();
  status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: plugin }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.plugins[0].status, 'active');
  assert.deepEqual(status.plugins[0].requiredFeatures, ['instance-v1']);
  host.clearHostAdapters();
});

test('the snapshot projector keeps a bounded revision and drops private/non-https origins', () => {
  const view = host.projectSafeAccessSnapshot({
    revision: 4.7,
    origin: 'https://relay.example.test',
    providerOrigin: 'https://relay.example.test/',
    instanceId: 'i'.repeat(400),
    reason: 'probe_failed',
    checkedAt: 1794009600000,
  }, { pluginId: 'relay' });
  // A revision is a SAFE INTEGER or null — 4.7 is malformed, never rounded to 4.
  assert.equal(view.revision, null, 'a fractional revision is refused, not floored');
  assert.equal(view.instanceId.length, 200, 'strings are length-bounded');
  assert.equal(view.origin, 'https://relay.example.test');
  assert.equal(view.providerOrigin, undefined === view.providerOrigin ? undefined : 'https://relay.example.test');

  // A private address is never published as a public origin, whatever its spelling.
  // SYNTHETIC protocol-validation inputs, assembled from octet components the way the privacy engine's
  // own negative fixtures are: these are the standards-defined non-public IPv4 ranges the validator
  // must refuse — not any real machine's address. Every invalid value/range below is retained; only the
  // spelling of the inputs changes, and the validator under test is untouched.
  const NON_PUBLIC_IPV4 = {
    privateClassA: [10, 0, 0, 5],            // 10.0.0.0/8
    privateClassB: [172, 20, 4, 4],          // 172.16.0.0/12
    privateClassC: [192, 168, 1, 9],         // 192.168.0.0/16
    linkLocal: [169, 254, 1, 1],             // 169.254.0.0/16
    carrierGradeNat: [100, 101, 102, 103],   // 100.64.0.0/10
  };
  for (const [range, octets] of Object.entries(NON_PUBLIC_IPV4)) {
    const bad = `https://${octets.join('.')}`;
    assert.equal(host.projectSafeAccessSnapshot({ origin: bad }, { pluginId: 'relay' }).origin, null, `${range}: ${bad}`);
  }
  // The non-IPv4 spellings of "not a public origin": loopback by name and by address, the IPv6
  // loopback, a `.local` hostname (assembled from parts), plaintext, a path, and userinfo.
  for (const bad of [
    'https://127.0.0.1', 'https://localhost:8443', 'https://[::1]', `https://${['box', 'local'].join('.')}`,
    'http://relay.example.test', 'https://relay.example.test/path', 'https://user:pw@relay.example.test',
  ]) {
    assert.equal(host.projectSafeAccessSnapshot({ origin: bad }, { pluginId: 'relay' }).origin, null, bad);
  }
  assert.equal(host.projectSafeAccessSnapshot({ revision: -1 }, { pluginId: 'relay' }).revision, null);
  assert.equal(host.projectSafeAccessSnapshot({ revision: '3' }, { pluginId: 'relay' }).revision, null);
  // A revision is a SAFE INTEGER or null — a fraction is malformed, never rounded.
  assert.equal(host.projectSafeAccessSnapshot({ revision: 4.7 }, { pluginId: 'relay' }).revision, null);
  assert.equal(host.projectSafeAccessSnapshot({ revision: Number.MAX_SAFE_INTEGER + 2 }, { pluginId: 'relay' }).revision, null);
  assert.equal(host.projectSafeAccessSnapshot({ revision: 0 }, { pluginId: 'relay' }).revision, 0);
  assert.equal(host.projectSafeAccessSnapshot({ quota: { usedBytes: 10.5 } }, { pluginId: 'relay' }).quota.usedBytes, null);
});

test('an action preview route is local to its own plugin and resolved against its routes', () => {
  const dir = writePlugin('acc-preview', `module.exports = { id: 'acc-preview', apiVersion: 1, requiredFeatures: ['access-action-preview-v1'], activate(api) {
    api.http.registerRoutes({ host: 'ctm', access: 'local-only', routes: [
      { method: 'POST', path: '/invite-preview', handler() {} },
      { method: 'POST', path: '/enroll', handler() {} },
    ] });
    api.access.registerMethod({ id: 'relay', label: 'Relay', status: async () => ({ state: 'not_enrolled' }), actions: [
      { id: 'enroll', label: 'Enroll', route: 'POST /enroll', previewRoute: 'POST /invite-preview', fields: [{ name: 'invite', type: 'secret' }], requiresRevision: true },
      { id: 'plain', label: 'Plain', route: 'POST /enroll' },
    ] });
  } };`);
  host.resetPluginHost();
  const status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.plugins[0].status, 'active');
  assert.ok(host.getStatus().features.includes('access-action-preview-v1'), 'the preview feature is advertised');

  const method = host.listAccessMethods().find((m) => m.id === 'relay');
  const enroll = method.actions.find((a) => a.id === 'enroll');
  assert.deepEqual(enroll.preview, { method: 'POST', path: '/api/plugins/acc-preview/invite-preview' });
  assert.ok(Object.isFrozen(enroll.preview));
  assert.equal(method.actions.find((a) => a.id === 'plain').preview, null, 'an action without a preview is unchanged');
  // The route resolves to THIS plugin's mounted handler; that is what a reader renders against.
  assert.deepEqual(host.resolveAccessPreviewRoute('acc-preview', 'relay'), {
    method: 'POST', path: '/api/plugins/acc-preview/invite-preview', registered: true,
  });
  // The two-argument call keeps its original meaning (first preview on the method) and the third
  // argument resolves ONE action: per-action truth is what a reader needs when several are declared.
  const perAction = writePlugin('acc-preview-two', `module.exports = { id: 'acc-preview-two', apiVersion: 1, activate(api) {
    api.http.registerRoutes({ host: 'ctm', access: 'local-only', routes: [
      { method: 'POST', path: '/invite-preview', handler() {} },
    ] });
    api.access.registerMethod({ id: 'relay', status: async () => ({ state: 'not_enrolled' }), actions: [
      { id: 'mounted', route: 'POST /enroll', previewRoute: 'POST /invite-preview' },
      { id: 'unmounted', route: 'POST /enroll', previewRoute: 'POST /missing-preview' },
      { id: 'no-preview', route: 'POST /enroll' },
    ] });
  } };`);
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: perAction }, home: tmp, logger: silent, repoRoot: tmp, force: true });
  assert.equal(host.resolveAccessPreviewRoute('acc-preview-two', 'relay', 'mounted').registered, true);
  assert.equal(host.resolveAccessPreviewRoute('acc-preview-two', 'relay', 'unmounted').registered, false,
    'a declared-but-unmounted preview is per-action unavailable');
  assert.equal(host.resolveAccessPreviewRoute('acc-preview-two', 'relay', 'no-preview'), null, 'no preview declared');
  assert.equal(host.resolveAccessPreviewRoute('acc-preview-two', 'relay').registered, true, 'the 2-arg call still answers for the first preview');
});

test('an unmounted, foreign or external preview route is refused or reported unregistered', () => {
  const unmounted = writePlugin('acc-preview-unmounted', `module.exports = { id: 'acc-preview-unmounted', apiVersion: 1, activate(api) {
    api.access.registerMethod({ id: 'relay', status: async () => ({ state: 'not_enrolled' }), actions: [
      { id: 'enroll', route: 'POST /enroll', previewRoute: 'POST /nowhere-preview' },
    ] });
  } };`);
  host.resetPluginHost();
  let status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: unmounted }, home: tmp, logger: silent, repoRoot: tmp });
  assert.equal(status.plugins[0].status, 'active', 'declaring before mounting is legal — activation order is the plugin’s');
  assert.equal(host.resolveAccessPreviewRoute('acc-preview-unmounted', 'relay').registered, false,
    'a declared-but-unmounted preview is reported unregistered, never silently posted into a 404');

  const cases = {
    external: [`previewRoute: 'POST https://evil.example.test/invite-preview'`, /local plugin path, not an external URL/],
    protocolRelative: [`previewRoute: 'POST //evil.example.test/invite-preview'`, /local plugin path, not an external URL/],
    foreignMount: [`previewRoute: 'POST /api/plugins/other-plugin/invite-preview'`, /must not name another plugin/],
    badMethod: [`previewRoute: 'FETCH /invite-preview'`, /invalid access action previewRoute/],
    traversing: [`previewRoute: 'POST /../setup/invite-preview'`, /invalid plugin route path/],
    nonString: [`previewRoute: 42`, /previewRoute must be a non-empty string/],
  };
  const dirs = [];
  for (const [name, [snippet]] of Object.entries(cases)) {
    dirs.push(writePlugin(`acc-prev-${name}`, `module.exports = { id: 'acc-prev-${name}', apiVersion: 1, activate(api) {
    api.access.registerMethod({ id: 'relay', status: async () => ({ state: 'not_enrolled' }), actions: [{ id: 'enroll', route: 'POST /enroll', ${snippet} }] });
  } };`));
  }
  host.resetPluginHost();
  status = host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dirs.join(',') }, home: tmp, logger: silent, repoRoot: tmp });
  assert.deepEqual(status.plugins.map((p) => p.status), dirs.map(() => 'failed'), status.plugins.map((p) => p.error).join(' | '));
  status.plugins.forEach((p, index) => {
    const expected = Object.values(cases)[index][1];
    assert.match(p.error, expected, `${Object.keys(cases)[index]}: ${p.error}`);
  });
  assert.deepEqual(host.listAccessMethods(), [], 'a refused action registers nothing');
});
