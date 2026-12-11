'use strict';

// The kNN
// primitive the router and its replay calibration both call.
//
// It is "k-nearest-neighbour voting over the owner's own labelled turns (k = 15, cosine, last 120
// days), weighted by similarity". This module owns exactly three things and no policy:
//
//   nearestRouteExamples  the neighbours of one query vector
//   voteLabels            the similarity-weighted vote over those neighbours
//   similarity            the score convention (below)
//
// No regex touches a prompt: an example's label was decided from what HAPPENED in the turn
// (and stored in the row's metadata). Nothing here is per-user, per-name or per-language.
//
// --- the score convention (read before changing `similarity`) --------------------------------
//
// `embeddings.searchSimilarMemories(query, limit, { source })` returns raw `memories` rows joined
// with `v.distance` (packages/agent/embeddings.js:1751-1771), and that column is the **L2 distance** of the
// vec0 KNN: the tables are created with no `distance_metric=` (packages/agent/embeddings.js:1275,
// packages/agent/embeddings/vector-store.js:207), so sqlite-vec's default metric applies. It is a distance
// (0 = identical), never a similarity, and the callers today only use it as a sort key
// (embeddings.js:1889-1893).
//
// The stored vectors are L2-normalised before they are written, so for the float32 tables the
// conversion is exactly `cos = 1 - d²/2` (Pythagoras: ||a-b||² = 2 - 2·cos for unit vectors). The
// shipping local model (nomic-embed-text) is stored QUANTISED — `_vecColType` declares `int8[N]`
// (embeddings.js:1211-1213) and every bind goes through `vec_quantize_int8(vec_f32(?),'unit')`
// (embeddings.js:1229-1233) — so on the live boxes `distance` is an L2 distance in the store's own
// int8 domain, whose per-vector scale is not recoverable from the number alone (measured on
// sqlite-vec 0.1.9: two unit vectors at cosine 0.6 report 113.1, at cosine 0 report 178.2).
//
// A conversion that needs the scale would be wrong on exactly the boxes that matter, so similarity
// is taken from the VECTORS: each neighbour's stored vector is read back through the existing
// per-entity read (brain/embedding-candidates.js `readLegacyVector`, the read the embeddings
// backfill's adoption path already uses — backfill-embed-v2.js:340) and the cosine is computed
// directly. Quantisation preserves direction (measured: the decoded bytes normalise back to the
// original unit vector to <0.01), so this is exact in both domains. `similarityFromDistance` stays
// exported as the documented fallback for a neighbour whose vector cannot be read.

const candidates = require('../brain/embedding-candidates');

const ROUTE_SOURCE = 'memda-router';
const ROUTE_EXAMPLE_TYPE = 'route_example';

// The declared constants: k = 15 neighbours, a 120-day window, and the smallest example count at
// which a label may be routed at all.
const K = 15;
const WINDOW_DAYS = 120;
const MIN_EXAMPLES_PER_LABEL = 30;

// One search over-fetches, because rows outside the window or written by the excluded session are
// dropped after the kNN (the KNN index itself carries neither filter).
const K_FETCH_FACTOR = 4;

// The in-set path reads and scores EVERY route example in the window — a few hundred rows — so above
// this bound the pass would itself become the expensive thing. `nearestRouteExamples` then falls back
// to the indexed whole-table KNN (`nearestViaSearch`, unchanged); the live corpus has never come
// close, but the fallback keeps the worst case bounded.
const IN_SET_MAX_EXAMPLES = 5000;

// The live router calls `nearestRouteExamples` once per turn, and each call reads every in-window
// example's stored vector. A row's vector never changes, so a bounded per-brain memo removes the
// repeat reads. It is keyed by the brain HANDLE (a WeakMap, so a fresh temp brain in a test starts
// empty and a closed handle is collectable) — never by memory id alone, which would leak one test's
// vectors into another that reuses the id. Only the DEFAULT reader is memoised; an injected
// `readVector` (the test seam, a replay's own memoised reader) is called straight through.
const VECTOR_CACHE_MAX = 4096;
// A row's vector changes only when the active embedding model changes (a same-dimension switch would
// otherwise keep scoring against the old model's vectors until restart), so entries expire.
const VECTOR_CACHE_TTL_MS = 10 * 60 * 1000;
const storedVectorCache = new WeakMap(); // brainDb -> Map(memoryId -> { vector: number[], at: ms })

