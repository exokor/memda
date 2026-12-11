'use strict';

// The ON-DEMAND tool path: a cold tool path must reuse the normal bridge ownership/access checks on
// the exact pinned target, and must never replay a possibly executed command after a lost reply.
//
// WHY IT EXISTS. The hub-dialed CONTROL WebSocket lane (lib/hub-bridge-box.js) can only reach a hub
// that happens to hold a live link to this box. A session whose recorded CREATOR hub has no such
// link is refused today (`hub_unreachable`). This module adds ONE bounded HTTP request — nothing
// else — for exactly that case:
//
//   box  --POST /api/hub-bridge/demand {v,rid,callerSessionId,op,args,targetInstanceId,deadlineMs}-->
//                                                                            the recorded creator hub
//   hub  --200 {type:'hub-bridge-response', v, rid, ok, result|error}-->        the box
//
// WHAT IT IS NOT. No ambient discovery, no broadcast, no election, no timer loop, no local
// fallback, no `relay.*` on this endpoint (the relayable set stays exactly lib/hub-bridge.js
// RELAYABLE_OPS, reached only over the existing WS relay lane). It never picks an "available
// alternate" hub: the target is the caller's recorded creator id. The dispatch itself is the
// EXISTING bridge dispatcher (lib/hub-bridge.js handleRequest, reached through
// lib/api/hub-bridge-demand.js), so ownership, the access decision (grants/trust) and the audit
// row are byte-for-byte the WS lane's.
//
// NEVER REPLAY. A demand request that was PUT ON THE WIRE and whose reply was lost (abort,
// disconnect, transport fault) answers the named `outcome_unknown` — the command may have run — and
// is never retried anywhere. Faults BEFORE the request is written are named `hub_unreachable` /
// `target_mismatch` and echo no token, URL or stack.

const { ARGS_MAX_BYTES, RESULT_MAX_BYTES } = require('./hub-bridge');
const { storedAssignmentDigest } = require('./population-contract');
// The demand path's target base is a machine ROW url — an SSH-forward row
// (`http://<name>.localhost:<port>`) listens on this host's 127.0.0.1 but its name does not resolve
// on macOS (measured ENOTFOUND). Same rewrite as the three choke points; a pure leaf.
const { loopbackDialUrl } = require('./loopback-dial');
// The target base is a machine ROW url, and a LAN-first row's FIRST url is its
// private-LAN https listener (`selfUrls()` puts `row.lanTls.urls` first, lib/api/machine-pool.js).
// Dialling that origin with the raw fetch would open an UNPINNED TLS socket — a self-signed leaf
// fails the handshake with no named code, and a trusted-looking one would be dialled unverified.
// The demand lane therefore dials through the ONE pin transport, exactly like the HTTP forward
// (lib/remote-machine-proxy.js), passing the resolved row.
const { peerFetch } = require('./peer-transport');
// The default transport for the identity probe and the demand POST (mesh dials).
const { meshFetch } = require('@memda/shared/network/egress-proxy');
// The ONE dial ordering for a pool-bearer row (this demand call carries the bearer).
const { bearerDialCandidates } = require('./member-dial-candidates');
// The durable old->new
// id graph, so a `machine` that names an ALIASED PRIOR id resolves to the row/member now pinned under
// the successor instead of refusing `machine_unknown`. A leaf (requires only ./env-flags and
// ./instance-id-shape) — no cycle.
const { canonicalMachineId } = require('./machine-identity-continuity');

