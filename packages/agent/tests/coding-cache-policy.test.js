'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyPromptCache,
  normalizeProviderFamily,
  cacheMetricsFromUsage,
  flattenSystemPrompt,
} = require('../llm/cache-policy');

test('applyPromptCache sets OpenAI prompt_cache_key and leaves unknown providers alone', () => {
  assert.equal(applyPromptCache({ model: 'gpt' }, 'openai', 'session-1').prompt_cache_key, 'session-1');
  assert.deepEqual(applyPromptCache({ model: 'local' }, 'ollama', 's'), { model: 'local' });
});

test('applyPromptCache delegates Anthropic caching adapter', () => {
  const out = applyPromptCache({ messages: [] }, 'anthropic', 's', {
    applyAnthropicPromptCaching: (params) => ({ ...params, touched: true }),
  });
  assert.equal(out.touched, true);
});

test('cacheMetricsFromUsage handles provider omissions', () => {
  assert.deepEqual(cacheMetricsFromUsage({}), { cachedInputTokens: 0, freshInputTokens: 0, hitRate: null });
  assert.equal(cacheMetricsFromUsage({ input_tokens: 80, cache_read_input_tokens: 20 }).hitRate, 0.2);
  assert.deepEqual(cacheMetricsFromUsage({ input: 100, cacheRead: 80 }), {
    cachedInputTokens: 80,
    freshInputTokens: 20,
    hitRate: 0.8,
  });
  assert.equal(normalizeProviderFamily('openrouter'), 'openrouter');
});

test('flattenSystemPrompt preserves provider-safe text for structured cache boundaries', () => {
  const system = [
    { type: 'text', text: 'Stable policy', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'Retrieved context' },
  ];
  assert.equal(flattenSystemPrompt(system), 'Stable policy\n\nRetrieved context');
  assert.equal(flattenSystemPrompt('Already a string'), 'Already a string');
});
