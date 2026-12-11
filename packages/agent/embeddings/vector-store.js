'use strict';

// The
// content-addressed vector store. A vector belongs to an ADDRESS, (model_key, sha256 of
// the NFC-normalized provider input), not to a row:
//
//   embedding_keys(rowid, model_key, text_hash, origin_instance_id, created_at)
//     content identity. UNIQUE(model_key, text_hash); its rowid is the vec0 rowid in
//     `embedding_cas_vec_<config.key>`. GROW-ONLY: INSERT OR IGNORE, never updated,
//     so two machines racing on one hash keep the first row's bytes (harmless float noise).
//   embedding_refs(entity_type, entity_id, model_key, text_hash)
//     row identity. PK(entity_type, entity_id, model_key). A ref whose stored hash differs
//     from textHash(embeddingInput(row)) is STALE — staleRefs() names those rows.
//
// Scope is `memory` and `knowledge` only. `prompt` / `session_analysis` vectors are CTM-local
// data (never replicated; read by packages/ctm/workers/read-pool-worker.js through
// embeddings.searchSimilarEntities) and stay on the legacy embedding_map table untouched.
//
// SHIPPED DARK: nothing writes here yet and the read path switches only when kv
// `embeddings:cas:reads:<modelKey>` is `'1'` (read-dispatch.js; cas-cutover sets it). Until then
// every exported search in embeddings.js still runs the legacy embedding_map query.
//
// Two seams this file deliberately does NOT use, both because they would close a require
// cycle the dependency ratchet pins at 0 (lint/dependency-baseline.json `cycles: 0`):
//   - it never `require('../embeddings')` (its own caller) and never `require('./readiness')`
//     (readiness.js requires ../embeddings back). The db handle, the active model config, the
//     kv reader and the sqlite-vec load are INJECTED by read-dispatch.js, which embeddings.js
//     configures at load — see _setRuntime below.
//   - the DDL text lives here, but is reachable only through the migration runner's ensures
//     list (brain/schema-ensures.js entry `embedding-keys-schema`) and ensureCasVecTable(),
//     exactly like brain/helper-rules-schema.js.

const { embeddingInput, textHash, modelKeyFor } = require('./embedding-input');
const { listOrphanEmbeddingRefs } = require('../brain/embedding-ref-orphans'); // raw knowledge SQL stays in brain/

const REFS_TABLE = 'embedding_refs';
const KEYS_TABLE = 'embedding_keys';
const REF_ENTITY_TYPES = Object.freeze(['memory', 'knowledge']);
const LOOKUP_CHUNK = 500;
const MAX_K_FETCH = 500;
// One
// staleRefsPage call reads at most this many ref rows, never the whole table.
const STALE_SCAN_PAGE = 2000;

// Runtime deps installed once by ./read-dispatch (loaded by embeddings.js at module load):
//   () => ({ getDb, getModelConfig, getKv, ensureVecLoaded })
// Every accessor is optional; a caller that required this module directly (a unit test with
// no embeddings.js) still gets db access through lib/brain-events' proxy and an empty
// active-model config, which makes every CAS read answer [] rather than throw.
let _runtime = null;
function _setRuntime(fn) { _runtime = fn; }
function _rt() { return (_runtime && _runtime()) || {}; }

function _db() {
  const rt = _rt();
  if (typeof rt.getDb === 'function') return rt.getDb();
  return require('../lib/brain-events').brainProxy.getDb();
}

/**
 * Load sqlite-vec in THIS process before touching a vec0 table (readiness is
 * per-process, never assumed from another child). Injected from embeddings.js's own
 * ensureVecLoaded(); returns false when this process has no working sqlite-vec.
 */
function _ensureVecLoaded() {
  const rt = _rt();
  if (typeof rt.ensureVecLoaded !== 'function') return false;
  try {
    return Boolean(rt.ensureVecLoaded());
  } catch (err) {
    // HANDLE: readiness is advisory here — the vec0 DDL below reports its own failure.
    console.error(`[vector-store] ensureVecLoaded failed: ${err && err.message}`);
    return false;
  }
}

function _activeConfig() {
  const rt = _rt();
  return typeof rt.getModelConfig === 'function' ? rt.getModelConfig() : null;
}

// --- address / naming helpers ------------------------------------------------------

function _assertEntityType(entityType) {
  if (!REF_ENTITY_TYPES.includes(entityType)) {
    throw new TypeError(`vector-store: entityType must be one of ${REF_ENTITY_TYPES.join('/')} (got ${String(entityType)})`);
  }
}

/** The vec0 table that holds this model key's vectors; its rowids are embedding_keys.rowid. */
function casVecTableName(config) {
  return `embedding_cas_vec_${config.key}`;
}

// The
// DERIVED memory-only vec0 table. Memory KNN over the ONE content-addressed table has to scan
// knowledge vectors too and filter them out AFTER the knn — on a large store that both costs
// time and loses recall (when the global top-k holds no memory row, nothing survives the filter).
// This second table holds exactly the embedding_keys.rowids at least one `memory` ref points at,
// so the KNN scans memory vectors only. It is DERIVED: droppable and rebuildable from
// embedding_refs + the CAS table; no other table changes, and a key shared with a knowledge ref
// stays until its LAST memory ref goes.
const MEM_VEC_PREFIX = 'embedding_cas_mem_vec_';
// Backfill state lives in the brain's `kv_store` — the same meta/state table the embedding store's
// own backfill (backfill-embed-v2.js) records its cursors and flags in. The cursor is the last
// embedding_keys.rowid copied; the done flag is what the read path checks before it uses the
// derived table instead of today's mixed-table query.
const MEM_BACKFILL_CURSOR_PREFIX = 'embeddings:cas:mem_vec:cursor:';
const MEM_BACKFILL_DONE_PREFIX = 'embeddings:cas:mem_vec:done:';
const MEM_BACKFILL_CHUNK = 2000;
// SQLite's bind-parameter ceiling: hand the copy at most this many rowids per statement (the same
// 500-with-headroom rule lookupKeys applies).
const MEM_COPY_BATCH = 400;
const MEM_BACKFILL_BUDGET_MS = 1500;
const OWNER_WRITE_TIMEOUT_MS = 60 * 1000;

