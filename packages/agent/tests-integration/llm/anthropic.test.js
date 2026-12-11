'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildClientOptsFromEnv,
  createAnthropicProvider,
  createAnthropicFromEnv,
  portkeyMessagesUrl,
} = require('../../llm/anthropic');

describe('buildClientOptsFromEnv', () => {
  const saved = {};

  beforeEach(() => {
    // Save and clear relevant env vars
    for (const k of [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_CUSTOM_HEADERS_B64',
      'ANTHROPIC_CUSTOM_HEADERS',
    ]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('returns apiKey from ANTHROPIC_API_KEY (standard sk-ant-api key)', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-fakeKeyForTesting';
    const opts = buildClientOptsFromEnv();
    assert.equal(opts.apiKey, 'sk-ant-api03-fakeKeyForTesting');
    assert.equal(opts.authToken, undefined, 'standard API keys go through apiKey, not authToken');
  });

  it('routes sk-ant-oat- OAuth tokens through authToken (Bearer), not apiKey', () => {
    // Claude Code's `claude.ai login` issues sk-ant-oat-… tokens that the
    // Anthropic API only accepts as `Authorization: Bearer`, not `X-Api-Key`.
    process.env.ANTHROPIC_API_KEY = 'sk-ant-oat-fakeOAuthToken';
    const opts = buildClientOptsFromEnv();
    assert.equal(opts.authToken, 'sk-ant-oat-fakeOAuthToken');
    assert.equal(opts.apiKey, undefined, 'OAuth token must NOT land in apiKey field');
  });

  it('ANTHROPIC_AUTH_TOKEN always populates authToken (Bearer)', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-key';
    process.env.ANTHROPIC_AUTH_TOKEN = 'sk-bearer-token';
    const opts = buildClientOptsFromEnv();
    assert.equal(opts.authToken, 'sk-bearer-token');
    assert.equal(opts.apiKey, undefined, 'AUTH_TOKEN takes priority + clears apiKey');
  });

  it('returns baseURL from ANTHROPIC_BASE_URL', () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.com/v1';
    const opts = buildClientOptsFromEnv();
    assert.equal(opts.baseURL, 'https://gateway.example.com/v1');
  });

  it('parses ANTHROPIC_CUSTOM_HEADERS_B64', () => {
    const headers = 'x-portkey-api-key: pk-123\nx-portkey-provider: anthropic';
    process.env.ANTHROPIC_CUSTOM_HEADERS_B64 = Buffer.from(headers).toString('base64');
    const opts = buildClientOptsFromEnv();
    assert.equal(opts.defaultHeaders['x-portkey-api-key'], 'pk-123');
    assert.equal(opts.defaultHeaders['x-portkey-provider'], 'anthropic');
  });

  it('parses ANTHROPIC_CUSTOM_HEADERS as fallback', () => {
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'x-custom: value1';
    const opts = buildClientOptsFromEnv();
    assert.equal(opts.defaultHeaders['x-custom'], 'value1');
  });

  it('prefers B64 over plain custom headers', () => {
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'x-custom: plain';
    process.env.ANTHROPIC_CUSTOM_HEADERS_B64 = Buffer.from('x-custom: b64').toString('base64');
    const opts = buildClientOptsFromEnv();
    assert.equal(opts.defaultHeaders['x-custom'], 'b64');
  });

  it('returns empty defaultHeaders when no headers env set', () => {
    const opts = buildClientOptsFromEnv();
    assert.deepEqual(opts.defaultHeaders, {});
  });
});

