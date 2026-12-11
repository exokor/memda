'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

async function captureRequest(reasoningEffort, responseFormat) {
  const calls = [];
  const originalLoad = Module._load;
  Module._load = function(request, parent, ...rest) {
    if (request === 'openai') {
      return class FakeOpenAI {
        constructor() {
          this.chat = { completions: { create: async params => {
            calls.push(params);
            return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} };
          } } };
          this.models = { list: async () => ({ [Symbol.asyncIterator]: async function*() {} }) };
        }
      };
    }
    return originalLoad.call(this, request, parent, ...rest);
  };
  delete require.cache[require.resolve('../llm/openai')];
  try {
    const { createOpenAIProvider } = require('../llm/openai');
    await createOpenAIProvider({ apiKey: 'unit-test-key' }).chat({
      model: 'gpt-5.3-codex',
      messages: [{ role: 'user', content: 'hello' }],
      reasoningEffort,
      ...(responseFormat ? { responseFormat } : {}),
    });
    return calls[0];
  } finally {
    Module._load = originalLoad;
  }
}

test('OpenAI omits reasoning_effort for model default', async () => {
  const request = await captureRequest(undefined);
  assert.equal(request.reasoning_effort, undefined);
});

test('OpenAI forwards an explicit session reasoning effort', async () => {
  const request = await captureRequest('high');
  assert.equal(request.reasoning_effort, 'high');
});

test('OpenAI responseFormat: json -> json_object; json_schema object -> strict json_schema; unknown object ignored', async () => {
  assert.deepEqual((await captureRequest(undefined, 'json')).response_format, { type: 'json_object' });
  const schema = { type: 'object', properties: {} };
  assert.deepEqual(
    (await captureRequest(undefined, { type: 'json_schema', name: 'thing', schema })).response_format,
    { type: 'json_schema', json_schema: { name: 'thing', schema, strict: true } },
  );
  assert.equal((await captureRequest(undefined, { type: 'weird' })).response_format, undefined);
});

// --- tool-turn reasoning degrade -------------------------------
//
// The SDK error envelope the provider returns for tools + reasoning_effort.
// No `code` field on the envelope.
function makeToolTurnError({ withParam = true, model = 'gpt-5.6-sol' } = {}) {
  const message = `400 Function tools with reasoning_effort are not supported for ${model} `
    + "in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.";
  const errorBody = { message, type: 'invalid_request_error' };
  if (withParam) errorBody.param = 'reasoning_effort';
  return Object.assign(new Error(message), { status: 400, error: errorBody });
}

// Installs a fake `openai` module whose chat.completions.create is driven by
// `script(params, callIndex)` — return `{ throw: err }` or `{ response: obj }`
// (default: a plain success). Module cache is cleared once on install so a
// single test gets a fresh module-level `_toolTurnReasoningRejected` /
// `_warnedToolTurnDegrade` state; multiple chat() calls against the returned
// provider share that state (needed to exercise the memo).
function withStubbedOpenAI(script) {
  const calls = [];
  const originalLoad = Module._load;
  Module._load = function(request, parent, ...rest) {
    if (request === 'openai') {
      return class FakeOpenAI {
        constructor() {
          this.chat = { completions: { create: async (params) => {
            const idx = calls.length;
            // Mutates `params.reasoning_effort` in place on retry — snapshot
            // so calls[idx] reflects what was actually sent on THIS attempt.
            calls.push({ ...params });
            const result = script(params, idx) || {};
            if (result.throw) throw result.throw;
            return result.response || { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} };
          } } };
          this.models = { list: async () => ({ [Symbol.asyncIterator]: async function*() {} }) };
        }
      };
    }
    return originalLoad.call(this, request, parent, ...rest);
  };
  delete require.cache[require.resolve('../llm/openai')];
  const openaiModule = require('../llm/openai');
  return {
    calls,
    createOpenAIProvider: openaiModule.createOpenAIProvider,
    chatCompletionsToolsRejectReasoning: openaiModule.chatCompletionsToolsRejectReasoning,
    TOOL_TURN_REJECTS_REASONING_RE: openaiModule.TOOL_TURN_REJECTS_REASONING_RE,
    restore: () => { Module._load = originalLoad; },
  };
}

const ONE_TOOL = [{ name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: {} } }];

