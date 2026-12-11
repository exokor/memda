'use strict';

// The ONE relaunch `program_lane_resume` runs for
// a LIVE lane whose lead lost its proxy credential at restore. It lives here (moved out of
// lib/program/program-ops.js, which is at its 1500-line cap) so the resume door keeps only the call
// site. It asks the injected `deps.relaunchDeadLead` and nothing else — a pure mapper from the server's
// typed verdict onto the resume door's own failure vocabulary.

/**
 * Run the dead-lead relaunch for ONE session, through the injected
 * `deps.relaunchDeadLead(sessionId)` (server/init/14.js wires it to
 * server/parts/27-state-sync.js#relaunchDeadLeadSession, which runs the same
 * lib/lead-route-dead-relaunch.js pass the automatic sweep runs, limited to this session).
 *
 * The injected dep is the SERVER's, so the budget/idempotency rules live there — this door only maps
 * its typed verdict onto the resume door's own vocabulary:
 *   `{ok:true}`                        → the relaunch started; the caller answers `relaunched`.
 *   `{ok:false, code:'resume_relaunch_deferred', protections}` → the box's gate deferred it (busy,
 *                                       foregrounded, pinned into a draft, already waking) or the park
 *                                       refused; a transient refusal carrying the gate's protections.
 *   anything else / no dep / a throw   → `resume_launch_failed`, the same code the closed-lane relaunch
 *                                       answers with, so the EM has ONE failure vocabulary to read.
 * @param {{ctmSessionId:string, ticketId:string}} lane
 * @param {{relaunchDeadLead?:Function}} deps
 * @returns {Promise<{ok:true} | {ok:false, code:string, message:string, fields:object}>}
 */
async function relaunchStrandedLead(lane, deps) {
  if (typeof deps.relaunchDeadLead !== 'function') {
    return { ok: false, code: 'resume_launch_failed', message: 'Relaunching a stranded lead is not wired on this CTM.', fields: { reason: 'relaunch_unwired' } };
  }
  let verdict;
  try {
    verdict = await deps.relaunchDeadLead(lane.ctmSessionId);
  } catch (error) {
    // HANDLE: a throwing relauncher is a refused relaunch — the EM is told the cause, never left
    // believing the lane heard it (the same disposition wakeLaneSession gives a throwing waker).
    return {
      ok: false,
      code: 'resume_launch_failed',
      message: 'The lane session could not be relaunched just now; try again in a moment.',
      fields: { reason: 'threw', error: String((error && (error.code || error.message)) || error || 'relaunch failed') },
    };
  }
  if (verdict && verdict.ok === true) return { ok: true };
  if (verdict && verdict.code === 'resume_relaunch_deferred') {
    return {
      ok: false,
      code: 'resume_relaunch_deferred',
      message: 'The lane session could not be relaunched just now — the box deferred it (busy, pinned or already waking). Try again in a moment.',
      fields: { protections: Array.isArray(verdict.protections) ? verdict.protections : [] },
    };
  }
  return {
    ok: false,
    code: 'resume_launch_failed',
    message: 'The lane session could not be relaunched just now; try again in a moment.',
    fields: { reason: String((verdict && verdict.code) || 'resume_launch_failed') },
  };
}

module.exports = { relaunchStrandedLead };
