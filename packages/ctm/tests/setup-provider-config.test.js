'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pluginHost = require('@memda/shared/plugin-host');
const setupApi = require('../lib/api/setup');
const setupWizardHandlers = require('../lib/api/setup-wizard-handlers');
const { DETECTED_CREDENTIAL_TOKEN } = require('../lib/setup-credential-detect');

const {
  SETUP_PROVIDER_TYPES,
  SETUP_PROVIDER_NAMES,
  SETUP_PROVIDER_ENV_KEYS,
  sanitizeSetupProviderType,
  sanitizeSetupModel,
  isSetupProviderType,
  setupProviderTypeList,
  SETUP_PROVIDER_NOTES,
  resolveSetupDefaultSelection,
  setupProviderAuthMethodHasRuntimeAccess,
  setupProviderHasRuntimeAccess,
  collapseSetupProviderInstances,
} = require('../lib/setup-provider-config');

function setupSelectOptionValues(selectId) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const match = html.match(new RegExp('<select id="' + selectId + '">([\\s\\S]*?)<\\/select>'));
  assert.ok(match, `missing ${selectId}`);
  return [...match[1].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
}

describe('setup provider config', () => {
  it('uses one setup provider allowlist that includes API providers', () => {
    assert.deepEqual(SETUP_PROVIDER_TYPES, ['anthropic', 'openai', 'google', 'ollama', 'deepseek', 'moonshot', 'zai', 'typesafe']);
    assert.equal(isSetupProviderType('typesafe'), true);
    assert.equal(sanitizeSetupProviderType('TypeSafe AI'), 'typesafe');
    assert.equal(SETUP_PROVIDER_NAMES.typesafe, 'TypeSafe AI');
    assert.equal(SETUP_PROVIDER_ENV_KEYS.typesafe, 'TYPESAFE_API_KEY');
    assert.equal(isSetupProviderType('deepseek'), true);
    assert.equal(isSetupProviderType('moonshot'), true);
    assert.equal(isSetupProviderType('zai'), true);
    assert.equal(SETUP_PROVIDER_NAMES.deepseek, 'DeepSeek');
    assert.equal(SETUP_PROVIDER_NAMES.moonshot, 'Moonshot / Kimi');
    assert.equal(SETUP_PROVIDER_NAMES.zai, 'Z.AI');
    assert.equal(SETUP_PROVIDER_ENV_KEYS.deepseek, 'DEEPSEEK_API_KEY');
    assert.equal(SETUP_PROVIDER_ENV_KEYS.moonshot, 'MOONSHOT_API_KEY');
    assert.equal(SETUP_PROVIDER_ENV_KEYS.zai, 'ZAI_API_KEY');
    assert.equal(setupProviderTypeList(), 'anthropic, openai, google, ollama, deepseek, moonshot, zai, typesafe');
  });

  it('normalizes provider input before validation', () => {
    assert.equal(sanitizeSetupProviderType('DeepSeek'), 'deepseek');
    assert.equal(sanitizeSetupProviderType('Moonshot / Kimi'), 'moonshot');
    assert.equal(sanitizeSetupProviderType('Z.AI'), 'zai');
    assert.equal(sanitizeSetupProviderType('zhipu-ai'), 'zai');
    assert.equal(sanitizeSetupProviderType('deepseek-default'), 'deepseekdefault');
    assert.equal(isSetupProviderType('DeepSeek'), true);
    assert.equal(isSetupProviderType('moonshot'), true);
    assert.equal(isSetupProviderType('kimi'), true);
    assert.equal(isSetupProviderType('zhipu'), true);
    assert.equal(isSetupProviderType('deepseek-default'), false);
  });

  it('sanitizes setup model ids for env/db persistence', () => {
    assert.equal(sanitizeSetupModel(' deepseek-v4-pro\n'), 'deepseek-v4-pro');
    assert.equal(sanitizeSetupModel('deepseek-v4-pro @ default'), 'deepseek-v4-pro@default');
  });

  it('resolves DeepSeek default-star selection from the clicked model first', () => {
    assert.deepEqual(
      resolveSetupDefaultSelection({
        type: 'deepseek',
        model: 'deepseek-v4-pro',
        storedModel: 'deepseek-v4-flash',
      }),
      {
        ok: true,
        type: 'deepseek',
        requestedModel: 'deepseek-v4-pro',
        targetModel: 'deepseek-v4-pro',
      },
    );
  });

  it('falls back to the stored per-provider model when star click has no model payload', () => {
    assert.deepEqual(
      resolveSetupDefaultSelection({
        type: 'deepseek',
        model: '',
        storedModel: 'deepseek-v4-flash',
      }),
      {
        ok: true,
        type: 'deepseek',
        requestedModel: '',
        targetModel: 'deepseek-v4-flash',
      },
    );
  });

  it('rejects unknown provider types before default persistence', () => {
    assert.deepEqual(
      resolveSetupDefaultSelection({ type: 'deepseek-default', model: 'x', storedModel: 'y' }),
      {
        ok: false,
        type: 'deepseekdefault',
        error: 'Invalid provider type. Must be one of: anthropic, openai, google, ollama, deepseek, moonshot, zai, typesafe',
      },
    );
  });

  it('TypeSafe AI has a setup card with the privacy sentence and is never a chat default', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(html, /id="pcard-typesafe"/);
    assert.match(html, /<h2[^>]*>TypeSafe AI<\/h2>/);
    assert.match(html, /id="setup-typesafe-key"/);
    const privacy = 'Used only by the session-usage task judge: truncated prompt text and one assistant line are sent to TypeSafe (or your Portkey gateway) to decide whether a prompt continues the previous task.';
    assert.equal(SETUP_PROVIDER_NOTES.typesafe, privacy);
    assert.ok(html.includes(privacy));
    assert.equal(setupProviderHasRuntimeAccess({ type: 'typesafe', env: { TYPESAFE_API_KEY: 'k' } }), true);
    const selection = resolveSetupDefaultSelection({ type: 'typesafe', model: 'jev-latest' });
    assert.equal(selection.ok, false);
  });

  it('treats keyless subscription/proxy auth methods as configured runtime access', () => {
    assert.equal(setupProviderAuthMethodHasRuntimeAccess('anthropic', 'oauth_proxy'), true);
    assert.equal(setupProviderAuthMethodHasRuntimeAccess('anthropic', 'claude_cli'), true);
    assert.equal(setupProviderAuthMethodHasRuntimeAccess('openai', 'codex_cli'), true);
    assert.equal(setupProviderAuthMethodHasRuntimeAccess('deepseek', 'oauth_proxy'), false);
  });

  it('detects runtime access from provider-specific env, DB key, local provider, or auth method', () => {
    assert.equal(setupProviderHasRuntimeAccess({ type: 'deepseek', env: { DEEPSEEK_API_KEY: 'sk-test' } }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'deepseek', hasStoredKey: true }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'moonshot', env: { MOONSHOT_API_KEY: 'sk-test' } }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'moonshot', hasStoredKey: true }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'zai', env: { ZAI_API_KEY: 'zai-test' } }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'zhipu', hasStoredKey: true }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'ollama' }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'anthropic', authMethod: 'oauth_proxy' }), true);
    assert.equal(setupProviderHasRuntimeAccess({ type: 'anthropic', env: {}, authMethod: 'api_key' }), false);
  });

  it('keeps setup provider dropdowns limited to supported model catalogs', () => {
    assert.deepEqual(setupSelectOptionValues('setup-openai-model'), [
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.3-codex',
    ]);
    assert.deepEqual(setupSelectOptionValues('setup-google-model'), [
      'gemini-2.5-flash',
      'gemini-2.5-pro',
    ]);
    assert.deepEqual(setupSelectOptionValues('setup-deepseek-model'), [
      'deepseek-v4-flash',
      'deepseek-v4-pro',
    ]);
    assert.deepEqual(setupSelectOptionValues('setup-moonshot-model'), [
      'kimi-k2.6',
      'kimi-k2.5',
      'kimi-k2-turbo-preview',
      'kimi-k2-thinking',
      'kimi-k2-thinking-turbo',
      'moonshot-v1-128k',
    ]);
    const openaiValues = setupSelectOptionValues('setup-openai-model').join(',');
    assert.equal(/gpt-3\.5|gpt-4o|gpt-4\.1|chatgpt|codex-mini/i.test(openaiValues), false);
  });

  it('routes ordinary setup-provider edit tests through the owner provider test path', () => {
    // shard S15: apiSetupTestProvider moved VERBATIM to lib/api/setup-wizard-handlers.js behind
    // the `_deps` seam, so read server.js plus that module with the seam prefix stripped.
    const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const setupWizardHandlers = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'setup-wizard-handlers.js'), 'utf8').replace(/\b_deps\./g, '');
    const wiring = `${server}\n${setupWizardHandlers}`;
    assert.match(wiring, /isSetupProviderType\(type\)/);
    assert.match(wiring, /await respondOwnerProviderTest\(type\)/);
  });
});

