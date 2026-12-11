'use strict';

// The owner's decision on a program grant, told to the EM that
// REQUESTED it — and the read that lets the owner's card show what was just decided instead of nothing.
//
// THE PROBLEM. An EM can file several `restart_primary` grants and push them to the
// owner's phone. `routeGrantIssued` tells the GRANTEE lanes, but nothing tells the REQUESTING EM, so
// that EM can keep reporting a stale status while the desktop CTM (correctly) shows no pending card at
// all. Two fixes live here:
//
//   1. `routeGrantDecision` — the ONE routing call the owner-click decision route makes: it tells the
//      grantee lane (`grant.issued`) AND the requesting EM (`grant.decided`), never
//      throwing, so the route's 200 is unaffected by a routing fault (the row is committed either way).
//   2. `recentGrantsForSession` — the read the pending route folds into its reply as `recent`, so the
//      owner's card shows the last 2 h of decided grants (this EM's) under the pending ones.
//
// LEAF BY CONSTRUCTION (this file is required inline by lib/api/programs/parts/02-handle-post.js, which
// is at its 1,500-line cap): no `lib/api/*` require — the router and the core db handle are injected by
// the caller, exactly the way `lib/program/lane-hub-asks.js#hubAsksForEmSession` takes its handle.

/** The recent list's window and cap — recently decided grants on the owner's card. */
const RECENT_GRANTS_WINDOW_MS = 2 * 60 * 60 * 1000;
const RECENT_GRANTS_LIMIT = 20;

/**
 * Route BOTH deliveries for a just-decided row — `grant.issued` to the GRANTEE lane (only when
 * the row is `active`, i.e. the click activated it) and `grant.decided` to the REQUESTING EM. NEVER
 * throws: a missing producer or a producer fault is reported and the route keeps its own answer.
 * @param {object|null} router the program event router (lib/program/events#createEventRouter)
 * @param {object|null} grant the committed row (lib/program/grants.js#readGrant)
 * @returns {Promise<number[]>} the enqueued event ids ([] when there is nothing to route)
 */
async function routeGrantDecision(router, grant) {
  const ids = [];
  if (!router || typeof router !== 'object' || !grant || typeof grant !== 'object') return ids;
  const call = async (name, args) => {
    const fn = router[name];
    if (typeof fn !== 'function') return;
    try {
      const result = await fn(args);
      if (Array.isArray(result)) ids.push(...result);
    } catch (error) {
      // REPORT: a routing fault never changes the decision route's answer — the row is committed, and
      // the EM can still re-check the grant by id.
      console.error(`[programs] ${name} failed:`, (error && error.message) || error);
    }
  };
  if (grant.state === 'active') {
    await call('onGrantIssued', { programId: grant.programId, grantId: grant.id, granteeSessionId: grant.granteeSessionId });
  }
  await call('onGrantDecided', { programId: grant.programId, grantId: grant.id, requesterSessionId: grant.requestedBy });
  return ids;
}

/**
 * How the owner decided, from the row's own `attestation_json`. `owner_words` for any attestation
 * that is not a click (the EM re-requested with the owner's words — the EM learns that synchronously);
 * `phone`/`desktop`/`desktop_hub` from `attestation.client`; `other` for a row with no attestation (a
 * deny writes none) or a client this CTM does not know. PURE.
 */
function decidedViaOf(attestation) {
  if (!attestation || typeof attestation !== 'object') return 'other';
  if (attestation.kind !== 'owner_click') return 'owner_words';
  const client = attestation.client === null || attestation.client === undefined ? '' : String(attestation.client);
  if (client === 'device') return 'phone';
  if (client === 'owner-session') return 'desktop';
  // A hub-forwarded click or a desktop click forwarded by ANOTHER machine: the owner decided elsewhere.
  if (client.startsWith('hub:') || (client.startsWith('desktop:') && client.includes('@'))) return 'desktop_hub';
  if (client.startsWith('desktop:')) return 'desktop';
  return 'other';
}

