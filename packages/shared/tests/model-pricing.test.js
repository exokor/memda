'use strict';

// packages/shared/model-pricing.js's fallback price table used to be a
// hand-maintained literal array of ~6 family-pattern rows that a specific
// id like `claude-opus-5` had to hope matched, PLUS those 6 rows were kept
// as a last-resort tier even after exact seed-derived rows existed.
// FAMILY_FALLBACK_ROWS and its reader tier are now gone entirely:
// FALLBACK_PRICING_ROWS is exactly loadExactSeedRows() — every priced id
// traces to the checked-in seed, nothing hand-authored. No ports, no DB —
// pure module, hermetic by construction.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { fallbackRatesFor, fallbackPricingRows, FALLBACK_PRICING_ROWS_FOR_TEST, effectiveRates } = require('../model-pricing');
const {
  createTariffSnapshot,
  priceCanonicalUsage,
  compareBillingReport,
  decimalAdd,
  decimalSubtract,
  decimalMultiply,
  decimalDivide,
} = require('../usage-pricing');
const {
  exclusiveTokenBuckets,
  normalizeCacheObservation,
  normalizeTokenUsage,
  priceTokenUsage,
  sumTokenUsage,
} = require('../usage-contract');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'model-pricing.js'), 'utf8');
const SEED_PATH = path.join(__dirname, '..', '..', 'agent', 'data', 'model-facts.seed.json');
const SEED_RAW = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
const SEED_ROWS = new Set(
  SEED_RAW.map((row) => String(row?.model_id || '').trim().toLowerCase()).filter(Boolean)
);

test('fallbackRatesFor: an exact seed row resolves to the seed\'s own price, not a family-pattern guess', () => {
  const rates = fallbackRatesFor('claude-opus-5');
  assert.ok(rates, 'claude-opus-5 must resolve');
  assert.equal(rates.input, 5);
  assert.equal(rates.output, 25);
  assert.equal(rates.cacheRead, 0.5);
  assert.equal(rates.cacheWrite, 6.25);
  assert.equal(rates.source, 'list_price_fallback');
});

test('fallbackRatesFor: claude-fable-5-1 resolves via its own exact seed row', () => {
  const rates = fallbackRatesFor('claude-fable-5-1');
  assert.ok(rates, 'claude-fable-5-1 must resolve');
  assert.equal(rates.input, 10);
  assert.equal(rates.output, 50);
  assert.equal(rates.cacheRead, 0.25);
  assert.equal(rates.cacheWrite, 12.5);
});

test('fallbackRatesFor: an id absent from the seed has no family-pattern last resort — returns null', () => {
  // Before this change, an id like claude-opus-4-9 with no exact seed row would
  // have resolved via the claude-opus-4-(5|6|7|8) family fallback.
  // The new code deletes that tier: unknown-is-null is intentional.
  const id = 'claude-opus-4-9-nonexistent-test-id';
  assert.equal(SEED_ROWS.has(id), false, 'fixture must not accidentally exist in the checked-in seed');
  assert.equal(fallbackRatesFor(id), null, 'an id with no exact seed row must not resolve via a deleted family tier');
});

test('fallbackRatesFor: ollama provider type is always free, seed or no seed', () => {
  const rates = fallbackRatesFor('gemma4:e4b', { providerType: 'ollama' });
  assert.ok(rates);
  assert.equal(rates.input, 0);
  assert.equal(rates.output, 0);
  assert.equal(rates.source, 'local_free');
});

test('fallbackRatesFor: an id with no exact or family match returns null', () => {
  assert.equal(fallbackRatesFor('totally-unknown-model-xyz'), null);
});

// ── dash-to-dot price candidate ──────────────────────────────────

test('effectiveRates(glm-5-3) deep-equals the glm-5.3 rates (dash-to-dot candidate)', () => {
  const dashed = effectiveRates({ modelId: 'glm-5-3' });
  const dotted = effectiveRates({ modelId: 'glm-5.3' });
  assert.ok(dotted, 'glm-5.3 must resolve (seed row)');
  assert.deepEqual(dashed, dotted);
  assert.equal(dashed.source, 'list_price_fallback');
  assert.equal(fallbackRatesFor('glm-5-3')?.input, dotted.input);
});

test('the dotted candidate is derived from the stripped id and dedupes to nothing new when unchanged', () => {
  // A dotted id gains no phantom candidate; a colon-scoped id derives the
  // dotted form of its model part only.
  const exact = fallbackRatesFor('claude-opus-5'); // existing exact row still wins first
  assert.equal(exact?.source, 'list_price_fallback');
  const viaDotted = effectiveRates({ modelId: 'zai:glm-5-3' });
  assert.ok(viaDotted, 'split id zai:glm-5-3 must resolve through glm-5.3');
  assert.equal(viaDotted.input, effectiveRates({ modelId: 'glm-5.3' }).input);
});

test('the module source no longer defines FAMILY_FALLBACK_ROWS at all', () => {
  assert.equal(SOURCE.includes('FAMILY_FALLBACK_ROWS'), false,
    'FAMILY_FALLBACK_ROWS must be fully deleted, not just unused');
});

test('every priced id in FALLBACK_PRICING_ROWS comes from the checked-in seed loader, none hand-authored', () => {
  assert.ok(FALLBACK_PRICING_ROWS_FOR_TEST.length > 100,
    'expected hundreds of exact seed-derived rows, got ' + FALLBACK_PRICING_ROWS_FOR_TEST.length);
  for (const row of FALLBACK_PRICING_ROWS_FOR_TEST) {
    assert.ok(SEED_ROWS.has(row.id), `row id ${row.id} must trace back to a seed model_id`);
  }
  // source-fidelity guard: a seed row that publishes NO base rate is unavailable, not free.
  // `Number(null)`/`Number('')` are 0, so the old `Number.isFinite(Number(...))` test silently
  // manufactured a $0 price for every row the catalog had no price for (image/audio/video, and
  // any model whose rate went missing). Presence — not truthiness — is the test.
  const publishesBaseRates = (value) => value != null && value !== '' && Number.isFinite(Number(value));
  assert.equal(FALLBACK_PRICING_ROWS_FOR_TEST.length,
    SEED_RAW.filter((row) => publishesBaseRates(row.cost_per_1m_input) && publishesBaseRates(row.cost_per_1m_output)).length,
    'row count must equal exactly the seed rows carrying cost data — no extra hand-added rows');
  assert.ok(SEED_RAW.some((row) => row.cost_per_1m_input == null), 'the seed really does contain unpriced rows');
  assert.equal(FALLBACK_PRICING_ROWS_FOR_TEST.length < SEED_RAW.length, true, 'and they are excluded');
  assert.equal(fallbackRatesFor('chirp'), null, 'an unpriced seed row is unknown, never free');
});