const BRIDGE_VERSION = 1;
const DEMAND_PATH = '/api/hub-bridge/demand';
const MANIFEST_PATH = '/api/instance/manifest';
const RID_MAX = 80;
const CALLER_SESSION_ID_MAX = 200;
const OP_MAX = 80;
const DEFAULT_DEADLINE_MS = 30000;
// The box lane's own ceiling (lib/hub-bridge-box.js MAX_DEADLINE_MS = exec 120 s + the Memda
// client's 2 s grace). Deliberately a literal here: lib/hub-bridge-box.js requires THIS module for
// its demand dep, so requiring that module back would open a lib require cycle (lint
// dependency-rules.json `cycleScope`).
const BOX_MAX_DEADLINE_MS = 122000;
const MAX_DEADLINE_MS = BOX_MAX_DEADLINE_MS + 2000;
// The identity probe's response cap (the manifest is a small fixed document) and the POST's streamed
// response cap: 6x the bridge result cap (+ 4 KiB of JSON envelope) covers the worst escaped result
// the receiver can legally answer with.
const MANIFEST_MAX_BYTES = 64 * 1024;
const RESPONSE_MAX_BYTES = 6 * RESULT_MAX_BYTES + 4 * 1024;
// The sender's own in-flight bound, INDEPENDENT of the receiver's per-machine MAX_IN_FLIGHT (4,
// lib/hub-bridge.js, unchanged): a box that fans many demand calls out at once still opens a bounded
// number of HTTP requests.
const MAX_IN_FLIGHT = 12;
// The coordinator-metadata headers the receiver re-checks (lib/api/hub-bridge-demand.js). The digest
// is over the ORIGINAL assignment object (lib/population-contract.js canonicalAssignmentJson), never
// over a normalized/member-projected copy.
const ASSIGNMENT_HEADER = 'x-ctm-population-assignment';
const TARGET_HEADER = 'x-ctm-population-target';

let _deps = null;
let _inFlight = 0;

const DEFAULT_DEPS = {
  /** The owner-proxied `machines` read (`db.listMachineRows`) — the cached registry rows. */
  db: null,
  /** The pool this box actually holds (lib/machine-pool.js singleton by default). */
  pool: null,
  /** The owner-pinned population configuration facade (lib/population-configuration.js). */
  configuration: null,
  /** This machine's own identity. */
  selfInstanceId: null,
  /** The one exact directory lookup + the one metadata upsert (lib/population-directory.js). */
  directory: null,
  /** The per-target peer credential builder (lib/remote-machine-create.js). */
  peerHeadersFor: null,
  /** Best-effort registry revision bump after a cached membership change. */
  noteRegistryChanged: null,
  fetchImpl: null,
  now: () => Date.now(),
  randomUUID: null,
};

function configure(deps = {}) {
  _deps = { ...(_deps || DEFAULT_DEPS), ...(deps && typeof deps === 'object' ? deps : {}) };
  return _deps;
}

function _d() {
  return _deps || DEFAULT_DEPS;
}

/** The server's own db module (`packages/ctm/db.js`) — injected at boot, lazily resolved otherwise. */
function _db() {
  const injected = _d().db;
  if (injected) return injected;
  try {
    // The OWNER-PROXIED read handle (`packages/ctm/db-owner-client.js`), exactly like
    // lib/remote-machine-link.js: this module runs on a serving thread, so a bare `require('../db')`
    // would hand it the raw writer. An injected db always wins.
    return require('../db-owner-client');
  } catch {
    return null; // expected: a process with no db module simply has no cached rows (fail closed)
  }
}

function _pool() {
  const injected = _d().pool;
  if (typeof injected === 'function') {
    try {
      return injected() || null;
    } catch {
      return null; // expected: an unreadable pool is "no pool" (fail closed)
    }
  }
  if (injected) return injected;
  try {
    return require('./machine-pool').getMachinePool();
  } catch {
    return null;
  }
}

function _directory() {
  const injected = _d().directory;
  if (injected) return injected;
  return require('./population-directory');
}

/** The owner-pinned assignment facade (`{configured, assignment, ...}`), never a read of our own. */
function _configuration() {
  const injected = _d().configuration;
  if (typeof injected === 'function') {
    try {
      const view = injected();
      if (view && typeof view === 'object') return view;
    } catch {
      /* expected: an unreadable configuration admits nothing (setup-required below) */
    }
    return { configured: false, assignment: null };
  }
  try {
    return require('./population-configuration').currentPopulationConfiguration();
  } catch {
    return { configured: false, assignment: null };
  }
}

function _selfInstanceId() {
  const injected = _d().selfInstanceId;
  if (typeof injected === 'function') {
    try {
      return String(injected() || '');
    } catch {
      return ''; // expected: an unready identity is "unnamed" (fail closed)
    }
  }
  if (typeof injected === 'string') return injected;
  try {
    return String(require('./instance-identity-access').getCachedInstanceId() || '');
  } catch {
    return '';
  }
}

