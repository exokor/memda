'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const createCodingModule = require('../brain/coding');
const { createUsageAccounting } = require('../brain/usage-accounting');
const { ensureUsageSchema } = require('@memda/shared/usage-store');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
const { createTariffSnapshot } = require('@memda/shared/usage-pricing');
const { ensureUsageJournalSchema, createUsageJournal } = require('@memda/shared/usage-journal');
const { createUsageStore } = require('@memda/shared/usage-store');
const { installSqliteWriteLock, setMainThreadWriteEnforcement, resetMainThreadWritePolicyForTests } = require('@memda/shared/sqlite-write-lock');
const brainOwnerClient = require('../lib/brain-owner-worker-client');
const parentBrainOwner = require('../lib/parent-brain-owner-client');
const { createProducerUsageDelivery } = require('../llm/usage-delivery');

function createModule(db) {
  return createCodingModule({
    getDb: () => db,
    getEvaluationDaysCutoff: () => null,
    _conversationArtifactProvenance: () => null,
    registerPromptArtifactProvenance: () => {},
  });
}

function usageObservation(overrides = {}) {
  return {
    id: 'journal-observation-1', source_record_id: 'journal-source-1', source: 'memda.provider',
    observation_type: 'attempt', attempt_id: 'journal-attempt-1', revision: 1,
    session_id: 'journal-session', origin_prompt_id: 'journal-prompt', provider: 'openai', served_model: 'model',
    usage_final: true, occurred_at: '2026-09-27T00:00:00.000Z', observed_at: '2026-09-27T00:00:00.000Z',
    usage_shape: 'canonical', usage: { input_total: 10, output_total: 5, normalization_version: '1', valid: true },
    ...overrides,
  };
}

test('usage journal durably queues a normalized observation', () => {
  const db = new Database(':memory:');
  try {
    ensureUsageJournalSchema(db);
    const journal = createUsageJournal(db, { now: () => '2026-09-27T00:00:00.000Z' });
    assert.deepEqual(journal.enqueueObservations([usageObservation()]), { accepted: 1, duplicates: 0 });
    const pending = journal.pending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].payload.usage.input_total, 10);
  } finally { db.close(); }
});

test('usage journal replays a destination commit whose acknowledgment was lost after reopening', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-journal-'));
  const filename = path.join(directory, 'journal.sqlite');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = new Database(filename); ensureUsageJournalSchema(db); ensureUsageSchema(db);
  const journal = createUsageJournal(db, { now: () => '2026-09-27T00:00:00.000Z' });
  const destination = require('@memda/shared/usage-store').createUsageStore(db, { owner: 'memda' });
  journal.enqueueObservations([usageObservation()]);
  await journal.drain(async (rows) => { destination.recordObservations(rows); throw new Error('ack lost'); });
  db.close();
  const reopened = new Database(filename); const recovered = createUsageJournal(reopened);
  const reopenedDestination = require('@memda/shared/usage-store').createUsageStore(reopened, { owner: 'memda' });
  const replay = await recovered.drain(async (rows) => reopenedDestination.recordObservations(rows));
  assert.deepEqual(replay, { delivered: 1, rejected: 0, pending: 0 });
  assert.equal(reopenedDestination.listObservations({ sessionId: 'journal-session' }).observations.length, 1);
  reopened.close();
});

test('usage journal rejects conflicting evidence and capacity failures atomically', () => {
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db, { maxObservations: 1, maxBytes: 65536 });
    journal.enqueueObservations([usageObservation()]);
    assert.throws(() => journal.enqueueObservations([usageObservation({ usage: { input_total: 11, output_total: 5, normalization_version: '1', valid: true } })]), (error) => error.code === 'USAGE_JOURNAL_CONFLICT');
    assert.throws(() => journal.enqueueObservations([usageObservation({ id: 'other', source_record_id: 'other', attempt_id: 'other' })]), (error) => error.code === 'USAGE_JOURNAL_FULL');
    assert.equal(journal.pending().length, 1);
  } finally { db.close(); }
});

