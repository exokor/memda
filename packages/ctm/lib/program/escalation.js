'use strict';

// ESCALATION off the economy tier, decided at a REPORT BOUNDARY.
//
// VERBATIM: "An economy lane is moved to the TL default automatically at its next report
// boundary when any of: (T1) two consecutive `blocked`/`failed` reports; (T2) the lane's landing jobs
// fail twice on the same branch; (T3) watchdog `stall_count` reaches 3. … The switch uses the
// existing lead-model switch (park + relaunch, lib/lead-model-switch.js); never mid-turn."
//
// `escalationTrigger` is PURE: no db, no clock, no I/O — it reads the lane, its
// reports (NEWEST FIRST, the order store-read.latestReports returns), its landing jobs and the
// watchdog's stall count, and answers `null | {trigger, evidence}`.
//
// The boundary APPLICATION (`escalateAtBoundary`) is the thin I/O half: it computes the T1/T2/T3
// verdict for EVERY lane, guards on the lane NOT already being on the TL default (the guard is
// `isOnTlDefault`, which is what makes an ADOPTED lane on any other model reachable), resolves the TL
// default through the ONE staffing resolver, calls the injected lead-model switch (never mid-turn —
// the report has just landed, so this IS the boundary), rewrites `model_choice` with
// `source:'escalation'` and the trigger as its reason, and enqueues one `lane.stage`-style event to
// the EM. A lane already on the TL default is never escalated, and the verdict it produced is logged
// once rather than thrown away.
//
// That guard now REFUSES by
// name. When the escalation TARGET is the model the lane already runs, the answer is
// `{escalated:false, reason:'escalation_target_same_model'}` plus one `lane.stage` event to the EM —
// never a silent same-model switch (a T1 "escalation" can otherwise move a lane off its
// model and onto the same model).

const { resolveStaffing, readStaffing, ProgramError } = require('./staffing');
const { getLane } = require('./store-read');
// T7's own trigger id, in the module that owns the constant — so the trigger and the
// same-model refusal below can never disagree about which takeover it names.
const { NO_PROGRESS_TRIGGER, ESCALATE_CONSECUTIVE_RC, isFinalPolicy } = require('../lane-review/constants');
// The fresh-takeover switch and its action. With CTM_FRESH_TAKEOVER ON (the source default), a T4/T7
// verdict on a final lane launches (or resumes) a fresh strong-model worker INSTEAD of switching the live
// lead's model — the lead keeps its own model. The action module holds no session-create edge of its own,
// so requiring it here adds no cycle.
const { freshTakeover: freshTakeoverFlag } = require('../lane-review/final-review-flag');
const { startFreshTakeover } = require('../lane-review/fresh-takeover');

// T8's own trigger id —
// the level-follows-the-diff takeover. A lane whose marker was RAISED to L3 (`scenario_raised_protected`)
// is handed to the TL default through the SAME park + fork + relaunch path T4/T7 use; like T7 it is
// refused SILENTLY when the lane is already on that model (see `escalateAtBoundary`), so a post-takeover
// Opus lane never re-raises every boundary.
const SCENARIO_RAISED_TRIGGER = 'T8';
// The reason T8's evidence carries ("reason 'scenario_raised_protected'").
const SCENARIO_RAISED_REASON = 'scenario_raised_protected';

// The trigger's report states. `dropped` is absent on purpose: a dropped lane has ENDED (lib/program/report.js),
// so there is no next boundary to escalate at.
const FAILING_STATES = Object.freeze(['blocked', 'failed']);
const STALL_ESCALATE_AT = 3;

// The escalation target is the TL staffing
// default ONLY IF IT DIFFERS from the lane's current model. Otherwise the escalation refuses — never a
// silent same-model "escalation" (a lane "escalated" off one model and onto the same model). The
// refusal is raised to the EM as one `lane.stage` event, exactly like a real escalation.
const SAME_MODEL_REFUSAL = 'escalation_target_same_model';

// The sub-field a lane's `model_choice` JSON carries when the park+relaunch
// request did NOT take (`{reason, at, attempts}`). It is the board's proof the recorded model is only
// the model the lane SHOULD run, and the report boundary's re-arm: a lane carrying it is retried at
// the next boundary. Bounded so a lane whose switch can never succeed stops spending a relaunch every
// boundary — the failure stays VISIBLE either way, so a stuck switch is never silent.
const MODEL_SWITCH_FAILED = 'model_switch_failed';
const MAX_SWITCH_ATTEMPTS = 5;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The episode a same-model refusal belongs to — the trigger plus the
 * lane's NEWEST report identity (its `id`, else its `at`). A stall means no new report (T3 keeps the
 * same episode across every 60 s tick); T1/T4 move only when a NEW report lands, so a new report is a
 * new episode and the refusal is raised again. PURE.
 * @param {{id?:*, at?:*}|null} newestReport the newest report row (store-read.latestReports[0])
 * @param {{trigger:string}} trigger
 * @returns {string} e.g. 'T3:41'
 */
function episodeOf(newestReport, trigger) {
  const id = newestReport && newestReport.id !== undefined && newestReport.id !== null
    ? String(newestReport.id)
    : (newestReport && newestReport.at !== undefined && newestReport.at !== null ? String(newestReport.at) : '');
  return `${String(trigger.trigger)}:${id === '' ? 'none' : id}`;
}

/**
 * The durable de-dup: has this program already raised a same-model refusal for (lane, trigger, episode)?
 * The record is the `program_events` row the refusal itself wrote (payload `reason`/`trigger`/`episode`
 * + `slug`/`ticket_id`), read back on every call — SQLite state, so a CTM restart cannot re-raise it.
 * The read is `json_extract` with BOUND parameters, guarded by `json_valid` so one malformed row cannot
 * throw. A database that never ran a program has no `program_events` table: that is "no receipt".
 * @returns {boolean} true when a matching refusal row exists (or on any read fault → fail closed: do not
 *   re-raise; the alternative would be the storm the de-dup exists to stop)
 */
function sameModelRefusalExists(db, { programId, slug, ticketId, trigger, episode }) {
  if (!db || typeof db.prepare !== 'function' || !programId) return false;
  const sql = `SELECT 1 FROM program_events
     WHERE program_id = ?
       AND kind = 'lane.stage'
       AND json_valid(payload_json)
       AND json_extract(payload_json, '$.reason') = 'escalation_target_same_model'
       AND json_extract(payload_json, '$.trigger') = ?
       AND json_extract(payload_json, '$.episode') = ?
       AND (json_extract(payload_json, '$.slug') = ? OR json_extract(payload_json, '$.ticket_id') = ?)
     LIMIT 1`;
  try {
    return !!db.prepare(sql).get(String(programId), String(trigger), String(episode), String(slug || ''), String(ticketId || ''));
  } catch (error) {
    const message = String((error && error.message) || error || '');
    if (/no such table/i.test(message)) {
      // expected: a database that never ran a program has no `program_events` — no receipt, so raise.
      return false;
    }
    // REPORT: any other read fault is a real one. Fail CLOSED (treat as already-raised): a read we
    // cannot trust must not become the tick storm the de-dup exists to prevent.
    console.error('[program-escalation] same-model refusal receipt read failed:', message);
    return true;
  }
}

/** Is this lane on the economy tier? Kept for back-compat; the guard is `isOnTlDefault`. */
function isEconomyLane(lane) {
  const choice = lane && lane.modelChoice;
  return Boolean(choice) && choice.tier === 'economy';
}

/** The model this lane RECORDS, trimmed, or '' (the one reading `isOnTlModel` compares). */
function recordedModelOf(lane) {
  const choice = lane && lane.modelChoice;
  return choice && typeof choice === 'object' && nonEmptyString(choice.model) ? String(choice.model).trim() : '';
}

/**
 * This lane's harness's TL staffing entry, read through the ONE tolerant reader (`readStaffing`); `null`
 * when none is set or the row is unreadable (an unreadable/unwired row proves no TL default — the
 * caller's `resolveStaffing` then reports `staffing_default_unset` instead of a throw on the report path).
 */
function tlStaffingEntryOf(lane, deps = {}) {
  try {
    return readStaffing(deps.staffingDeps || {}).tl[lane.harness] || null;
  } catch {
    // expected: an unreadable/unwired staffing row — see the doc above.
    return null;
  }
}