const DAY_MS = 24 * 60 * 60 * 1000;

// One bounded line per reason, per PROCESS (the turn-route-ledger.js:103-107 pattern), so a
// wrong-path/wrong-arg bug in a silent `catch` (an example SELECT, a vector read) leaves a trace
// instead of reading as "no neighbours" forever. Only the error CLASS rides it, never the message (a
// message can carry a path). An empty store is an absence, not a throw, and stays quiet.
const _loggedReasons = new Set();
function logCatchOnce(reason, error) {
  if (_loggedReasons.has(reason)) return;
  _loggedReasons.add(reason);
  const cls = error && (error.code || error.name) ? String(error.code || error.name).slice(0, 40) : 'Error';
  console.error(`[route-knn] catch (reason=${reason} class=${cls})`);
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function norm(vector) {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

/**
 * Cosine similarity of two vectors, clamped into the [0,1] the vote share is defined on.
 * The clamp is the contract, not a correction: a negative cosine is "this neighbour argues
 * against the label", which carries no share.
 */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  for (let index = 0; index < a.length; index += 1) dot += a[index] * b[index];
  const denom = norm(a) * norm(b);
  if (!(denom > 0)) return 0;
  return clamp01(dot / denom);
}

/**
 * The unit-normalised L2 → cosine relation: `cos = 1 - d²/2`.
 *
 * Correct for the float32 vector tables, whose rows are L2-normalised (see the header note). The
 * int8 tables used by the shipping local model report a distance in the store's own int8 domain,
 * which this formula cannot rescale — that is why `nearestRouteExamples` prefers the neighbours'
 * own vectors and only falls back here.
 */
function similarityFromDistance(distance) {
  const d = Number(distance);
  if (!Number.isFinite(d) || d < 0) return 0;
  return clamp01(1 - (d * d) / 2);
}

/**
 * One stored vec0 row's bytes as a plain number array. sqlite-vec serialises an `int8[N]` column as
 * N signed bytes and a `float[N]` column as N little-endian float32s, so the declared width decides
 * the decode — `dimensions` is the model's own width (embeddings.js EMBEDDING_MODELS).
 *
 * Direction is what a cosine needs, and quantisation preserves direction, so a decoded int8 vector
 * is used as-is: normalising it inside `cosineSimilarity` removes the quantiser's scale.
 */
function decodeVector(bytes, dimensions) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const width = Number(dimensions);
  if (!buf.length || !Number.isFinite(width) || width <= 0) return null;
  if (buf.length === width) return Array.from(new Int8Array(buf.buffer, buf.byteOffset, width));
  if (buf.length === width * 4) {
    const floats = new Float32Array(buf.buffer, buf.byteOffset, width);
    return Array.from(floats);
  }
  return null;
}

/**
 * The existing per-entity vector read, as a `(memoryId) => number[] | null` function.
 *
 * Reuses `brain/embedding-candidates.js`'s `readLegacyVector` — the read the embeddings backfill's
 * adoption path performs (backfill-embed-v2.js:340) — so this module never re-embeds and never
 * writes. Returns null when this box has no model configured or the row has no stored vector; the
 * caller then falls back to the search's own distance.
 */
function makeStoredVectorReader({ brainDb, embeddings } = {}) {
  const config = embeddings && typeof embeddings.getModelConfig === 'function' ? embeddings.getModelConfig() : null;
  if (!brainDb || !config || !config.name || !config.key) return null;
  const vecTable = `embedding_vec_${config.key}`;
  return function readStoredVector(memoryId) {
    const row = candidates.readLegacyVector(brainDb, {
      entityId: memoryId, entityType: 'memory', model: config.name, vecTable,
    });
    if (!row || !row.bytes) return null;
    return decodeVector(row.bytes, config.dimensions);
  };
}

function parseMetadata(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a metadata blob that is not JSON carries no label — the row is not an example
  }
}

/** The window bottom as an ISO string, so it can be compared against `memories.timestamp` in SQL. */
function windowStartIso(nowMs, windowDays) {
  const days = Number.isFinite(Number(windowDays)) ? Number(windowDays) : WINDOW_DAYS;
  return new Date(Number(nowMs) - days * DAY_MS).toISOString();
}

/**
 * The `memories` rows behind a set of candidate ids, kept only when they ARE route examples: the
 * right source and memory_type, not archived, inside the window, and carrying a label.
 *
 * Deliberately NOT "every route example": the router calls this on every turn, and the whole
 * 120-day corpus is not the answer to "what are my 60 kNN candidates".
 */
