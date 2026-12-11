'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveMemdaDefaultModelSelection } = require('../lib/memda-default-model');

function fakeBrain(values) {
  return {
    getKv(key) {
      return values[key] || '';
    },
  };
}

test('Memda sessions inherit the configured default provider and model', () => {
  const result = resolveMemdaDefaultModelSelection({
    brain: fakeBrain({
      memda_provider: 'anthropic',
      memda_model: 'claude-haiku-4-5-20251001',
    }),
  });

  assert.deepEqual(result, {
    model_id: 'claude-haiku-4-5-20251001',
    model_provider: 'anthropic',
  });
});

test('Memda session default prefers provider-specific model setting', () => {
  const result = resolveMemdaDefaultModelSelection({
    brain: fakeBrain({
      memda_provider: 'deepseek',
      memda_model: 'claude-haiku-4-5-20251001',
      memda_model_deepseek: 'deepseek-v4-pro',
    }),
  });

  assert.deepEqual(result, {
    model_id: 'deepseek-v4-pro',
    model_provider: 'deepseek',
  });
});

test('Memda session default falls back to provider manifest model', () => {
  const result = resolveMemdaDefaultModelSelection({
    brain: fakeBrain({ memda_provider: 'openai' }),
    providerRegistry: {
      ensureBootstrapped() {},
      getDefaultModel(provider) {
        return provider === 'openai' ? 'gpt-5.5' : '';
      },
    },
  });

  assert.deepEqual(result, {
    model_id: 'gpt-5.5',
    model_provider: 'openai',
  });
});

test('Memda session default falls back to Moonshot provider manifest model', () => {
  const result = resolveMemdaDefaultModelSelection({
    brain: fakeBrain({ memda_provider: 'moonshot' }),
    providerRegistry: {
      ensureBootstrapped() {},
      getDefaultModel(provider) {
        return provider === 'moonshot' ? 'kimi-k2.6' : '';
      },
    },
  });

  assert.deepEqual(result, {
    model_id: 'kimi-k2.6',
    model_provider: 'moonshot',
  });
});

test('MEMDA_MODEL / MEMDA_PROVIDER in the environment never choose the default', () => {
  const env = { MEMDA_MODEL: 'x', MEMDA_PROVIDER: 'openai' };
  const withBrain = resolveMemdaDefaultModelSelection({
    env,
    brain: fakeBrain({ memda_provider: 'anthropic', memda_model: 'y' }),
  });
  assert.deepEqual(withBrain, { model_id: 'y', model_provider: 'anthropic' });

  const noBrain = resolveMemdaDefaultModelSelection({
    env,
    providerRegistry: { ensureBootstrapped() {}, getDefaultModel: (p) => `${p}-registry-default` },
  });
  assert.deepEqual(noBrain, { model_id: 'anthropic-registry-default', model_provider: 'anthropic' });
});
