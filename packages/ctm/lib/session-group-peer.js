'use strict';

// the three
// session-group replication ops, as handlers on the EXISTING program peer transport.
//
//   group.push (WRITER -> POOL MEMBER, lib/session-group-sync.js#pushRows sends it)
//     The writer's just-changed rows (storage shape, lib/storage/session-group-store.js#rowsFor). The
//     receiver folds them in through the SAME merge every local write uses (`store.applyRemote`), and
//     answers `{applied:n}`. IT NEVER RE-SENDS ("one hop"): nothing in this module can reach the
//     transport, so an inbound push can never cause an outbound one. That is a structural promise, not
//     a flag — the module does not require lib/program/peer-transport.js at all.
//
//   group.digest (ANTI-ENTROPY, lib/session-group-sync.js#tick sends it every 60 s)
//     The caller's digest of ITS replica. The answer is `{same:true}` when this replica's own digest
//     (lib/session-group-merge.js#digestOf over `store.rows()`) is equal, and `{rows}` — THIS replica's
//     full row set — when it is not. The ANSWERER never pushes: the CALLER merges the rows it received
//     and pushes its own back, so one exchange converges both sides and neither side can start a storm.
//
//   group.close_members (THE OWNING MACHINE -> the machine that owns the members)
//     a machine cannot kill another machine's sessions, so it asks the
//     machine that owns them. This side closes each of ITS OWN live members through the very frame the
//     group close route uses — `{type:'kill', id, reason, closeRunningLanes:true}` — which is what lets
//     a program EM member close AS A UNIT (its running lanes first, the EM last). A member this machine
//     cannot close is named in `leftLanes`, never claimed closed (the `leftLanes` precedent).
//
// WHY THE CHECKS ARE HERE (the ask.* precedent, lib/program/session-ask-peer.js). The sender cannot see
// this machine's replica or its sessions, so "what do I hold", "is this session live HERE" and "may I
// close it" are answered exactly once, by the machine that knows — the same rule lib/program/
// peer-handlers.js's program.join states for adoption. Every refusal is a RESULT (`{ok:false, code}`),
// never a thrown error: the sender needs the code to type its own answer (and, for a close, to report
// the members it could not close).
//
// IDENTITY: `callCtx.machineInstanceId` is the ORIGIN machine, hub-attested (lib/program/peer-transport.js's
// RELAY IDENTITY note) — it is verified by the hub's own check before this module is reached, so a
// frame with no attested caller is refused here (`caller_not_verified`) rather than served. Nothing here
// re-derives the caller's machine, and nothing here trusts a *pushed row's* `machine` as the caller: a
// replica legitimately relays rows it learned from a third machine (full replica), so the row's
// `machine` is data, never identity.

// The digest is the SAME one the local tick computes (lib/session-group-sync.js), so "our replicas
// agree" means the same thing on both sides of the exchange; `memberKey` is the store's OWN member key,
// so "is this session a live member of this group HERE" cannot drift from the index the store builds.
const { digestOf, memberKey } = require('./session-group-merge');

/** A refusal this module raises itself — the same vocabulary lib/program/peer-transport.js maps. */
function _refusal(code, extra = {}) {
  return { ok: false, code, ...extra };
}
/** The hub-attested ORIGIN machine, or '' — never a throw (callCtx is not guaranteed to be an object). */
function callerOf(callCtx) {
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  return String(ctx.machineInstanceId || '').trim();
}

/** This machine's own instance id (the member key is always an absolute id). Never throws. */
function selfOf(deps) {
  try {
    if (typeof deps.selfInstanceId === 'function') return String(deps.selfInstanceId() || '').trim();
    if (typeof deps.selfInstanceId === 'string') return deps.selfInstanceId.trim();
  } catch {
    return ''; // REPORT: identity unavailable -> '' (the caller's own machine list still names the ids)
  }
  return '';
}

/** The replica this process writes and reads — the caller's, else the process singleton. Never throws. */
function storeOf(deps) {
  if (deps && deps.store && typeof deps.store.applyRemote === 'function') return deps.store;
  try {
    const { groupStore } = require('./session-group-stamp');
    return groupStore();
  } catch {
    return null; // expected: no core handle in this process -> the handler answers store_unavailable
  }
}

/** A bounded remote row set, in the two storage shapes the merge reads. */
const ROWS_MAX = 8192;

/**
 * The rows a `group.push` / `group.digest` answer carries, normalized to the two arrays the merge
 * reads, or null when the shape is not one this machine can merge. Non-object entries are DROPPED
 * (a hand-made op with a stray element is still mergeable), so a malformed payload degrades to "the
 * rows it could read" rather than to a refusal of the whole frame.
 * @returns {{groups: object[], members: object[]}|null}
 */
function normalizeRows(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const groups = Array.isArray(raw.groups) ? raw.groups.filter((row) => row && typeof row === 'object') : [];
  const members = Array.isArray(raw.members) ? raw.members.filter((row) => row && typeof row === 'object') : [];
  if (groups.length > ROWS_MAX || members.length > ROWS_MAX) return null;
  return { groups, members };
}

