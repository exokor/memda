'use strict';

/*
 * The bounded
 * read-pool halves of origin authority.
 *
 * This is the ONLY storage-touching module for the feed path: it selects the actual durable rows and
 * hands them to the PURE resolver (lib/prompt-origin-authority.js). It runs inside the read-pool
 * worker, never on the serving thread, so no synchronous DB work reaches the foreground.
 *
 * BOUNDS. The query set is derived only from the caller's items: at most 500 items (ORIGIN_LIMITS) and
 * a page of 1000 + 1 probe rows, so an OVERFLOW is visible to the resolver (which then answers
 * `unknown` for every item) instead of being silently truncated into a partial answer.
 *
 * CRITICAL: the origin page is selected by GENERATION + identity only — NEVER by the requested body
 * hashes. A hash-filtered page would hide an unbound machine write for that generation that simply
 * happened to carry a different hash, and the pure resolver would then mistake an uncovered generation
 * for a covered one (the pending-machine-write false positive).
 */

const { ORIGIN_LIMITS, isBoundedId } = require('@memda/shared/agent-memory-contract');
const { resolvePromptOriginAuthorities } = require('./prompt-origin-authority');
const { resolveSourceBoundAuthority } = require('./agent-memory-source-scope');
// The ONE table-existence probe (read-pool-schema-statement.js), which already routes through a
// read-pool proxy's `__routeForTable` so a flipped core/telemetry table is not reported absent. Reusing
// it removes a duplicate probe with identical semantics.
const { _hasTable } = require('./read-pool-schema-statement');

const ORIGIN_COLUMNS = Object.freeze([
  'origin_id', 'ctm_session_id', 'provider_session_id', 'process_generation', 'actor', 'source',
  'submission_id', 'text_sha256', 'source_cursor', 'coverage_epoch', 'authority_revision',
  'source_repository_id', 'source_memory_repository_id', 'created_at_ms', 'matched_stable_key',
]);

function _unique(values, predicate = isBoundedId) {
  return [...new Set(values.filter(predicate))];
}

// The provider identities a feed item may be matched under: its own id plus the caller's
// `proved_provider_aliases` (a CTM-resolved join). A free `provider_aliases` key is deliberately
// ignored — an unproved string a tool supplied must never nominate a provider identity.
function _itemProviderIds(item) {
  return _unique([item.provider_session_id, ...(Array.isArray(item.proved_provider_aliases) ? item.proved_provider_aliases : [])]);
}

/**
 * Resolve origin authority for a bounded batch of feed items.
 * @returns {{origin_schema:number, authorities:Array<[string,object]>}}
 */
function resolvePromptOriginAuthoritiesFromStore(db, payload = {}) {
  const items = Array.isArray(payload.items) ? payload.items.slice(0, ORIGIN_LIMITS.maxBatchItems + 1) : [];
  const originSchema = payload.originSchema;
  const limit = Number.isSafeInteger(payload.limit) ? payload.limit : ORIGIN_LIMITS.maxBatchItems;
  const empty = () => ({ origin_schema: originSchema === 1 ? 1 : 0, authorities: [] });

  if (!db || typeof db.prepare !== 'function') return empty();
  if (originSchema !== 1) return empty(); // an old feed claims no authority; the text stays readable
  if (items.length === 0 || items.length > ORIGIN_LIMITS.maxBatchItems || items.length > limit) return empty();
  if (!_hasTable(db, 'ctm_prompt_origins')) return empty();

  const sessions = _unique(items.map((item) => item && item.ctm_session_id));
  const providers = _unique(items.flatMap((item) => (item ? _itemProviderIds(item) : [])));
  const generations = [...new Set(items
    .map((item) => (item ? item.process_generation : null))
    .filter((generation) => Number.isSafeInteger(generation) && generation >= 0))];
  if (generations.length === 0 || (sessions.length === 0 && providers.length === 0)) return empty();

  const placeholders = (list) => list.map(() => '?').join(', ');
  const identityPredicate = [
    sessions.length ? `ctm_session_id IN (${placeholders(sessions)})` : null,
    providers.length ? `provider_session_id IN (${placeholders(providers)})` : null,
  ].filter(Boolean).join(' OR ');

  const originRows = db.prepare(`
    SELECT ${ORIGIN_COLUMNS.join(', ')} FROM ctm_prompt_origins
     WHERE process_generation IN (${placeholders(generations)})
       AND (${identityPredicate})
     LIMIT ${ORIGIN_LIMITS.maxCandidateOrigins + 1}
  `).all(...generations, ...sessions, ...providers);

  let coverageRows = [];
  if (_hasTable(db, 'ctm_prompt_origin_coverage')) {
    coverageRows = db.prepare(`
      SELECT ctm_session_id, provider_session_id, process_generation, coverage_epoch, source_cursor, state
        FROM ctm_prompt_origin_coverage
       WHERE process_generation IN (${placeholders(generations)})
         AND (${identityPredicate})
       LIMIT ${ORIGIN_LIMITS.maxCandidateOrigins + 1}
    `).all(...generations, ...sessions, ...providers);
  }

  const resolved = resolvePromptOriginAuthorities({
    items, origins: originRows, coverage: coverageRows, originSchema, limit,
  });
  return { origin_schema: 1, authorities: [...resolved.entries()] };
}

/**
 * The source-bound scope lookup. `identity` is the TRUSTED caller identity CTM derived from its own
 * session state — never a request field. Returns the pure resolver's entry shape.
 */
function resolveSourceBoundAuthorityFromStore(db, payload = {}) {
  return resolveSourceBoundAuthority({
    db,
    identity: payload.identity || {},
    sourceKey: payload.sourceKey,
    sourceRevision: payload.sourceRevision,
  });
}

module.exports = {
  ORIGIN_COLUMNS,
  resolvePromptOriginAuthoritiesFromStore,
  resolveSourceBoundAuthorityFromStore,
};