function loadExamplesByIds(brainDb, ids, { nowMs = Date.now(), windowDays = WINDOW_DAYS } = {}) {
  const list = [...new Set((ids || []).map((id) => String(id)).filter(Boolean))];
  if (!brainDb || !list.length) return [];
  const since = windowStartIso(nowMs, windowDays);
  const placeholders = list.map(() => '?').join(',');
  let rows = [];
  try {
    rows = brainDb.prepare(`
      SELECT id, timestamp, metadata
        FROM memories
       WHERE id IN (${placeholders})
         AND source = ? AND memory_type = ? AND archived_at IS NULL AND timestamp >= ?
    `).all(...list, ROUTE_SOURCE, ROUTE_EXAMPLE_TYPE, since);
  } catch (error) {
    // REPORT: a SELECT that throws is a broken query/schema, not an empty corpus — say so once.
    logCatchOnce('examples_by_ids_failed', error);
    return [];
  }
  return rows.map(exampleFromRow).filter(Boolean);
}

/**
 * Every route example inside the window, newest first: `{ id, label, session_ref, lang, v1, timestamp }`.
 * This is the calibration's enumeration (the replay walks the corpus); the router uses
 * `loadExamplesByIds` over its own kNN candidates instead.
 */
function loadRouteExamples(brainDb, { nowMs = Date.now(), windowDays = WINDOW_DAYS } = {}) {
  if (!brainDb) return [];
  const since = windowStartIso(nowMs, windowDays);
  let rows = [];
  try {
    rows = brainDb.prepare(`
      SELECT id, timestamp, metadata
        FROM memories
       WHERE source = ? AND memory_type = ? AND archived_at IS NULL AND timestamp >= ?
       ORDER BY timestamp DESC
    `).all(ROUTE_SOURCE, ROUTE_EXAMPLE_TYPE, since);
  } catch (error) {
    // REPORT: as above — a throwing enumeration is a defect, and the calibration must not read it
    // as "the corpus is empty".
    logCatchOnce('route_examples_select_failed', error);
    return [];
  }
  return rows.map(exampleFromRow).filter(Boolean);
}

/** One `memories` row as an example, or null when it carries no label (it is not an example). */
function exampleFromRow(row) {
  const meta = parseMetadata(row.metadata);
  if (!meta.label) return null;
  return {
    id: String(row.id),
    timestamp: String(row.timestamp || ''),
    label: String(meta.label),
    session_ref: meta.session_ref == null ? null : String(meta.session_ref),
    lang: meta.lang === 'cjk' ? 'cjk' : 'other',
    v1: meta.v1 && typeof meta.v1 === 'object' ? meta.v1 : null,
  };
}

/**
 * One stored-vector read, caught: `{ stored, threw }`. `stored` is the reader's value (a number
 * array, or null/undefined when the row has no vector); `threw` records that the reader itself
 * failed — a defect (a broken handle/config), not an absent vector, logged once per process per
 * reason, class only.
 */
function readStoredVector(readVector, memoryId) {
  if (typeof readVector !== 'function') return { stored: null, threw: false };
  try {
    return { stored: readVector(String(memoryId)), threw: false };
  } catch (error) {
    logCatchOnce('stored_vector_read_failed', error);
    return { stored: null, threw: true };
  }
}

function similarityForHit(hit, queryVector, readVector) {
  const { stored } = readStoredVector(readVector, hit && hit.id);
  if (Array.isArray(stored) && stored.length) return cosineSimilarity(queryVector, stored);
  return similarityFromDistance(hit.distance);
}

/**
 * The live path's `(memoryId) => number[] | null` reader: the default per-entity read
 * (`makeStoredVectorReader`) wrapped in the bounded per-brain vector memo. An injected `readVector`
 * is returned verbatim, so a caller that supplies its own read never sees a cached value.
 */