function _peerHeadersFor(instanceId) {
  const injected = _d().peerHeadersFor;
  if (typeof injected === 'function') {
    try {
      return injected(instanceId) || {};
    } catch {
      return {}; // expected: no credential configured — the call goes out anonymous and is refused
    }
  }
  try {
    return require('./remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {};
  } catch {
    return {};
  }
}

function _fetchImpl() {
  const injected = _d().fetchImpl;
  if (typeof injected === 'function') return injected;
  // The manifest probe and the demand POST both dial a mesh address, so the default
  // transport is `meshFetch` — the global `fetch` with no active env proxy (today's behaviour),
  // `directFetch` once one is. An injected `fetchImpl` is untouched.
  return typeof global.fetch === 'function' ? meshFetch : null;
}

function _uuid() {
  const injected = _d().randomUUID;
  if (typeof injected === 'function') return String(injected());
  return require('node:crypto').randomUUID();
}

/** The bearer a credential header set presents, verbatim ('' when there is none). */
function _bearerToken(headers) {
  const raw = String((headers && (headers.Authorization || headers.authorization)) || '');
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1] : '';
}

/** Is `token` the pool secret this box is CURRENTLY rotating on? */
function _secretCurrent(pool, token) {
  return !!pool && typeof pool.isCurrent === 'function' && !!token && pool.isCurrent(token);
}

/**
 * The caller's live population identity at ONE instant: the assignment digest (the ORIGINAL object,
 * never a normalized copy), the pool this box actually holds and this machine's own id. Captured
 * BEFORE the first await and re-checked at every later dispatch boundary, so a configuration change
 * can never be served from a stale snapshot.
 */
function _identity() {
  const view = _configuration();
  const configured = view && view.configured === true ? view : null;
  // The configuration view's AUTHORITY digest when it carries one; else today's hash.
  const digest = storedAssignmentDigest(configured) || '';
  const pool = _pool();
  const poolId = pool && typeof pool.poolId === 'function' ? String(pool.poolId() || '') : '';
  return { digest, poolId, self: _selfInstanceId(), pool };
}

function _sameIdentity(pinned, current) {
  return !!pinned && !!current
    && pinned.digest === current.digest
    && pinned.poolId === current.poolId
    && pinned.self === current.self;
}

function _nowMs() {
  const injected = _d().now;
  const value = Number(typeof injected === 'function' ? injected() : Date.now());
  return Number.isFinite(value) ? value : Date.now();
}

/** The box lane's clamp: a positive finite deadline, never above MAX_DEADLINE_MS. */
function clampDeadline(deadlineMs) {
  const value = Number(deadlineMs);
  const requested = Number.isFinite(value) && value > 0 ? value : DEFAULT_DEADLINE_MS;
  return Math.min(Math.max(1, Math.floor(requested)), MAX_DEADLINE_MS);
}

/**
 * Is this machine part of a CONFIGURED population (an owner-pinned assignment naming the pool this
 * box actually holds)? Anything else — unconfigured, a divergent pool, no identity — is `false`, and
 * `call()` then resolves `null`, which is exactly "keep today's WebSocket refusal".
 */
function isConfigured() {
  const view = _configuration();
  if (!view || view.configured !== true || !view.assignment) return false;
  const pool = _pool();
  const poolId = pool && typeof pool.poolId === 'function' ? String(pool.poolId() || '') : '';
  if (!poolId) return false;
  if (String(view.assignment.poolId || '') !== poolId) return false;
  return !!_selfInstanceId();
}

/** A named refusal, closed over the two shapes this module ever answers with. */
function _refuse(code, message) {
  return { ok: false, error: { code: String(code), message: String(message) } };
}

/**
 * The ORIGIN of one candidate row URL, or '' — the ONLY value this module ever dials. A candidate
 * that is not an absolute http(s) URL, or that carries userinfo, a query, a fragment or a sub-path,
 * is DROPPED rather than normalized into a different address: a cached row may never smuggle a
 * credential or a path into the dial target.
 */
