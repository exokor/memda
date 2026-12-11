'use strict';

// The
// dark-ship READ SWITCH. This module writes nothing to the content-addressed store and changes no
// read behaviour; it installs the one hop the cutover flips. `searchSimilarMemories` and
// `searchSimilarKnowledge` (embeddings.js) are exported wrapped by this file, and each
// wrapper answers with the CAS variant ONLY when this box has turned the flag on for the
// model it is currently embedding with:
//
//     kv  embeddings:cas:reads:<modelKey>  ===  '1'
//
// Flag ON  → content-addressed KNN (vector-store.js), one row per entity, keyed by
//            (model_key, sha256 of the NFC input).
// Flag OFF (the shipping state) → the legacy embedding_map/embedding_vec_* path, byte for
//            byte, including its empty-result behaviour when no model is configured.
//
// WHY THE DEPS ARE INJECTED and not required here: this module is loaded from
// embeddings.js, so a `require('../embeddings')` back-edge — even a lazy one inside a
// function — closes the embeddings ↔ read-dispatch SCC that
// tests/dependency-scc-contract.test.js and lint/dependency-baseline.json
// (`cycles: 0`) both forbid (see the longer note at embeddings.js:54-63 for the same
// constraint hit). `require('./readiness')` is barred for the identical reason:
// readiness.js requires ../embeddings. So embeddings.js hands its own seams down through
// install(): the active model config, the kv reader, the db handle and its per-handle
// sqlite-vec loader — the exact four things vector-store needs.

const vectorStore = require('./vector-store');
const casCutover = require('./cas-cutover');
const { modelKeyFor } = require('./embedding-input');

const FLAG_PREFIX = 'embeddings:cas:reads:';
// After the flip the two replicated entity types answer from the store; a
// prompt/session_analysis row is CTM-local data and keeps answering from the legacy table.
const REPLICATED_TYPES = vectorStore.REF_ENTITY_TYPES;

// Installed once, by embeddings.js at module load (see install below).
let _deps = null;

/**
 * Wire this process's embeddings.js seams into the read dispatch, into vector-store AND into
 * cas-cutover. Returns the wrapped search/count functions, so embeddings.js's
 * `module.exports` can spread them in place of the raw ones (moves hasEmbedding /
 * getEmbeddingStats / getAllEmbeddingStats into this same list — the names leave the plain
 * export list, so embeddings.js's line count is unchanged).
 *
 * @param {{ getModelConfig: Function, getKv: Function, getDb: Function, ensureVecLoaded: Function }} deps
 * @param {{ searchSimilarMemories: Function, searchSimilarKnowledge: Function, hasEmbedding: Function,
 *   getEmbeddingStats: Function, getAllEmbeddingStats: Function }} legacy
 */
function install(deps, legacy = {}) {
  _deps = deps || null;
  vectorStore._setRuntime(() => _deps || {});
  casCutover._setRuntime(() => _deps || {});
  return {
    searchSimilarMemories: wrapMemoriesSearch(legacy.searchSimilarMemories),
    searchSimilarKnowledge: wrapKnowledgeSearch(legacy.searchSimilarKnowledge),
    hasEmbedding: wrapHasEmbedding(legacy.hasEmbedding),
    getEmbeddingStats: wrapEmbeddingStats(legacy.getEmbeddingStats),
    getAllEmbeddingStats: wrapAllEmbeddingStats(legacy.getAllEmbeddingStats),
  };
}

/** The kv flag for one model key. Reads through embeddings.js's own kv reader (never throws). */
function casReadsActive(modelKey) {
  if (!modelKey) return false;
  const getKv = _deps && _deps.getKv;
  if (typeof getKv !== 'function') return false;
  try {
    return String(getKv(`${FLAG_PREFIX}${modelKey}`)) === '1';
  } catch (err) {
    // HANDLE: an unreadable kv store means "the flag is not on" — a read path must never
    // fail because a switch could not be consulted.
    console.error(`[read-dispatch] could not read ${FLAG_PREFIX}${modelKey}: ${err && err.message}`);
    return false;
  }
}

/** The model key this process is currently embedding with, or null when none is configured. */
function activeModelKey() {
  const getModelConfig = _deps && _deps.getModelConfig;
  if (typeof getModelConfig !== 'function') return null;
  try {
    const config = getModelConfig();
    return config ? modelKeyFor(config) : null;
  } catch (err) {
    // HANDLE: same reasoning as casReadsActive — resolve the legacy path, do not throw.
    console.error(`[read-dispatch] could not resolve active model config: ${err && err.message}`);
    return null;
  }
}

function _casSelected() {
  return casReadsActive(activeModelKey());
}

/** Wrap the legacy memory search: identical signature and return shape, CAS when flagged on. */
function wrapMemoriesSearch(legacyFn) {
  if (typeof legacyFn !== 'function') return legacyFn;
  return function searchSimilarMemories(queryEmbedding, limit = 10, filters = {}) {
    if (_casSelected()) return vectorStore.searchSimilarMemoriesCas(queryEmbedding, limit, filters);
    return legacyFn.apply(this, arguments);
  };
}

