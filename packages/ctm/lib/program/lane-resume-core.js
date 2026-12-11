'use strict';

// `resumeLaneCore` — the ONE resume primitive, so the EM's `program_lane_resume` door
// (lib/program/program-ops.js#laneResume) and the watchdog's level-triggered lane-resume step
// (lib/program/watchdog-lane-resume.js) act through the SAME code path with different actors.
//
// WHY IT IS ITS OWN MODULE. A lane whose session is absent/parked/deferred after a boot is
// resumed "through the same function program_lane_resume uses, as actor system:lane-survival". A second
// implementation of "wake the lane, or relaunch the closed one, or run the stranded-lead relaunch" is
// exactly the divergence that is forbidden — so the body moved out of program-ops.js (which is at its
// 1 500-line cap) into this file, and the EM door is now only its guards plus the reopen bookkeeping.
//
// THE SHAPE. The core is DEPS-INJECTED (`createLaneResumeCore(deps)`), the same discipline
// lib/program/lane-close.js and lib/program/lane-launch.js already use, and it NEVER THROWS: a refusal
// is an ANSWER (`{ok:false, code, message, fields?}`) so the caller decides whether to raise it as a
// typed door refusal (`refuse`, the EM path) or to log and move on (the watchdog path, where one
// unresumable lane must not cost the rest of the tick).
//
// The normalised result:
//   {ok:true,  state:'live'|'waking'|'relaunched', reason?, liveness, actor}
//   {ok:false, state:'absent'|'live'|'parked'|'deferred', code, message, fields?, liveness}
//
// Note that `reopened` is NOT part of this result: ending/un-ending a lane is the EM door's own
// bookkeeping (its `admitLaneReopen` cap and `clearLaneEndedRecord` write), and the system actor has no
// authority to reopen anything — it may only put a live lane's session back up.

const { relaunchClosedLane, armRelaunchedLaneBrief } = require('./lane-close');
const { clearLaneGoneEpisode } = require('./lane-wake');
// The live-but-stranded-lead relaunch mapper (its own module for the same
// reason this one exists).
const { relaunchStrandedLead } = require('./lane-stranded-relaunch');

/** The wake source the EM's own door has always used. The system actor passes its own. */
const RESUME_SOURCE_EM = 'program-lane-resume';
/** The actor name, exported so the watchdog step and a test name it once. */
const RESUME_ACTOR_SYSTEM = 'system:lane-survival';

/**
 * The wake verdict, in ONE place so every caller and its tests read the same three
 * shapes. `deps.wakeSessionDetailed` (server/parts/26-record-lifecycle.js#_wakeLifecycleSessionDetailed)
 * is preferred: it answers `{ok, reason, block?, error?}`. A caller that wired only the boolean
 * `wakeSession` still works — its `false` is a `restore_refused`, and a throw is a `threw` carrying the
 * error's own code, never a swallowed `void error`.
 */
async function wakeLaneSession(deps, sessionId, options) {
  if (typeof deps.wakeSessionDetailed === 'function') {
    try {
      const verdict = await deps.wakeSessionDetailed(sessionId, options);
      if (verdict && typeof verdict === 'object') return verdict;
      return { ok: false, reason: 'restore_refused' };
    } catch (error) {
      return { ok: false, reason: 'threw', error: String((error && (error.code || error.message)) || error || 'wake failed') };
    }
  }
  if (typeof deps.wakeSession !== 'function') return { ok: false, reason: 'no_waker' };
  try {
    return { ok: (await deps.wakeSession(sessionId, options)) === true };
  } catch (error) {
    return { ok: false, reason: 'threw', error: String((error && (error.code || error.message)) || error || 'wake failed') };
  }
}