/** The memory-only vec0 table for a model config; its rowids are embedding_keys.rowid. */
function memoryVecTableName(config) {
  return `${MEM_VEC_PREFIX}${config.key}`;
}

/** Is the derived memory table's backfill recorded complete for this model key? */
function memoryVecBackfillComplete(modelKey) {
  if (!modelKey) return false;
  return String(_getKv(`${MEM_BACKFILL_DONE_PREFIX}${modelKey}`) || '') === '1';
}

/** One kv value, or null when this process cannot read kv at all. */
function _getKv(key) {
  const rt = _rt();
  if (typeof rt.getKv === 'function') {
    try { return rt.getKv(key); } catch { return null; /* expected: an unreadable kv store means "the flag is not set" — a read path must never throw on a switch */ }
  }
  try { return require('../lib/brain-events').brainProxy.getKv(key); } catch { return null; /* expected: no kv store yet in this process (bootstrap) — reads as absent */ }
}

/** Owner-routed kv write, the same shape backfill-embed-v2.js uses (a worker job's brain is read-only). */
async function _writeKv(key, value) {
  const rt = _rt();
  if (typeof rt.setKv === 'function') return rt.setKv(key, value);
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) return parentBrainOwner.setKv(key, value, { timeoutMs: OWNER_WRITE_TIMEOUT_MS });
  return require('../lib/brain-events').brainProxy.setKv(key, value);
}

// The int8 rule, identical to embeddings.js's _vecColType (:1226): a model that opts into
// quantization (config.quantize === 'int8') stores 1 byte/dim.
function _casColType(config) {
  return `${config.quantize === 'int8' ? 'int8' : 'float'}[${config.dimensions}]`;
}

// The bind expression that turns a JSON-array param into the stored/queried vector for THIS
// table. Same rule embeddings.js's _vecBindExpr (:1244) applies to the legacy vec table, read
// from config instead of the declared SQL (this table is created from config by
// ensureCasVecTable, so the two agree by construction): an int8[N] table takes the int8
// quantization of a float array, a float[N] table takes the float array itself. 'unit'
// assumes inputs in [-1,1] (true for L2-normalized models like nomic-embed-text), the only
// mode sqlite-vec supports.
function _casBindExpr(config) {
  return config.quantize === 'int8' ? "vec_quantize_int8(vec_f32(?),'unit')" : 'vec_f32(?)';
}

// Payloads cross an IPC boundary (lib/parent-brain-owner-client._wireBytes JSON.stringify's
// them), so every Buffer is spelled as hex on the way out and normalized back inside the
// owner-side bodies below.
function _toBuffer(value) {
  if (value == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return Buffer.from(value, 'hex');
  if (Array.isArray(value)) return Buffer.from(value);
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
  return Buffer.alloc(0);
}

function _hashHex(value) {
  return _toBuffer(value).toString('hex');
}

function _sameHash(a, b) {
  const left = _toBuffer(a);
  const right = _toBuffer(b);
  return left.length === right.length && left.equals(right);
}

// This machine's brain-sync instance id — the same function brain-sync v2's capture triggers
// stamp into brain_row_clock.origin_instance_id ('' means "this host" on a brain that has not
// resolved its identity yet, matching the trigger's own COALESCE).
function _localInstanceId() {
  try {
    return String(require('../brain/brain-sync-store').localBrainInstanceId(_db()) || '');
  } catch (err) {
    // REPORT: an origin stamp is bookkeeping; an unresolvable identity must not fail the write.
    console.error(`[vector-store] could not resolve local brain instance id: ${err && err.message}`);
    return '';
  }
}

// --- schema ------------------------------------------------------------------------

/**
 * Idempotent DDL for the two content-addressed tables. Registered in
 * brain/schema-ensures.js, so it runs on every boot through the migration runner's ensures
 * list — the one vehicle both a fresh install and an upgrade execute.
 *
 * ONE sqlite_master probe first: when all three objects already exist this returns without
 * issuing further prepare() calls, which is what tests/brain-schema-module.test.js's
 * prepare()-counting contract and the runner's per-handle memoization both rely on.
 */
function ensureEmbeddingKeysSchema(d) {
  const db = d || _db();
  const probe = db.prepare(
    "SELECT (SELECT name FROM sqlite_master WHERE type='table' AND name='embedding_keys') AS keys_table, "
    + "(SELECT name FROM sqlite_master WHERE type='table' AND name='embedding_refs') AS refs_table, "
    + "(SELECT name FROM sqlite_master WHERE type='index' AND name='idx_embedding_refs_hash') AS refs_index"
  ).get();
  if (probe && probe.keys_table && probe.refs_table && probe.refs_index) {
    return { ok: true, created: false };
  }
  db.prepare(`
    CREATE TABLE IF NOT EXISTS embedding_keys (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      model_key TEXT NOT NULL,
      text_hash BLOB NOT NULL,
      origin_instance_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (model_key, text_hash)
    )
  `).run();
  db.prepare(`
    CREATE TABLE IF NOT EXISTS embedding_refs (
      entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
      model_key TEXT NOT NULL, text_hash BLOB NOT NULL,
      PRIMARY KEY (entity_type, entity_id, model_key)
    )
  `).run();
  db.prepare(`CREATE INDEX IF NOT EXISTS idx_embedding_refs_hash ON ${REFS_TABLE}(model_key, text_hash)`).run();
  return { ok: true, created: true };
}

/**
 * Create this model key's content-addressed vec0 table. Routes through the brain owner for
 * the same reason every other DDL/write here does (a worker job's brain is read-only).
 */
async function ensureCasVecTable(config) {
  _ensureVecLoaded();
  return _writeCustom('embeddingCasEnsureVecTable', _commitEmbeddingCasEnsureVecTable, {
    key: config.key, dimensions: config.dimensions, quantize: config.quantize,
  });
}

function _commitEmbeddingCasEnsureVecTable({ key, dimensions, quantize } = {}) {
  const db = _db();
  const name = casVecTableName({ key, dimensions, quantize });
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (existing) return { ok: true, created: false, table: name };
  db.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS "${name}" USING vec0(embedding ${_casColType({ key, dimensions, quantize })})`).run();
  return { ok: true, created: true, table: name };
}

/**
 * Create this model key's DERIVED memory-only vec0 table, through the same owner-routed
 * DDL path as ensureCasVecTable (a virtual table needs sqlite-vec on the connection). Same column
 * type and quantization as the CAS table by construction (_casColType), same rowid space.
 */
async function ensureMemoryVecTable(config) {
  _ensureVecLoaded();
  return _writeCustom('embeddingCasEnsureMemoryVecTable', _commitEmbeddingCasEnsureMemoryVecTable, {
    key: config.key, dimensions: config.dimensions, quantize: config.quantize,
  });
}

function _commitEmbeddingCasEnsureMemoryVecTable({ key, dimensions, quantize } = {}) {
  const db = _db();
  const name = memoryVecTableName({ key, dimensions, quantize });
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (existing) return { ok: true, created: false, table: name };
  db.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS "${name}" USING vec0(embedding ${_casColType({ key, dimensions, quantize })})`).run();
  return { ok: true, created: true, table: name };
}