/**
 * Does this lane ALREADY run the model the escalation target would be? The
 * escalation guard compares the MODEL ID ONLY — both sides are the resolved wire ids the catalog serves
 * (`resolveModelOption`/`setStaffing` store a canonical `model`), so `'model-tl-default'` equals
 * `'model-tl-default'` whatever route each went through. A lane on the same model through a DIFFERENT
 * route is still the same-model incident (a switched session, no change of model), so it must refuse too;
 * `isOnTlDefault` keeps the stricter model-AND-route reading for its own callers.
 * @param {{harness?:string|null, modelChoice?:object|null}} lane
 * @param {{staffingDeps?:object}} [deps]
 * @returns {boolean}
 */
function isOnTlModel(lane, deps = {}) {
  const model = recordedModelOf(lane);
  if (!model) return false;
  const entry = tlStaffingEntryOf(lane, deps);
  if (!entry || !nonEmptyString(entry.model)) return false;
  return model === String(entry.model).trim();
}

/**
 * Is this lane ALREADY on the TL default, route and all? It compares what the lane
 * RECORDS with this harness's resolved TL staffing default (lib/program/staffing.js#readStaffing — the
 * same frozen row `resolveStaffing` reads), so it covers every way a lane can be off the delegate
 * default: `economy`, an ADOPTED lane on its own model, or a lane whose tier token is
 * missing/unknown (an earlier row). A lane with no resolved TL default (none set, or an unreadable row)
 * is NOT on it — the caller then reports `staffing_default_unset` rather than escalating onto a model
 * nobody named.
 *
 * The escalation guard is the MODEL-ONLY `isOnTlModel` above; this stricter model-AND-route
 * reading is kept for its own callers (the watchdog's re-escalation note, tests).
 *
 * @param {{harness?:string|null, modelChoice?:object|null}} lane
 * @param {{staffingDeps?:object}} [deps]
 * @returns {boolean}
 */
function isOnTlDefault(lane, deps = {}) {
  if (!isOnTlModel(lane, deps)) return false;
  const entry = tlStaffingEntryOf(lane, deps);
  return (lane.modelChoice.route || null) === (entry.route || null);
}

/**
 * The trigger, pure. Checked in the trigger's own order (T1, T2, T3, then the lane-trial T4/T5, then
 * T7).
 * @param {{lane?:object, reports?:Array, landingJobs?:Array, stallCount?:number,
 *   checkpointReviews?:Array, terminalRedJobIds?:Set<string>, noProgress?:object|null,
 *   reviewLevel?:string, raisedFrom?:string, raisedBy?:string[]}} args
 *   `reports` are NEWEST FIRST. `landingJobs` are queue job records carrying `branch`/`job_id` and a
 *   terminal `state` (`landed`/`failed`/`blocked`/`canceled`).
 *   `checkpointReviews` are this lane's settled `kind:'diff'` rows, NEWEST FIRST. `terminalRedJobIds`
 *   is the Set of `culpritJobId`s of terminal-escalated fix requests. `noProgress` is the pure
 *   T7 verdict (lib/lane-review/no-progress.js), or `null`/absent. `reviewLevel` is the marker level
 *   and `raisedFrom`/`raisedBy` say whether and by which paths it was RAISED — T8 needs
 *   the level AND `raisedFrom`, so a lane CREATED at L3 (no `raisedFrom`) is never switched. All default
 *   to empty, so a caller that supplies none gets exactly T1/T2/T3 — the earlier behaviour.
 * @returns {null|{trigger:'T1'|'T2'|'T3'|'T4'|'T5'|'T7'|'T8', evidence:object}}
 */
function escalationTrigger(args = {}) {
  const reports = Array.isArray(args.reports) ? args.reports : [];
  const landingJobs = Array.isArray(args.landingJobs) ? args.landingJobs : [];

  // T1: two consecutive blocked/failed reports (the two NEWEST).
  if (reports.length >= 2) {
    const [newest, second] = reports;
    const failing = (report) => FAILING_STATES.includes(String((report && report.state) || ''));
    if (failing(newest) && failing(second)) {
      return { trigger: 'T1', evidence: { states: [String(second.state), String(newest.state)] } };
    }
  }

  // T2: the lane's landing jobs failed twice on the SAME branch.
  const failuresByBranch = new Map();
  for (const job of landingJobs) {
    if (!job || String(job.state || '') !== 'failed') continue;
    const branch = nonEmptyString(job.branch) ? String(job.branch).trim() : '';
    if (!branch) continue;
    failuresByBranch.set(branch, (failuresByBranch.get(branch) || 0) + 1);
  }
  for (const [branch, count] of failuresByBranch) {
    if (count >= 2) return { trigger: 'T2', evidence: { branch, failures: count } };
  }

  // T3: the watchdog's stall count reached 3.
  const stallCount = Number(args.stallCount);
  if (Number.isFinite(stallCount) && stallCount >= STALL_ESCALATE_AT) {
    return { trigger: 'T3', evidence: { stall_count: Math.trunc(stallCount) } };
  }

  // T4: the two NEWEST settled diff reviews both `request_changes`. `checkpointReviews` is newest
  // first and already restricted to settled `kind:'diff'` rows, so an `approve`/`invalid` row between two
  // request_changes is `[1]` and breaks the streak — only the two newest rows are ever read.
  const checkpointReviews = Array.isArray(args.checkpointReviews) ? args.checkpointReviews : [];
  if (checkpointReviews.length >= ESCALATE_CONSECUTIVE_RC) {
    const [newest, second] = checkpointReviews;
    const requestChanges = (row) => String((row && row.state) || '') === 'done'
      && String((row && row.verdict) || '') === 'request_changes';
    if (requestChanges(newest) && requestChanges(second)) {
      return { trigger: 'T4', evidence: { review_ids: [String(newest.id), String(second.id)] } };
    }
  }

  // T5: one of the lane's landing jobs is the culprit of a terminal-escalated fix request.
  const terminalRedJobIds = args.terminalRedJobIds instanceof Set ? args.terminalRedJobIds : null;
  if (terminalRedJobIds && terminalRedJobIds.size > 0) {
    for (const job of landingJobs) {
      const jobId = job && job.id !== null && job.id !== undefined ? String(job.id) : '';
      if (jobId && terminalRedJobIds.has(jobId)) return { trigger: 'T5', evidence: { job_id: jobId } };
    }
  }

  // T7: the lane has accumulated NO_PROGRESS_ACTIVE_MINUTES active minutes since its
  // last progress event, with no exclusion open. Checked LAST, after T5, so a lane that already has a
  // T1..T5 verdict keeps that verdict (the earlier triggers are the more specific fact). `noProgress` is
  // the verdict lib/lane-trial/escalation-inputs.js#noProgressInputOf gathered (its `fire` already folds
  // in the window and the open exclusions), and is `null`/absent for every non-final lane and for any
  // lane whose reads failed — so T7 can only ever fire on a verdict that was actually read.
  if (args.noProgress && args.noProgress.fire === true) {
    return {
      trigger: NO_PROGRESS_TRIGGER,
      evidence: {
        active_min: args.noProgress.active_min,
        window_min: args.noProgress.window_min,
        progress_at: args.noProgress.progress_at,
      },
    };
  }

  // T8: the lane's marker was RAISED to L3
  // (`scenario_raised_protected`) — the level says the lead must be on Opus, and this boundary hands it
  // there through the SAME park + fork + relaunch path T4/T7 use. Checked LAST, after T7, so a lane that
  // already has an earlier verdict keeps it. `reviewLevel` is `undefined` for every lane whose marker
  // carries no level (the earlier shape, and every caller that wires none), so T8 can never fire there.
  //
  // RAISED, NOT CREATED. A lane CREATED at L3 already got its native lead at create time
  // (`placeL3Lead`) — which may be a top-ranked native model that is NOT the harness's TL default —
  // and T8 must not switch it. So T8 needs BOTH the level AND `raisedFrom`, the key only the RAISE
  // writers set. A created-L3 marker carries no `raisedFrom` and is left alone.
  if (args.reviewLevel === 'L3' && nonEmptyString(args.raisedFrom)) {
    return {
      trigger: SCENARIO_RAISED_TRIGGER,
      evidence: {
        reason: SCENARIO_RAISED_REASON,
        raised_by: Array.isArray(args.raisedBy) ? args.raisedBy.map((p) => String(p)) : [],
      },
    };
  }

  return null;
}

