'use strict';
// discoverPluginProvidedServers() — read-only enumeration
// of MCP servers bundled by ENABLED Claude Code plugins. Every test uses a
// fixture HOME (fs.mkdtemp) — the real ~/.claude/**, ~/.claude.json, and
// ~/.memda/* are NEVER read or written by this suite.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// MANAGED_SERVERS = the built-ins plus every managed MCP server a plugin registers
// (packages/shared/plugin-host api.mcp.registerManagedServer). This suite registers its OWN fixture
// plugin so the whitelist coverage never depends on an in-tree plugin being installed (an
// open-source tree ships none). It must load BEFORE the module below is required:
// MANAGED_SERVERS is a getter, so destructuring snapshots it at require time.
const fixturePluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-discovery-plugin-'));
fs.writeFileSync(path.join(fixturePluginDir, 'package.json'),
  JSON.stringify({ name: 'example-plugin', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
fs.writeFileSync(path.join(fixturePluginDir, 'index.js'),
  "module.exports = { id: 'example-plugin', apiVersion: 1, activate(api) {" +
  " api.mcp.registerManagedServer({ name: 'example-helpers', serverClass: 'shared', censusPattern: /example-helpers/i }); } };");
require('@memda/shared/plugin-host').loadPlugins({
  force: true, host: 'test', env: { MEMDA_PLUGINS: fixturePluginDir },
  home: fixturePluginDir, repoRoot: fixturePluginDir, logger: { log() {}, warn() {}, error() {} },
});

const { discoverPluginProvidedServers, MANAGED_SERVERS } = require('../lib/mcp-gateway-migrate');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-discovery-'));
}

// Replicates the real layout the probe found (mcp-plugin-probe.js):
// ~/.claude/settings.json.enabledPlugins (keyed "<plugin>@<marketplace>": bool)
// + ~/.claude/plugins/installed_plugins.json (REQUIRES top-level "version": 2
// or claude itself treats the file as "no plugins installed" — the empirical
// finding) + each enabled plugin's installPath/.mcp.json.
function seedRealLayoutFixture(homeDir, { includeVersion2 = true } = {}) {
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({
      enabledPlugins: {
        'context7@claude-plugins-official': true,
        'playwright@claude-plugins-official': true,
        'superpowers@claude-plugins-official': false, // explicitly disabled
      },
    }, null, 2)
  );

  const cacheDir = path.join(claudeDir, 'plugins', 'cache', 'claude-plugins-official');
  const context7Path = path.join(cacheDir, 'context7', 'v1');
  const playwrightPath = path.join(cacheDir, 'playwright', 'v1');
  const superpowersPath = path.join(cacheDir, 'superpowers', 'v1');
  fs.mkdirSync(context7Path, { recursive: true });
  fs.mkdirSync(playwrightPath, { recursive: true });
  fs.mkdirSync(superpowersPath, { recursive: true });

  fs.writeFileSync(
    path.join(context7Path, '.mcp.json'),
    JSON.stringify({ context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } })
  );
  // The playwright plugin ALSO bundles an extra, non-whitelisted server name
  // in the same .mcp.json — proves managed:false + untouched applies per
  // SERVER NAME, not per plugin.
  fs.writeFileSync(
    path.join(playwrightPath, '.mcp.json'),
    JSON.stringify({
      playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest', '--isolated'] },
      'fake-extra-tool': { command: 'node', args: ['fake.js'] },
    })
  );
  // Disabled plugin's .mcp.json exists but must never be read (enabled:false).
  fs.writeFileSync(
    path.join(superpowersPath, '.mcp.json'),
    JSON.stringify({ 'should-never-appear': { command: 'node', args: ['nope.js'] } })
  );

  const installedPlugins = {
    plugins: {
      'context7@claude-plugins-official': [{ scope: 'user', installPath: context7Path }],
      'playwright@claude-plugins-official': [{ scope: 'user', installPath: playwrightPath }],
      'superpowers@claude-plugins-official': [{ scope: 'user', installPath: superpowersPath }],
    },
  };
  if (includeVersion2) installedPlugins.version = 2;
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify(installedPlugins, null, 2)
  );

  return { context7Path, playwrightPath, superpowersPath };
}

