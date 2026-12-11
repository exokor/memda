'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const usage = require('../lib/usage');
const { responseFromAnthropic, responseFromOpenAI } = require('../llm/tool-adapter');
const { normalizeClaudeCliUsage, codexCliFooterUsage } = require('../llm/cli-usage');
const { normalizeUsageMetadata } = require('@memda/shared/usage-evidence-metadata');
const { priceUsage } = require('@memda/shared/model-pricing');
const pricingFixture = require('@memda/shared/model-pricing-fixture.json');
const Database = require('better-sqlite3');
const { ensureUsageSchema } = require('@memda/shared/usage-store');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
const { createUsageReportingStore } = require('@memda/shared/usage-reporting-store');
const { createTariffSnapshot, priceCanonicalUsage } = require('@memda/shared/usage-pricing');
const { ensureUsageJournalSchema, createUsageJournal, _usageJournalSchemaApplyCountForTests } = require('@memda/shared/usage-journal');
const { createUsageAccounting } = require('../brain/usage-accounting');

function reportingFixture() {
  const db = new Database(':memory:'); ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const store = createUsageReportingStore(db, { owner: 'memda' });
  const usage = require('@memda/shared/usage-contract').normalizeTokenUsage({ input_total: 10, cache_read_input: 0, cache_write_input: 0, output_total: 2 }, { shape: 'canonical' });
  db.prepare(`INSERT INTO usage_observations(owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,canonical_call_id,provider,served_model,session_id,occurred_at,observed_at,usage_json,billing_dimensions_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('memda', 'obs-1', 'record-1', 'openai', 'attempt', 1, 'attempt-1', 'call-1', 'openai', 'gpt-test', 'session-1', '2026-10-07T00:00:00.000Z', '2026-10-07T00:00:00.000Z', JSON.stringify(usage), JSON.stringify({ route_id: 'default' }));
  const snapshot = createTariffSnapshot({ schema_version: 2, provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD', captured_at: '2026-10-07T00:00:00Z', validity: { kind: 'observed_catalog', effective_from: null, effective_to: null }, source: 'catalog', source_version: 'v1', rates: { ordinary_input: '1', cached_input: '1', cache_write_5m: null, cache_write_1h: null, cache_write_unspecified: null, generated_output: '2' }, applicability: {} });
  return { db, store, usage, snapshot };
}

test('native priced delivery resolves and freezes owner-local v2 tariff evidence when the producer supplies none', () => {
  const db = new Database(':memory:');
  try {
    ensureUsageSchema(db); ensureUsageReportingSchema(db);
    const accounting = createUsageAccounting({
      getDb: () => db,
      findModelRegistryForUsage: ({ providerType, modelId, route }) => {
        assert.equal(providerType, 'openai');
        assert.equal(modelId, 'native-model');
        assert.equal(route, 'native-route');
        return { input: '1', output: '2', captured_at: '2026-10-07T12:00:00.000Z', currency: 'USD', source: 'owner-registry', source_version: 'native-v1', billing_basis: 'api_equivalent_estimate' };
      },
    });
    const input = { observations: [{
      source: 'memda.provider', source_record_id: 'native-final', source_revision: 2, revision: 2, event_kind: 'source_usage', evidence_schema_version: 1,
      observation_type: 'attempt', attempt_id: 'native-attempt', session_id: 'native-session', provider: 'openai', served_model: 'native-model',
      occurred_at: '2026-10-07T12:00:00.000Z', observed_at: '2026-10-07T12:00:01.000Z', status: 'completed', usage_final: true,
      scope: 'client_operation', tariff_schema_version: 2, tariff_captured_at: '2026-10-07T12:00:00.000Z',
      accounting_metadata: { route_id: 'native-route' }, usage: { input_total: 10, cache_read_input: 0, cache_write_input: 0, output_total: 2 }, usage_shape: 'canonical',
    }], priceEvidence: [] };
    const receipt = accounting.recordPricedUsageObservations(input);
    assert.equal(receipt.dispositions[0].evidenceStatus, 'attached');
    const evidence = db.prepare('SELECT p.known_estimate_decimal,t.payload_json FROM usage_price_evidence p JOIN usage_tariff_snapshots t ON t.owner=p.owner AND t.id=p.tariff_snapshot_id').get();
    assert.equal(evidence.known_estimate_decimal, '0.000014');
    const snapshot = JSON.parse(evidence.payload_json);
    assert.equal(snapshot.schema_version, 2);
    assert.equal(snapshot.captured_at, '2026-10-07T12:00:00.000Z');
    assert.equal(snapshot.billing_basis, 'api_equivalent_estimate');
    assert.equal(accounting.recordPricedUsageObservations(input).dispositions[0].evidenceStatus, 'attached');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_price_evidence').get().n, 1);
  } finally { db.close(); }
});

test('reporting tariff snapshots canonicalize v1/v2 and project immutable evidence', () => {
  const { db, store, usage, snapshot } = reportingFixture();
  assert.throws(() => store.saveTariffSnapshot({ ...snapshot, tariff_snapshot_id: 'wrong' }), /does not match/);
  store.saveTariffSnapshot(snapshot);
  const row = db.prepare('SELECT schema_version,provider,served_model,route,currency,validity_kind FROM usage_tariff_snapshots').get();
  assert.deepStrictEqual(row, { schema_version: 2, provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD', validity_kind: 'observed_catalog' });
  const estimate = priceCanonicalUsage(usage, snapshot);
  assert.throws(() => store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate }, { transactionNeutral: true }), /active transaction/);
  const saved = store.savePriceEvidence({ observationId: 'obs-1', attemptId: 'attempt-1', snapshot, estimate });
  assert.strictEqual(saved.changed, true);
  assert.strictEqual(store.getOriginalTariffForCall('call-1').tariff_snapshot.tariff_snapshot_id, snapshot.tariff_snapshot_id);
  assert.strictEqual(store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate }).changed, false);
  db.close();
});

test('reporting evidence rejects invalid owners/models without leaking a tariff and advances revision once', () => {
  const { db, store, usage, snapshot } = reportingFixture();
  const estimate = priceCanonicalUsage(usage, snapshot);
  const counts = () => ({ tariffs: db.prepare('SELECT COUNT(*) AS n FROM usage_tariff_snapshots').get().n, evidence: db.prepare('SELECT COUNT(*) AS n FROM usage_price_evidence').get().n, revision: db.prepare("SELECT COALESCE(MAX(revision),0) AS n FROM usage_owner_revisions WHERE owner='memda'").get().n });
  const wrongHash = { ...snapshot, tariff_snapshot_id: 'tampered' };
  assert.throws(() => store.savePriceEvidence({ observationId: 'obs-1', snapshot: wrongHash, estimate }), /does not match/);
  assert.deepStrictEqual(counts(), { tariffs: 0, evidence: 0, revision: 0 });
  db.prepare("UPDATE usage_observations SET observation_type='progress' WHERE observation_id='obs-1'").run();
  assert.throws(() => store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate }), /attempt/);
  assert.deepStrictEqual(counts(), { tariffs: 0, evidence: 0, revision: 0 });
  db.prepare("UPDATE usage_observations SET observation_type='attempt', served_model='wrong-model' WHERE observation_id='obs-1'").run();
  assert.throws(() => store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate }), /model/);
  assert.deepStrictEqual(counts(), { tariffs: 0, evidence: 0, revision: 0 });
  db.prepare("UPDATE usage_observations SET served_model='gpt-test' WHERE observation_id='obs-1'").run();
  assert.strictEqual(store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate }).changed, true);
  assert.strictEqual(counts().revision, 1);
  assert.strictEqual(store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate }).changed, false);
  assert.strictEqual(counts().revision, 1);
  db.close();
});

test('reporting capabilities distinguish legacy reporting schema from full v2 projections', () => {
  const db = new Database(':memory:');
  const { createUsageOwnerReporting } = require('@memda/shared/usage-owner-reporting');
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const full = createUsageOwnerReporting(() => db, { owner: 'memda' }).getUsageAccountingCapabilities();
  assert.strictEqual(full.reporting_schema_version, 2);
  assert.strictEqual(full.usage_schema_version, 3);
  db.close();
});

test('standard estimate permits unknown route evidence, while billed pricing requires route proof', () => {
  const { db, store, usage, snapshot } = reportingFixture();
  try {
    db.prepare("UPDATE usage_observations SET billing_dimensions_json=NULL WHERE observation_id='obs-1'").run();
    const standard = createTariffSnapshot({ ...snapshot, billing_basis: 'api_equivalent_estimate' });
    const result = store.savePriceEvidence({ observationId: 'obs-1', snapshot: standard, estimate: priceCanonicalUsage(usage, standard) });
    assert.strictEqual(result.known_estimate_decimal, '0.000014');
    assert.strictEqual(db.prepare("SELECT billing_dimensions_json FROM usage_observations WHERE observation_id='obs-1'").get().billing_dimensions_json, null);
    const billed = createTariffSnapshot({ ...snapshot, billing_basis: 'provider_billed' });
    assert.throws(() => store.savePriceEvidence({ observationId: 'obs-1', view: 'explicit_reprice', snapshot: billed, estimate: priceCanonicalUsage(usage, billed, { view: 'explicit_reprice' }) }), /route proof/);
  } finally { db.close(); }
});

test('replay with a new catalog neither changes original price nor persists an unused candidate', () => {
  const { db, store, usage, snapshot } = reportingFixture();
  try {
    store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate: priceCanonicalUsage(usage, snapshot) });
    const before = db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='memda'").get().revision;
    const next = createTariffSnapshot({ ...snapshot, captured_at: '2026-10-08T00:00:00Z', rates: { ...snapshot.rates, ordinary_input: '100' } });
    const replay = store.savePriceEvidence({ observationId: 'obs-1', snapshot: next, estimate: priceCanonicalUsage(usage, next) });
    assert.strictEqual(replay.changed, false);
    assert.strictEqual(replay.known_estimate_decimal, '0.000014');
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM usage_tariff_snapshots').get().n, 1);
    assert.strictEqual(db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='memda'").get().revision, before);
  } finally { db.close(); }
});

test('a corrected response model keeps usage and makes the incompatible original price unavailable', () => {
  const { db, store, usage, snapshot } = reportingFixture();
  try {
    store.savePriceEvidence({ observationId: 'obs-1', snapshot, estimate: priceCanonicalUsage(usage, snapshot) });
    db.prepare("INSERT INTO usage_observations (owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,canonical_call_id,provider,served_model,session_id,occurred_at,observed_at,usage_json,billing_dimensions_json) SELECT owner,'obs-2',source_record_id,source,observation_type,2,attempt_id,canonical_call_id,provider,'gpt-other',session_id,occurred_at,observed_at,usage_json,billing_dimensions_json FROM usage_observations WHERE observation_id='obs-1'").run();
    const other = createTariffSnapshot({ ...snapshot, served_model: 'gpt-other' });
    const unavailable = store.savePriceEvidence({ observationId: 'obs-2', snapshot: other, estimate: priceCanonicalUsage(usage, other) });
    assert.strictEqual(unavailable.reason, 'original_tariff_inapplicable');
    assert.strictEqual(unavailable.changed, false);
    assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM usage_price_evidence WHERE observation_id='obs-2'").get().n, 0);
    assert.strictEqual(db.prepare("SELECT served_model FROM usage_observations WHERE observation_id='obs-2'").get().served_model, 'gpt-other');
  } finally { db.close(); }
});

test('SDK model aggregates preserve cache TTL partitions and reject total overflow', () => {
  const parsed = normalizeClaudeCliUsage({ modelUsage: { 'fixture-model': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 2,
    cacheCreationInputTokens: 7, cacheWrite5mInputTokens: 3, cacheWrite1hInputTokens: 4 } } });
  assert.strictEqual(parsed.aggregateUsage[0].usage.input_total, 19);
  assert.strictEqual(parsed.aggregateUsage[0].usage.cache_write_5m_input, 3);
  assert.strictEqual(parsed.aggregateUsage[0].usage.cache_write_1h_input, 4);
  const overflow = normalizeClaudeCliUsage({ modelUsage: { 'fixture-model': { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0, cacheReadInputTokens: 1, cacheCreationInputTokens: 0 } } });
  assert.strictEqual(overflow.aggregateUsage[0].usage.input_total, null);
  assert.strictEqual(overflow.aggregateUsage[0].diagnostic.code, 'numeric_capacity_exceeded');
});

test('normalizeUsage maps Anthropic raw (cache_*) to parity shape', () => {
  const n = usage.normalizeUsage(
    {
      input_tokens: 16226,
      cache_creation_input_tokens: 39007,
      cache_read_input_tokens: 1000,
      output_tokens: 1036,
      service_tier: 'standard',
    },
    { model: 'claude-opus-4-8', provider: 'anthropic' },
  );
  assert.strictEqual(n.input_tokens, 16226);
  assert.strictEqual(n.output_tokens, 1036);
  assert.strictEqual(n.cache_creation_input_tokens, 39007);
  assert.strictEqual(n.cache_read_input_tokens, 1000);
  assert.strictEqual(n.total_tokens, 16226 + 1036 + 1000 + 39007);
  assert.strictEqual(n.service_tier, 'standard');
  assert.strictEqual(n.model, 'claude-opus-4-8');
  assert.strictEqual(n.modelProvider, 'anthropic');
});

test('normalizeUsage maps OpenAI raw (prompt/completion) backing out cache', () => {
  const n = usage.normalizeUsage({ prompt_tokens: 5000, completion_tokens: 800 });
  assert.strictEqual(n.input_tokens, 5000);
  assert.strictEqual(n.output_tokens, 800);
});

test('OpenAI cached tokens are a subset of input and are never double counted', () => {
  const raw = {
    input_tokens: 5000,
    input_tokens_details: { cached_tokens: 4000 },
    output_tokens: 800,
  };
  const n = usage.normalizeUsage(raw, { provider: 'openai' });
  assert.strictEqual(n.input_tokens, 5000);
  assert.strictEqual(n.cache_read_input_tokens, 4000);
  assert.strictEqual(n.total_tokens, 5800);
  assert.strictEqual(usage.contextOccupancy(raw, { provider: 'openai' }), 5000);
});

test('normalizeUsage accepts Memda normalized shape (input folds in cache)', () => {
  // anthropic.js exposes input = input_tokens + cache_read + cache_creation
  const n = usage.normalizeUsage({ input: 56233, output: 1036, cacheRead: 1000, cacheWrite: 39007 });
  // un-cached input reconstructed
  assert.strictEqual(n.input_tokens, 56233 - 1000 - 39007);
  assert.strictEqual(n.cache_read_input_tokens, 1000);
  assert.strictEqual(n.cache_creation_input_tokens, 39007);
  assert.strictEqual(n.output_tokens, 1036);
});

test('normalizeUsage preserves canonical inclusive totals, cache details, and output subsets', () => {
  const n = usage.normalizeUsage({
    input_tokens: 1000,
    output_tokens: 100,
    input_tokens_details: { cached_tokens: 900 },
    output_tokens_details: { reasoning_tokens: 60, accepted_prediction_tokens: 20 },
  }, { provider: 'openai' });
  assert.strictEqual(n.input_tokens, 1000);
  assert.strictEqual(n.output_tokens, 100);
  assert.strictEqual(n.total_tokens, 1100);
  assert.strictEqual(n.reasoning_output_tokens, 60);
  assert.strictEqual(n.input_includes_cache, true);
  assert.strictEqual(n.output_includes_reasoning, true);
  assert.strictEqual(n.canonical_usage.input_total, 1000);
  assert.strictEqual(n.canonical_usage.cache_read_input, 900);
});

test('normalizeUsage keeps missing counters unknown and Anthropic input exclusive', () => {
  const unknown = usage.normalizeUsage({ input: 100, output: 20 }, { provider: 'memda' });
  assert.strictEqual(unknown.cache_read_input_tokens, null);
  assert.strictEqual(unknown.usageProvided, true);
  const anthropic = usage.normalizeUsage({
    input_tokens: 100,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 25,
    output_tokens: 20,
  }, { provider: 'anthropic' });
  assert.strictEqual(anthropic.input_tokens, 100);
  assert.strictEqual(anthropic.total_tokens, 195);
  assert.strictEqual(anthropic.canonical_usage.input_total, 175);
  assert.strictEqual(usage.normalizeUsage({ content: 'not usage' }).usageProvided, false);
  assert.strictEqual(usage.normalizeUsage({ input: -1, output: 2 }, { provider: 'memda' }).usageProvided, false);
});

test('response adapters preserve native usage details without double-counting output subsets', () => {
  const openai = responseFromOpenAI({
    choices: [{ message: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 900 },
      completion_tokens_details: { reasoning_tokens: 60, accepted_prediction_tokens: 20 },
    },
  });
  assert.deepStrictEqual(openai.usage, {
    input: 1000,
    output: 100,
    cacheRead: 900,
    reasoningOutput: 60,
    acceptedPredictionOutput: 20,
    inputIncludesCache: true,
    outputIncludesReasoning: true,
  });
  const anthropic = responseFromAnthropic({
    content: [], stop_reason: 'end_turn', usage: {
      input_tokens: 10, output_tokens: 4,
      cache_read_input_tokens: 3, cache_creation_input_tokens: 2,
      cache_creation: { ephemeral_5m_input_tokens: 2 },
    },
  });
  assert.deepStrictEqual(anthropic.usage, {
    input: 15, output: 4, cacheRead: 3, cacheWrite: 2,
    cacheWrite5m: 2, inputIncludesCache: true, outputIncludesReasoning: true,
  });
});

test('CLI usage helpers distinguish a Claude main-loop usage from tree aggregates and Codex footer diagnostics', () => {
  const multiple = normalizeClaudeCliUsage({
    usage: { input_tokens: 10, output_tokens: 4 },
    modelUsage: { 'claude-a': { inputTokens: 10 }, 'claude-b': { inputTokens: 2 } },
  }, 'requested-model');
  assert.strictEqual(multiple.model, null);
  assert.strictEqual(multiple.requested_model, 'requested-model');
  assert.strictEqual(multiple.usage.usageScope, 'main_loop');
  assert.strictEqual(multiple.usage.modelUsageScope, 'tree_aggregate');
  assert.strictEqual(multiple.usage.input, 10);
  assert.strictEqual(multiple.usage.output, 4);
  const oneModelMap = normalizeClaudeCliUsage({ modelUsage: { 'claude-only-in-counter': { inputTokens: 1, outputTokens: 1 } } });
  assert.strictEqual(oneModelMap.model, null);
  assert.strictEqual(oneModelMap.served_model_source, 'unknown');
  assert.deepStrictEqual(codexCliFooterUsage('tokens used\n1,234'), {
    usage: undefined,
    aggregateUsage: { reportedTotal: 1234, source: 'codex_cli_footer', fidelity: 'aggregate_only' },
  });
});

test('Claude SDK usage keeps per-model tree aggregates and client estimates separate from the main loop', () => {
  const normalized = normalizeClaudeCliUsage({
    model: 'claude-root',
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 10 },
    modelUsage: {
      'claude-root': { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 10, costUSD: 0.001 },
      'claude-child': { input_tokens: 30, output_tokens: 8, cache_creation_input_tokens: 4, reasoning_output_tokens: 3, cost_usd: 0.002 },
    },
    total_cost_usd: 0.003,
    runtime_version: '1.2.3',
  }, 'requested');
  assert.equal(normalized.usage.input, 100);
  assert.equal(normalized.aggregateUsage.length, 2);
  assert.deepStrictEqual(normalized.usage, { input: 100, output: 20, cacheRead: 10, inputIncludesCache: false, outputIncludesReasoning: true, usageScope: 'main_loop', modelUsageScope: 'tree_aggregate' });
  assert.deepStrictEqual(normalized.aggregateUsage[0].usage, { input_total: null, output_total: 20, cache_read_input: 10, cache_write_input: null, cache_write_5m_input: null, cache_write_1h_input: null, reasoning_output: null });
  assert.deepStrictEqual(normalized.aggregateUsage[1].usage, { input_total: null, output_total: 8, cache_read_input: null, cache_write_input: 4, cache_write_5m_input: null, cache_write_1h_input: null, reasoning_output: 3 });
  assert.deepStrictEqual(normalized.clientEstimate, { total_cost_usd: 0.003, source: 'claude_sdk_result' });
  assert.equal(normalized.aggregateUsage[0].metadata.capabilities.verified, false);
  assert.equal(normalized.aggregateUsage[0].metadata.capabilities.universal_completeness, false);
  assert.equal(normalized.aggregateUsage[0].metadata.runtime_version, '1.2.3');
});

test('SDK metadata rejects invalid coverage and timing rather than making it comparable', () => {
  const invalidCoverage = normalizeUsageMetadata({ covered_attempt_ids: ['ok', {}, 'ok'], comparable: true });
  assert.equal(invalidCoverage.comparable, false);
  assert.match(invalidCoverage.diagnostic.code, /covered/);
  const invalidTiming = normalizeUsageMetadata({ timing: { clock_id: 'clock', start_ms: 4, first_usable_ms: 2, end_ms: 3 } });
  assert.equal(invalidTiming.timing, undefined);
  assert.match(invalidTiming.diagnostic.code, /timing/);
  const unknown = normalizeUsageMetadata({ timing: { start_ms: null, end_ms: false, first_usable_ms: '' } });
  assert.equal(unknown.timing, undefined);
});

test('costFor prices inclusive output once and exposes partial unknown-price details', () => {
  const priced = usage.costDetailsFor({ input_tokens: 100, output_tokens: 100,
    output_tokens_details: { reasoning_tokens: 60 } }, 'claude-opus-4-8', 'anthropic');
  assert.strictEqual(priced.cost_usd, 0.003);
  const unknown = usage.costDetailsFor({ input: 100, output: 20 }, 'gpt-unpriced-regression-model', 'openai');
  assert.strictEqual(unknown.cost_usd, null);
  assert.strictEqual(unknown.known_subtotal_usd, 0);
});

test('costDetailsFor resolves injected compound route rows before newer model facts and snapshots basis', () => {
  const brain = {
    findModelRegistryForUsage: ({ providerType, modelId }) => {
      assert.strictEqual(providerType, 'custom-route');
      assert.strictEqual(modelId, 'custom-model');
      return {
        id: 'provider-42:custom-model',
        cost_per_1m_input: 7,
        cost_per_1m_output: 17,
        cost_per_1m_cache_read: 1,
        cost_per_1m_cache_write: 9,
        cost_per_1m_cache_write_1h: 18,
      };
    },
    getModelFacts: () => ({
      cost_per_1m_input: 99,
      cost_per_1m_output: 199,
      cost_per_1m_cache_read: 9,
      cost_per_1m_cache_write: 99,
    }),
  };
  const priced = usage.costDetailsFor({
    input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 2,
    cache_creation_input_tokens: 3,
    cache_creation: { ephemeral_1h_input_tokens: 3 },
  }, 'custom-model', 'custom-route', { brain });
  assert.strictEqual(priced.cost_usd, (10 * 7 + 2 * 1 + 3 * 18 + 20 * 17) / 1e6);
  assert.strictEqual(priced.recordedRateBasis, 'route-override');
  assert.strictEqual(priced.rates.cacheWrite1h, 18);
});

test('contextOccupancy = full prompt size of the last turn', () => {
  // Memda normalized: input already includes cache → use as-is
  assert.strictEqual(usage.contextOccupancy({ input: 48200, output: 500 }), 48200);
  // Anthropic raw: sum input + cache_read + cache_creation
  assert.strictEqual(
    usage.contextOccupancy({ input_tokens: 16226, cache_read_input_tokens: 1000, cache_creation_input_tokens: 39007, output_tokens: 1036 }),
    16226 + 1000 + 39007,
  );
});

// A minimal fake brain (the same `brain` DI param resolveModelFacts itself
// accepts) — no real DB, no heavy require, hermetic unit test. Real-DB
// coverage of the resolver's own precedence lives in tests/model-facts.test.js
// These assert that USAGE.JS's readers actually route through it.
function fakeBrainWithFact(canonicalId, contextWindow) {
  return {
    getModelFacts: (id) => (id === canonicalId ? { context_window: contextWindow, source: 'seed' } : null),
    getModelRegistryEntry: () => null,
  };
}

test('contextWindowFor resolves via model_facts (the one resolver, never a bundled-catalog guess)', () => {
  const fakeBrain = fakeBrainWithFact('claude-opus-4-8', 1000000);
  assert.strictEqual(usage.contextWindowFor('claude-opus-4-8', 'anthropic', fakeBrain), 1000000);
  assert.strictEqual(usage.contextWindowFor('totally-made-up-model', 'whoknows', fakeBrain), null);
  assert.strictEqual(usage.contextWindowFor('', '', fakeBrain), null);
});

test('resolveContextCapacity: route override wins over a model_facts row, with provenance', () => {
  const fakeBrain = fakeBrainWithFact('claude-opus-4-8', 1000000);
  assert.deepStrictEqual(
    usage.resolveContextCapacity({
      model: 'claude-opus-4-8',
      provider: 'anthropic',
      registryRow: { max_context_tokens: 2000000 },
      brain: fakeBrain,
    }),
    { tokens: 2000000, verified: true, source: 'route-override' },
  );
  // No override on this row → falls through to the model_facts row.
  assert.deepStrictEqual(
    usage.resolveContextCapacity({ model: 'claude-opus-4-8', provider: 'anthropic', brain: fakeBrain }),
    { tokens: 1000000, verified: true, source: 'model-facts' },
  );
});

test('costFor applies cache discounts (read 0.1x, write 1.25x) on the fallback table', () => {
  // No model registry initialized in this process → costFor falls back to the table.
  // claude-opus-4.5+ fallback = $5/1M input, $25/1M output.
  // effectiveInput = (input - read - write) + read*0.1 + write*1.25
  const u = { input: 100000, output: 1000, cacheRead: 50000, cacheWrite: 20000 };
  const effIn = Math.round((100000 - 50000 - 20000) + 50000 * 0.1 + 20000 * 1.25);
  const expected = (effIn * 5 + 1000 * 25) / 1_000_000;
  const got = usage.costFor(u, 'claude-opus-4-6', 'anthropic');
  assert.ok(Math.abs(got - expected) < 1e-9, `cost ${got} != ${expected}`);
});

test('shared pricing fixture stays cache-aware', () => {
  const priced = priceUsage(pricingFixture.usage, pricingFixture.rates);
  assert.ok(Math.abs(priced.costUsd - pricingFixture.expectedCostUsd) < 1e-12);
  assert.match(priced.costFormula, /cache_read\*0\.5\/1M/);
  assert.match(priced.costFormula, /cache_write\*6\.25\/1M/);
});

test('shared pricing fixture prices disjoint Codex reasoning without double count', () => {
  const fixture = pricingFixture.codexSubsetUsage;
  const priced = priceUsage(fixture.normalized, fixture.rates);
  assert.ok(Math.abs(priced.costUsd - fixture.expectedCostUsd) < 1e-12);
  assert.strictEqual(
    fixture.normalized.outputTokens + fixture.normalized.reasoningOutputTokens,
    fixture.raw.outputTokens,
  );
});

test('costFor returns null for unpriced non-Anthropic models', () => {
  assert.strictEqual(
    usage.costFor({ input: 1000, output: 500 }, 'gpt-unpriced-regression-model', 'openai'),
    null,
  );
});

test('costFor keeps canonical Anthropic fallback prices current', () => {
  assert.strictEqual(
    usage.costFor({ input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }, 'claude-opus-4-8', 'anthropic'),
    0.0175,
  );
});

test('costFor: cached input is cheaper than the same tokens as fresh input', () => {
  // Missing cache counts are unknown and therefore unpriceable; explicit zero
  // is the provider's measured no-cache case.
  const fresh = usage.costFor({ input: 100000, output: 0, cacheRead: 0, cacheWrite: 0 }, 'claude-opus-4-6', 'anthropic');
  const cached = usage.costFor({ input: 100000, output: 0, cacheRead: 100000, cacheWrite: 0 }, 'claude-opus-4-6', 'anthropic');
  assert.ok(cached < fresh, 'cache-read tokens should cost less than fresh input');
});

test('usageSnapshot computes a percentage only from verified route capacity', () => {
  const snap = usage.usageSnapshot({
    rawUsage: { input: 48000, output: 500, cacheRead: 1000 },
    cumulativeInput: 300000,
    cumulativeOutput: 12000,
    costUsd: 1.84,
    model: 'claude-opus-4-8',
    provider: 'anthropic',
    contextWindow: 1000000,
    contextWindowSource: 'runtime-model-metadata',
  });
  assert.strictEqual(snap.contextTokens, 48000);
  assert.strictEqual(snap.contextMax, 1000000);
  assert.strictEqual(snap.contextPct, 5);
  assert.strictEqual(snap.windowSource, 'runtime-model-metadata');
  assert.strictEqual(snap.capacityVerified, true);
  assert.strictEqual(snap.suppressPct, false);
  assert.strictEqual(snap.snapshotVersion, 1);
  assert.strictEqual(snap.modelRouteId, 'anthropic:claude-opus-4-8');
  assert.deepStrictEqual(snap.capacity, {
    advertisedTokens: 1000000,
    effectiveTokens: 1000000,
    source: 'runtime-model-metadata',
    verified: true,
  });
  assert.deepStrictEqual(snap.occupancy, {
    residentTokens: 48000,
    usedPct: 5,
    source: 'provider-native',
    exact: true,
  });
  assert.ok(Number.isFinite(Date.parse(snap.observedAt)));
  assert.strictEqual(snap.cumulativeTokens, 312000);
  assert.strictEqual(snap.costUsd, 1.84);
  assert.strictEqual(snap.cacheRead, 1000);
});

// The old version of this test used
// 'claude-opus-4-8' and passed only because this hermetic process never
// initializes a brain DB, so contextWindowFor's lazy `require('../brain')`
// lookup fails defensively and reads as unknown regardless of the id --
// it was never actually proving "unknown model -> suppressed", since
// 'claude-opus-4-8' IS known (it's in the checked-in model-facts seed) and
// would resolve verified against a real brain. A first attempt at this fix
// used a real cloneDb()'d temp brain DB, but that gives tests/usage.test.js
// a literal `require('../brain')`, which tools/tier-placement-lint.js
// correctly flags as a unit-tier file that now needs the heavier
// tests-integration/ tier -- tests-integration/ is already at its file-
// count ceiling, and moving 200+ pre-existing tests in this file for two
// new ones is not "add tests to an existing file" in spirit. `usageSnapshot`
// (like `contextWindowFor`/`resolveModelFacts` it calls) already supports
// an optional injected `brain` DI param (added by this same fix, see
// lib/usage.js), so both cases are proven against an EXPLICIT resolver
// decision -- deterministic regardless of ambient brain/DB state -- rather
// than a real DB or the absent one the old test accidentally relied on.
test('usageSnapshot suppresses percentage for a genuinely unknown model, even with an injected brain that has no fact for it', () => {
  const fakeBrain = fakeBrainWithFact('claude-zz-known-model', 1000000);
  const snap = usage.usageSnapshot({
    rawUsage: { input: 48000, output: 500 },
    cumulativeInput: 48000,
    cumulativeOutput: 500,
    model: 'claude-zz-unknown-model',
    provider: 'anthropic',
    brain: fakeBrain,
  });
  assert.strictEqual(snap.contextTokens, 48000);
  assert.strictEqual(snap.contextMax, null);
  assert.strictEqual(snap.contextPct, null);
  assert.strictEqual(snap.capacityVerified, false);
  assert.strictEqual(snap.suppressPct, true);
  assert.strictEqual(snap.windowSource, 'unknown');
});

test('usageSnapshot reports a verified percentage for a model known via an injected model_facts row', () => {
  const fakeBrain = fakeBrainWithFact('claude-zz-known-model', 1000000);
  const snap = usage.usageSnapshot({
    rawUsage: { input: 48000, output: 500 },
    cumulativeInput: 48000,
    cumulativeOutput: 500,
    model: 'claude-zz-known-model',
    provider: 'anthropic',
    brain: fakeBrain,
  });
  assert.strictEqual(snap.contextTokens, 48000);
  assert.strictEqual(snap.contextMax, 1000000);
  assert.strictEqual(snap.contextPct, 5);
  assert.strictEqual(snap.capacityVerified, true);
  assert.strictEqual(snap.suppressPct, false);
  assert.strictEqual(snap.windowSource, 'model-facts');
});

test('usageSnapshot preserves unknown cost as null', () => {
  const snap = usage.usageSnapshot({
    rawUsage: { input: 10, output: 2 },
    cumulativeInput: 10,
    cumulativeOutput: 2,
    costUsd: null,
    model: 'gpt-unpriced-regression-model',
    provider: 'openai',
  });
  assert.strictEqual(snap.costUsd, null);
});

test('usageSnapshot: unknown model → no context max/pct (UI hides gauge)', () => {
  const snap = usage.usageSnapshot({
    rawUsage: { input: 5000, output: 100 },
    cumulativeInput: 5000,
    cumulativeOutput: 100,
    model: 'mystery-model',
    provider: 'mystery',
  });
  assert.strictEqual(snap.contextMax, null);
  assert.strictEqual(snap.contextPct, null);
  assert.strictEqual(snap.contextTokens, 5000);
});

test('usageSnapshot preserves overflow instead of clamping it to 100 percent', () => {
  const snap = usage.usageSnapshot({
    rawUsage: { input: 204000, output: 1 },
    model: 'exact-route',
    provider: 'custom',
    contextWindow: 200000,
  });
  assert.strictEqual(snap.contextPct, 102);
  assert.strictEqual(snap.overflowTokens, 4000);
});

test('usage persistence tracker treats duplicate journal receipts as accepted without retaining rows', () => {
  const { createUsagePersistenceTracker } = require('../llm/usage-persistence');
  const tracker = createUsagePersistenceTracker();
  tracker.observeReceipt(1, { accepted: 0, duplicates: 1, rejected: 0 });
  assert.deepEqual(tracker.snapshot(), { accepted: 1, rejected: 0, committed: 0 });
});

test('usage persistence tracker records saturation as unavailable evidence', () => {
  const { createUsagePersistenceTracker } = require('../llm/usage-persistence');
  const tracker = createUsagePersistenceTracker();
  tracker.observeReceipt(2, { accepted: 0, duplicates: 0, rejected: 2 });
  assert.deepEqual(tracker.snapshot(), { accepted: 0, rejected: 2, committed: 0 });
});

test('usage persistence tracker fails closed for missing, partial, and mixed receipts', () => {
  const { createUsagePersistenceTracker } = require('../llm/usage-persistence');
  const tracker = createUsagePersistenceTracker();
  tracker.observeReceipt(2, { accepted: 1, duplicates: 0, rejected: 0, committed: true });
  tracker.observeReceipt(1, null);
  assert.deepEqual(tracker.snapshot(), { accepted: 1, rejected: 2, committed: 0 });
});

test('usage contexts keep concurrent persistence trackers isolated while nested context inherits its tracker', async () => {
  const { withUsageContext, getUsageContext, USAGE_PERSISTENCE_TRACKER } = require('../llm/usage-accounting');
  const { createUsagePersistenceTracker } = require('../llm/usage-persistence');
  const first = createUsagePersistenceTracker();
  const second = createUsagePersistenceTracker();
  const [one, two] = await Promise.all([
    withUsageContext({ session_id: 'one', usagePersistenceTracker: first }, async () =>
      withUsageContext({ feature: 'nested' }, async () => getUsageContext())),
    withUsageContext({ session_id: 'two', usagePersistenceTracker: second }, async () => getUsageContext()),
  ]);
  assert.equal(one.session_id, 'one');
  assert.equal(two.session_id, 'two');
  assert.equal(Object.keys(one).includes('usagePersistenceTracker'), false);
  assert.equal(one[USAGE_PERSISTENCE_TRACKER], first);
  assert.equal(two[USAGE_PERSISTENCE_TRACKER], second);
  assert.notEqual(one[USAGE_PERSISTENCE_TRACKER], two[USAGE_PERSISTENCE_TRACKER]);
  assert.notEqual(one, two);
});

test('runtime usage delivery uses an empty execution context for owner reconciliation', async () => {
  const { startRuntimeUsageDelivery } = require('../lib/runtime-usage-delivery');
  const runtimeExecutionContext = require('../lib/runtime-execution-context');
  let client;
  let captured;
  const delivery = startRuntimeUsageDelivery({
    dbPath: '/tmp/usage-journal.db',
    parentBrainOwner: { isAvailable: () => true, brainCall: async () => { captured = runtimeExecutionContext.current(); return { result: { usage_schema_version: 2 } }; } },
    startDefaultUsageDelivery: (value) => { client = value; return { close() {} }; },
  });
  assert.ok(delivery);
  assert.equal(client.dbPath, '/tmp/usage-journal.db');
  const controller = new AbortController(); controller.abort();
  await runtimeExecutionContext.run({ signal: controller.signal, deadlineAt: 1 }, () => client.brainCall('getUsageAccountingCapabilities', []));
  assert.deepEqual(captured, {});
});

test('usage persistence status requires every accepted row to be explicitly committed', () => {
  const { snapshotStatus } = require('../llm/usage-persistence');
  assert.equal(snapshotStatus({ accepted: 2, committed: 1, rejected: 0 }), 'journaled');
  assert.equal(snapshotStatus({ accepted: 2, committed: 2, rejected: 0 }), 'committed');
  assert.equal(snapshotStatus({ accepted: 1, committed: 1, rejected: 1 }), 'unavailable');
});

test('v3 journal bounds complete proof packets and never skips a delayed prefix before a checkpoint', async () => {
  const { createUsageJournal } = require('@memda/shared/usage-journal');
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db, { owner: 'memda', receiptSchemaVersion: 3, now: () => '2026-10-07T00:00:00.000Z' });
    const row = (id) => ({ source: 'test_source', source_record_id: id, revision: 1, source_revision: 1, observation_type: 'counter',
      session_id: 'journal-session', occurred_at: '2026-10-07T00:00:00.000Z', observed_at: '2026-10-07T00:00:00.000Z', raw_usage: { input_tokens: 1 }, usage_shape: 'openai' });
    for (let batch = 0; batch < 2; batch++) {
      const observations = Array.from({ length: 200 }, (_, i) => row(`source-${batch}-${i}`));
      const priceEvidence = observations.map((r) => ({ source: r.source, sourceRecordId: r.source_record_id, sourceRevision: 1, snapshot: { fixture: true }, estimate: { fixture: true } }));
      journal.enqueueObservations({ observations, priceEvidence, checkpoints: [] });
    }
    const requests = [];
    await journal.drain(async (bundle) => {
      requests.push(bundle);
      throw new Error('lost ACK');
    }, { limit: 500 });
    assert.equal(requests.length, 1);
    assert.ok(requests[0].observations.length + requests[0].priceEvidence.length + requests[0].checkpoints.length <= 500);
    assert.equal(requests[0].observations.length, 250);
    assert.equal(journal.health().pending, 400);
    journal.purge({ sessionId: 'journal-session' });
    journal.enqueueObservations({ observations: [row('first'), row('last')].map(r => ({ ...r, session_id: 'new-session' })),
      checkpoints: [{ source_stream_id: 'stream', process_incarnation: 'epoch', consumed_byte_offset: 100 }] });
    const first = journal.pending({ limit: 1 })[0];
    journal.recordFailure([first.journalId], { nextAttemptAt: '2026-10-07T01:00:00.000Z', reason: 'DELIVERY_FAILURE' });
    assert.deepStrictEqual(journal.pending({ limit: 500 }), [], 'a later checkpoint cannot bypass a delayed earlier source observation');
  } finally { db.close(); }
});

test('v3 journal never acknowledges an unverified individual receipt after a purge exception', async () => {
  const { createUsageJournal } = require('@memda/shared/usage-journal');
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db, { owner: 'memda', receiptSchemaVersion: 3 });
    journal.enqueueObservations(['one', 'two'].map(id => ({ source: 'test_source', source_record_id: id, revision: 1, source_revision: 1,
      observation_type: 'counter', occurred_at: '2026-10-07T00:00:00.000Z', observed_at: '2026-10-07T00:00:00.000Z', raw_usage: { input_tokens: 1 }, usage_shape: 'openai' })));
    const result = await journal.drain(async () => { throw Object.assign(new Error('no receipt'), { code: 'USAGE_PURGED' }); });
    assert.equal(result.delivered, 0);
    assert.equal(result.pending, 2, 'v3 terminal fencing needs per-input fence evidence');
    assert.equal(journal.health().rejected, 0);
  } finally { db.close(); }
});

// The producer's 5 s timer used to reach
// `packages/shared/usage-journal.js`'s migration runner again on every recovery pass — the apply
// re-reads sqlite_master, re-plans every pending step and re-checks the invariants. The
// runner's apply is memoized per db handle, so one process pays for it at most once per
// handle; the module's own counter is the proof that a second call is a no-op.
test('the journal schema/migration apply runs once per db handle, not per 5 s pass', () => {
  const applied = _usageJournalSchemaApplyCountForTests();
  const db = new Database(':memory:');
  let other;
  try {
    ensureUsageJournalSchema(db);
    ensureUsageJournalSchema(db);
    createUsageJournal(db, { now: () => '2026-11-01T00:00:00.000Z' });
    assert.equal(_usageJournalSchemaApplyCountForTests(), applied + 1,
      'a repeat call on the same handle must not run the runner again');
    other = new Database(':memory:');
    createUsageJournal(other, { now: () => '2026-11-01T00:00:00.000Z' });
    assert.equal(_usageJournalSchemaApplyCountForTests(), applied + 2,
      'a second handle pays its own apply — the memo is per handle, not per process');
  } finally {
    try { other?.close(); } finally { db.close(); }
  }
});
