'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
const { resolveModelSelection, ModelRouteGoneError } = require('../chat');
const { runRouteGroupProviderTurn } = require('../chat/phases/provider-loop');
const { setBrainServiceTestOverride } = require('../lib/brain-service');
const { upsertRouteGroup, generateRouteGroups, listRouteGroups } = require('../llm/route-groups');
const { rebuildIdentityMap } = require('../llm/model-identity');
// The oauth_proxy runtime config no longer carries a literal placeholder; with no
// client-secret file present it carries this module's exported inert sentinel.
const { OAUTH_PROXY_KEY_SENTINEL } = require('../llm/oauth-proxy-client-secret');
const brain = require('../brain');

async function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-routing-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    await fn();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Proves the refusal
// happens WITHOUT ever constructing a provider SDK client. The vendor factories
// lazy-require 'openai' inside client(), so hijacking the resolver observes any
// construction attempt. Returns whatever `fn` returns.
function withOpenAIConstructionSpy(fn) {
  const Module = require('node:module');
  const originalResolve = Module._resolveFilename;
  const originalLoad = Module._load;
  const fakePath = '__chat_routing_openai_spy__';
  const constructed = [];
  Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'openai') return fakePath;
    return originalResolve.call(this, request, parent, ...rest);
  };
  Module._load = function (request, parent, ...rest) {
    if (request === 'openai' || request === fakePath) {
      return class SpyOpenAI { constructor(opts) { constructed.push(opts); } };
    }
    return originalLoad.call(this, request, parent, ...rest);
  };
  delete require.cache[require.resolve('../llm/deepseek')];
  try {
    return fn(constructed);
  } finally {
    Module._resolveFilename = originalResolve;
    Module._load = originalLoad;
  }
}

// The coercion contract
// is asserted on a machine that HOLDS a google credential — the un-keyed case
// is left byte-for-byte unchanged. This deliberately removes the other half of the
// old expectation (an un-keyed `google` fall-through returning a vendor-direct
// route); that now refuses with model_no_servable_route, covered by the two
// tests below and by llm/*.js's provider_credential_missing factory tests.
test('resolveModelSelection does not route a Claude model through Gemini', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'google-default',
      name: 'Google Gemini',
      type: 'google',
      apiKeyEncrypted: 'unit-google-key',
      registerModel: false,
    });
    const route = await resolveModelSelection('claude-haiku-4-5-20251001', 'google');
    assert.equal(route.provider, 'google');
    assert.equal(route.model, 'gemini-2.5-flash');
    assert.equal(route.coercedFrom, 'claude-haiku-4-5-20251001');
    assert.equal(route.detectedProvider, 'anthropic');
  });
});

test('saveSetupProvider preserves stored base URL when omitted', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'google-default',
      name: 'Google Gemini',
      type: 'google',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKeyEncrypted: 'unit-google-key',
    });

    brain.saveSetupProvider({
      id: 'google-default',
      name: 'Google Gemini',
      type: 'google',
      model: 'gemini-2.5-pro',
    });

    const row = brain.getModelProviderWithKey('google-default');
    assert.equal(row.base_url, 'https://generativelanguage.googleapis.com');
  });
});

test('resolveModelSelection uses provider route policy for duplicate direct and Portkey model ids', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'openai-default',
      name: 'OpenAI direct',
      type: 'openai',
      apiKeyEncrypted: 'unit-openai-key',
      model: 'gpt-5.5',
    });
    brain.saveSetupProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-prod' }),
      model: 'gpt-5.5',
    });

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });
    const route = await resolveModelSelection('gpt-5.5', 'openai');
    assert.equal(route.ambiguous, undefined);
    assert.equal(route.registryId, 'openai-portkey-prod:gpt-5.5');
    assert.equal(route.routeLabel, 'OpenAI via Portkey · Portkey');

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'direct' });
    const directRoute = await resolveModelSelection('gpt-5.5', 'openai');
    assert.equal(directRoute.registryId, 'openai-default:gpt-5.5');
    assert.equal(directRoute.routeLabel, 'OpenAI direct · Direct');
  });
});

// An ambiguous bare model resolved across several provider rows only ever ranks LISTED identities.
// Pre-seed, getFallbackRoutes() returns the computed preview (every keyed
// candidate) so resolution still succeeds; once the list is strict-primary
// and excludes every ambiguous row's type, resolution goes
// unresolved/ambiguous rather than silently ranking an unlisted row.
test('pre-seed resolves an ambiguous bare model; post-seed with the type unlisted (strict mode) it is unresolved/ambiguous', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-anthropic-key', model: 'claude-haiku-4-5' });
    brain.saveSetupProvider({ id: 'deepseek-a', name: 'DeepSeek A', type: 'deepseek', apiKeyEncrypted: 'unit-deepseek-key-a', model: 'deepseek-chat' });
    brain.saveSetupProvider({ id: 'deepseek-b', name: 'DeepSeek B', type: 'deepseek', apiKeyEncrypted: 'unit-deepseek-key-b', model: 'deepseek-chat' });

    // Pre-seed: the unseeded preview lists a deepseek candidate, so the
    // ranker has a listed row to choose from — resolution succeeds.
    const preRoute = await resolveModelSelection('deepseek-chat', 'deepseek');
    assert.equal(preRoute.ambiguous, undefined, 'pre-seed: a listed deepseek row resolves the ambiguity');
    assert.ok(preRoute.registryId, 'pre-seed: resolves to a concrete registry row');

    // Seed the list with the anthropic default as primary, then force strict
    // mode — slices the stored list to [primary] only, so no deepseek
    // row is listed any more. The default is set BEFORE the seed: with no
    // default the seed orders cards by updated_at (whole seconds), so saves
    // that straddle a second boundary made deepseek the primary.
    const { seedFallbackRoutes, setRoutingPolicySettings } = require('../llm/routing-policy');
    brain.setKv('memda_provider', 'anthropic');
    seedFallbackRoutes({ brain, env: {}, isCliAvailable: () => false });
    setRoutingPolicySettings(brain, { mode: 'strict' });

    const postRoute = await resolveModelSelection('deepseek-chat', 'deepseek');
    assert.equal(postRoute.ambiguous, true, 'post-seed: no deepseek row is listed (strict mode) — unresolved, never a silently-ranked unlisted row');
    assert.equal(postRoute.registryId, null);
  });
});

test('resolveModelSelection applies route policy to namespaced Portkey model aliases', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'openai-default',
      name: 'OpenAI direct',
      type: 'openai',
      apiKeyEncrypted: 'unit-openai-key',
      model: 'gpt-5.5',
    });
    brain.saveSetupProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-prod' }),
      model: '@openai/gpt-5.5',
    });

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });
    const route = await resolveModelSelection('gpt-5.5', 'openai');
    assert.equal(route.ambiguous, undefined);
    assert.equal(route.registryId, 'openai-portkey-prod:@openai/gpt-5.5');
    assert.equal(route.model, '@openai/gpt-5.5');
    assert.equal(route.routeLabel, 'OpenAI via Portkey · Portkey');

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'direct' });
    const directRoute = await resolveModelSelection('gpt-5.5', 'openai');
    assert.equal(directRoute.registryId, 'openai-default:gpt-5.5');
    assert.equal(directRoute.model, 'gpt-5.5');
    assert.equal(directRoute.routeLabel, 'OpenAI direct · Direct');
  });
});