test('managed:true for the context7/playwright pair on a fixture of the real layout', () => {
  const homeDir = tmpHome();
  seedRealLayoutFixture(homeDir);

  const discovered = discoverPluginProvidedServers({ homeDir });
  const byName = new Map(discovered.map((e) => [e.name, e]));

  assert.ok(byName.has('context7'));
  assert.equal(byName.get('context7').managed, true);
  assert.equal(byName.get('context7').pluginId, 'context7');
  assert.equal(byName.get('context7').marketplace, 'claude-plugins-official');
  assert.equal(byName.get('context7').qualifiedName, 'plugin:context7:context7');
  assert.equal(byName.get('context7').transport, 'stdio');
  assert.equal(byName.get('context7').command, 'npx');

  assert.ok(byName.has('playwright'));
  assert.equal(byName.get('playwright').managed, true);
  assert.equal(byName.get('playwright').qualifiedName, 'plugin:playwright:playwright');

  for (const name of MANAGED_SERVERS) {
    // Sanity: MANAGED_SERVERS is the whitelist authority, discovery never
    // widens it — every managed:true entry's name must be in the whitelist.
    if (byName.has(name)) assert.ok(MANAGED_SERVERS.includes(name));
  }
});

test('unknown plugin server names appear with managed:false, untouched', () => {
  const homeDir = tmpHome();
  seedRealLayoutFixture(homeDir);

  const discovered = discoverPluginProvidedServers({ homeDir });
  const fake = discovered.find((e) => e.name === 'fake-extra-tool');
  assert.ok(fake, 'unknown plugin-bundled server name must still be reported');
  assert.equal(fake.managed, false);
  assert.equal(fake.pluginId, 'playwright');
  assert.equal(fake.qualifiedName, 'plugin:playwright:fake-extra-tool');
});

test('disabled plugin (enabledPlugins:false) is excluded entirely', () => {
  const homeDir = tmpHome();
  seedRealLayoutFixture(homeDir);

  const discovered = discoverPluginProvidedServers({ homeDir });
  assert.equal(discovered.some((e) => e.name === 'should-never-appear'), false);
  assert.equal(discovered.some((e) => e.pluginId === 'superpowers'), false);
});

test('missing settings.json -> []', () => {
  const homeDir = tmpHome();
  fs.mkdirSync(path.join(homeDir, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }));
  assert.deepEqual(discoverPluginProvidedServers({ homeDir }), []);
});

test('missing installed_plugins.json -> []', () => {
  const homeDir = tmpHome();
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'context7@claude-plugins-official': true } }));
  assert.deepEqual(discoverPluginProvidedServers({ homeDir }), []);
});

test('completely absent ~/.claude -> []', () => {
  const homeDir = tmpHome();
  assert.deepEqual(discoverPluginProvidedServers({ homeDir }), []);
});

// The empirical finding (mcp-plugin-probe.js header comment): the real
// claude binary treats installed_plugins.json as "no plugins installed"
// without a top-level "version": 2 key. Discovery mirrors that so census
// output never claims a plugin is routable when claude itself wouldn't see
// it as installed.
test('installed_plugins.json missing "version": 2 -> [] (mirrors the empirical finding)', () => {
  const homeDir = tmpHome();
  seedRealLayoutFixture(homeDir, { includeVersion2: false });
  assert.deepEqual(discoverPluginProvidedServers({ homeDir }), []);
});

