'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const purgeStore = require('../lib/prompt-purge-store');
const { createUsageStore } = require('@memda/shared/usage-store');
const { createAtomicUsageWriter } = require('@memda/shared/usage-atomic-writer');
const { readCanonicalUsage } = require('@memda/shared/usage-canonical-read');
const { createTariffSnapshot, priceCanonicalUsage } = require('@memda/shared/usage-pricing');
const { normalizeTokenUsage } = require('@memda/shared/usage-contract');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
const tempDb = require('../tests/helpers/temp-db');

function filesContaining(paths, canary) {
  return paths.filter((filePath) => fs.existsSync(filePath)
    && fs.readFileSync(filePath).includes(Buffer.from(canary)));
}

test('CTM sanitizer removes prompt bytes from SQLite main, WAL, and external-content FTS', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-purge-physical-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const dbModulePath = require.resolve('../db');
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[dbModulePath];
  const db = require('../db');
  const dbPath = path.join(dataDir, "task-manager.db");
  const canary = 'ctm-purge-canary-' + crypto.randomUUID();
  const sourceMessageId = 'source-' + crypto.randomUUID();
  const key = crypto.randomBytes(32);
  try {
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });
    const sourceId = 'test:ctm-physical';
    db.commitConversationBatchV2({
      items: messagesToDurableItems([{
        role: 'user', provenance: 'human', text: canary, uuid: sourceMessageId,
      }], {
        provider: 'claude',
        canonicalSessionId: 'ctm-physical',
        sourceId,
      }),
      cursor: {
        sourceId,
        provider: 'claude',
        sourceFingerprint: 'physical-sanitizer',
        byteOffset: 1,
        sourceSize: 1,
        parserVersion: 1,
      },
    });
    assert.equal(db.getDb().prepare(
      'SELECT COUNT(*) AS n FROM conversation_text_fts_v2 WHERE conversation_text_fts_v2 MATCH ?'
    ).get(`"${canary}"`).n, 1);
    db.upsertSmartRoutingSummary({
      ctmSessionId: 'ctm-physical',
      summary: canary,
      latestPrompt: canary,
      latestOutcome: canary,
      routingText: canary,
    });
    const usage = createUsageStore(db.dbFor('usage_observations'), { owner: 'ctm' });
    const observedAt = '2026-09-27T12:00:00.000Z';
    usage.recordObservations([
      {
        source: 'fixture', source_record_id: 'purge-target', observation_type: 'attempt',
        attempt_id: 'usage-target', session_id: 'ctm-physical', origin_prompt_id: sourceMessageId,
        content_generation: 1, occurred_at: observedAt, observed_at: observedAt,
        usage: { input_tokens: 1, output_tokens: 1 }, usage_final: true,
      },
      {
        source: 'fixture', source_record_id: 'purge-neighbor', observation_type: 'attempt',
        attempt_id: 'usage-neighbor', session_id: 'ctm-physical', origin_prompt_id: 'source-neighbor',
        content_generation: 1, occurred_at: observedAt, observed_at: observedAt,
        usage: { input_tokens: 1, output_tokens: 1 }, usage_final: true,
      },
    ]);
    const usageDb = db.dbFor('usage_observations');
    const atomic = createAtomicUsageWriter(usageDb, { owner: 'ctm' });
    const targetUsage = normalizeTokenUsage({ input_total: 5, output_total: 3, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' });
    const unrelatedUsage = normalizeTokenUsage({ input_total: 7, output_total: 2, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' });
    const tariff = createTariffSnapshot({ schema_version: 2, provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD',
      captured_at: observedAt, validity: { kind: 'observed_catalog', effective_from: null, effective_to: null }, source: 'fixture', source_version: 'v1', applicability: {},
      rates: { ordinary_input: '1', cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '2' } });
    const priced = (recordId, attemptId, requestId, usage) => ({ source: 'fixture-v3', source_record_id: recordId, source_revision: 1,
      event_kind: 'source_usage', observation_type: 'attempt', attempt_id: attemptId, session_id: 'ctm-physical', origin_prompt_id: null,
      content_generation: 1, occurred_at: observedAt, observed_at: observedAt, provider: 'openai', served_model: 'gpt-test',
      served_model_source: 'response_record', provider_request_id: requestId, scope: 'inference', usage_shape: 'canonical', usage,
      usage_final: true, billing_dimensions: { provider_api: 'openai', billing_provider: 'openai', account_scope: 'acct', route: 'default' } });
    const targetA = priced('purge-null-turn', 'usage-null-turn', 'purge-target-request', targetUsage);
    const targetB = priced('purge-null-turn-mate', 'usage-null-turn-mate', 'purge-target-request', targetUsage);
    const unrelated = priced('purge-null-unrelated', 'usage-null-unrelated', 'unrelated-request', unrelatedUsage);
    const price = (row) => ({ source: row.source, sourceRecordId: row.source_record_id, sourceRevision: 1, view: 'original_estimate',
      snapshot: tariff, estimate: priceCanonicalUsage(row.usage, tariff, { billingDimensions: row.billing_dimensions, occurredAt: row.occurred_at }) });
    const committed = atomic.recordPricedUsageObservations({ observations: [targetA, targetB, unrelated], checkpoints: [],
      priceEvidence: [price(targetA), price(unrelated)] });
    atomic.recordPricedUsageObservations({ callLinks: [{ local_observation_id: committed.dispositions[0].observationId,
      equivalent_observation_id: committed.dispositions[1].observationId, proof_kind: 'provider_request_id' }] });
    const targetObservationIds = committed.dispositions.slice(0, 2).map((row) => row.observationId);
    const targetCanonical = usageDb.prepare("SELECT * FROM usage_observations WHERE owner='ctm' AND source='usage_canonical' AND session_id='ctm-physical'").get();
    assert.ok(targetCanonical, 'the exact linked null-origin target has a schema-2 canonical projection');
    assert.equal(usageDb.prepare("SELECT COUNT(*) AS n FROM usage_price_evidence WHERE owner='ctm' AND observation_id=?").get(targetObservationIds[0]).n, 1);
    assert.equal(usageDb.prepare("SELECT COUNT(*) AS n FROM usage_call_links WHERE owner='ctm' AND local_observation_id=?").get(targetObservationIds[0]).n, 1);
    const schema2Before = readCanonicalUsage({ db: usageDb, filters: { sessionId: 'ctm-physical', provider: 'openai' } });
    assert.equal(schema2Before.totals.attempts, 2);
    assert.ok(schema2Before.calls.some((call) => call.canonical_call_id === targetCanonical.canonical_call_id && call.price?.amount));
    const unrelatedCallBefore = schema2Before.calls.find((call) => call.source_record_id === 'purge-null-unrelated');
    assert.ok(unrelatedCallBefore?.price?.amount);
    const turnTargets = require('../lib/prompt-purge-turn-targets').ctmUsageTurnIdsBySession(
      db.getDb(), ['ctm-physical'], [sourceMessageId],
    );
    assert.equal(turnTargets['ctm-physical'].length, 1, 'intent input resolves the exact durable human turn');
    const insertAttribution = usageDb.prepare(`INSERT INTO usage_turn_attributions
      (owner,source,source_record_id,attribution_revision,source_revision,session_id,target_session_id,content_generation,state,turn_id,prompt_stable_key,
       proof_kind,proof_digest,decision_digest,conversation_epoch,algorithm_version,decided_at_ms)
      VALUES ('ctm','fixture-v3',?,1,1,'ctm-physical','ctm-physical',1,'resolved',?,?,'prompt_digest','proof','decision','epoch',1,1)`);
    insertAttribution.run('purge-null-turn', turnTargets['ctm-physical'][0], 'stable-target');
    insertAttribution.run('purge-null-turn-mate', turnTargets['ctm-physical'][0], 'stable-target');
    insertAttribution.run('purge-null-unrelated', 'turn-unrelated', 'stable-unrelated');
    usageDb.prepare(`INSERT INTO usage_turn_tasks
      (owner,session_id,turn_id,position_key,turn_kind,input_digest,conversation_epoch,membership_revision)
      VALUES ('ctm','ctm-physical',?,'001','human','digest','epoch',1)`).run(turnTargets['ctm-physical'][0]);

    const closure = {
      sourceMessageIds: [sourceMessageId],
      turns: [],
      attempts: [],
      sessions: [],
      ctmSessionIds: ['ctm-physical'],
      impact: { versions: 1 },
    };
    const intent = purgeStore.createPurgeIntent(db.getDb(), closure, { masterKey: key });
    const job = purgeStore.startPurgeJob(db.getDb(), intent.intentId, {
      masterKey: key,
      ifMatch: intent.generationEtag,
      idempotencyKey: 'physical-sanitizer',
    });
    purgeStore.fencePurgeJob(db.getDb(), job.jobId, { masterKey: key });
    purgeStore.purgeCtmPromptFamily(db.getDb(), job.jobId, {
      masterKey: key,
      resolveDb: db.dbFor,
    });
    assert.equal(purgeStore.verifyCtmPromptFamilyAbsent(
      db.getDb(), job.jobId, { masterKey: key, resolveDb: db.dbFor },
    ).absent, true);
    assert.equal(db.getSmartRoutingSummary('ctm-physical'), null);
    assert.deepEqual(usage.listObservations({ sessionId: 'ctm-physical' }).observations.map((row) => row.source_record_id).sort(),
      ['purge-neighbor', 'purge-null-unrelated']);
    purgeStore.purgeCtmPromptFamily(db.getDb(), job.jobId, { masterKey: key, resolveDb: db.dbFor });
    assert.equal(purgeStore.verifyCtmPromptFamilyAbsent(db.getDb(), job.jobId, { masterKey: key, resolveDb: db.dbFor }).absent, true,
      'retry after core rows are gone remains idempotent');
    const schema2After = readCanonicalUsage({ db: usageDb, filters: { sessionId: 'ctm-physical', provider: 'openai' } });
    assert.equal(schema2After.totals.attempts, 1);
    assert.equal(schema2After.totals.input_total, unrelatedCallBefore.usage.input_total);
    assert.equal(schema2After.totals.output_total, unrelatedCallBefore.usage.output_total);
    assert.equal(schema2After.totals.known_estimate_decimal, unrelatedCallBefore.price.amount,
      'unrelated call tokens and known cost remain unchanged');
    assert.equal(schema2After.calls.some((call) => call.canonical_call_id === targetCanonical.canonical_call_id), false,
      'the purged canonical target call is absent');
    assert.equal(usageDb.prepare('SELECT COUNT(*) AS n FROM usage_price_evidence WHERE owner=? AND (observation_id IN (?,?,?) OR canonical_call_id=?)')
      .get('ctm', ...targetObservationIds, targetCanonical.observation_id, targetCanonical.canonical_call_id).n, 0, 'price evidence for target members and canonical call is absent');
    assert.equal(usageDb.prepare('SELECT COUNT(*) AS n FROM usage_price_evidence WHERE owner=? AND observation_id=?')
      .get('ctm', committed.dispositions[2].observationId).n, 1, 'unrelated price evidence remains');
    assert.equal(usageDb.prepare("SELECT COUNT(*) AS n FROM usage_observations WHERE owner='ctm' AND source_record_id IN ('purge-null-turn','purge-null-turn-mate')").get().n, 0);
    assert.equal(usageDb.prepare('SELECT COUNT(*) AS n FROM usage_call_links WHERE owner=? AND (local_observation_id IN (?,?) OR equivalent_observation_id IN (?,?))')
      .get('ctm', ...targetObservationIds, ...targetObservationIds).n, 0, 'the target call link is absent');
    assert.throws(() => usage.recordObservations([{
      source: 'fixture', source_record_id: 'purge-replay', observation_type: 'attempt',
      attempt_id: 'usage-replay', session_id: 'ctm-physical', origin_prompt_id: sourceMessageId,
      content_generation: 1, occurred_at: observedAt, observed_at: observedAt,
      usage: { input_tokens: 1, output_tokens: 1 }, usage_final: true,
    }]), /usage observation rejected by purge fence/);
    assert.equal(usage.recordObservations([{
      source: 'fixture', source_record_id: 'purge-replay-new-generation', observation_type: 'attempt',
      attempt_id: 'usage-replay-new-generation', session_id: 'ctm-physical', origin_prompt_id: sourceMessageId,
      content_generation: 2, occurred_at: observedAt, observed_at: observedAt,
      usage: { input_tokens: 1, output_tokens: 1 }, usage_final: true,
    }]).inserted, 1);

    const telemetry = db.dbFor('smart_routing_summaries');
    telemetry.pragma('wal_checkpoint(TRUNCATE)');
    telemetry.exec('VACUUM');
    telemetry.pragma('wal_checkpoint(TRUNCATE)');
    db.checkpointWalOrThrow('TRUNCATE');
    db.runVacuum();
    db.closeDb({ checkpointMode: 'NONE' });
    const telemetryPath = path.join(dataDir, 'telemetry.db');
    assert.deepEqual(filesContaining([
      dbPath, dbPath + '-wal', dbPath + '-shm',
      telemetryPath, telemetryPath + '-wal', telemetryPath + '-shm',
    ], canary), []);
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[dbModulePath];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// CLI sessions reach usage rows through purgeResolvedPromptUsage (origin_prompt_id IN promptIds).
// The adapter pipeline that produced these rows is retired (lib/usage-adapters/*); the fixture rows are now built
// directly with the same origin_prompt_id / agent_run / counter shape a purge closure names — the Claude user-record
// uuid and the Codex import's source identity — so the purge semantics stay covered without the retired ingester.
test('prompt purge deletes the fixture attempts whose origin_prompt_id is in the closure and leaves the rest', () => {
  const CLAUDE_SESSION = 'ctm-usage-claude';
  const CODEX_SESSION = 'ctm-usage-codex';
  const mainRun = 'claude:9b1c2d3e-0000-4000-8000-00000000c001';
  const subRun = 'claude:a1b2c3d4e5f607182';
  const claudeFirstPrompt = '00000000-0000-4000-8000-000000000002';
  const claudeSecondPrompt = '00000000-0000-4000-8000-000000000014';
  const codexPrompt = 'codex-import:0190aaaa-0000-7000-8000-000000000001:prompt-1';
  const at = '2026-10-02T21:00:00.000Z';
  let seq = 0;
  const attempt = (sessionId, originPromptId, run) => ({
    observation_type: 'attempt', source: 'fixture-transcript', source_record_id: `attempt-${++seq}`,
    attempt_id: `attempt-${seq}`, session_id: sessionId, agent_run_id: run, origin_prompt_id: originPromptId,
    content_generation: 1, occurred_at: at, observed_at: at, usage_final: true,
    usage: { input_total: 5, output_total: 3 },
  });
  const runRow = (sessionId, run, status) => ({
    observation_type: 'agent_run', source: 'fixture-transcript', source_record_id: `run-${run}:${status}`,
    session_id: sessionId, agent_run_id: run, parent_agent_run_id: null, status, active: status === 'active',
    usage_final: status !== 'active', occurred_at: at, observed_at: at,
  });
  const counterRow = (sessionId) => ({
    observation_type: 'counter', source: 'fixture-transcript', source_record_id: `counter-${sessionId}`,
    session_id: sessionId, occurred_at: at, observed_at: at, usage_final: true,
    usage: { input_total: 10, output_total: 4 }, accounting_metadata: { aggregate: true },
  });
  const seeded = [
    // Two main and two subagent attempts belong to the first Claude prompt (4 total).
    attempt(CLAUDE_SESSION, claudeFirstPrompt, mainRun),
    attempt(CLAUDE_SESSION, claudeFirstPrompt, mainRun),
    attempt(CLAUDE_SESSION, claudeFirstPrompt, subRun),
    attempt(CLAUDE_SESSION, claudeFirstPrompt, subRun),
    // The second Claude prompt's attempts (kept).
    attempt(CLAUDE_SESSION, claudeSecondPrompt, mainRun),
    attempt(CLAUDE_SESSION, claudeSecondPrompt, mainRun),
    // Every Codex fixture attempt, root and child, belongs to the one Codex prompt (5 total).
    attempt(CODEX_SESSION, codexPrompt, 'codex:root'),
    attempt(CODEX_SESSION, codexPrompt, 'codex:root'),
    attempt(CODEX_SESSION, codexPrompt, 'codex:child'),
    attempt(CODEX_SESSION, codexPrompt, 'codex:child'),
    attempt(CODEX_SESSION, codexPrompt, 'codex:child'),
    // The unattributed root run row is kept; the subagent run belonged to the purged prompt.
    runRow(CLAUDE_SESSION, mainRun, 'completed'),
    { ...runRow(CLAUDE_SESSION, subRun, 'completed'), origin_prompt_id: claudeFirstPrompt },
    counterRow(CODEX_SESSION),
  ];
  const isAttemptOf = (id) => (row) => row.observation_type === 'attempt' && row.origin_prompt_id === id;
  assert.equal(seeded.filter(isAttemptOf(claudeFirstPrompt)).length, 4, 'two main and two subagent attempts belong to the first Claude prompt');
  assert.equal(seeded.filter(isAttemptOf(claudeSecondPrompt)).length, 2);
  assert.equal(seeded.filter(isAttemptOf(codexPrompt)).length, 5, 'every Codex fixture attempt, root and child, belongs to the one Codex prompt');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-purge-usage-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const dbModulePath = require.resolve('../db');
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[dbModulePath];
  const db = require('../db');
  const key = crypto.randomBytes(32);
  try {
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    const usage = createUsageStore(db.dbFor('usage_observations'), { owner: 'ctm' });
    assert.equal(usage.recordObservations({ observations: seeded, onFenced: 'skip' }).inserted, seeded.length);
    const rowsOf = (sessionId) => usage.listObservations({ sessionId }).observations;
    const keyOf = (row) => `${row.observation_type}|${row.source_record_id}`;
    const purgedKeys = new Set(seeded.filter((row) => row.origin_prompt_id === claudeFirstPrompt || row.origin_prompt_id === codexPrompt).map(keyOf));
    const keptKeys = new Set(seeded.filter((row) => !purgedKeys.has(keyOf(row))).map(keyOf));
    assert.ok(purgedKeys.size > 0 && keptKeys.size > 0);
    assert.equal(rowsOf(CLAUDE_SESSION).length + rowsOf(CODEX_SESSION).length, seeded.length);

    // The closure names one Claude prompt (its user record uuid) and the Codex prompt (the import's source identity).
    const closure = {
      sourceMessageIds: [claudeFirstPrompt, codexPrompt], turns: [], attempts: [], sessions: [], ctmSessionIds: [CLAUDE_SESSION, CODEX_SESSION], impact: { versions: 1 },
    };
    const intent = purgeStore.createPurgeIntent(db.getDb(), closure, { masterKey: key });
    const job = purgeStore.startPurgeJob(db.getDb(), intent.intentId, { masterKey: key, ifMatch: intent.generationEtag, idempotencyKey: 'usage-ledger-purge' });
    purgeStore.fencePurgeJob(db.getDb(), job.jobId, { masterKey: key });
    purgeStore.purgeCtmPromptFamily(db.getDb(), job.jobId, { masterKey: key, resolveDb: db.dbFor });
    assert.equal(purgeStore.verifyCtmPromptFamilyAbsent(db.getDb(), job.jobId, { masterKey: key, resolveDb: db.dbFor }).absent, true);

    const remaining = [...rowsOf(CLAUDE_SESSION), ...rowsOf(CODEX_SESSION)];
    assert.deepEqual(new Set(remaining.map(keyOf)), keptKeys, 'exactly the rows outside the closure remain');
    assert.equal(remaining.some((row) => row.origin_prompt_id === claudeFirstPrompt || row.origin_prompt_id === codexPrompt), false);
    // The rest: the second Claude prompt's attempts, the unattributed root run row and the Codex counters.
    assert.deepEqual(remaining.filter((row) => row.observation_type === 'attempt').map((row) => row.origin_prompt_id).sort(), [claudeSecondPrompt, claudeSecondPrompt]);
    assert.ok(remaining.some((row) => row.observation_type === 'agent_run' && row.agent_run_id === mainRun));
    assert.equal(remaining.some((row) => row.observation_type === 'agent_run' && row.agent_run_id === subRun), false, 'the subagent run belonged to the purged prompt');
    assert.ok(remaining.some((row) => row.observation_type === 'counter' && row.session_id === CODEX_SESSION));

    // The ingester re-reading the (rewritten) transcript cannot bring a purged attempt back: the purge fence skips it.
    const replay = usage.recordObservations({ observations: seeded, onFenced: 'skip' });
    assert.equal(replay.inserted + replay.duplicates + replay.fenced_skipped, seeded.length);
    assert.ok(replay.fenced_skipped > 0, 'fenced rows are skipped, not re-inserted');
    assert.equal(rowsOf(CLAUDE_SESSION).filter((row) => row.origin_prompt_id === claudeFirstPrompt).length, 0);
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: already closed */ }
    delete require.cache[dbModulePath];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