// The loader's null-vs-zero semantics and its optional conditional-context
// tiers, proved against a TEMPORARY synthetic seed (never the real checked-in file, and never a
// path outside os.tmpdir()).
test('a synthetic seed row is unavailable when its base rates are absent, 0 when they are 0', () => {
  const { loadExactSeedRows, boundedPricingTiers } = require('../model-pricing');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-pricing-seed-'));
  const seedPath = path.join(dir, 'synthetic.seed.json');
  const tiers = [
    { input_tokens_gt: 272000, cost_per_1m_input: '4', cost_per_1m_output: '15', cost_per_1m_cache_read: '0.2', cost_per_1m_cache_write: '5' },
    { input_tokens_gt: 272000, cost_per_1m_input: '4', cost_per_1m_output: '15', cost_per_1m_cache_read: '0.2', cost_per_1m_cache_write: '5' }, // duplicate threshold
  ];
  fs.writeFileSync(seedPath, JSON.stringify([
    { model_id: 'fixture-null-input', vendor: 'openai', cost_per_1m_input: null, cost_per_1m_output: 10, cost_per_1m_cache_read: null, cost_per_1m_cache_write: 1.25 },
    { model_id: 'fixture-empty-input', vendor: 'openai', cost_per_1m_input: '', cost_per_1m_output: 10 },
    { model_id: 'fixture-null-output', vendor: 'openai', cost_per_1m_input: 2, cost_per_1m_output: null },
    { model_id: 'fixture-free', vendor: 'ollama', cost_per_1m_input: 0, cost_per_1m_output: 0, cost_per_1m_cache_read: 0, cost_per_1m_cache_write: 0 },
    { model_id: 'fixture-tiered', vendor: 'openai', cost_per_1m_input: 2, cost_per_1m_output: 10, cost_per_1m_cache_read: null, source_key: 'openai/fixture-tiered', pricing_tiers: tiers },
    // Malformed conditional data rejects the whole ROW, so this model is
    // never silently priced at its flat rates (its long-context rates are unreadable).
    { model_id: 'fixture-broken-tiers', vendor: 'openai', cost_per_1m_input: 2, cost_per_1m_output: 10, pricing_tiers: [{ input_tokens_gt: 128000, cost_per_1m_input: 'broken' }] },
    { model_id: 'fixture-empty-tiers', vendor: 'openai', cost_per_1m_input: 2, cost_per_1m_output: 10, pricing_tiers: [] },
  ], null, 2));
  try {
    const rows = loadExactSeedRows(seedPath);
    const byId = new Map(rows.map((row) => [row.id, row]));

    // Absent base rates are NOT priced — no manufactured $0 row, and no manufactured 0 cache rate.
    assert.equal(byId.has('fixture-null-input'), false, 'a null base rate is unavailable');
    assert.equal(byId.has('fixture-empty-input'), false, 'an empty base rate is unavailable');
    assert.equal(byId.has('fixture-null-output'), false, 'a null output rate is unavailable');
    // An EXPLICIT 0 is a published rate and survives as 0.
    assert.deepEqual(byId.get('fixture-free').input, 0);
    assert.deepEqual(byId.get('fixture-free').output, 0);
    assert.deepEqual(byId.get('fixture-free').cacheRead, 0);
    assert.deepEqual(byId.get('fixture-free').cacheWrite, 0);
    // A missing cache rate is absent (so the published multiplier derives it), not 0.
    assert.equal(byId.get('fixture-tiered').cacheRead, undefined);
    assert.equal(byId.get('fixture-tiered').source_key, 'openai/fixture-tiered', 'provenance is preserved');

    // Tiers survive sanitized: an identical duplicate collapses to one canonical entry.
    assert.deepEqual(byId.get('fixture-tiered').pricing_tiers, [
      { input_tokens_gt: 272000, cost_per_1m_input: '4', cost_per_1m_output: '15', cost_per_1m_cache_read: '0.2', cost_per_1m_cache_write: '5' },
    ]);
    // Malformed conditional data is NOT "no conditional data": the row is rejected entirely.
    assert.equal(byId.has('fixture-broken-tiers'), false, 'a malformed-tier row is not priced at all');
    // An EMPTY collection is still "no definitions", and such a row keeps its flat rates.
    assert.equal(byId.get('fixture-empty-tiers').pricing_tiers, undefined);

    // The validator's three outcomes are distinct and never interchangeable.
    assert.equal(boundedPricingTiers(null), undefined, 'no definitions');
    assert.equal(boundedPricingTiers(undefined), undefined, 'no definitions');
    assert.equal(boundedPricingTiers([]), undefined, 'no definitions');
    assert.equal(boundedPricingTiers('nope'), null, 'a non-array collection is malformed');
    assert.equal(boundedPricingTiers([]), undefined);
    assert.equal(boundedPricingTiers([{ input_tokens_gt: 1000 }]), null, 'a threshold alone is not a tier');
    assert.equal(boundedPricingTiers([{ input_tokens_gt: 0, cost_per_1m_input: '1' }]), null, 'a zero threshold is invalid');
    assert.equal(boundedPricingTiers([{ cost_per_1m_input: '1' }]), null, 'a missing threshold is invalid');
    assert.equal(boundedPricingTiers([null]), null, 'a non-object entry is invalid');
    assert.equal(boundedPricingTiers([{ input_tokens_gt: 1000, cost_per_1m_output: 'x' }]), null, 'a present non-decimal rate is invalid');
    assert.equal(boundedPricingTiers([
      { input_tokens_gt: 1000, cost_per_1m_input: '4' },
      { input_tokens_gt: 1000, cost_per_1m_input: '5' },
    ]), null, 'conflicting duplicates are invalid');
    // One invalid entry invalidates the collection, even alongside a valid one.
    assert.equal(boundedPricingTiers([
      { input_tokens_gt: 1000, cost_per_1m_input: '4' },
      { input_tokens_gt: 2000, cost_per_1m_input: 'broken' },
    ]), null, 'a valid lower regime does not rescue an invalid higher one');
    assert.equal(boundedPricingTiers([
      { input_tokens_gt: 1000, cost_per_1m_input: '4' },
      { input_tokens_gt: 2000 },
    ]), null, 'a threshold-only entry invalidates the collection');
    // The same validator is what the fallback rows carry; a published subset is valid, and an
    // explicit 0 rate is a rate (not an absence).
    assert.equal(boundedPricingTiers([{ input_tokens_gt: '1000', cost_per_1m_output: 0 }])[0].cost_per_1m_output, '0');
    assert.deepEqual(boundedPricingTiers([{ input_tokens_gt: 1000, cost_per_1m_input: '4' }]), [
      { input_tokens_gt: 1000, cost_per_1m_input: '4' },
    ], 'a partial published subset is valid');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The conditional-regime ceiling is an explicit resource bound.
test('MAX_PRICING_TIERS accepts 16 definitions and rejects 17 as a whole', () => {
  const { boundedPricingTiers, MAX_PRICING_TIERS } = require('../model-pricing');
  const tiers = (n) => Array.from({ length: n }, (_, i) => ({ input_tokens_gt: 1000 * (i + 1), cost_per_1m_input: String(i + 1) }));
  assert.equal(MAX_PRICING_TIERS, 16);
  const accepted = boundedPricingTiers(tiers(MAX_PRICING_TIERS));
  assert.equal(accepted.length, MAX_PRICING_TIERS);
  assert.deepEqual(
    accepted.map((tier) => tier.input_tokens_gt),
    tiers(MAX_PRICING_TIERS).map((tier) => tier.input_tokens_gt),
    'sorted and complete — nothing dropped, nothing invented',
  );
  assert.equal(boundedPricingTiers(tiers(MAX_PRICING_TIERS + 1)), null, 'overflow invalidates the collection');
});

test('usage contract: Anthropic exclusive input normalizes, prices both write TTLs, and ignores thinking text', () => {
  const canonical = normalizeTokenUsage({
    input_tokens: 150,
    output_tokens: 120,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 50,
    cache_creation: {
      ephemeral_5m_input_tokens: 20,
      ephemeral_1h_input_tokens: 30,
    },
    thinking: { text: 'secret reasoning text' },
  }, { shape: 'anthropic' });

  assert.equal(canonical.valid, true);
  assert.deepEqual(canonical.diagnostics, []);
  assert.equal(canonical.input_total, 1000);
  assert.equal(canonical.input_without_cache_hit, 200);
  assert.deepEqual(exclusiveTokenBuckets(canonical), {
    input_uncached: 150,
    cache_read: 800,
    cache_write: 50,
    cache_write_5m: 20,
    cache_write_1h: 30,
    output_non_reasoning: 120,
    reasoning: null,
    output_total: 120,
  });

  const priced = priceTokenUsage(canonical, {
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    cacheWrite5m: 3,
    cacheWrite1h: 5,
  });
  assert.equal(priced.complete, true);
  assert.equal(priced.cost_usd, 150 * 5 / 1e6 + 800 * 0.5 / 1e6 + 20 * 3 / 1e6 + 30 * 5 / 1e6 + 120 * 25 / 1e6);
  assert.equal(priced.cost_usd, 0.00436);
  assert.deepEqual(priced.buckets, {
    input_uncached: 150,
    cache_read: 800,
    cache_write_5m: 20,
    cache_write_1h: 30,
    cache_write: 50,
    output_non_reasoning: 120,
    reasoning: null,
    output_total: 120,
  });
});

test('usage contract: OpenAI inclusive input and subset reasoning price output once', () => {
  const canonical = normalizeTokenUsage({
    prompt_tokens: 1000,
    completion_tokens: 120,
    prompt_tokens_details: { cached_tokens: 800 },
    input_tokens_details: { cache_write_tokens: 50 },
    completion_tokens_details: {
      reasoning_tokens: 30,
      accepted_prediction_tokens: 10,
      rejected_prediction_tokens: 5,
    },
    output_tokens_details: { reasoning_tokens: 30 },
    metadata: { user: 'must-not-copy' },
  }, { shape: 'openai' });

  assert.equal(canonical.input_total, 1000);
  assert.equal(canonical.input_without_cache_hit, 200);
  assert.equal(canonical.reasoning_output, 30);
  assert.equal(canonical.accepted_prediction_output, 10);
  assert.equal(canonical.rejected_prediction_output, 5);
  assert.equal(canonical.raw_usage.metadata, undefined);

  const missingWriteRate = priceTokenUsage(canonical, {
    input: 5,
    output: 25,
    cacheRead: 0.5,
  });
  assert.equal(missingWriteRate.complete, false);
  assert.deepEqual(missingWriteRate.missing_categories, ['cacheWrite']);
  assert.equal(missingWriteRate.cost_usd, null);
  assert.equal(missingWriteRate.known_subtotal_usd, 150 * 5 / 1e6 + 800 * 0.5 / 1e6 + 120 * 25 / 1e6);

  const aggregate = priceTokenUsage(canonical, {
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
  });
  assert.equal(aggregate.complete, true);
  assert.equal(aggregate.cost_usd, 0.0044625);

  const ttlOnly = priceTokenUsage(canonical, {
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 6.25,
  });
  assert.equal(ttlOnly.complete, false);
  assert.deepEqual(ttlOnly.missing_categories, ['cacheWrite']);
  assert.equal(ttlOnly.cost_usd, null);

  const zeroWrite = normalizeTokenUsage({
    prompt_tokens: 950,
    completion_tokens: 120,
    prompt_tokens_details: { cached_tokens: 800 },
    input_tokens_details: { cache_write_tokens: 0 },
  }, { shape: 'openai' });
  const zeroWritePriced = priceTokenUsage(zeroWrite, {
    input: 5,
    output: 25,
    cacheRead: 0.5,
  });
  assert.equal(zeroWritePriced.complete, true);
  assert.equal(zeroWritePriced.cost_usd, 0.00415);
});

test('usage contract: disjoint and Memda shapes preserve unknown versus explicit zero', () => {
  const disjoint = normalizeTokenUsage({
    input: 300,
    output: 100,
    cacheRead: 200,
    cacheWrite: 50,
    reasoning: 40,
  }, { shape: 'disjoint' });
  assert.equal(disjoint.input_total, 550);
  assert.equal(disjoint.input_without_cache_hit, 350);
  assert.equal(disjoint.provider_total, 690);
  assert.deepEqual(exclusiveTokenBuckets(disjoint), {
    input_uncached: 300,
    cache_read: 200,
    cache_write: 50,
    cache_write_5m: null,
    cache_write_1h: null,
    output_non_reasoning: 100,
    reasoning: 40,
    output_total: 140,
  });

  const memdaUnknown = normalizeTokenUsage({ input: 100, output: 20, cacheWrite: 0 }, { shape: 'memda' });
  assert.equal(memdaUnknown.cache_read_input, null);
  assert.equal(memdaUnknown.cache_write_input, 0);
  assert.equal(memdaUnknown.provider_total, 120);

  const memdaZero = normalizeTokenUsage({
    input: 100,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
  }, { shape: 'memda' });
  assert.equal(memdaZero.cache_read_input, 0);
  assert.equal(memdaZero.input_without_cache_hit, 100);
});

test('usage contract: invalid subsets stay unpriced and carry diagnostics', () => {
  assert.equal(
    normalizeTokenUsage({ input: 100, output: 20, cacheRead: 100 }, { shape: 'memda' }).valid,
    true
  );

  const canonical = normalizeTokenUsage({
    input: 100,
    output: 20,
    cacheRead: 150,
  }, { shape: 'memda' });
  assert.equal(canonical.valid, false);
  assert.equal(canonical.input_without_cache_hit, null);
  assert.ok(canonical.diagnostics.some((diagnostic) => diagnostic.field === 'cache_read_input'));
  assert.equal(priceTokenUsage(canonical, { input: 5, output: 25 }).cost_usd, null);

  const negative = normalizeTokenUsage({ input: 100, output: 20, cacheRead: -1 }, { shape: 'memda' });
  assert.equal(negative.valid, false);
  assert.equal(negative.cache_read_input, null);
  assert.equal(negative.input_without_cache_hit, null);
});

test('usage contract: summation requires every compatible value and tracks missing counts', () => {
  const first = normalizeTokenUsage({
    input: 100,
    output: 20,
    cacheRead: 40,
    cacheWrite: 10,
  }, { shape: 'disjoint' });
  const second = normalizeTokenUsage({
    input: 100,
    output: null,
    cacheRead: 30,
    cacheWrite: 0,
    reasoning: 5,
  }, { shape: 'disjoint' });
  const sum = sumTokenUsage([first, second]);

  assert.equal(sum.input_total, 280);
  assert.equal(sum.output_total, null);
  assert.equal(sum.cache_read_input, 70);
  assert.equal(sum.cache_write_input, 10);
  assert.equal(sum.reasoning_output, null);
  assert.equal(sum.processed_total, null);
  assert.equal(sum.known_subtotals.output_total, 0);
  assert.equal(sum.missing_counts.output_total, 2);
  assert.equal(sum.missing_counts.reasoning_output, 1);
});

test('usage contract: response cache observations distinguish misses, bypasses, and reused delivery', () => {
  const miss = normalizeCacheObservation({
    layer: 'provider_prefix',
    direction: 'input',
    decision: 'miss',
    eligible_tokens: 100,
    miss_tokens: 100,
  });
  assert.equal(miss.valid, true);
  assert.equal(miss.is_miss, true);

  const bypass = normalizeCacheObservation({
    layer: 'provider_prefix',
    direction: 'input',
    decision: 'bypass',
    eligible_tokens: 100,
  });
  assert.equal(bypass.valid, true);
  assert.equal(bypass.is_miss, false);

  const reused = normalizeCacheObservation({
    layer: 'provider_output',
    direction: 'output',
    decision: 'hit',
    eligible_tokens: 120,
    hit_tokens: 120,
    reused_response_tokens: 120,
    reused_response_token_basis: 'provider_estimate',
    provider_dispatch_avoided: true,
    origin_response_id: 'resp_123',
  });
  assert.equal(reused.valid, true);
  assert.equal(reused.reused_response_tokens, 120);
  assert.equal(reused.provider_dispatch_avoided, true);
});

test('usage contract: canonical input validates and redacts only accounting fields', () => {
  const canonical = normalizeTokenUsage({
    input_total: 100,
    output_total: 20,
    cache_read_input: 0,
    api_key: 'must-not-copy',
    content: [{ type: 'text', text: 'must-not-copy' }],
  }, { shape: 'canonical' });

  assert.equal(canonical.valid, true);
  assert.equal(canonical.input_without_cache_hit, 100);
  assert.deepEqual(canonical.raw_usage, {
    input_total: 100,
    output_total: 20,
    cache_read_input: 0,
  });
});

test('usage contract: unknown data stays unknown and raw payloads cannot leak through accounting keys', () => {
  const unknown = normalizeTokenUsage({ input: 100, output: 20 }, { shape: 'memda' });
  assert.equal(unknown.cache_read_input, null);
  assert.equal(exclusiveTokenBuckets(unknown).input_uncached, null);
  assert.equal(priceTokenUsage(unknown, { output: 25 }).known_subtotal_usd, 20 * 25 / 1e6);
  assert.equal(priceTokenUsage(unknown, { output: 25 }).complete, false);

  const invalid = normalizeTokenUsage({
    input: 100,
    output: 20,
    input_tokens: { apiKey: 'must-not-leak' },
    input_tokens_details: { cached_tokens: { secret: 'must-not-leak' } },
  }, { shape: 'openai' });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.raw_usage.input_tokens, undefined);
  assert.deepEqual(invalid.raw_usage.input_tokens_details, {});

  const unsupported = normalizeTokenUsage({ arbitrary: 1 }, { shape: 'not-a-shape' });
  assert.equal(unsupported.valid, false);
  assert.ok(unsupported.diagnostics.some((entry) => entry.code === 'unknown_usage_shape'));
  assert.equal(sumTokenUsage([]).known_subtotals.input_total, 0);
  assert.equal(sumTokenUsage([]).missing_counts.input_total, 0);
});


test('usage contract rejects overlapping input cache buckets and preserves invalid canonical evidence', () => {
  const impossible = normalizeTokenUsage({ input_total: 100, output_total: 10, cache_read_input: 90, cache_write_input: 20 }, { shape: 'canonical' });
  assert.equal(impossible.valid, false);
  assert.equal(impossible.processed_total, null);
  const replay = normalizeTokenUsage(impossible, { shape: 'canonical' });
  assert.equal(replay.valid, false);
  const badTtl = normalizeTokenUsage({ input_total: 100, output_total: 10, cache_read_input: 0, cache_write_input: 20, cache_write_1h_input: 30 }, { shape: 'canonical' });
  assert.equal(badTtl.valid, false);
});


test('Anthropic explicit unknown cache measurements cannot become cache misses', () => {
  const usage = normalizeTokenUsage({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: null, cache_creation_input_tokens: 0 }, { shape: 'anthropic' });
  assert.equal(usage.cache_read_input, null);
  assert.equal(usage.input_total, null);
  assert.equal(usage.input_without_cache_hit, 100);
  assert.equal(usage.output_total, 20);
  assert.equal(usage.processed_total, null);
  assert.equal(usage._applicability.cache_read, 'unknown');
});


test('canonical roundtrips preserve allowlisted original provider evidence and its convention', () => {
  const first = normalizeTokenUsage({ input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 900 }, output_tokens_details: { reasoning_tokens: 20 } }, { shape: 'openai' });
  const stored = normalizeTokenUsage(first, { shape: 'canonical' });
  const reduced = normalizeTokenUsage(stored, { shape: 'canonical' });
  assert.deepEqual(reduced.raw_usage, first.raw_usage);
  assert.equal(reduced.raw_usage.input_tokens, 1000);
  assert.equal(reduced.raw_usage.input_tokens_details.cached_tokens, 900);
  assert.equal(reduced._source_shape, 'openai');
});

test('usage pricing prices exclusive cache buckets exactly and output only once', () => {
  const snapshot = createTariffSnapshot({
    provider: 'test', served_model: 'root', route: 'api', currency: 'USD',
    effective_from: '2026-01-01T00:00:00.000Z', captured_at: '2026-01-01T00:00:00.000Z',
    source: 'fixture', source_version: '1',
    rates: { ordinary_input: '2', cached_input: '.2', cache_write_5m: '2.5', cache_write_1h: null, cache_write_unspecified: '2.5', generated_output: '10' },
  });
  const usage = normalizeTokenUsage({ input_tokens: 150, output_tokens: 120, cache_read_input_tokens: 800, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 50 }, thinking: { tokens: 20 } }, { shape: 'anthropic' });
  const priced = priceCanonicalUsage(usage, snapshot);
  assert.equal(priced.known_estimate_decimal, '0.001785');
  assert.equal(priced.complete, true);
  assert.equal(priced.components.find((item) => item.category === 'generated_output').tokens, 120);
  assert.equal(JSON.stringify(priced).includes('BigInt'), false);
  const childTariff = createTariffSnapshot({
    ...JSON.parse(JSON.stringify(snapshot)), served_model: 'child',
    rates: { ordinary_input: '1', cached_input: null, cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '5' },
  });
  const child = priceCanonicalUsage(normalizeTokenUsage({ input: 400, output: 80, cacheRead: 0, cacheWrite: 0 }, { shape: 'memda' }), childTariff);
  assert.equal(child.known_estimate_decimal, '0.0008');
  assert.equal(decimalAdd(priced.known_estimate_decimal, child.known_estimate_decimal), '0.002585');
});