test('usage journal strips secrets, preserves only checkpoints, and fences purged prompts', async () => {
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db);
    journal.enqueueObservations([usageObservation({ checkpoint: { source_stream_id: 'stream', process_incarnation: 'incarnation', consumed_byte_offset: 7 }, prompt: 'secret prompt', headers: { authorization: 'secret' }, error: { stack: 'secret' } })]);
    const row = journal.pending()[0].payload;
    assert.equal('prompt' in row, false); assert.equal('headers' in row, false); assert.equal('error' in row, false);
    assert.deepEqual(row.checkpoint, { source_stream_id: 'stream', process_incarnation: 'incarnation', consumed_byte_offset: 7 });
    journal.purge({ sessionId: 'journal-session', promptIds: ['journal-prompt'], contentGeneration: 2 });
    assert.equal(journal.pending().length, 0);
    assert.throws(() => journal.enqueueObservations([usageObservation({ content_generation: 2 })]), (error) => error.code === 'USAGE_PURGED');
    journal.enqueueObservations([usageObservation({ id: 'healthy', source_record_id: 'healthy', attempt_id: 'healthy', origin_prompt_id: 'healthy-prompt', content_generation: 1 })]);
    assert.deepEqual(await journal.drain(async () => ({ inserted: 1, duplicates: 0, conflicts: [] })), { delivered: 1, rejected: 0, pending: 0 });
  } finally { db.close(); }
});

test('usage journal serializes concurrent drains and retains transient failures', async () => {
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db); journal.enqueueObservations([usageObservation()]);
    let calls = 0; let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    const record = async () => { calls += 1; await blocked; return { inserted: 1, duplicates: 0, conflicts: [] }; };
    const first = journal.drain(record); const second = journal.drain(record);
    await Promise.resolve(); release();
    await Promise.all([first, second]);
    assert.equal(calls, 1); assert.equal(journal.health().pending, 0);
    journal.enqueueObservations([usageObservation({ id: 'retry', source_record_id: 'retry', attempt_id: 'retry' })]);
    assert.deepEqual(await journal.drain(async () => { throw new Error('offline'); }), { delivered: 0, rejected: 0, pending: 1 });
    assert.equal(journal.health().pending, 1);
  } finally { db.close(); }
});

test('usage journal leaves evidence pending on a partial destination receipt', async () => {
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db); journal.enqueueObservations([usageObservation()]);
    const result = await journal.drain(async () => ({ inserted: 1 }));
    assert.deepEqual(result, { delivered: 0, rejected: 0, pending: 1 });
    assert.equal(journal.health().pending, 1);
  } finally { db.close(); }
});

test('usage journal broad fences cannot be weakened by a prompt fence', () => {
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db);
    journal.purge({ sessionId: 'journal-session', contentGeneration: 9 });
    journal.purge({ sessionId: 'journal-session', promptIds: ['journal-prompt'], contentGeneration: 1 });
    assert.throws(() => journal.enqueueObservations([usageObservation({ content_generation: 5 })]), (error) => error.code === 'USAGE_PURGED');
    journal.purge({ sessionId: 'journal-session', promptIds: ['journal-prompt'], contentGeneration: 20 });
    journal.purge({ sessionId: 'journal-session', promptIds: ['journal-prompt'], contentGeneration: 1 });
    assert.throws(() => journal.enqueueObservations([usageObservation({ content_generation: 20 })]), (error) => error.code === 'USAGE_PURGED');
  } finally { db.close(); }
});

