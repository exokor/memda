'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript } = require('@memda/shared/repo-root');

const brain = require('../brain');
const {
  buildRoutingPolicy,
  getFallbackPolicy,
  getFallbackRoutes,
  getPersistedRoutingPolicy,
  getRoutingPolicySettings,
  routeIdentity,
  seedFallbackRoutes,
  setFallbackPrimary,
  setFallbackRoutes,
  setRoutingPolicySettings,
} = require('../llm/routing-policy');
const { recordProviderHealthStatus } = require('../llm/provider-health-state');
const { buildDefaultProviderChain } = require('../llm/default-fallback');

// The file's ONE initDb() call site: withTempBrain opens through it and so does a simulated restart.
function openBrain(dbPath) {
  brain.closeDb(true);
  brain.initDb(dbPath);
}

function withTempBrain(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-routing-policy-'));
    openBrain(path.join(dir, 'brain.db'));
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.setKv('memda_provider', '');
    brain.setKv('memda_model', '');
    try {
      await fn();
    } finally {
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const OFFLINE = { env: {}, isCliAvailable: () => false };
const ids = (routes) => routes.map((route) => route.id);
// The stored list exactly as persisted (order + identity + model) -- what "byte-identical" compares.
const storedList = () => brain.getModelRoutingPolicy('default').routes.effective
  .map((route) => `${route.order}|${routeIdentity(route)}|${route.model_id}`);

function addProvider({ id, name, type, model, apiKeyEncrypted = 'unit-secret', authMethod }) {
  brain.upsertModelProvider({
    id,
    name,
    type,
    apiKeyEncrypted,
    enabled: 1,
  });
  if (authMethod) brain.setProviderAuthMethod(type, authMethod);
  if (model) {
    brain.upsertModelRegistryEntry({
      id: `${id}:${model}`,
      providerId: id,
      modelId: model,
      displayName: model,
      capabilities: ['chat', 'tools'],
      enabled: 1,
    });
  }
}

test('routing policy builds visible fallback chain without leaking credentials', withTempBrain(() => {
  addProvider({
    id: 'ollama-local',
    name: 'Ollama Local',
    type: 'ollama',
    model: 'gemma4:e4b',
    apiKeyEncrypted: '',
  });
  addProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    model: 'deepseek-v4-pro',
    apiKeyEncrypted: 'unit-deepseek-secret',
  });
  brain.setDefaultProviderSelection({
    type: 'ollama',
    requestedModel: 'gemma4:e4b',
    targetModel: 'gemma4:e4b',
  });

  const policy = buildRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
  });

  assert.equal(policy.settings.mode, 'smart');
  assert.equal(policy.default.status, 'usable');
  assert.equal(policy.chain[0].provider_type, 'ollama');
  assert.equal(policy.chain[0].role, 'primary');
  const deepseekFallback = policy.chain.find((candidate) => candidate.provider_type === 'deepseek' && candidate.role === 'fallback');
  assert.ok(deepseekFallback);
  assert.equal(deepseekFallback.model, 'deepseek-v4-pro');
  assert.equal(JSON.stringify(policy).includes('unit-deepseek-secret'), false);
}));

test('a typesafe provider card never joins the routing chain or the seeded fallback list', withTempBrain(() => {
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  addProvider({ id: 'typesafe-default', name: 'TypeSafe AI', type: 'typesafe', model: 'jev-latest' });
  brain.setDefaultProviderSelection({ type: 'deepseek', requestedModel: 'deepseek-v4-pro', targetModel: 'deepseek-v4-pro' });
  const policy = buildRoutingPolicy({ brain, ...OFFLINE });
  assert.equal(policy.chain.some((c) => c.provider_type === 'typesafe'), false);
  seedFallbackRoutes({ brain, ...OFFLINE });
  assert.equal(JSON.stringify(getFallbackRoutes({ brain, ...OFFLINE })).includes('typesafe'), false);
}));

test('firstEnabledModelForProvider skips a decide-only Jev model and picks the next one', () => {
  const { firstEnabledModelForProvider } = require('../llm/routing-policy')._internals;
  const fakeBrain = (models) => ({ listModelsByProvider: () => models });

  // An openrouter row whose first enabled model is Jev: the next real model wins.
  assert.equal(firstEnabledModelForProvider(fakeBrain([
    { id: 'a', model_id: 'typesafe/jev-1.13', enabled: 1 },
    { id: 'b', model_id: 'openai/gpt-x', enabled: 1 },
  ]), 'openrouter-int-x', 'openrouter'), 'openai/gpt-x');
  // The direct-OpenRouter row type too.
  assert.equal(firstEnabledModelForProvider(fakeBrain([
    { id: 'a', model_id: '~typesafe/jev-latest', enabled: 1 },
    { id: 'b', model_id: 'openai/gpt-5', enabled: 1 },
  ]), 'openrouter-direct', 'openai-compatible-openrouter'), 'openai/gpt-5');
  // A Jev-only card yields '' (no chat model on this route).
  assert.equal(firstEnabledModelForProvider(fakeBrain([
    { id: 'a', model_id: 'typesafe/jev-1.13', enabled: 1 },
  ]), 'openrouter-int-x', 'openrouter'), '');
  // Disabled rows are still skipped, and a non-Jev first model is unchanged.
  assert.equal(firstEnabledModelForProvider(fakeBrain([
    { id: 'a', model_id: 'typesafe/jev-1.13', enabled: 0 },
    { id: 'b', model_id: 'openai/gpt-x', enabled: 1 },
  ]), 'openrouter-int-x', 'openrouter'), 'openai/gpt-x');
  assert.equal(firstEnabledModelForProvider(fakeBrain([
    { id: 'a', model_id: 'openai/gpt-x', enabled: 1 },
    { id: 'b', model_id: 'typesafe/jev-1.13', enabled: 1 },
  ]), 'openrouter-int-x', 'openrouter'), 'openai/gpt-x');
  // typesafe/jev-router is a chat product, not decide-only, under openrouter.
  assert.equal(firstEnabledModelForProvider(fakeBrain([
    { id: 'a', model_id: 'typesafe/jev-router', enabled: 1 },
  ]), 'openrouter-int-x', 'openrouter'), 'typesafe/jev-router');
  // No provider type passed (legacy caller): the identity rule still applies.
  assert.equal(firstEnabledModelForProvider(fakeBrain([
    { id: 'a', model_id: 'typesafe/jev-1.13', enabled: 1 },
    { id: 'b', model_id: 'openai/gpt-x', enabled: 1 },
  ]), 'openrouter-int-x'), 'openai/gpt-x');
});

