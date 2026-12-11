'use strict';

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM || '1';

const brain = require('../brain.js');
const usage = require('../lib/usage');
const { createUsageOwnerReporting, USAGE_REPORTING_MUTATIONS, USAGE_REPORTING_READS } = require('@memda/shared/usage-owner-reporting');
const { createUsageTariffResolver } = require('@memda/shared/usage-tariff-catalog');

let testDir;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ledger-test-'));
  cloneDb(testDir, { name: 'brain.db', brainModule: brain });
}

function resetLedgerTestData() {
  brain.getDb().exec(`
    DELETE FROM model_usage_ledger;
    DELETE FROM model_evaluations;
    DELETE FROM model_defaults;
    DELETE FROM model_registry;
    DELETE FROM model_providers;
    DELETE FROM model_facts;
  `);
}

function teardownTestDb() {
  try { brain.closeDb(true); } catch {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

function addPricedDeepSeekModel() {
  brain.upsertModelProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'deepseek-default:deepseek-chat',
    providerId: 'deepseek-default',
    modelId: 'deepseek-chat',
    displayName: 'DeepSeek Chat',
    capabilities: ['chat'],
    costPer1mInput: 0.14,
    costPer1mOutput: 0.28,
    costPer1mCacheRead: 0.014,
    costPer1mCacheWrite: 0.175,
    enabled: true,
  });
}

function addPricedOpenAIModel() {
  brain.upsertModelProvider({
    id: 'openai-default',
    name: 'OpenAI',
    type: 'openai',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'openai-default:gpt-5.5',
    providerId: 'openai-default',
    modelId: 'gpt-5.5',
    displayName: 'GPT-5.5',
    capabilities: ['chat', 'tools'],
    costPer1mInput: 5,
    costPer1mOutput: 30,
    maxContextTokens: 200000,
    enabled: true,
  });
}

function addLocalOllamaModel() {
  brain.upsertModelProvider({
    id: 'ollama-local',
    name: 'Ollama (Local)',
    type: 'ollama',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'ollama-local:gemma4:e4b',
    providerId: 'ollama-local',
    modelId: 'gemma4:e4b',
    displayName: 'Gemma 4 E4B',
    capabilities: ['chat'],
    enabled: true,
  });
}

// One migrated template clone for this file; each case clears only the small
// ledger/registry fixture surface it owns.
before(setupTestDb);
beforeEach(resetLedgerTestData);
after(teardownTestDb);