test('gpt-5.4+ tool turns always degrade to none; no tools or non-family models pass effort through', async () => {
  const stub = withStubbedOpenAI(() => ({}));
  try {
    const provider = stub.createOpenAIProvider({ apiKey: 'unit-test-key' });

    const withMedium = await provider.chat({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL, reasoningEffort: 'medium' });
    assert.equal(stub.calls[0].reasoning_effort, 'none');
    assert.equal(withMedium.reasoningEffortApplied, 'none');
    assert.equal(withMedium.reasoningDegraded, 'tool-turn-family');

    const withNoEffort = await provider.chat({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL });
    assert.equal(stub.calls[1].reasoning_effort, 'none');
    assert.equal(withNoEffort.reasoningDegraded, 'tool-turn-default');

    const emptyTools = await provider.chat({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort: 'medium' });
    assert.equal(stub.calls[2].reasoning_effort, 'medium');
    assert.equal(emptyTools.reasoningDegraded, null);

    const nonFamily = await provider.chat({ model: 'gpt-5.1', messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL, reasoningEffort: 'medium' });
    assert.equal(stub.calls[3].reasoning_effort, 'medium');
    assert.equal(nonFamily.reasoningDegraded, null);
  } finally {
    stub.restore();
  }
});

test('a 400-once model retries once, degrades, and memoises for the next turn', async () => {
  const stub = withStubbedOpenAI((params, idx) => {
    if (idx === 0) return { throw: makeToolTurnError({ withParam: true, model: 'gpt-9x-quantum' }) };
    return {};
  });
  try {
    const provider = stub.createOpenAIProvider({ apiKey: 'unit-test-key' });

    const first = await provider.chat({ model: 'gpt-9x-quantum', messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL });
    assert.equal(stub.calls.length, 2, 'first turn: 400 then a retried success');
    assert.equal(stub.calls[0].reasoning_effort, undefined);
    assert.equal(stub.calls[1].reasoning_effort, 'none');
    assert.equal(first.reasoningDegraded, 'tool-turn-retry');
    assert.equal(first.reasoningEffortApplied, 'none');

    const second = await provider.chat({ model: 'gpt-9x-quantum', messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL });
    assert.equal(stub.calls.length, 3, 'second turn: memo hit, one call, no 400');
    assert.equal(stub.calls[2].reasoning_effort, 'none');
    assert.equal(second.reasoningDegraded, 'tool-turn-default');
  } finally {
    stub.restore();
  }
});

test('an unrelated 400 is rethrown without a retry', async () => {
  const otherError = Object.assign(new Error('400 invalid model id'), { status: 400, error: { message: 'invalid model id', type: 'invalid_request_error' } });
  const stub = withStubbedOpenAI(() => ({ throw: otherError }));
  try {
    const provider = stub.createOpenAIProvider({ apiKey: 'unit-test-key' });
    await assert.rejects(
      () => provider.chat({ model: 'gpt-9x-quantum', messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL, reasoningEffort: 'medium' }),
      (err) => err === otherError,
    );
    assert.equal(stub.calls.length, 1, 'no retry for an error that does not name reasoning_effort');
  } finally {
    stub.restore();
  }
});

test('a retry that also fails rethrows unchanged and classifies to the new signature', async () => {
  const { classifyProviderError } = require('../llm/provider-error');
  // Second throw has no err.error.param — proves the message-regex retry
  // branch as well as the param-based one.
  const secondFailure = Object.assign(
    new Error("400 Function tools with reasoning_effort are not supported for gpt-9x-quantum."),
    { status: 400, error: { message: 'Function tools with reasoning_effort are not supported for gpt-9x-quantum.', type: 'invalid_request_error' } },
  );
  const stub = withStubbedOpenAI((params, idx) => {
    if (idx === 0) return { throw: makeToolTurnError({ withParam: true, model: 'gpt-9x-quantum' }) };
    return { throw: secondFailure };
  });
  try {
    const provider = stub.createOpenAIProvider({ apiKey: 'unit-test-key' });
    await assert.rejects(
      () => provider.chat({ model: 'gpt-9x-quantum', messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL }),
      (err) => err === secondFailure,
    );
    assert.equal(stub.calls.length, 2, 'exactly one retry, then rethrow');
    const classified = classifyProviderError(secondFailure, { provider: 'openai', model: 'gpt-9x-quantum' });
    assert.equal(classified.signatureCode, 'TOOL_TURN_REASONING_UNSUPPORTED');
  } finally {
    stub.restore();
  }
});

test('chatCompletionsToolsRejectReasoning predicate table', () => {
  const stub = withStubbedOpenAI(() => ({}));
  try {
    const TRUE_IDS = [
      'gpt-5.4', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-5.10', 'gpt-6', 'gpt-6-astra',
      'gpt-5.4-mini-2026-08-01', 'GPT-5.6', 'gpt-5.9', 'gpt-7', 'gpt-8-nightly',
      'gpt-6.1', 'gpt-5.20', 'gpt-5.4@default', 'gpt-5.4.beta',
    ];
    const FALSE_IDS = [
      'gpt-5', 'gpt-5.1', 'gpt-5.2', 'gpt-5.3', 'gpt-5-codex', 'o1', 'o3',
      'o4-mini', 'gpt-4.1', 'gpt-4o', 'claude-opus-5', 'gemini-3.1-pro',
      'deepseek-v4', 'gpt-5.1-codex-preview', 'gpt-3.5-turbo', '', 'gpt-5x',
    ];
    for (const id of TRUE_IDS) {
      assert.equal(stub.chatCompletionsToolsRejectReasoning(id), true, `${id} should be TRUE`);
    }
    for (const id of FALSE_IDS) {
      assert.equal(stub.chatCompletionsToolsRejectReasoning(id), false, `${id} should be FALSE`);
    }
    assert.equal(TRUE_IDS.length + FALSE_IDS.length >= 30, true);
  } finally {
    stub.restore();
  }
});

