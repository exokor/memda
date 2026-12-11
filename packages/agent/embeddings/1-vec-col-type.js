// @a4-section embeddings/1-vec-col-type -- moved verbatim from ../embeddings.js (V lines 1218-2046) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let EMBEDDING_MODELS, _adapter, _defaultAdapter, _dimensions, _embedBackoffKvKey, _embedDisabledUntil,
  _embeddingRuntimeCacheMetrics, _embeddingTelemetrySnapshotCalls, _ensureVecTableForModel, _getAdapter,
  _hasApiKey, _lastSetupStatusTelemetry, _lastUsageTelemetryByKey, _ollama, _resetBackfillForModelChange,
  _setKv, _shadowPrimaryStart, _trackEmbeddingProviderSwitch, _trackEmbeddingUsage, _vecLoadError, _vecLoaded,
  _vecLoadedDb, _vecTableName, _vectorShadow, _writeEmbeddingsCustom, autoSelectProvider, ensureVecLoaded,
  getEmbeddingModel, getModelConfig;
srv.$mirrors({
  EMBEDDING_MODELS: (v) => { EMBEDDING_MODELS = v; }, _adapter: (v) => { _adapter = v; },
  _defaultAdapter: (v) => { _defaultAdapter = v; }, _dimensions: (v) => { _dimensions = v; },
  _embedBackoffKvKey: (v) => { _embedBackoffKvKey = v; },
  _embedDisabledUntil: (v) => { _embedDisabledUntil = v; },
  _embeddingRuntimeCacheMetrics: (v) => { _embeddingRuntimeCacheMetrics = v; },
  _embeddingTelemetrySnapshotCalls: (v) => { _embeddingTelemetrySnapshotCalls = v; },
  _ensureVecTableForModel: (v) => { _ensureVecTableForModel = v; }, _getAdapter: (v) => { _getAdapter = v; },
  _hasApiKey: (v) => { _hasApiKey = v; }, _lastSetupStatusTelemetry: (v) => { _lastSetupStatusTelemetry = v; },
  _lastUsageTelemetryByKey: (v) => { _lastUsageTelemetryByKey = v; }, _ollama: (v) => { _ollama = v; },
  _resetBackfillForModelChange: (v) => { _resetBackfillForModelChange = v; }, _setKv: (v) => { _setKv = v; },
  _shadowPrimaryStart: (v) => { _shadowPrimaryStart = v; },
  _trackEmbeddingProviderSwitch: (v) => { _trackEmbeddingProviderSwitch = v; },
  _trackEmbeddingUsage: (v) => { _trackEmbeddingUsage = v; }, _vecLoadError: (v) => { _vecLoadError = v; },
  _vecLoaded: (v) => { _vecLoaded = v; }, _vecLoadedDb: (v) => { _vecLoadedDb = v; },
  _vecTableName: (v) => { _vecTableName = v; }, _vectorShadow: (v) => { _vectorShadow = v; },
  _writeEmbeddingsCustom: (v) => { _writeEmbeddingsCustom = v; },
  autoSelectProvider: (v) => { autoSelectProvider = v; }, ensureVecLoaded: (v) => { ensureVecLoaded = v; },
  getEmbeddingModel: (v) => { getEmbeddingModel = v; }, getModelConfig: (v) => { getModelConfig = v; },
});
// @a4-prelude-end

// vec0 column type for a model: int8[N] for models that opt into quantization
// (config.quantize==='int8'), float[N] otherwise. int8 stores 1 byte/dim vs 4 — ~6x
// smaller on disk + faster KNN, at ~95% recall@10 for unit-normalized vectors (nomic).
function _vecColType(config) {
  return `${config.quantize === 'int8' ? 'int8' : 'float'}[${config.dimensions}]`;
}

// The bind expression that turns a JSON-array param into the stored/queried vector.
// Derived from the ACTUAL declared table type (not just config) so the code is correct
// whether the table is still float32 (pre-migration) or already int8 (post-migration) —
// no fragile coupling between the schema and a flag. 'unit' assumes inputs in [-1,1]
// (true for L2-normalized models like nomic-embed-text), the only mode sqlite-vec supports.
function _declaredVecType(db, table) {
  try {
    const r = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!r || !r.sql) return null;
    if (/\bint8\s*\[/.test(r.sql)) return 'int8';
    if (/\bfloat\s*\[/.test(r.sql)) return 'float';
  } catch { /* expected: sqlite_master lookup of the vec table's declared type — throws if the db handle is closed mid-migration; returns null so _vecBindExpr uses the float32 binding */ }
  return null;
}
function _vecBindExpr(db, config) {
  return _declaredVecType(db, _vecTableName(config.key)) === 'int8'
    ? "vec_quantize_int8(vec_f32(?),'unit')"
    : 'vec_f32(?)';
}

/**
 * Create embedding tables for the active model.
 * Each model gets its own vec table. The mapping table is shared.
 */
async function createEmbeddingTables() {
  if (!ensureVecLoaded()) return false;
  const config = getModelConfig();
  if (!config) return false;
  await _writeEmbeddingsCustom('ensureEmbeddingSchema', _commitEnsureEmbeddingSchema, {
    modelKey: config.key, modelName: config.name, quantize: config.quantize, dimensions: config.dimensions,
  });
  return true;
}

// The whole schema-DDL + legacy-table-migration body, moved into
// ONE function so it can run entirely inside whichever process holds the brain
// read-write (this one directly, or the brain owner via _writeEmbeddingsCustom above) —
// same "one call, one process" shape as loops/brain-custom-writes.js's commitThinkExtraction.
function _commitEnsureEmbeddingSchema({ modelKey, modelName, quantize, dimensions } = {}) {
  const db = _getAdapter().getDb();
  const config = { key: modelKey, name: modelName, quantize, dimensions };

  // Shared mapping table
  db.prepare(`
    CREATE TABLE IF NOT EXISTS embedding_map (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT,
      UNIQUE(entity_id, model)
    )
  `).run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_embedding_map_type ON embedding_map(entity_type)').run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_embedding_map_model ON embedding_map(model)').run();

  // Per-model vec table
  const vecTable = _vecTableName(config.key);
  const existing = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(vecTable);
  if (!existing) {
    db.prepare(`CREATE VIRTUAL TABLE "${vecTable}" USING vec0(embedding ${_vecColType(config)})`).run();
    console.log(`[embeddings] Created vec table: ${vecTable} (${_vecColType(config)})`);
  }

  // Migrate from old single-table layout if it exists
  _commitMigrateLegacyVecTable(db, config);

  return { ok: true };
}

