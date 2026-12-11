'use strict';

// The PRIVATE raw-owner evidence sidecar for a session ownership
// projection.
//
// server/parts/48-api-instance.js `_cacheSessionOwnershipProjection` NORMALIZES the raw row for
// display: a raw current-owner alias that is blank is replaced by THIS instance's id
// (`String(raw.currentOwnerInstanceId || raw.current_owner_instance_id || currentInstanceId || '')`).
// That default is correct for the browser, and WRONG as export proof — export proof requires missing
// owner data to read as unavailable/partial, never relabeled as synchronized. A foreign startup
// mirror whose raw owner is blank must therefore not be exported to a peer as an owner-local row
// (lib/peer-catalog-stream.js `isOwnerLocalRow`) merely because the display
// projection defaulted it to local.
//
// The normalized projection keeps its fields EXACTLY as they are — no extra property (enumerable or
// not), no JSON/byte change, no migration — and the raw proof is kept HERE instead: ONE WeakMap
// keyed by the projection OBJECT. Retention therefore follows the projection's own GC, so the
// existing bounded projection cache (`_pruneSessionOwnershipProjectionCache`) bounds this too; there
// is no second, unbounded, id-keyed map, and nothing here logs or dumps an id (a withheld row's
// identity is itself fleet metadata).
//
// `{ ownerInstanceId: null }` is a KNOWN lack of export proof (absent/blank/malformed/conflicting
// raw owner) and a caller must treat it as withhold, not as fallback. `null` — no record at all —
// means this object never went through the cache path (e.g. a caller-provided row), which is a
// DIFFERENT answer. Nothing here ever infers an owner from `originInstanceId`,
// `executionHostInstanceId`, or the normalized projection's own defaulted owner: only a raw
// EXPLICIT current owner is proof.
//
// Dependency leaf: no timers, no I/O, no roster, no persistence, no import back into server code.
const ID_RE = /^\S{1,160}$/;
// The raw current-owner spellings production actually produces: workers/read-pool-worker.js
// `_sessionOwnershipProjection` writes the camelCase field, while startup-task / launch-metadata
// rows carry the snake_case one.
const OWNER_FIELDS = Object.freeze(['currentOwnerInstanceId', 'current_owner_instance_id']);
const evidenceByProjection = new WeakMap();

/**
 * The raw row's EXPLICIT current owner, or null when the raw row does not prove one. Strict: a
 * present, non-empty alias must be a strict, untrimmed id (`\S{1,160}` — a padded, space-bearing or
 * oversized value is malformed, never trimmed into some other identity), and when both aliases are
 * present non-empty they must agree. A throwing getter fails closed (unknown = no proof).
 */
function _rawExplicitOwner(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let owner = null;
  for (const field of OWNER_FIELDS) {
    let value;
    try { value = raw[field]; } catch { return null; }
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || !ID_RE.test(value)) return null;
    if (owner !== null && owner !== value) return null;
    owner = value;
  }
  return owner;
}

/**
 * Record the raw explicit current-owner proof for `projection` and return `projection` unchanged, so
 * the call site reads as a pass-through. A non-object key cannot be a WeakMap key: refuse (no throw)
 * and record nothing — `catalogOwnerEvidence` then answers `null`, which callers already treat as
 * "no evidence recorded", never as "owner unknown".
 *
 * @param {object} projection the normalized projection object consumers were handed
 * @param {object|null} raw the ORIGINAL raw row, unmodified
 * @returns {object} `projection`
 */
function rememberCatalogOwnerEvidence(projection, raw) {
  if (!projection || typeof projection !== 'object') return projection;
  evidenceByProjection.set(projection, Object.freeze({ ownerInstanceId: _rawExplicitOwner(raw) }));
  return projection;
}

/**
 * The recorded evidence for `projection`, as a fresh frozen copy the caller cannot use to mutate the
 * stored record, or `null` when nothing was recorded for that exact object.
 *
 * @param {object} projection the same object reference `rememberCatalogOwnerEvidence` was given
 * @returns {{ownerInstanceId: string|null}|null}
 */
function catalogOwnerEvidence(projection) {
  if (!projection || typeof projection !== 'object') return null;
  const record = evidenceByProjection.get(projection);
  if (!record) return null;
  return Object.freeze({ ownerInstanceId: record.ownerInstanceId });
}

module.exports = { rememberCatalogOwnerEvidence, catalogOwnerEvidence, rawExplicitOwner: _rawExplicitOwner };
