'use strict';

// The HUB-side
// READ ops a box asks for over the lane (lib/hub-bridge.js `handleRequest`).
//
//   session.context  resolve ONE session id ANYWHERE in the pool and answer with it — the hub order
//                    of lib/session-context-locator.js (local -> directory owner -> parallel probe),
//                    minus the calling machine, which already read locally.
//   session.read     the same resolution, projected for a reader: role/at/kind/text only.
//
// The resolver is lib/session-context-locator.js; its LOCAL leg is INJECTED
// (`deps.readSessionContext`) and in production is the SAME off-thread read-pool runner
// `/api/ctm/session-memory/context` uses, so a full session-context read (multiple FTS/LIKE scans +
// a JSON.parse of matched conversations) never runs on the hub's main loop for a remote caller.
// An optional `machine` target is ACCEPTED AND IGNORED here — target selection is not this op's.
//
// Every refusal is a NAMED code (`session_ref_invalid`, `session_on_caller`, `session_not_found`,
// `session_read_unavailable`) carried on the thrown error's `code`, which lib/hub-bridge.js maps into
// the error frame. The old `session_on_other_machine` is GONE: a session that lives on another
// machine is now forwarded to, not refused.

// The SAME identity parser the search box uses (a hub link's `#session=<id>` / `review=<id>` / bare
// uuid), so a ref that the UI accepts is a ref this op accepts — including URL-encoded variants.
const SessionSearchUtils = require('../public/js/session-search-utils');

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The chrome-door host signal.
// Read through the canonical flag module, never raw `process.env` (tools/flag-lint.js ratchet).
const { strFlag } = require('./env-flags');
// The remote `exec` op's shell choice comes
// from the one seam — POSIX keeps the login shell, win32 runs PowerShell.
const { userCommandInvocation } = require('@memda/shared/platform/shell.js');
// The durable old->new id graph, so
// a caller under its CURRENT id still matches an owner the directory recorded under the machine's
// PROVEN earlier id. A leaf — no cycle.
const { canonicalMachineId } = require('./machine-identity-continuity');

// The target side of `fs.put` lives
// in its own module — this file is 1000 lines and the op is a self-contained write path.
const { createFsPutOp } = require('./hub-bridge-put-op');
// The liveness rule a directory hit carries
// lives with the box-side resolver, so the hub op and the box that asks it cannot disagree.
const { mirrorOwnerStatus } = require('./program/session-owner');
// The typed state read lives
// in its own module for the same reason `fs.put` does — this file is 1,010 lines.
const { createMachineStateOp } = require('./hub-bridge-state-op');
// The typed
// read-only diagnostics snapshot, in its own module for the same reason `machine.state` is.
const { createMachineDiagnosticsOp } = require('./hub-bridge-diagnostics-op');
// The population
// read-through / interest ops live in their own module too. Re-exported here so the family's
// composition surface (`registerSessionOps` / `registerHostOps` / `registerMcpOps` / `registerRelayOps`)
// has its sibling in one place; the ops themselves are registered on the lane by lib/hub-bridge.js
// itself (they are what a BOX asks its hub, and every process already loads that module).
const { registerPopulationOps } = require('./hub-bridge-population-ops');
// The tool-list poll counter `mcp.list` feeds instead of writing an audit row. Required
// here rather than reached through lib/hub-bridge-access.js: the store that module holds is private to
// it, and the counter is process-wide state in the store module (see its `countPoll` comment).
const { countPoll } = require('./hub-bridge-audit-store');
// The hub relay factory + its registration live in
// lib/hub-bridge-relay-ops.js — split out to keep this file under its 1500-line cap. They are
// re-exported below under their old names, WRAPPED so that THIS module — which already reaches the DB
// stack — injects the production forward leg (`remote-machine-proxy.forwardMachineHttp`) for every
// caller. The relay module itself carries NO require of the proxy: a test that
// drives a relay op no longer pulls db.js + its regex-scan-bound.js closure in through it. A
// caller-supplied `forward` still wins.
const relayOps = require('./hub-bridge-relay-ops');
const { RELAY_EXEC_TIMEOUT_MAX_MS, RELAY_DEFAULT_TIMEOUT_MS, RELAY_TIMEOUT_SLACK_MS } = relayOps;

/** The production forward leg: the peer HTTP proxy to the target's own relay route. Required LAZILY
 *  (the proxy is a boot-time singleton and this file is loaded before it exists). */
function _relayForward(request) {
  return require('./remote-machine-proxy').forwardMachineHttp(request);
}

/** The relay op factory, with the production forward leg supplied by default. */
function createRelayOp(innerOp, tier, deps = {}) {
  return relayOps.createRelayOp(innerOp, tier, { forward: _relayForward, ...deps });
}

/** Register the relay ops on a hub bridge, with the production forward leg supplied
 *  by default (`server/init/13.js` calls this with `{}`, and `lib/program/peer-transport.js` builds its
 *  `relay.<programOp>` forms through `createRelayOp` above). */
function registerRelayOps(hubBridge, deps = {}) {
  return relayOps.registerRelayOps(hubBridge, { forward: _relayForward, ...deps });
}

const DEFAULT_MAX_MESSAGES = 40;
const MAX_MESSAGES = 200;
// The byte ceiling a session read asks the resolver for — HALF the bridge lane's
// own 1 MiB RESULT_MAX_BYTES (lib/hub-bridge.js), so an answer can never be truncated in flight.
const SESSION_CONTEXT_BYTE_LIMIT = 512 * 1024;
// The pool-search args a box may ask for. `limit` is the RESULT-ROW budget the hub
// merges into; the deadline bounds the off-thread read the hub runs on the caller's behalf.
const SESSION_SEARCH_DEFAULT_LIMIT = 10;
const SESSION_SEARCH_MAX_LIMIT = 50;
const SESSION_SEARCH_TIMEOUT_MS = 20000;
// A ref with no full uuid whose first
// token is >= 8 lowercase hex chars, within uuid shape, is a PREFIX over the LISTED sessions.
// `SESSION_NEAR_LIMIT` bounds both the ambiguity candidates and the near-miss list a not-found
// reply names (the `near`/`candidates` cap).
const SESSION_NEAR_LIMIT = 5;
// uuid-shaped lowercase hex, `-` only at group boundaries: 8 hex, then up to 3 more `-` groups the
// LAST of which may run to 12 hex. A full 36-char uuid never reaches this test (parseSessionIdentityQuery
// matches it first, exact), so this is the prefix/dangling-group shape.
const SESSION_PREFIX_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}){0,3}(?:-[0-9a-f]{0,12})?$/;

// The host ops a
// GRANTED box session asks the hub to run — `fs.read`, `fs.list` (tier `read`) and `exec` (tier
// `exec`). The op bounds them the same way the lane bounds everything: <= 1 MiB of file, <= 2000
// directory entries, <= 16 KiB of command, <= 256 KiB of each output stream, <= 120 s of wall clock.
// Deliberately NO command denylist (an anti-goal): the boundary is the user's GRANT, not a
// string filter.
const FS_READ_CAP_BYTES = 1024 * 1024;
const FS_READ_DEFAULT_LIMIT = 2000;
const FS_READ_MAX_LIMIT = 2000;
const FS_LIST_MAX_ENTRIES = 2000;
const EXEC_MAX_COMMAND_BYTES = 16 * 1024;
const EXEC_DEFAULT_TIMEOUT_MS = 30000;
const EXEC_MAX_TIMEOUT_MS = 120000;
const EXEC_OUTPUT_CAP_BYTES = 256 * 1024;
const EXEC_KILL_GRACE_MS = 1000;
// A box-requested command runs as the hub USER, not as the hub's CTM: CTM's own runtime env (the
// peer token, the Memda bearer, CTM_PORT/CTM_DATA_DIR that would make a nested `ctm`/`land` call
// speak as this server) is not handed to it. The user's login shell (`-lc`) still sets up PATH etc.
const EXEC_ENV_DROP_RE = /^(CTM_|MEMDA_)/;

// SEC (review finding: `fs.read`/`fs.list` accept ANY host path and `exec` runs as the CTM process
// user — intentional capabilities, but full host access). The ONE plain-language name the approval
// surfaces show for such a grant is DEFINED in the ask-text leaf lib/owner-ask-titles.js — the same
// leaf this module's asks already share their title spelling with — and re-exported here so the op
// definitions below and their consumers read from one source. Importing that leaf (rather than the
// reverse) is deliberate: lib/owner-asks.js renders the ask text and must derive the same line WITHOUT
// pulling THIS module's whole import closure into its reach set (lint/test-reach-baseline.json).
const {
  FULL_HOST_ACCESS_LABEL,
  FULL_HOST_ACCESS_DETAIL,
  fullHostAccessNotice,
} = require('./owner-ask-titles');

/** process.env minus CTM's own runtime keys (EXEC_ENV_DROP_RE). Pure. */
function execChildEnv(parentEnv = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(parentEnv || {})) {
    if (!EXEC_ENV_DROP_RE.test(key)) out[key] = value;
  }
  return out;
}