/**
 * Is the fresh-takeover path on for THIS call? A caller may inject its own
 * `deps.freshTakeover` predicate (a unit test pinning the OFF path passes `() => false`); otherwise the
 * registered flag (`CTM_FRESH_TAKEOVER`, default ON) decides. Never reads `process.env` directly —
 * tools/flag-lint.js refuses that, and the flag module is the one truth.
 */
function freshTakeoverOn(deps) {
  if (typeof deps.freshTakeover === 'function') return deps.freshTakeover() === true;
  return freshTakeoverFlag() === true;
}

/** The lane's worktree path (its placement), or '' — the SAME reader escalation-inputs.js uses. */
function laneCwdOf(lane) {
  return lane && lane.placement && lane.placement.workspace && lane.placement.workspace.path
    ? String(lane.placement.workspace.path) : '';
}

/**
 * Is THIS lane a final-policy lane? The takeover is defined for the
 * final-review door only — an arm-B / trial lane or any other lane keeps today's switch, so the
 * branch must not be entered for it. Read through the marker the escalation inputs already read
 * (`deps.readLaneMarker`, else lib/program/lane-marker.js). A lane with no worktree path, an unreadable
 * marker or a read fault is NOT final: fail closed, so the switch happens exactly as before.
 */
async function laneIsFinalPolicy(lane, deps) {
  const cwd = laneCwdOf(lane);
  if (!cwd) return false;
  const readMarker = typeof deps.readLaneMarker === 'function'
    ? deps.readLaneMarker : require('./lane-marker').readLaneMarker;
  try {
    const marker = await readMarker(cwd);
    return isFinalPolicy(marker && marker.reviewPolicy);
  } catch (error) {
    // REPORT: an unreadable marker is no takeover for this boundary — the lane keeps its model.
    console.warn(`[program-escalation] could not read the lane marker for ${lane && lane.slug}: ${(error && error.message) || error}`);
    return false;
  }
}

/**
 * Apply the trigger at a report boundary. Never throws for a non-economy lane or no trigger: it answers
 * `{escalated:false, reason}`. A `staffing_default_unset` on the TL default is REPORTed (the report
 * itself is already recorded; a missing staffing default must not swallow it) and answered as
 * `{escalated:false, reason:'staffing_default_unset'}`.
 *
 * @param {{lane:object, reports?:Array, landingJobs?:Array, stallCount?:number,
 *   checkpointReviews?:Array, terminalRedJobIds?:Set<string>, noProgress?:object|null,
 *   reviewLevel?:string, raisedFrom?:string, raisedBy?:string[]}} input
 *   `checkpointReviews`/`terminalRedJobIds` are the lane-trial inputs, `noProgress` is the
 *   T7 verdict and `reviewLevel`/`raisedFrom`/`raisedBy` are the T8 inputs —
 *   `escalateAfterReport` fills all of them from lib/lane-trial/escalation-inputs.js; a caller that omits
 *   them gets T1/T2/T3 only.
 * @param {{mutate:Function, now?:Function, staffingDeps?:object, switchLeadModel?:Function,
 *          router?:object}} deps `switchLeadModel({sessionId, model, route, effort, reason})` is
 *   lib/lead-model-switch.js's park+relaunch request (or a thin wrapper over it). `router.enqueue`
 *   is the event router's enqueue.
 * @returns {Promise<{escalated:boolean, trigger?:string, reason?:string, model_choice?:object}>}
 */
async function escalateAtBoundary(input = {}, deps = {}) {
  let lane = input.lane;
  // The lane's terminal-red job ids, read ONCE here so the handoff and T5's own
  // intersection can never disagree about which reds this lane carries.
  const terminalRedJobIds = input.terminalRedJobIds instanceof Set ? input.terminalRedJobIds : null;
  // A lane whose recorded choice carries `model_switch_failed` is RETRIED here,
  // BEFORE the escalation/same-model logic — otherwise `isOnTlModel` below would read the row escalation
  // already rewrote (it records the TARGET model regardless of whether the switch took) and refuse the
  // lane forever. The retry writes the row once (the failure cleared on success, its attempt count bumped
  // on failure), and the fresh lane it returns is what the rest of this boundary reads.
  const retried = await retryFailedSwitch(lane, deps);
  if (retried && retried.lane) lane = retried.lane;

  // The T1/T2/T3 VERDICT is computed for EVERY lane, not only the economy ones — an
  // adopted lane or an earlier row must not be invisible to escalation. The switch is what
  // the guard withholds, never the reading.
  const trigger = escalationTrigger({
    lane, reports: input.reports, landingJobs: input.landingJobs, stallCount: input.stallCount,
    checkpointReviews: input.checkpointReviews, terminalRedJobIds: input.terminalRedJobIds,
    // The no-progress rule's input. Absent (every non-final lane, and every caller that wires none) it is
    // `undefined` and T7 cannot fire — T1..T5 are byte-for-byte unchanged.
    noProgress: input.noProgress,
    // T8's inputs — the lane's marker level, the level it was RAISED
    // from and the paths that raised it. Absent (every caller that wires none, and every lane CREATED at
    // L3) they are `undefined` and T8 cannot fire.
    reviewLevel: input.reviewLevel, raisedFrom: input.raisedFrom, raisedBy: input.raisedBy,
  });
  if (isOnTlModel(lane, deps)) {
    // The target IS the model this lane already runs — nothing to switch TO, and never a silent
    // same-model "escalation". The comparison is the MODEL ID ONLY (isOnTlModel): a lane on the same
    // model through another route still gets "switched" to the same model — the failure this refuses —
    // so it refuses too. The verdict above is the evidence; the refusal is logged ONCE per boundary and raised
    // to the EM as one `lane.stage` event, and the recorded choice is left untouched.
    // The refusal's answer: `{ escalated:false, reason:'escalation_target_same_model', model }`.
    const model = currentModelOf(lane);
    // A T7 verdict on a lane ALREADY on the TL model is refused SILENTLY —
    // T7 is defined for economy-led lanes only, so a post-takeover Opus lane must not re-raise the same
    // refusal every tick (the T1..T5 path below dedups per newest report, which a stall never changes).
    // No `lane.stage` event is enqueued and no console.error line is written. T8 takes
    // the SAME disposition: once the L3 takeover has landed the lead on Opus, T8 is silent too.
    if (trigger && (trigger.trigger === NO_PROGRESS_TRIGGER || trigger.trigger === SCENARIO_RAISED_TRIGGER)) {
      return { escalated: false, reason: SAME_MODEL_REFUSAL, model };
    }
    if (trigger) {
      // Raised to the EM ONCE per (lane, trigger, episode). A stall
      // (T3) keeps the same newest report, so the 60 s watchdog tick no longer re-enqueues the same
      // refusal; a NEW report is a new episode and the refusal is raised again. The record is the row
      // itself (program_events), so it survives a CTM restart. No deps.db ⇒ no durable read ⇒ today's
      // behaviour (one refusal per call).
      const newest = Array.isArray(input.reports) && input.reports.length ? input.reports[0] : null;
      const episode = episodeOf(newest, trigger);
      if (!sameModelRefusalExists(deps.db, {
        programId: lane.programId, slug: lane.slug, ticketId: lane.ticketId, trigger: trigger.trigger, episode,
      })) {
        console.error(`[program-escalation] lane ${lane && lane.slug} is already on the TL default; ${trigger.trigger} verdict not applied`);
        await enqueueStageEvent(lane, trigger, deps, sameModelPayload(lane, trigger, model, episode, undeliveredLeadMessages(lane, deps)));
      }
    }
    return { escalated: false, reason: SAME_MODEL_REFUSAL, model, ...(trigger ? { trigger: trigger.trigger, evidence: trigger.evidence } : {}) };
  }
  if (!trigger) return { escalated: false, reason: 'no_trigger' };

  // The TL default, resolved the ONE way (lib/program/staffing.js#resolveStaffing).
  let resolved;
  try {
    resolved = await resolveStaffing('tl', lane.harness, deps.staffingDeps || {});
  } catch (error) {
    // REPORT: an unset TL default is the owner's question, not a report-path failure. The report is
    // already recorded; the escalation simply does not happen (fail closed, no silent model change).
    console.error('[program-escalation] TL staffing default unavailable:', (error && error.message) || error);
    return { escalated: false, reason: error instanceof ProgramError ? error.code : 'staffing_error' };
  }

  // The FRESH-TAKEOVER branch. With the flag ON, a T4/T7 verdict on a
  // FINAL lane never rewrites the live lead's model — CTM launches (or, on a later rejection, resumes) a
  // fresh strong-model worker from a compact brief, and the lead keeps its own model. The policy is read
  // HERE (`laneIsFinalPolicy`), before the branch: T4 is also a lane-trial verdict, and an arm-B /
  // non-final lane must keep today's switch rather than be short-circuited to a refusal. A lane with no
  // worktree path or an unreadable marker is not final (fail closed → the switch). `startFreshTakeover`
  // re-checks the policy defensively (`fresh_takeover_not_final`). `programLaneUpdate` (modelChoiceJson)
  // and `observeAcceptedSwitch` are SKIPPED here — the lead's choice is unwritten. If a takeover is
  // already active the action answers `fresh_takeover_active` and launches nothing; the settle's
  // continueFreshTakeover owns the resume.
  if (freshTakeoverOn(deps) && (trigger.trigger === 'T4' || trigger.trigger === NO_PROGRESS_TRIGGER)
    && await laneIsFinalPolicy(lane, deps)) {
    const newestReport = Array.isArray(input.reports) && input.reports.length ? input.reports[0] : null;
    const takeover = await startFreshTakeover(
      {
        lane, trigger, resolved, terminalRedJobIds, note: input.note,
        newestReportId: newestReport && newestReport.id !== undefined && newestReport.id !== null
          ? String(newestReport.id) : undefined,
      },
      { ...deps, enqueueStageEvent: (l, t, payload) => enqueueStageEvent(l, t, deps, payload) },
    );
    return {
      ...takeover,
      landing_reds: terminalRedJobIds ? [...terminalRedJobIds].map(String).sort() : (takeover.landing_reds || []),
    };
  }

  const modelChoice = {
    tier: 'default',
    model: resolved.model,
    route: resolved.route || null,
    effort: resolved.effort || null,
    reason: trigger.trigger,
    source: 'escalation',
  };

  // "Never mid-turn": the report has just been recorded, so this call IS the boundary. The switch is
  // injected so the unit tier never touches a real session. The OUTCOME decides the recorded
  // JSON — a refused switch records `model_switch_failed` on the choice instead of a silent "applied"
  // (the `{ok:false}`/409 blindness that let the live lane keep running the old model). The
  // request is skipped when the process ALREADY runs the resolved target (an `em_override`/escalation
  // that matches reality must not churn a relaunch) or when the service already has a switch
  // outstanding for this session (a second request mid-flight would be refused and read as a failure).
  const outcome = switchNeeded(lane, modelChoice, deps)
    ? await requestLeadSwitch(lane, modelChoice, deps)
    : { ok: true, skipped: true };
  if (!outcome.ok) {
    modelChoice[MODEL_SWITCH_FAILED] = { reason: outcome.reason, at: toIso(deps.now), attempts: 1 };
    console.error(`[program-escalation] lead-model switch failed for lane ${lane && lane.slug}: ${outcome.reason}`);
  }

  if (typeof deps.mutate === 'function') {
    await deps.mutate('programLaneUpdate', {
      ticketId: lane.ticketId,
      modelChoiceJson: JSON.stringify(modelChoice),
      updatedAt: toIso(deps.now),
    });
  }

  // The request above is ACCEPTED (`ok:true`) but settles LATER inside the
  // service — that asynchronous `failed` is the one the live lane never saw. Attach the durable
  // write-back AFTER the row write so a late failure is stamped onto the choice recorded here.
  observeAcceptedSwitch(lane, modelChoice, outcome, deps);

  await enqueueStageEvent(lane, trigger, deps);
  return {
    escalated: true, trigger: trigger.trigger, model_choice: modelChoice, evidence: trigger.evidence,
    // The lane's terminal-red landing job ids, carried back to the settle so the
    // handoff can name them. The settle cannot recompute these (it holds no fix-request reader), so
    // the escalation — which already read them for T5 — is the one place they are known.
    landing_reds: terminalRedJobIds ? [...terminalRedJobIds].map(String).sort() : [],
    ...(outcome.ok ? {} : { model_switch_failed: modelChoice[MODEL_SWITCH_FAILED] }),
  };
}