/**
 * Fold a peer's rows in. The receiver merges and NEVER re-sends — see the header.
 * @param {object} args {rows:{groups, members}}
 * @param {{machineInstanceId:string, callerSessionId:string}} callCtx the hub-attested ORIGIN
 * @returns {Promise<{ok:true, applied:number} | {ok:false, code:string}>}
 */
async function groupPushHandler(args, callCtx, deps) {
  if (!callerOf(callCtx)) return _refusal('caller_not_verified');
  const a = args && typeof args === 'object' ? args : {};
  const rows = normalizeRows(a.rows);
  if (!rows) return _refusal('invalid_request');
  const store = storeOf(deps);
  if (!store) return _refusal('store_unavailable');
  const changed = store.applyRemote(rows);
  return { ok: true, applied: Number(changed.groups.length || 0) + Number(changed.members.length || 0) };
}

/**
 * This replica's digest, or its full rows when the caller's replica differs from it.
 * @param {object} args {digest:string} the CALLER's digest of its own replica
 * @returns {Promise<{ok:true, same:true} | {ok:true, rows:{groups,members}} | {ok:false, code:string}>}
 */
async function groupDigestHandler(args, callCtx, deps) {
  if (!callerOf(callCtx)) return _refusal('caller_not_verified');
  const a = args && typeof args === 'object' ? args : {};
  const store = storeOf(deps);
  if (!store) return _refusal('store_unavailable');
  const rows = store.rows();
  const theirs = String(a.digest == null ? '' : a.digest);
  // An EMPTY or missing digest can never match: the caller named no state, so the only useful answer is
  // this replica's rows (which the caller merges — idempotently, so a spurious fetch is free).
  if (theirs && theirs === digestOf(rows.groups, rows.members)) return { ok: true, same: true };
  return { ok: true, rows };
}

/** A member entry's session id, in either spelling; '' when the entry names none. */
function memberSessionIdOf(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const raw = entry.ctmSessionId === undefined ? entry.ctm_session_id : entry.ctmSessionId;
  return String(raw == null ? '' : raw).trim();
}

/** A member entry's machine — the '' shorthand is forbidden on the wire, so an absent machine means
 *  "the machine this frame was addressed to" (this one). */
function memberMachineOf(entry, self) {
  const raw = entry && typeof entry === 'object' ? entry.machine : '';
  return String(raw == null || raw === '' ? self : raw).trim();
}

/** The local liveness verdict for one session id: the runtime session map first, its row second. */
function isLive(deps, ctmSessionId) {
  if (typeof deps.getSession === 'function') {
    try {
      if (deps.getSession(ctmSessionId)) return true;
    } catch {
      /* expected: a session map that throws falls through to the caller's own answer below */
    }
  }
  if (typeof deps.isLiveSession === 'function') {
    try {
      return !!deps.isLiveSession(ctmSessionId);
    } catch {
      return false; // expected: an unreadable liveness reader is "not live", never a throw
    }
  }
  return false;
}

/**
 * The session ids that are LIVE members of `groupId` in THIS machine's replica, read from the
 * store's own member index (`lib/storage/session-group-store.js#memberIndex`, live memberships only),
 * falling back to its wire `list()`. A store that offers neither — or one that throws — answers "no live
 * members", so a frame that names a session this replica does not hold as a member of that group closes
 * nothing (only "each other machine that owns a live member" of the closing group is asked).
 * @returns {Set<string>}
 */
function liveMemberIdsOf(store, groupId, self) {
  const ids = new Set();
  if (!store || !self) return ids;
  try {
    const index = typeof store.memberIndex === 'function' ? store.memberIndex() : null;
    if (index && typeof index.forEach === 'function') {
      // `memberKey(self, id)` is `${self}\0${id}` (lib/session-group-merge.js), so the empty-session key
      // IS this machine's prefix — no second spelling of the join can drift from the store's.
      const prefix = memberKey(self, '');
      index.forEach((entry, key) => {
        if (!entry || entry.groupId !== groupId) return;
        const text = String(key);
        if (!text.startsWith(prefix)) return;
        ids.add(text.slice(prefix.length));
      });
      return ids;
    }
    const groups = typeof store.list === 'function' ? store.list() : [];
    for (const group of groups || []) {
      if (!group || group.id !== groupId) continue;
      for (const member of group.members || []) {
        if (member && member.machine === self && member.ctmSessionId) ids.add(String(member.ctmSessionId));
      }
    }
  } catch (error) {
    // REPORT: an unreadable replica closes nothing — the caller keeps every member on its own left list.
    console.error('[session-group-peer] could not read the local replica:', (error && error.message) || error);
    return new Set();
  }
  return ids;
}

