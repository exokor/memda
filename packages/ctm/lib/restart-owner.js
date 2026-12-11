'use strict';

// The ONE owner predicate for a restart request. A restart may be committed without asking the
// caller to confirm only when THIS function says the caller is the owner; the request's own labels
// (requester.source, X-CTM-Requester, a sessionId, the body, Sec-Fetch-*) are never proof.
//
// WHY IT EXISTS. Today `requester.source === 'ui'` is set by any caller that attaches a clientId
// query param — a label, not a credential. It replaces it with two facts the SERVER owns:
//   (a) `ownerAuthOf(req).ok` — the shared owner-auth decision (owner session, phone device token,
//       hub forward, desktop local/forward) already used by the grant card and the hub forwarder;
//   (b) a live WebSocket whose server-issued `clientId` the request names AND that
//       `classifyDoor('ws', socket.auth)` classes as `actor: 'owner'`. The id is minted by the
//       server and handed only to that socket, so a curl with a made-up clientId names no live
//       owner socket and is refused by the door guards exactly as before.
//
// A `clientId` that names no live socket, a non-owner socket (sync peer / lane bearer / application),
// a lane bearer, or a bare sessionId header is never the owner. The predicate NEVER throws: a throwing
// dependency fails CLOSED (`no_owner_proof`), so the existing guards apply rather than being skipped.

/**
 * A principal verdict for a restart request.
 * @typedef {{ owner: true, via: 'owner_ui'|'owner_phone'|'owner-session'|'device'
 *            |`hub:${string}`|'desktop-forward'|'desktop-local' }} OwnerPrincipal
 * @typedef {{ owner: false, reason: 'no_owner_proof'|'client_not_live'|'client_not_owner' }} NotOwner
 */

// The URL query param the desktop UI already sends (lib/restart-ledger.js requesterFromRequest reads
// the same one). Bounded so a hostile caller cannot make the socket scan or the ledger carry an
// unbounded string: 1..64 chars of URL-safe id alphabet, trimmed.
const CLIENT_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/**
 * The validated `clientId` query param of `req.url`, or '' when absent/malformed (treated as absent).
 * A malformed clientId is NOT a refusal signal on its own — branch (b) simply does not apply, which is
 * exactly how a caller with no clientId is handled.
 * @param {import('http').IncomingMessage} req
 * @returns {string}
 */
function readClientId(req) {
  const raw = new URL(String((req && req.url) || ''), 'http://x').searchParams.get('clientId');
  const id = String(raw == null ? '' : raw).trim();
  return CLIENT_ID_RE.test(id) ? id : '';
}

/**
 * The live WebSocket whose server-issued id is `clientId`, in the OPEN state, or null.
 * @param {{ clients?: Set<object> }|null|undefined} wss the CTM ws server (`S.wss`)
 * @param {string} clientId
 * @returns {object|null}
 */
function findLiveSocket(wss, clientId) {
  const id = String(clientId == null ? '' : clientId);
  if (!id || !wss || !wss.clients) return null;
  for (const ws of wss.clients) {
    if (ws && ws.clientId === id && ws.readyState === 1) return ws;
  }
  return null;
}

// The process's live ws server, resolved LAZILY through this binding. `lib/**` owns no server state,
// so the CTM boot (server/parts/52-restart-guard.js, the part that already calls this predicate) binds
// a THUNK here — `() => S.wss` — instead of a captured object: the boot ladder assigns `S.wss` after
// this module is first required, and a thunk reads it at CALL time. A caller may still pass `deps.wss`
// explicitly (it wins); with neither, no socket is found and the request is simply not the owner —
// the same fail-closed answer as a missing dependency. This is what lets the Memda door
// (lib/api/worktrees.js), which has no `S`, resolve the SAME sockets the CTM door does, without
// either lib module importing `server/state.js` (lint/dependency-rules.json forbids that direction).
let _liveWssResolve = null;

/**
 * Bind (or clear) the lazy resolver for the process's ws server. Called once, at CTM boot.
 * @param {(() => ({ clients?: Set<object> }|null|undefined))|null|undefined} resolve
 */
function bindLiveWebSocketServer(resolve) {
  _liveWssResolve = typeof resolve === 'function' ? resolve : null;
}

/** `deps.wss` when given, else the boot-bound thunk's value; a throwing resolver is "no ws server". */
function _resolveLiveWss(deps) {
  if (deps && deps.wss) return deps.wss;
  try {
    return _liveWssResolve ? _liveWssResolve() : null;
  } catch { /* expected: a throwing resolver means "no ws server" -- the request is not the owner */
    return null;
  }
}

