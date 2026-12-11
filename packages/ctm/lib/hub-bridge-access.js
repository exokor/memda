'use strict';

// The ACCESS DECISION for a hub-bridge op — may this caller session run this tier on THIS
// machine, and if not, what does the hub tell the agent and the user?
//
//   Grants, on TWO axes.
//        A grant is keyed (machineId, callerSessionId, tier) and covers only its own tier (`exec`
//        implies `read`). SCOPE is one caller session, or every session of that machine written
//        `callerSessionId: '*'` (ALL_SESSIONS). DURATION is a TTL (default 3600 s, hard max 28800 s) or
//        `always: true`. BOTH kinds now survive a CTM process restart: `always` rows live in the trust
//        file's `grants` array, and TTL rows live in their own `<dataDir>/hub-bridge-ttl-grants.json`
//        with their absolute expiry, owned by lib/hub-bridge-ttl-grants.js — a hub restart keeps an
//        approval; only a HOST reboot revokes one (a row minted before the host booted is dropped at
//        hydrate). Neither axis ever writes machine trust or the mesh.
//        Minted only by a user principal (`POST /api/hub-bridge/grants`, lib/api/hub-bridge.js). To
//        keep it testable the clock is INJECTED (`deps.now`), never read directly.
//   Requested, never ambient. A refusal at trust `ask` records ONE pending row per
//        (machineId, callerSessionId, tier) — a second call while it is open adds no row and
//        re-broadcasts nothing — and answers `hub_grant_required` with that row's id.
//   Trust policy per machine, set on the machine that does the work. `getDataDir()/hub-bridge-trust.json`
//        (mode 0600, atomic tmp+rename) holds `{ v:1, default:'ask', machines:{ [instanceId]: 'ask'|'always'|'never'|'pool' },
//        grants:[ {machineId, callerSessionId, tier, at} ] }`. `always` is an implicit grant of every
//        tier to every session of that member (audited, no TTL); `never` refuses with
//        `hub_bridge_denied` and creates NO pending row; `ask` is the flow. `grants` holds the
//        machine-scoped and durable grants and is written ONLY by grant/revoke (a trust
//        PUT carries it through untouched). The file is re-read per decision (mtime+size cached), so a
//        change applies to the next call.
//        The file may also hold
//        the value `pool` — "trust once per machine, for the machines that are current members of MY
//        pool" — as its `default` or for one machine. trustFor() RESOLVES it on every read
//        (`_resolveTrust`): a current member of the local pool reads 'always', and so does THIS machine
//        itself (`_poolHasSelf` — membership
//        excludes self by construction, but the local-origin relay lane's actor IS this machine, so a
//        pooled machine must trust its own sessions), while everybody else reads 'ask'. The whole value
//        reads 'ask' while CTM_POOL_EASY is off. No consumer of trustFor() (the mesh, the
//        decision, the status page) has to know the value exists. The file version stays v:1: the value
//        is additive and `machines` keys were always free-form.
//   Audited. `argsDigest` is sha256(JSON(args)) and the RAW args are never written.
//
// Everything is injectable (`configure`) and the process singleton is wired once at boot in server.js.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { getDataDir } = require('./data-dir');
const { createAuditStore } = require('./hub-bridge-audit-store');
const { poolEasyEnabled } = require('./pool-easy-flag');
// The TTL-grant STORE and
// its `<dataDir>/hub-bridge-ttl-grants.json` mirror, extracted to its own module to hold this
// file past its 1500-line ceiling (tools/file-size-lint.js) — the same cure lib/hub-bridge-browser-access.js
// already is for the browser half. Every name it owns is re-exported below, so no caller changes.
// The TTL-grant store and
// its durable mirror, plus the TTL VOCABULARY that moved with it (the clamp, the post-condition,
// the restore row's audit fields) — the same extraction lib/hub-bridge-browser-access.js already is,
// to hold this file under its 1500-line ceiling. Every name below is re-exported, so no caller changes.
const {
  TTL_GRANTS_FILE, DEFAULT_TTL_SEC, MAX_TTL_SEC, clampTtlSec: _clampTtlSec,
  grantRow: _grantRow, grantScope: _scopeOf, decorateAuditRow, createTtlGrantStore,
} = require('./hub-bridge-ttl-grants');
// (this file's browser half, extracted to keep this file under its
// 1500-line ceiling): the browser GRANT rows + the browser ASK rows + the origin merge. It is a factory
// over the state this store owns, so the two files share ONE set of maps; every name it owns is
// re-exported below, so no caller of this module changes.
const browserAccessModule = require('./hub-bridge-browser-access');
const {
  createBrowserAccess, normalizeOrigin, DURABLE_EXPIRES_AT, BROWSER_PENDING_TTL_SEC, BROWSER_PENDING_MAX_TTL_SEC,
} = browserAccessModule;
// The pending ASK
// rows, their dedupe index, their last-ask stamps, the prune, the decision TOMBSTONES and their
// `<dataDir>/hub-bridge-pending.json` mirror. Extracted to its own module (the same cure the TTL-grant
// store and the browser half above already are) because they did not fit this file's 1500-line
// ceiling: an ask now lives 24 h from its last ask — or 30 min of silence — and survives
// a restart. Its names are re-exported below; ASK_IDLE_TTL_MS is read from the store module itself.
const { PENDING_FILE, PENDING_TTL_SEC, createPendingStore } = require('./hub-bridge-pending');
const { unmatchableReason, isUnmatchableRow, logGrant, boundTitle } = require('./hub-bridge-grant-hygiene'); // (a LEAF: no lib cycle)
// The last-Allow RECALL, in its own LEAF module.
const { createLastAllowed, LAST_ALLOWED_FILE } = require('./hub-bridge-last-allowed');

const TRUST_FILE = 'hub-bridge-trust.json';
const AUDIT_FILE = 'hub-bridge-audit.jsonl';

// `pool` joins the vocabulary. It is not a fourth policy of its own — it is
// MEMBERSHIP-RELATIVE and is resolved away by `_resolveTrust()` below, so nothing downstream ever
// sees it (the mesh, the decision and the status page all read trustFor()).
const TRUST_VALUES = Object.freeze(['ask', 'always', 'never', 'pool']);
// The known tiers, ordered for display only. Coverage is NOT by rank: `exec` implies `read`
// and nothing else — a `browser` grant gives no shell, and an `exec` grant drives no browser
// (IMPLIES below). "always covers every tier" is the trust check in decide(), not a grant.
const TIER_RANK = Object.freeze({ none: 0, read: 1, exec: 2, browser: 3 });
const IMPLIES = Object.freeze({ read: ['read'], exec: ['exec', 'read'], browser: ['browser'] });
// How long a Deny is REMEMBERED. One
// hour is deliberate — the same length as DEFAULT_TTL_SEC, so a refusal and an approval age alike.
const DENY_TTL_SEC = 3600;
// How long an ask lives, measured from its LAST ask — and the file it is mirrored
// to. Both, and the whole pending store, live in lib/hub-bridge-pending.js; they are re-exported below
// so no caller of this module changes.
const SUMMARY_MAX = 120;
// The audit row's `target` is the display name a caller typed — bounded like every
// other free-form string that reaches the log.
const RELAY_TARGET_MAX = 160;
const AUDIT_DEFAULT_LIMIT = 20;
const AUDIT_MAX_LIMIT = 200;
const TRUST_FILE_MODE = 0o600;
// The redacted label's charset/length — anything else is dropped rather than written.
const LABEL_RE = /^[A-Za-z0-9._+-]{1,32}$/;
// exec: a leading `NAME=value` env assignment is not the program.
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// The machine-scope sentinel. A grant (or a request) whose callerSessionId is ALL_SESSIONS
// stands for "every session of that machine" on the wire, in memory and on disk. Real caller session
// ids are UUIDs, so the sentinel can never collide with one — and decide() REFUSES a caller that
// claims to be '*' or empty, so a box can never impersonate "all sessions".
const ALL_SESSIONS = '*';

