'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const client = require('../llm/client');
const providerRegistry = require('../llm/registry');
const { buildDefaultProviderChain } = require('../llm/default-fallback');
const { run: runRuntimeExecution } = require('../lib/runtime-execution-context');
const embeddings = require('../embeddings');

function withTempBrain(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-default-client-'));
    brain.closeDb(true);
    brain.initDb(path.join(dir, 'brain.db'));
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.setKv('memda_provider', '');
    brain.setKv('memda_model', '');
    client.resetDefaultClient();
    try {
      await fn();
    } finally {
      client.resetDefaultClient();
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('openai codex_cli primary default normalizes stale persisted model to codex-cli default', withTempBrain(() => {
  brain.upsertModelProvider({
    id: 'openai-portkey',
    name: 'OpenAI via Portkey',
    type: 'openai',
    apiKeyEncrypted: 'unit-secret',
    enabled: 1,
  });
  brain.upsertModelRegistryEntry({
    id: 'openai-portkey:gpt-5.3-codex',
    providerId: 'openai-portkey',
    modelId: 'gpt-5.3-codex',
    displayName: 'GPT-5.3 Codex',
    capabilities: ['chat', 'code'],
    enabled: 1,
  });
  brain.setProviderAuthMethod('openai', 'codex_cli');
  brain.setDefaultProviderSelection({
    type: 'openai',
    requestedModel: 'gpt-5.3-codex',
    targetModel: 'gpt-5.3-codex',
  });

  const primary = client._internals._resolvePrimaryDefault();

  assert.equal(primary.type, 'codex-cli');
  assert.equal(primary.model, 'gpt-5.5');
}));

test('getDefaultClient forwards runtime and caller cancellation through Anthropic env factory', withTempBrain(async () => {
  providerRegistry.ensureBootstrapped();
  const anthropicEntry = providerRegistry.get('anthropic');
  const observed = [];
  let onProviderCall = null;
  const rawProvider = {
    type: 'anthropic',
    name: 'synthetic-anthropic-env',
    displayName: 'Synthetic environment Anthropic',
    capabilities: { tools: true, vision: false },
    async chat(options) {
      const entry = { options, receiver: this };
      observed.push(entry);
      onProviderCall?.(entry);
      return new Promise((_resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('synthetic provider aborted'), {
          name: 'AbortError',
        }));
        if (options.signal?.aborted) onAbort();
        else options.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const originalChat = rawProvider.chat;
  const savedEnv = {};
  for (const key of ['MEMDA_PROVIDER', 'MEMDA_AUTH_METHOD', 'MEMDA_DEFAULT_FALLBACK']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.MEMDA_DEFAULT_FALLBACK = '0';
  providerRegistry.register({ ...anthropicEntry, envFactory: () => rawProvider }, { replace: true });
  client.resetDefaultClient();

  try {
    const runtimeController = new AbortController();
    const callerForRuntime = new AbortController();
    let runtimeStarted;
    const runtimeStartedPromise = new Promise((resolve) => { runtimeStarted = resolve; });
    onProviderCall = (entry) => {
      const resolve = runtimeStarted;
      runtimeStarted = null;
      onProviderCall = null;
      resolve(entry);
    };
    const runtimeDefaultClient = client.getDefaultClient();
    assert.equal(runtimeDefaultClient.type, 'anthropic');
    assert.equal(runtimeDefaultClient.name, 'synthetic-anthropic-env');
    assert.equal(runtimeDefaultClient.displayName, 'Synthetic environment Anthropic');
    assert.strictEqual(runtimeDefaultClient.capabilities, rawProvider.capabilities);
    const runtimePending = runRuntimeExecution({ signal: runtimeController.signal }, () => (
      runtimeDefaultClient.chat({
        messages: [{ role: 'user', content: 'ping' }],
        signal: callerForRuntime.signal,
        requestId: 'runtime-composition',
      })
    ));
    const runtimeObserved = await runtimeStartedPromise;
    assert.notEqual(runtimeObserved.options.signal, callerForRuntime.signal,
      'the raw provider should receive the caller and runtime signals combined');
    assert.equal(runtimeObserved.options.signal.aborted, false);
    assert.equal(runtimeObserved.options.requestId, 'runtime-composition');
    assert.equal(runtimeObserved.receiver, rawProvider);
    runtimeController.abort();
    await assert.rejects(runtimePending, (error) => error.name === 'AbortError');
    assert.equal(runtimeObserved.options.signal.aborted, true);
    assert.equal(callerForRuntime.signal.aborted, false);

    client.resetDefaultClient();
    const callerOnly = new AbortController();
    const runtimeForCaller = new AbortController();
    let callerStarted;
    const callerStartedPromise = new Promise((resolve) => { callerStarted = resolve; });
    onProviderCall = (entry) => {
      const resolve = callerStarted;
      callerStarted = null;
      onProviderCall = null;
      resolve(entry);
    };
    const callerPending = runRuntimeExecution({ signal: runtimeForCaller.signal }, () => (
      client.getDefaultClient().chat({
        messages: [{ role: 'user', content: 'ping' }],
        signal: callerOnly.signal,
        requestId: 'caller-composition',
      })
    ));
    const callerObserved = await callerStartedPromise;
    assert.ok(callerObserved.options.signal);
    assert.notEqual(callerObserved.options.signal, callerOnly.signal);
    assert.notEqual(callerObserved.options.signal, runtimeForCaller.signal);
    assert.equal(callerObserved.options.signal.aborted, false);
    assert.equal(callerObserved.options.requestId, 'caller-composition');
    assert.equal(callerObserved.receiver, rawProvider);
    callerOnly.abort();
    await assert.rejects(callerPending, (error) => error.name === 'AbortError');
    assert.equal(callerObserved.options.signal.aborted, true);
    assert.equal(runtimeForCaller.signal.aborted, false);
    assert.equal(observed.length, 2);
    assert.strictEqual(rawProvider.chat, originalChat);
  } finally {
    client.resetDefaultClient();
    providerRegistry.register(anthropicEntry, { replace: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}));

// buildDefaultProviderChain
// now walks ONLY deps.routes, by provider_id identity — there is no more type-key
// rank donation to guard against, because a route naming a deleted provider simply
// resolves to no row (skipped), and a same-type row that is not itself listed can
// never enter the chain, listed or not, dead route or not.
test('a route naming a deleted provider is skipped; a same-type row not itself listed never enters either', () => {
  const rows = [
    { id: 'y-row', type: 'openai', enabled: 1, auth_method: 'api_key', api_key_encrypted: 'yk' },
    { id: 'z-row', type: 'anthropic', enabled: 1, auth_method: 'api_key', api_key_encrypted: 'zk' },
  ];
  const fakeBrain = {
    getModelProviderWithKey: (id) => rows.find((r) => r.id === id) || null, // x-row-deleted: no matching row
    // (fallback-chain link eligibility): a listed link enters only when chatLinkVerdict
    // admits it, so the fixture declares z-row's model chat-capable in the registry.
    getModelRegistryEntry: (key) => (key === 'z-row:claude-haiku-4-5-20251001'
      ? { enabled: 1, capabilities: ['chat', 'tools'], capabilities_source: 'declared' }
      : null),
  };
  const createClient = (type) => ({ type, capabilities: { tools: true } });

  const chain = buildDefaultProviderChain({
    brain: fakeBrain,
    createClient,
    buildPrimary: () => null,
    routes: [
      { provider_id: 'x-row-deleted', runtime_type: 'openai', order: 1 }, // dead route: no matching row
      { provider_id: 'z-row', runtime_type: 'anthropic', model_id: 'claude-haiku-4-5-20251001', order: 2 },
      // y-row is NOT listed at all — sharing x-row-deleted's type must not resurrect it.
    ],
    isCliAvailable: () => false,
    env: {},
  });

  assert.deepEqual(chain.map((c) => c.id), ['z-row'],
    'the dead route (x-row-deleted) resolves to no row and is skipped; y-row, sharing its type but never listed, must never enter the chain either');
});

// Embeddings: the Google credential site consults the row the
// policy prefers, never the first row of the type.
test('embeddings Google credential resolution consults getPreferredModelProviderForType, not find', () => {
  const savedGoogleKey = process.env.GOOGLE_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  let calls = 0;
  const adapter = {
    listModelProviders: () => { throw new Error('must not fall back to find() when getPreferredModelProviderForType is available'); },
    getModelProviderWithKey: (id) => ({ api_key_encrypted: `key-for-${id}` }),
    getPreferredModelProviderForType: (type) => { calls += 1; assert.equal(type, 'google'); return { id: 'google-row-a' }; },
  };
  embeddings._setAdapterForTesting(adapter);
  try {
    const cred = embeddings._resolveGoogleCredential();
    assert.equal(calls, 1);
    assert.deepEqual(cred, { type: 'api_key', token: 'key-for-google-row-a', expired: false });
  } finally {
    embeddings._setAdapterForTesting(null);
    if (savedGoogleKey !== undefined) process.env.GOOGLE_API_KEY = savedGoogleKey;
  }
});
