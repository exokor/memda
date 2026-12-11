'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  createOllamaProvider,
  capabilitiesForOllamaModel,
  resolveThinkValue,
  extractContextLengthFromModelInfo,
  recordOllamaPulledModelContextFact,
} = require('../../llm/ollama');

describe('Ollama provider', () => {
  it('should create a provider with type "ollama"', () => {
    const provider = createOllamaProvider();
    assert.equal(provider.type, 'ollama');
  });

  it('should have a chat function', () => {
    const provider = createOllamaProvider();
    assert.equal(typeof provider.chat, 'function');
  });

  it('should have a listModels function', () => {
    const provider = createOllamaProvider();
    assert.equal(typeof provider.listModels, 'function');
  });

  it('should have an isAvailable function', () => {
    const provider = createOllamaProvider();
    assert.equal(typeof provider.isAvailable, 'function');
  });

  it('accepts custom baseUrl config', () => {
    const provider = createOllamaProvider({ baseUrl: 'http://myhost:9999' });
    assert.equal(provider.type, 'ollama');
  });

  it('defaults gracefully with no config', () => {
    const provider = createOllamaProvider();
    assert.equal(provider.type, 'ollama');
  });

  it('passes Ollama thinking and expanded Gemma4 options to native chat', async (t) => {
    const originalFetch = global.fetch;
    let captured;
    t.after(() => { global.fetch = originalFetch; });
    global.fetch = async (url, opts) => {
      assert.equal(String(url), 'http://ollama.test/api/chat');
      captured = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          message: { content: 'Done', thinking: 'Reasoned plan' },
          prompt_eval_count: 10,
          eval_count: 20,
          prompt_eval_duration: 1_000_000_000,
          eval_duration: 2_000_000_000,
        }),
      };
    };

    const provider = createOllamaProvider({ baseUrl: 'http://ollama.test' });
    const result = await provider.chat({
      model: 'gemma4:e4b',
      messages: [{ role: 'user', content: 'solve it' }],
      maxTokens: 8192,
      temperature: 0,
      thinking: true,
    });

    assert.equal(captured.think, true);
    assert.equal(captured.options.num_predict, 8192);
    assert.equal(captured.options.temperature, 0);
    assert.equal(captured.options.num_ctx, 16384);
    assert.equal(result.content, 'Done');
    assert.equal(result.reasoningContent, 'Reasoned plan');
  });

  it('passes thinking and tools through the OpenAI-compatible tool path', async (t) => {
    const originalFetch = global.fetch;
    let captured;
    t.after(() => { global.fetch = originalFetch; });
    global.fetch = async (url, opts) => {
      assert.equal(String(url), 'http://ollama.test/v1/chat/completions');
      captured = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Using tools', reasoning: 'Tool plan' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 11, completion_tokens: 22 },
        }),
      };
    };

    const provider = createOllamaProvider({ baseUrl: 'http://ollama.test' });
    const result = await provider.chat({
      model: 'gemma4:26b',
      messages: [{ role: 'user', content: 'inspect' }],
      tools: [{ name: 'read_file', description: 'Read file', input_schema: { type: 'object' } }],
      maxTokens: 6144,
      temperature: 0,
      thinking: true,
    });

    assert.equal(captured.think, true);
    assert.equal(captured.max_tokens, 6144);
    assert.equal(captured.temperature, 0);
    assert.equal(captured.keep_alive, undefined);
    assert.equal(captured.options, undefined);
    assert.ok(Array.isArray(captured.tools));
    assert.equal(result.reasoningContent, 'Tool plan');
    assert.equal(result.usage.input, 11);
    assert.equal(result.usage.output, 22);
  });

  it('responseFormat: string json and the json_schema object map to format / response_format on both paths', async (t) => {
    const originalFetch = global.fetch;
    const bodies = [];
    t.after(() => { global.fetch = originalFetch; });
    global.fetch = async (url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return String(url).endsWith('/api/chat')
        ? { ok: true, json: async () => ({ message: { content: '{}' } }) }
        : { ok: true, json: async () => ({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] }) };
    };
    const schema = { type: 'object', properties: { a: { type: 'string' } } };
    const objectFormat = { type: 'json_schema', name: 'thing', schema };
    const provider = createOllamaProvider({ baseUrl: 'http://ollama.test' });
    const messages = [{ role: 'user', content: 'x' }];
    const tools = [{ name: 't', description: 'd', input_schema: { type: 'object' } }];
    await provider.chat({ model: 'gemma4:26b', messages, responseFormat: 'json' });
    await provider.chat({ model: 'gemma4:26b', messages, responseFormat: objectFormat });
    await provider.chat({ model: 'gemma4:26b', messages, tools, responseFormat: 'json' });
    await provider.chat({ model: 'gemma4:26b', messages, tools, responseFormat: objectFormat });
    assert.equal(bodies[0].format, 'json');
    assert.deepEqual(bodies[1].format, schema);
    assert.deepEqual(bodies[2].response_format, { type: 'json_object' });
    assert.deepEqual(bodies[3].response_format, { type: 'json_schema', json_schema: { name: 'thing', schema, strict: true } });
  });

  it('maps max reasoning to each Ollama model family strongest supported think value', () => {
    assert.equal(resolveThinkValue({ model: 'gemma4:e4b', reasoningEffort: 'max' }), true);
    assert.equal(resolveThinkValue({ model: 'gpt-oss:20b', reasoningEffort: 'max' }), 'high');
    assert.equal(resolveThinkValue({ model: 'gpt-oss:20b', reasoningEffort: 'medium' }), 'medium');
  });

  it('marks reasoning-capable Ollama chat models', () => {
    assert.deepEqual(capabilitiesForOllamaModel('gemma4:e4b-it-qat'), ['chat', 'code', 'tools', 'reasoning']);
    assert.deepEqual(capabilitiesForOllamaModel('gemma4:e4b'), ['chat', 'code', 'tools', 'reasoning']);
    assert.deepEqual(capabilitiesForOllamaModel('gpt-oss:20b'), ['chat', 'code', 'tools', 'reasoning']);
    assert.deepEqual(capabilitiesForOllamaModel('llama3.1:8b'), ['chat', 'code', 'tools']);
    assert.deepEqual(capabilitiesForOllamaModel('nomic-embed-text:latest'), ['embedding']);
  });

  it('listModels returns empty array when Ollama is not running', async () => {
    // Use a port that's almost certainly not running Ollama
    const provider = createOllamaProvider({ baseUrl: 'http://localhost:19999' });
    const models = await provider.listModels();
    assert.deepEqual(models, []);
  });

  it('marks chat models as tool-capable when listed by Ollama', async () => {
    const origFetch = global.fetch;
    const body = JSON.stringify({
      models: [
        { name: 'gemma4:e4b', size: 123 },
        { name: 'llama3.1:8b', size: 789 },
        { name: 'nomic-embed-text:latest', size: 456 },
      ],
    });
    global.fetch = async () => ({
      ok: true,
      text: async () => body,
    });
    try {
      const provider = createOllamaProvider();
      const models = await provider.listModels();
      assert.deepEqual(models, [
        {
          id: 'gemma4:e4b',
          name: 'gemma4:e4b',
          capabilities: ['chat', 'code', 'tools', 'reasoning'],
          size: 123,
        },
        {
          id: 'llama3.1:8b',
          name: 'llama3.1:8b',
          capabilities: ['chat', 'code', 'tools'],
          size: 789,
        },
      ]);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('disables Ollama thinking by default for native chat responses', async () => {
    const origFetch = global.fetch;
    let requestBody = null;
    global.fetch = async (_url, opts) => {
      requestBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          message: { role: 'assistant', content: 'READY' },
          prompt_eval_count: 3,
          eval_count: 1,
        }),
      };
    };
    try {
      const provider = createOllamaProvider();
      await provider.chat({
        model: 'gemma4:26b',
        messages: [{ role: 'user', content: 'hello' }],
      });
      assert.equal(requestBody.think, false);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('disables Ollama thinking by default for tool-capable chat requests', async () => {
    const origFetch = global.fetch;
    let requestBody = null;
    global.fetch = async (_url, opts) => {
      requestBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
        }),
      };
    };
    try {
      const provider = createOllamaProvider();
      await provider.chat({
        model: 'gemma4:26b',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [{
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        }],
      });
      assert.equal(requestBody.think, false);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('isAvailable returns false when Ollama is not running', async () => {
    const provider = createOllamaProvider({ baseUrl: 'http://localhost:19999' });
    const available = await provider.isAvailable();
    assert.equal(available, false);
  });

  // A loaded model's
  // /api/ps context_length is a provider-api model_facts fact, keyed on the
  // canonical model id. num_ctx (a chat request parameter, see
  // defaultNumCtxForModel) is NOT a fact and must never be written.
  describe('provider-api facts from /api/ps', () => {
    let brainEvents;
    let savedCapabilities;
    let upsertCalls;

    beforeEach(() => {
      brainEvents = require('../../lib/brain-events');
      try { savedCapabilities = brainEvents.getBrainCapabilities(); } catch { savedCapabilities = undefined; }
      upsertCalls = [];
      brainEvents.setBrainCapabilities({
        getModelFacts: () => null,
        upsertModelFacts: (row) => { upsertCalls.push(row); },
      });
    });

    afterEach(() => {
      if (savedCapabilities !== undefined) brainEvents.setBrainCapabilities(savedCapabilities);
    });

    it('records a provider-api context_window fact when /api/ps reports context_length', async () => {
      const origFetch = global.fetch;
      global.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/api/tags')) {
          return { ok: true, text: async () => JSON.stringify({ models: [{ name: 'gemma4:26b' }] }) };
        }
        if (u.endsWith('/api/ps')) {
          return {
            ok: true,
            text: async () => JSON.stringify({
              models: [{ name: 'gemma4:26b', context_length: 32768, expires_at: '2026-01-01T00:00:00Z' }],
            }),
          };
        }
        if (u.endsWith('/api/chat')) {
          return { ok: true, text: async () => JSON.stringify({ message: { content: 'OK' } }) };
        }
        throw new Error(`unexpected fetch: ${u}`);
      };
      try {
        const provider = createOllamaProvider();
        await provider.probeConnection({ model: 'gemma4:26b' });
      } finally {
        global.fetch = origFetch;
      }

      assert.equal(upsertCalls.length, 1, 'exactly one model_facts write for the loaded model');
      const fact = upsertCalls[0];
      assert.equal(fact.vendor, 'ollama');
      assert.equal(fact.context_window, 32768);
      assert.equal(fact.source, 'provider-api');
      assert.ok(!('num_ctx' in fact), 'num_ctx is a request parameter, never a fact column');
    });

    it('never writes a fact when the loaded model reports no context_length', async () => {
      const origFetch = global.fetch;
      global.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/api/tags')) {
          return { ok: true, text: async () => JSON.stringify({ models: [{ name: 'gemma4:26b' }] }) };
        }
        if (u.endsWith('/api/ps')) {
          return { ok: true, text: async () => JSON.stringify({ models: [{ name: 'gemma4:26b' }] }) };
        }
        if (u.endsWith('/api/chat')) {
          return { ok: true, text: async () => JSON.stringify({ message: { content: 'OK' } }) };
        }
        throw new Error(`unexpected fetch: ${u}`);
      };
      try {
        const provider = createOllamaProvider();
        await provider.probeConnection({ model: 'gemma4:26b' });
      } finally {
        global.fetch = origFetch;
      }

      assert.equal(upsertCalls.length, 0, 'no context_length reported means no fact write');
    });
  });

  // Follow-through: after a pull, /api/show's model_info reports a
  // `*.context_length` key whose architecture prefix varies per model
  // family (llama.*, gemma3.*, ...) — the fact write must not care which.
  describe('extractContextLengthFromModelInfo', () => {
    it('finds the context_length under any architecture-prefixed key', () => {
      assert.equal(extractContextLengthFromModelInfo({ 'llama.context_length': 8192 }), 8192);
      assert.equal(extractContextLengthFromModelInfo({ 'gemma3.context_length': '131072' }), 131072);
    });

    it('returns null (never NaN/0) when there is no usable context_length', () => {
      assert.equal(extractContextLengthFromModelInfo({}), null);
      assert.equal(extractContextLengthFromModelInfo(null), null);
      assert.equal(extractContextLengthFromModelInfo({ 'llama.context_length': 0 }), null);
      assert.equal(extractContextLengthFromModelInfo({ 'llama.context_length': 'nope' }), null);
    });
  });

  describe('recordOllamaPulledModelContextFact (post-pull /api/show)', () => {
    let brainEvents;
    let savedCapabilities;
    let upsertCalls;

    beforeEach(() => {
      brainEvents = require('../../lib/brain-events');
      try { savedCapabilities = brainEvents.getBrainCapabilities(); } catch { savedCapabilities = undefined; }
      upsertCalls = [];
      brainEvents.setBrainCapabilities({
        getModelFacts: () => null,
        upsertModelFacts: (row) => { upsertCalls.push(row); },
      });
    });

    afterEach(() => {
      if (savedCapabilities !== undefined) brainEvents.setBrainCapabilities(savedCapabilities);
    });

    it('writes a provider-api fact (never a route override) from /api/show after a pull', async () => {
      const origFetch = global.fetch;
      global.fetch = async (url) => {
        assert.ok(String(url).endsWith('/api/show'));
        return { ok: true, text: async () => JSON.stringify({ model_info: { 'gemma3.context_length': 32768 } }) };
      };
      try {
        const ok = await recordOllamaPulledModelContextFact('http://127.0.0.1:11434', 'gemma4:26b');
        assert.equal(ok, true);
      } finally {
        global.fetch = origFetch;
      }
      assert.equal(upsertCalls.length, 1);
      assert.equal(upsertCalls[0].source, 'provider-api');
      assert.equal(upsertCalls[0].context_window, 32768);
      assert.equal(upsertCalls[0].vendor, 'ollama');
    });

    it('is a no-op when /api/show fails, without throwing', async () => {
      const origFetch = global.fetch;
      global.fetch = async () => ({ ok: false, status: 500, text: async () => '' });
      try {
        const ok = await recordOllamaPulledModelContextFact('http://127.0.0.1:11434', 'gemma4:26b');
        assert.equal(ok, false);
      } finally {
        global.fetch = origFetch;
      }
      assert.equal(upsertCalls.length, 0);
    });
  });
});
