'use strict';

// The
// storage-layer reads behind embeddings/backfill-embed-v2.js. Raw `FROM memories` / `FROM
// knowledge` SQL stays in the storage layer (tests/knowledge-read-bounds.test.js), exactly
// like the precedent brain/embedding-ref-orphans.js — the backfill module composes the
// write path, this file owns the candidate scans and the legacy-vector reads.

const { embedMaxAttempts } = require('../loops/backfill-predicate');

const LEGACY_VEC_TABLE_RE = /^embedding_vec_[A-Za-z0-9_]+$/;

function _tableFor(entityType) {
  if (entityType === 'memory') return 'memories';
  if (entityType === 'knowledge') return 'knowledge';
  throw new TypeError(`embedding-candidates: unknown entityType "${entityType}"`);
}

function _chunkParams(list) {
  return list.map(() => '?').join(',');
}

/**
 * Rows after `cursor` that carry no content-addressed ref for `modelKey` and still satisfy
 * today's eligibility predicate:
 *   memory    — archived_at IS NULL AND content IS NOT NULL AND length(content) > 10, plus
 *               the embed_failed_count < maxAttempts quarantine clause from
 *               loops/backfill-predicate.js (the same clause, so a row the legacy predicate
 *               has retired is not re-found here either);
 *   knowledge — status = 'active'.
 * `cursor` is the memory id (uuid, `id >`) or the knowledge rowid (`rowid >`), matching the
 * cursors the existing producers keep in kv_store.
 */
function listEmbedCandidates(db, { entityType, cursor = 0, limit = 200, modelKey } = {}) {
  const type = _tableFor(entityType);
  if (type === 'memories') {
    return db.prepare(`
      SELECT m.id, m.content FROM memories m
       WHERE m.archived_at IS NULL
         AND m.content IS NOT NULL AND length(m.content) > 10
         AND (m.embed_failed_count IS NULL OR m.embed_failed_count < ?)
         AND m.id > ?
         AND NOT EXISTS (SELECT 1 FROM embedding_refs r
                          WHERE r.entity_type = 'memory' AND r.entity_id = m.id AND r.model_key = ?)
       ORDER BY m.id ASC LIMIT ?
    `).all(embedMaxAttempts(), cursor, modelKey, limit);
  }
  return db.prepare(`
    SELECT k.rowid AS rid, k.id, k.subject, k.predicate, k.object FROM knowledge k
     WHERE k.status = 'active'
       AND k.rowid > ?
       AND NOT EXISTS (SELECT 1 FROM embedding_refs r
                        WHERE r.entity_type = 'knowledge' AND r.entity_id = k.id AND r.model_key = ?)
     ORDER BY k.rowid ASC LIMIT ?
  `).all(cursor, modelKey, limit);
}

/** Re-read the rows named by `ids` (stale refs are not cursor-ordered, so they are fetched by id). */
function fetchEmbedRowsByIds(db, entityType, ids = []) {
  const type = _tableFor(entityType);
  const list = (ids || []).map(String).filter(Boolean);
  if (!list.length) return [];
  const ph = _chunkParams(list);
  if (type === 'memories') {
    return db.prepare(`SELECT id, content FROM memories WHERE id IN (${ph})`).all(...list);
  }
  return db.prepare(`SELECT rowid AS rid, id, subject, predicate, object FROM knowledge WHERE id IN (${ph})`).all(...list);
}

/**
 * The legacy per-row vector for one entity, plus the two facts the adoption rule needs:
 * `notStale` (the row's clock updated_at is absent or not after the vector's created_at,
 * compared with SQLite's julianday so the two text timestamps are ordered the same way) and the raw
 * stored bytes from `embedding_vec_<config.key>`.
 * Returns null when this entity has no legacy row for `model` at all.
 */
/** Whether this brain has the legacy per-row store at all. embeddings.init() creates it only once a
 * model is active, so a box that never embedded (no Ollama yet) has no embedding_map table. */
function legacyStorePresent(db) {
  return !!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'embedding_map'").get();
}