function _urlOrigin(entry) {
  const raw = String(entry == null ? '' : entry).trim();
  if (!raw) return '';
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    return ''; // expected: a malformed row URL is not a dial target
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (parsed.search || parsed.hash) return '';
  if (parsed.pathname !== '/' && parsed.pathname !== '') return '';
  return parsed.origin;
}

/**
 * The dial base of a cached, ENABLED, pool-member row — an http(s) ORIGIN, never a caller URL.
 * The ORDER is `bearerDialCandidates`' (this demand call carries the pool
 * bearer), while `_urlOrigin`'s strict origin rule (no userinfo, query, fragment or sub-path) is
 * kept so a row can never smuggle a credential or a path into the dial target.
 */
function _rowBase(row) {
  for (const candidate of bearerDialCandidates(row)) {
    const origin = _urlOrigin(candidate.url);
    if (origin) return origin;
  }
  return '';
}

/**
 * The KNOWN cached row for `instanceId` — an exact id match that is also an actual ENABLED pool
 * member of the pool this box holds. Anything less is "not known here" (the caller then does the ONE
 * directory lookup below); a stale/disabled row is never dialled.
 */
function knownRow(instanceId) {
  const id = String(instanceId || '');
  if (!id) return null;
  const db = _db();
  if (!db || typeof db.listMachineRows !== 'function') return null;
  let rows = [];
  try {
    rows = db.listMachineRows() || [];
  } catch {
    return null; // expected: an unreadable registry is "no verified row", never a fallback
  }
  const row = rows.find((candidate) => String((candidate && candidate.instanceId) || '') === id) || null;
  if (!row) return null;
  if (Number(row.enabled ?? 1) === 0) return null;
  const pool = _pool();
  if (!pool || typeof pool.isMember !== 'function' || !pool.isMember(id)) return null;
  return _rowBase(row) ? row : null;
}

/**
 * The dial URL for an EXACT pinned target id: the cached known row, else exactly ONE
 * `directory.lookupMember(targetId)` against the pinned PRIMARY — validated (exact id, strict
 * normalizer, no page/full roster), cached through the ONE awaited metadata upsert, and then read
 * back off the ACTUAL cache. A target the cache still cannot show is refused, never dialled on a
 * value the caller (or the body) supplied.
 */
async function resolveTargetBase(targetInstanceId) {
  const id = String(targetInstanceId || '');
  const cached = knownRow(id);
  if (cached) return { ok: true, base: _rowBase(cached), row: cached };
  const view = _configuration();
  const assignment = view && view.assignment ? view.assignment : null;
  const roots = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  const primaryId = String(roots[0] || '');
  if (!primaryId) return { ok: false, code: 'hub_unreachable' };
  const directory = _directory();
  const db = _db();
  const pool = _pool();
  if (!directory || typeof directory.lookupMember !== 'function' || !db || !pool) {
    return { ok: false, code: 'hub_unreachable' };
  }
  let lookup = null;
  try {
    lookup = await directory.lookupMember(id, { headers: _peerHeadersFor(primaryId) });
  } catch {
    lookup = null; // expected: a transport fault is "unknown member" (a named refusal below)
  }
  if (!lookup || lookup.ok !== true || !lookup.member) {
    // The directory answered for a DIFFERENT member (or with a row that is not this id): the identity
    // of the target is not usable, which is a pre-POST `target_mismatch`. Anything else — unknown
    // member, unreachable primary — keeps its own `hub_unreachable`.
    return { ok: false, code: lookup && lookup.code === 'directory_response_invalid' ? 'target_mismatch' : 'hub_unreachable' };
  }
  const member = typeof directory.normalizeMember === 'function' ? directory.normalizeMember(lookup.member) : null;
  // An answer for a DIFFERENT id is never accepted as this target's metadata.
  if (!member || String(member.instanceId) !== id) return { ok: false, code: 'target_mismatch' };
  try {
    await directory.applyMemberUpsert({
      member,
      db,
      pool,
      noteRegistryChanged: () => _noteRegistryChanged(),
    });
  } catch {
    return { ok: false, code: 'hub_unreachable' }; // the cache is unavailable — never dial on a promise
  }
  const after = knownRow(id);
  if (!after) return { ok: false, code: 'hub_unreachable' };
  return { ok: true, base: _rowBase(after), row: after };
}