function resolveStoredVectorReader({ brainDb, embeddings, readVector }) {
  if (typeof readVector === 'function') return readVector;
  const base = makeStoredVectorReader({ brainDb, embeddings });
  if (typeof base !== 'function' || !brainDb || typeof brainDb !== 'object') return base;
  let perBrain = storedVectorCache.get(brainDb);
  if (!perBrain) {
    perBrain = new Map();
    storedVectorCache.set(brainDb, perBrain);
  }
  return function readCachedStoredVector(memoryId) {
    const key = String(memoryId);
    const now = Date.now();
    const hit = perBrain.get(key);
    if (hit && now - hit.at < VECTOR_CACHE_TTL_MS) return hit.vector;
    const vector = base(key);
    if (Array.isArray(vector) && vector.length) {
      if (perBrain.size >= VECTOR_CACHE_MAX) perBrain.clear(); // simple bound: drop and refill
      perBrain.set(key, { vector, at: now });
    } else if (hit) {
      perBrain.delete(key);
    }
    return vector;
  };
}

/**
 * The neighbours of `vector` scored EXACTLY over the in-window route-example set, by reading each
 * example's stored vector and taking the cosine — no vector search. Returns
 * `{ neighbours, readable, threw }`: `readable` is how many examples yielded a vector at all, and
 * `threw` records that the reader itself failed. The caller falls back to the indexed search when the
 * corpus has NO readable vector (an absent vector table, an empty or broken read — the search is then
 * the only source of similarity) or when a read threw.
 */
function scoreWithinExamples({ examples, vector, k, excludeSessionRef, readVector }) {
  const neighbours = [];
  let readable = 0;
  let threw = false;
  for (const example of examples) {
    if (!example) continue;
    const read = readStoredVector(readVector, example.id);
    if (read.threw) { threw = true; break; }
    // An example with no readable stored vector is not in the vector table either, so the live search
    // could never return it as a neighbour; it must not take a k slot here.
    if (!Array.isArray(read.stored) || !read.stored.length) continue;
    readable += 1;
    if (excludeSessionRef && example.session_ref === excludeSessionRef) continue; // leave-one-session-out
    neighbours.push({
      memory_id: example.id,
      label: example.label,
      similarity: cosineSimilarity(vector, read.stored),
      session_ref: example.session_ref,
      lang: example.lang,
    });
  }
  neighbours.sort(compareNeighbours);
  return { neighbours: neighbours.slice(0, Math.max(1, Math.floor(k))), readable, threw };
}

/**
 * The whole-table KNN, unchanged: one `searchSimilarMemories` over the vector table, filtered to the
 * route examples it returns. This is the bounded fallback (a corpus above `IN_SET_MAX_EXAMPLES`) and
 * the read-failure fallback; it is never the small-corpus path.
 */
function nearestViaSearch({
  embeddings, brainDb, vector, k = K, windowDays = WINDOW_DAYS, nowMs = Date.now(),
  excludeSessionRef = null, readVector = null,
} = {}) {
  if (!brainDb || !embeddings || typeof embeddings.searchSimilarMemories !== 'function') return [];
  if (!Array.isArray(vector) || !vector.length) return [];
  const limit = Math.max(1, Math.floor(k)) * K_FETCH_FACTOR;

  let hits = [];
  try {
    hits = embeddings.searchSimilarMemories(vector, limit, { source: ROUTE_SOURCE }) || [];
  } catch (err) {
    // REPORT: a failed vector search is "no neighbours" for this query — the caller abstains
    // (Rather than routing on a partial answer.
    console.error(`[route-knn] vector search failed: ${err && err.message}`);
    return [];
  }
  if (!hits.length) return [];

  const examples = new Map(loadExamplesByIds(brainDb, hits.map((hit) => hit && hit.id), { nowMs, windowDays }).map((row) => [row.id, row]));
  const neighbours = [];
  for (const hit of hits) {
    if (!hit || hit.id == null) continue;
    const example = examples.get(String(hit.id));
    if (!example) continue; // not a route example, archived, or outside the window
    if (excludeSessionRef && example.session_ref === excludeSessionRef) continue; // leave-one-session-out
    neighbours.push({
      memory_id: example.id,
      label: example.label,
      similarity: similarityForHit(hit, vector, readVector),
      session_ref: example.session_ref,
      lang: example.lang,
    });
  }
  neighbours.sort(compareNeighbours);
  return neighbours.slice(0, Math.max(1, Math.floor(k)));
}