/**
 * The `exec` child env, plus the
 * calling machine/session attribution a restart the command triggers must carry. `restart-ctm.sh`
 * uses `$CTM_RESTART_REQUESTER` verbatim in the requester header, so an agent-triggered restart on a
 * remote box is attributable to the caller, not to the hub's own shell. The caller's own value wins;
 * otherwise the op's call context names the remote caller.
 *
 * A LOCAL exec (no caller machine and no caller session) has nothing to attribute, so the env is left
 * EXACTLY as execChildEnv built it -- the hygiene contract that a plain exec's child sees no
 * extra CTM key (tests/hub-bridge-ops.test.js pins the byte-for-byte env). Pure.
 */
function execChildEnvWithRequester(parentEnv = process.env, callCtx = null) {
  const out = execChildEnv(parentEnv);
  const inherited = String((parentEnv && parentEnv.CTM_RESTART_REQUESTER) || '').trim();
  const machine = callCtx && callCtx.machineInstanceId ? String(callCtx.machineInstanceId).slice(0, 120) : '';
  const session = callCtx && callCtx.callerSessionId ? String(callCtx.callerSessionId).slice(0, 120) : '';
  if (inherited) out.CTM_RESTART_REQUESTER = inherited;
  else if (machine || session) out.CTM_RESTART_REQUESTER = ['remote-exec', machine ? `from=${machine}` : '', session ? `session=${session}` : ''].filter(Boolean).join(' ');
  return out;
}

/** Clamp a possibly-junk numeric arg into [min, max] with `fallback` for a non-number. */
function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** `*` / `?` name glob -> predicate, or null for "match everything". Deliberately not a path glob. */
function compileNameGlob(glob) {
  const raw = String(glob == null ? '' : glob);
  if (!raw) return null;
  const escaped = raw.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  const re = new RegExp(`^${escaped}$`);
  return (name) => re.test(name);
}

/** dirent -> the wire's three-value type, then its size (lstat for a link, so a dangling one still works). */
async function _entrySize(fullPath, dirent) {
  try {
    const stat = dirent.isSymbolicLink() ? await fs.promises.lstat(fullPath) : await fs.promises.stat(fullPath);
    return Number(stat.size) || 0;
  } catch {
    // REPORT via 0: an entry that vanished or is unreadable between readdir and stat keeps its row.
    return 0;
  }
}


/** A refusal as the lane speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Clamp `max_messages`: default 40, hard max 200. A missing/blank/non-numeric value is the
 * default; a numeric value is truncated to a whole number and pinned into [1, 200].
 */
function clampMaxMessages(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_MESSAGES;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_MAX_MESSAGES;
  return Math.min(MAX_MESSAGES, Math.max(1, Math.trunc(n)));
}

/**
 * The byte count of a message whose payload was NOT persisted (an over-cap envelope carries
 * `payload.raw_bytes` — packages/agent/memory/session-context-page.js `oversizedEnvelope`; the paged/
 * grouped variants carry `raw_bytes_at_least`). 0 when the envelope has neither, so the box
 * always reads a number.
 */
function omittedByteCount(message) {
  const payload = message && typeof message.payload === 'object' && message.payload ? message.payload : {};
  for (const key of ['raw_bytes', 'raw_bytes_at_least']) {
    const raw = payload[key];
    if (raw === undefined || raw === null) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  }
  const direct = Number(message && message.bytes);
  return Number.isFinite(direct) && direct >= 0 ? Math.trunc(direct) : 0;
}

/**
 * The message projection the box gets: role/time/kind/text, nothing else crosses the lane.
 * Two deliberate drops:
 *   - `kind: 'reasoning_hidden'` rows are stored with EMPTY text by design (a hidden/encrypted
 *     reasoning placeholder — conversation-store-v2 admits `text: ''` only for this kind), so
 *     every one of them was a `text: ''` row crowding the caller's message budget.
 *   - a row whose content was not persisted (the over-cap envelope: no string `content`, an
 *     `omitted: true` marker, and a byte count) is reported as `{ omitted: true, bytes }` rather
 *     than an empty `text`. It stays in the projection (it IS a real turn) but says so.
 * `max_messages` counts KEPT messages, so hidden rows never consume the budget.
 */
function projectMessages(context, { query, maxMessages }) {
  const raw = Array.isArray(context && context.messages) ? context.messages : [];
  const needle = String(query || '').trim().toLowerCase();
  const kept = [];
  for (const message of raw) {
    if (!message || typeof message !== 'object') continue;
    if (message.kind === 'reasoning_hidden') continue; // stored empty by design; never projected
    const role = String(message.role || '');
    const at = message.timestamp || message.created_at || '';
    const kind = typeof message.kind === 'string' ? message.kind : '';
    const omitted = message.omitted === true || typeof message.content !== 'string';
    if (needle) {
      // A row with no persisted text cannot contain the needle — same outcome the old
      // `text.toLowerCase().includes(needle)` had for it, without claiming it is empty content.
      if (omitted) continue;
      if (!message.content.toLowerCase().includes(needle)) continue;
    }
    kept.push(omitted
      ? { role, at, kind, omitted: true, bytes: omittedByteCount(message) }
      : { role, at, kind, text: message.content });
  }
  // Newest LAST (orderMessages already sorts ascending; the slice keeps the tail = the newest).
  const dropped = Math.max(0, kept.length - maxMessages);
  return {
    messages: kept.slice(kept.length - Math.min(kept.length, maxMessages)),
    truncated: dropped > 0
      || Boolean(context && context.has_more)
      || Boolean(context && context.truncated_reason),
  };
}

/** The listed-session prefix finder (lib/remote-machine-catalog.js), injectable through the op deps. */
function _findSessionsByPrefix(deps) {
  if (deps && typeof deps.findSessionsByPrefix === 'function') return deps.findSessionsByPrefix;
  // Lazy: a unit test that never resolves a PREFIX never loads the catalog module (and never its
  // registry/env-flags requires). Production passes the op's own deps through, so a host can inject
  // `localSessions`/`registry` the same way it injects every other catalog dependency.
  return (prefix, options) => require('./remote-machine-catalog').findListedSessionsByIdPrefix(prefix, options, deps);
}

/** One candidate, as both the ambiguity and the near-miss message name it: `<id> '<title>' on <machine>`. */
function _formatSessionCandidate(row) {
  const machine = String((row && row.machineName) || '') || 'this machine';
  return `${String((row && row.id) || '')} '${String((row && row.title) || '')}' on ${machine}`;
}

/** The <= SESSION_NEAR_LIMIT listed sessions sharing `sessionId`'s first 8 hex chars, minus itself. */
function _nearSessionRefs(sessionId, deps) {
  try {
    const hits = _findSessionsByPrefix(deps)(String(sessionId || '').slice(0, 8), { limit: SESSION_NEAR_LIMIT + 1 }) || [];
    return hits.filter((row) => row && row.id && row.id !== sessionId).slice(0, SESSION_NEAR_LIMIT);
  } catch {
    // expected: a catalog fault must never replace the caller's own not-found refusal with its error
    return [];
  }
}

/**
 * `args.ref` -> `{ sessionId, via }`, or the named refusal the lane speaks.
 *
 *   exact   a full uuid ANYWHERE in the ref — the SAME parser the search box uses (a hub link's
 *           `#session=<id>` / `review=<id>` / bare uuid), so a ref the UI accepts this op accepts.
 *   prefix  no full uuid, but `ref.trim().toLowerCase()` is uuid-shaped hex (>= 8 chars) — resolved
 *           over the LISTED sessions (this hub's own + every box's live catalog): exactly one hit
 *           wins; two or more is `session_ref_ambiguous`, naming up to SESSION_NEAR_LIMIT candidates;
 *           none is `session_not_found`.
 *
 * Anything else keeps the unchanged `session_ref_invalid` text.
 *
 * @returns {{sessionId: string, via: 'exact'|'prefix'}}
 */
function resolveSessionRef(ref, deps = {}) {
  const parsed = SessionSearchUtils.parseSessionIdentityQuery(typeof ref === 'string' ? ref : '');
  const exact = parsed.sessionIds.length ? parsed.sessionIds[0] : '';
  if (exact) return { sessionId: exact, via: 'exact' };
  const norm = String(ref == null ? '' : ref).trim().toLowerCase();
  if (SESSION_PREFIX_RE.test(norm)) {
    const hits = _findSessionsByPrefix(deps)(norm, { limit: SESSION_NEAR_LIMIT + 1 }) || [];
    if (hits.length === 1) return { sessionId: hits[0].id, via: 'prefix' };
    if (hits.length >= 2) {
      const candidates = hits.slice(0, SESSION_NEAR_LIMIT).map(_formatSessionCandidate).join('; ');
      throw _namedError('session_ref_ambiguous', `session ref '${norm}' matches ${hits.length} listed sessions: ${candidates}`);
    }
    throw _namedError('session_not_found', `no listed session starts with '${norm}'`);
  }
  throw _namedError('session_ref_invalid', 'ref must name a session id (a bare id, review=<id>, or a URL containing one)');
}