/** The program's EM session (the escalation event's target), read from the program row when possible. */
function emSessionIdOf(lane, deps) {
  try {
    const { getProgram } = require('./store-read');
    const program = deps.db ? getProgram(deps.db, lane.programId) : null;
    if (program && program.emCtmSessionId) return String(program.emCtmSessionId);
  } catch (error) {
    // An unreadable program row resolves to no EM. The empty target is
    // NOT a `target_gone` row — lib/program/events.js#enqueue returns null (and writes NO row at all)
    // for an empty target (`if (!programId || !target) return null`), so the escalation event silently
    // vanishes. REPORT it here rather than let that loss pass unnamed; the caller still gets ''.
    console.error('[program-escalation] program row unreadable; escalation event not enqueued:', (error && error.message) || error);
    return '';
  }
  return '';
}

/**
 * The EM's OWN messages this lane's lead was never handed — the `lane.message` rows addressed to the
 * lane session that the delivery queue has not settled `delivered` (still pending, or settled
 * `target_gone`). A refusal says the lead has stalled and the model is the problem; a lead that never
 * received its work has not stalled at all, and switching its model would not fix anything, so the count
 * and the moment the wait began (`created_at_ms` of the OLDEST such row) are carried on the payload for
 * the renderer to say so.
 *
 * `null` when there is nothing undelivered, no readable handle, or no `program_events` table — "no
 * evidence", which leaves the sentence as it was. PURE apart from the one bounded read.
 * @param {object} lane the lane row (its `ctmSessionId` is the delivery target)
 * @param {{db?:object}} deps
 * @returns {{count:number, since:string|null}|null}
 */
function undeliveredLeadMessages(lane, deps) {
  const db = deps && deps.db;
  const target = lane && nonEmptyString(lane.ctmSessionId) ? String(lane.ctmSessionId) : '';
  if (!db || typeof db.prepare !== 'function' || !target) return null;
  const sql = `SELECT count(*) AS count, min(created_at_ms) AS since FROM program_events
      WHERE kind = 'lane.message'
        AND target_ctm_session_id = ?
        AND state <> 'delivered'`;
  try {
    const row = db.prepare(sql).get(target);
    const count = row && Number.isFinite(Number(row.count)) ? Math.trunc(Number(row.count)) : 0;
    if (count <= 0) return null;
    const sinceMs = row.since === null || row.since === undefined ? NaN : Number(row.since);
    return { count, since: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null };
  } catch (error) {
    const message = String((error && error.message) || error || '');
    if (/no such table/i.test(message)) {
      // expected: a database that never ran a program has no `program_events` — no evidence either way
      return null;
    }
    // REPORT: a real read fault is still "no evidence" (the refusal keeps its own sentence), but the
    // fault must be visible rather than silently turning into "the lane was silent".
    console.error('[program-escalation] undelivered lane-message read failed:', message);
    return null;
  }
}

/**
 * The same-model refusal payload — the same `lane.stage` shape a real escalation sends, with the reason that
 * says why nothing moved and the model the lane is already on (so the EM can see the "escalation" was
 * a no-op it should act on itself: pick a different model, or accept the current one).
 * @param {object} lane
 * @param {{trigger:string, evidence:object}} trigger
 * @param {string} [model]
 * @param {string|null} [episode]
 * @param {{count:number, since:string|null}|null} [undelivered] see `undeliveredLeadMessages`
 */
function sameModelPayload(lane, trigger, model = currentModelOf(lane), episode = null, undelivered = null) {
  return {
    reason: SAME_MODEL_REFUSAL,
    trigger: trigger.trigger,
    // The identity the renderer resolves, so the EM never reads
    // `lane : unknown`. `lane` is kept for back-compat (old readers, old rows already in queues).
    slug: lane.slug,
    ticket_id: lane.ticketId,
    lane: lane.slug,
    model,
    evidence: trigger.evidence,
    // The durable de-dup key — the trigger plus this lane's newest report identity.
    ...(episode ? { episode } : {}),
    // Only when there IS such a fault — an absent key is the ordinary refusal, so no reader has to
    // tell "zero undelivered" from "nobody looked".
    ...(undelivered ? { undelivered_messages: undelivered } : {}),
  };
}

