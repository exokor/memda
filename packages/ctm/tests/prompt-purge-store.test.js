'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('../lib/conversation-store-v2');
const { ensureMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
const {
  createPurgeIntent,
  fencePurgeJob,
  finalizePurgeJob,
  getCtmPromptPurgeReadiness,
  listPendingPurgeJobs,
  purgeCtmPromptFamily,
  readPurgeIntent,
  readPurgeJob,
  startPurgeJob,
  verifyCtmPromptFamilyAbsent,
} = require('../lib/prompt-purge-store');

const KEY = Buffer.alloc(32, 7);
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function fixture() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, content_generation INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL,
      message_uuid TEXT NOT NULL, message_index INTEGER NOT NULL, order_key TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '', source_generation INTEGER NOT NULL DEFAULT 1,
      source_event_key TEXT NOT NULL DEFAULT '', source_seq INTEGER NOT NULL DEFAULT 0,
      timestamp TEXT DEFAULT '',
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE TABLE session_messages (ctm_session_id TEXT);
    CREATE TABLE session_analyses (ctm_session_id TEXT);
    CREATE TABLE memda_history_projection_manifests (ctm_session_id TEXT);
    CREATE TABLE smart_routing_summaries (
      ctm_session_id TEXT PRIMARY KEY,
      summary TEXT,
      latest_prompt TEXT,
      latest_outcome TEXT,
      routing_text TEXT
    );
    CREATE TABLE ctm_runtime_events (id INTEGER PRIMARY KEY,event_id TEXT,ctm_session_id TEXT,turn_id TEXT);
    CREATE TABLE ctm_runtime_turns (ctm_session_id TEXT,turn_id TEXT);
    CREATE TABLE ctm_runtime_input_envelopes (input_id TEXT,ctm_session_id TEXT);
    CREATE TABLE ctm_runtime_route_snapshots (route_id TEXT,ctm_session_id TEXT,turn_id TEXT);
    CREATE TABLE ctm_runtime_approvals (approval_id TEXT,ctm_session_id TEXT,turn_id TEXT,source_event_id TEXT);
    CREATE TABLE ctm_runtime_goals (goal_id TEXT PRIMARY KEY,ctm_session_id TEXT);
    CREATE TABLE prompt_executions (
      id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,source_message_id TEXT NOT NULL DEFAULT '',message_text TEXT
    );
  `);
  db.prepare('INSERT INTO ctm_sessions(id) VALUES (?)').run('ctm-1');
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_uuid,message_index,order_key,source_id,source_event_key)
    VALUES (?,?,?,?,?,?)`).run('ctm-1', 'before', 0, '0001', 'source-1', 'ctm-jsonl:provider:before');
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_uuid,message_index,order_key,source_id,source_event_key)
    VALUES (?,?,?,?,?,?)`).run('ctm-1', 'secret', 1, '0002', 'source-1', 'ctm-jsonl:provider:secret');
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_uuid,message_index,order_key,source_id,source_event_key)
    VALUES (?,?,?,?,?,?)`).run('ctm-1', 'after', 2, '0003', 'source-1', 'ctm-jsonl:provider:after');
  db.prepare(`INSERT INTO smart_routing_summaries
    (ctm_session_id,summary,latest_prompt,latest_outcome,routing_text)
    VALUES ('ctm-1','secret summary','secret','secret outcome','route secret')`).run();
  db.prepare('INSERT INTO ctm_runtime_events(id,event_id,ctm_session_id,turn_id) VALUES (1,?,?,?)')
    .run('secret', 'ctm-1', 'turn-secret');
  db.prepare('INSERT INTO ctm_runtime_events(id,event_id,ctm_session_id,turn_id) VALUES (2,?,?,?)')
    .run('keep-event', 'ctm-1', 'turn-keep');
  db.prepare('INSERT INTO ctm_runtime_turns(ctm_session_id,turn_id) VALUES (?,?)').run('ctm-1', 'turn-secret');
  db.prepare('INSERT INTO ctm_runtime_input_envelopes(input_id,ctm_session_id) VALUES (?,?)').run('secret', 'ctm-1');
  db.prepare('INSERT INTO ctm_runtime_route_snapshots(route_id,ctm_session_id,turn_id) VALUES (?,?,?)')
    .run('route-secret', 'ctm-1', 'attempt-secret');
  db.prepare(`INSERT INTO ctm_runtime_approvals
    (approval_id,ctm_session_id,turn_id,source_event_id) VALUES (?,?,?,?)`)
    .run('approval-secret', 'ctm-1', 'turn-secret', 'secret');
  db.prepare('INSERT INTO ctm_runtime_goals(goal_id,ctm_session_id) VALUES (?,?)')
    .run('goal-secret', 'ctm-1');
  db.prepare(`INSERT INTO prompt_executions
    (id,session_id,role,source_message_id,message_text) VALUES (1,'provider-session','user','secret','secret')`).run();
  db.prepare(`INSERT INTO prompt_executions
    (id,session_id,role,source_message_id,message_text) VALUES (2,'provider-session','user','keep','safe')`).run();
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  commitConversationBatchV2(db, {
    items: [
      {
        stableKey: 'v2-secret', sessionId: 'ctm-1', turnId: 'turn-secret', kind: 'user_prompt',
        provenance: 'human',
        text: 'secret', provider: 'memda', model: null, createdAtMs: 1, positionKey: '0001',
        sourceEventKey: 'ctm-jsonl:provider:secret', providerMessageId: 'secret',
      },
      {
        stableKey: 'v2-keep', sessionId: 'ctm-1', turnId: 'turn-keep', kind: 'assistant_final',
        text: 'safe', provider: 'memda', model: null, createdAtMs: 2, positionKey: '0002',
        sourceEventKey: 'ctm-jsonl:provider:keep', providerMessageId: 'keep',
      },
    ],
    cursor: {
      sourceId: 'memda:ctm-1', provider: 'memda', sourceFingerprint: 'source-proof',
      byteOffset: 10, sourceSize: 10, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: 'ctm-1',
    nowMs: 10,
  });
  db.prepare(`INSERT INTO conversation_session_cutover_v2(
    session_id,source_id,state,import_generation,verified_source_fingerprint,
    verified_source_size,verified_parser_version,verified_visible_count,
    verified_visible_digest,activated_at_ms,updated_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    'ctm-1', 'memda:ctm-1', 'active', 1, 'source-proof', 10, 2, 2, 'stale-proof', 10, 10,
  );
  db.prepare(`INSERT INTO conversation_import_stage_v2(
    session_id,import_generation,stable_key,turn_id,kind,text,content_hash,provider,model,
    created_at_ms,position_key,source_event_digest,provider_message_digest
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'ctm-1', 2, 'stage-secret', 'turn-secret', 'user_prompt', 'secret', Buffer.alloc(32, 1),
    'memda', null, 3, '0003', digest('ctm-jsonl:provider:secret'), digest('secret'),
  );
  return db;
}

function closure() {
  return {
    ctmSessionIds: ['ctm-1'],
    sessions: ['provider-session'],
    sourceMessageIds: ['secret'],
    turns: ['turn-secret'],
    attempts: ['attempt-secret'],
    impact: { versions: 1, responses: 1 },
  };
}

test('purge intent is encrypted, generation-bound, and idempotently starts one job', () => {
  const db = fixture();
  const intent = createPurgeIntent(db, closure(), { masterKey: KEY, now: 1000 });
  const stored = db.prepare('SELECT * FROM conversation_purge_intents').get();
  assert.ok(Buffer.isBuffer(stored.payload_cipher));
  assert.equal(stored.payload_cipher.includes(Buffer.from('secret')), false);

  const first = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'request-1', now: 1100,
  });
  const replay = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'request-1', now: 1200,
  });
  assert.equal(replay.jobId, first.jobId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_purge_jobs').get().n, 1);
  assert.deepEqual(readPurgeJob(db, first.jobId, { masterKey: KEY }).closure.sourceMessageIds, ['secret']);
  assert.deepEqual(listPendingPurgeJobs(db, { masterKey: KEY }).map((pending) => ({
    jobId: pending.jobId,
    phase: pending.phase,
    sourceMessageIds: pending.closure.sourceMessageIds,
  })), [{ jobId: first.jobId, phase: 'PLANNED', sourceMessageIds: ['secret'] }]);
  finalizePurgeJob(db, first.jobId);
  assert.deepEqual(listPendingPurgeJobs(db, { masterKey: KEY }), []);
  db.close();
});