/**
 * Migrate from the old single embedding_vec table to per-model tables.
 * Moves data to the new table and drops the old one.
 */
function _commitMigrateLegacyVecTable(db, config) {
  const oldExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='embedding_vec'").get();
  if (!oldExists) return;

  const oldCount = db.prepare('SELECT count(*) as c FROM embedding_map WHERE model = ?').get(config.name)?.c || 0;
  if (oldCount === 0) {
    // Old table has data but model column might be from a different model — just drop
    _commitDropTable(db, 'embedding_vec');
    return;
  }

  // Move vectors from old table to new per-model table
  const vecTable = _vecTableName(config.key);
  try {
    const rows = db.prepare('SELECT em.rowid as map_rowid FROM embedding_map em WHERE em.model = ?').all(config.name);
    const newTableHas = db.prepare(`SELECT count(*) as c FROM "${vecTable}"`).get()?.c || 0;
    if (newTableHas === 0 && rows.length > 0) {
      console.log(`[embeddings] Migrating ${rows.length} vectors from embedding_vec → ${vecTable}`);
      for (const row of rows) {
        try {
          const vec = db.prepare('SELECT embedding FROM embedding_vec WHERE rowid = ?').get(BigInt(row.map_rowid));
          if (vec) {
            db.prepare(`INSERT OR IGNORE INTO "${vecTable}"(rowid, embedding) VALUES (?, ?)`).run(BigInt(row.map_rowid), vec.embedding);
          }
        } catch { /* expected: per-row copy of one legacy vector into the per-model table — a row whose stored dimensions no longer match is rejected by sqlite-vec and skipped; the whole-migration error path below reports anything broader */ }
      }
    }
  } catch (err) {
    console.error('[embeddings] Migration error (non-fatal):', err.message);
  }

  _commitDropTable(db, 'embedding_vec');
}

// Exact-name drop only. This used to LIKE
// baseName||'%' against sqlite_master, which matches every OTHER per-model vec table
// too (they're all named `embedding_vec_<key>`, so dropping the shared-legacy table
// `embedding_vec` — a prefix of every one of them — deleted every model's vectors, and
// a plain user/decoy table that happened to start with the same prefix would go with
// it). vec0 virtual tables register their own shadow tables (`<name>_info`,
// `<name>_chunks`, `<name>_rowids`, `<name>_vector_chunksNN`) as true SQLite shadow
// tables, so a single `DROP TABLE IF EXISTS "<exact name>"` on the vtab itself already
// cleans those up — no LIKE scan is needed for that either (verified: creating a vec0
// table then DROPping it removes all of its shadow tables in one statement).
function _commitDropTable(db, exactName) {
  db.prepare(`DROP TABLE IF EXISTS "${exactName}"`).run();
}

// --- Storage ---

// Rate-limited error handling shared by storeEmbedding and storeEmbeddingsBatch —
// same counter/threshold/vec0-disable behavior regardless of which path a given
// vector went through, so a caller can't observe different log/disable semantics
// depending on the MEMDA_EMBEDDING_WRITE_BATCH flag.
function _handleStoreEmbeddingError(err, entityId) {
  if (!storeEmbedding._errCount) storeEmbedding._errCount = 0;
  storeEmbedding._errCount++;
  if (storeEmbedding._errCount <= 3 || storeEmbedding._errCount % 1000 === 0) {
    console.error(`[embeddings] Failed to store embedding for ${entityId}: ${err.message}${storeEmbedding._errCount > 3 ? ` (${storeEmbedding._errCount} failures total)` : ''}`);
  }
  // If vec0 table doesn't exist, disable to stop all future attempts
  if (err.message.includes('no such module: vec0') || err.message.includes('no such table')) {
    console.error('[embeddings] Disabling vec storage — table not available. Re-run init() to recreate.');
    srv.$set('_vecLoaded', false);
  }
}