test('usage pricing suppresses generated-output money for provider output-cache counts', () => {
  const snapshot = createTariffSnapshot({ provider: 'test', served_model: 'cached-output', route: 'api', currency: 'USD', effective_from: '2026-01-01T00:00:00Z', captured_at: '2026-01-01T00:00:00Z', source: 'fixture', source_version: '1', rates: { ordinary_input: '2', cached_input: null, cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '10' } });
  for (const cached of [{ provider_cache_read_output: 5 }, { provider_cache_write_output: 5 }]) {
    const priced = priceCanonicalUsage(normalizeTokenUsage({ input_total: 100, output_total: 20, cache_read_input: 0, cache_write_input: 0, ...cached }, { shape: 'canonical' }), snapshot);
    assert.equal(priced.components.find((part) => part.category === 'ordinary_input').amount_decimal, '0.0002');
    assert.equal(priced.components.find((part) => part.category === 'generated_output').amount_decimal, null);
    assert.equal(priced.complete, false);
    assert.ok(priced.diagnostics.some((item) => item.code === 'unsupported_output_cache_pricing'));
  }
  assert.equal(priceCanonicalUsage(normalizeTokenUsage({ input_total: 100, output_total: 20, cache_read_input: 0, cache_write_input: 0, provider_cache_read_output: 0, provider_cache_write_output: 0 }, { shape: 'canonical' }), snapshot).complete, true);
});

