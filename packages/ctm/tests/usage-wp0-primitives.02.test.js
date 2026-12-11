'use strict';
// Session usage truth:
//  (1) the real-shape transcript fixtures and their hand-computed expectation sidecars;
//  (2) the recursive child -> root agent-session mapping.
//
// The sidecar numbers below are arithmetic done by hand from the raw fixture lines, written as
// literals on purpose. No adapter exists yet, and re-deriving the expectations with
// a parser would only prove the parser agrees with itself. The raw-line checks here are limited
// to structural facts (line counts, which ids appear, which lines carry which output count).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createCtmTariffResolver, priceAttempt } = require('../lib/usage-tariff');
const { normalizeTokenUsage } = require('@memda/shared/usage-contract');
const { createTariffSnapshot, priceCanonicalUsage } = require('@memda/shared/usage-pricing');
const { ensureUsageSchema, createUsageStore } = require('@memda/shared/usage-store');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
const { createAtomicUsageWriter } = require('@memda/shared/usage-atomic-writer');
const { readCanonicalUsage } = require('@memda/shared/usage-canonical-read');
const { combine: combineExecutionMeasures } = require('@memda/shared/usage-execution-projection');
const { USAGE_TABLE_DOMAINS } = require('../lib/usage-accounting-store');
// Fixture helper: the retired task-mapping-coverage writer is gone, so the tests write the
// coverage receipt and the override-sweep receipt directly (the tables are still in the schema).
function markTaskMappingCoverageComplete(db, conversationEpoch) {
  const row = db.prepare("SELECT source_revision,source_row_count_current FROM usage_task_mapping_coverage WHERE owner='ctm'").get();
  const sourceRevision = row ? row.source_revision : 0;
  const sourceRowCount = row ? row.source_row_count_current
    : db.prepare("SELECT COUNT(*) n FROM usage_prompt_tasks WHERE owner='ctm'").get().n;
  db.prepare(`INSERT INTO usage_task_mapping_coverage(owner,source_revision,source_row_count_current,receipt_source_revision,conversation_epoch,
      source_row_count,mapped_row_count,unresolved_row_count,source_digest,mapping_digest,exception_counts_json,complete,completed_at_ms,updated_at_ms)
    VALUES('ctm',?,?,?,?,?,?,0,?,?,'{}',1,1,1)
    ON CONFLICT(owner) DO UPDATE SET receipt_source_revision=excluded.receipt_source_revision,conversation_epoch=excluded.conversation_epoch,
      source_row_count=excluded.source_row_count,mapped_row_count=excluded.mapped_row_count,unresolved_row_count=excluded.unresolved_row_count,
      source_digest=excluded.source_digest,mapping_digest=excluded.mapping_digest,exception_counts_json=excluded.exception_counts_json,
      complete=1,completed_at_ms=excluded.completed_at_ms,updated_at_ms=excluded.updated_at_ms`)
    .run(sourceRevision, sourceRowCount, sourceRevision, conversationEpoch, sourceRowCount, sourceRowCount,
      'a'.repeat(64), 'b'.repeat(64));
  db.prepare(`INSERT INTO usage_legacy_override_consumer_state(consumer,conversation_epoch,sweep_completed,updated_at_ms)
    VALUES('ctm',?,1,1)
    ON CONFLICT(consumer) DO UPDATE SET conversation_epoch=excluded.conversation_epoch,sweep_completed=1,updated_at_ms=excluded.updated_at_ms`)
    .run(conversationEpoch);
}
// Fixture writer standing in for the retired attribution store: execution-projection tests seed
// resolved turn proofs directly into the still-present usage_turn_attributions table.
function attributionWriter(db) {
  const insert = db.prepare(`INSERT INTO usage_turn_attributions
    (owner,source,source_record_id,attribution_revision,source_revision,session_id,target_session_id,invocation_id,invocation_generation,
     content_generation,state,turn_id,prompt_stable_key,proof_kind,proof_digest,decision_digest,conversation_epoch,algorithm_version,decided_at_ms)
    VALUES('ctm',?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  return {
    record({ decisions = [] } = {}) {
      for (const decision of decisions) {
        const result = decision.result || {};
        insert.run(decision.source, decision.sourceRecordId, decision.sourceRevision ?? 1, decision.sessionId,
          decision.targetSessionId ?? decision.sessionId, decision.invocationId ?? null, decision.invocationGeneration ?? null,
          decision.contentGeneration ?? null, result.state, result.turnId ?? null, result.promptStableKey ?? null,
          result.proofKind ?? 'none', result.proofDigest ?? null,
          result.decisionDigest ?? `decision-${decision.sourceRecordId}`, result.conversationEpoch ?? null,
          result.algorithmVersion ?? 1, result.decidedAtMs ?? 1);
      }
      return { inserted: decisions.length, skipped: [] };
    },
  };
}
function atomicAttempt(id, revision = 1, extra = {}) {
  return { source: 'atomic', source_record_id: id, source_revision: revision, event_kind: 'source_usage', observation_type: 'attempt', attempt_id: `attempt-${id}`,
    session_id: 'atomic-session', occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', usage: {}, ...extra };
}
function atomicDb() { const db = new Database(':memory:'); ensureUsageSchema(db); ensureUsageReportingSchema(db); return db; }
function atomicPriceEvidence(id, revision = 1) {
  const priced = priceAttempt(createCtmTariffResolver({ fetchPricingRows: null }), { provider: 'anthropic', served_model: 'claude-fable-5-1', usage: normalizeTokenUsage({ input_tokens: 10, output_tokens: 2 }, { shape: 'anthropic' }), occurred_at: '2026-01-01T00:00:00Z' });
  return { source: 'atomic', sourceRecordId: id, sourceRevision: revision, view: 'original_estimate', snapshot: priced.tariff_snapshot, estimate: priced.price_evidence };
}
// ---------------------------------------------------------------------------------------------
// Scoped canonical read evaluates its selection once
// ---------------------------------------------------------------------------------------------

// The shape of the 11,904 live reprice rows: a legacy prior attempt and a correction of it with event_kind NULL.
function seedLegacyPair(db, session, tag, extra = {}) {
  const store = createUsageStore(db);
  const base = { source: 'atomic', source_record_id: `legacy-${tag}`, observation_type: 'attempt', attempt_id: `attempt-legacy-${tag}`, session_id: session,
    origin_prompt_id: `prompt-${session}`, provider: 'anthropic', served_model: 'legacy-model', scope: 'inference', usage: { input_tokens: 10, output_tokens: 2 },
    occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', ...extra };
  store.recordObservations([{ ...base, revision: 1 }]);
  const prior = db.prepare("SELECT observation_id FROM usage_observations WHERE source='atomic' AND source_record_id=? AND revision=1").get(base.source_record_id).observation_id;
  store.recordObservations([{ ...base, revision: 2, correction: true, correction_reason: 'reprice:test', observed_at: '2026-01-02T00:00:00Z', accounting_metadata: { supersedes: prior } }]);
  return { sourceRecordId: base.source_record_id, prior };
}
function countLegacyUsageCalls(db) {
  const state = { calls: 0 };
  const fn = db.function.bind(db);
  db.function = (n, o, cb) => fn(n, o, n === 'usage_same_legacy_usage' ? (l, r) => { state.calls++; return cb(l, r); } : cb);
  return state;
}
function seedSelectionOnce() {
  const db = atomicDb();
  const runAttempt = (id, session) => atomicAttempt(id, 1, { session_id: session, scope: 'inference', provider: 'anthropic', served_model: 'legacy-model', agent_run_id: 'run-root', usage: { input_tokens: 10, output_tokens: 2 } });
  createUsageStore(db).recordObservations([runAttempt('s-a1', 'sess-S'), runAttempt('s-a2', 'sess-S')]);
  const pairS = seedLegacyPair(db, 'sess-S', 's1', { agent_run_id: 'run-root' });
  const pairsT = [1, 2, 3].map((n) => seedLegacyPair(db, 'sess-T', `t${n}`, { agent_run_id: 'run-root' }));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_observations WHERE event_kind IS NULL AND correction=1').get().n, 4, 'precondition: legacy reprice rows with event_kind NULL');
  return { db, pairS, pairsT };
}
function ledgerReportingFixture(rows, overrides = {}) {
  const requests = [];
  const metadata = { available: true, revision: 17, scope_fingerprint: 'a'.repeat(64), scope: { provider_sessions: [
    { session_id: 'provider-one', provider: 'claude', role: 'self', source_path: '/private/never-export' },
  ], missing_mappings: [] }, coverage: { complete: true, files_total: 1, files_current: 1,
    expected_source_count: 1, discovered_source_count: 1, raw_error: '/private/never-export', expected_sources: [{ path: '/private/never-export' }] },
  prompts: [{ session_id: 'provider-one', prompt_id: 'prompt-one', text: '<pasted_content>overview</pasted_content>', overview_text_truncated: true },
    { session_id: 'provider-one', prompt_id: 'purged', text: null }], ...overrides };
  return { requests, metadata, options: { dbPath: 'mock-db', ctmSessionId: 'ctm-one', now: () => Date.parse('2026-10-15T12:00:00Z'),
    requestOnActiveReadPool: async (op, payload) => {
      requests.push({ op, payload });
      if (op === 'readUsageLedgerSession') return metadata;
      const selected = rows.filter((row) => (payload.fromTs == null || row.ts >= payload.fromTs) && (payload.toTs == null || row.ts < payload.toTs)
        && (payload.model == null || row.model === payload.model));
      return { available: true, revision: 17, scope_fingerprint: 'a'.repeat(64), calls: selected, next: null };
    } } };
}
function ledgerReportingCall(overrides = {}) {
  return { call_key: 'call-one', session_id: 'provider-one', provider: 'claude', agent_id: '', prompt_id: 'prompt-one', model: 'exact-model',
    ts: Date.parse('2026-10-01T00:00:00Z'), input: 10, cache_read: 20, cache_write_5m: 3, cache_write_1h: 4, output: 5,
    reasoning: 1, output_final: 1, request_id: 'request-one', identity_conflict: 0, cost_micros: 1000017, price_version: 'price-v1', ...overrides };
}
function ledgerBudgetTarget(overrides = {}) {
  return { budget_id: 'ledger-budget', version: 1, name: 'Current estimate', target_amount: '2', currency: 'USD', scope_kind: 'session',
    scope_identity: 'ctm-one', session_id: 'ctm-one', period_rule: 'month', timezone: 'UTC', price_view: 'latest_recorded', cost_basis: 'model_estimate', ...overrides };
}
// usage ledger unpriced-reason alphabet: block-scoped so its helpers stay local to this section.
{
const FIXTURE = path.join(__dirname, '..', '..', 'shared', 'tests', 'fixtures', 'pricing-rows-noisy.json');
const ROWS = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const WITHOUT_FALLBACK = ROWS.filter((row) => row.source !== 'brain_fallback');
const OCCURRED = '2026-09-30T00:00:15.659Z';
const ALPHABET = /^(no_tariff_row|tariff_rejected:[a-z_]+(:.*)?|missing_components:[a-z_+15mh]+|pricing_error:.*|invalid_canonical_usage|no_model_evidence|missing_served_model)$/;
const usage = () => normalizeTokenUsage({ input_tokens: 392, output_tokens: 8, cache_read_input_tokens: 183705, cache_creation_input_tokens: 390, cache_creation: { ephemeral_5m_input_tokens: 390, ephemeral_1h_input_tokens: 0 } }, { shape: 'anthropic' });
async function resolverOf(rows, opts = {}) {
  const resolver = createCtmTariffResolver({ fetchPricingRows: rows ? async () => rows : null, seedRows: [], ...opts });
  await resolver.refresh();
  return resolver;
}
const price = (resolver, model, provider = 'anthropic') => priceAttempt(resolver, { provider, served_model: model, usage: usage(), occurred_at: OCCURRED });

test('a noisy catalog row prices the 2026-09-30 Sonnet attempt exactly', async () => {
  const priced = price(await resolverOf(WITHOUT_FALLBACK), 'claude-sonnet-5-5');
  assert.equal(priced.cost_usd, 0.03858);
  assert.equal(priced.unpriced_reason, null);
  assert.equal(priced.tariff_source, 'model_facts');
});

test('unpriced reasons name the rejection and stay in the closed alphabet', async () => {
  const seen = [];
  const absent = price(await resolverOf(WITHOUT_FALLBACK), 'claude-not-in-catalog');
  seen.push(absent.unpriced_reason);
  assert.equal(absent.unpriced_reason, 'no_tariff_row');
  // A row whose base rate is not a decimal is not a priced row, so no tier had a candidate.
  const bad = price(await resolverOf([{ provider_type: 'anthropic', model_id: 'bad-rates', cost_per_1m_input: 'abc', cost_per_1m_output: 10 }]), 'bad-rates');
  seen.push(bad.unpriced_reason);
  assert.equal(bad.unpriced_reason, 'no_tariff_row');
  const rejected = price(await resolverOf(WITHOUT_FALLBACK, { clock: () => 'not-a-date' }), 'claude-sonnet-5-5');
  seen.push(rejected.unpriced_reason);
  assert.match(rejected.unpriced_reason, /^tariff_rejected:snapshot_invalid:/);
  seen.push(priceAttempt(await resolverOf(WITHOUT_FALLBACK), { provider: 'anthropic', served_model: null, usage: usage(), occurred_at: OCCURRED }).unpriced_reason);
  const guard = (await resolverOf(WITHOUT_FALLBACK)).resolve('', 'x', { occurredAt: OCCURRED });
  assert.deepEqual(guard, { tariff: null, tried: [{ source: 'input', reason: 'invalid_input' }] });
  for (const reason of seen) assert.match(reason, ALPHABET);
});

test('no bare no_tariff literal remains in the resolver sources', () => {
  for (const file of [path.join(__dirname, '..', 'lib', 'usage-tariff.js'), path.join(__dirname, '..', '..', 'shared', 'usage-tariff-catalog.js')]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /['"`]no_tariff['"`]/);
  }
});

