'use strict';

// lanes-that-never-start (board): a program lane whose LEAD never produced a turn must read as a
// launch FAILURE on the EM's board, not `working`. A lane lead that crashes right after spawn
// (session status `exited`, brief_json state `unconfirmed`, zero reports), and a lead that received
// the brief (`delivered`) but never replied, sat as `working` for hours — the EM had no reason to
// look. This module names the failure and its reason from facts the
// board ALREADY holds (the lane row, its reports, the session verdict and the brief's delivery state),
// so lib/program/board.js can put it on the row and lib/program/stage.js can turn it into a
// `blocked`/`launch_failed` stage.
//
// PURE. No clock read: `nowMs` is an argument (the same discipline lib/program/stage.js keeps). No I/O,
// no handle, no `process.env`.
//
// The FIRST REPORT DEADLINE is 20 minutes: a lead that showed its brief but filed no report within
// this window is treated as failed-to-start. It is EXPORTED so the board (and any future reader) bounds
// the same window rather than re-spelling 20*60*1000.

const FIRST_REPORT_DEADLINE_MS = 20 * 60 * 1000;

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : (value !== null && value !== undefined && value !== '');
}

/**
 * The reports that belong to the launch the brief names. When `brief.launched_at` is a parseable
 * instant, a report counts only if its own `at` parses and is not older than that instant — a report
 * filed by an EARLIER process is not evidence THIS launch started. With no (or an unparseable)
 * `launched_at` every row counts, i.e. exactly the pre-relaunch reading. PURE.
 * @param {Array<object>} reports
 * @param {string|null} launchedAtIso
 * @returns {Array<object>}
 */
function reportsForLaunch(reports, launchedAtIso) {
  const rows = Array.isArray(reports) ? reports : [];
  if (launchedAtIso === null) return rows;
  const launchedMs = Date.parse(launchedAtIso);
  if (!Number.isFinite(launchedMs)) return rows;
  return rows.filter((row) => {
    const atMs = Date.parse(row && row.at);
    return Number.isFinite(atMs) && atMs >= launchedMs;
  });
}

/**
 * lanes-that-never-start: is this lane a LAUNCH FAILURE (a lead that never started), and why?
 *
 * Answers `null` unless ALL THREE hold — the lane is not ended, it HAS a placed CTM session, and the
 * TL has filed NO report for THIS launch (`reports` is empty, or not an array). A lane with even one
 * report is never a launch failure: the lead started and spoke. A RELAUNCH is a NEW launch, so when
 * the brief carries `launched_at` only the reports at or after that instant count — see
 * `reportsForLaunch`. Then the first match wins:
 *   1. `sessionStatus === 'exited'`            -> `lead_exited`
 *   2. `brief.state === 'unconfirmed'`         -> `brief_unconfirmed`
 *   3. `brief.state === 'delivered'` and the brief was delivered more than
 *      `FIRST_REPORT_DEADLINE_MS` ago        -> `no_first_report`
 *   otherwise                                   -> `null`
 *
 * `at` is ALWAYS present on a non-null result (the brief's own reading time when one applies, `null`
 * for `lead_exited`, whose exit moment this reader is not given).
 *
 * @param {{ended?:object|null, ctmSessionId?:string|null}} lane the RAW lane row (store-read's camelCase shape)
 * @param {Array<object>} [reports] the lane's reports, newest first — scoped to this launch's `at`s
 * @param {'running'|'idle'|'needs_you'|'interrupted'|'stalled'|'exited'|'unknown'|null} [sessionStatus]
 *   lib/session-status-ledger.js's verdict for the lane's session, or null
 * @param {{state?:string|null, at?:string|null, launched_at?:string|null}|null} [brief]
 *   lib/program/board.js#readLaneBrief output
 * @param {number} [nowMs] epoch ms for the deadline test (no clock read inside)
 * @returns {{reason:'lead_exited'|'brief_unconfirmed'|'no_first_report', detail:string, at:string|null}|null}
 */
function laneLaunchFailure({ lane, reports, sessionStatus, brief, nowMs } = {}) {
  const l = lane || {};
  if (l.ended) return null;
  if (!nonEmpty(l.ctmSessionId)) return null;

  const b = brief && typeof brief === 'object' ? brief : {};
  const launchedAt = b.launched_at === undefined || b.launched_at === null ? null : String(b.launched_at);
  if (reportsForLaunch(reports, launchedAt).length > 0) return null;

  const at = b.at === undefined || b.at === null ? null : String(b.at);

  if (sessionStatus === 'exited') {
    return { reason: 'lead_exited', detail: 'The lead session exited before its first report.', at: null };
  }
  if (b.state === 'unconfirmed') {
    return { reason: 'brief_unconfirmed', detail: 'The lead never showed the brief as a turn.', at };
  }
  if (b.state === 'delivered') {
    const deliveredMs = typeof at === 'string' ? Date.parse(at) : NaN;
    if (Number.isFinite(deliveredMs) && Number(nowMs) - deliveredMs > FIRST_REPORT_DEADLINE_MS) {
      return { reason: 'no_first_report', detail: 'No report 20 min after the brief was delivered.', at };
    }
  }
  return null;
}

module.exports = { laneLaunchFailure, FIRST_REPORT_DEADLINE_MS };
