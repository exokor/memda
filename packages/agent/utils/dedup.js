'use strict';

/**
 * Deduplication: finds semantically similar memories and archives shorter duplicates.
 * Uses embedding similarity when available, falls back to content overlap.
 */

let embeddings;
try { embeddings = require('../embeddings'); } catch { embeddings = null; }
let brain;

const { brainWrite } = require('../loops/brain-write');

const DEFAULT_EMBEDDING_BATCH_SIZE = 16;
// Groups per purge transaction (each group archives 1..n duplicates).
const PURGE_CHUNK = 50;
const DEFAULT_EMBEDDING_RUNTIME_MS = 60_000;

function _clampPositiveInt(value, fallback, min, max) {
  const n = Number(value);
  const parsed = Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
  return Math.max(min, Math.min(max, parsed));
}

function _dedupEmbeddingOptions(opts = {}) {
  return {
    batchSize: _clampPositiveInt(
      opts.embeddingBatchSize ?? opts.batchSize ?? process.env.MEMDA_DEDUP_EMBED_BATCH_SIZE,
      DEFAULT_EMBEDDING_BATCH_SIZE,
      1,
      64
    ),
    maxRuntimeMs: _clampPositiveInt(
      opts.maxEmbeddingRuntimeMs ?? opts.maxRuntimeMs ?? process.env.MEMDA_DEDUP_EMBED_MAX_MS,
      DEFAULT_EMBEDDING_RUNTIME_MS,
      1_000,
      10 * 60 * 1000
    ),
  };
}

async function _computeEmbeddingsInBatches(texts, opts = {}) {
  const embeddingApi = opts.embeddingsModule || embeddings;
  if (!embeddingApi || typeof embeddingApi.batchComputeEmbeddings !== 'function') {
    return { vectors: null, batches: 0, truncated: false, reason: 'embedding-unavailable' };
  }
  const { batchSize, maxRuntimeMs } = _dedupEmbeddingOptions(opts);
  const deadline = Date.now() + maxRuntimeMs;
  const vectors = [];
  let batches = 0;
  for (let i = 0; i < texts.length; i += batchSize) {
    if (Date.now() >= deadline) {
      return { vectors: null, batches, truncated: true, reason: 'embedding-budget-exhausted' };
    }
    const batch = texts.slice(i, i + batchSize);
    const batchVectors = await embeddingApi.batchComputeEmbeddings(batch);
    batches++;
    if (!Array.isArray(batchVectors) || batchVectors.length !== batch.length) {
      return { vectors: null, batches, truncated: false, reason: 'embedding-provider-failed' };
    }
    vectors.push(...batchVectors);
  }
  return { vectors, batches, truncated: false, reason: null };
}

function _findDuplicateGroups(memories, threshold, scorePair) {
  const groups = [];
  const processed = new Set();
  for (let i = 0; i < memories.length; i++) {
    if (processed.has(memories[i].id)) continue;
    const cluster = [];
    for (let j = i + 1; j < memories.length; j++) {
      if (processed.has(memories[j].id)) continue;
      const similarity = scorePair(i, j);
      if (similarity >= threshold) {
        cluster.push({ memory: memories[j], similarity });
        processed.add(memories[j].id);
      }
    }

    if (cluster.length > 0) {
      processed.add(memories[i].id);
      const all = [{ memory: memories[i], similarity: 1.0 }, ...cluster];
      all.sort((a, b) => (b.memory.content || '').length - (a.memory.content || '').length);
      const keeper = all[0].memory;
      const duplicates = all.slice(1).map(d => ({
        id: d.memory.id,
        similarity: d.similarity,
        length: (d.memory.content || '').length,
      }));
      groups.push({ keeper: { id: keeper.id, length: (keeper.content || '').length }, duplicates });
    }
  }
  return groups;
}

function _wordSets(memories) {
  return memories.map((memory) => new Set(
    String(memory.content || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
  ));
}

function _jaccardScore(wordSets, i, j) {
  const a = wordSets[i];
  const b = wordSets[j];
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const word of a) {
    if (b.has(word)) intersection++;
  }
  const union = new Set([...a, ...b]).size;
  return union > 0 ? intersection / union : 0;
}

function _brain() {
  if (!brain) brain = require('../brain');
  return brain;
}

