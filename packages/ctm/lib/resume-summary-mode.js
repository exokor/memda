'use strict';

// The effective answer for Claude Code's "Resume this session" menu for THIS
// session.
//
// Claude Code shows that menu ("Resume from summary (instant, recommended)" / "Resume full session
// as-is") when `claude --resume <id>` reopens an old, large conversation. CTM already recognises and
// drives the menu (lib/terminal-choice.js#matchResumeSummaryChoice), but both of its entry points
// used to read the owner's `ui_resume_summary_default` and nothing else — whose default is `'ask'`,
// i.e. "raise a card for a human". A program lane or a delegated worker has no human reading its
// card, so it sat on the menu forever.
//
// The rule: the owner's setting wins whenever it names a real choice; otherwise an UNATTENDED
// session (a program lane lead, or a delegated worker) answers `summary` on its own, and an
// interactive session keeps today's `ask` exactly. Both menu options continue the SAME conversation
// id CTM launched with, so answering `summary` is never a guess.
//
// This module is the pure decision only: every input arrives through `deps`, so a unit test drives
// the whole truth table without a database, a PTY or a server boot. `server/parts/13-remote-terminal.js`
// owns the production wiring (the owner setting, `isWorkerSession`, `isProgramLaneSessionFor`).
//
// Fixtures and examples are synthetic — no real session ids, people or captured screens.

const VALID_MODES = new Set(['summary', 'full']);

/** The owner setting, normalized to the two real choices or `'ask'` for anything else. */
function _normalizeMode(raw) {
  const value = String(raw == null ? '' : raw).toLowerCase().trim();
  return VALID_MODES.has(value) ? value : 'ask';
}

/**
 * Is THIS session one nobody is watching — a delegated worker or a program lane lead?
 * Every predicate is injectable and NEVER throws: a predicate that is absent or blows up counts
 * as "not unattended", so a failed lookup can only ever leave today's `ask` behaviour in place.
 *
 * @param {object|null} session live CTM session
 * @param {{isWorker?:Function, isLane?:Function}} deps
 *   isWorker(session) -> boolean         (lib/session-class.js#isWorkerSession)
 *   isLane(sessionId)  -> boolean        (lib/program/lane-pin.js#isProgramLaneSessionFor)
 * @returns {boolean}
 */
function unattendedResumeSession(session, deps = {}) {
  try {
    if (typeof deps.isWorker === 'function' && deps.isWorker(session) === true) return true;
    if (typeof deps.isLane === 'function' && deps.isLane(session && session.id) === true) return true;
  } catch {
    // expected: a failed predicate is not evidence of an unattended session
    return false;
  }
  return false;
}

/**
 * The mode the auto-answer driver should use for THIS session.
 *
 * @param {object|null} session live CTM session
 * @param {{configuredMode?:Function, isUnattended?:Function, isWorker?:Function, isLane?:Function}} deps
 *   configuredMode() -> 'ask'|'summary'|'full'   (the owner setting)
 *   isUnattended(session) -> boolean             (preferred; or pass isWorker/isLane)
 * @returns {'summary'|'full'|'ask'}
 *   owner setting 'summary'|'full'        → that value (every session class)
 *   else unattended (lane lead or worker) → 'summary'
 *   else                                  → 'ask'
 */
function resumeSummaryModeFor(session, deps = {}) {
  const configured = _normalizeMode(typeof deps.configuredMode === 'function' ? deps.configuredMode() : 'ask');
  if (configured !== 'ask') return configured; // the owner named a real choice; it wins for every class
  const isUnattended = typeof deps.isUnattended === 'function'
    ? deps.isUnattended(session)
    : unattendedResumeSession(session, deps);
  return isUnattended === true ? 'summary' : 'ask';
}

module.exports = { resumeSummaryModeFor, unattendedResumeSession, _normalizeMode };