test('resolveModelSelection does not execute pricing-catalog-only Portkey rows', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'openai-default',
      name: 'OpenAI Codex',
      type: 'openai',
      authMethod: 'codex_cli',
      model: 'gpt-5.6-sol',
    });
    brain.saveSetupProvider({
      id: 'openai-portkey-catalog-prod',
      name: 'OpenAI via Portkey catalog',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-virtual-key': 'anthropic-only-key' }),
      registerModel: false,
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-catalog-prod:@openai/gpt-5.6-sol',
      providerId: 'openai-portkey-catalog-prod',
      modelId: '@openai/gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      capabilities: ['chat', 'tools', 'code'],
      enabled: true,
      source: 'portkey_catalog',
      gatewayType: 'portkey',
      verificationStatus: 'catalog',
    });

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });
    const route = await resolveModelSelection('gpt-5.6-sol', 'openai');

    assert.equal(route.registryId, 'openai-default:gpt-5.6-sol');
    assert.equal(route.provider, 'codex-cli');
    assert.equal(route.model, 'gpt-5.6-sol');
  });
});

test('resolveModelSelection fails closed when the registry lookup times out instead of mixing a bare model with a catalog Portkey route', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'openai-default',
      name: 'OpenAI Codex',
      type: 'openai',
      authMethod: 'codex_cli',
      model: 'gpt-5.6-sol',
    });
    brain.saveSetupProvider({
      id: 'openai-portkey-catalog-prod',
      name: 'OpenAI via Portkey catalog',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-virtual-key': 'anthropic-only-key' }),
      registerModel: false,
    });
    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });

    const queryTimeout = Object.assign(new Error('Brain query timed out: modelRegistryResolution'), {
      code: 'MEMDA_QUERY_TIMEOUT',
      retryAfterMs: 500,
    });
    setBrainServiceTestOverride({
      getDb() { throw queryTimeout; },
    });

    try {
      await assert.rejects(
        resolveModelSelection('gpt-5.6-sol', 'openai'),
        (error) => error === queryTimeout,
      );
    } finally {
      setBrainServiceTestOverride(null);
    }
  });
});

test('resolveModelSelection keeps explicit provider auth when registry has no model row', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'deepseek-default',
      name: 'DeepSeek',
      type: 'deepseek',
      apiKeyEncrypted: 'unit-deepseek-key',
      registerModel: false,
    });

    const route = await resolveModelSelection('deepseek-v4-pro', 'deepseek');
    assert.equal(route.provider, 'deepseek');
    assert.equal(route.model, 'deepseek-v4-pro');
    assert.equal(route.registryId, null);
    assert.equal(route.providerConfig.apiKey, 'unit-deepseek-key');
  });
});

// The
// production turn names {provider:'deepseek', model:'deepseek-v4.1-flash'} on a
// machine whose only providers are Portkey gateway rows. There is
// no deepseek row — getProviderRuntimeConfig('deepseek') is empty — but the
// IDENTITY 'deepseek/deepseek-v4.1-flash' IS served by the gateway, so
// resolveModelSelection must return that registry route instead of a
// credential-less vendor-direct one.
test('an unkeyed vendor route resolves to the gateway route that serves the identity', async () => {
  const savedKey = process.env.DEEPSEEK_API_KEY;
  const savedBase = process.env.DEEPSEEK_BASE_URL;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_BASE_URL;
  try {
    await withBrainDb(async () => {
      const GATEWAY_REGISTRY = 'portkey-int-acme-openrouter:deepseek/deepseek-v4.1-flash';
      brain.upsertModelProvider({
        id: 'portkey-int-acme-openrouter',
        name: 'DeepSeek via Portkey (openrouter)',
        type: 'openrouter',
        baseUrl: 'https://api.portkey.ai/v1',
        apiKeyEncrypted: 'unit-portkey-key',
        enabled: 1,
      });
      brain.upsertModelRegistryEntry({
        id: GATEWAY_REGISTRY,
        providerId: 'portkey-int-acme-openrouter',
        modelId: 'deepseek/deepseek-v4.1-flash',
        displayName: 'DeepSeek v4.1 Flash',
        capabilities: ['chat', 'tools'],
        enabled: true,
        source: 'portkey',
        gatewayType: 'portkey',
      });
      // The product's own writer builds model_identity + model_identity_map, so
      // the identity the turn rebuilds ('deepseek/deepseek-v4.1-flash') is the
      // one the ranker sees.
      rebuildIdentityMap(brain);

      // Precondition: this machine holds no deepseek credential at all.
      const { getProviderRuntimeConfig } = require('../llm/client');
      assert.equal(getProviderRuntimeConfig('deepseek').apiKey, undefined);

      const route = await resolveModelSelection('deepseek-v4.1-flash', 'deepseek');
      assert.equal(route.registryId, GATEWAY_REGISTRY);
      assert.equal(route.providerId, 'portkey-int-acme-openrouter');
      assert.equal(route.model, 'deepseek/deepseek-v4.1-flash');
      assert.equal(route.providerConfig.apiKey, 'unit-portkey-key');
      assert.equal(route.providerConfig.baseUrl, 'https://api.portkey.ai/v1');
      assert.equal(route.input, 'deepseek-v4.1-flash');
      assert.equal(route.resolvedFromIdentity, 'deepseek/deepseek-v4.1-flash');
    });
  } finally {
    if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = savedKey;
    if (savedBase === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = savedBase;
  }
});

// When nothing on this machine serves the identity, the turn
// refuses with model_no_servable_route — never a credential-less vendor-direct
// route, and never a provider client / network call.
test('nothing serves the identity → model_no_servable_route, no provider client built', async () => {
  const savedKey = process.env.DEEPSEEK_API_KEY;
  const savedBase = process.env.DEEPSEEK_BASE_URL;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_BASE_URL;
  try {
    await withOpenAIConstructionSpy(async (constructed) => {
      await withBrainDb(async () => {
        // A gateway exists, but it serves a DIFFERENT identity — nothing serves
        // deepseek/deepseek-v4.1-flash on this machine.
        brain.upsertModelProvider({
          id: 'portkey-int-acme-anthropic',
          name: 'Anthropic via Portkey',
          type: 'anthropic',
          baseUrl: 'https://api.portkey.ai/v1',
          apiKeyEncrypted: 'unit-portkey-key',
          enabled: 1,
        });
        brain.upsertModelRegistryEntry({
          id: 'portkey-int-acme-anthropic:claude-x',
          providerId: 'portkey-int-acme-anthropic',
          modelId: 'claude-x',
          displayName: 'claude-x',
          capabilities: ['chat'],
          enabled: true,
          source: 'portkey',
          gatewayType: 'portkey',
        });
        rebuildIdentityMap(brain);

        await assert.rejects(
          resolveModelSelection('deepseek-v4.1-flash', 'deepseek'),
          (err) => {
            assert.equal(err.name, 'ModelRouteError');
            assert.equal(err.code, 'model_no_servable_route');
            assert.equal(err.identityId, 'deepseek/deepseek-v4.1-flash');
            assert.equal(err.provider, 'deepseek');
            assert.match(err.message, /No route on this machine serves deepseek\/deepseek-v4\.1-flash/);
            assert.match(err.message, /has no API key here and no gateway lists it/);
            assert.match(err.message, /Pick another model, or add a key in Setup\./);
            return true;
          },
        );
      });
      assert.deepEqual(constructed, [], 'no provider SDK client may be constructed for a refused identity');
    });
  } finally {
    if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = savedKey;
    if (savedBase === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = savedBase;
  }
});

test('resolveModelSelection uses env auth for detected provider when registry is empty', async () => {
  const oldKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'unit-deepseek-env-key';
  try {
    await withBrainDb(async () => {
      const route = await resolveModelSelection('deepseek-v4-pro', null);
      assert.equal(route.provider, 'deepseek');
      assert.equal(route.model, 'deepseek-v4-pro');
      assert.equal(route.providerConfig.apiKey, 'unit-deepseek-env-key');
    });
  } finally {
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = oldKey;
  }
});

test('resolveModelSelection treats Anthropic @default suffix as a session alias before route policy', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'anthropic-default',
      name: 'Anthropic',
      type: 'anthropic',
      apiKeyEncrypted: 'unit-direct-key',
      model: 'claude-opus-4-7',
    });
    brain.getDb().prepare(`
      UPDATE model_providers
      SET auth_method = 'oauth_proxy'
      WHERE id = 'anthropic-default'
    `).run();
    brain.upsertModelRegistryEntry({
      id: 'anthropic-default:claude-opus-4-7@default',
      providerId: 'anthropic-default',
      modelId: 'claude-opus-4-7@default',
      displayName: 'Claude Opus 4 7@Default',
      capabilities: ['chat', 'tools', 'code'],
      enabled: true,
    });
    brain.saveSetupProvider({
      id: 'anthropic-portkey-prod',
      name: 'Anthropic via Portkey',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
      model: 'claude-opus-4-7',
    });

    brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });
    const route = await resolveModelSelection('claude-opus-4-7@default', 'anthropic');

    assert.equal(route.ambiguous, undefined);
    assert.equal(route.input, 'claude-opus-4-7@default');
    assert.equal(route.model, 'claude-opus-4-7');
    assert.equal(route.provider, 'anthropic');
    assert.equal(route.registryId, 'anthropic-portkey-prod:claude-opus-4-7');
    assert.equal(route.providerConfig.baseUrl, 'https://api.portkey.ai');
    assert.deepEqual(route.providerConfig.customHeaders, { 'x-portkey-api-key': 'pk-test' });
    assert.equal(route.routeLabel, 'Anthropic via Portkey · Portkey');
  });
});

