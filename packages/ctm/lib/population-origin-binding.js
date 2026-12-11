'use strict';

// The SMALL async front for the durable POPULATION ORIGIN BINDING — the fixed
// (pool, domain, source CTM instance) -> ONE origin identity root that an own-origin upload reads
// instead of inventing one, so a second box can never be handed (or silently adopt) another box's
// origin.
//
// WHAT THIS MODULE IS NOT. It holds NO state of its own: no map, no cache, no full-binding
// enumeration, no timer, no network, no SQL. Every exported call is ONE delegation to the single
// closed owner action `db.hubRoleStoreMutate(op, args)` (lib/storage/hub-role-store.js) and returns
// that owner's constant-size answer. It deliberately does NOT re-validate: the owner store is the
// authoritative validator, so a second opinion here could only drift from the stored row.
//
// NO PERMISSIVE FALLBACK. If the owner surface is not wired, the call refuses with the NAMED 503
// `population_origin_owner_unavailable` — it never answers `{binding: null}` (which would read as
// "this source has no origin" and license a fresh claim), and it never reads or writes a local file.

const OWNER_UNAVAILABLE_CODE = 'POPULATION_ORIGIN_OWNER_UNAVAILABLE';
const OWNER_UNAVAILABLE_MESSAGE = 'population_origin_owner_unavailable';

function ownerUnavailable(detail = '') {
  const error = new Error(OWNER_UNAVAILABLE_MESSAGE);
  error.name = 'PopulationOriginError';
  error.code = OWNER_UNAVAILABLE_CODE;
  error.status = 503;
  if (detail) error.detail = String(detail);
  return error;
}

/**
 * The ONLY I/O of this module: one call to the closed hub-role owner action. The op is one of the
 * store's own frozen vocabulary, so a caller can never smuggle a table, a SQL fragment or a second
 * op through this seam.
 */
function ownerMutate(db, op, args) {
  if (!db || typeof db.hubRoleStoreMutate !== 'function') {
    throw ownerUnavailable('the hub-role owner surface (hubRoleStoreMutate) is not available');
  }
  return db.hubRoleStoreMutate(op, args);
}

/**
 * Read the fixed root for one (poolId, domain, sourceInstanceId).
 * Resolves `{binding: {poolId, domain, sourceInstanceId, originInstanceId} | null}`.
 */
async function readOrigin({ db, ...args } = {}) {
  const result = await ownerMutate(db, 'originRead', args);
  return { binding: (result && result.binding) || null };
}

/**
 * Claim the fixed root for one (poolId, domain, sourceInstanceId) -> originInstanceId.
 * Resolves `{binding: {...}, replayed: boolean}`: `replayed` is true when this exact pair was already
 * bound (an idempotent retry), and false when this call inserted it. A different origin for the same
 * source, or a different source for the same origin, is the owner's coded 409 and never a new row.
 */
async function bindOrigin({ db, ...args } = {}) {
  const result = await ownerMutate(db, 'originBind', args);
  return { binding: (result && result.binding) || null, replayed: !!(result && result.replayed) };
}

module.exports = {
  readOrigin,
  bindOrigin,
  OWNER_UNAVAILABLE_CODE,
  OWNER_UNAVAILABLE_MESSAGE,
};
