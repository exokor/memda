'use strict';

const test = require('node:test');
const assert = require('node:assert');

const providerRegistry = require('../llm/registry');
const diagnostics = require('../plugins/diagnostics');
const { run: runRuntimeExecution, withRuntimeExecutionSignal } = require('../lib/runtime-execution-context');

test.beforeEach(() => {
  providerRegistry._resetForTest();
  diagnostics.clearDiagnostics();
});

test('bootstrap: discovers all 11 bundled provider manifests', () => {
  providerRegistry.bootstrap();
  const ids = providerRegistry.ids().sort();
  // lmstudio was added for the OpenAI-compatible local server path.
  // claude-cli was added for the Anthropic auth_method=claude_cli path.
  // codex-cli was added for the OpenAI auth_method=codex_cli path.
  // deepseek was added for the V4 chat + deep-thinking models.
  // moonshot was added for Kimi OpenAI-compatible chat/tool models.
  // zai was added for Z.AI GLM OpenAI-compatible chat/tool models.
  assert.deepStrictEqual(ids, ['anthropic', 'claude-cli', 'codex-cli', 'deepseek', 'google', 'lmstudio', 'mlx', 'moonshot', 'ollama', 'openai', 'typesafe', 'zai']);
});

test('bootstrap: each registered entry has factory + manifest', () => {
  providerRegistry.bootstrap();
  for (const id of ['anthropic', 'openai', 'google', 'ollama', 'mlx']) {
    const entry = providerRegistry.get(id);
    assert.ok(entry, `entry ${id} present`);
    assert.strictEqual(entry.manifest.kind, 'provider');
    assert.strictEqual(typeof entry.factory, 'function');
  }
});

test('bootstrap: anthropic entry has envFactory (createAnthropicFromEnv)', () => {
  providerRegistry.bootstrap();
  const anth = providerRegistry.get('anthropic');
  assert.strictEqual(typeof anth.envFactory, 'function');
});

test('bootstrap: providers without envFactoryExport have envFactory undefined', () => {
  providerRegistry.bootstrap();
  // openai/google/ollama/mlx have no envFactoryExport in their manifests
  const oai = providerRegistry.get('openai');
  assert.strictEqual(oai.envFactory, undefined);
});

test('getDefaultModel: returns manifest defaultModel', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.getDefaultModel('anthropic'), 'claude-haiku-4-5-20251001');
  assert.strictEqual(providerRegistry.getDefaultModel('openai'), 'gpt-5.5');
  assert.strictEqual(providerRegistry.getDefaultModel('google'), 'gemini-2.5-flash');
  assert.strictEqual(providerRegistry.getDefaultModel('moonshot'), 'kimi-k2.6');
  assert.strictEqual(providerRegistry.getDefaultModel('zai'), 'glm-5.2');
  assert.strictEqual(providerRegistry.getDefaultModel('typesafe'), 'jev-latest');
  assert.strictEqual(providerRegistry.detectProviderForModel('jev-1.13'), 'typesafe');
  assert.strictEqual(providerRegistry.getDefaultModel('ollama'), 'gemma4:e4b');
  assert.strictEqual(providerRegistry.getDefaultModel('mlx'), 'llama3.1:8b');
});

test('modelMatchesProvider: codex-cli accepts its supported GPT subscription model aliases', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.modelMatchesProvider('gpt-5.3-codex', 'openai'), true);
  assert.strictEqual(providerRegistry.modelMatchesProvider('gpt-5.3-codex', 'codex-cli'), false);
  assert.strictEqual(providerRegistry.modelMatchesProvider('gpt-5.4-mini', 'codex-cli'), true);
  assert.strictEqual(providerRegistry.modelMatchesProvider('gpt-5.3-chat-latest', 'codex-cli'), false);
});

test('bootstrap: Ollama advertises tool support for local coding-agent models', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.get('ollama').manifest.capabilities.tools, true);
});

test('detectProviderForModel: maps model name to provider id via prefix', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.detectProviderForModel('claude-opus-4-7'), 'anthropic');
  assert.strictEqual(providerRegistry.detectProviderForModel('gpt-4o'), 'openai');
  assert.strictEqual(providerRegistry.detectProviderForModel('o1-preview'), 'openai');
  assert.strictEqual(providerRegistry.detectProviderForModel('gemini-2.5-flash'), 'google');
  assert.strictEqual(providerRegistry.detectProviderForModel('kimi-k2.6'), 'moonshot');
  assert.strictEqual(providerRegistry.detectProviderForModel('moonshot-v1-128k'), 'moonshot');
  assert.strictEqual(providerRegistry.detectProviderForModel('glm-5.2'), 'zai');
  assert.strictEqual(providerRegistry.detectProviderForModel('gemma4:e4b'), null); // ollama has no prefixes
});

