'use strict';

// THE JOIN EFFECT, in one
// place.
//
// Two routes install a pool on this machine, and they must install it the SAME way:
//
//   POST /api/machine-pairing/join   — PRE-AUTH; the caller proves a live single-use pairing code
//                                      and hands over the token in the body (lib/api/machine-pairing.js)
//   POST /api/pool/adopt-invite      — the caller proves the ENV peer credential; the body is
//                                      the same shape, and the effect is what this module owns.
//
// The gate differs, the effect does not: a token, a roster version and a membership list arrive, this
// machine stores them (lib/machine-pool.js `adopt`) and rewrites exactly the registry rows it is
// allowed to remove (`replaceRosterMachines`). Keeping that in one function is the point — a
// fix to the join can no longer land on one route and miss the other.
//
// WHAT THE CALLER STILL OWNS (deliberately not here):
//   * `pool_member_exists` — whether THIS box is adoptable at all is the caller's gate, and the two
//     routes answer different statuses for it (409 from both, but the join checks BEFORE redeeming);
//   * burning the remaining pairing offers (a pairing-code concern, not a pool one);
//   * the body parse, the token-shape check and the rate limit.
//
// LEAF-NESS. This module requires only ./machine-pool (itself a leaf: node built-ins +
// ./data-dir), so no lib/** dependency cycle is introduced. `db` and `registry` arrive through
// `deps` — never a top-level require — because lib/api/machine-pool.js and lib/api/machine-pairing.js
// both reach it from a request path and a bare harness must stay loadable.

const { TOKEN_PREFIX } = require('./machine-pool');

function _str(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** One dial URL, normalized the way lib/db.js `replaceRosterMachines` and lib/api/machines.js do. */
function _url(value) {
  return _str(value, 1000).replace(/\/+$/, '');
}

/**
 * The membership list as registry ENTRIES (`{instanceId, displayName, peer?, urls}`), self excluded,
 * duplicates dropped, input order preserved.
 *
 * TWO SPELLINGS, ONE MEANING. The adopt body is written as `members: [self, ...pool.members()]`
 * (bare instance ids), while the pairing join sends the registry-entry shape lib/api/machine-pool.js
 * `rosterMembers()` produces. Both are read here, because the difference is only how much a caller
 * knows: a bare id names a member but carries no dial list, and lib/db.js `replaceRosterMachines`
 * SKIPS an entry with no URL (a row nothing could be routed to) — which is exactly the silent "the
 * box answers 201 and then lists nobody" failure the join handler warns about. The adopter
 * therefore sends entries; a bare id is still accepted so a hand-written body degrades to
 * "membership stored, no row written" instead of "the whole join fails".
 */
function normalizeJoinMembers(members, selfInstanceId) {
  const self = _str(selfInstanceId, 160);
  const entries = [];
  const seen = new Set();
  for (const member of Array.isArray(members) ? members : []) {
    const raw = member && typeof member === 'object' ? member : { instanceId: member };
    const instanceId = _str(raw && (raw.instanceId || raw.instance_id), 160);
    if (!instanceId || instanceId === self || seen.has(instanceId)) continue;
    seen.add(instanceId);
    entries.push({
      instanceId,
      // The member's NAME
      // and its `peer` block (`{ memberKey, relayOrigins }`, lib/api/machine-pool.js `rosterMembers`) ride
      // into `replaceRosterMachines` exactly as the PULLED roster's do
      // (lib/machine-registry-rotation.js `rosterLeg`) — dropping them here is why a JOINED member arrived
      // nameless and undialable off-LAN while the same member adopted by a roster pull did not. The db
      // write owns the filtering (https-only relay origins first, loopback entries demoted, a conflicting
      // member key ignored), so nothing is normalised here beyond the name's length.
      displayName: _str(raw && (raw.displayName || raw.display_name), 200),
      ...(raw && raw.peer && typeof raw.peer === 'object' ? { peer: raw.peer } : {}),
      urls: (Array.isArray(raw && raw.urls) ? raw.urls : []).map(_url).filter(Boolean),
    });
  }
  return entries;
}

/**
 * Install the pool described by `payload` on this machine.
 *
 * @param {{token?: string, version?: object, members?: Array<object|string>, primary?: object}} payload
 *        the join body: the pool secret, the roster version and the membership list. `primary` is
 *        carried for logging/audit by the callers and is NOT a stored field (the roster version
 *        already names `by`); it is accepted here so both routes read the body through one argument.
 * @param {{pool?: object, db?: object, registry?: object, selfInstanceId?: string}} [deps]
 * @returns {Promise<{instanceId: string, members: string[], entries: Array<{instanceId: string, displayName: string, peer?: object, urls: string[]}>}>}
 * @throws {TypeError} when `token` is not a `ctmpool1_` token (lib/machine-pool.js `adopt`'s own rule,
 *         hoisted above the first write so a malformed body can never leave a half-applied pool).
 */
async function applyPoolJoin(payload = {}, deps = {}) {
  const pool = deps.pool || require('./machine-pool').getMachinePool();
  const token = _str(payload && payload.token, 1000);
  if (!token.startsWith(TOKEN_PREFIX)) {
    throw new TypeError('pool-adopt: applyPoolJoin requires a ctmpool1_ token');
  }
  // The PREVIOUS membership set, captured before adopt() — replaceRosterMachines may only delete
  // rows for machines that WERE pool members. A legacy env-token row is never one, so adopting a pool
  // can never drop it (do not reintroduce the unguarded sweep).
  const removable = typeof pool.members === 'function' ? pool.members() : [];
  const entries = normalizeJoinMembers(payload && payload.members, deps.selfInstanceId);
  // Two shapes, two consumers, and they are NOT interchangeable:
  //   - the POOL store holds instanceIds (the per-target credential rule),
  //   - the REGISTRY takes the roster ENTRIES (lib/db.js `replaceRosterMachines` writes `url`/
  //     `urls_json` from each entry's dial list).
  await pool.adopt({
    token,
    roster: payload && payload.version,
    members: entries.map((member) => member.instanceId),
  });
  const db = deps.db || null;
  if (db && typeof db.replaceRosterMachines === 'function') {
    await db.replaceRosterMachines({
      members: entries,
      selfInstanceId: _str(deps.selfInstanceId, 160),
      removable,
    });
  }
  const registry = deps.registry || null;
  if (registry && typeof registry.noteRegistryChanged === 'function') registry.noteRegistryChanged();
  return {
    instanceId: _str(deps.selfInstanceId, 160),
    members: entries.map((member) => member.instanceId),
    entries,
  };
}

module.exports = { applyPoolJoin, normalizeJoinMembers };
