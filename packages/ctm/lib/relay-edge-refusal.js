'use strict';

// The relay EDGE's own refusal, read off the pool uplink's per-origin proof verdicts.
//
// WHY THIS EXISTS. An outbound-only pool member reaches its coordinator over relay origins. When the
// relay account is over its data quota the edge RESETS every new TLS connection, so every relay-class
// proof (kind `relay` or `alias`) fails with a reset-class cause — `ECONNRESET`, `EPIPE`, a TLS
// handshake reset — and the box logs the same failure every cycle while the Machines page can only say
// "this computer can't reach <coordinator>". This module names that state: the relay is refusing NEW
// connections, which is NOT the coordinator being down.
//
// PURE LEAF: no I/O, no clock READ (the caller passes `now`), no requires. Facts in, verdict out.

// The dial kinds that ride a relay ingress (lib/member-dial-candidates.js). `lan`/`row`/`loopback`
// are direct paths and say nothing about the edge.
const RELAY_EDGE_KINDS = ['relay', 'alias'];

// The exact cause names that mean "the peer reset the connection".
const RESET_CAUSES = [
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'SSL_ERROR_SYSCALL',
  // a relay edge that accepts the TCP connection and then never completes the TLS handshake is the same
  // refusal seen one layer up (lib/machine-registry code names it exactly this).
  'machine_tls_handshake_timeout',
];

// Substrings that name a reset inside a longer cause or message: a TLS handshake reset (`ERR_SSL_*`), a
// Node `socket hang up`, or an errno embedded in a message (`read ECONNRESET`).
const RESET_CAUSE_SUBSTRINGS = ['ECONNRESET', 'ERR_SSL_', 'SSL_ERROR_SYSCALL', 'socket hang up'];

/**
 * Is `cause` a connection-RESET class failure? True for the bare errno names, a TLS handshake reset
 * anywhere in a message, and the machine TLS handshake timeout. A `''`/absent cause is NOT reset-class
 * (an unknown reason must never be reported as the edge refusing).
 *
 * Only a STRING is read: any other type is not a cause we understand. `String(['ECONNRESET'])` would
 * stringify an array into a reset name, and a false "the relay is refusing" tells the owner to stop
 * looking for a fault on the coordinator — so a shape we did not expect reads as "no evidence", never
 * as this state.
 * @param {string} cause
 * @returns {boolean}
 */
function isResetClassCause(cause) {
  if (typeof cause !== 'string') return false;
  const text = cause.trim();
  if (!text) return false;
  if (RESET_CAUSES.includes(text)) return true;
  return RESET_CAUSE_SUBSTRINGS.some((needle) => text.includes(needle));
}

/** One verdict per kind is the normal shape, but a caller may hold several (one per origin url);
 * accept either a single verdict object or an array of them, and ignore anything malformed. */
function _verdictsOf(value) {
  if (Array.isArray(value)) return value.filter((entry) => entry && typeof entry === 'object');
  return value && typeof value === 'object' ? [value] : [];
}

/**
 * The relay-edge verdict: `{state:'refusing_new_connections', since, kinds}` when EVERY relay-class
 * (`relay`/`alias`) verdict is a FAILURE with a reset-class cause and at least one such verdict exists;
 * `null` otherwise. It is `null` when a relay-class proof PASSED (the edge answered someone), when a
 * relay-class failure was NOT reset-class (a timeout, DNS error or HTTP status is a different fault), or
 * when no relay-class kind has a verdict at all — only `lan`/`row`/`loopback` failing says nothing about
 * the edge.
 *
 * `since` is the EARLIEST failing relay-class verdict's start, falling back to `now` when none carries a
 * usable stamp. `kinds` is the relay-class kinds that were failing, in the canonical `relay`,`alias`
 * order, so the value is stable across reads.
 *
 * @param {Record<string, {ok?:boolean, cause?:string, since?:number}|Array<{ok?:boolean, cause?:string, since?:number}>>} verdictsByKind
 * @param {number} [now] the caller's clock, used only when no failing verdict carries a `since`
 * @returns {{state:'refusing_new_connections', since:number, kinds:string[]}|null}
 */
