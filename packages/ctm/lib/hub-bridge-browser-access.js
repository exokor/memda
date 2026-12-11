'use strict';

// The BROWSER half of the hub-bridge access store, extracted from
// lib/hub-bridge-access.js when that file crossed its 1500-line ceiling.
//
// It owns exactly the chrome-door state and rules:
//
//   * the browser GRANT rows: exact origins, mode, developer, the owner-shared pageIds and
//     their generation, the lead session of a DERIVED worker grant, and an expiry — plus
//     `grantDerived()`, the attenuation-only derivation a delegated worker is minted with;
//   * the browser ASK rows: one pending row per (machine, session, origin), the
//     refusal a grant card answers, de-duplicated and TTL'd;
//   * the ORIGIN MERGE: an approval unions the session's live origins with the card's.
//
// It shares state with the store through ONE explicit interface (`createBrowserAccess(store)`), and the
// store re-exports every name below, so no caller of lib/hub-bridge-access.js changes:
//
//   store.pending            the store's `_pending` Map — a browser ask lives in the SAME list the
//                            Machines banner and the session banners read.
//   store.deps()             the store's injected deps (`now`, `randomUUID`, `broadcast`).
//   store.pairKey(m, s)      the store's `${machineId}\u0000${callerSessionId}` key builder.
//   store.allSessions the '*' sentinel (a browser grant is never machine-scoped).
//   store.persistedGrant(m, s, tier)   the store's trust-file lookup. Kept in the interface, but the
//                            door no longer reads a durable browser row through it:
//                            a door mint cannot be
//                            durable, so such a row is a GENERIC grant the door never reads.
//   store.readTrust()        the store's trust reader. The door reads it for the machine's own rows
//                            only; it never counts a durable `tier:'browser'` row as its own.
//   store.grantGrants(o)     the store's own writer — `grantDerived` mints a worker's row through it,
//                            so a derived grant is an ordinary grant on every axis.
//   store.clampTtlSec(v)     the store's TTL clamp (DEFAULT 3600 s, MAX 28800 s).
//   store.broadcast(f)       the store's best-effort WS fan-out.
//   store.broadcastCleared(ids)   the store's one-frame-per-batch cleared fan-out.
//   store.noteOwnerAskChange(reason): the owner-ask outbox is dirty — the SAME hint the
//                            plain pending row fires (lib/hub-bridge-access.js `_requestPending` →
//                            `_noteOwnerAskChange`), so the inbox shows a new browser ask immediately
//                            instead of waiting for the next keepalive. Optional: absent keeps the
// earlier behaviour exactly.

const DURABLE_EXPIRES_AT = Number.MAX_SAFE_INTEGER;
const BROWSER_MODES = Object.freeze(['observe', 'act']);
// A browser ask is transient: it exists so an owner watching the page can answer it, not to accumulate.
const BROWSER_PENDING_TTL_SEC = 900;
const BROWSER_PENDING_MAX_TTL_SEC = 3600;
// The two TTL bounds an ask's own `ttlSec` is clamped into.
const BROWSER_PENDING_MIN_TTL_SEC = 60;

// The ONE label policy. `machineNameFor`
// routes every machine label through it, so this reader can never hand an owner an instance id, a member
// key or a URL — the same ladder the Machines page renders.
const { machineOwnerName, ownerNameOf } = require('./machine-owner-label');
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

/** A refusal/validation failure as the access store speaks it: the code rides the error, never the message. */
function namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * An origin a browser grant may name: an exact `http(s)://host[:port]` ORIGIN (never a path, never
 * `*`). `new URL()` normalizes casing/default ports, and the policy compares `new URL(pageUrl).origin`
 * against these strings, so both sides speak the same spelling.
 * @returns {string|null}
 */
function normalizeOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null; // expected: a non-URL string is not an origin
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin === 'null' || parsed.hostname === '') return null;
  // Reject anything with a path/query/hash: a grant names an ORIGIN, and a caller that meant a page
  // gets a 400 instead of silently storing a wider or narrower string than it thinks.
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null;
  return parsed.origin;
}

/**
 * Normalize (or reject) the browser-shaped fields of a grant request. A LEGACY caller (old UI,
 * old test) omits every field: that is the documented default `{origins:[], mode:'observe',
 * developer:false}` — narrow by construction, never a silent act grant.
 * @returns {{ok:true, value:{origins:string[], mode:string, developer:boolean, sharedPageIds:number[]}}
 *          | {ok:false, message:string}}
 */
function normalizeBrowserFields({ origins, mode, developer, sharedPageIds } = {}) {
  const list = origins === undefined || origins === null ? [] : origins;
  if (!Array.isArray(list)) return { ok: false, message: 'origins must be an array of http(s) origins' };
  const out = [];
  for (const raw of list) {
    const origin = normalizeOrigin(raw);
    if (!origin) return { ok: false, message: `origins may only contain exact http(s) origins, got ${JSON.stringify(raw)}` };
    if (!out.includes(origin)) out.push(origin);
  }
  const wantedMode = mode === undefined || mode === null || mode === '' ? 'observe' : String(mode);
  if (!BROWSER_MODES.includes(wantedMode)) {
    return { ok: false, message: `mode must be one of ${BROWSER_MODES.join('|')}` };
  }
  const pages = sharedPageIds === undefined || sharedPageIds === null ? [] : sharedPageIds;
  if (!Array.isArray(pages) || pages.some((id) => !Number.isInteger(Number(id)) || Number(id) < 0)) {
    return { ok: false, message: 'sharedPageIds must be an array of non-negative integers' };
  }
  return {
    ok: true,
    value: {
      origins: out,
      mode: wantedMode,
      developer: developer === true,
      sharedPageIds: pages.map(Number),
    },
  };
}