test('usage journal pre-deduplicates batches and serializes validated scalar fields', () => {
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db, { maxObservations: 1, maxBytes: 4096 });
    const row = usageObservation({ id: undefined, source: 12, source_record_id: 34, attempt_id: 56, revision: '1',
      occurred_at: '2026-09-26T17:00:00-07:00', observed_at: '2026-09-26T17:00:00-07:00', source_stream_id: 'stream', epoch: 'epoch', correction_reason: 'corrected' });
    assert.deepEqual(journal.enqueueObservations([row, { ...row }]), { accepted: 1, duplicates: 1 });
    const payload = journal.pending()[0].payload;
    assert.equal(payload.source, '12'); assert.equal(payload.revision, 1);
    assert.equal(payload.occurred_at, '2026-09-27T00:00:00.000Z');
    assert.equal(payload.source_stream_id, 'stream'); assert.equal(payload.epoch, 'epoch'); assert.equal(payload.correction_reason, 'corrected');
    assert.throws(() => journal.enqueueObservations([row, { ...row, usage: { input_total: 11, output_total: 5, normalization_version: '1', valid: true } }]), (error) => error.code === 'USAGE_JOURNAL_CONFLICT');
  } finally { db.close(); }
});

test('usage journal handles purged, healthy, and transient destination results independently', async () => {
  const db = new Database(':memory:');
  try {
    const journal = createUsageJournal(db);
    journal.enqueueObservations([
      usageObservation({ id: 'purged', source_record_id: 'purged', attempt_id: 'purged', origin_prompt_id: 'purged-prompt' }),
      usageObservation({ id: 'healthy-2', source_record_id: 'healthy-2', attempt_id: 'healthy-2', origin_prompt_id: 'healthy-prompt' }),
      usageObservation({ id: 'transient', source_record_id: 'transient', attempt_id: 'transient', origin_prompt_id: 'transient-prompt' }),
    ]);
    const seen = [];
    const result = await journal.drain(async (rows) => {
      seen.push(rows.map((row) => row.origin_prompt_id).join(','));
      if (rows.length > 1 || rows[0].origin_prompt_id === 'purged-prompt') throw Object.assign(new Error('secret destination response'), { code: 'USAGE_PURGED' });
      if (rows[0].origin_prompt_id === 'transient-prompt') throw new Error('secret destination response');
      return { inserted: 1, duplicates: 0, conflicts: [], revision: 1 };
    });
    assert.deepEqual(result, { delivered: 1, rejected: 1, pending: 1 });
    assert.deepEqual(seen, ['purged-prompt,healthy-prompt,transient-prompt', 'purged-prompt', 'healthy-prompt', 'transient-prompt']);
    assert.equal(db.prepare("SELECT reason FROM usage_journal_entries WHERE source_record_id='transient'").get().reason, 'DELIVERY_FAILURE');
  } finally { db.close(); }
});

test('usage journal purges payloads in every terminal state and honors retry due time', async () => {
  const db = new Database(':memory:'); let current = '2026-09-27T00:00:00.000Z';
  try {
    const journal = createUsageJournal(db, { now: () => current });
    journal.enqueueObservations([
      usageObservation({ id: 'acked', source_record_id: 'acked', attempt_id: 'acked', origin_prompt_id: 'purge-prompt' }),
      usageObservation({ id: 'rejected', source_record_id: 'rejected', attempt_id: 'rejected', origin_prompt_id: 'purge-prompt' }),
      usageObservation({ id: 'waiting', source_record_id: 'waiting', attempt_id: 'waiting', origin_prompt_id: 'waiting-prompt' }),
    ]);
    const entries = journal.pending(); journal.acknowledge([entries[0].journalId]); journal.reject([entries[1].journalId], 'USAGE_JOURNAL_CONFLICT');
    journal.recordFailure([entries[2].journalId], { nextAttemptAt: '2026-09-28T00:00:00+00:00', reason: 'network' });
    assert.equal(journal.pending().length, 0);
    current = '2026-09-28T00:00:00.000Z'; assert.equal(journal.pending().length, 1);
    journal.purge({ sessionId: 'journal-session', promptIds: ['purge-prompt'], contentGeneration: 1 });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_journal_entries WHERE prompt_id='purge-prompt' AND payload_json IS NOT NULL").get().n, 0);
    assert.throws(() => journal.recordFailure([entries[2].journalId], { nextAttemptAt: 'bad', reason: 'network' }), /ISO-8601/);
    assert.throws(() => journal.recordFailure([Number.MAX_SAFE_INTEGER + 1], { nextAttemptAt: '2026-09-29T00:00:00.000Z', reason: 'network' }), /safe integer/);
  } finally { db.close(); }
});

