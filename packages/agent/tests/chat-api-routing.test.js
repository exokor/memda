'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  buildSmartRoutingCandidates,
  providerHasRuntimeAccess,
} = require('../http/chat-api');

function routingInventory({ providers, models }) {
  return {
    models,
    providers: new Map(providers.map((provider) => [provider.id, provider])),
  };
}

function withUnsetEnv(keys, fn) {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  try {
    return fn();
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('buildSmartRoutingCandidates starts with auto and then alternate providers', () => {
  const inventory = routingInventory({
    providers: [
      { id: 'anthropic-default', type: 'anthropic', enabled: 1, api_key_encrypted: 'test-key-anthropic' },
      { id: 'openai-default', type: 'openai', enabled: 1, api_key_encrypted: 'test-key-openai' },
      { id: 'deepseek-default', type: 'deepseek', enabled: 1, api_key_encrypted: 'test-key-deepseek' },
    ],
    models: [
      { id: 'anthropic-default:claude-haiku', provider_id: 'anthropic-default', model_id: 'claude-haiku-4-5-20251001', display_name: 'Claude Haiku', enabled: 1, speed_tier: 1 },
      { id: 'openai-default:gpt-5.4', provider_id: 'openai-default', model_id: 'gpt-5.4', display_name: 'GPT-5.4', enabled: 1, speed_tier: 2 },
      { id: 'deepseek-default:deepseek-v4-pro', provider_id: 'deepseek-default', model_id: 'deepseek-v4-pro', display_name: 'DeepSeek V4 Pro', enabled: 1, speed_tier: 2 },
    ],
  });

  const candidates = buildSmartRoutingCandidates(inventory, {
    currentProvider: 'anthropic',
    includeAutoFirst: true,
  });

  assert.strictEqual(candidates[0], null);
  assert.deepStrictEqual(candidates.slice(1), [
    'openai-default:gpt-5.4',
    'deepseek-default:deepseek-v4-pro',
  ]);
});

test('buildSmartRoutingCandidates tries an alternate current-provider model before cross-provider fallback', () => {
  const inventory = routingInventory({
    providers: [
      { id: 'deepseek-default', type: 'deepseek', enabled: 1, api_key_encrypted: 'test-key-deepseek' },
      { id: 'openai-default', type: 'openai', enabled: 1, api_key_encrypted: 'test-key-openai' },
      { id: 'google-default', type: 'google', enabled: 1, api_key_encrypted: 'test-key-google' },
    ],
    models: [
      { id: 'deepseek-default:deepseek-v4-flash', provider_id: 'deepseek-default', model_id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash', enabled: 1, speed_tier: 1 },
      { id: 'deepseek-default:deepseek-v4-pro', provider_id: 'deepseek-default', model_id: 'deepseek-v4-pro', display_name: 'DeepSeek V4 Pro', enabled: 1, speed_tier: 2 },
      { id: 'openai-default:gpt-5.5-pro', provider_id: 'openai-default', model_id: 'gpt-5.5-pro', display_name: 'GPT 5.5 Pro', enabled: 1, speed_tier: 2 },
      { id: 'google-default:gemini-2.5-pro', provider_id: 'google-default', model_id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro', enabled: 1, speed_tier: 2 },
    ],
  });

  const candidates = buildSmartRoutingCandidates(inventory, {
    currentProvider: 'deepseek',
    currentModel: 'deepseek-v4-flash',
    includeAutoFirst: true,
  });

  assert.deepStrictEqual(candidates.slice(0, 3), [
    null,
    'deepseek-default:deepseek-v4-pro',
    'openai-default:gpt-5.5-pro',
  ]);
});

test('buildSmartRoutingCandidates filters unconfigured cloud providers but keeps local providers', () => {
  withUnsetEnv(['OPENAI_API_KEY'], () => {
    const inventory = routingInventory({
      providers: [
        { id: 'openai-default', type: 'openai', enabled: 1, api_key_encrypted: null },
        { id: 'ollama-default', type: 'ollama', enabled: 1, api_key_encrypted: null },
      ],
      models: [
        { id: 'openai-default:gpt-5.4', provider_id: 'openai-default', model_id: 'gpt-5.4', display_name: 'GPT-5.4', enabled: 1 },
        { id: 'ollama-default:gemma', provider_id: 'ollama-default', model_id: 'gemma4:26b', display_name: 'Gemma', enabled: 1 },
      ],
    });

    assert.deepStrictEqual(buildSmartRoutingCandidates(inventory), ['ollama-default:gemma']);
  });
});

test('providerHasRuntimeAccess recognizes DeepSeek keys', () => {
  assert.strictEqual(providerHasRuntimeAccess({ type: 'deepseek', enabled: 1, api_key_encrypted: 'test-key-deepseek' }), true);
  withUnsetEnv(['DEEPSEEK_API_KEY'], () => {
    assert.strictEqual(providerHasRuntimeAccess({ type: 'deepseek', enabled: 1, api_key_encrypted: null }), false);
  });
});

test('providerHasRuntimeAccess recognizes Moonshot keys', () => {
  assert.strictEqual(providerHasRuntimeAccess({ type: 'moonshot', enabled: 1, api_key_encrypted: 'test-key-moonshot' }), true);
  withUnsetEnv(['MOONSHOT_API_KEY'], () => {
    assert.strictEqual(providerHasRuntimeAccess({ type: 'moonshot', enabled: 1, api_key_encrypted: null }), false);
  });
});

test('providerHasRuntimeAccess recognizes Z.AI keys', () => {
  assert.strictEqual(providerHasRuntimeAccess({ type: 'zai', enabled: 1, api_key_encrypted: 'test-key-zai' }), true);
  withUnsetEnv(['ZAI_API_KEY'], () => {
    assert.strictEqual(providerHasRuntimeAccess({ type: 'zai', enabled: 1, api_key_encrypted: null }), false);
  });
});

test('smart routing never offers a decide-only typesafe jev model', () => {
  const inventory = routingInventory({
    providers: [
      { id: 'typesafe-default', type: 'typesafe', enabled: 1, api_key_encrypted: 'test-key-typesafe' },
      { id: 'openai-default', type: 'openai', enabled: 1, api_key_encrypted: 'test-key-openai' },
    ],
    models: [
      { id: 'typesafe-default:jev-latest', provider_id: 'typesafe-default', model_id: 'jev-latest', display_name: 'jev', enabled: 1, speed_tier: 1 },
      { id: 'openai-default:gpt-5.5', provider_id: 'openai-default', model_id: 'gpt-5.5', display_name: 'GPT-5.5', enabled: 1, speed_tier: 2 },
    ],
  });
  const candidates = buildSmartRoutingCandidates(inventory, { currentProvider: 'typesafe' });
  assert.ok(candidates.length > 0);
  assert.equal(JSON.stringify(candidates).includes('jev'), false);
});

test('smart routing drops a Jev model catalogued under an openrouter row', () => {
  const inventory = routingInventory({
    providers: [
      { id: 'openrouter-int-x', type: 'openrouter', enabled: 1, api_key_encrypted: 'test-key-openrouter' },
      { id: 'openai-default', type: 'openai', enabled: 1, api_key_encrypted: 'test-key-openai' },
    ],
    models: [
      { id: 'openrouter-int-x:jev', provider_id: 'openrouter-int-x', model_id: 'typesafe/jev-1.13', display_name: 'Jev', enabled: 1, speed_tier: 1 },
      { id: 'openrouter-int-x:gpt', provider_id: 'openrouter-int-x', model_id: 'openai/gpt-x', display_name: 'GPT X', enabled: 1, speed_tier: 2 },
      { id: 'openai-default:gpt-5.5', provider_id: 'openai-default', model_id: 'gpt-5.5', display_name: 'GPT-5.5', enabled: 1, speed_tier: 2 },
    ],
  });
  const candidates = buildSmartRoutingCandidates(inventory, { currentProvider: 'openrouter' });
  const flat = JSON.stringify(candidates);
  assert.ok(flat.includes('openrouter-int-x:gpt'), 'the non-Jev openrouter model is still offered');
  assert.equal(flat.includes('jev'), false, 'the Jev identity never becomes a candidate');
});

test('smart routing keeps a direct openrouter row whose model is not decide-only', () => {
  const inventory = routingInventory({
    providers: [
      { id: 'openrouter-direct', type: 'openai-compatible-openrouter', enabled: 1, api_key_encrypted: 'test-key-openrouter' },
      { id: 'openrouter-jev', type: 'openrouter', enabled: 1, api_key_encrypted: 'test-key-openrouter' },
    ],
    models: [
      { id: 'openrouter-direct:router', provider_id: 'openrouter-direct', model_id: 'typesafe/jev-router', display_name: 'Jev Router', enabled: 1, speed_tier: 1 },
      { id: 'openrouter-jev:jev', provider_id: 'openrouter-jev', model_id: '~typesafe/jev-latest', display_name: 'Jev', enabled: 1, speed_tier: 1 },
    ],
  });
  const candidates = buildSmartRoutingCandidates(inventory, { currentProvider: 'openai' });
  const flat = JSON.stringify(candidates);
  assert.ok(flat.includes('openrouter-direct:router'), 'the chat product is still offered');
  assert.equal(flat.includes('openrouter-jev:jev'), false, 'the decide-only alias is dropped');
});