test('resolveModelSelection uses OAuth proxy runtime config for oauth_proxy providers', async () => {
  const oldBaseUrl = process.env.ANTHROPIC_BASE_URL;
  const oldProxyPort = process.env.OAUTH_PROXY_PORT;
  process.env.ANTHROPIC_BASE_URL = 'https://env-should-not-be-used.example/v1';
  process.env.OAUTH_PROXY_PORT = '4567';
  try {
    await withBrainDb(async () => {
      brain.saveSetupProvider({
        id: 'anthropic-default',
        name: 'Anthropic',
        type: 'anthropic',
        apiKeyEncrypted: 'unit-direct-key',
        model: 'claude-opus-4-7',
      });
      brain.getDb().prepare(`
        UPDATE model_providers
        SET auth_method = 'oauth_proxy'
        WHERE id = 'anthropic-default'
      `).run();

      const route = await resolveModelSelection('claude-opus-4-7', 'anthropic');
      assert.equal(route.registryId, 'anthropic-default:claude-opus-4-7');
      assert.equal(route.provider, 'anthropic');
      // No client-secret file exists in this isolated run, so the config carries the sentinel the
      // module exports (the request path stamps the real per-spawn secret on the wire).
      assert.equal(route.providerConfig.apiKey, OAUTH_PROXY_KEY_SENTINEL);
      assert.equal(route.providerConfig.baseUrl, 'http://127.0.0.1:4567');
    });
  } finally {
    if (oldBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = oldBaseUrl;
    if (oldProxyPort === undefined) delete process.env.OAUTH_PROXY_PORT;
    else process.env.OAUTH_PROXY_PORT = oldProxyPort;
  }
});

test('resolveModelSelection: healthy Portkey route beats a NULL-source orphan candidate under portkey policy', async () => {
  await withBrainDb(async () => {
    // Healthy, live Portkey route.
    brain.saveSetupProvider({
      id: 'anthropic-portkey-contoso',
      name: 'Anthropic via Portkey (Contoso)',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-healthy' }),
      model: 'claude-opus-5',
    });

    // Orphan: same connection shape, but its registry row's `source` got wiped
    // to NULL by an import bug — not caught by the portkey_catalog+catalog
    // exclusion filter, so it still reaches the ranking comparator.
    brain.saveSetupProvider({
      id: 'anthropic-portkey-catalog-x',
      name: 'Anthropic via Portkey (orphan)',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-orphan' }),
      registerModel: false,
    });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-portkey-catalog-x:claude-opus-5@default',
      providerId: 'anthropic-portkey-catalog-x',
      modelId: 'claude-opus-5@default',
      displayName: 'Claude Opus 5 (orphan alias)',
      capabilities: ['chat', 'tools', 'code'],
      enabled: true,
    });
    brain.getDb().prepare(`
      UPDATE model_registry SET source = NULL WHERE id = 'anthropic-portkey-catalog-x:claude-opus-5@default'
    `).run();

    // Registry-id `localeCompare` would put the orphan ('...catalog-x') ahead
    // of the healthy row ('...contoso') — this is the exact defect the tiebreak
    // fix removes. Make the healthy provider the OLDER one via created_at
    // (created_at ASC wins) so a correct created_at tiebreak, not an id
    // fallback, decides it.
    brain.getDb().prepare(`UPDATE model_providers SET created_at = '2020-01-01T00:00:00Z' WHERE id = 'anthropic-portkey-contoso'`).run();
    brain.getDb().prepare(`UPDATE model_providers SET created_at = '2030-01-01T00:00:00Z' WHERE id = 'anthropic-portkey-catalog-x'`).run();

    brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });
    const route = await resolveModelSelection('claude-opus-5', 'anthropic');

    assert.equal(route.ambiguous, undefined);
    assert.equal(route.registryId, 'anthropic-portkey-contoso:claude-opus-5');
  });
});

test('sortModelProvidersByRoutePolicy tiebreak uses provider created_at then id, never registry-id ordering', async () => {
  await withBrainDb(async () => {
    // Registry-id alphabetical order would rank 'aaa-provider' before
    // 'zzz-provider'. Prove the comparator follows created_at (older wins)
    // instead, flipping the winner when created_at flips — and, with
    // created_at tied, falls back to id ASC.
    brain.saveSetupProvider({
      id: 'zzz-provider',
      name: 'ZZZ Provider',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-zzz' }),
      model: 'claude-opus-5',
    });
    brain.saveSetupProvider({
      id: 'aaa-provider',
      name: 'AAA Provider',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-aaa' }),
      model: 'claude-opus-5',
    });
    brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });

    brain.getDb().prepare(`UPDATE model_providers SET created_at = '2020-01-01T00:00:00Z' WHERE id = 'zzz-provider'`).run();
    brain.getDb().prepare(`UPDATE model_providers SET created_at = '2030-01-01T00:00:00Z' WHERE id = 'aaa-provider'`).run();
    const olderZzz = await resolveModelSelection('claude-opus-5', 'anthropic');
    assert.equal(olderZzz.registryId, 'zzz-provider:claude-opus-5');

    brain.getDb().prepare(`UPDATE model_providers SET created_at = '2030-01-01T00:00:00Z' WHERE id = 'zzz-provider'`).run();
    brain.getDb().prepare(`UPDATE model_providers SET created_at = '2020-01-01T00:00:00Z' WHERE id = 'aaa-provider'`).run();
    const olderAaa = await resolveModelSelection('claude-opus-5', 'anthropic');
    assert.equal(olderAaa.registryId, 'aaa-provider:claude-opus-5');

    // Equal created_at falls back to id ASC — 'aaa-provider' < 'zzz-provider'.
    brain.getDb().prepare(`UPDATE model_providers SET created_at = '2025-01-01T00:00:00Z' WHERE id IN ('zzz-provider', 'aaa-provider')`).run();
    const tied = await resolveModelSelection('claude-opus-5', 'anthropic');
    assert.equal(tied.registryId, 'aaa-provider:claude-opus-5');
  });
});

