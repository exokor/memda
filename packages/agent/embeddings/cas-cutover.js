'use strict';

// The CUTOVER. The read switch shipped dark behind kv
// `embeddings:cas:reads:<modelKey>`; the v2 backfill filled the content-addressed store while
// dual-writing the legacy `embedding_map` so today's reads stayed whole. This module is what
// turns the switch on — and only ever on evidence:
//
//   1. coverage(db, { modelKey, modelName }) — how many EXISTING memory/knowledge rows have a
//      content-addressed ref vs. a legacy embedding_map row. The raw `FROM memories` / `FROM
//      knowledge` SQL lives in brain/embedding-candidates.js (the storage layer,
//      tests/knowledge-read-bounds.test.js).
//   2. maybeActivateCasReads({ now, config, modelKey }) — idempotent and cheap; called from
//      the v2 slice's `done` path. It flips the flag only when BOTH types have cas >= legacy
//      AND the memory slice has completed at least one full pass (kv
//      `embeddings:cas:full_pass_done:<modelKey>`, recorded through recordFullPass() by
//      embedSliceV2). A box with no active model never flips.
//   3. retireLegacyRows({ batch }) — OWNER-GATED, never automatic: deletes the legacy rows the
//      store has superseded (the active model's memory/knowledge rows, plus every row of the
//      retired `text-embedding-004` model — embeddings.js:252 keeps its registry entry for
//      exactly this deletion) in bounded owner-routed batches. A no-op unless the owner has
//      set kv `embeddings:cas:retire_legacy` = '1' AND the read flag is already on for the
//      active model. `prompt` / `session_analysis` rows are never touched.
//
// Dependency shape: this file is reached from embeddings/backfill-embed-v2.js, which sits in
// the schema-ensures boot graph (brain.js -> brain/schema-ensures -> backfill-embed-v2 ->
// here). It therefore never `require('../embeddings')` — that edge would close the SCC that
// lint/dependency-baseline.json pins at `cycles: 0`. The active model config, the db handle
// and the kv reader are INSTALLED by ./read-dispatch (which embeddings.js configures at load),
// exactly like vector-store.js; every caller that already holds a config (embedSliceV2) may
// pass it in instead.

const { modelKeyFor } = require('./embedding-input');
const candidates = require('../brain/embedding-candidates');
const { boolFlag } = require('../lib/env-flags');

const READS_PREFIX = 'embeddings:cas:reads:';
const FULL_PASS_PREFIX = 'embeddings:cas:full_pass_done:';
const RETIRE_KEY = 'embeddings:cas:retire_legacy';
const COVERAGE_TYPES = Object.freeze(['memory', 'knowledge']);
const DEFAULT_RETIRE_BATCH = 2000;
const MAX_RETIRE_BATCHES = 1000; // bounded loop guard: each batch deletes what it selected
const OWNER_WRITE_TIMEOUT_MS = 60 * 1000;
const VEC_TABLE_RE = /^embedding_vec_[A-Za-z0-9_]+$/;

// The retired Google model (embeddings.js:235/:252 — its registry entry stays so its legacy
// rows can be deleted). Spelled here rather than read from the registry, for the dependency
// reason in the header: cas-cutover sits in the schema-ensures graph, and an edge back onto
// embeddings.js would close the SCC the dependency ratchet pins at 0.
const RETIRED_MODEL = Object.freeze({ name: 'text-embedding-004', key: 'gemini' });

// Runtime deps installed once by ./read-dispatch (loaded by embeddings.js at module load):
//   () => ({ getModelConfig, getKv, getDb })
// Every accessor is optional: a caller that required this module directly still gets a db
// handle and a kv reader through lib/brain-events' lazy proxy, and answers "no active model"
// for the config, which makes every switch decision a no-op rather than a throw.
let _runtime = null;
function _setRuntime(fn) { _runtime = fn; }
function _rt() { return (_runtime && _runtime()) || {}; }

function _db() {
  const rt = _rt();
  if (typeof rt.getDb === 'function') {
    try { return rt.getDb(); } catch { return _brainProxy().getDb(); /* expected: no adapter installed yet in this process — the brain proxy resolves whatever handle does exist */ }
  }
  return _brainProxy().getDb();
}

function _brainProxy() {
  return require('../lib/brain-events').brainProxy;
}

