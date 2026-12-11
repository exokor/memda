'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Hijack `require('openai')` so zai.js's lazy client() builds a fake SDK whose
// constructor arguments (`impl.constructorArgs`) are observable.
function withMockedOpenAI(impl, fn) {
  const originalResolve = Module._resolveFilename;
  const originalLoad = Module._load;
  const fakePath = '__zai_reasoning_test_openai__';

  Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'openai') return fakePath;
    return originalResolve.call(this, request, parent, ...rest);
  };
  Module._load = function (request, parent, ...rest) {
    if (request === 'openai' || request === fakePath) {
      return class FakeOpenAI {
        constructor(opts) {
          impl.constructorArgs = opts;
          this.chat = {
            completions: {
              create: impl.create || (async () => ({
                choices: [{
                  message: {
                    role: 'assistant',
                    content: 'final answer',
                    reasoning_content: 'provider reasoning',
                  },
                  finish_reason: 'stop',
                }],
                usage: { prompt_tokens: 5, completion_tokens: 2 },
                model: 'glm-5.2',
              })),
            },
          };
          this.models = { list: impl.modelsList || (async () => ({ [Symbol.asyncIterator]: async function* () {} })) };
        }
      };
    }
    return originalLoad.call(this, request, parent, ...rest);
  };

  delete require.cache[require.resolve('../llm/zai')];
  try {
    return fn();
  } finally {
    Module._resolveFilename = originalResolve;
    Module._load = originalLoad;
    delete require.cache[require.resolve('../llm/zai')];
  }
}

test('Z.AI classifies provider reasoning_content as raw reasoning', async () => {
  await withMockedOpenAI({}, async () => {
    const { createZaiProvider } = require('../llm/zai');
    const provider = createZaiProvider({ apiKey: 'unit-key-not-placeholder' });
    const response = await provider.chat({
      model: 'glm-5.2',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.equal(response.reasoningContent, 'provider reasoning');
    assert.equal(response.reasoningVisibility, 'raw');
  });
});

// No key against
// Z.AI's own endpoint is never a real route. A custom base URL — ZAI_BASE_URL,
// the coding-plan endpoint, a CTM proxy — keeps today's 'placeholder' path
// (including resolveZaiProviderConfig's source 'placeholder').
test('no apiKey + the vendor default base URL throws provider_credential_missing (no client built)', async () => {
  const saved = { ZAI_API_KEY: process.env.ZAI_API_KEY, ZAI_BASE_URL: process.env.ZAI_BASE_URL, ZAI_CODING_PLAN_API_KEY: process.env.ZAI_CODING_PLAN_API_KEY };
  delete process.env.ZAI_API_KEY;
  delete process.env.ZAI_BASE_URL;
  delete process.env.ZAI_CODING_PLAN_API_KEY;
  const impl = { create: async () => { throw new Error('network must not be reached'); } };
  try {
    await withMockedOpenAI(impl, async () => {
      const { createZaiProvider } = require('../llm/zai');
      const provider = createZaiProvider({});
      await assert.rejects(
        provider.chat({ model: 'glm-5.2', messages: [{ role: 'user', content: 'Hi' }] }),
        (err) => {
          assert.equal(err.code, 'provider_credential_missing');
          assert.equal(err.provider, 'zai');
          return true;
        },
      );
      assert.equal(impl.constructorArgs, undefined, 'the OpenAI client must never be constructed');
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('no apiKey + a custom base URL still builds the client with the placeholder key', async () => {
  const saved = { ZAI_API_KEY: process.env.ZAI_API_KEY, ZAI_BASE_URL: process.env.ZAI_BASE_URL };
  delete process.env.ZAI_API_KEY;
  delete process.env.ZAI_BASE_URL;
  const impl = {
    create: async () => ({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} }),
  };
  try {
    await withMockedOpenAI(impl, async () => {
      const { createZaiProvider } = require('../llm/zai');
      const provider = createZaiProvider({ baseUrl: 'https://proxy.internal/zai' });
      await provider.chat({ model: 'glm-5.2', messages: [{ role: 'user', content: 'Hi' }] });
      assert.equal(impl.constructorArgs.baseURL, 'https://proxy.internal/zai');
      assert.equal(impl.constructorArgs.apiKey, 'placeholder');
      assert.equal(provider.authSource, 'placeholder');
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