test('seeding writes ONE stored list (effective), stamps seeded_at, and reads never write', withTempBrain(() => {
  addProvider({ id: 'ollama-local', name: 'Ollama Local', type: 'ollama', model: 'gemma4:e4b', apiKeyEncrypted: '' });
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'gemma4:e4b', targetModel: 'gemma4:e4b' });

  // Before the seed: a pure preview. Nothing is written on a read-write brain either.
  const rowsBefore = brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_routing_policy_routes').get().c;
  const policiesBefore = brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_routing_policies').get().c;
  const preview = getFallbackPolicy({ brain, ...OFFLINE });
  assert.equal(preview.seeded, false);
  assert.deepEqual(ids(preview.routes), ['ollama-local', 'deepseek-default']);
  assert.deepEqual(preview.available, []);
  assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_routing_policy_routes').get().c, rowsBefore, 'a GET writes no route rows');
  assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_routing_policies').get().c, policiesBefore, 'a GET does not even create the policy row');
  assert.equal(brain.getModelRoutingPolicy('default').policy.seeded_at, null);

  const seeded = seedFallbackRoutes({ brain, ...OFFLINE });
  assert.deepEqual(ids(seeded), ['ollama-local', 'deepseek-default']);
  const snapshot = brain.getModelRoutingPolicy('default');
  assert.ok(snapshot.policy.seeded_at, 'seeded_at is stamped');
  const sources = brain.getDb().prepare('SELECT DISTINCT source FROM model_routing_policy_routes').all().map((row) => row.source);
  assert.deepEqual(sources, ['effective'], 'only the effective layer exists');

  const persisted = getPersistedRoutingPolicy({ brain, ...OFFLINE });
  assert.equal(persisted.seeded, true);
  assert.equal(persisted.persisted, true);
  assert.equal(persisted.chain[1].provider_type, 'deepseek');
  assert.deepEqual(persisted.chain, persisted.routes);
  assert.equal(JSON.stringify(persisted).includes('unit-secret'), false);
  // no-op when already seeded
  const before = storedList();
  seedFallbackRoutes({ brain, ...OFFLINE });
  assert.deepEqual(storedList(), before);
}));

test('an empty suggestion never stamps seeded_at (a fresh install seeds later)', withTempBrain(() => {
  assert.deepEqual(seedFallbackRoutes({ brain, ...OFFLINE }), []);
  assert.equal(brain.getModelRoutingPolicy('default').policy.seeded_at, null);
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  assert.deepEqual(ids(seedFallbackRoutes({ brain, ...OFFLINE })), ['deepseek-default']);
  assert.ok(brain.getModelRoutingPolicy('default').policy.seeded_at);
}));

test('seeding ignores transient health: a provider whose circuit is open is still seeded', withTempBrain(() => {
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  addProvider({ id: 'moonshot-default', name: 'Moonshot', type: 'moonshot', model: 'kimi-k2' });
  brain.setDefaultProviderSelection({ type: 'deepseek', requestedModel: 'deepseek-v4-pro', targetModel: 'deepseek-v4-pro' });
  const base = Date.now();
  for (const [i, ok] of [[0, false], [1, true], [2, false], [3, false]]) {
    recordProviderHealthStatus({
      provider: 'moonshot', model: 'kimi-k2', ok, source: 'unit-test', error_type: ok ? undefined : 'timeout',
      error: ok ? undefined : 'timeout', checked_at: new Date(base + i * 1000).toISOString(),
    }, { brain });
  }
  const live = buildRoutingPolicy({ brain, ...OFFLINE });
  assert.equal(live.chain.some((c) => c.provider_type === 'moonshot'), false, 'fixture: the live chain drops the open circuit');
  assert.deepEqual(ids(seedFallbackRoutes({ brain, ...OFFLINE })), ['deepseek-default', 'moonshot-default']);
}));

test('a default change moves/inserts the route at position 1 and changes nothing else', withTempBrain(() => {
  addProvider({ id: 'ollama-local', name: 'Ollama Local', type: 'ollama', model: 'gemma4:e4b', apiKeyEncrypted: '' });
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'gemma4:e4b', targetModel: 'gemma4:e4b' });
  seedFallbackRoutes({ brain, ...OFFLINE });
  assert.deepEqual(storedList().map((r) => r.split('|')[1]), ['ollama-local', 'deepseek-default']);
  // openai (codex CLI auth) is added AFTER the seed: available only, never in the list.
  addProvider({ id: 'openai-default', name: 'OpenAI', type: 'openai', model: 'gpt-5.3-codex', authMethod: 'codex_cli' });
  assert.deepEqual(ids(getFallbackPolicy({ brain, ...OFFLINE }).routes), ['ollama-local', 'deepseek-default']);
  assert.deepEqual(ids(getFallbackPolicy({ brain, ...OFFLINE }).available), ['openai-default']);

  brain.setDefaultProviderSelection({ type: 'openai', requestedModel: 'gpt-5.3-codex', targetModel: 'gpt-5.3-codex' });
  const moved = setFallbackPrimary({ brain, providerId: 'openai-default', ...OFFLINE });
  assert.deepEqual(ids(moved), ['openai-default', 'ollama-local', 'deepseek-default'], 'inserted at position 1, the rest keep their order');
  assert.equal(moved[0].runtime_type, 'codex-cli');
  assert.equal(moved[0].model_id, 'gpt-5.5', 'the primary model follows the card default through the CLI-runtime mapping');
  const policy = getFallbackPolicy({ brain, ...OFFLINE });
  assert.equal(policy.routes[0].role, 'primary');
  assert.equal(policy.default.provider_type, 'openai');

  // Moving an already-listed route (by type, as the default hooks do) is a pure reorder.
  brain.setDefaultProviderSelection({ type: 'deepseek', requestedModel: 'deepseek-v4-pro', targetModel: 'deepseek-v4-pro' });
  const reordered = setFallbackPrimary({ brain, providerType: 'deepseek', ...OFFLINE });
  assert.deepEqual(ids(reordered), ['deepseek-default', 'openai-default', 'ollama-local']);
  const stable = storedList();
  setFallbackPrimary({ brain, providerType: 'deepseek', ...OFFLINE });
  assert.deepEqual(storedList(), stable, 'repeating the same default change is byte-identical');
}));