test('picker ranking (routeRank + catalogRouteRank) and execution ranking (sortModelProvidersByRoutePolicy) agree on catalog-vs-live ordering', () => {
  const { routeRank, catalogRouteRank } = require('../llm/model-catalog');

  // A static catalog-metadata row that is newer than the live row — recency
  // alone would put it first; the catalog demotion must still sink it.
  const catalogRow = {
    id: 'catalog-row',
    name: 'Catalog Row',
    route_policy: 'auto',
    connection_kind: 'direct',
    has_key: true,
    api_key_encrypted: 'unit-key',
    is_default_instance: true,
    is_catalog: true,
    source: 'portkey_catalog',
    verification_status: 'catalog',
    updated_at: '2030-01-01T00:00:00Z',
  };
  const liveRow = {
    id: 'live-row',
    name: 'Live Row',
    route_policy: 'auto',
    connection_kind: 'direct',
    has_key: true,
    api_key_encrypted: 'unit-key',
    is_default_instance: true,
    is_catalog: false,
    source: 'portkey',
    verification_status: 'verified',
    updated_at: '2020-01-01T00:00:00Z',
  };

  const pickerOrder = [catalogRow, liveRow]
    .map((row) => ({ id: row.id, rank: routeRank(row) + catalogRouteRank(row) }))
    .sort((a, b) => a.rank - b.rank)
    .map((row) => row.id);
  const execOrder = brain
    .sortModelProvidersByRoutePolicy([catalogRow, liveRow], 'auto')
    .map((row) => row.id);

  assert.deepEqual(pickerOrder, ['live-row', 'catalog-row']);
  assert.deepEqual(execOrder, ['live-row', 'catalog-row']);
});

test('resolveModelSelection uses exact registry id for Portkey routes', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-prod' }),
      model: 'gpt-5.5',
    });

    const route = await resolveModelSelection('openai-portkey-prod:gpt-5.5', 'google');
    assert.equal(route.ambiguous, undefined);
    assert.equal(route.registryId, 'openai-portkey-prod:gpt-5.5');
    assert.equal(route.provider, 'openai');
    assert.equal(route.model, 'gpt-5.5');
    assert.equal(route.providerConfig.apiKey, 'unit-portkey-key');
    assert.equal(route.providerConfig.baseUrl, 'https://api.portkey.ai/v1');
    // Final review: the RUNTIME is the single writer of x-portkey-api-key —
    // a Portkey row stores bare headers and keeps the gateway credential in
    // api_key_encrypted, so the resolved route carries both.
    assert.deepEqual(route.providerConfig.customHeaders, {
      'x-portkey-config': 'cfg-prod',
      'x-portkey-api-key': 'unit-portkey-key',
    });
    assert.equal(route.routeLabel, 'OpenAI via Portkey · Portkey');
  });
});

// A Portkey row that owns zero live models is not
// "executable" — the credential ranker must never hand a request to a row
// that cannot serve it, even when the route policy is 'portkey'.
test('getPreferredModelProviderForType skips a zero-model Portkey row for the codex_cli row that has models', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'openai-portkey-empty',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }),
      enabled: 1,
    });
    brain.saveSetupProvider({
      id: 'openai-codex-cli',
      name: 'OpenAI via Codex CLI',
      type: 'openai',
      authMethod: 'codex_cli',
      model: 'gpt-5.5',
    });
    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });

    const executable = brain.getPreferredModelProviderForType('openai');
    assert.equal(executable.id, 'openai-codex-cli');

    const anyRow = brain.getPreferredModelProviderForType('openai', { executableOnly: false });
    assert.equal(anyRow.id, 'openai-portkey-empty');
  });
});

// executableOnly must NEVER fall back to the
// unfiltered set — a type whose ONLY row is a zero-model Portkey row has no
// eligible candidate and must resolve to null (client.js's config fallback
// must not hand a request that row's credential just because it exists).
test('getPreferredModelProviderForType returns null when the only row of a type is a zero-model Portkey row', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'deepseek-portkey-empty',
      name: 'DeepSeek via Portkey',
      type: 'deepseek',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@deepseek-marketplace' }),
      enabled: 1,
    });

    assert.equal(brain.getPreferredModelProviderForType('deepseek'), null);
    // {executableOnly:false} is unchanged: still returns the only row.
    const anyRow = brain.getPreferredModelProviderForType('deepseek', { executableOnly: false });
    assert.equal(anyRow.id, 'deepseek-portkey-empty');
  });
});

// An open circuit keyed on one row's id must not hide a
// healthy sibling row of the same type from the fallback candidate list.
// _listChatFallbackRows draws candidates from getFallbackRoutes() (the stored
// fallback list), in stored order, via readApi('chatFallbackRegistry'). Identity
// is the provider CARD, so both same-type rows are listed
// identities; the circuit on one row's id excludes only that row and its healthy
// sibling is still offered. (The earlier version of this test pinned the
// per-type dedupe: only one openai row was listed and neither was offered.)
test('_listChatFallbackRows: row-identity circuit check isolates the open row; the listed same-type sibling is still offered', async () => {
  await withBrainDb(async () => {
    const { _listChatFallbackRows } = require('../chat');
    brain.upsertModelProvider({
      id: 'openai-a', name: 'OpenAI A', type: 'openai', apiKeyEncrypted: 'key-a', enabled: 1,
    });
    brain.upsertModelProvider({
      id: 'openai-b', name: 'OpenAI B', type: 'openai', apiKeyEncrypted: 'key-b', enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-a:gpt-5.4-mini', providerId: 'openai-a', modelId: 'gpt-5.4-mini',
      displayName: 'GPT-5.4 Mini', enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-b:gpt-5.4-mini', providerId: 'openai-b', modelId: 'gpt-5.4-mini',
      displayName: 'GPT-5.4 Mini', enabled: 1,
    });

    const { getFallbackPolicy } = require('../llm/routing-policy');
    const preview = getFallbackPolicy({ brain, env: {}, isCliAvailable: () => false });
    const listedOpenai = preview.routes.filter((r) => r.provider_type === 'openai').map((r) => r.provider_id);
    assert.deepEqual(listedOpenai.slice().sort(), ['openai-a', 'openai-b'], 'both same-type cards are listed identities');
    const openId = listedOpenai[0];
    const healthyId = listedOpenai[1];

    brain.setKv('provider_model_circuit_breakers', JSON.stringify({
      [`${openId}:gpt-5.4-mini`]: {
        provider: openId, model: 'gpt-5.4-mini', state: 'open',
        reason: 'immediate_failure', events: [], failures: 5, total: 5, error_rate: 1,
        threshold: 0.5, min_calls: 4, min_failures: 2, window_ms: 7200000,
        opened_at: new Date().toISOString(), trigger: 'immediate_failure',
        recovery_successes_required: 2, recovery_successes: 0,
      },
    }));

    const rows = await _listChatFallbackRows({
      attemptedRoutes: new Set(), providerAvailability: {}, taskType: 'chat',
    });
    const ids = rows.map((r) => r.row.id);
    assert.ok(!ids.includes(openId), "the open row's own circuit still excludes it");
    assert.ok(ids.includes(healthyId), 'the healthy same-type sibling is still offered');
  });
});