/** Wrap the legacy knowledge search: identical signature and return shape, CAS when flagged on. */
function wrapKnowledgeSearch(legacyFn) {
  if (typeof legacyFn !== 'function') return legacyFn;
  return function searchSimilarKnowledge(queryEmbedding, limit = 10) {
    if (_casSelected()) return vectorStore.searchSimilarKnowledgeCas(queryEmbedding, limit);
    return legacyFn.apply(this, arguments);
  };
}

// --- the store-backed count reads -------------------------------------------

/** This process's db handle, or null when it has none open yet. */
function _db() {
  const getDb = _deps && _deps.getDb;
  if (typeof getDb !== 'function') return null;
  try { return getDb(); } catch { return null; /* expected: no live brain handle in this process yet — the caller falls back to the legacy answer */ }
}

/** The active model's config (name + registry key), or null. */
function _modelConfig() {
  const getModelConfig = _deps && _deps.getModelConfig;
  if (typeof getModelConfig !== 'function') return null;
  try { return getModelConfig() || null; } catch { return null; /* expected: model config unresolvable before init — the legacy answer is correct */ }
}

/**
 * Legacy embedding_map row counts for the active model, split into "the store's types"
 * (memory/knowledge, which the store supersedes) and everything else (prompt/session_analysis,
 * which stay legacy whatever the flag says). Null when the legacy table does not exist.
 */
function _legacyOtherCount(db, modelName) {
  const byType = vectorStore.legacyCountsByType(db, modelName);
  let other = 0;
  for (const [entityType, c] of byType) if (!REPLICATED_TYPES.includes(entityType)) other += c;
  return other;
}

/** `{ total, memories, knowledge, model }` answered from the store for the replicated types. */
function _storeStats(db, config) {
  const modelKey = activeModelKey();
  const memories = vectorStore.countRefs(db, modelKey, 'memory');
  const knowledge = vectorStore.countRefs(db, modelKey, 'knowledge');
  return {
    total: memories + knowledge + _legacyOtherCount(db, config.name),
    memories,
    knowledge,
    model: config.name,
  };
}

function wrapHasEmbedding(legacyFn) {
  if (typeof legacyFn !== 'function') return legacyFn;
  return function hasEmbedding(entityId, entityType) {
    const db = _db();
    const config = _modelConfig();
    if (config && db && _casSelected() && (entityType == null || REPLICATED_TYPES.includes(entityType))) {
      try { return vectorStore.hasRef(db, entityType, entityId, activeModelKey()); }
      catch (err) {
        // HANDLE: a store read that fails must not turn into a wrong `false` — resolve the
        // legacy answer instead, exactly as the flag-off path would.
        console.error(`[read-dispatch] store hasEmbedding failed: ${err && err.message}`);
      }
    }
    return legacyFn.apply(this, arguments);
  };
}

function wrapEmbeddingStats(legacyFn) {
  if (typeof legacyFn !== 'function') return legacyFn;
  return function getEmbeddingStats() {
    const db = _db();
    const config = _modelConfig();
    if (config && db && _casSelected()) {
      try { return _storeStats(db, config); }
      catch (err) {
        // HANDLE: report the failure and answer from the legacy table rather than throw into
        // the setup page / telemetry snapshot.
        console.error(`[read-dispatch] store getEmbeddingStats failed: ${err && err.message}`);
      }
    }
    return legacyFn.apply(this, arguments);
  };
}

function wrapAllEmbeddingStats(legacyFn) {
  if (typeof legacyFn !== 'function') return legacyFn;
  return function getAllEmbeddingStats() {
    const db = _db();
    const config = _modelConfig();
    if (config && db && _casSelected()) {
      try {
        const stats = {};
        for (const [model, c] of vectorStore.legacyCountsAllModels(db)) stats[model] = c;
        // Replace the active model's replicated-type rows with the store's numbers; its
        // prompt/session_analysis rows stay counted through the legacy group-by above.
        let legacyReplicated = 0;
        for (const [entityType, c] of vectorStore.legacyCountsByType(db, config.name)) {
          if (REPLICATED_TYPES.includes(entityType)) legacyReplicated += c;
        }
        const modelKey = activeModelKey();
        stats[config.name] = Math.max(0, (stats[config.name] || 0) - legacyReplicated
          + vectorStore.countRefs(db, modelKey, 'memory') + vectorStore.countRefs(db, modelKey, 'knowledge'));
        return stats;
      } catch (err) {
        // HANDLE: same as getEmbeddingStats — the legacy answer is always safe here.
        console.error(`[read-dispatch] store getAllEmbeddingStats failed: ${err && err.message}`);
      }
    }
    return legacyFn.apply(this, arguments);
  };
}

module.exports = {
  install,
  casReadsActive,
  activeModelKey,
  wrapMemoriesSearch,
  wrapKnowledgeSearch,
  wrapHasEmbedding,
  wrapEmbeddingStats,
  wrapAllEmbeddingStats,
  FLAG_PREFIX,
};