test('setFallbackRoutes reorders and removes, the primary stays, unknown ids throw, reset reseeds', withTempBrain(() => {
  addProvider({ id: 'ollama-local', name: 'Ollama Local', type: 'ollama', model: 'gemma4:e4b', apiKeyEncrypted: '' });
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  addProvider({ id: 'moonshot-default', name: 'Moonshot', type: 'moonshot', model: 'kimi-k2' });
  brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'gemma4:e4b', targetModel: 'gemma4:e4b' });
  seedFallbackRoutes({ brain, ...OFFLINE });
  const seededIds = ids(getFallbackPolicy({ brain, ...OFFLINE }).routes);
  assert.equal(seededIds.length, 3);
  assert.equal(seededIds[0], 'ollama-local');

  // The primary cannot be moved or removed by input; moonshot first, deepseek removed.
  const edited = setFallbackRoutes({
    brain, ...OFFLINE,
    routes: [{ id: 'moonshot-default' }, { id: 'deepseek-default' }, { id: 'ollama-local', enabled: false }],
  });
  assert.deepEqual(ids(edited), ['ollama-local', 'moonshot-default', 'deepseek-default']);
  const removed = setFallbackRoutes({ brain, ...OFFLINE, routes: [{ id: 'moonshot-default' }] });
  assert.deepEqual(ids(removed), ['ollama-local', 'moonshot-default']);
  const policy = getFallbackPolicy({ brain, ...OFFLINE });
  assert.deepEqual(ids(policy.routes), ['ollama-local', 'moonshot-default']);
  assert.deepEqual(ids(policy.available), ['deepseek-default'], 'a removed route is offered, never dropped from the world');
  assert.deepEqual(brain.getModelRoutingPolicy('default').routes.effective.map((r) => r.enabled), [true, true], 'a removed route is absent, not enabled=0');

  // Legacy editor shape: derive identity, enabled:false = absent.
  const legacy = setFallbackRoutes({
    brain, ...OFFLINE,
    routes: [
      { route_key: 'x', provider_id: 'deepseek-default', provider_type: 'deepseek', runtime_type: 'deepseek', model: 'deepseek-v4-pro', enabled: true },
      { route_key: 'y', provider_id: 'moonshot-default', provider_type: 'moonshot', runtime_type: 'moonshot', enabled: false },
    ],
  });
  assert.deepEqual(ids(legacy), ['ollama-local', 'deepseek-default']);

  const before = storedList();
  assert.throws(() => setFallbackRoutes({ brain, ...OFFLINE, routes: [{ id: 'missing-provider' }] }),
    (err) => err.code === 'unknown_route' && err.id === 'missing-provider');
  assert.deepEqual(storedList(), before, 'a rejected save writes nothing');

  const reset = seedFallbackRoutes({ brain, ...OFFLINE, reseed: true });
  assert.equal(reset.length, 3, 'reset reseeds the suggested list');
  assert.deepEqual(getFallbackPolicy({ brain, ...OFFLINE }).available, []);
}));

test('strict mode exposes only the provider-card default', withTempBrain(() => {
  addProvider({
    id: 'ollama-local',
    name: 'Ollama Local',
    type: 'ollama',
    model: 'gemma4:e4b',
    apiKeyEncrypted: '',
  });
  addProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    model: 'deepseek-v4-pro',
  });
  brain.setDefaultProviderSelection({
    type: 'ollama',
    requestedModel: 'gemma4:e4b',
    targetModel: 'gemma4:e4b',
  });
  setRoutingPolicySettings(brain, { mode: 'strict', cli_tail: false });

  const policy = buildRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => true,
  });

  assert.equal(policy.settings.mode, 'strict');
  assert.deepEqual(policy.chain.map((candidate) => candidate.provider_type), ['ollama']);
  assert.ok(policy.excluded.some((candidate) => candidate.provider_type === 'deepseek'));
  assert.ok(policy.excluded.some((candidate) => candidate.excluded_reason.includes('Strict mode')));

  // The stored list is independent of the mode; the read primitive applies it.
  seedFallbackRoutes({ brain, ...OFFLINE });
  assert.deepEqual(ids(getFallbackPolicy({ brain, ...OFFLINE }).routes), ['ollama-local', 'deepseek-default']);
  assert.deepEqual(ids(getFallbackRoutes({ brain })), ['ollama-local'], 'strict mode -> only the primary');
  setRoutingPolicySettings(brain, { mode: 'smart', cli_tail: false });
  assert.deepEqual(ids(getFallbackRoutes({ brain })), ['ollama-local', 'deepseek-default']);
  brain.upsertModelProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', apiKeyEncrypted: 'unit-secret', enabled: 0 });
  assert.deepEqual(ids(getFallbackRoutes({ brain })), ['ollama-local'], 'a disabled provider card is skipped at runtime even when listed');
  assert.equal(getFallbackPolicy({ brain, ...OFFLINE }).routes[1].status, 'provider_disabled');
}));

test('refresh repairs a missing default from configured providers', withTempBrain(() => {
  addProvider({
    id: 'moonshot-default',
    name: 'Moonshot',
    type: 'moonshot',
    model: 'kimi-k2',
  });

  const before = buildRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
  });
  assert.equal(before.default.status, 'auto-selected');
  assert.equal(brain.getKv('memda_provider'), '');

  const after = buildRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
    repairDefault: true,
  });

  assert.equal(brain.getKv('memda_provider'), 'moonshot');
  assert.equal(after.default.status, 'usable');
  assert.equal(after.default.provider_type, 'moonshot');
  assert.ok(after.actions.some((action) => action.type === 'default_provider_selected'));
  assert.ok(getRoutingPolicySettings(brain).last_refreshed_at);
}));