/**
 * Close THIS machine's own live members of a group, through the same frame the group
 * close route uses (server/parts/39-handle-kill.js#handleKillAsync, injected as `closeSession`).
 *
 * THE GROUP ID IS PART OF THE CONTRACT. Without it the op is "close whichever of my sessions a
 * pooled peer names": lib/hub-bridge.js lists `group.close_members` in `MACHINE_SCOPED_RELAY_OPS`, whose
 * branch skips the caller-session check and requires only an attested machine, so a peer could name a
 * session in no group, in another group, or a program EM. A frame with no group id is refused, and a
 * named session that is not a LIVE MEMBER of that group in this replica is reported as left and NOT
 * closed.
 *
 * @param {object} args {groupId:string, members:[{ctmSessionId, machine?}], closeRunning?:boolean}
 * @param {{machineInstanceId:string}} callCtx the hub-attested ORIGIN (the owner's machine)
 * @returns {Promise<{ok:true, closed:string[], leftLanes:Array<{machine:string, ctmSessionId:string}>}
 *   | {ok:false, code:string, running?:string[]}>}
 */
async function groupCloseMembersHandler(args, callCtx, deps) {
  if (!callerOf(callCtx)) return _refusal('caller_not_verified');
  const a = args && typeof args === 'object' ? args : {};
  const groupId = String(a.groupId == null ? '' : a.groupId).trim();
  if (!groupId) return _refusal('invalid_request');
  const members = Array.isArray(a.members) ? a.members.filter((entry) => entry && typeof entry === 'object') : [];
  if (!members.length) return _refusal('invalid_request');
  const closeSession = deps.closeSession;
  if (typeof closeSession !== 'function') {
    // A wiring fault, named rather than thrown: the owner's machine reports these members as left
    // rather than believing a kill it never performed.
    return _refusal('close_unavailable');
  }
  const self = selfOf(deps);
  const liveHere = liveMemberIdsOf(storeOf(deps), groupId, self);
  // Only the members THIS machine owns AND holds as a live member of THIS group are its business. A named
  // member whose `machine` is another one is reported back as left — the sender owns that leg (it
  // addresses each machine in turn) — and so is a local session this replica does not hold as a
  // live member of the group.
  const mine = [];
  const leftLanes = [];
  for (const entry of members) {
    const ctmSessionId = memberSessionIdOf(entry);
    if (!ctmSessionId) continue;
    const machine = memberMachineOf(entry, self);
    if (!self || machine !== self || !liveHere.has(ctmSessionId)) {
      leftLanes.push({ machine, ctmSessionId });
      continue;
    }
    mine.push(ctmSessionId);
  }
  const running = mine.filter((id) => isLive(deps, id));
  if (running.length && a.closeRunning !== true) return _refusal('group_members_running', { running });
  const closed = [];
  for (const sessionId of running) {
    try {
      // `ws` is null — a cascade lane and every non-socket caller has nobody to answer, and a
      // refusal here would be the wrong answer. `closeRunningLanes: true` is the ONE order for
      // the whole group: a program member closes as a unit, exactly as POST /api/session-groups/:id/close
      // closes a local one.
      // The third argument is this caller's STATIC source label for the accepted-close record
      // (a wiring that forwards only `(ws, msg)` simply keeps the default).
      await closeSession(null, { type: 'kill', id: sessionId, reason: 'session-group-close', closeRunningLanes: true },
        { source: 'peer-session-group-close' });
      closed.push(sessionId);
    } catch (error) {
      // REPORT: one member's failed teardown must not hide the ones that did close; the caller re-derives
      // the leftovers from `leftLanes`, and nothing is queued for later.
      console.error('[session-group-peer] close_members failed:', (error && error.message) || error);
    }
  }
  // Liveness is re-read AFTER the closes, so a cascade that took a lane out drops it; a member that is
  // still live (or was never live, so it was never closed) is named, never claimed.
  for (const sessionId of mine) {
    if (isLive(deps, sessionId)) leftLanes.push({ machine: self, ctmSessionId: sessionId });
  }
  return { ok: true, closed, leftLanes };
}

/**
 * The handler set lib/program/peer-handlers.js#createProgramPeerHandlers spreads into its map (the
 * ask.* precedent), so all three ops land on the program op registry and get their `relay.` forms for
 * free from lib/program/peer-transport.js#registerProgramOps.
 * @param {object} deps `store` (the replica), `closeSession` (the ONE owner close), `getSession`
 *   (this machine's liveness verdict), `selfInstanceId`
 * @returns {Record<string, Function>}
 */
function createSessionGroupPeerHandlers(deps = {}) {
  const resolved = {
    ...deps,
    getSession: typeof deps.getSession === 'function' ? deps.getSession : () => null,
  };
  return {
    'group.push': (args, callCtx) => groupPushHandler(args, callCtx, resolved),
    'group.digest': (args, callCtx) => groupDigestHandler(args, callCtx, resolved),
    'group.close_members': (args, callCtx) => groupCloseMembersHandler(args, callCtx, resolved),
  };
}

module.exports = {
  createSessionGroupPeerHandlers,
  groupPushHandler,
  groupDigestHandler,
  groupCloseMembersHandler,
  normalizeRows,
  ROWS_MAX,
};
