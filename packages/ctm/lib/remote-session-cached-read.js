'use strict';

// The HUB-LOCAL, READ-ONLY fallback a refused
// mirror-session transcript read is answered with.
//
// THE DEFECT. The hub already holds a COPY of a box session's conversation: the CTM DB replicates
// conversation text (`conversation_text_items_v2`) with the session id, so a mirror session's rows
// live on the hub too. But when the box is down, lib/remote-session-forward.js refuses the read with
// a bare 503 `machine_unreachable` and the page shows an empty transcript (a user can open a
// mirrored session from another machine while that machine is asleep, and the phone
// rendered a red banner over nothing).
//
// WHAT THIS MODULE ADDS. Two additive pieces of the SAME 503 body (the field choice, not a second
// endpoint — one round-trip, no new route, no second auth surface, and the refusal already carries the
// same owner authorization the forwarded route had):
//   1. reach facts — `since`, `last_error`, `path`, `hint` — so the client can say WHEN the box last
//      answered, on WHICH path the hub looked, and WHAT the last failure was;
//   2. `cached` — the last transcript the hub holds, marked `served_from: 'hub_replica'` with an
//      `as_of` stamp — ONLY for a cached-read route, and ONLY when the hub actually holds rows.
//
// HARD RULES. This path never writes, never runs a local mutating handler, and never
// answers a write route: it is consulted ONLY for `CACHED_READ_ROUTES` (GET transcript reads), and a
// write route keeps today's refusal byte-for-byte (`cached` is simply absent). The rule holds: the owner id
// comes from the registry (`mirror.machineInstanceId`), never from a URL in the request. The TLS pin
// and peer-credential checks are untouched — this module is called AFTER they have already decided.
//
// The replica read is INJECTED (`deps.readReplicaTranscript`) so a unit test needs no database; the
// production default is a lazy require of the local conversation store, so requiring this module
// never opens the DB or loads the heavy read path.

// A machine label comes from the ONE
// policy — this machine's own hub name from machine-self, never `os.hostname()`.
const { machineOwnerName } = require('./machine-owner-label');

// The CLOSED set of routes a cached transcript is served for — the session TRANSCRIPT reads (the
// desktop Conv view's `/api/session/messages` and the phone History's `/api/session/prompts`). Kept
// narrow on purpose: a route whose body is not a transcript (an image list, a grant card) must never
// carry a `cached.messages`, and a write route never reaches here at all.
const CACHED_READ_ROUTES = Object.freeze([
  ['GET', /^\/api\/session\/messages$/],
  ['GET', /^\/api\/session\/prompts$/],
]);

// The probe-path spelling the client renders. `machine-access-status.js` classifies a probe path as
// one of local_network|configured_forward|relay|reach|other|unknown; the client wants the plain word.
const PATH_LABELS = Object.freeze({
  local_network: 'lan',
  configured_forward: 'relay',
  relay: 'relay',
  reach: 'link',
  // An unparsable/other path is reported as unknown, never as a specific path it was not.
  other: 'unknown',
  unknown: 'unknown',
});

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function _iso(ms) {
  const at = _number(ms);
  return at ? new Date(at).toISOString() : '';
}

/** as a predicate: may a cached transcript ride this (method, pathname)? Purely lexical. */
function isCachedReadRoute(method, pathname) {
  const verb = _string(method, 12).toUpperCase();
  const target = String(pathname == null ? '' : pathname);
  if (!verb || !target) return false;
  return CACHED_READ_ROUTES.some(([routeMethod, pattern]) => routeMethod === verb && pattern.test(target));
}

/**
 * The path the hub looked on, from the machine view's own `lastProbePath.kind` (lib/machine-access-
 * status.js `viewFields`). When the registry already said `unreachable` the hub dialled NOTHING, so
 * the honest answer is `health_probe` (the registry's standing verdict), never a fabricated dial path.
 */
function reachPath(machine, { dialCode = '', dialled = false } = {}) {
  if (!dialled && !dialCode) return 'health_probe';
  const kind = _string(machine && machine.lastProbePath && machine.lastProbePath.kind, 40);
  return PATH_LABELS[kind] || 'unknown';
}