/**
 * The origins a new browser grant holds = the ones the session ALREADY
 * holds, then the ones this grant names. An approval MERGES, never REPLACES, so approving a worker's
 * wikipedia ask at the lead cannot drop the lead's example.com. Every value is re-read as an exact
 * origin, so the merge can smuggle in nothing wider; and it cannot widen a DERIVED grant past its lead
 * (a lead's set grows only through this merge and shrinks only by revoke, which drops its derived rows
 * in the same call). @returns {string[]}
 */
function mergeBrowserOrigins(live, requested) {
  const out = [];
  for (const value of (Array.isArray(live && live.origins) ? live.origins : []).concat(Array.isArray(requested) ? requested : [])) {
    const origin = normalizeOrigin(value);
    if (origin && !out.includes(origin)) out.push(origin);
  }
  return out;
}

// ── The two IDENTITY resolvers a browser ask needs ────────────────
//
// A browser ask is answered from a card the owner reads, so the row has to NAME the machine and the
// session it came from ("Cart checkout wants to open github.com") instead of quoting an op name. Both
// resolvers are the same rule: THIS machine's sessions come from the runtime session list, a BOX's
// from the hub's catalog of that machine (`lib/remote-machine-catalog.js`) — and every read is
// fault-tolerant, because an ask that cannot name its machine is still an ask the owner must see.
//
// They are PURE over their `deps` argument, and the production defaults are resolved LAZILY, so a unit
// test never needs a live catalog, a session map or a running server. The module-level seam exists for
// the two call sites that have no per-call deps (`lib/chrome-door/executor.js`'s ask, and the
// machine-sessions route): `lib/hub-bridge-access.js` installs this store's own `selfInstanceId` dep
// through it. Nothing here requires `lib/hub-bridge.js`: the dispatcher requires the door executor,
// which requires this module, so a reverse edge would close a require cycle (the lib/** ceiling is 0).

// The most sessions `GET /api/hub-bridge/machine-sessions` ever answers with.
const MACHINE_SESSIONS_LIMIT = 50;
// The shortest session-id PREFIX a browser grant may name. A real caller session id is a uuid, so
// eight characters is already unambiguous in practice — and a shorter one is a guess, not a name.
const GRANT_SESSION_PREFIX_MIN = 8;
// The verb a browser ask's sentence uses, by the tool's own tier (`policy.classifyTool`).
const BROWSER_ASK_VERBS = Object.freeze({ observe: 'read', act: 'click and type on', developer: 'run scripts on' });
// …except these two, which OPEN a page whatever their tier.
const BROWSER_OPEN_TOOLS = Object.freeze(['new_page', 'navigate_page']);

let _identityDeps = null;

// The sessions a machine is KNOWN to be running because the STORE itself
// is already asking about them — the caller and the lead of every live browser ask, plus every session
// holding a live browser grant. `createBrowserAccess` installs this; it is deliberately NOT part of the
// identity seam above, because a test (or a harness) that replaces the seam with its own catalog fakes
// must still resolve against the real store's own rows.
let _liveBrowserSessionIds = null;

/**
 * Install (or clear, with `null`) the module-level identity seam. `lib/hub-bridge-access.js` calls
 * this once at load with a LAZY thunk over its own deps, so boot wiring that runs later is picked up.
 */
function configureIdentity(deps) {
  _identityDeps = deps && typeof deps === 'object' ? deps : null;
  return _identityDeps;
}

/**
 * Install (or clear, with `null`) the store-fed "session ids this machine is already
 * running" source — `(machineId) => string[]`. `createBrowserAccess` installs its own at load; a test
 * that drives a real store therefore gets it for free, and `null` disables the source entirely (then
 * only the catalog/local list resolves an id).
 */
function configureBrowserSessionSource(fn) {
  _liveBrowserSessionIds = typeof fn === 'function' ? fn : null;
  return _liveBrowserSessionIds;
}

/** The ids the store-fed source names for one machine, normalized to non-empty strings. */
function liveBrowserSessionIds(machineId) {
  if (typeof _liveBrowserSessionIds !== 'function') return [];
  const rows = _liveBrowserSessionIds(String(machineId || ''));
  return Array.isArray(rows) ? rows.filter((id) => typeof id === 'string' && id !== '') : [];
}

/** An explicit `deps` argument wins over the configured seam, key by key; neither may throw a caller. */
function _identity(explicit) {
  const base = _identityDeps && typeof _identityDeps === 'object' ? _identityDeps : {};
  return explicit && typeof explicit === 'object' ? { ...base, ...explicit } : base;
}

/** Is this machine the one we are running on? An unset self id is never self (the strict answer). */
function _isThisMachine(machineId, d) {
  const id = String(machineId || '');
  if (!id) return false;
  if (typeof d.isThisMachine === 'function') return d.isThisMachine(id) === true;
  const self = typeof d.selfInstanceId === 'function' ? String(d.selfInstanceId() || '') : '';
  return self !== '' && id === self;
}

/** This machine's runtime sessions (`lib/api/session-asks.js` reads the same list the same way). */
function _localSessions(d) {
  if (typeof d.localSessions === 'function') {
    const rows = d.localSessions();
    return Array.isArray(rows) ? rows : [];
  }
  try {
    const rows = require('../server-state').listSessions();
    return Array.isArray(rows) ? rows : [];
  } catch {
    return []; // REPORT via no local titles: a session map that cannot be read names no session
  }
}

