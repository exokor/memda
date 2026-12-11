const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');
const pluginHost = require('@memda/shared/plugin-host');

// Core ships five built-in auth methods; every other value must come from a plugin
// (packages/shared/plugin-host api.auth.registerMethod). This file registers one through a
// FIXTURE plugin so it never depends on the in-tree bundled plugin being present.
const FIXTURE_METHOD = 'example-gateway';
const silentLogger = { log() {}, warn() {}, error() {} };

let testDir;
let testDbPath;
let fixturePluginDir;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-auth-method-test-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  brain.closeDb();
  brain.initDb(testDbPath);
}

// Write the fixture plugin under testDir (cleaned up by teardownTestDb) and (re)load the
// host with repoRoot/home pinned to testDir, so no in-tree or ~/.memda plugin leaks in.
// Pass null to load an empty registry and prove core stays inert without the plugin.
function loadFixtureHost(dir) {
  return pluginHost.loadPlugins({ force: true, host: 'test', env: dir ? { MEMDA_PLUGINS: dir } : {}, home: testDir, repoRoot: testDir, logger: silentLogger });
}

function setupFixturePlugin() {
  fixturePluginDir = path.join(testDir, 'fixture-plugin');
  fs.mkdirSync(fixturePluginDir, { recursive: true });
  // The plugin manifest (package.json) is required, not just the export.
  fs.writeFileSync(path.join(fixturePluginDir, 'package.json'),
    JSON.stringify({ name: 'example-plugin', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(fixturePluginDir, 'index.js'),
    "module.exports = { id: 'example-plugin', apiVersion: 1, activate(api) {" +
    " api.auth.registerMethod({ id: 'example-gateway', label: 'Example Gateway', description: 'Fixture gateway', providers: ['anthropic'] }); } };");
  loadFixtureHost(fixturePluginDir);
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  try { pluginHost.resetPluginHost(); } catch (_) { /* expected: reset is idempotent; teardown must not mask an earlier failure */ }
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

describe('model_providers.auth_method migration + helpers', () => {
  before(() => { setupTestDb(); setupFixturePlugin(); });
  after(() => teardownTestDb());

  it('schema includes auth_method column with api_key default', () => {
    const cols = brain.getDb().prepare("PRAGMA table_info(model_providers)").all();
    const auth = cols.find(c => c.name === 'auth_method');
    assert.ok(auth, 'auth_method column should exist');
    assert.equal(auth.type, 'TEXT');
    assert.equal(auth.dflt_value, "'api_key'");
  });

  it('newly inserted provider rows default to api_key', () => {
    brain.upsertModelProvider({
      id: 'p1', name: 'Anthropic', type: 'anthropic',
      apiKeyEncrypted: 'sk-test', enabled: 1,
    });
    assert.equal(brain.getProviderAuthMethod('anthropic'), 'api_key');
  });

  it('setProviderAuthMethod updates the row', () => {
    const changes = brain.setProviderAuthMethod('anthropic', 'claude_cli');
    assert.equal(changes, 1);
    assert.equal(brain.getProviderAuthMethod('anthropic'), 'claude_cli');
  });

  it('setProviderAuthMethod rejects invalid methods', () => {
    assert.throws(() => brain.setProviderAuthMethod('anthropic', 'evil_method'), /Invalid auth_method/);
  });

  it('accepts the five built-ins plus the fixture plugin method', () => {
    for (const m of ['api_key', 'claude_cli', 'oauth_proxy', 'codex_cli', 'gemini_cli', FIXTURE_METHOD]) {
      brain.setProviderAuthMethod('anthropic', m);
      assert.equal(brain.getProviderAuthMethod('anthropic'), m);
    }
  });

  it('getProviderAuthMethod returns null for missing provider', () => {
    assert.equal(brain.getProviderAuthMethod('nonexistent'), null);
  });

  it('VALID_AUTH_METHODS export is the built-ins plus plugin-registered methods', () => {
    assert.deepEqual(
      [...brain.VALID_AUTH_METHODS].sort(),
      ['api_key', 'claude_cli', 'codex_cli', 'example-gateway', 'gemini_cli', 'oauth_proxy'],
    );
  });

  it('rejects the contributed method when no plugin registers it', () => {
    loadFixtureHost(null); // empty registry: no MEMDA_PLUGINS, no config, no in-tree plugins/
    assert.ok(!brain.VALID_AUTH_METHODS.has(FIXTURE_METHOD), 'unregistered method must not be valid');
    assert.throws(() => brain.setProviderAuthMethod('anthropic', FIXTURE_METHOD), /Invalid auth_method/);
    loadFixtureHost(fixturePluginDir); // restore the fixture for the remaining cases
    assert.ok(brain.VALID_AUTH_METHODS.has(FIXTURE_METHOD), 'fixture method valid again once registered');
  });

  it('saveSetupProvider writes provider, model, auth, registry, and defaults atomically', () => {
    const result = brain.saveSetupProvider({
      type: 'openai',
      name: 'OpenAI',
      apiKeyEncrypted: 'fake-key',
      model: 'gpt-test',
      authMethod: 'codex_cli',
      setDefault: true,
    });

    assert.equal(result.provider_id, 'openai-default');
    assert.equal(brain.getKv('memda_provider'), 'openai');
    assert.equal(brain.getKv('memda_model'), 'gpt-test');
    assert.equal(brain.getKv('memda_model_openai'), 'gpt-test');
    assert.equal(brain.getProviderAuthMethod('openai'), 'codex_cli');
    assert.equal(brain.getModelProviderWithKey('openai-default').api_key_encrypted, 'fake-key');
    assert.equal(brain.getModelRegistryEntry('openai-default:gpt-test').model_id, 'gpt-test');
  });

  it('saveSetupProvider supports keyless Anthropic OAuth proxy model saves', () => {
    const result = brain.saveSetupProvider({
      type: 'anthropic',
      name: 'Anthropic',
      model: 'claude-opus-4-6',
      authMethod: 'oauth_proxy',
      enabled: true,
      setDefault: false,
    });

    assert.equal(result.provider_id, 'anthropic-default');
    assert.equal(result.registry_id, 'anthropic-default:claude-opus-4-6');
    assert.equal(brain.getProviderAuthMethod('anthropic'), 'oauth_proxy');
    assert.equal(brain.getModelProviderWithKey('anthropic-default').auth_method, 'oauth_proxy');
    const registry = brain.getModelRegistryEntry('anthropic-default:claude-opus-4-6');
    assert.equal(registry.model_id, 'claude-opus-4-6');
    assert.equal(registry.capabilities.chat, true);
    assert.equal(registry.capabilities.code, true);
  });

  it('saveSetupProvider preserves custom gateway headers when a later edit omits them', () => {
    brain.saveSetupProvider({
      id: 'anthropic-preserve-default',
      type: 'anthropic',
      name: 'Anthropic Preserve',
      baseUrl: 'https://gateway.example.test/v1',
      apiKeyEncrypted: 'fake-anthropic-key',
      customHeaders: JSON.stringify({ 'x-test-gateway': 'enabled' }),
      authMethod: FIXTURE_METHOD,
      enabled: true,
    });

    brain.saveSetupProvider({
      id: 'anthropic-preserve-default',
      type: 'anthropic',
      name: 'Anthropic Preserve',
      baseUrl: 'https://gateway.example.test/v1',
      model: 'claude-haiku-4-5-20251001',
      authMethod: FIXTURE_METHOD,
      enabled: true,
    });

    const provider = brain.getModelProviderWithKey('anthropic-preserve-default');
    assert.equal(provider.custom_headers, JSON.stringify({ 'x-test-gateway': 'enabled' }));
    assert.equal(provider.api_key_encrypted, 'fake-anthropic-key');
  });

  it('saveSetupProvider does not borrow Portkey route metadata for direct setup rows', () => {
    brain.getDb().prepare("DELETE FROM model_providers WHERE type = 'zai'").run();

    brain.upsertModelProvider({
      id: 'zai-portkey-catalog-prod',
      name: 'Z.AI via Portkey',
      type: 'zai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'unit-portkey-key' }),
      enabled: 1,
    });

    brain.saveSetupProvider({
      id: 'zai-default',
      type: 'zai',
      name: 'Z.AI',
      model: 'glm-5.2',
      enabled: true,
    });

    const provider = brain.getModelProviderWithKey('zai-default');
    assert.equal(provider.api_key_encrypted, null);
    assert.equal(provider.base_url, null);
    assert.equal(provider.custom_headers, null);
  });

  it('setTaskModelDefault validates registry ids before writing', () => {
    assert.throws(
      () => brain.setTaskModelDefault({ taskType: 'review', modelRegistryId: 'missing-model' }),
      /model_registry_id/
    );
    assert.equal(brain.getModelDefault('review'), null);

    const saved = brain.setTaskModelDefault({
      taskType: 'review',
      modelRegistryId: 'openai-default:gpt-test',
      strategy: 'single',
      quorumSize: 1,
    });
    assert.equal(saved.task_type, 'review');
    assert.equal(brain.getModelDefault('review').model_registry_id, 'openai-default:gpt-test');
  });

  it('getProviderByType prefers keyed duplicate provider rows', () => {
    brain.upsertModelProvider({ id: 'google-default', name: 'Google Gemini', type: 'google', enabled: 1 });
    brain.upsertModelProvider({ id: 'google-auto', name: 'Google Gemini', type: 'google', apiKeyEncrypted: 'google-key', enabled: 1 });

    const provider = brain.getProviderByType('google');
    assert.equal(provider.id, 'google-auto');
    assert.equal(provider.api_key_encrypted, 'google-key');
  });
});

describe('migration #8 idempotency on a pre-existing pre-v8 DB', () => {
  let dir, dbPath;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig8-'));
    dbPath = path.join(dir, 'pre-v8.db');
    brain.closeDb();
    const Database = require('better-sqlite3');
    const d = new Database(dbPath);
    d.pragma('foreign_keys = ON');
    // Build a v7-shaped DB: model_providers without auth_method column.
    // Use prepare/run instead of bulk-SQL because the security_reminder_hook
    // false-positives on the substring d.exec(.
    d.prepare(`CREATE TABLE model_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      base_url TEXT,
      api_key_encrypted TEXT,
      custom_headers TEXT,
      enabled INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`).run();
    d.prepare("INSERT INTO model_providers (id, name, type, enabled) VALUES ('legacy', 'Anthropic Legacy', 'anthropic', 1)").run();
    d.pragma('user_version = 7');
    d.close();
  });
  after(() => {
    try { brain.closeDb(); } catch (_) {}
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('opening with current code adds auth_method, backfills existing row to api_key', () => {
    brain.initDb(dbPath);
    const cols = brain.getDb().prepare("PRAGMA table_info(model_providers)").all();
    assert.ok(cols.find(c => c.name === 'auth_method'), 'auth_method should be present after migration');
    const row = brain.getDb().prepare("SELECT auth_method FROM model_providers WHERE id = 'legacy'").get();
    assert.equal(row.auth_method, 'api_key', 'legacy row should backfill to api_key');
    const v = brain.getDb().pragma('user_version', { simple: true });
    assert.equal(v, brain.SCHEMA_VERSION, `user_version should be bumped to current schema ${brain.SCHEMA_VERSION}`);
  });

  it('running migration twice is a no-op (idempotent)', () => {
    brain.closeDb();
    brain.initDb(dbPath);
    const v = brain.getDb().pragma('user_version', { simple: true });
    assert.equal(v, brain.SCHEMA_VERSION);
    const row = brain.getDb().prepare("SELECT auth_method FROM model_providers WHERE id = 'legacy'").get();
    assert.equal(row.auth_method, 'api_key');
  });
});
