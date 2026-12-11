'use strict';

const crypto = require('node:crypto');
const { ensureConversationKernelTables } = require('./conversation-source-registry');
const { isDomainSplitEnabled } = require('./domain-db-paths');
const { purgeConversationV2 } = require('./prompt-purge-v2');
const { ctmUsageTurnIdsBySession, purgeCtmUsageTurnClosure, countCtmUsageTurnClosure } = require('./prompt-purge-turn-targets');
const {
  countLegacyRows,
  purgeLegacyRowsAndManifest,
} = require('./prompt-purge-legacy-rows');

// Every table this module
// otherwise touches via the caller-supplied `db` handle is 'firehose' (stays in
// task-manager.db, so `db` — whatever it is — is already correct for those).
// sync_outbox and ctm_runtime_goals are 'core' and physically move to core.db once
// the split flips.
//
// This module does NOT open its own connection to reach it (that would be a second,
// unmanaged, unserialized writer to core.db — the domain split's whole point is ONE
// writer per file, owned by lib/db-owner-worker-client.js's worker; a side handle here
// defeats that, has no write-lock/WAL/busy-timeout, and nothing ever closes it). Instead
// the caller injects a resolver: `resolveDb(table) => handle`, the same shape as db.js's
// own `dbFor`. Callers that already have a live db.js module in scope pass ITS dbFor
// (workers/db-owner-worker.js's own `db`, db.js's own module-level `dbFor` for its
// internal call, each of hosted-sync-e2e.test.js's dbA/dbB passing its own instance's
// dbFor). Callers that don't pass one get the single-instance default below — safe for
// every ordinary (one db.js per process) caller, and never even invoked when the split
// is off (see the early return), which is every test in this module's own suite today.
//
// This used to be `require('../db')` lazily here. db.js also
// requires this module (to call verifyCtmClosureAbsent during legacy-backup restore
// verification), so the pair was a two-node cycle once db.js entered dependency-lint's
// cycleScope -- lazy-require only avoids Node's load-order partial-exports pitfall, it
// doesn't avoid a STATIC cycle (a text scan sees both require() calls regardless of
// timing). registerDefaultDbModule() inverts this direction: db.js registers itself
// here (at the one place it already requires this module) instead of this module
// reaching back into db.js, which leaves the edge one-directional.
let _defaultDbModule = null;
function registerDefaultDbModule(mod) {
  if (mod && typeof mod.dbFor === 'function') _defaultDbModule = mod;
}
function _defaultResolveDb(table, fallbackDb) {
  // Falls back to the CALLER'S handle when there is no registered db.js to ask. A caller
  // can legitimately hand us a bare handle it opened itself (tests, and any consumer that
  // never called initDb) — asking db.js for a routed handle then throws "Database not
  // initialized", which would turn a working purge into a hard failure. The caller's own
  // handle is both the best answer available and the pre-split-correct one.
  try {
    if (!_defaultDbModule) return fallbackDb;
    return _defaultDbModule.dbFor(table);
  } catch {
    return fallbackDb;
  }
}
function _sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

const { _syncOutboxDb, _runtimeGoalsDb, _smartRoutingSummaryDb } =
  require('./prompt-purge-owner-handles').createOwnerHandleResolvers({ isDomainSplitEnabled, defaultResolveDb: _defaultResolveDb });

const INTENT_TTL_MS = 5 * 60 * 1000;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;

function _masterKey(input) {
  if (Buffer.isBuffer(input) && input.length === 32) return input;
  const raw = String(input || process.env.CTM_PROMPT_PURGE_MASTER_KEY || '').trim();
  if (!raw) throw Object.assign(new Error('Prompt purge master key is not configured'), { code: 'hard_delete_key_unavailable' });
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw Object.assign(new Error('Prompt purge master key must be 32 bytes'), { code: 'hard_delete_key_invalid' });
  return key;
}

// Pin the GCM authentication tag to the full 128 bits. Without an
// explicit `authTagLength`, Node accepts a truncated tag on the decipher side, so a
// 4-byte tag (2^32 forgery space) verifies as authentic. Both directions set it.
const GCM_OPTIONS = { authTagLength: 16 };

function _encrypt(key, value, aad = '') {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, GCM_OPTIONS);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { ciphertext, nonce, tag: cipher.getAuthTag() };
}

