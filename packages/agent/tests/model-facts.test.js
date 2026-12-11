'use strict';
// @test-inputs: ../data/model-facts.seed.json

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  canonicalModelFactsId,
  resolveModelFacts,
  resolveCompactionWindow,
  mapLitellmEntry,
  foldLitellmCatalog,
  FLOOR_CONTEXT_WINDOW,
} = require('../lib/model-facts');
const { Scheduler } = require('../lib/scheduler');
const { resolveDeploymentLimitsCore, resolveModelOutputFactCore } = require('../lib/model-facts-core');

test('worker output facts preserve wire-first then identity fallback and integer-or-null behavior', () => {
  const rows = new Map([
    ['canonical-model', { max_output_tokens: 4096 }],
    ['wire-model', { max_output_tokens: 2048 }],
  ]);
  const getFactRow = (id) => rows.get(id) || null;
  assert.equal(resolveModelOutputFactCore({ wireModelId: 'wire-model', identityId: 'vendor/canonical-model', getFactRow }), 2048);
  rows.delete('wire-model');
  assert.equal(resolveModelOutputFactCore({ wireModelId: 'wire-model', identityId: 'vendor/canonical-model', getFactRow }), 4096);
  assert.equal(resolveModelOutputFactCore({ wireModelId: 'missing-wire', identityId: null, getFactRow }), null);
  rows.set('wire-model', { max_output_tokens: '2048' });
  assert.equal(resolveModelOutputFactCore({ wireModelId: 'wire-model', identityId: 'vendor/canonical-model', getFactRow }), null,
    'a present wire row with malformed output fact does not fall through to its identity');
});

test('deployment limits require an exact provider/wire row and take the minimum catalog ceilings', () => {
  const row = { provider_id: 'route-a', model_id: 'wire-a', registry_source: 'manual', max_context_tokens: 90000, max_output_tokens: 5000 };
  const fact = { context_window: 128000, max_output_tokens: 4000, source: 'provider-api' };
  const resolved = resolveDeploymentLimitsCore({
    providerId: 'route-a', wireModelId: 'wire-a', overrideRow: row,
    getFactRow: (id) => id === 'wire-a' ? fact : null,
  });
  assert.equal(resolved.contextTokens, 90000);
  assert.equal(resolved.maxOutputTokens, 4000);
  assert.equal(resolved.limitsSource, 'deployment-override');
  assert.throws(() => resolveDeploymentLimitsCore({
    providerId: 'route-b', wireModelId: 'wire-a', overrideRow: row, getFactRow: () => fact,
  }), /exact provider and wire-model deployment row required/);
  for (const invalid of [-1, 0, 1.5, '90000', 'malformed']) {
    assert.throws(() => resolveDeploymentLimitsCore({
      providerId: 'route-a', wireModelId: 'wire-a', overrideRow: { ...row, max_context_tokens: invalid }, getFactRow: () => fact,
    }), /registry max_context_tokens is invalid/);
  }
  assert.throws(() => resolveDeploymentLimitsCore({
    providerId: 'route-a', wireModelId: 'wire-a', overrideRow: row,
    getFactRow: () => ({ ...fact, context_window: 1.5 }),
  }), /model_facts context_window is invalid/);
});

test('deployment limit lookup falls back from exact wire id to its canonical identity', () => {
  const identityFact = { context_window: 128000, max_output_tokens: 4000, source: 'provider-api' };
  const resolved = resolveDeploymentLimitsCore({
    providerId: 'route-a', wireModelId: 'custom-wire-name', identityId: 'vendor/canonical-model',
    overrideRow: { provider_id: 'route-a', model_id: 'custom-wire-name', registry_source: 'catalog', max_context_tokens: null, max_output_tokens: null },
    getFactRow: (id) => id === 'canonical-model' ? identityFact : null,
  });
  assert.equal(resolved.contextTokens, 128000);
  assert.equal(resolved.maxOutputTokens, 4000);
});

function fakeBrain({ registryRows = {}, factRows = {} } = {}) {
  return {
    getModelRegistryEntry: (id) => registryRows[id] || null,
    getModelFacts: (id) => factRows[id] || null,
  };
}

test('canonicalModelFactsId: bracketed tag stripped', () => {
  assert.equal(canonicalModelFactsId('claude-fable-5-1[1m]'), 'claude-fable-5-1');
});

test('canonicalModelFactsId: single leading provider segment stripped', () => {
  assert.equal(canonicalModelFactsId('anthropic/claude-fable-5-1'), 'claude-fable-5-1');
});