/** Back-compat alias: the id alone, for a caller that does not care how it resolved. */
function parseSessionRef(ref) {
  return resolveSessionRef(ref).sessionId;
}

/** The frame's caller machine (lib/hub-bridge.js `callCtx.machineInstanceId`), '' when unknown. */
function callerMachineId(callCtx) {
  return String((callCtx && callCtx.machineInstanceId) || '');
}

/**
 * Is `sessionId` owned by the CALLING machine, per the directory? The caller already
 * read locally, so a hub round-trip would only mirror its own miss back at it. An ownership resolver
 * fault is REPORTED as "not the caller" — the resolver below then names its own outcome.
 */
function ownerIsCaller(sessionId, deps, caller) {
  if (!caller) return false;
  try {
    const located = require('./session-context-locator').locateSessionOwner(sessionId, deps);
    if (located.owner !== 'machine') return false;
    // Compare the two ids under their CURRENT ids — the caller may present the machine's
    // new id while the directory still records the owner under its proven earlier one (or the reverse).
    // With no proof recorded canonicalMachineId(id) is id, so this is plain equality as before.
    return canonicalMachineId(String(located.machine.instanceId || '')) === canonicalMachineId(String(caller));
  } catch {
    return false; // REPORT: the directory could not speak -> never claim the caller owns it
  }
}

/** A reader that could not run is a NAMED refusal, never "no such session". */
function readLocalThrough(readSessionContext, args) {
  return Promise.resolve(readSessionContext(args)).then((local) => {
    if (local && typeof local === 'object' && local.ok === false) {
      throw _namedError(
        'session_read_unavailable',
        `the hub session reader failed for ${args.session_id}: ${local.reason || 'unknown'}`,
      );
    }
    return local;
  });
}

/**
 * The ONE resolver call both session ops make: the hub order with the caller's machine
 * excluded from the probe, read locally through the injected reader. Resolves to the context body +
 * `location`, a `found:false` + `searched` miss, or `null` when the local read was deferred.
 * `deps` rides through to lib/session-context-locator.js, so a host (or a test) can inject
 * `forward` / `machineRows` / `localIdentity` alongside the reader.
 */
function resolveSession(sessionId, args, callCtx, deps) {
  const readSessionContext = deps.readSessionContext;
  if (typeof readSessionContext !== 'function') {
    throw _namedError('session_read_unavailable', 'no session reader is configured on this hub');
  }
  return require('./session-context-locator').readSessionContextAnywhere(
    {
      args: {
        session_id: sessionId,
        turn_limit: args.turn_limit,
        byte_limit: clampInt(args.byte_limit, SESSION_CONTEXT_BYTE_LIMIT, 1024, SESSION_CONTEXT_BYTE_LIMIT),
        cursor: args.cursor,
        direction: args.direction,
        format: 'messages',
        projection: 'envelope',
        scope: 'pool',
      },
      excludeMachineId: callerMachineId(callCtx),
    },
    { ...deps, readLocal: (localArgs) => readLocalThrough(readSessionContext, localArgs) },
  );
}

/** A null resolver result is "the reader never answered" — never "no such session". */
function assertResolverAnswered(result, sessionId) {
  if (result == null) {
    throw _namedError('session_read_unavailable', `the hub session reader did not answer for ${sessionId}`);
  }
  return result;
}

/** A caller that owns the ref gets its own machine named back, never a wasted probe. */
function callerMissEnvelope(caller) {
  return {
    ok: true, found: false, sessions: [], messages: [], searched: [{ machine_id: caller, machine_name: '', status: 'caller' }],
  };
}

/**
 * `session.context` — resolve ONE session id anywhere in the pool and answer with the
 * resolver's body (`location`, or `found:false` + `searched`).
 */
function createSessionContextOp(deps = {}) {
  return {
    tier: 'none',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const { sessionId } = resolveSessionRef(args.ref, deps);
      const caller = callerMachineId(callCtx);
      if (ownerIsCaller(sessionId, deps, caller)) return callerMissEnvelope(caller);
      return assertResolverAnswered(await resolveSession(sessionId, args, callCtx, deps), sessionId);
    },
  };
}

/**
 * `session.read` — the SAME resolver, projected for a reader: role/at/kind/text
 * only, `machine` = the machine that answered (`location.machine_name`). A not-found-anywhere read
 * names every `searched` machine in its message.
 */
function createSessionReadOp(deps = {}) {
  return {
    tier: 'none',
    // `args.machine` is deliberately unread: the bridge owns cross-machine targeting.
    // `callCtx` is the frame context lib/hub-bridge.js passes as the SECOND argument
    // ({ machineInstanceId, callerSessionId, … }).
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const { sessionId } = resolveSessionRef(args.ref, deps);
      const caller = callerMachineId(callCtx);
      // The caller IS that machine: the row is on the caller's own disk, so a hub round-trip is the
      // wrong tool — name that outcome instead.
      if (ownerIsCaller(sessionId, deps, caller)) {
        throw _namedError('session_on_caller', `session ${sessionId} lives on the calling machine; read it locally with memda_get_session`);
      }
      const context = assertResolverAnswered(await resolveSession(sessionId, args, callCtx, deps), sessionId);
      const sessions = Array.isArray(context.sessions) ? context.sessions : [];
      if (!sessions.length) throw _namedError('session_not_found', _notFoundMessage(sessionId, context, deps));
      const summary = sessions[0] || {};
      const projected = projectMessages(context, { query: args.query, maxMessages: clampMaxMessages(args.max_messages) });
      return {
        session: {
          id: String(summary.ctm_session_id || summary.session_id || sessionId),
          title: String(summary.title || ''),
          agent: String(summary.provider || ''),
          cwd: String(summary.cwd || ''),
          machine: String((context.location && context.location.machine_name) || ''),
        },
        messages: projected.messages,
        truncated: projected.truncated,
      };
    },
  };
}

/**
 * A miss names every machine that was asked and what each answered: it ALSO names
 * near-misses — the listed sessions sharing the ref's first 8 hex chars — so a one-character typo
 * arrives with its candidate. With no near-miss the message is byte-identical to before.
 */
function _notFoundMessage(sessionId, context, deps = {}) {
  const searched = Array.isArray(context && context.searched) ? context.searched : [];
  const named = searched
    .map((entry) => `${String(entry.machine_name || entry.machine_id || 'unknown')} (${String(entry.status || '')})`)
    .join(', ');
  const base = `no session ${sessionId} on ${named || 'any machine in this pool'}`;
  const near = _nearSessionRefs(sessionId, deps);
  if (!near.length) return base;
  return `${base} — did you mean: ${near.map(_formatSessionCandidate).join('; ')}`;
}

/**
 * `session.search` — pool search, asked by a box over the lane. The hub runs its OWN
 * search (local + one `scope=local` GET per dialable member) and answers the RRF-merged rows with a
 * per-machine `machines` list. `excludeMachineId` is the CALLER's machine: it already searched
 * locally, so the hub never dials it back.
 */
function createSessionSearchOp(deps = {}) {
  return {
    tier: 'none',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const searchSessions = typeof deps.searchSessions === 'function' ? deps.searchSessions : defaultSearchSessions;
      const result = await require('./session-context-locator').searchSessionsAnywhere(
        {
          query: String(args.query == null ? '' : args.query),
          limit: clampInt(args.limit, SESSION_SEARCH_DEFAULT_LIMIT, 1, SESSION_SEARCH_MAX_LIMIT),
          excludeMachineId: callerMachineId(callCtx),
          scope: 'pool',
        },
        { ...deps, searchLocal: (localArgs) => readSearchThrough(searchSessions, localArgs) },
      );
      // A searcher that never answered is a NAMED refusal, never "nothing matched".
      if (result == null) throw _namedError('session_search_unavailable', 'the hub session search did not answer');
      return result;
    },
  };
}

/**
 * The hub-side owner op's dependencies, with production defaults resolved LAZILY (this module is
 * required by server.js at boot, before server-state / the catalog exist — an eager require would just
 * move the load-order problem). Every dep is injectable, so a unit test never opens a DB or a socket.
 */