// The exact per-item upsert body shared by storeEmbedding (one transaction per
// call) and storeEmbeddingsBatch (many of these run inside ONE shared
// transaction). Must be called with an already-open write transaction (or one
// that db.transaction() will open around it). Returns the map rowid.
function _commitUpsertEmbeddingRow(db, config, vecTable, entityId, entityType, embedding) {
  const existing = db.prepare('SELECT rowid FROM embedding_map WHERE entity_id = ? AND model = ?').get(entityId, config.name);
  let rowid;

  if (existing) {
    rowid = existing.rowid;
    db.prepare("UPDATE embedding_map SET created_at = datetime('now') WHERE rowid = ?").run(rowid);
    db.prepare(`DELETE FROM "${vecTable}" WHERE rowid = ?`).run(BigInt(rowid));
  } else {
    // Remove entries for this entity from OTHER models (switching providers)
    // so the UNIQUE constraint on entity_id doesn't block the insert
    const oldEntry = db.prepare('SELECT rowid, model FROM embedding_map WHERE entity_id = ?').get(entityId);
    if (oldEntry && oldEntry.model !== config.name) {
      const oldVecTable = _vecTableName(EMBEDDING_MODELS[oldEntry.model]?.key || oldEntry.model);
      try { db.prepare(`DELETE FROM "${oldVecTable}" WHERE rowid = ?`).run(BigInt(oldEntry.rowid)); } catch { /* expected: DELETE from the previous model's vec table — no such table when that model's table was never created in this db; the embedding_map row delete on the next line is the authoritative removal */ }
      db.prepare('DELETE FROM embedding_map WHERE rowid = ?').run(oldEntry.rowid);
    }
    const info = db.prepare("INSERT INTO embedding_map(entity_id, entity_type, model, created_at) VALUES (?, ?, ?, datetime('now'))").run(entityId, entityType, config.name);
    rowid = info.lastInsertRowid;
  }

  db.prepare(`INSERT INTO "${vecTable}"(rowid, embedding) VALUES (?, ${_vecBindExpr(db, config)})`).run(
    BigInt(rowid), JSON.stringify(embedding)
  );
  return rowid;
}

// The transaction body (_commitUpsertEmbeddingRow) now runs as a custom
// write reached via _writeEmbeddingsCustom — direct when this process holds the brain
// read-write, via the brain owner otherwise (loops/backfill.js's embedBatch() calls
// storeEmbeddingsBatch from inside a read-only worker job). Takes a BATCH (even
// storeEmbedding's single item) because that is what backfill's caller actually needs
// batched, and it keeps ONE code path instead of two — `embedding` is already a plain
// JSON-serializable number array (JSON.stringify'd for the vec0 bind param below), so it
// crosses the IPC boundary with no Float32Array/Buffer conversion needed.
function _commitEmbeddingUpsertBatch({ modelKey, modelName, quantize, dimensions, items } = {}) {
  const config = { key: modelKey, name: modelName, quantize, dimensions };
  const db = _getAdapter().getDb();
  const vecTable = _vecTableName(config.key);
  const written = [];
  const failedEntityIds = [];
  let skipped = 0;
  // Each item's upsert MUST run in its own nested
  // db.transaction() — better-sqlite3 detects it's running inside the outer
  // transaction below and turns its BEGIN/COMMIT/ROLLBACK into a
  // SAVEPOINT/RELEASE/ROLLBACK TO, so a bad item (e.g. wrong vector
  // dimensionality) rolls back ONLY that item's own embedding_map + vec-table
  // writes, leaving no orphaned embedding_map row with no matching vector.
  // The original storeEmbeddingsBatch had this same nested-transaction
  // wrapper (see its `upsertOne` local) — an earlier pass of this refactor called
  // _commitUpsertEmbeddingRow directly inside the outer transaction with no savepoint of
  // its own, so a skipped item's PARTIAL embedding_map insert (which happens before
  // the vec-table insert that actually throws) stayed committed as part of the
  // still-open outer transaction instead of rolling back, making hasEmbedding()
  // wrongly report the skipped row as present.
  const upsertOne = db.transaction((item) => _commitUpsertEmbeddingRow(db, config, vecTable, item.entityId, item.entityType, item.embedding));
  db.transaction(() => {
    for (const item of Array.isArray(items) ? items : []) {
      try {
        const rowid = upsertOne(item);
        const n = Number(rowid);
        written.push({
          entityId: item.entityId, entityType: item.entityType, embedding: item.embedding,
          options: item.options || {}, rowid: Number.isSafeInteger(n) ? n : String(rowid),
        });
      } catch (err) {
        if (item.options?.throwOnWriteLockBusy && err?.code === 'SQLITE_WRITE_LOCK_BUSY') throw err;
        skipped += 1;
        failedEntityIds.push(item.entityId);
        _handleStoreEmbeddingError(err, item.entityId);
      }
    }
  })();
  return { written, skipped, failedEntityIds };
}

async function storeEmbedding(entityId, entityType, embedding, options = {}) {
  if (!ensureVecLoaded()) return;
  const config = getModelConfig();
  if (!config) return;

  const primaryStart = _shadowPrimaryStart();
  try {
    const result = await _writeEmbeddingsCustom('embeddingsUpsertBatch', _commitEmbeddingUpsertBatch, {
      modelKey: config.key, modelName: config.name, quantize: config.quantize, dimensions: config.dimensions,
      items: [{ entityId, entityType, embedding, options }],
    });
    for (const w of result.written) {
      _vectorShadow.recordWrite('storeEmbedding', [w.entityId, w.entityType, w.embedding, { ...w.options, model: config.name, rowid: w.rowid }], { primaryStart });
    }
  } catch (err) {
    if (options.throwOnWriteLockBusy && err?.code === 'SQLITE_WRITE_LOCK_BUSY') throw err;
    // Rate-limit repeated error logging (e.g. missing vec0 table spams 700K+ lines)
    _handleStoreEmbeddingError(err, entityId);
  }
}