let _deps = null;
// `${machineId}\u0000${callerSessionId}\u0000${tier}` -> { machineId, callerSessionId,
// tier, expiresAt }. A DENIED triple — the toolbar's Deny — so the next call is refused with
// `hub_grant_denied` instead of raising the same row again (the flood's other half). In memory and
// NOT persisted, unlike the asks themselves: a restart forgets it, and a grant for a
// covered triple clears it. The asks, their index, their ask stamps and their tombstones live in
// lib/hub-bridge-pending.js — this map is only the latch on top of them.
const _denied = new Map();
// The asks themselves — rows, index, last-ask stamps, tombstones and their
// `<dataDir>/hub-bridge-pending.json` mirror — behind ONE explicit interface
// (lib/hub-bridge-pending.js). It hands out the SHARED pending map the browser half below also writes.
const _pendingStore = createPendingStore({
  fileMode: TRUST_FILE_MODE, // The same owner-only mode as the trust file
  dataDir: _dataDir,
  now: () => Number(_d().now()) || 0,
  configured: () => !!_deps,
  randomUUID: () => _d().randomUUID(),
  // The store's ONE synchronous read of its own file, kept HERE so the sync path stays on this
  // file's single, already-reviewable read (bin/main-thread-lint.js). Injected, not required.
  readTextFile: (file) => _readTextFileSync(file),
  broadcast: (frame) => _broadcast(frame),
  broadcastCleared: (ids) => _broadcastCleared(ids),
  noteOwnerAskChange: (reason) => _noteOwnerAskChange(reason),
  // A browser ask lives in the same map; the browser half owns its own index entry.
  forgetBrowserRow: (row) => _browser.forgetPending(row),
  audit: (entry) => audit(entry),
});
// The browser half (lib/hub-bridge-browser-access.js). The interface is deliberately small and explicit:
// the SHARED pending map (a browser ask lives in the same list the banners read), this store's deps, its
// pair-key builder, the '*' sentinel, its trust reads and its own writer.
const _browser = createBrowserAccess({
  pending: _pendingStore.pending,
  deps: () => _d(),
  pairKey: _pairKey,
  allSessions: ALL_SESSIONS,
  persistedGrant: _persistedGrant,
  readTrust,
  grantGrants: (options) => grantGrants(options),
  clampTtlSec: _clampTtlSec,
  broadcast: (frame) => _broadcast(frame),
  broadcastCleared: (ids) => _broadcastCleared(ids),
  // A NEW browser ask dirties the
  // owner-ask outbox the same way a plain pending row does — the browser half calls back HERE, so the
  // one hint rule stays in this file (`_noteOwnerAskChange`, next to `_broadcast`).
  noteOwnerAskChange: (reason) => _noteOwnerAskChange(reason),
});
// This store's data dir, clock and the SAME `_readTextFileSync` the pending store reads through (no
// new sync read, no new mode literal — `fileMode` is this file's own owner-only constant).
const _lastAllowed = createLastAllowed({ file: () => path.join(_dataDir(), LAST_ALLOWED_FILE), fileMode: TRUST_FILE_MODE, readTextFile: _readTextFileSync, now: () => Number(_d().now()) || 0, log: (message) => console.warn(`[hub-bridge-last-allowed] ${message}`) });
const lastAllowedFor = (machineId, callerSessionId, tier) => _lastAllowed.get(machineId, callerSessionId, tier);
// The browser
// ask's own machine/session resolver reads THIS store's identity — the same `selfInstanceId` dep the
// pool-self trust read uses (server/init/13.js wires it to lib/hub-bridge.js `selfIdentity()`). Read
// LAZILY, so boot wiring that runs after this module loads is picked up, and never by requiring
// lib/hub-bridge.js from the browser half (lib/hub-bridge.js requires the door executor, which
// requires that half — the lib/** cycle ceiling is 0).
browserAccessModule.configureIdentity({
  selfInstanceId: () => {
    const read = _d().selfInstanceId;
    return typeof read === 'function' ? String(read() || '') : '';
  },
});
// mtime+size cache for the trust file (re-read per decision, cheap when unchanged).
let _trustCache = { file: '', mtimeMs: -1, size: -1, value: null };
// Every trust-file write (trust PUTs AND the durable grants) runs through this one chain, so
// two concurrent writers cannot both read the same "current" and lose one of the two rows.
let _trustWriteChain = Promise.resolve();
// The TTL rows and their file, behind ONE explicit interface
// (lib/hub-bridge-ttl-grants.js). It takes this store's own data dir, clock, host-boot instant, audit
// writer, write chain, pair key, tier policy and the durable-grant lookup, and the browser half's
// door rows — never its maps.
const _ttlGrants = createTtlGrantStore({
  fileMode: TRUST_FILE_MODE, // The same owner-only mode as the trust file
  dataDir: _dataDir,
  now: () => Number(_d().now()) || 0,
  hostBootMs: () => _d().hostBootMs,
  configured: () => !!_deps,
  audit: (entry) => audit(entry),
  chainWrite: (run) => _chainTrustWrite(run),
  pairKey: _pairKey,
  allSessions: ALL_SESSIONS,
  isValidTier,
  coversTier: covers,
  persistedGrant: (machineId, callerSessionId, tier) => _persistedGrant(machineId, callerSessionId, tier),
  maxTtlSec: MAX_TTL_SEC,
  normalizeOrigin,
  doors: { rows: () => _browser.listGrantRows(), restore: (row) => _browser.restoreGrant(row) },
});

const DEFAULT_DEPS = {
  now: () => Date.now(),
  randomUUID: () => crypto.randomUUID(),
  // (frame) => void — the hub browser fan-out (hub-bridge-pending). Absent in tests that only care
  // about the decision.
  broadcast: null,
  // `(reason) => void`, fired next
  // to `broadcast` when a pending ask is raised or cleared. LAZY by call site (`_d()` per event), so
  // boot wiring may set it after this module is first configured. Absent = no hint (today's behaviour).
  onPendingChange: null,
  dataDir: '',
  // The pool whose membership resolves the `pool` trust value. LAZY (a function, so
  // the require runs on the first 'pool' read, never at module load), exactly like every other
  // production wiring in lib/** — a unit test injects a plain `{ isMember }` and never loads the pool
  // store. lib/machine-pool.js is a LEAF and requires nothing from this file, so this edge adds no
  // cycle (lib/** cycle ceiling is 0).
  pool: () => require('./machine-pool').getMachinePool(),
  // This machine's own instance id — the
  // id `hubBridge.selfIdentity()` publishes (wired in server/init/13.js). LAZY (`() => string`), read
  // per decision exactly like `pool` above, and never a peer's claim: it is what makes the LOCAL-origin
  // relay lane's actor (this machine) count as a member of its own pool. A missing dep, an empty value
  // or a throw reads "not self" (the strict answer). Never `require('./hub-bridge')` from here — the
  // lib cycle ceiling is 0.
  selfInstanceId: null,
};

function configure(deps = {}) {
  _deps = { ...DEFAULT_DEPS, ...(deps || {}) };
  return _deps;
}

function _d() {
  return _deps || DEFAULT_DEPS;
}

function _dataDir() {
  const injected = _d().dataDir;
  try {
    return path.resolve(String(injected || getDataDir()));
  } catch {
    // expected: an unresolvable data dir still yields a usable absolute path for the default.
    return path.resolve(getDataDir());
  }
}

/** The trust file's absolute path. */
function trustPath() {
  return path.join(_dataDir(), TRUST_FILE);
}

/** The audit log's absolute path. */
function auditPath() {
  return path.join(_dataDir(), AUDIT_FILE);
}

/** The TTL grants' absolute path — `<dataDir>/hub-bridge-ttl-grants.json`. */
function ttlGrantsPath() {
  return _ttlGrants.filePath();
}

/** The pending asks' absolute path — `<dataDir>/hub-bridge-pending.json`. */
function pendingPath() {
  return _pendingStore.filePath();
}

/**
 * The pending file's ONE synchronous read, injected into lib/hub-bridge-pending.js so its
 * lazy hydrate completes before the first synchronous decide() — the same shape as the trust file's
 * read below (null when the file does not exist yet; any other error propagates so the store can audit
 * it as `pending_restore ok:false`).
 * @returns {string|null}
 */
function _readTextFileSync(file) {
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null; // expected: nothing was ever persisted — a normal first boot
    throw error; // REPORT: the store audits an unreadable pending file itself
  }
  return text;
}

/**
 * What happened to one ask id — `{outcome:'allow'|'deny'|'expired', at}`, or null
 * while it is still open (or was never seen). This is what lets a decision on a vanished ask say
 * `already_decided` with its outcome instead of dropping the row silently (lib/owner-asks-decide.js).
 */
function pendingTombstoneOf(id) {
  return _pendingStore.tombstoneOf(id);
}

/** Resolves once every queued write of `<dataDir>/hub-bridge-pending.json` has landed. */
function flushPending() {
  return _pendingStore.settled();
}

/** Ranks for the two tiers an op may declare, in ascending order (exported for the tests). */
function tierRank(tier) {
  return Object.prototype.hasOwnProperty.call(TIER_RANK, String(tier)) ? TIER_RANK[String(tier)] : -1;
}

function isValidTier(tier) {
  return tierRank(tier) >= 0;
}

/** Does a grant of `grantTier` satisfy a request for `tier`? (only exec implies read) */
function covers(grantTier, tier) {
  const implied = IMPLIES[String(grantTier)];
  return Array.isArray(implied) && implied.includes(String(tier));
}

/** A refusal/validation failure as this module speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Fan one browser frame out (the `hub-bridge-pending`, and its `-cleared` twin). Best-effort: a
 * dead browser socket must never fail the decision that triggered the frame.
 */
function _broadcast(frame) {
  const broadcast = _d().broadcast;
  if (typeof broadcast !== 'function') return;
  try {
    broadcast(frame);
  } catch {
    // expected: the fan-out is best-effort — a dead browser socket must never fail a decision.
  }
}

/**
 * An access ask was raised or
 * cleared, so the OWNER-ASK outbox is dirty. OPTIONAL dep: unwired keeps today's behaviour exactly.
 * Fired NEXT TO `_broadcast`, never instead of it — the local toolbar banner and the owner-wide
 * inbox are two readers of one event, not two versions of it.
 */