/**
 * Bring the derived memory table in line with the memory refs for `hashes` (raw hash buffers).
 * A key is present iff at least one `memory` ref points at (model_key, text_hash); a key shared
 * with a knowledge ref stays until its LAST memory ref goes, and a key whose last memory ref is
 * gone is dropped even while a knowledge ref remains. No-op when the derived table does not exist
 * yet (the backfill creates it; until then the read path uses today's mixed-table query). Runs
 * inside the caller's transaction so membership never lags the ref write.
 */
function _syncMemoryMembership(db, config, modelKey, hashes) {
  if (!config || !hashes || !hashes.length) return { added: 0, removed: 0 };
  const memTable = memoryVecTableName(config);
  const casTable = casVecTableName(config);
  if (!_tableExists(db, memTable) || !_tableExists(db, casTable)) return { added: 0, removed: 0 };
  const buffers = hashes.map(_toBuffer).filter((hash) => hash.length);
  if (!buffers.length) return { added: 0, removed: 0 };
  const rows = db.prepare(`
    SELECT k.rowid AS rowid,
      EXISTS (SELECT 1 FROM ${REFS_TABLE} r
               WHERE r.entity_type = 'memory' AND r.model_key = k.model_key AND r.text_hash = k.text_hash) AS isMemory
    FROM ${KEYS_TABLE} k
    WHERE k.model_key = ? AND k.text_hash IN (${buffers.map(() => '?').join(',')})
  `).all(modelKey, ...buffers);
  const drop = rows.filter((row) => !row.isMemory).map((row) => Number(row.rowid));
  const keep = rows.filter((row) => row.isMemory).map((row) => Number(row.rowid));
  let removed = 0;
  if (drop.length) {
    const del = db.prepare(`DELETE FROM "${memTable}" WHERE rowid = ?`);
    for (const rowid of drop) removed += del.run(rowid).changes || 0;
  }
  const added = _copyKeysIntoMemoryTable(db, memTable, casTable, keep);
  return { added, removed };
}

/** Which of `rowids` the derived table already holds (Map<number, true>), chunked for the bind ceiling. */
function _presentMemoryRowids(db, memTable, rowids) {
  const present = new Set();
  for (let offset = 0; offset < rowids.length; offset += MEM_COPY_BATCH) {
    const batch = rowids.slice(offset, offset + MEM_COPY_BATCH);
    for (const row of db.prepare(
      `SELECT rowid AS rowid FROM "${memTable}" WHERE rowid IN (${batch.map(() => '?').join(',')})`
    ).all(...batch)) present.add(Number(row.rowid));
  }
  return present;
}

/**
 * Copy CAS vectors into the memory table by rowid, skipping any rowid the derived table already
 * holds. One statement per MEM_COPY_BATCH rowids (the bind ceiling). Only rowids whose CAS vector
 * actually exists are copied — a ref whose vector was never computed simply is not a KNN candidate.
 * vec0 rejects `INSERT OR IGNORE` on its primary key, so existence is decided by the present-set
 * probe here rather than by conflict resolution.
 */
function _copyKeysIntoMemoryTable(db, memTable, casTable, rowids) {
  if (!rowids || !rowids.length) return 0;
  const present = _presentMemoryRowids(db, memTable, rowids);
  const missing = rowids.filter((rowid) => !present.has(rowid));
  let copied = 0;
  for (let offset = 0; offset < missing.length; offset += MEM_COPY_BATCH) {
    const batch = missing.slice(offset, offset + MEM_COPY_BATCH);
    copied += db.prepare(
      `INSERT INTO "${memTable}"(rowid, embedding) SELECT rowid, embedding FROM "${casTable}" WHERE rowid IN (${batch.map(() => '?').join(',')})`
    ).run(...batch).changes || 0;
  }
  return copied;
}

// --- write routing -----------------------------------------------------------------