test('single persisted provider timeout stays visible but does not remove a provider from the fallback chain', withTempBrain(() => {
  addProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    model: 'deepseek-v4-pro',
  });
  addProvider({
    id: 'moonshot-default',
    name: 'Moonshot',
    type: 'moonshot',
    model: 'kimi-k2',
  });
  brain.setDefaultProviderSelection({
    type: 'deepseek',
    requestedModel: 'deepseek-v4-pro',
    targetModel: 'deepseek-v4-pro',
  });
  recordProviderHealthStatus({
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    ok: false,
    source: 'unit-test',
    error_type: 'timeout',
    error: 'provider timed out',
  }, { brain });

  const policy = buildRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
  });

  assert.equal(policy.default.status, 'usable');
  assert.equal(policy.chain[0].provider_type, 'deepseek');
  assert.equal(policy.chain[0].health.status, 'error');
  assert.equal(policy.chain[0].health.failure_rate_pct, 100);
  assert.equal(policy.chain[0].health.low_sample, true);
  assert.equal(policy.excluded.some((candidate) => candidate.provider_type === 'deepseek'), false);
}));

test('persisted routing policy keeps model-specific health exact for provider-card routes', withTempBrain(() => {
  addProvider({
    id: 'openai-portkey',
    name: 'OpenAI via Portkey',
    type: 'openai',
    model: 'gpt-5.3-codex',
    authMethod: 'codex_cli',
  });
  addProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    model: 'deepseek-v4-pro',
  });
  brain.setDefaultProviderSelection({
    type: 'openai',
    requestedModel: 'gpt-5.3-codex',
    targetModel: 'gpt-5.3-codex',
  });

  seedFallbackRoutes({ brain, ...OFFLINE });
  const materialized = getFallbackPolicy({ brain, ...OFFLINE });
  assert.equal(materialized.chain[0].provider_type, 'openai');
  assert.equal(materialized.chain[0].runtime_type, 'codex-cli');
  assert.equal(materialized.chain[0].health.status, 'unknown');

  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.4',
    ok: false,
    source: 'unit-test',
    error_type: 'timeout',
    error: 'Aborted',
  }, { brain });

  const persisted = getPersistedRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
  });

  assert.equal(persisted.chain[0].provider_type, 'openai');
  assert.equal(persisted.chain[0].runtime_type, 'codex-cli');
  assert.equal(persisted.chain[0].model, 'gpt-5.5');
  assert.equal(persisted.chain[0].health.status, 'unknown');
  assert.equal(persisted.chain[0].health.persisted_status, null);
}));

test('persisted routing policy exposes failure rate for exact model health', withTempBrain(() => {
  addProvider({
    id: 'openai-portkey',
    name: 'OpenAI via Portkey',
    type: 'openai',
    model: 'gpt-5.3-codex',
    authMethod: 'codex_cli',
  });
  addProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    model: 'deepseek-v4-pro',
  });
  brain.setDefaultProviderSelection({
    type: 'openai',
    requestedModel: 'gpt-5.3-codex',
    targetModel: 'gpt-5.3-codex',
  });

  seedFallbackRoutes({ brain, ...OFFLINE });

  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.5',
    ok: false,
    source: 'unit-test',
    error_type: 'timeout',
    error: 'Aborted',
  }, { brain });

  const persisted = getPersistedRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
  });

  assert.equal(persisted.chain[0].health.status, 'error');
  assert.equal(persisted.chain[0].health.persisted_status.model, 'gpt-5.5');
  assert.equal(persisted.chain[0].health.failure_rate_pct, 100);
  assert.equal(persisted.chain[0].health.failures, 1);
  assert.equal(persisted.chain[0].health.total, 1);
  assert.equal(persisted.chain[0].health.low_sample, true);
}));

test('persisted routing policy ignores expired low-sample health rows', withTempBrain(() => {
  addProvider({
    id: 'openai-portkey',
    name: 'OpenAI via Portkey',
    type: 'openai',
    model: 'gpt-5.3-codex',
    authMethod: 'codex_cli',
  });
  addProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    model: 'deepseek-v4-pro',
  });
  brain.setDefaultProviderSelection({
    type: 'openai',
    requestedModel: 'gpt-5.3-codex',
    targetModel: 'gpt-5.3-codex',
  });

  seedFallbackRoutes({ brain, ...OFFLINE });

  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.5',
    ok: false,
    source: 'unit-test',
    error_type: 'timeout',
    error: 'old aborted probe',
    checked_at: new Date(Date.now() - (11 * 60 * 1000)).toISOString(),
  }, { brain });

  const persisted = getPersistedRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
  });

  assert.equal(persisted.chain[0].provider_type, 'openai');
  assert.equal(persisted.chain[0].runtime_type, 'codex-cli');
  assert.equal(persisted.chain[0].model, 'gpt-5.5');
  assert.equal(persisted.chain[0].health.status, 'unknown');
  assert.equal(persisted.chain[0].health.persisted_status, null);
}));

test('persisted routing policy shows a circuit-open route as excluded but never rewrites the stored list', withTempBrain(() => {
  addProvider({
    id: 'openai-portkey',
    name: 'OpenAI via Portkey',
    type: 'openai',
    model: 'gpt-5.3-codex',
    authMethod: 'codex_cli',
  });
  addProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    model: 'deepseek-v4-pro',
  });
  brain.setDefaultProviderSelection({
    type: 'openai',
    requestedModel: 'gpt-5.3-codex',
    targetModel: 'gpt-5.3-codex',
  });

  seedFallbackRoutes({ brain, ...OFFLINE });
  const materialized = getFallbackPolicy({ brain, ...OFFLINE });
  assert.equal(materialized.chain[0].provider_type, 'openai');
  assert.equal(materialized.chain[0].runtime_type, 'codex-cli');
  const listBefore = storedList();

  const base = Date.now();
  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.5',
    ok: false,
    source: 'unit-test',
    error_type: 'timeout',
    error: 'first timeout',
    checked_at: new Date(base).toISOString(),
  }, { brain });
  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.5',
    ok: true,
    source: 'unit-test',
    checked_at: new Date(base + 1000).toISOString(),
  }, { brain });
  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.5',
    ok: false,
    source: 'unit-test',
    error_type: 'timeout',
    error: 'second timeout',
    checked_at: new Date(base + 2000).toISOString(),
  }, { brain });
  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.5',
    ok: false,
    source: 'unit-test',
    error_type: 'timeout',
    error: 'third timeout',
    checked_at: new Date(base + 3000).toISOString(),
  }, { brain });

  const persisted = getPersistedRoutingPolicy({
    brain,
    env: {},
    isCliAvailable: () => false,
  });

  // The list is the stored list. An open circuit is display state (excluded) and
  // isDown's call-time job; it never removes the route from the list or the primitive.
  assert.equal(persisted.chain[0].provider_type, 'openai');
  assert.equal(persisted.chain[0].health.circuit_breaker.state, 'open');
  assert.deepEqual(ids(getFallbackRoutes({ brain })), ['openai-portkey', 'deepseek-default']);
  assert.deepEqual(storedList(), listBefore);
  assert.equal(persisted.excluded[0].provider_type, 'openai');
  assert.equal(persisted.excluded[0].health.circuit_breaker.state, 'open');
  assert.equal(persisted.circuit_breakers.length, 1);
  assert.equal(persisted.circuit_breakers[0].provider, 'codex-cli');
}));


