'use strict';

// one program's ledger tick writes a `program.ledger` row every 15 min,
// and a QUIET row is a RIDE that renders on the target's next delivery — so the identical
// "- program ledger: no lane needs you (N open lane(s) checked, none waiting on you) (sent …)" line was
// re-sent again and again (the same line repeated in a compacted history). The producer labels a
// quiet row that repeats its own previous tick `changed:false` (quietRepeat below), and
// lib/program/events-render.js#renderableRows drops such a row from the prompt. PURE — no clock, no I/O,
// no store: the caller reads the previous row and hands both payloads in.

const { usageLimitLedgerPart } = require('./events-render');

/** The open-lane set of a ledger payload as one comparable string: the ticket ids, sorted — a SET
 *  comparison (the ledger's own row order is presentation, not fact). '' when there is no usable id. */
function laneKeySet(lanes) {
  return (Array.isArray(lanes) ? lanes : [])
    .map((lane) => (lane && lane.ticket_id !== undefined && lane.ticket_id !== null ? String(lane.ticket_id) : ''))
    .filter((id) => id !== '')
    .sort()
    .join('\n');
}

/**
 * ctx-after-compact: does `nextPayload` — a row about to be written, `reason:'quiet'` —
 * simply repeat `prevRow`, the program's PREVIOUS `program.ledger` payload? TRUE only when the previous
 * row was also `quiet` with the SAME open-lane set (ticket ids) AND the same usage-limit part
 * (lib/program/events-render.js#usageLimitLedgerPart — the one text a limit-parked lane renders). Every
 * other previous row (none at all, a `needs_em`/`needs_em_known` row, an unparsable payload) is NOT a
 * repeat, so the caller writes `changed:true` and the line is rendered. PURE.
 * @param {object|null} prevRow the program's previous `program.ledger` payload, or null
 * @param {object} nextPayload the payload about to be written
 * @returns {boolean} true when this tick repeats the previous one
 */
function quietRepeat(prevRow, nextPayload) {
  if (!prevRow || typeof prevRow !== 'object') return false;
  if (String(prevRow.reason || '') !== 'quiet') return false;
  const next = nextPayload && typeof nextPayload === 'object' ? nextPayload : {};
  if (laneKeySet(prevRow.lanes) !== laneKeySet(next.lanes)) return false;
  return usageLimitLedgerPart(prevRow.lanes) === usageLimitLedgerPart(next.lanes);
}

module.exports = { quietRepeat, laneKeySet };