function relayEdgeState(verdictsByKind, now) {
  const byKind = verdictsByKind && typeof verdictsByKind === 'object' ? verdictsByKind : null;
  if (!byKind) return null;
  const kinds = [];
  let since = 0;
  for (const kind of RELAY_EDGE_KINDS) {
    const verdicts = _verdictsOf(byKind[kind]);
    if (!verdicts.length) continue; // no verdict for this relay-class kind: it does not speak for the edge
    for (const verdict of verdicts) {
      if (verdict.ok === true) return null; // one relay-class proof passed ⇒ the edge is not refusing everything
      if (!isResetClassCause(verdict.cause)) return null; // a non-reset failure is a different fault, not this state
      const at = Number(verdict.since);
      if (Number.isFinite(at) && at > 0 && (since === 0 || at < since)) since = at;
    }
    kinds.push(kind);
  }
  if (kinds.length === 0) return null;
  return { state: 'refusing_new_connections', since: since || (Number(now) || 0), kinds };
}

/**
 * Read a relay-edge verdict through a caller-supplied reader, never throwing. The reader is the seam the
 * uplink gets injected (the boot wiring is the ONE place that holds the per-origin proof verdicts, so this
 * module must not reach for them). A reader FAULT — or anything that is not the refusal state — is "no
 * refusal known": a status read must not fail, and must never invent the relay refusing new connections.
 * @param {() => any} reader
 * @returns {{state:'refusing_new_connections', since:number, kinds:string[]}|null}
 */
function safeRelayEdge(reader) {
  try {
    const verdict = typeof reader === 'function' ? reader() : null;
    return verdict && verdict.state === 'refusing_new_connections' ? verdict : null;
  } catch {
    return null; // expected: an unreadable edge verdict is "no refusal", never a failed status read
  }
}

// The ONE warning a PLANNED restart shows when this box would lose its last live link to the
// coordinator. Synthetic text — never a host name, address or credential.
const RELAY_LAST_LINK_WARNING = Object.freeze({
  code: 'relay_last_link',
  title: 'Restarting may leave this computer offline',
  detail: 'The relay is refusing new connections and this computer reaches the coordinator only through the relay. After a restart it may not reconnect until the relay accepts connections again.',
});

/**
 * The NON-BLOCKING warning a planned restart shows, or `null`. True only when ALL THREE hold:
 *   * this box is a pool MEMBER — `member === true` (the uplink's own `hasCoordinator`, i.e. it is not
 *     itself the coordinator);
 *   * the relay edge is refusing new connections — `relayEdge.state === 'refusing_new_connections'`; AND
 *   * the ONLY live link it holds to the coordinator is a relay/alias socket — `liveKind` is one of
 *     `RELAY_EDGE_KINDS`, so there is no live LAN/direct link to fall back on.
 * The owner's own ruling is that a warning is never a block: the caller shows this and lets the owner
 * continue.
 *
 * PURE and TOTAL: primitives in, a fresh object or `null` out. A `liveKind` of `''` (not linked, or a kind
 * the caller could not name) is NOT a relay-only link — a link we cannot read never warns.
 * @param {{ member?: boolean, relayEdge?: object|null, liveKind?: string }} [facts]
 * @returns {{ code: string, title: string, detail: string }|null}
 */
function relayLastLinkWarning(facts) {
  const f = facts && typeof facts === 'object' ? facts : {};
  if (f.member !== true) return null;
  const edge = f.relayEdge;
  if (!edge || edge.state !== 'refusing_new_connections') return null;
  const kind = typeof f.liveKind === 'string' ? f.liveKind.trim() : '';
  if (!RELAY_EDGE_KINDS.includes(kind)) return null;
  return { ...RELAY_LAST_LINK_WARNING };
}

module.exports = {
  isResetClassCause, relayEdgeState, safeRelayEdge, RELAY_EDGE_KINDS,
  relayLastLinkWarning, RELAY_LAST_LINK_WARNING,
};