describe('model usage ledger', () => {
  it('exposes the fixed owner-scoped usage reporting bindings', () => {
    const bindings = createUsageOwnerReporting(() => brain.getDb(), { owner: 'memda' });
    assert.deepEqual(USAGE_REPORTING_MUTATIONS, [
      'saveUsageTariffSnapshot', 'saveUsageBudgetTarget', 'saveUsageBillingReport',
      'createUsageExportSnapshot', 'beginUsageBackfill', 'appendUsageBackfill',
      'setUsageBackfillState', 'purgeUsageReporting', 'pruneUsageReporting',
    ]);
    assert.deepEqual(USAGE_REPORTING_READS, [
      'getUsageTariffSnapshot', 'getUsageBudgetTarget', 'listUsageBudgetTargets',
      'listUsageBillingReports', 'readUsageReportingJob', 'listUsageReportingJobs',
      'readUsagePriceEvidence', 'getUsageOriginalTariffForAttempt', 'readCanonicalUsage',
    ]);
    for (const name of [...USAGE_REPORTING_MUTATIONS, ...USAGE_REPORTING_READS]) assert.equal(typeof bindings[name], 'function');
  });

  it('creates only explicit canonical tariff components', () => {
    const resolver = createUsageTariffResolver({
      findModelRegistryForUsage: ({ providerType, modelId }) => providerType === 'openai' && modelId === 'gpt-explicit'
        ? { cost_per_1m_input: 2, cost_per_1m_output: 8, cost_per_1m_cache_write: 3 }
        : providerType === 'anthropic' ? { cost_per_1m_input: 3, cost_per_1m_output: 15, cost_per_1m_cache_write: 4 } : null,
      now: () => '2026-09-27T01:00:00.000Z',
    });
    assert.equal(resolver({ provider: 'openai', served_model: 'missing-seed-model', route: 'r', occurred_at: '2026-09-27T00:00:00.000Z' }), null);
    const openai = resolver({ provider: 'openai', served_model: 'gpt-explicit', route: 'r', occurred_at: '2026-09-27T00:00:00.000Z' });
    assert.equal(openai.rates.cache_write_unspecified, '3');
    const anthropic = resolver({ provider: 'anthropic', served_model: 'claude-explicit', route: 'r', occurred_at: '2026-09-27T00:00:00.000Z' });
    assert.equal(anthropic.rates.cache_write_1h, null);
    assert.equal(anthropic.rates.cache_write_5m, '4');
    assert.equal(anthropic.rates.cache_write_unspecified, null);
  });
  it('records token usage and estimates cost from registry pricing', () => {
    addPricedDeepSeekModel();

    const row = brain.recordModelUsage({
      source: 'test',
      feature: 'turn',
      sessionId: 'session-1',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      requestId: 'resp_1',
      usage: { input: 1_000_000, output: 500_000 },
      latencyMs: 123,
      metadata: { route: 'direct' },
    });

    assert.equal(row.input_tokens, 1_000_000);
    assert.equal(row.output_tokens, 500_000);
    assert.equal(row.total_tokens, 1_500_000);
    assert.equal(row.model_registry_id, 'deepseek-default:deepseek-chat');
    assert.equal(row.provider_id, 'deepseek-default');
    assert.equal(row.provider_type, 'deepseek');
    assert.equal(row.cost_source, 'model_registry');
    assert.ok(Math.abs(row.cost_usd - 0.28) < 1e-9);
    assert.equal(row.metadata.route, 'direct');
    assert.match(row.metadata.cost_formula, /cache_read\*0\.014\/1M/);
  });

  it('prices cached input and cache writes with registry cache rates', () => {
    addPricedDeepSeekModel();

    const row = brain.recordModelUsage({
      source: 'test',
      feature: 'turn',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      requestId: 'resp_cache_priced',
      usage: { input: 1_000, output: 500, cached_input_tokens: 200, cacheWrite: 100 },
    });

    assert.equal(row.input_tokens, 700);
    assert.equal(row.cached_input_tokens, 200);
    assert.equal(row.total_tokens, 1_500);
    assert.equal(row.cost_source, 'model_registry');
    const expected = (700 * 0.14 + 200 * 0.014 + 100 * 0.175 + 500 * 0.28) / 1_000_000;
    assert.ok(Math.abs(row.cost_usd - expected) < 1e-12);
    assert.match(row.metadata.cost_formula, /cache_write\*0\.175\/1M/);
  });

  it('deduplicates provider request ids per source', () => {
    addPricedDeepSeekModel();

    const first = brain.recordModelUsage({
      source: 'test',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      requestId: 'resp_duplicate',
      usage: { input: 10, output: 20 },
    });
    const second = brain.recordModelUsage({
      source: 'test',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      requestId: 'resp_duplicate',
      usage: { input: 999, output: 999 },
    });

    assert.equal(second.duplicate, true);
    assert.equal(second.id, first.id);
    assert.equal(second.input_tokens, 10);
    assert.equal(second.output_tokens, 20);
    assert.equal(brain.listModelUsageLedger({ source: 'test' }).length, 1);
  });

  it('persists both cache-write TTL buckets and replaces a provisional row when final usage arrives', () => {
    addPricedDeepSeekModel();
    const provisional = brain.recordModelUsage({
      source: 'test', requestId: 'revision-1', sessionId: 'revision-session',
      providerType: 'deepseek', modelId: 'deepseek-chat', usageFinal: false,
      originPromptId: 'prompt-1', agentRunId: 'agent-1', parentAgentRunId: 'parent-1', executionId: 'exec-1', requestedModelId: 'requested-1',
      usage: { input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 3 } },
    });
    assert.equal(provisional.input_tokens, 100);
    assert.equal(provisional.cache_write_input_tokens, 10);
    assert.equal(provisional.cache_write_5m_input_tokens, 7);
    assert.equal(provisional.cache_write_1h_input_tokens, 3);
    assert.equal(provisional.total_tokens, 110);
    assert.ok(Math.abs(provisional.cost_usd - ((100 * 0.14 + 10 * 0.175) / 1_000_000)) < 1e-12);

    const final = brain.recordModelUsage({
      source: 'test', requestId: 'revision-1', sessionId: 'revision-session',
      providerType: 'deepseek', modelId: 'deepseek-chat', usageFinal: true,
      usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 40 }, output_tokens: 10 },
    });
    assert.equal(final.id, provisional.id);
    assert.equal(final.revised, true);
    assert.equal(final.usage_final, 1);
    assert.equal(final.input_tokens, 160);
    assert.equal(final.origin_prompt_id, 'prompt-1');
    assert.equal(final.agent_run_id, 'agent-1');
    assert.equal(final.parent_agent_run_id, 'parent-1');
    assert.equal(final.execution_id, 'exec-1');
    assert.equal(final.requested_model_id, 'requested-1');
    assert.equal(brain.listModelUsageLedger({ source: 'test', modelId: 'deepseek-chat' }).length, 1);
  });

  it('keeps a final row on conflicting final/provisional replays and filters unsafe raw usage values', () => {
    const first = brain.recordModelUsage({
      source: 'test', requestId: 'final-conflict-1', sessionId: 'final-conflict-session',
      providerType: 'openai', modelId: 'gpt-test', usageFinal: true,
      usage: { input_tokens: 10, output_tokens: 2, ignored: { apiKey: 'secret' }, cacheRead: { apiKey: 'secret' } },
    });
    assert.deepEqual(JSON.parse(first.raw_usage_json), { input_tokens: 10, output_tokens: 2 });
    const same = brain.recordModelUsage({
      source: 'test', requestId: 'final-conflict-1', sessionId: 'final-conflict-session',
      providerType: 'openai', modelId: 'gpt-test', usageFinal: true,
      usage: { input_tokens: 10, output_tokens: 2 },
    });
    assert.equal(same.duplicate, true);
    const conflictingFinal = brain.recordModelUsage({
      source: 'test', requestId: 'final-conflict-1', sessionId: 'final-conflict-session',
      providerType: 'openai', modelId: 'gpt-test', usageFinal: true,
      usage: { input_tokens: 20, output_tokens: 2 },
    });
    assert.equal(conflictingFinal.finality_conflict, true);
    const conflictingProvisional = brain.recordModelUsage({
      source: 'test', requestId: 'final-conflict-1', sessionId: 'final-conflict-session',
      providerType: 'openai', modelId: 'gpt-test', usageFinal: false,
      usage: { input_tokens: 30, output_tokens: 2 },
    });
    assert.equal(conflictingProvisional.finality_conflict, true);
    assert.equal(brain.getModelUsageLedgerEntry(first.id).input_tokens, 10);
  });

  it('keeps usage rows when registry pricing is missing', () => {
    brain.upsertModelProvider({
      id: 'custom-provider',
      name: 'Custom Provider',
      type: 'custom',
      enabled: true,
    });
    brain.upsertModelRegistryEntry({
      id: 'custom-provider:custom-model',
      providerId: 'custom-provider',
      modelId: 'custom-model',
      displayName: 'Custom Model',
      capabilities: ['chat'],
      enabled: true,
    });

    const row = brain.recordModelUsage({
      source: 'test',
      providerType: 'custom',
      modelId: 'custom-model',
      requestId: 'resp_missing_price',
      usage: { input_tokens: 12, output_tokens: 34 },
    });

    assert.equal(row.input_tokens, 12);
    assert.equal(row.output_tokens, 34);
    assert.equal(row.cost_usd, null);
    assert.equal(row.cost_source, 'missing_price');
    assert.equal(row.model_registry_id, 'custom-provider:custom-model');
  });

  it('stores unpriced non-Anthropic coding usage as missing price, not zero cost', () => {
    const costUsd = usage.costFor({ input: 1000, output: 500 }, 'gpt-unpriced-regression-model', 'openai');
    assert.equal(costUsd, null);

    const row = brain.recordModelUsage({
      source: 'memda.coding',
      feature: 'coding_turn',
      sessionId: 'coding-missing-price',
      providerType: 'openai',
      modelId: 'gpt-unpriced-regression-model',
      requestId: 'resp_missing_price_openai',
      usage: { input: 1000, output: 500 },
      costUsd,
      costSource: null,
    });

    assert.equal(row.cost_usd, null);
    assert.equal(row.cost_source, 'missing_model_registry');
    assert.equal(row.input_tokens, 1000);
    assert.equal(row.output_tokens, 500);
  });

  it('classifies local Ollama usage without registry prices as local/free', () => {
    addLocalOllamaModel();

    const row = brain.recordModelUsage({
      source: 'ctm',
      feature: 'background',
      sessionId: 'local-session',
      providerType: 'ollama',
      modelId: 'gemma4:e4b',
      requestId: 'ollama-local-free-1',
      usage: { input_tokens: 23081, output_tokens: 0 },
    });

    assert.equal(row.cost_usd, 0);
    assert.equal(row.cost_source, 'local_free');
    assert.equal(row.model_registry_id, 'ollama-local:gemma4:e4b');

    const totals = brain.totalModelUsage({ source: 'ctm' });
    assert.equal(totals.cost_usd, 0);
    assert.equal(totals.missing_cost_rows, 0);

    const byCostSource = brain.summarizeModelUsageBuckets({ source: 'ctm' }, { groupBy: ['cost_source'] });
    assert.equal(byCostSource.length, 1);
    assert.equal(byCostSource[0].cost_source, 'local_free');
    assert.equal(byCostSource[0].calls, 1);
    assert.equal(byCostSource[0].missing_cost_rows, 0);

    const dayRows = brain.summarizeModelUsageLedger({ source: 'ctm' });
    assert.equal(dayRows[0].cost_usd, 0);
    assert.equal(dayRows[0].missing_cost_rows, 0);

    const session = brain.summarizeSessionModelUsage({ sessionId: 'local-session' });
    assert.equal(session.cost_usd, 0);
    assert.equal(session.missing_cost_rows, 0);
  });

  it('summarizes usage by day provider and model', () => {
    addPricedDeepSeekModel();

    brain.recordModelUsage({
      source: 'test',
      occurredAt: '2026-06-01T10:00:00.000Z',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      requestId: 'resp_sum_1',
      usage: { input: 100, output: 50, cached_input_tokens: 20 },
    });
    brain.recordModelUsage({
      source: 'test',
      occurredAt: '2026-06-01T11:00:00.000Z',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      requestId: 'resp_sum_2',
      usage: { input: 200, output: 75, completion_tokens_details: { reasoning_tokens: 5 } },
    });

    const rows = brain.summarizeModelUsageLedger({ source: 'test', since: '2026-06-01', until: '2026-06-02' });

    assert.equal(rows.length, 1);
    assert.equal(rows[0].day, '2026-06-01');
    assert.equal(rows[0].provider_type, 'deepseek');
    assert.equal(rows[0].model_id, 'deepseek-chat');
    assert.equal(rows[0].calls, 2);
    assert.equal(rows[0].input_tokens, 280);
    assert.equal(rows[0].output_tokens, 125);
    assert.equal(rows[0].total_tokens, 430);
    assert.equal(rows[0].cached_input_tokens, 20);
    assert.equal(rows[0].reasoning_output_tokens, 5);
    assert.equal(rows[0].missing_cost_rows, 0);
    assert.ok(rows[0].cost_usd > 0);
  });

  it('summarizes exact session tokens across fallback routes', () => {
    addPricedDeepSeekModel();
    addPricedOpenAIModel();

    brain.recordModelUsage({
      source: 'test',
      occurredAt: '2026-06-01T10:00:00.000Z',
      sessionId: 'session-token-summary',
      providerType: 'deepseek',
      providerId: 'deepseek-default',
      modelId: 'deepseek-chat',
      requestId: 'resp_session_1',
      usage: { input: 1000, output: 200, cached_input_tokens: 100 },
      routeLabel: 'default route',
    });
    brain.recordModelUsage({
      source: 'test',
      occurredAt: '2026-06-01T10:01:00.000Z',
      sessionId: 'session-token-summary',
      providerType: 'deepseek',
      providerId: 'deepseek-default',
      modelId: 'deepseek-chat',
      requestId: 'resp_session_2',
      usage: { input: 500, output: 100, completion_tokens_details: { reasoning_tokens: 50 } },
      routeLabel: 'default route',
    });
    brain.recordModelUsage({
      source: 'test',
      occurredAt: '2026-06-01T10:02:00.000Z',
      sessionId: 'session-token-summary',
      providerType: 'openai',
      providerId: 'openai-default',
      modelId: 'gpt-5.5',
      requestId: 'resp_session_3',
      usage: { input_tokens: 300, output_tokens: 90, prompt_tokens_details: { cached_tokens: 20 } },
      routeLabel: 'fallback route',
    });
    brain.recordModelUsage({
      source: 'test',
      occurredAt: '2026-06-01T10:03:00.000Z',
      sessionId: 'other-session',
      providerType: 'openai',
      providerId: 'openai-default',
      modelId: 'gpt-5.5',
      requestId: 'resp_session_other',
      usage: { input_tokens: 9999, output_tokens: 9999 },
    });

    const summary = brain.summarizeSessionModelUsage({ sessionId: 'session-token-summary' });

    assert.equal(summary.exact, true);
    assert.equal(summary.source, 'memda-ledger');
    assert.equal(summary.calls, 3);
    assert.equal(summary.total_tokens, 2120);
    assert.equal(summary.label, '2.1k');
    assert.equal(summary.input_tokens, 1680);
    assert.equal(summary.output_tokens, 390);
    assert.equal(summary.cached_input_tokens, 120);
    assert.equal(summary.reasoning_output_tokens, 50);
    assert.equal(summary.context_window, 200000);
    assert.equal(summary.context_tokens, 300);
    assert.equal(summary.context_basis, 'inclusive_provider_input');
    assert.equal(summary.context_pct, 0);
    assert.equal(summary.latest_provider_type, 'openai');
    assert.equal(summary.latest_model_id, 'gpt-5.5');
    assert.equal(summary.routes.length, 2);
    assert.equal(summary.routes.reduce((sum, row) => sum + row.total_tokens, 0), 2120);
    assert.equal(summary.routes.find((row) => row.provider_type === 'deepseek').calls, 2);
    assert.equal(summary.routes.find((row) => row.provider_type === 'openai').calls, 1);
    assert.ok(summary.cost_usd > 0);
    assert.equal(brain.summarizeSessionModelUsage({ sessionId: 'missing-session' }), null);
  });

  // A model with no registry row AND no model_facts row
  // gets context_pct: null (never the old silent 0, indistinguishable from
  // "verified, fully empty"), capacity_verified: false, window_source: 'unknown'.
  it('summarizeSessionModelUsage reports a null context_pct for a genuinely unknown model window', () => {
    brain.recordModelUsage({
      source: 'test',
      sessionId: 'session-unknown-window',
      providerType: 'mystery',
      modelId: 'totally-unknown-model-xyz',
      requestId: 'resp_unknown_window_1',
      usage: { input: 1000, output: 50 },
    });

    const summary = brain.summarizeSessionModelUsage({ sessionId: 'session-unknown-window' });
    assert.ok(summary);
    assert.equal(summary.context_window, null);
    assert.equal(summary.context_pct, null);
    assert.equal(summary.capacity_verified, false);
    assert.equal(summary.window_source, 'unknown');
  });

  // Coding turns record under the `memda-<ctmId>` agent-run id, but CTM's token
  // chip queries the endpoint with the BARE ctm session id. Without prefix
  // normalization the exact ledger lookup misses and the chip silently falls
  // back to a prose-only estimate. Normalize both directions.
  it('resolves a coding session recorded under memda-<id> when queried by the bare ctm id', () => {
    addPricedOpenAIModel();
    brain.recordModelUsage({
      source: 'memda.coding',
      occurredAt: '2026-06-14T16:02:29.000Z',
      sessionId: 'memda-aaaabbbb-0000-4000-8000-000000000000',
      providerType: 'openai',
      providerId: 'openai-default',
      modelId: 'gpt-5.5',
      requestId: 'memda-aaaabbbb-0000-4000-8000-000000000000:0:0',
      usage: { input_tokens: 60000, output_tokens: 286 },
    });

    const byBare = brain.summarizeSessionModelUsage({ sessionId: 'aaaabbbb-0000-4000-8000-000000000000' });
    assert.ok(byBare, 'expected exact ledger summary when querying by the bare ctm id');
    assert.equal(byBare.exact, true);
    assert.equal(byBare.source, 'memda-ledger');
    assert.equal(byBare.input_tokens, 60000);

    // The prefixed id must still resolve (CTM also tries the memda- candidate).
    const byPrefixed = brain.summarizeSessionModelUsage({ sessionId: 'memda-aaaabbbb-0000-4000-8000-000000000000' });
    assert.ok(byPrefixed, 'expected exact ledger summary when querying by the memda- prefixed id');
    assert.equal(byPrefixed.input_tokens, 60000);
  });

  it('resolves a session recorded under the bare id when queried by memda-<id>', () => {
    addPricedOpenAIModel();
    brain.recordModelUsage({
      source: 'memda.chat',
      occurredAt: '2026-06-14T16:02:29.000Z',
      sessionId: 'bare-keyed-session',
      providerType: 'openai',
      providerId: 'openai-default',
      modelId: 'gpt-5.5',
      requestId: 'bare-keyed-session:0',
      usage: { input_tokens: 4200, output_tokens: 100 },
    });
    const summary = brain.summarizeSessionModelUsage({ sessionId: 'memda-bare-keyed-session' });
    assert.ok(summary, 'expected the bare-keyed rows to resolve via the memda- prefixed query');
    assert.equal(summary.input_tokens, 4200);
  });

  it('does not bleed rows across distinct sessions that share a prefix', () => {
    addPricedOpenAIModel();
    brain.recordModelUsage({
      source: 'memda.coding', occurredAt: '2026-06-14T16:00:00.000Z',
      sessionId: 'memda-abc', providerType: 'openai', providerId: 'openai-default',
      modelId: 'gpt-5.5', requestId: 'memda-abc:0', usage: { input_tokens: 111, output_tokens: 1 },
    });
    brain.recordModelUsage({
      source: 'memda.coding', occurredAt: '2026-06-14T16:01:00.000Z',
      sessionId: 'memda-abcdef', providerType: 'openai', providerId: 'openai-default',
      modelId: 'gpt-5.5', requestId: 'memda-abcdef:0', usage: { input_tokens: 222, output_tokens: 1 },
    });
    const summary = brain.summarizeSessionModelUsage({ sessionId: 'abc' });
    assert.ok(summary);
    assert.equal(summary.input_tokens, 111, 'memda-abc must not absorb memda-abcdef rows');
  });
});

