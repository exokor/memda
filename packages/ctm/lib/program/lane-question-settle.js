'use strict';

// An ENDED lane's questions never
// escalate. Two callers share this module so "a lane that has ended settles its questions withdrawn"
// has ONE spelling:
//
//   * the STORE's lane-end writes — lib/storage/program-store.js#programLaneUpdate (the lane end) and
//     lib/storage/program-peer-store.js#programAdoptCompensate (the adopt failure that ends a lane) —
//     settle every open/escalated row of the lane in the SAME write that records `ended_json` — the
//     main clause, so a lane can never end with a question left behind for the watchdog to escalate;
//   * the watchdog's question-deadline step (lib/program/watchdog.js#questionStepOnce) is the BACKSTOP
//     for a row that was already due when the lane ended (or was filed after the end): it settles
//     `withdrawn` instead of defaulting/escalating and sends NOTHING — no lane.message, no attention
//     row — the backstop clause.
//
// A CTM withdrawal carries `decided_by = NULL` (no person decided it) and `settled_at` = the end/tick
// instant; the v68 CHECK already allows NULL. Both callers are idempotent: only `open`/`escalated` rows
// move, so a second call is a no-op and the store's own settle guard
// (lib/storage/program-store.js#settleQuestionRow) is untouched by the main clause.

/**
 * Settle every still-open question of one lane `withdrawn` inside the caller's own write.
 * `decided_by` stays NULL — nobody decided these, CTM closed the door when the lane ended — which the
 * v68 CHECK already allows (`decided_by IS NULL OR decided_by IN ('em','owner','default')`). Module
 * scope, so lib/storage/program-store.js#programLaneUpdate stays inside its own-line budget; it is
 * called ONLY from that store op and from programAdoptCompensate (never a second writer from a caller).
 * @param {object} db an already-ensured core handle
 * @param {string} ticketId the lane ticket whose questions are withdrawn
 * @param {string} settledAt the end instant (ISO)
 * @returns {number} the rows withdrawn
 */
function withdrawLaneQuestions(db, ticketId, settledAt) {
  if (!db || typeof db.prepare !== 'function' || !ticketId) return 0;
  try {
    const result = db.prepare(`UPDATE program_questions
        SET state = 'withdrawn', decided_by = NULL, settled_at = @settledAt
      WHERE ticket_id = @ticketId AND state IN ('open', 'escalated')`).run({
      ticketId: String(ticketId),
      settledAt: String(settledAt),
    });
    return result.changes || 0;
  } catch (error) {
    // expected: no program_questions table (a database that never ran a program) — there is nothing to
    // withdraw. Every OTHER failure (a locked/unwritable handle) is a real write fault and must NOT be
    // swallowed: the lane end would then look recorded while its questions stayed open for the watchdog
    // to escalate, which is the very failure this module fixes.
    if (/no such table/i.test(String((error && error.message) || ''))) return 0;
    throw error;
  }
}

/** Backstop: has this lane ended? `getLane` puts the parsed `ended_json` on `lane.ended` (null when
 * open), the same field lib/program/payload-program.js#laneEndedFields reads. PURE. */
function laneEnded(lane) {
  return !!lane && lane.ended !== undefined && lane.ended !== null;
}

/**
 * Backstop: settle ONE due question of an ENDED lane `withdrawn` — never defaulted, never escalated
 * — through the caller's own store door, and send nothing. `decided_by` is passed NULL: the store's
 * `decided_by = COALESCE(@decidedBy, decided_by)` then leaves an OPEN row's NULL in place (the ledger
 * only ever sweeps open rows), so a CTM withdrawal reads `withdrawn`/`decided_by IS NULL`/`settled_at`.
 * Returns null when the lane has NOT ended, so the caller keeps its default/escalate path unchanged.
 * @param {Function} store the caller's mutate door
 * @param {object} lane the lane row `getLane` returned
 * @param {object} question the open ledger row
 * @param {string} settledAt the tick instant (ISO)
 * @returns {Promise<{changed:0|1}|null>}
 */
async function withdrawEndedLaneQuestion(store, lane, question, settledAt) {
  if (!laneEnded(lane)) return null;
  return store('programQuestionSettle', {
    id: question.id, state: 'withdrawn', decidedBy: null, settledAt,
  });
}

module.exports = { withdrawLaneQuestions, laneEnded, withdrawEndedLaneQuestion };