/**
 * The k nearest LABELLED examples to `vector`, excluding the querying session itself.
 *
 * The neighbour set is, by definition, only route examples (source `memda-router`, memory_type
 * `route_example`, inside the window, not archived, minus the querying session) — a few hundred rows.
 * So this scores them EXACTLY over their stored vectors instead of scanning the whole vector table:
 * a sqlite-vec whole-table KNN per call (sqlite-vec 0.1.9 has no ANN index) is far too costly to pay
 * on every routing decision.
 *
 * The indexed search (`nearestViaSearch`, unchanged) is the fallback, in three cases only: a corpus
 * above `IN_SET_MAX_EXAMPLES`; no stored-vector read available (an absent vector table, a reader that
 * yields nothing — the search is then the only source of similarity); or a stored-vector read that
 * throws.
 *
 * @param {{ embeddings: object, brainDb: object, vector: number[], k?: number, windowDays?: number,
 *   nowMs?: number, excludeSessionRef?: string|null, readVector?: Function|null }} args
 *   `embeddings` is the embeddings module (or a test double) exposing `searchSimilarMemories`.
 *   `readVector` is the per-neighbour stored-vector read; it defaults to the real per-entity read
 *   (`makeStoredVectorReader`, memoised per brain) and a test double may inject its own.
 * @returns {Array<{ memory_id: string, label: string, similarity: number, session_ref: string|null,
 *   lang: 'cjk'|'other' }>} at most `k` neighbours, most similar first.
 */
function nearestRouteExamples({
  embeddings, brainDb, vector, k = K, windowDays = WINDOW_DAYS, nowMs = Date.now(),
  excludeSessionRef = null, readVector = null,
} = {}) {
  if (!brainDb || !embeddings || typeof embeddings.searchSimilarMemories !== 'function') return [];
  if (!Array.isArray(vector) || !vector.length) return [];

  const reader = resolveStoredVectorReader({ brainDb, embeddings, readVector });
  const examples = loadRouteExamples(brainDb, { nowMs, windowDays });
  if (!examples.length) return []; // no route examples in the window: nothing to score, nothing to search
  if (typeof reader !== 'function' || examples.length > IN_SET_MAX_EXAMPLES) {
    return nearestViaSearch({ embeddings, brainDb, vector, k, windowDays, nowMs, excludeSessionRef, readVector: reader });
  }
  const scored = scoreWithinExamples({ examples, vector, k, excludeSessionRef, readVector: reader });
  // No readable stored vector anywhere, or a read threw: fall back to the indexed search (unchanged).
  if (scored.threw || scored.readable === 0) {
    return nearestViaSearch({ embeddings, brainDb, vector, k, windowDays, nowMs, excludeSessionRef, readVector: reader });
  }
  return scored.neighbours;
}

// --- the in-memory scoring path -----------------------------------------------------------------
//
// Both callers score route examples by cosine in JS, never a whole-table KNN on the daemon's main
// thread. `nearestRouteExamples` above loads the in-window corpus
// and reads each example's stored vector; `nearestAmongExamples` below does the same over a set that
// already carries its vectors (the calibration replay's pool, read once per pass), and its two yield
// gates keep one big example set from holding the thread.

/** The sort/tie-break, shared by both neighbour builders: similarity desc, then memory_id asc. */
function compareNeighbours(a, b) {
  return (b.similarity - a.similarity) || (a.memory_id < b.memory_id ? -1 : 1);
}

// How long the replay may hold the main thread before it must yield, and how many comparisons pass
// between two clock reads inside one example's O(n) scan (a single huge example set must not block).
const YIELD_BUDGET_MS = 25;
const YIELD_CHECK_EVERY = 256;

/** The default yield: an immediate macrotask boundary, so pending I/O and the heartbeat run. */
function defaultYieldControl() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * The replay's shared "have I held the thread too long?" gate. `now` and the yield primitive are
 * injectable so a test can drive the budget deterministically without a real 25 ms wait; one gate is
 * shared across every example of a replay, so the budget is cumulative, not per-example.
 */
function makeYielder({ now = Date.now, budgetMs = YIELD_BUDGET_MS, yieldControl = defaultYieldControl } = {}) {
  let lastYieldMs = now();
  return {
    async maybeYield() {
      if (now() - lastYieldMs < budgetMs) return;
      await yieldControl();
      lastYieldMs = now();
    },
  };
}

