'use strict';

// Single shared query-embedding cache. Previously only
// lib/chat-read-operations.js cached the query embedding for
// search_memories; context-builder.js, mcp-server.js, and
// routing/workflow-matcher.js each recomputed on every call. This module
// extracts the original chat-read-operations.js implementation verbatim
// (same TTL, same size, same flag) so every query-time call site can share
// one cache and one set of semantics.

const QUERY_EMBED_CACHE_TTL_MS = 5 * 60 * 1000;
const QUERY_EMBED_CACHE_MAX_ENTRIES = 500;
const _queryEmbedCache = new Map();

function queryEmbedCacheEnabled() {
  return process.env.MEMDA_QUERY_EMBED_CACHE !== '0';
}

// The key carries the model, so a model switch can never serve a
// vector computed by the previous model for up to the TTL. A caller that passes no model keeps
// the old query-only key (tests and any model-agnostic caller).
//
// The name is resolved lazily, though (getEmbeddingModel() reads a kv/env preference, an
// embedding_map census, and in auto mode an async /api/tags probe of the host's Ollama), so a
// single process can look the same query up once before the name exists and once after — with
// the key changing in between, the second lookup misses what the first turn cached. Two rules
// remove that, and neither lets a model switch ride along:
//   - the entry is filed under the name the compute used, re-read after the compute when the
//     lookup still had none, so the entry lands under a name the next lookup can hit;
//   - an entry filed while this process had no name at all is served to the later named lookup
//     for the same query. Model selection is a synchronous kv/env/index read that every caller
//     sees at once, so a nameless entry can only hold this process's own vector — it is never
//     another model's — and binding it to the first name that arrives keeps it there.
function _cacheKey(query, modelName) {
  return modelName ? `${modelName}\u0000${query}` : query;
}

function _readEntry(key) {
  const entry = _queryEmbedCache.get(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    _queryEmbedCache.delete(key);
    return null;
  }
  // Touch for LRU recency.
  _queryEmbedCache.delete(key);
  _queryEmbedCache.set(key, entry);
  return entry;
}

function getCachedQueryEmbedding(query, modelName = null) {
  const entry = _readEntry(_cacheKey(query, modelName));
  if (entry) return entry.embedding;
  if (!modelName) return null;
  // The lookup knows a name the cached turn lacked: same process, same query. Serve it, and
  // re-key it onto the name so no other model can be handed this vector later.
  const warmupKey = _cacheKey(query, null);
  const warmup = _readEntry(warmupKey);
  if (!warmup || !warmup.unresolved) return null;
  _queryEmbedCache.delete(warmupKey);
  _queryEmbedCache.set(_cacheKey(query, modelName), warmup);
  return warmup.embedding;
}

function _setEntry(query, embedding, modelName, unresolved) {
  if (_queryEmbedCache.size >= QUERY_EMBED_CACHE_MAX_ENTRIES) {
    const oldestKey = _queryEmbedCache.keys().next().value;
    _queryEmbedCache.delete(oldestKey);
  }
  _queryEmbedCache.set(_cacheKey(query, modelName), {
    embedding,
    expires: Date.now() + QUERY_EMBED_CACHE_TTL_MS,
    unresolved: unresolved === true,
  });
}

function setCachedQueryEmbedding(query, embedding, modelName = null) {
  _setEntry(query, embedding, modelName, false);
}

// The model a query vector is cached under -- the embeddings module's active model, or null
// for a module (or test stub) that exposes none, which keeps the old query-only key.
function queryEmbedModel(embeddings) {
  return typeof embeddings?.getEmbeddingModel === 'function' ? embeddings.getEmbeddingModel() : null;
}

/**
 * Shared cache-aware embedding compute for query-time hotspots.
 * Cache hit -> return cached embedding immediately.
 * Cache miss -> call embeddings.computeEmbedding(query), optionally raced
 * against `timeoutMs`. On timeout, returns null and does NOT cache the
 * miss (a slow provider on this call shouldn't poison the next lookup).
 * Never throws — logs (best-effort) and returns null on error.
 *
 * @param {object} embeddings - the embeddings module (or a stub in tests)
 * @param {string} query
 * @param {{ timeoutMs?: number, label?: string }} [opts]
 */
async function cachedComputeEmbedding(embeddings, query, opts = {}) {
  const { timeoutMs, label } = opts;
  try {
    const cacheEnabled = queryEmbedCacheEnabled();
    const modelName = queryEmbedModel(embeddings);
    if (cacheEnabled) {
      const cached = getCachedQueryEmbedding(query, modelName);
      if (cached !== null) return cached;
    }

    const task = Promise.resolve().then(() => embeddings.computeEmbedding(query));
    task.catch(() => { /* expected: when the timeout below wins the race, `task` may reject later with nobody awaiting it — the rejection is already surfaced (or timed out) through the race result, so this .catch exists only to prevent an unhandledRejection on an already-accounted-for error */ });

    let embedding;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      const timedOut = Symbol('query_embed_timeout');
      let timer;
      try {
        const raced = await Promise.race([
          task,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(timedOut), timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (raced === timedOut) return null;
        embedding = raced;
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      embedding = await task;
    }

    if (embedding != null && cacheEnabled) {
      // File the vector under the name the compute used: embeddings.getModelConfig() reads this
      // same accessor, so a name that appeared while this call ran is the model that produced it
      // (and a name that was already known is left alone — a switch after that is caught by the
      // next lookup's key). No name at all means the entry is this process's warm-up vector.
      const storeModel = modelName ?? queryEmbedModel(embeddings);
      _setEntry(query, embedding, storeModel, storeModel == null);
    }
    return embedding ?? null;
  } catch (err) {
    try {
      // eslint-disable-next-line no-console
      console.error(`[${label || 'query-embed-cache'}] computeEmbedding failed: ${err?.message || err}`);
    } catch { /* expected: logging must never throw */ }
    return null;
  }
}

function _clearForTests() {
  _queryEmbedCache.clear();
}

module.exports = {
  queryEmbedCacheEnabled,
  getCachedQueryEmbedding,
  setCachedQueryEmbedding,
  cachedComputeEmbedding,
  queryEmbedModel,
  _clearForTests,
};