test('brain coding domain owns append, snapshot, cursor, and outbox operations', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const coding = createModule(db);

  const accepted = await coding.appendTurnLedgerEvent({
    eventId: 'brain-event-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    type: 'turn.accepted',
    payload: { mode: 'agentic' },
  });
  assert.equal(accepted.snapshot.lastSeq, 1);

  await coding.appendTurnLedgerEvent({
    eventId: 'brain-event-2',
    sessionId: 'session-1',
    turnId: 'turn-1',
    type: 'message.user.created',
    payload: { messageId: 'user-1', text: 'hello' },
  });

  const snapshot = coding.getTurnLedgerSnapshot('session-1', 'turn-1');
  assert.equal(snapshot.lastSeq, 2);
  assert.equal(snapshot.messages['user-1'].text, 'hello');

  const page = coding.listTurnLedgerEvents('session-1', 'turn-1', { afterSeq: 0, limit: 1 });
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].seq, 1);
  assert.equal(page.hasMore, true);

  const pending = coding.listTurnLedgerOutbox({ limit: 10 });
  assert.equal(pending.length, 2);
  assert.equal(coding.acknowledgeTurnLedgerOutboxThrough('session-1', 'turn-1', 1, 'transport'), 1);
  assert.equal(coding.markTurnLedgerOutboxDelivered('brain-event-1', 'transport'), true);
  assert.equal(coding.recordTurnLedgerOutboxFailure('brain-event-2', 'transport', new Error('offline')), true);
  assert.equal(coding.auditTurnLedger({ staleOutboxMs: 60_000 }).ok, true);
});

test('coding-domain factory exposes the complete ledger API', () => {
  const db = new Database(':memory:');
  try {
    const coding = createModule(db);
    for (const name of [
      'appendTurnLedgerEvent',
      'acknowledgeTurnLedgerOutboxThrough',
      'auditTurnLedger',
      'getTurnLedgerSnapshot',
      'listTurnLedgerEvents',
      'listTurnLedgerOutbox',
      'markTurnLedgerOutboxDelivered',
      'recordTurnLedgerOutboxFailure',
    ]) assert.equal(typeof coding[name], 'function', `missing ${name}`);
  } finally {
    db.close();
  }
});

test('brain coding domain stores idempotent shadow observations and computes readiness', () => {
  const db = new Database(':memory:');
  try {
    const coding = createModule(db);
    const input = {
      observationId: 'shadow-observation-1',
      runId: 'shadow-run-1',
      authority: 'sampling',
      scenarioClass: 'restart-reconnect',
      legacyDigest: 'a'.repeat(64),
      candidateDigest: 'a'.repeat(64),
      matched: true,
      observedAt: '2026-08-30T10:00:00.000Z',
    };
    assert.equal(coding.appendAgentRunShadowObservation(input).inserted, true);
    assert.equal(coding.appendAgentRunShadowObservation(input).inserted, false);
    assert.throws(
      () => coding.appendAgentRunShadowObservation({ ...input, candidateDigest: 'b'.repeat(64) }),
      (error) => error.code === 'AGENT_RUN_SHADOW_CONFLICT',
    );
    const readiness = coding.getAgentRunCutoverReadiness('sampling', {
      now: Date.parse('2026-08-31T10:00:00.000Z'),
    });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.total, 1);
    assert.equal(readiness.restartReconnectObserved, true);
    assert.equal(coding.pruneAgentRunShadowObservations({
      now: Date.parse('2026-10-01T10:00:00.000Z'),
    }).expired, 1);
  } finally {
    db.close();
  }
});

