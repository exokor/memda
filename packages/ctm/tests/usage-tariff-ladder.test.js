'use strict';

// Usage page: the tariff resolver ladder (exact -> alias -> family), sentinel billing dimensions,
// the standard-rate estimate for an unproven tier, and derived cache rates.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCtmTariffResolver, priceAttempt } = require('../lib/usage-tariff');
const { dropSentinelBillingDimensions } = require('@memda/shared/usage-pricing');
const { normalizeTokenUsage } = require('@memda/shared/usage-contract');

const OCCURRED = '2026-10-01T00:00:00.000Z';
const row = (model, provider, extra = {}) => ({ model_id: model, provider_type: provider, source: 'model_registry', cost_per_1m_input: '3', cost_per_1m_output: '15', cost_per_1m_cache_read: '0.3', cost_per_1m_cache_write: '3.75', ...extra });
const usage = () => normalizeTokenUsage({ input_total: 1000, output_total: 100, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' });
async function resolverOf(rows, seedRows = []) {
  const resolver = createCtmTariffResolver({ fetchPricingRows: async () => rows, seedRows });
  await resolver.refresh();
  return resolver;
}
const price = (resolver, attempt) => priceAttempt(resolver, { provider: 'anthropic', usage: usage(), occurred_at: OCCURRED, ...attempt });

test('exact fetched same-provider row prices as estimate on the exact rung', async () => {
  const priced = price(await resolverOf([row('claude-sonnet-5', 'anthropic')]), { served_model: 'claude-sonnet-5' });
  assert.equal(priced.pricing_basis, 'estimate'); assert.equal(priced.unpriced_reason, null); assert.equal(priced.tariff_rung, 'exact');
});

test('glm-5-3 matches the glm-5.3 row on the alias rung', async () => {
  const priced = price(await resolverOf([row('glm-5.3', 'zhipu')]), { provider: 'zhipu', served_model: null, configured_model: 'glm-5-3' });
  assert.equal(priced.unpriced_reason, null); assert.equal(priced.tariff_rung, 'alias'); assert.equal(priced.matched_model, 'glm-5.3');
  const served = price(await resolverOf([row('glm-5.3', 'zhipu')]), { provider: 'zhipu', served_model: 'glm-5-3' });
  assert.equal(served.pricing_basis, 'estimate'); assert.equal(served.tariff_rung, 'alias');
});

test('a dated suffix matches the undated row on the alias rung', async () => {
  const priced = price(await resolverOf([row('claude-sonnet-5-5', 'anthropic')]), { served_model: 'claude-sonnet-5-5-20261001' });
  assert.equal(priced.tariff_rung, 'alias'); assert.equal(priced.matched_model, 'claude-sonnet-5-5'); assert.equal(priced.pricing_basis, 'estimate');
});

test('family rung prices claude-sonnet-5-5 from claude-sonnet-5 as family_estimate; an exact row wins when present', async () => {
  const family = price(await resolverOf([row('claude-sonnet-5', 'anthropic')]), { served_model: 'claude-sonnet-5-5' });
  assert.equal(family.pricing_basis, 'estimate'); assert.equal(family.billing_basis, 'family_estimate'); assert.equal(family.tariff_rung, 'family'); assert.equal(family.matched_model, 'claude-sonnet-5');
  const exact = price(await resolverOf([row('claude-sonnet-5', 'anthropic'), row('claude-sonnet-5-5', 'anthropic')]), { served_model: 'claude-sonnet-5-5' });
  assert.equal(exact.pricing_basis, 'estimate'); assert.equal(exact.tariff_rung, 'exact');
});

test('family rung takes the longest prefix: gpt-6.1-sol matches gpt-6.1, never gpt-6', async () => {
  const priced = price(await resolverOf([row('gpt-6', 'openai'), row('gpt-6.1', 'openai')]), { provider: 'openai', served_model: 'gpt-6.1-sol' });
  assert.equal(priced.matched_model, 'gpt-6.1'); assert.equal(priced.tariff_rung, 'family');
});

test('cross-vendor guard: gpt-6.1-sol with only claude rows is unpriced no_tariff_row', async () => {
  const priced = price(await resolverOf([row('claude-sonnet-5', 'anthropic')], [{ id: 'claude-opus-5', cost_per_1m_input: 5, cost_per_1m_output: 25 }]), { provider: 'openai', served_model: 'gpt-6.1-sol' });
  assert.equal(priced.pricing_basis, 'unknown'); assert.equal(priced.unpriced_reason, 'no_tariff_row');
});

test('no served model: the configured model prices as configured_model_estimate', async () => {
  const priced = price(await resolverOf([row('gpt-6.1', 'openai')]), { provider: 'openai', served_model: null, configured_model: 'gpt-6.1' });
  assert.equal(priced.pricing_basis, 'estimate'); assert.equal(priced.billing_basis, 'configured_model_estimate'); assert.equal(priced.unpriced_reason, null);
});

test('no served and no configured model is unpriced no_model_evidence', async () => {
  const priced = price(await resolverOf([row('gpt-6.1', 'openai')]), { provider: 'openai', served_model: null });
  assert.equal(priced.unpriced_reason, 'no_model_evidence'); assert.equal(priced.pricing_basis, 'unknown');
});

test('a row with input/output only prices with derived cache rates', async () => {
  const resolver = await resolverOf([{ model_id: 'gpt-6.1', provider_type: 'openai', source: 'model_registry', cost_per_1m_input: '2', cost_per_1m_output: '8' }]);
  const cached = normalizeTokenUsage({ input_total: 1000, output_total: 100, cache_read_input: 500, cache_write_input: 0 }, { shape: 'canonical' });
  const priced = priceAttempt(resolver, { provider: 'openai', served_model: 'gpt-6.1', usage: cached, occurred_at: OCCURRED });
  assert.equal(priced.unpriced_reason, null);
  assert.ok(priced.derived_rates.includes('cache_read')); assert.ok(priced.derived_rates.includes('cache_write'));
  const part = priced.price_evidence.components.find((c) => c.category === 'cached_input');
  assert.equal(part.tokens, 500); assert.equal(part.rate_per_million, '0.2');
  assert.equal(Number(part.amount_decimal), 0.0001); // 2 * 0.1 = 0.2 per 1M, 500 tokens
});

test('a sentinel inference_geo is ignored; a real unproven tier prices at the standard rate', async () => {
  const resolver = await resolverOf([row('claude-sonnet-5', 'anthropic')]);
  const sentinel = price(resolver, { served_model: 'claude-sonnet-5', billing_dimensions: { service_tier: 'standard', inference_geo: 'not_available', speed: 'standard' } });
  assert.equal(sentinel.pricing_basis, 'estimate'); assert.equal(sentinel.unpriced_reason, null);
  const premium = price(resolver, { served_model: 'claude-sonnet-5', billing_dimensions: { service_tier: 'priority' } });
  assert.equal(premium.pricing_basis, 'estimate'); assert.equal(premium.billing_basis, 'standard_rate_estimate'); assert.equal(premium.unpriced_reason, null);
  assert.ok(premium.price_evidence.diagnostics.some((d) => d.code === 'standard_rate_assumed'));
});

test('dropSentinelBillingDimensions keeps only real string values', () => {
  assert.deepEqual(dropSentinelBillingDimensions({ a: 'not_available', b: 'Global', c: '', d: 7 }), { b: 'Global' });
  assert.deepEqual(dropSentinelBillingDimensions(null), {});
});

test('snapshot identity: a family snapshot never collides with the exact snapshot of the same rates', async () => {
  const family = price(await resolverOf([row('claude-sonnet-5', 'anthropic')]), { served_model: 'claude-sonnet-5-5' });
  const exact = price(await resolverOf([row('claude-sonnet-5', 'anthropic')]), { served_model: 'claude-sonnet-5' });
  assert.notEqual(family.tariff_snapshot_id, exact.tariff_snapshot_id);
});
