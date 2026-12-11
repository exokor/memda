'use strict';

// The `status=err:<…>` token of the `[peer-request]` line (lib/peer-transport.js `_pinnedFetch`).
//   A NUMERIC `code` (DOMException AbortError=20 / TimeoutError=23) names nothing, so the error's
//        `name` is used; a STRING code (`ECONNRESET`, `ABORT_ERR`, `peer_tunnel_refused`) is kept.
//   An error carrying an HTTP `status` (a refused tunnel upgrade, lib/peer-path.js openTunnel)
//        appends it: `err:peer_tunnel_refused.502`.

const { isPrivateLanIPv4 } = require('./lan-shared');

/**
 * @param {unknown} error
 * @returns {string} `err:<code-or-name>[.<httpStatus>]`, at most 60 chars after `err:`, `[A-Za-z0-9_.-]` only
 */
function peerErrorStatus(error) {
  const code = error && error.code;
  const base = typeof code === 'string' && code ? code : ((error && error.name) || 'error');
  const status = error && Number(error.status) > 0 ? `.${Number(error.status)}` : '';
  return `err:${String(base + status).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 60)}`;
}

// ---------------------------------------------------------------------------------------------
// The per-ORIGIN demotion / backoff store, beside the error-token formatter above.
//
// WHY HERE. Every peer dial writes its `[peer-request]` line through this file's `peerErrorStatus`
// (lib/peer-transport/parts/01-note-socket.js `_pinnedFetch`), so this is the ONE place the dial layer
// already touches; the store adds the state it was missing. `lib/peer-transport.js` reads it through
// `S.originStatus` and consults it at the single dial function, so no caller patches its own loop.
//
// WHAT IT IS FOR. A member can be OUTBOUND-ONLY: its stored LAN origin is dead (a network move), but
// the network gateway accepts every TCP connect, so a TCP connect proves nothing and the coordinator
// re-dials the dead origin every few seconds for every purpose (pool-config, pool-credentials,
// sync-manifest, hub-bridge). After the FIRST genuine unreachable result the origin is DEMOTED for a
// backoff, and every later request inside that window is refused `machine_origin_demoted` BEFORE a
// socket is opened (a request whose only candidate is demoted fails fast, not in 3 s).
//
// LAN ORIGINS ONLY. `_pinnedFetch` serves EVERY peer dial, including a member dialling
// the coordinator's RELAY or ALIAS origin across the internet. One ECONNRESET/ETIMEDOUT while a network
// is changing would otherwise park the relay for the whole backoff — the disconnection interruption the
// owner ruled out. So an origin is demoted only when its HOST is a private LAN address, judged by the
// same predicate the pinned-LAN dial itself uses (`lib/lan-shared.js` `isPrivateLanIPv4`, bound as
// `S.isPrivateLanIPv4` at lib/peer-transport/init/01.js:68 and consumed by the transport's
// `isPrivateLanHost`). Relay, alias and every public origin are NEVER demoted: a failure there is
// reported exactly as it is today and the next request dials again.
//
// SUCCESS IS A RESPONSE, NEVER A CONNECT. The dial layer calls `clearOrigin` only after the pinned TLS
// handshake completed AND a response was handed back (`_pinnedFetch`'s response handler), exactly as
// a LAN dial is already judged — so a TCP-accepting, TLS-dead origin is never cleared.
//
// BOUNDED. Backoff doubles per consecutive failure from `DEMOTE_BASE_MS` to
// `DEMOTE_CAP_MS` — 15 s, 30 s, 60 s, 60 s … The goal is to stop the every-few-seconds retry, not to
// block a member that has just come back to the LAN, so the ceiling is a minute. The map is capped and
// evicted oldest-first, so a scan of many origins cannot grow it without bound.
//
// A NETWORK CHANGE FORGETS EVERYTHING. A wake or an interface change may be WHY the
// origin failed, so `clearAllOriginDemotions()` drops the whole store; lib/peer-path-boot.js calls it
// from the same `path-reset` handler that already forgets the proof caches (see the call site there).

// The backoff window for a first failure, and the ceiling a run of failures reaches.
const DEMOTE_BASE_MS = 15_000;
const DEMOTE_CAP_MS = 60_000;
// Bound on tracked origins; the oldest demotion is dropped past it (an origin that is not demoted is
// never stored, so this only bounds hosts that actually failed).
const DEMOTE_MAX_ORIGINS = 512;

// The failure codes that PROVE the origin did not answer: the connect(2) errnos a dead LAN address
// raises, and the dial layer's own pre-wire deadlines (a black-holed origin that never completes TLS).
// A PIN mismatch/missing or a plaintext refusal is a CONFIGURATION fault, not unreachability, and is
// deliberately absent: it must never demote a healthy origin.
const UNREACHABLE_CODES = new Set([
  'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'EADDRNOTAVAIL',
  'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'machine_connect_deadline', 'machine_tls_handshake_timeout',
]);

/** `Map<origin, {failures, until, code, at}>` — the demotion record per LAN origin. */
let demotions = new Map();

/** Normalize an origin/url key the same way `_originOf` folds a dial url: lowercase `scheme//host[:port]`. */
function _key(origin) {
  const raw = String(origin == null ? '' : origin).trim().toLowerCase();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return raw; // expected: a caller may pass an already-folded origin or a bare host
  }
}

