'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildCodingModelCatalog,
  buildSessionModelCatalog,
  canonicalModelId,
  isVersionedModel,
  manifestModelsForProvider,
} = require('../llm/model-catalog');
const { codingCatalogResponse } = require('../http/model-registry-list');
const { recordPermanentFailure, deriveConfigFingerprint } = require('../llm/negative-cache');

function fakeBrain() {
  const kv = new Map();
  return {
    getKv(key) { return kv.get(key) || ''; },
    setKv(key, value) { kv.set(key, value); },
  };
}

test('coding model catalog prefers exact live provider models and filters non-coding families', () => {
  const catalog = buildCodingModelCatalog({
    providerEntries: [{
      id: 'openai',
      manifest: {
        id: 'openai',
        label: 'OpenAI',
        capabilities: { chat: true, tools: true, streaming: true },
      },
    }],
    liveAvailability: {
      models: [
        { provider_id: 'openai', model_id: 'gpt-5.5', display_name: 'GPT 5.5', capabilities: ['chat', 'tools'] },
        { provider_id: 'openai', model_id: 'sora-video', display_name: 'Sora', capabilities: ['video'] },
      ],
      providers: [{ id: 'openai', status: 'available' }],
    },
    now: () => new Date('2026-05-06T00:00:00.000Z'),
  });

  assert.equal(catalog.models.length, 2);
  const gpt = catalog.models.find(model => model.modelId === 'gpt-5.5');
  const sora = catalog.models.find(model => model.modelId === 'sora-video');
  assert.equal(gpt.available, true);
  assert.deepEqual(gpt.purpose, ['coding']);
  assert.equal(gpt.source, 'provider-api');
  assert.equal(sora.available, false);
  assert.match(sora.unavailableReason, /non-coding/i);
});

test('coding model catalog falls back to manifest default with provider capabilities', () => {
  const catalog = buildCodingModelCatalog({
    providerEntries: [{
      id: 'deepseek',
      manifest: {
        id: 'deepseek',
        label: 'DeepSeek',
        defaultModel: 'deepseek-v4-pro',
        capabilities: { chat: true, tools: true, streaming: true },
      },
    }],
    now: () => new Date('2026-05-06T00:00:00.000Z'),
  });

  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].modelId, 'deepseek-v4-pro');
  assert.equal(catalog.models[0].available, true);
  assert.equal(catalog.models[0].source, 'manifest');
  assert.equal(catalog.providers[0].status, 'available');
});

test('coding model catalog treats Z.AI GLM models as coding-capable', () => {
  const catalog = buildCodingModelCatalog({
    providerEntries: [{
      id: 'zai',
      manifest: {
        id: 'zai',
        label: 'Z.AI',
        defaultModel: 'glm-5.2',
        capabilities: { chat: true, tools: true, streaming: true, thinking: true },
      },
    }],
    now: () => new Date('2026-06-29T00:00:00.000Z'),
  });

  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].providerType, 'zai');
  assert.equal(catalog.models[0].modelId, 'glm-5.2');
  assert.deepEqual(catalog.models[0].purpose, ['coding']);
});

test('session model catalog canonicalizes Portkey Zhipu model ids as Z.AI GLM models', () => {
  assert.equal(canonicalModelId('@zhipu/glm-5.1', 'zhipu'), 'glm-5.1');
  assert.equal(canonicalModelId('@zhipu/glm-5p2', 'zhipu'), 'glm-5.2');
  assert.equal(canonicalModelId('GLM 5p2', 'zai'), 'glm-5.2');
  assert.equal(canonicalModelId('glm-5p2', 'zai'), 'glm-5.2');
});

test('coding model catalog preserves unavailable provider reasons', () => {
  const catalog = buildCodingModelCatalog({
    providerEntries: [{
      id: 'anthropic',
      manifest: {
        id: 'anthropic',
        label: 'Anthropic',
        defaultModel: 'claude-4-opus',
        capabilities: { chat: true, tools: true },
      },
    }],
    liveAvailability: {
      models: [],
      providers: [{ id: 'anthropic', status: 'error', error: 'OAuth proxy unavailable' }],
    },
  });

  assert.equal(catalog.models[0].available, false);
  assert.match(catalog.models[0].unavailableReason, /OAuth proxy unavailable|error/);
  assert.equal(catalog.providers[0].status, 'error');
});

test('manifest model helper and version detection are deterministic', () => {
  const models = manifestModelsForProvider({
    id: 'anthropic',
    type: 'anthropic',
    displayName: 'Anthropic',
    manifest: {
      defaultModel: 'claude-haiku-4-5-20251001',
      capabilities: { chat: true, tools: true },
    },
  }, { generatedAt: 'now' });

  assert.equal(models[0].modelId, 'claude-haiku-4-5-20251001');
  assert.equal(models[0].supportsTools, true);
  assert.equal(isVersionedModel('claude-haiku-4-5-20251001'), true);
  assert.equal(isVersionedModel('claude-sonnet-4-5@20250929'), true);
  assert.equal(isVersionedModel('deepseek-v4-pro'), false);
  assert.equal(canonicalModelId('claude-opus-4-7@default', 'anthropic'), 'claude-opus-4-7');
  assert.equal(canonicalModelId('@anthropic/claude-opus-4-7@default', 'anthropic'), 'claude-opus-4-7');
});

