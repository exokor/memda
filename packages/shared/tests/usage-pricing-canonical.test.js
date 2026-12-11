'use strict';
// usage-ledger unpriced rate precision: exact digit shift and 12-place canonical rates.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTariffSnapshot, priceCanonicalUsage, scaleDecimal, canonicalRate, canonicalRateNumber } = require('../usage-pricing');
const { normalizeTokenUsage } = require('../usage-contract');

const LISTED = [
  [0.19999999999999998, '0.2'], [0.39999999999999997, '0.4'], [0.09999999999999999, '0.1'],
  [3.3000000000000003, '3.3'], [0.7999999999999999, '0.8'], [0.024999999999999998, '0.025'],
  [11.999999999999998, '12'], [2, '2'], [0.25, '0.25'], [12.5, '12.5'], [1e-7, '0.0000001'],
  [0.000123456789012345, '0.000123456789'],
];

test('scaleDecimal is an exact digit shift', () => {
  assert.equal(scaleDecimal(2e-7, 6), '0.2');
  assert.equal(scaleDecimal('8e-08', 6), '0.08');
  assert.equal(scaleDecimal(1.2e-6, 6), '1.2');
  assert.equal(scaleDecimal(0.00002, 4), '0.2');
  assert.equal(scaleDecimal(5, 0), '5');
  assert.equal(scaleDecimal('2e-07', 6), '0.2');
  assert.equal(scaleDecimal(0.3, -1), '0.03');
  assert.throws(() => scaleDecimal(NaN, 6), TypeError);
  assert.throws(() => scaleDecimal(-1, 6), TypeError);
  assert.throws(() => scaleDecimal('abc', 6), TypeError);
  assert.throws(() => scaleDecimal(1, 13), TypeError);
  assert.throws(() => scaleDecimal(1, 1.5), TypeError);
});

test('canonicalRate listed values and idempotence', () => {
  for (const [v, expected] of LISTED) {
    assert.equal(canonicalRate(v), expected, String(v));
    assert.equal(canonicalRate(canonicalRate(v)), expected, `idempotent ${v}`);
  }
  assert.equal(canonicalRate('2e-07'), '0.0000002');
  assert.equal(canonicalRateNumber(0.19999999999999998), 0.2);
  assert.equal(canonicalRateNumber(null), null);
});

test('canonicalRate rejects bad input, nulls empty input', () => {
  for (const bad of [NaN, Infinity, -1, '$1', '1,5', 'abc', '.5']) assert.throws(() => canonicalRate(bad), TypeError, String(bad));
  for (const empty of [null, undefined, '', true, false]) assert.equal(canonicalRate(empty), null);
});

test('model-facts seed sweep', () => {
  const rows = JSON.parse(fs.readFileSync(path.join(__dirname, '../../agent/data/model-facts.seed.json'), 'utf8'));
  let changed = 0; let tooLong = 0;
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (!k.startsWith('cost_') || typeof v !== 'number') continue;
      const c = canonicalRate(v);
      if ((c.split('.')[1] || '').length > 12) tooLong += 1;
      assert.ok(Math.abs(Number(c) - v) < 1e-9, `${k}=${v}`);
      if (c !== String(v)) changed += 1;
    }
  }
  assert.equal(tooLong, 0);
  assert.equal(changed, 0);
});

const V1_FIXTURE = Object.freeze({
  provider: 'fixture-provider', served_model: 'fixture-model', route: 'fixture-route', currency: 'USD',
  effective_from: '2026-01-01T00:00:00.000Z', captured_at: '2026-01-02T00:00:00.000Z',
  source: 'fixture-source', source_version: 'fixture-version', billing_basis: 'configured_model_estimate',
  applicability: { region: 'us' },
  rates: { ordinary_input: '1', cached_input: '0.1', cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '5' },
});

test('tariff v1 omission and explicit version preserve the established canonical payload hash', () => {
  const omitted = createTariffSnapshot(V1_FIXTURE);
  const explicit = createTariffSnapshot({ ...V1_FIXTURE, schema_version: 1 });
  assert.equal(omitted.tariff_snapshot_id, 'd831b42a9e4c04a76b26ee9570c34a3a59fbd3cf12e1221fe443158f7f9bbfdf');
  assert.deepEqual(explicit, omitted);
  assert.equal(Object.hasOwn(omitted, 'schema_version'), false);
});