/** Every cached row that is an ENABLED pool member of the pool this box holds — never a whole fleet. */
function _cachedPoolRows() {
  const db = _db();
  if (!db || typeof db.listMachineRows !== 'function') return [];
  let rows = [];
  try {
    rows = db.listMachineRows() || [];
  } catch {
    return []; // expected: an unreadable registry admits no cached name
  }
  const pool = _pool();
  if (!pool || typeof pool.isMember !== 'function') return [];
  return rows.filter((row) => row
    && String(row.instanceId || '')
    && Number(row.enabled ?? 1) !== 0
    && pool.isMember(String(row.instanceId)));
}

/**
 * Resolve a `machine` NAME (or id) that matches no CONNECTED hub into ONE exact target id, using only
 * the cache and — for a strict id that is not cached — the ONE exact primary lookup `resolveTargetBase`
 * performs. The resolution order is fixed:
 *
 *   1. an exact cached pool-member ID;
 *   2. else a case-insensitive UNIQUE cached pool-member display name (several matches -> `hub_ambiguous`);
 *   3. else a non-empty strict (<=160, no whitespace) string is an exact id (ONE lookup) ONLY when
 *      `pool.isMember(string)` — a name the pool does not list is `machine_unknown`; a name with
 *      whitespace that is not cached is `hub_unreachable`.
 *
 * Never a directory NAME search, never a full-roster read, and never another machine. `null` means
 * "this box is not part of a configured population" — the caller then keeps its existing WS selection
 * byte for byte.
 *
 * @returns {null | { ok: true, targetInstanceId: string } | { ok: false, code: string }}
 */
function resolveNamedTarget(name) {
  if (!isConfigured()) return null;
  // A `machine` that names an aliased PRIOR id is the SAME box under its current id,
  // so canonicalise before any match and dial the successor. With no proof recorded
  // canonicalMachineId(name) is name, so an id/display/label match is exactly as before.
  const wanted = canonicalMachineId(String(name == null ? '' : name).trim());
  if (!wanted) return null;
  const rows = _cachedPoolRows();
  const byId = rows.find((row) => String(row.instanceId) === wanted);
  if (byId) return { ok: true, targetInstanceId: String(byId.instanceId) };
  const lower = wanted.toLowerCase();
  const byName = rows.filter((row) => String(row.displayName || '').toLowerCase() === lower);
  if (byName.length > 1) return { ok: false, code: 'hub_ambiguous' };
  if (byName.length === 1) return { ok: true, targetInstanceId: String(byName[0].instanceId) };
  if (!/^\S{1,160}$/.test(wanted)) return { ok: false, code: 'hub_unreachable' };
  // A strict uncached string is an ID
  // only when the pool really lists it. A name nothing here knows is `machine_unknown` — never
  // reinterpreted as an ID, and never turned into an authentication story.
  let isMember = false;
  const pool = _pool();
  try {
    isMember = !!(pool && typeof pool.isMember === 'function' && pool.isMember(wanted));
  } catch {
    isMember = false; // expected: a pool that cannot answer lists nobody (fail closed)
  }
  if (!isMember) return { ok: false, code: 'machine_unknown' };
  return { ok: true, targetInstanceId: wanted };
}

/** The injected registry-changed notify, else lib/machine-registry.js — never a hard dependency. */
function _noteRegistryChanged() {
  const injected = _d().noteRegistryChanged;
  if (typeof injected === 'function') {
    try {
      injected();
    } catch {
      /* expected: the notify is best-effort */
    }
    return;
  }
  try {
    require('./machine-registry').noteRegistryChanged();
  } catch {
    /* expected: no registry in this process — the cached row is already written */
  }
}

/** An AbortController armed by ONE `AbortSignal.timeout` (no setTimeout site of our own). */
function _deadlineSignal(budgetMs) {
  const controller = new AbortController();
  const timer = AbortSignal.timeout(Math.max(1, Math.floor(budgetMs)));
  const onAbort = () => {
    try {
      controller.abort(timer.reason);
    } catch {
      /* expected: an already-aborted controller is fine */
    }
  };
  timer.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      try {
        timer.removeEventListener('abort', onAbort);
      } catch {
        /* expected: nothing to detach */
      }
    },
  };
}

