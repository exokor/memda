'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  codingCapabilityReason,
  listCodingModelAvailability,
  normalizeCapabilities,
  normalizeCodingModel,
  providerRuntimeForAvailability,
} = require('../llm/coding-availability');
const { recordPermanentFailure, deriveConfigFingerprint } = require('../llm/negative-cache');

function fakeBrain() {
  const kv = new Map();
  return {
    getKv(key) { return kv.get(key) || ''; },
    setKv(key, value) { kv.set(key, value); },
  };
}

test('coding availability rejects non-coding provider model families', () => {
  assert.equal(codingCapabilityReason(
    { id: 'sora-2', name: 'Sora 2', capabilities: ['chat', 'tools'] },
    'openai'
  ).ok, false);
  assert.equal(codingCapabilityReason(
    { id: 'text-embedding-3-large', capabilities: ['chat', 'tools'] },
    'openai'
  ).ok, false);
  assert.equal(codingCapabilityReason(
    { id: 'claude-sonnet-4-6', capabilities: { tools: true, streaming: true } },
    'anthropic'
  ).ok, true);
  assert.equal(codingCapabilityReason(
    { id: 'gpt-5.5', capabilities: ['chat', 'tools', 'code'] },
    'openai'
  ).ok, true);
  assert.equal(codingCapabilityReason(
    { id: 'kimi-k2.6', capabilities: ['chat', 'tools', 'code'] },
    'moonshot'
  ).ok, true);
  assert.equal(codingCapabilityReason(
    { id: 'deepseek-v4-pro', capabilities: ['chat', 'tools', 'code'] },
    'moonshot'
  ).ok, false);
});

test('normalizeCapabilities handles array, object, string, and tool aliases', () => {
  assert.deepEqual(normalizeCapabilities(['chat', 'tool_calls'], 'openai'), ['chat', 'tool_calls', 'tools']);
  assert.deepEqual(normalizeCapabilities({ tools: true, vision: false }, 'anthropic'), ['chat', 'tools']);
  assert.deepEqual(normalizeCapabilities('["chat","tools"]', 'openai'), ['chat', 'tools']);
});

test('providerRuntimeForAvailability skips subscription CLI auth for coding picker', () => {
  const runtime = providerRuntimeForAvailability({
    id: 'openai-default',
    type: 'openai',
    auth_method: 'codex_cli',
  });
  assert.equal(runtime.skip, true);
  assert.equal(runtime.status, 'unsupported_auth_method');
});

test('listCodingModelAvailability returns only live coding-capable models', async () => {
  const providers = [
    { id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: 1, auth_method: 'api_key' },
    { id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: 1, auth_method: 'claude_cli' },
    { id: 'ollama-default', name: 'Ollama', type: 'ollama', enabled: 1, auth_method: 'api_key' },
  ];
  const rows = {
    'openai-default': { ...providers[0], api_key_encrypted: 'live-test-key' },
    'anthropic-default': providers[1],
    'ollama-default': providers[2],
  };
  const result = await listCodingModelAvailability({
    providers,
    getProviderWithKey: (id) => rows[id],
    now: () => new Date('2026-05-02T12:00:00.000Z'),
    createClient: (type, config) => {
      if (type === 'openai') {
        assert.equal(config.apiKey, 'live-test-key');
        return {
          async listModels(options) {
            assert.equal(options.exact, true);
            return [
              { id: 'gpt-5.5', name: 'GPT-5.5', capabilities: ['chat', 'tools', 'code'] },
              { id: 'sora-2', name: 'Sora 2', capabilities: ['chat', 'tools'] },
              { id: 'gpt-image-1', name: 'GPT Image', capabilities: ['chat', 'tools'] },
            ];
          },
        };
      }
      if (type === 'ollama') {
        return {
          async isAvailable() { return true; },
          async listModels() {
            return [
              { id: 'qwen2.5-coder:32b', name: 'qwen2.5-coder:32b', capabilities: ['chat', 'code', 'tools'] },
              { id: 'nomic-embed-text', name: 'nomic-embed-text', capabilities: ['embedding'] },
            ];
          },
        };
      }
      throw new Error('unexpected client type ' + type);
    },
  });

  assert.deepEqual(result.models.map((model) => model.id).sort(), [
    'ollama-default:qwen2.5-coder:32b',
    'openai-default:gpt-5.5',
  ]);
  const anthropic = result.providers.find((provider) => provider.id === 'anthropic-default');
  assert.equal(anthropic.status, 'unsupported_auth_method');
  assert.match(anthropic.error, /CLI-backed/);
});