test('tariff v2 hashes observed catalog provenance without inventing effective dates', () => {
  const input = {
    ...V1_FIXTURE,
    schema_version: 2,
    captured_at: '2026-10-07T20:50:00.000Z',
    validity: { kind: 'observed_catalog', effective_from: null, effective_to: null },
    applicability: { service_tier: null, region: null, inference_geo: null, speed: null, context_threshold: null },
  };
  const snapshot = createTariffSnapshot(input);
  assert.equal(snapshot.schema_version, 2);
  assert.deepEqual(snapshot.validity, input.validity);
  assert.match(snapshot.tariff_snapshot_id, /^[a-f0-9]{64}$/);
  assert.notEqual(snapshot.tariff_snapshot_id, createTariffSnapshot({ ...input, captured_at: '2026-10-07T20:51:00.000Z' }).tariff_snapshot_id);
  assert.throws(() => createTariffSnapshot({ ...input, validity: { kind: 'observed_catalog', effective_from: '2026-10-01T00:00:00Z', effective_to: null } }));
  assert.throws(() => createTariffSnapshot({ ...input, validity: { kind: 'source_effective', effective_from: null, effective_to: null } }));
  assert.throws(() => createTariffSnapshot({ ...input, rates: { ...input.rates, unexpected: 'closed-v2' } }));
  assert.throws(() => priceCanonicalUsage({ input_total: 10, output_total: 1, cache_read_input: 0, cache_write_input: 0 }, { ...snapshot, rates: { ...snapshot.rates, ordinary_input: '2' } }));
});

test('tariff v2 ignores null applicability metadata but blocks a supplied mismatched constraint', () => {
  const snapshot = createTariffSnapshot({
    ...V1_FIXTURE, schema_version: 2, captured_at: '2026-10-07T20:50:00.000Z',
    validity: { kind: 'observed_catalog', effective_from: null, effective_to: null },
    applicability: { service_tier: null, region: 'us', inference_geo: null, speed: null, context_threshold: null },
  });
  const baseline = { ...normalizeTokenUsage({ input_total: 10, output_total: 1, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' }), pricing_applicability: { region: 'us' } };
  assert.equal(priceCanonicalUsage(baseline, snapshot).complete, true);
  const blocked = priceCanonicalUsage({ ...baseline, pricing_applicability: { region: 'eu' } }, snapshot);
  assert.equal(blocked.complete, false);
  assert.ok(blocked.missing_components.includes('applicability.region'));
  const unknownWriteRate = priceCanonicalUsage({
    ...normalizeTokenUsage({ input_total: 12, output_total: 1, cache_read_input: 0, cache_write_input: 2 }, { shape: 'canonical' }),
    pricing_applicability: { region: 'us' },
  }, snapshot);
  assert.equal(unknownWriteRate.complete, false);
  assert.equal(unknownWriteRate.components.find((part) => part.category === 'cache_write_unspecified').status, 'missing_rate');
});

test('v2 pricing binds reported billing dimensions and source-effective dates without inventing applicability', () => {
  const usage = normalizeTokenUsage({ input_total: 10, output_total: 1, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' });
  const snapshot = createTariffSnapshot({ ...V1_FIXTURE, schema_version: 2,
    validity: { kind: 'source_effective', effective_from: '2026-01-01T00:00:00Z', effective_to: '2026-02-01T00:00:00Z' },
    applicability: { service_tier: 'priority', inference_geo: 'us', speed: 'fast' } });
  const options = { billingDimensions: { service_tier: 'priority', inference_geo: 'us', speed: 'fast' }, occurredAt: '2026-01-15T00:00:00Z' };
  assert.equal(priceCanonicalUsage(usage, snapshot, options).known_estimate_decimal, '0.000015');
  assert.equal(priceCanonicalUsage(usage, snapshot, options).complete, true);
  const outside = priceCanonicalUsage(usage, snapshot, { ...options, occurredAt: '2026-02-01T00:00:00Z' });
  assert.equal(outside.complete, false);
  assert.equal(outside.components.every(part => part.amount_decimal === null), true);
  assert.ok(outside.missing_components.includes('validity.occurred_at'));
  const standardUnknown = createTariffSnapshot({ ...snapshot, applicability: {} });
  const assumedStandard = priceCanonicalUsage(usage, standardUnknown, options);
  assert.equal(assumedStandard.complete, true, 'unknown catalog applicability prices a reported premium tier at the standard rate');
  assert.equal(assumedStandard.billing_basis, 'standard_rate_estimate');
  assert.equal(priceCanonicalUsage(usage, snapshot).complete, false, 'missing source dimensions cannot prove the premium tariff applies');
});