/**
 * Batch-store embeddings for many entities in ONE transaction instead of one
 * transaction per item (env MEMDA_EMBEDDING_WRITE_BATCH, default on — off
 * falls back to calling storeEmbedding() once per item, i.e. today's exact
 * per-item-transaction behavior).
 *
 * items: [{ entityId, entityType, embedding, options }]
 *
 * Error semantics: a bad row is skipped and the rest of the batch still
 * commits — one bad vector can never roll back N good ones. This matches
 * storeEmbedding's existing "log-and-continue" behavior; the only exception
 * is options.throwOnWriteLockBusy, which (matching the single-item path)
 * aborts and rethrows so the caller's retry-on-write-lock-busy wrapper can
 * retry the whole batch as a unit.
 *
 * Returns { stored, skipped, failedEntityIds } — failedEntityIds (backfill
 * convergence) lists the entityId of every item that did NOT get stored, so a
 * caller (loops/backfill.js) can mark those specific rows failed instead of
 * only knowing an aggregate skipped count. Note: when MEMDA_EMBEDDING_WRITE_BATCH
 * is off (per-item fallback), storeEmbedding() itself doesn't report per-item
 * success/failure, so failedEntityIds is always [] on that path — matches the
 * existing unconditional `stored++` behavior of that branch.
 */
async function storeEmbeddingsBatch(items) {
  if (!Array.isArray(items) || items.length === 0) return { stored: 0, skipped: 0, failedEntityIds: [] };

  if (process.env.MEMDA_EMBEDDING_WRITE_BATCH === '0') {
    let stored = 0;
    for (const item of items) {
      await storeEmbedding(item.entityId, item.entityType, item.embedding, item.options || {});
      stored++;
    }
    return { stored, skipped: 0, failedEntityIds: [] };
  }

  if (!ensureVecLoaded()) return { stored: 0, skipped: items.length, failedEntityIds: items.map((item) => item.entityId) };
  const config = getModelConfig();
  if (!config) return { stored: 0, skipped: items.length, failedEntityIds: items.map((item) => item.entityId) };

  const primaryStart = _shadowPrimaryStart();
  const result = await _writeEmbeddingsCustom('embeddingsUpsertBatch', _commitEmbeddingUpsertBatch, {
    modelKey: config.key, modelName: config.name, quantize: config.quantize, dimensions: config.dimensions,
    items,
  });
  for (const w of result.written) {
    _vectorShadow.recordWrite('storeEmbedding', [w.entityId, w.entityType, w.embedding, { ...w.options, model: config.name, rowid: w.rowid }], { primaryStart });
  }
  return { stored: result.written.length, skipped: result.skipped, failedEntityIds: result.failedEntityIds };
}

function hasEmbedding(entityId, entityType) {
  const primaryStart = _shadowPrimaryStart();
  if (!ensureVecLoaded()) {
    _vectorShadow.recordRead('hasEmbedding', [entityId, entityType, null], false, { primaryStart });
    return false;
  }
  const model = getEmbeddingModel();
  if (!model) {
    _vectorShadow.recordRead('hasEmbedding', [entityId, entityType, null], false, { primaryStart });
    return false;
  }
  let result = false;
  try {
    if (entityType) {
      result = !!_getAdapter().getDb().prepare('SELECT 1 FROM embedding_map WHERE entity_id = ? AND entity_type = ? AND model = ?').get(entityId, entityType, model);
    } else {
      result = !!_getAdapter().getDb().prepare('SELECT 1 FROM embedding_map WHERE entity_id = ? AND model = ?').get(entityId, model);
    }
  } catch {
    result = false;
  }
  _vectorShadow.recordRead('hasEmbedding', [entityId, entityType, model], result, { primaryStart });
  return result;
}

function getEmbeddingStats() {
  const primaryStart = _shadowPrimaryStart();
  if (!ensureVecLoaded()) {
    const result = { total: 0, memories: 0, knowledge: 0, model: null };
    _vectorShadow.recordRead('getEmbeddingStats', [null], result, { primaryStart });
    return result;
  }
  const model = getEmbeddingModel();
  if (!model) {
    const result = { total: 0, memories: 0, knowledge: 0, model: null };
    _vectorShadow.recordRead('getEmbeddingStats', [null], result, { primaryStart });
    return result;
  }
  let result;
  try {
    const db = _getAdapter().getDb();
    const total = db.prepare('SELECT count(*) as c FROM embedding_map WHERE model = ?').get(model).c;
    const memories = db.prepare("SELECT count(*) as c FROM embedding_map WHERE model = ? AND entity_type = 'memory'").get(model).c;
    const knowledge = db.prepare("SELECT count(*) as c FROM embedding_map WHERE model = ? AND entity_type = 'knowledge'").get(model).c;
    result = { total, memories, knowledge, model };
  } catch {
    result = { total: 0, memories: 0, knowledge: 0, model };
  }
  _vectorShadow.recordRead('getEmbeddingStats', [model], result, { primaryStart });
  return result;
}

/**
 * Get stats for ALL providers (for setup page).
 */
function getAllEmbeddingStats() {
  const primaryStart = _shadowPrimaryStart();
  if (!ensureVecLoaded()) {
    const result = {};
    _vectorShadow.recordRead('getAllEmbeddingStats', [], result, { primaryStart });
    return result;
  }
  try {
    const db = _getAdapter().getDb();
    const rows = db.prepare('SELECT model, count(*) as c FROM embedding_map GROUP BY model').all();
    const stats = {};
    for (const row of rows) {
      stats[row.model] = row.c;
    }
    _vectorShadow.recordRead('getAllEmbeddingStats', [], stats, { primaryStart });
    return stats;
  } catch {
    const result = {};
    _vectorShadow.recordRead('getAllEmbeddingStats', [], result, { primaryStart });
    return result;
  }
}

/**
 * Delete all embeddings for a specific model.
 * Returns { deleted: number }.
 */