test('deleting a provider removes its route in the same transaction (no dead ids, ever)', withTempBrain(() => {
  addProvider({ id: 'ollama-local', name: 'Ollama Local', type: 'ollama', model: 'gemma4:e4b', apiKeyEncrypted: '' });
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'gemma4:e4b', targetModel: 'gemma4:e4b' });
  seedFallbackRoutes({ brain, ...OFFLINE });
  assert.equal(brain.getModelRoutingPolicy('default').routes.effective.length, 2);

  brain.deleteModelProvider('deepseek-default');

  const after = brain.getModelRoutingPolicy('default');
  assert.deepEqual(after.routes.effective.map((r) => r.provider_id), ['ollama-local']);
  const policy = getFallbackPolicy({ brain, ...OFFLINE });
  assert.deepEqual(ids(policy.routes), ['ollama-local']);
  assert.deepEqual(policy.available, [], 'a deleted provider is not offered either');
  assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS c FROM model_routing_policy_routes WHERE provider_id = 'deepseek-default'").get().c, 0);
}));

test('provider add/edit/enable/catalog change/restart leave the list byte-identical; a removed provider is never resurrected', withTempBrain(() => {
  addProvider({ id: 'ollama-local', name: 'Ollama Local', type: 'ollama', model: 'gemma4:e4b', apiKeyEncrypted: '' });
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  addProvider({ id: 'moonshot-default', name: 'Moonshot', type: 'moonshot', model: 'kimi-k2' });
  brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'gemma4:e4b', targetModel: 'gemma4:e4b' });
  seedFallbackRoutes({ brain, ...OFFLINE });
  // The user removes Moonshot in the editor.
  setFallbackRoutes({ brain, ...OFFLINE, routes: [{ id: 'deepseek-default' }] });
  const frozen = storedList();
  assert.equal(frozen.some((row) => row.includes('moonshot-default')), false);

  // Every routing-input writer, in turn. None may touch the list.
  brain.upsertModelProvider({ id: 'moonshot-default', name: 'Moonshot renamed', type: 'moonshot', apiKeyEncrypted: 'unit-secret', enabled: 1 });
  brain.upsertModelProvider({ id: 'deepseek-default', name: 'DeepSeek edited', type: 'deepseek', apiKeyEncrypted: 'other-secret', enabled: 1 });
  brain.setProviderRoutePolicy({ type: 'deepseek', policy: 'direct' });
  brain.upsertModelRegistryEntry({ id: 'moonshot-default:kimi-k3', providerId: 'moonshot-default', modelId: 'kimi-k3', displayName: 'kimi-k3', capabilities: ['chat'], enabled: 1 });
  brain.disableModelRegistryEntry('moonshot-default:kimi-k2');
  brain.upsertModelRegistryEntry({ id: 'deepseek-default:deepseek-v5', providerId: 'deepseek-default', modelId: 'deepseek-v5', displayName: 'v5', capabilities: ['chat'], enabled: 1 });
  brain.deleteModelRegistryByProvider('deepseek-default');
  brain.disableModelProviderByType('deepseek');
  brain.enableModelProviderByType('deepseek');
  brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'gemma4:e4b', targetModel: 'gemma4:e4b' });
  addProvider({ id: 'zai-default', name: 'Z.ai', type: 'zai', model: 'glm-5' });
  assert.deepEqual(storedList(), frozen, 'the stored list is byte-identical after every writer');

  // Reads (any number, any order, a "restart" = re-open) never regenerate either.
  getFallbackPolicy({ brain, ...OFFLINE });
  getFallbackRoutes({ brain });
  getPersistedRoutingPolicy({ brain, ...OFFLINE });
  openBrain(brain.getDb().name);
  assert.deepEqual(storedList(), frozen, 'a restart does not reseed');
  seedFallbackRoutes({ brain, ...OFFLINE });
  assert.deepEqual(storedList(), frozen, 'the owner boot seed is a no-op once seeded_at is set');

  // The removed provider and the new provider are OFFERED, never listed.
  const policy = getFallbackPolicy({ brain, ...OFFLINE });
  assert.equal(policy.routes.some((r) => r.id === 'moonshot-default'), false, 'a catalog model change does not resurrect a removed provider');
  assert.deepEqual(ids(policy.available).sort(), ['moonshot-default', 'zai-default']);

  // A no-op upsert still leaves updated_at alone (kept from the generation-counter era).
  const updatedAt = brain.getModelProvider('zai-default').updated_at;
  brain.upsertModelProvider({ id: 'zai-default', name: 'Z.ai', type: 'zai', apiKeyEncrypted: 'unit-secret', enabled: 1 });
  assert.equal(brain.getModelProvider('zai-default').updated_at, updatedAt);
}));