function _modelConfig() {
  const rt = _rt();
  if (typeof rt.getModelConfig !== 'function') return null;
  try { return rt.getModelConfig() || null; } catch { return null; /* expected: the model config is unresolvable before init — "no active model" is the correct answer for a switch decision */ }
}

/** The kv flag for one model key, or null when this process cannot read kv at all. */
function _getKv(key) {
  const rt = _rt();
  try {
    if (typeof rt.getKv === 'function') return rt.getKv(key);
    return _brainProxy().getKv(key);
  } catch { return null; /* expected: no kv store yet (bootstrap) — a missing switch reads as "off" */ }
}

// readiness.js's kv route: the owner when this process does not hold the brain read-write
// (a scheduler child), otherwise this process's own brain module through the proxy above.
async function _writeKv(key, value) {
  const rt = _rt();
  if (typeof rt.setKv === 'function') return rt.setKv(key, value);
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) return parentBrainOwner.setKv(key, value, { timeoutMs: OWNER_WRITE_TIMEOUT_MS });
  return _brainProxy().setKv(key, value);
}

// --- the switch -----------------------------------------------------------------------

function readsFlagKey(modelKey) { return `${READS_PREFIX}${modelKey}`; }
function fullPassKey(modelKey) { return `${FULL_PASS_PREFIX}${modelKey}`; }

/** Is this box reading the content-addressed store for `modelKey`? */
function readsActive(modelKey) {
  if (!modelKey) return false;
  return String(_getKv(readsFlagKey(modelKey))) === '1';
}

/** Has the memory slice of this box completed at least one full pass for `modelKey`? */
function fullPassDone(modelKey) {
  if (!modelKey) return false;
  return String(_getKv(fullPassKey(modelKey))) === '1';
}

/** Record the v2 memory slice's full-pass `done` signal (the precondition for a flip). */
async function recordFullPass(modelKey) {
  if (!modelKey) return false;
  await _writeKv(fullPassKey(modelKey), '1');
  return true;
}

/**
 * Content-addressed vs. legacy coverage for the two replicated entity types.
 * @returns {{ memory: {cas:number, legacy:number}, knowledge: {cas:number, legacy:number} }}
 */
function coverage(db, { modelKey, modelName } = {}) {
  const handle = db || _db();
  const out = {};
  for (const entityType of COVERAGE_TYPES) {
    out[entityType] = {
      cas: candidates.countRefCoverage(handle, { entityType, modelKey }),
      legacy: modelName ? candidates.countLegacyCoverage(handle, { entityType, model: modelName }) : 0,
    };
  }
  _coverageScanCount += 1;
  return out;
}

// `status()` (the setup route) ran the two count(*)
// coverage scans on every call. Cache the block for COVERAGE_CACHE_MS; the scheduler worker
// refreshes it (deferred:embeddings-cas-coverage), and a status call reads the cache — and its
// age — rather than scanning. MEMDA_EMBED_COVERAGE_CACHE (default ON) gates it; flag off runs
// today's per-call scan.
const COVERAGE_CACHE_MS = 5 * 60_000;
let _coverageCache = null;       // { key, at, value } | null
let _coverageScanCount = 0;      // underlying coverage() scans, for the test

function _coverageCacheKey({ modelKey, modelName }) { return `${modelKey}\u0000${modelName}`; }

/** Compute the coverage NOW and store it (the scheduler-worker refresh entry point). */
function refreshCoverageCache({ modelKey, modelName, now = Date.now() } = {}) {
  const value = coverage(null, { modelKey, modelName });
  _coverageCache = { key: _coverageCacheKey({ modelKey, modelName }), at: Number(now) || Date.now(), value };
  return value;
}

/**
 * The cached coverage for `{ modelKey, modelName }`, with its age. Fills the cache on a miss or
 * when the entry is older than COVERAGE_CACHE_MS; otherwise serves the cached block untouched.
 * @returns {{ coverage: object|null, ageMs: number|null, computedAt: number|null }}
 */
function cachedCoverage({ modelKey, modelName, now = Date.now() } = {}) {
  const at = Number(now) || Date.now();
  const key = _coverageCacheKey({ modelKey, modelName });
  const useCache = boolFlag('MEMDA_EMBED_COVERAGE_CACHE', true);
  const fresh = _coverageCache && _coverageCache.key === key && (at - _coverageCache.at) < COVERAGE_CACHE_MS;
  if (!useCache || !fresh) {
    const value = refreshCoverageCache({ modelKey, modelName, now: at });
    return { coverage: value, ageMs: 0, computedAt: _coverageCache.at };
  }
  return { coverage: _coverageCache.value, ageMs: at - _coverageCache.at, computedAt: _coverageCache.at };
}