/**
 * Find duplicate memory groups using embedding similarity.
 * @param {object} opts
 * @param {number} [opts.threshold=0.85] - Similarity threshold (0-1)
 * @param {string} [opts.source] - Filter by source
 * @param {string} [opts.domain] - Filter by domain
 * @param {boolean} [opts.dryRun=true] - If true, only report clusters without purging
 * @param {number} [opts.limit=1000] - Max memories to scan
 * @returns {object} { groups: Array<{ keeper, duplicates }>, stats }
 */
async function findDuplicates(opts = {}) {
  const { threshold = 0.85, source, domain, dryRun = true, limit = 1000 } = opts;
  const db = _brain().getDb();

  // Build query for candidate memories
  const conditions = ['archived_at IS NULL', 'content IS NOT NULL', "length(content) > 20"];
  const params = [];
  if (source) { conditions.push('source = ?'); params.push(source); }
  if (domain) { conditions.push('domain = ?'); params.push(domain); }
  params.push(limit);

  const memories = db.prepare(`
    SELECT id, content, source, source_id, timestamp, importance FROM memories
    WHERE ${conditions.join(' AND ')}
    ORDER BY timestamp DESC LIMIT ?
  `).all(...params);

  if (memories.length < 2) return { groups: [], stats: { scanned: memories.length, groups: 0, duplicates: 0 } };

  let groups = [];
  let method = 'jaccard';
  let embeddingBatches = 0;
  let embeddingTruncated = false;
  let embeddingFallbackReason = null;

  // Use embeddings for similarity if available
  if (embeddings && embeddings.isAvailable()) {
    const texts = memories.map(m => (m.content || '').slice(0, 512));
    const embeddingResult = await _computeEmbeddingsInBatches(texts, opts);
    embeddingBatches = embeddingResult.batches;
    embeddingTruncated = !!embeddingResult.truncated;
    embeddingFallbackReason = embeddingResult.reason;

    if (embeddingResult.vectors) {
      method = 'embedding';
      const vectors = embeddingResult.vectors;
      groups = _findDuplicateGroups(memories, threshold, (i, j) => {
        if (!vectors[i] || !vectors[j]) return 0;
        return cosineSimilarity(vectors[i], vectors[j]);
      });
    }
  }

  if (method !== 'embedding') {
    const sets = _wordSets(memories);
    groups = _findDuplicateGroups(memories, threshold, (i, j) => _jaccardScore(sets, i, j));
  }

  const totalDups = groups.reduce((sum, g) => sum + g.duplicates.length, 0);
  return {
    groups,
    stats: {
      scanned: memories.length,
      groups: groups.length,
      duplicates: totalDups,
      method,
      embeddingBatches,
      embeddingTruncated,
      embeddingFallbackReason,
      embeddingBatchSize: _dedupEmbeddingOptions(opts).batchSize,
    },
  };
}

/**
 * Purge duplicates by archiving shorter memories in each group.
 * @param {Array} groups - Groups from findDuplicates
 * @returns {object} { archived: number }
 */
// The archive UPDATE now runs as a custom write
// (loops/brain-custom-writes.js's dedupArchiveGroups) so it works whether this process
// holds the brain read-write directly or must route through the brain owner. One
// brainWrite call per PURGE_CHUNK groups — the per-chunk-commit shape
// (release the cross-process write lock between chunks on a multi-GB memories table)
// is preserved by calling brainWrite once per chunk, exactly like the local
// runChunkedWriteTransaction it replaces.
async function purgeDuplicates(groups) {
  const brain = _brain();
  const now = new Date().toISOString();
  const list = Array.isArray(groups) ? groups : [];
  let archived = 0;
  const allArchivedIds = [];
  for (let start = 0; start < list.length; start += PURGE_CHUNK) {
    const chunk = list.slice(start, start + PURGE_CHUNK);
    const result = await brainWrite('dedupArchiveGroups', { groups: chunk, now });
    archived += result.archived || 0;
    if (Array.isArray(result.archivedIds)) allArchivedIds.push(...result.archivedIds);
  }
  if (typeof brain.mirrorMemoryToShadow === 'function') {
    for (const id of allArchivedIds) brain.mirrorMemoryToShadow(id);
  }

  return { archived };
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

module.exports = {
  findDuplicates,
  purgeDuplicates,
  cosineSimilarity,
  _internals: {
    computeEmbeddingsInBatches: _computeEmbeddingsInBatches,
    dedupEmbeddingOptions: _dedupEmbeddingOptions,
    findDuplicateGroups: _findDuplicateGroups,
  },
};
