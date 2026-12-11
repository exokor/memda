const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { chooseDetectedProviderInstance } = require('../api-memda');

function mockBrain(rows, keyedIds = []) {
  const keyed = new Set(keyedIds);
  return {
    listModelProviders() {
      return rows;
    },
    getModelProviderWithKey(id) {
      const row = rows.find((provider) => provider.id === id);
      return row ? { ...row, api_key_encrypted: keyed.has(id) ? 'stored-key' : null } : null;
    },
  };
}

describe('detected provider registration', () => {
  it('reuses an existing keyed provider instead of creating another auto row', () => {
    const brain = mockBrain([
      { id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: 1 },
      { id: 'openai-auto', name: 'OpenAI', type: 'openai', enabled: 1 },
      { id: 'openai-env', name: 'openai (auto-detected)', type: 'openai', enabled: 1 },
    ], ['openai-auto', 'openai-env']);

    assert.equal(chooseDetectedProviderInstance(brain, 'openai').id, 'openai-auto');
  });

  it('falls back to the canonical default row when no existing instance has a key', () => {
    const brain = mockBrain([
      { id: 'openai-auto', name: 'OpenAI', type: 'openai', enabled: 1 },
      { id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: 1 },
    ]);

    assert.equal(chooseDetectedProviderInstance(brain, 'openai').id, 'openai-default');
  });

  it('returns null when the provider type is not registered yet', () => {
    const brain = mockBrain([
      { id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: 1 },
    ]);

    assert.equal(chooseDetectedProviderInstance(brain, 'openai'), null);
  });
});