// Policy 'portkey' on both anthropic and openai must never let
// an anthropic Portkey integration row leak into an openai resolution — the
// codex_cli row for openai is the only eligible route for an openai request,
// regardless of what's verified for a different vendor type.
test('resolveModelSelection resolves the codex_cli row for openai when only an anthropic Portkey integration row exists', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'anthropic-portkey-prod',
      name: 'Anthropic via Portkey',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@anthropic-prod' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-portkey-prod:@anthropic-prod/claude-x',
      providerId: 'anthropic-portkey-prod',
      modelId: '@anthropic-prod/claude-x',
      displayName: 'claude-x',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
    });
    brain.saveSetupProvider({
      id: 'openai-codex-cli',
      name: 'OpenAI via Codex CLI',
      type: 'openai',
      authMethod: 'codex_cli',
      model: 'gpt-5.6-sol',
    });
    brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });
    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });

    const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
    assert.equal(route.registryId, 'openai-codex-cli:gpt-5.6-sol');
    assert.equal(route.provider, 'codex-cli');
    assert.equal(route.model, 'gpt-5.6-sol');

    // The resolved runtime config for openai must never carry a
    // Portkey virtual-key header — the codex_cli row has no Portkey headers
    // at all, and getProviderRuntimeConfig must not manufacture one.
    const { getProviderRuntimeConfig } = require('../llm/client');
    const config = getProviderRuntimeConfig('openai');
    assert.equal(config.customHeaders?.['x-portkey-virtual-key'], undefined);
  });
});

// '_getProviderConfigFromDb' must strip a legacy x-portkey-virtual-key
// header whenever the row is addressed by '@slug' (or is a bare integration
// row with no provider header) — Portkey's own precedence measurement
// showed a virtual-key header silently overrides '@slug' addressing, so
// carrying both is never correct once the row has a slug.
test('getProviderRuntimeConfig drops a legacy x-portkey-virtual-key header once the row is slug-addressed', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'openai-portkey-legacy',
      name: 'OpenAI via Portkey (legacy)',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({
        'x-portkey-provider': '@openai-marketplace',
        'x-portkey-virtual-key': 'vk-legacy-openai',
        'x-portkey-metadata': '{"_user":"unit-test"}',
      }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-legacy:@openai-marketplace/gpt-5.6-sol',
      providerId: 'openai-portkey-legacy',
      modelId: '@openai-marketplace/gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
    });
    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });

    const { getProviderRuntimeConfig } = require('../llm/client');
    const config = getProviderRuntimeConfig('openai');
    assert.ok(config.customHeaders);
    assert.equal(config.customHeaders['x-portkey-virtual-key'], undefined);
    assert.equal(config.customHeaders['x-portkey-provider'], '@openai-marketplace');
    assert.equal(config.customHeaders['x-portkey-metadata'], '{"_user":"unit-test"}');
  });
});

// Real, non-tautological coverage —
// drives resolveModelSelection('gpt-5.6-sol', 'openai') (the actual
// production entry point) through the real modelRegistryResolution seam in
// api-read-operations.js, with brain.sortModelProvidersByRoutePolicy stubbed.
// An enabled group must resolve without ever calling the ranker; a disabled
// group must fall through to the ranker exactly like today.
test('real path: resolveModelSelection skips the ranker when an enabled route group covers the model, and consults it once the group is disabled', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({ id: 'openai-direct-a', name: 'OpenAI direct A', type: 'openai', apiKeyEncrypted: 'unit-openai-key-a', enabled: 1 });
    brain.upsertModelProvider({ id: 'openai-direct-b', name: 'OpenAI direct B', type: 'openai', apiKeyEncrypted: 'unit-openai-key-b', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'openai-direct-a:gpt-5.6-sol', providerId: 'openai-direct-a', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-direct-b:gpt-5.6-sol', providerId: 'openai-direct-b', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    const groupInput = {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'openai-direct-a' }, { provider_row_id: 'openai-direct-b' }],
    };
    upsertRouteGroup(brain, groupInput, { source: 'user' });

    const originalRanker = brain.sortModelProvidersByRoutePolicy;
    let rankerCalls = 0;
    brain.sortModelProvidersByRoutePolicy = (...args) => {
      rankerCalls += 1;
      throw new Error('ranker must not be called when an enabled route group exists');
    };
    try {
      const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
      assert.equal(rankerCalls, 0);
      assert.ok(route.routeGroup, 'expected the route to carry the group');
      assert.equal(route.registryId, 'openai-direct-a:gpt-5.6-sol');
    } finally {
      brain.sortModelProvidersByRoutePolicy = originalRanker;
    }

    // Disable the group: the ranker IS consulted again.
    upsertRouteGroup(brain, { ...groupInput, enabled: false }, { source: 'user' });
    let rankerCallsAfterDisable = 0;
    const trackingRanker = (...args) => {
      rankerCallsAfterDisable += 1;
      return originalRanker(...args);
    };
    brain.sortModelProvidersByRoutePolicy = trackingRanker;
    try {
      const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
      assert.equal(rankerCallsAfterDisable, 1);
      assert.equal(route.routeGroup, undefined);
    } finally {
      brain.sortModelProvidersByRoutePolicy = originalRanker;
    }
  });
});

// Identity fix: the REAL production consumer of routeGroupFor
// (this exact resolveModelSelection -> api-read-operations.js seam) must
// find an identity-keyed GENERATED group too, by EITHER real spelling the
// group covers -- not just by a user-created group's own (vendor_type,
// model_id). This regression was caught in review: an
// identity-keyed group whose columns held (gatewayId, identity_id) was
// unreachable from here.
// Provider types 'zai' and 'fireworks-ai' are used (not 'bedrock') because
// canonicalModelId strips a recognised vendor-prefix dot ('zai.glm-5' ->
// 'glm-5') before this seam's OWN candidate match/routeGroupFor call --
// a pre-existing normalisation this test must not trip over; it is
// orthogonal to the fix under test (identity-keyed columns holding
// a non-wire (gatewayId, identity_id) pair) and applied equally to the OLD
// fallback-keyed groups, so it is out of this task's scope.
test('identity-keyed generated group: resolveModelSelection finds it via model_route_group_members for either real spelling', async () => {
  await withBrainDb(async () => {
    const gatewayId = 'portkey-gateway-identity-real-path';
    brain.upsertModelProvider({ id: gatewayId, name: 'Portkey Gateway', type: 'portkey_gateway', baseUrl: 'https://data-plane.example.com/v1', apiKeyEncrypted: 'wk-key', enabled: 1 });

    const rowZai = 'portkey-int-real-path-zai';
    const rowFireworks = 'portkey-int-real-path-fireworks';
    brain.upsertModelProvider({
      id: rowZai, name: 'zai (real-path)', type: 'zai',
      baseUrl: 'https://data-plane.example.com/v1', apiKeyEncrypted: 'wk-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@real-path-zai' }), enabled: 1,
    });
    brain.setKv(`portkey_integration:${rowZai}`, JSON.stringify({ gateway_id: gatewayId, slug: 'real-path-zai', created_at: '2026-01-01T00:00:00.000Z' }));
    brain.upsertModelRegistryEntry({
      id: `${rowZai}:glm-5`, providerId: rowZai, modelId: 'glm-5', displayName: 'glm-5',
      capabilities: ['chat'], enabled: true, source: 'portkey', gatewayType: 'portkey', verificationStatus: 'live',
    });

    brain.upsertModelProvider({
      id: rowFireworks, name: 'fireworks-ai (real-path)', type: 'fireworks-ai',
      baseUrl: 'https://data-plane.example.com/v1', apiKeyEncrypted: 'wk-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@real-path-fireworks' }), enabled: 1,
    });
    brain.setKv(`portkey_integration:${rowFireworks}`, JSON.stringify({ gateway_id: gatewayId, slug: 'real-path-fireworks', created_at: '2026-01-01T00:00:00.000Z' }));
    brain.upsertModelRegistryEntry({
      id: `${rowFireworks}:accounts/fireworks/models/glm-5`, providerId: rowFireworks, modelId: 'accounts/fireworks/models/glm-5', displayName: 'glm-5',
      capabilities: ['chat'], enabled: true, source: 'portkey', gatewayType: 'portkey', verificationStatus: 'live',
    });

    // The rebuild itself regenerates the generated groups, so the
    // identity-keyed group exists right after it, with both members...
    rebuildIdentityMap(brain);
    const afterRebuild = listRouteGroups(brain).filter((g) => g.source === 'generated');
    assert.equal(afterRebuild.length, 1);
    assert.deepEqual(afterRebuild[0].targets.map((t) => t.provider_row_id).sort(), [rowFireworks, rowZai].sort());
    // ...and an explicit pass afterwards is idempotent: nothing created, no duplicate.
    const generated = generateRouteGroups(brain, { gatewayId });
    assert.equal(generated.created, 0);
    assert.equal(listRouteGroups(brain).filter((g) => g.source === 'generated').length, 1);

    // The zai row's own raw spelling resolves via api-read-operations.js's
    // real seam, exactly like the user-group case above.
    const routeZai = await resolveModelSelection('glm-5', 'zai');
    assert.ok(routeZai.routeGroup, 'expected the identity-keyed group to be found for the zai spelling');
    assert.equal(routeZai.registryId, `${rowZai}:glm-5`);

    // The fireworks row's DIFFERENT raw spelling resolves too, via the SAME
    // group (model_route_group_members, not the group's own vendor_type/
    // model_id columns which only hold the first target's pair).
    const routeFireworks = await resolveModelSelection('accounts/fireworks/models/glm-5', 'fireworks-ai');
    assert.ok(routeFireworks.routeGroup, 'expected the identity-keyed group to be found for the fireworks spelling');
    assert.equal(routeFireworks.registryId, `${rowFireworks}:accounts/fireworks/models/glm-5`);
  });
});