/** Parse the row's `target_json`, or null. A payload that is not an object names no target. */
function parseTarget(targetJson) {
  try {
    const parsed = JSON.parse(String(targetJson == null ? '' : targetJson));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // expected: a target column that is not JSON names no target — the row is still listed
    return null;
  }
}

/**
 * This EM's RECENTLY DECIDED grants — `active`, `denied` or `consumed`, decided within the last
 * 2 h, newest first, at most 20. Read-only and NEVER throws: a caller that hands no handle (a process
 * with no program tables, a pre-split database) gets `[]`, exactly as `hubAsksForEmSession` does.
 * @param {object|null} db the core handle the program tables live on (lib/api/programs.js#coreHandle)
 * @param {string} emSessionId the EM session the card belongs to
 * @param {number} [nowMs] the window's own clock (defaults to Date.now; a test pins it)
 * @returns {Array<{id, action, target, label, state, decided_at, decided_via}>}
 */
function recentGrantsForSession(db, emSessionId, nowMs = Date.now()) {
  const session = emSessionId === null || emSessionId === undefined ? '' : String(emSessionId).trim();
  if (!session || !db || typeof db.prepare !== 'function') return [];
  const since = new Date(Number(nowMs) - RECENT_GRANTS_WINDOW_MS).toISOString();
  let rows = [];
  try {
    rows = db.prepare(
      "SELECT id, action, target_json, label, state, attestation_json, updated_at FROM program_grants "
        + "WHERE requested_by = ? AND state IN ('active', 'denied', 'consumed') AND updated_at >= ? "
        + 'ORDER BY updated_at DESC, id DESC LIMIT ?',
    ).all(session, since, RECENT_GRANTS_LIMIT);
  } catch {
    // expected: no program tables yet (a database that never ran a program) — nothing recent to show
    return [];
  }
  return (rows || []).map((row) => {
    let attestation = null;
    try {
      attestation = row.attestation_json ? JSON.parse(String(row.attestation_json)) : null;
    } catch {
      // expected: an unreadable attestation is not a click — the row still lists, via `other`
      attestation = null;
    }
    return {
      id: String(row.id),
      action: row.action == null ? '' : String(row.action),
      target: parseTarget(row.target_json),
      label: row.label == null ? null : String(row.label),
      state: row.state == null ? '' : String(row.state),
      // The click's own stamp when it has one (an `owner_words` activation does not), else the row's
      // own updated_at — the moment the state last moved, which is the decision instant for a deny too.
      decided_at: (attestation && attestation.at) ? String(attestation.at) : (row.updated_at == null ? '' : String(row.updated_at)),
      decided_via: decidedViaOf(attestation),
    };
  });
}

/**
 * The `grant.decided` producer the event router exposes as `onGrantDecided` (kept here so the
 * router's own function stays inside its size budget). ONE row to the grant's `requested_by` EM — never
 * the grantee. The payload carries the grant id ALONE; the line is rendered at drain time from the row
 * (lib/program/events-render.js#grantDecidedLine), so no producer can carry text.
 * @param {Function} enqueue the router's enqueue door
 * @returns {Promise<number[]>} the enqueued event ids ([] when the program/requester/grant is missing)
 */
async function enqueueGrantDecided(enqueue, { programId, grantId, requesterSessionId } = {}) {
  if (typeof enqueue !== 'function' || !programId || !grantId || !requesterSessionId) return [];
  const id = await enqueue({ programId, target: String(requesterSessionId), kind: 'grant.decided', payload: { grant_id: String(grantId) } });
  return id === null || id === undefined ? [] : [id];
}

module.exports = {
  enqueueGrantDecided,
  RECENT_GRANTS_WINDOW_MS,
  RECENT_GRANTS_LIMIT,
  routeGrantDecision,
  decidedViaOf,
  recentGrantsForSession,
};