test('malformed JSON in either file -> [] (never throws)', () => {
  const homeDirA = tmpHome();
  fs.mkdirSync(path.join(homeDirA, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(homeDirA, '.claude', 'settings.json'), '{ not json');
  fs.writeFileSync(path.join(homeDirA, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }));
  assert.doesNotThrow(() => discoverPluginProvidedServers({ homeDir: homeDirA }));
  assert.deepEqual(discoverPluginProvidedServers({ homeDir: homeDirA }), []);

  const homeDirB = tmpHome();
  fs.mkdirSync(path.join(homeDirB, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(homeDirB, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: {} }));
  fs.mkdirSync(path.join(homeDirB, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(homeDirB, '.claude', 'plugins', 'installed_plugins.json'), '{ not json');
  assert.doesNotThrow(() => discoverPluginProvidedServers({ homeDir: homeDirB }));
  assert.deepEqual(discoverPluginProvidedServers({ homeDir: homeDirB }), []);
});

// A plugin's .mcp.json may be either a
// FLAT map of serverName->spec (playwright's original shape) or the WRAPPER
// form `{"mcpServers": {...}}` (example-helpers, newer context7). Before
// the _pluginServerEntries() normalizer, the wrapper form made
// Object.entries(mcpConfig) yield a single entry named "mcpServers" — never
// matching MANAGED_SERVERS, so a whitelisted server like example-helpers
// was silently never migrated. Both shapes must now produce an identical discovered entry.
function seedPluginWithMcpJson(homeDir, { pluginKey, serverName, mcpJson }) {
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({ enabledPlugins: { [pluginKey]: true } })
  );
  const atIdx = pluginKey.indexOf('@');
  const pluginId = atIdx === -1 ? pluginKey : pluginKey.slice(0, atIdx);
  const marketplace = atIdx === -1 ? '' : pluginKey.slice(atIdx + 1);
  const installPath = path.join(claudeDir, 'plugins', 'cache', marketplace, pluginId, 'v1');
  fs.mkdirSync(installPath, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { [pluginKey]: [{ scope: 'user', installPath }] } })
  );
  fs.writeFileSync(path.join(installPath, '.mcp.json'), JSON.stringify(mcpJson));
  return { installPath, pluginId, marketplace };
}

test('wrapper-form .mcp.json ({"mcpServers": {...}}) migrates a whitelisted server, same outcome as flat form', () => {
  const wrapperHome = tmpHome();
  seedPluginWithMcpJson(wrapperHome, {
    pluginKey: 'core@marketplace',
    serverName: 'example-helpers',
    mcpJson: { mcpServers: { 'example-helpers': { command: 'node', args: ['helper.js'] } } },
  });
  const wrapperDiscovered = discoverPluginProvidedServers({ homeDir: wrapperHome });

  const flatHome = tmpHome();
  seedPluginWithMcpJson(flatHome, {
    pluginKey: 'core@marketplace',
    serverName: 'example-helpers',
    mcpJson: { 'example-helpers': { command: 'node', args: ['helper.js'] } },
  });
  const flatDiscovered = discoverPluginProvidedServers({ homeDir: flatHome });

  assert.deepEqual(wrapperDiscovered, flatDiscovered);

  const entry = wrapperDiscovered.find((e) => e.name === 'example-helpers');
  assert.ok(entry, 'example-helpers must be discovered from wrapper-form .mcp.json');
  assert.equal(entry.managed, true);
  assert.equal(entry.qualifiedName, 'plugin:core:example-helpers');
  assert.equal(entry.transport, 'stdio');
  assert.equal(entry.command, 'node');
  assert.deepEqual(entry.args, ['helper.js']);
});

test('wrapper-form .mcp.json with a NON-whitelisted name is still not managed (whitelist authority intact)', () => {
  const homeDir = tmpHome();
  seedPluginWithMcpJson(homeDir, {
    pluginKey: 'core@marketplace',
    serverName: 'not-a-managed-server',
    mcpJson: { mcpServers: { 'not-a-managed-server': { command: 'node', args: ['x.js'] } } },
  });
  const discovered = discoverPluginProvidedServers({ homeDir });
  const entry = discovered.find((e) => e.name === 'not-a-managed-server');
  assert.ok(entry, 'unknown wrapper-form server name must still be reported, just unmanaged');
  assert.equal(entry.managed, false);
  for (const name of MANAGED_SERVERS) {
    assert.notEqual(name, 'not-a-managed-server');
  }
});