function _ownerDeps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return {
    // The identity the session ops already name (`localIdentity` — the SAME reader
    // lib/session-context-locator.js stamps on a `location`), so `machine_id` here is the string the
    // box's resolver compares against its own `selfInstanceId()`.
    selfIdentity: typeof d.localIdentity === 'function'
      ? d.localIdentity
      : () => require('./session-context-locator').productionLocalIdentity(),
    // "self": THIS hub's own sessions map. server-state.js is the ONE accessor for it (the
    // relay-hijack rule: a session this instance holds is never a mirror).
    localSession: typeof d.localSession === 'function'
      ? d.localSession
      : (id) => require('../server-state').getSession(id),
    // The union the relay/context ops already read: forwarded creates > live catalog > sync mirror.
    getMirrorSessionMachine: typeof d.getMirrorSessionMachine === 'function'
      ? d.getMirrorSessionMachine
      : (id) => require('./remote-machine-catalog').getMirrorSessionMachine(id),
    // The catalog row a machine listed for this session — the liveness verdict readable without
    // waking it. lib/program/peer-handlers.js#mirrorRowFor is the same read, INLINED here because this
    // module is required by lib/program/peer-transport.js: reaching back into lib/program closes a
    // require cycle (tools/dependency-lint.js, ceiling 0).
    mirrorRowFor: typeof d.mirrorRowFor === 'function' ? d.mirrorRowFor : _catalogRowFor,
  };
}

/** The catalog row a machine listed for one session, or null. Never throws. */
function _catalogRowFor(machineInstanceId, ctmSessionId) {
  try {
    const entry = require('./remote-machine-catalog').catalogFor(machineInstanceId);
    const row = entry && entry.byId ? entry.byId.get(String(ctmSessionId)) : null;
    return row || null;
  } catch {
    return null; // expected: no catalog for that machine -> the session is not proven live
  }
}

/**
 * "self": is `id` one of THIS hub's own sessions, and is it live? The flat status spellings are
 * read first ('exited'/'closed', which an un-runtimed row carries), then the repo's ONE status
 * projection (lib/session-status.js) so 'parked'/'exited' are never re-spelled here.
 * A reader with no session — or one that throws — is "not a local session" (REPORT).
 * @returns {{status: 'live'|'exited'}|null}
 */
function _hubOwnSession(id, d) {
  let session = null;
  try {
    session = d.localSession(id) || null;
  } catch (error) {
    // REPORT: an unreadable sessions map is not proof of anything; the directory answer below stands.
    console.warn(`[hub-bridge] localSession(${id}) failed: ${error && error.message ? error.message : error}`);
    return null;
  }
  if (!session || typeof session !== 'object') return null;
  const flat = String(session.status == null ? '' : session.status).toLowerCase();
  if (flat === 'exited' || flat === 'closed') return { status: 'exited' };
  let phase = '';
  try {
    phase = String(require('./session-status').projectSessionStatus(session).phase || '');
  } catch {
    phase = ''; // expected: an unprojectable session object is not proof of an exit
  }
  return { status: phase === 'exited' ? 'exited' : 'live' };
}

/**
 * `session.owner` —
 * "WHERE does this session run, and is it live?", answered from the hub's OWN directory only. A box
 * whose catalog holds no sibling-box session asks this op; the hub never forwards a frame and never
 * wakes a machine, so one answer costs one read.
 *
 * args:   { session_id } — a bare id, or any ref `resolveSessionRef` reduces (a `#session=<id>` URL).
 * result: { found:false }
 *       | { found:true, machine_id, machine_name, status:'live'|'parked'|'exited', source }
 *   source 'self'        a session in THIS hub's own sessions map (status from its own lifecycle).
 *   source 'create'      the hub forwarded a create for it (the newest knowledge).
 *   source 'catalog'     it is in a machine's live catalog list.
 *   source 'sync-mirror' it is only in the at-rest mirror -> 'parked'.
 *   The three mirror sources map through lib/program/session-owner.js#mirrorOwnerStatus.
 *
 * tier 'none' (a read), and deliberately NOT in lib/hub-bridge.js's RELAYABLE_OPS: it is asked OF the
 * hub itself, never forwarded to another machine.
 */
function createSessionOwnerOp(deps = {}) {
  const d = _ownerDeps(deps);
  return {
    tier: 'none',
    run: async (rawArgs) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const { sessionId } = resolveSessionRef(args.session_id, deps);

      // A session this hub holds wins outright — no directory read, no ownership to argue about.
      const own = _hubOwnSession(sessionId, d);
      if (own) {
        const self = d.selfIdentity() || {};
        return {
          found: true,
          machine_id: String(self.instanceId || ''),
          machine_name: String(self.displayName || ''),
          status: own.status,
          source: 'self',
        };
      }

      const mirror = d.getMirrorSessionMachine(sessionId);
      if (!mirror || !mirror.machineInstanceId) return { found: false };
      const machineId = String(mirror.machineInstanceId);
      return {
        found: true,
        machine_id: machineId,
        machine_name: String(mirror.machineName || ''),
        status: mirrorOwnerStatus({ source: mirror.source, row: d.mirrorRowFor(machineId, sessionId) }),
        source: String(mirror.source || 'catalog'),
      };
    },
  };
}

/**
 * Production search leg: the SAME off-thread read-pool op `/api/ctm/session-memory/search`
 * runs (server.js `_runCtmSessionMemoryOffThread('ctmSessionMemorySearch', …)`), reached through the
 * process-wide active read pool. server.js is file-size frozen and injects only
 * `readSessionContext`, so this default is resolved LAZILY here — the heavy search never runs on the
 * hub's main loop for a remote caller, and requiring this module from a unit test never wires it.
 */
function defaultSearchSessions(args = {}) {
  let dbPath = '';
  try {
    dbPath = String(require('../db').getDbPath() || '');
  } catch {
    // REPORT: no DB bound yet (or an unusable module) -> the pool op answers its own named failure.
    dbPath = '';
  }
  return require('./read-pool-client').requestOnActiveReadPool(
    'ctmSessionMemorySearch',
    { dbPath, args },
    { timeoutMs: SESSION_SEARCH_TIMEOUT_MS },
  );
}

/** A searcher that could not run is a NAMED refusal, never "nothing matched". */
function readSearchThrough(searchSessions, args) {
  return Promise.resolve(searchSessions(args)).then((local) => {
    if (local && typeof local === 'object' && local.ok === false && local.reason) {
      throw _namedError(
        'session_search_unavailable',
        `the hub session search failed for "${args.query}": ${local.reason}`,
      );
    }
    return local;
  });
}

/**
 * Register the read ops (`session.context`, `session.read`, `session.search`) plus the
 * owner read (`session.owner`) on a hub bridge (lib/hub-bridge.js). `deps.readSessionContext(args)`
 * is required; `deps.getMirrorSessionMachine(id)` and the other locator deps are optional and default
 * to the locator's own production wiring. `deps.searchSessions(args)` is optional too: omitted, the op
 * reads through the active off-thread read pool (`defaultSearchSessions`).
 */
function registerSessionOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerSessionOps: hubBridge.registerOp must be a function');
  }
  // IMPLEMENTATION NOTE (machine-scoped registration): `session.context` / `session.search` are
  // registered MACHINE-SCOPED. lib/hub-bridge.js `handleRequest` otherwise demands a caller session
  // mirrored from the box, which the fan-out (lib/session-context-locator.js `forward` →
  // lib/remote-machine-proxy.js `forwardMachineHttp`, signed peer headers) can never supply — it
  // carries no caller session at all. That HTTP fan-out already performs the SAME machine-level read
  // with no caller session, so over the control link the hub dialed and pinned the box, the caller
  // machine is known (callCtx.machineInstanceId) — equal trust, no widening beyond the HTTP lane.
  // Both run bodies read the caller machine ONLY from callCtx.machineInstanceId (never from args), so
  // a machine-scoped frame cannot attribute one caller's read to another. `session.read` is
  // deliberately NOT machine-scoped: it is in RELAYABLE_OPS and keeps its caller-session proof.
  hubBridge.registerOp('session.context', { ...createSessionContextOp(deps), machineScoped: true });
  hubBridge.registerOp('session.read', createSessionReadOp(deps));
  hubBridge.registerOp('session.search', { ...createSessionSearchOp(deps), machineScoped: true });
  // Asked OF the hub by a box that cannot
  // map an id to a machine itself. A read, and never relayed (not in RELAYABLE_OPS).
  hubBridge.registerOp('session.owner', createSessionOwnerOp(deps));
  return hubBridge;
}

/**
 * `fs.read` — read ONE file on the hub the caller was granted `read` for.
 * Args `{ path (absolute), offset? (0-based first line), limit? (lines, default/max 2000) }`.
 * Returns `{ path, lines, total_lines, truncated }`. A path that is not absolute, or is a directory,
 * is a NAMED refusal; a file over 1 MiB is read to the cap and reported `truncated: true`.
 */
