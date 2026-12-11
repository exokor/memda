'use strict';

// relay-socket-retirement.js — the BOX-side socket a hub tab reload leaves behind.
//
// Live bug this fixes: a hub browser tab reloads, the hub closes its old viewer link to the box
// (`closeLink`) and dials a new one, but the abandoned BOX-side socket stays open behind the
// backlog (or the 2-missed-pong reaper, worst case ~90 s) and remains the session's `_primaryWs`.
// The box then judges the reloaded tab a SECONDARY viewer and refuses every keystroke with
// `terminal-input-refused {reason: read_only}` — the composer looks frozen.
//
// The fix is MQTT-style takeover, scoped to sockets the requester provably owned:
//
//   HUB  every box `socketGeneration` this process ABANDONS after a completed hello is
//        recorded here (`ledger.retire`), and every peer `client-info` the hub sends that machine
//        names the unexpired ones (`supersedesSocketGenerations`). The hub's close is unreliable
//        end to end, so the box must be TOLD, not waited on.
//   BOX  `supersedeTargets` decides, with no side effects, which open sockets may be
//        terminated: only generations the list names, only OPEN sockets, and only sockets whose
//        peer principal is IDENTICAL to the requester's — a hub must never kill another hub's
//        socket (or the box's own local tab).
//
// Old-cleanup-may-not-have-run (Streamlit #15909) is why the box terminates rather than closes:
// `ws.terminate()` sets `readyState = CLOSING` synchronously (ws 8.22.0
// node_modules/ws/lib/websocket.js:513-516), so `_isSecondaryViewer` (which requires
// `p.readyState === 1`) is already false for the very next message on the new socket.

const RETIRE_TTL_MS = 120000;
// The peer principal comes from the
// ONE relay-peer predicate, never from a local auth.source comparison. lib/remote-command-context.js
// is a sink module here (it requires only lib/auth-context.js, lib/auth-rules.js, lib/owner-policy.js),
// so this adds no cycle.
const { relayPeerPrincipalKey } = require('./remote-command-context');

const RETIRE_MAX_PER_MACHINE = 32;
const SUPERSEDE_LIST_MAX = 64;

/**
 * Hub side. Pure state + an injected clock, one instance per process (module singleton below).
 *
 * `retire(machineId, boxSocketGeneration)` -> boolean: false when the machine id is empty or the
 * generation is not a positive safe integer (nothing was recorded); true otherwise.
 * `pending(machineId, { exclude })` -> number[]: the unexpired generations for that machine, newest
 * first, deduped, never `exclude`. Expired rows are dropped as they are observed.
 * `clear()`: tests only — the ledger is a module singleton.
 *
 * 120 s TTL: the box's reaper needs at most ~3 maintenance ticks x 30 s to notice the abandoned
 * socket, so past 120 s the socket is gone and the list is dead weight; the cap keeps it bounded
 * without an acknowledgement protocol.
 */
function createRetiredSocketLedger({
  now = () => Date.now(),
  ttlMs = RETIRE_TTL_MS,
  maxPerMachine = RETIRE_MAX_PER_MACHINE,
} = {}) {
  const byMachine = new Map();
  const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : RETIRE_TTL_MS;
  const cap = Number.isInteger(maxPerMachine) && maxPerMachine > 0 ? maxPerMachine : RETIRE_MAX_PER_MACHINE;

  function retire(machineId, boxSocketGeneration) {
    const id = typeof machineId === 'string' ? machineId : '';
    const generation = Number(boxSocketGeneration);
    if (!id || !Number.isSafeInteger(generation) || generation <= 0) return false;
    let entries = byMachine.get(id);
    if (!entries) {
      entries = [];
      byMachine.set(id, entries);
    }
    // Dedupe: re-retiring a generation refreshes its age and its newest-first position instead of
    // leaving two rows for one socket (the ledger is bounded by DISTINCT abandoned sockets).
    const seen = entries.findIndex((entry) => entry.generation === generation);
    if (seen !== -1) entries.splice(seen, 1);
    entries.push({ generation, at: now() });
    // Oldest evicted first: the cap is a memory bound, and the newest retirements are the ones a
    // dialing hub is about to name.
    while (entries.length > cap) entries.shift();
    return true;
  }

  function pending(machineId, { exclude = 0 } = {}) {
    const id = typeof machineId === 'string' ? machineId : '';
    if (!id) return [];
    const entries = byMachine.get(id);
    if (!entries || entries.length === 0) return [];
    const at = now();
    const live = entries.filter((entry) => at - entry.at < ttl);
    if (live.length === 0) byMachine.delete(id);
    else if (live.length !== entries.length) byMachine.set(id, live);
    const skip = Number(exclude) || 0;
    const out = [];
    for (let i = live.length - 1; i >= 0; i -= 1) {
      const generation = live[i].generation;
      if (generation === skip || out.includes(generation)) continue;
      out.push(generation);
    }
    return out;
  }

  function clear() {
    byMachine.clear();
  }

  return { retire, pending, clear };
}

/** The process-wide hub ledger. */
const ledger = createRetiredSocketLedger();