/** Read a response body with a hard byte cap, streaming (never buffering an unbounded answer). */
async function _readCapped(res, limitBytes) {
  const body = res && res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    return Buffer.byteLength(text, 'utf8') > limitBytes ? { ok: false } : { ok: true, text };
  }
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value ? value.length : 0;
    if (size > limitBytes) {
      try {
        await reader.cancel();
      } catch {
        /* expected: the stream may already be closed */
      }
      return { ok: false };
    }
    if (value) chunks.push(Buffer.from(value));
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

/**
 * ONE identity probe against the target's OWN manifest route, with the peer credential for that
 * target. Bounded (64 KiB), redirects refused, and the ONLY thing read from it is the instance id —
 * a mismatch (or an unreadable probe) is a named pre-POST refusal.
 *
 * Dialled through the pin transport with the target's ROW: a LAN-first row's first url
 * is its private-LAN https origin, which must be dialled pinned (`machine_tls_pin_missing` when the
 * row holds no pin for it) — never unverified. A `<name>.localhost` forward row is rewritten to
 * loopback first and reaches the caller's own fetch untouched.
 */
async function verifyTargetIdentity(base, targetInstanceId, budgetMs, fetchFn, headers = null, row = null) {
  const held = _deadlineSignal(budgetMs);
  try {
    // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
    const res = await peerFetch(loopbackDialUrl(`${base}${MANIFEST_PATH}`), {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json', ...(headers || _peerHeadersFor(targetInstanceId)) },
      signal: held.signal,
    }, { row, fetchImpl: fetchFn });
    if (!res || !res.ok) return { ok: false, code: 'hub_unreachable' };
    const read = await _readCapped(res, MANIFEST_MAX_BYTES);
    if (!read.ok) return { ok: false, code: 'hub_unreachable' };
    let manifest = null;
    try {
      manifest = JSON.parse(read.text);
    } catch {
      return { ok: false, code: 'hub_unreachable' }; // expected: an unparseable manifest is not identity
    }
    if (!manifest || String(manifest.instanceId || '') !== String(targetInstanceId)) {
      return { ok: false, code: 'target_mismatch' };
    }
    return { ok: true };
  } catch {
    // A transport fault (or the deadline) before anything was written: a named, retry-safe refusal.
    return { ok: false, code: 'hub_unreachable' };
  } finally {
    held.dispose();
  }
}

/**
 * The request frame exactly as the existing dispatcher consumes it — no extra field is ever added
 * EXCEPT the ext-caller vouch (`callerAttest`), and only for a verified ext caller, so a
 * uuid caller's frame is byte-identical to today's.
 */
function buildFrame({ rid, callerSessionId, op, args, deadlineMs, callerAttest }) {
  return {
    type: 'hub-bridge-request',
    v: BRIDGE_VERSION,
    rid,
    callerSessionId: String(callerSessionId == null ? '' : callerSessionId),
    op: String(op),
    args: args === undefined ? {} : args,
    deadlineMs,
    ...(callerAttest ? { callerAttest: String(callerAttest) } : {}),
  };
}

/** The receiver's answer, validated: v/rid must match and the payload must be one of the two shapes. */
function parseReply(text, rid) {
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return _refuse('outcome_unknown', 'demand reply was not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Number(parsed.v) !== BRIDGE_VERSION || String(parsed.rid || '') !== rid) {
    return _refuse('outcome_unknown', 'demand reply did not match the request');
  }
  if (parsed.ok === true) {
    const result = parsed.result === undefined ? null : parsed.result;
    return parsed.truncated ? { ok: true, truncated: true, result } : { ok: true, result };
  }
  const error = parsed.error && typeof parsed.error === 'object' ? parsed.error : {};
  const code = typeof error.code === 'string' && error.code ? error.code : 'op_failed';
  // chrome-door: a door refusal's origin/arg feed the owner's grant card; keep them.
  const refusal = { code, message: String(error.message || code) };
  if (typeof error.origin === 'string' || error.origin === null) refusal.origin = error.origin;
  if (typeof error.arg === 'string' && error.arg) refusal.arg = error.arg;
  return { ok: false, error: refusal };
}

