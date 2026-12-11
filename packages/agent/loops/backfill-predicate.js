'use strict';

/**
 * Shared "memory not yet embedded" predicate.
 *
 * Three call sites in loops/backfill.js used to define this independently
 * (drain anti-join, count-estimator subtraction, integrity total) and they
 * disagreed. This module is the single source of
 * truth for the WHERE fragment and the counts derived from it.
 */

// PRAGMA table_info(memories) is cheap but still a statement prepare/step per
// call; cache the "does embed_failed_count exist" answer per db handle since
// schema doesn't change at runtime.
const _hasEmbedFailedCountCache = new WeakMap();

function _hasEmbedFailedCount(db) {
  if (_hasEmbedFailedCountCache.has(db)) return _hasEmbedFailedCountCache.get(db);
  const cols = db.prepare('PRAGMA table_info(memories)').all();
  const has = cols.some((c) => c.name === 'embed_failed_count');
  _hasEmbedFailedCountCache.set(db, has);
  return has;
}

// Test-only seam: a db handle that had this module consult it BEFORE migration 59's
// ALTER TABLE ran would otherwise keep caching `false` forever, even after the column
// is added on that same handle. In production this never happens — brain.js runs all
// migrations (including 59) inside initDb(), before any loop (including this module)
// is ever consulted on that handle — but tests that ALTER a handle post-hoc need a way
// to invalidate the cached answer for it.
function _resetSchemaCacheForTests(db) {
  _hasEmbedFailedCountCache.delete(db);
}

function embedMaxAttempts() {
  const n = require('../lib/env-flags').intFlag('MEMDA_EMBED_MAX_ATTEMPTS', 3);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

/**
 * The anti-join the predicate uses. Before this box flips its
 * reads onto the content-addressed store it is the legacy `embedding_map` anti-join, byte for
 * byte as before; after the flip it is the store's ref anti-join, so a row that HAS a ref but
 * no legacy row (the dual-write is off after the flip) is no longer counted as unembedded.
 * The flag state and the model key arrive as ARGUMENTS — this module is reached from
 * brain/embedding-candidates.js inside the schema-ensures boot graph, so it must never
 * `require('../embeddings')` (dependency-lint `cycles: 0`).
 */
function _antiJoin(alias, { useRefs = false, modelKey = null } = {}) {
  if (useRefs && modelKey) {
    return `NOT EXISTS (
      SELECT 1 FROM embedding_refs r
      WHERE r.entity_type = 'memory' AND r.entity_id = ${alias}.id AND r.model_key = @modelKey
    )`;
  }
  return `NOT EXISTS (
      SELECT 1 FROM embedding_map em
      WHERE em.entity_id = ${alias}.id AND em.model = @model AND em.entity_type = 'memory'
    )`;
}

// Named binds for one predicate query: @maxAttempts always (harmless when the column is
// absent), plus @model or @modelKey — never both, so no query carries an unbound placeholder.
function _binds(model, { useRefs = false, modelKey = null } = {}) {
  if (useRefs && modelKey) return { modelKey, maxAttempts: embedMaxAttempts() };
  return { model, maxAttempts: embedMaxAttempts() };
}

/**
 * WHERE fragment for "memory row <alias> is not yet embedded for the active model".
 * `opts.useRefs` + `opts.modelKey` switch the anti-join to the content-addressed
 * store; the caller derives both (loops/backfill.js) so this module stays free of the
 * embeddings module.
 */
function unembeddedWhere(db, { alias = 'm', useRefs = false, modelKey = null } = {}) {
  const failedClause = _hasEmbedFailedCount(db)
    ? ` AND (${alias}.embed_failed_count IS NULL OR ${alias}.embed_failed_count < @maxAttempts)`
    : '';
  const sql = `
    ${_antiJoin(alias, { useRefs, modelKey })}
    AND ${alias}.archived_at IS NULL
    AND ${alias}.content IS NOT NULL AND length(${alias}.content) > 10${failedClause}
  `;
  return { sql };
}

function countUnembedded(db, model, opts = {}) {
  const { sql } = unembeddedWhere(db, { alias: 'm', ...opts });
  const row = db.prepare(`SELECT count(*) AS c FROM memories m WHERE ${sql}`).get(_binds(model, opts));
  return row.c;
}

function countEmbedFailed(db, model, opts = {}) {
  if (!_hasEmbedFailedCount(db)) return 0;
  const row = db.prepare(`
    SELECT count(*) AS c FROM memories m
    WHERE m.embed_failed_count >= @maxAttempts
      AND ${_antiJoin('m', opts)}
  `).get(_binds(model, opts));
  return row.c;
}

// Sum of embed_failed_count over
// still-unembedded rows only (same predicate as unembeddedWhere). Used by the
// cursor-reset throttle as a SECOND progress signal alongside the raw
// remaining count — a strict "remaining decreased" test alone livelocks a
// quiet corpus: permanently-failing rows never drop out of the unembedded
// set until they cross embedMaxAttempts(), so `remaining` can sit flat for
// many sweeps while attempts are genuinely accumulating toward quarantine.
// failedSum strictly increases every sweep that actually retries a failing
// row (each retry adds +1 to that row's embed_failed_count), so comparing
// it catches real progress the remaining-count alone would miss, without
// permitting resets when NEITHER signal moved (a truly wedged store layer).
// Only called from the reset branch (cursor-tail, once per suppressed/allowed
// decision). Cost honesty: the query evaluates the full unembeddedWhere
// predicate over the whole memories table (the same seconds-over-a-large-table class
// as countUnembedded), so it must never move onto a per-tick hot path.
function sumEmbedFailedRemaining(db, model, opts = {}) {
  if (!_hasEmbedFailedCount(db)) return 0;
  const { sql } = unembeddedWhere(db, { alias: 'm', ...opts });
  const row = db.prepare(`SELECT COALESCE(SUM(m.embed_failed_count), 0) AS s FROM memories m WHERE ${sql}`)
    .get(_binds(model, opts));
  return row.s;
}

// Shared "embeddable" total (content len > 10) — used by the integrity check
// so its denominator comes from the same predicate source as the drain/count.
function embeddableTotal(db) {
  return db.prepare(
    "SELECT count(*) AS c FROM memories WHERE content IS NOT NULL AND length(content) > 10"
  ).get().c;
}

// Boot-check counts via the SAME statements loops/backfill.js uses (capped
// countUnclassified scan, countUnembedded, embeddableTotal); runs in a read worker.
function bootCounts(db, { model, includeTotal, useRefs = false, modelKey = null } = {}) {
  const unclassified = db.prepare(
    "SELECT count(*) AS c FROM (SELECT 1 FROM memories WHERE domain IS NULL AND content IS NOT NULL AND length(content) > 10 LIMIT 21)"
  ).get().c;
  return {
    unclassified,
    unembedded: model ? countUnembedded(db, model, { useRefs, modelKey }) : 0,
    embeddableTotal: includeTotal ? embeddableTotal(db) : null,
  };
}

module.exports = {
  bootCounts,
  embedMaxAttempts,
  unembeddedWhere,
  countUnembedded,
  countEmbedFailed,
  sumEmbedFailedRemaining,
  embeddableTotal,
  _resetSchemaCacheForTests,
};
