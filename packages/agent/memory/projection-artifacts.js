'use strict';

// Provenance for knowledge
// notes derived from a CTM conversation projection.
//
// A CTM prompt imported by the real subscriber (loops/brain-custom-writes.js:
// applyConversationFeedPage / applyConversationSnapshotPage / finishConversationBootstrap) is a
// visible `user_prompt` row in conversation_projection_v2 marked origin='ctm' — and NOTHING else:
// no canonical conversation_sessions / conversation_turns row is ever created for it. The canonical
// Chat registrar (conversation/prompt-purge.js:registerArtifactProvenance) resolves a synthetic
// Chat turn, so it can never qualify such a source. This module is the SEPARATE registrar for
// verified CTM-origin projections: it re-reads the LIVE projection, checks the exact
// session/turn/revision/kind and the recorded CTM origin, and records the artifact in the EXISTING
// conversation_artifact_provenance ledger (artifact_type 'agent-memory-projection') — no new table,
// no migration, no canonical Chat row invented, and the canonical registrar stays strict.
//
//   registerProjectionArtifact(db, { artifactId, sourceId, sessionId, turnId, revision })
//     -> { artifactStore, artifactType, artifactId, sessionId, sourceMessageId, contentGeneration }
//     throws a typed `prompt_provenance_required` error on ANY mismatch (missing/invisible source,
//     wrong session/turn/kind, changed SHA-256 text revision, absent or non-CTM origin).
//
//   invalidateProjectionArtifacts(db, stableKeys)
//     -> { knowledgeIds: string[] }
//     removes the whole composite note (row, lineage rows and vector references — legacy
//     embedding_map/vec rows and content-addressed embedding_refs rows) for every knowledge artifact
//     registered against those exact projection sources. A note that quotes several sources is
//     invalidated by ANY one of them: a readable composite note cannot be kept by merely dropping an
//     id from its body. Each supplied stable key is OPAQUE (verbatim conversation_projection_v2
//     .stable_key — never trimmed, never un-prefixed) and the statements are batched at 250 ids so an
//     unbounded set of sources cannot exceed SQLite's bound-variable limit.
//
// BOTH are synchronous and run on the caller's (owner) connection INSIDE the caller's transaction:
// registration happens after the note insert and before commit; invalidation happens before the
// cited source is changed or deleted.

const crypto = require('node:crypto');
const { PROJECTION_PREFIX } = require('../brain/agent-memory-evidence');
const { deleteEmbeddingsForEntitiesSync, deleteKnowledgeRowsSync } = require('../brain/memory-delete');

const ARTIFACT_STORE = 'knowledge';
const ARTIFACT_TYPE = 'agent-memory-projection';
const PROVENANCE_TABLE = 'conversation_artifact_provenance';
// Content-addressed embedding refs, owned by packages/agent/embeddings/vector-store.js. Named here rather
// than required so the delete path stays synchronous and dependency-free.
const CAS_REFS_TABLE = 'embedding_refs';

// The public evidence revision is SHA256 of the EXACT source text — not the projection's
// content_hash, which also folds in the row kind and would not match the caller's revision.
function _sourceRevision(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

// 'conversation-v2:<stable_key>' -> '<stable_key>', or null for anything else.
function _stableKey(sourceId) {
  const id = typeof sourceId === 'string' ? sourceId.trim() : '';
  if (!id.startsWith(PROJECTION_PREFIX)) return null;
  const key = id.slice(PROJECTION_PREFIX.length);
  return key ? key : null;
}

function _provenanceError(message) {
  return Object.assign(new Error(message), { code: 'prompt_provenance_required' });
}

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(String(table));
}

// Is this source id a projection row this store has marked origin='ctm'? This is the ROUTING
// predicate: only a verified CTM-origin projection goes to registerProjectionArtifact below; an
// unmarked projection (or one owned by 'memda') keeps the canonical registrar and its fenced,
// canonical-Chat-row behaviour.
function isCtmOriginProjection(db, sourceId) {
  const stableKey = _stableKey(sourceId);
  if (!db || !stableKey) return false;
  return !!db.prepare("SELECT 1 FROM conversation_projection_origins_v2 WHERE stable_key = ? AND origin = 'ctm'")
    .get(stableKey);
}

// Register one knowledge artifact against the exact CTM projection it quotes. Throws on any
// mismatch; the caller's transaction is what rolls the note back.
function registerProjectionArtifact(db, { artifactId, sourceId, sessionId, turnId, revision } = {}) {
  if (!db) throw new TypeError('db is required');
  const artifact = typeof artifactId === 'string' ? artifactId.trim() : '';
  const source = typeof sourceId === 'string' ? sourceId.trim() : '';
  const session = typeof sessionId === 'string' ? sessionId.trim() : '';
  const turn = typeof turnId === 'string' ? turnId.trim() : '';
  const expected = typeof revision === 'string' ? revision.trim().toLowerCase() : '';
  const stableKey = _stableKey(source);
  if (!artifact || !stableKey || !session || !turn || !/^[a-f0-9]{64}$/.test(expected)) {
    throw _provenanceError('Projection provenance requires an exact artifact, source, session, turn and revision');
  }
  const row = db.prepare(`SELECT session_id,turn_id,kind,text,visible,content_version
      FROM conversation_projection_v2 WHERE stable_key = ?`).get(stableKey);
  if (!row || Number(row.visible) !== 1 || String(row.kind) !== 'user_prompt'
      || String(row.session_id) !== session || String(row.turn_id) !== turn) {
    throw _provenanceError('Projection source does not resolve to this session, turn and user prompt');
  }
  if (_sourceRevision(row.text) !== expected) {
    throw _provenanceError('Projection source revision changed');
  }
  if (!isCtmOriginProjection(db, source)) {
    throw _provenanceError('Projection source is not a CTM-origin projection');
  }
  const contentGeneration = Number(row.content_version) || 1;
  db.prepare(`INSERT INTO ${PROVENANCE_TABLE} (
    artifact_store,artifact_type,artifact_id,session_id,origin_turn_id,origin_attempt_id,
    source_message_id,content_generation
  ) VALUES (?,?,?,?,?,'',?,?)
  ON CONFLICT(artifact_store,artifact_type,artifact_id,session_id,origin_turn_id,origin_attempt_id,source_message_id)
  DO UPDATE SET content_generation=excluded.content_generation`).run(
    ARTIFACT_STORE, ARTIFACT_TYPE, artifact, session, turn, source, contentGeneration,
  );
  return {
    artifactStore: ARTIFACT_STORE,
    artifactType: ARTIFACT_TYPE,
    artifactId: artifact,
    sessionId: session,
    sourceMessageId: source,
    contentGeneration,
  };
}