/** The hub's catalog entry for one machine — `{rows, byId, fetchedAt, ok}` or null. */
function _catalogFor(machineId, d) {
  if (typeof d.catalogFor === 'function') return d.catalogFor(machineId) || null;
  try {
    return require('./remote-machine-catalog').catalogFor(machineId) || null;
  } catch {
    return null; // REPORT via no catalog rows: an unreadable catalog names no session
  }
}

/** This machine's registry rows (`{instanceId, displayName, enabled}`) — the machine's own name. */
function _machineRows(d) {
  if (typeof d.machineRows === 'function') {
    const rows = d.machineRows();
    return Array.isArray(rows) ? rows : [];
  }
  try {
    const rows = require('./remote-machine-catalog').machineRows();
    return Array.isArray(rows) ? rows : [];
  } catch {
    return []; // REPORT via no machine name: an unreadable roster names no machine
  }
}

/** A row's ordering timestamp, or 0 when its source carries none (then the source's own order stands). */
function _rowAt(row) {
  const value = Number(row && (row.updatedAt || row.createdAt || row.at));
  return Number.isFinite(value) ? value : 0;
}

/**
 * Every session of ONE machine the hub can name, as `{id, title, at}`, newest first.
 *
 * A session id the catalog knows is never overwritten by a local row and vice versa — the machine
 * named decides which source is read, and `_isThisMachine` is what decides.
 *
 * @returns {Array<{id:string, title:string, at:number}>}
 */
function machineSessionsFor(machineId, deps) {
  const d = _identity(deps);
  const id = String(machineId || '');
  if (!id) return [];
  const out = new Map();
  const add = (row, sessionId, title) => {
    if (!sessionId || out.has(sessionId)) return;
    out.set(sessionId, { id: sessionId, title: title, at: _rowAt(row) });
  };
  const entry = _catalogFor(id, d);
  const catalogRows = entry && entry.byId instanceof Map
    ? [...entry.byId.values()]
    : (entry && Array.isArray(entry.rows) ? entry.rows : []);
  for (const row of catalogRows) {
    add(row, String((row && (row.id || row.sessionId)) || ''), String((row && (row.title || row.name)) || ''));
  }
  if (_isThisMachine(id, d)) {
    for (const row of _localSessions(d)) {
      add(row, String((row && row.id) || ''), String((row && row.title) || ''));
    }
  }
  // Newest first where the source has a timestamp; a source without one keeps its own order (the sort
  // is stable, so equal — usually zero — timestamps never shuffle).
  return [...out.values()].sort((a, b) => b.at - a.at);
}

/**
 * The session picker's rows — `{id, title}`, newest first, at most
 * MACHINE_SESSIONS_LIMIT of them.
 */
function listMachineSessions(machineId, deps) {
  return machineSessionsFor(machineId, deps)
    .slice(0, MACHINE_SESSIONS_LIMIT)
    .map((row) => ({ id: row.id, title: row.title }));
}

/**
 * One session's label on one machine — `{id, title, found}`. `found:false` means that machine
 * never listed it, which is the honest answer for an ask raised by a session the hub cannot see.
 *
 * @returns {{id:string, title:string, found:boolean}}
 */
function sessionLabelFor(machineId, sessionId, deps) {
  const id = String(sessionId || '');
  if (!id) return { id: '', title: '', found: false };
  const row = machineSessionsFor(machineId, deps).find((entry) => entry.id === id) || null;
  return { id, title: row ? row.title : '', found: row !== null };
}

/**
 * The machine's owner-facing label — through the ONE policy, never an id. An injected
 * roster/self seam (tests, or `lib/hub-bridge-access.js`'s identity config) is consulted first; a name
 * that is really an id is skipped. With no roster seam the policy reads the registry itself, so an
 * unknown id answers the policy's fixed word (`another machine`) rather than an id or a bare ''.
 */
function machineNameFor(machineId, deps) {
  const d = _identity(deps);
  const id = String(machineId || '');
  if (!id) return '';
  const row = _machineRows(d).find((machine) => machine && String(machine.instanceId) === id);
  if (row) {
    const name = ownerNameOf(row, { fallback: '' });
    if (name) return name;
  }
  if (_isThisMachine(id, d)) {
    const own = typeof d.selfDisplayName === 'function' ? String(d.selfDisplayName() || '') : '';
    if (own && !looksLikeMachineId(own)) return own;
  }
  // No seam answered. A caller that injected its own roster owns the answer (an id it does not name
  // stays unnamed); with no roster seam, the ONE policy names it — never the id.
  return typeof d.machineRows === 'function' ? '' : machineOwnerName(id, { fallback: '' });
}

/**
 * Resolve what a `tier:'browser'` grant POST named to a session that really exists on
 * that machine. An exact id wins outright; anything else must be a PREFIX of at least
 * GRANT_SESSION_PREFIX_MIN characters matching exactly one of that machine's sessions. A prefix that
 * matches none is `grant_session_unknown`; one that matches several is `grant_session_ambiguous` —
 * never a silent pick (a prefix must never be treated as a session id).
 *
 * An EXACT id the store is already asking about — a live browser ask's caller
 * or its lead, or a session holding a live browser grant — is a real session even when the hub has
 * never fetched that machine's catalog (the eager-fetch gap: a box whose catalog is cold would
 * otherwise refuse the very session whose card the owner is looking at). EXACT only: a PREFIX is a
 * guess, and this source names at most the handful of sessions currently in a browser flow, so prefix
 * resolution stays on the catalog/local list alone.
 *
 * @returns {{ok:true, sessionId:string} | {ok:false, code:'grant_session_unknown'|'grant_session_ambiguous'}}
 */