/**
 * ONE on-demand call to the EXACT target machine.
 *
 * `callerAttest` is the box's vouch for a caller CTM did not start; it travels in
 * the frame ONLY when the box set it (a verified ext caller), so every other call is unchanged.
 *
 * @returns {Promise<null | { ok: true, result: any, truncated?: boolean } | { ok: false, error: { code: string, message: string } }>}
 *   `null` means "this machine is not part of a configured population" — the caller then keeps its
 *   existing WebSocket refusal, byte for byte. Never rejects.
 */
async function call({ callerSessionId, op, args, targetInstanceId, deadlineMs, callerAttest } = {}) {
  if (!isConfigured()) return null;
  const target = String(targetInstanceId || '').trim();
  const opName = String(op || '');
  if (!target) return _refuse('bad_request', 'targetInstanceId must be a non-empty string');
  if (!opName || opName.length > OP_MAX) return _refuse('bad_request', 'op must be a non-empty string');
  // The relayable set stays exactly lib/hub-bridge.js RELAYABLE_OPS, reached only over the existing
  // WS relay lane: this endpoint never carries a `relay.*` op.
  if (opName.startsWith('relay.')) return _refuse('relay_op_not_allowed', 'the demand path never relays');
  const sessionId = String(callerSessionId == null ? '' : callerSessionId);
  if (sessionId.length > CALLER_SESSION_ID_MAX) return _refuse('bad_request', 'callerSessionId is too long');
  let argsText = '';
  try {
    argsText = JSON.stringify(args === undefined ? {} : args);
  } catch {
    return _refuse('bad_request', 'args is not JSON-serialisable'); // expected: not a protocol body
  }
  if (Buffer.byteLength(argsText, 'utf8') > ARGS_MAX_BYTES) {
    return _refuse('args_too_large', `args exceeds ${ARGS_MAX_BYTES} bytes`);
  }
  if (_inFlight >= MAX_IN_FLIGHT) return _refuse('hub_busy', `${MAX_IN_FLIGHT} demand requests already in flight`);

  const fetchFn = _fetchImpl();
  if (typeof fetchFn !== 'function') return _refuse('hub_unreachable', 'no fetch available');

  _inFlight += 1;
  const budget = clampDeadline(deadlineMs);
  // The ONE deadline starts BEFORE the directory lookup and is never restarted: `left()` is the raw
  // remaining budget (<= 0 means expired) and every dispatch boundary below fences on it, so an
  // expired request can never be granted a fresh `Math.max(1, …)` and put on the wire.
  const deadlineAt = _nowMs() + budget;
  const left = () => deadlineAt - _nowMs();
  try {
    // 0. Pin the caller's identity and the target's credential ONCE, before the first await.
    const pinned = _identity();
    const pinnedHeaders = _peerHeadersFor(target);
    const pinnedToken = _bearerToken(pinnedHeaders);
    // Name the EXACT check that failed, so
    // the caller's refusal says why this lane cannot authenticate instead of a generic "not ready".
    if (!pinned.digest) return _refuse('target_unavailable', 'population identity not ready: no assignment digest');
    if (!pinned.self) return _refuse('target_unavailable', 'population identity not ready: this machine has no instance id yet');
    if (!pinned.poolId) return _refuse('target_unavailable', 'population identity not ready: no pool id');
    if (!_secretCurrent(pinned.pool, pinnedToken)) {
      return _refuse('target_unavailable', `no current pool secret for member '${target}' on this machine (pool ${pinned.poolId}); re-pair it or pull the rotation`);
    }
    // 1. The target's dial URL, from the cached registry or ONE exact directory lookup.
    const resolved = await resolveTargetBase(target);
    if (!resolved.ok) {
      return resolved.code === 'target_mismatch'
        ? _refuse('target_mismatch', `directory answered for a different member than '${target}'`)
        : _refuse('hub_unreachable', `no dial URL for target '${target}'`);
    }
    // 1a. AFTER the lookup: the configuration/identity must still be the pinned one, and the budget
    // must still be live — a changed assignment never gets to dial, and an expired one never restarts.
    if (!_sameIdentity(pinned, _identity())) {
      return _refuse('target_changed', 'the population assignment changed while resolving the target');
    }
    if (left() <= 0) return _refuse('hub_unreachable', 'the demand deadline elapsed before the identity probe');
    // 2. The target's identity, verified by ITS OWN manifest before anything is written.
    const identity = await verifyTargetIdentity(resolved.base, target, left(), fetchFn, pinnedHeaders, resolved.row);
    if (!identity.ok) {
      return identity.code === 'target_mismatch'
        ? _refuse('target_mismatch', `target '${target}' identified itself as another machine`)
        : _refuse('hub_unreachable', `target '${target}' did not answer its manifest`);
    }
    // 2a. BEFORE the POST: re-check the same three things once more, on the PINNED values, so nothing
    // that moved during the probe can be dispatched under a stale claim.
    const beforePost = _identity();
    if (!_sameIdentity(pinned, beforePost)) {
      return _refuse('target_changed', 'the population assignment changed before the demand request was sent');
    }
    if (!_secretCurrent(beforePost.pool, pinnedToken)) {
      return _refuse('demand_secret_stale', 'the held pool secret is no longer the current one');
    }
    if (left() <= 0) return _refuse('hub_unreachable', 'the demand deadline elapsed before the demand request');
    // 3. Exactly ONE POST. Past this point a fault is `outcome_unknown`: the command may have run.
    const rid = _uuid();
    const frame = buildFrame({ rid, callerSessionId: sessionId, op: opName, args, deadlineMs: budget, callerAttest });
    // The HTTP wire body is EXACTLY the receiver's closed field set — the WS-shaped `type` is
    // stripped here and the pinned target is added, because `targetInstanceId` is a HEADER-framed
    // identity on the receiving side, never a dispatcher field.
    const { type: _type, ...wire } = frame;
    const held = _deadlineSignal(left());
    try {
      // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js).
      // Through the same pin transport, so a LAN-first url is dialled pinned and an unpinned private-LAN url
      // is refused (`machine_tls_pin_missing`) — the refused dial is pre-write, so nothing is replayed.
      const res = await peerFetch(loopbackDialUrl(`${resolved.base}${DEMAND_PATH}`), {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          [ASSIGNMENT_HEADER]: pinned.digest,
          [TARGET_HEADER]: target,
          ...pinnedHeaders,
        },
        body: JSON.stringify({ ...wire, targetInstanceId: target }),
        signal: held.signal,
      }, { row: resolved.row, fetchImpl: fetchFn });
      if (!res || !res.ok) return _refuse('outcome_unknown', 'demand request did not complete');
      const read = await _readCapped(res, RESPONSE_MAX_BYTES);
      if (!read.ok) return _refuse('outcome_unknown', 'demand reply exceeded the response cap');
      return parseReply(read.text, rid);
    } catch {
      // Lost reply / abort / disconnect: named, and NEVER retried on this or another target.
      return _refuse('outcome_unknown', 'demand request was lost');
    } finally {
      held.dispose();
    }
  } finally {
    _inFlight -= 1;
  }
}

function pendingCount() {
  return _inFlight;
}

/** TEST ONLY: back to the module defaults (the process state is the in-flight counter). */
function _resetForTests() {
  _deps = null;
  _inFlight = 0;
}

module.exports = {
  BRIDGE_VERSION,
  DEMAND_PATH,
  MANIFEST_PATH,
  RID_MAX,
  CALLER_SESSION_ID_MAX,
  OP_MAX,
  DEFAULT_DEADLINE_MS,
  BOX_MAX_DEADLINE_MS,
  MAX_DEADLINE_MS,
  MANIFEST_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  MAX_IN_FLIGHT,
  ASSIGNMENT_HEADER,
  TARGET_HEADER,
  configure,
  isConfigured,
  clampDeadline,
  knownRow,
  resolveTargetBase,
  resolveNamedTarget,
  buildFrame,
  parseReply,
  call,
  pendingCount,
  _resetForTests,
};