/** The one reading of "the model this lane already runs"; `tl_default` when the
 * lane's choice names none, so the refusal is never reported with an empty model. */
function currentModelOf(lane) {
  const choice = lane && lane.modelChoice;
  return choice && nonEmptyString(choice.model) ? String(choice.model).trim() : 'tl_default';
}

/**
 * One `lane.stage`-style event to the EM: the router when wired, the store otherwise. `payloadOverride`
 * lets a caller with its own reason (the same-model refusal) use the ONE enqueue path.
 */
async function enqueueStageEvent(lane, trigger, deps, payloadOverride = null) {
  const payload = payloadOverride || {
    reason: 'economy_escalation',
    trigger: trigger.trigger,
    // Carry the identity the renderer resolves (never `lane : unknown`).
    slug: lane.slug,
    ticket_id: lane.ticketId,
    lane: lane.slug,
    model: 'tl_default',
    evidence: trigger.evidence,
  };
  try {
    if (deps.router && typeof deps.router.enqueue === 'function') {
      await deps.router.enqueue({ programId: lane.programId, target: emSessionIdOf(lane, deps), kind: 'lane.stage', payload });
      return;
    }
    if (typeof deps.mutate === 'function') {
      const at = nowMs(deps.now);
      await deps.mutate('programEventEnqueue', {
        programId: lane.programId,
        targetCtmSessionId: emSessionIdOf(lane, deps),
        kind: 'lane.stage',
        payloadJson: JSON.stringify(payload),
        nextRetryAtMs: at,
        createdAtMs: at,
      });
    }
  } catch (error) {
    // REPORT: the escalation itself already happened; a refused enqueue must not undo it.
    console.error('[program-escalation] escalation event enqueue failed:', (error && error.message) || error);
  }
}

function toIso(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}

/**
 * The landing root the fix-request read walks — `deps.landingRoot` when the caller wires
 * one, otherwise `<git common dir>/landing` of the lane's OWN repo, resolved through the repo's one
 * resolver (lib/landing/rewake-watch.js#landingRootFor) so the report boundary and the watchdog tick
 * read the SAME directory lib/program/events-wiring.js#readLandingJob already reads. Resolving it HERE
 * (not at each caller) is what keeps T5 live on BOTH production boundaries — the capped report route
 * (lib/api/programs/parts/02-handle-post.js#applyBoundarySafely) grows no line, and the watchdog bundle
 * may pass its own root over this.
 *
 * `undefined` when neither is available (no wired root, no lane repo): the fix-request read then sees
 * no directory and the escalation falls back to T1/T2/T3, exactly as a torn read does.
 * @returns {string|undefined}
 */
function landingRootOf(lane, deps = {}) {
  // The lane's OWN repository decides where its landing jobs and fix requests live; a caller-wired root
  // (the watchdog's CTM-root default) is only the fallback for a lane that carries no repoRoot.
  const cwd = lane && lane.repoRoot ? String(lane.repoRoot) : '';
  if (!cwd) return deps.landingRoot;
  try {
    const { landingRootFor } = require('../landing/rewake-watch');
    return landingRootFor(cwd);
  } catch (error) {
    // REPORT: an unreadable git dir leaves the boundary with no fix-request root; the escalation's own
    // T1/T2/T3 verdict is unaffected and the next boundary re-derives it.
    console.error('[program-escalation] landing root resolution failed:', (error && error.message) || error);
    return undefined;
  }
}

/**
 * The report-path hook: called ONCE after a report has been recorded. Reads the lane's newest reports
 * and the caller's landing-job reader, then applies the trigger (plus the T4/T5 and T7 lane-trial
 * inputs) at this boundary.
 *
 * The lane-trial inputs come from lib/lane-trial/escalation-inputs.js over the SAME core
 * handle this function already reads (`deps.db`); the fix-request reader and its terminal predicate are
 * the caller's to wire (`deps.readFixRequests` / `deps.isTerminalEscalation`), and the landing ROOT is
 * resolved here from the lane (`deps.landingRoot` overrides it) so T5 needs no new key at the capped
 * report route — see `landingRootOf`. Only an arm-B/final lane is ever handed non-empty inputs — an
 * arm-A lane is unchanged.
 * @returns {Promise<{escalated:boolean}>}
 */
async function escalateAfterReport({ ticketId, landingJobs, readLandingJob } = {}, deps = {}) {
  if (!deps.db || !ticketId) return { escalated: false, reason: 'no_lane' };
  const lane = getLane(deps.db, ticketId);
  if (!lane) return { escalated: false, reason: 'no_lane' };
  const { latestReports } = require('./store-read');
  const reports = latestReports(deps.db, ticketId, 5);
  const jobs = Array.isArray(landingJobs)
    ? landingJobs
    : (typeof readLandingJob === 'function'
      ? collectLaneJobs(lane, reports, readLandingJob)
      : []);
  // The lane-trial inputs, computed over the SAME core handle. Only an arm-B lane gets
  // anything but the empty answer, so an arm-A lane's boundary is byte-for-byte the earlier one.
  const { trialEscalationInputs } = require('../lane-trial/escalation-inputs');
  // A final-policy lane (`reviewPolicy:'final'`, or `'final2'`) ALSO
  // gets its T4 reviews, T5 red jobs and the T7 no-progress verdict. They are `undefined`/`null` for every
  // other lane (the reader returns the exact two-key shape), so a non-final lane's boundary stays
  // byte-for-byte the earlier one and T7 cannot fire.
  // `git`/`listLaneSessionIds`/`runReadPoolOp`/`getDbPath`/`usageLimitService` are
  // threaded so the final path reads the marker, HEAD, sessions, the usage pool and the limit episodes
  // through the SAME injected seams the settle uses.
  const { checkpointReviews, terminalRedJobIds, noProgress, reviewLevel, raisedFrom, raisedBy } = await trialEscalationInputs(
    { ticketId, landingJobs: jobs },
    {
      db: deps.db,
      // T5 lives on BOTH production boundaries (the report route and the watchdog tick) because the root
      // is resolved HERE from the lane when the caller wires none — see `landingRootOf`.
      landingRoot: landingRootOf(lane, deps),
      readFixRequests: deps.readFixRequests,
      isTerminalEscalation: deps.isTerminalEscalation,
      // The final-policy seam — all optional, all defaulted inside the reader.
      git: deps.git,
      readLaneMarker: deps.readLaneMarker,
      listLaneSessionIds: deps.listLaneSessionIds,
      runReadPoolOp: deps.runReadPoolOp,
      getDbPath: deps.getDbPath,
      readSessionsCallTimes: deps.readSessionsCallTimes,
      noProgressActiveMinutes: deps.noProgressActiveMinutes,
      usageLimitService: deps.usageLimitService,
      now: deps.now,
    },
  );
  return escalateAtBoundary(
    {
      lane, reports, landingJobs: jobs, stallCount: lane.stallCount,
      checkpointReviews, terminalRedJobIds, noProgress,
      // T8's inputs, `undefined` for every lane whose marker carries no
      // reviewLevel — and `raisedFrom` is what tells a RAISED L3 lane from one CREATED at L3.
      reviewLevel, raisedFrom, raisedBy,
    },
    deps,
  );
}

/** Every landing job id a lane's reports name, resolved through the injected reader. */
function collectLaneJobs(lane, reports, readLandingJob) {
  const jobs = [];
  if (typeof readLandingJob !== 'function') return jobs; // a caller with no landing reader has no job facts; never throw the whole ledger tick
  const seen = new Set();
  for (const report of reports) {
    const jobId = report && report.landingJobId;
    if (!jobId || seen.has(jobId)) continue;
    seen.add(jobId);
    const job = readLandingJob(jobId, lane);
    if (job) jobs.push(job);
  }
  return jobs;
}

/**
 * `program_lane_model`'s PENDING half: the EM's requested change is stored on the lane row (in
 * `model_choice.pending`, the one JSON column the store already owns) and applied at the NEXT report
 * boundary — never mid-turn.
 */
