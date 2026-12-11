'use strict';

// WHY THIS MODULE EXISTS. An EM can read the sidebar, see its lanes rendered inside the EM's own
// PINNED section, and tell the owner every lane is "protected because it's pinned" — when no lane
// row is pinned at all; a lifecycle pin belongs to the EM. This module removes the ambiguity: a program
// LANE is not pinnable, because the owner pins the PROGRAM (the EM row), not the row the program
// owns. The
// refusals below say exactly that, in the one place both doors can read them.
//
// ONE QUESTION, TWO DOORS. `POST /api/sessions:id/pin` (server/parts/48-api-instance.js) and the ws
// `pin` handler (lib/ws/lifecycle.js) both ask it, so the HTTP answer and the socket answer can never
// drift. UNPIN is deliberately never refused: a pin left over from before this rule has to be
// clearable.
//
// The check is the SAME `program_members` read lib/program/payload-program.js's map is built from (the
// two tables program-store.js's migrations own), one row per call, and it is PURE over the handle the
// caller holds. `isProgramLaneSessionFor` is the one place a caller WITHOUT a handle of its own
// resolves one (lib/ws/lifecycle.js's configure() seam): an injected `{db}`/`{dbModule}` wins, the
// production db module is the lazy fallback — the lib/api/reach.js / lib/program/payload-program.js
// precedent, never a `server/` import from `lib/`.
//
// Every read degrades to `false`: a CTM whose program tables were never created, a closed handle or a
// corrupt row must never turn a pin into a 500 — the pin then behaves exactly as it did before.

const { resolveProgramDb } = require('./membership');

// as amended by a session is a LANE when a program_members row names it with role 'tl' for
// a program that is still ACTIVE. A paused or ended program's lanes are ordinary sessions again (its
// rows are history), and the EM's own row is never a lane — the EM is who the owner pins.
//
// ONE statement, one row: `LIMIT 1` keeps it a point read whatever the store holds, and the JOIN is the
// same `programs` join the payload's own LOCAL branch uses (lib/migrations/v64-program-store.js owns
// both CREATE TABLEs, so one core handle serves them).
const LANE_MEMBER_SQL = "SELECT 1 AS lane FROM program_members m JOIN programs p ON p.id = m.program_id"
  + " WHERE m.ctm_session_id = ? AND m.role = 'tl' AND p.state = 'active' LIMIT 1";

/** The production db module, resolved lazily so requiring this file never boots the database. */
let _defaultDbModule = null;
function defaultDeps() {
  if (!_defaultDbModule) _defaultDbModule = require('../../db');
  return { dbModule: _defaultDbModule };
}

/** deps with a usable db module: the caller's when it named one, the production module otherwise. */
function effectiveDeps(deps) {
  // A caller that NAMED a handle owns it -- including an explicit `{db: null}`, which must mean
  // "no handle here" and never fall through to the production module.
  if (deps && typeof deps === 'object' && ('db' in deps || 'dbModule' in deps)) return deps;
  return defaultDeps();
}

/**
 * is this session a TL LANE of an ACTIVE program — i.e. a row the program owns, not the owner?
 * PURE over `db`. Never throws: an unreadable handle, a store with no program tables, an empty id or
 * a non-lane row all answer `false`, so the caller keeps its ordinary behaviour.
 *
 * @param {object|null} db an already-open core handle (any object with .prepare)
 * @param {string} sessionId
 * @returns {boolean}
 */
function isProgramLaneSession(db, sessionId) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id || !db || typeof db.prepare !== 'function') return false;
  let row = null;
  try {
    row = db.prepare(LANE_MEMBER_SQL).get(id);
  } catch (error) {
    // REPORT: a handle without the program tables (or an unreadable one) cannot vouch for the lane, so
    // the pin is NOT refused — an unanswerable question must never invent a refusal.
    console.warn('[program/lane-pin] isProgramLaneSession read failed:', (error && error.message) || error);
    return false;
  }
  return Boolean(row);
}

/**
 * The same answer for a caller that holds no handle: `deps.db` / `deps.dbModule` when the caller named
 * one, the production module otherwise. Never throws — a resolution failure is `false`.
 *
 * @param {string} sessionId
 * @param {{db?:object, dbModule?:object}} [deps]
 * @returns {boolean}
 */
function isProgramLaneSessionFor(sessionId, deps = {}) {
  try {
    return isProgramLaneSession(resolveProgramDb(effectiveDeps(deps)), sessionId);
  } catch {
    // expected: an unanswerable db module (or a locked/closed handle) is not a lane; the pin proceeds
    return false;
  }
}

module.exports = { isProgramLaneSession, isProgramLaneSessionFor, LANE_MEMBER_SQL };
