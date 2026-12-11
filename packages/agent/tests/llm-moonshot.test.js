'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

function withMockedOpenAI(impl, fn) {
  const originalResolve = Module._resolveFilename;
  const originalLoad = Module._load;
  const fakePath = '__moonshot_test_openai__';

  Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'openai') return fakePath;
    return originalResolve.call(this, request, parent, ...rest);
  };
  Module._load = function (request, parent, ...rest) {
    if (request === 'openai' || request === fakePath) {
      class FakeOpenAI {
        constructor(opts) {
          impl.constructorArgs = opts;
          this.chat = { completions: { create: impl.create } };
          this.models = { list: impl.modelsList };
        }
      }
      return FakeOpenAI;
    }
    return originalLoad.call(this, request, parent, ...rest);
  };

  delete require.cache[require.resolve('../llm/moonshot')];

  try {
    return fn();
  } finally {
    Module._resolveFilename = originalResolve;
    Module._load = originalLoad;
  }
}

test('chat: uses Moonshot OpenAI-compatible endpoint and response shape', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{
          message: { role: 'assistant', content: 'final answer', reasoning_content: 'brief reasoning' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 7, completion_tokens: 4 },
        model: 'kimi-k2.6',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };

  await withMockedOpenAI(impl, async () => {
    const { createMoonshotProvider } = require('../llm/moonshot');
    const provider = createMoonshotProvider({ apiKey: 'unit-test-key', thinking: 'enabled' });
    const out = await provider.chat({
      model: 'kimi-k2.6',
      messages: [{ role: 'user', content: 'Hi' }],
      maxTokens: 123,
      temperature: 0.2,
    });

    assert.strictEqual(impl.constructorArgs.baseURL, 'https://api.moonshot.ai/v1');
    assert.strictEqual(impl.constructorArgs.apiKey, 'unit-test-key');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].model, 'kimi-k2.6');
    assert.strictEqual(calls[0].max_tokens, 123);
    assert.strictEqual(calls[0].temperature, 1);
    assert.strictEqual(calls[0].max_completion_tokens, undefined);
    assert.strictEqual(calls[0].thinking, undefined);
    assert.deepStrictEqual(calls[0].extra_body, { thinking: { type: 'enabled' } });
    assert.strictEqual(out.provider, 'moonshot');
    assert.strictEqual(out.content, 'final answer');
    assert.strictEqual(out.reasoningContent, 'brief reasoning');
    assert.strictEqual(out.reasoningVisibility, 'raw');
    assert.deepStrictEqual(out.usage, { input: 7, output: 4, inputIncludesCache: true, outputIncludesReasoning: true });
  });
});

