'use strict';
// Regression tests for the gws binary + config-dir resolution logic in
// skills/_bundled/gws-workspace/setup.js. Covers the "Access blocked by
// corp admin" scenario where a generic npm-installed gws with the default
// public OAuth client fails on IT-managed Google accounts, and Memda
// should prefer a helper-bundled gws binary.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');
// The helper-profile patterns are plugin-registered, so tests go through the real host.
const pluginHost = require('@memda/shared/plugin-host');

// Run each test in an isolated temp HOME so the real developer's
// real helper bundles don't leak into assertions.
function withTmpHome(fn) {
  return async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-setup-test-'));
    const origHome = process.env.HOME;
    const origBin = process.env.MEMDA_GWS_BINARY;
    const origCfg = process.env.MEMDA_GWS_CONFIG_DIR;
    const origHelpers = process.env.MEMDA_GWS_HELPERS_ROOT;
    const origAiHelpers = process.env.AI_HELPERS_DIR;
    const origProfiles = process.env.MEMDA_GWS_PROFILES;
    const origProfilesFile = process.env.MEMDA_GWS_PROFILES_FILE;
    process.env.HOME = tmp;
    delete process.env.MEMDA_GWS_BINARY;
    delete process.env.MEMDA_GWS_CONFIG_DIR;
    delete process.env.MEMDA_GWS_HELPERS_ROOT;
    delete process.env.AI_HELPERS_DIR;
    delete process.env.MEMDA_GWS_PROFILES;
    delete process.env.MEMDA_GWS_PROFILES_FILE;
    // Force re-require so module-level path constants re-resolve
    delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
    try {
      await fn(require('../skills/_bundled/gws-workspace/setup'), tmp, t);
    } finally {
      process.env.HOME = origHome;
      if (origBin !== undefined) process.env.MEMDA_GWS_BINARY = origBin; else delete process.env.MEMDA_GWS_BINARY;
      if (origCfg !== undefined) process.env.MEMDA_GWS_CONFIG_DIR = origCfg; else delete process.env.MEMDA_GWS_CONFIG_DIR;
      if (origHelpers !== undefined) process.env.MEMDA_GWS_HELPERS_ROOT = origHelpers; else delete process.env.MEMDA_GWS_HELPERS_ROOT;
      if (origAiHelpers !== undefined) process.env.AI_HELPERS_DIR = origAiHelpers; else delete process.env.AI_HELPERS_DIR;
      if (origProfiles !== undefined) process.env.MEMDA_GWS_PROFILES = origProfiles; else delete process.env.MEMDA_GWS_PROFILES;
      if (origProfilesFile !== undefined) process.env.MEMDA_GWS_PROFILES_FILE = origProfilesFile; else delete process.env.MEMDA_GWS_PROFILES_FILE;
      fs.rmSync(tmp, { recursive: true, force: true });
      // Clear cache again so later tests pick up the restored HOME
      delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
    }
  };
}

function writeClientSecret(dir, { clientId, projectId }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'client_secret.json'), JSON.stringify({
    installed: { client_id: clientId, client_secret: 'dummy', project_id: projectId },
  }));
}

function helperPlatformDir(root) {
  return path.join(root, process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64')
    : (process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'));
}

function writeFakeHelper(root, output) {
  const platformDir = helperPlatformDir(root);
  fs.mkdirSync(platformDir, { recursive: true });
  fs.writeFileSync(path.join(platformDir, 'gws'), `#!/bin/sh\necho ${output || 'helpers'}\n`);
  fs.chmodSync(path.join(platformDir, 'gws'), 0o755);
  return path.join(platformDir, 'gws');
}

// ── The helper-profile convention comes from a plugin, not core ──────
// A synthetic convention invented for this fixture alone; core hard-codes none.
const HELPER_PROFILE_PLUGIN = `module.exports = { id: 'helper-profile-fixture', apiVersion: 1, activate(api) {
  api.cliWrappers.addHelperProfile({
    dirPattern: /(^example-helpers$|[-_]example[-_]helpers$)/i,
    projectIdPattern: /(^example-|sample-|demo-)/,
    label: 'Example helper',
  });
} };`;

const silentLogger = { log() {}, warn() {}, error() {} };

// Load the real plugin host with NO plugins: core registers no helper-profile pattern.
function loadNoPlugins() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-generic-none-'));
  try {
    pluginHost.loadPlugins({ host: 'test', env: {}, home: dir, logger: silentLogger, repoRoot: dir, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(pluginHost.listHelperProfilePatterns(), [], 'no plugin means no registered pattern');
}

// Load the real plugin host with one fixture plugin registering the convention.
function loadHelperProfilePlugin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-generic-plugin-'));
  const pluginDir = path.join(dir, 'helper-profile-fixture');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({
    name: 'helper-profile-fixture', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 },
  }));
  fs.writeFileSync(path.join(pluginDir, 'index.js'), HELPER_PROFILE_PLUGIN);
  const status = pluginHost.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: pluginDir }, home: dir, logger: silentLogger, repoRoot: dir, force: true });
  assert.deepEqual(status.plugins.map(p => [p.id, p.status]), [['helper-profile-fixture', 'active']], 'fixture plugin activates');
  fs.rmSync(dir, { recursive: true, force: true });
  return pluginHost.listHelperProfilePatterns();
}

