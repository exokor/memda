'use strict';

/*
 * The
 * PURE delivery-carrier vocabulary — WHERE a hand-off stopped.
 *
 * Why a pure module: a carrier stage is EVIDENCE about a transport, and it becomes a row in a
 * database ledger. If it were free-form text, a caller-supplied string, a provider error message or a
 * status number could mint a new key in that ledger — and a numeric status could leak a private
 * downstream detail into an aggregate. Both closed lists below are therefore fixed literal sets, and a
 * value outside its own set is DROPPED (null), never truncated, pattern-matched or coerced.
 *
 * TWO lists, deliberately DISJOINT ("do not mix local hook stages into server receipt
 * acknowledgements"):
 *   * DELIVERY_CARRIER_STAGES — the SERVER receipt's own acknowledgement stages. One receipt settles
 *     exactly once, and its stage says which lifecycle event settled it. `selected` is the broker's own
 *     selection observation (nothing has been handed over yet); everything else is terminal.
 *   * LOCAL_CARRIER_STAGES — the NATIVE HOOK CLIENT's local transport stages
 *     (packages/ctm/lib/agent-memory-hook-client.js). These are NOT receipt verdicts: a local
 *     transport failure is not evidence about a server-side hand-off, and a collected HTTP body is not
 *     evidence that the provider consumed (or even rendered) a notice.
 *
 * This module requires NOTHING, holds no state and performs no I/O.
 */

// The SERVER receipt's acknowledgement stages, fixed literals. Exactly one per receipt:
//   selected                the broker selected context and minted the receipt (nothing handed over yet)
//   http_finish             the response's own `finish` — the bytes were flushed to the channel
//   http_closed             the response closed before finishing
//   http_error              the response errored before finishing
//   pre_handoff_teardown    the response was already ended/destroyed BEFORE a listener could be attached
//   unobservable_handoff    no response object, or one with no observable lifecycle at all
const DELIVERY_CARRIER_STAGES = Object.freeze([
  'selected', 'http_finish', 'http_closed', 'http_error', 'pre_handoff_teardown', 'unobservable_handoff',
]);

// The HOOK CLIENT's local transport stages, fixed literals. Nothing here claims anything about the
// server receipt: `response_complete` means only "the HTTP body was collected", and the two tail
// stages (`response_parse`, `notice_render`) are the CLIENT's own local failure points.
const LOCAL_CARRIER_STAGES = Object.freeze([
  'request_unavailable', 'request_error', 'request_timeout', 'deadline', 'response_status',
  'response_oversize', 'response_encoding', 'response_aborted', 'response_error', 'response_closed',
  'response_complete', 'response_parse', 'notice_render',
]);

// The two outcomes a carrier event may carry. Kept to exactly two so a caller cannot invent a state
// between "the carrier reported the hand-off" and "the carrier reported a failure".
const CARRIER_OUTCOMES = Object.freeze(['delivered', 'failed']);

const DELIVERY_CARRIER_STAGE_SET = new Set(DELIVERY_CARRIER_STAGES);
const LOCAL_CARRIER_STAGE_SET = new Set(LOCAL_CARRIER_STAGES);

/** The server receipt stage, or null. An unknown/absent/non-string value is UNKNOWN, never carried. */
function sanitizeDeliveryCarrierStage(value) {
  return typeof value === 'string' && DELIVERY_CARRIER_STAGE_SET.has(value) ? value : null;
}

/** The hook client's local stage, or null. Deliberately NOT the same set as the receipt's. */
function sanitizeLocalCarrierStage(value) {
  return typeof value === 'string' && LOCAL_CARRIER_STAGE_SET.has(value) ? value : null;
}

/** `delivered` or `failed`, or null. */
function sanitizeCarrierOutcome(value) {
  return typeof value === 'string' && CARRIER_OUTCOMES.includes(value) ? value : null;
}

module.exports = {
  DELIVERY_CARRIER_STAGES,
  LOCAL_CARRIER_STAGES,
  CARRIER_OUTCOMES,
  sanitizeDeliveryCarrierStage,
  sanitizeLocalCarrierStage,
  sanitizeCarrierOutcome,
};