test('purge intent captures exact CTM usage turn ids in encrypted closure', () => {
  const db = fixture();
  db.prepare('INSERT INTO ctm_sessions(id) VALUES (?)').run('ctm-2');
  const addPrompt = db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
     source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,?,'user_prompt','prompt',?,'human','claude',NULL,?,?,?)`);
  addPrompt.run('second-session', 'ctm-2', 'turn-second', Buffer.alloc(32, 2),
    digest('live-submit:provider:secret'), digest('unrelated'), 20);
  addPrompt.run('hidden-match', 'ctm-1', 'turn-hidden', Buffer.alloc(32, 3),
    digest('ctm-jsonl:provider:secret'), digest('different'), 21);
  addPrompt.run('ambiguous-match', 'ctm-1', 'turn-ambiguous', Buffer.alloc(32, 4),
    digest('different-event'), digest('secret'), 22);
  db.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES (?,?,?,?)`).run('ctm-2', 'second-session', '9001', 1);
  db.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES (?,?,?,?)`).run('ctm-1', 'hidden-match', '9002', 0);
  db.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES (?,?,?,?)`).run('ctm-1', 'ambiguous-match', '9003', 1);

  const intent = createPurgeIntent(db, {
    ...closure(), ctmSessionIds: ['ctm-1', 'ctm-2'],
    sourceMessageIds: ['secret', 'secret'],
    ctmUsageTurnIdsBySession: { 'ctm-1': ['attacker-controlled'] },
  }, { masterKey: KEY, now: 1000 });
  const stored = db.prepare('SELECT * FROM conversation_purge_intents').get();
  assert.equal(stored.payload_cipher.includes(Buffer.from('turn-secret')), false);
  assert.equal(stored.payload_cipher.includes(Buffer.from('turn-hidden')), false);
  const expected = { 'ctm-1': ['turn-ambiguous', 'turn-hidden', 'turn-secret'], 'ctm-2': ['turn-second'] };
  assert.deepEqual(readPurgeIntent(db, intent.intentId, { masterKey: KEY, now: 1001 }).closure.ctmUsageTurnIdsBySession, expected);

  const job = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'turn-map-replay', now: 1100,
  });
  db.prepare(`DELETE FROM conversation_projection_outbox_v2
    WHERE stable_key IN (SELECT stable_key FROM conversation_text_items_v2 WHERE kind='user_prompt')`).run();
  db.prepare("DELETE FROM conversation_text_items_v2 WHERE kind='user_prompt'").run();
  const replay = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'turn-map-replay', now: 1200,
  });
  assert.deepEqual(replay.closure.ctmUsageTurnIdsBySession, expected);
  assert.deepEqual(readPurgeJob(db, job.jobId, { masterKey: KEY }).closure.ctmUsageTurnIdsBySession, expected);
  db.close();
});