test('owner usage adapter stores a final canonical attempt with estimated cost', () => {
  const db = new Database(':memory:');
  try {
    ensureUsageSchema(db);
    const usage = createUsageAccounting({ getDb: () => db, estimateModelUsageCost: (args) => { assert.equal(args.inputTokens, 150); assert.equal(args.outputTokens, 120); assert.equal(args.reasoningOutputTokens, 0); return { costUsd: 0.0044625 }; } });
    usage.recordUsageObservations([{ id: 'price-2', source_record_id: 'price-2', source: 'memda.provider', observation_type: 'attempt', attempt_id: 'price', revision: 2,
      session_id: 's', origin_prompt_id: 'p', provider: 'openai', served_model: 'm', usage_final: true,
      occurred_at: '2026-09-27T00:00:00.000Z', observed_at: '2026-09-27T00:00:00.000Z', usage_shape: 'canonical',
      usage: { input_total: 1000, output_total: 120, cache_read_input: 800, cache_write_input: 50, normalization_version: '1', valid: true } }]);
    const row = usage.readUsageObservations({ sessionId: 's' }).observations[0];
    assert.equal(row.cost_usd, 0.0044625);
    assert.equal(row.pricing_basis, 'estimate');
  } finally { db.close(); }
});

test('final CLI alias corrections retain the original immutable tariff for the exact model and route', () => {
  const db = new Database(':memory:');
  try {
    ensureUsageSchema(db); ensureUsageReportingSchema(db);
    for (const [provider, canonical] of [['claude-cli', 'anthropic'], ['codex-cli', 'openai']]) {
      let resolverCalls = 0;
      const resolver = (row) => {
        resolverCalls += 1;
        return createTariffSnapshot({ provider: canonical, served_model: row.served_model, route: row.accounting_metadata?.route_id || 'default', currency: 'USD', effective_from: row.occurred_at, captured_at: row.observed_at, source: 'fixture', source_version: `${provider}-rate-${resolverCalls}`, rates: { ordinary_input: String(resolverCalls), cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '1' } });
      };
      const usage = createUsageAccounting({ getDb: () => db, resolveTariff: resolver });
      const base = { source: 'cli-fixture', source_record_id: `${provider}-source`, observation_type: 'attempt', attempt_id: `${provider}-attempt`, session_id: `${provider}-session`, provider, served_model: `${provider}-model`, usage_final: true, occurred_at: '2026-09-27T00:00:00.000Z', observed_at: '2026-09-27T00:00:00.000Z', usage_shape: 'canonical', accounting_metadata: { route_id: 'route-a' }, usage: { input_total: 1, output_total: 1, cache_read_input: 0, cache_write_input: 0 } };
      usage.recordUsageObservations([{ ...base, id: `${provider}-first`, revision: 1 }]);
      usage.recordUsageObservations([{ ...base, id: `${provider}-correction`, revision: 2 }]);
      assert.equal(resolverCalls, 1, `${provider} correction must reuse its first immutable tariff`);
      usage.recordUsageObservations([{ ...base, id: `${provider}-changed-route-model`, revision: 3, served_model: `${provider}-model-v2`, accounting_metadata: { route_id: 'route-b' } }]);
      assert.equal(resolverCalls, 2, `${provider} changed route/model must resolve a new tariff`);
      const evidence = require('@memda/shared/usage-reporting-store').createUsageReportingStore(db, { owner: 'memda' }).getPriceEvidence([`${provider}-first`, `${provider}-correction`, `${provider}-changed-route-model`]).evidence;
      assert.equal(evidence.length, 3);
      const byObservation = new Map(evidence.map((item) => [item.observation_id, item]));
      assert.equal(byObservation.get(`${provider}-correction`).tariff_snapshot_id, byObservation.get(`${provider}-first`).tariff_snapshot_id);
      assert.notEqual(byObservation.get(`${provider}-changed-route-model`).tariff_snapshot_id, byObservation.get(`${provider}-first`).tariff_snapshot_id);
    }
  } finally { db.close(); }
});