// findModelRegistryForUsage's
// priced-first tiebreak among duplicate route rows for the same model_id must
// no longer read the raw mr.cost_per_1m_input/output columns --
// that check is a no-op once every priced row has its own cost columns NULLed
// in favor of a model_facts row. It must instead rank by
// resolveModelFacts-equivalent cost source (route-override > model-facts >
// unknown) so a duplicate that's genuinely priced only via model_facts still
// outranks a duplicate that's truly unpriced, even when the truly-unpriced
// row would have won the old (broken, no-op) tiebreak's fallback ordering by
// being the most recently seen.
describe('findModelRegistryForUsage tiebreaks duplicate route rows by resolved cost source, not raw NULLed columns', () => {
  it('prefers a duplicate priced only via model_facts over a truly unpriced duplicate seen more recently', () => {
    brain.upsertModelProvider({ id: 'shared-provider-a', name: 'Shared A', type: 'custom', enabled: true });
    brain.upsertModelProvider({ id: 'shared-provider-b', name: 'Shared B', type: 'custom', enabled: true });

    // findModelRegistryForUsage's WHERE clause matches a row whose `id`
    // equals the queried modelId OR whose `model_id` equals it -- a legacy
    // shape where some rows recorded only the bare executable model id as
    // their PRIMARY KEY. That's how two rows with genuinely DIFFERENT
    // model_facts pricing status can tie for the same query: row A's `id`
    // is the literal string being queried (its real model_id is a distinct,
    // facts-priced id); row B's `model_id` is the literal string being
    // queried, and no model_facts row exists for it.
    brain.upsertModelRegistryEntry({
      id: 'legacy-id-shared-model', providerId: 'shared-provider-a', modelId: 'shared-model-full-name',
      displayName: 'Shared Model (A, legacy id)', capabilities: ['chat'], enabled: true,
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    });
    // The truly-unpriced duplicate: no cost columns of its own and no
    // model_facts row exists for its model_id either. It is seen far more
    // recently, which is what made the OLD (broken) tiebreak pick it: with
    // both rows' raw cost_per_1m_input columns NULL, that check
    // was a no-op and resolution fell straight through to the recency
    // ORDER BY.
    brain.upsertModelRegistryEntry({
      id: 'shared-provider-b:shared-model-full-name', providerId: 'shared-provider-b', modelId: 'legacy-id-shared-model',
      displayName: 'Shared Model (B, unpriced)', capabilities: ['chat'], enabled: true,
      lastSeenAt: '2026-06-01T00:00:00.000Z',
    });

    brain.upsertModelFacts({
      model_id: 'shared-model-full-name',
      vendor: 'custom',
      context_window: 32000,
      cost_per_1m_input: 3,
      cost_per_1m_output: 9,
      source: 'manual',
      source_key: 'test',
    });

    const resolved = brain.findModelRegistryForUsage({ modelId: 'legacy-id-shared-model' });
    assert.ok(resolved, 'expected a registry row to resolve');
    assert.equal(resolved.id, 'legacy-id-shared-model',
      'the model_facts-priced duplicate must win even though the truly-unpriced duplicate was seen more recently');
  });

  it('a route-override-priced duplicate still wins over a model_facts-only-priced duplicate', () => {
    brain.upsertModelProvider({ id: 'shared-provider-c', name: 'Shared C', type: 'custom', enabled: true });
    brain.upsertModelProvider({ id: 'shared-provider-d', name: 'Shared D', type: 'custom', enabled: true });

    brain.upsertModelRegistryEntry({
      id: 'shared-provider-c:override-model', providerId: 'shared-provider-c', modelId: 'override-model',
      displayName: 'Override Model (C)', capabilities: ['chat'], enabled: true,
      costPer1mInput: 1, costPer1mOutput: 2,
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    });
    brain.upsertModelRegistryEntry({
      id: 'shared-provider-d:override-model', providerId: 'shared-provider-d', modelId: 'override-model',
      displayName: 'Override Model (D)', capabilities: ['chat'], enabled: true,
      lastSeenAt: '2026-06-01T00:00:00.000Z',
    });
    brain.upsertModelFacts({
      model_id: 'override-model',
      vendor: 'custom',
      context_window: 32000,
      cost_per_1m_input: 30,
      cost_per_1m_output: 90,
      source: 'manual',
      source_key: 'test',
    });

    const resolved = brain.findModelRegistryForUsage({ modelId: 'override-model' });
    assert.ok(resolved);
    assert.equal(resolved.id, 'shared-provider-c:override-model',
      'a route-override-priced duplicate must outrank a model_facts-only-priced duplicate regardless of recency');
  });
});