function createFsReadOp(deps = {}) {
  const fsPromises = deps.fsPromises || fs.promises;
  return {
    tier: 'read',
    // SEC (review finding, this op): no scope -> any host file is readable, so the ask is full host
    // access. The approval surface renders this verbatim beside the Allow/Deny buttons.
    scopeNotice: fullHostAccessNotice('read'),
    run: async (rawArgs) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const target = typeof args.path === 'string' ? args.path : '';
      if (!target) throw _namedError('path_required', 'path is required');
      if (!path.isAbsolute(target)) throw _namedError('path_not_absolute', `path must be absolute: ${target}`);
      let stat = null;
      try {
        stat = await fsPromises.stat(target);
      } catch {
        throw _namedError('path_not_found', `no such file: ${target}`);
      }
      if (stat.isDirectory()) throw _namedError('path_is_directory', `path is a directory, not a file: ${target}`);

      const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = clampInt(args.limit, FS_READ_DEFAULT_LIMIT, 1, FS_READ_MAX_LIMIT);
      const bytes = Math.max(0, Math.min(Number(stat.size) || 0, FS_READ_CAP_BYTES));
      const buffer = Buffer.alloc(bytes);
      if (bytes > 0) {
        const handle = await fsPromises.open(target, 'r');
        try {
          await handle.read(buffer, 0, bytes, 0);
        } finally {
          try { await handle.close(); } catch { /* expected: the handle is released with the process */ }
        }
      }
      const fileTruncated = (Number(stat.size) || 0) > FS_READ_CAP_BYTES;
      const lines = buffer.toString('utf8').split('\n');
      // A capped read ends mid-line as often as not: drop the trailing fragment rather than return a
      // half-line, and let `truncated` carry the truth.
      if (fileTruncated && lines.length) lines.pop();
      const total = lines.length;
      const sliced = lines.slice(offset, offset + limit);
      return {
        path: target,
        lines: sliced,
        total_lines: total,
        truncated: fileTruncated || offset + sliced.length < total,
      };
    },
  };
}

/**
 * `fs.list` — list ONE directory on the hub (tier `read`). Args `{ path, glob? }`; the
 * glob is a simple `*`/`?` match on the entry NAME (never a path glob). At most 2000 entries.
 */
function createFsListOp(deps = {}) {
  const fsPromises = deps.fsPromises || fs.promises;
  return {
    tier: 'read',
    // SEC (review finding, this op): listing any host directory is the read half of full host access.
    scopeNotice: fullHostAccessNotice('read'),
    run: async (rawArgs) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const target = typeof args.path === 'string' ? args.path : '';
      if (!target) throw _namedError('path_required', 'path is required');
      if (!path.isAbsolute(target)) throw _namedError('path_not_absolute', `path must be absolute: ${target}`);
      let stat = null;
      try {
        stat = await fsPromises.stat(target);
      } catch {
        throw _namedError('path_not_found', `no such directory: ${target}`);
      }
      if (!stat.isDirectory()) throw _namedError('path_not_a_directory', `path is not a directory: ${target}`);

      const matches = compileNameGlob(args.glob);
      const dirents = await fsPromises.readdir(target, { withFileTypes: true });
      const entries = [];
      let truncated = false;
      for (const dirent of dirents) {
        if (matches && !matches(dirent.name)) continue;
        if (entries.length >= FS_LIST_MAX_ENTRIES) {
          truncated = true;
          break;
        }
        const type = dirent.isDirectory() ? 'dir' : dirent.isSymbolicLink() ? 'link' : 'file';
        entries.push({ name: dirent.name, type, size: await _entrySize(path.join(target, dirent.name), dirent) });
      }
      return { path: target, entries, truncated };
    },
  };
}

/**
 * `exec` — run a command on the hub as the hub user (tier `exec`).
 * Args `{ command (<= 16 KiB), cwd? (absolute; default the hub user's home), timeout_ms? (default
 * 30000, max 120000) }`. The child gets its OWN PROCESS GROUP (`detached: true`); at the deadline the
 * whole group is SIGTERMed and, 1 s later, SIGKILLed. Returns
 * `{ exit_code, signal, stdout, stderr, timed_out, truncated, shell, ms }` (`shell` is `'sh'` on
 * POSIX, `'powershell'` on win32). Uses spawn's async API — the hub main loop is never blocked.
 */
function createExecOp(deps = {}) {
  const spawnFn = deps.spawn || childProcess.spawn;
  const platform = deps.platform || process.platform;
  const homedir = deps.homedir || os.homedir;
  const now = deps.now || (() => Date.now());
  const killFn = deps.kill || ((pid, signal) => process.kill(pid, signal));
  const fsPromises = deps.fsPromises || fs.promises;
  const parentEnv = deps.env || process.env;
  // POSIX keeps the user's LOGIN shell (`-lc` — zsh on macOS, bash elsewhere), byte-identical
  // to today's literal; win32 picks PowerShell through the one shell seam. `shellName` is the token
  // the result reports so a caller can tell which grammar ran.
  const posixShell = platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
  const shellName = platform === 'win32' ? 'powershell' : 'sh';

  return {
    tier: 'exec',
    // SEC (review finding, this op): with no per-grant scope this runs ANY command as the CTM process
    // user — full host access (and, via IMPLIES, read too).
    scopeNotice: fullHostAccessNotice('exec'),
    run: async (rawArgs, callCtx) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const command = typeof args.command === 'string' ? args.command : '';
      if (!command.trim()) throw _namedError('exec_failed', 'command is required');
      if (Buffer.byteLength(command, 'utf8') > EXEC_MAX_COMMAND_BYTES) {
        throw _namedError('args_too_large', `command exceeds ${EXEC_MAX_COMMAND_BYTES} bytes`);
      }
      const cwd = args.cwd === undefined || args.cwd === null || args.cwd === '' ? homedir() : String(args.cwd);
      if (!path.isAbsolute(cwd)) throw _namedError('cwd_not_absolute', `cwd must be absolute: ${cwd}`);
      let cwdStat = null;
      try {
        cwdStat = await fsPromises.stat(cwd);
      } catch {
        throw _namedError('cwd_not_found', `cwd does not exist: ${cwd}`);
      }
      if (!cwdStat.isDirectory()) throw _namedError('cwd_not_a_directory', `cwd is not a directory: ${cwd}`);
      const timeoutMs = clampInt(args.timeout_ms, EXEC_DEFAULT_TIMEOUT_MS, 1, EXEC_MAX_TIMEOUT_MS);
      const startedAt = now();
      // win32 runs the command through PowerShell (`userCommandInvocation`); every other
      // platform keeps today's login-shell argv verbatim.
      const invocation = platform === 'win32'
        ? userCommandInvocation(command, { platform })
        : { file: posixShell, args: ['-lc', command] };

      return await new Promise((resolve, reject) => {
        let child = null;
        try {
          child = spawnFn(invocation.file, invocation.args, {
            cwd,
            env: execChildEnvWithRequester(parentEnv, callCtx),
            // Its OWN process group, so the deadline can take out a whole pipeline, not just zsh.
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (error) {
          reject(_namedError('exec_failed', `could not start ${invocation.file}: ${String((error && error.message) || error)}`));
          return;
        }

        const collected = { stdout: [], stderr: [], outBytes: 0, errBytes: 0, truncated: false };
        const onChunk = (streamName, chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'); // bytes; decoded once at close
          const bytesField = streamName === 'stdout' ? 'outBytes' : 'errBytes';
          const left = EXEC_OUTPUT_CAP_BYTES - collected[bytesField];
          if (left <= 0) {
            collected.truncated = true;
            return;
          }
          if (buf.length > left) {
            collected.truncated = true;
            collected[streamName].push(buf.subarray(0, left));
            collected[bytesField] = EXEC_OUTPUT_CAP_BYTES;
            return;
          }
          collected[streamName].push(buf);
          collected[bytesField] += buf.length;
        };
        if (child.stdout) child.stdout.on('data', (chunk) => onChunk('stdout', chunk));
        if (child.stderr) child.stderr.on('data', (chunk) => onChunk('stderr', chunk));

        let timedOut = false;
        let sigkillTimer = null;
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            killFn(-child.pid, 'SIGTERM');
          } catch {
            // expected: the group is already gone (the command finished inside the same tick).
          }
          sigkillTimer = setTimeout(() => {
            try {
              killFn(-child.pid, 'SIGKILL');
            } catch {
              // expected: SIGTERM already reaped the group.
            }
          }, EXEC_KILL_GRACE_MS);
          if (sigkillTimer && typeof sigkillTimer.unref === 'function') sigkillTimer.unref();
        }, timeoutMs);

        child.on('error', (error) => {
          clearTimeout(timer);
          if (sigkillTimer) clearTimeout(sigkillTimer);
          reject(_namedError('exec_failed', String((error && error.message) || error)));
        });
        // `close` (not `exit`) so both pipes are fully flushed before the result is assembled.
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          if (sigkillTimer) clearTimeout(sigkillTimer);
          resolve({
            exit_code: code === null || code === undefined ? null : Number(code),
            signal: signal || null,
            stdout: Buffer.concat(collected.stdout).toString('utf8'),
            stderr: Buffer.concat(collected.stderr).toString('utf8'),
            timed_out: timedOut,
            truncated: collected.truncated,
            shell: shellName,
            ms: Math.max(0, now() - startedAt),
          });
        });
      });
    },
  };
}