// The knowledge ids registered against one exact projection source — read from the INDEXED
// provenance ledger, so unregistered rows are never swept up.
function _registeredArtifactIds(db, sourceId) {
  return db.prepare(`SELECT DISTINCT artifact_id FROM ${PROVENANCE_TABLE}
     WHERE artifact_store = ? AND artifact_type = ? AND source_message_id = ?`)
    .all(ARTIFACT_STORE, ARTIFACT_TYPE, sourceId)
    .map((row) => String(row.artifact_id))
    .filter(Boolean);
}

// One statement's worth of ids. The same 250-wide batching brain/memory-delete.js uses: a session's
// CTM rows, and therefore the artifacts registered against them, are unbounded, and a single
// `IN (?,?,…)` would eventually exceed SQLite's bound-variable limit. Cleanup is never capped or
// skipped — every batch runs, in the caller's transaction.
const CHUNK = 250;

function _chunked(list, size = CHUNK) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// The projection source id for one supplied stable key. Stable keys are OPAQUE: callers pass the
// verbatim value of conversation_projection_v2.stable_key, so it is never trimmed and never
// un-prefixed. A key that itself begins with the prefix — a legitimate
// 'conversation-v2:literal-key' — therefore resolves to 'conversation-v2:conversation-v2:literal-key',
// which is exactly the source_message_id the registrar recorded for it.
function _sourceIdForStableKey(value) {
  if (typeof value === 'string') return value === '' ? null : `${PROJECTION_PREFIX}${value}`;
  if (typeof value === 'number' && Number.isFinite(value)) return `${PROJECTION_PREFIX}${String(value)}`;
  return null;
}

// Drop the whole note for every artifact registered against these projection stable keys: the
// composite row itself (all of its quoted text goes with it), every lineage row of that knowledge
// artifact, and its vector references. Incoming successor pointers are cleared first — FK is ON, so
// a pointer from another row must not block the delete (the same statement memory-delete.js uses).
// The knowledge FTS triggers stay the sole owner of knowledge_fts: nothing here deletes it directly.
function invalidateProjectionArtifacts(db, stableKeys) {
  if (!db) throw new TypeError('db is required');
  // No ledger, no registered artifacts: a partial fixture (or a brain that predates the provenance
  // ledger) has nothing to invalidate. Same guarded style as conversation/prompt-purge.js's reads.
  if (!_tableExists(db, PROVENANCE_TABLE)) return { knowledgeIds: [] };
  const sourceIds = [...new Set((Array.isArray(stableKeys) ? stableKeys : [stableKeys])
    .map(_sourceIdForStableKey)
    .filter(Boolean))];
  const knowledgeIds = [...new Set(sourceIds.flatMap((sourceId) => _registeredArtifactIds(db, sourceId)))];
  if (!knowledgeIds.length) return { knowledgeIds: [] };
  for (const batch of _chunked(knowledgeIds)) {
    const placeholders = batch.map(() => '?').join(',');
    deleteEmbeddingsForEntitiesSync(db, batch);
    // The storage owner clears incoming successor pointers and deletes the exact knowledge rows;
    // its probes and DML propagate errors into this same caller-owned transaction.
    deleteKnowledgeRowsSync(db, batch);
    db.prepare(`DELETE FROM ${PROVENANCE_TABLE} WHERE artifact_store = ? AND CAST(artifact_id AS TEXT) IN (${placeholders})`)
      .run(ARTIFACT_STORE, ...batch);
    // Content-addressed store (packages/agent/embeddings/vector-store.js: embedding_refs(entity_type,
    // entity_id, model_key, text_hash), PK(entity_type, entity_id, model_key)). Only THIS entity's
    // ref rows go: embedding_keys and their vec rows are shared, content-addressed values, and the
    // local GC (gcUnreferenced) is the only owner allowed to collect a key — it drops a key exactly
    // when no ref points at it any more, so a key another entity still cites, and its vector, stay.
    // Guarded because a bare projection fixture never creates the CAS tables.
    if (_tableExists(db, CAS_REFS_TABLE)) {
      db.prepare(`DELETE FROM ${CAS_REFS_TABLE} WHERE entity_type = 'knowledge' AND entity_id IN (${placeholders})`)
        .run(...batch);
    }
  }
  return { knowledgeIds };
}

module.exports = {
  ARTIFACT_STORE,
  ARTIFACT_TYPE,
  invalidateProjectionArtifacts,
  isCtmOriginProjection,
  registerProjectionArtifact,
};