// The recency tiebreak inside
// _sortRegistryCandidates normalizes last_seen_at to epoch ms before
// comparing (never a raw string/localeCompare) so it stays equivalent to
// the old SQL `datetime(last_seen_at)` ordering regardless of the stored
// timestamp's exact format, and an unparseable/missing value always sorts
// last rather than throwing or producing NaN.
describe('recency tiebreak: last_seen_at is compared as epoch ms, matching SQL datetime() semantics', () => {
  it('a SQLite datetime()-format timestamp ("YYYY-MM-DD HH:MM:SS", no zone) still sorts correctly against an ISO one', () => {
    brain.upsertModelProvider({ id: 'ts-provider-a', name: 'TS A', type: 'custom', enabled: true });
    brain.upsertModelProvider({ id: 'ts-provider-b', name: 'TS B', type: 'custom', enabled: true });

    // Both rows tie on enabled + cost-pricing rank (neither is priced) --
    // the tiebreak must fall through to recency.
    brain.upsertModelRegistryEntry({
      id: 'ts-provider-a:ts-model', providerId: 'ts-provider-a', modelId: 'ts-model',
      displayName: 'TS Model (A, older, SQLite datetime() format)', capabilities: ['chat'], enabled: true,
      lastSeenAt: '2026-01-01 00:00:00',
    });
    brain.upsertModelRegistryEntry({
      id: 'ts-provider-b:ts-model-dup', providerId: 'ts-provider-b', modelId: 'ts-model',
      displayName: 'TS Model (B, newer, ISO format)', capabilities: ['chat'], enabled: true,
      lastSeenAt: '2026-06-01T00:00:00.000Z',
    });

    const resolved = brain.findModelRegistryForUsage({ modelId: 'ts-model' });
    assert.ok(resolved);
    assert.equal(resolved.id, 'ts-provider-b:ts-model-dup',
      'the row with the later last_seen_at (regardless of timestamp format) must win the recency tiebreak');
  });

  it('an unparseable/missing last_seen_at sorts LAST, never throwing or producing a NaN-driven wrong answer', () => {
    brain.upsertModelProvider({ id: 'ts-provider-c', name: 'TS C', type: 'custom', enabled: true });
    brain.upsertModelProvider({ id: 'ts-provider-d', name: 'TS D', type: 'custom', enabled: true });

    brain.upsertModelRegistryEntry({
      id: 'ts-provider-c:ts-model-2', providerId: 'ts-provider-c', modelId: 'ts-model-2',
      displayName: 'TS Model 2 (C, garbage timestamp)', capabilities: ['chat'], enabled: true,
      lastSeenAt: 'not-a-real-timestamp',
    });
    brain.upsertModelRegistryEntry({
      id: 'ts-provider-d:ts-model-2-dup', providerId: 'ts-provider-d', modelId: 'ts-model-2',
      displayName: 'TS Model 2 (D, valid timestamp)', capabilities: ['chat'], enabled: true,
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    });

    const resolved = brain.findModelRegistryForUsage({ modelId: 'ts-model-2' });
    assert.ok(resolved);
    assert.equal(resolved.id, 'ts-provider-d:ts-model-2-dup',
      'a row with a real timestamp must win over one with an unparseable last_seen_at');
  });
});

