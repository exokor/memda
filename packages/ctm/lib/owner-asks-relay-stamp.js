'use strict';
// Relay stamping for the decide route.
//
// A forwarded decide must name WHOSE answer it is. The coordinator relays the owning machine's status
// + body, so a member's credential refusal (its 401, or a 403 whose `error` is a credential code)
// reached the phone as the PHONE's own 401/403 and tore its page down.
// `_stampForwarded` turns exactly that pair into a GATEWAY refusal (RFC 9110 section 15.6.3): 502
// `owner_refused_relay`, naming the member with the member's ORIGINAL status/code kept in `upstream`.
// Every other forwarded status stays verbatim and only gains `answeredBy`/`relayedBy`.
// `_stampLocalAnswer` is the local counterpart: an answer this hub gave itself names this hub
// (`answeredBy: <self>`), status unchanged.
//
// Extracted from lib/owner-asks-decide.js so that file stays under the 1500-line cap
// (../../tools/file-size-lint.js); the logic is unchanged, only its home moved.

// The 403 `error` codes that are a MEMBER's CREDENTIAL refusal — the owning machine refused the
// coordinator's own forwarded credential (its peer assertion / uplink decide token), NOT the owner's
// answer. A forwarded 401, or a forwarded 403 whose `error` is one of these, is a gateway failure
// (RFC 9110 section 15.6.3); a refusal will refuse again, so it is NEVER queued (queueing is transport-only).
const RELAY_REFUSAL_CODES = new Set(['owner_required', 'unauthorized', 'insufficient_scope', 'auth_rule_missing', 'reach_not_allowed', 'reach_scope']);

function _obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * Stamp the result of the coordinator's forward (`_forwardToMachine()`) before it is audited and
 * returned. A forwarded 401, or a forwarded 403 whose `error` is a credential
 * refusal (`RELAY_REFUSAL_CODES`), becomes a 502 `owner_refused_relay` naming the member and carrying
 * the member's original status/code in `upstream`. A 503 whose code says "the link is down" has
 * ALREADY been queued by the caller before this runs, so it is never seen here as a queue
 * candidate; a non-transport 503 (e.g. `store_busy`) is the owner's own answer and is relayed
 * verbatim like any other status.
 *
 * @param {string} machine the member the decide was forwarded to (the field the body named)
 * @param {{status: number, payload: object}} forwarded the peer's own answer
 * @param {string} self this hub's instance id (the relayer)
 * @returns {{status: number, payload: object}}
 */
function _stampForwarded(machine, forwarded, self) {
  const payload = _obj(forwarded && forwarded.payload) || {};
  const status = Number(forwarded && forwarded.status) || 502;
  const error = String(payload.error || '');
  if (status === 401 || (status === 403 && RELAY_REFUSAL_CODES.has(error))) {
    return {
      status: 502,
      payload: {
        ok: false,
        error: 'owner_refused_relay',
        machine,
        answeredBy: machine,
        relayedBy: self,
        upstream: { status, error, auth_error: String(payload.auth_error || '') },
      },
    };
  }
  return { status, payload: { ...payload, answeredBy: machine, relayedBy: self } };
}

/**
 * The local half: an answer this hub gave WITHOUT forwarding names this hub as the answering
 * machine (`answeredBy: <self>`). Status is unchanged — this only labels whose answer it is, which is
 * what lets the phone tell a LOCAL 401/403 (run its own verify) from a relayed refusal (never).
 *
 * @param {{status: number, payload: object}} answer
 * @param {string} self
 * @returns {{status: number, payload: object}}
 */
function _stampLocalAnswer(answer, self) {
  const payload = _obj(answer && answer.payload) || {};
  return { status: Math.max(0, Number(answer && answer.status) || 0), payload: { ...payload, answeredBy: self } };
}

module.exports = { RELAY_REFUSAL_CODES, _stampForwarded, _stampLocalAnswer };