/**
 * Is
 * THIS machine the Chrome host? A machine is the host iff `CTM_CHROME_HOST` says so, or
 * (unset) its OWN owner-profile Chrome reports `userEnabled && listening && port>0` and the profile
 * is not a CTM-launched disposable one (`CTM_CHROME_USER_DATA_DIR` unset). Box role no longer matters
 * — under one-coordinator every machine dials the coordinator and is a box, so the old "a box is never the host"
 * predicate (`lib/hub-bridge-box.js#listHubs().length === 0`) designated nobody and every door call
 * refused `chrome_not_host`.
 *
 * `CTM_CHROME_HOST` is read through lib/env-flags.js `strFlag` (tools/flag-lint.js keeps raw
 * `process.env.CTM_*` reads to that one module) so the three states stay distinct:
 *   '1'/'true'/…  -> the host;   '0'/'false'/… -> not the host;
 *   unset/blank   -> this CTM is the host iff its own Chrome has remote debugging on and listening.
 *
 * The status leg is lib/chrome-door/status.js#chromeStatus (`{userEnabled, port, listening,
 * userDataDir}`; a stale `DevToolsActivePort` is not proof — `listening` is probed). It is ASYNC
 * (procfs on linux, an `lsof` child on darwin) and this predicate is SYNCHRONOUS — the door's
 * `hostOk()` is consulted before a call arms its deadline, so it must not await — so the computed
 * verdict is CACHED (10 s) and refreshed in the background. `chromeExecutorFor` primes the cache at
 * boot; every call past the TTL kicks one coalesced refresh and answers with the last known verdict.
 * An injected `status` source (`isChromeHost({ status })`) is read synchronously, for tests.
 *
 * Any fault reads "not the host" (the strict answer): the door then answers `chrome_not_host`
 * instead of spawning a Chrome client on the wrong machine.
 */
const CHROME_HOST_VERDICT_TTL_MS = 10000;

/** A chromeStatus() verdict -> host/not. Never throws (a non-object reads false). */
function _verdictFromChromeStatus(status) {
  return Boolean(status)
    && status.userEnabled === true
    && status.listening === true
    && Number(status.port) > 0;
}

let _chromeHostVerdict = { at: 0, value: false };
let _chromeHostRefresh = null;

/**
 * Kick one coalesced background verdict refresh. Never throws and is never awaited by the synchronous
 * predicate: a probe fault simply leaves the last known verdict in place.
 */
function _refreshChromeHostVerdict() {
  if (_chromeHostRefresh) return _chromeHostRefresh;
  _chromeHostRefresh = Promise.resolve()
    .then(() => require('./chrome-door/status').chromeStatus())
    .then((status) => { _chromeHostVerdict = { at: Date.now(), value: _verdictFromChromeStatus(status) }; })
    .catch(() => { _chromeHostVerdict = { at: Date.now(), value: false }; })
    .then(() => { _chromeHostRefresh = null; });
  return _chromeHostRefresh;
}

/** Drop the cached verdict and any in-flight refresh (tests only). */
function _resetChromeHostVerdictForTests() {
  _chromeHostVerdict = { at: 0, value: false };
  _chromeHostRefresh = null;
}

function isChromeHost(opts = {}) {
  const raw = strFlag('CTM_CHROME_HOST', '');
  const token = String(raw || '').trim().toLowerCase();
  if (token === '1' || token === 'true' || token === 'yes' || token === 'on') return true;
  if (token === '0' || token === 'false' || token === 'no' || token === 'off') return false;
  // A CTM-launched disposable profile (`--remote-debugging-port` on a mkdtemp profile) is NEVER the
  // owner's Chrome: chromeStatus() reports `userEnabled:true` for it by construction (status.js:222),
  // so this check must come first.
  if (strFlag('CTM_CHROME_USER_DATA_DIR', '')) return false;
  if (opts && typeof opts.status === 'function') {
    try {
      return _verdictFromChromeStatus(opts.status());
    } catch {
      return false; // REPORT via chrome_not_host: an unreadable status is not proof this is the host
    }
  }
  if (Date.now() - _chromeHostVerdict.at >= CHROME_HOST_VERDICT_TTL_MS) _refreshChromeHostVerdict();
  return _chromeHostVerdict.value;
}

/** `chrome-devtools` is the ONLY server the door intercepts; everything else is unchanged. */
const CHROME_DOOR_SERVER = 'chrome-devtools';

let _defaultChromeExecutor = null;

/**
 * The chrome-door executor, built ONCE per process against the shared MCP client
 * (`lib/hub-bridge-mcp.js`), the access store (`lib/hub-bridge-access.js`) and CTM's data dir (for
 * the hub-inbox upload fence). `deps.chromeExecutor` lets a test inject its own; otherwise the
 * default is memoized so `mcp.list` and `mcp.call` share ONE page-ownership table.
 *
 * Building the default ALSO installs the two hooks on the MCP module it drives —
 * `onGeneration` (a new client process voids every owned pageId) and `keepAlive` (the shared
 * client is not idle-closed while a browser grant is live). This is why `server/init/13.js` needs no
 * wiring of its own (and stays at its 1500-line cap): `registerMcpOps(bridge, {})` builds the executor
 * and the hooks EAGERLY, before the first client can open. `configure` merges (lib/hub-bridge-mcp.js),
 * so installing the hooks never clobbers a seam another caller configured.
 */
function chromeExecutorFor(deps) {
  if (deps && deps.chromeExecutor) return deps.chromeExecutor;
  // This call IS the door being built (registerMcpOps runs it EAGERLY at boot), so prime the
  // synchronous host-verdict cache here — the first door / `/status` request otherwise reads the
  // cold default and would refuse `chrome_not_host` on a machine whose Chrome is in fact on.
  _refreshChromeHostVerdict();
  if (!_defaultChromeExecutor) {
    const { createChromeExecutor } = require('./chrome-door/executor');
    const mcp = (deps && deps.mcp) || require('./hub-bridge-mcp');
    const access = (deps && deps.access) || require('./hub-bridge-access');
    const executor = createChromeExecutor({
      mcp,
      access,
      dataDir: deps && deps.dataDir !== undefined ? deps.dataDir : require('./data-dir').getDataDir(),
      isHost: (deps && deps.isHost) || isChromeHost,
      // The door's enablement probe — the SAME shape as `isHost` one line above. The
      // executor itself has no opinion (its own default is "no probe, no gate"); THIS factory is what
      // makes production read the host's real enablement through lib/chrome-door/status.js, lazily so
      // a process that never calls the door pays nothing for it. A caller that wants its own verdict
      // (a test, or a /ctm-dev instance driving a disposable profile) injects one here.
      status: (deps && typeof deps.status === 'function')
        ? deps.status
        : () => require('./chrome-door/status').chromeStatus(),
    });
    if (typeof mcp.configure === 'function') {
      mcp.configure({
        // A NEW client process re-assigns every pageId, so what the executor handed out is void.
        onGeneration: (server, generation) => {
          if (server === CHROME_DOOR_SERVER) executor.onClientGeneration(generation);
        },
        // Keep the shared client open while a browser grant is live — a reconnect would re-prompt
        // the owner and void every owned pageId. Read per idle firing, so a lapsed grant stops vetoing.
        keepAlive: (server) => server === CHROME_DOOR_SERVER && access.hasLiveBrowserGrant(),
      });
    }
    _defaultChromeExecutor = executor;
  }
  return _defaultChromeExecutor;
}

/** Reset the memoized executor (tests only — the production process builds it once). */
function _resetChromeExecutorForTests() {
  _defaultChromeExecutor = null;
}

/** An executor outcome (`{ok:false, error:{code,...}}`) -> the named throw the lane frames. */
function _refuseFromOutcome(outcome) {
  const error = outcome && outcome.error ? outcome.error : {};
  const code = typeof error.code === 'string' && error.code ? error.code : 'chrome_call_failed';
  const thrown = _namedError(code, String(error.message || code));
  if (error.origin !== undefined) thrown.origin = error.origin;
  if (error.arg !== undefined) thrown.arg = error.arg;
  // The ask the executor raised rides the frame, so the box agent's
  // refusal names the same row the owner's card shows (runLocalOp copies it off the throw).
  if (error.pendingId !== undefined) thrown.pendingId = error.pendingId;
  return thrown;
}

/**
 * `mcp.list` — the tool list of one HUB-side MCP server (tier `read`). Args `{ server }`.
 * The server allowlist and the client lifecycle live in lib/hub-bridge-mcp.js; this op is the lane's
 * thin adapter, so a caller can never name a server that module does not allow.
 *
 * `chrome-devtools` no longer lists the server's raw table — it goes through the
 * chrome-door executor, which filters to the caller's grant AND the door's frozen tool table.
 *
 * Tier `read`, never
 * `browser`. Every lead session's `ctm-chrome` shim polls this op every 30 s, and machine trust
 * `always` no longer covers `browser`, so a `browser` tier raised ONE pending owner ask per
 * polling session — many asks for a list nobody had to approve: discovery needs no consent. The
 * door's policy already answers a no-grant caller with `list_pages` alone and a grant only widens the
 * list, so the ask belongs on `mcp.call` — "ask on use, never on a background tool-list poll".
 * The rule is per-op, not per-server — `playwright`'s list reads too; a tool list carries names
 * and schemas only, while invocation stays `browser`.
 *
 * A poll
 * writes NO audit row. In practice `mcp.list` dominated the audit rows, and
 * the log stopped being a record of what anyone DID.
 * `audit: () => false` is the filter `runLocalOp` already honours, so no other op is exempted and
 * the lane's audit code is untouched. The volume stays visible as ONE number instead: every poll —
 * answered or refused — is counted through `countPoll` (`lib/hub-bridge-audit-store.js`), which
 * `summary()` reports as `polls24h`, the "N tool-list checks" the client renders.
 */