test('canonicalModelFactsId: dotted region-anthropic prefix stripped', () => {
  assert.equal(canonicalModelFactsId('us.anthropic.claude-fable-5-1'), 'claude-fable-5-1');
});

test('canonicalModelFactsId: nested provider segments all stripped', () => {
  assert.equal(canonicalModelFactsId('openrouter/anthropic/claude-fable-5'), 'claude-fable-5');
});

test('canonicalModelFactsId: @default suffix stripped', () => {
  assert.equal(canonicalModelFactsId('claude-opus-5@default'), 'claude-opus-5');
});

test('canonicalModelFactsId: upper-case + trailing whitespace normalized', () => {
  assert.equal(canonicalModelFactsId('CLAUDE-OPUS-5 '), 'claude-opus-5');
});

test('canonicalModelFactsId: empty/undefined input returns empty string', () => {
  assert.equal(canonicalModelFactsId(''), '');
  assert.equal(canonicalModelFactsId(undefined), '');
});

test('canonicalModelFactsId: does NOT strip a trailing dated suffix', () => {
  assert.equal(canonicalModelFactsId('claude-haiku-4-5-20251001'), 'claude-haiku-4-5-20251001');
});

test('resolveModelFacts: route override wins over a model_facts row', () => {
  const brain = fakeBrain({
    factRows: { 'claude-opus-5': { model_id: 'claude-opus-5', context_window: 500000, source: 'litellm', fetched_at: 't1' } },
  });
  const result = resolveModelFacts({
    modelId: 'claude-opus-5',
    registryRow: { max_context_tokens: 200000 },
    brain,
  });
  assert.equal(result.contextWindow, 200000);
  assert.equal(result.source.context, 'route-override');
  assert.equal(result.verified, true);
});

test('resolveModelFacts: falls through to a model_facts row when no override', () => {
  const brain = fakeBrain({
    factRows: { 'claude-opus-5': { model_id: 'claude-opus-5', context_window: 1000000, source: 'litellm', fetched_at: 't1' } },
  });
  const result = resolveModelFacts({ modelId: 'claude-opus-5', brain });
  assert.equal(result.contextWindow, 1000000);
  assert.equal(result.source.context, 'model-facts');
  assert.equal(result.verified, true);
  assert.equal(result.factsSource, 'litellm');
  assert.equal(result.fetchedAt, 't1');
});

test('resolveModelFacts: a provider-api fact row is reported as source.context "provider-api"', () => {
  const brain = fakeBrain({
    factRows: { 'claude-opus-5': { model_id: 'claude-opus-5', context_window: 900000, source: 'provider-api', fetched_at: 't2' } },
  });
  const result = resolveModelFacts({ modelId: 'claude-opus-5', brain });
  assert.equal(result.source.context, 'provider-api');
  assert.equal(result.verified, true);
});

test('resolveModelFacts: dated-suffix retry — a fact for the undated id backs a dated model id', () => {
  const brain = fakeBrain({
    factRows: { 'claude-haiku-4-5': { model_id: 'claude-haiku-4-5', context_window: 200000, source: 'seed', fetched_at: 't3' } },
  });
  const result = resolveModelFacts({ modelId: 'claude-haiku-4-5-20251001', brain });
  assert.equal(result.contextWindow, 200000);
  assert.equal(result.source.context, 'model-facts');
  assert.equal(result.modelId, 'claude-haiku-4-5-20251001');
});

test('resolveModelFacts: no override, no fact anywhere -> null, unknown, unverified — never guesses 200000', () => {
  const brain = fakeBrain();
  const result = resolveModelFacts({ modelId: 'totally-unknown-model', brain });
  assert.equal(result.contextWindow, null);
  assert.equal(result.source.context, 'unknown');
  assert.equal(result.verified, false);
  assert.notEqual(result.contextWindow, FLOOR_CONTEXT_WINDOW);
});

test('resolveModelFacts: route override looked up via providerId + modelId when registryRow is omitted', () => {
  const brain = fakeBrain({
    registryRows: { 'x-portkey:claude-fable-5-1[1m]': { max_context_tokens: 200000 } },
  });
  const result = resolveModelFacts({ modelId: 'claude-fable-5-1[1m]', providerId: 'x-portkey', brain });
  assert.equal(result.contextWindow, 200000);
  assert.equal(result.source.context, 'route-override');
});