function _noteOwnerAskChange(reason) {
  // owner-allow-never-a-no-op: production never injects `onPendingChange` (server/init/13.js
  // configures only now/dataDir/broadcast/selfInstanceId), so the fallback is the process's published
  // owner-ask outbox (lib/owner-asks.js setActiveOutbox, set by lib/api/owner-asks.js at boot). Lazy
  // require: lib/owner-asks.js loads the browser store, so a top-level edge would be a load-order cycle.
  const injected = _d().onPendingChange;
  const outbox = typeof injected === 'function' ? null : require('./owner-asks').activeOutbox();
  const notify = typeof injected === 'function' ? injected : (outbox ? () => outbox.markDirty(reason || 'access') : null);
  if (typeof notify !== 'function') return;
  try {
    notify(reason);
  } catch {
    // expected: the owner-ask hint is best-effort — a fault there must never fail a decision.
  }
}

/**
 * Tell every browser which pending rows just went away, so a toolbar banner can hide
 * without a re-read. Fires ONCE per removal batch and NEVER when nothing was removed.
 * @param {string[]} ids the removed pending row ids
 * @returns {boolean} whether a frame was broadcast
 */
function _broadcastCleared(ids) {
  const list = (Array.isArray(ids) ? ids : []).map((id) => String(id || '')).filter(Boolean);
  if (!list.length) return false;
  _broadcast({ type: 'hub-bridge-pending-cleared', ids: list });
  _noteOwnerAskChange('access');
  return true;
}

function _pairKey(machineId, callerSessionId) {
  return `${machineId}\u0000${callerSessionId}`;
}

// The browser fields (normalizeOrigin, normalizeBrowserFields, the origin merge and the grant
// row) live in lib/hub-bridge-browser-access.js — see the require at the top of this file.

// ---------------------------------------------------------------------------------------------
// The trust file
// ---------------------------------------------------------------------------------------------

/** The one shape a persisted grant row may take, or null when the row is not one. */
function _sanitizeGrantRow(row) {
  if (!row || typeof row !== 'object') return null;
  const machineId = String(row.machineId || '');
  const callerSessionId = String(row.callerSessionId || '');
  const tier = String(row.tier || '');
  if (!machineId || !callerSessionId) return null;
  if (!isValidTier(tier) || tier === 'none') return null;
  return { machineId, callerSessionId, tier, at: Number(row.at) || 0 };
}