/** Test seam: drop the coverage cache and its scan counter. */
function _resetCoverageCacheForTests() { _coverageCache = null; _coverageScanCount = 0; }
/** Test seam: how many underlying coverage() scans ran. */
function _coverageScanCountForTests() { return _coverageScanCount; }

/**
 * Flip this box's reads onto the content-addressed store, when — and only when — the store
 * covers at least what the legacy table covers for BOTH replicated types and the memory
 * slice has completed one full pass. Cheap and idempotent: call it from every `done: true`.
 *
 * @param {{ now?: number, config?: object|null, modelKey?: string }} [options]
 * @returns {Promise<{ active?: boolean, activated?: boolean, coverage?: object, reason?: string }>}
 */
async function maybeActivateCasReads(options = {}) {
  const config = options.config || _modelConfig();
  if (!config) return { active: false, reason: 'no_model' };
  const modelKey = options.modelKey || modelKeyFor(config);
  if (readsActive(modelKey)) return { active: true };
  if (!fullPassDone(modelKey)) return { active: false, reason: 'no_full_pass' };

  const cov = coverage(null, { modelKey, modelName: config.name });
  // `cas > 0` as well as `cas >= legacy` per type: a bare 0 >= 0 would flip a box onto an
  // EMPTY store for a type the store has never served (a brain that embedded memories but
  // whose knowledge slice has not run yet), and reads would then answer [] where the legacy
  // table had rows — or, worse, where the fleet-arrived refs are one pass away. Both numbers
  // are logged so an operator can see exactly which type is holding the switch.
  const covered = COVERAGE_TYPES.every((type) => cov[type].cas >= cov[type].legacy && cov[type].cas > 0);
  if (!covered) return { active: false, coverage: cov, reason: 'coverage' };

  await _writeKv(readsFlagKey(modelKey), '1');
  console.log(
    `[cas-cutover] CAS reads ON for ${modelKey}: memory ${cov.memory.cas}/${cov.memory.legacy}, `
    + `knowledge ${cov.knowledge.cas}/${cov.knowledge.legacy} (cas/legacy)`,
  );
  return { activated: true, coverage: cov, at: Number.isFinite(options.now) ? Number(options.now) : Date.now() };
}

// --- legacy retirement (owner-gated) --------------------------------------------------

function _writeCustom(method, impl, payload) {
  const brainProxy = require('../lib/brain-events').brainProxy;
  if (brainProxy.isDbOpen() && brainProxy.getDb() && !brainProxy.getDb().readonly) return impl(payload);
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) return parentBrainOwner.brainCall(method, [payload]);
  const err = new Error(`cas-cutover: no writable brain and no brain owner available for ${method}`);
  err.code = 'MEMDA_BRAIN_WRITE_UNAVAILABLE';
  throw err;
}

/**
 * Delete the legacy rows the content-addressed store has superseded, in bounded owner-routed
 * batches. Owner-gated: a complete no-op unless kv `embeddings:cas:retire_legacy` is `'1'`
 * AND this box is already reading the store for the active model. Never touches
 * `prompt` / `session_analysis` rows — the retired model's rows go alongside the active
 * model's, both restricted to `memory`/`knowledge`.
 *
 * @param {{ batch?: number, config?: object|null, modelKey?: string }} [options]
 */