test('usage pricing preserves snapshot identity, missing tariff categories, and explicit repricing provenance', () => {
  const base = { provider: 'test', served_model: 'root', route: 'api', currency: 'USD', effective_from: '2026-01-01T00:00:00.000Z', captured_at: '2026-01-01T00:00:00.000Z', source: 'fixture', source_version: '1', rates: { ordinary_input: '1', cached_input: null, cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '5' } };
  const snapshot = createTariffSnapshot(base);
  const changed = createTariffSnapshot({ ...base, rates: { ...base.rates, ordinary_input: '2' } });
  assert.equal(snapshot.tariff_snapshot_id, createTariffSnapshot(JSON.parse(JSON.stringify(base))).tariff_snapshot_id);
  assert.notEqual(snapshot.tariff_snapshot_id, changed.tariff_snapshot_id);
  assert.equal(Object.isFrozen(snapshot.rates), true);
  const usage = normalizeTokenUsage({ prompt_tokens: 1000, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 800 }, input_tokens_details: { cache_write_tokens: 50 } }, { shape: 'openai' });
  const priced = priceCanonicalUsage(usage, snapshot, { view: 'explicit_reprice' });
  assert.equal(priced.view, 'explicit_reprice');
  assert.equal(priced.complete, false);
  assert.ok(priced.missing_components.includes('cached_input'));
  assert.equal(priced.components.find((item) => item.category === 'generated_output').amount_decimal, '0.0004');
});