// The default-chain integration proof — buildDefaultProviderChain,
// fed the real getFallbackRoutes() output, never lets a removed/unlisted provider back
// in, even enabled and keyed. RED on the old buildDefaultProviderChain (it enumerated
// brain.listModelProviders() and appended moonshot-default at rank Infinity).
test('a route removed from the stored list never enters the default chain', withTempBrain(() => {
  addProvider({ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', model: 'claude-haiku-4-5-20251001' });
  addProvider({ id: 'google-default', name: 'Google', type: 'google', model: 'gemini-2.5-flash' });
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  addProvider({ id: 'moonshot-default', name: 'Moonshot', type: 'moonshot', model: 'kimi-k2' });
  brain.setDefaultProviderSelection({ type: 'anthropic', requestedModel: 'claude-haiku-4-5-20251001', targetModel: 'claude-haiku-4-5-20251001' });
  seedFallbackRoutes({ brain, ...OFFLINE });
  // The stored list is [anthropic, google, deepseek] — moonshot is excluded.
  setFallbackRoutes({ brain, ...OFFLINE, routes: [{ id: 'anthropic-default' }, { id: 'google-default' }, { id: 'deepseek-default' }] });

  let moonshotFactoryCalls = 0;
  const createClient = (type) => {
    if (type === 'moonshot') moonshotFactoryCalls++;
    return { type, capabilities: { tools: true } };
  };
  const buildPrimary = () => ({ id: 'anthropic-default', type: 'anthropic', client: createClient('anthropic') });
  const routes = getFallbackRoutes({ brain });
  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary, routes, isCliAvailable: () => false, env: {},
  });

  assert.deepEqual(chain.map((c) => c.id), ['anthropic-default', 'google-default', 'deepseek-default']);
  assert.equal(moonshotFactoryCalls, 0, 'moonshot is enabled and keyed but not listed — its client factory must never be invoked');
}));

test('unseeded brain: buildDefaultProviderChain matches the getFallbackRoutes() pre-seed preview', withTempBrain(() => {
  addProvider({ id: 'ollama-local', name: 'Ollama Local', type: 'ollama', model: 'gemma4:e4b', apiKeyEncrypted: '' });
  addProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', model: 'deepseek-v4-pro' });
  brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'gemma4:e4b', targetModel: 'gemma4:e4b' });
  // No seedFallbackRoutes call — the brain stays unseeded.
  assert.equal(brain.getModelRoutingPolicy('default').policy.seeded_at, null);

  const preview = getFallbackRoutes({ brain, ...OFFLINE });
  assert.ok(preview.length >= 1, 'the pre-seed preview is non-empty for a brain with configured providers');
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'ollama-local', type: 'ollama', client: createClient('ollama') });
  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary, routes: preview, isCliAvailable: () => false, env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), preview.map((r) => r.id));
}));

// ---------------------------------------------------------------------------
// Identity is the provider CARD. Two cards of the same type are two routes; the
// per-type dedupe is gone (it is an ordering among same-type rows, never a filter).
// ---------------------------------------------------------------------------
function addAnthropicTwins() {
  addProvider({ id: 'anthropic-a', name: 'Anthropic A', type: 'anthropic', model: 'claude-haiku-4-5-20251001' });
  addProvider({ id: 'anthropic-b', name: 'Anthropic B', type: 'anthropic', model: 'claude-haiku-4-5-20251001' });
  addProvider({ id: 'google-default', name: 'Google', type: 'google', model: 'gemini-2.5-flash' });
  brain.setDefaultProviderSelection({ type: 'anthropic', requestedModel: 'claude-haiku-4-5-20251001', targetModel: 'claude-haiku-4-5-20251001' });
}

test('twins: a fresh seed lists BOTH enabled, credentialed cards of the same type (distinct ids)', withTempBrain(() => {
  addAnthropicTwins();
  const seeded = seedFallbackRoutes({ brain, ...OFFLINE });
  const seededIds = ids(seeded);
  assert.ok(seededIds.includes('anthropic-a') && seededIds.includes('anthropic-b'), `both twins seeded, got ${seededIds}`);
  assert.equal(new Set(seededIds).size, seededIds.length, 'identities are distinct');
  const keys = getFallbackPolicy({ brain, ...OFFLINE }).routes.map((route) => route.route_key);
  assert.equal(new Set(keys).size, keys.length, 'route keys are unique per row');
}));

test('twins: the order among same-type rows is preferred id first, then created_at ASC, then id', withTempBrain(() => {
  addAnthropicTwins();
  const preferred = brain.getPreferredModelProviderForType('anthropic', { honorPolicy: false }).id;
  const other = preferred === 'anthropic-a' ? 'anthropic-b' : 'anthropic-a';
  const policy = buildRoutingPolicy({ brain, ...OFFLINE, repairDefault: false });
  const anthropic = policy.candidates.filter((c) => c.provider_type === 'anthropic').map((c) => c.id);
  assert.deepEqual(anthropic, [preferred, other]);
}));

test('twins: on an already-seeded list the unlisted twin appears under available; the list is not changed', withTempBrain(() => {
  addProvider({ id: 'anthropic-a', name: 'Anthropic A', type: 'anthropic', model: 'claude-haiku-4-5-20251001' });
  brain.setDefaultProviderSelection({ type: 'anthropic', requestedModel: 'claude-haiku-4-5-20251001', targetModel: 'claude-haiku-4-5-20251001' });
  seedFallbackRoutes({ brain, ...OFFLINE });
  const before = storedList();
  addProvider({ id: 'anthropic-b', name: 'Anthropic B', type: 'anthropic', model: 'claude-haiku-4-5-20251001' });
  assert.deepEqual(storedList(), before, 'adding a twin never changes the stored list (offer, do not add)');
  const policy = getFallbackPolicy({ brain, ...OFFLINE });
  assert.ok(!ids(policy.routes).includes('anthropic-b'));
  assert.ok(ids(policy.available).includes('anthropic-b'), `twin offered under available, got ${ids(policy.available)}`);
  setFallbackRoutes({ brain, ...OFFLINE, routes: [{ id: 'anthropic-a' }, { id: 'anthropic-b' }] });
  assert.deepEqual(ids(getFallbackRoutes({ brain, ...OFFLINE })), ['anthropic-a', 'anthropic-b']);
}));

test('twins: save with both listed -> default chain and chatFallbackRegistry carry both, in stored order', withTempBrain(() => {
  addAnthropicTwins();
  seedFallbackRoutes({ brain, ...OFFLINE });
  setFallbackRoutes({ brain, ...OFFLINE, routes: [{ id: 'anthropic-a' }, { id: 'google-default' }, { id: 'anthropic-b' }] });
  const routes = getFallbackRoutes({ brain, ...OFFLINE });
  assert.deepEqual(ids(routes), ['anthropic-a', 'google-default', 'anthropic-b']);
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'anthropic-a', type: 'anthropic', client: createClient('anthropic') });
  const chain = buildDefaultProviderChain({ brain, createClient, buildPrimary, routes, isCliAvailable: () => false, env: {} });
  assert.deepEqual(chain.map((c) => c.id), ['anthropic-a', 'google-default', 'anthropic-b']);
  const { runApiReadOperation } = require('../lib/api-read-operations');
  const registry = runApiReadOperation(brain.getDb(), 'chatFallbackRegistry', { taskType: 'chat' }, brain, {});
  assert.deepEqual(registry.map((entry) => entry.provider.id), ['anthropic-a', 'google-default', 'anthropic-b']);
}));