/** The hostname of an origin/url (no port, no brackets), or '' — never throws. */
function _hostOf(origin) {
  const raw = String(origin == null ? '' : origin).trim();
  if (!raw) return '';
  try {
    return String(new URL(raw).hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return raw.replace(/^[a-z]+:\/\//i, '').replace(/^\[|\]$/g, '').split('/')[0].split(':')[0].toLowerCase();
  }
}

/** Is this origin's host a private LAN address — the ONLY class a demotion may describe? */
function isDemotableOrigin(origin) {
  return isPrivateLanIPv4(_hostOf(origin));
}

/** The code of `error` (its own, or the first non-empty code up the `cause` chain). */
function _codeOf(error) {
  let node = error;
  for (let depth = 0; node && typeof node === 'object' && depth < 4; depth += 1) {
    if (typeof node.code === 'string' && node.code) return node.code;
    node = node.cause;
  }
  return '';
}

/** Is this failure proof the origin did not answer? (success is TLS+identity, never a TCP connect.) */
function isUnreachableError(error) {
  return UNREACHABLE_CODES.has(_codeOf(error));
}

/** Evict the oldest entry past the cap (insertion order is Map order). */
function _evict() {
  while (demotions.size > DEMOTE_MAX_ORIGINS) {
    const oldest = demotions.keys().next();
    if (oldest.done) break;
    demotions.delete(oldest.value);
  }
}

/**
 * Record one unreachable result for `origin` and start/extend its backoff. Idempotent per call: a
 * second failure inside the window doubles it (cap `DEMOTE_CAP_MS`). A NON-LAN origin is never stored
 * — the call is a no-op that returns 0.
 *
 * @param {string} origin
 * @param {{code?: string, now?: number, baseMs?: number, capMs?: number}} [opts]
 * @returns {number} the `until` timestamp (0 when the origin is not demotable)
 */
function demoteOrigin(origin, { code = '', now = Date.now(), baseMs = DEMOTE_BASE_MS, capMs = DEMOTE_CAP_MS } = {}) {
  const key = _key(origin);
  if (!key || !isDemotableOrigin(origin)) return 0;
  const prev = demotions.get(key);
  const failures = (prev && Number(prev.failures) > 0 ? Number(prev.failures) : 0) + 1;
  const window = Math.min(capMs, baseMs * (2 ** (failures - 1)));
  const until = Number(now) + window;
  demotions.delete(key); // re-insert so Map order stays least-recently-demoted → oldest evicted first
  demotions.set(key, { failures, until, code: String(code || ''), at: Number(now) });
  _evict();
  return until;
}

/** Is `origin` inside its backoff window at `now`? Expired entries are purged. */
function isOriginDemoted(origin, now = Date.now()) {
  const key = _key(origin);
  const entry = key ? demotions.get(key) : null;
  if (!entry) return false;
  if (Number(entry.until) <= Number(now)) {
    demotions.delete(key);
    return false;
  }
  return true;
}

/** The stored demotion for `origin` (or null) — its code, failures and remaining window. */
function originDemotion(origin, now = Date.now()) {
  const key = _key(origin);
  const entry = key ? demotions.get(key) : null;
  if (!entry) return null;
  if (Number(entry.until) <= Number(now)) {
    demotions.delete(key);
    return null;
  }
  return { code: entry.code, until: entry.until, failures: entry.failures };
}

/** Release `origin` — the dial layer calls this on a completed handshake + response (never a bare connect). */
function clearOrigin(origin) {
  const key = _key(origin);
  if (!key) return false;
  return demotions.delete(key);
}

/**
 * Forget EVERY demotion. Called when this machine's own network changes (a wake or an
 * interface change, lib/peer-path-boot.js's `path-reset` handler) — the failure may have been the
 * network, not the origin, so the next request dials again immediately.
 *
 * @returns {number} how many demotions were dropped
 */
function clearAllOriginDemotions() {
  const dropped = demotions.size;
  demotions = new Map();
  return dropped;
}

/** Test seam: the raw record for `origin` (all zeroes when it was never demoted). */
function _originDemotionForTests(origin) {
  const key = _key(origin);
  const entry = (key && demotions.get(key)) || null;
  return {
    failures: entry ? entry.failures : 0,
    until: entry ? entry.until : 0,
    code: entry ? entry.code : '',
  };
}

/** Test seam: expire `origin`'s backoff at once (the recovery boundary, without waiting it out). */
function _forceOriginDemotionExpiryForTests(origin) {
  const key = _key(origin);
  const entry = key ? demotions.get(key) : null;
  if (entry) entry.until = 0;
}

/** Test seam: drop every demotion. */
function _resetOriginStatusForTests() {
  demotions = new Map();
}

module.exports = {
  peerErrorStatus,
  isUnreachableError,
  isDemotableOrigin,
  demoteOrigin,
  isOriginDemoted,
  originDemotion,
  clearOrigin,
  clearAllOriginDemotions,
  DEMOTE_BASE_MS,
  DEMOTE_CAP_MS,
  DEMOTE_MAX_ORIGINS,
  UNREACHABLE_CODES,
  _originDemotionForTests,
  _forceOriginDemotionExpiryForTests,
  _resetOriginStatusForTests,
};