test('resolveCompactionWindow: explicit contextWindow wins outright', () => {
  const result = resolveCompactionWindow({ modelId: 'claude-opus-5', contextWindow: 131072, brain: fakeBrain() });
  assert.deepEqual(result, { tokens: 131072, verified: true, source: 'explicit' });
});

test('resolveCompactionWindow: falls through to model_facts when no explicit window is given', () => {
  const brain = fakeBrain({
    factRows: { 'claude-opus-5': { model_id: 'claude-opus-5', context_window: 1000000, source: 'litellm', fetched_at: 't1' } },
  });
  const result = resolveCompactionWindow({ modelId: 'claude-opus-5', brain });
  assert.equal(result.tokens, 1000000);
  assert.equal(result.verified, true);
  assert.equal(result.source, 'model-facts');
});

test('resolveCompactionWindow: floor when nothing is known — tokens is always > 0', () => {
  const result = resolveCompactionWindow({ modelId: 'totally-unknown-model', brain: fakeBrain() });
  assert.deepEqual(result, { tokens: FLOOR_CONTEXT_WINDOW, verified: false, source: 'floor' });
  assert.ok(result.tokens > 0);
});

test('mapLitellmEntry: prefers max_input_tokens over the legacy max_tokens field', () => {
  const row = mapLitellmEntry('claude-fable-5-1', { max_input_tokens: 1000000, max_tokens: 128000, litellm_provider: 'anthropic' });
  assert.equal(row.context_window, 1000000);
  assert.equal(row.vendor, 'anthropic');
});

test('mapLitellmEntry: recovers moonshot/zai vendor from the bare id when litellm_provider does not identify it', () => {
  assert.equal(mapLitellmEntry('kimi-k2-thinking', { litellm_provider: 'volcengine' }).vendor, 'moonshot');
  assert.equal(mapLitellmEntry('glm-4-7', { litellm_provider: 'volcengine' }).vendor, 'zai');
});

test('foldLitellmCatalog: a bare key wins over a prefixed alias of the same canonical id', () => {
  const catalog = {
    'azure_ai/gpt-4o': { max_input_tokens: 1000, litellm_provider: 'azure_ai' },
    'gpt-4o': { max_input_tokens: 2000, litellm_provider: 'openai' },
  };
  const rows = foldLitellmCatalog(catalog);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model_id, 'gpt-4o');
  assert.equal(rows[0].source_key, 'gpt-4o');
  assert.equal(rows[0].context_window, 2000);
});

