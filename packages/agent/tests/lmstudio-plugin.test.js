'use strict';

const test = require('node:test');
const assert = require('node:assert');

const providerRegistry = require('../llm/registry');

test.beforeEach(() => {
  providerRegistry._resetForTest();
});

test('lmstudio: discovered by provider registry', () => {
  providerRegistry.bootstrap({ scanNpm: false });
  assert.ok(providerRegistry.has('lmstudio'));
  const entry = providerRegistry.get('lmstudio');
  assert.strictEqual(entry.manifest.kind, 'provider');
  assert.strictEqual(entry.manifest.label, 'LM Studio (local)');
  assert.strictEqual(typeof entry.factory, 'function');
});

test('lmstudio: createProvider returns OpenAI-compatible client with overridden type', () => {
  providerRegistry.bootstrap({ scanNpm: false });
  const p = providerRegistry.createProvider('lmstudio', { baseUrl: 'http://localhost:9999/v1' });
  assert.ok(p);
  assert.strictEqual(p.type, 'lmstudio');
  assert.strictEqual(p.baseUrl, 'http://localhost:9999/v1');
  assert.strictEqual(typeof p.chat, 'function');
});

test('lmstudio: defaults baseUrl to localhost:1234/v1', () => {
  const { createLmStudioProvider, DEFAULT_BASE_URL } = require('../llm/lmstudio');
  const orig = process.env.LMSTUDIO_BASE_URL;
  delete process.env.LMSTUDIO_BASE_URL;
  try {
    const p = createLmStudioProvider();
    assert.strictEqual(p.baseUrl, DEFAULT_BASE_URL);
    assert.strictEqual(DEFAULT_BASE_URL, 'http://localhost:1234/v1');
  } finally {
    if (orig !== undefined) process.env.LMSTUDIO_BASE_URL = orig;
  }
});

test('lmstudio: respects LMSTUDIO_BASE_URL env override', () => {
  const { createLmStudioProvider } = require('../llm/lmstudio');
  const orig = process.env.LMSTUDIO_BASE_URL;
  process.env.LMSTUDIO_BASE_URL = 'http://example.com:5555/v1';
  try {
    const p = createLmStudioProvider();
    assert.strictEqual(p.baseUrl, 'http://example.com:5555/v1');
  } finally {
    if (orig === undefined) delete process.env.LMSTUDIO_BASE_URL;
    else process.env.LMSTUDIO_BASE_URL = orig;
  }
});

test('lmstudio: empty modelPrefixes (tag-style names like ollama/mlx)', () => {
  providerRegistry.bootstrap({ scanNpm: false });
  const entry = providerRegistry.get('lmstudio');
  assert.deepStrictEqual(entry.manifest.modelPrefixes, []);
  // detectProviderForModel should NOT claim arbitrary names for lmstudio
  assert.strictEqual(providerRegistry.detectProviderForModel('claude-haiku'), 'anthropic');
  assert.strictEqual(providerRegistry.detectProviderForModel('lmstudio:llama3'), null);
});

test('provider registry now ships 12 providers (lmstudio + claude-cli + codex-cli + deepseek + moonshot + z.ai + typesafe)', () => {
  providerRegistry.bootstrap({ scanNpm: false });
  const ids = providerRegistry.ids().sort();
  assert.deepStrictEqual(ids, ['anthropic', 'claude-cli', 'codex-cli', 'deepseek', 'google', 'lmstudio', 'mlx', 'moonshot', 'ollama', 'openai', 'typesafe', 'zai']);
});
