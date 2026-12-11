'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// ─────────────────────────────────────────────────────────────────────
// In-test mock for the `openai` npm package. The DeepSeek provider
// lazy-requires `openai` inside its client(); we hijack the resolver so
// `require('openai')` returns a constructor whose .chat.completions.create
// and .models.list are observable spies.
// ─────────────────────────────────────────────────────────────────────
function withMockedOpenAI(impl, fn) {
  const originalResolve = Module._resolveFilename;
  const originalLoad = Module._load;
  const fakePath = '__deepseek_test_openai__';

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

  // Bust the require cache so a fresh load of deepseek.js picks up the
  // hijacked openai (in case a prior test loaded it).
  delete require.cache[require.resolve('../llm/deepseek')];

  try {
    return fn();
  } finally {
    Module._resolveFilename = originalResolve;
    Module._load = originalLoad;
  }
}

test('chat: passes max thinking params for v4-pro by default', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{
          message: { role: 'assistant', content: 'final answer' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
        model: 'deepseek-v4-pro',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };

  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    const out = await provider.chat({
      model: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].thinking, { type: 'enabled' });
    assert.strictEqual(calls[0].reasoning_effort, 'max');
    assert.strictEqual(calls[0].extra_body, undefined);
    assert.strictEqual(calls[0].model, 'deepseek-v4-pro');
    assert.strictEqual(out.provider, 'deepseek');
  });
});

test('chat: defaults thinking=disabled for v4-flash (cost/latency-sensitive)', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: {},
        model: 'deepseek-v4-flash',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    await provider.chat({
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.strictEqual(calls[0].thinking.type, 'disabled');
    assert.strictEqual(calls[0].reasoning_effort, undefined);
    assert.strictEqual(calls[0].extra_body, undefined);
  });
});

test('chat: caller thinking override beats model default', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: {},
        model: 'deepseek-v4-flash',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    await provider.chat({
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'Hi' }],
      thinking: 'enabled',
      reasoningEffort: 'max',
    });
    assert.deepStrictEqual(calls[0].thinking, { type: 'enabled' });
    assert.strictEqual(calls[0].reasoning_effort, 'max');
    assert.strictEqual(calls[0].extra_body, undefined);
  });
});

test('chat: omits reasoning_effort when thinking is disabled', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: {},
        model: 'deepseek-v4-pro',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key', thinking: 'disabled', reasoningEffort: 'max' });
    await provider.chat({
      model: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.deepStrictEqual(calls[0].thinking, { type: 'disabled' });
    assert.strictEqual(calls[0].reasoning_effort, undefined);
  });
});

test('chat: keeps max thinking enabled for active v4-pro tool loops', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: {},
        model: 'deepseek-v4-pro',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    await provider.chat({
      model: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
    });
    assert.deepStrictEqual(calls[0].thinking, { type: 'enabled' });
    assert.strictEqual(calls[0].reasoning_effort, 'max');
    assert.strictEqual(calls[0].extra_body, undefined);
  });
});

test('chat: keeps max thinking enabled for wrap-up calls after tool history', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: {},
        model: 'deepseek-v4-pro',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    await provider.chat({
      model: 'deepseek-v4-pro',
      messages: [
        { role: 'user', content: 'read packages/agent/brain.js' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_1', name: 'read_file', input: { file_path: 'packages/agent/brain.js' } }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
      ],
    });
    assert.deepStrictEqual(calls[0].thinking, { type: 'enabled' });
    assert.strictEqual(calls[0].reasoning_effort, 'max');
    assert.strictEqual(calls[0].messages[1].reasoning_content, '');
    assert.strictEqual(calls[0].extra_body, undefined);
  });
});

test('chat: passes prior assistant reasoning_content back during tool loops', async () => {
  const calls = [];
  const impl = {
    create: async (params) => {
      calls.push(params);
      return {
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: {},
        model: 'deepseek-v4-pro',
      };
    },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    await provider.chat({
      model: 'deepseek-v4-pro',
      messages: [
        { role: 'user', content: 'read package.json' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Need to inspect files before designing.' },
            { type: 'tool_use', id: 'call_1', name: 'read_file', input: { file_path: 'package.json' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"name":"demo"}' }] },
      ],
      tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
    });
    assert.strictEqual(calls[0].messages[1].reasoning_content, 'Need to inspect files before designing.');
    assert.deepStrictEqual(calls[0].thinking, { type: 'enabled' });
    assert.strictEqual(calls[0].reasoning_effort, 'max');
  });
});

test('chat: reasoning_content wraps content with <think>...</think> prefix', async () => {
  const impl = {
    create: async () => ({
      choices: [{
        message: {
          role: 'assistant',
          content: 'The answer is 42.',
          reasoning_content: 'I considered the question deeply.',
        },
        finish_reason: 'stop',
      }],
      usage: {},
      model: 'deepseek-v4-pro',
    }),
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    const out = await provider.chat({
      model: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: '?' }],
    });
    assert.match(String(out.content), /^<think>I considered the question deeply\.<\/think>\nThe answer is 42\.$/);
    assert.strictEqual(out.reasoningContent, 'I considered the question deeply.');
    assert.strictEqual(out.reasoningVisibility, 'raw');
  });
});

