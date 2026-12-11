'use strict';

// The impure adapter
// that turns a caller's `machine` string into ONE instance id (or a named refusal) BEFORE any lane is
// chosen. It assembles the whole name space this machine can see — its pool-member registry rows, the
// CONNECTED hubs, and each hub's hello roster — and hands it to the pure `resolveMachineRef`
// (lib/machine-labels.js). Keeping the matching in that one pure function is what makes every lane
// agree on a name; this file only reads deps and shapes the answer.
//
// Why here and not in lib/hub-bridge-box.js: that file sits exactly on the 1500-line file-size cap
// (`lint/file-size.config.json` `maxFileLines`), and this logic is self-contained, so it lives in its
// own leaf module (its only require is lib/machine-labels.js, which is pure).

const { resolveMachineRef } = require('./machine-labels');
// The durable old->new id
// graph. `resolveMachineRef` is PURE (no requires by design), so the impure adapter on top of it — this
// file — is where an id that names an aliased prior is canonicalised onto the successor before the
// match. A leaf module — no cycle.
const { canonicalMachineId } = require('./machine-identity-continuity');

/** Read a dep as an array; a missing dep or a throw reads as `[]` (nothing is named). */
function _array(read) {
  if (typeof read !== 'function') return [];
  try {
    const value = read();
    return Array.isArray(value) ? value : [];
  } catch {
    return []; // expected: an unreadable source names no member (fail closed)
  }
}

/** Read a dep as a trimmed string; a missing dep or a throw reads as `''`. */
function _string(read) {
  if (typeof read !== 'function') return '';
  try {
    const value = read();
    return String(value == null ? '' : value).trim();
  } catch {
    return ''; // expected: an unreadable dep is absent (fail closed)
  }
}

/**
 * Every row a name may resolve against, de-duplicated by instanceId — the registry rows first, so
 * a registry row (which carries `peer.relayOrigins`) is never shadowed by a hub entry or a roster line,
 * then each CONNECTED hub as `{instanceId: hubInstanceId, displayName: hubDisplayName}`, then each hub's
 * hello roster members (`{instanceId, displayName}`).
 *
 * A candidate whose id is a CONNECTED hub's id — whether it arrived as that
 * hub entry or as the registry row that de-duplicated against it — is marked `connected:true`, so the
 * resolver can prefer the live link over a proven-stale row. Marking uses a shallow copy: the reading
 * never writes `connected` back onto a shared registry row.
 */
function _rowSet(deps) {
  const out = [];
  const seen = new Set();
  const hubs = _array(deps.hubs);
  const connectedIds = new Set();
  for (const entry of hubs) {
    const id = String(entry && entry.hubInstanceId == null ? '' : entry.hubInstanceId);
    if (id) connectedIds.add(id);
  }
  const push = (row, fromHub) => {
    if (!row || typeof row !== 'object') return;
    const instanceId = String(row.instanceId == null ? '' : row.instanceId);
    if (!instanceId || seen.has(instanceId)) return;
    seen.add(instanceId);
    if (fromHub === true || row.connected === true || connectedIds.has(instanceId)) {
      out.push({ ...row, connected: true });
    } else {
      out.push(row);
    }
  };
  for (const row of _array(deps.rows)) push(row);
  for (const entry of hubs) {
    push({ instanceId: entry && entry.hubInstanceId, displayName: entry && entry.hubDisplayName }, true);
    for (const member of (Array.isArray(entry && entry.members) ? entry.members : [])) push(member);
  }
  return out;
}

/** This machine's own identity as a resolver candidate, or null when it is unnamed/absent. */
function _selfCandidate(deps) {
  if (typeof deps.self !== 'function') return null;
  try {
    const value = deps.self();
    if (!value || typeof value !== 'object') return null;
    return {
      instanceId: String(value.instanceId == null ? '' : value.instanceId),
      displayName: String(value.displayName == null ? '' : value.displayName),
      relayOrigins: Array.isArray(value.relayOrigins) ? value.relayOrigins : [],
    };
  } catch {
    return null; // expected: an unreadable identity is unnamed, never a throw
  }
}

/**
 * Resolve `wanted` to ONE instance id before any lane runs, over the whole visible name space
 * (order, via `resolveMachineRef`). `{ok:true, instanceId, via}` when a member matched;
 * `{ok:false, self:true}` when the caller named ITSELF; else `{ok:false, code, message, empty}` — the
 * `machine_unknown` / `machine_ambiguous` refusal, with `empty` saying whether the name space held NO
 * row at all (see `namedRoute`: a machine that can enumerate nothing cannot claim a miss).
 *
 * @param {string} wanted
 * @param {{rows: Function, hubs: Function, self: Function, coordinatorId: Function, excludeLabels: Function,
 *          known?: Function}} deps  `known(id)` is the pool-membership answer (optional).
 */