function _decrypt(key, row, prefix, aad = '', cipherField = `${prefix}_cipher`) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, row[`${prefix}_nonce`], GCM_OPTIONS);
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(row[`${prefix}_tag`]);
  return JSON.parse(Buffer.concat([
    decipher.update(row[cipherField]),
    decipher.final(),
  ]).toString('utf8'));
}

function generationEtag(generations = {}) {
  return `"${crypto.createHash('sha256').update(JSON.stringify(
    Object.entries(generations).map(([id, generation]) => [String(id), Number(generation)]).sort(),
  )).digest('base64url')}"`;
}

function _currentGeneration(db, sessionId) {
  ensureConversationKernelTables(db);
  const id = String(sessionId);
  const row = db.prepare('SELECT content_generation,purge_fenced FROM conversation_content_generations WHERE ctm_session_id=?').get(id);
  if (row) return { generation: Number(row.content_generation || 1), fenced: !!row.purge_fenced };
  let generation = 1;
  try {
    generation = Number(db.prepare('SELECT content_generation FROM ctm_sessions WHERE id=?')
      .get(id)?.content_generation || 1);
  } catch (error) {
    if (!/no such (table|column)/.test(String(error?.message || ''))) throw error;
  }
  db.prepare(`INSERT OR IGNORE INTO conversation_content_generations
    (ctm_session_id,content_generation,purge_fenced) VALUES (?, ?, 0)`).run(id, generation);
  return { generation, fenced: false };
}

