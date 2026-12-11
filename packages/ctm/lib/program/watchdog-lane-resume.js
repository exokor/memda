'use strict';

// The LEVEL-TRIGGERED lane-resume step — one step in the 60 s watchdog tick.
//
// WHY LEVEL-TRIGGERED. The evidence pass found the in-flight-only
// resume lost lanes whose turn had already closed at shutdown, and requires an idle lane to exist
// so a delivery can reach it. So every tick, after `bootRestoreSettled()`, CTM reconciles the DESIRED
// state ("every non-ended, local, un-adopted lane has a live session") against the OBSERVED state
// (`livenessFor`), and resumes the ones that read `absent|parked|deferred` — never an edge.
//
// THE RESUME IS THE EM'S OWN PRIMITIVE. `resumeLane` is `lib/program/lane-resume-core.js#resumeLaneCore`,
// the exact body `program_lane_resume` runs, called with actor `system:lane-survival`. This step
// owns only the FILTER (which lanes), the CAP and the NUDGE.
//
// CAP. At most `LANE_AUTO_RESUME_MAX` (=3) automatic resumes per lane in any `LANE_AUTO_RESUME_WINDOW_MS`
// (=60 min). Past the cap the lane is left as it is; its id is recorded in `cappedLanes`, which the
// ledger reads to emit `lane_gone`. A cap is logged ONCE, not once per tick.
//
// The module is deps-injected and NEVER THROWS: one unresumable lane must not cost the rest of the tick.

const { boolFlag } = require('../env-flags');
const { isAdoptedLane } = require('./lane-close');
// "is this lane one placement LAUNCHED on another machine" — the one predicate that
// separates a remote lane the home must ask (`lane_control liveness`) from an adopted one it must not.
const { isLaunchedRemote } = require('./lane-remote-lifecycle');

/** The most automatic resumes in one window. */
const LANE_AUTO_RESUME_MAX = 3;
/** The window those resumes are counted over (60 min). */
const LANE_AUTO_RESUME_WINDOW_MS = 3_600_000;
/** The actor name (mirrors lane-resume-core.js's export; spelled here so this module is standalone). */
const LANE_RESUME_ACTOR = 'system:lane-survival';

/** The liveness states the step resumes. `live`/`blocked` are left alone. */
const RESUMABLE_STATES = Object.freeze(['absent', 'parked', 'deferred']);

/**
 * The resume nudge text — the ONE spelling, so a lane woken after a restart is told exactly
 * what happened. `summary` is bounded to 300 chars (a fixed bound).
 * @param {{at:string, cause:string, slug:string, stage:string, state:string, summary:string}} f
 * @returns {string}
 */
function laneResumeNudgeText(f = {}) {
  const at = String(f.at == null ? '' : f.at);
  const cause = String(f.cause == null ? '' : f.cause);
  const slug = String(f.slug == null ? '' : f.slug);
  const stage = String(f.stage == null || f.stage === '' ? 'unknown' : f.stage);
  const state = String(f.state == null || f.state === '' ? 'unknown' : f.state);
  const summary = String(f.summary == null ? '' : f.summary).slice(0, 300);
  return `CTM on this machine restarted at ${at} (${cause}). Your lane ${slug} was ${stage}. `
    + `Your last report: ${state} — ${summary}. Continue from where you stopped; `
    + 'report with program_report when your stage changes.';
}

/** A lane is LOCAL when its `machine_id` is empty or canonically this box. */
function isLocalLane(lane, canonicalMachineId) {
  const machine = lane && lane.machineId ? String(lane.machineId) : '';
  if (!machine) return true;
  return Boolean(canonicalMachineId) && machine === String(canonicalMachineId);
}

/** Whether a lane wants the nudge: its turn was open at shutdown, or its last report is `progress`. */
function laneWantsNudge(lane, latestReport) {
  const inFlight = Array.isArray(lane && lane.__inFlightIds) ? lane.__inFlightIds : null;
  if (inFlight && inFlight.includes(String(lane.ctmSessionId || ''))) return true;
  return Boolean(latestReport) && String(latestReport.state || '') === 'progress';
}