// The SAME canWrite()-then-owner-route shape as packages/agent/embeddings.js's
// _writeEmbeddingsCustom (:88-100). Copied, not imported: requiring embeddings.js back from
// here would close a require cycle (lint/dependency-baseline.json pins cycles at 0). The
// owner side reaches the identical _commit* function through
// workers/brain-owner-worker.js's CUSTOM_BRAIN_CALLS.
function _writeCustom(method, impl, payload) {
  const brainProxy = require('../lib/brain-events').brainProxy;
  if (brainProxy.isDbOpen() && !brainProxy.getDb().readonly) {
    return impl(payload);
  }
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) {
    return parentBrainOwner.brainCall(method, [payload]);
  }
  const err = new Error(`vector-store: no writable brain and no brain owner available for ${method}`);
  err.code = 'MEMDA_BRAIN_WRITE_UNAVAILABLE';
  throw err;
}

// --- reads -------------------------------------------------------------------------

/**
 * Which of `hashes` already have a key row for this model key, as Map<hexHash, rowid>.
 * Chunked because SQLite's parameter limit is 999 by default (500 keeps headroom).
 */
function lookupKeys(db, modelKey, hashes) {
  const found = new Map();
  const list = Array.isArray(hashes) ? hashes : [];
  for (let offset = 0; offset < list.length; offset += LOOKUP_CHUNK) {
    const chunk = list.slice(offset, offset + LOOKUP_CHUNK).map(_toBuffer).filter((hash) => hash.length);
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT rowid, text_hash FROM ${KEYS_TABLE} WHERE model_key = ? AND text_hash IN (${placeholders})`
    ).all(modelKey, ...chunk);
    for (const row of rows) found.set(_hashHex(row.text_hash), Number(row.rowid));
  }
  return found;
}

/**
 * KNN over the content-addressed table, expanded through the refs. One key can be
 * referenced by many entities; every one of them is returned with the same distance.
 */
function knn(db, modelKey, config, queryFloat, options = {}) {
  const k = options.k == null ? 20 : options.k;
  const entityType = options.entityType || null;
  const kFetch = options.kFetch == null ? Math.min(k * 3, 100) : options.kFetch;
  const vecTable = casVecTableName(config);
  const entityFilter = entityType ? ' AND r.entity_type = ?' : '';
  const params = [JSON.stringify(queryFloat), kFetch, modelKey];
  if (entityType) params.push(entityType);
  return db.prepare(`
    SELECT r.entity_type AS entityType, r.entity_id AS entityId, v.distance AS distance
    FROM "${vecTable}" v
    JOIN ${KEYS_TABLE} k ON k.rowid = v.rowid
    JOIN ${REFS_TABLE} r ON r.model_key = k.model_key AND r.text_hash = k.text_hash
    WHERE v.embedding MATCH ${_casBindExpr(config)} AND k = ?
      AND k.model_key = ?${entityFilter}
    ORDER BY v.distance
  `).all(...params);
}

// Same row shape, filters and kFetch rule as the legacy searchSimilarMemories
// (embeddings.js:1746-1794): `m.*, v.distance`, widened to limit*10/500 once a
// source/domain/topic predicate is present. Each memory has exactly one ref per model key
// (PRIMARY KEY(entity_type, entity_id, model_key)), so it appears at most once.
//
// Once the derived memory-only table's backfill is recorded complete for this model key,
// the KNN runs over THAT table (memory vectors only, exact by construction) instead of the mixed
// content-addressed table; otherwise the query below is today's, byte for byte.
function searchSimilarMemoriesCas(queryEmbedding, limit = 10, filters = {}) {
  const config = _activeConfig();
  if (!config) return [];
  const db = _db();
  const modelKey = modelKeyFor(config);
  if (memoryVecBackfillComplete(modelKey) && _tableExists(db, memoryVecTableName(config))) {
    try {
      return _searchMemoriesMemoryVec(db, config, queryEmbedding, limit, filters);
    } catch (err) {
      // REPORT: a derived-table read must not take memory search down — answer from the mixed
      // table exactly as before.
      console.error(`[vector-store] memory-vec search failed, falling back to the mixed table: ${err && err.message}`);
    }
  }
  return _searchMemoriesMixed(db, config, queryEmbedding, limit, filters);
}

/** Today's query, unchanged: KNN on the mixed content-addressed table, then the refs filter. */
function _searchMemoriesMixed(db, config, queryEmbedding, limit, filters) {
  const hasFilters = Boolean(filters.source || filters.domain || filters.topic);
  const kFetch = hasFilters ? Math.min(limit * 10, MAX_K_FETCH) : Math.min(limit * 3, 100);
  const params = [JSON.stringify(queryEmbedding), kFetch, modelKeyFor(config)];
  let sql = `
    SELECT m.*, v.distance
    FROM "${casVecTableName(config)}" v
    JOIN ${KEYS_TABLE} k ON k.rowid = v.rowid
    JOIN ${REFS_TABLE} r ON r.model_key = k.model_key AND r.text_hash = k.text_hash
    JOIN memories m ON m.id = r.entity_id
    WHERE v.embedding MATCH ${_casBindExpr(config)} AND k = ?
      AND k.model_key = ? AND r.entity_type = 'memory'
  `;
  if (filters.source) { sql += ' AND m.source = ?'; params.push(filters.source); }
  if (filters.domain) { sql += ' AND m.domain = ?'; params.push(filters.domain); }
  if (filters.topic) { sql += ' AND m.topic = ?'; params.push(filters.topic); }
  sql += ' ORDER BY v.distance LIMIT ?';
  params.push(limit);
  return db.prepare(sql).all(...params);
}

// Read path: exact KNN over the memory-only table, then the same refs/memories join. The
// de-dup rule is today's: no de-duplication — a memory has one ref per model key, and several
// memories may share one key (all returned at the same distance). `k = limit` keys are asked for
// and the JOIN can yield more rows than that, so LIMIT keeps the top `limit` by distance; the
// filtered form keeps today's widened fetch because a post-KNN predicate can drop rows.
function _searchMemoriesMemoryVec(db, config, queryEmbedding, limit, filters) {
  const hasFilters = Boolean(filters.source || filters.domain || filters.topic);
  const kFetch = hasFilters ? Math.min(limit * 10, MAX_K_FETCH) : limit;
  const params = [JSON.stringify(queryEmbedding), kFetch, modelKeyFor(config)];
  let sql = `
    SELECT m.*, v.distance
    FROM "${memoryVecTableName(config)}" v
    JOIN ${KEYS_TABLE} k ON k.rowid = v.rowid
    JOIN ${REFS_TABLE} r ON r.model_key = k.model_key AND r.text_hash = k.text_hash
    JOIN memories m ON m.id = r.entity_id
    WHERE v.embedding MATCH ${_casBindExpr(config)} AND k = ?
      AND k.model_key = ? AND r.entity_type = 'memory'
  `;
  if (filters.source) { sql += ' AND m.source = ?'; params.push(filters.source); }
  if (filters.domain) { sql += ' AND m.domain = ?'; params.push(filters.domain); }
  if (filters.topic) { sql += ' AND m.topic = ?'; params.push(filters.topic); }
  sql += ' ORDER BY v.distance LIMIT ?';
  params.push(limit);
  return db.prepare(sql).all(...params);
}

// Same row shape as the legacy searchSimilarKnowledge (embeddings.js:1796-1840): `kn.*,
// v.distance`, status='active', kFetch = limit*10 capped at 500.
function searchSimilarKnowledgeCas(queryEmbedding, limit = 10) {
  const config = _activeConfig();
  if (!config) return [];
  const db = _db();
  const kFetch = Math.min(limit * 10, MAX_K_FETCH);
  return db.prepare(`
    SELECT kn.*, v.distance
    FROM "${casVecTableName(config)}" v
    JOIN ${KEYS_TABLE} k ON k.rowid = v.rowid
    JOIN ${REFS_TABLE} r ON r.model_key = k.model_key AND r.text_hash = k.text_hash
    JOIN knowledge kn ON kn.id = r.entity_id
    WHERE v.embedding MATCH ${_casBindExpr(config)} AND k = ?
      AND k.model_key = ? AND r.entity_type = 'knowledge'
      AND kn.status = 'active'
    ORDER BY v.distance
    LIMIT ?
  `).all(JSON.stringify(queryEmbedding), kFetch, modelKeyFor(config), limit);
}

/**
 * One BOUNDED page of the stale-ref scan: at most `pageSize` ref rows are read from
 * SQLite per call, ordered by `entity_id`, starting strictly after `options.afterId`. The
 * caller carries `nextAfterId` into the next call, so a full pass over a model's refs costs
 * one page of V8 heap at a time instead of the whole table (a large ref table can otherwise
 * blow the heap and abort the process).
 *
 * Why a keyset cursor and not a plain OFFSET/LIMIT: the hash is recomputed in JS (SQLite has
 * no sha256), so the SQL LIMIT bounds the CANDIDATE scan, not the result — an edited row just
 * past the cut would otherwise be missed forever. The cursor is exclusive on entity_id
 * (the refs PK's leading sortable column), so no row is skipped or read twice within a pass.
 *
 * @returns {{ stale: Array<{entityId:string}>, nextAfterId: string, wrapped: boolean }}
 *   `stale` holds at most `limit` entries; `wrapped` is true when this page reached the end
 *   of the ref table (the caller restarts from ''); `nextAfterId` is '' when wrapped,
 *   otherwise the id to resume strictly after.
 */
function staleRefsPage(db, modelKey, entityType, options = {}) {
  _assertEntityType(entityType);
  const afterId = options.afterId == null ? '' : String(options.afterId);
  const rawPage = Math.trunc(Number(options.pageSize));
  const pageSize = Math.min(10000, Math.max(1, Number.isFinite(rawPage) && rawPage > 0 ? rawPage : STALE_SCAN_PAGE));
  const rawLimit = Math.trunc(Number(options.limit));
  const limit = Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 500);
  const table = entityType === 'memory' ? 'memories' : 'knowledge';
  // Never `t.*`: the row the old scan selected carried every column of the joined table,
  // which is what put a whole page of wide rows on the heap. Select only what embeddingInput
  // reads (embedding-input.js:36-49).
  const columns = entityType === 'memory'
    ? 't.content AS content'
    : 't.subject AS subject, t.predicate AS predicate, t.object AS object';
  const rows = db.prepare(`
    SELECT r.entity_id AS entityId, r.text_hash AS textHash, ${columns}
    FROM ${REFS_TABLE} r
    JOIN ${table} t ON t.id = r.entity_id
    WHERE r.entity_type = ? AND r.entity_id > ? AND r.model_key = ?
    ORDER BY r.entity_id
    LIMIT ?
  `).all(entityType, afterId, modelKey, pageSize);

  const stale = [];
  let nextAfterId = afterId;
  let stoppedEarly = false;
  for (const row of rows) {
    nextAfterId = String(row.entityId);
    const input = embeddingInput(entityType, row);
    if (input !== null && _sameHash(textHash(input), row.textHash)) continue;
    stale.push({ entityId: row.entityId });
    if (stale.length >= limit) { stoppedEarly = true; break; }
  }
  // A page shorter than pageSize is the end of the table — EXCEPT when we stopped early with
  // enough stale rows, where the cursor must keep its place so the next call resumes there.
  const wrapped = !stoppedEarly && rows.length < pageSize;
  if (wrapped) nextAfterId = '';
  return { stale, nextAfterId, wrapped };
}

/**
 * Refs whose stored hash no longer matches the row's CURRENT input (an edited row is
 * visibly stale), plus refs whose row now has no embeddable input at all. The backfill
 * re-resolves these; nothing in the store writes, so this is a read-only report.
 *
 * `limit` bounds the RESULT, not the scan: the hash is recomputed in JS (SQLite has no
 * sha256), so a SQL LIMIT would cap the candidates and could report zero stale rows while
 * stale ones sit just past the cut. The scan stops as soon as `limit` stale rows are found —
 * the common case is zero, which is still a full pass over this model's refs, acceptable for
 * a maintenance read.
 *
 * The full pass is now a loop over bounded staleRefsPage calls, so peak heap is one
 * page, not one table. Same signature and return value as before.
 */
function staleRefs(db, modelKey, entityType, options = {}) {
  _assertEntityType(entityType);
  const limit = Math.max(1, Number(options.limit) || 500);
  const stale = [];
  let afterId = '';
  for (;;) {
    const page = staleRefsPage(db, modelKey, entityType, {
      afterId,
      pageSize: options.pageSize,
      limit: limit - stale.length,
    });
    for (const row of page.stale) {
      stale.push(row);
      if (stale.length >= limit) return stale;
    }
    if (page.wrapped) return stale;
    afterId = page.nextAfterId;
  }
}

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/**
 * How many refs the store holds for one model key (optionally one entity type). These
 * are the numbers the wrapped hasEmbedding/getEmbeddingStats/getAllEmbeddingStats answer from
 * once read-dispatch sees the cutover flag on (read-dispatch.js) — a ref row is a plain table
 * read, no sqlite-vec needed.
 */
function countRefs(db, modelKey, entityType = null) {
  if (!modelKey || !_tableExists(db, REFS_TABLE)) return 0;
  if (entityType) return db.prepare(`SELECT count(*) AS c FROM ${REFS_TABLE} WHERE model_key = ? AND entity_type = ?`).get(modelKey, entityType).c;
  return db.prepare(`SELECT count(*) AS c FROM ${REFS_TABLE} WHERE model_key = ?`).get(modelKey).c;
}

/** Does this entity have a ref for `modelKey`? `entityType` null means "either replicated type". */
function hasRef(db, entityType, entityId, modelKey) {
  if (!modelKey || entityId == null || !_tableExists(db, REFS_TABLE)) return false;
  if (entityType) return !!db.prepare(`SELECT 1 AS hit FROM ${REFS_TABLE} WHERE entity_type = ? AND entity_id = ? AND model_key = ?`).get(entityType, String(entityId), modelKey);
  return !!db.prepare(`SELECT 1 AS hit FROM ${REFS_TABLE} WHERE entity_type IN ('memory', 'knowledge') AND entity_id = ? AND model_key = ?`).get(String(entityId), modelKey);
}

/** Legacy embedding_map rows per entity_type for one model, as Map<entityType, count>. */
function legacyCountsByType(db, modelName) {
  if (!modelName || !_tableExists(db, 'embedding_map')) return new Map();
  const rows = db.prepare('SELECT entity_type AS entityType, count(*) AS c FROM embedding_map WHERE model = ? GROUP BY entity_type').all(modelName);
  return new Map(rows.map((row) => [String(row.entityType || ''), row.c]));
}

/** Legacy embedding_map rows per model, as Map<model, count>. */
function legacyCountsAllModels(db) {
  if (!_tableExists(db, 'embedding_map')) return new Map();
  const rows = db.prepare('SELECT model, count(*) AS c FROM embedding_map GROUP BY model').all();
  return new Map(rows.map((row) => [String(row.model || ''), row.c]));
}

// --- writes (owner-routable) ---------------------------------------------------------

/**
 * Insert the distinct (model_key, hash) keys this box just computed and their vec rows.
 * One transaction per call; grow-only (INSERT OR IGNORE). Returns { inserted, existing }.
 */
async function putVectors(modelKey, config, items = []) {
  const originDefault = _localInstanceId();
  const createdAtDefault = new Date().toISOString();
  const payload = {
    modelKey,
    config,
    originDefault,
    createdAtDefault,
    items: (items || []).map((item) => ({
      hash: _hashHex(item.hash),
      int8: item.int8 == null ? null : _toBuffer(item.int8).toString('hex'),
      float: Array.isArray(item.float) ? item.float : null,
      origin: item.origin == null ? null : String(item.origin),
      createdAt: item.createdAt == null ? null : String(item.createdAt),
    })),
  };
  return _writeCustom('embeddingCasPut', _commitEmbeddingCasPut, payload);
}

function _commitEmbeddingCasPut(payload = {}) {
  const { modelKey, config, items = [], originDefault = '', createdAtDefault = null } = payload;
  const db = _db();
  const vecTable = casVecTableName(config);
  const createdAtFallback = createdAtDefault || new Date().toISOString();
  let inserted = 0;
  let existing = 0;
  const insertKey = db.prepare(
    `INSERT OR IGNORE INTO ${KEYS_TABLE} (model_key, text_hash, origin_instance_id, created_at) VALUES (?, ?, ?, ?)`
  );
  const insertInt8 = db.prepare(`INSERT INTO "${vecTable}"(rowid, embedding) VALUES (?, vec_int8(?))`);
  const insertFloat = db.prepare(`INSERT INTO "${vecTable}"(rowid, embedding) VALUES (?, ${_casBindExpr(config)})`);
  db.transaction(() => {
    for (const item of items) {
      const hash = _toBuffer(item.hash);
      const info = insertKey.run(modelKey, hash, item.origin || originDefault, item.createdAt || createdAtFallback);
      if (info.changes !== 1) { existing += 1; continue; }
      inserted += 1;
      const rowid = BigInt(info.lastInsertRowid);
      if (item.int8 != null) insertInt8.run(rowid, _toBuffer(item.int8));
      else insertFloat.run(rowid, JSON.stringify(item.float || []));
    }
    // A ref may be linked BEFORE its vector exists (linkRefs tolerates a missing CAS row),
    // so the derived memory table must also catch membership here — the same sync the ref write
    // runs, on this batch's hashes. No-op once the derived table exists and the key is present.
    const hashes = items.map((item) => _toBuffer(item.hash)).filter((hash) => hash.length);
    if (hashes.length) _syncMemoryMembership(db, config, modelKey, hashes);
  })();
  return { inserted, existing };
}

/** Point entities at a key. entityType is restricted to the two replicated types. */
async function linkRefs(modelKey, refs = []) {
  const list = refs || [];
  for (const ref of list) _assertEntityType(ref.entityType);
  const config = _activeConfig();
  return _writeCustom('embeddingCasLink', _commitEmbeddingCasLink, {
    modelKey,
    // Carried so the owner side (and the derived-table maintenance below) names the same tables
    // this process would; null when no model is configured here.
    config: config ? { key: config.key, dimensions: config.dimensions, quantize: config.quantize } : null,
    refs: list.map((ref) => ({
      entityType: ref.entityType,
      entityId: String(ref.entityId),
      hash: _hashHex(ref.hash),
    })),
  });
}

function _commitEmbeddingCasLink({ modelKey, config = null, refs = [] } = {}) {
  const db = _db();
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO ${REFS_TABLE} (entity_type, entity_id, model_key, text_hash) VALUES (?, ?, ?, ?)`
  );
  // INSERT OR REPLACE can re-point a memory ref at a NEW hash; the OLD key may then lose
  // its last memory ref and must leave the derived table. Read the previous hash before replacing.
  const priorRef = db.prepare(`SELECT text_hash AS hash FROM ${REFS_TABLE} WHERE entity_type = ? AND entity_id = ? AND model_key = ?`);
  const touchedMemory = new Map(); // hex hash -> raw hash buffer
  let linked = 0;
  db.transaction(() => {
    for (const ref of refs) {
      _assertEntityType(ref.entityType);
      if (ref.entityType === 'memory') {
        const previous = priorRef.get('memory', String(ref.entityId), modelKey);
        if (previous && !_sameHash(previous.hash, ref.hash)) touchedMemory.set(_hashHex(previous.hash), _toBuffer(previous.hash));
        touchedMemory.set(_hashHex(ref.hash), _toBuffer(ref.hash));
      }
      stmt.run(ref.entityType, String(ref.entityId), modelKey, _toBuffer(ref.hash));
      linked += 1;
    }
    if (touchedMemory.size) _syncMemoryMembership(db, config, modelKey, [...touchedMemory.values()]);
  })();
  return { linked };
}

/**
 * Local-only garbage collection (keys are never deleted by a peer, there are no
 * tombstones): refs whose entity row is gone, then keys no ref points at, plus their vec
 * rows. Refs are deleted first so a key that only just lost its last ref in the same call
 * is collected too.
 */
async function gcUnreferenced(modelKey, config, options = {}) {
  return _writeCustom('embeddingCasGc', _commitEmbeddingCasGc, {
    modelKey,
    config,
    batchSize: Math.max(1, Number(options.batchSize) || 1000),
  });
}

function _commitEmbeddingCasGc({ modelKey, config, batchSize = 1000 } = {}) {
  const db = _db();
  const vecTable = casVecTableName(config);
  const memTable = memoryVecTableName(config);
  const memExists = _tableExists(db, memTable);
  const orphanKeys = db.prepare(`
    SELECT k.rowid AS rowid
    FROM ${KEYS_TABLE} k
    WHERE k.model_key = ?
      AND NOT EXISTS (SELECT 1 FROM ${REFS_TABLE} r WHERE r.model_key = k.model_key AND r.text_hash = k.text_hash)
    LIMIT ?
  `);
  const deleteRef = db.prepare(`DELETE FROM ${REFS_TABLE} WHERE entity_type = ? AND entity_id = ? AND model_key = ?`);
  // A deleted memory ref may be its key's LAST one (a knowledge ref on the same key keeps
  // the key, but not its memory membership), so the orphan's hash is read before the delete.
  const refHash = db.prepare(`SELECT text_hash AS hash FROM ${REFS_TABLE} WHERE entity_type = ? AND entity_id = ? AND model_key = ?`);
  const touchedMemory = new Map();
  const deleteVec = db.prepare(`DELETE FROM "${vecTable}" WHERE rowid = ?`);
  const deleteMem = memExists ? db.prepare(`DELETE FROM "${memTable}" WHERE rowid = ?`) : null;
  const deleteKey = db.prepare(`DELETE FROM ${KEYS_TABLE} WHERE rowid = ?`);
  let refsDeleted = 0;
  let keysDeleted = 0;
  db.transaction(() => {
    for (const ref of listOrphanEmbeddingRefs(db, { refsTable: REFS_TABLE, modelKey, limit: batchSize })) {
      if (ref.entityType === 'memory') {
        const previous = refHash.get('memory', ref.entityId, modelKey);
        if (previous) touchedMemory.set(_hashHex(previous.hash), _toBuffer(previous.hash));
      }
      refsDeleted += deleteRef.run(ref.entityType, ref.entityId, modelKey).changes || 0;
    }
    if (touchedMemory.size) _syncMemoryMembership(db, config, modelKey, [...touchedMemory.values()]);
    for (const key of orphanKeys.all(modelKey, batchSize)) {
      const rowid = BigInt(key.rowid);
      deleteVec.run(rowid);
      if (deleteMem) deleteMem.run(rowid);
      keysDeleted += deleteKey.run(rowid).changes || 0;
    }
  })();
  return { refsDeleted, keysDeleted };
}

/**
 * Backfill: fill the derived memory-only table for `config`'s model key, one bounded chunk at
 * a time. Chunked by embedding_keys.rowid (the cursor rides in kv `MEM_BACKFILL_CURSOR_PREFIX`),
 * idempotent (a re-run re-selects nothing already copied) and resumable across calls. Records
 * completion in kv `MEM_BACKFILL_DONE_PREFIX` once a pass reaches the end of the key table with
 * nothing left to copy; only then does the read path use the derived table. Called from the
 * embedding store's own backfill loop (backfill-embed-v2.js embedMemoryBatch → the `backfill`
 * scheduler job).
 *
 * @returns {Promise<{inserted:number, done:boolean, cursor?:number, reason?:string}>}
 */
async function backfillMemoryVecStep(options = {}) {
  const config = options.config || _activeConfig();
  if (!config) return { inserted: 0, done: true, reason: 'no-model' };
  const modelKey = modelKeyFor(config);
  if (memoryVecBackfillComplete(modelKey)) return { inserted: 0, done: true, reason: 'complete' };
  const cursorKey = `${MEM_BACKFILL_CURSOR_PREFIX}${modelKey}`;
  const doneKey = `${MEM_BACKFILL_DONE_PREFIX}${modelKey}`;
  const chunk = Math.max(1, Math.trunc(Number(options.chunk)) || MEM_BACKFILL_CHUNK);
  const budgetMs = Number.isFinite(Number(options.budgetMs)) ? Number(options.budgetMs) : MEM_BACKFILL_BUDGET_MS;
  const startedAt = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  // The derived table is built FROM the CAS table; without it there is nothing to copy and the
  // pass must not be recorded complete (the migration that creates the CAS table has to run first).
  if (!_tableExists(_db(), casVecTableName(config))) return { inserted: 0, done: false, reason: 'no-cas-table' };
  await ensureMemoryVecTable(config);
  let cursor = Math.max(0, Math.trunc(Number(_getKv(cursorKey)) || 0));
  let inserted = 0;
  for (;;) {
    options.abortIfRequested?.();
    const page = await _writeCustom('embeddingCasMemVecBackfill', _commitMemoryVecBackfillChunk, {
      config: { key: config.key, dimensions: config.dimensions, quantize: config.quantize },
      modelKey, cursor, chunk,
    });
    inserted += page.inserted;
    // Progress is counted in KEYS EXAMINED, not rows copied: a page shorter than `chunk` means the
    // key table is exhausted. A key with a memory ref but no CAS vector yet is examined and skipped
    // (and re-examined on a later pass only if the cursor has not passed it).
    if (page.scanned < chunk) {
      await _writeKv(cursorKey, '0');
      await _writeKv(doneKey, '1');
      return { inserted, done: true };
    }
    cursor = page.cursor;
    await _writeKv(cursorKey, String(cursor));
    if (Date.now() - startedAt >= budgetMs) return { inserted, done: false, cursor };
  }
}

/**
 * One chunk of the memory-table backfill (owner-routed): the next `chunk` embedding_keys rowids for
 * this model after `cursor`, with flags for "a memory ref points at it" and "its CAS vector
 * exists". Every qualifying row is copied with a plain `INSERT … SELECT` from the CAS table — the
 * form sqlite-vec accepts for a copy (a bare blob or a vec0 subquery inside the INSERT is read as
 * float32 / errors, so existence is decided by the present-set probe in `_copyKeysIntoMemoryTable`,
 * not by conflict resolution). `scanned` is the number of KEYS examined, so the caller's
 * end-of-table test is correct even when a page copies fewer rows than it examines.
 */
function _commitMemoryVecBackfillChunk({ config, modelKey, cursor = 0, chunk = MEM_BACKFILL_CHUNK } = {}) {
  const db = _db();
  const memTable = memoryVecTableName(config);
  const casTable = casVecTableName(config);
  if (!_tableExists(db, memTable) || !_tableExists(db, casTable)) return { inserted: 0, scanned: 0, cursor };
  const page = db.prepare(`
    SELECT k.rowid AS rowid,
      EXISTS (SELECT 1 FROM ${REFS_TABLE} r
               WHERE r.entity_type = 'memory' AND r.model_key = k.model_key AND r.text_hash = k.text_hash) AS isMemory,
      EXISTS (SELECT 1 FROM "${casTable}" v WHERE v.rowid = k.rowid) AS hasVec
    FROM ${KEYS_TABLE} k
    WHERE k.model_key = ? AND k.rowid > ?
    ORDER BY k.rowid
    LIMIT ?
  `).all(modelKey, cursor, chunk);
  if (!page.length) return { inserted: 0, scanned: 0, cursor };
  const wanted = page.filter((row) => row.isMemory && row.hasVec).map((row) => Number(row.rowid));
  const inserted = wanted.length ? _copyKeysIntoMemoryTable(db, memTable, casTable, wanted) : 0;
  return { inserted, scanned: page.length, cursor: Number(page[page.length - 1].rowid) };
}

module.exports = {
  ensureEmbeddingKeysSchema,
  casVecTableName,
  ensureCasVecTable,
  lookupKeys,
  knn,
  searchSimilarMemoriesCas,
  searchSimilarKnowledgeCas,
  staleRefs,
  staleRefsPage,
  STALE_SCAN_PAGE,
  countRefs,
  hasRef,
  legacyCountsByType,
  legacyCountsAllModels,
  putVectors,
  linkRefs,
  gcUnreferenced,
  // The derived memory-only table — DDL, the chunked backfill, and the completion flag.
  memoryVecTableName,
  ensureMemoryVecTable,
  backfillMemoryVecStep,
  memoryVecBackfillComplete,
  MEM_BACKFILL_CURSOR_PREFIX,
  MEM_BACKFILL_DONE_PREFIX,
  MEM_BACKFILL_CHUNK,
  REF_ENTITY_TYPES,
  // Runtime-dependency seam (read-dispatch.js installs it at embeddings.js load).
  _setRuntime,
  // Custom-write bodies — called only via _writeCustom (this file) or
  // workers/brain-owner-worker.js's CUSTOM_BRAIN_CALLS, never directly by an external caller.
  _commitEmbeddingCasEnsureVecTable,
  _commitEmbeddingCasEnsureMemoryVecTable,
  _commitEmbeddingCasPut,
  _commitEmbeddingCasLink,
  _commitEmbeddingCasGc,
  _commitMemoryVecBackfillChunk,
  _syncMemoryMembership,
};
