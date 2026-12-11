'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createOpenAIProvider } = require('../../llm/openai');
const { transformRequest } = require('../../coding/provider-transform');

function withMockedOpenAI(impl, fn) {
  const originalResolve = Module._resolveFilename;
  const originalLoad = Module._load;
  const fakePath = '__openai_provider_test_openai__';
  Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'openai') return fakePath;
    return originalResolve.call(this, request, parent, ...rest);
  };
  Module._load = function (request, parent, ...rest) {
    if (request === 'openai' || request === fakePath) {
      class FakeOpenAI {
        constructor(opts) {
          impl.constructorArgs = opts;
          this.chat = { completions: { create: impl.create || (async () => ({})) } };
          this.models = { list: impl.modelsList };
        }
      }
      return FakeOpenAI;
    }
    return originalLoad.call(this, request, parent, ...rest);
  };
  try {
    return fn();
  } finally {
    Module._resolveFilename = originalResolve;
    Module._load = originalLoad;
  }
}

describe('OpenAI provider', () => {
  it('guards canonical tool history before the SDK converts one tool result to OpenAI wire form', async () => {
    const calls = [];
    const messages = [
      { role: 'user', content: 'read the file' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_read', name: 'read_file', input: { path: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_read', content: 'contents' }] },
    ];
    await withMockedOpenAI({
      create: async (params) => {
        calls.push(params);
        return { choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: {} };
      },
    }, async () => {
      const provider = createOpenAIProvider({ apiKey: 'unit-live-openai-key' });
      const request = transformRequest({ provider: { type: 'openai' }, model: 'gpt-5.5', messages, tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }] });
      await provider.chat(request);
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].messages.filter((message) => message.role === 'tool').length, 1);
    assert.deepEqual(calls[0].messages.find((message) => message.role === 'tool'), { role: 'tool', tool_call_id: 'call_read', content: 'contents' });
    assert.equal(calls[0].tools[0].function.parameters.type, 'object');
    assert.equal(messages[2].role, 'user');
    assert.equal(messages[2].content[0].type, 'tool_result');
  });

  it('creates a provider with type "openai"', () => {
    const provider = createOpenAIProvider({ apiKey: 'test-key' });
    assert.equal(provider.type, 'openai');
  });

  it('has chat and listModels methods', () => {
    const provider = createOpenAIProvider({ apiKey: 'test-key' });
    assert.equal(typeof provider.chat, 'function');
    assert.equal(typeof provider.listModels, 'function');
  });

  it('accepts custom baseUrl', () => {
    // Should not throw
    const provider = createOpenAIProvider({
      apiKey: 'test-key',
      baseUrl: 'https://custom.openai.example.com/v1',
    });
    assert.equal(provider.type, 'openai');
  });

  it('passes custom headers to the OpenAI-compatible client', async () => {
    const impl = {
      modelsList: async () => ({
        [Symbol.asyncIterator]: async function* () {
          yield { id: 'gpt-5.5' };
        },
      }),
    };

    await withMockedOpenAI(impl, async () => {
      const provider = createOpenAIProvider({
        apiKey: 'unit-live-openai-key',
        baseUrl: 'https://api.portkey.ai/v1',
        customHeaders: { 'x-portkey-config': 'cfg-prod' },
      });
      await provider.listModels({ exact: true });
      assert.equal(impl.constructorArgs.apiKey, 'unit-live-openai-key');
      assert.equal(impl.constructorArgs.baseURL, 'https://api.portkey.ai/v1');
      assert.deepEqual(impl.constructorArgs.defaultHeaders, { 'x-portkey-config': 'cfg-prod' });
    });
  });

  it('listModels returns the supported fallback catalog for placeholder keys', async () => {
    // 'test-key' is a fake key, so the provider skips the network call.
    const provider = createOpenAIProvider({ apiKey: 'test-key' });
    const models = await provider.listModels();

    assert.ok(Array.isArray(models));
    assert.equal(models.length, 4);

    const ids = models.map((m) => m.id);
    assert.deepEqual(ids, ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex']);

    // Each model should have id, name, capabilities
    for (const m of models) {
      assert.ok(m.id, 'model should have id');
      assert.ok(m.name, 'model should have name');
      assert.ok(Array.isArray(m.capabilities), 'model should have capabilities array');
    }
  });

  it('listModels filters live OpenAI models to the supported CTM catalog', async () => {
    const impl = {
      modelsList: async () => ({
        [Symbol.asyncIterator]: async function* () {
          yield { id: 'chatgpt-4o-latest' };
          yield { id: 'codex-mini-latest' };
          yield { id: 'gpt-3.5-turbo' };
          yield { id: 'gpt-4.1-nano' };
          yield { id: 'gpt-4o-audio-preview' };
          yield { id: 'gpt-5.5' };
          yield { id: 'gpt-5.4-mini' };
        },
      }),
    };

    await withMockedOpenAI(impl, async () => {
      const provider = createOpenAIProvider({ apiKey: 'unit-live-openai-key' });
      const ids = (await provider.listModels()).map((m) => m.id);
      assert.deepEqual(ids, ['gpt-5.5', 'gpt-5.4-mini']);
      assert.ok(!ids.includes('chatgpt-4o-latest'));
      assert.ok(!ids.includes('gpt-3.5-turbo'));
      assert.ok(!ids.includes('gpt-4.1-nano'));
    });
  });

  it('listModels returns raw unknown model ids for Portkey gateways', async () => {
    const impl = {
      modelsList: async () => ({
        [Symbol.asyncIterator]: async function* () {
          yield { id: '@openai-prod/gpt-6-preview' };
          yield { id: 'gpt-5.5' };
        },
      }),
    };

    await withMockedOpenAI(impl, async () => {
      const provider = createOpenAIProvider({
        apiKey: 'unit-portkey-key',
        baseUrl: 'https://api.portkey.ai/v1',
      });
      const models = await provider.listModels({ exact: true });
      assert.deepEqual(models.map((m) => m.id), ['@openai-prod/gpt-6-preview', 'gpt-5.5']);
      assert.deepEqual(models[0].capabilities, ['chat']);
      assert.deepEqual(models[1].capabilities, ['chat', 'tools', 'vision', 'reasoning', 'code']);
    });
  });

  it('listModels returns raw unknown model ids for custom OpenAI-compatible providers', async () => {
    const impl = {
      modelsList: async () => ({
        [Symbol.asyncIterator]: async function* () {
          yield { id: 'accounts/fireworks/models/deepseek-v3' };
          yield { id: 'gpt-5.5' };
        },
      }),
    };

    await withMockedOpenAI(impl, async () => {
      const provider = createOpenAIProvider({
        apiKey: 'unit-custom-provider-key',
        baseUrl: 'https://api.fireworks.ai/inference/v1',
        allowUnknownModels: true,
      });
      const models = await provider.listModels();
      assert.deepEqual(models.map((m) => m.id), ['accounts/fireworks/models/deepseek-v3', 'gpt-5.5']);
      assert.deepEqual(models[0].capabilities, ['chat']);
    });
  });

  it('does not fall back to the OpenAI catalog when a custom provider model list fails', async () => {
    const impl = {
      modelsList: async () => {
        throw new Error('custom provider unavailable');
      },
    };

    await withMockedOpenAI(impl, async () => {
      const provider = createOpenAIProvider({
        apiKey: 'unit-custom-provider-key',
        baseUrl: 'https://api.example-provider.test/v1',
        allowUnknownModels: true,
      });
      await assert.rejects(() => provider.listModels(), /custom provider unavailable/);
    });
  });
});
