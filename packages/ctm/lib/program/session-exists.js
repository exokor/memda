'use strict';

// Extracted from program-ops.js
// (module split, tools/file-size-lint.js — that file is at its 1 500-line cap) so the lane-end
// next-step gate fits inside the same budget. The requires that reached it THROUGH program-ops.js
// (`S.sessionExistsIn`, and the two client modules that require it from there) are unchanged: the
// function is re-exported from program-ops.js and behaves byte-for-byte the same.

/**
 * The production `deps.sessionExists` the route layer builds in one line
 * (lib/api/programs.js#programOpsDeps) and the same reader the session-ask routes use.
 *
 * Two halves, and only one of them is durable. The ctm_sessions ROW is the durable half — it is what
 * the program tables name (`program_members.ctm_session_id`), and it needs no server scope. The table
 * carries no "ended" column, so "not ended" can only come from the caller's RUNTIME verdict: an
 * injected `statusFor(id)` answering 'exited' is refused, and a null/absent verdict (a session the
 * runtime never held) falls through to the row. The dep is therefore optional on purpose — a caller
 * with no verdict reader still refuses an id with no row, and never invents liveness.
 *
 * Fail closed on every uncertainty: no handle, no id, or an unreadable table is `false`.
 * @param {object|null} db an already-open core handle (any object with .prepare)
 * @param {string} ctmSessionId
 * @param {((id:string) => string|null)} [statusFor] the runtime status verdict, when there is one
 * @returns {boolean}
 */
function sessionExistsIn(db, ctmSessionId, statusFor) {
  const id = String(ctmSessionId || '').trim();
  if (!id || !db || typeof db.prepare !== 'function') return false;
  try {
    if (!db.prepare('SELECT 1 AS found FROM ctm_sessions WHERE id = ?').get(id)) return false;
  } catch {
    return false; // expected: a database with no ctm_sessions table cannot vouch for a session
  }
  if (typeof statusFor !== 'function') return true;
  const status = statusFor(id);
  if (status === null || status === undefined) return true;
  return String(status) !== 'exited';
}

module.exports = { sessionExistsIn };