function canonicalTarget(wanted, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const rows = _rowSet(d);
  // A name an aliased prior id equals resolves to the successor — the SAME box under a
  // new id — instead of `machine_unknown`. With no proof recorded canonicalMachineId(name) is name, so
  // every existing step (id, display, base, relay label, role, pool id) matches exactly as before.
  const name = canonicalMachineId(String(wanted == null ? '' : wanted).trim());
  const resolved = resolveMachineRef(rows, name, {
    self: _selfCandidate(d),
    coordinatorId: _string(d.coordinatorId),
    excludeLabels: _array(d.excludeLabels),
  });
  if (resolved.self) return { ok: false, self: true };
  if (resolved.row) {
    const out = { ok: true, instanceId: String(resolved.row.instanceId || ''), via: resolved.via };
    // A live-member tie resolution names the stale ids it skipped, so a caller
    // can log why the name mapped to the connected member.
    if (Array.isArray(resolved.resolved_from) && resolved.resolved_from.length) out.resolved_from = resolved.resolved_from;
    return out;
  }
  // A `machine_replaced` refusal — the id is pinned to a row whose url now
  // answers a DIFFERENT box — passes through UNCHANGED. It must never reach the `known()` pool_id
  // fallback below: the stale id IS a pool member (that is why it would otherwise become an ok route
  // and be dialled), so membership is not evidence the id is still dialable.
  if (resolved.code === 'machine_replaced') {
    return { ok: false, code: 'machine_replaced', message: resolved.message, empty: rows.length === 0 };
  }
  // A strict string the rows do not name may still be an EXACT POOL MEMBER ID whose row has not
  // arrived here (the on-demand lane serves it). `known()` is that membership answer; a name it does
  // not list stays `machine_unknown`. A spaced name is never an id.
  if (/^\S{1,160}$/.test(name) && _known(d, name)) return { ok: true, instanceId: name, via: 'pool_id' };
  return { ok: false, code: resolved.code, message: resolved.message, empty: rows.length === 0 };
}

/** Does `known()` say the pool lists this exact id? A missing dep or a throw reads as false. */
function _known(deps, name) {
  if (typeof deps.known !== 'function') return false;
  try {
    return deps.known(name) === true;
  } catch {
    return false; // expected: unreadable membership lists nobody (fail closed)
  }
}

/**
 * Fold a `canonicalTarget()` answer into the routing decision `_selectAndSend` takes
 * BEFORE any lane (the lane ORDER is unchanged). `hubsCount` is the number of connected hubs.
 *
 *   `{resolve}`     the caller must answer that named refusal NOW — self, ambiguous, or unknown with
 *                   NO connected hub (a name the local rows do not know cannot open a discovery
 *                   path) AND a name space that could be enumerated (`empty !== true`).
 *   `{instanceId}`  every lane below runs with the resolved id; a live-member win also
 *                   carries `resolved_from` (the stale ids the name skipped).
 *   `null`          continue unchanged: unknown WITH a connected hub (the hub's roster may know a
 *                   member this machine does not, and the hub answers with the same resolver), or
 *                   unknown over an EMPTY name space — see below.
 *
 * The empty-name-space case is the one refinement: "no pool member matches '<name>'" is a claim
 * about the pool, and a machine whose registry read returned no row at all (the same source the lanes
 * match on) cannot make it — it may be unwired, or its registry unreadable. It therefore falls through
 * to the remaining lanes, and the on-demand lane's own gate (`lib/hub-bridge-demand.js`
 * `resolveNamedTarget` step 3's `pool.isMember`) answers `machine_unknown` for a name the pool does not
 * hold — so a non-member is still never reinterpreted as an instance id.
 *
 * @returns {{resolve: object}|{instanceId: string, resolved_from?: string[]}|null}
 */
function namedRoute(ref, hubsCount, wanted) {
  if (!ref || typeof ref !== 'object') return null;
  const name = String(wanted == null ? '' : wanted).trim();
  if (ref.self) {
    return { resolve: { ok: false, error: { code: 'relay_target_is_caller', message: `'${name}' is the calling machine; run it locally with Bash/Read` } } };
  }
  // A live-member win rides through unchanged — `resolved_from` names the stale ids, so a
  // caller that logs the routing decision can record why the name mapped to the connected member.
  if (ref.ok) {
    const out = { instanceId: String(ref.instanceId || '') };
    if (Array.isArray(ref.resolved_from) && ref.resolved_from.length) out.resolved_from = ref.resolved_from;
    return out;
  }
  if (ref.code === 'machine_ambiguous') return { resolve: { ok: false, error: { code: 'machine_ambiguous', message: ref.message } } };
  // The pinned id now answers as another box — answer the refusal NOW with the resolver's own
  // reason, instead of falling through to a lane that would dial the stale id.
  if (ref.code === 'machine_replaced') return { resolve: { ok: false, error: { code: 'machine_replaced', message: ref.message } } };
  if (ref.code === 'machine_unknown' && !(Number(hubsCount) > 0) && ref.empty !== true) {
    return { resolve: { ok: false, error: { code: 'machine_unknown', message: ref.message } } };
  }
  return null;
}

module.exports = { canonicalTarget, namedRoute };
