'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  PROVIDER_CAPABILITY_HINTS,
  providerSupports,
  resolveCapability,
} = require('../chat/capability-resolver');

describe('providerSupports', () => {
  it('Anthropic supports vision but not audio', () => {
    assert.equal(providerSupports('anthropic', 'vision'), true);
    assert.equal(providerSupports('anthropic', 'audio'), false);
  });

  it('OpenAI supports both vision and audio', () => {
    assert.equal(providerSupports('openai', 'vision'), true);
    assert.equal(providerSupports('openai', 'audio'), true);
    assert.equal(providerSupports('openai', 'pdf'), false);
  });

  it('Moonshot/Kimi supports vision but not audio', () => {
    assert.equal(providerSupports('moonshot', 'vision'), true);
    assert.equal(providerSupports('moonshot', 'audio'), false);
    assert.equal(providerSupports('moonshot', 'pdf'), false);
  });

  it('Z.AI supports vision and audio but is not treated as native PDF chat yet', () => {
    assert.equal(providerSupports('zai', 'vision'), true);
    assert.equal(providerSupports('zai', 'audio'), true);
    assert.equal(providerSupports('zai', 'pdf'), false);
  });

  it('Ollama and MLX support neither', () => {
    assert.equal(providerSupports('ollama', 'vision'), false);
    assert.equal(providerSupports('ollama', 'audio'), false);
    assert.equal(providerSupports('mlx', 'vision'), false);
    assert.equal(providerSupports('mlx', 'audio'), false);
  });

  it('returns false for unknown provider types', () => {
    assert.equal(providerSupports('made-up', 'vision'), false);
  });
});

describe('resolveCapability', () => {
  const ALL_PROVIDERS = [
    { providerType: 'anthropic', providerId: 'anthropic-default' },
    { providerType: 'openai',    providerId: 'openai-default' },
    { providerType: 'google',    providerId: 'google-default' },
    { providerType: 'moonshot',  providerId: 'moonshot-default' },
    { providerType: 'ollama',    providerId: 'ollama-local' },
  ];

  it('ok=true when no capabilities needed', () => {
    const r = resolveCapability(new Set(), 'ollama', ALL_PROVIDERS);
    assert.equal(r.ok, true);
    assert.deepEqual(r.missing, []);
    assert.deepEqual(r.alternatives, []);
  });

  it('ok=true when current provider supports all needed', () => {
    const r = resolveCapability(new Set(['vision']), 'anthropic', ALL_PROVIDERS);
    assert.equal(r.ok, true);
    assert.deepEqual(r.missing, []);
  });

  it('ok=false with alternatives when current lacks but others have it', () => {
    const r = resolveCapability(new Set(['vision']), 'ollama', ALL_PROVIDERS);
    assert.equal(r.ok, false);
    assert.deepEqual(r.missing, ['vision']);
    const types = r.alternatives.map(a => a.providerType).sort();
    assert.deepEqual(types, ['anthropic', 'google', 'moonshot', 'openai']);
    // alternatives include label + capabilities the alt covers
    for (const a of r.alternatives) {
      assert.ok(a.label);
      assert.ok(Array.isArray(a.capabilities));
      assert.ok(a.capabilities.includes('vision'));
    }
  });

  it('audio: only OpenAI + Google qualify (no Anthropic or Moonshot)', () => {
    const r = resolveCapability(new Set(['audio']), 'ollama', ALL_PROVIDERS);
    const types = r.alternatives.map(a => a.providerType).sort();
    assert.deepEqual(types, ['google', 'openai']);
    assert.ok(!types.includes('anthropic'), 'Anthropic should NOT be a fallback for audio');
    assert.ok(!types.includes('moonshot'), 'Moonshot should NOT be a fallback for audio');
  });

  it('audio + vision: only providers that support BOTH qualify', () => {
    const r = resolveCapability(new Set(['vision', 'audio']), 'ollama', ALL_PROVIDERS);
    const types = r.alternatives.map(a => a.providerType).sort();
    // Anthropic is filtered out (no audio); Ollama is current (skipped).
    assert.deepEqual(types, ['google', 'openai']);
  });

  it('pdf fallback only includes providers with native PDF document support', () => {
    const r = resolveCapability(new Set(['pdf']), 'openai', ALL_PROVIDERS);
    assert.equal(r.ok, false);
    const types = r.alternatives.map(a => a.providerType).sort();
    assert.deepEqual(types, ['anthropic', 'google']);
  });

  it('ok=false with empty alternatives when nothing capable is configured', () => {
    const r = resolveCapability(new Set(['audio']), 'ollama', [
      { providerType: 'ollama', providerId: 'ollama-1' },
      { providerType: 'mlx',    providerId: 'mlx-1' },
    ]);
    assert.equal(r.ok, false);
    assert.deepEqual(r.alternatives, []);
  });

  it('skips current provider type from alternatives even if listed twice', () => {
    const r = resolveCapability(new Set(['vision']), 'anthropic', [
      { providerType: 'anthropic', providerId: 'anthropic-1' },
      { providerType: 'anthropic', providerId: 'anthropic-2' },
      { providerType: 'openai',    providerId: 'openai-1' },
    ]);
    assert.equal(r.ok, true); // current supports vision
    assert.deepEqual(r.missing, []);
  });

  it('dedupes alternatives by providerType', () => {
    const r = resolveCapability(new Set(['vision']), 'ollama', [
      { providerType: 'openai', providerId: 'openai-1' },
      { providerType: 'openai', providerId: 'openai-2' },
      { providerType: 'openai', providerId: 'openai-3' },
    ]);
    assert.equal(r.alternatives.length, 1);
    assert.equal(r.alternatives[0].providerType, 'openai');
  });

  it('PROVIDER_CAPABILITY_HINTS exposes a label per provider for UI', () => {
    for (const [k, v] of Object.entries(PROVIDER_CAPABILITY_HINTS)) {
      assert.ok(v.label, `provider ${k} missing label`);
      assert.equal(typeof v.vision, 'boolean');
      assert.equal(typeof v.pdf, 'boolean');
      assert.equal(typeof v.audio, 'boolean');
    }
  });
});
