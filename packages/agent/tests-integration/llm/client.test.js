'use strict';

const { describe, it, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

// Hermetic brain stub for the WHOLE file, installed before anything requires
// llm/client. Without it, requiring the real brain (a) executes brain.js's
// module-load side effects — including loading the repo-root .env into
// process.env (brain.js _envPath), which re-injects MEMDA_PROVIDER /
// MEMDA_AUTH_METHOD mid-suite on a dev machine — and (b) lets registry
// bootstrap open the user's LIVE multi-GB brain DB, so kv-precedence reads the
// developer's real memda_provider. Unit tests here must never touch either.
// `stubKv` is shared with the precedence suite below.
const stubKv = {};
const _brainPath = require.resolve('../../brain');
const _savedBrainModule = require.cache[_brainPath];
const _brainStubExports = {
  getKv: (key) => stubKv[key],
  getProviderAuthMethod: () => null,
  getPreferredModelProviderForType: () => null,
  getDb: () => { throw new Error('brain stubbed in llm/client unit tests'); },
};
require.cache[_brainPath] = {
  id: _brainPath, filename: _brainPath, loaded: true,
  exports: _brainStubExports,
};
// llm/client.js reads brain through lib/brain-events.js's injected
// capabilities singleton now, not `require('../brain')` — the require.cache swap above no
// longer reaches it (the real brain.js module body, which calls setBrainCapabilities(), never
// runs while this stub occupies its cache slot). Seed the SAME singleton with the SAME stub
// object directly so the rest of this file's brain-kv precedence assertions still hold.
const _brainEventsModule = require('../../lib/brain-events');
let _savedBrainCapabilities;
try { _savedBrainCapabilities = _brainEventsModule.getBrainCapabilities(); } catch { _savedBrainCapabilities = undefined; }
_brainEventsModule.setBrainCapabilities(_brainStubExports);
after(() => {
  if (_savedBrainModule) require.cache[_brainPath] = _savedBrainModule;
  else delete require.cache[_brainPath];
  if (_savedBrainCapabilities !== undefined) _brainEventsModule.setBrainCapabilities(_savedBrainCapabilities);
});

describe('llm/client', () => {
  // --------------------------------------------------------
  // createClient
  // --------------------------------------------------------

  describe('createClient', () => {
    it('creates an anthropic provider', () => {
      const { createClient } = require('../../llm/client');
      const provider = createClient('anthropic', { apiKey: 'test' });
      assert.equal(provider.type, 'anthropic');
      assert.equal(typeof provider.chat, 'function');
      assert.equal(typeof provider.listModels, 'function');
    });

    it('creates an openai provider', () => {
      const { createClient } = require('../../llm/client');
      const provider = createClient('openai', { apiKey: 'test' });
      assert.equal(provider.type, 'openai');
      assert.equal(typeof provider.chat, 'function');
    });

    it('creates a google provider', () => {
      const { createClient } = require('../../llm/client');
      const provider = createClient('google', { apiKey: 'test' });
      assert.equal(provider.type, 'google');
      assert.equal(typeof provider.chat, 'function');
    });

    it('creates an ollama provider', () => {
      const { createClient } = require('../../llm/client');
      const provider = createClient('ollama', {});
      assert.equal(provider.type, 'ollama');
      assert.equal(typeof provider.chat, 'function');
    });

    it('throws on unknown provider type', () => {
      const { createClient } = require('../../llm/client');
      assert.throws(
        () => createClient('unknown', {}),
        { message: 'Unknown provider type: unknown' },
      );
    });

    it('uses the OpenAI-compatible runtime for unknown Portkey catalog providers', () => {
      const { createClient } = require('../../llm/client');
      const provider = createClient('fireworks-ai', {
        apiKey: 'unit-portkey-key',
        baseUrl: 'https://api.portkey.ai/v1',
        customHeaders: { 'x-portkey-api-key': 'unit-portkey-key' },
      });
      assert.equal(provider.type, 'openai');
      assert.equal(typeof provider.chat, 'function');
      assert.equal(typeof provider.listModels, 'function');
    });

    it('uses the OpenAI-compatible runtime for custom direct providers', () => {
      const { createClient } = require('../../llm/client');
      const provider = createClient('openai-compatible-fireworks', {
        apiKey: 'unit-custom-key',
        baseUrl: 'https://api.fireworks.ai/inference/v1',
      });
      assert.equal(provider.type, 'openai');
      assert.equal(typeof provider.chat, 'function');
      assert.equal(typeof provider.listModels, 'function');
    });
  });

  // --------------------------------------------------------
  // getDefaultClient / resetDefaultClient
  // --------------------------------------------------------

  describe('getDefaultClient', () => {
    const savedKey = process.env.ANTHROPIC_API_KEY;
    const savedAuthMethod = process.env.MEMDA_AUTH_METHOD;

    beforeEach(() => {
      const { resetDefaultClient } = require('../../llm/client');
      resetDefaultClient();
      process.env.ANTHROPIC_API_KEY = 'test-key-for-default';
      delete stubKv.memda_provider;
      delete stubKv.memda_model;
      // A MEMDA_AUTH_METHOD leaking from the invoking shell (or a dev .env)
      // flips anthropic/openai resolution to the claude-cli/codex-cli clients.
      delete process.env.MEMDA_AUTH_METHOD;
    });

    afterEach(() => {
      const { resetDefaultClient } = require('../../llm/client');
      resetDefaultClient();
      delete stubKv.memda_provider;
      delete stubKv.memda_model;
      if (savedKey !== undefined) process.env.ANTHROPIC_API_KEY = savedKey;
      else delete process.env.ANTHROPIC_API_KEY;
      if (savedAuthMethod !== undefined) process.env.MEMDA_AUTH_METHOD = savedAuthMethod;
      else delete process.env.MEMDA_AUTH_METHOD;
    });

    it('returns an anthropic provider by default', () => {
      const { getDefaultClient } = require('../../llm/client');
      const client = getDefaultClient();
      assert.equal(client.type, 'anthropic');
    });

    it('returns ollama provider when kv memda_provider=ollama', () => {
      stubKv.memda_provider = 'ollama';
      const { getDefaultClient } = require('../../llm/client');
      const client = getDefaultClient();
      assert.equal(client.type, 'ollama');
    });

    it('returns openai provider when kv memda_provider=openai', () => {
      stubKv.memda_provider = 'openai';
      process.env.OPENAI_API_KEY = 'test-openai-key';
      const { getDefaultClient } = require('../../llm/client');
      const client = getDefaultClient();
      assert.equal(client.type, 'openai');
      delete process.env.OPENAI_API_KEY;
    });

    it('returns google provider when kv memda_provider=google', () => {
      stubKv.memda_provider = 'google';
      process.env.GOOGLE_API_KEY = 'test-google-key';
      const { getDefaultClient } = require('../../llm/client');
      const client = getDefaultClient();
      assert.equal(client.type, 'google');
      delete process.env.GOOGLE_API_KEY;
    });

    it('caches the client across calls', () => {
      const { getDefaultClient } = require('../../llm/client');
      const a = getDefaultClient();
      const b = getDefaultClient();
      assert.equal(a, b, 'should return the same cached instance');
    });

    it('resetDefaultClient clears the cache', () => {
      const { getDefaultClient, resetDefaultClient } = require('../../llm/client');
      const a = getDefaultClient();
      resetDefaultClient();
      const b = getDefaultClient();
      assert.notEqual(a, b, 'should return a new instance after reset');
    });
  });

  describe('getDefaultProviderType / getDefaultModel', () => {
    afterEach(() => {
      delete stubKv.memda_provider;
      delete stubKv.memda_model;
    });

    it('defaults to anthropic', () => {
      const { getDefaultProviderType } = require('../../llm/client');
      assert.equal(getDefaultProviderType(), 'anthropic');
    });

    it('reads the kv memda_provider', () => {
      stubKv.memda_provider = 'Ollama';
      const { getDefaultProviderType } = require('../../llm/client');
      assert.equal(getDefaultProviderType(), 'ollama');
    });

    it('returns provider-specific default model', () => {
      stubKv.memda_provider = 'ollama';
      const { getDefaultModel } = require('../../llm/client');
      assert.equal(getDefaultModel(), 'gemma4:e4b');
    });

    it('kv memda_model overrides provider default', () => {
      stubKv.memda_provider = 'ollama';
      stubKv.memda_model = 'llama3.1:8b';
      const { getDefaultModel } = require('../../llm/client');
      assert.equal(getDefaultModel(), 'llama3.1:8b');
    });

    it('ignores a kv memda_model that belongs to a different provider', () => {
      stubKv.memda_provider = 'google';
      stubKv.memda_model = 'claude-haiku-4-5-20251001';
      const { getDefaultModel } = require('../../llm/client');
      assert.equal(getDefaultModel(), 'gemini-2.5-flash');
    });

    it('coerces explicit model to provider default when incompatible', () => {
      const { resolveCompatibleModel } = require('../../llm/client');
      assert.equal(
        resolveCompatibleModel('claude-haiku-4-5-20251001', 'google'),
        'gemini-2.5-flash'
      );
    });
  });

  // The brain kv holds the user's CURRENT default (every UI/API default change
  // writes it). MEMDA_PROVIDER/MEMDA_MODEL in process.env are never read at
  // call time: the daemon seeds them into kv ONCE at boot
  // (agent.js seedChatDefaultFromEnv), so a stale .env cannot resurrect a
  // replaced provider on restart.
  describe('default precedence: env is never read; boot seeds kv once', () => {
    const savedProvider = process.env.MEMDA_PROVIDER;
    const savedModel = process.env.MEMDA_MODEL;

    beforeEach(() => {
      delete stubKv.memda_provider;
      delete stubKv.memda_model;
    });

    afterEach(() => {
      if (savedProvider !== undefined) process.env.MEMDA_PROVIDER = savedProvider;
      else delete process.env.MEMDA_PROVIDER;
      if (savedModel !== undefined) process.env.MEMDA_MODEL = savedModel;
      else delete process.env.MEMDA_MODEL;
    });

    it('kv memda_provider is the default; a stale MEMDA_PROVIDER env is ignored', () => {
      stubKv.memda_provider = 'ollama';
      process.env.MEMDA_PROVIDER = 'deepseek';
      const { getDefaultProviderType } = require('../../llm/client');
      assert.equal(getDefaultProviderType(), 'ollama');
    });

    it('MEMDA_PROVIDER env alone does not choose the provider (kv empty -> anthropic)', () => {
      process.env.MEMDA_PROVIDER = 'deepseek';
      const { getDefaultProviderType } = require('../../llm/client');
      assert.equal(getDefaultProviderType(), 'anthropic');
    });

    it('with env MEMDA_MODEL=x and kv memda_model=y the default model is y', () => {
      stubKv.memda_provider = 'ollama';
      stubKv.memda_model = 'gemma4:e4b';
      process.env.MEMDA_MODEL = 'llama3.1:8b';
      const { getDefaultModel } = require('../../llm/client');
      assert.equal(getDefaultModel(), 'gemma4:e4b');
    });

    it('a kv memda_model from a different provider is skipped; env is not consulted', () => {
      stubKv.memda_provider = 'ollama';
      stubKv.memda_model = 'deepseek-v4-flash'; // inconsistent kv — the match guard must skip it
      process.env.MEMDA_MODEL = 'llama3.1:8b';
      const { getDefaultModel } = require('../../llm/client');
      assert.equal(getDefaultModel(), 'gemma4:e4b');
    });

    it('seedChatDefaultFromEnv seeds an empty kv once; a second call never overwrites', () => {
      // agent.js is the daemon entry (requiring it boots Memda), so evaluate its local seed function.
      const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'agent.js'), 'utf8');
      const fnSrc = src.slice(src.indexOf('function seedChatDefaultFromEnv'), src.indexOf('\n}\n', src.indexOf('function seedChatDefaultFromEnv')) + 3);
      const seedChatDefaultFromEnv = new Function(`${fnSrc}; return seedChatDefaultFromEnv;`)();
      const store = {};
      const brain = { getKv: (k) => store[k], setKv: (k, v) => { store[k] = v; } };
      const first = seedChatDefaultFromEnv(brain, { MEMDA_PROVIDER: 'ollama', MEMDA_MODEL: 'gemma4:e4b' });
      assert.equal(first.seeded, true);
      assert.equal(store.memda_provider, 'ollama');
      assert.equal(store.memda_model, 'gemma4:e4b');
      const second = seedChatDefaultFromEnv(brain, { MEMDA_PROVIDER: 'openai', MEMDA_MODEL: 'gpt-5.4' });
      assert.equal(second.seeded, false);
      assert.equal(store.memda_provider, 'ollama');
      assert.equal(store.memda_model, 'gemma4:e4b');
    });
  });

  // --------------------------------------------------------
  // index.js re-exports
  // --------------------------------------------------------

  describe('llm/index re-exports', () => {
    it('exports createClient from client.js', () => {
      const llm = require('../../llm');
      assert.equal(typeof llm.createClient, 'function');
      assert.equal(typeof llm.getDefaultClient, 'function');
      assert.equal(typeof llm.resetDefaultClient, 'function');
    });

    it('exports tool-adapter functions', () => {
      const llm = require('../../llm');
      assert.equal(typeof llm.toOpenAI, 'function');
      assert.equal(typeof llm.toGemini, 'function');
      assert.equal(typeof llm.toAnthropic, 'function');
      assert.equal(typeof llm.messagesToOpenAI, 'function');
      assert.equal(typeof llm.responseFromAnthropic, 'function');
      assert.equal(typeof llm.responseFromOpenAI, 'function');
      assert.equal(typeof llm.responseFromGemini, 'function');
    });

    it('exports provider factories', () => {
      const llm = require('../../llm');
      assert.equal(typeof llm.createAnthropicProvider, 'function');
      assert.equal(typeof llm.createOpenAIProvider, 'function');
      assert.equal(typeof llm.createGoogleProvider, 'function');
      assert.equal(typeof llm.createOllamaProvider, 'function');
    });

    it('exports anthropic helpers', () => {
      const llm = require('../../llm');
      assert.equal(typeof llm.createAnthropicFromEnv, 'function');
      assert.equal(typeof llm.buildClientOptsFromEnv, 'function');
    });
  });
});

