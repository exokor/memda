'use strict';

// Embedding readiness is MODULE STATE OF THIS
// PROCESS. sqlite-vec is loaded per db handle (embeddings.js ensureVecLoaded(), memoised
// on the handle) and the active model is resolved from this process's own settings read —
// so a scheduler child that never ran `deferred:embeddings-init` (the `embedding` pool
// child) must establish both lazily, in whichever process actually embeds, instead of
// assuming a boot job that ran in another child made this process ready. That assumption
// is exactly what can freeze vectors (agent.js:1019/1077 route the
// init job and the `pool:'embedding'` backfill job to different children).
//
// Deliberately narrow: it must NOT call autoSelectProvider() or createEmbeddingTables() —
// those persist settings and run DDL (embeddings.js initReadOnly() explains why a
// read/backfill path must not), and neither is needed to answer "can I embed right now".
//
// recordEmbedSkip()/readLastEmbedSkip() persist that answer at kv
// `backfill:embed:last_skip` so an idle producer says WHY instead of returning
// `{ advance: true }` in silence every 30 s.

const SKIP_KEY = 'backfill:embed:last_skip';

// Test seams (same shape as embeddings.js's _setAdapterForTesting): the embeddings module
// and the kv writer are resolved lazily, so this file loads without sqlite-vec and a unit
// test needs no brain DB.
let _embeddingsOverride = null;
let _kvOverride = null;

function _embeddings() {
  return _embeddingsOverride || require('../embeddings');
}

// The same kv route loops/backfill.js's _setKv uses: a process that does not hold the
// brain read-write (a worker-job child) writes through the brain owner; every other path
// writes directly.
async function _writeKv(key, value) {
  if (_kvOverride) return _kvOverride.setKv(key, value);
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) {
    return parentBrainOwner.setKv(key, value, { timeoutMs: 60000 });
  }
  return require('../brain').setKv(key, value);
}

function _readKv(key) {
  if (_kvOverride) return _kvOverride.getKv(key);
  return require('../brain').getKv(key);
}

/**
 * Can THIS process embed right now, and if not, why?
 * @returns {{ ready: boolean, reason: 'ok'|'vec_unavailable'|'no_model', model: string|null }}
 */
function ensureEmbeddingsReady() {
  try {
    const embeddings = _embeddings();
    if (!embeddings.ensureVecLoaded()) return { ready: false, reason: 'vec_unavailable', model: null };
    const model = embeddings.getEmbeddingModel();
    if (!model) return { ready: false, reason: 'no_model', model: null };
    return { ready: true, reason: 'ok', model };
  } catch (err) {
    // HANDLE: asked from the 30 s backfill tick, so a broken embeddings install must
    // answer "this process cannot embed" instead of rejecting the slice.
    console.error(`[embeddings] readiness check failed: ${err && err.message}`);
    return { ready: false, reason: 'vec_unavailable', model: null };
  }
}

/**
 * Record WHY the embed slice did not run. A null `reason` CLEARS the gauge — that is
 * what a slice which embedded calls. Diagnostic only: a failed kv write must never wedge
 * the slice that is trying to report (the caller keeps advancing either way).
 */
async function recordEmbedSkip(reason, detail = null) {
  const payload = reason
    ? JSON.stringify({ reason: String(reason), detail: detail == null ? null : String(detail).slice(0, 200), at: Date.now() })
    : null;
  try {
    await _writeKv(SKIP_KEY, payload);
    return true;
  } catch (err) {
    // HANDLE: the gauge is diagnostic; losing it is reported, never fatal to the slice.
    console.error(`[embeddings] could not record embed skip (${reason || 'clear'}): ${err && err.message}`);
    return false;
  }
}

/**
 * Record the readiness reason when THIS process is not ready; no-op (returns false) when
 * it is. The shape an idle producer needs: one call, and the returned boolean is also the
 * "may I run?" answer.
 */
async function recordNotReadySkip(detail = 'readiness') {
  const ready = ensureEmbeddingsReady();
  if (ready.ready) return false;
  await recordEmbedSkip(ready.reason, detail);
  return true;
}

/** Last recorded skip, or null when the last embed slice embedded (or never ran). */
function readLastEmbedSkip() {
  let raw;
  try {
    raw = _readKv(SKIP_KEY);
  } catch (err) {
    // HANDLE: a missing/unreadable kv store means "no gauge", not a caller error.
    console.error(`[embeddings] could not read embed skip gauge: ${err && err.message}`);
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // Expected: a malformed or half-written gauge (older writer, manual edit) reports as
    // "no skip" rather than throwing into the setup status route.
    return null;
  }
}

// Test-only: substitute the embeddings module / kv writer without a brain DB.
function _setReadinessDepsForTesting({ embeddings, kv } = {}) {
  if (embeddings !== undefined) _embeddingsOverride = embeddings;
  if (kv !== undefined) _kvOverride = kv;
}

module.exports = {
  ensureEmbeddingsReady, recordEmbedSkip, recordNotReadySkip, readLastEmbedSkip, SKIP_KEY,
  _setReadinessDepsForTesting,
};