test('usage pricing decimal arithmetic and billing comparison are exact and scope guarded', () => {
  assert.equal(decimalAdd('0.0000001', '0.0000002'), '0.0000003');
  assert.equal(decimalSubtract('1', '1.25'), '-0.25');
  assert.equal(decimalMultiply('0.1', '0.2'), '0.02');
  assert.equal(decimalDivide('1', '3', { scale: 12 }), '0.333333333333');
  assert.throws(() => decimalAdd('1e2', '1'));
  const local = { currency: 'USD', from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z', provider: 'test', project_id: 'p', served_model: 'm', billing_basis: 'list_estimate', known_estimate_decimal: '0.002585', complete: false };
  const providerReport = { report_id: 'r', revision: 2, currency: 'USD', amount_decimal: '0.002', from: '2025-12-31T16:00:00-08:00', to: '2026-01-31T16:00:00-08:00', provider: 'test', project_id: 'p', served_model: 'm', billing_basis: 'list_estimate', source: 'provider' };
  const comparison = compareBillingReport({ local, providerReport });
  assert.equal(comparison.comparable, true);
  assert.equal(comparison.difference_decimal, '0.000585');
  assert.equal(comparison.partial, true);
  assert.equal(compareBillingReport({ local, providerReport: { ...providerReport, currency: 'EUR' } }).comparable, false);
});

test('usage pricing suppresses money for inapplicable tariffs and ignores absent rates on zero buckets', () => {
  const snapshot = createTariffSnapshot({ provider: 'test', served_model: 'm', route: 'api', currency: 'USD', effective_from: '2026-01-01T00:00:00Z', captured_at: '2026-01-01T00:00:00Z', source: 'catalog', source_version: 'v1', applicability: { region: 'us' }, rates: { ordinary_input: '1', cached_input: null, cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '5' } });
  const usage = normalizeTokenUsage({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }, { shape: 'memda' });
  const blocked = priceCanonicalUsage({ ...usage, pricing_applicability: { region: 'eu' } }, snapshot);
  assert.equal(blocked.known_estimate_decimal, '0');
  assert.equal(blocked.complete, false);
  assert.ok(blocked.diagnostics.some((entry) => entry.code === 'inapplicable_tariff'));
  const matching = priceCanonicalUsage({ ...usage, pricing_applicability: { region: 'us' } }, snapshot);
  assert.equal(matching.complete, true);
  assert.equal(matching.known_estimate_decimal, '0.0002');
});

test('usage pricing rejects unsafe snapshot metadata and billing reports without a complete shared scope', () => {
  const base = { provider: 'test', served_model: 'm', route: 'api', currency: 'USD', effective_from: '2026-01-01T00:00:00Z', captured_at: '2026-01-01T00:00:00Z', source: 'catalog', source_version: 'v1', rates: { ordinary_input: '1.0000000000001', cached_input: null, cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '5' } };
  assert.throws(() => createTariffSnapshot(base));
  assert.throws(() => createTariffSnapshot({ ...base, rates: { ...base.rates, ordinary_input: '1' }, source: 'https://user:pass@example.test/a' }));
  assert.throws(() => createTariffSnapshot({ ...base, rates: { ...base.rates, ordinary_input: '1' }, effective_from: '2026-01-01' }));
  const empty = compareBillingReport({ local: { known_estimate_decimal: '1', complete: true }, providerReport: { amount_decimal: '1' } });
  assert.equal(empty.comparable, false);
  assert.ok(empty.reasons.includes('scope.currency'));
});

test('usage pricing leaves absent decompositions partial and invalid canonical counts wholly unpriced', () => {
  const snapshot = createTariffSnapshot({ provider: 'test', served_model: 'm', route: 'api', currency: 'USD', effective_from: '2026-01-01T00:00:00Z', effective_to: '2026-02-01T00:00:00Z', captured_at: '2026-01-01T00:00:00Z', source: 'catalog', source_version: 'v1', rates: { ordinary_input: '1', cached_input: '0.1', cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '5' } });
  const partial = priceCanonicalUsage(normalizeTokenUsage({ input: 100, output: 20 }, { shape: 'memda' }), snapshot);
  assert.equal(partial.complete, false);
  assert.equal(partial.known_estimate_decimal, '0.0001');
  assert.ok(partial.missing_components.includes('ordinary_input'));
  const invalid = priceCanonicalUsage(normalizeTokenUsage({ input: 100, output: 20, cacheRead: 150 }, { shape: 'memda' }), snapshot);
  assert.equal(invalid.known_estimate_decimal, '0');
  assert.equal(invalid.complete, false);
  assert.deepEqual(invalid.missing_components, ['canonical_usage']);
});

test('usage pricing retains tiny per-million component amounts until aggregation', () => {
  const snapshot = createTariffSnapshot({ provider: 'test', served_model: 'tiny', route: 'api', currency: 'USD', effective_from: '2026-01-01T00:00:00Z', captured_at: '2026-01-01T00:00:00Z', source: 'catalog', source_version: 'v1', rates: { ordinary_input: '0.000000000001', cached_input: null, cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: null } });
  const one = priceCanonicalUsage(normalizeTokenUsage({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, { shape: 'memda' }), snapshot);
  const second = priceCanonicalUsage(normalizeTokenUsage({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, { shape: 'memda' }), snapshot);
  assert.equal(one.complete, true);
  assert.equal(one.known_estimate_decimal, '0.000000000000000001');
  assert.equal(decimalAdd(one.known_estimate_decimal, second.known_estimate_decimal), '0.000000000000000002');
});

test('tariff estimates declare the observational budget cost basis', () => {
  const { createTariffSnapshot, priceCanonicalUsage } = require('../usage-pricing');
  const snapshot = createTariffSnapshot({provider:'openai', served_model:'fixture', route:'default',currency:'USD',effective_from:'2026-09-01T00:00:00Z',captured_at:'2026-09-01T00:00:00Z',source:'fixture',source_version:'1',rates:{ordinary_input:'1',cached_input:'0',cache_write_unspecified:'0',generated_output:'2'}});
  const priced=priceCanonicalUsage(normalizeTokenUsage({input_total:10,output_total:5,cache_read_input:0,cache_write_input:0},{shape:'canonical'}), snapshot);
  assert.equal(priced.cost_basis,'model_estimate');
  assert.equal(priced.known_estimate_decimal,'0.00002');
});

// ── The CTM tariff resolver wraps the shared catalog/pricer ──────────────
const { createCtmTariffResolver, priceAttempt } = require('@memda/ctm/lib/usage-tariff');

// Anthropic example (input 10, output 200, cache read 5000, cache write 300 =
// 100 five-minute + 200 one-hour), as the provider reports it.
const ANTHROPIC_EXAMPLE = Object.freeze({ input_tokens: 10, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } });
const anthropicExampleUsage = () => normalizeTokenUsage(ANTHROPIC_EXAMPLE, { shape: 'anthropic' });
const OCCURRED = '2026-10-02T20:55:11.762Z';

test('priceAttempt prices the Anthropic example with distinct 5m and 1h rates from a fetched registry row', async () => {
  const row = { provider_type: 'anthropic', model_id: 'claude-test-model', source: 'model_registry', cost_per_1m_input: 3, cost_per_1m_output: 15, cost_per_1m_cache_read: 0.3, cost_per_1m_cache_write: 3.75, cost_per_1m_cache_write_1h: 6 };
  const resolver = createCtmTariffResolver({ fetchPricingRows: async () => [row], seedRows: [] });
  await resolver.refresh();
  const priced = priceAttempt(resolver, { provider: 'anthropic', served_model: 'claude-test-model', usage: anthropicExampleUsage(), occurred_at: OCCURRED });
  // Per million: 10x3 + 5000x0.3 + 100x3.75 + 200x6 + 200x15 = 30 + 1500 + 375 + 1200 + 3000 = 6105.
  assert.equal(priced.cost_usd, 0.006105);
  assert.equal(priced.pricing_basis, 'estimate');
  assert.equal(priced.tariff_source, 'model_registry');
  assert.deepEqual(priced.derived_rates, [], 'an explicit 1h rate is not derived');
  assert.deepEqual(resolver.resolve('anthropic', 'claude-test-model', { occurredAt: OCCURRED }).derived_rates, []);
  assert.match(priced.tariff_snapshot_id, /^[0-9a-f]{64}$/);
  assert.deepEqual(priced.priced_components, ['ordinary_input', 'cached_input', 'cache_write_5m', 'cache_write_1h', 'generated_output']);
  assert.equal(priced.unpriced_reason, null);
  // Distinct rates really are distinct: a 1h write at the 5m rate would total 5445/M.
  assert.notEqual(priced.cost_usd, 0.005445);
});

test('priceAttempt falls back to the seed, deriving the Anthropic 1h write rate once and recording the seed source', async () => {
  const seed = fallbackPricingRows().find((row) => row.id === 'claude-fable-5-1');
  assert.deepEqual([seed.cost_per_1m_input, seed.cost_per_1m_output, seed.cost_per_1m_cache_read, seed.cost_per_1m_cache_write], [10, 50, 0.25, 12.5]);
  const failing = createCtmTariffResolver({ fetchPricingRows: async () => { throw new Error('memda down'); } });
  const refreshed = await failing.refresh();
  assert.equal(refreshed.fetched, false);
  assert.equal(failing.status().last_error, 'memda down');
  const priced = priceAttempt(failing, { provider: 'anthropic', served_model: 'claude-fable-5-1', usage: anthropicExampleUsage(), occurred_at: OCCURRED });
  // Per million: 10x10 + 5000x0.25 + 100x12.5 + 200x20 (1h = 2x input) + 200x50 = 100 + 1250 + 1250 + 4000 + 10000 = 16600.
  assert.equal(priced.cost_usd, 0.0166);
  assert.equal(priced.tariff_source, 'seed');
  assert.equal(priced.pricing_basis, 'estimate');
  assert.deepEqual(priced.derived_rates, ['cache_write_1h']);
  assert.deepEqual(failing.resolve('anthropic', 'claude-fable-5-1', { occurredAt: OCCURRED }).derived_rates, ['cache_write_1h']);
  // A registry-tagged row without a 1h rate is derived too, and says so.
  const registryNo1h = createCtmTariffResolver({ fetchPricingRows: async () => [{ provider_type: 'anthropic', model_id: 'claude-reg-no-1h', source: 'model_registry', cost_per_1m_input: 3, cost_per_1m_output: 15, cost_per_1m_cache_read: 0.3, cost_per_1m_cache_write: 3.75 }], seedRows: [] });
  await registryNo1h.refresh();
  const registryPriced = priceAttempt(registryNo1h, { provider: 'anthropic', served_model: 'claude-reg-no-1h', usage: anthropicExampleUsage(), occurred_at: OCCURRED });
  assert.equal(registryPriced.tariff_source, 'model_registry');
  assert.deepEqual(registryPriced.derived_rates, ['cache_write_1h']);
  // An explicit fetched 1h rate is never overridden by the derived one.
  const explicit = createCtmTariffResolver({ fetchPricingRows: async () => [{ ...seed, provider_type: 'anthropic', model_id: 'claude-fable-5-1', source: 'model_facts', cost_per_1m_cache_write_1h: 15 }] });
  await explicit.refresh();
  const explicitPriced = priceAttempt(explicit, { provider: 'anthropic', served_model: 'claude-fable-5-1', usage: anthropicExampleUsage(), occurred_at: OCCURRED });
  assert.equal(explicitPriced.cost_usd, 0.0156); // 1h at the explicit 15: 100 + 1250 + 1250 + 3000 + 10000 = 15600 per million
  assert.equal(explicitPriced.tariff_source, 'model_facts');
  assert.deepEqual(explicitPriced.derived_rates, []);
});

test('priceAttempt: an unknown model or an unpriceable component is cost null / unknown with a reason, tokens untouched', async () => {
  const resolver = createCtmTariffResolver({ fetchPricingRows: async () => null });
  await resolver.refresh();
  const unknown = priceAttempt(resolver, { provider: 'anthropic', served_model: 'claude-not-a-real-model', usage: anthropicExampleUsage(), occurred_at: OCCURRED });
  assert.deepEqual(unknown, { cost_usd: null, pricing_basis: 'unknown', tariff_snapshot_id: null, tariff_snapshot: null, price_evidence: null, tariff_source: null, derived_rates: [], priced_components: [], unpriced_reason: 'no_tariff_row' });
  assert.equal(priceAttempt(resolver, { provider: 'anthropic', served_model: null, usage: anthropicExampleUsage(), occurred_at: OCCURRED }).unpriced_reason, 'no_model_evidence');
  // A registry row with no cache-read rate prices what it can and names what it could not.
  const partialRow = { provider_type: 'openai', model_id: 'gpt-test-partial', source: 'model_registry', cost_per_1m_input: 2, cost_per_1m_output: 8 };
  const partial = createCtmTariffResolver({ fetchPricingRows: async () => [partialRow], seedRows: [] });
  await partial.refresh();
  const usage = normalizeTokenUsage({ input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 400, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 1100 }, { shape: 'openai' });
  const result = priceAttempt(partial, { provider: 'openai', served_model: 'gpt-test-partial', usage, occurred_at: OCCURRED });
  // A missing cache rate derives from the base input rate (read 0.1x, write 1.25x) instead of leaving the row unpriced.
  assert.equal(result.cost_usd, 0.00208);
  assert.equal(result.pricing_basis, 'estimate');
  assert.equal(result.unpriced_reason, null);
  assert.ok(result.derived_rates.includes('cache_read'));
  assert.ok(result.priced_components.includes('cached_input'));
  assert.equal(result.tariff_source, 'model_registry');
  // Malformed usage never throws into an ingest tick.
  assert.equal(priceAttempt(partial, { provider: 'openai', served_model: 'gpt-test-partial', usage: null, occurred_at: OCCURRED }).cost_usd, null);
});

test('priceAttempt emits only storable unpriced reasons: components joined with +, thrown messages reduced to the opaque alphabet', async () => {
  const STORABLE = /^[A-Za-z0-9._:@/+\-]+$/;
  const bare = { provider_type: 'anthropic', model_id: 'claude-bare', source: 'model_registry', cost_per_1m_input: 3, cost_per_1m_output: 15 };
  const resolver = createCtmTariffResolver({ fetchPricingRows: async () => [bare], seedRows: [] });
  await resolver.refresh();
  const multi = priceAttempt(resolver, { provider: 'anthropic', served_model: 'claude-bare', usage: anthropicExampleUsage(), occurred_at: OCCURRED });
  // The missing cache rates derive from the input rate, so the row prices.
  assert.equal(multi.unpriced_reason, null);
  assert.ok(multi.derived_rates.includes('cache_read') && multi.derived_rates.includes('cache_write'));
  // A pricer failure carries a free-text message; it is mapped onto the alphabet and capped, never dropped.
  const noSnapshot = { resolve: () => ({ tariff_snapshot_id: 'snap', source: 'seed', derived_rates: [], snapshot: null }) };
  const failed = priceAttempt(noSnapshot, { provider: 'anthropic', served_model: 'claude-bare', usage: anthropicExampleUsage(), occurred_at: OCCURRED });
  assert.equal(failed.pricing_basis, 'unknown');
  assert.equal(failed.unpriced_reason, 'pricing_error:snapshot_is_required');
  assert.equal(failed.tariff_snapshot_id, 'snap');
  const hostile = new Proxy({}, { get() { throw new Error(`bad usage, "x" is not a number ${'z'.repeat(400)}`); } });
  const capped = priceAttempt(resolver, { provider: 'anthropic', served_model: 'claude-bare', usage: hostile, occurred_at: OCCURRED });
  assert.match(capped.unpriced_reason, /^pricing_error:bad_usage_/);
  assert.match(capped.unpriced_reason, STORABLE);
  assert.ok(capped.unpriced_reason.length <= 200);
});

test('CTM tariff resolver: the OpenAI inclusive-input shape prices only uncached input at the input rate and caches the fetch for its TTL', async () => {
  let fetches = 0; let clock = 1_000_000;
  const row = { provider_type: 'openai', model_id: 'gpt-test-full', source: 'model_registry', cost_per_1m_input: 2, cost_per_1m_output: 8, cost_per_1m_cache_read: 0.5, cost_per_1m_cache_write: 0 };
  const resolver = createCtmTariffResolver({ fetchPricingRows: async () => { fetches += 1; return [row]; }, ttlMs: 60_000, now: () => clock });
  await resolver.refresh(); await resolver.refresh();
  assert.equal(fetches, 1);
  clock += 61_000; await resolver.refresh();
  assert.equal(fetches, 2);
  await resolver.refresh({ force: true });
  assert.equal(fetches, 3);
  const usage = normalizeTokenUsage({ input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 400, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 1100 }, { shape: 'openai' });
  const priced = priceAttempt(resolver, { provider: 'openai', served_model: 'gpt-test-full', usage, occurred_at: OCCURRED });
  // Per million: 600 uncached x2 + 400 cached x0.5 + 100 out x8 = 1200 + 200 + 800 = 2200.
  assert.equal(priced.cost_usd, 0.0022);
  // The same row yields the same snapshot id (replay-stable), and a changed rate yields a new one.
  const again = resolver.resolve('openai', 'gpt-test-full', { occurredAt: OCCURRED });
  assert.equal(again.tariff_snapshot_id, priced.tariff_snapshot_id);
  assert.equal(resolver.resolve('openai', 'gpt-test-full', { occurredAt: undefined }).tariff, null);
  // Replay-stable regardless of wall-clock time: a different clock reading between calls does not change the id.
  const clockStart = Date.now(); while (Date.now() === clockStart) { /* spin to the next millisecond */ }
  assert.equal(resolver.resolve('openai', 'gpt-test-full', { occurredAt: OCCURRED }).tariff_snapshot_id, priced.tariff_snapshot_id);
});

test('derived cache rates are exact', () => {
  const { ratesFromRow } = require('../model-pricing');
  const derived = ratesFromRow({ cost_per_1m_input: 3.3, cost_per_1m_output: 10 });
  assert.equal(derived.cost_per_1m_cache_read, 0.33); // multiplier 0.1
  assert.equal(derived.cost_per_1m_cache_write, 4.125); // multiplier 1.25
});

test('seed cost fields are canonical', () => {
  const { canonicalRate } = require('../usage-pricing');
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, '../../agent/data/model-facts.seed.json'), 'utf8'));
  for (const row of seed) {
    for (const [k, v] of Object.entries(row)) {
      if (k.startsWith('cost_') && typeof v === 'number') assert.equal(canonicalRate(v), String(v), `${row.model_id}.${k}=${v}`);
    }
  }
});