function _commitDeleteEmbeddingsForModel({ modelName, vecTable } = {}) {
  const db = _getAdapter().getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM embedding_map WHERE model = ?').run(modelName);
    _commitDropTable(db, vecTable);
  })();
  return { ok: true };
}

// Declared async — the "every current caller always runs with the
// brain read-write" assumption this comment used to make is false: http/setup-api.js's
// admin endpoint does run RW, but nothing here actually guarantees that, and a dropped
// (un-awaited) promise on the owner-routed branch would return before the write landed.
// Every caller below is swept to await this.
async function deleteEmbeddingsForModel(modelName) {
  const config = EMBEDDING_MODELS[modelName];
  if (!config) return { deleted: 0 };
  if (!ensureVecLoaded()) return { deleted: 0 };

  const primaryStart = _shadowPrimaryStart();
  const db = _getAdapter().getDb();
  const vecTable = _vecTableName(config.key);

  try {
    const count = db.prepare('SELECT count(*) as c FROM embedding_map WHERE model = ?').get(modelName)?.c || 0;
    await _writeEmbeddingsCustom('embeddingsDeleteForModel', _commitDeleteEmbeddingsForModel, { modelName, vecTable });
    console.log(`[embeddings] Deleted ${count} embeddings for ${modelName}`);
    const result = { deleted: count };
    _vectorShadow.recordWrite('deleteEmbeddingsForModel', [modelName], { primaryStart });
    return result;
  } catch (err) {
    console.error('[embeddings] Delete failed:', err.message);
    return { deleted: 0, error: err.message };
  }
}

// Delete all embeddings for one entity (its embedding_map rows across models + the
// matching vec-table rows keyed by rowid). Call this whenever an entity is hard-deleted
// so we don't leak orphaned vectors (skills
// that re-sync by `DELETE FROM memories WHERE id = ?` left the embeddings behind).
function _commitDeleteEmbeddingsForEntity({ entityId, rows } = {}) {
  const db = _getAdapter().getDb();
  db.transaction(() => {
    for (const r of Array.isArray(rows) ? rows : []) {
      const cfg = EMBEDDING_MODELS[r.model];
      if (cfg) {
        try { db.prepare(`DELETE FROM "${_vecTableName(cfg.key)}" WHERE rowid = ?`).run(BigInt(r.rowid)); } catch { /* expected: DELETE from a model's vec table — no such table when that model's table was never created in this db; the embedding_map delete in this transaction is the authoritative removal */ }
      }
    }
    db.prepare('DELETE FROM embedding_map WHERE entity_id = ?').run(entityId);
  })();
  return { ok: true };
}

// Declared async — see deleteEmbeddingsForModel above for why
// the previous "always RW by role" assumption doesn't hold. brain.js's deleteMemory
// (its only caller) is now async too and awaits this.
async function deleteEmbeddingsForEntity(entityId) {
  if (!entityId) return { deleted: 0 };
  // Load vec0 into this connection if not already (skill subprocesses may not have
  // touched the embeddings module yet, but their brain.initDb() opened the DB).
  if (!ensureVecLoaded()) return { deleted: 0 };
  const primaryStart = _shadowPrimaryStart();
  const db = _getAdapter().getDb();
  try {
    const rows = db.prepare('SELECT rowid, model FROM embedding_map WHERE entity_id = ?').all(entityId);
    if (!rows.length) {
      _vectorShadow.recordWrite('deleteEmbeddingsForEntity', [entityId], { primaryStart });
      return { deleted: 0 };
    }
    await _writeEmbeddingsCustom('embeddingsDeleteForEntity', _commitDeleteEmbeddingsForEntity, { entityId, rows });
    const result = { deleted: rows.length };
    _vectorShadow.recordWrite('deleteEmbeddingsForEntity', [entityId], { primaryStart });
    return result;
  } catch (err) {
    return { deleted: 0, error: err.message };
  }
}

// One-time / periodic sweep: delete embeddings whose entity no longer exists. Only sweeps
// entity types whose source table we can verify (memory→memories, knowledge→knowledge);
// other types are left untouched. Batched per-transaction so each holds the cross-process
// write lock only briefly (lock-friendly, per the CTM lesson). entity_type is parameterized;
// the source-table names are internal constants (no user input → no injection).
const _ORPHAN_ENTITY_TABLES = { memory: 'memories', knowledge: 'knowledge' };

// Retained only as the owner-worker target for the 'embeddingsPruneOrphans' call (workers/brain-owner-worker.js,
// brain/owner-call-whitelist.js); pruneOrphanEmbeddings no longer calls it.
function _commitPruneOrphanBatch({ orphans } = {}) {
  const db = _getAdapter().getDb();
  db.transaction(() => {
    for (const o of Array.isArray(orphans) ? orphans : []) {
      const cfg = EMBEDDING_MODELS[o.model];
      if (cfg) {
        try { db.prepare(`DELETE FROM "${_vecTableName(cfg.key)}" WHERE rowid = ?`).run(BigInt(o.rowid)); } catch { /* expected: DELETE from a model's vec table for an orphan — no such table when that model's table was never created in this db; the embedding_map delete on the next line is the authoritative removal */ }
      }
      db.prepare('DELETE FROM embedding_map WHERE rowid = ?').run(o.rowid);
    }
  })();
  return { ok: true };
}