test('twins: setFallbackPrimary by type resolves to the preferred twin when it is listed', withTempBrain(() => {
  addAnthropicTwins();
  seedFallbackRoutes({ brain, ...OFFLINE });
  const preferred = brain.getPreferredModelProviderForType('anthropic', { honorPolicy: false }).id;
  setFallbackPrimary({ brain, ...OFFLINE, providerType: 'google' });
  const list = setFallbackPrimary({ brain, ...OFFLINE, providerType: 'anthropic' });
  assert.equal(list[0].id, preferred);
}));

test('the generation counter and the generated/user layers are gone', () => {
  assert.equal(brain.getRoutingInputsGeneration, undefined);
  assert.equal(brain.bumpRoutingInputsGeneration, undefined);
  const routingPolicy = require('../llm/routing-policy');
  for (const removed of ['materializeRoutingPolicy', 'setUserRoutingPolicyRoutes', 'assertRoutesReferenceExistingProviders']) {
    assert.equal(routingPolicy[removed], undefined, `${removed} is deleted`);
  }
  for (const retired of ['generated', 'user']) {
    assert.throws(() => brain.replaceModelRoutingPolicyRoutes('default', retired, []), /Invalid model routing route source/);
  }
});

// Source lint: the tie-break for rows equal on route rank must
// never read updated_at — a no-op sync touching it would otherwise reorder
// ties. Reads the function body by brace-matching from the `function` line,
// same technique as tests-integration/gws-org-agnostic-lint.test.js's source
// scan.
function readFunctionBody(filePath, functionName) {
  return require('../tests/helpers/source-slice').extractFunctionSource(
    fs.readFileSync(filePath, 'utf8'), functionName,
  ).text;
}

test('the route-rank tie-break never reads updated_at', () => {
  const modelsBody = readFunctionBody(path.join(__dirname, '../brain/models.js'), 'sortModelProvidersByRoutePolicy');
  assert.doesNotMatch(modelsBody, /updated_at/, 'brain/models.js sortModelProvidersByRoutePolicy must not read updated_at');

  const fallbackBody = readFunctionBody(path.join(__dirname, '../llm/default-fallback.js'), 'buildDefaultProviderChain');
  assert.doesNotMatch(fallbackBody, /updated_at/, 'llm/default-fallback.js buildDefaultProviderChain must not read updated_at');
});

// ---------------------------------------------------------------------------
// routing-authority lint tests. No new test file: the tiers sit at
// the file-count ceiling, so the lint's tests live with the routing-policy tests it protects.
// ---------------------------------------------------------------------------
const routingLint = require('../../../tools/routing-authority-lint');

function lintFixture() {
  const config = routingLint.loadConfig(routingLint.DEFAULT_CONFIG);
  return { config, sources: routingLint.collectSources(routingLint.REPO_ROOT, config) };
}

test('routing-authority-lint passes on the current tree (CLI and analyze)', () => {
  const { config, sources } = lintFixture();
  assert.deepEqual(routingLint.analyze(sources, config).violations, []);
  const { execFileSync } = require('node:child_process');
  const out = execFileSync(process.execPath, [binScript('routing-authority-lint.js', __dirname, { root: routingLint.REPO_ROOT })], { encoding: 'utf8' });
  assert.match(out, /routing-authority-lint\] OK/);
});

test('a new listModelProviders() call in a non-anchored chat.js function fails the lint; comments and strings do not', () => {
  const { config, sources } = lintFixture();
  const chat = sources.get('packages/agent/chat.js');
  const chatLines = chat.split('\n').length;
  sources.set('packages/agent/chat.js', `${chat}\nfunction rogueAutomaticPick(brain) { return brain.listModelProviders().filter((row) => row.enabled); }\n`);
  const bad = routingLint.analyze(sources, config).violations;
  assert.equal(bad.length, 1, bad.join('\n'));
  assert.match(bad[0], new RegExp(`packages/agent/chat\\.js:${chatLines + 1}: listModelProviders\\( in rogueAutomaticPick\\(\\) is outside every routing-authority anchor`));

  // a comment or a string mentioning the name is not a call
  sources.set('packages/agent/chat.js', `${chat}\n// brain.listModelProviders() is forbidden here\nconst doc = 'listModelProviders()';\n`);
  assert.deepEqual(routingLint.analyze(sources, config).violations, []);
});

test('renaming an anchored function, or emptying one, fails with a missing/stale-anchor message', () => {
  const { config, sources } = lintFixture();
  const chat = sources.get('packages/agent/chat.js');
  assert.ok(chat.includes('function _listChatFallbackRows('));
  sources.set('packages/agent/chat.js', chat.replace('function _listChatFallbackRows(', 'function _listChatFallbackRowsRenamed('));
  const renamed = routingLint.analyze(sources, config).violations.join('\n');
  assert.match(renamed, /MISSING ANCHOR -- function no longer exists/);
  assert.match(renamed, /_listChatFallbackRows/);

  const { config: c2, sources: s2 } = lintFixture();
  const router = s2.get('packages/agent/evaluation/router.js');
  s2.set('packages/agent/evaluation/router.js', router.replace('brain.listAllModels()', '[]'));
  assert.match(routingLint.analyze(s2, c2).violations.join('\n'), /STALE ANCHOR -- contains no forbidden call any more/);

  const { config: c3, sources: s3 } = lintFixture();
  s3.delete('packages/agent/llm/negative-cache.js');
  assert.match(routingLint.analyze(s3, c3).violations.join('\n'), /MISSING ANCHOR -- file no longer exists/);
});