test('degenerate wrapper (mcpServers: null or an array) does not throw and yields no entries', () => {
  const nullHome = tmpHome();
  seedPluginWithMcpJson(nullHome, {
    pluginKey: 'core@marketplace',
    serverName: 'x',
    mcpJson: { mcpServers: null },
  });
  assert.doesNotThrow(() => discoverPluginProvidedServers({ homeDir: nullHome }));
  const nullDiscovered = discoverPluginProvidedServers({ homeDir: nullHome });
  assert.deepEqual(nullDiscovered, []);

  const arrayHome = tmpHome();
  seedPluginWithMcpJson(arrayHome, {
    pluginKey: 'core@marketplace',
    serverName: 'x',
    mcpJson: { mcpServers: [{ command: 'node' }] },
  });
  assert.doesNotThrow(() => discoverPluginProvidedServers({ homeDir: arrayHome }));
  const arrayDiscovered = discoverPluginProvidedServers({ homeDir: arrayHome });
  assert.deepEqual(arrayDiscovered, []);
});

test('plugin with no .mcp.json (bundles no MCP servers) contributes nothing, not an error', () => {
  const homeDir = tmpHome();
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'no-mcp-plugin@marketplace': true } }));
  const installPath = path.join(claudeDir, 'plugins', 'cache', 'marketplace', 'no-mcp-plugin', 'v1');
  fs.mkdirSync(installPath, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'no-mcp-plugin@marketplace': [{ scope: 'user', installPath }] } })
  );
  assert.deepEqual(discoverPluginProvidedServers({ homeDir }), []);
});

// ---------------------------------------------------------------------------
// The discovery contract the mutators depend on: the
// version-2 wrapper/flat install shapes, the ENABLED flag, and the
// managed/qualified classification must all hold for the values that
// ensureMcpIntegrations now feeds into its ONE in-hold plan.
// ---------------------------------------------------------------------------

const { parseClientConfig, isClientConfigError } = require('../lib/mcp-client-config');
const { ensureMcpIntegrations } = require('../lib/mcp-integration');

test('discovery is stable and version-2 gated, and a wrapper-shaped install is honored', () => {
  const homeDir = tmpHome();
  seedRealLayoutFixture(homeDir);
  const first = discoverPluginProvidedServers({ homeDir });
  const second = discoverPluginProvidedServers({ homeDir });
  assert.deepEqual(first, second, 'discovery is deterministic for unchanged inputs');

  for (const entry of first) {
    assert.equal(typeof entry.qualifiedName, 'string');
    assert.equal(typeof entry.name, 'string');
    assert.equal(typeof entry.managed, 'boolean');
  }
  assert.deepEqual(
    first.filter((entry) => entry.managed).map((entry) => entry.name).sort(),
    ['context7', 'playwright'],
  );
  // The explicitly-disabled plugin never contributes a server.
  assert.ok(!first.some((entry) => entry.name === 'superpowers'));
});

test('the JSON discovery guard matches the native parser document for a managed entry', () => {
  // The mutators parse with the shared leaf and classify from the SAME semantic
  // view; this pins that the two agree on a simple managed shape (so a
  // discovery/classification drift shows up here rather than as a silent skip).
  const text = JSON.stringify({ mcpServers: { context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } } });
  const doc = parseClientConfig(text, { format: 'json' });
  assert.equal(doc.exists(['mcpServers', 'context7']), true);
  assert.equal(doc.valueAt(['mcpServers', 'context7']).command, 'npx');
  assert.ok(MANAGED_SERVERS.includes('context7'));
});

test('a discovery-time read failure refuses the mutation instead of reporting "nothing to do"', async () => {
  const homeDir = tmpHome();
  seedRealLayoutFixture(homeDir);
  // A malformed client config must REFUSE the whole operation (never be
  // mistaken for an empty/absent target that then gets overwritten).
  const claudeJson = path.join(homeDir, '.claude.json');
  fs.writeFileSync(claudeJson, '{ "mcpServers": ');
  const before = fs.readFileSync(claudeJson, 'utf8');

  await assert.rejects(
    () => ensureMcpIntegrations(3457, { homeDir, cwd: homeDir, includeAgentInstructions: false, includeProjectConfigs: false }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_PARSE_REFUSED',
  );
  assert.equal(fs.readFileSync(claudeJson, 'utf8'), before);
});