describe('setup provider health list', () => {
  it('collapses duplicate instances into one row per provider type', () => {
    const result = collapseSetupProviderInstances([
      { id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: true, has_key: true },
      { id: 'openai-auto', name: 'OpenAI', type: 'openai', enabled: true, has_key: true, updated_at: '2026-04-07 00:00:00' },
      { id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: true, has_key: false, updated_at: '2026-04-26 00:00:00' },
      { id: 'openai-env', name: 'openai (auto-detected)', type: 'openai', enabled: true, has_key: true, updated_at: '2026-04-09 00:00:00' },
    ], { defaultProvider: 'deepseek' });

    assert.equal(result.providers.length, 2);
    const openai = result.providers.find((provider) => provider.type === 'openai');
    assert.equal(openai.id, 'openai-auto');
    assert.equal(openai.name, 'OpenAI');
    assert.equal(openai.instance_count, 3);
    assert.deepEqual(openai.instance_ids, ['openai-auto', 'openai-default', 'openai-env']);
    assert.deepEqual(openai.duplicate_provider_ids, ['openai-default', 'openai-env']);
    assert.deepEqual(result.duplicateDiagnostics, [{
      type: 'openai',
      selected_provider_id: 'openai-auto',
      provider_ids: ['openai-auto', 'openai-default', 'openai-env'],
    }]);
  });

  it('prefers a usable keyed instance over an empty canonical placeholder', () => {
    const result = collapseSetupProviderInstances([
      { id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: true, has_key: false, updated_at: '2026-04-30 00:00:00' },
      { id: 'openai-auto', name: 'OpenAI', type: 'openai', enabled: true, has_key: true, updated_at: '2026-04-01 00:00:00' },
    ]);

    assert.equal(result.providers[0].id, 'openai-auto');
    assert.equal(result.providers[0].has_key, true);
  });

  it('prefers stored-key instances over env-only placeholder rows', () => {
    const result = collapseSetupProviderInstances([
      { id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: true, has_key: true, has_stored_key: false },
      { id: 'openai-auto', name: 'OpenAI', type: 'openai', enabled: true, has_key: true, has_stored_key: true },
    ]);

    assert.equal(result.providers[0].id, 'openai-auto');
  });

  it('preserves non-duplicate providers and reports invalid rows', () => {
    const result = collapseSetupProviderInstances([
      { id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: true },
      { id: 'bad', name: 'Bad', type: 'not-real', enabled: true },
    ]);

    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0].type, 'deepseek');
    assert.equal(result.invalidProviderCount, 1);
  });
});

