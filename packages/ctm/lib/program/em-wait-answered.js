'use strict';

// The progress ledger's `em_wait_answered` fact — "the question behind this lane's EM wait was already
// settled, so the clock must stop".
//
// WHY THIS EXISTS. The rule makes a lane whose NEWEST report is a `waiting` on its EM (`waiting_on.kind ===
// 'em'`) a `needs_em` fact (`em_wait`, lib/program/progress-ledger.js#emWaitSince) once the wait is
// older than EM_WAIT_DUE_MS. That rule reads ONE row — the report — and nothing told it the question
// had been answered, so a lane whose EM already answered kept aging until the lane happened to report
// again: the EM was paged for a wait it had satisfied. The fix is a fact computed from rows CTM already
// has (`program_questions`), so `ledgerRowFor` can suppress `em_wait` the moment the question settles.
//
// THE RULE. Only a newest report that is a `waiting` on `{kind:'em'}` can be answered at all; anything
// else yields null (the fact is about THIS wait). For that report:
//
//   · it NAMES a `question_id` — the wait is answered when a row with that id belongs to this lane and
//     its `state` is no longer `open`. The question states are
//     lib/storage/program-store.js#QUESTION_STATES (`open | answered | defaulted | escalated |
//     withdrawn`); every state but `open` counts as "the EM acted": `answered`/`defaulted`/`escalated`
//     are the three settle states the EM/owner/default doors write, and `withdrawn` — the lane
//     withdrawing its own question — ends the wait just the same (the lane is no longer waiting on an
//     answer nobody owes). A row that is not this lane's, or is still `open`, is null.
//   · it names NO `question_id` — the wait is answered when this lane filed at least ONE question at or
//     before the report's own `at` and none of those filed questions is still `open`. A lane that never
//     filed a question keeps today's `em_wait` behaviour: it named no question anywhere, so the EM
//     still owes it something and the clock must keep running.
//
// The fact is `{answered: true, at: <settled ISO>}` or null; `at` is the settling row's own
// `settled_at` (the newest such stamp when the report names no id and several were filed), which is the
// moment the wait stopped being the EM's. NEVER THROWS — an unreadable ledger is "no such question",
// exactly as lib/storage/program-store.js#listOpenQuestions decides.
//
// STORAGE OWNS THE SQL. This module requires only the store's own reader
// (lib/storage/program-store.js#listLaneQuestions, next to `listOpenQuestions`) — it holds no SQL and no
// catch of its own; the caller (lib/program/watchdog-wiring.js#laneFactsFor, at its file-size ceiling)
// adds exactly one fact line.

const { listLaneQuestions, QUESTION_SETTLE_STATES } = require('../storage/program-store');

// A row the EM (or the default, the owner, or the lane's own withdraw) has settled: any of the store's
// settle states. Only a settled row ends the wait; the store owns the state vocabulary.
function isSettled(row) {
  return Boolean(row) && QUESTION_SETTLE_STATES.includes(row.state);
}

/**
 * An ISO/stamp value as epoch ms, or null. Same tolerance as the rest of the program readers.
 * @param {unknown} value
 * @returns {number|null}
 */
function msOf(value) {
  if (value === undefined || value === null || value === '') return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Every question row this lane ever filed, oldest first — the full state history, not just the open
 * rows (the fact needs to see a row that has already settled). The SQL is the STORE's
 * (lib/storage/program-store.js#listLaneQuestions, beside `listOpenQuestions`), so "how a question row
 * is read" stays in one module; this is only the leaf's call site.
 * @param {object} db an already-ensured core handle
 * @param {string} ticketId
 * @returns {Array<object>}
 */
function laneQuestionRows(db, ticketId) {
  return listLaneQuestions(db, { ticketId });
}

/**
 * The ledger's `em_wait_answered` fact (see the header for the rule). PURE.
 * @param {{db?:object, lane?:object, reports?:Array<object>}} args `reports` is newest-first
 * @returns {{answered:true, at:string|null}|null}
 */
function emWaitAnsweredFact({ db, lane, reports } = {}) {
  const newest = Array.isArray(reports) && reports.length ? reports[0] : null;
  if (!newest || String(newest.state || '') !== 'waiting') return null;
  const wait = newest.waitingOn && typeof newest.waitingOn === 'object' ? newest.waitingOn : null;
  if (!wait || String(wait.kind || '') !== 'em') return null;
  const ticketId = String((lane && lane.ticketId) || newest.ticketId || '');
  if (!ticketId) return null;
  const rows = laneQuestionRows(db, ticketId);
  if (!rows.length) return null;

  const named = wait.question_id === undefined || wait.question_id === null ? '' : String(wait.question_id).trim();
  if (named) {
    const row = rows.find((candidate) => candidate.id === named);
    if (!isSettled(row)) return null;
    return { answered: true, at: row.settledAt || newest.at || null };
  }

  // No id: the wait is answered when this lane filed ≥ 1 question at or before the report and every one
  // of those is settled. A lane that filed nothing at all never reaches a fact (see the header).
  const reportAt = msOf(newest.at);
  const filed = rows.filter((row) => {
    const askedAt = msOf(row.askedAt);
    return reportAt !== null && askedAt !== null && askedAt <= reportAt;
  });
  if (!filed.length) return null;
  if (!filed.every(isSettled)) return null;
  const settled = filed.map((row) => msOf(row.settledAt)).filter((ms) => ms !== null);
  const at = settled.length ? new Date(Math.max(...settled)).toISOString() : (newest.at || null);
  return { answered: true, at };
}

module.exports = { emWaitAnsweredFact };