function createPurgeIntent(db, closure, { masterKey, now = Date.now(), ttlMs = INTENT_TTL_MS } = {}) {
  ensureConversationKernelTables(db);
  const key = _masterKey(masterKey);
  db.prepare(`DELETE FROM conversation_purge_intents
    WHERE consumed_at IS NULL AND expires_at<=?`).run(now);
  const intentId = crypto.randomUUID();
  const ctmSessions = Array.from(new Set((closure.ctmSessionIds || closure.sessions || []).map(String).filter(Boolean))).sort();
  const generations = Object.fromEntries(ctmSessions.map((id) => [id, _currentGeneration(db, id).generation]));
  const payload = {
    ...closure,
    ctmSessionIds: ctmSessions,
    ctmGenerations: generations,
    ctmUsageTurnIdsBySession: ctmUsageTurnIdsBySession(db, ctmSessions, closure.sourceMessageIds),
  };
  const etag = generationEtag(generations);
  const encrypted = _encrypt(key, payload, intentId);
  db.prepare(`INSERT INTO conversation_purge_intents
    (intent_id,payload_cipher,payload_nonce,payload_tag,impact_json,generation_etag,expires_at,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    intentId, encrypted.ciphertext, encrypted.nonce, encrypted.tag,
    JSON.stringify(closure.impact || {}), etag, now + ttlMs, now,
  );
  return { intentId, generationEtag: etag, expiresAt: now + ttlMs, impact: closure.impact || {} };
}

function readPurgeIntent(db, intentId, { masterKey, now = Date.now(), consume = false } = {}) {
  ensureConversationKernelTables(db);
  const id = String(intentId || '');
  const row = db.prepare('SELECT * FROM conversation_purge_intents WHERE intent_id=?').get(id);
  if (row && !row.consumed_at && Number(row.expires_at) <= now) {
    db.prepare('DELETE FROM conversation_purge_intents WHERE intent_id=? AND consumed_at IS NULL').run(id);
  }
  if (!row || Number(row.expires_at) <= now || row.consumed_at) {
    throw Object.assign(new Error('Prompt purge intent is missing or expired'), { code: 'purge_intent_expired' });
  }
  const closure = _decrypt(_masterKey(masterKey), row, 'payload', id);
  if (consume) db.prepare('UPDATE conversation_purge_intents SET consumed_at=? WHERE intent_id=? AND consumed_at IS NULL').run(now, id);
  return { closure, generationEtag: row.generation_etag, impact: JSON.parse(row.impact_json || '{}') };
}

function startPurgeJob(db, intentId, { masterKey, ifMatch, idempotencyKey, now = Date.now() } = {}) {
  ensureConversationKernelTables(db);
  const master = _masterKey(masterKey);
  if (!String(idempotencyKey || '').trim()) {
    throw Object.assign(new Error('Idempotency-Key is required'), { code: 'idempotency_key_required' });
  }
  const idempotencyHash = crypto.createHash('sha256').update(String(idempotencyKey)).digest('base64url');
  const jobId = crypto.createHash('sha256').update(`${intentId}:${idempotencyKey}`).digest('base64url');
  const existing = readPurgeJob(db, jobId, { masterKey: master });
  if (existing) {
    return {
      jobId,
      phase: existing.row.phase,
      impact: JSON.parse(existing.row.impact_json || '{}'),
      closure: existing.closure,
      replay: true,
    };
  }
  const intent = readPurgeIntent(db, intentId, { masterKey: master, now, consume: false });
  if (!ifMatch || String(ifMatch) !== String(intent.generationEtag)) {
    throw Object.assign(new Error('Conversation content generation changed'), { code: 'generation_changed' });
  }
  for (const [sessionId, expected] of Object.entries(intent.closure.ctmGenerations || {})) {
    const current = _currentGeneration(db, sessionId);
    if (current.generation !== Number(expected) || current.fenced) {
      throw Object.assign(new Error('Conversation content generation changed'), { code: 'generation_changed' });
    }
  }
  const jobKey = crypto.randomBytes(32);
  const closureEncrypted = _encrypt(jobKey, intent.closure, jobId);
  const wrapped = _encrypt(master, { key: jobKey.toString('base64') }, jobId);
  db.prepare(`INSERT OR IGNORE INTO conversation_purge_jobs
    (job_id,intent_id,idempotency_hash,phase,closure_cipher,closure_nonce,closure_tag,wrapped_key,wrapped_key_nonce,
     wrapped_key_tag,impact_json,expires_at,created_at,updated_at)
    VALUES (?,?,?,'PLANNED',?,?,?,?,?,?,?,?,?,?)`).run(
    jobId, String(intentId), idempotencyHash,
    closureEncrypted.ciphertext, closureEncrypted.nonce, closureEncrypted.tag,
    wrapped.ciphertext, wrapped.nonce, wrapped.tag,
    JSON.stringify(intent.impact || {}), now + JOB_TTL_MS, now, now,
  );
  db.prepare('UPDATE conversation_purge_intents SET consumed_at=? WHERE intent_id=?').run(now, intentId);
  return { jobId, phase: 'PLANNED', impact: intent.impact, closure: intent.closure };
}

function readPurgeJob(db, jobId, { masterKey } = {}) {
  ensureConversationKernelTables(db);
  const id = String(jobId || '');
  const row = db.prepare('SELECT * FROM conversation_purge_jobs WHERE job_id=?').get(id);
  if (!row) return null;
  const wrapped = _decrypt(_masterKey(masterKey), row, 'wrapped_key', id, 'wrapped_key');
  const closure = _decrypt(Buffer.from(wrapped.key, 'base64'), row, 'closure', id);
  return { row, closure };
}

function listPendingPurgeJobs(db, { masterKey } = {}) {
  ensureConversationKernelTables(db);
  return db.prepare(`SELECT job_id FROM conversation_purge_jobs
    WHERE phase NOT IN ('COMPLETE','FINALIZED') ORDER BY created_at,job_id`).all()
    .map((row) => {
      const job = readPurgeJob(db, row.job_id, { masterKey });
      return job ? {
        jobId: row.job_id,
        phase: job.row.phase,
        impact: JSON.parse(job.row.impact_json || '{}'),
        closure: job.closure,
      } : null;
    }).filter(Boolean);
}

function setPurgeJobPhase(db, jobId, phase, errorCode = '') {
  ensureConversationKernelTables(db);
  const result = db.prepare(`UPDATE conversation_purge_jobs SET phase=?,last_error_code=?,
    retry_count=retry_count+CASE WHEN ?!='' THEN 1 ELSE 0 END,updated_at=? WHERE job_id=?`)
    .run(String(phase), String(errorCode || ''), String(errorCode || ''), Date.now(), String(jobId));
  if (!result.changes) throw Object.assign(new Error('Prompt purge job not found'), { code: 'purge_job_not_found' });
}

function fencePurgeJob(db, jobId, { masterKey } = {}) {
  const job = readPurgeJob(db, jobId, { masterKey });
  if (!job) throw Object.assign(new Error('Prompt purge job not found'), { code: 'purge_job_not_found' });
  const generationEntries = Object.entries(job.closure.ctmGenerations || {});
  const alreadyAdvanced = generationEntries.length > 0 && generationEntries.every(([sessionId, expected]) => {
    const current = _currentGeneration(db, sessionId);
    return current.generation === Number(expected) + 1 && current.fenced;
  });
  if (alreadyAdvanced) {
    return Object.fromEntries(generationEntries.map(([sessionId]) => [
      sessionId, _currentGeneration(db, sessionId).generation,
    ]));
  }
  const transaction = db.transaction(() => {
    for (const [sessionId, expected] of Object.entries(job.closure.ctmGenerations || {})) {
      const current = _currentGeneration(db, sessionId);
      if (current.generation !== Number(expected) || current.fenced) {
        throw Object.assign(new Error('Conversation content generation changed'), { code: 'generation_changed' });
      }
    }
    for (const sessionId of Object.keys(job.closure.ctmGenerations || {}).sort()) {
      db.prepare(`UPDATE conversation_content_generations
        SET content_generation=content_generation+1,purge_fenced=1,updated_at=datetime('now')
        WHERE ctm_session_id=?`).run(sessionId);
      try {
        db.prepare('UPDATE ctm_sessions SET content_generation=content_generation+1 WHERE id=?').run(sessionId);
      } catch (error) {
        if (!/no such (table|column)/.test(String(error?.message || ''))) throw error;
      }
      db.prepare('UPDATE conversation_sources SET content_generation=content_generation+1 WHERE canonical_session_id=?').run(sessionId);
    }
    setPurgeJobPhase(db, jobId, 'PURGING_LIVE_STORES');
  });
  transaction.immediate ? transaction.immediate() : transaction();
  return Object.fromEntries(Object.keys(job.closure.ctmGenerations || {}).map((sessionId) => [
    sessionId, _currentGeneration(db, sessionId).generation,
  ]));
}

function _marks(ids) {
  return Array.from({ length: ids.length }, () => '?').join(',');
}

function _tableHasColumn(db, table, column) {
  if (!/^[A-Za-z0-9_]+$/.test(String(table || ''))) throw new Error('invalid table name');
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

function getCtmPromptPurgeReadiness(db, closure = {}) {
  ensureConversationKernelTables(db);
  const sourceIds = Array.from(new Set((closure.sourceMessageIds || []).map(String).filter(Boolean)));
  const turnIds = Array.from(new Set((closure.turns || []).map(String).filter(Boolean)));
  const attemptIds = Array.from(new Set((closure.attempts || []).map(String).filter(Boolean)));
  const clauses = [];
  const params = [];
  for (const [column, ids] of [
    ['source_message_id', sourceIds],
    ['origin_turn_id', turnIds],
    ['origin_attempt_id', attemptIds],
  ]) {
    if (!ids.length) continue;
    clauses.push(`${column} IN (${_marks(ids)})`);
    params.push(...ids);
  }
  if (!clauses.length) {
    return { ready: true, unsupportedArtifactCount: 0, unsupportedStores: [], reason: '' };
  }
  const stores = db.prepare(`SELECT artifact_store AS store,COUNT(DISTINCT artifact_type || char(0) || artifact_id) AS count
    FROM conversation_artifact_provenance WHERE ${clauses.map((clause) => `(${clause})`).join(' OR ')}
    GROUP BY artifact_store ORDER BY artifact_store`).all(...params)
    .map((row) => ({ store: String(row.store), count: Number(row.count || 0) }));
  let promptExecutionUnqualified = 0;
  const conversationIds = Array.from(new Set((closure.sessions || []).map(String).filter(Boolean)));
  try {
    if (conversationIds.length && _tableHasColumn(db, 'prompt_executions', 'source_message_id')) {
      promptExecutionUnqualified = Number(db.prepare(`SELECT COUNT(*) AS n FROM prompt_executions
        WHERE role='user' AND session_id IN (${_marks(conversationIds)})
          AND COALESCE(source_message_id,'')=''`).get(...conversationIds)?.n || 0);
    } else if (conversationIds.length) {
      promptExecutionUnqualified = Number(db.prepare(`SELECT COUNT(*) AS n FROM prompt_executions
        WHERE role='user' AND session_id IN (${_marks(conversationIds)})`).get(...conversationIds)?.n || 0);
    }
  } catch (error) {
    if (!/no such table/.test(String(error?.message || ''))) throw error;
  }
  if (promptExecutionUnqualified) {
    stores.push({ store: 'prompt_executions', count: promptExecutionUnqualified });
  }
  const unsupportedArtifactCount = stores.reduce((sum, row) => sum + row.count, 0);
  return {
    ready: unsupportedArtifactCount === 0,
    unsupportedArtifactCount,
    unsupportedStores: stores,
    reason: unsupportedArtifactCount ? 'ctm_artifact_store_unqualified' : '',
  };
}

function purgeCtmPromptFamily(db, jobId, { masterKey, resolveDb } = {}) {
  const job = readPurgeJob(db, jobId, { masterKey });
  if (!job) throw Object.assign(new Error('Prompt purge job not found'), { code: 'purge_job_not_found' });
  const closure = job.closure;
  const sourceIds = Array.from(new Set((closure.sourceMessageIds || []).map(String).filter(Boolean)));
  const turnIds = Array.from(new Set([...(closure.turns || []), ...(closure.attempts || [])]
    .map(String).filter(Boolean)));
  const runtimeIds = Array.from(new Set([...turnIds, ...sourceIds]));
  const sessionIds = Array.from(new Set((closure.ctmSessionIds || []).map(String).filter(Boolean)));
  const eventKeys = sourceIds.flatMap((id) => [`ctm-jsonl:provider:${id}`, `live-submit:provider:${id}`]);
  let rowsDeleted = 0;
  const transaction = db.transaction(() => {
    db.pragma('secure_delete=ON');
    for (const sessionId of sessionIds) {
      if (!_currentGeneration(db, sessionId).fenced) {
        throw Object.assign(new Error('Prompt purge generation is not fenced'), { code: 'purge_fence_missing' });
      }
      try {
        // The goal row owns the entire durable objective ledger by cascading
        // foreign keys. Purge the session-scoped root even when the closure did
        // not enumerate every attempt/evidence/event identifier.
        const runtimeGoalsDb = _runtimeGoalsDb(db, resolveDb);
        runtimeGoalsDb.pragma('secure_delete=ON');
        runtimeGoalsDb.prepare('DELETE FROM ctm_runtime_goals WHERE ctm_session_id=?').run(sessionId);
      } catch (error) {
        if (!/no such table/.test(String(error?.message || ''))) throw error;
      }
      if (runtimeIds.length) {
        for (const table of ['ctm_runtime_events', 'ctm_runtime_turns', 'ctm_runtime_route_snapshots', 'ctm_runtime_approvals']) {
          try {
            db.prepare(`DELETE FROM ${table} WHERE ctm_session_id=? AND turn_id IN (${_marks(runtimeIds)})`)
              .run(sessionId, ...runtimeIds);
          } catch (error) {
            if (!/no such table/.test(String(error?.message || ''))) throw error;
          }
        }
      }
      if (sourceIds.length) {
        try {
          db.prepare(`DELETE FROM ctm_runtime_input_envelopes WHERE ctm_session_id=?
            AND input_id IN (${_marks(sourceIds)})`).run(sessionId, ...sourceIds);
        } catch (error) {
          if (!/no such table/.test(String(error?.message || ''))) throw error;
        }
        try {
          db.prepare(`DELETE FROM ctm_runtime_events WHERE ctm_session_id=?
            AND event_id IN (${_marks(sourceIds)})`).run(sessionId, ...sourceIds);
        } catch (error) {
          if (!/no such table/.test(String(error?.message || ''))) throw error;
        }
        try {
          db.prepare(`DELETE FROM ctm_runtime_approvals WHERE ctm_session_id=?
            AND source_event_id IN (${_marks(sourceIds)})`).run(sessionId, ...sourceIds);
        } catch (error) {
          if (!/no such table/.test(String(error?.message || ''))) throw error;
        }
      }
      rowsDeleted += purgeLegacyRowsAndManifest(db, { sessionId, sourceIds, eventKeys });
      rowsDeleted += purgeConversationV2(db, sessionId, sourceIds, eventKeys);
      rowsDeleted += require('./storage/session-artifacts-store').deleteArtifactRefsForPurgedTurns(db, { sessionId, turnIds }).deleted; // (size-frozen file: inline require; rule in the store)
      try {
        const summaryDb = _smartRoutingSummaryDb(db, resolveDb);
        summaryDb.pragma('secure_delete=ON');
        rowsDeleted += Number(summaryDb.prepare(
          'DELETE FROM smart_routing_summaries WHERE ctm_session_id=?',
        ).run(sessionId).changes || 0);
      } catch (error) {
        if (!/no such table/.test(String(error?.message || ''))) throw error;
      }
      if (sourceIds.length) {
        db.prepare(`DELETE FROM conversation_artifact_provenance WHERE ctm_session_id=?
          AND source_message_id IN (${_marks(sourceIds)})`).run(sessionId, ...sourceIds);
        db.prepare(`DELETE FROM conversation_attachment_refs WHERE ctm_session_id=?
          AND source_message_id IN (${_marks(sourceIds)})`).run(sessionId, ...sourceIds);
      }
      db.prepare(`UPDATE conversation_projection_state SET
        projection_epoch=projection_epoch+1,ordering_epoch=ordering_epoch+1,
        state='catching_up',last_error='',updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
      for (const [table, column] of [
        ['memda_history_projection_manifests', 'ctm_session_id'],
        ['session_messages', 'ctm_session_id'],
        ['session_analyses', 'ctm_session_id'],
        ['session_diagnostics', 'session_id'], ['lead_model_pin_scans', 'ctm_session_id'], // The per-session no-echo scan offset, purged with the session
      ]) {
        try {
          db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(sessionId);
        } catch (error) {
          if (!/no such (table|column)/.test(String(error?.message || ''))) throw error;
        }
      }
      try {
        _syncOutboxDb(db, resolveDb).prepare("DELETE FROM sync_outbox WHERE entity_type='ctm_session' AND entity_id=?").run(sessionId);
      } catch (error) {
        if (!/no such (table|column)/.test(String(error?.message || ''))) throw error;
      }
    }
    purgeCtmUsageTurnClosure(db, closure, { resolveDb, defaultResolveDb: _defaultResolveDb });
    if (sourceIds.length) {
      try {
        if (_tableHasColumn(db, 'prompt_executions', 'source_message_id')) {
          rowsDeleted += Number(db.prepare(`DELETE FROM prompt_executions
            WHERE source_message_id IN (${_marks(sourceIds)})`).run(...sourceIds).changes || 0);
        }
      } catch (error) {
        if (!/no such table/.test(String(error?.message || ''))) throw error;
      }
    }
    setPurgeJobPhase(db, jobId, 'PURGING_PEERS');
  });
  transaction.immediate ? transaction.immediate() : transaction();
  return { rowsDeleted, sourceIds: sessionIds };
}