test('session model catalog collapses route instances into one model row', () => {
  const catalog = buildSessionModelCatalog({
    providers: [
      {
        id: 'anthropic-default',
        name: 'Anthropic',
        type: 'anthropic',
        auth_method: 'oauth_proxy',
        route_policy: 'portkey',
        has_key: false,
        is_default_instance: true,
      },
      {
        id: 'anthropic-portkey-prod',
        name: 'Anthropic via Portkey',
        type: 'anthropic',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
      },
      {
        id: 'anthropic-portkey-catalog',
        name: 'Anthropic via Portkey catalog',
        type: 'anthropic',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
    ],
    models: [
      {
        id: 'anthropic-default:claude-sonnet-4-6',
        provider_id: 'anthropic-default',
        model_id: 'claude-sonnet-4-6',
        display_name: 'Claude Sonnet 4.6',
        capabilities: ['code', 'vision'],
        enabled: 1,
      },
      {
        id: 'anthropic-portkey-prod:claude-sonnet-4-6',
        provider_id: 'anthropic-portkey-prod',
        model_id: 'claude-sonnet-4-6',
        display_name: 'Claude Sonnet 4.6',
        capabilities: { code_execution: { supported: true } },
        source: 'portkey',
        enabled: 1,
      },
      {
        id: 'anthropic-portkey-catalog:@anthropic/claude-sonnet-4-6',
        provider_id: 'anthropic-portkey-catalog',
        model_id: '@anthropic/claude-sonnet-4-6',
        display_name: '@anthropic/claude-sonnet-4-6',
        capabilities: { chat: true, tools: true, code: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
    ],
    now: () => new Date('2026-05-25T12:00:00.000Z'),
  });

  assert.equal(catalog.models.length, 1);
  const model = catalog.models[0];
  assert.equal(model.provider_type, 'anthropic');
  assert.equal(model.model_id, 'claude-sonnet-4-6');
  assert.equal(model.route_mode, 'policy');
  assert.equal(model.route_policy, 'portkey');
  assert.equal(model.route_provider_id, 'anthropic-portkey-prod');
  assert.equal(model.route_connection_kind, 'portkey');
  assert.equal(model.preferred_registry_id, 'anthropic-portkey-prod:claude-sonnet-4-6');
  assert.equal(model.routes.length, 3);
  assert.equal(model.reasoning_control.mode, 'levels');
  assert.equal(model.reasoning_control.default_value, null);
  assert.ok(model.reasoning_control.values.some(item => item.value === 'high'));
  assert.equal(catalog.counts.models, 1);
  assert.equal(catalog.counts.configured_routes, 3);
});

test('session model catalog collapses Anthropic default aliases into provider-policy route', () => {
  const catalog = buildSessionModelCatalog({
    providers: [
      {
        id: 'anthropic-default',
        name: 'Anthropic',
        type: 'anthropic',
        auth_method: 'oauth_proxy',
        route_policy: 'portkey',
        has_key: false,
        is_default_instance: true,
      },
      {
        id: 'anthropic-portkey-prod',
        name: 'Anthropic via Portkey',
        type: 'anthropic',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
        route_policy: 'portkey',
        has_key: true,
      },
    ],
    models: [
      {
        id: 'anthropic-default:claude-opus-4-7@default',
        provider_id: 'anthropic-default',
        model_id: 'claude-opus-4-7@default',
        display_name: 'Claude Opus 4 7@Default',
        capabilities: ['chat', 'tools', 'code'],
        enabled: 1,
      },
      {
        id: 'anthropic-portkey-prod:claude-opus-4-7',
        provider_id: 'anthropic-portkey-prod',
        model_id: 'claude-opus-4-7',
        display_name: 'Claude Opus 4.7',
        capabilities: ['chat', 'tools', 'code'],
        source: 'portkey',
        enabled: 1,
      },
    ],
  });

  assert.equal(catalog.models.length, 1);
  const model = catalog.models[0];
  assert.equal(model.id, 'anthropic|claude-opus-4-7');
  assert.equal(model.model_id, 'claude-opus-4-7');
  assert.equal(model.display_name, 'Claude Opus 4.7');
  assert.equal(model.route_provider_id, 'anthropic-portkey-prod');
  assert.equal(model.route_connection_kind, 'portkey');
  assert.equal(model.routes.length, 2);
});

test('session model catalog collapses cross-provider gateway aliases into one canonical model row', () => {
  const catalog = buildSessionModelCatalog({
    providers: [
      {
        id: 'anthropic-default',
        name: 'Anthropic',
        type: 'anthropic',
        auth_method: 'oauth_proxy',
        route_policy: 'direct',
        has_key: true,
      },
      {
        id: 'anthropic-portkey-catalog',
        name: 'Anthropic via Portkey catalog',
        type: 'anthropic',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
      {
        id: 'openrouter-portkey-catalog',
        name: 'OpenRouter via Portkey catalog',
        type: 'openrouter',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
      {
        id: 'bedrock-portkey-catalog',
        name: 'Bedrock via Portkey catalog',
        type: 'bedrock',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
      {
        id: 'vertex-portkey-catalog',
        name: 'Vertex via Portkey catalog',
        type: 'vertex-ai',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
      {
        id: 'azure-portkey-catalog',
        name: 'Azure via Portkey catalog',
        type: 'azure-ai',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
    ],
    models: [
      {
        id: 'anthropic-default:claude-haiku-4-5',
        provider_id: 'anthropic-default',
        model_id: 'claude-haiku-4-5',
        display_name: 'Claude Haiku 4.5',
        capabilities: ['chat', 'tools', 'code'],
        enabled: 1,
      },
      {
        id: 'anthropic-portkey-catalog:@anthropic/claude-haiku-4-5-20251001',
        provider_id: 'anthropic-portkey-catalog',
        model_id: '@anthropic/claude-haiku-4-5-20251001',
        display_name: '@anthropic/claude-haiku-4-5-20251001',
        capabilities: { chat: true, tools: true, code: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
      {
        id: 'openrouter-portkey-catalog:@openrouter/anthropic/claude-haiku-4.5',
        provider_id: 'openrouter-portkey-catalog',
        model_id: '@openrouter/anthropic/claude-haiku-4.5',
        display_name: '@openrouter/anthropic/claude-haiku-4.5',
        capabilities: { chat: true, tools: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
      {
        id: 'bedrock-portkey-catalog:@bedrock/anthropic.claude-haiku-4-5-20251001-v1:0',
        provider_id: 'bedrock-portkey-catalog',
        model_id: '@bedrock/anthropic.claude-haiku-4-5-20251001-v1:0',
        display_name: '@bedrock/anthropic.claude-haiku-4-5-20251001-v1:0',
        capabilities: { chat: true, tools: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
      {
        id: 'vertex-portkey-catalog:@vertex-ai/anthropic/claude-haiku-4-5@20251001',
        provider_id: 'vertex-portkey-catalog',
        model_id: '@vertex-ai/anthropic/claude-haiku-4-5@20251001',
        display_name: '@vertex-ai/anthropic/claude-haiku-4-5@20251001',
        capabilities: { chat: true, tools: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
      {
        id: 'azure-portkey-catalog:@azure-ai/anthropic/claude-haiku-4-5-latest',
        provider_id: 'azure-portkey-catalog',
        model_id: '@azure-ai/anthropic/claude-haiku-4-5-latest',
        display_name: '@azure-ai/anthropic/claude-haiku-4-5-latest',
        capabilities: { chat: true, tools: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
    ],
    now: () => new Date('2026-06-21T12:00:00.000Z'),
  });

  assert.equal(catalog.models.length, 1);
  const model = catalog.models[0];
  assert.equal(model.id, 'anthropic|claude-haiku-4-5');
  assert.equal(model.provider_type, 'anthropic');
  assert.equal(model.model_id, 'claude-haiku-4-5');
  assert.equal(model.display_name, 'Claude Haiku 4.5');
  assert.equal(model.routes.length, 6);
  assert.equal(catalog.counts.models, 1);
  assert.equal(catalog.counts.configured_routes, 6);
});

test('session model catalog collapses Anthropic dated aliases in provider default pickers', () => {
  const catalog = buildSessionModelCatalog({
    providers: [
      {
        id: 'anthropic-direct',
        name: 'Anthropic',
        type: 'anthropic',
        auth_method: 'api_key',
        route_policy: 'portkey',
        has_key: true,
      },
      {
        id: 'anthropic-portkey-catalog',
        name: 'Anthropic via Portkey catalog',
        type: 'anthropic',
        base_url: 'https://api.portkey.ai/v1',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
    ],
    models: [
      {
        id: 'anthropic-direct:claude-3-5-sonnet',
        provider_id: 'anthropic-direct',
        model_id: 'claude-3-5-sonnet',
        display_name: 'Claude 3.5 Sonnet',
        capabilities: ['chat', 'tools', 'code'],
        enabled: 1,
      },
      {
        id: 'anthropic-portkey-catalog:@anthropic/claude-3-5-sonnet@20240620',
        provider_id: 'anthropic-portkey-catalog',
        model_id: '@anthropic/claude-3-5-sonnet@20240620',
        display_name: 'Claude 3 5 Sonnet@20240620',
        capabilities: { chat: true, tools: true, code: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
      {
        id: 'anthropic-portkey-catalog:@bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0',
        provider_id: 'anthropic-portkey-catalog',
        model_id: '@bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0',
        display_name: '@bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0',
        capabilities: { chat: true, tools: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
    ],
  });

  assert.equal(catalog.models.length, 1);
  const model = catalog.models[0];
  assert.equal(model.id, 'anthropic|claude-3-5-sonnet');
  assert.equal(model.model_id, 'claude-3-5-sonnet');
  assert.equal(model.display_name, 'Claude 3.5 Sonnet');
  assert.equal(model.route_connection_kind, 'portkey');
  assert.equal(model.routes.length, 3);
});

test('session model catalog does not expose unsupported gateway-only GLM aliases as Z.AI models', () => {
  const catalog = buildSessionModelCatalog({
    providers: [
      {
        id: 'fireworks-portkey-catalog',
        name: 'Fireworks AI via Portkey catalog',
        type: 'fireworks-ai',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
      {
        id: 'zai-default',
        name: 'Z.AI',
        type: 'zai',
        base_url: 'https://api.z.ai/api/paas/v4',
        route_policy: 'auto',
        has_key: true,
      },
    ],
    models: [
      {
        id: 'fireworks-portkey-catalog:@fireworks-ai/glm-5p2',
        provider_id: 'fireworks-portkey-catalog',
        model_id: '@fireworks-ai/glm-5p2',
        display_name: '@fireworks-ai/glm-5p2',
        capabilities: { chat: true, tools: true, code: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
      {
        id: 'zai-default:glm-5.2',
        provider_id: 'zai-default',
        model_id: 'glm-5.2',
        display_name: 'GLM-5.2',
        capabilities: ['chat', 'tools', 'code', 'reasoning'],
        enabled: 1,
      },
    ],
  });

  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].id, 'zai|glm-5.2');
  assert.equal(catalog.models[0].model_id, 'glm-5.2');
  assert.equal(catalog.models.some(model => model.model_id === 'glm-5p2'), false);
  assert.equal(catalog.models[0].routes.length, 2);

  const aliasOnlyCatalog = buildSessionModelCatalog({
    providers: [
      {
        id: 'fireworks-portkey-catalog',
        name: 'Fireworks AI via Portkey catalog',
        type: 'fireworks-ai',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
        route_policy: 'portkey',
        has_key: true,
        is_catalog: true,
      },
    ],
    models: [
      {
        id: 'fireworks-portkey-catalog:@fireworks-ai/glm-5p2',
        provider_id: 'fireworks-portkey-catalog',
        model_id: '@fireworks-ai/glm-5p2',
        display_name: '@fireworks-ai/glm-5p2',
        capabilities: { chat: true, tools: true, code: true },
        source: 'portkey_catalog',
        verification_status: 'catalog',
        enabled: 1,
      },
    ],
  });

  // This change removed the vendor allow-list: a gateway-only GLM
  // alias is no longer hidden, it is a route of the zai maker's glm-5.2.
  assert.equal(aliasOnlyCatalog.models.length, 1);
  assert.equal(aliasOnlyCatalog.models[0].id, 'zai|glm-5.2');
  assert.equal(aliasOnlyCatalog.models[0].routes.length, 1);
});

test('session catalog ships only public route fields and every route', () => {
  // 12 gateway copies of one model — the shape that pushed the real payload
  // past the 1 MiB isolated-handler cap and broke the picker outright.
  const providers = [];
  const models = [];
  for (let i = 0; i < 12; i++) {
    providers.push({
      id: `anthropic-portkey-catalog-${i}`,
      name: `Anthropic via Portkey catalog ${i}`,
      type: 'anthropic',
      base_url: 'https://api.portkey.ai',
      custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
      route_policy: 'portkey',
      has_key: true,
      is_catalog: true,
    });
    models.push({
      id: `anthropic-portkey-catalog-${i}:@anthropic/claude-sonnet-4-6`,
      provider_id: `anthropic-portkey-catalog-${i}`,
      model_id: '@anthropic/claude-sonnet-4-6',
      display_name: '@anthropic/claude-sonnet-4-6',
      capabilities: { chat: true, tools: true, code: true },
      source: 'portkey_catalog',
      verification_status: 'catalog',
      enabled: 1,
    });
  }

  const catalog = buildSessionModelCatalog({ providers, models });
  assert.equal(catalog.models.length, 1);
  const model = catalog.models[0];

  assert.equal(model.route_count, 12, 'route_count reports the true fan-out');
  assert.equal(model.routes.length, 12, 'every route ships');
  assert.equal(catalog.counts.configured_routes, 12);
  for (const route of model.routes) {
    assert.deepEqual(Object.keys(route).sort(), [
      'connection_kind', 'display_name', 'has_key', 'model_id', 'provider_id', 'provider_name', 'reasoning_levels', 'source',
    ]);
  }

  assert.deepEqual(Object.keys(model.routes[0]).sort(), [
    'connection_kind', 'display_name', 'has_key', 'model_id', 'provider_id', 'provider_name', 'reasoning_levels', 'source',
  ]);
  // Build-time state must not cross the wire: reasoning_control alone was 28%
  // of the old payload, and clients only read the model-level control.
  assert.equal(model.routes[0].reasoning_control, undefined);
  assert.equal(model.routes[0].route_rank, undefined);
  assert.equal(model.routes[0].live_status, undefined);
  assert.ok(model.reasoning_control, 'model-level reasoning control is still present');
});

// A session route publishes the CLI effort
// levels its provider declared, and the built item/route key sets match the
// shipped routed-item fixture exactly (no top-level provider_id on the item).
test('session catalog routes carry reasoning_levels and match the routed-item fixture key set', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const fixture = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../../shared/test-fixtures/coding-catalog-routed-item.json'), 'utf8',
  ));
  const catalog = buildSessionModelCatalog({
    providers: [{
      id: 'portkey-int-example-dev-modal',
      name: 'modal',
      type: 'modal',
      base_url: 'https://int.example/modal',
      connection_kind: 'portkey',
      route_policy: 'auto',
      has_key: true,
      is_catalog: true,
      // The levels are NOT declared here: normalizeSessionProvider derives them
      // from `type` + `upstream_apis` through the one definition
      // (llm/worker-route.js routeReasoningLevels).
      upstream_apis: ['openai-chat'],
    }],
    models: [{
      id: 'portkey-int-example-dev-modal:deepseek-v4p1-flash',
      provider_id: 'portkey-int-example-dev-modal',
      model_id: 'deepseek-v4p1-flash',
      display_name: 'deepseek-v4p1-flash',
      capabilities: ['chat', 'code', 'tools'],
      source: 'portkey',
      enabled: 1,
    }],
  });

  assert.equal(catalog.models.length, 1, 'the modal route produces exactly one session item');
  const item = catalog.models[0];
  // (a) The item's key set equals the fixture's. Values are synthetic here
  // (context_window is present-but-null without a facts read), but every key
  // the fixture carries is present.
  assert.deepEqual(Object.keys(item).sort(), Object.keys(fixture).sort(), 'item key set matches the fixture');
  // (b) The route key set matches the fixture route key set (which includes reasoning_levels).
  assert.deepEqual(Object.keys(item.routes[0]).sort(), Object.keys(fixture.routes[0]).sort(), 'route key set matches the fixture');
  // (c) No top-level provider_id on the item — the fixture has none either.
  assert.equal(Object.hasOwn(item, 'provider_id'), false, 'the item must not carry a top-level provider_id');
  assert.equal(Object.hasOwn(fixture, 'provider_id'), false, 'fixture sanity: no top-level provider_id');
  // (d) The route publishes the levels derived from type modal + openai-chat.
  assert.deepEqual(item.routes[0].reasoning_levels, ['low', 'medium', 'xhigh']);

  const levelsFor = (provider) => buildSessionModelCatalog({
    providers: [provider],
    models: [{
      id: `${provider.id}:deepseek-v4p1-flash`, provider_id: provider.id, model_id: 'deepseek-v4p1-flash',
      display_name: 'm', capabilities: ['chat', 'tools'], enabled: 1,
    }],
  }).models[0].routes[0].reasoning_levels;

  // A type whose per-level fragments are all empty ships [] — never undefined,
  // never inherited from another route.
  assert.deepEqual(
    levelsFor({ id: 'fw', name: 'fw', type: 'fireworks-ai', base_url: 'https://p.example/v1', has_key: true, upstream_apis: ['openai-chat'] }),
    [], 'a fireworks-ai openai-chat route ships []',
  );
  // A modal route with no openai-chat upstream API carries no level at all.
  assert.deepEqual(
    levelsFor({ id: 'modal-nonchat', name: 'm', type: 'modal', base_url: 'https://p.example/v1', has_key: true, upstream_apis: [] }),
    [], 'a modal route with no openai-chat upstream ships []',
  );
  // A provider with no declared upstream APIs ships [] too.
  assert.deepEqual(
    levelsFor({ id: 'no-apis', name: 'n', type: 'modal', base_url: 'https://p.example/v1', has_key: true }),
    [], 'a route with no upstream_apis ships []',
  );
});

// An anthropic-messages route publishes the Claude Code
// `--effort` matrix for its own wire model id -- the one producer
// (llm/worker-route.js routeModelReasoningLevels) knows both the wire shape and
// the model, so the chat-translate fragment list (low/medium/xhigh) no longer
// leaks onto an Anthropic route. The public route key set is unchanged (8 keys)
// and build-time reasoning_control still does not cross the wire.
test('an anthropic-messages session route publishes the wire model\'s effort levels, not the chat fragment list', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const fixture = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../../shared/test-fixtures/coding-catalog-anthropic-item.json'), 'utf8',
  ));

  const anthropicProvider = {
    id: 'portkey-int-example-anthropic',
    name: 'anthropic',
    type: 'anthropic',
    base_url: 'https://int.example/anthropic',
    connection_kind: 'portkey',
    route_policy: 'auto',
    has_key: true,
    is_catalog: true,
    upstream_apis: ['anthropic-messages'],
  };
  const buildFor = (modelId) => buildSessionModelCatalog({
    providers: [anthropicProvider],
    models: [{
      id: `portkey-int-example-anthropic:${modelId}`,
      provider_id: 'portkey-int-example-anthropic',
      model_id: modelId,
      display_name: 'Claude Opus 5.5',
      capabilities: ['chat', 'code', 'tools'],
      source: 'portkey',
      enabled: 1,
    }],
  }).models[0];

  // Opus 5.5 publishes the full Claude Code --effort matrix, in the
  // documented display order.
  const opusFive = buildFor('claude-opus-5-5');
  assert.deepEqual(opusFive.routes[0].reasoning_levels, ['low', 'medium', 'high', 'xhigh', 'max']);

  // The fixture is the shipped shape of exactly that route, and the
  // public route key set is unchanged at 8 keys.
  assert.deepEqual(Object.keys(opusFive.routes[0]).sort(), Object.keys(fixture.routes[0]).sort(), 'route key set matches the anthropic fixture');
  assert.equal(Object.keys(opusFive.routes[0]).length, 8, 'the public route key set is still 8 keys');
  assert.deepEqual(Object.keys(opusFive).sort(), Object.keys(fixture).sort(), 'item key set matches the anthropic fixture');
  assert.deepEqual(opusFive.routes[0].reasoning_levels, fixture.routes[0].reasoning_levels, 'the fixture records the five levels');

  // reasoning_control stays build-time-only on the route.
  assert.equal(opusFive.routes[0].reasoning_control, undefined);
  assert.ok(opusFive.reasoning_control, 'model-level reasoning control is still present');

  // A pre-4.6 wire model publishes [] -- the matrix, not the chat fragment
  // list (routeReasoningLevels would have said low/medium/xhigh).
  assert.deepEqual(buildFor('claude-opus-4-5-20251101').routes[0].reasoning_levels, []);
});

// has_key is the one per-route flag the picker ships --
// a keyless route is listed but cannot serve, and a person choosing a route
// needs to see that before they pick it.
test('session catalog: a keyed provider ships has_key:true on its routes; a keyless one ships has_key:false', () => {
  const catalog = buildSessionModelCatalog({
    providers: [
      { id: 'anthropic-keyed', name: 'Anthropic', type: 'anthropic', auth_method: 'api_key', has_key: true },
      { id: 'anthropic-keyless', name: 'Anthropic (no key)', type: 'anthropic', auth_method: 'api_key', has_key: false },
      { id: 'anthropic-encrypted', name: 'Anthropic', type: 'anthropic', auth_method: 'api_key', api_key_encrypted: 'enc-blob' },
    ],
    models: [
      { id: 'anthropic-keyed:claude-sonnet-5', provider_id: 'anthropic-keyed', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', capabilities: ['chat', 'tools'], enabled: 1 },
      { id: 'anthropic-keyless:claude-sonnet-5', provider_id: 'anthropic-keyless', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', capabilities: ['chat', 'tools'], enabled: 1 },
      { id: 'anthropic-encrypted:claude-sonnet-5', provider_id: 'anthropic-encrypted', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', capabilities: ['chat', 'tools'], enabled: 1 },
    ],
  });

  const model = catalog.models[0];
  assert.equal(model.routes.length, 3, 'three routes for one model');
  const keyed = model.routes.find(route => route.provider_id === 'anthropic-keyed');
  assert.equal(keyed.has_key, true, 'a provider with has_key:true ships has_key:true');
  const keyless = model.routes.find(route => route.provider_id === 'anthropic-keyless');
  assert.equal(keyless.has_key, false, 'a provider with has_key:false ships has_key:false');
  const encrypted = model.routes.find(route => route.provider_id === 'anthropic-encrypted');
  assert.equal(encrypted.has_key, true, 'api_key_encrypted also implies has_key:true (normalizeSessionProvider)');
});

// The providers[] projection carries the two facts the
// picker's route pane needs -- upstream_apis (copied from the input provider
// row) and routable -- and defaults to [] / true when the input lacks them,
// exactly as getProviderWithMeta stamps them.
// unroutable_reason rides along — the string getProviderWithMeta
// stamped for an unroutable row, null for a routable one or when absent.
test('session catalog: providers[] ships upstream_apis (copied) and routable (boolean), defaulting to [] / true', () => {
  const zaiInput = {
    id: 'zai-keyed', name: 'Z.AI', type: 'zai', auth_method: 'api_key', has_key: true,
    upstream_apis: ['openai-responses', 'openai-chat'], routable: true,
  };
  const withFacts = buildSessionModelCatalog({
    providers: [
      zaiInput,
      {
        id: 'gw-row', name: 'Gateway credential row', type: 'portkey_gateway', has_key: true,
        upstream_apis: [], routable: false, unroutable_reason: 'gateway_credential_row',
      },
      {
        id: 'bare-row', name: 'Bare provider row', type: 'anthropic', has_key: true,
      },
    ],
    models: [
      { id: 'zai-keyed:glm-5.2', provider_id: 'zai-keyed', model_id: 'glm-5.2', display_name: 'GLM-5.2', capabilities: ['chat', 'tools'], enabled: 1 },
      { id: 'gw-row:glm-5.2', provider_id: 'gw-row', model_id: 'glm-5.2', display_name: 'GLM-5.2', capabilities: ['chat', 'tools'], enabled: 1 },
      { id: 'bare-row:glm-5.2', provider_id: 'bare-row', model_id: 'glm-5.2', display_name: 'GLM-5.2', capabilities: ['chat', 'tools'], enabled: 1 },
    ],
  });

  const zai = withFacts.providers.find(provider => provider.id === 'zai-keyed');
  assert.deepEqual(zai.upstream_apis, ['openai-responses', 'openai-chat'], 'upstream_apis is copied from the input provider row');
  assert.equal(zai.routable, true);
  assert.equal(zai.unroutable_reason, null, 'a routable provider ships unroutable_reason:null');

  const gatewayRow = withFacts.providers.find(provider => provider.id === 'gw-row');
  assert.deepEqual(gatewayRow.upstream_apis, [], 'an empty upstream_apis array stays an array');
  assert.equal(gatewayRow.routable, false, 'a non-routable provider ships routable:false');
  assert.equal(gatewayRow.unroutable_reason, 'gateway_credential_row', 'an unroutable provider ships the reason getProviderWithMeta stamped');

  // Defaults when the input provider row carries neither fact.
  const bare = withFacts.providers.find(provider => provider.id === 'bare-row');
  assert.deepEqual(bare.upstream_apis, [], 'a provider without upstream_apis ships []');
  assert.equal(bare.routable, true, 'a provider without routable ships true (only false is false)');
  assert.equal(bare.unroutable_reason, null, 'a provider without unroutable_reason ships null');

  // The array is a copy, not a reference: mutating the output never reaches the input row.
  zai.upstream_apis.push('mutated');
  assert.deepEqual(zaiInput.upstream_apis, ['openai-responses', 'openai-chat']);
});

function pagedCatalogFixture(modelCount) {
  const catalog = { source: 'catalog', generated_at: 'now', providers: [{ id: 'p' }], counts: { models: modelCount }, catalog_status: 'ok', models: [] };
  for (let i = 0; i < modelCount; i++) {
    const id = `model-${String(i).padStart(3, '0')}`;
    catalog.models.push({
      id: `anthropic|${id}`, catalog_id: `anthropic|${id}`, model_id: id, route_count: 3,
      routes: [1, 2, 3].map((n) => ({ model_id: id, display_name: `${id} ${n}`, provider_id: `p${n}`, provider_name: `P${n}`, connection_kind: 'portkey', source: 'catalog' })),
    });
  }
  return catalog;
}

test('coding catalog: a page carries every route of its models and a request without paging params is page_size_required', () => {
  const catalog = pagedCatalogFixture(5);
  const page = codingCatalogResponse(catalog, new URL('http://x/api/models/coding-catalog?page_size=500'));
  assert.equal(page.status, 200);
  assert.ok(page.body.models.every((model) => model.routes.length === 3));
  const bare = codingCatalogResponse(catalog, new URL('http://x/api/models/coding-catalog'));
  assert.equal(bare.status, 400);
  assert.equal(bare.body.code, 'page_size_required');
});

test('coding catalog: a forced tiny page budget still walks every model once with all routes', () => {
  const catalog = pagedCatalogFixture(40);
  const seen = [];
  let token = '';
  let pages = 0;
  do {
    const r = codingCatalogResponse(catalog, new URL(`http://x/c?page_size=500${token ? `&page_token=${token}` : ''}`), { maxBytes: 3000 });
    assert.equal(r.status, 200);
    assert.equal(r.body.total_size, 40);
    assert.deepEqual(r.body.providers, catalog.providers);
    assert.deepEqual(r.body.counts, catalog.counts);
    for (const model of r.body.models) { assert.equal(model.routes.length, 3); seen.push(model.catalog_id); }
    token = r.body.next_page_token;
    pages += 1;
  } while (token);
  assert.ok(pages > 1);
  assert.deepEqual(seen, catalog.models.map((model) => model.catalog_id));
});

test('coding catalog: a token whose model vanished, or one issued for another filter, is a 400', () => {
  const catalog = pagedCatalogFixture(10);
  const first = codingCatalogResponse(catalog, new URL('http://x/c?page_size=3'));
  const token = first.body.next_page_token;
  const shrunk = { ...catalog, models: catalog.models.filter((model) => model.catalog_id !== 'anthropic|model-002') };
  const gone = codingCatalogResponse(shrunk, new URL(`http://x/c?page_size=3&page_token=${token}`));
  assert.equal(gone.status, 400);
  assert.equal(gone.body.code, 'invalid_page_token');
  const other = codingCatalogResponse(catalog, new URL(`http://x/c?page_size=3&page_token=${token}&live=1`));
  assert.equal(other.status, 400);
  assert.equal(other.body.code, 'invalid_page_token');
  assert.equal(codingCatalogResponse(catalog, new URL('http://x/c?page_token=abc')).body.code, 'invalid_page_size');
});

// buildSessionModelCatalog is what the CTM session picker actually
// consumes (memda-session.js reads m.coding_capable / m.coding_reason and
// gates disabled-but-visible rendering on m.selectable staying true). A
// permanently-blocked model must come back coding_capable:false with an
// actionable coding_reason, WITHOUT being dropped from the list and WITHOUT
// touching any sibling model that has no negative-cache entry of its own.
test('session model catalog marks a negative-cache-blocked model coding_capable:false but keeps it selectable', () => {
  const brain = fakeBrain();
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  const recorded = recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'This model requires 30-day data retention. Enable it in Console > Settings > '
      + 'Workspaces > Privacy controls, or pick a different model in Setup.',
    configFingerprint: fp,
    brain,
  });
  assert.equal(recorded, true);

  const providers = [{
    id: 'anthropic-default',
    name: 'Anthropic',
    type: 'anthropic',
    auth_method: 'oauth_proxy',
    route_policy: 'portkey',
    has_key: false,
    is_default_instance: true,
  }];
  const models = [
    {
      id: 'anthropic-default:claude-fable-5',
      provider_id: 'anthropic-default',
      model_id: 'claude-fable-5',
      display_name: 'Claude Fable 5',
      capabilities: ['chat', 'tools'],
      enabled: 1,
    },
    {
      id: 'anthropic-default:claude-sonnet-5',
      provider_id: 'anthropic-default',
      model_id: 'claude-sonnet-5',
      display_name: 'Claude Sonnet 5',
      capabilities: ['chat', 'tools'],
      enabled: 1,
    },
  ];

  const catalog = buildSessionModelCatalog({
    providers,
    models,
    negativeCacheOpts: { brain },
    now: () => new Date('2026-08-05T00:00:00.000Z'),
  });

  const fable = catalog.models.find(m => m.model_id === 'claude-fable-5');
  const sonnet = catalog.models.find(m => m.model_id === 'claude-sonnet-5');
  assert.ok(fable, 'a blocked model must still be listed, not filtered out of the picker');
  assert.equal(fable.coding_capable, false);
  assert.match(fable.coding_reason, /Console > Settings > Workspaces > Privacy controls/);
  assert.equal(fable.selectable, true, 'selectable stays true so the client renders it disabled, not hidden (see memda-session.js makeRow)');
  assert.equal(fable.available, true);

  // The sibling model on the same provider, with no negative-cache entry of
  // its own, is completely unaffected — this is the regression risk the change
  // calls out explicitly.
  assert.ok(sonnet);
  assert.equal(sonnet.coding_capable, true);
  assert.equal(sonnet.coding_reason, 'chat+tools');
});

test('buildSessionModelCatalog with no negative-cache entry is byte-for-byte identical whether or not negativeCacheOpts is passed', () => {
  const providers = [{
    id: 'anthropic-default',
    name: 'Anthropic',
    type: 'anthropic',
    auth_method: 'oauth_proxy',
    route_policy: 'portkey',
    has_key: false,
    is_default_instance: true,
  }];
  const models = [{
    id: 'anthropic-default:claude-sonnet-5',
    provider_id: 'anthropic-default',
    model_id: 'claude-sonnet-5',
    display_name: 'Claude Sonnet 5',
    capabilities: ['chat', 'tools'],
    enabled: 1,
  }];
  const now = () => new Date('2026-08-05T00:00:00.000Z');
  const brain = fakeBrain(); // present, but has no entry for anything

  const withOpts = buildSessionModelCatalog({ providers, models, negativeCacheOpts: { brain }, now });
  const withoutOpts = buildSessionModelCatalog({ providers, models, now });

  assert.deepEqual(withOpts, withoutOpts);
  assert.equal(withOpts.models[0].coding_capable, true);
  assert.equal(withOpts.models[0].coding_reason, 'chat+tools');
});

test('session model catalog orders models that tie on provider and display name by catalog_id', () => {
  const providers = [{ id: 'openai-default', name: 'OpenAI', type: 'openai', is_default_instance: true, has_key: true }];
  const mk = (modelId) => ({ id: `openai-default:${modelId}`, provider_id: 'openai-default', model_id: modelId, display_name: 'Same Name', capabilities: ['chat', 'tools', 'code'], enabled: 1 });
  const forward = buildSessionModelCatalog({ providers, models: [mk('gpt-zeta'), mk('gpt-alpha')] }).models.map((m) => m.catalog_id);
  const reverse = buildSessionModelCatalog({ providers, models: [mk('gpt-alpha'), mk('gpt-zeta')] }).models.map((m) => m.catalog_id);
  assert.equal(forward.length, 2);
  assert.deepEqual(forward, [...forward].sort());
  assert.deepEqual(forward, reverse);
});

test('a build reads the brain once per kind of read, not once per registry row (coding-catalog build cost)', () => {
  const providers = ['a', 'b', 'c'].map((suffix) => ({
    id: `openai-${suffix}`, name: `OpenAI ${suffix}`, type: 'openai', is_default_instance: suffix === 'a', has_key: true,
  }));
  const models = [];
  for (let m = 0; m < 20; m += 1) {
    for (const provider of providers) {
      models.push({ id: `${provider.id}:gpt-${m}`, provider_id: provider.id, model_id: `gpt-${m}`, display_name: `GPT ${m}`, capabilities: ['chat', 'tools'], enabled: 1 });
    }
  }
  const reads = { getKv: 0, preferred: 0 };
  const brain = {
    getKv() { reads.getKv += 1; return ''; },
    getPreferredModelProviderForType() { reads.preferred += 1; return { id: 'openai-a' }; },
  };
  const catalog = buildSessionModelCatalog({ providers, models, negativeCacheOpts: { brain } });
  assert.equal(catalog.models.length, 20);
  assert.equal(catalog.counts.configured_routes, 60);
  assert.equal(reads.getKv, 1, '60 rows, one negative-cache blob read');
  assert.equal(reads.preferred, 1, '60 rows, one provider type, one preferred-provider read');
  for (const model of catalog.models) assert.equal(model.routes.length, 3);
});

// ---------------------------------------------------------------------------
// The catalog groups by maker identity.
// ---------------------------------------------------------------------------
const GATEWAY_URL = 'https://gateway.example.test/v1';
const IDENTITY_PROVIDERS = [
  { id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: 1 },
  { id: 'gw-fireworks', name: 'Fireworks (Portkey)', type: 'fireworks-ai', enabled: 1, base_url: GATEWAY_URL },
  { id: 'gw-bedrock', name: 'Bedrock (Portkey)', type: 'bedrock', enabled: 1, base_url: GATEWAY_URL },
  { id: 'gw-vertex', name: 'Vertex (Portkey)', type: 'vertex-ai', enabled: 1, base_url: GATEWAY_URL },
  { id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: 1 },
];
const identityRow = (provider_id, model_id, identity_id, extra = {}) => ({
  id: `${provider_id}:${model_id}`, provider_id, model_id, identity_id, enabled: 1, capabilities: ['chat', 'tools'],
  ...(provider_id.startsWith('gw-') ? { source: 'portkey' } : {}), ...extra,
});
const IDENTITY_MODELS = [
  identityRow('deepseek-default', 'deepseek-v4-pro', 'deepseek/deepseek-v4-pro'),
  identityRow('gw-fireworks', 'accounts/fireworks/models/deepseek-v4-pro', 'deepseek/deepseek-v4-pro'),
  identityRow('gw-vertex', 'publishers/deepseek/models/deepseek-v4-pro-maas', 'deepseek/deepseek-v4-pro'),
  identityRow('gw-bedrock', 'us.anthropic.claude-sonnet-4-6-v1:0', 'anthropic/claude-sonnet-4-6'),
  identityRow('anthropic-default', 'claude-sonnet-4-6', 'anthropic/claude-sonnet-4-6'),
  identityRow('gw-fireworks', 'accounts/fireworks/models/llama-v3p3-70b-instruct', 'meta/llama-3.3-70b-instruct'),
];
const byCatalogId = (catalog, id) => catalog.models.find(m => m.catalog_id === id);

test('every catalog_id the earlier builder produced is still produced', () => {
  // Captured by running the pre-change buildSessionModelCatalog over the
  // fixtures of this file's session-catalog tests above (the union of their ids).
  const BASE_IDS = [
    'anthropic|claude-3-5-sonnet', 'anthropic|claude-fable-5', 'anthropic|claude-haiku-4-5', 'anthropic|claude-opus-4-7',
    'anthropic|claude-sonnet-4-6', 'anthropic|claude-sonnet-5', 'openai|gpt-alpha', 'openai|gpt-zeta', 'zai|glm-5.2',
    ...Array.from({ length: 20 }, (_, n) => `openai|gpt-${n}`),
  ];
  const providers = [
    { id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', route_policy: 'portkey', has_key: true, is_default_instance: true },
    { id: 'anthropic-portkey-catalog', name: 'Anthropic via Portkey catalog', type: 'anthropic', base_url: 'https://api.portkey.ai', route_policy: 'portkey', has_key: true, is_catalog: true },
    { id: 'zai-default', name: 'Z.AI', type: 'zai', route_policy: 'auto', has_key: true },
    { id: 'fireworks-portkey-catalog', name: 'Fireworks via Portkey catalog', type: 'fireworks-ai', base_url: 'https://api.portkey.ai', route_policy: 'portkey', has_key: true, is_catalog: true },
    { id: 'openai-default', name: 'OpenAI', type: 'openai', is_default_instance: true, has_key: true },
  ];
  const cap = ['chat', 'tools', 'code'];
  const models = [
    ...['claude-3-5-sonnet', 'claude-fable-5', 'claude-haiku-4-5', 'claude-opus-4-7', 'claude-sonnet-4-6', 'claude-sonnet-5'].map(id => ({ id: `anthropic-default:${id}`, provider_id: 'anthropic-default', model_id: id, capabilities: cap, enabled: 1 })),
    { id: 'anthropic-portkey-catalog:@anthropic/claude-haiku-4-5-20251001', provider_id: 'anthropic-portkey-catalog', model_id: '@anthropic/claude-haiku-4-5-20251001', capabilities: cap, source: 'portkey_catalog', enabled: 1 },
    { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', capabilities: cap, enabled: 1 },
    { id: 'fireworks-portkey-catalog:@fireworks-ai/glm-5p2', provider_id: 'fireworks-portkey-catalog', model_id: '@fireworks-ai/glm-5p2', capabilities: cap, source: 'portkey_catalog', enabled: 1 },
    ...['gpt-alpha', 'gpt-zeta', ...Array.from({ length: 20 }, (_, n) => `gpt-${n}`)].map(id => ({ id: `openai-default:${id}`, provider_id: 'openai-default', model_id: id, capabilities: cap, enabled: 1 })),
  ];
  const ids = new Set(buildSessionModelCatalog({ providers, models }).models.map(m => m.catalog_id));
  for (const id of BASE_IDS) assert.ok(ids.has(id), `${id} is still in the catalog`);
});

test('gateway-hosted rows join their maker model; a maker outside the old allow-list appears', () => {
  const catalog = buildSessionModelCatalog({ providers: IDENTITY_PROVIDERS, models: IDENTITY_MODELS });
  const deepseek = byCatalogId(catalog, 'deepseek|deepseek-v4-pro');
  assert.ok(deepseek.routes.length >= 3);
  assert.ok(deepseek.routes.some(r => r.provider_id === 'gw-fireworks'));
  assert.ok(deepseek.routes.some(r => r.provider_id === 'gw-vertex'));
  const claude = byCatalogId(catalog, 'anthropic|claude-sonnet-4-6');
  assert.ok(claude.routes.some(r => r.model_id === 'us.anthropic.claude-sonnet-4-6-v1:0'));
  const llama = byCatalogId(catalog, 'meta|llama-3.3-70b-instruct');
  assert.ok(llama, 'the Llama row is its own model');
  assert.equal(llama.provider_name, 'Meta');
  assert.equal(llama.routes.length, 1);
});

test('maker policy and a route pin order a model\'s routes', () => {
  const policy = buildSessionModelCatalog({ providers: IDENTITY_PROVIDERS, models: IDENTITY_MODELS, policyByMaker: { deepseek: 'portkey' } });
  const first = byCatalogId(policy, 'deepseek|deepseek-v4-pro').routes[0];
  assert.notEqual(first.provider_id, 'deepseek-default', 'portkey policy puts a gateway route first');
  assert.equal(first.connection_kind === 'portkey' || first.source === 'portkey', true);

  const direct = buildSessionModelCatalog({ providers: IDENTITY_PROVIDERS, models: IDENTITY_MODELS, policyByMaker: { deepseek: 'direct' } });
  assert.equal(byCatalogId(direct, 'deepseek|deepseek-v4-pro').routes[0].provider_id, 'deepseek-default');

  const pinned = buildSessionModelCatalog({
    providers: IDENTITY_PROVIDERS,
    models: IDENTITY_MODELS,
    policyByMaker: { deepseek: 'direct' },
    prefs: { 'deepseek/deepseek-v4-pro': 'gw-vertex:publishers/deepseek/models/deepseek-v4-pro-maas' },
  });
  const model = byCatalogId(pinned, 'deepseek|deepseek-v4-pro');
  assert.equal(model.routes[0].provider_id, 'gw-vertex');
  assert.equal(model.preferred_registry_id, 'gw-vertex:publishers/deepseek/models/deepseek-v4-pro-maas');
  assert.equal(model.routes.length, 3, 'a pin reorders, it never drops routes');
});

test('only non-chat families are hidden; a chat model without declared tools stays selectable', () => {
  const models = [
    ...IDENTITY_MODELS,
    identityRow('gw-fireworks', 'accounts/fireworks/models/nomic-embed-text-v1.5', 'nomic/nomic-embed-text-v1.5'),
    identityRow('gw-fireworks', 'accounts/fireworks/models/qwen3-8b', 'alibaba/qwen3-8b', { capabilities: ['chat'] }),
    { id: 'openai-embed:text-embedding-3-small', provider_id: 'openai-embed', model_id: 'text-embedding-3-small', enabled: 1, capabilities: ['embeddings'] },
  ];
  const providers = [...IDENTITY_PROVIDERS, { id: 'openai-embed', name: 'OpenAI', type: 'openai', enabled: 1 }];
  const catalog = buildSessionModelCatalog({ providers, models });
  assert.equal(catalog.models.some(m => /embed/.test(m.model_id)), false);
  assert.equal(catalog.counts.hidden_non_chat, 2);
  const qwen = byCatalogId(catalog, 'alibaba|qwen3-8b');
  assert.ok(qwen, 'the chat model with no declared tools is listed');
  assert.equal(qwen.coding_reason, 'tools_unverified');
  assert.equal(qwen.coding_capable, false);
  assert.equal(qwen.selectable, true);
});

test('a live-scale build with gateway-hosted rows of one maker still pages under the byte budget', () => {
  const providers = [{ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: 1 }];
  const models = [];
  for (let g = 0; g < 8; g += 1) providers.push({ id: `gw-${g}`, name: `Gateway ${g} (Portkey)`, type: 'bedrock', enabled: 1, base_url: GATEWAY_URL });
  for (let m = 0; m < 60; m += 1) {
    const identity = `anthropic/claude-sonnet-${m}`;
    models.push(identityRow('anthropic-default', `claude-sonnet-${m}`, identity));
    for (let g = 0; g < 8; g += 1) models.push(identityRow(`gw-${g}`, `us.anthropic.claude-sonnet-${m}-v1:0`, identity));
  }
  const catalog = buildSessionModelCatalog({ providers, models });
  assert.equal(catalog.models.length, 60);
  assert.ok(catalog.models.every(m => m.routes.length === 9));
  const seen = [];
  let token = '';
  do {
    const r = codingCatalogResponse(catalog, new URL(`http://x/c?page_size=500${token ? `&page_token=${token}` : ''}`));
    assert.equal(r.status, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(r.body)) <= 1024 * 1024);
    for (const model of r.body.models) seen.push(model.catalog_id);
    token = r.body.next_page_token;
  } while (token);
  assert.deepEqual(seen, catalog.models.map(m => m.catalog_id));
});

// ---------------------------------------------------------------------------
// Each session-catalog entry carries
// context_window for its PREFERRED route, from model facts only — a positive number or
// null, never a floor/guess. Facts come through the same injected-brain seam the negative
// cache uses (negativeCacheOpts.brain), so this stays hermetic (no real DB, no brain.js).
// ---------------------------------------------------------------------------
function factsBrain({ facts = {}, registry = {} } = {}) {
  return {
    getKv() { return ''; },
    getModelFacts: (id) => facts[id] || null,
    getModelRegistryEntry: (id) => registry[id] || null,
  };
}

test('a preferred route with a model_facts context_window of 1000000 carries context_window 1000000', () => {
  const catalog = buildSessionModelCatalog({
    providers: [{ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: 1, is_default_instance: true, has_key: true }],
    models: [{ id: 'deepseek-default:deepseek-v4p1-flash', provider_id: 'deepseek-default', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash', capabilities: ['chat', 'tools'], enabled: 1 }],
    negativeCacheOpts: { brain: factsBrain({ facts: { 'deepseek-v4p1-flash': { model_id: 'deepseek-v4p1-flash', context_window: 1000000, source: 'litellm' } } }) },
  });
  assert.equal(catalog.models[0].context_window, 1000000);
});

test('an entry whose model has no facts row carries context_window null (never a guess)', () => {
  const catalog = buildSessionModelCatalog({
    providers: [{ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: 1, is_default_instance: true, has_key: true }],
    models: [{ id: 'deepseek-default:deepseek-v4p1-flash', provider_id: 'deepseek-default', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash', capabilities: ['chat', 'tools'], enabled: 1 }],
    negativeCacheOpts: { brain: factsBrain() },
  });
  assert.equal(catalog.models[0].context_window, null);
});

test('a route override row (model_registry max_context_tokens) outranks the facts row', () => {
  const catalog = buildSessionModelCatalog({
    providers: [{ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: 1, is_default_instance: true, has_key: true }],
    models: [{ id: 'deepseek-default:deepseek-v4p1-flash', provider_id: 'deepseek-default', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash', capabilities: ['chat', 'tools'], enabled: 1 }],
    negativeCacheOpts: {
      brain: factsBrain({
        facts: { 'deepseek-v4p1-flash': { model_id: 'deepseek-v4p1-flash', context_window: 1000000, source: 'litellm' } },
        registry: { 'deepseek-default:deepseek-v4p1-flash': { max_context_tokens: 262144 } },
      }),
    },
  });
  assert.equal(catalog.models[0].context_window, 262144, 'the route override wins over the facts row');
});

test('a non-positive or non-numeric fact reads as null, never a floor', () => {
  for (const context_window of [0, -1, null, undefined, 'not-a-number']) {
    const catalog = buildSessionModelCatalog({
      providers: [{ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: 1, is_default_instance: true, has_key: true }],
      models: [{ id: 'deepseek-default:m', provider_id: 'deepseek-default', model_id: 'm', display_name: 'M', capabilities: ['chat', 'tools'], enabled: 1 }],
      negativeCacheOpts: { brain: factsBrain({ facts: { m: { model_id: 'm', context_window } } }) },
    });
    assert.equal(catalog.models[0].context_window, null, `context_window ${JSON.stringify(context_window)} must read as null`);
  }
});

// A brain DB read that THROWS (closed DB / missing model_registry table) must not escape the
// catalog build: the override-row lookup and the fact lookup are both inside the defensive try, so
// the entry reads as "no fact" (context_window null) and the catalog still builds. Regression for
// the pre-fix bug where getModelRegistryEntry was called OUTSIDE the try.
test('a throwing brain.getModelRegistryEntry yields context_window null and still builds the catalog', () => {
  const catalog = buildSessionModelCatalog({
    providers: [{ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: 1, is_default_instance: true, has_key: true }],
    models: [{ id: 'deepseek-default:deepseek-v4p1-flash', provider_id: 'deepseek-default', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash', capabilities: ['chat', 'tools'], enabled: 1 }],
    negativeCacheOpts: {
      brain: {
        getKv() { return ''; },
        getModelFacts: () => { throw new Error('no such table: model_facts'); },
        getModelRegistryEntry: () => { throw new Error('no such table: model_registry'); },
      },
    },
  });
  assert.equal(catalog.models.length, 1, 'a throwing facts read must not break the catalog build');
  assert.equal(catalog.models[0].context_window, null);
});

// ---------------------------------------------------------------------------
// One catalog item per model identity. A row whose identity maker
// equals its canonical family keys under identityModelId even when the family
// is a known maker, so a direct `claude-opus-5-5` row and its Bedrock
// `au./global./us.` rows are ONE item labelled with the identity's display
// name. Rows without an identity, or whose identity maker differs from the
// family, keep exactly today's key.
// ---------------------------------------------------------------------------
const OPUS_PROVIDERS = [
  { id: 'anthropic-direct', name: 'Anthropic', type: 'anthropic', route_policy: 'auto', has_key: true },
  { id: 'gw-bedrock', name: 'Bedrock (Portkey)', type: 'bedrock', base_url: 'https://gw.example.test/v1', route_policy: 'portkey', has_key: true },
];
const OPUS_IDENTITY = 'anthropic/claude-opus-5.5';
const opusRow = (provider_id, model_id, extra = {}) => ({
  id: `${provider_id}:${model_id}`, provider_id, model_id, enabled: 1,
  capabilities: ['chat', 'tools'],
  identity_id: OPUS_IDENTITY, identity_display_name: 'Claude Opus 5.5',
  ...(provider_id === 'gw-bedrock' ? { source: 'portkey' } : {}),
  ...extra,
});
const OPUS_MODELS = [
  // Anthropic provider, direct id, no region column on the registry row.
  opusRow('anthropic-direct', 'claude-opus-5-5'),
  // Bedrock provider, region-free profile id; the identity join stamps identity_region ''.
  opusRow('gw-bedrock', 'anthropic.claude-opus-5-5', { identity_region: '' }),
  // Bedrock regional profiles.
  opusRow('gw-bedrock', 'au.anthropic.claude-opus-5-5', { identity_region: 'au' }),
  opusRow('gw-bedrock', 'global.anthropic.claude-opus-5-5', { identity_region: 'global' }),
  opusRow('gw-bedrock', 'us.anthropic.claude-opus-5-5', { identity_region: 'us' }),
];

test('one identity across Anthropic + region-free/global/au/us Bedrock rows is ONE item labelled "Claude Opus 5.5"', () => {
  const catalog = buildSessionModelCatalog({ providers: OPUS_PROVIDERS, models: OPUS_MODELS });
  const matching = catalog.models.filter(m => /opus-5/.test(m.model_id) || /opus-5/i.test(m.display_name));
  assert.equal(matching.length, 1, 'the direct row and every Bedrock row of the identity are one item');
  const model = matching[0];
  assert.equal(model.catalog_id, 'anthropic|claude-opus-5.5');
  assert.equal(model.model_id, 'claude-opus-5.5');
  assert.equal(model.display_name, 'Claude Opus 5.5', 'the item label is the identity display name');
  assert.equal(model.identity_id, OPUS_IDENTITY);
  assert.equal(model.identity_display_name, 'Claude Opus 5.5');
  assert.equal(model.route_count, 5, 'no route was dropped by the merge');
  assert.equal(model.routes.length, 5);
  assert.equal(catalog.counts.models, 1);
  assert.equal(catalog.counts.configured_routes, 5);
});

test('within the item, region-free routes come first, then global., then au./us. by registry_id', () => {
  const catalog = buildSessionModelCatalog({ providers: OPUS_PROVIDERS, models: OPUS_MODELS });
  const model = byCatalogId(catalog, 'anthropic|claude-opus-5.5');
  const order = model.routes.map(r => r.model_id);
  // Under the default auto policy the direct Anthropic route is the preferred
  // (region-free) route and the Bedrock gateway rows follow: region-free,
  // then global., then the rest by registry_id -- `au.` never before `global.`
  // or a region-free route of the same provider.
  const free = order.filter(id => !/^(au|us|eu|global|apac|ca|jp)\./.test(id));
  const globalIdx = order.indexOf('global.anthropic.claude-opus-5-5');
  const auIdx = order.indexOf('au.anthropic.claude-opus-5-5');
  const usIdx = order.indexOf('us.anthropic.claude-opus-5-5');
  const plainIdx = order.indexOf('anthropic.claude-opus-5-5');
  assert.ok(free.length >= 1, 'at least one region-free route is present');
  assert.ok(plainIdx !== -1 && globalIdx !== -1 && auIdx !== -1 && usIdx !== -1);
  assert.ok(plainIdx < globalIdx, 'the region-free Bedrock route precedes global.');
  assert.ok(globalIdx < auIdx, 'global. precedes au.');
  assert.ok(globalIdx < usIdx, 'global. precedes us.');
  for (const freeId of free) assert.ok(order.indexOf(freeId) < globalIdx, `region-free route ${freeId} precedes global.`);
  // `au.` is never first: the preferred (first) route is region-free.
  assert.ok(!/^(au|us)\./.test(order[0]), `the first route is not a regional profile (got ${order[0]})`);
  // The other-regions pair is ordered by registry_id (a-uw... u-s...): au. before us.
  assert.ok(auIdx < usIdx, 'au. and us. (both rank 2) fall back to registry_id order');
});

test('when every route of the identity is a gateway route, the ranker orders region-free, global., then the rest', () => {
  const providers = [OPUS_PROVIDERS[1]];
  const models = [
    opusRow('gw-bedrock', 'anthropic.claude-opus-5-5', { identity_region: '' }),
    opusRow('gw-bedrock', 'global.anthropic.claude-opus-5-5', { identity_region: 'global' }),
    opusRow('gw-bedrock', 'au.anthropic.claude-opus-5-5', { identity_region: 'au' }),
    opusRow('gw-bedrock', 'us.anthropic.claude-opus-5-5', { identity_region: 'us' }),
  ];
  const catalog = buildSessionModelCatalog({ providers, models });
  const model = byCatalogId(catalog, 'anthropic|claude-opus-5.5');
  assert.deepEqual(model.routes.map(r => r.model_id), [
    'anthropic.claude-opus-5-5', 'global.anthropic.claude-opus-5-5', 'au.anthropic.claude-opus-5-5', 'us.anthropic.claude-opus-5-5',
  ]);
});

test('rows with no identity keep exactly today\'s catalog key', () => {
  const providers = [
    { id: 'openai-default', name: 'OpenAI', type: 'openai', has_key: true },
    { id: 'anthropic-direct', name: 'Anthropic', type: 'anthropic', has_key: true },
  ];
  const models = [
    // No identity at all: the raw family canonicalization applies unchanged.
    { id: 'openai-default:gpt-5.6-terra', provider_id: 'openai-default', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', capabilities: ['chat', 'tools'], enabled: 1 },
    { id: 'openai-default:GLM 5p2', provider_id: 'openai-default', model_id: 'GLM 5p2', display_name: 'GLM 5p2', capabilities: ['chat', 'tools'], enabled: 1 },
    { id: 'anthropic-direct:claude-sonnet-4-6@default', provider_id: 'anthropic-direct', model_id: 'claude-sonnet-4-6@default', display_name: 'Claude Sonnet 4.6', capabilities: ['chat', 'tools'], enabled: 1 },
  ];
  const ids = buildSessionModelCatalog({ providers, models }).models.map(m => m.catalog_id).sort();
  // `GLM 5p2` on an openai provider keeps today's raw key: the zai decimal
  // canonicalization (glm-5.2) only fires when the row's own family is zai.
  assert.deepEqual(ids, ['anthropic|claude-sonnet-4-6', 'openai|GLM-5p2', 'openai|gpt-5.6-terra']);
});

test('a row whose identity maker differs from the family keeps exactly today\'s catalog key', () => {
  const providers = [
    { id: 'google-default', name: 'Google', type: 'google', has_key: true },
    { id: 'ollama-default', name: 'Ollama', type: 'ollama', has_key: true },
    { id: 'xai-direct', name: 'xAI', type: 'vertex-ai', has_key: true },
  ];
  const models = [
    // `xai/grok-4.3` on a google provider: family google, maker xai -> raw id key.
    { id: 'google-default:xai/grok-4.3', provider_id: 'google-default', model_id: 'xai/grok-4.3', display_name: 'Grok 4.3', capabilities: ['chat', 'tools'], enabled: 1, identity_id: 'xai/grok-4.3' },
    // `xai/grok-4.3` on a vertex-ai provider: family xai == maker -> identity key.
    { id: 'xai-direct:grok-4.3', provider_id: 'xai-direct', model_id: 'grok-4.3', display_name: 'Grok 4.3', capabilities: ['chat', 'tools'], enabled: 1, identity_id: 'xai/grok-4.3' },
    // `meta/llama2` on ollama: family ollama, maker meta -> raw id keys (two items, today's behavior).
    { id: 'ollama-default:llama2', provider_id: 'ollama-default', model_id: 'llama2', display_name: 'Llama 2', capabilities: ['chat', 'tools'], enabled: 1, identity_id: 'meta/llama2' },
    { id: 'ollama-default:llama2:70b', provider_id: 'ollama-default', model_id: 'llama2:70b', display_name: 'Llama 2 70B', capabilities: ['chat', 'tools'], enabled: 1, identity_id: 'meta/llama2' },
  ];
  const catalog = buildSessionModelCatalog({ providers, models });
  const ids = catalog.models.map(m => m.catalog_id).sort();
  assert.deepEqual(ids, ['google|xai/grok-4.3', 'ollama|llama2', 'ollama|llama2:70b', 'xai|grok-4.3']);
  // The vertex-ai row merged under the identity key, so it appears exactly once.
  assert.equal(catalog.models.filter(m => m.catalog_id === 'xai|grok-4.3').length, 1);
});

test('an identity group with no identity_display_name keeps the derived display name', () => {
  const providers = [{ id: 'anthropic-direct', name: 'Anthropic', type: 'anthropic', has_key: true }];
  // A registry row as it exists before the identity join lands its display
  // name: identity_id present, identity_display_name empty.
  const models = [{
    id: 'anthropic-direct:claude-opus-5-5', provider_id: 'anthropic-direct', model_id: 'claude-opus-5-5',
    display_name: 'Claude Opus 5.5', capabilities: ['chat', 'tools'], enabled: 1,
    identity_id: OPUS_IDENTITY, identity_display_name: '',
  }];
  const catalog = buildSessionModelCatalog({ providers, models });
  const model = byCatalogId(catalog, 'anthropic|claude-opus-5.5');
  assert.equal(model.display_name, 'Claude Opus 5.5', 'no identity display name -> today\'s derived label');
  assert.equal(model.identity_display_name, '');
});