describe('createAnthropicProvider', () => {
  it('creates provider with type "anthropic"', () => {
    const provider = createAnthropicProvider({ apiKey: 'sk-test' });
    assert.equal(provider.type, 'anthropic');
  });

  it('has chat function', () => {
    const provider = createAnthropicProvider({ apiKey: 'sk-test' });
    assert.equal(typeof provider.chat, 'function');
  });

  it('has listModels function', () => {
    const provider = createAnthropicProvider({ apiKey: 'sk-test' });
    assert.equal(typeof provider.listModels, 'function');
  });

  it('detects Portkey mode via customHeaders', () => {
    const provider = createAnthropicProvider({
      baseUrl: 'https://gateway.portkey.ai/v1',
      customHeaders: { 'x-portkey-api-key': 'pk-123' },
    });
    assert.equal(provider.type, 'anthropic');
    assert.equal(provider._isPortkey, true);
  });

  it('builds Portkey Anthropic messages URLs from public and private gateway bases', () => {
    assert.equal(portkeyMessagesUrl('https://api.portkey.ai'), 'https://api.portkey.ai/v1/messages');
    assert.equal(portkeyMessagesUrl('https://api.portkey.ai/v1'), 'https://api.portkey.ai/v1/messages');
    assert.equal(portkeyMessagesUrl('https://gateway.example.com/v1'), 'https://gateway.example.com/v1/messages');
    assert.equal(portkeyMessagesUrl('https://gateway.example.com'), 'https://gateway.example.com/v1/messages');
  });

  it('posts Anthropic-over-Portkey requests to the documented /v1/messages route', async () => {
    const oldFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), options });
      return {
        ok: true,
        async json() {
          return {
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
            model: '@anthropic/claude-haiku-4-5-20251001',
          };
        },
      };
    };
    try {
      const provider = createAnthropicProvider({
        baseUrl: 'https://api.portkey.ai',
        customHeaders: {
          'x-portkey-api-key': 'pk-test',
          'x-portkey-provider': 'anthropic',
        },
      });
      const response = await provider.chat({
        model: '@anthropic/claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 16,
      });

      assert.equal(response.content, 'ok');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://api.portkey.ai/v1/messages');
      assert.equal(calls[0].options.headers['x-portkey-api-key'], 'pk-test');
      assert.equal(calls[0].options.headers['x-portkey-provider'], 'anthropic');
      const body = JSON.parse(calls[0].options.body);
      assert.equal(body.model, '@anthropic/claude-haiku-4-5-20251001');
      assert.equal(body.max_tokens, 16);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  it('omits deprecated sampling params for Anthropic models that reject them', async () => {
    const oldFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), options });
      return {
        ok: true,
        async json() {
          return {
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
            model: '@anthropic/claude-opus-4-7',
          };
        },
      };
    };
    try {
      const provider = createAnthropicProvider({
        baseUrl: 'https://api.portkey.ai',
        customHeaders: { 'x-portkey-api-key': 'pk-test' },
      });
      await provider.chat({
        model: '@anthropic/claude-opus-4-7@default',
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 16,
        temperature: 0,
        top_p: 0.8,
        topK: 5,
      });

      assert.equal(calls.length, 1);
      const body = JSON.parse(calls[0].options.body);
      assert.equal(body.model, '@anthropic/claude-opus-4-7@default');
      assert.equal(body.temperature, undefined);
      assert.equal(body.top_p, undefined);
      assert.equal(body.top_k, undefined);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  it('retries once without sampling params when Anthropic reports a sampling-param incompatibility', async () => {
    // llm/request-compat.js's isAllowlistedAnthropicSamplingCompatibilityError
    // was deliberately hardened from free-text message matching to requiring a
    // STRUCTURED `err.providerError.signatureCode === 'UNSUPPORTED_PARAMETER'`
    // + a known `parameter` — see tests/request-compat-generations.test.js's
    // "requires exact provider, model, code, and parameter fields", which
    // explicitly asserts free text never authorizes a retry, and
    // tests/anthropic-streaming.test.js's sibling streaming coverage, which
    // injects the structured error via `_client`. This test predates that
    // hardening: it mocked a raw Portkey `fetch` 400 with only prose in the
    // body. The Portkey `client.messages.create` wrapper (llm/anthropic.js)
    // throws whatever llm/retry.js's fetchWithRetry raises — a plain Error
    // with only `.status`/`.responseBody`, never `.providerError` — so that
    // shape can NEVER satisfy the current (correct, security-hardened)
    // contract, structured or not. Updated to the same `_client` injection
    // pattern the streaming suite already uses for the non-streaming `chat()`
    // path, on a real recognized model (Claude 4.6, which does not
    // preemptively strip sampling params) so the compatibility retry is what
    // actually removes `temperature` from the second request.
    const requests = [];
    let calls = 0;
    const provider = createAnthropicProvider({
      apiKey: 'test-key',
      _client: {
        messages: {
          async create(request) {
            calls += 1;
            requests.push(request);
            if (calls === 1) {
              const error = new Error('structured unsupported parameter');
              error.status = 400;
              error.providerError = {
                signatureCode: 'UNSUPPORTED_PARAMETER',
                parameter: 'temperature',
              };
              throw error;
            }
            return {
              content: [{ type: 'text', text: 'ok after retry' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 1, output_tokens: 2 },
              model: 'claude-opus-4-6',
            };
          },
        },
      },
    });
    const response = await provider.chat({
      model: 'claude-opus-4-6',
      messages: [{ role: 'user', content: 'hello' }],
      maxTokens: 16,
      temperature: 0,
    });

    assert.equal(response.content, 'ok after retry');
    assert.equal(calls, 2);
    assert.equal(requests[0].temperature, 0);
    assert.equal(requests[1].temperature, undefined);
  });

  it('does not double-prefix private Portkey gateways that already include /v1', async () => {
    const oldFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        async json() {
          return {
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
            model: 'claude-haiku-4-5-20251001',
          };
        },
      };
    };
    try {
      const provider = createAnthropicProvider({
        baseUrl: 'https://gateway.example.internal/v1',
        customHeaders: { 'x-portkey-api-key': 'pk-test' },
      });
      await provider.chat({
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 16,
      });
      assert.deepEqual(urls, ['https://gateway.example.internal/v1/messages']);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  it('uses direct mode without Portkey headers', () => {
    const provider = createAnthropicProvider({ apiKey: 'sk-test' });
    assert.equal(provider._isPortkey, false);
  });

  it('throws an actionable error when Portkey headers are set but baseUrl is missing', () => {
    // Regression: if x-portkey-api-key is set without ANTHROPIC_BASE_URL, the
    // old code built `'/messages'` (relative URL) and Node's fetch died with
    // "Failed to parse URL from /messages" mid-stream. Now we fail loudly at
    // construction time with a message that names the env var to set.
    assert.throws(
      () => createAnthropicProvider({
        apiKey: 'sk-test',
        customHeaders: { 'x-portkey-api-key': 'pk-no-baseurl' },
      }),
      /Portkey.*baseUrl.*ANTHROPIC_BASE_URL/i
    );
    assert.throws(
      () => createAnthropicProvider({
        apiKey: 'sk-test',
        baseUrl: '',
        customHeaders: { 'x-portkey-api-key': 'pk-empty-baseurl' },
      }),
      /Portkey.*baseUrl.*ANTHROPIC_BASE_URL/i
    );
  });
});

describe('createAnthropicFromEnv', () => {
  const saved = {};

  beforeEach(() => {
    for (const k of [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_CUSTOM_HEADERS_B64',
      'ANTHROPIC_CUSTOM_HEADERS',
    ]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('creates provider from env vars', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-env-test';
    const provider = createAnthropicFromEnv();
    assert.equal(provider.type, 'anthropic');
    assert.equal(provider._isPortkey, false);
  });

  it('creates Portkey provider when env has Portkey headers', () => {
    const headers = 'x-portkey-api-key: pk-env\nx-portkey-provider: anthropic';
    process.env.ANTHROPIC_CUSTOM_HEADERS_B64 = Buffer.from(headers).toString('base64');
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.portkey.ai/v1';
    const provider = createAnthropicFromEnv();
    assert.equal(provider._isPortkey, true);
  });
});

describe('listModels', () => {
  it('returns expected model list (fallback when API unreachable)', async () => {
    // sk-test is a fake key — /v1/models will fail and we fall back to MODELS.
    const provider = createAnthropicProvider({ apiKey: 'sk-test' });
    const models = await provider.listModels();
    assert.ok(Array.isArray(models));
    assert.ok(models.length >= 4);

    const ids = models.map((m) => m.id);
    assert.ok(ids.includes('claude-opus-4-7'));
    assert.ok(ids.includes('claude-opus-4-6'));
    assert.ok(ids.includes('claude-sonnet-4-6'));
    assert.ok(ids.includes('claude-haiku-4-5-20251001'));
    assert.ok(!ids.includes('claude-3-5-sonnet-20241022'));

    // Each model has required fields
    for (const m of models) {
      assert.ok(m.id);
      assert.ok(m.name);
      assert.ok(m.capabilities);
    }
  });

  it('returns hardcoded fallback when no apiKey is provided', async () => {
    const provider = createAnthropicProvider({});
    const models = await provider.listModels();
    assert.ok(Array.isArray(models));
    assert.ok(models.length >= 4);
    assert.ok(models.some((m) => m.id === 'claude-opus-4-7'));
  });
});