// The model-availability/catalog producer must consult the negative
// cache (negative-cache.js) so a permanently-blocked model comes back
// coding_capable:false with a human-actionable coding_reason, instead of
// staying selectable until a turn is spent discovering the block live.
test('normalizeCodingModel marks a negative-cache-blocked model coding_capable:false with the remediation text', () => {
  const brain = fakeBrain();
  const provider = { id: 'anthropic-default', type: 'anthropic', name: 'Anthropic' };
  const model = { id: 'claude-fable-5', name: 'Claude Fable 5', capabilities: ['chat', 'tools'] };
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  const recorded = recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'Anthropic (claude-fable-5): This model requires 30-day data retention, which is '
      + 'not enabled for this workspace. Enable it in Console > Settings > Workspaces > Privacy '
      + 'controls, or pick a different model in Setup.',
    configFingerprint: fp,
    brain,
  });
  assert.equal(recorded, true);

  const generatedAt = '2026-08-05T00:00:00.000Z';
  const blocked = normalizeCodingModel(model, provider, generatedAt, { brain });
  assert.equal(blocked.coding_capable, false);
  assert.match(blocked.coding_reason, /Console > Settings > Workspaces > Privacy controls/);
  // The rest of the shape is untouched by the block.
  assert.equal(blocked.id, 'anthropic-default:claude-fable-5');
  assert.equal(blocked.available, true);

  // A structurally identical model on the SAME provider with no negative-cache
  // entry of its own must be completely unaffected — this is the regression
  // risk this change calls out explicitly.
  const sibling = { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', capabilities: ['chat', 'tools'] };
  const unblocked = normalizeCodingModel(sibling, provider, generatedAt, { brain });
  assert.equal(unblocked.coding_capable, true);
  assert.equal(unblocked.coding_reason, 'chat+tools');
});

test('normalizeCodingModel with no negative-cache entry is byte-for-byte identical to the pre-negative-cache shape', () => {
  const provider = { id: 'openai-default', type: 'openai', name: 'OpenAI' };
  const model = { id: 'gpt-5.5', name: 'GPT-5.5', capabilities: ['chat', 'tools', 'code'] };
  const generatedAt = '2026-08-05T00:00:00.000Z';
  const brain = fakeBrain(); // present, but empty — no entry for this or any model
  const result = normalizeCodingModel(model, provider, generatedAt, { brain });
  assert.deepEqual(result, {
    id: 'openai-default:gpt-5.5',
    provider_id: 'openai-default',
    provider_type: 'openai',
    provider_name: 'OpenAI',
    model_id: 'gpt-5.5',
    display_name: 'GPT-5.5',
    capabilities: ['chat', 'code', 'tools'],
    max_context_tokens: null,
    max_output_tokens: null,
    size: null,
    enabled: 1,
    available: true,
    coding_capable: true,
    coding_reason: 'chat+tools',
    source: 'live',
    last_seen_at: generatedAt,
  });
});

test('negative-cache lookup degrades to not-blocked (never throws) when the brain is unavailable', () => {
  const provider = { id: 'openai-default', type: 'openai', name: 'OpenAI' };
  const model = { id: 'gpt-5.5', name: 'GPT-5.5', capabilities: ['chat', 'tools', 'code'] };
  // No negativeCacheOpts at all: this exercises the real './brain' singleton,
  // which is uninitialized in this test process — proving a KV read failure
  // degrades to "not blocked" instead of throwing out of the catalog builder.
  assert.doesNotThrow(() => {
    const result = normalizeCodingModel(model, provider, '2026-08-05T00:00:00.000Z');
    assert.equal(result.coding_capable, true);
  });
});

test('listCodingModelAvailability keeps a negative-cache-blocked model listed, not filtered out, with coding_capable:false', async () => {
  const brain = fakeBrain();
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'This model requires 30-day data retention. Enable it in Console > Settings > '
      + 'Workspaces > Privacy controls, or pick a different model in Setup.',
    configFingerprint: fp,
    brain,
  });

  const providers = [
    { id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: 1, auth_method: 'api_key' },
  ];
  const result = await listCodingModelAvailability({
    providers,
    negativeCacheOpts: { brain },
    now: () => new Date('2026-08-05T00:00:00.000Z'),
    createClient: () => ({
      async listModels() {
        return [{ id: 'claude-fable-5', name: 'Claude Fable 5', capabilities: ['chat', 'tools'] }];
      },
    }),
  });

  assert.equal(result.models.length, 1, 'the blocked model must still be listed, not dropped');
  assert.equal(result.models[0].coding_capable, false);
  assert.match(result.models[0].coding_reason, /Privacy controls/);
  const providerRow = result.providers.find((row) => row.id === 'anthropic-default');
  assert.equal(providerRow.status, 'available');
  assert.equal(providerRow.coding_count, 1);
});

test('decide-only jev models are never coding capable, even if tagged chat+tools', () => {
  for (const capabilities of [['decide'], ['chat', 'tools', 'decide']]) {
    const verdict = codingCapabilityReason({ id: 'jev-latest', capabilities }, 'typesafe');
    assert.equal(verdict.ok, false);
  }
});

test('a Jev model on an openrouter row is refused as decide-only, whatever its capabilities say', () => {
  assert.deepStrictEqual(
    codingCapabilityReason({ id: 'typesafe/jev-1.13', capabilities: ['chat', 'tools'] }, 'openrouter'),
    { ok: false, reason: 'decide-only model' });
  assert.deepStrictEqual(
    codingCapabilityReason({ id: '~typesafe/jev-latest', capabilities: ['chat', 'tools'] }, 'openai-compatible-openrouter'),
    { ok: false, reason: 'decide-only model' });
  // typesafe/jev-router is a chat product and every other model is unchanged.
  assert.deepStrictEqual(
    codingCapabilityReason({ id: 'typesafe/jev-router', capabilities: ['chat', 'tools'] }, 'openrouter'),
    { ok: true, reason: 'chat+tools' });
  assert.deepStrictEqual(
    codingCapabilityReason({ id: 'anthropic/claude-x', capabilities: ['chat', 'tools'] }, 'openrouter'),
    { ok: true, reason: 'chat+tools' });
});