function readLegacyVector(db, { entityId, entityType, model, vecTable } = {}) {
  if (!legacyStorePresent(db)) return null;
  const type = _tableFor(entityType);
  const row = db.prepare(`
    SELECT em.rowid AS rowid, em.created_at AS createdAt, brc.updated_at AS clockUpdatedAt,
           (brc.updated_at IS NULL OR julianday(brc.updated_at) <= julianday(em.created_at)) AS notStale
      FROM embedding_map em
      LEFT JOIN brain_row_clock brc ON brc.table_name = ? AND brc.row_id = em.entity_id
     WHERE em.entity_id = ? AND em.entity_type = ? AND em.model = ?
  `).get(type, String(entityId), entityType, model);
  if (!row) return null;
  let bytes = null;
  if (typeof vecTable === 'string' && LEGACY_VEC_TABLE_RE.test(vecTable)) {
    try {
      const vec = db.prepare(`SELECT embedding AS bytes FROM "${vecTable}" WHERE rowid = ?`).get(row.rowid);
      bytes = vec ? vec.bytes : null;
    } catch {
      // expected: the active model's legacy vec table may not exist on this box (no legacy
      // vector was ever written here) — adoption then reports "no bytes" and the row is
      // computed instead of adopted.
      bytes = null;
    }
  }
  return { rowid: row.rowid, createdAt: row.createdAt, clockUpdatedAt: row.clockUpdatedAt, notStale: Boolean(row.notStale), bytes };
}

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/**
 * How many EXISTING rows of one entity type carry a
 * content-addressed ref for `modelKey`. Raw `FROM memories` / `FROM knowledge` SQL stays in
 * this storage layer (tests/knowledge-read-bounds.test.js); CasCutover composes the verdict
 * from these two counts. A brain with no `embedding_refs` table yet (nothing ever adopted or
 * computed here) reports 0 rather than throwing.
 */
function countRefCoverage(db, { entityType, modelKey } = {}) {
  const table = _tableFor(entityType);
  if (!modelKey || !_tableExists(db, 'embedding_refs')) return 0;
  return db.prepare(
    `SELECT count(*) AS c FROM ${table} t
      WHERE EXISTS (SELECT 1 FROM embedding_refs r
                     WHERE r.entity_type = ? AND r.entity_id = t.id AND r.model_key = ?)`
  ).get(entityType, modelKey).c;
}

/**
 * How many EXISTING rows of one entity type still have a legacy `embedding_map` row for
 * `model`. 0 when this brain has no legacy store at all (a box that never embedded).
 */
function countLegacyCoverage(db, { entityType, model } = {}) {
  const table = _tableFor(entityType);
  if (!model || !legacyStorePresent(db)) return 0;
  return db.prepare(
    `SELECT count(*) AS c FROM ${table} t
      WHERE EXISTS (SELECT 1 FROM embedding_map em
                     WHERE em.entity_type = ? AND em.entity_id = t.id AND em.model = ?)`
  ).get(entityType, model).c;
}

/** Which of `entityIds` already have a legacy embedding_map row for `model`. */
function listLegacyMapIds(db, { entityType, model, entityIds = [] } = {}) {
  const list = (entityIds || []).map(String).filter(Boolean);
  if (!list.length || !legacyStorePresent(db)) return [];
  return db.prepare(
    `SELECT entity_id AS entityId FROM embedding_map WHERE entity_type = ? AND model = ? AND entity_id IN (${_chunkParams(list)})`
  ).all(entityType, model, ...list).map((r) => String(r.entityId));
}

/** Entity id -> brain_row_clock.origin_instance_id for the batch (missing = absent row). */
function listRowClocks(db, entityType, entityIds = []) {
  const list = (entityIds || []).map(String).filter(Boolean);
  if (!list.length) return new Map();
  const rows = db.prepare(
    `SELECT row_id AS rowId, origin_instance_id AS origin FROM brain_row_clock WHERE table_name = ? AND row_id IN (${_chunkParams(list)})`
  ).all(_tableFor(entityType), ...list);
  return new Map(rows.map((r) => [String(r.rowId), String(r.origin || '')]));
}

/** Entity id -> first_seen_at (epoch ms) for this model's wait rows. */
function listEmbedWaits(db, { entityType, modelKey, entityIds = [] } = {}) {
  const list = (entityIds || []).map(String).filter(Boolean);
  if (!list.length) return new Map();
  const rows = db.prepare(
    `SELECT entity_id AS entityId, first_seen_at AS firstSeenAt FROM embedding_waits
      WHERE entity_type = ? AND model_key = ? AND entity_id IN (${_chunkParams(list)})`
  ).all(entityType, modelKey, ...list);
  return new Map(rows.map((r) => [String(r.entityId), Number(r.firstSeenAt)]));
}

module.exports = {
  legacyStorePresent,
  countRefCoverage,
  countLegacyCoverage,
  listEmbedCandidates,
  fetchEmbedRowsByIds,
  readLegacyVector,
  listLegacyMapIds,
  listRowClocks,
  listEmbedWaits,
};