test('detectProviderForModel: case-insensitive', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.detectProviderForModel('Claude-Opus'), 'anthropic');
  assert.strictEqual(providerRegistry.detectProviderForModel('GPT-4'), 'openai');
});

test('modelMatchesProvider: rejects mismatched provider', () => {
  providerRegistry.bootstrap();
  // claude-* model with google provider should NOT match
  assert.strictEqual(providerRegistry.modelMatchesProvider('claude-opus', 'google'), false);
  // gemini-* with anthropic should NOT match
  assert.strictEqual(providerRegistry.modelMatchesProvider('gemini-2.5', 'anthropic'), false);
  // claude with anthropic — match
  assert.strictEqual(providerRegistry.modelMatchesProvider('claude-opus', 'anthropic'), true);
  // OpenAI-compatible custom providers can route OpenAI-shape model ids.
  assert.strictEqual(providerRegistry.modelMatchesProvider('gpt-5.5', 'openai-compatible-fireworks'), true);
});

test('modelMatchesProvider: unclaimed models accept any provider (e.g. ollama tags)', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.modelMatchesProvider('gemma4:e4b', 'ollama'), true);
  assert.strictEqual(providerRegistry.modelMatchesProvider('llama3.1:8b', 'mlx'), true);
});

test('createProvider: returns a provider instance for known id', () => {
  providerRegistry.bootstrap();
  // Use openai with a fake key so we don't make real network calls
  const p = providerRegistry.createProvider('openai', { apiKey: 'sk-fake-test' });
  assert.ok(p);
  assert.strictEqual(typeof p.chat, 'function');
});

test('createProvider: returns null for unknown id', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.createProvider('nonexistent', {}), null);
});

test('createProvider: catches factory exception, emits diagnostic, returns null', () => {
  // Register a synthetic provider whose factory throws
  providerRegistry.register({
    id: 'broken',
    manifest: { id: 'broken', kind: 'provider', pluginApi: '0.1.0', defaultModel: 'x' },
    factory: () => { throw new Error('factory boom'); },
    source: 'test',
  });
  const p = providerRegistry.createProvider('broken', {});
  assert.strictEqual(p, null);
  const diags = diagnostics.listDiagnostics({ component: 'provider-registry' });
  assert.ok(diags.some((d) => /factory boom/.test(d.message)));
});

test('register: 3rd-party provider (e.g. xAI) can register at runtime', () => {
  function fakeXaiFactory(config) {
    return { type: 'xai', chat: async () => ({ content: 'ok', config }) };
  }
  const dereg = providerRegistry.register({
    id: 'xai',
    manifest: {
      id: 'xai',
      kind: 'provider',
      pluginApi: '0.1.0',
      defaultModel: 'grok-1',
      modelPrefixes: ['grok-'],
    },
    factory: fakeXaiFactory,
    source: 'npm',
  });
  assert.strictEqual(providerRegistry.has('xai'), true);
  assert.strictEqual(providerRegistry.detectProviderForModel('grok-1'), 'xai');

  const inst = providerRegistry.createProvider('xai', { apiKey: 'k' });
  assert.strictEqual(inst.type, 'xai');

  dereg();
  assert.strictEqual(providerRegistry.has('xai'), false);
});

test('register: throws on duplicate id without replace=true', () => {
  providerRegistry.register({
    id: 'x',
    manifest: { id: 'x', kind: 'provider', pluginApi: '0.1.0', defaultModel: 'm' },
    factory: () => ({}),
  });
  assert.throws(() => {
    providerRegistry.register({
      id: 'x',
      manifest: { id: 'x', kind: 'provider', pluginApi: '0.1.0', defaultModel: 'm' },
      factory: () => ({}),
    });
  }, /already registered/);
});

test('createProviderFromEnv: returns null for providers without envFactory', () => {
  providerRegistry.bootstrap();
  assert.strictEqual(providerRegistry.createProviderFromEnv('openai'), null);
  assert.strictEqual(providerRegistry.createProviderFromEnv('nonexistent'), null);
});

test('client.js back-compat: createClient still throws for unknown type', () => {
  // back-compat with the old FACTORIES throw shape
  const client = require('../llm/client');
  assert.throws(() => client.createClient('nonexistent', {}), /Unknown provider type/);
});