/**
 * @param {object} deps
 * @param {Function} deps.listLiveLanes () => lane[] | Promise<lane[]> — every NON-ENDED lane (the caller
 *   owns the store walk; this step never guesses a program list).
 * @param {Function} deps.livenessFor (sessionId) => {state} — lib/program/lane-liveness.js.
 * @param {Function} deps.resumeLane (lane, {actor}) => Promise<result> — the ONE core
 *   (lib/program/lane-resume-core.js#resumeLaneCore).
 * @param {object} [deps.store] {latestReports(ticketId, n)} — for the nudge's last report.
 * @param {Function} [deps.now] () => ms.
 * @param {Function} [deps.log] (line) => void.
 * @param {Function} [deps.bootRestoreSettled] () => boolean — nothing runs before it is true.
 * @param {object} [deps.bootCause] the boot row's `startedBecause` (names the cause in the nudge).
 * @param {string} [deps.bootAt] human `at` for the nudge.
 * @param {string|Function} [deps.canonicalMachineId] this box's canonical id (local test).
 * @param {string[]} [deps.inFlightIds] sessions whose turn was open at shutdown (clean-shutdown marker).
 * @param {Function} [deps.submitPrompt] ({sessionId, text, clientMessageId}) — delivers the nudge.
 * @param {Function} [deps.stageFor] (lane) => string — the lane's stage for the nudge text.
 * @param {object} [deps.flags] {boolFlag} — injectable for tests; defaults to lib/env-flags.
 * @param {Function} [deps.listRemoteClaims] () => lane[] — the BOX's second source. The
 *   active `program_member_claims` with `origin='launched'`, already shaped as lane stubs
 *   (`{ticketId, ctmSessionId, programId, machineId:''}`) so the same resume core and cap apply.
 * @param {Function} [deps.remoteLivenessTick] (lanes, ctx) => summary — the HOME's liveness ask,
 *   lib/program/lane-remote-lifecycle.js#remoteLaneLivenessTick ("one per launched remote lane per tick").
 * @param {object} [deps.remoteCtx] the ctx that tick needs (`{db, mutate, now, deps:{sendToMachine,…}}`).
 * @param {number} [deps.maxResumes] / [deps.windowMs] — injectable (tests).
 */