/** The `grants`: keep the valid rows, drop exact (machineId, callerSessionId, tier) duplicates. */
function _sanitizeGrants(input) {
  const rows = Array.isArray(input) ? input : [];
  const out = [];
  const seen = new Set();
  for (const raw of rows) {
    const row = _sanitizeGrantRow(raw);
    if (!row) continue;
    const key = `${row.machineId}\u0000${row.callerSessionId}\u0000${row.tier}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/** Coerce anything read off disk (or off the wire) into the shape; unknown values collapse to ask. */
function sanitizeTrust(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const out = { v: 1, default: 'ask', machines: {}, grants: [] };
  if (TRUST_VALUES.includes(raw.default)) out.default = raw.default;
  const machines = raw.machines && typeof raw.machines === 'object' ? raw.machines : {};
  for (const [id, value] of Object.entries(machines)) {
    if (!id) continue;
    if (TRUST_VALUES.includes(value)) out.machines[String(id)] = value;
  }
  out.grants = _sanitizeGrants(raw.grants);
  return out;
}

/**
 * The trust policy in force right now. Re-read per call, but only when the file's mtime/size changed
 * ("the policy is read when each request is handled"). A missing or unreadable file is the
 * documented default (`{v:1, default:'ask', machines:{}}`) — never a crash, never a silent 'always'.
 */
function readTrust() {
  const file = trustPath();
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null; // expected: no trust file yet — the default policy applies
  }
  if (!stat) {
    _trustCache = { file, mtimeMs: -1, size: -1, value: sanitizeTrust(null) };
    return _trustCache.value;
  }
  if (_trustCache.file === file && _trustCache.mtimeMs === stat.mtimeMs && _trustCache.size === stat.size) {
    return _trustCache.value;
  }
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    text = ''; // REPORT via the default below: an unreadable trust file reads as 'ask' (fail to the ask flow, not to ambient trust)
  }
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null; // expected: a half-written or hand-broken file collapses to the default policy
  }
  const value = sanitizeTrust(parsed);
  _trustCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, value };
  return value;
}

/**
 * The pool this process resolves `pool` against, or null when there is none
 * (an unconfigured harness, or a boot that has not loaded the singleton yet). Never throws: a faulted
 * pool read is "no membership", which is the strict answer below, never a silent 'always'.
 */
function _poolStore() {
  const source = _d().pool;
  try {
    return typeof source === 'function' ? source() : source;
  } catch {
    return null; // expected: no pool store in this process — then nothing is a member
  }
}

/** Is `machineId` a current member of this machine's pool? (the set, in-memory and synchronous) */
function _isPoolMember(machineId) {
  const pool = _poolStore();
  if (!pool || typeof pool.isMember !== 'function') return false;
  try {
    return pool.isMember(machineId) === true;
  } catch {
    return false; // expected: an unreadable pool is not a grant (fail to the ask flow, never to ambient trust)
  }
}

/**
 * Is `machineId` THIS machine? True only when the injected `selfInstanceId` is a
 * function returning a non-empty string equal to `machineId`. A missing dep, an empty value or a throw
 * is "not self" — the strict answer, which just keeps the ask flow.
 */
function _isSelf(machineId) {
  const source = _d().selfInstanceId;
  if (typeof source !== 'function') return false;
  try {
    const self = String(source() || '');
    return !!self && self === machineId;
  } catch {
    return false; // expected: no identity yet — not self (the strict answer)
  }
}

/**
 * `machineId` counts as a member of its own pool while one exists. A pool without
 * `hasPool` (an older/unconfigured store) and a pool read that throws both read false, so a
 * `default:'pool'` with no pool keeps meaning "trust nobody".
 */
function _poolHasSelf(machineId) {
  if (!_isSelf(machineId)) return false;
  const pool = _poolStore();
  if (!pool || typeof pool.hasPool !== 'function') return false;
  try {
    return pool.hasPool() === true;
  } catch {
    return false; // expected: an unreadable pool is not a grant — self reads 'ask' with everything else
  }
}

/**
 * ONE stored value -> the value in force. Every other value passes through unchanged (and an
 * unknown one reads 'ask', as before). `pool` is the only value that needs the machine id: it means
 * 'always' for a CURRENT pool member — and,
 * for THIS machine itself while a pool exists (membership excludes self by construction, but the local
 * session is not a peer claim: the local-origin relay lane's actor is this machine) — and 'ask' for
 * everything else, and 'ask' for everything at all while CTM_POOL_EASY is off ("trust value
 * 'pool' reads as 'ask'").
 */
function _resolveTrust(value, machineId) {
  if (value === 'pool') {
    if (!poolEasyEnabled()) return 'ask';
    const id = String(machineId || '');
    return (_isPoolMember(id) || _poolHasSelf(id)) ? 'always' : 'ask';
  }
  return TRUST_VALUES.includes(value) ? value : 'ask';
}

/** The trust value for one machine: its own row, else the file default, resolved. */
function trustFor(machineId) {
  const trust = readTrust();
  const id = String(machineId || '');
  const value = Object.prototype.hasOwnProperty.call(trust.machines, id) ? trust.machines[id] : trust.default;
  return _resolveTrust(value, id);
}

/**
 * Merge-and-write the trust policy atomically (tmp + rename, mode 0600). `patch.machines` is merged
 * per id; a `null`/`''` value for an id REMOVES that id's row (back to the default). Values are
 * validated against ask|always|never|pool (the file version stays v:1) and a bad one
 * rejects `trust_value_invalid` (the route answers
 * 400). `patch.grants` is IGNORED: the durable grants ride through untouched, so a trust PUT
 * can neither add nor drop one (only grantGrants/revokeGrants write grants). Async: a write never
 * runs on the hub's main loop (a loaded disk must not freeze the UI).
 */
async function writeTrust(patch = {}) {
  const raw = patch && typeof patch === 'object' ? patch : {};
  if (raw.default !== undefined && !TRUST_VALUES.includes(raw.default)) {
    throw _namedError('trust_value_invalid', `default must be one of ${TRUST_VALUES.join('|')}`);
  }
  const incoming = raw.machines && typeof raw.machines === 'object' ? raw.machines : {};
  for (const [id, value] of Object.entries(incoming)) {
    if (!id || value === null || value === '') continue;
    if (!TRUST_VALUES.includes(value)) {
      throw _namedError('trust_value_invalid', `machines['${id}'] must be one of ${TRUST_VALUES.join('|')}`);
    }
  }
  const next = await _chainTrustWrite(async () => {
    const current = readTrust();
    const machines = { ...current.machines };
    for (const [id, value] of Object.entries(incoming)) {
      if (!id) continue;
      if (value === null || value === '') {
        delete machines[id];
        continue;
      }
      machines[id] = value;
    }
    const value = sanitizeTrust({
      v: 1,
      default: raw.default !== undefined ? raw.default : current.default,
      machines,
      // A trust PUT can never add or drop a grant — the durable rows ride through untouched.
      grants: current.grants,
    });
    await _writeTrustFile(value);
    return value;
  });
  _clearPendingTrusted();
  // Durability: a trust write that answers an ask is not finished while that ask's file write is
  // still in flight — the caller (and the route that awaits it) sees no half-written sibling.
  await _pendingStore.settled();
  return next;
}

/**
 * Run one trust-file write at a time. The chain NEVER rejects (a failed write must not poison the
 * queue for the writes behind it); the caller still sees its own rejection through the returned
 * promise. Both writeTrust and the durable grants go through here.
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
function _chainTrustWrite(run) {
  const result = _trustWriteChain.then(run);
  _trustWriteChain = result.then(() => {}, () => {});
  return result;
}

/**
 * Write the whole trust object atomically (tmp + rename, mode 0600) and become the cache's truth.
 * Shared by writeTrust and the `always` grant writes, so both leave the exact same file on disk.
 * @param {{v:number, default:string, machines:object, grants:Array}} next
 */
async function _writeTrustFile(next) {
  const file = trustPath();
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // The spirit (no partial file ever visible): write a sibling tmp then rename over the target.
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: TRUST_FILE_MODE });
  await fs.promises.rename(tmp, file);
  // The rename may keep the same mtime tick; trust the value we just wrote rather than the stat cache.
  _trustCache = { file, mtimeMs: -1, size: -1, value: next };
  return next;
}

/**
 * A trust write that makes a machine 'always' has answered its open asks (the [Always allow] button, or
 * the card select / page switch): drop them and broadcast ONE cleared frame, so no banner keeps asking.
 */
function _clearPendingTrusted() {
  // The store removes the rows, hands each browser row back to its own half, remembers
  // every ask it answered (the `allow` tombstone) and broadcasts ONE cleared frame.
  const cleared = _pendingStore.clear((row) => trustFor(row.machineId) === 'always');
  return cleared.length > 0;
}

// ---------------------------------------------------------------------------------------------
// Grants (one session or the whole machine × a TTL or `always`)
// ---------------------------------------------------------------------------------------------

// The scope vocabulary and the wire/route shape of one grant row (`_scopeOf` / `_grantRow`) moved to
// lib/hub-bridge-ttl-grants.js with the TTL rows they describe; they are bound from the require above
// and both take the machine-scope sentinel as their last/first argument.

/** Does a durable row for this exact pair cover `tier`? The trust file is the source of truth. */
function _persistedGrant(machineId, callerSessionId, tier) {
  return readTrust().grants.some((row) => row.machineId === machineId
    && row.callerSessionId === callerSessionId
    && covers(row.tier, tier));
}

/**
 * Does this mint carry any of the
 * CHROME DOOR's own fields — a non-empty `origins` list, a `mode`, a `developer` toggle, a non-empty
 * `sharedPageIds`, or a `leadSessionId`?
 *
 * This is the split the fix rests on. Every door mint sends `origins` (the grant card and
 * lib/owner-asks-decide.js both do); the GENERIC gate's card never does (public/js/machine-pool-shared.js
 * `hubBridgeGrantBody` sends the scope and duration alone). A `true` answer means "this is a grant on the
 * owner's real Chrome, per origin" — and every `_browser.*` call in `grantGrants` keeps today's
 * behaviour byte for byte. A `false` answer means the origin-less generic ask: it may be machine-scoped
 * and/or durable exactly like a read/exec grant, and it never touches the door at all.
 * @returns {boolean}
 */
function _hasDoorFields({ origins, mode, developer, sharedPageIds, leadSessionId } = {}) {
  return (Array.isArray(origins) && origins.length > 0)
    || mode !== undefined
    || developer !== undefined
    || (Array.isArray(sharedPageIds) && sharedPageIds.length > 0)
    || !!leadSessionId;
}

/**
 * Mint (or refresh) a grant on both axes. `callerSessionId` is one session — or ALL_SESSIONS
 * for every session of the machine.
 *   - `always !== true`: a TTL grant. `ttlSec` defaults to 3600 and is capped at 28800;
 *     mirrors it to `hub-bridge-ttl-grants.json`, so a CTM restart keeps it — only its expiry (or a
 *     host reboot) revokes it.
 *   - `always === true`: a durable row `{machineId, callerSessionId, tier, at}` appended to the trust
 *     file through the same atomic write as writeTrust, idempotent per triple; `ttlSec` is
 *     ignored. It never touches `machines`, never calls the mesh, and survives a restart.
 * Both clear the pending rows the grant answers and broadcast ONE cleared frame.
 *
 * Enforced HERE so every caller (the card, "Add browser access", a derived
 * re-grant) gets it: a `browser` grant's origins MERGE (live ∪ requested — mode/developer/pageIds still
 * come from this request alone), and its expiry is the LATER of this request's ttl and the live grant's,
 * so an approval never shortens what the session already holds.
 * @returns {Promise<{machineId:string, callerSessionId:string, tier:string, scope:'session'|'machine',
 *   always:boolean, ttlSec:number|null, expiresAt:number|null}>}
 */
async function grantGrants({ machineId, callerSessionId, tier, ttlSec, always, origins, mode, developer, sharedPageIds, sharedGeneration, leadSessionId } = {}) {
  _ttlGrants.hydrate();
  const id = String(machineId || '');
  const session = String(callerSessionId || '');
  const wanted = String(tier || '');
  if (!id || !session) throw _namedError('grant_invalid', 'machineId and callerSessionId are required');
  if (!isValidTier(wanted) || wanted === 'none') {
    throw _namedError('grant_invalid', `tier must be one of ${Object.keys(TIER_RANK).filter((t) => t !== 'none').join('|')}`);
  }
  const unmatchable = unmatchableReason(id, { pendingMachineIds: _pendingStore.list().map((row) => row.machineId) }); // Before ANY write
  if (unmatchable) throw _namedError('grant_key_unmatchable', unmatchable);
  // `doorMint` is the ONE discriminator this function turns on. A DOOR mint — a
  // `tier:'browser'` request carrying any of the chrome-door's own fields — keeps today's rules and
  // today's door bookkeeping byte for byte. A GENERIC browser mint (origin-less: the generic gate's own
  // card, a Playwright call, or a Chrome call merely reaching the door) is stored exactly like a
  // read/exec grant — ANY scope, ANY duration — and never touches the door at all: it writes no
  // observe-only door row, so it cannot shadow a session's real per-origin card nor downgrade an
  // existing act/origin door grant, and a durable generic grant can never make that shadow permanent.
  const doorMint = wanted === 'browser' && _hasDoorFields({ origins, mode, developer, sharedPageIds, leadSessionId });
  // A DOOR grant is NEVER machine-scoped. '*' is the sentinel for "every session of that machine",
  // which is exactly the ambient, unattributed consent the door refuses. The GENERIC gate's ask is not
  // the door's consent, so it may be machine-scoped like a read/exec grant.
  if (doorMint && session === ALL_SESSIONS) {
    throw _namedError('grant_invalid', 'a browser grant cannot be machine-scoped (\'*\'); name one session');
  }
  // For door mints:
  // a DOOR grant is not DURABLE — it has no `always` form, because
  // driving the owner's Chrome is an act of a SESSION, for a duration — so "Always × This session" on a
  // door card is refused with the same `grant_invalid` the '*' case uses, before any pending row is
  // cleared or any file is written. An origin-less GENERIC browser mint may be `always:true`: it is
  // stored exactly like a read/exec grant (a trust-file `grants` row), and the door never reads it.
  if (doorMint && always === true) {
    throw _namedError('grant_invalid', 'a browser grant cannot be durable (always); grant it for a duration');
  }
  // Normalized once, up front, for a DOOR mint only: a bad origin is a `grant_invalid` BEFORE any
  // pending row is cleared or any trust file is written, so a rejected request has no side effects at
  // all. A generic mint carries no door fields to validate or normalize.
  let browserFields = null;
  if (doorMint) {
    const fields = _browser.normalizeFields({ origins, mode, developer, sharedPageIds });
    if (!fields.ok) throw _namedError('grant_invalid', fields.message);
    browserFields = fields.value;
  }
  // The origins THIS request named (what answers an open ask below), and the
  // session's live DOOR row read BEFORE the write — a door grant MERGES with it rather than replacing it.
  const approvedOrigins = browserFields ? browserFields.origins.slice() : [];
  const browserLive = doorMint ? _browser.grantFor(id, session) : null;
  if (doorMint) {
    browserFields = { ...browserFields, origins: _browser.mergeOrigins(browserLive, browserFields.origins) };
  }
  if (always === true) {
    const at = Number(_d().now()) || 0;
    await _chainTrustWrite(async () => {
      const current = readTrust();
      const rows = current.grants.slice();
      const known = rows.some((row) => row.machineId === id && row.callerSessionId === session && row.tier === wanted);
      if (!known) rows.push({ machineId: id, callerSessionId: session, tier: wanted, at });
      return _writeTrustFile(sanitizeTrust({
        v: 1,
        default: current.default,
        machines: current.machines,
        grants: rows,
      }));
    });
    // ONLY a door mint writes a
    // door row. A GENERIC browser mint — any scope, durable included — does no door bookkeeping at all,
    // so it cannot leave a permanent origin-less observe-only row shadowing the session's per-origin card.
    if (doorMint) {
      _browser.setGrant({
        machineId: id, callerSessionId: session, leadSessionId, fields: browserFields, sharedGeneration, expiresAt: DURABLE_EXPIRES_AT,
      });
    }
    _clearPending(id, session, wanted);
    _clearDenied(id, session, wanted); // The answer also clears a remembered Deny
    // The durable Allow is the recall's record too (the module ignores every tier but read/exec).
    if (wanted === 'read' || wanted === 'exec') _lastAllowed.note(id, session, wanted, { always: true, ttlSec: null });
    // Durability: the `allow` tombstone the clear wrote is on disk before this grant resolves.
    await _pendingStore.settled();
    // The origins this grant answers stop being open asks; an origin it did NOT grant stays.
    // Fix-up: an ask that came from a WORKER is answered at its lead — derive the worker's
    // own grant from the lead's new one so its retried call passes without a second approval.
    if (doorMint) {
      const asks = _browser.clearPending(id, session, approvedOrigins);
      await _browser.rederiveWorkers({ machineId: id, leadSessionId: session, asks, mode: browserFields.mode, developer: browserFields.developer, ttlSec: _clampTtlSec(ttlSec) });
    }
    return logGrant(_grantRow(ALL_SESSIONS, { machineId: id, callerSessionId: session, tier: wanted, always: true })); // one line per write
  }
  const ttl = _clampTtlSec(ttlSec);
  const nowMs = Number(_d().now()) || 0;
  let expiresAt = nowMs + ttl * 1000;
  // An approval never SHORTENS a live grant — the later expiry wins. Only a
  // DOOR mint has a door row to be extended by (a generic mint reads no door row).
  if (doorMint && Number(browserLive && browserLive.expiresAt) > expiresAt) expiresAt = Number(browserLive.expiresAt);
  // The EFFECTIVE life in whole seconds: what the caller is told AND what a derived worker is clamped to.
  const effectiveTtlSec = Math.max(1, Math.ceil((expiresAt - nowMs) / 1000));
  // The in-memory row (with the mint time a later hydrate drops a pre-boot row on) goes in
  // SYNCHRONOUSLY, so `decide()` never lags the response below.
  _ttlGrants.mint({ pairKey: _pairKey(id, session), tier: wanted, expiresAt, atMs: nowMs });
  // Same as the durable branch — a
  // generic browser mint does NO door bookkeeping (no observe-only row, no per-origin ask cleared, no
  // worker re-derived). Only a door mint writes here, exactly as before.
  if (doorMint) {
    _browser.setGrant({
      machineId: id, callerSessionId: session, leadSessionId, fields: browserFields, sharedGeneration, expiresAt,
    });
  }
  _clearPending(id, session, wanted);
  _clearDenied(id, session, wanted); // The answer also clears a remembered Deny
  // The last Allow for this key, so a later card can say "you allowed this … it ran out."
  if (wanted === 'read' || wanted === 'exec') _lastAllowed.note(id, session, wanted, { always: false, ttlSec: effectiveTtlSec });
  // Durability: same as the durable branch — the `allow` tombstone the clear wrote is on disk
  // before this grant resolves.
  await _pendingStore.settled();
  // Fix-up: same as the durable path above — the workers whose asks this grant answers get
  // their own grant derived from the lead's NEW one, so a worker's retried call passes.
  if (doorMint) {
    const asks = _browser.clearPending(id, session, approvedOrigins);
    // A worker's derivation is clamped to the LEAD's expiry inside grantDerived, so it is handed the
    // lead's own remaining seconds (the possibly-extended expiry above included).
    await _browser.rederiveWorkers({ machineId: id, leadSessionId: session, asks, mode: browserFields.mode, developer: browserFields.developer, ttlSec: effectiveTtlSec });
  }
  // (ack after durable): the in-memory write above is already done; the mint then awaits the file
  // write before it resolves. A persist failure keeps the grant live, reports `persisted:false` and
  // writes the audit row (inside the store) — the mint is NEVER refused for a disk error.
  const persisted = await _ttlGrants.persist({ machineId: id, callerSessionId: session, tier: wanted });
  return logGrant({ // one line per write
    ..._grantRow(ALL_SESSIONS, { machineId: id, callerSessionId: session, tier: wanted, always: false, ttlSec: effectiveTtlSec, expiresAt }),
    persisted: persisted.ok === true,
  });
}

/**
 * Drop every pending row this grant answers. A machine-scoped grant (callerSessionId ===
 * ALL_SESSIONS) answers every session of that machine; otherwise the match is the strict pair.
 *
 * The removal, the broadcast and the `allow` tombstone all belong to the store.
 */
function _clearPending(machineId, callerSessionId, grantedTier) {
  const everySession = callerSessionId === ALL_SESSIONS;
  const cleared = _pendingStore.clear((row) => {
    // A browser ask is answered per ORIGIN, not per tier — lib/hub-bridge-browser-access.js owns
    // those rows (their index key differs), so this predicate must not accept them.
    if (row.kind === 'browser') return false;
    if (row.machineId !== machineId) return false;
    if (!everySession && row.callerSessionId !== callerSessionId) return false;
    return covers(grantedTier, row.tier);
  });
  return cleared.length > 0;
}

/**
 * Revoke grants for a pair. With no `tier`, every tier is dropped; with one, that tier and every
 * grant that covers it is dropped (revoking `read` also drops `exec`, matching how a grant is honoured).
 * Both the in-memory TTL rows and the durable rows go — the trust file is rewritten ONLY when
 * a durable row was actually removed, so revoking an hour grant never touches the TRUST file (
 * the TTL file is a different file, and it IS rewritten, so the revoke survives the next restart).
 * @returns {Promise<number>} how many grant rows were removed (both kinds together)
 */
async function revokeGrants({ machineId, callerSessionId, tier } = {}) {
  _ttlGrants.hydrate();
  const id = String(machineId || '');
  const session = String(callerSessionId || '');
  const wanted = String(tier || '');
  let removed = _ttlGrants.revoke(_pairKey(id, session), wanted);
  // The browser record is a grant row like any other — dropping its tier drops it too.
  if (!wanted || covers('browser', wanted)) removed += _browser.dropGrant(id, session);
  // A worker's browser grant is DERIVED from its lead's, so revoking the lead
  // revokes every grant derived from it in the same call. The derived rows carry `leadSessionId` and
  // are never durable (they are minted as ordinary TTL grants), so only the in-memory maps are touched
  // here — the trust file is untouched by design.
  if (!wanted || covers('browser', wanted)) {
    for (const worker of _browser.dropDerived(id, session)) {
      removed += 1;
      _ttlGrants.dropTier(_pairKey(id, worker), 'browser');
    }
  }
  const persisted = await _chainTrustWrite(async () => {
    const current = readTrust();
    const kept = [];
    let dropped = 0;
    for (const row of current.grants) {
      if (row.machineId === id && row.callerSessionId === session && (!wanted || covers(row.tier, wanted))) {
        dropped += 1;
        continue;
      }
      kept.push(row);
    }
    if (!dropped) return 0;
    await _writeTrustFile(sanitizeTrust({
      v: 1,
      default: current.default,
      machines: current.machines,
      grants: kept,
    }));
    return dropped;
  });
  // Every deletion of TTL state rewrites the TTL file before resolving, so the removal survives a
  // restart. Only when something in-memory actually went (a no-op revoke writes nothing).
  if (removed > 0) await _ttlGrants.persist();
  return removed + persisted;
}

// browserGrantFor / grantDerived / hasLiveBrowserGrant live in lib/hub-bridge-browser-access.js; this
// module re-exports them at the bottom, so `access.browserGrantFor(...)` and friends are unchanged.
// The two READS hydrate the TTL store first ("before the first decide()/grantGrants()/list
// read"), so a door read after a restart sees the restored door rows.

/** `_browser.grantFor`, with the one-time TTL hydrate in front of it. */
function browserGrantFor(machineId, callerSessionId) {
  _ttlGrants.hydrate();
  return _browser.grantFor(machineId, callerSessionId);
}

/** `_browser.hasLiveGrant`, with the one-time TTL hydrate in front of it. */
function hasLiveBrowserGrant() {
  _ttlGrants.hydrate();
  return _browser.hasLiveGrant();
}

/**
 * Every live grant: the in-memory TTL rows as before, plus the durable rows (`always:true`,
 * `ttlSec`/`expiresAt` null, read straight off the trust file). Sort (the display order): machine,
 * then session rows before the '*' machine rows, then callerSessionId, then tier rank, then `always`
 * last inside a triple.
 */
function listGrants() {
  _ttlGrants.hydrate();
  const nowMs = Number(_d().now()) || 0;
  const rows = [];
  // The store hands back the live TTL rows (the expiry sweep included); the display shape is ours.
  for (const live of _ttlGrants.liveRows(nowMs)) {
    rows.push({
      machineId: live.machineId,
      callerSessionId: live.callerSessionId,
      tier: live.tier,
      scope: _scopeOf(live.callerSessionId, ALL_SESSIONS),
      always: false,
      ttlSec: Math.max(0, Math.round((live.expiresAt - nowMs) / 1000)),
      expiresAt: live.expiresAt, ...(isUnmatchableRow(live) ? { unmatchable: true } : {}), // Labelled, never rewritten
    });
  }
  for (const row of readTrust().grants) {
    rows.push({ ..._grantRow(ALL_SESSIONS, { ...row, always: true }), ...(isUnmatchableRow(row) ? { unmatchable: true } : {}) }); // (durable)
  }
  rows.sort((a, b) => (a.machineId.localeCompare(b.machineId)
    || (a.scope === b.scope ? 0 : a.scope === 'session' ? -1 : 1)
    || a.callerSessionId.localeCompare(b.callerSessionId)
    || tierRank(a.tier) - tierRank(b.tier)
    || (a.always === b.always ? 0 : a.always ? 1 : -1)));
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Pending asks
// ---------------------------------------------------------------------------------------------

/** The one-line human summary an ask carries: the first 120 chars of the command or path. */
function summarizeArgs(args) {
  const raw = args && typeof args === 'object' ? args : {};
  const text = String(raw.command || raw.path || raw.ref || '').replace(/\s+/g, ' ').trim();
  return text.slice(0, SUMMARY_MAX);
}

/**
 * Create or REUSE the single pending row for (machineId, callerSessionId, tier) and broadcast it
 * ONLY when it is new (an agent polling in a loop must not spam the toolbar).
 *
 * The row, its dedupe index, its last-ask stamp (a DEDUPE HIT re-stamps it —
 * that is what keeps an ask alive for its 24 h) and its file mirror all live in
 * lib/hub-bridge-pending.js. This function is the spelling the decision path already uses, so it stays
 * here and delegates; `boundTitle` stays here too, so the store needs no knowledge of the hygiene
 * module.
 */
function _requestPending({ machineId, callerSessionId, tier, op, machineName, summary, source = '', lane = '', callerSessionTitle = '' }) { // + callerSessionTitle (display-only)
  return _pendingStore.request({
    machineId,
    callerSessionId,
    tier,
    op,
    machineName,
    summary,
    source,
    lane,
    callerSessionTitle: boundTitle(callerSessionTitle),
  });
}

/**
 * Every open ask for the toolbar and the need-you inbox: the browser store's expiry prune first, then
 * the asks' own prune (which drops the silent ones and remembers each as `expired`).
 */
function listPending({ machineId } = {}) {
  _browser.prunePending();
  _pendingStore.pruneExpired();
  return _pendingStore.list({ machineId });
}

// The browser ask store (keys, TTL, prune, request, clear) and the worker re-derivation live in
// lib/hub-bridge-browser-access.js — the store calls into it from listPending/denyPending/grantGrants.

/**
 * Clear one pending ask (the toolbar's Deny). Returns whether a row was actually removed.
 *
 * A Deny is a STATE, not just a missing row — the row's (machineId,
 * callerSessionId, tier) is remembered as denied for DENY_TTL_SEC, so the caller that is polling
 * (the chrome-door shim asks every 30 s) is refused with `hub_grant_denied` instead of having its
 * row re-created on the next call. decide() consults it; grantGrants() clears it.
 *
 * The row itself (and the cleared frame, and the `deny` tombstone) are the store's;
 * the LATCH is this module's, and it stays in memory (a restart forgets a Deny).
 *
 * The store also answers the read row a merged card stood for.
 */
function denyPending(id) {
  const rows = _pendingStore.denyMerged(id);
  if (!rows.length) return false;
  for (const row of rows) {
    _denied.set(_pendingStore.pendingKey(row.machineId, row.callerSessionId, row.tier), {
      machineId: row.machineId, callerSessionId: row.callerSessionId, tier: row.tier,
      expiresAt: (Number(_d().now()) || 0) + DENY_TTL_SEC * 1000,
    });
  }
  return true;
}

/** The live DENY for one triple, or false. A lapsed one is dropped as it is seen. */
function _isDenied(machineId, callerSessionId, tier) {
  const key = _pendingStore.pendingKey(machineId, callerSessionId, tier);
  const row = _denied.get(key);
  if (!row) return false;
  if (!(Number(row.expiresAt) > (Number(_d().now()) || 0))) {
    _denied.delete(key);
    return false;
  }
  return true;
}

/**
 * A grant ANSWERS a remembered deny for every triple it covers — the same match
 * `_clearPending` uses for the open rows: the grant's own machine, the strict caller session (or
 * EVERY session of that machine when the grant is machine-scoped `'*'`), and a tier it implies.
 * @returns {number} how many denies were cleared
 */
function _clearDenied(machineId, callerSessionId, grantedTier) {
  const everySession = callerSessionId === ALL_SESSIONS;
  let cleared = 0;
  for (const [key, row] of [..._denied.entries()]) {
    if (row.machineId !== machineId) continue;
    if (!everySession && row.callerSessionId !== callerSessionId) continue;
    if (!covers(grantedTier, row.tier)) continue;
    _denied.delete(key);
    cleared += 1;
  }
  return cleared;
}

// ---------------------------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------------------------

/** sha256(JSON(args)) — the ONLY form of the args that ever reaches disk. */
function digestArgs(args) {
  let text;
  try {
    text = JSON.stringify(args === undefined ? null : args);
  } catch {
    text = '"[unserialisable]"';
  }
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

// The file, its
// rotation, the per-machine index, the summary and the clear all live in lib/hub-bridge-audit-store.js.
// This module owns the row shape and delegates. ONE lazily-created store serves the process; its
// `filePath` closure re-reads the CURRENT data dir, so a test that re-configures the dir is honoured.
let _auditStore = null;

function _store() {
  if (!_auditStore) {
    _auditStore = createAuditStore({
      filePath: () => auditPath(),
      now: () => Number(_d().now()) || 0,
    });
  }
  return _auditStore;
}

/** Resolves once every audit line queued so far is on disk (recentAudit and the tests await it). */
function flushAudit() {
  return _store().flush();
}

/**
 * The redacted, human-readable hint a row carries. It is a strictly smaller projection of what
 * the pending-ask banner already shows (a program name or a basename), so the "raw args never reach
 * disk" still holds. Returns '' when nothing safe can be derived.
 */
function argsLabel(op, args) {
  const raw = args && typeof args === 'object' ? args : {};
  const name = String(op || '');
  let value = '';
  if (name === 'exec') {
    let token = '';
    for (const candidate of String(raw.command || '').split(/\s+/)) {
      if (!candidate) continue;
      if (ENV_ASSIGN_RE.test(candidate)) continue;
      token = candidate;
      break;
    }
    value = path.posix.basename(token.replace(/[;&|]+$/, ''));
  } else if (name.startsWith('fs.')) {
    value = path.posix.basename(String(raw.path || ''));
  } else if (name === 'mcp.call') {
    value = String(raw.tool || '');
  }
  return LABEL_RE.test(value) ? value : '';
}

/**
 * Queue one JSONL audit line and return the row. `entry.args` is digested here and never written;
 * every other field is copied verbatim, plus `label` when one can be derived. Best-effort: a failed
 * write must never fail the op it describes, and the store owns the single append chain.
 *
 * A RELAY row (`op: 'relay.<inner>'`) names the TARGET it was forwarded to
 * (`row.target`, the display name the caller typed, trimmed) and derives its `label` from the INNER
 * op + args — the outer args are `{target, args}`, so `argsLabel('relay.exec', …)` would look at the
 * wrong object and always come back empty. Every other op is byte-for-byte what it was.
 */
function audit(entry = {}) {
  const row = {
    at: Number(entry.at) || Number(_d().now()) || 0,
    machineId: String(entry.machineId || ''),
    callerSessionId: String(entry.callerSessionId || ''),
    op: String(entry.op || ''),
    tier: String(entry.tier || 'none'),
    via: String(entry.via || 'none'),
    argsDigest: digestArgs(entry.args),
    ok: entry.ok === true,
    code: String(entry.code || ''),
    ms: Math.max(0, Number(entry.ms) || 0),
  };
  // The TTL-grant rows' own fields —
  // `kind`, the restore counts, `persisted` — shaped by the store that walks those rows.
  decorateAuditRow(row, entry);
  if (entry.reason !== undefined && entry.reason !== null && entry.reason !== '') row.reason = String(entry.reason).slice(0, RELAY_TARGET_MAX);
  if (entry.persisted !== undefined) row.persisted = entry.persisted === true;
  const relayed = row.op.startsWith('relay.') && entry.args && typeof entry.args.target === 'string';
  if (relayed) row.target = entry.args.target.trim().slice(0, RELAY_TARGET_MAX);
  // The chrome-door executor hands its own fields in directly (there are no op
  // args to digest — the call already ran). Additive: a row without them is byte-for-byte what it was.
  const doorTool = typeof entry.tool === 'string' && entry.tool ? entry.tool : '';
  if (doorTool) row.tool = doorTool;
  if (entry.origin !== undefined) row.origin = entry.origin === null ? null : String(entry.origin);
  if (entry.pageId !== undefined && entry.pageId !== null) row.pageId = Number(entry.pageId);
  if (typeof entry.leadSessionId === 'string' && entry.leadSessionId) row.leadSessionId = entry.leadSessionId;
  if (typeof entry.verdict === 'string' && entry.verdict) row.verdict = entry.verdict;
  // The SIGNED direct peer link marks its row
  // `lane:'peer'` (lib/hub-bridge.js handleRequest). It is additive and absent on every other lane, so
  // an operator can tell a peer-lane execution from a relayed or local one in the audit file.
  if (typeof entry.lane === 'string' && entry.lane) row.lane = entry.lane.slice(0, 32);
  // The hub that RELAYED the call, beside
  // `lane:'relay'` — lib/hub-bridge.js `runLocalOp` puts it on the entry off the link, and without this
  // passthrough it never reaches the persisted file, so an operator could not tell WHICH hub relayed a run.
  if (typeof entry.relayedBy === 'string' && entry.relayedBy) row.relayedBy = entry.relayedBy.slice(0, 80);
  // A door row is labelled `tool@origin` (or just `tool` when the call had no origin), which
  // is the one thing the earlier label — a bare tool name — could never show.
  const label = doorTool
    ? `${doorTool}${entry.origin === null || entry.origin === undefined ? '' : `@${entry.origin}`}`.slice(0, RELAY_TARGET_MAX)
    : (relayed
      ? argsLabel(row.op.slice('relay.'.length), entry.args.args)
      : argsLabel(row.op, entry.args));
  if (label) row.label = label;
  _store().append(row);
  return row;
}

/**
 * The OWNER-ASK rows —
 * one `{kind:'decide'}` line per local decide, one `{kind:'grant'}` line per grant that decide wrote.
 * The incident was undiagnosable because neither the click nor the write it performed left a record,
 * so a refused click and a no-op click looked identical. They ride the SAME file, the SAME store
 * and therefore the SAME one-generation rotation (`AUDIT_ROTATE_BYTES`) as every other access row: no
 * new file, no new store, no new flag.
 *
 * Exactly two closed shapes; any other `kind` writes nothing. Every free-form value is coerced
 * and bounded here, so a hostile caller cannot grow a row (the "bounded like the existing writer").
 *
 * INERT UNTIL CONFIGURED: the data dir comes from `configure()`, so a DI unit test that never
 * configures this module — lib/owner-asks-decide.js's own suite, which drives the decider with plain
 * fakes — appends nothing anywhere rather than writing into whatever data dir happens to be ambient.
 *
 * @returns {object|null} the row it queued, or null when nothing was queued
 */
function auditOwnerAsk(entry = {}) {
  if (!_deps) return null;
  const kind = String(entry.kind || '');
  if (kind !== 'decide' && kind !== 'grant') return null;
  const row = {
    at: Number(entry.at) || Number(_d().now()) || 0,
    kind,
    machineId: String(entry.machineId || ''),
    callerSessionId: String(entry.callerSessionId || ''),
  };
  if (kind === 'decide') {
    row.itemId = String(entry.itemId || '');
    row.tier = String(entry.tier || '');
    row.decision = String(entry.decision || '');
    row.status = Math.max(0, Number(entry.status) || 0);
    row.code = String(entry.code || '');
    row.ms = Math.max(0, Number(entry.ms) || 0);
    if (entry.by) row.by = String(entry.by).slice(0, 32); // Which surface decided
    row.answeredBy = String(entry.answeredBy || ''); // Which machine answered (this hub, or the relayed member)
    row.upstreamStatus = Math.max(0, Number(entry.upstreamStatus) || 0); // …and the member's ORIGINAL status on a relay (0 = none)
  } else {
    row.tier = String(entry.tier || '');
    row.ttlSec = Math.max(0, Number(entry.ttlSec) || 0);
    row.always = entry.always === true;
    row.origins = Array.isArray(entry.origins) ? entry.origins.map((origin) => String(origin)) : [];
    row.by = String(entry.by || '');
  }
  _store().append(row);
  return row;
}

/** The newest audit rows for one machine (or all machines), newest first, capped at 200. */
function recentAudit({ machineId, limit = AUDIT_DEFAULT_LIMIT } = {}) {
  return _store().recent({ machineId, limit });
}

/** The Machine page's access summary for one machine (24 h counts, retention, last clear). */
function auditSummary({ machineId } = {}) {
  return _store().summary({ machineId });
}

/** Clear one machine's history, or everything. Rejects `machineId_or_all_required` / an I/O error. */
function clearAudit({ machineId, all } = {}) {
  return _store().clear({ machineId, all });
}

// ---------------------------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------------------------

/**
 * Decide one request. Order is fixed: an invalid tier or a caller that claims
 * to be "all sessions" is refused outright; then machine trust; then the four grant lookups (hour
 * session, hour '*', durable session, durable '*'); then a remembered DENY; then the
 * ask. Every grant hit reports via 'grant'. Still SYNCHRONOUS — it rides the op's request path (the
 * trust file's cached sync read is why).
 *
 * `identityOnly` says the
 * caller has its OWN ask flow and wants the IDENTITY half only — may this session run anything at all
 * on this machine? The checks up to and including a remembered deny still run (a `never` machine and a
 * denied triple are refusals, not asks), but NO grant is consulted and NO pending row is raised: the
 * caller (the chrome-door executor, through lib/hub-bridge.js's gate) records the origin-scoped ask
 * itself, and still refuses the call. Every other caller leaves the option unset and keeps the path
 * below byte for byte.
 *
 * `request.source` / `request.lane` are the two DIAGNOSTIC markers the row
 * records (see `_requestPending`). They are read for nothing else — no branch below consults them —
 * so a decision is byte-identical with and without them.
 *
 * @param {{machineId:string, callerSessionId:string, tier:string, op?:string, machineName?:string,
 *          args?:object, summary?:string, identityOnly?:boolean, source?:string, lane?:string}} request
 * @returns {{allow:true, via:'trust'|'grant'|'none'|'executor'} |
 *           {allow:false, code:'hub_bridge_denied'} |
 *           {allow:false, code:'hub_grant_denied', tier:string} |
 *           {allow:false, code:'hub_grant_required', pendingId:string, tier:string}}
 */
function decide(request = {}) {
  _ttlGrants.hydrate();
  const machineId = String(request.machineId || '');
  const callerSessionId = String(request.callerSessionId || '');
  const tier = String(request.tier || 'none');
  if (!isValidTier(tier)) return { allow: false, code: 'hub_bridge_denied' };
  if (tier === 'none') return { allow: true, via: 'none' };
  // '*' is the machine-scope SENTINEL, never a caller. A box claiming it (or claiming nothing)
  // is refused before any trust/grant read, and creates NO pending row — it can never impersonate
  // "all sessions" and thereby answer somebody else's ask.
  if (!callerSessionId || callerSessionId === ALL_SESSIONS) return { allow: false, code: 'hub_bridge_denied' };

  const trust = trustFor(machineId);
  if (trust === 'never') return { allow: false, code: 'hub_bridge_denied' };
  // `always` is a SHELL/READ trust, never a browser one. It used to grant every
  // tier — "silently grants exec and browser to every session of the box" — which is exactly the
  // ambient, unattributed browser consent this module forbids: the browser falls THROUGH to the grant lookups,
  // so it still needs an explicit, origin-scoped grant (or raises the owner's ask). read/exec keep the
  // old short-circuit byte for byte.
  if (trust === 'always' && (tier === 'read' || tier === 'exec')) return { allow: true, via: 'trust' };

  // The chrome-door caller's IDENTITY-ONLY answer. Reachable only for an op whose
  // own executor records the ask (lib/hub-bridge.js passes the flag for `mcp.call` to the door server
  // alone), and only after every refusal above has had its say — so a `never` machine, an empty/'*'
  // caller and an invalid tier are refused here exactly as they are below, and a remembered DENY is
  // still a refusal rather than a fresh ask. No grant lookup happens: a browser grant is per-ORIGIN,
  // and only the door can read the origin off the call.
  if (request.identityOnly === true) {
    if (_isDenied(machineId, callerSessionId, tier)) return { allow: false, code: 'hub_grant_denied', tier };
    return { allow: true, via: 'executor' };
  }

  // The four grant lookups are ONE predicate, shared with the Allow post-condition.
  if (_ttlGrants.tierLive(machineId, callerSessionId, tier)) return { allow: true, via: 'grant' };

  // A DENIED triple is a STATE, not a missing row. The rule states no to this
  // exact (machine, session, tier) inside the last DENY_TTL_SEC, so the caller is refused with a
  // typed code — no row, no frame, no banner. It is read AFTER trust and the four grant lookups, so
  // an approval that arrives later still wins, and a deny only ever speaks once nothing else allowed.
  if (_isDenied(machineId, callerSessionId, tier)) return { allow: false, code: 'hub_grant_denied', tier };

  const pending = _requestPending({
    machineId,
    callerSessionId,
    tier,
    op: request.op,
    machineName: request.machineName,
    summary: request.summary !== undefined ? request.summary : summarizeArgs(request.args),
    // The sender/lane markers, recorded on the row and read by nothing here.
    source: request.source,
    lane: request.lane, callerSessionTitle: request.callerSessionTitle, // The frame's display-only title rides to the row
  });
  return { allow: false, code: 'hub_grant_required', pendingId: pending.id, tier };
}

// ---------------------------------------------------------------------------------------------
// The PAIR policy
// ---------------------------------------------------------------------------------------------
//
// A relay names an ACTOR box and a TARGET box. Neither is "this machine" from the hub's point of
// view, so the machine-scoped trust is not enough on its own: the hub derives a pair value
// from the two members' own trust plus an optional explicit pair entry in the SAME trust file
// (`machines['<actorId>-><targetId>']` — `machines` keys are free-form strings, so the pair
// key needs no migration and no new file).

// The pair key's separator (`<actorId>-><targetId>`). Exported by `relayKey`, never spelled by
// a caller.
const RELAY_KEY_SEP = '->';

/** The trust-file key for one ordered pair — `${actorId}->${targetId}`. */
function relayKey(actorId, targetId) {
  return `${String(actorId || '')}${RELAY_KEY_SEP}${String(targetId || '')}`;
}

/**
 * The pair policy in force for `actorId` -> `targetId`.
 *
 *   never   if either member's own trust is 'never', or the pair entry is 'never' — a `never` on
 *           EITHER side denies the pair outright, exactly as it denies travel to that machine.
 *   <entry> the explicit pair entry ('always' | 'ask') when the file has one; it overrides the
 *           derived value in BOTH directions.
 *   always when both members are 'always' (a trusted pool behaves like every machine can use
 *           every machine — the pair adds no ask the member trust did not already imply).
 *   default the trust file's `default` ('ask' today) — the strict answer for a mixed pool.
 *
 * Both members' own values are already EFFECTIVE (`trustFor` resolves 'pool' per
 * membership), so a `default: 'pool'` makes a fully-pooled pair 'always' through the branch above —
 * exactly the "trust my pool" intent. The two values that can still BE the literal 'pool' (an
 * explicit pair entry, and the file default for a pair that is not fully trusted) are resolved with
 * the PAIR KEY as the machine id, which is never a member id — so both read 'ask'. That keeps this
 * function's documented return set exactly `'never' | 'always' | 'ask'`.
 *
 * @returns {'never'|'always'|'ask'}
 */
function relayTrust(actorId, targetId) {
  const key = relayKey(actorId, targetId);
  const a = trustFor(actorId);
  const t = trustFor(targetId);
  const p = readTrust().machines[key];
  if (a === 'never' || t === 'never' || p === 'never') return 'never';
  if (p) return _resolveTrust(p, key); // explicit pair entry: 'always' | 'ask' ('pool' -> the pair is not a member)
  if (a === 'always' && t === 'always') return 'always';
  return _resolveTrust(readTrust().default, key);
}

/**
 * Decide one relay. Return shape is `decide()`'s, so the caller attaches `tier`/`pendingId`
 * the same way the local lane does.
 *
 *   'never'  -> { allow:false, code:'hub_bridge_denied' } (no pending row, as everywhere else)
 *   'always' -> { allow:true, via:'trust' } for read/exec — aligned this path with
 *               decide(): a BROWSER op is never covered by trust, on either lane, so it falls through
 *               to the pair's grant lookups and, with none, the pair-keyed ask
 *   'ask'    -> decide() keyed by the PAIR: machineId = relayKey(actor,target), machineName =
 *               '<actorName> → <targetName>'. Grants, the pending ask and the toolbar's
 *               "Always allow" therefore work unchanged, keyed by the pair.
 */
function decideRelay({ actorId, actorName, targetId, targetName, callerSessionId, tier, op, args } = {}) {
  const trust = relayTrust(actorId, targetId);
  if (trust === 'never') return { allow: false, code: 'hub_bridge_denied' };
  // On the relay lane: `always` is a read/exec trust and NOT browser consent, the
  // same rule decide() applies — one trust rule on both paths.
  if (trust === 'always' && (tier === 'read' || tier === 'exec')) return { allow: true, via: 'trust' };
  if (callerSessionId && callerSessionId !== ALL_SESSIONS && _ttlGrants.tierLive(actorId, callerSessionId, tier)) return { allow: true, via: 'grant' }; // A grant for the ACTOR (A) covers every pair it relays (A->B) — actor-keyed only; the empty/'*' caller falls through to decide()'s refusal.
  // `decide()` reads `trustFor(machineId)` itself — for the pair key that is `machines[pairKey]`,
  // which is exactly the entry this branch already resolved above; so it re-derives 'ask' and falls
  // through to the grant lookups + the pending ask, keyed by the pair.
  return decide({
    machineId: relayKey(actorId, targetId),
    machineName: `${String(actorName || '') || require('./machine-owner-label').machineOwnerName(actorId, { fallback: 'another machine' })} → ${String(targetName || '') || require('./machine-owner-label').machineOwnerName(targetId, { fallback: 'another machine' })}`, // Each end through the ONE policy, never a raw id (lazy require keeps this file at its 1500-line cap)
    callerSessionId,
    tier,
    op,
    args,
  });
}

/**
 * Tests only. Clears every in-memory map, the trust/audit caches and the write chain.
 *
 * (test seam): `{keepDisk: true}` is a PROCESS RESTART — the in-memory TTL maps, the asks
 * and their tombstones, and the two hydrate flags go, the files on disk stay, exactly as a
 * `restart-ctm.sh` would leave them. The default starts from a clean dir too, but by marking each file
 * on disk STALE rather than deleting it: this module publishes no synchronous filesystem call
 * (bin/main-thread-lint.js ledgers only the trust file's mtime-cached read and the pending file's one
 * read), and a teardown can then never race the next test's write.
 */
function _resetForTests({ keepDisk = false } = {}) {
  _ttlGrants.reset({ keepDisk });
  _pendingStore.reset({ keepDisk });
  _lastAllowed.reset({ keepDisk }); // The recall's memory goes too ({keepDisk:true} = a restart)
  _deps = null;
  _browser.reset();
  _denied.clear();
  _trustCache = { file: '', mtimeMs: -1, size: -1, value: null };
  _trustWriteChain = Promise.resolve();
  // Drop the store instance: its index is bound to a data dir that the next test may change.
  _auditStore = null;
}

module.exports = {
  TRUST_FILE,
  AUDIT_FILE,
  TRUST_VALUES,
  ALL_SESSIONS,
  TIER_RANK,
  DEFAULT_TTL_SEC,
  MAX_TTL_SEC,
  // The two windows this file's refusals and its pruning are measured against.
  DENY_TTL_SEC,
  // An ask's 24 h life, measured from its LAST ask, and its file (both owned by
  // lib/hub-bridge-pending.js; re-exported so no caller of this module changes).
  PENDING_TTL_SEC,
  PENDING_FILE,
  // The pending store itself — `noteActivity` re-stamps an ask's idle clock and `expiresAtOf` is when it closes.
  pendingStore: () => _pendingStore,
  SUMMARY_MAX,
  AUDIT_DEFAULT_LIMIT,
  AUDIT_MAX_LIMIT,
  configure,
  tierRank,
  isValidTier,
  covers,
  trustPath,
  auditPath,
  sanitizeTrust,
  readTrust,
  trustFor,
  writeTrust,
  grantGrants,
  grantDerived: _browser.grantDerived,
  revokeGrants,
  listGrants,
  // The browser grant's door-facing reads (each hydrates the TTL file once first).
  browserGrantFor,
  hasLiveBrowserGrant,
  // The read/exec post-condition read of an access Allow (lib/hub-bridge-ttl-grants.js).
  tierGrantLive: _ttlGrants.tierLive,
  normalizeOrigin,
  DURABLE_EXPIRES_AT,
  summarizeArgs,
  // The browser ask a refused chrome-door call records.
  requestBrowserPending: _browser.requestPending,
  BROWSER_PENDING_TTL_SEC,
  BROWSER_PENDING_MAX_TTL_SEC,
  listPending,
  denyPending,
  digestArgs,
  argsLabel,
  audit,
  // The owner-ask decide/grant rows (lib/owner-asks-decide.js is their only caller).
  auditOwnerAsk,
  flushAudit,
  recentAudit,
  auditSummary,
  clearAudit,
  decide,
  // The pair policy for relay ops.
  RELAY_KEY_SEP,
  RELAY_TARGET_MAX,
  relayKey,
  relayTrust,
  decideRelay,
  // The TTL-grant file's name and absolute path (tests assert the file's
  // presence/mode and the on-disk shape without reaching into module internals).
  TTL_GRANTS_FILE,
  ttlGrantsPath,
  // The last-Allow RECALL — the card's reader, its file name and its store (the persist test's seams).
  LAST_ALLOWED_FILE,
  lastAllowedFor,
  _lastAllowed,
  // The asks' file, and the read — what happened to an id that is no longer
  // open (`{outcome, at}`, or null). lib/owner-asks-decide.js is the one caller of the latter.
  pendingPath,
  pendingTombstoneOf,
  // Resolves once every queued write of the ask file has landed (the tests' one await).
  flushPending,
  _resetForTests,
  // (test seam): the same seam under its other spelling.
  resetForTests: _resetForTests,
};