test('chat: empty/whitespace reasoning_content is skipped (no wrapper)', async () => {
  const impl = {
    create: async () => ({
      choices: [{
        message: {
          role: 'assistant',
          content: 'plain answer',
          reasoning_content: '   ',
        },
        finish_reason: 'stop',
      }],
      usage: {},
      model: 'deepseek-v4-pro',
    }),
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    const out = await provider.chat({
      model: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: '?' }],
    });
    assert.strictEqual(String(out.content), 'plain answer');
  });
});

test('listModels: falls back to v4-flash + v4-pro when API throws', async () => {
  const impl = {
    create: async () => { throw new Error('unused'); },
    modelsList: async () => { throw new Error('network down'); },
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'unit-test-key' });
    const models = await provider.listModels();
    const ids = models.map((m) => m.id).sort();
    assert.deepStrictEqual(ids, ['deepseek-v4-flash', 'deepseek-v4-pro']);
  });
});

test('listModels: placeholder/test API key returns fallback without network call', async () => {
  let networkCalled = false;
  const impl = {
    create: async () => { throw new Error('unused'); },
    modelsList: async () => { networkCalled = true; return { [Symbol.asyncIterator]: async function*() {} }; },
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ apiKey: 'test-key-fake' });
    const models = await provider.listModels();
    assert.strictEqual(networkCalled, false);
    assert.ok(models.length >= 2);
    assert.ok(models.find((m) => m.id === 'deepseek-v4-pro'));
  });
});

test('createProvider: baseURL defaults to api.deepseek.com when not provided', async () => {
  const impl = {
    create: async () => ({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} }),
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const p = createDeepseekProvider({ apiKey: 'unit-test-key' });
    // Trigger lazy client init
    await p.chat({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(impl.constructorArgs.baseURL, 'https://api.deepseek.com');
    assert.strictEqual(impl.constructorArgs.apiKey, 'unit-test-key');
  });
});

test('createProvider: baseURL override is honored', async () => {
  const impl = {
    create: async () => ({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} }),
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const p = createDeepseekProvider({ apiKey: 'unit-test-key', baseUrl: 'https://gateway.example.com/ds' });
    await p.chat({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(impl.constructorArgs.baseURL, 'https://gateway.example.com/ds');
  });
});

// No key against
// the vendor's OWN endpoint can never succeed, so the factory refuses locally
// with a typed error instead of sending the literal 'placeholder' and letting
// the 401 be mislabelled "rejected the configured credential".
test('no apiKey + the vendor default base URL throws provider_credential_missing (no client built)', async () => {
  const impl = {
    create: async () => { throw new Error('network must not be reached'); },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const provider = createDeepseekProvider({});
    await assert.rejects(
      provider.chat({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] }),
      (err) => {
        assert.strictEqual(err.code, 'provider_credential_missing');
        assert.strictEqual(err.provider, 'deepseek');
        assert.strictEqual(err.name, 'ProviderCredentialMissingError');
        return true;
      },
    );
    assert.strictEqual(impl.constructorArgs, undefined, 'the OpenAI client must never be constructed');
  });
});

test('no apiKey + an explicit vendor-default base URL also refuses', async () => {
  const impl = {
    create: async () => { throw new Error('network must not be reached'); },
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider, DEFAULT_BASE_URL } = require('../llm/deepseek');
    const provider = createDeepseekProvider({ baseUrl: DEFAULT_BASE_URL });
    await assert.rejects(
      provider.chat({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err.code === 'provider_credential_missing',
    );
  });
});

test('no apiKey + a custom base URL (CTM proxy / gateway) still builds the client with the placeholder key', async () => {
  const impl = {
    create: async () => ({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} }),
    modelsList: async () => ({ [Symbol.asyncIterator]: async function*() {} }),
  };
  await withMockedOpenAI(impl, async () => {
    const { createDeepseekProvider } = require('../llm/deepseek');
    const p = createDeepseekProvider({ baseUrl: 'https://proxy.internal/deepseek' });
    await p.chat({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(impl.constructorArgs.baseURL, 'https://proxy.internal/deepseek');
    assert.strictEqual(impl.constructorArgs.apiKey, 'placeholder');
  });
});
