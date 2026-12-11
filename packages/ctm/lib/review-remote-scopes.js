'use strict';

// The HUB-side
// scope → machine map.
//
// A preview scope id is minted by the box that owns the document. The hub never learns what the id
// means; it only needs to remember WHERE it came from, so that the iframe's follow-up requests for
// `/api/reviews/file-preview-resource/<id>/…` (which carry no project and no machine) can be
// streamed back to the same box. This module is that memory, and nothing else.
//
// The bounds are IMPORTED from lib/file-preview.js, so the hub forgets a scope at exactly the
// moment the box does — a hub map with its own TTL would serve 410s for live ids (or hold dead ones).
// No timers: pruning happens on record/lookup, oldest-first, like `pruneScopes` in lib/file-preview.js.

const { MAX_SCOPES, SCOPE_TTL_MS } = require('./file-preview');

const scopes = new Map(); // scope id -> { machineInstanceId, touchedAt }

function prune({ now = Date.now(), makeRoom = false } = {}) {
  for (const [id, scope] of scopes) {
    if (now - scope.touchedAt > SCOPE_TTL_MS) scopes.delete(id);
  }
  if (makeRoom) while (scopes.size >= MAX_SCOPES) scopes.delete(scopes.keys().next().value);
}

/**
 * Remember which machine minted `id`.
 * @param {string} id                 the 32-hex scope id (or anything; it is used verbatim as a key)
 * @param {string} machineInstanceId  the owning box
 * @returns {boolean} true when an entry was stored, false for an unusable id/machine
 */
function record(id, machineInstanceId) {
  const key = String(id == null ? '' : id);
  const machine = String(machineInstanceId == null ? '' : machineInstanceId).trim();
  if (!key || !machine) return false;
  prune({ makeRoom: true });
  scopes.set(key, { machineInstanceId: machine, touchedAt: Date.now() });
  return true;
}

/**
 * The machine that minted `id`, or null when it is unknown or expired. A hit refreshes `touchedAt`,
 * the same way `readPreviewResource` refreshes a local scope.
 * @param {string} id
 * @returns {{machineInstanceId:string}|null}
 */
function lookup(id) {
  prune();
  const key = String(id == null ? '' : id);
  const scope = scopes.get(key);
  if (!scope) return null;
  scope.touchedAt = Date.now();
  return { machineInstanceId: scope.machineInstanceId };
}

/** Test/restart hygiene: forget every recorded scope. */
function clear() {
  scopes.clear();
}

module.exports = { record, lookup, clear, MAX_SCOPES, SCOPE_TTL_MS };