function verifyCtmClosureAbsent(db, closure = {}, { resolveDb } = {}) {
  const sourceIds = Array.from(new Set((closure.sourceMessageIds || []).map(String).filter(Boolean)));
  const turnIds = Array.from(new Set([...(closure.turns || []), ...(closure.attempts || [])]
    .map(String).filter(Boolean)));
  const runtimeIds = Array.from(new Set([...turnIds, ...sourceIds]));
  const sessionIds = Array.from(new Set((closure.ctmSessionIds || []).map(String).filter(Boolean)));
  const eventKeys = sourceIds.flatMap((id) => [`ctm-jsonl:provider:${id}`, `live-submit:provider:${id}`]);
  const hits = { rows: 0, manifests: 0, provenance: 0, attachments: 0, smartRoutingSummaries: 0 };
  hits.usageObservations = (sourceIds.length || sessionIds.some((id) => (closure.ctmUsageTurnIdsBySession?.[id] || []).length)) ? countCtmUsageTurnClosure(db, closure, { resolveDb, defaultResolveDb: _defaultResolveDb }) : 0;
  if (sourceIds.length) {
    hits.rows = countLegacyRows(db, sourceIds, eventKeys);
    hits.manifests = Number(db.prepare(`SELECT COUNT(*) AS n FROM conversation_source_manifest
      WHERE source_event_key IN (${_marks(eventKeys)})`).get(...eventKeys)?.n || 0);
    hits.provenance = Number(db.prepare(`SELECT COUNT(*) AS n FROM conversation_artifact_provenance
      WHERE source_message_id IN (${_marks(sourceIds)})`).get(...sourceIds)?.n || 0);
    hits.attachments = Number(db.prepare(`SELECT COUNT(*) AS n FROM conversation_attachment_refs
      WHERE source_message_id IN (${_marks(sourceIds)})`).get(...sourceIds)?.n || 0);
    try {
      hits.promptExecutions = _tableHasColumn(db, 'prompt_executions', 'source_message_id')
        ? Number(db.prepare(`SELECT COUNT(*) AS n FROM prompt_executions
          WHERE source_message_id IN (${_marks(sourceIds)})`).get(...sourceIds)?.n || 0)
        : 0;
    } catch (error) {
      if (!/no such table/.test(String(error?.message || ''))) throw error;
      hits.promptExecutions = 0;
    }
  }
  hits.runtime = 0;
  for (const sessionId of sessionIds) {
    try {
      hits.runtime += Number(_runtimeGoalsDb(db, resolveDb).prepare(`SELECT COUNT(*) AS n FROM ctm_runtime_goals
        WHERE ctm_session_id=?`).get(sessionId)?.n || 0);
    } catch (error) {
      if (!/no such table/.test(String(error?.message || ''))) throw error;
    }
    if (runtimeIds.length) {
      for (const table of ['ctm_runtime_events', 'ctm_runtime_turns', 'ctm_runtime_route_snapshots', 'ctm_runtime_approvals']) {
        try {
          hits.runtime += Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}
            WHERE ctm_session_id=? AND turn_id IN (${_marks(runtimeIds)})`).get(sessionId, ...runtimeIds)?.n || 0);
        } catch (error) {
          if (!/no such table/.test(String(error?.message || ''))) throw error;
        }
      }
    }
    if (sourceIds.length) {
      try {
        hits.runtime += Number(db.prepare(`SELECT COUNT(*) AS n FROM ctm_runtime_input_envelopes
          WHERE ctm_session_id=? AND input_id IN (${_marks(sourceIds)})`).get(sessionId, ...sourceIds)?.n || 0);
      } catch (error) {
        if (!/no such table/.test(String(error?.message || ''))) throw error;
      }
    }
  }
  hits.sessionCaches = 0;
  for (const sessionId of sessionIds) {
    try {
      hits.smartRoutingSummaries += Number(_smartRoutingSummaryDb(db, resolveDb)
        .prepare('SELECT COUNT(*) AS n FROM smart_routing_summaries WHERE ctm_session_id=?')
        .get(sessionId)?.n || 0);
    } catch (error) {
      if (!/no such table/.test(String(error?.message || ''))) throw error;
    }
    for (const [table, column] of [
      ['session_messages', 'ctm_session_id'],
      ['session_analyses', 'ctm_session_id'],
      ['session_diagnostics', 'session_id'], ['lead_model_pin_scans', 'ctm_session_id'], // The recorded no-echo scan offset, purged with the session like the pin row
    ]) {
      try {
        hits.sessionCaches += Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column}=?`)
          .get(sessionId)?.n || 0);
      } catch (error) {
        if (!/no such table/.test(String(error?.message || ''))) throw error;
      }
    }
    try {
      hits.sessionCaches += Number(_syncOutboxDb(db, resolveDb).prepare(`SELECT COUNT(*) AS n FROM sync_outbox
        WHERE entity_type='ctm_session' AND entity_id=?`).get(sessionId)?.n || 0);
    } catch (error) {
      if (!/no such table/.test(String(error?.message || ''))) throw error;
    }
  }
  hits.canonicalV2 = 0;
  const messageDigests = sourceIds.map(_sha256);
  const sourceEventDigests = eventKeys.map(_sha256);
  for (const sessionId of sessionIds) {
    for (const table of ['conversation_text_items_v2', 'conversation_import_stage_v2']) {
      if (!_tableExists(db, table)) continue;
      const clauses = [];
      const params = [sessionId];
      if (messageDigests.length) {
        clauses.push(`provider_message_digest IN (${_marks(messageDigests)})`);
        params.push(...messageDigests);
      }
      if (sourceEventDigests.length) {
        clauses.push(`source_event_digest IN (${_marks(sourceEventDigests)})`);
        params.push(...sourceEventDigests);
      }
      if (clauses.length) {
        hits.canonicalV2 += Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}
          WHERE session_id=? AND (${clauses.join(' OR ')})`).get(...params)?.n || 0);
      }
    }
  }
  return { absent: Object.values(hits).every((n) => n === 0), hits };
}

function verifyCtmPromptFamilyAbsent(db, jobId, { masterKey, resolveDb } = {}) {
  const job = readPurgeJob(db, jobId, { masterKey });
  if (!job) return { absent: true, hits: {} };
  return verifyCtmClosureAbsent(db, job.closure, { resolveDb });
}

function finalizePurgeJob(db, jobId) {
  ensureConversationKernelTables(db);
  const transaction = db.transaction(() => {
    const job = db.prepare('SELECT phase FROM conversation_purge_jobs WHERE job_id=?').get(jobId);
    if (!job) return;
    db.prepare('DELETE FROM conversation_purge_peer_acks WHERE job_id=?').run(jobId);
    db.prepare('DELETE FROM conversation_purge_jobs WHERE job_id=?').run(jobId);
    db.prepare('DELETE FROM conversation_purge_intents WHERE consumed_at IS NOT NULL OR expires_at<=?').run(Date.now());
    db.prepare(`INSERT INTO conversation_purge_metrics(metric,value) VALUES ('completed',1)
      ON CONFLICT(metric) DO UPDATE SET value=value+1,updated_at=datetime('now')`).run();
  });
  transaction();
}

function releasePurgeFence(db, sessionIds = []) {
  ensureConversationKernelTables(db);
  for (const sessionId of sessionIds) {
    db.prepare(`UPDATE conversation_content_generations SET purge_fenced=0,updated_at=datetime('now')
      WHERE ctm_session_id=?`).run(String(sessionId));
  }
}

function recordPurgePeerAck(db, input = {}) {
  ensureConversationKernelTables(db);
  const jobId = String(input.jobId || input.job_id || '').trim();
  const peerInstanceId = String(input.peerInstanceId || input.peer_instance_id || '').trim();
  const contentGeneration = Math.max(1, Number(input.contentGeneration || input.content_generation || 0) || 0);
  if (!jobId || !peerInstanceId || !contentGeneration) throw new Error('invalid_peer_purge_ack');
  const peerHash = crypto.createHash('sha256').update(peerInstanceId).digest('base64url');
  db.prepare(`
    INSERT INTO conversation_purge_peer_acks (
      job_id, peer_instance_hash, content_generation, phase, verified_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(job_id, peer_instance_hash) DO UPDATE SET
      content_generation = MAX(conversation_purge_peer_acks.content_generation, excluded.content_generation),
      phase = excluded.phase,
      verified_at = excluded.verified_at
  `).run(jobId, peerHash, contentGeneration, String(input.phase || 'verified'), Date.now());
  return { ok: true, peerInstanceHash: peerHash, contentGeneration };
}

function listPurgePeerAcks(db, jobId) {
  ensureConversationKernelTables(db);
  return db.prepare(`
    SELECT peer_instance_hash, content_generation, phase, verified_at
    FROM conversation_purge_peer_acks
    WHERE job_id = ?
    ORDER BY peer_instance_hash
  `).all(String(jobId || '')).map((row) => ({
    peerInstanceHash: row.peer_instance_hash,
    contentGeneration: Number(row.content_generation || 0),
    phase: row.phase,
    verifiedAt: Number(row.verified_at || 0),
  }));
}

module.exports = {
  createPurgeIntent,
  fencePurgeJob,
  finalizePurgeJob,
  generationEtag,
  getCtmPromptPurgeReadiness,
  listPendingPurgeJobs,
  listPurgePeerAcks,
  purgeCtmPromptFamily,
  readPurgeIntent,
  readPurgeJob,
  recordPurgePeerAck,
  releasePurgeFence,
  setPurgeJobPhase,
  startPurgeJob,
  verifyCtmPromptFamilyAbsent,
  verifyCtmClosureAbsent,
  registerDefaultDbModule,
};