function resolveGrantSession(machineId, idOrPrefix, deps) {
  const wanted = String(idOrPrefix || '');
  if (!wanted) return { ok: false, code: 'grant_session_unknown' };
  const rows = machineSessionsFor(machineId, deps);
  if (rows.some((row) => row.id === wanted)) return { ok: true, sessionId: wanted };
  if (liveBrowserSessionIds(machineId).includes(wanted)) return { ok: true, sessionId: wanted };
  if (wanted.length < GRANT_SESSION_PREFIX_MIN) return { ok: false, code: 'grant_session_unknown' };
  const matches = rows.filter((row) => row.id.startsWith(wanted));
  if (matches.length === 0) return { ok: false, code: 'grant_session_unknown' };
  if (matches.length > 1) return { ok: false, code: 'grant_session_ambiguous' };
  return { ok: true, sessionId: matches[0].id };
}

/**
 * The label a browser ask is shown under — the session's resolved title, or (when the door could
 * not resolve one) "session <first 8 chars of the id>", never an empty label.
 */
function browserAskSessionLabel(row) {
  const r = row && typeof row === 'object' ? row : {};
  const title = String(r.sessionTitle || '');
  if (title) return title;
  const id = String(r.callerSessionId || '');
  return id ? `session ${id.slice(0, 8)}` : 'this session';
}

/** The host part of an origin, for the sentence. A non-URL value is shown exactly as it was stored. */
function _hostOf(origin) {
  const value = String(origin || '');
  if (!value) return '';
  try {
    return new URL(value).host;
  } catch {
    return value; // expected: a non-URL origin is quoted as-is rather than dropped
  }
}

/**
 * The one sentence a browser ask is expressed as — `<session> wants to <verb> <host>`, with
 * the verb from the tool (new_page/navigate_page "open", everything else its own tier: observe
 * "read", act "click and type on", developer "run scripts on").
 *
 * Exported so the client can MIRROR it instead of re-deriving the wording: the ask
 * row carries every input this needs (`sessionTitle`, `callerSessionId`, `op`, `toolTier`, `origin`).
 */
function browserAskSentence(row) {
  const r = row && typeof row === 'object' ? row : {};
  const tool = String(r.op || '');
  const verb = BROWSER_OPEN_TOOLS.includes(tool)
    ? 'open'
    : (BROWSER_ASK_VERBS[String(r.toolTier || '')] || BROWSER_ASK_VERBS.act);
  const host = _hostOf(r.origin);
  return `${browserAskSessionLabel(r)} wants to ${verb}${host ? ` ${host}` : ''}`;
}

/** One browser grant row (the door-facing shape; `lib/chrome-door/policy.js` reads it as-is). */
function browserGrantRow({ machineId, callerSessionId, leadSessionId, origins, mode, developer, sharedPageIds, sharedGeneration, expiresAt }) {
  return {
    machineId,
    callerSessionId,
    leadSessionId: leadSessionId === undefined || leadSessionId === null ? null : String(leadSessionId),
    origins: Array.isArray(origins) ? origins.slice() : [],
    mode: mode === 'act' ? 'act' : 'observe',
    developer: developer === true,
    sharedPageIds: Array.isArray(sharedPageIds) ? sharedPageIds.slice() : [],
    sharedGeneration: sharedGeneration === undefined ? null : sharedGeneration,
    expiresAt,
  };
}

/**
 * The TTL file's two door hooks, built
 * over the store's own map instead of inside `createBrowserAccess` (whose own-lines budget the
 * ask/grant lifecycle already spends — tools/file-size-lint.js). `rows`/`mint` are the store's grant map
 * and its `setGrant`; `mintedAt` is the mint-time side-table (the `at`) that rides beside the row.
 *
 *  - `list()` — every LIVE door row, a copy, with the mint time folded in as `at`. Expired rows are
 *    skipped exactly as `grantFor` skips them.
 *  - `restore(row)` — re-create a door row read off the TTL file, validated like a mint (exact origins,
 *    `mode` in BROWSER_MODES, a finite expiry) and stored through `mint`, so a restored row is
 *    byte-for-byte what a mint produces — except the two fields it deliberately does NOT persist:
 *    `sharedPageIds` comes back `[]` and `sharedGeneration` `null` (their "none shared" defaults).
 *  - `remember`/`forget`/`clear` — the mint time, which has to follow its row through revoke and reset.
 */
function browserGrantFileHooks({ rows, mint, nowMs, pairKey, allSessions }) {
  // pairKey -> the ms the DOOR row was minted. Kept BESIDE the row rather than on it, so the row the
  // door reads (`lib/chrome-door/policy.js`) keeps the exact key set and order it always had.
  const mintedAt = new Map();

  function list() {
    const t = nowMs();
    const out = [];
    for (const [key, row] of rows.entries()) {
      if (!(Number(row.expiresAt) > t)) continue;
      out.push({ ...row, at: Number(mintedAt.get(key)) || 0 });
    }
    return out;
  }

  function restore(row = {}) {
    const r = row && typeof row === 'object' ? row : {};
    const machineId = String(r.machineId || '');
    const callerSessionId = String(r.callerSessionId || '');
    // A browser grant is never machine-scoped, and never nameless.
    if (!machineId || !callerSessionId || callerSessionId === allSessions) return false;
    const mode = r.mode === 'act' ? 'act' : (r.mode === undefined || r.mode === null || r.mode === '' || r.mode === 'observe' ? 'observe' : null);
    if (mode === null) return false;
    const origins = [];
    for (const raw of Array.isArray(r.origins) ? r.origins : []) {
      const origin = normalizeOrigin(raw);
      if (!origin) return false;
      if (!origins.includes(origin)) origins.push(origin);
    }
    const expiresAt = Number(r.expiresAt);
    if (!Number.isFinite(expiresAt) || !(expiresAt > 0)) return false;
    const key = pairKey(machineId, callerSessionId);
    mint({
      machineId,
      callerSessionId,
      leadSessionId: r.leadSessionId === undefined || r.leadSessionId === null ? null : String(r.leadSessionId),
      fields: { origins, mode, developer: r.developer === true },
      sharedGeneration: null,
      expiresAt,
    });
    // The persisted `at` wins over the mint's "now": a restore is not a mint.
    mintedAt.set(key, Number(r.at) || 0);
    return true;
  }

  return {
    list,
    restore,
    remember: (key, at) => mintedAt.set(key, at),
    forget: (key) => mintedAt.delete(key),
    clear: () => mintedAt.clear(),
  };
}