/**
 * Box side. The peer principal of a socket's auth — ONE predicate with every other box-side
 * peer branch, so nothing can
 * disagree about WHO a peer is: the peer's own `X-CTM-Sync-Peer` id when the credential names one,
 * else the token's log hash label, else no principal at all (and then nothing may be superseded).
 * Both peer credential classes are the same principal — the env `sync-peer-token` bearer and the
 * pool member dialled with the shared pool secret (`machine-pool`).
 */
function principalKey(auth) {
  return relayPeerPrincipalKey(auth);
}

/**
 * Box side. Pure decision — no side effects; the caller terminates what this returns.
 *
 * `[]` unless the requester has a peer principal AND `generations` is a non-empty array of at most
 * SUPERSEDE_LIST_MAX positive safe integers. Otherwise: every OPEN socket, other than the requester, whose
 * `socketGeneration` the list names and whose principal is the requester's.
 */
function supersedeTargets({ requester, generations, sockets } = {}) {
  if (!requester) return [];
  const requesterKey = principalKey(requester.auth);
  if (!requesterKey) return [];
  if (!Array.isArray(generations)) return [];
  if (generations.length === 0 || generations.length > SUPERSEDE_LIST_MAX) return [];
  const listed = new Set();
  for (const entry of generations) {
    if (!Number.isSafeInteger(entry) || entry <= 0) return [];
    listed.add(entry);
  }
  const targets = [];
  if (!sockets || typeof sockets[Symbol.iterator] !== 'function') return targets;
  for (const socket of sockets) {
    if (!socket || socket === requester) continue;
    if (socket.readyState !== 1) continue;
    const generation = Number(socket.socketGeneration);
    if (!Number.isSafeInteger(generation) || !listed.has(generation)) continue;
    if (principalKey(socket.auth) !== requesterKey) continue;
    targets.push(socket);
  }
  return targets;
}

/**
 * Box side. The imperative half of `supersedeTargets`, kept here rather than in a split
 * `server/` file so the whole mechanism — decision AND effect — is one unsplit lib module (repo
 * convention since the server.js split: every top-level statement in a split server file keeps its
 * exact line count, so new logic lives in unsplit lib/ files; see the comment in lib/ws/misc.js).
 *
 * Called from the `client-info` handler BEFORE `handleClientInfo`, so the abandoned socket is
 * already `CLOSING` (ws `terminate()` sets `readyState = 2` synchronously) by the time
 * `handleClientInfo` asks whether this new socket is a secondary viewer: the reloaded tab is judged
 * against the sockets that are actually still there, not the one it replaced.
 *
 * `sessions` / `sockets` may be null (nothing to iterate); the caller's `recordSessionDiagnostic`
 * and `terminate` come from configure() and are always functions.
 */
// call-site helper for lib/remote-machine-link.js closeLink and _forceReconnect (that file sits
// at its 1500-line cap, so the rationale lives here): the hello'd box socket a link is ABANDONING is
// retired before its reference is lost, so the next dial's client-info names it and the box
// terminates it instead of keeping it as the primary viewer -- its close frame may never arrive
// (live: stuck behind a tunnel backlog). A link that never completed a hello
// (boxSocketGeneration 0) retires nothing. _onSocketGone does NOT call this: the box closed that
// socket, so nothing was abandoned.
function retireLinkSocket(link) {
  if (!link || !(Number(link.boxSocketGeneration) > 0)) return false;
  return ledger.retire(link.machineInstanceId, link.boxSocketGeneration);
}

// call-site helper for lib/remote-machine-link.js _onHello: the peerClientInfoFrame options that
// name every socket this hub abandoned for this machine (never the one it is dialing on now), newest
// first -- idempotent at the box and re-sent on every hello until the TTL expires.
function clientInfoSupersedeOptions(link) {
  return { supersedesSocketGenerations: ledger.pending(link.machineInstanceId, { exclude: link.boxSocketGeneration }) };
}

function supersedeOnClientInfo({
  requester, msg, sessions, sockets, recordSessionDiagnostic, terminate,
} = {}) {
  const targets = supersedeTargets({
    requester,
    generations: msg && msg.supersedesSocketGenerations,
    sockets,
  });
  if (targets.length === 0) return targets;
  const iterable = sessions && typeof sessions[Symbol.iterator] === 'function' ? sessions : null;
  for (const target of targets) {
    if (iterable) {
      for (const [sessionId, session] of iterable) {
        if (!session || !Array.isArray(session.clients) || !session.clients.includes(target)) continue;
        recordSessionDiagnostic(sessionId, 'relay-socket-superseded', {
          socketGeneration: Number(target.socketGeneration) || 0,
          clientId: String(target.clientId || '').slice(0, 12),
          wasPrimary: session._primaryWs === target,
          byClientId: String((requester && requester.clientId) || '').slice(0, 12),
        });
      }
    }
    terminate(target);
  }
  return targets;
}

module.exports = {
  RETIRE_TTL_MS,
  RETIRE_MAX_PER_MACHINE,
  SUPERSEDE_LIST_MAX,
  createRetiredSocketLedger,
  ledger,
  principalKey,
  clientInfoSupersedeOptions,
  retireLinkSocket,
  supersedeOnClientInfo,
  supersedeTargets,
};