// The setup wizard reads the plugin host's credential detectors and auth-method
// registry instead of hard-coding a gateway vendor. A fixture plugin stands in for the
// vendor-hosted gateway, so these tests prove the generic contract, not one vendor.
describe('setup wizard reads the plugin host registries', () => {
  const silent = { log() {}, warn() {}, error() {} };
  const FIXTURE_PLUGIN = `
module.exports = {
  id: 'fixture-gw',
  apiVersion: 1,
  activate(api) {
    api.auth.registerMethod({ id: 'fixture-gw', label: 'Fixture gateway', providers: ['anthropic'], keyless: true });
    api.credentials.registerDetector({
      id: 'fixture-gw',
      label: 'fixture-gw',
      provider: 'anthropic',
      authMethod: 'fixture-gw',
      gateway: 'portkey',
      detect: () => ({
        baseUrl: 'https://gw.fixture.internal/v1',
        headers: { 'x-portkey-api-key': 'pk-fixture-0001' },
        headersRaw: 'x-portkey-api-key: pk-fixture-0001',
        source: 'fixture gateway',
      }),
    });
  },
};
`;

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-plugin-fixture-'));
  after(() => {
    pluginHost.resetPluginHost();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function loadFixturePlugin(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-fixture-gw-'));
    // The manifest value in package.json is required (the module export alone is not enough).
    fs.writeFileSync(path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-gw', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
    fs.writeFileSync(path.join(dir, 'index.js'), FIXTURE_PLUGIN);
    pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });
    t.after(() => {
      pluginHost.resetPluginHost();
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  function loadNoPlugins(t) {
    pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_NO_PLUGINS: '1' }, home: tmpHome, repoRoot: tmpHome, logger: silent, force: true });
    t.after(() => pluginHost.resetPluginHost());
  }

  function makeReq() {
    const listeners = {};
    return {
      on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); return this; },
      send(body) {
        const payload = Buffer.from(JSON.stringify(body));
        for (const fn of listeners.data || []) fn(payload);
        for (const fn of listeners.end || []) fn();
      },
    };
  }

  function makeRes() {
    let resolveBody;
    const done = new Promise((resolve) => { resolveBody = resolve; });
    return { done, writeHead() {}, end(chunk) { resolveBody(JSON.parse(chunk)); } };
  }

  // apiSetupDetectKey: the anthropic branch must consult the plugin host before the
  // Keychain / shell-env steps and map the first detector hit to the gateway payload.
  // detect-key v2: the payload no longer carries the credential — the header VALUE is replaced by
  // the placeholder and only the header NAMES survive (lib/setup-credential-detect.js).
  setupApi.configure({
    sanitizeSetupProviderType,
    readUserShellEnv: () => '',
    hostIdentityAccessAllowed: () => false,
    probeModel: async () => ({ model: 'fixture-model' }),
    serverConfig: { HOME: tmpHome },
    CONFIG_DIR: tmpHome,
    path,
    fs,
  });

  it('reports a registered detector as the gateway source on GET /api/setup/detect-key', async (t) => {
    loadFixturePlugin(t);
    const res = makeRes();
    await setupApi.apiSetupDetectKey(makeReq(), res, new URL('http://localhost/api/setup/detect-key?provider=anthropic'));
    const body = await res.done;
    assert.equal(body.found, true);
    assert.equal(body.adoptable, true);
    assert.equal(body.source, 'fixture gateway (gw.fixture.internal)');
    assert.deepEqual(body.gateway, {
      base_url: 'https://gw.fixture.internal/v1',
      // The detector runner names the registering plugin on the payload; the wizard's
      // auth_method is the registered id and the detector id rides along for the Access card.
      auth_method: 'fixture-gw',
      detector_id: 'fixture-gw',
      header_names: ['x-portkey-api-key'],
      // The real header value never leaves the machine; the server re-reads it on adoption.
      auth_token: DETECTED_CREDENTIAL_TOKEN,
      custom_headers_b64: DETECTED_CREDENTIAL_TOKEN,
    });
    assert.equal(body.model, 'fixture-model');
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes('pk-fixture-0001'), false, 'the fixture header value must not appear in the body');
    assert.equal(serialized.includes(Buffer.from('x-portkey-api-key: pk-fixture-0001').toString('base64')), false);
  });

  it('with no plugins loaded: no detector source and a vendor-free hint', async (t) => {
    loadNoPlugins(t);
    const res = makeRes();
    await setupApi.apiSetupDetectKey(makeReq(), res, new URL('http://localhost/api/setup/detect-key?provider=anthropic'));
    const body = await res.done;
    assert.equal(body.found, false);
    // With no plugin loaded there is no detector to list, so the hint names only the two core
    // sources; the exact string is pinned so a vendor name can never creep back in.
    assert.equal(body.hint, 'No API key found. Checked: Claude Code keychain, shell environment. Enter your key manually or get one at console.anthropic.com');
  });

  function configureWizard({ onOwnerWrite, onOwnerTest, ...overrides }) {
    setupWizardHandlers.configure({
      sanitizeSetupProviderType,
      SETUP_PROVIDER_TYPES,
      SETUP_PROVIDER_NAMES,
      SETUP_PROVIDER_ENV_KEYS,
      setupProviderTypeList,
      resolveRepoRoot: () => path.join(__dirname, '..'),
      __dirname,
      fs,
      atomicWriteFileSync: () => {},
      resolveEnvFilePath: () => path.join(tmpHome, 'nonexistent.env'),
      serverConfig: { override() {} },
      memdaOwnerWrite: async (route, opts) => { onOwnerWrite(route, opts); return {}; },
      oauthProxySupervisor: { start() {}, isRunning: () => false, stop() {}, pushRoutesNow: async () => {} },
      setup: { clearSetupCache() {} },
      memdaSupervisor: { restartQuiet() {} },
      setupProviderAnswers: { providerSaveBody: () => ({ ok: true }), providerTestFailureBody: (e) => ({ ok: false, error: e.message }) },
      getProviderRuntimeStateFromMemda: async () => ({ authMethod: '' }),
      listMemdaModelsViaOwner: async (args) => { onOwnerTest(args); return [{ id: 'fixture-model', label: 'Fixture' }]; },
      firstModelLabel: (models) => models[0].label,
      ...overrides,
    });
  }

  it('accepts a plugin-registered auth_method and rejects an unregistered one on save', async (t) => {
    loadFixturePlugin(t);
    const written = [];
    configureWizard({ onOwnerWrite: (route, opts) => written.push(opts.body), onOwnerTest: () => {} });

    const res = makeRes();
    const req = makeReq();
    setupWizardHandlers.apiSetupSaveProvider(req, res, new URL('http://localhost/api/setup/provider'));
    req.send({ type: 'anthropic', auth_method: 'fixture-gw' });
    await res.done;
    assert.equal(written[0].auth_method, 'fixture-gw');

    const res2 = makeRes();
    const req2 = makeReq();
    setupWizardHandlers.apiSetupSaveProvider(req2, res2, new URL('http://localhost/api/setup/provider'));
    req2.send({ type: 'anthropic', auth_method: 'not-registered' });
    await res2.done;
    assert.equal(written[1].auth_method, null);
  });

  it('saving auth_method claude_cli strips the conflicting env through the seam and writes .env', async (t) => {
    loadNoPlugins(t);
    // Shaped like lib/server-config.js: each name is a non-configurable getter, so `delete` throws.
    const cleared = [];
    const serverConfig = { override(name, value) { if (value === undefined) cleared.push(name); } };
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS_B64']) {
      Object.defineProperty(serverConfig, name, { enumerable: true, get: () => 'example-value' });
    }
    let envText = null;
    configureWizard({
      onOwnerWrite: () => {},
      onOwnerTest: () => {},
      serverConfig,
      atomicWriteFileSync: (_p, text) => { envText = text; },
    });

    const res = makeRes();
    const req = makeReq();
    setupWizardHandlers.apiSetupSaveProvider(req, res, new URL('http://localhost/api/setup/provider'));
    req.send({ type: 'anthropic', auth_method: 'claude_cli' });
    const body = await res.done;
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.match(envText || '', /^MEMDA_AUTH_METHOD=claude_cli$/m);
    assert.deepEqual(cleared, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS_B64']);
  });

  it('passes a plugin-registered auth_method through the provider test and rejects it with no plugins', async (t) => {
    loadFixturePlugin(t);
    const seen = [];
    configureWizard({ onOwnerWrite: () => {}, onOwnerTest: (args) => seen.push(args.authMethod) });

    const res = makeRes();
    const req = makeReq();
    setupWizardHandlers.apiSetupTestProvider(req, res, new URL('http://localhost/api/setup/test-provider'));
    req.send({ type: 'anthropic', auth_method: 'fixture-gw' });
    await res.done;
    assert.equal(seen[0], 'fixture-gw');

    loadNoPlugins(t);
    const res2 = makeRes();
    const req2 = makeReq();
    setupWizardHandlers.apiSetupTestProvider(req2, res2, new URL('http://localhost/api/setup/test-provider'));
    req2.send({ type: 'anthropic', auth_method: 'fixture-gw' });
    await res2.done;
    // The unregistered id is dropped (no plugin registered it) before any probe runs.
    assert.equal(seen[1], null);
  });
});