/**
 * The k nearest LABELLED examples to `vector`, scored over an IN-MEMORY example set that already
 * carries each example's own vector. Pure (no brain, no vector store, no I/O) apart from the
 * optional yield gate — the SAME neighbour shape, sort and tie-break as `nearestRouteExamples`:
 * cosine via `cosineSimilarity`, leave-one-session-out, similarity desc then memory_id asc, capped
 * to `k`.
 *
 * The querying example is always excluded: by session when it has one (leave-one-session-out already
 * removes its whole session), and additionally by id, so an example whose `session_ref` is null never
 * votes for itself.
 *
 * @param {{ vector: number[], examples: Array<{ id: string, label: string, session_ref: string|null,
 *   lang: 'cjk'|'other', vector: number[] }>, k?: number, excludeSessionRef?: string|null,
 *   excludeMemoryId?: string|number|null, yielder?: { maybeYield: Function }|null }} args
 * @returns {Promise<Array<{ memory_id: string, label: string, similarity: number,
 *   session_ref: string|null, lang: 'cjk'|'other' }>>} at most `k` neighbours, most similar first.
 */
async function nearestAmongExamples({
  vector, examples, k = K, excludeSessionRef = null, excludeMemoryId = null, yielder = null,
} = {}) {
  if (!Array.isArray(vector) || !vector.length) return [];
  const list = Array.isArray(examples) ? examples : [];
  const excludedId = excludeMemoryId == null ? null : String(excludeMemoryId);
  const neighbours = [];
  let sinceCheck = 0;
  for (const example of list) {
    if (yielder) {
      sinceCheck += 1;
      if (sinceCheck >= YIELD_CHECK_EVERY) {
        sinceCheck = 0;
        await yielder.maybeYield();
      }
    }
    if (!example || example.id == null) continue;
    // An example with no readable stored vector is not in the vector table either, so the live
    // search could never return it as a neighbour; it must not take a k slot at similarity 0 here.
    if (!Array.isArray(example.vector) || !example.vector.length) continue;
    const id = String(example.id);
    if (excludedId != null && id === excludedId) continue; // an example never votes for itself
    if (excludeSessionRef && example.session_ref === excludeSessionRef) continue; // leave-one-session-out
    neighbours.push({
      memory_id: id,
      label: example.label,
      similarity: cosineSimilarity(vector, example.vector),
      session_ref: example.session_ref == null ? null : String(example.session_ref),
      lang: example.lang,
    });
  }
  neighbours.sort(compareNeighbours);
  return neighbours.slice(0, Math.max(1, Math.floor(k)));
}

/**
 * The similarity-weighted vote. `shares` sums to 1 (exactly, up to floating point) whenever any
 * neighbour carried a positive similarity; `top` is the winner, or null when nothing voted.
 *
 * A neighbour with a non-positive similarity contributes no weight — clamping it to 0 is the same
 * statement as the [0,1] similarity contract, not a special case.
 *
 * @returns {{ shares: Record<string, number>, top: { label: string, share: number }|null, n: number }}
 *   `n` counts the neighbours that carried a label and a positive similarity.
 */
function voteLabels(neighbours) {
  const list = Array.isArray(neighbours) ? neighbours : [];
  const weights = new Map();
  let total = 0;
  let counted = 0;
  for (const neighbour of list) {
    const label = neighbour && neighbour.label;
    const similarity = Number(neighbour && neighbour.similarity);
    if (!label || !Number.isFinite(similarity) || similarity <= 0) continue;
    weights.set(label, (weights.get(label) || 0) + similarity);
    total += similarity;
    counted += 1;
  }
  if (!(total > 0)) return { shares: {}, top: null, n: 0 };
  const shares = {};
  let top = null;
  for (const [label, weight] of weights) {
    shares[label] = weight / total;
    if (!top || shares[label] > top.share) top = { label, share: shares[label] };
  }
  return { shares, top, n: counted };
}

module.exports = {
  ROUTE_SOURCE,
  ROUTE_EXAMPLE_TYPE,
  K,
  WINDOW_DAYS,
  MIN_EXAMPLES_PER_LABEL,
  K_FETCH_FACTOR,
  IN_SET_MAX_EXAMPLES,
  DAY_MS,
  clamp01,
  cosineSimilarity,
  similarityFromDistance,
  decodeVector,
  makeStoredVectorReader,
  parseMetadata,
  windowStartIso,
  exampleFromRow,
  loadExamplesByIds,
  loadRouteExamples,
  nearestRouteExamples,
  nearestViaSearch,
  nearestAmongExamples,
  makeYielder,
  YIELD_BUDGET_MS,
  YIELD_CHECK_EVERY,
  voteLabels,
};