function createMcpListOp(deps = {}) {
  const mcp = deps.mcp || require('./hub-bridge-mcp');
  // The poll's own clock. Injected by tests; the lane's real clock otherwise.
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  return {
    tier: 'read',
    // A tool-list poll is not an action — it never writes a row (see the comment above).
    audit: () => false,
    run: async (rawArgs, callCtx = {}) => {
      try {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        const server = typeof args.server === 'string' ? args.server : '';
        if (server === CHROME_DOOR_SERVER) {
          const outcome = await chromeExecutorFor(deps).listTools({
            machineId: String(callCtx.machineInstanceId || ''),
            callerSessionId: String(callCtx.callerSessionId || ''),
          });
          if (outcome.ok !== true) throw _refuseFromOutcome(outcome);
          return { server, tools: outcome.tools };
        }
        const tools = await mcp.listTools(server);
        return { server, tools };
      } finally {
        // Counted AFTER the call, ok or refused — a poll the door refused is still a poll, and
        // this is what keeps a refused run from disappearing from the count. The ROW stays absent
        // either way (`audit: () => false` above).
        countPoll(String(callCtx.machineInstanceId || ''), now());
      }
    },
  };
}

/**
 * `mcp.call` — run one tool on one HUB-side MCP server (tier `browser`).
 * Args `{ server, tool, arguments? }`. The result is the MCP result `{ content, isError }` (with
 * `truncated: true` when the 1 MiB ceiling trimmed it) — the box sees what the hub's client saw.
 *
 * `chrome-devtools` goes through the chrome-door executor — tier table,
 * host check, origin grant, page ownership, deadline, untrusted-content envelope, image pass-through
 * and its own audit row. `playwright` is byte-for-byte what it was.
 */
function createMcpCallOp(deps = {}) {
  const mcp = deps.mcp || require('./hub-bridge-mcp');
  return {
    tier: 'browser',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const server = typeof args.server === 'string' ? args.server : '';
      const tool = typeof args.tool === 'string' ? args.tool : '';
      if (!tool) throw _namedError('mcp_tool_required', 'tool is required');
      if (server === CHROME_DOOR_SERVER) {
        const outcome = await chromeExecutorFor(deps).call({
          machineId: String(callCtx.machineInstanceId || ''),
          callerSessionId: String(callCtx.callerSessionId || ''),
          tool,
          args: args.arguments,
        });
        if (outcome.ok !== true) throw _refuseFromOutcome(outcome);
        const result = { content: outcome.content, isError: outcome.isError };
        if (outcome.truncated) result.truncated = true;
        return result;
      }
      return mcp.callTool(server, tool, args.arguments);
    },
  };
}

/**
 * The
 * `chrome.status` op — the host's own typed enablement verdict (`lib/chrome-door/status.js`), asked of
 * the machine that owns the Chrome exactly like `mcp.list` / `mcp.call`.
 *
 * Args: none. Result: `{ userEnabled, port, listening, userDataDir }`. Tier `read` — it names no tool,
 * no page and no command, so a `read` grant is what authorizes it (the same tier the door's
 * `GET /api/chrome-door/status` row carries).
 *
 * A machine that is NOT the Chrome host refuses `chrome_not_host`: its own profile is not the owner's
 * Chrome, and answering with a local verdict would be the exact confusion the refusal exists to prevent.
 */
function createChromeStatusOp(deps = {}) {
  return {
    tier: 'read',
    run: async () => {
      const isHost = typeof deps.isHost === 'function' ? deps.isHost : isChromeHost;
      let host = false;
      try {
        host = isHost() !== false;
      } catch {
        host = false; // REPORT via chrome_not_host: an unreadable host signal is not proof this is it
      }
      if (!host) {
        throw _namedError('chrome_not_host', 'this machine is not the Chrome host: the status of the owner\'s Chrome is read on the machine that owns it');
      }
      const probe = typeof deps.status === 'function'
        ? deps.status
        : () => require('./chrome-door/status').chromeStatus();
      return await probe();
    },
  };
}

/**
 * `chrome.grant.derive` — the op a BOX sends to the hub (the Chrome host) to mint a delegated
 * worker's browser grant by deriving it from its LEAD's live grant. Args
 * `{ leadSessionId, workerSessionId, origins?, mode?, developer?, ttlSec? }`. Tier `browser`, and the
 * CALLER is the lead session (`callCtx.callerSessionId`) — the hub only ever derives from a grant the
 * calling session itself holds, so a box cannot name someone else's lead id to borrow its Chrome.
 *
 * The hub runs `grantDerived` (lib/hub-bridge-access.js) and returns its result VERBATIM
 * (`{ ok:true, grant }` | `{ ok:false, code, message }`), NOT a thrown op error: a covering-lead-grant
 * refusal is an ordinary outcome the delegate path records as `browser: { granted:false, code }` and
 * still launches the worker ("a refusal does NOT block the worker launch"). A malformed
 * request throws `grant_invalid` through the lane like every other op.
 */
function createChromeGrantDeriveOp(deps = {}) {
  return {
    tier: 'browser',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const access = (deps && deps.access) || require('./hub-bridge-access');
      const workerSessionId = String(args.workerSessionId || '');
      if (!workerSessionId) throw _namedError('grant_invalid', 'workerSessionId is required');
      // The derivation source is the CALLER (the lead), never a caller-supplied lead id — a box
      // cannot point the op at another session's grant.
      const leadSessionId = String((callCtx && callCtx.callerSessionId) || args.leadSessionId || '');
      if (!leadSessionId) throw _namedError('grant_invalid', 'the calling session is unknown');
      const result = await access.grantDerived({
        machineId: String((callCtx && callCtx.machineInstanceId) || args.machineId || ''),
        leadSessionId,
        workerSessionId,
        origins: args.origins,
        mode: args.mode,
        developer: args.developer,
        ttlSec: args.ttlSec,
      });
      if (result && result.ok === true) return { granted: true, grant: result.grant };
      return { granted: false, code: String((result && result.code) || 'chrome_grant_required'), message: String((result && result.message) || '') };
    },
  };
}

/**
 * Register the MCP ops (`mcp.list`, `mcp.call`) on a hub bridge (lib/hub-bridge.js). Both are
 * tier `browser` — the separate tier, which neither an `exec` nor a `read` grant satisfies.
 *
 * `deps.chromeExecutor` (or `deps.mcp` / `deps.access` / `deps.dataDir` / `deps.isHost`) is
 * how a test injects the chrome-door executor; production passes `{}`.
 *
 * `deps.chromeExecutor` absent means the default executor is built HERE, at registration
 * time, not on the first `chrome-devtools` call — its hooks (`onGeneration`, `keepAlive`) must be
 * installed on the MCP module before the first client opens, and `server/init/13.js` passes `{}`.
 *
 * `chrome.status` is registered HERE, beside its two `chrome-devtools` neighbours, rather than
 * from a new boot line — `server/init/13.js` is at its 1500-line file-size cap, and this is exactly
 * the "reached the way `registerMcpOps` is reached" seam. It is NOT a `browser`
 * tier op: it authors no call, so it neither needs nor spends a browser grant.
 */
function registerMcpOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerMcpOps: hubBridge.registerOp must be a function');
  }
  chromeExecutorFor(deps); // eager: builds the executor + installs its hooks (no-op for an injected one)
  hubBridge.registerOp('mcp.list', createMcpListOp(deps));
  hubBridge.registerOp('mcp.call', createMcpCallOp(deps));
  hubBridge.registerOp('chrome.status', createChromeStatusOp(deps));
  hubBridge.registerOp('chrome.grant.derive', createChromeGrantDeriveOp(deps));
  return hubBridge;
}

/**
 * Register the host ops (`fs.read`, `fs.list`, `exec`) on a hub bridge (lib/hub-bridge.js),
 * plus the write op `fs.put` — a box
 * hands THIS machine a file there, into CTM's own inbox. Kept separate from `registerSessionOps`
 * so a host that only serves session reads (a box) never advertises exec-capable ops it has
 * no intent to run.
 */
function registerHostOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerHostOps: hubBridge.registerOp must be a function');
  }
  hubBridge.registerOp('fs.read', createFsReadOp(deps));
  hubBridge.registerOp('fs.list', createFsListOp(deps));
  hubBridge.registerOp('exec', createExecOp(deps));
  hubBridge.registerOp('fs.put', createFsPutOp(deps));
  // `landing.forward`
  // — the purpose-scoped, tier-`none` op a MIRROR hands its git bundle + proofs packet to, so a
  // forward no longer needs a user exec grant on the integrator (forwards previously refused
  // forwards refused `hub_grant_required`). It is registered HERE, beside `fs.put`, because it is the
  // receiver half of the same file hand-off (its relay form `relay.landing.forward` is registered by
  // `registerRelayOps` below, and `landing.forward` is in lib/hub-bridge.js RELAYABLE_OPS) — and NOT
  // in server/init/13.js, which sits at its 1500-line size cap (tools/file-size-lint.js). Required
  // lazily so a process that never registers host ops pays nothing for the landing library. The
  // handler authorizes on facts this box owns: the link's verified machine id, and a repo whose
  // committed `.ctm.json` names this box as its integrator.
  require('./landing/forward-op').registerForwardOps(hubBridge, deps);
  // `machine.state` — the typed, read-only snapshot of THIS machine (tier `read`, so
  // no exec grant is needed to compare branches).
  hubBridge.registerOp('machine.state', createMachineStateOp(deps));
  // `machine.diagnostics` — the typed, read-only HEALTH snapshot of this machine (also tier `read`,
  // and also taking no path/URL/command), so debugging a sibling box needs no exec grant and no
  // improvised `hub_exec curl`. Its reader table arrives as `deps.diagnostics`.
  hubBridge.registerOp('machine.diagnostics', createMachineDiagnosticsOp(deps));
  // `presence.read`
  // — the SAME body the `GET /api/owner-presence` route answers, from the SAME builder
  // (lib/api/owner-presence.js `buildBody`), so the route and the op can never drift apart. Tier
  // `read`, exactly like `machine.state` / `machine.diagnostics` beside it. Deliberately NOT
  // machine-scoped: a machine-scoped op carries no caller session, and lib/hub-bridge-access.js
  // `decide()` refuses an empty caller session for any tier but `none` (`hub_bridge_denied`) before it
  // reads trust, so every machine-scoped op today is tier `none` and a `read` op cannot be one.
  // Required lazily so a process that never registers host ops (or a route-table scan) pays nothing.
  hubBridge.registerOp('presence.read', {
    tier: 'read',
    run: async () => require('./api/owner-presence').buildBody(),
  });
  // `relay.setup` / `relay.setup_state` — the two ops the hub's Machines-page routes dispatch to a
  // MEMBER so a member can be given internet access with no ssh. They are registered HERE, beside
  // `landing.forward` (the same "receiver half, own module, lazy require" shape), because the op body
  // is the member's own: it drives that box's `/api/plugins/relay/setup` route IN PROCESS through the
  // plugin host's route table (`lib/relay-setup-op.js`), and it is reached over the relay lane
  // (`lib/hub-bridge.js` RELAYABLE_OPS) or the local-origin lane. `CTM_RELAY_HUB_SETUP=0` registers
  // neither name, so a switched-off build answers `op_unknown`. Required lazily so a process
  // that never registers host ops pays nothing for it.
  require('./relay-setup-op').registerRelaySetupOps(hubBridge, deps);
  // `session_index.transfer` — the session-index transfer, registered
  // beside `landing.forward` (same "own module, lazy require" shape). Tier `none`, machine-scoped.
  // See lib/session-index-transfer-op.js for the op's contract and the amendment's two exemptions.
  require('./session-index-transfer-op').registerSessionIndexOps(hubBridge, deps);
  // `selfRestart.vantage` / `.lease` / `.incident` / `.agentLease` — the HUB half of the second
  // vantage and the pool lease: probe the CALLER's own registry row over the control link that is
  // already open (at EMFILE a new socket fails and an open one round-trips), space
  // restarts pool-wide, and hand an incident to the hub's launcher. All four are tier
  // `none` + machine-scoped: the caller is the control link's ATTESTED machine id, never an argument.
  // Registered lazily, like `landing.forward` / `session_index.transfer` beside them. Deliberately
  // NOT appended to lib/hub-bridge.js RELAYABLE_OPS / MACHINE_SCOPED_RELAY_OPS: those lists gate the
  // RELAY and local-origin lanes, and the box-side peer addresses a connected hub by `machine`, which
  // lib/hub-bridge-box.js `_matchHub` resolves to the plain `_send` lane. The pool ledger + incident
  // store live under the hub's self-restart data dir (lib/hub-bridge-self-restart-op.js).
  // The SHARED process singleton, not a private instance: the four ops registered here and the
  // in-process `localLease` / `localAgentLease` that server/init/06.js hands to the peer client must
  // be one instance over one serialising write chain, or two concurrent grants could lose a row to a
  // read-modify-write interleave. Whichever of this site and server/init/06.js runs first creates it.
  require('./hub-bridge-self-restart-op').registerOpsOn(
    hubBridge,
    require('./hub-bridge-self-restart-op').getSharedSelfRestartOps({
      dataDir: typeof deps.dataDir === 'string' ? deps.dataDir : undefined,
      log: deps.log,
    }),
  );
  // The four detached LONG-JOB
  // ops — `job.start` / `job.status` / `job.read` / `job.cancel` — so a pool member can run a
  // command for up to 2 h without holding the request open (exec is capped at 120 s). They live in
  // their own module (lib/hub-bridge-job-op.js) for the same reason `fs.put` / `machine.state` do:
  // this file sits at its 1500-line cap. All four are tier `exec`, so trust/grant refusals are
  // exactly `exec`'s — no access code lives here. Required lazily so a process that never
  // registers host ops pays nothing. `execChildEnv` is handed IN rather than required back from the
  // op module, so the op module never imports this file (no dependency cycle, and no edge dragging
  // this file's closure onto anything that reaches the op module).
  require('./hub-bridge-job-op').registerJobOps(hubBridge, { ...deps, execChildEnv });
  return hubBridge;
}

module.exports = {
  DEFAULT_MAX_MESSAGES,
  MAX_MESSAGES,
  FS_READ_CAP_BYTES,
  FS_READ_DEFAULT_LIMIT,
  FS_READ_MAX_LIMIT,
  FS_LIST_MAX_ENTRIES,
  EXEC_MAX_COMMAND_BYTES,
  EXEC_DEFAULT_TIMEOUT_MS,
  EXEC_MAX_TIMEOUT_MS,
  EXEC_OUTPUT_CAP_BYTES,
  EXEC_KILL_GRACE_MS,
  RELAY_EXEC_TIMEOUT_MAX_MS,
  RELAY_DEFAULT_TIMEOUT_MS,
  RELAY_TIMEOUT_SLACK_MS,
  SESSION_CONTEXT_BYTE_LIMIT,
  SESSION_SEARCH_DEFAULT_LIMIT,
  SESSION_SEARCH_MAX_LIMIT,
  SESSION_SEARCH_TIMEOUT_MS,
  clampInt,
  clampMaxMessages,
  compileNameGlob,
  execChildEnv,
  execChildEnvWithRequester,
  projectMessages,
  // Ref -> { sessionId, via }, plus the id-only alias.
  resolveSessionRef,
  parseSessionRef,
  createSessionContextOp,
  createSessionReadOp,
  createSessionSearchOp,
  createSessionOwnerOp,
  createFsReadOp,
  createFsListOp,
  createExecOp,
  // SEC (review finding, `fs.read`/`fs.list`/`exec`): the plain-language full-host-access label the
  // approval surfaces show for these grants, and its tier-keyed derivation. Exported so the UI and the
  // refusal copy can render the ONE string rather than re-spelling it.
  FULL_HOST_ACCESS_LABEL,
  FULL_HOST_ACCESS_DETAIL,
  fullHostAccessNotice,
  createMcpListOp,
  createMcpCallOp,
  // The host's typed enablement read (`chrome.status`), beside its mcp neighbours.
  createChromeStatusOp,
  createChromeGrantDeriveOp,
  // The chrome-door host signal, the executor factory's memo reset (tests) and the predicate's
  // 10 s verdict cache also have test seams.
  isChromeHost,
  _resetChromeHostVerdictForTests,
  CHROME_HOST_VERDICT_TTL_MS,
  // The memoized door executor — lib/api/hub-bridge.js reads its `ownership.generation` for a
  // browser grant's `sharedGeneration`, and the integration tests assert the hooks it installs.
  chromeExecutorFor,
  _resetChromeExecutorForTests,
  // The typed read-only diagnostics snapshot (lib/hub-bridge-diagnostics-op.js),
  // re-exported here so the family's composition surface keeps its sibling in one place.
  createMachineDiagnosticsOp,
  registerSessionOps,
  registerHostOps,
  registerMcpOps,
  // The population read-through / interest ops (lib/hub-bridge-population-ops.js).
  registerPopulationOps,
  // The hub relay ops + their factory.
  createRelayOp,
  registerRelayOps,
};