function createLaneResumeStep(deps = {}) {
  const { listLiveLanes, livenessFor, resumeLane, store } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const bootRestoreSettled = typeof deps.bootRestoreSettled === 'function' ? deps.bootRestoreSettled : () => true;
  const flags = deps.flags && typeof deps.flags.boolFlag === 'function' ? deps.flags : { boolFlag };
  const maxResumes = Number.isFinite(Number(deps.maxResumes)) ? Number(deps.maxResumes) : LANE_AUTO_RESUME_MAX;
  const windowMs = Number.isFinite(Number(deps.windowMs)) ? Number(deps.windowMs) : LANE_AUTO_RESUME_WINDOW_MS;
  const machineIdOf = typeof deps.canonicalMachineId === 'function'
    ? deps.canonicalMachineId
    : () => deps.canonicalMachineId || '';
  const inFlightIds = Array.isArray(deps.inFlightIds)
    ? deps.inFlightIds.map((id) => String(id))
    : (deps.bootMarker && Array.isArray(deps.bootMarker.inFlight)
      ? deps.bootMarker.inFlight.map((e) => String(e && e.id)).filter(Boolean)
      : []);

  // Module-per-process state: counts per lane; the nudge is once per boot; the cap logs once.
  const attempts = new Map(); // ticketId -> number[] (ms, ascending, within the window)
  const capped = new Map(); // ticketId -> true while the lane is over the cap
  const nudgedThisBoot = new Set();
  const capLogged = new Set();

  /** Reads this to emit `lane_gone`: the lanes currently past the cap. */
  function cappedLanes() {
    return [...capped.keys()];
  }

  function withinWindow(times, at) {
    return (Array.isArray(times) ? times : []).filter((t) => Number.isFinite(t) && at - t < windowMs);
  }

  function reportOf(lane) {
    if (!store || typeof store.latestReports !== 'function') return null;
    try {
      const rows = store.latestReports(lane.ticketId, 1);
      return Array.isArray(rows) && rows.length ? rows[0] : null;
    } catch (error) {
      // REPORT: a report read that throws must not cost the lane its resume — the nudge degrades, the
      // resume does not.
      log(`[lane-resume] report read failed for ${lane.ticketId}: ${(error && error.message) || error}`);
      return null;
    }
  }

  function causeText() {
    const cause = deps.bootCause;
    if (!cause) return 'unknown';
    if (typeof cause === 'string') return cause;
    return String(cause.kind || cause.reason || 'unknown');
  }

  async function runNudge(lane, report) {
    if (typeof deps.submitPrompt !== 'function') {
      log(`[lane-resume] nudge for ${lane.ticketId} not delivered: no submitPrompt wired`);
      return false;
    }
    let stage = String((report && report.state) || '');
    if (typeof deps.stageFor === 'function') {
      try { stage = String(deps.stageFor(lane) || ''); }
      catch (error) {
        // REPORT: a stage read that throws degrades the nudge TEXT only; the nudge still goes out.
        log(`[lane-resume] stage read failed for ${lane.ticketId}: ${(error && error.message) || error}`);
      }
    }
    const text = laneResumeNudgeText({
      at: deps.bootAt || new Date(now()).toISOString(),
      cause: causeText(),
      slug: lane.slug,
      stage,
      state: report ? report.state : '',
      summary: report ? report.summary : '',
    });
    try {
      await deps.submitPrompt({ sessionId: String(lane.ctmSessionId || ''), text, clientMessageId: `lane-resume-${lane.ticketId}-${now()}` });
      return true;
    } catch (error) {
      // REPORT: a nudge that throws is logged, never allowed to abort the tick.
      log(`[lane-resume] nudge to ${lane.ticketId} failed: ${(error && error.message) || error}`);
      return false;
    }
  }

  /**
   * One level-triggered pass.
   * @param {number} [at] injected clock (ms).
   * @returns {Promise<{ran:boolean, reason?:string, resumed:string[], nudged:string[], capped:string[], skipped:string[], pending:boolean}>}
   */
  async function run(at = now()) {
    const outcome = { ran: false, resumed: [], nudged: [], capped: [], skipped: [], pending: false, remote: null };
    if (flags.boolFlag('CTM_LANE_AUTO_RESUME', true) === false) {
      outcome.reason = 'flag_off';
      return outcome;
    }
    if (!bootRestoreSettled()) {
      // A lane not in the map before settle is PENDING, never gone — so nothing is resumed yet.
      outcome.reason = 'boot_restore_pending';
      outcome.pending = true;
      return outcome;
    }
    outcome.ran = true;
    if (typeof listLiveLanes !== 'function' || typeof resumeLane !== 'function') {
      outcome.reason = 'unwired';
      return outcome;
    }
    let lanes = [];
    try {
      lanes = (await listLiveLanes()) || [];
    } catch (error) {
      // REPORT: a store walk that throws is the tick's problem, not a lane's; nothing is resumed.
      log(`[lane-resume] lane list failed: ${(error && error.message) || error}`);
      outcome.reason = 'list_failed';
      return outcome;
    }
    // The BOX's second source. On a machine that HOLDS another program's launched
    // lanes, the active claims with `origin='launched'` ARE lanes whose session lives here — the same
    // resume core, the same cap, the same actor. They are appended to the home's own lane list so
    // the loop below needs no second copy of the filter/cap/nudge logic.
    if (typeof deps.listRemoteClaims === 'function') {
      try {
        lanes = lanes.concat((await deps.listRemoteClaims()) || []);
      } catch (error) {
        // REPORT: one source that throws must not cost the other its tick.
        log(`[lane-resume] remote claim list failed: ${(error && error.message) || error}`);
      }
    }
    const remoteLanes = [];
    for (const lane of lanes) {
      if (!lane || lane.ended) continue; // non-ended only
      let liveness = null;
      try {
        // The filter and the liveness read touch the caller's DB-backed surfaces; the module's contract
        // is that ONE lane's failure never costs the rest of the tick, so an unreadable liveness skips
        // that lane (never resumes it on a guess) rather than rejecting the whole pass.
        if (!isLocalLane(lane, machineIdOf())) {
          // Local only for RESUME. A LAUNCHED remote lane is not silently dropped any more:
          // its box is asked for one liveness (≤ 1/min/lane), so an unreachable box reads `unknown`.
          if (isLaunchedRemote(lane)) remoteLanes.push(lane);
          outcome.skipped.push(lane.ticketId);
          continue;
        }
        if (isAdoptedLane(lane)) { outcome.skipped.push(lane.ticketId); continue; } // Not adopted
        liveness = typeof livenessFor === 'function' ? livenessFor(lane.ctmSessionId) : null;
      } catch (error) {
        log(`[lane-resume] filter/liveness failed for ${lane && lane.ticketId}: ${(error && error.message) || error}`);
        continue;
      }
      const state = liveness && liveness.state ? String(liveness.state) : 'live';
      if (!RESUMABLE_STATES.includes(state)) continue; // a live/blocked lane is left alone
      const ticketId = String(lane.ticketId);
      const times = withinWindow(attempts.get(ticketId), at);
      if (times.length >= maxResumes) {
        // Past the cap the lane is left as it is (`lane_gone` fires elsewhere). Recorded, logged once.
        capped.set(ticketId, true);
        outcome.capped.push(ticketId);
        if (!capLogged.has(ticketId)) {
          capLogged.add(ticketId);
          log(`[lane-resume] ${ticketId} capped: ${times.length} auto-resumes within ${Math.round(windowMs / 60000)} min`);
        }
        continue;
      }
      capped.delete(ticketId);
      times.push(at);
      attempts.set(ticketId, times);
      let result = null;
      try {
        result = await resumeLane(lane, { actor: LANE_RESUME_ACTOR });
      } catch (error) {
        // REPORT: the core never throws by contract; a throw here is still one lane's failure, not the
        // tick's — logged and skipped.
        log(`[lane-resume] resume of ${ticketId} threw: ${(error && error.message) || error}`);
        continue;
      }
      if (result && result.ok) outcome.resumed.push(ticketId);
      else log(`[lane-resume] ${ticketId} not resumed: ${(result && result.code) || 'unknown'}`);
      // An in-flight / progress lane ALSO gets one nudge per boot — the resume is not silent.
      const report = reportOf(lane);
      const wantsNudge = laneWantsNudge({ ...lane, __inFlightIds: inFlightIds }, report);
      if (wantsNudge && !nudgedThisBoot.has(ticketId)) {
        nudgedThisBoot.add(ticketId);
        const delivered = await runNudge(lane, report);
        if (delivered) outcome.nudged.push(ticketId);
      }
    }
    // One liveness ask per LAUNCHED remote lane per tick, at most once a minute per lane
    // (lib/program/lane-remote-lifecycle.js owns the rate limit and the row update).
    if (remoteLanes.length && typeof deps.remoteLivenessTick === 'function') {
      try {
        outcome.remote = await deps.remoteLivenessTick(remoteLanes, deps.remoteCtx || {});
      } catch (error) {
        // REPORT: a liveness sweep that throws is the tick's problem; every kept lane is unchanged.
        log(`[lane-resume] remote liveness tick failed: ${(error && error.message) || error}`);
      }
    }
    return outcome;
  }

  return { run, cappedLanes, _private: { attempts, capped, nudgedThisBoot, laneWantsNudge } };
}

module.exports = {
  createLaneResumeStep,
  laneResumeNudgeText,
  isLocalLane,
  laneWantsNudge,
  LANE_AUTO_RESUME_MAX,
  LANE_AUTO_RESUME_WINDOW_MS,
  LANE_RESUME_ACTOR,
  RESUMABLE_STATES,
};