// Request-assembly coverage —
// resolveModelSelection for a bare model under an enabled Portkey group
// must build providerConfig.customHeaders with x-portkey-config (matching
// the JSON) and drop both x-portkey-provider and x-portkey-virtual-key.
test('request assembly: resolveModelSelection compiles an enabled Portkey group into x-portkey-config and drops x-portkey-provider/-virtual-key', async () => {
  await withBrainDb(async () => {
    const gatewayId = 'portkey-gateway-prod';
    brain.upsertModelProvider({ id: gatewayId, name: 'Portkey Gateway', type: 'portkey_gateway', baseUrl: 'https://data-plane.example.com/v1', apiKeyEncrypted: 'wk-key', enabled: 1 });
    const rowA = 'portkey-int-prod-openai-marketplace';
    const rowB = 'portkey-int-prod-openai-marketpl-0970ea';
    for (const [id, slug] of [[rowA, 'openai-marketplace'], [rowB, 'openai-marketpl-0970ea']]) {
      brain.upsertModelProvider({
        id, name: `openai (${slug})`, type: 'openai',
        baseUrl: 'https://data-plane.example.com/v1', apiKeyEncrypted: 'wk-key',
        customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}`, 'x-portkey-virtual-key': 'stale-legacy-vk' }),
        enabled: 1,
      });
      brain.setKv(`portkey_integration:${id}`, JSON.stringify({ gateway_id: gatewayId, slug, created_at: '2026-01-01T00:00:00.000Z' }));
      brain.upsertModelRegistryEntry({
        id: `${id}:gpt-5.6-sol`, providerId: id, modelId: 'gpt-5.6-sol', displayName: 'gpt-5.6-sol',
        capabilities: ['chat'], enabled: true, source: 'portkey', gatewayType: 'portkey', verificationStatus: 'live',
      });
    }
    upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'loadbalance' },
      targets: [{ provider_row_id: rowA, weight: 1 }, { provider_row_id: rowB, weight: 1 }],
    }, { source: 'user' });

    const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
    assert.ok(route.providerConfig?.customHeaders?.['x-portkey-config'], 'expected a compiled x-portkey-config header');
    const compiled = JSON.parse(route.providerConfig.customHeaders['x-portkey-config']);
    assert.deepEqual(compiled, {
      strategy: { mode: 'loadbalance' },
      targets: [
        { provider: '@openai-marketplace', weight: 1, override_params: { model: 'gpt-5.6-sol' } },
        { provider: '@openai-marketpl-0970ea', weight: 1, override_params: { model: 'gpt-5.6-sol' } },
      ],
    });
    assert.equal(route.providerConfig.customHeaders['x-portkey-provider'], undefined);
    assert.equal(route.providerConfig.customHeaders['x-portkey-virtual-key'], undefined);
  });
});

// CRITICAL: executeRouteGroup MUST be
// reachable end to end. The smallest exported seam that includes the real
// production hook is runRouteGroupProviderTurn (packages/agent/chat/phases/
// provider-loop.js) — the same function runProviderTurn calls at turnIndex
// 0 whenever ctx.selectedRoute.routeGroupExecutor is set. This drives a
// REAL resolveModelSelection route (two direct openai rows, a user fallback
// group) into that seam with a stubbed provider factory.
test('CRITICAL: runRouteGroupProviderTurn executes a real resolveModelSelection route through a failing-then-succeeding target', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({ id: 'openai-direct-a', name: 'OpenAI direct A', type: 'openai', apiKeyEncrypted: 'unit-openai-key-a', enabled: 1 });
    brain.upsertModelProvider({ id: 'openai-direct-b', name: 'OpenAI direct B', type: 'openai', apiKeyEncrypted: 'unit-openai-key-b', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'openai-direct-a:gpt-5.6-sol', providerId: 'openai-direct-a', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-direct-b:gpt-5.6-sol', providerId: 'openai-direct-b', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'openai-direct-a' }, { provider_row_id: 'openai-direct-b' }],
    }, { source: 'user' });

    const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
    assert.equal(route.routeGroupGatewayKind, 'none');
    assert.equal(route.routeGroupExecutor, true);
    assert.equal(route.providerConfig?.customHeaders?.['x-portkey-config'], undefined);

    // A response WITH a tool call, carrying _engineToolOutputs — the shape
    // only ctx.runChatTurnWithEngine (never a raw provider.chat()) produces.
    // See packages/agent/chat/turn-engine-adapter.js:96-200's own return shape.
    const successResponse = {
      content: 'ok from B',
      toolCalls: [{ id: 'call-1', name: 'read_file', input: { path: 'x.txt' } }],
      usage: { input: 1, output: 1 },
      _engineToolOutputs: [{ toolCallId: 'call-1', name: 'read_file', result: 'file contents' }],
      _engineTurn: { status: 'ok' },
    };
    const createdProviders = [];
    const engineCalls = [];
    let permissionServiceConsultations = 0;
    const ctx = {
      selectedRoute: route,
      runState: { controller: new AbortController() },
      sessionId: 'test-session',
      cacheStableSystem: false,
      opts: {},
      // The shared TurnEngine is the only path — the two flags that
      // used to force it here are deleted, so there is nothing left to force.
      interactiveChatPermissions: true,
      memdaRuntimeProfile: { profileId: 'test' },
      compactToolResult: (v) => v,
      normalizeToolCall: (call) => call,
      normalizeToolCallEvidence: () => ({ ok: true }),
      onProgress: () => {},
      // makeExecuteTool's (packages/agent/chat/phases/provider-loop.js) own
      // dependencies — the SAME callback builder a non-executor turn uses.
      _missingRequiredToolFields: () => [],
      executeRuntimeTool: async () => 'file contents',
      chatToolRegistry: {},
      chatToolContextBase: {},
      mergeRuntimeToolContext: (...parts) => Object.assign({}, ...parts),
      timings: { toolMs: 0 },
      _telemetry: { track: () => {} },
      targetProviderType: 'openai',
      effectiveCwd: '/tmp',
      // This MUST be consulted for a route-group
      // executor attempt exactly like a normal (non-executor) turn would —
      // proven here by the stub recording a call.
      chatPermissionService: {
        check() { permissionServiceConsultations += 1; return true; },
      },
      withStablePromptCacheSession: (provider) => provider,
      // Mirrors chat.js's real _providerRuntimeType: the row can be either a
      // model_providers row (row.type) or a modelRegistryResolution join
      // row (mp.type AS provider_type) — never guess only one shape.
      _providerRuntimeType: (row) => row.type || row.provider_type,
      _providerConfigFromRegistryRow: (row) => ({ apiKey: row.api_key_encrypted }),
      _createChatProvider: (type, config) => {
        const provider = { type, config };
        createdProviders.push(provider);
        return provider;
      },
      // The ONLY entry point that may serve a
      // route-group attempt on the shared-engine path — never
      // provider.chat() directly. Stands in for TurnEngine+StreamProcessor;
      // it consults the permission service and dispatches through
      // executeTool exactly like the real engine would for a tool-calling
      // response, then returns the engine's own response shape
      // (_engineToolOutputs) so the caller can assert it survived unchanged.
      runChatTurnWithEngine: async (args) => {
        engineCalls.push(args);
        if (args.provider.config.apiKey === 'unit-openai-key-a') {
          const err = new Error('503 Service Unavailable');
          err.status = 503;
          throw err;
        }
        args.permissionService.check();
        await args.executeTool({ id: 'call-1', name: 'read_file', input: { path: 'x.txt' } });
        return successResponse;
      },
    };
    const request = { model: 'gpt-5.6-sol', messages: [], system: '', maxTokens: 100 };
    const response = await runRouteGroupProviderTurn(ctx, request);

    assert.equal(response, successResponse);
    assert.ok(response._engineToolOutputs, 'expected the engine-shaped response to survive unmodified');
    assert.equal(permissionServiceConsultations, 1);
    assert.equal(engineCalls.length, 2, 'expected one runChatTurnWithEngine call per target attempt');
    assert.equal(ctx.runState._routeGroupAttribution.servedProviderId, 'openai-direct-b');
    assert.equal(ctx.runState._routeGroupAttribution.servedTargetIndex, 1);
    assert.deepEqual(ctx.runState._routeGroupAttribution.attempts, [
      { providerId: 'openai-direct-a', status: 'error' },
      { providerId: 'openai-direct-b', status: 'ok' },
    ]);
    // The winning target's provider is repointed for the rest of the message.
    assert.equal(ctx.runState.provider.type, 'openai');
    assert.equal(ctx.runState.usedProvider, 'openai');
    assert.ok(createdProviders.some((p) => p.config.apiKey === 'unit-openai-key-b'));
  });
});

// A servedProviderId that resolves to no
// known target row is a programming error — runRouteGroupProviderTurn must
// throw, never silently leave ctx.runState.provider pointed at whatever it
// was before (which reads as "target 0 won" when it didn't). Simulated by
// mutating routeGroupRows out from under the winning id mid-flight — the
// only way this inconsistency can arise in practice (attempt() itself
// already throws if the row is missing BEFORE the provider call).
test('runRouteGroupProviderTurn throws (never silently sticks) when servedProviderId has no matching row', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({ id: 'openai-direct-a', name: 'OpenAI direct A', type: 'openai', apiKeyEncrypted: 'unit-openai-key-a', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'openai-direct-a:gpt-5.6-sol', providerId: 'openai-direct-a', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    const routeGroupRows = { 'openai-direct-a': brain.getModelProviderWithKey('openai-direct-a') };
    const ctx = {
      selectedRoute: {
        routeGroup: {
          id: 'rg:openai:gpt-5.6-sol',
          strategy: { mode: 'single' },
          targets: [{ provider_row_id: 'openai-direct-a' }],
        },
        routeGroupRows,
      },
      runState: {},
      opts: {},
      withStablePromptCacheSession: (provider) => provider,
      // The legacy direct provider.chat() branch is deleted, so the
      // engine entry is stubbed to do what that branch did — call the provider.
      runChatTurnWithEngine: async ({ provider }) => provider.chat(),
      _providerRuntimeType: (row) => row.type || row.provider_type,
      _providerConfigFromRegistryRow: (row) => ({ apiKey: row.api_key_encrypted }),
      _createChatProvider: () => ({
        async chat() {
          // Simulates a servedProviderId whose row disappeared from
          // routeGroupRows between the attempt succeeding and the
          // post-hoc "repoint the winner" lookup.
          delete routeGroupRows['openai-direct-a'];
          return { content: 'ok' };
        },
      }),
    };
    await assert.rejects(
      runRouteGroupProviderTurn(ctx, { model: 'gpt-5.6-sol', messages: [] }),
      (err) => /served provider id not found/.test(err.message),
    );
    // Never silently left as if target 0 had won.
    assert.equal(ctx.runState.provider, undefined);
  });
});

// Guards api-read-operations.js's
// preferredRegistryId lookup against regressing to comparing row.id
// (registry id) instead of row.provider_id — the bug an earlier fix landed.
// The ranker/tie-break SQL orders `rows` by mp.updated_at DESC, so giving
// the group's SECOND target the newer updated_at flips `rows`' order
// relative to the group's target order; preferredRegistryId (and therefore
// resolveModelSelection's chosen route) must still resolve to the group's
// FIRST target, never `rows[0]`.
test('regression guard: preferredRegistryId follows the group\'s first target even when the ranker SQL sorts a different row first', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({ id: 'openai-direct-a', name: 'OpenAI direct A', type: 'openai', apiKeyEncrypted: 'unit-key-a', enabled: 1 });
    brain.upsertModelProvider({ id: 'openai-direct-b', name: 'OpenAI direct B', type: 'openai', apiKeyEncrypted: 'unit-key-b', enabled: 1 });
    // B gets the NEWER updated_at, so `ORDER BY mp.updated_at DESC` sorts
    // rows as [B, A] — the opposite of the group's target order [A, B].
    brain.getDb().prepare('UPDATE model_providers SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', 'openai-direct-a');
    brain.getDb().prepare('UPDATE model_providers SET updated_at = ? WHERE id = ?').run('2026-01-02T00:00:00.000Z', 'openai-direct-b');
    brain.upsertModelRegistryEntry({
      id: 'openai-direct-a:gpt-5.6-sol', providerId: 'openai-direct-a', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-direct-b:gpt-5.6-sol', providerId: 'openai-direct-b', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'openai-direct-a' }, { provider_row_id: 'openai-direct-b' }],
    }, { source: 'user' });

    const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
    assert.equal(route.registryId, 'openai-direct-a:gpt-5.6-sol', "expected the group's FIRST target (A), never rows[0] (B)");
  });
});

// The CTM session chip pin (registryId/providerId) resolves to an
// exact row like background-completion-api.js's colon pin — never coerced,
// never re-ranked by policy.
test('a registryId pin serves that exact row even when the effective policy prefers another', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'A', name: 'Portkey A', type: 'anthropic',
      baseUrl: 'https://api.portkey.ai', apiKeyEncrypted: 'unit-a-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-a' }),
      model: 'claude-opus-5',
    });
    brain.saveSetupProvider({
      id: 'B', name: 'Portkey B', type: 'anthropic',
      baseUrl: 'https://api.portkey.ai', apiKeyEncrypted: 'unit-b-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-b' }),
      model: 'claude-opus-5',
    });
    // A gets the newer updated_at so the ranker (ORDER BY updated_at DESC)
    // prefers A by default — the pin below must still serve B.
    brain.getDb().prepare('UPDATE model_providers SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', 'B');
    brain.getDb().prepare('UPDATE model_providers SET updated_at = ? WHERE id = ?').run('2026-01-02T00:00:00.000Z', 'A');

    const unpinned = await resolveModelSelection('claude-opus-5', 'anthropic');
    assert.equal(unpinned.providerId, 'A', 'sanity: effective policy prefers A');

    const pinned = await resolveModelSelection('claude-opus-5', { explicitProvider: 'anthropic', registryId: 'B:claude-opus-5' });
    assert.equal(pinned.providerId, 'B');
    assert.deepEqual(pinned.providerConfig.customHeaders, { 'x-portkey-config': 'cfg-b', 'x-portkey-api-key': 'unit-b-key' });
  });
});

test('a registryId naming a deleted/disabled row throws ModelRouteGoneError, no coercion', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'A', name: 'Portkey A', type: 'anthropic',
      apiKeyEncrypted: 'unit-a-key', model: 'claude-opus-5',
    });
    await assert.rejects(
      resolveModelSelection('claude-opus-5', { explicitProvider: 'anthropic', registryId: 'ghost-row:claude-opus-5' }),
      (err) => err instanceof ModelRouteGoneError
        && err.name === 'ModelRouteGoneError'
        && err.message === 'model route no longer exists: ghost-row:claude-opus-5',
    );

    brain.saveSetupProvider({
      id: 'B', name: 'Portkey B', type: 'anthropic',
      apiKeyEncrypted: 'unit-b-key', model: 'claude-opus-5',
    });
    brain.getDb().prepare('UPDATE model_providers SET enabled = 0 WHERE id = ?').run('B');
    await assert.rejects(
      resolveModelSelection('claude-opus-5', { explicitProvider: 'anthropic', registryId: 'B:claude-opus-5' }),
      (err) => err instanceof ModelRouteGoneError,
    );
  });
});

test('no registryId/providerId is identical to plain-string behavior', async () => {
  await withBrainDb(async () => {
    brain.saveSetupProvider({
      id: 'openai-default', name: 'OpenAI direct', type: 'openai',
      apiKeyEncrypted: 'unit-openai-key', model: 'gpt-5.5',
    });
    brain.saveSetupProvider({
      id: 'openai-portkey-prod', name: 'OpenAI via Portkey', type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-prod' }),
      model: 'gpt-5.5',
    });
    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });
    const stringForm = await resolveModelSelection('gpt-5.5', 'openai');
    const objectForm = await resolveModelSelection('gpt-5.5', { explicitProvider: 'openai' });
    assert.deepEqual(objectForm, stringForm);
    assert.equal(objectForm.registryId, 'openai-portkey-prod:gpt-5.5');
  });
});

test('un-pinned chat selection returns the chat role row model and still returns a modelTier', async () => {
  const { _selectModelForMessage } = require('../chat');
  const brainEvents = require('../lib/brain-events');
  const saved = brainEvents.getBrainCapabilities();
  const CHAT_MODEL = 'claude-haiku-4-5-20251001';
  const CHAT_REGISTRY_ID = `anthropic-default:${CHAT_MODEL}`;
  // The chat role reads its own `model_defaults` row. kv still names a provider/model — the
  // removed silent default — and must change nothing.
  brainEvents.setBrainCapabilities({
    getKv: (key) => ({ memda_provider: 'anthropic', memda_model: 'claude-sonnet-4-5-20250929' })[key],
    getModelDefault: (taskType) => (taskType === 'chat' ? { task_type: 'chat', model_registry_id: CHAT_REGISTRY_ID } : null),
    getModelRegistryEntry: (id) => (id === CHAT_REGISTRY_ID
      ? { id, provider_id: 'anthropic-default', model_id: CHAT_MODEL, enabled: 1 } : null),
    getModelProvider: (id) => (id === 'anthropic-default' ? { id, type: 'anthropic', enabled: 1 } : null),
  });
  try {
    const long = 'Please refactor the whole authentication module across every service, migrate the database schema, '
      + 'and write a detailed multi-step plan with risks. '.repeat(20);
    const selection = await _selectModelForMessage(long, 'chat');
    assert.equal(selection.model, CHAT_MODEL);
    assert.equal(selection.scorecardUsed, false);
    assert.ok(['fast', 'balanced', 'quality'].includes(selection.modelTier), `modelTier ${selection.modelTier}`);
  } finally {
    brainEvents.setBrainCapabilities(saved);
  }
});

// With no chat row there is no silent kv/provider default left to answer — the role is unset
// and the selection carries no model.
test('an un-pinned chat message with NO chat row resolves unset (model null), never a kv default', async () => {
  const { _selectModelForMessage } = require('../chat');
  const { resolveRoleModel } = require('../llm/model-roles');
  const brainEvents = require('../lib/brain-events');
  const saved = brainEvents.getBrainCapabilities();
  // kv still names the provider/model the old fallback answered with; it must change nothing.
  // A real brain carries the readers, so this fake must too — `getModelDefault`
  // answering "no row" is exactly the state this test is about, and it is what keeps the object a
  // brain module rather than a bare kv bag.
  const caps = {
    getKv: (key) => ({ memda_provider: 'anthropic', memda_model: 'claude-haiku-4-5-20251001' })[key],
    getModelDefault: () => null,
  };
  brainEvents.setBrainCapabilities(caps);
  try {
    assert.equal(resolveRoleModel(caps, { role: 'chat' }).source, 'unset');
    assert.equal(resolveRoleModel(caps, { role: 'chat' }).model, null);
    const selection = await _selectModelForMessage('refactor the auth module', 'chat');
    assert.equal(selection.model, null, 'no chat row => no model, never a kv/provider default');
    // An object with none of the readers is a wrong ARGUMENT, not a silent "unset".
    assert.throws(
      () => resolveRoleModel({ getKv: () => null }, { role: 'chat' }),
      (err) => err?.code === 'ROLE_BRAIN_INVALID',
      'a kv-only object is refused as a wrong brain argument',
    );
  } finally {
    brainEvents.setBrainCapabilities(saved);
  }
});

// The chat fallback registry offers NO candidate when nothing is listed or the stored
// list cannot be read — it never enumerates/ranks provider rows that were not
// listed.
test('chatFallbackRegistry returns no candidates when the stored list is empty or unreadable (fail closed)', () => {
  const { runApiReadOperation } = require('../lib/api-read-operations');
  const rows = [{ id: 'unlisted-openai', type: 'openai', enabled: 1 }, { id: 'unlisted-anthropic', type: 'anthropic', enabled: 1 }];
  const baseBrain = {
    listModelProviders: () => rows,
    getModelProviderWithKey: (id) => rows.find((row) => row.id === id) || null,
    getModelProvider: (id) => rows.find((row) => row.id === id) || null,
    listModelRegistryFallbackSummary: () => rows.map((row) => ({ provider_id: row.id, model_count: 3, first_model_id: 'm' })),
    getModelDefault: () => null,
    getModelRegistryEntry: () => null,
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const emptyList = { ...baseBrain, getModelRoutingPolicy: () => ({ policy: { seeded_at: '2026-09-24T00:00:00.000Z' }, routes: { effective: [] } }) };
    assert.deepEqual(runApiReadOperation(null, 'chatFallbackRegistry', { taskType: 'chat' }, emptyList, {}), [], 'seeded-but-empty list => no candidates');
    const unreadable = { ...baseBrain, getModelRoutingPolicy: () => { throw new Error('policy store unreadable'); } };
    assert.deepEqual(runApiReadOperation(null, 'chatFallbackRegistry', { taskType: 'chat' }, unreadable, {}), [], 'unreadable list => no candidates, never the bare provider scan');
  } finally {
    console.warn = warn;
  }
});