function pendingChoiceOf(lane) {
  const choice = lane && lane.modelChoice;
  return choice && typeof choice === 'object' && choice.pending && typeof choice.pending === 'object' ? choice.pending : null;
}

/**
 * The ONE report-boundary application (the trigger + `program_lane_model`):
 *   1. an EM-pending change is applied (and cleared);
 *   2. otherwise a lane that is NOT already on the TL default runs the escalation.
 * A lane already on the TL default never escalates (its verdict is still computed and logged once).
 * A missing/already-ended lane is a no-op.
 *
 * @param {{ticketId:string, landingJobs?:Array, readLandingJob?:Function}} input
 * @param {{db:object, mutate:Function, now?:Function, staffingDeps?:object, switchLeadModel?:Function,
 *          router?:object, delegateDefault?:object, routeHealth?:Function}} deps
 * @returns {Promise<{applied:boolean, escalated:boolean, reason?:string, model_choice?:object, trigger?:string}>}
 */
async function applyReportBoundary(input = {}, deps = {}) {
  const ticketId = String(input.ticketId || '').trim();
  if (!deps.db || !ticketId) return { applied: false, escalated: false, reason: 'no_lane' };
  const lane = getLane(deps.db, ticketId);
  if (!lane || lane.ended) return { applied: false, escalated: false, reason: 'lane_ended' };

  // PROGRAM-LEVEL CONVERGENCE first — the durable running-vs-recorded comparison that
  // survives a dropped in-memory request (see reconcileLaneModel). It writes only the lane row (never
  // the response shape), and is a no-op for a lane with no reader, a pending EM change, or a lead
  // already running its recorded choice.
  await reconcileLaneModel(lane, deps);

  const pending = pendingChoiceOf(lane);
  if (pending) {
    const applied = await applyPendingChoice(lane, pending, deps);
    if (applied.applied) return applied;
  }
  const escalated = await escalateAfterReport(
    { ticketId, landingJobs: input.landingJobs, readLandingJob: input.readLandingJob }, deps,
  );
  return { applied: false, ...escalated };
}

/** Resolve one pending EM change into a concrete choice, write it, and switch the session if needed. */
async function applyPendingChoice(lane, pending, deps) {
  const { recommendLaneModel } = require('./lane-model');
  const tier = String(pending.tier || '').trim();
  let choice;
  try {
    choice = await recommendLaneModel({
      harness: lane.harness,
      laneClass: lane.laneClass,
      scopePaths: pending.scopePaths || [],
      protectedPaths: pending.protectedPaths || [],
      rulings: pending.rulings || [],
      // The ticket and the needs/rules the EM's request recorded
      // ride through, so the boundary re-evaluates with the SAME evidence the request carried — a
      // need-keyed rule matches only a declared need, and a ticket-scoped stated rule matches this lane.
      ticketId: lane.ticketId,
      needs: Array.isArray(pending.needs) ? pending.needs : [],
      rules: pending.rules,
      // lane-model.js wants the resolved {model, route}; the injected dep is a resolver (as lane-create calls it).
      delegateDefault: typeof deps.delegateDefault === 'function' ? deps.delegateDefault(lane.harness) : (deps.delegateDefault || null),
      routeHealth: deps.routeHealth,
      modelTier: tier,
      overrideReason: pending.reason,
    }, deps.staffingDeps || {});
  } catch (error) {
    // REPORT: a pending change that can no longer be satisfied (the TL default was unset since, or
    // the lane's class changed) is dropped with its reason; the report itself is already recorded.
    console.error('[program-escalation] pending model change refused:', (error && error.message) || error);
    return { applied: false, escalated: false, reason: error instanceof ProgramError ? error.code : 'pending_refused' };
  }
  const reason = tier === 'default' ? String(pending.reason || 'em_override') : choice.reason;
  const modelChoice = { ...choice, reason, source: tier === 'default' ? 'em_override' : choice.source };
  // Request the switch and fold its outcome into the ONE row write below. A refused switch is
  // recorded (`model_switch_failed`), never silently "applied" — the early-return that compared the new
  // choice against the lane ROW escalation had already rewritten is gone. The guard replaces it with the
  // comparison that cannot lie: skip only when the lead process is KNOWN to already run the resolved
  // model+route, so an `em_override` matching reality does not churn a relaunch, while an unknown or
  // differing running model is still requested (the service no-ops a true same-model pick).
  const outcome = switchNeeded(lane, modelChoice, deps)
    ? await requestLeadSwitch(lane, modelChoice, deps)
    : { ok: true, skipped: true };
  if (!outcome.ok) {
    modelChoice[MODEL_SWITCH_FAILED] = { reason: outcome.reason, at: toIso(deps.now), attempts: 1 };
    console.error(`[program-escalation] pending model change switch failed for lane ${lane && lane.slug}: ${outcome.reason}`);
  }
  if (typeof deps.mutate === 'function') {
    await deps.mutate('programLaneUpdate', {
      ticketId: lane.ticketId, modelChoiceJson: JSON.stringify(modelChoice), updatedAt: toIso(deps.now),
    });
  }
  // Same asynchronous settle gap as escalateAtBoundary: an accepted em_override
  // that later fails must leave the retry marker behind, not just this boundary's return value.
  observeAcceptedSwitch(lane, modelChoice, outcome, deps);
  return {
    applied: true, escalated: false, model_choice: modelChoice,
    ...(outcome.ok ? {} : { model_switch_failed: modelChoice[MODEL_SWITCH_FAILED] }),
  };
}

/**
 * The ONE lead-model switch request. Callers are the report path, whose report is
 * already committed, so this NEVER throws. A throw, a result with `ok === false`, or a numeric
 * `status >= 400` is a FAILURE — the production dep (lib/program/economy-wiring.js#switchLeadSessionModel)
 * never throws, it returns `{ok:false, error}` (or the service's `{ok:false, status, code}` refusal), so
 * a throw-only catch silently dropped every refusal. The service's own no-op answer for a same-model
 * request is `{ok:true}`-shaped and therefore success.
 *
 * @param {{ctmSessionId?:string, modelChoice?:object}} lane
 * @param {{model?:string, route?:string|null, effort?:string|null, reason?:string}} choice
 * @param {{switchLeadModel?:Function, now?:Function}} deps
 * @returns {Promise<{ok:true, skipped?:true, result?:object}|{ok:false, reason:string, result?:object}>}
 */
async function requestLeadSwitch(lane, choice, deps = {}) {
  if (typeof deps.switchLeadModel !== 'function' || !lane || !lane.ctmSessionId) {
    // No switch surface wired (a unit caller, or a lane with no session): nothing to request and
    // nothing to record as failed — the caller's choice is still the truth of what it should run.
    return { ok: true, skipped: true };
  }
  let result;
  try {
    result = await deps.switchLeadModel({
      sessionId: lane.ctmSessionId,
      model: choice.model,
      route: choice.route,
      effort: choice.effort,
      reason: choice.reason,
    });
  } catch (error) {
    // HANDLE: a thrown switch is a failure verdict, reported to the caller (which records it), never
    // rethrown onto the report path.
    return { ok: false, reason: errorText(error) };
  }
  if (result && typeof result === 'object') {
    const status = Number(result.status);
    if (result.ok === false || (Number.isFinite(status) && status >= 400)) {
      return { ok: false, reason: String(result.error || result.code || result.reason || 'switch_refused'), result };
    }
  }
  return { ok: true, result: result && typeof result === 'object' ? result : undefined };
}

/** The `{reason, at, attempts}` a recorded choice carries when its switch failed, or `null`. */
function switchFailedOf(modelChoice) {
  const choice = modelChoice && typeof modelChoice === 'object' ? modelChoice : null;
  const failed = choice ? choice[MODEL_SWITCH_FAILED] : null;
  return failed && typeof failed === 'object' ? failed : null;
}

/**
 * Retry a lane whose recorded choice carries `model_switch_failed`, at the report
 * boundary. Bounded by {@link MAX_SWITCH_ATTEMPTS}: past the bound it records nothing more and reports the
 * standing failure (the choice keeps the marker, so the board still shows it) — never an unbounded relaunch
 * loop. A lane with no marker, or no switch surface, is a no-op `null`/`{retried:false}`.
 *
 * @returns {Promise<null|{retried:boolean, lane:object, ok?:boolean, reason?:string, attempts?:number}>}
 *   `lane` is the input lane with its `modelChoice` updated to what was WRITTEN (so the caller's own guard
 *   reads the fresh state); `null` when there was no failure to retry.
 */