// Declared async. The "always RW by role" claim this comment
// used to make is FALSE — brain.js's runBrainRetention is called from
// packages/agent/lib/scheduler-worker-jobs.js's 'db-optimize' job, which runs in a scheduler
// worker with a READ-ONLY brain. Un-awaited, the owner-routed branch below returned a
// dropped promise while this synchronous loop kept re-reading the SAME orphan rows
// (no owner response could be processed mid-loop), running the full 5000-iteration
// backstop per entity type. Every caller is swept to await this.
async function pruneOrphanEmbeddings({ batchSize = 200 } = {}) {
  if (!ensureVecLoaded()) return { deleted: 0 };
  const db = _getAdapter().getDb();
  const batch = Math.max(50, Math.min(2000, Number(batchSize) || 200));
  let deleted = 0;
  for (const [etype, table] of Object.entries(_ORPHAN_ENTITY_TABLES)) {
    // Guard: only sweep if the source table exists, else skip (never mass-delete blind).
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!hasTable) continue;
    for (let i = 0; i < 5000; i += 1) { // batch backstop
      const orphans = db.prepare(
        `SELECT DISTINCT em.entity_id AS entity_id
           FROM embedding_map em
          WHERE em.entity_type = ?
            AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.id = em.entity_id)
          LIMIT ?`
      ).all(etype, batch);
      if (!orphans.length) break;
      // Per-entity delete keeps the vec rows and the vector shadow mirror in step.
      for (const o of orphans) {
        const r = await deleteEmbeddingsForEntity(o.entity_id);
        if (r.error) throw new Error(`pruneOrphanEmbeddings: ${r.error}`);
        deleted += r.deleted;
      }
      if (orphans.length < batch) break;
    }
  }
  if (deleted) console.log(`[embeddings] pruneOrphanEmbeddings removed ${deleted} orphaned embeddings`);
  return { deleted };
}

// --- Vector search ---

function searchSimilarMemories(queryEmbedding, limit = 10, filters = {}) {
  const primaryStart = _shadowPrimaryStart();
  if (!ensureVecLoaded()) {
    const rows = [];
    _vectorShadow.recordRead('searchSimilarMemories', [queryEmbedding, limit, filters, null], rows, { primaryStart });
    return rows;
  }
  const config = getModelConfig();
  if (!config) {
    const rows = [];
    _vectorShadow.recordRead('searchSimilarMemories', [queryEmbedding, limit, filters, null], rows, { primaryStart });
    return rows;
  }

  try {
    const db = _getAdapter().getDb();
    const vecTable = _vecTableName(config.key);
    const hasFilters = Boolean(filters.source || filters.domain || filters.topic);
    const kFetch = hasFilters ? Math.min(limit * 10, 500) : Math.min(limit * 3, 100);

    let sql = `
      SELECT m.*, v.distance
      FROM "${vecTable}" v
      JOIN embedding_map em ON em.rowid = v.rowid
      JOIN memories m ON m.id = em.entity_id
      WHERE v.embedding MATCH ${_vecBindExpr(db, config)} AND k = ?
        AND em.entity_type = 'memory' AND em.model = ?
    `;
    const params = [JSON.stringify(queryEmbedding), kFetch, config.name];

    if (filters.source) { sql += ' AND m.source = ?'; params.push(filters.source); }
    if (filters.domain) { sql += ' AND m.domain = ?'; params.push(filters.domain); }
    if (filters.topic)  { sql += ' AND m.topic = ?';  params.push(filters.topic); }

    sql += ' ORDER BY v.distance LIMIT ?';
    params.push(limit);

    const rows = db.prepare(sql).all(...params);
    _trackEmbeddingUsage('memory_search', rows.length);
    _vectorShadow.recordRead('searchSimilarMemories', [queryEmbedding, limit, filters, config.name], rows, { primaryStart });
    return rows;
  } catch (err) {
    console.error('[embeddings] Vector search failed:', err.message);
    _trackEmbeddingUsage('memory_search', 0, 'error');
    const rows = [];
    _vectorShadow.recordRead('searchSimilarMemories', [queryEmbedding, limit, filters, config ? config.name : null], rows, { primaryStart });
    return rows;
  }
}

function searchSimilarKnowledge(queryEmbedding, limit = 10) {
  const primaryStart = _shadowPrimaryStart();
  if (!ensureVecLoaded()) {
    const rows = [];
    _vectorShadow.recordRead('searchSimilarKnowledge', [queryEmbedding, limit, null], rows, { primaryStart });
    return rows;
  }
  const config = getModelConfig();
  if (!config) {
    const rows = [];
    _vectorShadow.recordRead('searchSimilarKnowledge', [queryEmbedding, limit, null], rows, { primaryStart });
    return rows;
  }

  try {
    const db = _getAdapter().getDb();
    const vecTable = _vecTableName(config.key);
    // kn.status = 'active' below is an always-on filter, so this query always
    // needs the wider KNN neighborhood — the filtered corpus can be dominated
    // by inactive/wrong-status rows within the default top-100 candidates.
    const hasFilters = true;
    const kFetch = hasFilters ? Math.min(limit * 10, 500) : Math.min(limit * 3, 100);

    const rows = db.prepare(`
      SELECT kn.*, v.distance
      FROM "${vecTable}" v
      JOIN embedding_map em ON em.rowid = v.rowid
      JOIN knowledge kn ON kn.id = em.entity_id
      WHERE v.embedding MATCH ${_vecBindExpr(db, config)} AND k = ?
        AND em.entity_type = 'knowledge' AND em.model = ?
        AND kn.status = 'active'
      ORDER BY v.distance
      LIMIT ?
    `).all(JSON.stringify(queryEmbedding), kFetch, config.name, limit);
    _trackEmbeddingUsage('knowledge_search', rows.length);
    _vectorShadow.recordRead('searchSimilarKnowledge', [queryEmbedding, limit, config.name], rows, { primaryStart });
    return rows;
  } catch (err) {
    console.error('[embeddings] Knowledge vector search failed:', err.message);
    _trackEmbeddingUsage('knowledge_search', 0, 'error');
    const rows = [];
    _vectorShadow.recordRead('searchSimilarKnowledge', [queryEmbedding, limit, config.name], rows, { primaryStart });
    return rows;
  }
}