// The default provider/model selection reads the brain kv ONLY. getDefaultProviderType()/
// getDefaultModel() once fell back to `SELECT value FROM brain_metadata WHERE key =
// 'memda_provider'` (and 'memda_model') when the capabilities object had no getKv. Nothing
// ever wrote those keys to brain_metadata (its only writers are `local_engine`, the
// migrator's `storage_brand` stamp and test fixtures; the commit that added the read
// persisted the setup value to kv_store), so the fallback is deleted. These pin it: a
// capabilities object exposing a brain_metadata reader (getDb) but no getKv must NOT be
// consulted, and the built-in default wins instead.
describe('default provider/model read the brain kv only', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const PART_PATH = path.join(__dirname, '..', '..', 'llm', 'client', 'parts', '01-functions.js');
  const envKeys = ['MEMDA_ERROR_SINK', 'MEMDA_PROVIDER', 'MEMDA_MODEL'];
  const saved = {};

  // Counts prepare() calls: the deleted code reached it, the current code must not.
  function brainMetadataTap(value) {
    const seen = [];
    const db = { prepare(sql) { seen.push(sql); return { get: () => ({ value }) }; } };
    return { seen, getDb: () => db };
  }
  function withCapabilities(caps, fn) {
    _brainEventsModule.setBrainCapabilities(caps);
    try { fn(); } finally { _brainEventsModule.setBrainCapabilities(_brainStubExports); }
  }

  beforeEach(() => {
    for (const key of envKeys) saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    // A capabilities object with no getKv makes the read throw inside its try/catch;
    // keep the error sink from doing any I/O.
    process.env.MEMDA_ERROR_SINK = '0';
    delete process.env.MEMDA_PROVIDER;
    delete process.env.MEMDA_MODEL;
  });
  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('the provider comes from getKv, never from brain_metadata', () => {
    const { getDefaultProviderType } = require('../../llm/client');
    const tap = brainMetadataTap('openai');
    withCapabilities({ getKv: (key) => ({ memda_provider: 'Ollama' })[key], ...tap }, () => {
      assert.equal(getDefaultProviderType(), 'ollama');
      assert.deepEqual(tap.seen, [], 'brain_metadata must not be queried for memda_provider');
    });
  });

  it('a capabilities object without getKv falls back to the built-in default, not brain_metadata', () => {
    const { getDefaultProviderType } = require('../../llm/client');
    const tap = brainMetadataTap('openai');
    withCapabilities({ ...tap }, () => {
      assert.equal(getDefaultProviderType(), 'anthropic');
      assert.deepEqual(tap.seen, [], 'the deleted brain_metadata fallback must not be reached');
    });
  });

  it('the model comes from getKv, never from brain_metadata', () => {
    const { getDefaultModel } = require('../../llm/client');
    const tap = brainMetadataTap('claude-sonnet-4-5-20250929');
    withCapabilities({ getKv: (key) => ({ memda_provider: 'ollama', memda_model: 'llama3.1:8b' })[key], ...tap }, () => {
      assert.equal(getDefaultModel(), 'llama3.1:8b');
      assert.deepEqual(tap.seen, [], 'brain_metadata must not be queried for memda_model');
    });
  });

  it('a capabilities object without getKv yields the provider default model, not brain_metadata', () => {
    const { getDefaultModel, getDefaultModelForProvider } = require('../../llm/client');
    const tap = brainMetadataTap('claude-sonnet-4-5-20250929');
    withCapabilities({ ...tap }, () => {
      assert.equal(getDefaultModel(), getDefaultModelForProvider('anthropic'));
      assert.notEqual(getDefaultModel(), 'claude-sonnet-4-5-20250929');
      assert.deepEqual(tap.seen, [], 'the deleted brain_metadata fallback must not be reached');
    });
  });

  it('the source carries no brain_metadata read (and no capability probe) at either site', () => {
    const source = fs.readFileSync(PART_PATH, 'utf8');
    assert.ok(!/FROM\s+brain_metadata/i.test(source), 'the brain_metadata fallback read was deleted and must not come back');
    assert.ok(!source.includes("typeof brain.getKv === 'function'"), 'the getKv capability probe was deleted: every brain exposes getKv');
  });
});