async function retryFailedSwitch(lane, deps = {}) {
  const choice = lane && lane.modelChoice;
  const failed = switchFailedOf(choice);
  if (!failed) return null;
  const attempts = Number.isFinite(Number(failed.attempts)) && Number(failed.attempts) > 0
    ? Math.trunc(Number(failed.attempts)) : 1;
  if (attempts >= MAX_SWITCH_ATTEMPTS) {
    return { retried: false, lane, ok: false, reason: String(failed.reason || 'switch_failed'), attempts };
  }
  const outcome = await requestLeadSwitch(lane, choice, deps);
  const nextChoice = { ...choice };
  if (outcome.ok) delete nextChoice[MODEL_SWITCH_FAILED];
  else nextChoice[MODEL_SWITCH_FAILED] = { reason: outcome.reason, at: toIso(deps.now), attempts: attempts + 1 };
  if (typeof deps.mutate === 'function') {
    await deps.mutate('programLaneUpdate', {
      ticketId: lane.ticketId, modelChoiceJson: JSON.stringify(nextChoice), updatedAt: toIso(deps.now),
    });
  }
  return {
    retried: true, lane: { ...lane, modelChoice: nextChoice }, ok: outcome.ok,
    reason: outcome.ok ? undefined : outcome.reason, attempts: outcome.ok ? attempts : attempts + 1,
  };
}

/**
 * Does the lane row still record the choice this switch was requested for?
 * The asynchronous write-back below runs LONG after its boundary returned, so a newer escalation or EM
 * override may already own the row: only the exact target (model + route + source) may be stamped.
 */
function sameRecordedTarget(recorded, choice) {
  if (!recorded || typeof recorded !== 'object' || !choice || typeof choice !== 'object') return false;
  const modelOf = (value) => (nonEmptyString(value.model) ? String(value.model).trim() : '');
  const routeOf = (value) => (value.route == null || value.route === '' ? null : String(value.route));
  return modelOf(recorded) === modelOf(choice)
    && routeOf(recorded) === routeOf(choice)
    && String(recorded.source || '') === String(choice.source || '');
}

/**
 * The DURABLE write-back: an switch the program REQUESTED and the service
 * ACCEPTED finishes LATER, inside the service — the boundary that requested it has long returned. The
 * failure mode: a switch the service ACCEPTED can fail later (`relaunch_failed`) with nothing ever
 * written back, so the next boundary reads the recorded TARGET (= the TL default), refuses
 * `escalation_target_same_model`, and the lane stays on the old model.
 *
 * This writes the very marker `retryFailedSwitch` reads (`{reason, at, attempts}`, bounded by
 * {@link MAX_SWITCH_ATTEMPTS}), through the program store's own `programLaneUpdate` — never raw SQL —
 * so the EXISTING bounded retry re-arms itself at the next boundary. Best effort: a mutator that is
 * unwired (a pure reader) or a row a newer choice now owns is a silent no-op; the level-triggered
 * boundary and idle tick still converge such a lane.
 *
 * @returns {Promise<void>}
 */
async function recordAsyncSwitchFailure(lane, choice, terminal, deps = {}) {
  if (typeof deps.mutate !== 'function' || !lane || !lane.ticketId) return;
  let recorded = lane.modelChoice;
  try {
    const fresh = deps.db ? getLane(deps.db, lane.ticketId) : null;
    if (fresh) recorded = fresh.modelChoice;
  } catch (error) {
    // REPORT: an unreadable row is not proof the choice changed; fall back to the lane we were handed.
    console.error('[program-escalation] async switch write-back lane read failed:', (error && error.message) || error);
  }
  if (!sameRecordedTarget(recorded, choice)) return; // a newer choice owns the row — never stamp it
  const failed = switchFailedOf(recorded);
  const attempts = failed && Number(failed.attempts) > 0 ? Math.trunc(Number(failed.attempts)) : 1;
  const nextChoice = {
    ...recorded,
    [MODEL_SWITCH_FAILED]: { reason: String(terminal.reason || 'switch_failed'), at: toIso(deps.now), attempts },
  };
  await deps.mutate('programLaneUpdate', {
    ticketId: lane.ticketId, modelChoiceJson: JSON.stringify(nextChoice), updatedAt: toIso(deps.now),
  });
}

/**
 * Attach the durable write-back to an ACCEPTED switch. The production dep
 * (lib/program/economy-wiring.js#switchLeadSessionModel) resolves an accepted in-flight request with a
 * non-blocking `settled` promise (the switch service's own `settled()`/`get()` pair); when it reports
 * `failed`, {@link recordAsyncSwitchFailure} stamps the lane row. Never rejects, never blocks the
 * caller, and is a no-op for a synchronous refusal / a request the service already reports terminal.
 */
function observeAcceptedSwitch(lane, choice, outcome, deps = {}) {
  const settled = outcome && outcome.ok && outcome.result && outcome.result.settled;
  if (!settled || typeof settled.then !== 'function') return;
  Promise.resolve(settled).then((terminal) => {
    if (!terminal || String(terminal.state) !== 'failed') return undefined;
    return recordAsyncSwitchFailure(lane, choice, terminal, deps);
  }).catch((error) => {
    // REPORT: the write-back is best effort — the next boundary/tick re-derives the same fact.
    console.error(`[program-escalation] async switch settle write-back failed for lane ${lane && lane.slug}:`, (error && error.message) || error);
  });
}

// How long a RECORDED choice may sit unreconciled before the lane is
// reported stuck. The service's registry is in-memory, so a request the process dropped (a restart) is
// invisible from the lane row; a `switch_requested_at` older than this with `leadSwitchPending` still
// true is the one durable hint that a queued request never fired.
const SWITCH_STUCK_AFTER_MS = 15 * 60 * 1000;
// How many reconciliation-initiated requests one recorded choice gets. A request that "succeeds" while
// the launch reader still reads the old model (a pin one launch behind) must not relaunch the lead on
// every tick: after this many it is recorded as `switch_not_applied` and left for the EM.
const RECONCILE_MAX_ATTEMPTS = 3;

/**
 * Only a choice CHANGED after the lane launched is reconciled: an escalation, an EM override, or a
 * choice already carrying a request/failure stamp. A lane launched WITH its choice is trusted, so a
 * session pin that lags the lane's `--model` launch can never relaunch a healthy lane.
 */
function changedAfterLaunch(choice) {
  return choice.source === 'escalation' || choice.source === 'em_override'
    || nonEmptyString(choice.switch_requested_at) || Boolean(switchFailedOf(choice));
}

/** The choice's route, normalised (`''`/absent → `null`, the "explicitly native" reading). */
function modelRouteOf(source) {
  const route = source && source.route;
  return route == null || route === '' ? null : String(route);
}

/** Does the model/route a process was LAUNCHED with equal the lane's RECORDED choice? */
function sameRunningChoice(running, choice) {
  if (!running || !choice) return false;
  const runningModel = nonEmptyString(running.model) ? String(running.model).trim() : '';
  const choiceModel = nonEmptyString(choice.model) ? String(choice.model).trim() : '';
  if (!runningModel || !choiceModel || runningModel !== choiceModel) return false;
  return modelRouteOf(running) === modelRouteOf(choice);
}

/** The model the lane's lead process runs, through the injected reader — `null` when unreadable. */
function runningModelOf(lane, deps) {
  if (typeof deps.leadRunningModel !== 'function' || !lane || !lane.ctmSessionId) return null;
  try { return deps.leadRunningModel(lane.ctmSessionId) || null; }
  catch {
    // expected: an unreadable store is "unknown", never a guess — the caller then requests as it did
    // rather than comparing against a model it invented.
    return null;
  }
}

/** Is a switch already outstanding for this lane's session? `false` when no reader is wired. */
function switchPendingOf(lane, deps) {
  if (typeof deps.leadSwitchPending !== 'function' || !lane || !lane.ctmSessionId) return false;
  try { return deps.leadSwitchPending(lane.ctmSessionId) === true; }
  catch {
    // expected: an unreadable registry is "not pending" — the request below is the safe direction.
    return false;
  }
}