/**
 * The reach facts the refusal body carries. Pure: no clock, no I/O — every value is read off the
 * machine view row (or an injected `sinceMs`), so a test needs no time and no database.
 *
 * @param {object} machine  the registry view row (health/healthDetail/lastProbeCode/lastProbePath/…)
 * @param {{ dialCode?: string, dialled?: boolean, sinceMs?: number }} [opts]
 * @returns {{since: string, last_error: string, path: string, hint: string}}
 */
function reachFacts(machine, opts = {}) {
  const row = machine || {};
  // The registry view (_machineView) carries lastAttemptAt (stamped on every probe) and lastSeenAt.
  const sinceMs = _number(opts.sinceMs)
    || _number(row.lastAttemptAt)
    || _number(row.lastSeenAt);
  const lastError = _string(opts.dialCode, 120) || _string(row.lastProbeCode, 120) || _string(row.healthDetail, 120);
  const path = reachPath(row, opts);
  const name = _string(row.displayName, 200) || machineOwnerName(row.instanceId, { fallback: 'The machine' });
  const since = _iso(sinceMs);
  const when = since ? since : 'an unknown time';
  const why = lastError ? ` (${_plainReason(lastError)})` : '';
  const hint = `${name} has not answered since ${when}${why}. It may be asleep or off the network.`;
  return { since, last_error: lastError, path, hint };
}

/** A dial/probe code in plain words — the client's own `errorPlain`, kept here so the server hint and
 * the client sentence never disagree. Unknown codes pass through unchanged (never invented). */
function _plainReason(code) {
  const value = _string(code, 120);
  if (!value) return '';
  if (value === 'machine_tls_handshake_timeout') return 'TLS handshake timed out';
  if (value === 'machine_tls_pin_missing' || value === 'machine_tls_pin_mismatch') return 'its TLS certificate did not match the pin';
  if (value === 'timeout') return 'the read timed out';
  if (value === 'fetch_unavailable') return 'this hub has no usable dial transport';
  if (value === 'machine_unreachable') return 'the last probe found no answer';
  return value.replace(/_/g, ' ');
}

/**
 * The hub's own display name — the label the "Saved copy from <hub>" line carries. It is this
 * machine's machine-self label through the ONE policy, never `os.hostname()`; '' when it cannot be read.
 */
function hubName() {
  try {
    return _string(machineOwnerName(hubInstanceId(), { fallback: '' }), 200);
  } catch {
    return ''; /* expected: an unreadable identity simply omits the hub label */
  }
}

/** This process's own minted instance id, or '' — the same lazy read lib/remote-session-forward.js
 * performs; never throws, so a not-yet-minted identity only omits `cached.hub`. */
function hubInstanceId() {
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return _string(identity && identity.instanceId, 160);
  } catch {
    return ''; /* expected: identity not minted yet — the label falls back to the hostname alone */
  }
}

/**
 * The newest stamp in `messages`, in ms — the `as_of` the cached block carries. Reads whichever stamp
 * the row actually has: the numeric `created_at_ms` / `createdAtMs` / `ts` fields, or, failing those,
 * the ISO `timestamp` string the v2 read path publishes (lib/session-messages-page.js
 * `_v2RowToMessage` — the rows a mirror session's replica read really returns, which carry NO
 * `created_at_ms`). Pure, and total: a non-array, a null row or an unparsable stamp contributes
 * nothing rather than throwing, and no parseable stamp returns 0.
 *
 * @param {Array<object>} messages
 * @returns {number} the newest stamp in ms, or 0
 */
function asOfMs(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let max = 0;
  for (const message of list) {
    const row = message && typeof message === 'object' ? message : {};
    let ms = _number(row.created_at_ms) || _number(row.createdAtMs) || _number(row.ts);
    if (!ms && row.timestamp) {
      const parsed = Date.parse(row.timestamp);
      if (Number.isFinite(parsed) && parsed > 0) ms = parsed;
    }
    if (ms > max) max = ms;
  }
  return max;
}

