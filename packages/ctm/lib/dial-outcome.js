'use strict';

// The ONE
// dial-outcome table. Three dialers used to keep three errno lists (lib/hub-bridge-peer.js,
// lib/remote-machine-proxy.js, and — by omission — lib/peer-path.js), and none of them treated the
// connect(2) errnos `EHOSTDOWN`/`ENETDOWN`/`EADDRNOTAVAIL` as "never sent". A stale LAN address
// (an EHOSTDOWN/ENETDOWN connect failure) therefore ended the signed peer lane's walk as
// `outcome_unknown` ("the command may have run") instead of trying the next address and the relay.
//
// The distinction this module names is the ONLY one that matters for a retry: did a request byte ever
// reach the peer?
//   * `pre_wire`  — the dial never reached the peer's handler: the next candidate (and then the relay)
//                   may be tried without any risk of running an op twice.
//   * `post_wire` — a byte was written; "the command may have run", so the outcome is final.
//
// This module is a leaf (no requires, no I/O, no clock) so every dialer can consult it without adding
// a dependency edge, and it NEVER throws — a dialer's error path must not itself raise.

/** connect(2)-phase errnos and this repo's own pre-wire codes: a request byte was never written. */
const PRE_WIRE_CODES = Object.freeze(new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  // Returned by connect(2), so no byte reached the peer. `EHOSTDOWN` is the observed LAN symptom.
  'EHOSTDOWN',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  // lib/peer-transport.js's own typed refusals: raised before one HTTP byte is written.
  'machine_tls_handshake_timeout',
  'machine_tls_pin_missing',
  'machine_tls_pin_mismatch',
  'machine_plaintext_refused',
  // The pinned connect phase expired at the dial's budget, before the request was written.
  'machine_connect_deadline',
  // `_pinnedFetch` refuses a LAN origin inside its demotion backoff BEFORE a socket is opened
  // (lib/peer-request-status.js), so no request byte was written either. It is a dial-layer refusal
  // exactly like `machine_connect_deadline` above, and it lives in THIS table — not in one dialer's
  // local copy — so every walk that retries on a pre-wire failure (lib/hub-bridge-peer.js,
  // lib/remote-machine-proxy.js) falls through to its next candidate.
  'machine_origin_demoted',
  // packages/shared/network/external-network-guard.js refuses a dial by POLICY before any socket opens, so the
  // walk must try the next candidate instead of reporting "the command may have run".
  'CTM_EXTERNAL_NETWORK_DISABLED',
  'CTM_PRIMARY_PORT_FROM_TEST',
]));

/** Route-level refusals that prove the op never ran (moved from hub-bridge-peer.js PRE_WIRE_HTTP_STATUS). */
const PRE_WIRE_HTTP_STATUS = Object.freeze(new Set([401, 403, 404, 409, 413]));

/**
 * The error code a dial failure carries, wherever the transport put it: `error.code`, else the
 * undici-style `error.cause.code`, else ''. Never throws.
 *
 * @param {unknown} error
 * @returns {string}
 */
function dialErrorCode(error) {
  if (!error || typeof error !== 'object') return '';
  const direct = typeof error.code === 'string' ? error.code : '';
  if (direct) return direct;
  const cause = error.cause;
  return cause && typeof cause === 'object' && typeof cause.code === 'string' ? cause.code : '';
}

/**
 * 'pre_wire' when `dialErrorCode(error)` names a code in {@link PRE_WIRE_CODES}; otherwise 'post_wire'.
 * A connect(2) refusal means no byte was written; an errno that can also arise after a write
 * (`ECONNRESET`, `EPIPE`, `ETIMEDOUT`) is deliberately absent, so it stays post-wire. Never throws.
 *
 * @param {unknown} error
 * @returns {'pre_wire'|'post_wire'}
 */
function classifyDialError(error) {
  try {
    return PRE_WIRE_CODES.has(dialErrorCode(error)) ? 'pre_wire' : 'post_wire';
  } catch {
    return 'post_wire'; // expected: a hostile getter must not break a dialer's error path
  }
}

/**
 * 'pre_wire' when `status` is one of the route's own pre-dispatch refusals ({@link PRE_WIRE_HTTP_STATUS},
 * i.e. the route answered before dispatching anything), otherwise 'answered'. Never throws.
 *
 * @param {unknown} status
 * @returns {'pre_wire'|'answered'}
 */
function classifyDialStatus(status) {
  try {
    return PRE_WIRE_HTTP_STATUS.has(Number(status)) ? 'pre_wire' : 'answered';
  } catch {
    return 'answered'; // expected: an unparsable status is never treated as a refusal
  }
}

module.exports = {
  PRE_WIRE_CODES,
  PRE_WIRE_HTTP_STATUS,
  dialErrorCode,
  classifyDialError,
  classifyDialStatus,
};