test('purge intent leaves usage turn map empty when conversation v2 schema is unavailable', () => {
  const db = fixture();
  db.pragma('foreign_keys = OFF');
  db.exec('DROP TABLE conversation_text_items_v2');
  const intent = createPurgeIntent(db, closure(), { masterKey: KEY });
  assert.deepEqual(readPurgeIntent(db, intent.intentId, { masterKey: KEY }).closure.ctmUsageTurnIdsBySession, {});
  db.close();
});

test('expired purge intents destroy their encrypted target identity', () => {
  const db = fixture();
  const expired = createPurgeIntent(db, closure(), { masterKey: KEY, now: 1000, ttlMs: 10 });
  assert.throws(() => readPurgeIntent(db, expired.intentId, {
    masterKey: KEY,
    now: 1011,
  }), (error) => error.code === 'purge_intent_expired');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_purge_intents').get().n, 0);

  createPurgeIntent(db, closure(), { masterKey: KEY, now: 2000, ttlMs: 10 });
  const live = createPurgeIntent(db, closure(), { masterKey: KEY, now: 2020, ttlMs: 100 });
  assert.deepEqual(db.prepare('SELECT intent_id FROM conversation_purge_intents').all(), [
    { intent_id: live.intentId },
  ]);
  db.close();
});

test('generation fence never mistakes an unrelated generation advance for replay', () => {
  const db = fixture();
  const intent = createPurgeIntent(db, closure(), { masterKey: KEY });
  const job = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'request-unrelated-advance',
  });
  db.prepare(`UPDATE conversation_content_generations
    SET content_generation=content_generation+1,purge_fenced=0 WHERE ctm_session_id='ctm-1'`).run();
  assert.throws(() => fencePurgeJob(db, job.jobId, { masterKey: KEY }), (error) => (
    error.code === 'generation_changed'
  ));
  assert.equal(db.prepare(`SELECT purge_fenced FROM conversation_content_generations
    WHERE ctm_session_id='ctm-1'`).get().purge_fenced, 0);
  db.close();
});