test('owner usage pricing preserves unknown decomposition and one-hour write tariffs', () => {
  const db = new Database(':memory:');
  try {
    ensureUsageSchema(db);
    const adapter = createUsageAccounting({ getDb: () => db, estimateModelUsageCost: () => { throw new Error('must not price unknown categories'); } });
    for (const [id, usage] of [['unknown', { input_total: null, output_total: 5 }], ['ttl', { input_total: 100, output_total: 5, cache_read_input: 0, cache_write_input: 20, cache_write_1h_input: 20 }]]) {
      adapter.recordUsageObservations([{ source_record_id: id, source: 'test', observation_type: 'attempt', attempt_id: id, revision: 1, session_id: 's', provider: 'openai', served_model: 'm', usage_final: true, occurred_at: '2026-09-27T00:00:00.000Z', observed_at: '2026-09-27T00:00:00.000Z', usage_shape: 'canonical', usage }]);
    }
    assert.ok(adapter.readUsageObservations({ sessionId: 's' }).observations.every((row) => row.cost_usd === null));
  } finally { db.close(); }
});

// ── Usage-journal drain off the main thread ────────────
// The producer's 5 s timer used to run the journal drain + orphan-recovery pass — all of
// its synchronous SQLite I/O — on the daemon MAIN thread (7 of the 51 wedge-census
// records). The whole pass is dispatched as ONE `drainUsageJournal`
// owner call (llm/usage-delivery.js), gated by MEMDA_USAGE_DRAIN_WORKER (default ON).
// These two tests pin both halves: with the flag on the armed main-thread write tripwire
// never fires, with the flag off today's in-process drain really does write on main.

// A destination that writes through an instrumented connection, so a main-thread write is
// observable. `record` is the producer's own record callback — the only thing the drain
// writes with.
function instrumentedUsageDestination(file) {
  const db = installSqliteWriteLock(new Database(file), file);
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  return { db, store: createUsageStore(db, { owner: 'memda' }) };
}