test('foldLitellmCatalog: skips the sample_spec key', () => {
  const rows = foldLitellmCatalog({ sample_spec: { max_input_tokens: 1 }, 'claude-opus-5': { max_input_tokens: 1000000, litellm_provider: 'anthropic' } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model_id, 'claude-opus-5');
});

// Usage-ledger rate precision: producers emit exact canonical per-million rates.
test('mapLitellmEntry emits exact per-million rates', () => {
  const row = require('../lib/model-facts').mapLitellmEntry('some-model', {
    input_cost_per_token: 2e-7,
    output_cost_per_token: 1e-5,
    cache_read_input_token_cost: 8e-8,
    cache_creation_input_token_cost: 2.5e-7,
  });
  assert.ok(Object.is(row.cost_per_1m_input, 0.2), String(row.cost_per_1m_input));
  assert.ok(Object.is(row.cost_per_1m_cache_read, 0.08), String(row.cost_per_1m_cache_read));
  assert.equal(row.cost_per_1m_output, 10);
  assert.equal(row.cost_per_1m_cache_write, 0.25);
});

test('a non-numeric LiteLLM price is no price', () => {
  const row = require('../lib/model-facts').mapLitellmEntry('some-model', { input_cost_per_token: 'n/a', output_cost_per_token: 1e-5 });
  assert.equal(row.cost_per_1m_input, null);
  assert.equal(row.cost_per_1m_output, 10);
});

// The raw catalog's conditional CONTEXT regime (`*_above_<N>k_tokens`) becomes
// an optional, generic `pricing_tiers` array. Everything below is either read straight off the
// fixture or a hand-computed per-million rate; nothing is inferred from a model name.
test('mapLitellmEntry folds the raw *_above_<N>k_tokens fields into pricing_tiers', () => {
  const row = mapLitellmEntry('gpt-6.1-sol', {
    litellm_provider: 'openai',
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    input_cost_per_token: 2e-6,
    output_cost_per_token: 1e-5,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 2.5e-6,
    input_cost_per_token_above_272k_tokens: 4e-6,
    output_cost_per_token_above_272k_tokens: 1.5e-5,
    cache_read_input_token_cost_above_272k_tokens: 2e-7,
    cache_creation_input_token_cost_above_272k_tokens: 5e-6,
  });
  // Base rates unchanged: $2 in / $10 out / $0.10 cache read / $2.50 cache write per 1M.
  assert.equal(row.cost_per_1m_input, 2);
  assert.equal(row.cost_per_1m_output, 10);
  assert.equal(row.cost_per_1m_cache_read, 0.1);
  assert.equal(row.cost_per_1m_cache_write, 2.5);
  // The long-context regime, as canonical decimal strings with the integer token threshold.
  assert.deepEqual(row.pricing_tiers, [{
    input_tokens_gt: 272000,
    cost_per_1m_input: '4',
    cost_per_1m_output: '15',
    cost_per_1m_cache_read: '0.2',
    cost_per_1m_cache_write: '5',
  }]);

  // No `_above_` field in the source => the key is absent, so a tier-free row keeps the exact
  // legacy shape (a JSON round-trip of the seed must not grow an empty array per model).
  const plain = mapLitellmEntry('gpt-4o', { litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 });
  assert.equal(Object.hasOwn(plain, 'pricing_tiers'), false);
  assert.equal(JSON.stringify(plain).includes('pricing_tiers'), false);
});

test('service-tier and TTL variants are not context tiers, and thresholds stay source-derived', () => {
  const row = mapLitellmEntry('multi-tier-model', {
    litellm_provider: 'openai',
    input_cost_per_token: 1e-6,
    output_cost_per_token: 1e-5,
    // Same field, different service tier: NOT a context regime.
    input_cost_per_token_above_272k_tokens_flex: 2e-6,
    input_cost_per_token_above_272k_tokens_priority: 4e-6,
    output_cost_per_token_above_272k_tokens_batches: 5e-6,
    // A second, real threshold in the same entry.
    input_cost_per_token_above_100k_tokens: 1.5e-6,
    // A recognized above-field the source does not publish is simply not part of the regime.
    output_cost_per_token_above_200k_tokens: null,
  });
  assert.deepEqual(row.pricing_tiers, [
    { input_tokens_gt: 100000, cost_per_1m_input: '1.5' },
  ]);
  // The 272k entry has no plain context field, and an unpublished 200k field is not a regime.
  assert.equal(row.pricing_tiers.some((tier) => tier.input_tokens_gt === 272000), false);
  assert.equal(row.pricing_tiers.some((tier) => tier.input_tokens_gt === 200000), false);
});

// A recognized above-threshold field the source publishes with an
// unreadable value is MALFORMED conditional data. Publishing the model's flat rates instead would
// be a confident short-context price for a model whose long-context rates cannot be read, so the
// whole entry is rejected (foldLitellmCatalog already drops a null row).
test('a recognized but unreadable above-field rejects the entry, never publishes it flat', () => {
  const unreadable = {
    litellm_provider: 'openai',
    input_cost_per_token: 2e-6, output_cost_per_token: 1e-5,
    input_cost_per_token_above_272k_tokens: 4e-6,
    output_cost_per_token_above_272k_tokens: 'n/a',
  };
  assert.equal(mapLitellmEntry('gpt-broken-tiers', unreadable), null);
  assert.deepEqual(foldLitellmCatalog({ 'gpt-broken-tiers': unreadable }), [], 'the model is not published');
  // An unusable threshold is malformed too, even though the rate itself is numeric.
  assert.equal(mapLitellmEntry('gpt-broken-threshold', {
    litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5,
    input_cost_per_token_above_99999999999999999999k_tokens: 4e-6,
  }), null);
  // A negative above-rate is not a price.
  assert.equal(mapLitellmEntry('gpt-negative-tier', {
    litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5,
    input_cost_per_token_above_272k_tokens: -4e-6,
  }), null);

  // ABSENCE controls: no above-field, or a null/undefined one, leaves the legacy flat row exactly
  // as it was before this feature existed.
  const absent = mapLitellmEntry('gpt-no-tiers', { litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 });
  assert.equal(Object.hasOwn(absent, 'pricing_tiers'), false);
  assert.equal(absent.cost_per_1m_input, 2);
  const nulled = mapLitellmEntry('gpt-null-tiers', {
    litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5,
    input_cost_per_token_above_272k_tokens: null, cache_read_input_token_cost_above_272k_tokens: undefined,
  });
  assert.equal(nulled.cost_per_1m_input, 2);
  assert.equal(Object.hasOwn(nulled, 'pricing_tiers'), false);
  assert.equal(foldLitellmCatalog({ 'gpt-no-tiers': { litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 } }).length, 1);

  // A VALID published subset (input only) is not malformed, and an explicit 0 is a rate.
  const partial = mapLitellmEntry('gpt-partial-tiers', {
    litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5,
    input_cost_per_token_above_272k_tokens: 0,
  });
  assert.deepEqual(partial.pricing_tiers, [{ input_tokens_gt: 272000, cost_per_1m_input: '0' }]);
});

test('foldLitellmCatalog keeps tiers on the folded row and a bare key still wins', () => {
  const rows = foldLitellmCatalog({
    'azure/gpt-6-sol': { litellm_provider: 'azure', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, input_cost_per_token_above_272k_tokens: 9e-6 },
    'gpt-6-sol': {
      litellm_provider: 'openai',
      input_cost_per_token: 2e-6, output_cost_per_token: 1e-5,
      cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 2.5e-6,
      input_cost_per_token_above_272k_tokens: 4e-6, output_cost_per_token_above_272k_tokens: 1.5e-5,
      cache_read_input_token_cost_above_272k_tokens: 4e-7, cache_creation_input_token_cost_above_272k_tokens: 5e-6,
    },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source_key, 'gpt-6-sol');
  assert.deepEqual(rows[0].pricing_tiers, [{
    input_tokens_gt: 272000,
    cost_per_1m_input: '4',
    cost_per_1m_output: '15',
    cost_per_1m_cache_read: '0.4',
    cost_per_1m_cache_write: '5',
  }]);
});

test('the checked-in seed carries both new Sol models with their published base and long-context rates', () => {
  const fs = require('node:fs');
  const seed = JSON.parse(fs.readFileSync(require('../lib/model-facts').DEFAULT_SEED_PATH, 'utf8'));
  const byId = new Map(seed.map((row) => [row.model_id, row]));
  // Official published rates (developers.openai.com/api/docs/models/gpt-6.1-sol, gpt-6-sol).
  const expected = {
    'gpt-6.1-sol': { base: { input: 2, output: 10, read: 0.1, write: 2.5 }, long: { input: '4', output: '15', read: '0.2', write: '5' } },
    'gpt-6-sol': { base: { input: 2, output: 10, read: 0.2, write: 2.5 }, long: { input: '4', output: '15', read: '0.4', write: '5' } },
  };
  for (const [id, rates] of Object.entries(expected)) {
    const row = byId.get(id);
    // If this fails the seed has not been regenerated from the current public catalog:
    //   PATH="/Users/example/.memda/notarized-node/bin:$PATH" node tools/regen-model-facts-seed.js
    // The seed is a generated artifact — do not hand-add the row here.
    assert.ok(row, `${id} must be present in the checked-in seed (run tools/regen-model-facts-seed.js)`);
    assert.equal(row.cost_per_1m_input, rates.base.input, `${id} base input`);
    assert.equal(row.cost_per_1m_output, rates.base.output, `${id} base output`);
    assert.equal(row.cost_per_1m_cache_read, rates.base.read, `${id} base cache read`);
    assert.equal(row.cost_per_1m_cache_write, rates.base.write, `${id} base cache write`);
    assert.deepEqual(row.pricing_tiers, [{
      input_tokens_gt: 272000,
      cost_per_1m_input: rates.long.input,
      cost_per_1m_output: rates.long.output,
      cost_per_1m_cache_read: rates.long.read,
      cost_per_1m_cache_write: rates.long.write,
    }], `${id} published long-context regime`);
  }
});

test('extractPortkeyPricing shifts cents-per-token exactly', () => {
  const price = (v) => ({ pay_as_you_go: { request_token: { price: v } } });
  assert.equal(require('../llm/portkey-sync').extractPortkeyPricing(price(0.00002)).costPer1mInput, 0.2);
  assert.equal(require('../llm/portkey-sync').extractPortkeyPricing(price(0.0012)).costPer1mInput, 12);
  const cache = require('../llm/portkey-sync').extractPortkeyPricing({ pay_as_you_go: { cache_read_input_token: { price: 0.000002 } } });
  assert.equal(cache.costPer1mCacheRead, 0.02);
  assert.equal(require('../llm/portkey-sync').extractPortkeyPricing({}).costPer1mInput, null);
});