/**
 * The one-shot launch overrides a lane's stored `model_choice` implies for its
 * NEXT launch, shaped for the deferred-restore path (server/parts/55-set-deferred.js reads
 * `opts.launchModelOverride` / `opts.launchLeadRoute` and writes them onto the restore create message,
 * which lib/session-create/provider-process/parts/02-create-provider.js consumes). Without this, a
 * resume replays the session's ORIGINAL captured launch (its `session_lead_model` pin + `session_lead_route`
 * row) and a stored `model_choice` change never reaches the new process.
 *
 * A routed choice rides `launchLeadRoute: {routeId, model, display}` (the lib/program/lane-launch.js:375
 * shape); an EXPLICITLY NATIVE choice rides `launchLeadRoute: null`, which the spawn path reads as
 * "drop the proxy env" (lib/session-create/provider-process/parts/01-read-codex.js:176 — an own
 * `_launchLeadRoute: null` beats the stored `session_lead_route` row). A lane with no recorded choice
 * returns `{}` so it wakes exactly as before.
 * @param {{modelChoice?:object|null}} lane
 * @returns {{launchModelOverride?:string, launchLeadRoute?:object|null}}
 */
function laneLaunchOverrides(lane) {
  const choice = lane && lane.modelChoice && typeof lane.modelChoice === 'object' ? lane.modelChoice : null;
  const model = choice && typeof choice.model === 'string' ? choice.model.trim() : '';
  if (!model) return {};
  const route = choice.route == null || choice.route === '' ? null : String(choice.route).trim();
  return route
    ? { launchModelOverride: model, launchLeadRoute: { routeId: route, model, display: model } }
    : { launchModelOverride: model, launchLeadRoute: null };
}

/**
 * Build the resume primitive over a caller's deps.
 *
 * The deps are the union of what the EM door always passed and what the watchdog step wires:
 *   * `laneLiveness(sessionId)` — lib/program/lane-liveness.js's classification (absent → closed).
 *   * `wakeSessionDetailed(sessionId, opts)` / `wakeSession(sessionId, opts)` — the ONE wake primitive.
 *   * `resumeLaneRuntime(args)` — the ONE closed-lane relaunch (lib/program/lane-close.js).
 *   * `relaunchDeadLead(sessionId)` — the stranded-lead relaunch (server/parts/27-state-sync.js).
 *   * `mutate` / `watchBriefDelivery` / `laneBriefFirstLine` / `submitPrompt` — the relaunch ARM both
 *     relaunch paths write through (lib/program/lane-close.js#armRelaunchedLaneBrief): the owner
 *     mutation, the boot's delivery watch, an optional reader for the stored brief's first line, and the
 *     idle-only submission door the stranded-lead relaunch types its prompt through.
 * Absent deps keep their old meaning: no `laneLiveness` reads as `live` (nothing touched), a missing
 * waker/relauncher is a typed failure, never a silent success; a missing arm dep still relaunches and
 * reports the un-armed watch on the result's `brief`.
 *
 * @param {object} deps
 * @returns {{resumeLaneCore:(lane:object, options?:{actor?:string, source?:string})=>Promise<object>,
 *   wakeLaneSession:Function, laneLaunchOverrides:Function}}
 */