// Date.parse('YYYY-MM-DD HH:MM:SS') (SQLite datetime()'s
// zone-less shape) SUCCEEDS on V8, parsed as LOCAL time -- the prior fix's
// "only force UTC when the first parse fails" fallback never ran for this
// shape. On a non-UTC host, a datetime()-stored last_seen_at and an ISO
// '...Z' timestamp of the SAME instant then differ by the host's UTC
// offset. These tests spawn a real subprocess under both TZ=UTC and
// TZ=America/Los_Angeles (never mutating this process's own process.env.TZ)
// so a UTC CI host cannot mask the bug the way the earlier 5-month-gap
// tests above could.
describe('zone-less SQLite timestamps parse as UTC regardless of host TZ', () => {
  const { execFileSync } = require('child_process');

  // Standalone child script (never a checked-in file -- written fresh to a
  // temp dir per run) that opens its OWN brain DB, seeds two duplicate
  // routes with the given last_seen_at values, and prints which one
  // findModelRegistryForUsage resolved to. Runs under an injected TZ so the
  // parent test never touches its own process.env.TZ.
  function resolveUnderTz({ tz, lastSeenA, lastSeenB }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-tz-recency-'));
    const scriptPath = path.join(dir, 'probe.js');
    const dbPath = path.join(dir, 'brain.db');
    fs.writeFileSync(scriptPath, `
      'use strict';
      process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
      const brain = require(${JSON.stringify(path.join(__dirname, '..', 'brain.js'))});
      brain.initDb(${JSON.stringify(dbPath)});
      brain.upsertModelProvider({ id: 'tz-provider-a', name: 'TZ A', type: 'custom', enabled: true });
      brain.upsertModelProvider({ id: 'tz-provider-b', name: 'TZ B', type: 'custom', enabled: true });
      brain.upsertModelRegistryEntry({
        id: 'tz-provider-a:tz-model', providerId: 'tz-provider-a', modelId: 'tz-model',
        displayName: 'TZ A', capabilities: ['chat'], enabled: true, lastSeenAt: ${JSON.stringify(lastSeenA)},
      });
      brain.upsertModelRegistryEntry({
        id: 'tz-provider-b:tz-model-dup', providerId: 'tz-provider-b', modelId: 'tz-model',
        displayName: 'TZ B', capabilities: ['chat'], enabled: true, lastSeenAt: ${JSON.stringify(lastSeenB)},
      });
      const resolved = brain.findModelRegistryForUsage({ modelId: 'tz-model' });
      process.stdout.write(JSON.stringify({ id: resolved ? resolved.id : null }));
      brain.closeDb(true);
    `);
    try {
      const out = execFileSync(process.execPath, [scriptPath], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
        timeout: 30000,
      });
      return JSON.parse(out.trim().split('\n').pop());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const tz of ['UTC', 'America/Los_Angeles']) {
    it(`[TZ=${tz}] the same instant written as SQLite datetime() vs ISO '...Z' ties (stable id order)`, () => {
      const result = resolveUnderTz({
        tz,
        lastSeenA: '2026-01-01 00:00:00', // SQLite datetime() shape, no zone -- the true instant is UTC
        lastSeenB: '2026-01-01T00:00:00.000Z', // same instant, explicit zone
      });
      // Same resolved epoch ms -> the recency tiebreak is a no-op and the
      // sort falls through to the id ASC tiebreak ('tz-provider-a:tz-model'
      // sorts before 'tz-provider-b:tz-model-dup').
      assert.equal(result.id, 'tz-provider-a:tz-model',
        `[TZ=${tz}] the same instant in two formats must tie and fall through to the stable id tiebreak`);
    });

    it(`[TZ=${tz}] a 30-minute gap across the two formats orders by the TRUE instant, not host-local time`, () => {
      const result = resolveUnderTz({
        tz,
        lastSeenA: '2026-01-01 00:00:00', // SQLite datetime() shape -- true instant 2026-01-01T00:00:00Z
        lastSeenB: '2026-01-01T00:30:00.000Z', // 30 minutes LATER at the true instant
      });
      assert.equal(result.id, 'tz-provider-b:tz-model-dup',
        `[TZ=${tz}] the genuinely later row (by true UTC instant) must win regardless of host TZ`);
    });
  }
});