test('createProvider: baseURL override is honored', async () => {
  const impl = {
    create: async () => ({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} }),
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };

  await withMockedOpenAI(impl, async () => {
    const { createMoonshotProvider } = require('../llm/moonshot');
    const provider = createMoonshotProvider({
      apiKey: 'unit-test-key',
      baseUrl: 'https://gateway.example.com/kimi/v1',
    });
    await provider.chat({ model: 'kimi-k2.6', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(impl.constructorArgs.baseURL, 'https://gateway.example.com/kimi/v1');
  });
});

// Same refusal as
// deepseek.js — no key against Moonshot's own endpoint is never a real route.
// MOONSHOT_BASE_URL counts as a custom endpoint, exactly as it does for the
// client below, so it is cleared/re-set per test and restored afterwards.
test('no apiKey + the vendor default base URL throws provider_credential_missing (no client built)', async () => {
  const savedBase = process.env.MOONSHOT_BASE_URL;
  delete process.env.MOONSHOT_BASE_URL;
  const impl = {
    create: async () => { throw new Error('network must not be reached'); },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  try {
    await withMockedOpenAI(impl, async () => {
      const { createMoonshotProvider } = require('../llm/moonshot');
      const provider = createMoonshotProvider({});
      await assert.rejects(
        provider.chat({ model: 'kimi-k2.6', messages: [{ role: 'user', content: 'hi' }] }),
        (err) => {
          assert.strictEqual(err.code, 'provider_credential_missing');
          assert.strictEqual(err.provider, 'moonshot');
          return true;
        },
      );
      assert.strictEqual(impl.constructorArgs, undefined, 'the OpenAI client must never be constructed');
    });
  } finally {
    if (savedBase === undefined) delete process.env.MOONSHOT_BASE_URL;
    else process.env.MOONSHOT_BASE_URL = savedBase;
  }
});

test('no apiKey + a custom base URL (option or MOONSHOT_BASE_URL) still builds the client with the placeholder key', async () => {
  const savedBase = process.env.MOONSHOT_BASE_URL;
  delete process.env.MOONSHOT_BASE_URL;
  const impl = {
    create: async () => ({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} }),
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  try {
    await withMockedOpenAI(impl, async () => {
      const { createMoonshotProvider } = require('../llm/moonshot');
      const p = createMoonshotProvider({ baseUrl: 'https://gateway.example.com/kimi/v1' });
      await p.chat({ model: 'kimi-k2.6', messages: [{ role: 'user', content: 'hi' }] });
      assert.strictEqual(impl.constructorArgs.baseURL, 'https://gateway.example.com/kimi/v1');
      assert.strictEqual(impl.constructorArgs.apiKey, 'placeholder');
    });
  } finally {
    if (savedBase === undefined) delete process.env.MOONSHOT_BASE_URL;
    else process.env.MOONSHOT_BASE_URL = savedBase;
  }
});

test('chat: explicit session effort overrides the configured thinking mode', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createMoonshotProvider } = require('../llm/moonshot');
    const provider = createMoonshotProvider({ apiKey: 'unit-test-key', thinking: 'enabled' });
    await provider.chat({
      model: 'kimi-k2.6',
      messages: [{ role: 'user', content: 'Hi' }],
      reasoningEffort: 'off',
    });
    assert.deepStrictEqual(calls[0].extra_body, { thinking: { type: 'disabled' } });
  });
});

test('chat: flattens structured system blocks before sending an OpenAI-compatible request', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };

  await withMockedOpenAI(impl, async () => {
    const { createMoonshotProvider } = require('../llm/moonshot');
    const provider = createMoonshotProvider({ apiKey: 'unit-test-key' });
    await provider.chat({
      model: 'kimi-k2.6',
      system: [
        { type: 'text', text: 'Stable policy', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'Live retrieval' },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  assert.equal(calls[0].messages[0].role, 'system');
  assert.equal(calls[0].messages[0].content, 'Stable policy\n\nLive retrieval');
});

test('listModels: filters Moonshot/Kimi models to supported coding catalog', async () => {
  const impl = {
    create: async () => { throw new Error('unused'); },
    modelsList: async () => ({
      [Symbol.asyncIterator]: async function*() {
        yield { id: 'kimi-k2.6' };
        yield { id: 'moonshot-v1-128k' };
        yield { id: 'text-embedding-unsupported' };
      },
    }),
  };

  await withMockedOpenAI(impl, async () => {
    const { createMoonshotProvider } = require('../llm/moonshot');
    const provider = createMoonshotProvider({ apiKey: 'unit-test-key' });
    const models = await provider.listModels();
    assert.deepStrictEqual(models.map((m) => m.id).sort(), ['kimi-k2.6', 'moonshot-v1-128k']);
  });
});

test('listModels: placeholder/test API key returns fallback without network call', async () => {
  let networkCalled = false;
  const impl = {
    create: async () => { throw new Error('unused'); },
    modelsList: async () => { networkCalled = true; return { [Symbol.asyncIterator]: async function*() {} }; },
  };

  await withMockedOpenAI(impl, async () => {
    const { createMoonshotProvider } = require('../llm/moonshot');
    const provider = createMoonshotProvider({ apiKey: 'test-key-fake' });
    const models = await provider.listModels();
    assert.strictEqual(networkCalled, false);
    assert.ok(models.find((m) => m.id === 'kimi-k2.6'));
  });
});
