'use strict';

// The PURE readers of a
// `phone_access.pending` answer, shared by the pull (lib/phone-access-peer.js `readPending`) and the
// push (lib/phone-pairing-hub.js). They require nothing: the hub store is reached from the link router
// (lib/remote-machine-link-sinks.js), which most tests load, so taking these from
// lib/phone-access-peer.js would drag its whole peer-bridge closure into every one of those tests
// (tools/test-reach-lint.js hubFilesOver25Pct). lib/phone-access-peer.js re-exports both unchanged.

/**
 * The peer row contract, checked once — `requestId` a non-empty string, `expiresAt` a finite
 * number. A rejected row is COUNTED by reason, never silently dropped. Pure: no warning, no clock, so
 * `stateFromPendingRead` and `mergePendingRows` share it without double-logging.
 *
 * `decided` is deliberately absent from the reason vocabulary: the holder has already filtered
 * its own decisions, so the peer plan row carries no decision field to test (not re-applied here).
 *
 * @returns {{valid:object[], dropped:object, malformedField:(string|null)}}
 */
function validatePendingRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const dropped = {};
  const drop = (reason) => { dropped[reason] = (dropped[reason] || 0) + 1; };
  let malformedField = null;
  const mark = (field) => { if (!malformedField) malformedField = field; };
  const valid = [];
  for (const row of list) {
    if (!row || typeof row !== 'object') { drop('no_request_id'); mark('requestId'); continue; }
    const requestId = typeof row.requestId === 'string' ? row.requestId.trim() : '';
    if (!requestId) { drop('no_request_id'); mark('requestId'); continue; }
    if (!Number.isFinite(Number(row.expiresAt))) { drop('malformed_expiry'); mark('expiresAt'); continue; }
    valid.push(row);
  }
  return { valid, dropped, malformedField };
}

/**
 * The ONE reader of a
 * `phone_access.pending` ANSWER, whichever carrier delivered it — a peer reply's flat `result` (the
 * PULL) or a `phone-pairing` frame's `{facts, pending}` body (the PUSH). It normalizes the facts
 * EXACTLY as `readPending` always did (so `lib/phone-access.js` `_peerRead` and the hub store cannot
 * diverge), hands the rows back UNFILTERED (the merge/state step owns filtering for the pull), and
 * reports the first malformed row field through the SAME `validatePendingRows` the pull path uses —
 * a push that would classify `malformed` on the pull reports the same field here and is refused.
 *
 * Pure: no warning, no clock, no I/O, so both callers share it without a second projection.
 *
 * @param {object} result a flat op body (`{instanceId, name, publicUrls, pairable, pending}`) or a
 *        frame's `{facts, pending}` de-nested by the caller
 * @param {{instanceId?:string, name?:string}} [fallback] the machine row the read named (the pull
 *        path's `target`), used when the answer omits the field
 * @returns {{facts:object, pending:object[], malformedField:(string|null)}}
 */
function parsePendingAnswer(result, fallback = {}) {
  const body = result && typeof result === 'object' ? result : {};
  const pending = Array.isArray(body.pending) ? body.pending : [];
  return {
    facts: {
      instanceId: String(body.instanceId || fallback.instanceId || ''),
      name: String(body.name || fallback.name || ''),
      publicUrls: Array.isArray(body.publicUrls)
        ? body.publicUrls.filter((url) => typeof url === 'string' && url)
        : [],
      pairable: body.pairable === true,
    },
    pending,
    // The SAME validator the merge/state step runs, so a push and a pull classify a bad row alike.
    malformedField: validatePendingRows(pending).malformedField,
  };
}

module.exports = { parsePendingAnswer, validatePendingRows };