async function retireLegacyRows(options = {}) {
  const config = options.config || _modelConfig();
  if (!config) return { skipped: 'no_model', deleted: 0, vecDeleted: 0, batches: 0 };
  const modelKey = options.modelKey || modelKeyFor(config);
  if (!readsActive(modelKey)) return { skipped: 'reads_inactive', deleted: 0, vecDeleted: 0, batches: 0 };
  if (String(_getKv(RETIRE_KEY)) !== '1') return { skipped: 'owner_not_armed', deleted: 0, vecDeleted: 0, batches: 0 };

  const payload = {
    activeModel: config.name,
    activeKey: config.key,
    retiredModel: RETIRED_MODEL.name,
    retiredKey: RETIRED_MODEL.key,
    batch: Math.max(1, Number(options.batch) || DEFAULT_RETIRE_BATCH),
  };
  let deleted = 0;
  let vecDeleted = 0;
  let batches = 0;
  for (; batches < MAX_RETIRE_BATCHES; batches += 1) {
    const result = await _writeCustom('embeddingCasRetireLegacy', _commitRetireLegacyBatch, payload);
    const rows = Number(result && result.deleted) || 0;
    deleted += rows;
    vecDeleted += Number(result && result.vecDeleted) || 0;
    if (rows === 0) break;
  }
  if (deleted || vecDeleted) {
    console.log(`[cas-cutover] retired ${deleted} legacy embedding_map rows (+${vecDeleted} vec rows) in ${batches} batch(es) for ${modelKey}`);
  }
  return { deleted, vecDeleted, batches };
}

/** One bounded retirement batch. Reached only via _writeCustom / CUSTOM_BRAIN_CALLS. */
function _commitRetireLegacyBatch(payload = {}) {
  const { activeModel, activeKey, retiredModel, retiredKey, batch = DEFAULT_RETIRE_BATCH } = payload;
  const db = _db();
  const hasMap = !!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='embedding_map'").get();
  if (!hasMap) return { deleted: 0, vecDeleted: 0 };
  // memory/knowledge only — a `prompt` / `session_analysis` legacy row is CTM-local data this
  // module must never delete, whatever model name it happens to carry.
  const rows = db.prepare(`
    SELECT rowid AS rowid, model AS model
      FROM embedding_map
     WHERE model IN (?, ?) AND entity_type IN ('memory', 'knowledge')
     LIMIT ?
  `).all(activeModel, retiredModel, batch);
  if (!rows.length) return { deleted: 0, vecDeleted: 0 };

  const vecDeletes = new Map();
  for (const [model, key] of [[activeModel, activeKey], [retiredModel, retiredKey]]) {
    if (!model || typeof key !== 'string' || !VEC_TABLE_RE.test(`embedding_vec_${key}`)) continue;
    const table = `embedding_vec_${key}`;
    const exists = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (exists) vecDeletes.set(model, db.prepare(`DELETE FROM "${table}" WHERE rowid = ?`));
  }
  const deleteRow = db.prepare('DELETE FROM embedding_map WHERE rowid = ? AND model = ?');
  let deleted = 0;
  let vecDeleted = 0;
  db.transaction(() => {
    for (const row of rows) {
      const delVec = vecDeletes.get(String(row.model));
      if (delVec) vecDeleted += delVec.run(BigInt(row.rowid)).changes || 0;
      deleted += deleteRow.run(row.rowid, row.model).changes || 0;
    }
  })();
  return { deleted, vecDeleted };
}

// --- status --------------------------------------------------------------------------

/** The `cas` block the setup page reports: flag state, owner arming, and both coverages. */
function status() {
  const config = _modelConfig();
  const retireLegacy = String(_getKv(RETIRE_KEY)) === '1';
  if (!config) return { readsActive: false, retireLegacy, coverage: null, coverageAgeMs: null, modelKey: null };
  const modelKey = modelKeyFor(config);
  let cov = null;
  let coverageAgeMs = null;
  try {
    const cached = cachedCoverage({ modelKey, modelName: config.name });
    cov = cached.coverage;
    coverageAgeMs = cached.ageMs;
  } catch { cov = null; coverageAgeMs = null; /* expected: no brain handle in this process — the page reports the flags without a coverage block */ }
  return { readsActive: readsActive(modelKey), retireLegacy, coverage: cov, coverageAgeMs, modelKey };
}

module.exports = {
  coverage,
  cachedCoverage,
  refreshCoverageCache,
  _resetCoverageCacheForTests,
  _coverageScanCountForTests,
  maybeActivateCasReads,
  retireLegacyRows,
  recordFullPass,
  readsActive,
  fullPassDone,
  status,
  readsFlagKey,
  fullPassKey,
  RETIRED_MODEL,
  // Runtime-dependency seam (read-dispatch.js installs it at embeddings.js load).
  _setRuntime,
  // Custom-write bodies: reached only via _writeCustom here or workers/brain-owner-worker.js's
  // CUSTOM_BRAIN_CALLS, never called directly by an external caller.
  _commitRetireLegacyBatch,
};