test('500 concurrent tool turns across 5 NON-family models, one real 400 per model, exactly one retry each', async () => {
  // The original version used family model ids, whose proactive
  // degrade already sends 'none' on the first attempt — the stub's 400 (a
  // non-matching message) never triggered a retry, so `<=505` passed
  // trivially at exactly 500 calls. These ids do NOT match
  // TOOL_TURN_REJECTS_REASONING_RE (asserted below), so the only way each
  // model's first call avoids the probe-shaped 400 is the retry path.
  const perModelCalls = new Map();
  const stub = withStubbedOpenAI((params) => {
    const model = params.model;
    const n = perModelCalls.get(model) || 0;
    perModelCalls.set(model, n + 1);
    if (n === 0) return { throw: makeToolTurnError({ withParam: true, model }) };
    return {};
  });
  try {
    const provider = stub.createOpenAIProvider({ apiKey: 'unit-test-key' });
    const models = ['custom-reasoner-a', 'custom-reasoner-b', 'custom-reasoner-c', 'custom-reasoner-d', 'custom-reasoner-e'];
    for (const model of models) {
      assert.equal(stub.chatCompletionsToolsRejectReasoning(model), false, `${model} must not be a static family id`);
    }
    const tasks = [];
    for (const model of models) {
      for (let i = 0; i < 100; i += 1) {
        tasks.push(provider.chat({ model, messages: [{ role: 'user', content: 'hi' }], tools: ONE_TOOL }));
      }
    }
    const results = await Promise.allSettled(tasks);
    assert.equal(results.length, 500);
    assert.equal(results.every((r) => r.status === 'fulfilled'), true, 'every tool turn must succeed after its one retry');
    assert.equal(stub.calls.length >= 501, true, `expected >=501 SDK calls (500 + at least one retry), got ${stub.calls.length}`);
    assert.equal(stub.calls.length <= 505, true, `expected <=505 SDK calls (at most one retry per model), got ${stub.calls.length}`);
  } finally {
    stub.restore();
  }
});

// For the OpenAI adapter.
async function openaiCallOptions(config, context) {
  const { withUsageContext } = require('../llm/usage-accounting');
  const seen = [];
  const originalLoad = Module._load;
  Module._load = function(request, parent, ...rest) {
    if (request === 'openai') {
      return class FakeOpenAI {
        constructor() {
          this.chat = { completions: { create: async (params, options) => {
            seen.push(options);
            return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} };
          } } };
          this.models = { list: async () => ({ [Symbol.asyncIterator]: async function*() {} }) };
        }
      };
    }
    return originalLoad.call(this, request, parent, ...rest);
  };
  delete require.cache[require.resolve('../llm/openai')];
  try {
    const { createOpenAIProvider } = require('../llm/openai');
    const run = () => createOpenAIProvider(config).chat({ model: 'gpt-5.3-codex', messages: [{ role: 'user', content: 'hi' }] });
    await (context ? withUsageContext(context, run) : run());
    return seen[0];
  } finally {
    Module._load = originalLoad;
  }
}

test('OpenAI Portkey request carries stored metadata plus feature and role', async () => {
  const options = await openaiCallOptions(
    { apiKey: 'pk-test-0000', baseUrl: 'https://gateway.example.test/v1', customHeaders: { 'x-portkey-api-key': 'pk-test-0000', 'x-portkey-metadata': '{"env":"prod"}' } },
    { feature: 'knowledge-extraction', role: 'background' },
  );
  assert.deepEqual(JSON.parse(options.headers['x-portkey-metadata']), { env: 'prod', feature: 'knowledge-extraction', role: 'background' });
});

test('OpenAI non-Portkey config passes no metadata header', async () => {
  const options = await openaiCallOptions({ apiKey: 'unit-test-key' }, { feature: 'think', role: 'background' });
  assert.equal(options.headers, undefined);
});

test('OpenAI customHeaders object is unchanged after the request', async () => {
  const custom = { 'x-portkey-api-key': 'pk-test-0000', 'x-portkey-metadata': '{"env":"prod"}' };
  const before = JSON.parse(JSON.stringify(custom));
  await openaiCallOptions({ apiKey: 'pk-test-0000', baseUrl: 'https://gateway.example.test/v1', customHeaders: custom }, { feature: 'think', role: 'background' });
  assert.deepEqual(custom, before);
});