// Write an org-style helper dir under $HOME: binary + scoped client_secret.
function writeOrgHelper(orgRoot, { projectId }) {
  const binary = writeFakeHelper(orgRoot, 'acme');
  writeClientSecret(path.join(orgRoot, '.config', 'gws'), {
    clientId: '111111111111-acme.apps.googleusercontent.com',
    projectId,
  });
  return binary;
}

function writeAccount(dir, email, overrides = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${email}.json`), JSON.stringify({
    type: 'authorized_user',
    client_id: overrides.client_id || 'client-id.apps.googleusercontent.com',
    client_secret: 'dummy',
    access_token: 'access-token',
    refresh_token: 'refresh-token',
    token_type: 'Bearer',
    scope: 'openid email',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    _account: email,
    ...overrides,
  }, null, 2));
}

test('API probes treat 401 and 403 as unhealthy', withTmpHome(async (setup) => {
  for (const status of [401, 403]) {
    const results = await setup.testApis('token', {
      httpsRequest: async () => ({ status, body: '{}' }),
    });
    assert.equal(results.length, 6);
    assert.equal(results.every(result => result.enabled === false), true);
  }
}));

test('OAuth callback page reports authorization received, not terminal success', withTmpHome(async (setup) => {
  const html = setup._buildOAuthCallbackPage({
    flowId: 'google-test-flow',
    returnUrl: 'http://localhost:3456/#setup&oauthFlow=google-test-flow',
  });
  assert.match(html, /Authorization received/);
  assert.match(html, /Finishing connection/);
  assert.match(html, /\/oauth-status\?flowId=google-test-flow/);
  assert.doesNotMatch(html, /Authentication successful/);
}));

test('OAuth status reader returns injected terminal flow status', withTmpHome(async (setup) => {
  const status = setup._readOAuthFlowStatus('google-test-flow', {
    getAuthFlowStatus: () => ({
      flowId: 'google-test-flow',
      provider: 'google',
      status: 'error',
      terminal: true,
      retryable: true,
      accountHealthy: false,
      userMessage: 'Google reconnect failed in test.',
    }),
  });
  assert.strictEqual(status.status, 'error');
  assert.strictEqual(status.terminal, true);
  assert.strictEqual(status.retryable, true);
  assert.strictEqual(status.accountHealthy, false);
  assert.strictEqual(status.userMessage, 'Google reconnect failed in test.');
}));

test('prewarmGwsTokenCache warms, skips fresh tokens, and isolates account failures', withTmpHome(async (setup, tmp) => {
  const mapPath = path.join(tmp, 'routing-map.json');
  const cachePath = path.join(tmp, 'token-cache.json');
  fs.writeFileSync(mapPath, JSON.stringify({
    version: 1,
    default: 'fresh@example.com',
    accounts: {
      'fresh@example.com': { profileId: 'system' },
      'warm@example.com': { profileId: 'work' },
      'fail@example.com': { profileId: 'broken' },
    },
  }));
  fs.writeFileSync(cachePath, JSON.stringify({
    'fresh@example.com': { token: 'existing', exp: Math.floor(Date.now() / 1000) + 1200 },
  }));
  const result = await setup.prewarmGwsTokenCache({
    mapPath,
    cachePath,
    getCredentials: async (email, opts) => {
      assert.equal(opts.profileId, email === 'warm@example.com' ? 'work' : 'broken');
      if (email === 'fail@example.com') throw new Error('refresh unavailable');
      return { access_token: 'token-' + email, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    },
  });
  assert.deepEqual(result.skipped, ['fresh@example.com']);
  assert.deepEqual(result.warmed, ['warm@example.com']);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].email, 'fail@example.com');
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cache['fresh@example.com'].token, 'existing');
  assert.equal(cache['warm@example.com'].token, 'token-warm@example.com');
  assert.ok(cache['warm@example.com'].exp > Math.floor(Date.now() / 1000));
  assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
}));

test('prewarmGwsTokenCache is an empty no-op when the routing map is absent', withTmpHome(async (setup, tmp) => {
  const result = await setup.prewarmGwsTokenCache({
    mapPath: path.join(tmp, 'missing-map.json'),
    cachePath: path.join(tmp, 'cache.json'),
  });
  assert.deepEqual(result, { warmed: [], skipped: [], failed: [] });
}));

test('boot refresh installs the router and writes the account map once per process', withTmpHome(async (setup, tmp) => {
  const mapPath = path.join(tmp, 'boot-routing-map.json');
  let installs = 0;
  let writes = 0;
  const first = setup.refreshGwsRoutingAtBoot({
    force: true,
    installGwsRouter: () => {
      installs += 1;
      return { installed: true };
    },
    writeAccountRoutingMap: () => {
      writes += 1;
      const map = { version: 1, default: 'work@example.com', accounts: { 'work@example.com': {} } };
      fs.writeFileSync(mapPath, JSON.stringify(map));
      return map;
    },
  });
  const second = setup.refreshGwsRoutingAtBoot({
    installGwsRouter: () => { throw new Error('boot refresh ran twice'); },
    writeAccountRoutingMap: () => { throw new Error('boot refresh ran twice'); },
  });

  assert.strictEqual(second, first);
  const result = await first;
  assert.deepEqual(result.router, { installed: true });
  assert.equal(result.map.default, 'work@example.com');
  assert.deepEqual(JSON.parse(fs.readFileSync(mapPath, 'utf8')), result.map);
  assert.equal(installs, 1);
  assert.equal(writes, 1);
}));

test('getGwsRouterStatus reports installed bytes, map membership, and cache warmth truthfully', withTmpHome(async (setup, tmp) => {
  const routerPath = path.join(tmp, 'bin', 'gws');
  const sourcePath = path.join(tmp, 'source-router');
  const mapPath = path.join(tmp, 'map.json');
  const cachePath = path.join(tmp, 'cache.json');
  fs.mkdirSync(path.dirname(routerPath), { recursive: true });
  fs.writeFileSync(sourcePath, 'router-v2');
  fs.writeFileSync(routerPath, 'router-v1');
  fs.writeFileSync(mapPath, JSON.stringify({
    version: 1,
    default: 'warm@example.com',
    accounts: { 'warm@example.com': {}, 'cold@example.com': {} },
  }));
  fs.writeFileSync(cachePath, JSON.stringify({
    'warm@example.com': { token: 'warm', exp: 2_000 },
    'cold@example.com': { token: 'cold', exp: 1_050 },
  }));
  const status = setup.getGwsRouterStatus({
    routerPath,
    sourcePath,
    mapPath,
    cachePath,
    nowSeconds: 1_000,
  });
  assert.equal(status.routerInstalled, true);
  assert.equal(status.routerCurrent, false);
  assert.equal(status.mapAccountCount, 2);
  assert.equal(status.mapDefault, 'warm@example.com');
  assert.deepEqual(status.tokenCache['warm@example.com'], { warm: true, expiresAt: 2_000 });
  assert.deepEqual(status.tokenCache['cold@example.com'], { warm: false, expiresAt: 1_050 });
  assert.equal(status.accounts['warm@example.com'].agentOk, false, 'stale router bytes are not healthy');
}));

test('defaults to system gws + ~/.config/gws when no helpers or override', withTmpHome(async (setup, tmp) => {
  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.source, 'system');
  assert.strictEqual(detected.binary, 'gws');
  assert.strictEqual(detected.configDir, path.join(tmp, '.config', 'gws'));
  assert.strictEqual(detected.helpersAvailable, false);
}));

test('prefers default helper bundle when installed + corp client is recognized', withTmpHome(async (setup, tmp) => {
  // Simulate helper install: helpers binary + scoped config with approved client
  const helpersDir = path.join(tmp, '.memda', 'gws-helpers');
  const platformDir = path.join(helpersDir, process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64')
    : (process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'));
  fs.mkdirSync(platformDir, { recursive: true });
  fs.writeFileSync(path.join(platformDir, 'gws'), '#!/bin/sh\necho helpers');
  fs.chmodSync(path.join(platformDir, 'gws'), 0o755);
  writeClientSecret(path.join(helpersDir, '.config', 'gws'), {
    clientId: '111111111111-example.apps.googleusercontent.com',
    projectId: 'corp-gws-cli-skills',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.source, 'plugin-helpers');
  assert.strictEqual(detected.binary, path.join(platformDir, 'gws'));
  assert.strictEqual(detected.configDir, path.join(helpersDir, '.config', 'gws'));
  assert.strictEqual(detected.isCorporate, true, 'corp-gws-cli-skills should match corporate heuristic');
  assert.strictEqual(detected.projectId, 'corp-gws-cli-skills');
}));

test('flags generic public client as non-corporate', withTmpHome(async (setup, tmp) => {
  // Only system config, with the public npm @googleworkspace/cli client
  writeClientSecret(path.join(tmp, '.config', 'gws'), {
    clientId: '482299006148-generic.apps.googleusercontent.com',
    projectId: 'turing-agent-488400-f6',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.isCorporate, false);
  assert.strictEqual(detected.clientId, '482299006148-generic.apps.googleusercontent.com');
  assert.strictEqual(detected.oauthClient.kind, 'generic-gws');
  assert.strictEqual(detected.oauthClient.warningKind, 'generic_gws_client');
}));

test('flags helper OAuth warning separately from account health', withTmpHome(async (setup, tmp) => {
  const helpersDir = path.join(tmp, '.memda', 'gws-helpers');
  const platformDir = path.join(helpersDir, process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64')
    : (process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'));
  fs.mkdirSync(platformDir, { recursive: true });
  fs.writeFileSync(path.join(platformDir, 'gws'), '#!/bin/sh\necho helpers');
  fs.chmodSync(path.join(platformDir, 'gws'), 0o755);
  writeClientSecret(path.join(helpersDir, '.config', 'gws'), {
    clientId: '111111111111-example.apps.googleusercontent.com',
    projectId: 'acme-gws-cli-skills',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.oauthClient.kind, 'workspace-helper');
  assert.strictEqual(detected.oauthClient.warningKind, 'workspace_helper_client');
  assert.match(detected.oauthClient.warningText, /not an account problem/);
}));

test('prefers discovered example helper profile over generic system gws while keeping both visible', withTmpHome(async (setup, tmp) => {
  loadHelperProfilePlugin();
  const orgRoot = path.join(tmp, 'example-helpers');
  const orgBinary = writeOrgHelper(orgRoot, { projectId: 'acme-gws-cli-skills' });
  writeClientSecret(path.join(tmp, '.config', 'gws'), {
    clientId: '482299006148-generic.apps.googleusercontent.com',
    projectId: 'turing-agent-488400-f6',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.profileId, 'helper-example');
  assert.strictEqual(detected.source, 'local-helper');
  assert.strictEqual(detected.binary, orgBinary);
  assert.strictEqual(detected.configDir, path.join(orgRoot, '.config', 'gws'));
  assert.strictEqual(detected.oauthClient.kind, 'workspace-helper');

  const profiles = setup.getGwsProfiles();
  const orgProfile = profiles.find(p => p.id === 'helper-example');
  const systemProfile = profiles.find(p => p.id === 'system');
  assert.ok(orgProfile, 'example helper profile should be listed');
  assert.ok(systemProfile, 'system profile should still be listed for personal accounts');
  assert.strictEqual(systemProfile.oauthClient.kind, 'generic-gws');
  assert.strictEqual(setup.getGwsEnv('helper-example').GOOGLE_WORKSPACE_CLI_CONFIG_DIR, path.join(orgRoot, '.config', 'gws'));
  assert.strictEqual(setup.getGwsEnv('system').GOOGLE_WORKSPACE_CLI_CONFIG_DIR, path.join(tmp, '.config', 'gws'));
}));

// Core hard-codes no convention, so with no plugin nothing is discovered.
test('with no plugin registering a helper profile, a $HOME helper dir is not scanned and example-x is not corporate', withTmpHome(async (setup, tmp) => {
  loadNoPlugins();
  writeOrgHelper(path.join(tmp, 'example-helpers'), { projectId: 'acme-gws-cli-skills' });
  writeClientSecret(path.join(tmp, '.config', 'gws'), {
    clientId: '111111111111-system.apps.googleusercontent.com',
    projectId: 'example-x',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.source, 'system', 'the example-helpers dir must not be discovered');
  assert.notStrictEqual(detected.profileId, 'helper-example');
  assert.ok(!setup.getGwsProfiles().some(p => p.profileSource === 'local-helper'), 'no local-helper profile is listed');
  assert.strictEqual(detected.projectId, 'example-x');
  assert.strictEqual(detected.isCorporate, false, 'example-x is not corporate with no registered projectIdPattern');
}));

// The plugin-registered convention reproduces the old core behaviour exactly.
test('with the convention registered, the same $HOME yields the helper profile as before', withTmpHome(async (setup, tmp) => {
  const rules = loadHelperProfilePlugin();
  assert.strictEqual(rules.length, 1);
  assert.strictEqual(rules[0].label, 'Example helper');
  const orgRoot = path.join(tmp, 'example-helpers');
  const orgBinary = writeOrgHelper(orgRoot, { projectId: 'acme-gws-cli-skills' });
  writeClientSecret(path.join(tmp, '.config', 'gws'), {
    clientId: '482299006148-generic.apps.googleusercontent.com',
    projectId: 'turing-agent-488400-f6',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.profileId, 'helper-example');
  assert.strictEqual(detected.source, 'local-helper');
  assert.strictEqual(detected.binary, orgBinary);
  assert.strictEqual(detected.configDir, path.join(orgRoot, '.config', 'gws'));
  assert.strictEqual(detected.oauthClient.kind, 'workspace-helper');
  assert.strictEqual(detected.isCorporate, true);
}));

test('with the convention registered, example-x classifies as corporate as before', withTmpHome(async (setup, tmp) => {
  loadHelperProfilePlugin();
  writeClientSecret(path.join(tmp, '.config', 'gws'), {
    clientId: '111111111111-system.apps.googleusercontent.com',
    projectId: 'example-x',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.source, 'system');
  assert.strictEqual(detected.projectId, 'example-x');
  assert.strictEqual(detected.isCorporate, true, 'the plugin projectIdPattern matches example-x');
}));

test('listAccounts keeps each account attached to its gws profile', withTmpHome(async (setup, tmp) => {
  loadHelperProfilePlugin();
  const orgRoot = path.join(tmp, 'example-helpers');
  writeFakeHelper(orgRoot, 'acme');
  const orgConfig = path.join(orgRoot, '.config', 'gws');
  const systemConfig = path.join(tmp, '.config', 'gws');
  writeClientSecret(orgConfig, {
    clientId: '111111111111-acme.apps.googleusercontent.com',
    projectId: 'acme-gws-cli-skills',
  });
  writeClientSecret(systemConfig, {
    clientId: '482299006148-generic.apps.googleusercontent.com',
    projectId: 'turing-agent-488400-f6',
  });
  writeAccount(path.join(orgConfig, 'accounts'), 'person@work.example.com', {
    client_id: '111111111111-acme.apps.googleusercontent.com',
  });
  writeAccount(path.join(systemConfig, 'accounts'), 'person@example.com', {
    client_id: '482299006148-generic.apps.googleusercontent.com',
  });
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const accounts = setup.listAccounts();
  const work = accounts.find(a => a.email === 'person@work.example.com');
  const personal = accounts.find(a => a.email === 'person@example.com');
  assert.strictEqual(work.profileId, 'helper-example');
  assert.strictEqual(work.profileSource, 'local-helper');
  assert.strictEqual(work.accountKind, 'work');
  assert.strictEqual(personal.profileId, 'system');
  assert.strictEqual(personal.profileSource, 'system');
  assert.strictEqual(personal.accountKind, 'work');

  setup.switchAccount('person@example.com', 'system');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(systemConfig, 'credentials.json'), 'utf8'))._account, 'person@example.com');
  assert.strictEqual(fs.existsSync(path.join(orgConfig, 'credentials.json')), false);
  assert.strictEqual(setup.removeAccount('person@example.com', 'system'), true);
  assert.strictEqual(fs.existsSync(path.join(systemConfig, 'accounts', 'person@example.com.json')), false);
}));

test('user-configured gws profile is persisted and preferred for work accounts', withTmpHome(async (setup, tmp) => {
  const customConfig = path.join(tmp, 'company-gws-config');
  writeClientSecret(customConfig, {
    clientId: '777777777777-company.apps.googleusercontent.com',
    projectId: 'company-gws-cli',
  });

  const saved = setup.saveGwsProfile({
    label: 'Company Work',
    binary: '/opt/company/gws',
    configDir: customConfig,
    keyringBackend: 'file',
  });
  assert.strictEqual(saved.id, 'company-work');

  const profiles = setup.getGwsProfiles();
  const profile = profiles.find(p => p.id === 'company-work');
  assert.ok(profile, 'saved profile should be listed immediately');
  assert.strictEqual(profile.source, 'user-profile');
  assert.strictEqual(profile.hasClientSecret, true);
  assert.strictEqual(setup.getDetectedConfig().profileId, 'company-work');
  assert.strictEqual(setup.getGwsBinary('company-work'), '/opt/company/gws');
  assert.strictEqual(setup.getGwsEnv('company-work').GOOGLE_WORKSPACE_CLI_CONFIG_DIR, customConfig);
  assert.strictEqual(setup.getGwsEnv('company-work').GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND, 'file');
}));

test('MEMDA_GWS_BINARY / MEMDA_GWS_CONFIG_DIR env overrides win over helpers', withTmpHome(async (setup, tmp) => {
  // Install helpers AND set env override — env should win
  const helpersDir = path.join(tmp, '.memda', 'gws-helpers');
  const platformDir = path.join(helpersDir, process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64')
    : (process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'));
  fs.mkdirSync(platformDir, { recursive: true });
  fs.writeFileSync(path.join(platformDir, 'gws'), '#!/bin/sh\n');
  fs.chmodSync(path.join(platformDir, 'gws'), 0o755);
  writeClientSecret(path.join(helpersDir, '.config', 'gws'), {
    clientId: 'helpers-should-lose.apps.googleusercontent.com',
    projectId: 'corp-gws-cli-skills',
  });
  const overrideDir = path.join(tmp, 'custom-gws-config');
  writeClientSecret(overrideDir, {
    clientId: 'override-wins.apps.googleusercontent.com',
    projectId: 'my-custom-project',
  });
  process.env.MEMDA_GWS_BINARY = '/usr/local/bin/my-gws';
  process.env.MEMDA_GWS_CONFIG_DIR = overrideDir;
  delete require.cache[require.resolve('../skills/_bundled/gws-workspace/setup')];
  setup = require('../skills/_bundled/gws-workspace/setup');

  const detected = setup.getDetectedConfig();
  assert.strictEqual(detected.source, 'env-override');
  assert.strictEqual(detected.binary, '/usr/local/bin/my-gws');
  assert.strictEqual(detected.configDir, overrideDir);
  assert.strictEqual(detected.clientId, 'override-wins.apps.googleusercontent.com');
}));

test('getGwsEnv injects GOOGLE_WORKSPACE_CLI_CONFIG_DIR for child processes', withTmpHome(async (setup) => {
  const env = setup.getGwsEnv();
  assert.strictEqual(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR, setup.getGwsConfigDir());
}));

test('describes Google accounts for setup UI differentiation', withTmpHome(async (setup) => {
  assert.deepStrictEqual(setup.describeGoogleAccount('person@example.com'), {
    accountKind: 'work',
    accountLabel: 'Work',
    accountDescription: 'Workspace: example.com',
    domain: 'example.com',
  });
  assert.deepStrictEqual(setup.describeGoogleAccount('default'), {
    accountKind: 'google',
    accountLabel: 'Google',
    accountDescription: 'Google account',
    domain: null,
  });
}));

test('expired credentials with failed refresh are marked for reauth and not returned', withTmpHome(async (setup) => {
  const email = 'person@example.com';
  const expiredCreds = {
    type: 'authorized_user',
    client_id: 'client-id.apps.googleusercontent.com',
    client_secret: 'dummy-secret',
    access_token: 'expired-access-token',
    refresh_token: 'revoked-refresh-token',
    token_type: 'Bearer',
    scope: 'openid email',
    expires_at: Math.floor(Date.now() / 1000) - 3600,
    _account: email,
  };
  fs.mkdirSync(setup.GWS_ACCOUNTS_DIR, { recursive: true });
  const accountFile = path.join(setup.GWS_ACCOUNTS_DIR, `${email}.json`);
  const activeFile = path.join(setup.GWS_CONFIG_DIR, 'credentials.json');
  fs.writeFileSync(accountFile, JSON.stringify(expiredCreds, null, 2));
  fs.writeFileSync(activeFile, JSON.stringify(expiredCreds, null, 2));

  const creds = await setup.getCredentials(email, {
    refreshAccessToken: async () => {
      throw new Error('Token refresh failed (400): {"error":"invalid_grant"}');
    },
  });

  assert.strictEqual(creds, null);
  const saved = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
  const active = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
  assert.strictEqual(saved._reauth_required, true);
  assert.strictEqual(active._reauth_required, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(saved, 'access_token'), false);
  assert.match(saved._last_refresh_error, /invalid_grant/);
  const [account] = setup.listAccounts();
  assert.strictEqual(account.reauthRequired, true);
  assert.strictEqual(account.hasAccessToken, false);
  assert.strictEqual(account.hasRefreshToken, true);
}));

test('setupGws reauth clears stale account flags only after Google identity verification', withTmpHome(async (setup, tmp) => {
  const email = 'person@example.com';
  let oauthOpts = null;
  const helpersDir = path.join(tmp, '.memda', 'gws-helpers');
  writeFakeHelper(helpersDir, 'oauth-helper');
  writeClientSecret(path.join(helpersDir, '.config', 'gws'), {
    clientId: '111111111111-example.apps.googleusercontent.com',
    projectId: 'acme-gws-cli-skills',
  });
  const profile = setup.getGwsProfiles().find(p => p.source === 'plugin-helpers');
  assert.ok(profile, 'expected helper profile');

  const accountsDir = path.join(profile.configDir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true });
  const accountFile = path.join(accountsDir, `${email}.json`);
  fs.writeFileSync(accountFile, JSON.stringify({
    type: 'authorized_user',
    client_id: '111111111111-example.apps.googleusercontent.com',
    client_secret: 'dummy',
    refresh_token: 'old-refresh-token',
    token_type: 'Bearer',
    scope: 'openid email',
    expires_at: 0,
    _account: email,
    _reauth_required: true,
    _last_refresh_error: 'Token refresh failed (400): {"error":"invalid_grant"}',
  }, null, 2));

  const result = await setup.setupGws({
    account: email,
    profileId: profile.id,
    flowId: 'google-test-flow',
    returnUrl: 'http://localhost:3456/#setup&oauthFlow=google-test-flow',
    runOAuthFlow: async (_clientId, _clientSecret, opts) => {
      oauthOpts = opts;
      return {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'openid email',
      };
    },
    fetchAuthenticatedEmail: async () => email,
    testApis: async () => [{ name: 'Gmail', enabled: true, status: 200 }],
  });

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.email, email);
  assert.strictEqual(oauthOpts.flowId, 'google-test-flow');
  assert.strictEqual(oauthOpts.returnUrl, 'http://localhost:3456/#setup&oauthFlow=google-test-flow');
  const saved = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
  assert.strictEqual(saved._reauth_required, undefined);
  assert.strictEqual(saved._last_refresh_error, undefined);
  assert.strictEqual(saved.access_token, 'new-access-token');
  assert.strictEqual(saved.refresh_token, 'new-refresh-token');
}));

test('setupGws preserves structured OAuth callback failure metadata', withTmpHome(async (setup, tmp) => {
  const helpersDir = path.join(tmp, '.memda', 'gws-helpers');
  writeFakeHelper(helpersDir, 'oauth-helper');
  writeClientSecret(path.join(helpersDir, '.config', 'gws'), {
    clientId: '111111111111-example.apps.googleusercontent.com',
    projectId: 'example-gws-cli',
  });
  const profile = setup.getGwsProfiles().find(item => item.source === 'plugin-helpers');
  const result = await setup.setupGws({
    profileId: profile.id,
    runOAuthFlow: async () => {
      const error = new Error('Your administrator restricts this OAuth client.');
      error.code = 'org_policy_blocked';
      error.userMessage = error.message;
      error.recovery = 'suggest_helper_or_byo';
      error.rawError = 'admin_policy_enforced: blocked';
      throw error;
    },
  });
  assert.deepEqual(result, {
    success: false,
    code: 'org_policy_blocked',
    error: 'Your administrator restricts this OAuth client.',
    userMessage: 'Your administrator restricts this OAuth client.',
    recovery: 'suggest_helper_or_byo',
    rawError: 'admin_policy_enforced: blocked',
  });
}));

test('setupGws reauth rejects a different signed-in Google account', withTmpHome(async (setup, tmp) => {
  const email = 'person@example.com';
  const helpersDir = path.join(tmp, '.memda', 'gws-helpers');
  writeFakeHelper(helpersDir, 'oauth-helper');
  writeClientSecret(path.join(helpersDir, '.config', 'gws'), {
    clientId: '111111111111-example.apps.googleusercontent.com',
    projectId: 'acme-gws-cli-skills',
  });
  const profile = setup.getGwsProfiles().find(p => p.source === 'plugin-helpers');
  assert.ok(profile, 'expected helper profile');

  const accountsDir = path.join(profile.configDir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true });
  const accountFile = path.join(accountsDir, `${email}.json`);
  fs.writeFileSync(accountFile, JSON.stringify({
    type: 'authorized_user',
    client_id: '111111111111-example.apps.googleusercontent.com',
    client_secret: 'dummy',
    refresh_token: 'old-refresh-token',
    token_type: 'Bearer',
    scope: 'openid email',
    expires_at: 0,
    _account: email,
    _reauth_required: true,
  }, null, 2));

  const result = await setup.setupGws({
    account: email,
    profileId: profile.id,
    runOAuthFlow: async () => ({
      access_token: 'other-access-token',
      refresh_token: 'other-refresh-token',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid email',
    }),
    fetchAuthenticatedEmail: async () => 'other@example.com',
    testApis: async () => { throw new Error('API tests should not run after mismatch'); },
  });

  assert.strictEqual(result.success, false);
  assert.match(result.error, /account_mismatch/);
  const saved = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
  assert.strictEqual(saved._reauth_required, true);
  assert.strictEqual(saved.access_token, undefined);
  assert.strictEqual(saved.refresh_token, 'old-refresh-token');
}));

test('setupGws reauth refuses to overwrite an account without a refresh token', withTmpHome(async (setup, tmp) => {
  const email = 'person@example.com';
  const helpersDir = path.join(tmp, '.memda', 'gws-helpers');
  writeFakeHelper(helpersDir, 'oauth-helper');
  writeClientSecret(path.join(helpersDir, '.config', 'gws'), {
    clientId: '111111111111-example.apps.googleusercontent.com',
    projectId: 'acme-gws-cli-skills',
  });
  const profile = setup.getGwsProfiles().find(p => p.source === 'plugin-helpers');
  assert.ok(profile, 'expected helper profile');

  const accountsDir = path.join(profile.configDir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true });
  const accountFile = path.join(accountsDir, `${email}.json`);
  fs.writeFileSync(accountFile, JSON.stringify({
    type: 'authorized_user',
    client_id: '111111111111-example.apps.googleusercontent.com',
    client_secret: 'dummy',
    refresh_token: 'old-refresh-token',
    token_type: 'Bearer',
    scope: 'openid email',
    expires_at: 0,
    _account: email,
    _reauth_required: true,
  }, null, 2));

  const result = await setup.setupGws({
    account: email,
    profileId: profile.id,
    runOAuthFlow: async () => ({
      access_token: 'short-lived-token',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid email',
    }),
    fetchAuthenticatedEmail: async () => { throw new Error('email lookup should not run without offline token'); },
    testApis: async () => { throw new Error('API tests should not run without offline token'); },
  });

  assert.strictEqual(result.success, false);
  assert.match(result.error, /offline_token_missing/);
  const saved = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
  assert.strictEqual(saved._reauth_required, true);
  assert.strictEqual(saved.access_token, undefined);
  assert.strictEqual(saved.refresh_token, 'old-refresh-token');
}));

test('testApis probes Google APIs concurrently with bounded request timeouts', withTmpHome(async (setup) => {
  const https = require('node:https');
  const originalRequest = https.request;
  let requests = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const timeoutValues = [];

  https.request = (_opts, callback) => {
    requests += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const req = new EventEmitter();
    req.setTimeout = (ms) => {
      timeoutValues.push(ms);
      return req;
    };
    req.write = () => {};
    req.destroy = (err) => {
      process.nextTick(() => req.emit('error', err));
    };
    req.end = () => {
      setTimeout(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        callback(res);
        res.emit('data', '{}');
        res.emit('end');
        inFlight -= 1;
      }, 10);
    };
    return req;
  };

  try {
    const results = await setup.testApis('access-token');
    assert.strictEqual(requests, 6);
    assert.strictEqual(results.length, 6);
    assert.ok(maxInFlight > 1, 'expected API probes to overlap');
    assert.deepStrictEqual(timeoutValues, [2500, 2500, 2500, 2500, 2500, 2500]);
  } finally {
    https.request = originalRequest;
  }
}));

test('account credential helpers reject unsafe account path names', withTmpHome(async (setup) => {
  await assert.rejects(() => setup.getCredentials('../outside'), /Invalid account name/);
  assert.throws(() => setup.switchAccount('..'), /Invalid account name/);
}));