/**
 * The PRODUCTION replica read: the last rows the hub holds for `sessionId`, through the local
 * conversation store. READ-ONLY, synchronous, and LAZY — the db and the store are required inside the
 * call so requiring this module stays cheap and cycle-free. Returns `null` (never throws) when there is
 * no store, no rows, or the read faults: a refusal with no cache is a correct answer, an exception is not.
 *
 * @returns {{as_of_ms: number, messages: Array<object>}|null}
 */
function _productionReplicaRead({ sessionId, limit }) {
  const id = _string(sessionId, 160);
  if (!id) return null;
  let store;
  try {
    store = require('./session-messages-page');
  } catch {
    return null; /* expected: the store is unavailable in this process — no cache to serve */
  }
  let db;
  try {
    db = require('../db').dbFor('conversation_text_items_v2');
  } catch {
    return null; /* expected: the db is not open yet — no cache to serve */
  }
  if (!store || typeof store.getMessagesRecent !== 'function' || !db || typeof db.prepare !== 'function') return null;
  let page;
  try {
    page = store.getMessagesRecent(db, { sessionId: id, limit });
  } catch {
    return null; /* expected: an unreadable store is no cache, never a thrown refusal */
  }
  const messages = Array.isArray(page && page.messages) ? page.messages : [];
  if (!messages.length) return null;
  return { as_of_ms: asOfMs(messages), messages };
}

/**
 * The cached transcript for one refused read, or `null` when the hub holds nothing.
 *
 * @param {{sessionId: string, mirror?: object, deps?: object}} args
 * @returns {{served_from: 'hub_replica', as_of: string, hub: string, hubName: string,
 *            machine: string, machineName: string, messages: Array<object>}|null}
 */
function readCachedTranscript({ sessionId, mirror, deps = {} } = {}) {
  const d = deps || {};
  const read = typeof d.readReplicaTranscript === 'function' ? d.readReplicaTranscript : _productionReplicaRead;
  const limit = Number.isFinite(Number(d.cachedReadLimit)) ? Number(d.cachedReadLimit) : 200;
  let replica = null;
  try {
    replica = read({ sessionId: _string(sessionId, 160), limit, deps: d });
  } catch {
    return null; /* expected: an injected reader that throws is no cache, never a failed refusal */
  }
  const messages = Array.isArray(replica && replica.messages) ? replica.messages : [];
  if (!messages.length) return null;
  return {
    served_from: 'hub_replica',
    as_of: _iso(replica.as_of_ms) || _iso(d.nowMs),
    hub: _string(d.hubInstanceId, 160) || hubInstanceId(),
    hubName: _string(d.hubName, 200) || hubName(),
    machine: _string(mirror && mirror.machineInstanceId, 160),
    machineName: _string(mirror && mirror.machineName, 200),
    messages,
  };
}

/**
 * The ONE builder lib/remote-session-forward.js calls before writing a refusal: the reach facts for
 * every refusal, plus `cached` for a cached-read route that actually has rows. Never throws.
 *
 * @param {{method?: string, pathname?: string, sessionId?: string, mirror?: object, machine?: object,
 *          dialCode?: string, dialled?: boolean, deps?: object}} args
 * @returns {{since: string, last_error: string, path: string, hint: string, cached?: object}}
 */
function buildRefusalExtras(args = {}) {
  const machine = args.machine || null;
  const facts = reachFacts(machine, { dialCode: args.dialCode, dialled: args.dialled });
  const extras = { ...facts };
  if (machine && isCachedReadRoute(args.method, args.pathname)) {
    const cached = readCachedTranscript({ sessionId: args.sessionId, mirror: args.mirror, deps: args.deps });
    if (cached) extras.cached = cached;
  }
  return extras;
}

module.exports = {
  CACHED_READ_ROUTES,
  isCachedReadRoute,
  asOfMs,
  reachPath,
  reachFacts,
  readCachedTranscript,
  buildRefusalExtras,
};