/**
 * Should THIS boundary request the switch for `choice`? `false` only when the lead process is
 * KNOWN to already run the exact model+route (nothing to switch to), or when the switch service already
 * has a request outstanding for this session (a second one mid-flight is refused and would read as a
 * failure). An UNKNOWN running model is `true` — the earlier request, never a guess that strands a lane.
 */
function switchNeeded(lane, choice, deps = {}) {
  const running = runningModelOf(lane, deps);
  if (running && sameRunningChoice(running, choice)) return false;
  return !switchPendingOf(lane, deps);
}

/**
 * The one row write a reconciliation makes, through the same `programLaneUpdate` the rest of this
 * module uses. Only writes when a `mutate` is wired (a pure reader stays pure).
 */
async function writeModelChoice(lane, nextChoice, deps) {
  if (typeof deps.mutate === 'function') {
    await deps.mutate('programLaneUpdate', {
      ticketId: lane.ticketId, modelChoiceJson: JSON.stringify(nextChoice), updatedAt: toIso(deps.now),
    });
  }
}

/**
 * PROGRAM-LEVEL CONVERGENCE — is the model the lane's lead process
 * actually RUNS the model its `model_choice` RECORDS? The service's request registry is in-memory, so a
 * queued request that a restart dropped is invisible from the lane row; this compares two DURABLE
 * readers instead — `deps
 * .leadRunningModel` (the launch model/route the process was started with) and `deps.leadSwitchPending`
 * (the service's own `hasPendingSwitch`) — and re-requests when they diverge. Called at the top of
 * `applyReportBoundary` and, through the watchdog tick, at the idle point.
 *
 *   * choice has no model, or the lane ended — nothing to reconcile.
 *   * a PENDING EM change — left to {@link applyPendingChoice}, which owns that path.
 *   * running UNKNOWN (no reader, or nothing readable) — never a guess; the boundary's own escalation
 *     path still requests (the earlier behaviour), so such a lane is not stranded.
 *   * running == choice — clear `model_switch_failed` / `switch_requested_at` if present (one write,
 *     only when something actually changes), so a settled switch stops showing as failed.
 *   * running != choice, nothing pending — request the switch and stamp `switch_requested_at`.
 *   * running != choice, a request pending past {@link SWITCH_STUCK_AFTER_MS} — record
 *     `model_switch_failed {reason:'switch_stuck_queued'}` so a never-firing request is visible. No
 *     re-request while pending.
 *
 * @param {{ticketId?:string, ctmSessionId?:string|null, ended?:object|null, modelChoice?:object}} lane
 * @param {{mutate?:Function, now?:Function, switchLeadModel?:Function, leadRunningModel?:Function,
 *          leadSwitchPending?:Function}} deps
 * @returns {Promise<{reconciled:boolean, reason:string, model_switch_failed?:object}>}
 */
async function reconcileLaneModel(lane, deps = {}) {
  const choice = lane && lane.modelChoice;
  if (!lane || lane.ended || !choice || typeof choice !== 'object' || !nonEmptyString(choice.model)) {
    return { reconciled: false, reason: 'no_choice' };
  }
  if (pendingChoiceOf(lane)) {
    // The EM's change owns the next switch; applyPendingChoice compares the SAME running-vs-choice and
    // would otherwise fight this reconciliation over the row.
    return { reconciled: false, reason: 'pending_change' };
  }
  if (!changedAfterLaunch(choice)) return { reconciled: false, reason: 'launch_choice' };
  const running = runningModelOf(lane, deps);
  if (!running) return { reconciled: false, reason: 'running_unknown' };
  if (sameRunningChoice(running, choice)) {
    const failed = switchFailedOf(choice);
    const requestedAt = nonEmptyString(choice.switch_requested_at) ? choice.switch_requested_at : null;
    if (!failed && !requestedAt) return { reconciled: false, reason: 'in_sync' };
    const nextChoice = { ...choice };
    delete nextChoice[MODEL_SWITCH_FAILED];
    delete nextChoice.switch_requested_at;
    delete nextChoice.switch_attempts;
    await writeModelChoice(lane, nextChoice, deps);
    return { reconciled: true, reason: 'in_sync_cleared' };
  }
  if (switchPendingOf(lane, deps)) {
    // A request is outstanding. Only a request that has been unapplied past the stuck window is news.
    const requestedAt = nonEmptyString(choice.switch_requested_at) ? choice.switch_requested_at : null;
    const failed = switchFailedOf(choice);
    const stuckFor = requestedAt ? nowMs(deps.now) - Date.parse(requestedAt) : 0;
    if (requestedAt && Number.isFinite(stuckFor) && stuckFor > SWITCH_STUCK_AFTER_MS
        && (!failed || failed.reason !== 'switch_stuck_queued')) {
      const nextChoice = {
        ...choice,
        [MODEL_SWITCH_FAILED]: {
          reason: 'switch_stuck_queued', at: toIso(deps.now),
          attempts: failed && Number(failed.attempts) > 0 ? Math.trunc(Number(failed.attempts)) : 1,
        },
      };
      await writeModelChoice(lane, nextChoice, deps);
      return { reconciled: true, reason: 'switch_stuck_queued', model_switch_failed: nextChoice[MODEL_SWITCH_FAILED] };
    }
    return { reconciled: false, reason: 'switch_pending' };
  }
  // running is known and differs, nothing pending: request, and stamp the request so a later process
  // (or the stuck check above) can tell how long it has been outstanding.
  const attempts = Number(choice.switch_attempts) > 0 ? Math.trunc(Number(choice.switch_attempts)) : 0;
  if (attempts >= RECONCILE_MAX_ATTEMPTS) {
    const failed = switchFailedOf(choice);
    if (failed && failed.reason === 'switch_not_applied') return { reconciled: false, reason: 'switch_not_applied' };
    const nextChoice = { ...choice, [MODEL_SWITCH_FAILED]: { reason: 'switch_not_applied', at: toIso(deps.now), attempts } };
    await writeModelChoice(lane, nextChoice, deps);
    return { reconciled: true, reason: 'switch_not_applied', model_switch_failed: nextChoice[MODEL_SWITCH_FAILED] };
  }
  const outcome = await requestLeadSwitch(lane, choice, deps);
  const nextChoice = { ...choice, switch_requested_at: toIso(deps.now), switch_attempts: attempts + 1 };
  if (!outcome.ok) {
    nextChoice[MODEL_SWITCH_FAILED] = { reason: outcome.reason, at: toIso(deps.now), attempts: 1 };
  } else {
    delete nextChoice[MODEL_SWITCH_FAILED];
  }
  await writeModelChoice(lane, nextChoice, deps);
  // A reconcile-time request settles asynchronously too; stamp the retry
  // marker if it later fails, so the NEXT tick's retryFailedSwitch re-arms instead of the lane sitting
  // silently divergent.
  observeAcceptedSwitch(lane, nextChoice, outcome, deps);
  return {
    reconciled: true, reason: outcome.ok ? 'switch_requested' : 'switch_failed',
    ...(outcome.ok ? {} : { model_switch_failed: nextChoice[MODEL_SWITCH_FAILED] }),
  };
}

/** The `{reason, at}` shape a failed switch never leaves as a bare string. */
function errorText(error) {
  const message = (error && (error.code || error.message)) || error;
  return String(message == null ? 'switch_failed' : message).slice(0, 200);
}

module.exports = {
  escalationTrigger, escalateAtBoundary, escalateAfterReport, applyReportBoundary, applyPendingChoice,
  isEconomyLane, isOnTlDefault, isOnTlModel, pendingChoiceOf, collectLaneJobs,
  // The ONE switch request, its failure reader, and the boundary retry.
  requestLeadSwitch, switchFailedOf, retryFailedSwitch,
  // The program-level running-vs-choice convergence and its request guard.
  reconcileLaneModel, switchNeeded, sameRunningChoice,
  // The asynchronous write-back an ACCEPTED-but-later-failed switch leaves behind.
  observeAcceptedSwitch, recordAsyncSwitchFailure, sameRecordedTarget,
  FAILING_STATES, STALL_ESCALATE_AT, SAME_MODEL_REFUSAL, MODEL_SWITCH_FAILED, MAX_SWITCH_ATTEMPTS,
  SWITCH_STUCK_AFTER_MS,
  // T8's trigger id and its evidence reason.
  SCENARIO_RAISED_TRIGGER, SCENARIO_RAISED_REASON,
};