test('generation fence precedes exact CTM purge and finalization forgets target identity', () => {
  const db = fixture();
  const intent = createPurgeIntent(db, closure(), { masterKey: KEY });
  const job = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'request-2',
  });
  const generations = fencePurgeJob(db, job.jobId, { masterKey: KEY });
  assert.equal(generations['ctm-1'], 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_message_rows WHERE message_uuid='secret'").get().n, 1);
  const generationBefore = db.prepare(`SELECT generation FROM conversation_session_generation_v2
    WHERE session_id='ctm-1'`).get().generation;

  purgeCtmPromptFamily(db, job.jobId, { masterKey: KEY });
  assert.equal(verifyCtmPromptFamilyAbsent(db, job.jobId, { masterKey: KEY }).absent, true);
  assert.deepEqual(db.prepare('SELECT message_uuid,message_index FROM session_message_rows ORDER BY message_index').all(), [
    { message_uuid: 'before', message_index: 0 },
    { message_uuid: 'after', message_index: 1 },
  ]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ctm_runtime_events WHERE event_id='secret'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ctm_runtime_events WHERE event_id='keep-event'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_runtime_turns').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_runtime_input_envelopes').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_runtime_route_snapshots').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_runtime_approvals').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_runtime_goals').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompt_executions WHERE source_message_id='secret'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompt_executions WHERE source_message_id='keep'").get().n, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM smart_routing_summaries
    WHERE ctm_session_id='ctm-1'`).get().n, 0);
  assert.ok(db.prepare(`SELECT generation FROM conversation_session_generation_v2
    WHERE session_id='ctm-1'`).get().generation > generationBefore);
  assert.deepEqual(db.prepare(`SELECT stable_key,provider_message_digest FROM conversation_text_items_v2
    WHERE session_id='ctm-1' ORDER BY stable_key`).all(), [
    { stable_key: 'v2-keep', provider_message_digest: digest('keep') },
  ]);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM conversation_import_stage_v2
    WHERE session_id='ctm-1' AND provider_message_digest=?`).get(digest('secret')).n, 0);
  const activeProof = db.prepare(`SELECT state,verified_visible_count,verified_visible_digest
    FROM conversation_session_cutover_v2 WHERE session_id='ctm-1'`).get();
  assert.equal(activeProof.state, 'active');
  assert.equal(activeProof.verified_visible_count, 1);
  assert.notEqual(activeProof.verified_visible_digest, 'stale-proof');

  finalizePurgeJob(db, job.jobId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_purge_jobs').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_purge_peer_acks').get().n, 0);
  assert.equal(db.prepare("SELECT value FROM conversation_purge_metrics WHERE metric='completed'").get().value, 1);
  db.close();
});


test('v23 purge deletes and verifies v2 content when S2 is absent', () => {
  const db = fixture();
  db.exec('DROP TABLE session_message_rows');
  const intent = createPurgeIntent(db, closure(), { masterKey: KEY });
  const job = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'request-v23-v2-only',
  });
  fencePurgeJob(db, job.jobId, { masterKey: KEY });

  const result = purgeCtmPromptFamily(db, job.jobId, { masterKey: KEY });
  const verified = verifyCtmPromptFamilyAbsent(db, job.jobId, { masterKey: KEY });

  assert.ok(result.rowsDeleted > 0);
  assert.deepEqual(result.sourceIds, ['ctm-1']);
  assert.equal(verified.absent, true);
  assert.equal(verified.hits.rows, 0);
  assert.equal(verified.hits.smartRoutingSummaries, 0);
  assert.deepEqual(db.prepare(`SELECT stable_key FROM conversation_text_items_v2
    WHERE session_id='ctm-1' ORDER BY stable_key`).all(), [
    { stable_key: 'v2-keep' },
  ]);
  db.close();
});