/**
 * Generic vector search — returns embedding_map rows with distance.
 * Unlike searchSimilarMemories/Knowledge, this doesn't JOIN a specific entity table.
 * Consumers can then join/lookup results themselves.
 */
function searchSimilarEntities(queryEmbedding, limit = 10, entityType = null) {
  const primaryStart = _shadowPrimaryStart();
  if (!ensureVecLoaded()) {
    const rows = [];
    _vectorShadow.recordRead('searchSimilarEntities', [queryEmbedding, limit, entityType, null], rows, { primaryStart });
    return rows;
  }
  const config = getModelConfig();
  if (!config) {
    const rows = [];
    _vectorShadow.recordRead('searchSimilarEntities', [queryEmbedding, limit, entityType, null], rows, { primaryStart });
    return rows;
  }

  try {
    const db = _getAdapter().getDb();
    const vecTable = _vecTableName(config.key);
    const hasFilters = Boolean(entityType);
    const kFetch = hasFilters ? Math.min(limit * 10, 500) : Math.min(limit * 3, 100);

    let sql = `
      SELECT em.entity_id, em.entity_type, v.distance
      FROM "${vecTable}" v
      JOIN embedding_map em ON em.rowid = v.rowid
      WHERE v.embedding MATCH ${_vecBindExpr(db, config)} AND k = ?
        AND em.model = ?
    `;
    const params = [JSON.stringify(queryEmbedding), kFetch, config.name];

    if (entityType) { sql += ' AND em.entity_type = ?'; params.push(entityType); }

    sql += ' ORDER BY v.distance LIMIT ?';
    params.push(limit);

    const rows = db.prepare(sql).all(...params);
    _trackEmbeddingUsage(entityType ? `${entityType}_entity_search` : 'entity_search', rows.length);
    _vectorShadow.recordRead('searchSimilarEntities', [queryEmbedding, limit, entityType, config.name], rows, { primaryStart });
    return rows;
  } catch (err) {
    console.error('[embeddings] Entity vector search failed:', err.message);
    _trackEmbeddingUsage(entityType ? `${entityType}_entity_search` : 'entity_search', 0, 'error');
    const rows = [];
    _vectorShadow.recordRead('searchSimilarEntities', [queryEmbedding, limit, entityType, config.name], rows, { primaryStart });
    return rows;
  }
}

// --- Hybrid search (Reciprocal Rank Fusion) ---

function reciprocalRankFusion(lexicalResults, vectorResults, limit, k = 60) {
  const scores = new Map();
  const items = new Map();
  // Track the smallest numeric `distance` seen for an id across both input
  // lists. Without this, a lexical-side row winning the `items` map silently
  // drops the vector row's distance for ids present in both lists.
  const distances = new Map();

  const trackDistance = (id, row) => {
    const d = row && typeof row.distance === 'number' ? row.distance : null;
    if (d === null) return;
    const existing = distances.get(id);
    if (existing === undefined || d < existing) distances.set(id, d);
  };

  for (let i = 0; i < lexicalResults.length; i++) {
    const id = lexicalResults[i].id;
    scores.set(id, (scores.get(id) || 0) + 1 / (k + i + 1));
    items.set(id, lexicalResults[i]);
    trackDistance(id, lexicalResults[i]);
  }

  for (let i = 0; i < vectorResults.length; i++) {
    const id = vectorResults[i].id;
    scores.set(id, (scores.get(id) || 0) + 1 / (k + i + 1));
    if (!items.has(id)) items.set(id, vectorResults[i]);
    trackDistance(id, vectorResults[i]);
  }

  return Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, score]) => {
      const fused = { ...items.get(id), _rrf_score: score };
      if (distances.has(id)) fused._distance = distances.get(id);
      return fused;
    });
}

// --- Provider switching ---

/**
 * Switch the active embedding provider.
 * Creates the new vec table and resets backfill cursors.
 * Old provider's embeddings are preserved until explicitly deleted.
 * @param {string} modelName - e.g., 'text-embedding-004'
 * @returns {{ ok: boolean, message: string }}
 */
async function switchProvider(modelName) {
  const previousModel = getEmbeddingModel();
  const config = EMBEDDING_MODELS[modelName];
  if (!config) {
    const result = { ok: false, message: `Unknown model: ${modelName}` };
    _trackEmbeddingProviderSwitch(previousModel, modelName, result);
    return result;
  }
  if (!_hasApiKey(config.provider)) {
    const result = { ok: false, message: `No API key for ${config.label}` };
    _trackEmbeddingProviderSwitch(previousModel, modelName, result);
    return result;
  }

  // Save preference
  _setKv('embedding:active_model', modelName);
  _setKv('embedding:selection_mode', 'manual');

  // Reset cached dimensions so they're recalculated
  srv.$set('_dimensions', null);

  // Create the new vec table if needed (routed through the brain owner on a read-only brain)
  await _ensureVecTableForModel(modelName);

  // Reset backfill cursors so the new model gets backfilled
  _resetBackfillForModelChange();

  console.log(`[embeddings] Switched to ${config.label} (${modelName}, ${config.dimensions}d)`);
  const result = { ok: true, message: `Switched to ${config.label}` };
  _trackEmbeddingProviderSwitch(previousModel, modelName, result);
  return result;
}

// --- Initialization ---

