'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const {
  complexityToModelTier,
  isCritical,
  selectModelForTier,
  selectWorkerModel,
  DEFAULT_TIER_MODELS,
} = require('../evaluation/tier-selector');

describe('complexityToModelTier', () => {
  it('maps simple to fast', () => {
    assert.strictEqual(complexityToModelTier('simple'), 'fast');
  });

  it('maps moderate to balanced', () => {
    assert.strictEqual(complexityToModelTier('moderate'), 'balanced');
  });

  it('maps complex to quality', () => {
    assert.strictEqual(complexityToModelTier('complex'), 'quality');
  });

  it('maps critical to quality', () => {
    assert.strictEqual(complexityToModelTier('critical'), 'quality');
  });

  it('returns balanced as fallback for unknown tiers', () => {
    assert.strictEqual(complexityToModelTier('unknown'), 'balanced');
  });
});

describe('isCritical', () => {
  it('returns true for critical', () => {
    assert.strictEqual(isCritical('critical'), true);
  });

  it('returns false for complex', () => {
    assert.strictEqual(isCritical('complex'), false);
  });
});

describe('selectModelForTier', () => {
  it('returns correct anthropic fast model', () => {
    assert.strictEqual(selectModelForTier('fast', 'anthropic'), 'claude-haiku-4-5-20251001');
  });

  it('returns correct openai balanced model', () => {
    assert.strictEqual(selectModelForTier('balanced', 'openai'), 'gpt-5.4');
  });

  it('returns correct ollama quality model', () => {
    assert.strictEqual(selectModelForTier('quality', 'ollama'), 'gemma4:26b');
  });

  it('returns E4B Ollama model for fast tier', () => {
    assert.strictEqual(selectModelForTier('fast', 'ollama'), 'gemma4:e4b');
  });

  it('returns correct deepseek balanced model', () => {
    assert.strictEqual(selectModelForTier('balanced', 'deepseek'), 'deepseek-v4-pro');
  });

  it('returns correct moonshot balanced model', () => {
    assert.strictEqual(selectModelForTier('balanced', 'moonshot'), 'kimi-k2.6');
  });

  it('falls back to anthropic for unknown provider', () => {
    assert.strictEqual(selectModelForTier('fast', 'unknown-provider'), 'claude-haiku-4-5-20251001');
  });

  describe('tier env vars are ignored', () => {
    const names = ['MEMDA_MODEL_FAST', 'MEMDA_MODEL_BALANCED', 'MEMDA_MODEL_QUALITY'];
    let saved;

    beforeEach(() => {
      saved = {};
      for (const name of names) {
        saved[name] = process.env[name];
        process.env[name] = 'my-custom-model';
      }
    });

    afterEach(() => {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    });

    it('selectModelForTier returns the tier table model, not the env var', () => {
      assert.strictEqual(selectModelForTier('fast', 'anthropic'), 'claude-haiku-4-5-20251001');
      assert.strictEqual(selectModelForTier('balanced', 'anthropic'), 'claude-sonnet-4-6');
      assert.strictEqual(selectModelForTier('quality', 'anthropic'), 'claude-opus-4-7');
    });
  });
});

describe('selectWorkerModel', () => {
  it('returns correct structure with all required fields', () => {
    const complexityResult = { tier: 'simple' };
    const availableProviders = [{ providerType: 'anthropic' }];
    const result = selectWorkerModel(complexityResult, availableProviders);

    assert.strictEqual(typeof result.model, 'string');
    assert.strictEqual(typeof result.providerType, 'string');
    assert.strictEqual(typeof result.modelTier, 'string');
    assert.strictEqual(typeof result.isCritical, 'boolean');

    assert.strictEqual(result.model, 'claude-haiku-4-5-20251001');
    assert.strictEqual(result.providerType, 'anthropic');
    assert.strictEqual(result.modelTier, 'fast');
    assert.strictEqual(result.isCritical, false);
  });
});

describe('assessComplexity integration', () => {
  it('includes modelTier in output', () => {
    const { assessComplexity } = require('../evaluation/complexity');
    const result = assessComplexity({ content: 'hello' });
    assert.strictEqual(result.modelTier, 'fast');
  });
});