test('a flag-on drain is ONE drainUsageJournal owner call and acquires no main-thread write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-drain-worker-'));
  const dbPath = path.join(dir, 'brain.db');
  const savedFlag = process.env.MEMDA_USAGE_DRAIN_WORKER;
  const savedAssert = process.env.CTM_ASSERT_NO_MAIN_WRITES;
  const savedClient = brainOwnerClient.getSharedBrainOwnerClient();
  const savedIsAvailable = parentBrainOwner.isAvailable;
  const calls = [];
  const destination = instrumentedUsageDestination(path.join(dir, 'destination.db'));
  const probe = installSqliteWriteLock(new Database(path.join(dir, 'probe.db')), path.join(dir, 'probe.db'));
  let production;
  try {
    probe.exec('CREATE TABLE probe_row (id INTEGER)');
    // Installed through the package's own public seam — the same one
    // lib/brain-service.js#writeBrain and the dispatcher resolve. It carries no
    // `dbPath`, so setSharedBrainOwnerClient's own startDefaultUsageDelivery refuses it:
    // this test owns exactly one producer, and the only owner traffic is that producer's.
    brainOwnerClient.setSharedBrainOwnerClient({ async brainCall(method, args) {
      calls.push([method, args]);
      return { result: { delivered: 1, rejected: 0, pending: 0, recovered: 0 } };
    } });
    // No runtime-child route either: this test is about the shared owner client.
    parentBrainOwner.isAvailable = () => false;
    production = createProducerUsageDelivery({
      dbPath, producerId: 'usage-drain-fixture', autoStart: false,
      record: async (rows) => destination.store.recordObservations(rows),
    });
    production.enqueueObservations([1, 2, 3].map((index) => usageObservation({
      id: `usage-drain-${index}`, source_record_id: `usage-drain-${index}`, attempt_id: `usage-drain-${index}`,
    })));

    process.env.MEMDA_USAGE_DRAIN_WORKER = '1';
    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    setMainThreadWriteEnforcement(true);
    // Control: the tripwire is live on THIS thread. Without this, "the drain did not
    // throw" could equally be the accident of a tripwire that was never armed.
    assert.throws(
      () => probe.prepare('INSERT INTO probe_row (id) VALUES (1)').run(),
      (error) => error && error.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
    );

    const result = await production.drain();

    // Two passes reach the owner for three queued rows — the enqueue's own kick and this
    // test's explicit await: the op count is per PASS, never per row.
    assert.equal(calls.length, 2);
    assert.ok(calls.every(([method]) => method === 'drainUsageJournal'));
    assert.deepEqual(Object.keys(calls[0][1][0]).sort(),
      ['drain', 'journalPath', 'producerId', 'receiptSchemaVersion', 'recover']);
    assert.equal(calls[0][1][0].journalPath, production.journalPath);
    assert.equal(calls[0][1][0].drain, true);
    assert.equal(calls[0][1][0].recover, false);
    assert.equal(result.pending, 0);
    assert.equal(destination.store.listObservations({ sessionId: 'journal-session', limit: 50 }).observations.length, 0,
      'a routed pass must not record through a main-thread connection');
  } finally {
    resetMainThreadWritePolicyForTests();
    brainOwnerClient.setSharedBrainOwnerClient(savedClient);
    parentBrainOwner.isAvailable = savedIsAvailable;
    if (savedFlag === undefined) delete process.env.MEMDA_USAGE_DRAIN_WORKER; else process.env.MEMDA_USAGE_DRAIN_WORKER = savedFlag;
    if (savedAssert === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES; else process.env.CTM_ASSERT_NO_MAIN_WRITES = savedAssert;
    await production?.close();
    destination.db.close();
    probe.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with MEMDA_USAGE_DRAIN_WORKER off the historical in-process drain runs and writes on main', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-drain-local-'));
  const dbPath = path.join(dir, 'brain.db');
  const savedFlag = process.env.MEMDA_USAGE_DRAIN_WORKER;
  const savedAssert = process.env.CTM_ASSERT_NO_MAIN_WRITES;
  const savedIsAvailable = parentBrainOwner.isAvailable;
  const savedClient = brainOwnerClient.getSharedBrainOwnerClient();
  const calls = [];
  const diagnostics = [];
  const destination = instrumentedUsageDestination(path.join(dir, 'destination.db'));
  const probe = installSqliteWriteLock(new Database(path.join(dir, 'probe.db')), path.join(dir, 'probe.db'));
  let production;
  try {
    probe.exec('CREATE TABLE probe_row (id INTEGER)');
    brainOwnerClient.setSharedBrainOwnerClient({ async brainCall(method, args) {
      calls.push([method, args]);
      return { result: { delivered: 1, rejected: 0, pending: 0, recovered: 0 } };
    } });
    parentBrainOwner.isAvailable = () => false;
    process.env.MEMDA_USAGE_DRAIN_WORKER = '0';
    production = createProducerUsageDelivery({
      dbPath, producerId: 'usage-local-fixture', autoStart: false, diagnostic: (event) => diagnostics.push(event),
      record: async (rows) => destination.store.recordObservations(rows),
    });
    production.enqueueObservations([usageObservation({ id: 'usage-local-warm', source_record_id: 'usage-local-warm', attempt_id: 'usage-local-warm' })]);

    // First, unarmed: the in-process drain really does write these rows on main. This is
    // also what makes the refusal below the tripwire's doing rather than a broken fixture.
    await production.drain();
    assert.equal(production.health().pending, 0, 'the historical path delivers the row');
    assert.equal(destination.store.listObservations({ sessionId: 'journal-session', limit: 50 }).observations.length, 1);

    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    setMainThreadWriteEnforcement(true);
    assert.throws(
      () => probe.prepare('INSERT INTO probe_row (id) VALUES (1)').run(),
      (error) => error && error.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
    );

    production.enqueueObservations([usageObservation({ id: 'usage-local-1', source_record_id: 'usage-local-1', attempt_id: 'usage-local-1' })]);
    const result = await production.drain();

    assert.equal(calls.length, 0, 'the flag-off path never reaches the owner');
    assert.equal(result.delivered, 0);
    assert.equal(production.health().pending, 1, 'the refused main-thread write leaves the row pending for replay');
    assert.ok(diagnostics.some((event) => event && event.code === 'DELIVERY_FAILURE'),
      'the local drain reported its refused write');
    assert.equal(destination.store.listObservations({ sessionId: 'journal-session', limit: 50 }).observations.length, 1,
      'the refused pass added nothing to the destination');
  } finally {
    resetMainThreadWritePolicyForTests();
    brainOwnerClient.setSharedBrainOwnerClient(savedClient);
    parentBrainOwner.isAvailable = savedIsAvailable;
    if (savedFlag === undefined) delete process.env.MEMDA_USAGE_DRAIN_WORKER; else process.env.MEMDA_USAGE_DRAIN_WORKER = savedFlag;
    if (savedAssert === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES; else process.env.CTM_ASSERT_NO_MAIN_WRITES = savedAssert;
    await production?.close();
    destination.db.close();
    probe.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Orphan recovery across a producer kill: exactly-once delivery ──────
// No usage row is lost across a kill: rows committed to the producer journal survive the
// producer's death, and the next producer's orphan-recovery pass delivers each of them
// exactly once — never zero times, never twice.
test('rows queued before a kill are delivered exactly once by the next recovery pass', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-kill-'));
  const dbPath = path.join(dir, 'brain.db');
  const destination = new Database(':memory:');
  ensureUsageSchema(destination); ensureUsageReportingSchema(destination);
  const store = createUsageStore(destination, { owner: 'memda' });
  const queued = [1, 2, 3].map((index) => usageObservation({
    id: `usage-kill-${index}`, source_record_id: `usage-kill-${index}`, attempt_id: `usage-kill-${index}`,
  }));
  const killed = createProducerUsageDelivery({
    dbPath, producerId: 'killed-fixture', autoStart: false,
    record: async () => { throw new Error('owner unreachable'); },
  });
  let resumed;
  try {
    assert.equal(killed.enqueueObservations(queued).accepted, 3);
    await killed.drain();
    assert.equal(killed.health().pending, 3, 'an aborted drain leaves every row pending');
  } finally { await killed.close(); }
  try {
    // The kill leaves the claim of a producer that will never come back: mark its pid
    // dead the way a SIGKILLed process does, then let a fresh producer recover the file.
    const raw = new Database(killed.journalPath);
    try { raw.prepare('UPDATE usage_journal_metadata SET owner_pid=?, incarnation=? WHERE id=1').run(987654321, 'killed-incarnation'); }
    finally { raw.close(); }
    const delivered = [];
    resumed = createProducerUsageDelivery({
      dbPath, producerId: 'resume-fixture', autoStart: false,
      record: async (rows) => { delivered.push(...rows.map((row) => row.id)); return store.recordObservations(rows); },
    });
    await resumed.recoverOrphans();
    await resumed.recoverOrphans();
    assert.equal(store.listObservations({ sessionId: 'journal-session', limit: 50 }).observations.length, 3);
    assert.equal(delivered.length, 3, 'every queued row is delivered');
    assert.deepEqual([...delivered].sort(), queued.map((row) => row.id).sort(), 'each row is delivered exactly once');
  } finally {
    await resumed?.close();
    destination.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