/**
 * @param {{ pending: Map<string,object>, deps: () => object, pairKey: Function, allSessions: string,
 *           persistedGrant: Function, readTrust: Function, grantGrants: Function, clampTtlSec: Function,
 *           broadcast: Function, broadcastCleared: Function }} store the interface documented at the top
 */
function createBrowserAccess(store) {
  const {
    pending, deps, pairKey, allSessions, persistedGrant, readTrust, grantGrants, clampTtlSec, broadcast, broadcastCleared,
    noteOwnerAskChange = null,
  } = store;
  const now = () => Number(deps().now()) || 0;
  // pairKey -> browser grant row. Per-process, like every other TTL grant.
  const browserGrants = new Map();
  // The TTL file's two door hooks, over this store's map (see `browserGrantFileHooks`).
  const ttlFile = browserGrantFileHooks({ rows: browserGrants, mint: setGrant, nowMs: now, pairKey, allSessions });
  // `${machineId}\u0000${callerSessionId}\u0000browser\u0000${origin}` -> pendingId.
  const browserPendingIndex = new Map();

  // ── the browser grant rows ────────────────────────────────────────────────────────────────────

  /**
   * The live BROWSER grant for one (machine, session), or null. This is the shape
   * `lib/chrome-door/policy.js` `decideCall` reads: exact origins, mode, developer, the owner-shared
   * pageIds and the generation they were pinned to, the lead session for a derived worker grant, and a
   * finite `expiresAt`.
   *
   *  - `'*'` (or an empty session) is refused: a browser grant is never machine-scoped.
   *  - the IN-MEMORY row is the door's only source — a durable `tier:'browser'` row is a GENERIC gate
   *    grant the door never reads, and reading it as an origin-less observe-only row would shadow the
   *    session's real per-origin card permanently (`store.persistedGrant` at the top).
   *  - expired rows are dropped as they are seen, exactly like the store's `_activeGrant`.
   */
  function grantFor(machineId, callerSessionId) {
    const id = String(machineId || '');
    const session = String(callerSessionId || '');
    if (!session || session === allSessions) return null;
    const key = pairKey(id, session);
    const row = browserGrants.get(key);
    if (row) {
      if (Number(row.expiresAt) > now()) return row;
      browserGrants.delete(key);
      ttlFile.forget(key);
    }
    return null;
  }

  /** Store the row a grant just minted (both the TTL and the durable path call this). */
  function setGrant({ machineId, callerSessionId, leadSessionId, fields, sharedGeneration, expiresAt }) {
    const key = pairKey(machineId, callerSessionId);
    browserGrants.set(key, browserGrantRow({
      machineId,
      callerSessionId,
      leadSessionId,
      ...fields,
      sharedGeneration,
      expiresAt,
    }));
    // The mint time that becomes the persisted row's `at` (an in-process mint is "now").
    ttlFile.remember(key, now());
  }

  /** Drop one pair's browser row. @returns {number} rows removed (0 or 1). */
  function dropGrant(machineId, callerSessionId) {
    const key = pairKey(machineId, callerSessionId);
    ttlFile.forget(key);
    return browserGrants.delete(key) ? 1 : 0;
  }

  /**
   * Revoking a lead revokes every grant DERIVED from it in the same call. A derived row
   * is never durable (the store mints it as an ordinary TTL grant), so this only reports the pairs whose
   * browser tier the store then has to drop too.
   * @returns {string[]} the caller session ids whose derived row went
   */
  function dropDerived(machineId, leadSessionId) {
    const id = String(machineId || '');
    const lead = String(leadSessionId || '');
    const dropped = [];
    for (const [key, row] of [...browserGrants.entries()]) {
      if (!row || String(row.machineId || '') !== id || String(row.leadSessionId || '') !== lead) continue;
      browserGrants.delete(key);
      ttlFile.forget(key);
      dropped.push(String(row.callerSessionId || ''));
    }
    return dropped;
  }

  /** Is ANY browser grant live? (the shared client must not be idle-closed while one is) */
  function hasLiveGrant() {
    const nowMs = now();
    for (const [key, row] of [...browserGrants.entries()]) {
      if (!(Number(row.expiresAt) > nowMs)) {
        browserGrants.delete(key);
        ttlFile.forget(key);
        continue;
      }
      return true;
    }
    // NO trust-file read here. A durable
    // `tier:'browser'` row is a GENERIC grant (forbids durable door mints), and the door has nothing
    // to serve for it, so it must not keep the shared chrome-devtools client alive. Caller:
    // lib/hub-bridge-ops.js:926 `keepAlive` — a door-side veto, so it reads door rows only.
    return false;
  }

  /**
   * The session ids this machine is KNOWN to be running straight from the
   * store's own memory — no catalog, no runtime session list:
   *   - the caller AND the lead of every live (unexpired) browser ASK, so the session whose card the
   *     owner is looking at is a real session the moment it asks, and approving the card cannot 400;
   *   - every session holding a live IN-MEMORY browser grant (a door grant).
   *
   * The trust file is NOT a source here.
   * A durable `tier:'browser'` row is a GENERIC gate grant (forbids durable door mints), so naming
   * its session would be the door reading a generic grant. The ask and in-memory sources above are the
   * door's own; a session that holds only a generic grant is named by its catalog row like any other.
   *
   * `resolveGrantSession` reads this for EXACT ids only — never as a prefix source (see its comment).
   * Expired rows are skipped, not swept: `prunePending`/`grantFor` own the sweeping.
   *
   * @returns {string[]} distinct, non-empty session ids
   */
  function liveSessionIdsFor(machineId) {
    const id = String(machineId || '');
    if (!id) return [];
    const nowMs = now();
    const out = new Set();
    for (const row of pending.values()) {
      if (!row || row.kind !== 'browser') continue;
      if (String(row.machineId || '') !== id) continue;
      if (!(Number(row.expiresAt) > nowMs)) continue;
      if (row.callerSessionId) out.add(String(row.callerSessionId));
      if (row.leadSessionId) out.add(String(row.leadSessionId));
    }
    for (const row of browserGrants.values()) {
      if (!row || String(row.machineId || '') !== id) continue;
      if (!(Number(row.expiresAt) > nowMs)) continue;
      if (row.callerSessionId) out.add(String(row.callerSessionId));
    }
    return [...out];
  }

  /**
   * Mint
   * a delegated WORKER's browser grant by DERIVING it from its LEAD's live grant. The owner approves
   * once, at the lead — the worker's tab is not rendered, so it cannot carry an approval card of
   * its own.
   *
   * Attenuation (`derived ⊆ lead`), never amplification:
   *   - origins  — the REQUESTED origins intersected with the lead's; an empty request inherits ALL of
   *                the lead's (the common case: the lead says "give the worker my Chrome"). A requested
   *                origin the lead does not hold is a refusal, not a silent widening.
   *   - mode     — `act` only when BOTH the lead and the request are `act`; otherwise `observe`. A lead
   *                whose grant is observe-only can never confer act.
   *   - developer— only when the lead's grant has it AND the request asks for it.
   *   - expiresAt— clamped to the lead's own expiry, so a derived grant never outlives its source.
   *
   * A refusal is returned, never thrown for the ordinary "no covering lead grant" case, so the caller
   * (the delegate path) can still launch the worker with the mount and let its first door call answer
   * `chrome_grant_required` naming the lead (a refusal does NOT block the worker launch).
   * Only a MALFORMED request (missing ids, a bad origin, a `'*'` session) throws `grant_invalid`, the
   * same contract grantGrants() has.
   *
   * @returns {Promise<{ok:true, grant:object}
   *   | {ok:false, code:'chrome_grant_required', message:string, missing?:string[]}>}
   */
  async function grantDerived({ machineId, leadSessionId, workerSessionId, origins, mode, developer, ttlSec } = {}) {
    const id = String(machineId || '');
    const lead = String(leadSessionId || '');
    const worker = String(workerSessionId || '');
    if (!id || !lead || !worker) throw namedError('grant_invalid', 'machineId, leadSessionId and workerSessionId are required');
    // A browser grant is NEVER machine-scoped, on either side of the derivation.
    if (lead === allSessions || worker === allSessions) {
      throw namedError('grant_invalid', 'a browser grant cannot be machine-scoped (\'*\'); name one session');
    }
    const leadGrant = grantFor(id, lead);
    if (!leadGrant) {
      return {
        ok: false,
        code: 'chrome_grant_required',
        message: `the lead session ${lead} holds no live browser grant; the owner must approve Chrome for the lead first`,
      };
    }
    const requested = origins === undefined || origins === null ? [] : origins;
    if (!Array.isArray(requested)) throw namedError('grant_invalid', 'origins must be an array of http(s) origins');
    const wanted = [];
    for (const raw of requested) {
      const origin = normalizeOrigin(raw);
      if (!origin) throw namedError('grant_invalid', `origins may only contain exact http(s) origins, got ${JSON.stringify(raw)}`);
      if (!wanted.includes(origin)) wanted.push(origin);
    }
    const leadOrigins = Array.isArray(leadGrant.origins) ? leadGrant.origins : [];
    // No request ⇒ inherit every origin the lead holds. Otherwise the intersection, and a request that
    // names an origin outside the lead's grant is refused by name rather than dropped silently.
    const derivedOrigins = wanted.length ? wanted.filter((origin) => leadOrigins.includes(origin)) : leadOrigins.slice();
    if (wanted.length && derivedOrigins.length !== wanted.length) {
      const outside = wanted.filter((origin) => !leadOrigins.includes(origin));
      return {
        ok: false,
        code: 'chrome_grant_required',
        message: `requested origin(s) are outside the lead's browser grant: ${outside.join(', ')}`,
        missing: outside,
      };
    }
    const requestedMode = mode === undefined || mode === null || mode === '' ? leadGrant.mode : String(mode);
    if (!BROWSER_MODES.includes(requestedMode)) {
      throw namedError('grant_invalid', `mode must be one of ${BROWSER_MODES.join('|')}`);
    }
    const derivedMode = (leadGrant.mode === 'act' && requestedMode === 'act') ? 'act' : 'observe';
    const derivedDeveloper = developer === true && leadGrant.developer === true;
    const nowMs = now();
    const leadExpiresAt = Number(leadGrant.expiresAt) > 0 ? Number(leadGrant.expiresAt) : DURABLE_EXPIRES_AT;
    const ttl = clampTtlSec(ttlSec);
    const expiresAt = Math.min(nowMs + ttl * 1000, leadExpiresAt);
    // An already-expired source yields no grant at all (grantFor would have dropped it, so this is only
    // reachable in the same millisecond the lead's grant lapses).
    if (!(expiresAt > nowMs)) {
      return { ok: false, code: 'chrome_grant_required', message: `the lead session ${lead}'s browser grant has expired` };
    }
    const remainingSec = Math.max(1, Math.floor((expiresAt - nowMs) / 1000));
    await grantGrants({
      machineId: id,
      callerSessionId: worker,
      tier: 'browser',
      origins: derivedOrigins,
      mode: derivedMode,
      developer: derivedDeveloper,
      ttlSec: remainingSec,
      leadSessionId: lead,
    });
    return { ok: true, grant: grantFor(id, worker) };
  }

  // ── Browser asks (the refusal a grant card answers) ──────────────────────────────────────

  /** The de-dupe key of a browser ask: one open row per (machine, session, origin). */
  function pendingKey(machineId, callerSessionId, origin) {
    return `${machineId}\u0000${callerSessionId}\u0000browser\u0000${origin}`;
  }

  /** Drop every expired browser ask (and its index entry). Cheap: the map holds a handful of rows. */
  function prunePending() {
    const nowMs = now();
    const dropped = [];
    for (const [id, row] of [...pending.entries()]) {
      if (row.kind !== 'browser') continue;
      if (!(Number(row.expiresAt) > 0) || Number(row.expiresAt) > nowMs) continue;
      pending.delete(id);
      browserPendingIndex.delete(pendingKey(row.machineId, row.callerSessionId, row.origin));
      dropped.push(id);
    }
    if (dropped.length) broadcastCleared(dropped);
    return dropped.length;
  }

  /**
   * Tell the store the owner-ask outbox is dirty. Best-effort by construction — the
   * injected helper (lib/hub-bridge-access.js `_noteOwnerAskChange`) is already fault-tolerant, and an
   * unwired dep keeps the earlier behaviour exactly.
   */
  function _noteOwnerAsk() {
    if (typeof noteOwnerAskChange !== 'function') return;
    noteOwnerAskChange('access');
  }

  /**
   * Record (or re-use) the browser ask a refused chrome-door call implies. This is the rule with the
   * browser's own key: ONE row per (machineId, callerSessionId, origin), a second refusal for the same
   * origin adds no row and broadcasts nothing, and the row carries the refusal's `origin` so the grant
   * card can pre-fill it.
   *
   * A row is rebuilt (new expiry, refreshed tool) when an expired one is still indexed, so a session
   * that asks again after the TTL gets a fresh card rather than a dead id.
   *
   * @returns {{id:string, machineId:string, callerSessionId:string, origin:string}|null} the open ask
   */
  function requestPending({ machineId, machineName, callerSessionId, leadSessionId, origin, tool, toolTier, sessionTitle, leadTitle, ttlSec } = {}) {
    const id = String(machineId || '');
    const session = String(callerSessionId || '');
    const wanted = normalizeOrigin(origin);
    if (!id || !session || !wanted) return null;
    const key = pendingKey(id, session, wanted);
    const nowMs = now();
    const existingId = browserPendingIndex.get(key);
    const existing = existingId ? pending.get(existingId) : null;
    if (existing && Number(existing.expiresAt) > nowMs) return { ...existing };
    prunePending();
    const ttl = Math.min(
      BROWSER_PENDING_MAX_TTL_SEC,
      Math.max(BROWSER_PENDING_MIN_TTL_SEC, Number.isFinite(Number(ttlSec)) && Number(ttlSec) > 0 ? Math.trunc(Number(ttlSec)) : BROWSER_PENDING_TTL_SEC),
    );
    const row = {
      id: deps().randomUUID(),
      machineId: id,
      machineName: String(machineName || ''),
      callerSessionId: session,
      // A worker's ask is answered at its LEAD's tab; the page uses this to say whose card it is.
      leadSessionId: leadSessionId === undefined || leadSessionId === null ? null : String(leadSessionId),
      tier: 'browser',
      // The marker that makes this row a browser ask wherever pending rows are rendered.
      kind: 'browser',
      op: String(tool || ''),
      // The facts the grant card renders — the TOOL's own tier (never the lane
      // tier, which is always 'browser' here) and the two session labels the owner reads. `''` when
      // the door could not resolve one, never a fabricated value.
      toolTier: String(toolTier || ''),
      sessionTitle: String(sessionTitle || ''),
      leadTitle: String(leadTitle || ''),
      summary: wanted,
      origin: wanted,
      at: nowMs,
      expiresAt: nowMs + ttl * 1000,
    };
    pending.set(row.id, row);
    browserPendingIndex.set(key, row.id);
    broadcast({ type: 'hub-bridge-pending', pending: row });
    // A NEW browser ask is a new owner ask, so the outbox is dirtied in the same breath —
    // exactly as the plain pending row does. The dedupe hit above returns earlier and fires nothing.
    _noteOwnerAsk();
    return { ...row };
  }

  /**
   * Drop the browser asks a browser grant answers (restricted to the origins it granted): granting
   * `https://a.example` leaves a pending ask for `https://b.example` OPEN, because the owner has not
   * answered it. An empty/absent origins list clears none — a browser grant with no origins grants no
   * origin, so it answers nothing.
   *
   * @returns {object[]} the ROWS it removed (a snapshot each), because the caller needs to know WHO
   *   asked: an ask recorded by a delegated worker is answered at its lead, and the worker's own grant
   *   then has to be re-derived from the lead's new one.
   */
  function clearPending(machineId, callerSessionId, origins) {
    const id = String(machineId || '');
    const session = String(callerSessionId || '');
    const wanted = new Set((Array.isArray(origins) ? origins : []).map((value) => normalizeOrigin(value)).filter(Boolean));
    const everySession = session === allSessions;
    const removedIds = [];
    const rows = [];
    for (const [key, row] of [...pending.entries()]) {
      if (row.kind !== 'browser') continue;
      if (row.machineId !== id) continue;
      // The ask's own session, OR a worker's ask whose LEAD is this session: the owner answers a
      // worker's ask on the lead's card, so the lead's grant is the one that answers it.
      const mine = row.callerSessionId === session
        || (row.leadSessionId != null && String(row.leadSessionId) === session);
      if (!everySession && !mine) continue;
      if (!wanted.has(row.origin)) continue;
      pending.delete(key);
      browserPendingIndex.delete(pendingKey(row.machineId, row.callerSessionId, row.origin));
      removedIds.push(key);
      rows.push({ ...row });
    }
    if (removedIds.length) broadcastCleared(removedIds);
    return rows;
  }

  /** Drop ONE ask row's index entry (the store's `denyPending` removed the row itself). */
  function forgetPending(row) {
    if (!row) return false;
    return browserPendingIndex.delete(pendingKey(row.machineId, row.callerSessionId, row.origin));
  }

  /**
   * A delegated worker's browser access is ALWAYS derived from
   * its lead's — so when the owner answers a worker's ask at the lead's card, the lead's new grant alone
   * would leave the worker refused (its derivation happened once, at worker start). This re-derives the
   * asking worker's grant from the lead's NEW one, for exactly the origin(s) the ask named.
   *
   * Only the sessions that actually ASKED are derived: a different worker of the same lead that never
   * opened an ask stays refused until its own ask is answered (or its lead re-delegates it with
   * `browser:true`). That is the narrower of the two behaviours and matches the "origins ⊆ lead's".
   *
   * Best-effort by design: the lead's grant is already stored and answered, so a derivation refusal is
   * reported, never thrown — the owner's approval must not fail because a worker's id went stale.
   *
   * @returns {Promise<string[]>} the worker session ids that were (re-)granted
   */
  async function rederiveWorkers({ machineId, leadSessionId, asks, mode, developer, ttlSec }) {
    const lead = String(leadSessionId || '');
    if (!lead) return [];
    const derived = [];
    for (const ask of Array.isArray(asks) ? asks : []) {
      const worker = String((ask && ask.callerSessionId) || '');
      // The lead's own ask is already answered by the grant just stored, and an ask with no worker is
      // not a derivation at all.
      if (!worker || worker === lead) continue;
      const origins = Array.isArray(ask.origins) && ask.origins.length ? ask.origins.slice() : [ask.origin];
      try {
        const result = await grantDerived({ machineId, leadSessionId: lead, workerSessionId: worker, origins, mode, developer, ttlSec });
        if (result && result.ok === true) derived.push(worker);
        else {
          // REPORT (console only): the lead keeps its grant; only the worker stays refused, with the
          // reason the derivation itself named.
          console.warn(`[hub-bridge] could not derive ${worker}'s browser grant from ${lead}'s: ${String((result && result.message) || (result && result.code) || 'refused')}`);
        }
      } catch (error) {
        console.warn(`[hub-bridge] browser grant derivation for ${worker} failed: ${(error && error.message) || error}`);
      }
    }
    return derived;
  }

  /** Tests only: forget every browser row (the store's `_resetForTests`). */
  function reset() {
    browserGrants.clear();
    browserPendingIndex.clear();
    ttlFile.clear();
  }

  // The store owns the "a session mid-ask is a real session" fact, so it installs the
  // source itself. It closes over maps that `reset()` only CLEARS, so the seam survives a test reset —
  // and a test that replaces the identity seam with catalog fakes still resolves against real rows.
  configureBrowserSessionSource(liveSessionIdsFor);

  return {
    BROWSER_MODES,
    BROWSER_PENDING_TTL_SEC,
    BROWSER_PENDING_MAX_TTL_SEC,
    DURABLE_EXPIRES_AT,
    normalizeOrigin,
    normalizeFields: normalizeBrowserFields,
    mergeOrigins: mergeBrowserOrigins,
    grantFor,
    setGrant,
    // The TTL file's two door hooks — the
    // snapshot the store writes and the hydrate that re-creates a persisted row (`browserGrantFileHooks`).
    listGrantRows: ttlFile.list,
    restoreGrant: ttlFile.restore,
    dropGrant,
    dropDerived,
    hasLiveGrant,
    grantDerived,
    prunePending,
    requestPending,
    clearPending,
    forgetPending,
    rederiveWorkers,
    reset,
  };
}

module.exports = {
  createBrowserAccess,
  normalizeOrigin,
  normalizeBrowserFields,
  mergeBrowserOrigins,
  BROWSER_MODES,
  BROWSER_PENDING_TTL_SEC,
  BROWSER_PENDING_MAX_TTL_SEC,
  DURABLE_EXPIRES_AT, // The ask row's identity facts and the sentence the owner reads.
  MACHINE_SESSIONS_LIMIT,
  GRANT_SESSION_PREFIX_MIN,
  configureIdentity,
  configureBrowserSessionSource,
  liveBrowserSessionIds,
  machineSessionsFor,
  listMachineSessions,
  sessionLabelFor,
  machineNameFor,
  resolveGrantSession,
  browserAskSessionLabel,
  browserAskSentence,
};