/**
 * Decide whether a restart request is the owner's. Branch (a) `ownerAuthOf(req).ok`; else branch (b)
 * the request's `clientId` names a live socket this process holds and `classifyDoor('ws', socket.auth)`
 * classes as actor `owner`. Never throws (a throwing dep ⇒ `{owner:false, reason:'no_owner_proof'}`).
 *
 * @param {import('http').IncomingMessage & { ctmAuth?: object }} req
 * @param {{ ownerAuthOf?: (req) => { ok: boolean, client?: string },
 *           wss?: { clients?: Set<object> },
 *           liveSocketByClientId?: (clientId: string) => (object|null),
 *           classifyDoor?: (kind: 'ws', auth: object) => { actor: string, source: string } }} [deps]
 * @returns {OwnerPrincipal|NotOwner}
 */
function ownerRestartPrincipal(req, deps = {}) {
  try {
    // (a) the shared owner-auth decision. Required lazily so importing this module stays cheap (the
    //     owner-auth closure pulls in the owner-policy/peer-sign leaves).
    const ownerAuthOf = deps.ownerAuthOf || require('./program/owner-auth').ownerAuthOf;
    const result = ownerAuthOf(req);
    if (result && result.ok === true) return { owner: true, via: result.client };

    // (b) a live, owner-classed socket named by this request's clientId.
    const clientId = readClientId(req);
    if (!clientId) return { owner: false, reason: 'no_owner_proof' };
    const socket = deps.liveSocketByClientId
      ? deps.liveSocketByClientId(clientId)
      : findLiveSocket(_resolveLiveWss(deps), clientId);
    if (!socket) return { owner: false, reason: 'client_not_live' };
    const classifyDoor = deps.classifyDoor || require('./prompt-origin-runtime').classifyDoor;
    const door = classifyDoor('ws', socket.auth);
    if (door && door.actor === 'owner') return { owner: true, via: door.source };
    return { owner: false, reason: 'client_not_owner' };
  } catch { /* expected: a throwing dependency fails closed -- the restart guards apply, never skipped */
    return { owner: false, reason: 'no_owner_proof' };
  }
}

/**
 * The `interrupts` record an OWNER
 * restart hands back — exactly what the owner's override cleared. Always all three keys: an
 * empty array / `null` means "nothing of that kind was overridden", which is the honest answer for a
 * quiet box. Pure and never throwing, so it can be built on the committed path without risk.
 *
 * @param {{ sessions?: object[], inhibitors?: object[], backup?: object|null }} input
 * @returns {{ sessions: {id:*, label:string, why:*, why_text:string}[],
 *            inhibitors: {id:*, reason:string}[],
 *            backup: {label:*, started_at:string}|null }}
 */
function ownerInterrupts({ sessions = [], inhibitors = [], backup = null } = {}) {
  return {
    // the session guard's own blockers, named the way the 409 body already names them.
    sessions: (Array.isArray(sessions) ? sessions : []).map((entry) => ({
      id: entry && entry.id != null ? entry.id : null,
      label: (entry && entry.label) || '',
      why: (entry && entry.why) || null,
      why_text: (entry && entry.why_text) || '',
    })),
    // the covering holds the owner overrode (id + the holder's own reason, never its token).
    inhibitors: (Array.isArray(inhibitors) ? inhibitors : []).map((entry) => ({
      id: entry && entry.id != null ? entry.id : null,
      reason: entry && entry.reason != null ? String(entry.reason) : '',
    })),
    // the in-flight backup the override abandoned (label + when it started), or null.
    backup: backup && typeof backup === 'object'
      ? {
        label: backup.label == null ? null : String(backup.label),
        started_at: backup.started_at == null ? null : String(backup.started_at),
      }
      : null,
  };
}

/**
 * The `ownerOverride` field the ledger's `requested` row carries for an owner restart
 * — the ONE place the attempt's licence is attributable after the fact. Bounded by construction (ids
 * are strings; `appendRestartLedgerEntry` re-bounds the row), so it can never grow the JSONL.
 *
 * @param {{ via?: string, sessions?: unknown[], inhibitors?: unknown[], backup?: boolean }} input
 * @returns {{ via: (string|null), sessions: string[], inhibitors: string[], backup: boolean }}
 */
function ownerOverrideRecord({ via = null, sessions = [], inhibitors = [], backup = false } = {}) {
  const ids = (value) => (Array.isArray(value) ? value : []).map((entry) => String(entry));
  return {
    via: via == null ? null : String(via),
    sessions: ids(sessions),
    inhibitors: ids(inhibitors),
    backup: backup === true,
  };
}

module.exports = {
  ownerRestartPrincipal, findLiveSocket, bindLiveWebSocketServer, ownerInterrupts, ownerOverrideRecord,
};