async function init(adapter) {
  // Sub-phase timing so the boot profile pinpoints what's slow inside embeddings.init
  // (this whole call can take seconds; isolate which step). No-op if profiler absent.
  let _boot; try { _boot = require('./lib/boot-profile'); } catch { _boot = { measure: (_l, f) => f(), measureAsync: async (_l, f) => f() }; }
  if (adapter) srv.$set('_adapter', adapter);
  if (!_boot.measure('embeddings.ensureVecLoaded', () => ensureVecLoaded())) {
    console.log('[embeddings] sqlite-vec not available — vector search disabled');
    return false;
  }
  // autoSelectProvider is async now (its vec-table DDL routes through the brain owner).
  await _boot.measureAsync('embeddings.autoSelectProvider', () => autoSelectProvider('boot'));
  if (!getEmbeddingModel()) {
    console.log('[embeddings] No embedding provider active — vector search disabled until local provider is available or cloud embeddings are allowed');
    return false;
  }
  // createEmbeddingTables's DDL now routes through brainWrite-equivalent
  // dispatch (_writeEmbeddingsCustom) — direct when this process holds the brain
  // read-write, via the brain owner otherwise (a worker job's readonly brain: the
  // deferred:embeddings-init boot job). Always async now, so measureAsync (not measure).
  const ok = await _boot.measureAsync('embeddings.createEmbeddingTables', () => createEmbeddingTables());
  if (ok) {
    const stats = _boot.measure('embeddings.getEmbeddingStats', () => getEmbeddingStats());
    const config = getModelConfig();
    console.log(`[embeddings] Initialized (${stats.total} embeddings, model: ${config.name}, dims: ${config.dimensions}, provider: ${config.label})`);
  }
  return ok;
}

// Read-pool workers need provider selection and vector reads without running
// CREATE TABLE on their read-only SQLite connection. This is intentionally a
// separate entry point from init(): callers must not use it for write paths.
function initReadOnly(adapter) {
  if (adapter) srv.$set('_adapter', adapter);
  if (!ensureVecLoaded()) return false;
  // Selection is a read: getEmbeddingModel() can reuse an explicit preference
  // or an existing indexed model. Provider auto-selection is intentionally
  // absent because its candidate path persists settings and creates a vec table.
  return getEmbeddingModel() !== null;
}

// Test-only: injects an adapter without running init()'s heavy vec/provider
// side effects, so credential-resolution logic can be unit-tested in isolation.
function _setAdapterForTesting(adapter) {
  srv.$set('_adapter', adapter || null);
}

function _resetForTesting(opts = {}) {
  srv.$set('_vecLoaded', false);
  srv.$set('_vecLoadedDb', null);
  srv.$set('_vecLoadError', null);
  srv.$set('_dimensions', null);
  srv.$set('_adapter', null);
  srv.$set('_defaultAdapter', null);
  _ollama.reset();
  srv.$set('_lastSetupStatusTelemetry', { key: '', ts: 0 });
  srv.$set('_lastUsageTelemetryByKey', new Map());
  srv.$set('_embeddingTelemetrySnapshotCalls', 0);
  for (const key of Object.keys(_embedDisabledUntil)) delete _embedDisabledUntil[key];
  if (!opts.preserveBackoffKv) {
    for (const [model, config] of Object.entries(EMBEDDING_MODELS)) {
      _setKv(_embedBackoffKvKey({ name: model, ...config }), null);
    }
  }
}

function _clearEmbeddingRuntimeCaches() {
  if (_ollama.snapshot().ts || _lastUsageTelemetryByKey.size) {
    _embeddingRuntimeCacheMetrics.evictions += 1;
  }
  _ollama.reset();
  _lastUsageTelemetryByKey.clear();
}
// @a4-epilogue-begin
srv.$provide({
  get createEmbeddingTables() { return createEmbeddingTables; },
  get _commitEnsureEmbeddingSchema() { return _commitEnsureEmbeddingSchema; },
  get _commitEmbeddingUpsertBatch() { return _commitEmbeddingUpsertBatch; },
  get storeEmbedding() { return storeEmbedding; }, get storeEmbeddingsBatch() { return storeEmbeddingsBatch; },
  get hasEmbedding() { return hasEmbedding; }, get getEmbeddingStats() { return getEmbeddingStats; },
  get getAllEmbeddingStats() { return getAllEmbeddingStats; },
  get _commitDeleteEmbeddingsForModel() { return _commitDeleteEmbeddingsForModel; },
  get deleteEmbeddingsForModel() { return deleteEmbeddingsForModel; },
  get _commitDeleteEmbeddingsForEntity() { return _commitDeleteEmbeddingsForEntity; },
  get deleteEmbeddingsForEntity() { return deleteEmbeddingsForEntity; },
  get _commitPruneOrphanBatch() { return _commitPruneOrphanBatch; },
  get pruneOrphanEmbeddings() { return pruneOrphanEmbeddings; },
  get searchSimilarMemories() { return searchSimilarMemories; },
  get searchSimilarKnowledge() { return searchSimilarKnowledge; },
  get searchSimilarEntities() { return searchSimilarEntities; },
  get reciprocalRankFusion() { return reciprocalRankFusion; }, get switchProvider() { return switchProvider; },
  get init() { return init; }, get initReadOnly() { return initReadOnly; },
  get _setAdapterForTesting() { return _setAdapterForTesting; },
  get _resetForTesting() { return _resetForTesting; },
  get _clearEmbeddingRuntimeCaches() { return _clearEmbeddingRuntimeCaches; },
}, 'ffffffffffffffffffffffff');
}; // @a4-epilogue-end