test('same model id under two providers still resolves to the matching provider (indexed lookup)', async () => {
  const base = { model_id: 'dual-model-1', cost_per_1m_output: 10, source: 'model-facts' };
  const resolver = await resolverOf([{ ...base, id: 'a:dual-model-1', provider_type: 'anthropic', cost_per_1m_input: 1 }, { ...base, id: 'o:dual-model-1', provider_type: 'openai', cost_per_1m_input: 3 }]);
  const plain = (provider) => priceAttempt(resolver, { provider, served_model: 'dual-model-1', usage: normalizeTokenUsage({ input_tokens: 1000000, output_tokens: 0 }, { shape: provider }), occurred_at: OCCURRED });
  const forOpenai = plain('openai'); const forAnthropic = plain('anthropic');
  assert.ok(forOpenai.cost_usd !== forAnthropic.cost_usd, `${forOpenai.cost_usd} vs ${forAnthropic.cost_usd}`);
});

test('a brain_fallback row is its own tariff tier and catalog source', async () => {
  const resolver = await resolverOf(ROWS);
  const priced = price(resolver, 'claude-sonnet-5-5-fallback');
  assert.equal(priced.tariff_source, 'brain_fallback');
  assert.equal(priced.unpriced_reason, null);
  assert.equal(resolver.status().catalog_source, 'brain_fallback');
  assert.equal((await resolverOf(WITHOUT_FALLBACK)).status().catalog_source, 'memda');
  const seedOnly = createCtmTariffResolver({});
  assert.equal(seedOnly.status().catalog_source, 'seed_only');
  assert.equal(createCtmTariffResolver({ seedRows: [] }).status().catalog_source, null);
});
}
test('legacy custom billing bases cannot disappear through object prototype setters', () => {
  const db = atomicDb();
  try {
    const usage = normalizeTokenUsage({ input_total: 10, output_total: 5, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' });
    const snapshot = createTariffSnapshot({ provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD', billing_basis: '__proto__',
      captured_at: '2026-01-01T00:00:00Z', effective_from: '2026-01-01T00:00:00Z', effective_to: null, source: 'fixture', source_version: 'v1',
      rates: { ordinary_input: '1', cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '2' } });
    const row = atomicAttempt('prototype-basis', 1, { provider: 'openai', served_model: 'gpt-test', served_model_source: 'response_record', usage, usage_shape: 'canonical',
      billing_dimensions: { provider_api: 'openai', billing_provider: 'openai', account_scope: 'acct', route: 'default' } });
    createAtomicUsageWriter(db).recordPricedUsageObservations({ observations: [row], priceEvidence: [{ source: row.source, sourceRecordId: row.source_record_id, sourceRevision: 1,
      view: 'original_estimate', snapshot, estimate: priceCanonicalUsage(usage, snapshot) }] });
    const totals = readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' } }).totals;
    const wire = JSON.parse(JSON.stringify(totals));
    assert.equal(Object.hasOwn(wire.money_by_currency.USD, '__proto__'), true);
    assert.equal(wire.money_by_currency.USD.__proto__.known_estimate_decimal, '0.00002');
    assert.equal(wire.known_estimate_decimal, '0.00002');
    assert.equal({}.known_estimate_decimal, undefined);
  } finally { db.close(); }
});
test('scoped read fixture: the legacy reprice correction is excluded and its prior attempt is the call', () => {
  const { db, pairS } = seedSelectionOnce();
  try {
    const read = readCanonicalUsage({ db, filters: { sessionId: 'sess-S' } });
    assert.equal(read.totals.attempts, 3);
    const legacy = read.calls.filter((call) => call.source_record_id === pairS.sourceRecordId);
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0].observation_id, pairS.prior);
    assert.equal(legacy[0].revision, 1, 'the revision-2 legacy correction never replaces its prior');
  } finally { db.close(); }
});
test('a scoped canonical read evaluates the legacy-reprice selection once per need, and never for other sessions', () => {
  const { db } = seedSelectionOnce();
  try {
    const session = countLegacyUsageCalls(db);
    readCanonicalUsage({ db, filters: { sessionId: 'sess-S' } });
    assert.ok(session.calls >= 1 && session.calls <= 2, `session scope usage_same_legacy_usage calls=${session.calls}, expected 1..2`);
    const tree = countLegacyUsageCalls(db);
    readCanonicalUsage({ db, filters: { sessionId: 'sess-S', scope: 'agent_tree', agentRunId: 'run-root' } });
    assert.ok(tree.calls >= 1 && tree.calls <= 3, `agent_tree scope usage_same_legacy_usage calls=${tree.calls}, expected 1..3`);
  } finally { db.close(); }
});
test('only projection, ancestry and auxiliary reads carry the full selection prefix', () => {
  const { db } = seedSelectionOnce();
  try {
    const count = (filters) => {
      let n = 0; const prepare = db.prepare.bind(db);
      db.prepare = (sql) => { if (String(sql).includes('legacy_price_only AS')) n++; return prepare(sql); };
      try { readCanonicalUsage({ db, filters }); } finally { db.prepare = prepare; }
      return n;
    };
    const session = count({ sessionId: 'sess-S' });
    assert.ok(session >= 1 && session <= 4, `session scope statements carrying legacy_price_only=${session}, expected 1..4`);
    const tree = count({ sessionId: 'sess-S', scope: 'agent_tree', agentRunId: 'run-root' });
    assert.ok(tree >= 1 && tree <= 5, `agent_tree scope statements carrying legacy_price_only=${tree}, expected 1..5`);
  } finally { db.close(); }
});
test('legacy reprice rows of another session never hide this session\'s attempts', () => {
  const db = atomicDb();
  try {
    createUsageStore(db).recordObservations([atomicAttempt('t3-a', 1, { session_id: 'sess-S', scope: 'inference', provider: 'anthropic', served_model: 'legacy-model', usage: { input_tokens: 10, output_tokens: 2 } })]);
    const pair = seedLegacyPair(db, 'sess-T', 't3');
    const s = readCanonicalUsage({ db, filters: { sessionId: 'sess-S' } });
    assert.equal(s.totals.attempts, 1);
    assert.deepEqual(s.calls.map((call) => call.source_record_id), ['t3-a']);
    const t = readCanonicalUsage({ db, filters: { sessionId: 'sess-T' } });
    assert.equal(t.totals.attempts, 1);
    assert.equal(t.calls[0].observation_id, pair.prior);
    assert.equal(t.calls[0].revision, 1, 'the legacy correction in T is still excluded exactly as before');
  } finally { db.close(); }
});
test('a price correction applies by its source observation, not by its own session', () => {
  const db = atomicDb();
  try {
    const writer = createAtomicUsageWriter(db);
    const usage = normalizeTokenUsage({ input_total: 10, output_total: 5, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' });
    const snapshot = createTariffSnapshot({ schema_version: 2, provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD',
      captured_at: '2026-01-01T00:00:00Z', validity: { kind: 'observed_catalog', effective_from: null, effective_to: null }, source: 'fixture', source_version: 'v1', applicability: {},
      rates: { ordinary_input: '1', cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '2' } });
    const a = atomicAttempt('t4-a', 1, { session_id: 'sess-S', attempt_id: 't4-a', provider: 'openai', served_model: 'gpt-test', served_model_source: 'response_record',
      scope: 'inference', content_generation: 1, usage_final: true, usage, usage_shape: 'canonical',
      billing_dimensions: { provider_api: 'openai', billing_provider: 'openai', account_scope: 'acct', route: 'default' }, accounting_metadata: { source_evidence_grade: 'provider_record' } });
    const first = writer.recordPricedUsageObservations({ observations: [a], priceEvidence: [{ source: a.source, sourceRecordId: a.source_record_id, sourceRevision: 1,
      view: 'original_estimate', snapshot, estimate: priceCanonicalUsage(usage, snapshot) }] });
    const id = first.dispositions[0].observationId;
    const repriced = createTariffSnapshot({ ...snapshot, rates: { ...snapshot.rates, ordinary_input: '2', generated_output: '4' }, source_version: 'v2' });
    writer.recordPricedUsageObservations({ observations: [{ ...a, event_kind: 'price_correction', price_view: 'explicit_reprice', usage_source_observation_id: id,
      expected_usage_source_observation_id: id }], priceEvidence: [{ source: a.source, sourceRecordId: a.source_record_id, sourceRevision: 1,
      view: 'explicit_reprice', snapshot: repriced, estimate: priceCanonicalUsage(usage, repriced, { view: 'explicit_reprice' }) }] });
    // The writer copies the source's session onto a correction; make the row session-less to pin that the join is by usage_source_observation_id.
    db.prepare("UPDATE usage_observations SET session_id=NULL, origin_prompt_id=NULL WHERE event_kind='price_correction'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_observations WHERE event_kind='price_correction' AND session_id IS NULL AND usage_source_observation_id=?").get(id).n, 1, 'precondition: session-less correction row');
    const read = readCanonicalUsage({ db, filters: { sessionId: 'sess-S' }, priceView: 'explicit_reprice' });
    assert.equal(read.calls.length, 1);
    assert.equal(read.calls[0].price.view, 'explicit_reprice');
    assert.equal(read.calls[0].price.amount, '0.00004');
  } finally { db.close(); }
});
test('a writable query_only handle is refused; query_only OFF reads normally', () => {
  const db = atomicDb();
  try {
    createUsageStore(db).recordObservations([atomicAttempt('t5-w', 1, { scope: 'inference', provider: 'anthropic', served_model: 'legacy-model', usage: { input_tokens: 1, output_tokens: 1 } })]);
    assert.equal(readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' } }).totals.attempts, 1);
    db.pragma('query_only = ON');
    assert.throws(() => readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' } }), (error) => error?.code === 'USAGE_CANONICAL_READ_HANDLE');
    assert.equal(db.pragma('query_only', { simple: true }), 1, 'the refusal never lowers the guard');
  } finally { db.close(); }
});
test('two consecutive reads on one connection give identical results', () => {
  const { db } = seedSelectionOnce();
  try {
    const filters = { sessionId: 'sess-S' };
    const first = readCanonicalUsage({ db, filters });
    const second = readCanonicalUsage({ db, filters });
    assert.deepEqual(second, first);
    assert.equal(db.prepare("SELECT name FROM temp.sqlite_master WHERE name='usage_canonical_sel'").all().length, 0);
  } finally { db.close(); }
});
test('usage turn attribution schema is additive, strict, idempotent, and routed to telemetry', () => {
  const db = new Database(':memory:');
  try {
    ensureUsageSchema(db);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('usage_turn_attributions','usage_turn_tasks','usage_attribution_consumer_state')").get().n,
      3, 'first ensure creates all three tables');
    ensureUsageReportingSchema(db);
    const usage = createUsageStore(db, { owner: 'ctm' });
    usage.recordObservations([{ source: 'source-a', source_record_id: 'before', revision: 1, observation_type: 'attempt', attempt_id: 'attempt-before',
      session_id: 'session-a', occurred_at: '2026-10-09T00:00:00.000Z', observed_at: '2026-10-09T00:00:00.000Z',
      usage: { input_tokens: 4, output_tokens: 2 } }]);
    const before = readCanonicalUsage({ db, filters: { sessionId: 'session-a' } });

    ensureUsageSchema(db);
    const expected = ['usage_turn_attributions', 'usage_turn_tasks', 'usage_attribution_consumer_state'];
    for (const table of expected) {
      assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name=?").get(table)?.strict, 1, `${table} is STRICT`);
    }
    assert.deepEqual(expected.map((table) => USAGE_TABLE_DOMAINS[table]), ['telemetry', 'telemetry', 'telemetry']);
    const attributionColumns = new Set(db.prepare('PRAGMA table_info(usage_turn_attributions)').all().map((row) => row.name));
    for (const column of ['owner', 'source', 'source_record_id', 'attribution_revision', 'source_revision', 'session_id', 'content_generation', 'state', 'turn_id',
      'target_session_id', 'invocation_id', 'invocation_generation', 'prompt_stable_key', 'proof_kind', 'proof_digest', 'decision_digest', 'reason', 'source_stream_id', 'source_fence', 'root_agent_session_id',
      'member_source_id', 'first_byte_start', 'first_record_at', 'source_position_key', 'conversation_epoch', 'algorithm_version', 'decided_at_ms']) {
      assert.ok(attributionColumns.has(column), `attribution column ${column}`);
    }
    const taskColumns = new Set(db.prepare('PRAGMA table_info(usage_turn_tasks)').all().map((row) => row.name));
    for (const column of ['owner', 'session_id', 'turn_id', 'prompt_stable_key', 'position_key', 'turn_kind', 'rule_task_turn_id', 'judge_task_turn_id',
      'user_task_turn_id', 'predecessor_turn_id', 'rule_source', 'rule_version', 'judge_label', 'judge_probability', 'judge_model', 'input_digest',
      'conversation_epoch', 'membership_revision', 'decided_at_ms']) assert.ok(taskColumns.has(column), `task column ${column}`);
    assert.deepEqual(db.prepare('PRAGMA table_info(usage_attribution_consumer_state)').all().map((row) => row.name),
      ['consumer', 'conversation_epoch', 'last_event_id', 'in_progress_session_id', 'after_source_key', 'updated_at_ms',
        'sweep_mode', 'sweep_after_session_id', 'sweep_target_event_id', 'invocation_revision', 'sweep_target_invocation_revision',
        'invocation_source_revision','in_progress_source_session_id']);

    const insertAttribution = db.prepare(`INSERT INTO usage_turn_attributions
      (owner,source,source_record_id,attribution_revision,source_revision,session_id,target_session_id,content_generation,state,turn_id,prompt_stable_key,proof_kind,proof_digest,decision_digest,
       source_stream_id,source_fence,root_agent_session_id,member_source_id,first_byte_start,first_record_at,source_position_key,algorithm_version,decided_at_ms)
      VALUES (@owner,@source,@source_record_id,@attribution_revision,@source_revision,@session_id,@target_session_id,@content_generation,@state,@turn_id,@prompt_stable_key,@proof_kind,@proof_digest,@decision_digest,
       @source_stream_id,@source_fence,@root_agent_session_id,@member_source_id,@first_byte_start,@first_record_at,@source_position_key,@algorithm_version,@decided_at_ms)`);
    const resolved = { owner: 'ctm', source: 'source-a', source_record_id: 'record-a', attribution_revision: 1, source_revision: 1, session_id: 'session-a', content_generation: 1,
      target_session_id: 'session-a',
      state: 'resolved', turn_id: 'turn-a', prompt_stable_key: 'stable-a', proof_kind: 'prompt_digest', proof_digest: 'proof-a', decision_digest: 'decision-a',
      source_stream_id: 'stream-a', source_fence: 'fence-a', root_agent_session_id: 'root-a', member_source_id: 'member-a', first_byte_start: 0,
      first_record_at: '2026-10-09T00:00:00.000Z', source_position_key: 'position-a', algorithm_version: 1, decided_at_ms: 1 };
    insertAttribution.run(resolved);
    const commandResolved = { ...resolved, source_record_id: 'command-only', turn_id: 'turn-compact', prompt_stable_key: null,
      proof_kind: 'source_position', decision_digest: 'decision-command-only' };
    insertAttribution.run(commandResolved);
    assert.throws(() => insertAttribution.run({ ...commandResolved, source_record_id: 'prompt-digest-null-key',
      proof_kind: 'prompt_digest', decision_digest: 'decision-prompt-digest-null-key' }), /CHECK constraint failed/);
    const pendingUnknownAnchor = { ...resolved, source_record_id: 'pending-unknown-anchor', attribution_revision: 1, content_generation: null,
      state: 'pending', turn_id: null, prompt_stable_key: null, proof_kind: 'none', proof_digest: null, decision_digest: 'decision-pending',
      source_stream_id: null, source_fence: null, root_agent_session_id: null, member_source_id: null, first_byte_start: null,
      first_record_at: null, source_position_key: null };
    insertAttribution.run(pendingUnknownAnchor);
    assert.throws(() => insertAttribution.run({ ...resolved, source_record_id: 'position-missing-anchor', proof_kind: 'source_position', source_fence: null,
      decision_digest: 'decision-position-missing-anchor' }), /CHECK constraint failed/);
    const promptDigestWithoutPosition = { ...resolved, source_record_id: 'prompt-digest-without-position', source_stream_id: null, source_fence: null,
      root_agent_session_id: null, member_source_id: null, first_byte_start: null, first_record_at: null, source_position_key: null,
      decision_digest: 'decision-prompt-digest-no-position' };
    insertAttribution.run(promptDigestWithoutPosition);
    insertAttribution.run({ ...resolved, attribution_revision: 2, decision_digest: 'decision-b' });
    insertAttribution.run({ ...resolved, attribution_revision: 3 });
    assert.throws(() => insertAttribution.run({ ...resolved, source_record_id: 'invalid-resolved', turn_id: null }), /CHECK constraint failed/);
    assert.throws(() => insertAttribution.run({ ...resolved, source_record_id: 'resolved-without-proof', proof_kind: 'none',
      decision_digest: 'decision-resolved-without-proof' }), /CHECK constraint failed/);
    assert.throws(() => insertAttribution.run({ ...resolved, source_record_id: 'invalid-state', state: 'guess' }), /CHECK constraint failed/);
    assert.throws(() => insertAttribution.run({ ...resolved, source_record_id: 'invalid-pending', state: 'pending', turn_id: 'turn-a' }), /CHECK constraint failed/);
    assert.throws(() => insertAttribution.run({ ...resolved, decision_digest: 'different-digest-same-revision' }),
      (error) => error?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY');
    assert.throws(() => db.prepare(`INSERT INTO usage_turn_tasks
      (owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,input_digest,conversation_epoch,membership_revision,decided_at_ms)
      VALUES ('ctm','session-a','turn-b','stable-b','pos-b','invalid','digest','epoch',1,1)`).run(), /CHECK constraint failed/);
    const after = readCanonicalUsage({ db, filters: { sessionId: 'session-a' } });
    assert.deepEqual(after, before, 'schema creation leaves existing usage rows and totals unchanged');
  } finally { db.close(); }
});
test('target-context migration preserves old attribution rows and copies their physical session as target', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE usage_turn_attributions (
      owner TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL, attribution_revision INTEGER NOT NULL,
      source_revision INTEGER NOT NULL CHECK(source_revision>=1), session_id TEXT NOT NULL, content_generation INTEGER,
      state TEXT NOT NULL CHECK(state IN ('resolved','pending','unresolved','revoked')), turn_id TEXT, prompt_stable_key TEXT,
      proof_kind TEXT NOT NULL CHECK(proof_kind IN ('prompt_digest','provider_turn','spawn_chain','source_position','none')),
      proof_digest TEXT, decision_digest TEXT NOT NULL, reason TEXT, source_stream_id TEXT, source_fence TEXT,
      root_agent_session_id TEXT, member_source_id TEXT, first_byte_start INTEGER, first_record_at TEXT,
      source_position_key TEXT, conversation_epoch TEXT, algorithm_version INTEGER NOT NULL, decided_at_ms INTEGER NOT NULL,
      PRIMARY KEY(owner,source,source_record_id,attribution_revision),
      CHECK((state='resolved' AND proof_kind!='none' AND content_generation IS NOT NULL AND turn_id IS NOT NULL AND proof_digest IS NOT NULL
        AND (proof_kind='source_position' OR prompt_stable_key IS NOT NULL)) OR (state!='resolved' AND turn_id IS NULL AND prompt_stable_key IS NULL AND proof_kind='none')),
      CHECK(proof_kind!='source_position' OR (source_stream_id IS NOT NULL AND source_fence IS NOT NULL AND root_agent_session_id IS NOT NULL
        AND member_source_id IS NOT NULL AND first_byte_start>=0 AND first_record_at IS NOT NULL AND source_position_key IS NOT NULL))
    ) STRICT;
    INSERT INTO usage_turn_attributions VALUES('ctm','claude_transcript','legacy-call',1,7,'physical-worker',3,'resolved','turn-7','stable-7',
      'prompt_digest','proof-7','digest-7',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'epoch-7',1,77);`);
    ensureUsageSchema(db);
    assert.deepEqual(db.prepare(`SELECT session_id,target_session_id,invocation_id,invocation_generation,source_revision,turn_id FROM usage_turn_attributions`).get(),
      { session_id: 'physical-worker', target_session_id: 'physical-worker', invocation_id: null, invocation_generation: null, source_revision: 7, turn_id: 'turn-7' });
    const pk = db.prepare('PRAGMA table_info(usage_turn_attributions)').all().filter((row) => row.pk).map((row) => [row.name,row.pk]).sort((a,b) => a[1]-b[1]);
    assert.deepEqual(pk, [['owner',1],['source',2],['source_record_id',3],['target_session_id',4],['attribution_revision',5]]);
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='usage_turn_attributions_by_turn'").get().sql;
    assert.match(index, /target_session_id, conversation_epoch, turn_id/);
  } finally { db.close(); }
});
test('effective turn selection assigns one current turn and task bucket per selected call', () => {
  const { materializeEffectiveTurnSelection } = require('@memda/shared/usage-effective-turn');
  const db = new Database(':memory:');
  try {
    ensureUsageSchema(db);
    const insertObservation = db.prepare(`INSERT INTO usage_observations
      (owner,observation_id,source_record_id,source,observation_type,revision,source_revision,event_kind,session_id,content_generation,occurred_at,observed_at,usage_json,canonical_member_observation_ids_json)
      VALUES ('ctm',?,?,?,'attempt',?,?, 'source_usage','turn-session',3,'2026-10-09T00:00:00.000Z','2026-10-09T00:00:00.000Z','{}',?)`);
    const observations = [
      ['obs-a', 'call-a', 'claude_transcript', 1, 1, null], ['obs-stale', 'call-stale', 'claude_transcript', 2, 2, null],
      ['obs-epoch', 'call-epoch', 'claude_transcript', 1, 1, null], ['obs-command', 'call-command', 'claude_transcript', 1, 1, null],
      ['obs-human', 'call-human', 'claude_transcript', 1, 1, null], ['obs-precedence', 'call-precedence', 'claude_transcript', 1, 1, null],
      ['obs-jev', 'call-jev', 'claude_transcript', 1, 1, null], ['obs-rule', 'call-rule', 'claude_transcript', 1, 1, null],
      ['obs-badhead', 'call-badhead', 'claude_transcript', 1, 1, null], ['obs-token-id', 'call-token-id', 'claude_transcript', 1, 1, null],
      ['member-one', 'member-one', 'claude_transcript', 1, 1, null], ['member-two', 'member-two', 'claude_transcript', 1, 1, null],
      ['member-three', 'member-three', 'claude_transcript', 1, 1, null], ['member-four', 'member-four', 'claude_transcript', 1, 1, null],
    ];
    for (const row of observations) insertObservation.run(row[0], row[1], row[2], row[4], row[3], row[5]);
    db.prepare("UPDATE usage_observations SET event_kind=NULL WHERE observation_id='member-four'").run();
    db.prepare(`INSERT INTO usage_observations
      (owner,observation_id,source_record_id,source,observation_type,revision,source_revision,event_kind,session_id,content_generation,occurred_at,observed_at,usage_json,accounting_metadata_json)
      VALUES ('ctm','member-four-canonical-duplicate','member-four','claude_transcript','attempt',2,2,'source_usage','turn-session',3,
       '2026-10-09T00:00:01.000Z','2026-10-09T00:00:01.000Z','{}','{\"canonical_duplicate\":true}')`).run();
    db.prepare(`INSERT INTO usage_observations
      (owner,observation_id,source_record_id,source,observation_type,revision,source_revision,event_kind,correction,session_id,content_generation,occurred_at,observed_at,usage_json)
      VALUES ('ctm','member-four-correction','member-four','claude_transcript','attempt',3,3,'price_correction',1,'turn-session',3,
       '2026-10-09T00:00:02.000Z','2026-10-09T00:00:02.000Z','{}')`).run();
    db.exec(`CREATE TEMP TABLE usage_canonical_sel (
      observation_id TEXT,source TEXT,source_record_id TEXT,source_revision INTEGER,revision INTEGER,content_generation INTEGER,session_id TEXT,
      canonical_member_observation_ids_json TEXT)`);
    const insertSelected = db.prepare('INSERT INTO temp.usage_canonical_sel VALUES (?,?,?,?,?,?,?,?)');
    const select = (id, source, record, rev, members = null) => insertSelected.run(id, source, record, rev, rev, 3, 'turn-session', members);
    select('obs-a','claude_transcript','call-a',1); select('obs-stale','claude_transcript','call-stale',1);
    select('obs-epoch','claude_transcript','call-epoch',1); select('obs-command','claude_transcript','call-command',1);
    select('obs-human','claude_transcript','call-human',1); select('obs-precedence','claude_transcript','call-precedence',1);
    select('obs-jev','claude_transcript','call-jev',1); select('obs-rule','claude_transcript','call-rule',1);
    select('obs-badhead','claude_transcript','call-badhead',1); select('obs-token-id','claude_transcript','call-token-id',1);
    select('merged-agree','usage_canonical','merged-agree',1,JSON.stringify(['member-one','member-four']));
    select('merged-conflict','usage_canonical','merged-conflict',1,JSON.stringify(['member-one','member-three']));
    select('merged-malformed','usage_canonical','merged-malformed',1,'{bad');
    select('merged-missing','usage_canonical','merged-missing',1,JSON.stringify(['gone-observation']));

    const insertAttr = db.prepare(`INSERT INTO usage_turn_attributions
      (owner,source,source_record_id,attribution_revision,source_revision,session_id,target_session_id,content_generation,state,turn_id,prompt_stable_key,proof_kind,proof_digest,decision_digest,conversation_epoch,algorithm_version,decided_at_ms)
      VALUES ('ctm',?,?,?,?,'turn-session','turn-session',3,'resolved',?,?,'prompt_digest','proof','decision',?,1,1)`);
    const attr = (source, record, revision, sourceRevision, turn, stable, epoch='epoch-1') => insertAttr.run(source,record,revision,sourceRevision,turn,stable,epoch);
    attr('claude_transcript','call-a',1,1,'turn-a','stable-a');
    attr('claude_transcript','call-stale',1,2,'turn-stale','stable-stale');
    attr('claude_transcript','call-epoch',1,1,'turn-epoch','stable-epoch','old-epoch');
    attr('claude_transcript','call-command',1,1,'turn-command','stable-command');
    attr('claude_transcript','call-human',1,1,'turn-human','stable-human');
    attr('claude_transcript','call-precedence',1,1,'turn-precedence','stable-precedence');
    attr('claude_transcript','call-jev',1,1,'turn-jev','stable-jev');
    attr('claude_transcript','call-rule',1,1,'turn-rule','stable-rule');
    attr('claude_transcript','call-badhead',1,1,'turn-badhead','stable-badhead');
    attr('claude_transcript','call-token-id',1,1,'session_commands','stable-token-id');
    for (const [record,turn,stable] of [['member-one','turn-merged','stable-merged'],['member-two','turn-merged','stable-merged'],
      ['member-three','turn-other','stable-other'],['member-four','turn-merged','stable-merged']]) attr('claude_transcript',record,1,1,turn,stable);

    const insertTask = db.prepare(`INSERT INTO usage_turn_tasks
      (owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,rule_task_turn_id,judge_task_turn_id,user_task_turn_id,input_digest,conversation_epoch,membership_revision)
      VALUES ('ctm','turn-session',?,?,? ,?,?,?,?,?,'epoch-1',1)`);
    const task = (turn, kind='human', rule=null, judge=null, user=null, positionKey=turn) => insertTask.run(turn, `stable-${turn}`, positionKey, kind, rule, judge, user, `digest-${turn}`);
    task('turn-a'); task('turn-stale'); task('turn-epoch'); task('turn-command','clear'); task('turn-human');
    task('turn-precedence','human','rule-head','jev-head','user-head','020');
    task('turn-jev','human','rule-head','jev-head',null,'021'); task('turn-rule','human','rule-head',null,null,'022');
    task('turn-badhead','human','turn-command',null,'turn-command'); task('session_commands');
    task('rule-head','human',null,null,null,'001'); task('jev-head','human',null,null,null,'002');
    task('user-head','human',null,null,null,'003'); task('turn-merged'); task('turn-other');
    attr('claude_transcript','call-a',2,1,'turn-a','stable-a'); // newest revision remains valid

    const resultTable = materializeEffectiveTurnSelection(db,{owner:'ctm',sessionId:'turn-session',conversationEpoch:'epoch-1',grouping:'jev'});
    assert.equal(resultTable,'temp.usage_effective_turn_sel');
    assert.deepEqual(db.prepare('PRAGMA temp.table_info(usage_effective_turn_sel)').all().map((row) => row.name),
      [...db.prepare('PRAGMA temp.table_info(usage_canonical_sel)').all().map((row) => row.name),
        'effective_turn_id','effective_prompt_stable_key','effective_task_id','turn_bucket','attribution_proof_kind'],
      'projection copies selected columns and adds only its five ownership fields');
    assert.throws(() => materializeEffectiveTurnSelection(db,{owner:'bad',sessionId:'turn-session',conversationEpoch:'epoch-1'}), /invalid owner/);
    assert.throws(() => materializeEffectiveTurnSelection(db,{sessionId:'turn-session',conversationEpoch:'epoch-1',grouping:'other'}), /invalid grouping/);
    const rows = db.prepare('SELECT observation_id,effective_turn_id,effective_prompt_stable_key,effective_task_id,turn_bucket,attribution_proof_kind FROM temp.usage_effective_turn_sel ORDER BY observation_id').all();
    assert.equal(rows.length,14,'one output row per selected call');
    assert.equal(new Set(rows.map((row) => row.observation_id)).size,14,'selected token rows are not duplicated');
    const byId = Object.fromEntries(rows.map((row) => [row.observation_id,row]));
    assert.deepEqual([byId['obs-a'].effective_turn_id,byId['obs-a'].turn_bucket],['turn-a','task']);
    assert.equal(byId['obs-stale'].turn_bucket,'no_turn_link');
    assert.equal(byId['obs-epoch'].turn_bucket,'no_turn_link');
    assert.deepEqual([byId['obs-command'].effective_task_id,byId['obs-command'].turn_bucket],['session_commands','session_commands']);
    assert.deepEqual([byId['obs-human'].effective_task_id,byId['obs-human'].turn_bucket],['turn-human','task'],'a human call without a task row uses a provisional own-turn task');
    assert.equal(byId['obs-precedence'].effective_task_id,'user-head','valid user head wins');
    assert.equal(byId['obs-jev'].effective_task_id,'jev-head','jev head wins over the rule head in jev mode');
    assert.equal(byId['obs-rule'].effective_task_id,'rule-head','rule head is used when no user or jev head applies');
    assert.equal(byId['obs-badhead'].effective_task_id,'turn-badhead','an override pointing at a command turn is rejected');
    assert.deepEqual([byId['obs-token-id'].effective_task_id,byId['obs-token-id'].turn_bucket],['session_commands','task'],
      'a human task id equal to the command bucket token remains a task');
    assert.equal(byId['merged-agree'].effective_turn_id,'turn-merged');
    assert.equal(byId['merged-agree'].effective_task_id,'turn-merged',
      'legacy NULL event_kind remains current when newer canonical duplicates and corrections are excluded');
    assert.equal(byId['merged-conflict'].turn_bucket,'no_turn_link');
    assert.equal(byId['merged-malformed'].turn_bucket,'no_turn_link');
    assert.equal(byId['merged-missing'].turn_bucket,'no_turn_link');
    assert.equal(rows.filter((row) => row.turn_bucket==='task').length + rows.filter((row) => row.turn_bucket==='session_commands').length + rows.filter((row) => row.turn_bucket==='no_turn_link').length,14,
      'every selected call belongs to exactly one task, command, or unknown bucket');
    materializeEffectiveTurnSelection(db,{owner:'ctm',sessionId:'turn-session',conversationEpoch:'epoch-1',grouping:'heuristics'});
    assert.equal(db.prepare("SELECT effective_task_id FROM temp.usage_effective_turn_sel WHERE observation_id='obs-jev'").get().effective_task_id,'rule-head',
      'rule head wins when grouping is not jev');
  } finally { db.close(); }
});
test('effective turn selection fails soft when optional attribution tables are absent', () => {
  const { materializeEffectiveTurnSelection } = require('@memda/shared/usage-effective-turn');
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TEMP TABLE usage_canonical_sel (observation_id TEXT,source TEXT,source_record_id TEXT,source_revision INTEGER,revision INTEGER,content_generation INTEGER,session_id TEXT,canonical_member_observation_ids_json TEXT); INSERT INTO temp.usage_canonical_sel VALUES ('legacy-call','legacy','legacy-call',1,1,1,'legacy-session',NULL)");
    materializeEffectiveTurnSelection(db,{sessionId:'legacy-session',conversationEpoch:'legacy-epoch'});
    assert.deepEqual(db.prepare('SELECT observation_id,effective_turn_id,effective_prompt_stable_key,effective_task_id,turn_bucket FROM temp.usage_effective_turn_sel').get(),
      { observation_id:'legacy-call',effective_turn_id:null,effective_prompt_stable_key:null,effective_task_id:'unknown',turn_bucket:'no_turn_link' });
  } finally { db.close(); }
});
test('canonical usage projects bounded effective turns without changing legacy totals', () => {
  const db = atomicDb();
  try {
    const writer = createAtomicUsageWriter(db);
    const make = (id, source, extra = {}) => atomicAttempt(id, 1, { source, source_revision: 1, content_generation: 3,
      session_id: 'turn-session', scope: 'inference', provider: 'anthropic', served_model: 'Fable', served_model_source: 'response_record',
      billing_dimensions: { provider_api: 'anthropic', billing_provider: 'anthropic', account_scope: 'acct', route: 'standard' },
      cost_usd: 0.25, usage_shape: 'canonical', usage: { input_total: 10, output_total: 2, cache_read_input: 0, cache_write_input: 0 }, ...extra });
    const receipt = writer.recordPricedUsageObservations({ observations: [
      make('turn-a','claude_transcript',{ served_model: 'claude-fable-5-1', billing_dimensions: null }), make('turn-nested','claude_transcript',{ agent_role: 'subagent', agent_run_id: 'nested-run', parent_agent_run_id: 'root-run' }),
      make('turn-b','claude_transcript',{ served_model: 'claude-fable-5-1', billing_dimensions: null }), make('turn-unknown','codex_rollout'), make('turn-stale','claude_transcript'),
      make('turn-command','claude_transcript'),
      make('merge-a','claude_transcript',{ provider_request_id: 'merge-request' }),
      make('merge-b','claude_transcript',{ provider_request_id: 'merge-request' }),
    ], checkpoints: [], priceEvidence: [
      { ...atomicPriceEvidence('turn-a'), source: 'claude_transcript' },
      { ...atomicPriceEvidence('turn-b'), source: 'claude_transcript' },
    ] });
    db.prepare("UPDATE usage_observations SET cost_usd=0.25 WHERE owner='ctm' AND session_id='turn-session' AND source_record_id IN ('turn-a','turn-nested','turn-b','turn-command')").run();
    const a = receipt.dispositions.find((row) => row.sourceRecordId === 'turn-a').observationId;
    const command = receipt.dispositions.find((row) => row.sourceRecordId === 'turn-command').observationId;
    writer.recordPricedUsageObservations({ observations: [], checkpoints: [], priceEvidence: [],
      callLinks: [{ local_observation_id: receipt.dispositions.find((row) => row.sourceRecordId === 'merge-a').observationId,
        equivalent_observation_id: receipt.dispositions.find((row) => row.sourceRecordId === 'merge-b').observationId, proof_kind: 'provider_request_id' }] });
    const decisions = [
      ['turn-a','turn-a','stable-a','epoch-1'], ['turn-nested','turn-a','stable-a','epoch-1'], ['turn-b','turn-b','stable-b','epoch-1'],
      ['turn-stale','turn-stale','stable-stale','old-epoch'], ['turn-command','turn-command','stable-command','epoch-1'],
      ['merge-a','turn-merge','stable-merge','epoch-1'], ['merge-b','turn-merge','stable-merge','epoch-1'],
    ];
    const putAttribution = db.prepare(`INSERT INTO usage_turn_attributions
      (owner,source,source_record_id,attribution_revision,source_revision,session_id,target_session_id,content_generation,state,turn_id,prompt_stable_key,
       proof_kind,proof_digest,decision_digest,conversation_epoch,algorithm_version,decided_at_ms)
      VALUES ('ctm','claude_transcript',?,1,1,'turn-session','turn-session',3,'resolved',?,?, 'prompt_digest','proof','decision',?,1,1)`);
    for (const [record,turn,key,epoch] of decisions) putAttribution.run(record,turn,key,epoch);
    db.prepare(`INSERT INTO usage_turn_tasks(owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,rule_task_turn_id,input_digest,conversation_epoch,membership_revision)
      VALUES ('ctm','turn-session','turn-a','stable-a','01','human','turn-a','digest','epoch-1',1),
      ('ctm','turn-session','turn-command','stable-command','02','clear',NULL,'digest','epoch-1',1),
       ('ctm','turn-session','turn-b','stable-b','03','human','turn-b','digest','epoch-1',1),
       ('ctm','turn-session','turn-merge','stable-merge','04','human','turn-merge','digest','epoch-1',1)`).run();
    markTaskMappingCoverageComplete(db, 'epoch-1');
    const filters = { sessionId: 'turn-session' };
    const legacy = readCanonicalUsage({ db, filters });
    assert.equal(legacy.calls.length, 7, 'physical pair is one canonical call');
    assert.equal(legacy.totals.attempts, 7);
    assert.equal(legacy.totals.input_total, 70);
    const projected = readCanonicalUsage({ db, filters, conversationEpoch: 'epoch-1' });
    assert.deepEqual(projected.totals, legacy.totals);
    assert.equal(projected.calls.length, legacy.calls.length);
    assert.equal(new Set(projected.calls.map((call) => call.canonical_call_id)).size, legacy.calls.length);
    const bySource = Object.fromEntries(projected.calls.map((call) => [call.source_record_id,call]));
    const merged = projected.calls.find((call) => call.source === 'usage_canonical');
    assert.deepEqual([bySource['turn-a'].effective_turn_id,bySource['turn-a'].effective_prompt_stable_key,bySource['turn-a'].effective_task_id,bySource['turn-a'].turn_bucket,bySource['turn-a'].attribution_proof_kind],
      ['turn-a','stable-a','turn-a','task','prompt_digest']);
    assert.deepEqual([bySource['turn-unknown'].effective_turn_id,bySource['turn-unknown'].effective_task_id,bySource['turn-unknown'].turn_bucket],
      [null,'unknown','no_turn_link']);
    assert.deepEqual([bySource['turn-stale'].effective_turn_id,bySource['turn-stale'].effective_task_id,bySource['turn-stale'].turn_bucket],
      [null,'unknown','no_turn_link'], 'a stale epoch never reuses a prior turn');
    assert.deepEqual([bySource['turn-command'].effective_task_id,bySource['turn-command'].turn_bucket],['session_commands','session_commands']);
    assert.deepEqual([merged.effective_turn_id,merged.effective_prompt_stable_key,merged.effective_task_id,merged.turn_bucket,merged.attribution_proof_kind],
      ['turn-merge','stable-merge','turn-merge','task','canonical_members']);
    assert.equal(projected.calls.find((call) => call.observation_id === a).usage.input_total, 10);
    assert.equal(projected.calls.some((call) => call.observation_id === command), true);
    const turnScope = readCanonicalUsage({ db, filters: { sessionId: 'turn-session', scope: 'turn_tree', turnId: 'turn-a' }, conversationEpoch: 'epoch-1' });
    assert.deepEqual(turnScope.calls.map((call) => call.source_record_id).sort(), ['turn-a','turn-nested']);
    assert.deepEqual(turnScope.calls.map((call) => call.canonical_call_id).sort(), [bySource['turn-a'].canonical_call_id,bySource['turn-nested'].canonical_call_id].sort());
    assert.equal(turnScope.totals.attempts, 2);
    assert.equal(turnScope.totals.input_total, 20);
    assert.equal(turnScope.totals.legacy_real_subtotal, '0.25');
    const taskScope = readCanonicalUsage({ db, filters: { sessionId: 'turn-session', scope: 'task_tree', taskId: 'turn-a' }, conversationEpoch: 'epoch-1' });
    assert.deepEqual(taskScope.calls.map((call) => call.source_record_id).sort(), ['turn-a','turn-nested']);
    assert.deepEqual(taskScope.calls.map((call) => call.canonical_call_id).sort(), [bySource['turn-a'].canonical_call_id,bySource['turn-nested'].canonical_call_id].sort());
    assert.equal(taskScope.totals.attempts, 2);
    assert.equal(taskScope.totals.input_total, 20);
    assert.equal(taskScope.totals.legacy_real_subtotal, '0.25');
    const selectedEstimate = atomicPriceEvidence('turn-a').estimate.known_estimate_decimal;
    const outsideEstimate = atomicPriceEvidence('turn-b').estimate.known_estimate_decimal;
    const { decimalAdd } = require('@memda/shared/usage-pricing');
    const scopedUsd = Object.values(taskScope.totals.money_by_currency.USD).find((bucket) => bucket.priced_attempts > 0);
    const sessionUsd = Object.values(projected.totals.money_by_currency.USD).find((bucket) => bucket.priced_attempts > 0);
    assert.equal(scopedUsd.known_estimate_decimal, selectedEstimate, 'task money includes the selected call price exactly once');
    assert.equal(sessionUsd.known_estimate_decimal, decimalAdd(selectedEstimate, outsideEstimate), 'session money also includes the outside task price exactly once');
    assert.equal(scopedUsd.priced_attempts, 1);
    assert.equal(sessionUsd.priced_attempts, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM temp.sqlite_master WHERE name='usage_canonical_scope_sel'").get().n, 0,
      'the scoped TEMP relation is removed after a successful read');
    const taskPage = readCanonicalUsage({ db, filters: { sessionId: 'turn-session', scope: 'task_tree', taskId: 'turn-a' }, conversationEpoch: 'epoch-1', limit: 1 });
    assert.equal(taskPage.has_more, true);
    const taskPage2 = readCanonicalUsage({ db, filters: { sessionId: 'turn-session', scope: 'task_tree', taskId: 'turn-a' }, conversationEpoch: 'epoch-1', limit: 1, after: taskPage.next_key });
    assert.equal(taskPage2.has_more, false);
    assert.equal(taskPage.calls[0].canonical_call_id === taskPage2.calls[0].canonical_call_id, false);
    assert.throws(() => readCanonicalUsage({ db, filters: { sessionId: 'turn-session', scope: 'turn_tree', turnId: 'turn-a' } }), /conversationEpoch/);
    assert.equal(readCanonicalUsage({ db, filters: { sessionId: 'turn-session', scope: 'turn_tree', turnId: 'turn-a' }, conversationEpoch: 'stale-epoch' }).totals.attempts, 0,
      'a stale epoch yields no effective-turn matches');
    assert.deepEqual(readCanonicalUsage({ db, filters: { sessionId: 'turn-session', scope: 'task_tree', taskId: 'turn-a' } }).calls.map((call) => call.source_record_id), [],
      'epoch-free task scope keeps its legacy prompt task semantics');
    assert.equal(projected.byTurn.reduce((n, group) => n + group.attempts, 0), projected.totals.attempts);
    assert.equal(projected.byEffectiveTask.reduce((n, group) => n + group.attempts, 0), projected.totals.attempts);
    assert.equal(projected.byEffectiveTask.reduce((n, group) => n + group.input_total, 0), projected.totals.input_total);
    assert.equal(projected.byEffectiveTask.reduce((n, group) => n + group.output_total, 0), projected.totals.output_total);
    assert.deepEqual(projected.byEffectiveTask.map((group) => group.turnBucket).sort(), ['no_turn_link','session_commands','task','task','task']);
    assert.equal(db.prepare("SELECT count(*) n FROM temp.sqlite_master WHERE name IN ('usage_canonical_sel','usage_effective_turn_sel')").get().n, 0);
    assert.equal(Object.hasOwn(legacy.calls[0], 'effective_turn_id'), false, 'epoch-free response keeps its legacy call shape');
  } finally { db.close(); }
});
test('execution pages keep same-model siblings distinct and conserve prior, current, and future children', () => {
  const db = atomicDb();
  try {
    const usage = createUsageStore(db);
    const rows = ['A','B'].map((suffix,index) => ({ source: 'claude_transcript', source_record_id: `exec-call-${suffix}`, source_revision: 1,
      event_kind: 'source_usage', observation_type: 'attempt', attempt_id: `exec-attempt-${suffix}`, session_id: 'exec-session', content_generation: 1,
      origin_prompt_id: 'turn-exec', agent_run_id: `worker:${suffix}`, invocation_id: `invoke-${suffix}`, agent_role: 'delegated', role_source: 'tool_result',
      provider: 'anthropic', served_model: 'sonnet-same', served_model_source: 'response_record',
      occurred_at: `2026-10-11T00:00:0${index}.000Z`, observed_at: `2026-10-11T00:00:0${index}.000Z`, usage: { input_total: 5, output_total: 2 } }));
    usage.recordObservations(rows);
    db.prepare(`INSERT INTO usage_turn_tasks(owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,rule_task_turn_id,input_digest,conversation_epoch,membership_revision)
      VALUES('ctm','exec-session','turn-exec','stable-exec','01','human','turn-exec','digest','epoch-exec',1)`).run();
    const attribution = attributionWriter(db);
    for (const row of rows) attribution.record({ decisions: [{ source: row.source, sourceRecordId: row.source_record_id, sessionId: 'exec-session',
      targetSessionId: 'exec-session', contentGeneration: 1, anchor: { source: row.source, sourceRecordId: row.source_record_id, ctmSessionId: 'exec-session' },
      result: { state: 'resolved', turnId: 'turn-exec', promptStableKey: 'stable-exec', proofKind: 'prompt_digest', proofDigest: `proof-${row.source_record_id}`,
        reason: null, conversationEpoch: 'epoch-exec', algorithmVersion: 1 } }] });
    const baseFilters = { sessionId: 'exec-session', scope: 'task_tree', taskId: 'turn-exec' };
    const first = readCanonicalUsage({ db, filters: baseFilters, conversationEpoch: 'epoch-exec', executionPage: { parentKey: null, limit: 1 } });
    const breakdown = first.execution_breakdown;
    assert.equal(first.task_mapping_coverage.retirement_ready,false,
      'explicit schema-2 task detail uses current target proofs without waiting for the legacy summary retirement receipt');
    assert.equal(breakdown.version, 1);
    assert.equal(breakdown.totals.attempts, 2);
    assert.equal(breakdown.nodes.length, 1);
    assert.equal(breakdown.nodes[0].models[0].modelId, 'sonnet-same');
    assert.deepEqual(breakdown.totals.tokens.coverage.input_total, { reportedCalls: 2, applicableMissingCalls: 0, notApplicableCalls: 0, unknownApplicabilityCalls: 0 });
    assert.deepEqual(breakdown.totals.tokens.coverage.cache_read_input, { reportedCalls: 0, applicableMissingCalls: 0, notApplicableCalls: 0, unknownApplicabilityCalls: 2 });
    assert.equal(breakdown.childPopulation.subtree.attempts, 2);
    assert.equal(breakdown.page.hasMore, true);
    const second = readCanonicalUsage({ db, filters: baseFilters, conversationEpoch: 'epoch-exec', executionPage: {
      parentKey: null, limit: 1, after: breakdown.page.nextCursor } }).execution_breakdown;
    assert.equal(second.nodes.length, 1);
    assert.notEqual(second.nodes[0].executionKey, breakdown.nodes[0].executionKey);
    assert.notEqual(second.nodes[0].models[0].modelGroupKey, breakdown.nodes[0].models[0].modelGroupKey,
      'identical model and provider identities remain scoped to distinct executions');
    assert.equal(second.page.before.nodeCount, 1);
    assert.equal(second.remainder.nodeCount, 0);
    assert.equal(second.page.hasMore, false);
    assert.equal(second.coverage.conservation.all, true);
    const executionFiltered = readCanonicalUsage({ db, filters: { ...baseFilters, executionKey: breakdown.nodes[0].executionKey },
      conversationEpoch: 'epoch-exec', executionPage: { parentKey: null, limit: 1 } }).execution_breakdown;
    assert.equal(executionFiltered.totals.attempts, 1, 'execution selector intersects turn scope');
    const modelFiltered = readCanonicalUsage({ db, filters: { ...baseFilters, modelGroupKey: breakdown.nodes[0].models[0].modelGroupKey },
      conversationEpoch: 'epoch-exec', executionPage: { parentKey: null, limit: 1 } }).execution_breakdown;
    assert.equal(modelFiltered.totals.attempts, 1, 'model selector intersects turn and execution scope');
    assert.throws(() => readCanonicalUsage({ db, filters: { ...baseFilters, executionKey: 'f'.repeat(64) },
      conversationEpoch: 'epoch-exec', executionPage: { parentKey: null, limit: 1 } }), { code: 'USAGE_EXECUTION_SELECTOR_SCOPE' });
  } finally { db.close(); }
});
test('exact current native agent-run ancestors appear as zero-direct-usage structural execution nodes', () => {
  const db=atomicDb();
  try {
    const usage=createUsageStore(db);
    usage.recordObservations([
      {source:'claude_transcript',source_record_id:'native-tree-root',source_revision:1,event_kind:'source_usage',observation_type:'agent_run',
        session_id:'native-tree-session',agent_run_id:'claude:root',parent_agent_run_id:null,provider:'anthropic',agent_role:'primary',role_source:'member_kind',
        content_generation:4,accounting_metadata:{member_kind:'main'},occurred_at:'2026-10-11T00:00:00.000Z',observed_at:'2026-10-11T00:00:00.000Z'},
      {source:'claude_transcript',source_record_id:'native-tree-mid',source_revision:1,event_kind:'source_usage',observation_type:'agent_run',
        session_id:'native-tree-session',agent_run_id:'claude:mid',parent_agent_run_id:'claude:root',provider:'anthropic',agent_role:'delegated',role_source:'member_kind',
        content_generation:4,accounting_metadata:{member_kind:'subagent'},occurred_at:'2026-10-11T00:00:01.000Z',observed_at:'2026-10-11T00:00:01.000Z'},
      {source:'claude_transcript',source_record_id:'native-tree-leaf-run',source_revision:1,event_kind:'source_usage',observation_type:'agent_run',
        session_id:'native-tree-session',agent_run_id:'claude:leaf',parent_agent_run_id:'claude:mid',provider:'anthropic',agent_role:'delegated',role_source:'member_kind',
        content_generation:4,accounting_metadata:{member_kind:'subagent'},occurred_at:'2026-10-11T00:00:02.000Z',observed_at:'2026-10-11T00:00:02.000Z'},
      {source:'claude_transcript',source_record_id:'native-tree-call',source_revision:1,event_kind:'source_usage',observation_type:'attempt',
        attempt_id:'native-tree-attempt',session_id:'native-tree-session',content_generation:4,origin_prompt_id:'native-tree-prompt',
        agent_run_id:'claude:leaf',parent_agent_run_id:'claude:mid',provider:'anthropic',served_model:'claude-sonnet-5-5',served_model_source:'response_record',
        occurred_at:'2026-10-11T00:00:03.000Z',observed_at:'2026-10-11T00:00:03.000Z',usage:{input_total:3,output_total:1}},
    ]);
    db.prepare(`INSERT INTO usage_turn_tasks(owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,rule_task_turn_id,input_digest,conversation_epoch,membership_revision)
      VALUES('ctm','native-tree-session','native-tree-turn','native-tree-key','01','human','native-tree-turn','digest','native-tree-epoch',1)`).run();
    attributionWriter(db).record({decisions:[{source:'claude_transcript',sourceRecordId:'native-tree-call',sessionId:'native-tree-session',
      targetSessionId:'native-tree-session',contentGeneration:4,anchor:{source:'claude_transcript',sourceRecordId:'native-tree-call',
        ctmSessionId:'native-tree-session',contentGeneration:4},result:{state:'resolved',turnId:'native-tree-turn',promptStableKey:'native-tree-key',
        proofKind:'prompt_digest',proofDigest:'native-tree-proof',conversationEpoch:'native-tree-epoch',algorithmVersion:1}}]});
    const filters={sessionId:'native-tree-session',scope:'turn_tree',turnId:'native-tree-turn'};
    const tree=readCanonicalUsage({db,filters,conversationEpoch:'native-tree-epoch',executionPage:{parentKey:null,limit:10}}).execution_breakdown;
    assert.equal(tree.nodes.length,1);
    const root=tree.nodes[0];
    assert.equal(root.runId,'claude:root');
    assert.equal(root.direct.attempts,0);
    const mids=readCanonicalUsage({db,filters,conversationEpoch:'native-tree-epoch',executionPage:{parentKey:root.executionKey,limit:10}}).execution_breakdown;
    assert.equal(mids.nodes.length,1);
    const mid=mids.nodes[0];
    assert.equal(mid.runId,'claude:mid');
    assert.equal(mid.parentEvidence,'exact');
    assert.equal(mid.direct.attempts,0);
    assert.equal(mid.direct.input_total,0);
    const leaves=readCanonicalUsage({db,filters,conversationEpoch:'native-tree-epoch',executionPage:{parentKey:mid.executionKey,limit:10}}).execution_breakdown;
    assert.equal(leaves.nodes.length,1);
    assert.equal(leaves.nodes[0].runId,'claude:leaf');
    assert.equal(leaves.nodes[0].parentEvidence,'exact');
    assert.equal(leaves.nodes[0].direct.attempts,1);
    assert.equal(root.subtree.attempts,1);
    assert.equal(root.hasChildren,true);

    usage.recordObservations(['a','b','c'].map((suffix)=>({source:'claude_transcript',source_record_id:`native-tree-mid-${suffix}`,source_revision:1,
      event_kind:'source_usage',observation_type:'agent_run',session_id:'native-tree-session',agent_run_id:'claude:mid',
      parent_agent_run_id:'claude:root',provider:'anthropic',agent_role:'delegated',role_source:'member_kind',content_generation:4,
      accounting_metadata:{member_kind:'subagent'},occurred_at:'2026-10-11T00:00:04.000Z',observed_at:'2026-10-11T00:00:04.000Z'})));
    usage.recordObservations([{source:'claude_transcript',source_record_id:'native-tree-mid-z-conflict',source_revision:1,event_kind:'source_usage',
      observation_type:'agent_run',session_id:'native-tree-session',agent_run_id:'claude:mid',parent_agent_run_id:'claude:other',provider:'anthropic',
      agent_role:'delegated',role_source:'member_kind',content_generation:4,accounting_metadata:{member_kind:'subagent'},
      occurred_at:'2026-10-11T00:00:05.000Z',observed_at:'2026-10-11T00:00:05.000Z'}]);
    let conservative=readCanonicalUsage({db,filters,conversationEpoch:'native-tree-epoch',executionPage:{parentKey:null,limit:10}}).execution_breakdown;
    assert.equal(conservative.nodes.length,1);
    assert.equal(conservative.nodes[0].runId,'claude:leaf');
    assert.equal(conservative.totals.attempts,1);
    assert.equal(conservative.childPopulation.subtree.attempts,1);
    assert.equal(conservative.coverage.conservation.all,true);
    assert.equal(conservative.nodes[0].parentEvidence,'unknown','conflicting exact run-parent records do not invent a structural parent');
    db.prepare("UPDATE usage_observations SET correction=1 WHERE source_record_id='native-tree-mid-z-conflict'").run();
    usage.recordObservations([{source:'claude_transcript',source_record_id:'native-tree-mid',source_revision:2,event_kind:'source_usage',
      observation_type:'agent_run',session_id:'native-tree-session',agent_run_id:'claude:mid',parent_agent_run_id:'claude:root',provider:'anthropic',
      agent_role:'delegated',role_source:'member_kind',content_generation:5,accounting_metadata:{member_kind:'subagent'},
      occurred_at:'2026-10-11T00:00:05.000Z',observed_at:'2026-10-11T00:00:05.000Z'}]);
    conservative=readCanonicalUsage({db,filters,conversationEpoch:'native-tree-epoch',executionPage:{parentKey:null,limit:10}}).execution_breakdown;
    assert.equal(conservative.nodes.length,1);
    assert.equal(conservative.nodes[0].parentEvidence,'unknown','a current parent from another source generation is not admitted');
  } finally {db.close();}
});
test('execution keyset reaches all 1001 runs and caps displayed model groups globally with per-run remainder', () => {
  const db = atomicDb();
  try {
    const usage = createUsageStore(db);
    const attribution = attributionWriter(db);
    const rows = Array.from({ length: 1001 }, (_, index) => ({
      source: 'claude_transcript', source_record_id: `exec-large-${String(index).padStart(4,'0')}`, source_revision: 1,
      event_kind: 'source_usage', observation_type: 'attempt', attempt_id: `exec-large-attempt-${index}`,
      session_id: 'exec-large-session', content_generation: 1, origin_prompt_id: 'turn-large',
      agent_run_id: `worker:large-${index}`, invocation_id: `invoke-large-${index}`, agent_role: 'delegated', role_source: 'tool_result',
      provider: 'anthropic', served_model: `model-${String(index).padStart(4,'0')}`, served_model_source: 'response_record',
      occurred_at: '2026-10-11T00:00:00.000Z', observed_at: '2026-10-11T00:00:00.000Z', usage: { input_total: 1, output_total: 0 },
    }));
    rows.push({ ...rows[1000], source_record_id: 'exec-large-mixed-model', attempt_id: 'exec-large-mixed-model-attempt',
      served_model: 'model-mixed-lead', usage: { input_total: 2, output_total: 0 } });
    for (let offset = 0; offset < rows.length; offset += 500) usage.recordObservations(rows.slice(offset, offset + 500));
    db.prepare(`INSERT INTO usage_turn_tasks(owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,rule_task_turn_id,input_digest,conversation_epoch,membership_revision)
      VALUES('ctm','exec-large-session','turn-large','stable-large','01','human','turn-large','digest','epoch-large',1)`).run();
    for (let offset = 0; offset < rows.length; offset += 500) attribution.record({ decisions: rows.slice(offset, offset + 500).map((row) => ({
      source: row.source, sourceRecordId: row.source_record_id, sessionId: 'exec-large-session', targetSessionId: 'exec-large-session', contentGeneration: 1,
      anchor: { source: row.source, sourceRecordId: row.source_record_id, ctmSessionId: 'exec-large-session' },
      result: { state: 'resolved', turnId: 'turn-large', promptStableKey: 'stable-large', proofKind: 'prompt_digest',
        proofDigest: `proof-${row.source_record_id}`, reason: null, conversationEpoch: 'epoch-large', algorithmVersion: 1 } })) });
    const filters = { sessionId: 'exec-large-session', scope: 'task_tree', taskId: 'turn-large' };
    let after = null; const pages = []; let guard = 0;
    do {
      const breakdown = readCanonicalUsage({ db, filters, conversationEpoch: 'epoch-large',
        executionPage: { parentKey: null, limit: 500, after } }).execution_breakdown;
      pages.push(breakdown);
      after = breakdown.page.nextCursor;
      assert.ok(++guard <= 3, 'bounded keyset reaches the final page');
    } while (pages.at(-1).page.hasMore);
    assert.deepEqual(pages.map((page) => page.nodes.length), [500, 500, 1]);
    assert.equal(pages.at(-1).page.hasMore, false);
    assert.equal(pages.at(-1).childPopulation.nodeCount, 1001);
    const displayed = pages.flatMap((page) => page.nodes.flatMap((node) => node.models));
    assert.equal(displayed.length, 1000, 'at most 1000 model groups are displayed across the full execution population');
    const remainders = pages.flatMap((page) => page.nodes.filter((node) => node.modelsRemainder).map((node) => node.modelsRemainder));
    assert.equal(pages.flatMap((page) => page.nodes).find((node) => node.runId === 'worker:large-1000').modelGroupCount, 2,
      'multiple served models for one lead execution remain two model groups under one execution node');
    assert.equal(remainders.reduce((sum, row) => sum + row.attempts, 0), 2,
      'omitted groups are aggregated only into their owning execution remainders');
    assert.equal(pages[0].totals.attempts, 1002);
    assert.equal(pages.at(-1).coverage.conservation.all, true);
  } finally { db.close(); }
});
test('cyclic and deep execution edges are cut at explicit roots without losing measures', () => {
  const db = atomicDb();
  try {
    const usage = createUsageStore(db);
    const attribution = attributionWriter(db);
    const runIds = ['worker:cycle-A','worker:cycle-B', ...Array.from({ length: 10 }, (_, i) => `worker:deep-${i}`)];
    const rows = runIds.map((runId, index) => ({ source: 'claude_transcript', source_record_id: `exec-edge-${index}`, source_revision: 1,
      event_kind: 'source_usage', observation_type: 'attempt', attempt_id: `exec-edge-attempt-${index}`, session_id: 'exec-edge-session',
      content_generation: 1, origin_prompt_id: 'turn-edge', agent_run_id: runId, invocation_id: `invoke-edge-${index}`,
      parent_agent_run_id: index === 0 ? 'worker:cycle-B' : index === 1 ? 'worker:cycle-A' : index > 2 ? `worker:deep-${index - 3}` : null,
      agent_role: 'delegated', role_source: 'tool_result', provider: 'anthropic', served_model: 'sonnet', served_model_source: 'response_record',
      occurred_at: '2026-10-11T00:00:00.000Z', observed_at: '2026-10-11T00:00:00.000Z', usage: { input_total: 1, output_total: 1 } }));
    usage.recordObservations(rows);
    db.prepare(`INSERT INTO usage_turn_tasks(owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,rule_task_turn_id,input_digest,conversation_epoch,membership_revision)
      VALUES('ctm','exec-edge-session','turn-edge','stable-edge','01','human','turn-edge','digest','epoch-edge',1)`).run();
    attribution.record({ decisions: rows.map((row) => ({ source: row.source, sourceRecordId: row.source_record_id,
      sessionId: 'exec-edge-session', targetSessionId: 'exec-edge-session', contentGeneration: 1,
      anchor: { source: row.source, sourceRecordId: row.source_record_id, ctmSessionId: 'exec-edge-session' },
      result: { state: 'resolved', turnId: 'turn-edge', promptStableKey: 'stable-edge', proofKind: 'prompt_digest',
        proofDigest: `proof-${row.source_record_id}`, reason: null, conversationEpoch: 'epoch-edge', algorithmVersion: 1 } })) });
    const result = readCanonicalUsage({ db, filters: { sessionId: 'exec-edge-session', scope: 'task_tree', taskId: 'turn-edge' },
      conversationEpoch: 'epoch-edge', executionPage: { parentKey: null, limit: 100 } }).execution_breakdown;
    assert.equal(result.totals.attempts, rows.length);
    assert.equal(result.childPopulation.subtree.attempts, rows.length);
    assert.equal(result.coverage.conservation.all, true);
    assert.ok(result.coverage.conflictingParents > 0 || result.coverage.cycles > 0);
    assert.ok(result.coverage.depthLimit > 0);
    for (const node of result.nodes) {
      const children = readCanonicalUsage({ db, filters: { sessionId: 'exec-edge-session', scope: 'task_tree', taskId: 'turn-edge' },
        conversationEpoch: 'epoch-edge', executionPage: { parentKey: node.executionKey, limit: 100 } }).execution_breakdown;
      assert.equal(node.hasChildren, children.childPopulation.nodeCount > 0,
        'hasChildren reflects the graph after cycle and depth edges are cut');
    }
  } finally { db.close(); }
});
test('subtree measure combination preserves partial coverage and rejects unsafe processed totals', () => {
  const coverage = { reportedCalls: 1, applicableMissingCalls: 0, notApplicableCalls: 0, unknownApplicabilityCalls: 0 };
  const combined = combineExecutionMeasures([{ attempts: 1, input_total: 9007199254740991, output_total: 1,
    known_subtotals: { input_total: 9007199254740991, output_total: 1, processed_total: null },
    missing_counts: { input_total: 0, output_total: 0, processed_total: 1 },
    coverage: { input_total: coverage, output_total: coverage, processed_total: coverage },
    money_by_currency: { USD: { token: { known_estimate_decimal: '1.25', priced_attempts: 1, unpriced_attempts: 0, complete: true } } },
    basis_counts: { token: 1 }, complete: false }]);
  assert.equal(combined.input_total, 9007199254740991);
  assert.equal(combined.output_total, 1);
  assert.equal(combined.processed_total, null, 'input + output overflow is never converted to an unsafe JS number');
  assert.equal(combined.known_subtotals.processed_total, null);
  assert.ok(combined.diagnostics.some((entry) => entry.code === 'numeric_capacity_exceeded' && entry.field === 'processed_total'));
  assert.deepEqual(combined.coverage.input_total, coverage);
  assert.equal(combined.money_by_currency.USD.token.known_estimate_decimal, '1.25');
  assert.equal(combined.money_by_currency.USD.token.priced_attempts, 1);
});
test('canonical reads retain prompt task grouping until exhaustive mapping and override coverage retire it', () => {
  const db = atomicDb();
  try {
    const writer = createAtomicUsageWriter(db);
    writer.recordPricedUsageObservations({ observations: [atomicAttempt('coverage-call', 1, {
      source: 'claude_transcript', source_revision: 1, content_generation: 1, session_id: 'coverage-session',
      origin_prompt_id: 'legacy-prompt', provider: 'anthropic', scope: 'inference', usage: { input_total: 1, output_total: 0 },
    })], checkpoints: [], priceEvidence: [] });
    db.prepare(`INSERT INTO usage_prompt_tasks(owner,session_id,prompt_id,prompt_seq,rule_task_id,rule_source,rule_version,decided_at)
      VALUES('ctm','coverage-session','legacy-prompt',1,'legacy-prompt','first',1,'2026-10-09T00:00:00.000Z')`).run();
    db.prepare(`INSERT INTO usage_turn_attributions(owner,source,source_record_id,attribution_revision,source_revision,session_id,target_session_id,content_generation,state,
      turn_id,prompt_stable_key,proof_kind,proof_digest,decision_digest,conversation_epoch,algorithm_version,decided_at_ms)
      VALUES('ctm','claude_transcript','coverage-call',1,1,'coverage-session','coverage-session',1,'resolved','turn-one','stable-one','prompt_digest','proof','decision','coverage-epoch',1,1)`).run();
    db.prepare(`INSERT INTO usage_turn_tasks(owner,session_id,turn_id,prompt_stable_key,position_key,turn_kind,rule_task_turn_id,input_digest,conversation_epoch,membership_revision)
      VALUES('ctm','coverage-session','turn-one','stable-one','001','human','turn-one','digest','coverage-epoch',1)`).run();

    const legacy = readCanonicalUsage({ db, filters: { sessionId: 'coverage-session' }, conversationEpoch: 'coverage-epoch' });
    assert.equal(legacy.task_mapping_coverage.retirement_ready, false);
    assert.equal(legacy.byEffectiveTask, undefined);
    assert.ok(legacy.byTask.some((group) => group.id === 'legacy-prompt'), 'pre-coverage reads preserve stored prompt grouping');

    markTaskMappingCoverageComplete(db, 'coverage-epoch');
    const canonical = readCanonicalUsage({ db, filters: { sessionId: 'coverage-session' }, conversationEpoch: 'coverage-epoch' });
    assert.equal(canonical.task_mapping_coverage.retirement_ready, true);
    assert.deepEqual(canonical.byTask, [], 'post-coverage reads no longer query prompt-only grouping');
    assert.ok(canonical.byEffectiveTask.some((group) => group.effectiveTaskId === 'turn-one'));
  } finally { db.close(); }
});
test('canonical usage drops both selection tables after failures and tolerates missing optional tables', () => {
  const db = atomicDb();
  try {
    createAtomicUsageWriter(db).recordPricedUsageObservations({ observations: [atomicAttempt('cleanup-failure')], checkpoints: [], priceEvidence: [] });
    const originalPrepare = db.prepare.bind(db);
    let injected = false;
    db.prepare = (sql, ...args) => {
      if (!injected && String(sql).includes('COUNT(*) attempts')) { injected = true; throw new Error('injected aggregation failure'); }
      return originalPrepare(sql, ...args);
    };
    assert.throws(() => readCanonicalUsage({ db, filters: { sessionId: 'atomic-session', scope: 'task_tree', taskId: 'task-a' }, conversationEpoch: 'epoch-1' }), /injected aggregation failure/);
    db.prepare = originalPrepare;
    assert.equal(db.prepare("SELECT count(*) n FROM temp.sqlite_master WHERE name IN ('usage_canonical_sel','usage_effective_turn_sel','usage_canonical_scope_sel')").get().n, 0);
    assert.equal(db.pragma('query_only', { simple: true }), 0);
    markTaskMappingCoverageComplete(db, 'epoch-1');
    db.exec('DROP TABLE usage_turn_attributions; DROP TABLE usage_turn_tasks');
    const fallback = readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' }, conversationEpoch: 'epoch-1' });
    assert.deepEqual([fallback.calls[0].effective_turn_id,fallback.calls[0].effective_task_id,fallback.calls[0].turn_bucket], [null,'unknown','no_turn_link']);
    assert.equal(db.prepare("SELECT count(*) n FROM temp.sqlite_master WHERE name IN ('usage_canonical_sel','usage_effective_turn_sel')").get().n, 0);
  } finally { db.close(); }
});
test('current ledger budget uses exact known subtotal, preserves unpriced calls, never fabricates lifecycle or original tariff', async () => {
  const { ledgerBudgetReport, attemptFor, exportCall, readSessionEvidence } = require('../lib/usage-ledger/reporting');
  const fixture = ledgerReportingFixture([ledgerReportingCall(), ledgerReportingCall({ call_key: 'unpriced', cost_micros: null, output_final: 0 }),
    ledgerReportingCall({ call_key: 'micro', cost_micros: 1 })]);
  const result = await ledgerBudgetReport(ledgerBudgetTarget(), fixture.options);
  assert.equal(result.report.known_spend, '1.000018');
  const manifest = await readSessionEvidence(fixture.options);
  assert.equal(manifest.known_cost_decimal, '1.000018');
  assert.equal(manifest.priced_calls, 2); assert.equal(manifest.unpriced_calls, 1);
  assert.equal(result.report.remaining_on_known_spend, '0.999982');
  assert.equal(result.report.unpriced_attempts, 1);
  assert.equal(result.report.coverage_complete, false);
  assert.equal(result.coverage.source_complete, true);
  assert.equal(result.coverage.lifecycle_completeness, 'unknown');
  assert.equal(result.report.forecast, null);
  assert.equal(result.report.forecast_reason, 'insufficient_reconciled_daily_history');
  assert.equal(result.execution_effect, 'none');
  const attempt = attemptFor(exportCall(ledgerReportingCall()), 'ctm-one', 17);
  assert.equal(attempt.price_view, 'latest_recorded');
  assert.equal(attempt.cost_decimal, '1.000017');
  assert.equal(attempt.price_estimate, null);
  assert.doesNotMatch(JSON.stringify(attempt), /original_estimate|tariff_snapshot/);
});
test('ledger budget applies half-open UTC period and exact model before paging', async () => {
  const { ledgerBudgetReport } = require('../lib/usage-ledger/reporting');
  const fixture = ledgerReportingFixture([
    ledgerReportingCall({ call_key: 'before', ts: Date.parse('2026-09-30T23:59:59.999Z') }),
    ledgerReportingCall({ call_key: 'start', ts: Date.parse('2026-10-01T00:00:00Z'), cost_micros: 1 }),
    ledgerReportingCall({ call_key: 'end', ts: Date.parse('2026-11-01T00:00:00Z') }),
    ledgerReportingCall({ call_key: 'other-model', model: 'exact-model-new' }),
  ]);
  const result = await ledgerBudgetReport(ledgerBudgetTarget({ scope_kind: 'model', scope_identity: 'exact-model' }), fixture.options);
  assert.equal(result.report.known_spend, '0.000001');
  const request = fixture.requests.find((row) => row.op === 'readUsageLedgerCalls').payload;
  assert.equal(request.expectedScopeFingerprint, 'a'.repeat(64));
  assert.equal(request.model, 'exact-model'); assert.equal(request.expectedRevision, 17);
  assert.equal(request.fromTs, Date.parse('2026-10-01T00:00:00Z')); assert.equal(request.toTs, Date.parse('2026-11-01T00:00:00Z'));
});
test('ledger budget unsupported scope/basis/view and empty unknown are explicit', async () => {
  const { ledgerBudgetReport } = require('../lib/usage-ledger/reporting');
  const fixture = ledgerReportingFixture([]);
  for (const target of [ledgerBudgetTarget({ scope_kind: 'prompt_tree' }), ledgerBudgetTarget({ cost_basis: 'api_equivalent_estimate' }),
    ledgerBudgetTarget({ price_view: 'original_estimate' }), ledgerBudgetTarget({ scope_kind: 'model', session_id: undefined })]) {
    const result = await ledgerBudgetReport(target, fixture.options);
    assert.equal(result.status, 'unsupported'); assert.equal(result.report, null); assert.equal(result.execution_effect, 'none');
  }
  assert.equal(fixture.requests.length, 0);
  const zero = await ledgerBudgetReport(ledgerBudgetTarget({ target_amount: '0' }), fixture.options);
  assert.equal(zero.report.known_spend, '0'); assert.equal(zero.report.pricing_complete, false);
  assert.equal(zero.report.coverage_complete, false); assert.equal(zero.report.utilization_on_known_spend, null);
});
test('ledger exports share metadata revision with every cursor page and reject mixed revision', async () => {
  const { readSessionEvidence } = require('../lib/usage-ledger/reporting');
  const fixture = ledgerReportingFixture([]); let page = 0;
  fixture.options.requestOnActiveReadPool = async (op, payload) => {
    fixture.requests.push({ op, payload }); if (op === 'readUsageLedgerSession') return fixture.metadata;
    page++; return { available: true, revision: page === 1 ? 17 : 18, scope_fingerprint: 'a'.repeat(64), calls: [ledgerReportingCall({ call_key: 'page-' + page })],
      next: page === 1 ? { before_ts: 100, before_key: 'cursor' } : null };
  };
  await assert.rejects(readSessionEvidence(fixture.options), { code: 'USAGE_REPORT_CONFLICT' });
  assert.equal(fixture.requests.at(-1).payload.expectedRevision, 17);
  assert.equal(fixture.requests.at(-1).payload.beforeKey, 'cursor');
});
test('ledger export caps are explicit, text opt-in is bounded and purged null stays null', async () => {
  const { readSessionEvidence, exactMicros } = require('../lib/usage-ledger/reporting');
  const fixture = ledgerReportingFixture([ledgerReportingCall(), ledgerReportingCall({ call_key: 'second' })]);
  const without = await readSessionEvidence({ ...fixture.options, maxCalls: 1 });
  assert.equal(without.truncated, true); assert.equal(without.row_count, 1);
  assert.equal(without.coverage.complete, false);
  assert.doesNotMatch(JSON.stringify(without), /private\/never-export|prompt_text/);
  assert.equal(without.calls[0].cost_decimal, '1.000017');
  assert.equal(without.known_cost_decimal, '1.000017'); assert.equal(without.unpriced_calls, 0);
  assert.equal(exactMicros(1), '0.000001'); assert.equal(exactMicros(null), null);
  fixture.metadata.prompts[0].text = '界'.repeat(3000);
  const withText = await readSessionEvidence({ ...fixture.options, includePromptText: true });
  assert.equal(withText.calls[0].prompt_text.length, 2048); assert.equal(withText.calls[0].prompt_text_limit, 2048);
  assert.equal(withText.calls[0].prompt_text_truncated, true);
  const purged = ledgerReportingFixture([ledgerReportingCall({ prompt_id: 'purged' })]);
  assert.equal((await readSessionEvidence({ ...purged.options, includePromptText: true })).calls[0].prompt_text, null);
});
test('ledger CSV escapes formulas and quotes, retains exact money and manifest when empty', async () => {
  const { readSessionEvidence, renderLedgerCsv } = require('../lib/usage-ledger/reporting');
  const fixture = ledgerReportingFixture([ledgerReportingCall({ model: '=HYPERLINK("bad")', agent_id: '+formula', request_id: '@request' })]);
  const manifest = await readSessionEvidence(fixture.options), csv = renderLedgerCsv(manifest);
  assert.match(csv, /'\+formula/); assert.match(csv, /'@request/); assert.match(csv, /'=HYPERLINK\(""bad""\)/);
  assert.match(csv, /,1\.000017,/); assert.match(csv, /row_kind,schema_version,evidence_kind/);
  assert.match(csv, /manifest,3,session_usage_ledger/);
  assert.doesNotMatch(csv, /private\/never-export/);
  const empty = renderLedgerCsv(await readSessionEvidence(ledgerReportingFixture([]).options));
  assert.equal(empty.trim().split('\n').length, 2, 'empty export still carries its manifest row');
});