test('post-flip purge deletes and verifies durable goal rows in core.db', () => {
  const db = fixture();
  const coreDb = new Database(':memory:');
  const telemetryDb = new Database(':memory:');
  coreDb.exec('CREATE TABLE ctm_runtime_goals (goal_id TEXT PRIMARY KEY,ctm_session_id TEXT)');
  telemetryDb.exec('CREATE TABLE smart_routing_summaries (ctm_session_id TEXT PRIMARY KEY,summary TEXT)');
  telemetryDb.prepare('INSERT INTO smart_routing_summaries VALUES (?,?)')
    .run('ctm-1', 'secret summary');
  coreDb.pragma('secure_delete=OFF');
  coreDb.prepare('INSERT INTO ctm_runtime_goals(goal_id,ctm_session_id) VALUES (?,?)')
    .run('goal-secret', 'ctm-1');
  db.exec('DROP TABLE ctm_runtime_goals');
  const resolveDb = (table) => {
    if (table === 'ctm_runtime_goals') return coreDb;
    if (table === 'smart_routing_summaries') return telemetryDb;
    return db;
  };

  const intent = createPurgeIntent(db, closure(), { masterKey: KEY });
  const job = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'request-post-flip-goal',
  });
  fencePurgeJob(db, job.jobId, { masterKey: KEY });
  purgeCtmPromptFamily(db, job.jobId, { masterKey: KEY, resolveDb });
  const deletedFromCore = coreDb.prepare(`SELECT COUNT(*) AS n FROM ctm_runtime_goals
    WHERE ctm_session_id='ctm-1'`).get().n === 0;
  const deletedFromTelemetry = telemetryDb.prepare(`SELECT COUNT(*) AS n
    FROM smart_routing_summaries WHERE ctm_session_id='ctm-1'`).get().n === 0;

  coreDb.prepare('DELETE FROM ctm_runtime_goals').run();
  coreDb.prepare('INSERT INTO ctm_runtime_goals(goal_id,ctm_session_id) VALUES (?,?)')
    .run('goal-verifier-sentinel', 'ctm-1');
  telemetryDb.prepare('INSERT INTO smart_routing_summaries VALUES (?,?)')
    .run('ctm-1', 'verifier sentinel');
  const verification = verifyCtmPromptFamilyAbsent(db, job.jobId, { masterKey: KEY, resolveDb });
  assert.deepEqual({
    deletedFromCore,
    deletedFromTelemetry,
    coreSecureDelete: coreDb.pragma('secure_delete', { simple: true }),
    telemetrySecureDelete: telemetryDb.pragma('secure_delete', { simple: true }),
    verifierAbsent: verification.absent,
    verifierRuntimeHits: verification.hits.runtime,
    verifierSummaryHits: verification.hits.smartRoutingSummaries,
  }, {
    deletedFromCore: true,
    deletedFromTelemetry: true,
    coreSecureDelete: 1,
    telemetrySecureDelete: 1,
    verifierAbsent: false,
    verifierRuntimeHits: 1,
    verifierSummaryHits: 1,
  });

  coreDb.close();
  telemetryDb.close();
  db.close();
});

test('CTM readiness fails closed when a closure-linked artifact has no owner adapter', () => {
  const db = fixture();
  createPurgeIntent(db, closure(), { masterKey: KEY });
  db.prepare(`INSERT INTO conversation_artifact_provenance (
    artifact_store,artifact_type,artifact_id,ctm_session_id,origin_turn_id,
    origin_attempt_id,source_message_id,content_generation
  ) VALUES (?,?,?,?,?,?,?,?)`).run(
    'review_artifacts', 'review', 'review-1', 'ctm-1', 'turn-secret', '', 'secret', 1,
  );
  const readiness = getCtmPromptPurgeReadiness(db, closure());
  assert.equal(readiness.ready, false);
  assert.equal(readiness.unsupportedArtifactCount, 1);
  assert.deepEqual(readiness.unsupportedStores, [{ store: 'review_artifacts', count: 1 }]);
  db.close();
});

test('CTM readiness rejects same-session legacy prompt executions without exact source identity', () => {
  const db = fixture();
  db.prepare(`INSERT INTO prompt_executions
    (id,session_id,role,source_message_id,message_text) VALUES (3,'provider-session','user','','legacy')`).run();
  const readiness = getCtmPromptPurgeReadiness(db, closure());
  assert.equal(readiness.ready, false);
  assert.deepEqual(readiness.unsupportedStores, [{ store: 'prompt_executions', count: 1 }]);
  db.close();
});
