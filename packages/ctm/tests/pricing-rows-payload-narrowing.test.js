'use strict';

// Regression: the read-pool payload for computeSessionTokenUsage carried the ENTIRE model pricing
// catalog. `worker.postMessage()` structured-clones its payload ON THE CALLING (main) THREAD, so a
// large catalog is cloned once per session per broadcast tick, multiplying the cost by the session
// count.
//
// A profile attributed most of the main-loop time to the probe
// `readPool:postMessage:computeSessionTokenUsage` — and that probe wraps ONLY the postMessage call,
// i.e. the clone itself, not the work being offloaded. The offload was paying most of the cost it
// existed to avoid.
//
// The consumer (_ratesFromPricingRows) only ever wants the FIRST row matching (model, provider), so
// the caller narrows first. The invariant that makes this safe: narrowing then matching must resolve
// the SAME rates as matching the full catalog.

const test = require('node:test');
const assert = require('node:assert/strict');

const { narrowPricingRows, estimateCostFromBreakdown } = require('../lib/model-pricing');

// A catalog shaped like the live one: thousands of models across many providers, of which a handful
// are the one we actually want to price.
function bigCatalog() {
  const rows = [];
  for (let i = 0; i < 5000; i++) {
    rows.push({
      id: `vendor-${i % 40}:model-${i}`,
      provider_type: `vendor${i % 40}`,
      model_id: `model-${i}`,
      display_name: `Model ${i}`,
      cost_per_1m_input: 1 + (i % 7),
      cost_per_1m_output: 2 + (i % 11),
      cost_per_1m_cache_read: 0.1,
      cost_per_1m_cache_write: 0.5,
      source: 'model_registry',
    });
  }
  rows.push({
    id: 'anthropic:claude-opus-4-8',
    provider_type: 'claude',
    model_id: 'claude-opus-4-8',
    display_name: 'Opus 4.8',
    cost_per_1m_input: 15,
    cost_per_1m_output: 75,
    cost_per_1m_cache_read: 1.5,
    cost_per_1m_cache_write: 18.75,
    source: 'model_registry',
  });
  return rows;
}

const BREAKDOWN = { input: 1_000_000, output: 500_000, cacheRead: 200_000, cacheCreate: 100_000 };
const TARGET = { model: 'claude-opus-4-8', provider: 'claude' };

test('narrowing collapses the catalog to a handful of rows', () => {
  const full = bigCatalog();
  const narrowed = narrowPricingRows(full, TARGET);

  assert.ok(narrowed.length >= 1, 'the matching row survives narrowing');
  assert.ok(
    narrowed.length < 10,
    `payload must shrink from the whole catalog to a handful, got ${narrowed.length} of ${full.length}`,
  );

  // The point of the exercise: what actually crosses the worker boundary is now tiny. The whole
  // catalog serializes large; the narrowed payload must be orders of magnitude smaller.
  const fullBytes = JSON.stringify(full).length;
  const narrowBytes = JSON.stringify(narrowed).length;
  assert.ok(
    narrowBytes * 100 < fullBytes,
    `narrowed payload must be <1% of the catalog: ${narrowBytes}B vs ${fullBytes}B`,
  );
});

test('narrowed rows price EXACTLY the same as the full catalog — the safety invariant', () => {
  const full = bigCatalog();
  const narrowed = narrowPricingRows(full, TARGET);

  const fromFull = estimateCostFromBreakdown(BREAKDOWN, { ...TARGET, pricingRows: full });
  const fromNarrowed = estimateCostFromBreakdown(BREAKDOWN, { ...TARGET, pricingRows: narrowed });

  assert.ok(fromFull, 'precondition: the full catalog prices this model');
  assert.deepEqual(fromNarrowed, fromFull, 'narrowing must not change the resolved cost');
});

test('order is preserved, so "first match wins" still picks the same row', () => {
  // Two rows could match; _ratesFromPricingRows takes the FIRST. Narrowing must not reorder them,
  // or a duplicate/override entry in the catalog would silently start pricing differently.
  const rows = [
    { id: 'a:m', provider_type: 'claude', model_id: 'claude-opus-4-8', cost_per_1m_input: 15, cost_per_1m_output: 75, source: 'model_registry' },
    { id: 'b:m', provider_type: 'claude', model_id: 'claude-opus-4-8', cost_per_1m_input: 999, cost_per_1m_output: 999, source: 'model_registry' },
  ];
  const narrowed = narrowPricingRows(rows, TARGET);
  assert.equal(narrowed.length, 2, 'both candidates are kept');
  assert.equal(narrowed[0].id, 'a:m', 'the first candidate stays first');

  assert.deepEqual(
    estimateCostFromBreakdown(BREAKDOWN, { ...TARGET, pricingRows: narrowed }),
    estimateCostFromBreakdown(BREAKDOWN, { ...TARGET, pricingRows: rows }),
  );
});

test('a model absent from the catalog narrows to [] and still falls back exactly as before', () => {
  const full = bigCatalog();
  const target = { model: 'not-in-catalog-xyz', provider: 'claude' };
  const narrowed = narrowPricingRows(full, target);
  assert.deepEqual(narrowed, [], 'nothing matched');

  // estimateCostFromBreakdown falls back to fallbackRatesFor() when no row matches. An empty array
  // must reach that same fallback, not a different answer.
  assert.deepEqual(
    estimateCostFromBreakdown(BREAKDOWN, { ...target, pricingRows: narrowed }),
    estimateCostFromBreakdown(BREAKDOWN, { ...target, pricingRows: full }),
  );
});

test('null/empty inputs are passed through untouched', () => {
  // `null` means "cost accounting off / catalog not loaded" and is NOT the same as "loaded but
  // nothing matched". Narrowing must not invent an empty array.
  assert.deepEqual(narrowPricingRows(null, TARGET), []);
  assert.deepEqual(narrowPricingRows([], TARGET), []);
  assert.deepEqual(narrowPricingRows(bigCatalog(), { model: '', provider: '' }), []);
});

test('a brain-fallback row (provider_type, cache rates, source) survives the ingest pricingRowsGuard narrowing', () => {
  // pricingRowsGuard moved from the retired lib/transcript-usage-ingest-boot.js to
  // the KEEP lib/usage-ledger/pricing.js (its only remaining consumer is the usage ledger).
  const { pricingRowsGuard } = require('../lib/usage-ledger/pricing');
  const row = { id: 'anthropic-default:claude-sonnet-5-5', model_id: 'claude-sonnet-5-5', provider_type: 'anthropic', source: 'brain_fallback', cost_per_1m_input: 2, cost_per_1m_output: 10, cost_per_1m_cache_read: 0.2, cost_per_1m_cache_write: 2.5 };
  const out = pricingRowsGuard(() => [row])();
  assert.equal(out.length, 1);
  assert.equal(out[0].provider_type, 'anthropic');
  assert.equal(out[0].source, 'brain_fallback');
  assert.equal(out[0].cost_per_1m_cache_read, '0.2');
  assert.equal(out[0].cost_per_1m_cache_write, '2.5');
});
