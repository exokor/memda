'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { createUsageTariffResolver } = require('../usage-tariff-catalog');

const ROWS = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'pricing-rows-noisy.json'), 'utf8'));
const OCCURRED = '2026-09-30T00:00:15.659Z';
const forRow = (row, extra = {}) => ({ provider: row.provider_type, served_model: row.model_id, occurred_at: OCCURRED, ...extra });
const byId = (id) => ROWS.find((row) => row.id === id);
const resolverFor = (row, opts = {}) => createUsageTariffResolver({ findModelRegistryForUsage: () => row, ...opts });

test('every noisy catalog row resolves to a snapshot with a null reason', () => {
  for (const row of ROWS) {
    const { snapshot, reason } = resolverFor(row).detailed(forRow(row));
    assert.ok(snapshot, `${row.id} should price`);
    assert.equal(reason, null);
    assert.deepEqual(resolverFor(row)(forRow(row)).rates, snapshot.rates);
  }
  assert.equal(resolverFor(ROWS[0]).detailed(forRow(ROWS[0])).snapshot.rates.cached_input, '0.2');
  const terra = byId('portkey-marketplace:gpt-5.6-terra');
  assert.equal(resolverFor(terra).detailed(forRow(terra)).snapshot.rates.generated_output, '12');
});

test('each failure reason comes from one targeted input', () => {
  const row = ROWS[1];
  const good = resolverFor(row);
  assert.deepEqual(good.detailed(forRow(row, { served_model: '' })), { snapshot: null, reason: 'invalid_served_model' });
  assert.deepEqual(good.detailed(forRow(row, { provider: '' })), { snapshot: null, reason: 'invalid_provider' });
  assert.deepEqual(good.detailed(forRow(row, { occurred_at: undefined })), { snapshot: null, reason: 'missing_occurred_at' });
  assert.deepEqual(createUsageTariffResolver({ findModelRegistryForUsage: () => null }).detailed({ provider: 'anthropic', served_model: 'claude-not-a-real-model', occurred_at: OCCURRED }), { snapshot: null, reason: 'no_candidate' });
  assert.deepEqual(resolverFor({ ...row, cost_per_1m_input: 'abc' }).detailed(forRow(row)), { snapshot: null, reason: 'missing_base_rates' });
  const noisy = resolverFor({ ...row, cost_per_1m_input: `1.${'1'.repeat(13)}` }).detailed(forRow(row));
  assert.equal(noisy.reason, null);
  assert.equal(noisy.snapshot.rates.ordinary_input, '1.111111111111');
  const badNow = resolverFor(row, { now: () => 'not-a-date' }).detailed(forRow(row));
  assert.equal(badNow.snapshot, null);
  assert.match(badNow.reason, /^snapshot_invalid:/);
  assert.equal(resolverFor(row, { now: () => 'not-a-date' })(forRow(row)), null);
});

test('published rates survive canonicalization', () => {
  const rates = (row) => resolverFor(row).detailed(forRow(row)).snapshot.rates;
  const sonnet = rates(byId('anthropic-default:claude-sonnet-5-5'));
  assert.equal(sonnet.ordinary_input, '2');
  assert.equal(sonnet.cached_input, '0.2');
  assert.equal(sonnet.cache_write_5m, '2.5');
  assert.equal(sonnet.generated_output, '10');
  assert.equal(rates(byId('anthropic-portkey-dev:claude-fable-5-1')).cached_input, '0.25');
  assert.equal(rates(byId('anthropic-portkey-dev:claude-opus-5-5')).cached_input, '0.2');
  assert.equal(rates(byId('anthropic-default:claude-haiku-4-5-20251001')).cached_input, '0.1');
});

test('v2 resolver captures a supplied catalog stamp without presenting occurrence time as rate validity', () => {
  const row = byId('portkey-marketplace:gpt-5.6-terra');
  const observedAt = '2026-10-07T21:00:00.000Z';
  const resolver = resolverFor(row, { now: () => '2026-10-07T22:00:00.000Z' });
  const first = resolver.detailed(forRow(row, { tariff_schema_version: 2, occurred_at: undefined, tariff_captured_at: observedAt }));
  const second = resolver.detailed(forRow(row, { tariff_schema_version: 2, tariff_captured_at: '2026-10-07T21:01:00.000Z' }));
  assert.equal(first.reason, null);
  assert.equal(first.snapshot.schema_version, 2);
  assert.equal(first.snapshot.captured_at, observedAt);
  assert.deepEqual(first.snapshot.validity, { kind: 'observed_catalog', effective_from: null, effective_to: null });
  assert.match(first.snapshot.tariff_snapshot_id, /^[a-f0-9]{64}$/);
  assert.notEqual(first.snapshot.tariff_snapshot_id, second.snapshot.tariff_snapshot_id);
  assert.equal(resolver.detailed(forRow(row, { tariff_schema_version: 2 })).snapshot.captured_at, '2026-10-07T22:00:00.000Z');
});

test('v2 resolver retains source-effective dates only with explicit source provenance', () => {
  const row = {
    ...byId('portkey-marketplace:gpt-5.6-terra'),
    source_provenance: { effective_from: '2026-10-01T00:00:00Z', effective_to: '2026-11-01T00:00:00Z' },
  };
  const result = resolverFor(row).detailed(forRow(row, { tariff_schema_version: 2, tariff_captured_at: '2026-10-07T21:00:00.000Z' }));
  assert.equal(result.reason, null);
  assert.deepEqual(result.snapshot.validity, { kind: 'source_effective', effective_from: '2026-10-01T00:00:00.000Z', effective_to: '2026-11-01T00:00:00.000Z' });
});

test('legacy resolver identity ignores candidate metadata that only v2 may preserve', () => {
  const candidate = {
    ...byId('portkey-marketplace:gpt-5.6-terra'),
    source: 'candidate-source', source_version: 'candidate-version', currency: 'EUR', billing_basis: 'candidate-basis', captured_at: '2026-10-07T21:00:00.000Z',
  };
  const plain = { ...candidate };
  for (const key of ['source', 'source_version', 'currency', 'billing_basis', 'captured_at']) delete plain[key];
  const row = forRow(candidate);
  const withMetadata = resolverFor(candidate, { now: () => '2026-10-07T22:00:00.000Z' }).detailed(row).snapshot;
  const withoutMetadata = resolverFor(plain, { now: () => '2026-10-07T22:00:00.000Z' }).detailed(row).snapshot;
  assert.deepEqual(withMetadata, withoutMetadata);
});

test('v2 malformed or absent provenance remains observed catalog validity', () => {
  const base = byId('portkey-marketplace:gpt-5.6-terra');
  for (const source_provenance of [undefined, {}, { effective_from: null }, { effective_from: '' }, { effective_from: 'not-a-date' }, { effective_from: '2026-10-01T00:00:00' }]) {
    const candidate = source_provenance === undefined ? base : { ...base, source_provenance };
    const result = resolverFor(candidate).detailed(forRow(candidate, { tariff_schema_version: 2, tariff_captured_at: '2026-10-07T21:00:00.000Z' }));
    assert.equal(result.reason, null);
    assert.deepEqual(result.snapshot.validity, { kind: 'observed_catalog', effective_from: null, effective_to: null });
  }
});