test('client.js back-compat: createClient works for known SDK/local types', () => {
  const client = require('../llm/client');
  for (const t of ['openai', 'google', 'moonshot', 'zai', 'ollama', 'mlx']) {
    const p = client.createClient(t, { apiKey: 'fake' });
    assert.ok(p, `createClient('${t}') should return non-null`);
    assert.strictEqual(typeof p.chat, 'function');
  }
  // anthropic factory wants apiKey to either be present or fall through; pass it
  const anth = client.createClient('anthropic', { apiKey: 'sk-ant-test' });
  assert.ok(anth);
});

test('client.js back-compat: createClient accepts Kimi alias for Moonshot', () => {
  const client = require('../llm/client');
  const p = client.createClient('kimi', { apiKey: 'fake' });
  assert.ok(p);
  assert.strictEqual(p.type, 'moonshot');
});

test('client.js back-compat: createClient accepts Zhipu alias for Z.AI', () => {
  const client = require('../llm/client');
  const p = client.createClient('zhipu', { apiKey: 'fake' });
  assert.ok(p);
  assert.strictEqual(p.type, 'zai');
});

test('client.js back-compat: detectProviderForModel exported via client module', () => {
  const client = require('../llm/client');
  assert.strictEqual(client.detectProviderForModel('claude-haiku'), 'anthropic');
  assert.strictEqual(client.detectProviderForModel('gpt-4o'), 'openai');
  assert.strictEqual(client.detectProviderForModel('glm-5.2'), 'zai');
});

test('runtime execution signal decorator preserves provider metadata and combines caller signals', async () => {
  const observed = [];
  const provider = {
    type: 'openai',
    models: ['gpt-test'],
    isPortkey: true,
    endpoint: { url: 'https://gateway.test' },
    listModels() { return this.models; },
    async chat(_messages, options) {
      observed.push({ method: 'chat', options, receiver: this });
      return { content: 'ok' };
    },
    async *chatStream(_messages, options) {
      observed.push({ method: 'chatStream', options, receiver: this });
      yield { content: 'ok' };
    },
  };
  const decorated = withRuntimeExecutionSignal(provider);
  const copied = { ...decorated };
  const chatCaller = new AbortController();
  const chatRuntime = new AbortController();
  const streamCaller = new AbortController();
  const streamRuntime = new AbortController();
  const chatOptions = { signal: chatCaller.signal, requestId: 'chat-request' };
  const streamOptions = { signal: streamCaller.signal, requestId: 'stream-request' };

  assert.strictEqual(decorated.type, 'openai');
  assert.deepStrictEqual(decorated.models, ['gpt-test']);
  assert.strictEqual(decorated.isPortkey, true);
  assert.strictEqual(decorated.endpoint, provider.endpoint);
  assert.deepStrictEqual(decorated.listModels(), ['gpt-test']);
  assert.strictEqual(copied.type, 'openai');
  assert.strictEqual(copied.isPortkey, true);
  assert.strictEqual(typeof copied.listModels, 'function');

  await runRuntimeExecution({ signal: chatRuntime.signal }, async () => {
    await decorated.chat([], chatOptions);
  });
  await runRuntimeExecution({ signal: streamRuntime.signal }, async () => {
    for await (const _chunk of decorated.chatStream([], streamOptions)) {}
  });

  assert.strictEqual(observed.length, 2);
  assert.deepStrictEqual(observed.map(({ method }) => method), ['chat', 'chatStream']);
  assert.strictEqual(observed[0].receiver, provider);
  assert.strictEqual(observed[1].receiver, provider);
  assert.strictEqual(observed[0].options.requestId, 'chat-request');
  assert.strictEqual(observed[1].options.requestId, 'stream-request');
  assert.notStrictEqual(observed[0].options, chatOptions);
  assert.notStrictEqual(observed[1].options, streamOptions);
  assert.strictEqual(chatOptions.signal, chatCaller.signal);
  assert.strictEqual(streamOptions.signal, streamCaller.signal);
  assert.strictEqual(observed[0].options.signal.aborted, false);
  assert.strictEqual(observed[1].options.signal.aborted, false);

  chatCaller.abort();
  assert.strictEqual(observed[0].options.signal.aborted, true);
  assert.strictEqual(chatRuntime.signal.aborted, false);
  assert.strictEqual(observed[1].options.signal.aborted, false);
  streamRuntime.abort();
  assert.strictEqual(observed[1].options.signal.aborted, true);
  assert.strictEqual(streamCaller.signal.aborted, false);
});
