'use strict';

// The STANDBY read-only guard.
//
// THE ONE GUARD, ONE PLACE. When the relay edge has moved the phone alias to this box — the pool
// STANDBY (`assignment.coordinatorIds[1]`) — the phone is signed in here and can drive this box's own
// sessions, but it must NOT write anything the coordinator OWNS ("coordinator-owned data
// read-only — until you switch"). This module is that decision, and `lib/auth-rules/parts/01-rule.js`
// is the one place it is consulted: a rule flagged `standbyRefused` answers 409
// `standby_serving_read_only` for a request that is "served as standby".
//
// A REQUEST IS "SERVED AS STANDBY" when ALL FOUR hold:
//   1. the flag is ON               (`CTM_RELAY_STANDBY_TAKEOVER`, read ONLY through
//                                    lib/env-flags.js#relayStandbyTakeoverEnabled — default OFF);
//   2. self is NOT the coordinator  (`self !== assignment.coordinatorIds[0]`), i.e. this box is the
//                                    standby (or any non-coordinator — the state gate below narrows it);
//   3. the follow status state is `standby_held` or `standby_serving` (the contract: the edge is
//                                    holding/serving the alias for THIS box — `lib/phone-origin-follow.js
//                                    #activePhoneOriginStatus()`);
//   4. the request's TRUSTED HOST equals the follow status `hostname` — the name the phone dialled.
//
// The trusted host is `lib/transport-security.js#trustedForwardedHost(req)` when the request arrived
// on a registered ingress listener (the relay client stamps `host`/`x-forwarded-host` with the dialled
// name and `x-ctm-relay-tunnel`); when no listener is registered (a bare fixture) the relay client's
// own stamped `Host` header is the fallback. With the flag OFF, or on any other host, the guard is a
// no-op and every rule behaves exactly as today.

const REASON = 'standby_serving_read_only';

/** The follow states that mean "the edge is routing the alias to this box right now". */
const SERVING_STATES = Object.freeze(['standby_held', 'standby_serving']);

/** The takeover flag, read ONLY through the registered accessor (never a raw process.env read). */
function _flagEnabled() {
  try {
    return require('../env-flags').relayStandbyTakeoverEnabled() === true;
  } catch {
    return false; // expected: no env-flags module (a bare fixture) means the feature is off
  }
}

function _coordinatorIds() {
  try {
    const view = require('../population-configuration').currentPopulationConfiguration();
    const assignment = view && view.assignment;
    const ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
    return ids.filter((id) => typeof id === 'string' && id);
  } catch {
    return []; // expected: an unreadable assignment is "no coordinator", so nothing is served
  }
}

/**
 * This box's own instance id — read from the SAME module the coordinator list comes from
 * (`lib/population-configuration#selfInstanceId`, wired at boot to the instance-identity cache). Both
 * sides of the "is this box the coordinator?" test therefore have one source, and this module never
 * requires `lib/instance-identity-access` (whose lazy `require('../db')` would close a require cycle
 * through lib/phone-url-readiness -> lib/api/coordinator-switch -> db.js).
 */
function _selfId() {
  try {
    return String(require('../population-configuration').selfInstanceId() || '');
  } catch {
    return ''; // expected: an unconfigured population claims no identity, so nothing is served
  }
}

/** The process's active follow status, or null — the same holder GET /api/machines reads. */
function _followStatus() {
  try {
    return require('../phone-origin-follow').activePhoneOriginStatus();
  } catch {
    return null; // expected: a pre-boot read has no verdict, so nothing is served
  }
}

/** A hostname as a comparison token: lower-cased, port stripped. '' when there is none. */
function _hostName(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  return raw.replace(/^\[/, '').replace(/\]$/, '').replace(/:\d+$/, '').toLowerCase();
}

/**
 * The request's TRUSTED host: the ingress listener's served name when there is one (the relay client
 * stamps the dialled name), else the relay client's own stamped `Host` header. Never a value that
 * disagrees with the listener's declared/served set on an ingress socket.
 */
function requestHost(req) {
  try {
    const trusted = require('../transport-security').trustedForwardedHost(req);
    if (trusted) return _hostName(trusted);
  } catch {
    // expected: no transport-security module (a bare fixture) — fall through to the Host header
  }
  return _hostName(req && req.headers ? req.headers.host : '');
}

/**
 * This box's standby-takeover view — the readiness/label input:
 *   `{ enabled: <flag>, state: <follow state|null>, hostname: <follow hostname|null>,
 *      coordinator: <coordinatorIds[0]|''> }`.
 * PURE-ish and total: it reads the cached flag and the active follow status, never a file or the db.
 */
function standbyTakeover() {
  const enabled = _flagEnabled();
  const status = _followStatus();
  const state = status && typeof status.state === 'string' && status.state ? status.state : null;
  const hostname = status && typeof status.hostname === 'string' && status.hostname ? status.hostname : null;
  const coordinator = _coordinatorIds()[0] || '';
  return { enabled, state, hostname, coordinator };
}

/**
 * Is THIS request one the standby is serving the phone URL for? Returns the standby identity
 * `{ coordinator, hostname, state }` when all four conditions above hold, else `null`.
 */
function standbyServed(req) {
  if (!_flagEnabled()) return null;
  const self = _selfId();
  const ids = _coordinatorIds();
  const coordinator = ids[0] || '';
  if (!self || !coordinator) return null;
  if (self === coordinator) return null; // this box IS the coordinator — not a standby
  const status = _followStatus();
  const state = status && typeof status.state === 'string' ? status.state : '';
  if (SERVING_STATES.indexOf(state) === -1) return null;
  const hostname = status && typeof status.hostname === 'string' ? status.hostname : '';
  if (!hostname) return null;
  const host = requestHost(req);
  if (!host || host !== _hostName(hostname)) return null;
  return { coordinator, hostname, state };
}

/** True when the rule declares the standby read-only refusal. */
function isStandbyRefusedRule(rule) {
  return !!(rule && rule.standbyRefused === true);
}

/**
 * The refusal decision for a `standbyRefused` rule, or `null` when this request is not served as
 * standby (or the rule is not flagged). Shape matches `authorize()`'s own decisions.
 */
function refusal(req, rule) {
  if (!isStandbyRefusedRule(rule)) return null;
  const served = standbyServed(req);
  if (!served) return null;
  return { ok: false, status: 409, code: REASON, coordinator: served.coordinator };
}

module.exports = {
  REASON,
  SERVING_STATES,
  requestHost,
  standbyTakeover,
  standbyServed,
  isStandbyRefusedRule,
  refusal,
};