function createLaneResumeCore(deps = {}) {
  /**
   * Resume ONE lane. Idempotent (a live lane is reported `live` and nothing is woken), typed on
   * failure, and never throwing.
   * @param {{ticketId:string, ctmSessionId:string, modelChoice?:object|null}} lane
   * @param {{actor?:string, source?:string}} [options] `actor` names who asked (recorded on the
   *   result); `source` is the wake's own source stamp, defaulting to the EM door's.
   * @returns {Promise<object>} see the module header for the two shapes.
   */
  async function resumeLaneCore(lane, options = {}) {
    const actor = String(options.actor || '');
    const source = String(options.source || RESUME_SOURCE_EM);
    if (!lane || !lane.ctmSessionId) {
      return { ok: false, state: 'absent', code: 'lane_unknown', message: 'This lane has no session to resume.', liveness: null };
    }
    const liveness = typeof deps.laneLiveness === 'function' ? deps.laneLiveness(lane.ctmSessionId) : null;
    const state = liveness && liveness.state ? String(liveness.state) : 'live';
    // `absent` is a CLOSED lane, relaunched under its OWN id (lane-close.js owns the
    // ask; the runtime resolves the transcript and launches). `resume_no_transcript` replaced the old
    // `resume_unavailable` refusal for the one case this path cannot serve — the caller maps the code.
    if (state === 'absent') {
      const relaunched = await relaunchClosedLane(lane, deps);
      if (!relaunched.ok) {
        return { ok: false, state, code: relaunched.code, message: relaunched.message, liveness, actor };
      }
      clearLaneGoneEpisode(lane.ticketId); // starts a fresh lane-gone episode
      return { ok: true, state: 'relaunched', liveness, actor };
    }
    if (state === 'live') {
      // Stranded-credential leads: a LIVE lane whose lead lost its proxy
      // credential at restore is relaunched, never answered `live` — see lane-stranded-relaunch.js.
      if (liveness && (liveness.credential_lost || liveness.review_lost)) {
        // This restart is a LAUNCH like any other: read its instant BEFORE the relauncher runs, so the
        // delivery watch's freshness floor is the moment CTM asked, never a moment after the boot.
        const relaunchedAtMs = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
        const relaunched = await relaunchStrandedLead(lane, deps);
        if (!relaunched.ok) {
          return { ok: false, state, code: relaunched.code, message: relaunched.message, fields: relaunched.fields, liveness, actor };
        }
        clearLaneGoneEpisode(lane.ticketId);
        // The SAME arm the closed-lane path uses (see lane-close.js#armRelaunchedLaneBrief): the row is
        // re-stamped for this launch and the delivery watch re-armed over the restarted process, so the
        // board stops reading the replaced process's silence and a relaunch that never takes is
        // measured from THIS instant. The PROMPT cannot ride this relauncher's argv — it restarts the
        // session in place, replaying the provider's own resume spec, which carries no prompt — so it
        // rides the submission door instead (`deps.submitPrompt`, the same idle-only path
        // lib/program/watchdog-lane-resume.js nudges a resumed lane through). A caller that wires none
        // still relaunches and the arm reports `prompt_error`.
        const brief = await armRelaunchedLaneBrief({ lane, atMs: relaunchedAtMs, epoch: 'resume', promptDelivery: 'submit', deps });
        // `review_lost` heals through the same relaunch.
        return { ok: true, state: 'relaunched', reason: liveness.credential_lost ? 'credential_lost' : 'review_lost', liveness, actor, brief };
      }
      return { ok: true, state: 'live', liveness, actor };
    }
    // parked | deferred: the ONE wake primitive the UI click and the program drain use, through its
    // DETAILED form so the refusal carries the cause. A throw counts as a failed wake —
    // the caller is told, never left believing the lane heard it.
    const wake = await wakeLaneSession(deps, lane.ctmSessionId, { source, ...laneLaunchOverrides(lane) });
    if (!wake.ok) {
      // `resume_blocked`: the session is quarantined (its own code + message). A state the caller must
      // change (clear the cause), not a transient fault it can retry away.
      if (wake.reason === 'resume_blocked' && wake.block) {
        return {
          ok: false,
          state,
          code: 'resume_blocked',
          message: `The lane's session is blocked: ${wake.block.message} (${wake.block.code}).`,
          fields: { block_code: wake.block.code, block_message: wake.block.message },
          liveness,
          actor,
        };
      }
      // Everything else keeps the transient code, with the typed reason (and a throw's own code) attached.
      return {
        ok: false,
        state,
        code: 'resume_failed',
        message: 'The lane session could not be woken just now; try again in a moment.',
        fields: { reason: String(wake.reason || 'restore_refused'), ...(wake.error ? { error: wake.error } : {}) },
        liveness,
        actor,
      };
    }
    // a resumed lane starts a fresh lane-gone episode.
    clearLaneGoneEpisode(lane.ticketId);
    return { ok: true, state: 'waking', liveness, actor };
  }

  return { resumeLaneCore, wakeLaneSession, laneLaunchOverrides };
}

module.exports = {
  createLaneResumeCore,
  // Exported for the tests and for a caller that wants the same rules without a factory.
  wakeLaneSession,
  laneLaunchOverrides,
  RESUME_SOURCE_EM,
  RESUME_ACTOR_SYSTEM,
};