// ---------------------------------------------------------------------------
// 200 seeded random provider-card mutations. The mechanism must hold under
// abuse: runtime chain membership is a subset of primary + the stored list, the stored list changes
// only via delete (removes that provider's routes) or a default change (moves or inserts the
// primary at position 1), and a disabled card is never in the chain. The seed is fixed (no env
// toggle) and is printed in every failure message so a failing run replays exactly.
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MUT_SEED = 0x5eed0009;
const MUT_STEPS = 200;
const MUT_TYPES = ['anthropic', 'google', 'deepseek', 'moonshot', 'zai'];
const mutId = (type) => `${type}-default`;
const mutModel = (type) => `${type}-model`;
const stripOrder = (rows) => rows.map((row) => row.split('|').slice(1).join('|'));

test('200 seeded random provider mutations never resurrect, reorder, or leak a route into the chain', withTempBrain(() => {
  const rand = mulberry32(MUT_SEED);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const log = [];
  const fail = (message) => assert.fail(`seed=0x${MUT_SEED.toString(16)} step=${log.length}: ${message}\n  ops: ${log.join(' > ')}`);
  const exists = (type) => !!brain.getModelProvider(mutId(type));

  for (const type of MUT_TYPES.slice(0, 3)) addProvider({ id: mutId(type), name: type, type, model: mutModel(type) });
  brain.setDefaultProviderSelection({ type: 'anthropic', requestedModel: mutModel('anthropic'), targetModel: mutModel('anthropic') });
  seedFallbackRoutes({ brain, ...OFFLINE });

  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const chainIds = () => buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary: () => ({ id: 'primary-ext', type: 'primary-ext', client: createClient('primary-ext') }),
    routes: getFallbackRoutes({ brain }),
    isCliAvailable: () => false,
    env: {},
  }).map((candidate) => candidate.id);

  for (let step = 0; step < MUT_STEPS; step += 1) {
    const before = storedList();
    const type = pick(MUT_TYPES);
    const id = mutId(type);
    const op = pick(['add', 'add', 'edit', 'edit', 'toggle', 'toggle', 'delete', 'catalog', 'catalog', 'default', 'default', 'restart']); // restart (a full re-open) is the slow op: drawn less often
    let expected = stripOrder(before);
    log.push(`${op}:${type}`);
    if (op === 'add') {
      if (!exists(type)) addProvider({ id, name: type, type, model: mutModel(type) });
    } else if (op === 'edit') {
      if (exists(type)) brain.upsertModelProvider({ id, name: `${type}-${step}`, type, apiKeyEncrypted: `secret-${step}`, enabled: brain.getModelProvider(id).enabled });
    } else if (op === 'toggle') {
      if (exists(type)) (brain.getModelProvider(id).enabled ? brain.disableModelProviderByType : brain.enableModelProviderByType)(type);
    } else if (op === 'delete') {
      brain.deleteModelProvider(id);
      expected = expected.filter((row) => row.split('|')[0] !== id);
    } else if (op === 'catalog') {
      if (exists(type)) {
        brain.upsertModelRegistryEntry({ id: `${id}:m${step}`, providerId: id, modelId: `m${step}`, displayName: `m${step}`, capabilities: ['chat'], enabled: 1 });
        if (rand() < 0.5) brain.disableModelRegistryEntry(`${id}:m${step}`);
      }
    } else if (op === 'default') {
      if (exists(type) && brain.getModelProvider(id).enabled) {
        brain.setDefaultProviderSelection({ type, requestedModel: mutModel(type), targetModel: mutModel(type) });
        setFallbackPrimary({ brain, providerType: type, ...OFFLINE });
        const rest = expected.filter((row) => row.split('|')[0] !== id);
        const head = storedList()[0]?.split('|')[1];
        if (head !== id) fail(`default change did not put ${id} at position 1 (head=${head})`);
        expected = [`${id}|${storedList()[0].split('|')[2]}`, ...rest]; // head model follows the card default
      }
    } else {
      openBrain(brain.getDb().name); // restart
      seedFallbackRoutes({ brain, ...OFFLINE }); // owner boot seed: a no-op once seeded
    }

    const after = storedList();
    if (JSON.stringify(stripOrder(after)) !== JSON.stringify(expected)) {
      fail(`stored list changed outside the delete/default-change paths: before=${JSON.stringify(before)} after=${JSON.stringify(after)} expected=${JSON.stringify(expected)}`);
    }
    // Leaves a gap in the stored `order` column (getFallbackRoutes renumbers on read); it must still be strictly increasing.
    if (!after.every((row, index) => index === 0 || Number(row.split('|')[0]) > Number(after[index - 1].split('|')[0]))) fail(`stored list order is not strictly increasing: ${JSON.stringify(after)}`);

    const listed = new Set(after.map((row) => row.split('|')[1]));
    const chain = chainIds();
    for (const member of chain) {
      if (member !== 'primary-ext' && !listed.has(member)) fail(`chain member ${member} is not in primary + stored list ${JSON.stringify([...listed])}`);
      const row = brain.getModelProvider(member);
      if (row && !row.enabled) fail(`disabled card ${member} is in the chain`);
    }
  }
}));

// ── main-thread write tripwire ───────────────────────────
// The routing-policy READ path used to run ensureModelRoutingPolicy, which created the
// model_routing_policies row — a write on a read. The read path is now write-free: with the
// main-thread write tripwire armed, getRoutingPolicySettings acquires ZERO writes. The control
// proves the tripwire is live on this thread (a real write throws).
test('a routing-policy read performs zero main-thread writes (tripwire armed)', withTempBrain(() => {
  const { setMainThreadWriteEnforcement, resetMainThreadWritePolicyForTests } = require('@memda/shared/sqlite-write-lock');
  const savedAssert = process.env.CTM_ASSERT_NO_MAIN_WRITES;
  process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
  setMainThreadWriteEnforcement(true);
  try {
    // Control: the tripwire is live on this thread — a real write is refused.
    assert.throws(
      () => brain.setKv('main-thread-write-probe', 'x'),
      (err) => err && err.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
    );
    // The read path itself must acquire zero main-thread writes.
    const settings = getRoutingPolicySettings(brain);
    assert.ok(settings && typeof settings.mode === 'string', 'the read returns a settings object');
    assert.doesNotThrow(() => getRoutingPolicySettings(brain));
  } finally {
    resetMainThreadWritePolicyForTests();
    if (savedAssert === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES;
    else process.env.CTM_ASSERT_NO_MAIN_WRITES = savedAssert;
  }
}));
