'use strict';

// The program watchdog's PARTICIPANT steps — the per-lane
// accounting (a) (stall_count on silence) and (b) (dependency resolved, no report) are about —
// moved VERBATIM out of lib/program/watchdog.js when createWatchdog reached its own-line budget.
// `createWatchdog` still owns the tick loop and calls `createParticipantSteps` once with its injected
// deps; this module owns the episode state those two steps de-dup on (`stallState` / `waitAlerted`),
// exactly as the closure did before the split. `WATCHDOG` (the thresholds) and `jobSettledAtMs` stay
// in watchdog.js and are PASSED IN, so this module requires nothing from it and there is no cycle.
//
// The readers this module does NOT own come from the same leaves the watchdog reads: `toMs` /
// `callSafely` / `toIso` are watchdog-lane-steps.js's own (watchdog.js re-imports them from there, so
// there is one copy of each, the landing-job rules are landing-job-of.js's, and the landing-wait
// reader is events.js's own (`{kind:'landing_job'|'landing', id|job_id}`), so a lane's wait is spelled
// ONE way across the router and this step rather than two.
const { toMs, callSafely, toIso } = require('./watchdog-lane-steps');
const { WAIT_RESOLVED_STATES, inFlightLandingJob, landingJobIdOf } = require('./landing-job-of');
const { landingJobIdFor } = require('./events');

/**
 * Build the participant steps over the caller's already-normalized deps. Explicit arguments only:
 * every reader, the alert sink, the store write and the thresholds arrive here, and the only mutable
 * state is the two episode sets this closure owns.
 * @param {object} deps
 * @param {Function} deps.store `(op, args)` — the program-lane counter write
 * @param {Function} deps.sendAlert `(programId, alert)` — the router's one alert sink
 * @param {Function|null} [deps.machineEvidence] `(sessionId) => {known, reachable, updatedAtMs}`
 * @param {Function} deps.lastActivityAt `(sessionId) => number|null` — platform activity
 * @param {Function} deps.handle `() => db` — the tick's own handle
 * @param {Function|null} deps.readLandingJob `(jobId) => job|null`
 * @param {Function|null} [deps.readRunnerAlive] `(job) => boolean`
 * @param {object} deps.WATCHDOG the threshold constants lib/program/watchdog.js owns
 * @param {Function} deps.jobSettledAtMs `(job) => number|null` — (b)'s settled_at
 * @returns {{ laneActivityMs: Function, hasEvidence: Function, stallStep: Function, waitStep: Function, workerSessionIdsFor: Function }}
 */
function createParticipantSteps(deps = {}) {
  const {
    store, sendAlert, machineEvidence = null, lastActivityAt, handle, readLandingJob = null,
    readRunnerAlive = null, WATCHDOG, jobSettledAtMs,
  } = deps;

  // --- in-memory de-dup state (LOST ON RESTART; see the header — at most one repeat alert) --------
  // keyed by ticketId: { activityMs, alerted } — the activity seen on the previous tick, and whether
  // this stall episode has already produced its one alert.
  const stallState = new Map();
  // `${ticketId}\u0000${jobId}` — one `wait_resolved_no_report` per (lane, job), ever.
  const waitAlerted = new Set();

  /** The worker sessions of one lease holder. `worker_sessions` lives in its OWN domain, so a core
   *  handle may not carry it: that read is best-effort ("its workers' activity if
   *  readable") and an unreadable table means "no worker activity evidence". */
  function workerSessionIdsFor(ctmSessionId) {
    if (!ctmSessionId) return [];
    try {
      return handle().prepare('SELECT ctm_session_id FROM worker_sessions WHERE parent_ctm_session_id = ?')
        .all(String(ctmSessionId)).map((row) => String(row.ctm_session_id));
    } catch {
      // expected: the workers table is not on this handle (another domain / a program-less database)
      return [];
    }
  }

  /**
   * (a)'s "latest activity" for a lane: the max of its last report, the TL session's platform
   * activity and its workers' platform activity. Falls back to the lane's own `created_at` when none
   * of those is readable, so a lane that has NEVER produced any evidence still ages (and therefore
   * still alerts) rather than looking permanently "unknown".
   */
  function laneActivityMs(lane, latestReportAt) {
    const candidates = [toMs(latestReportAt)];
    for (const workerId of workerSessionIdsFor(lane.ctmSessionId)) {
      candidates.push(toMs(callSafely(() => lastActivityAt(workerId))));
    }
    if (lane.ctmSessionId) candidates.push(toMs(callSafely(() => lastActivityAt(lane.ctmSessionId))));
    const known = candidates.filter((value) => value !== null);
    if (known.length) return Math.max(...known);
    return toMs(lane.createdAt);
  }

  /**
   * Is there any EVIDENCE about this lane's activity this tick?
   *
   * A lane whose session lives on another machine has no local reading, so
   * lib/program/watchdog-wiring.js#createLastActivityAt answers the machine catalog's own freshness —
   * and answers `Date.now()` when there is none, which is the ONLY direction that allows for a counter it
   * may increment (`at - activityMs` is 0). The same answer, read by the progress test below, is a false
   * POSITIVE: a lane whose machine has been unreachable for an hour sees a fresh activity stamp on every
   * tick, so `progressed` is true and the stall count DECAYS TO 0 while nobody can see the lane at all.
   *
   * The "unreachable is unknown, not gone" rule cuts both ways, so an evidence-less tick neither advances
   * nor decays the counter — it FREEZES it. The box runs its own
   * watchdog for its own lane, so nothing is lost by not accusing it here, and the count resumes exactly
   * where it stopped when the machine answers again.
   *
   * @param {object} lane a store-read lane row
   * @returns {boolean} true when this tick has real evidence (or the lane is local — no machine reading
   *   is the normal, fully-evidenced case)
   */
  function hasEvidence(lane) {
    if (!machineEvidence) return true;
    const evidence = callSafely(() => machineEvidence(lane.ctmSessionId));
    // No reading for this session at all (a local lane, a database with no catalog): the local stamps
    // are the evidence, exactly as before this change.
    if (!evidence || evidence.known !== true) return true;
    // Known machine: only a reachable one that actually LISTS the session is evidence. "Reachable but
    // not listing it" is not evidence this side may accuse on either (wiring's own reading).
    return evidence.reachable === true && evidence.updatedAtMs !== null;
  }

  /**
   * (a) as amended: count on silence, RESET on a genuine progress event, else decay by one.
   * @returns {Promise<number>} the lane's stall_count after this tick
   */
  async function stallStep(lane, stage, reports, at) {
    // no evidence this tick → the count is FROZEN, and — because `stallState` is left
    // untouched — the pre-outage activity stamp survives, so the first tick after the machine comes
    // back compares against it rather than against the outage's own "active now" answer.
    if (!hasEvidence(lane)) return Number(lane.stallCount) || 0;
    // `seen` is whether a PREVIOUS tick recorded this lane at all. It is what makes "one this tick
    // has not seen before" a comparison rather than a first sighting — see the reset block below.
    const seen = stallState.has(lane.ticketId);
    const previous = stallState.get(lane.ticketId)
      || { activityMs: null, alerted: false, reportId: null, landingJobId: null };
    const latest = reports.length ? reports[0] : null;
    const latestReportAt = latest ? latest.at : null;
    const activityMs = laneActivityMs(lane, latestReportAt);
    let count = Number(lane.stallCount) || 0;
    let alerted = previous.alerted === true;
    // "any progress since the previous tick decays it by 1, floored at 0" — progress is the activity
    // stamp MOVING FORWARD (a report, a tool call, a worker), not merely being recent.
    const progressed = previous.activityMs !== null && activityMs !== null && activityMs > previous.activityMs;
    // A GENUINE progress event —
    // a report row this process's previous tick had not seen, or the landing job (the durable form of a
    // commit) that row names — RESETS the count to 0. "Decay by one" stays as the fallback for the
    // weaker signal (the activity stamp moving); it stops being the only way down. Before this, a lane
    // landing work normally still needed as many ticks as its count (days of `escalation_due` wakes,
    // which is the token burn this reset exists to remove).
    //
    // THE KEY IS THE REPORT ROW, NEVER THE ACTIVITY STAMP. `laneActivityMs` takes the MAX of the
    // newest report time, `lastActivityAt(sessionId)` and `lastActivityAt(workerId)`, so "reset whenever
    // `progressed` is true" would let a lane clear its own stall count forever by grinding ordinary tool
    // calls without ever reporting — a self-reset loop, and precisely the failure mode being removed
    // here. `program_reports.id` is the row's own identity: INTEGER PRIMARY KEY AUTOINCREMENT, so it is
    // monotonic and never reused, unlike `at` (two reports may share a timestamp, and a clock that steps
    // backwards would make a timestamp comparison lie).
    //
    // A `waiting` report is a HOLD, not progress: the lane is blocked on someone else, which is
    // not the lane telling the program something it did not know. The one exception is the landing-job
    // key itself: a report naming a NEW job id is the durable record of a commit, which the EM's
    // rule counts explicitly ("a real progress report or commit"), and the in-flight-landing-job
    // exemption below is untouched — it still suppresses the counter for a wait on that job.
    //
    // A COLD START RESETS NOTHING. A process that has not ticked this lane has no previous
    // report to compare against, so the first tick only RECORDS the baseline — exactly today's answer
    // (no progress, no decay), which is also why a restart cannot silently erase a real count. From the
    // second tick on, a row (or landing job) the previous tick did not record is new work.
    const reportId = latest ? latest.id : null;
    const landingJobId = landingJobIdOf(lane, reports);
    const isHold = latest !== null && latest.state === 'waiting';
    const newReport = seen && reportId !== null && reportId !== previous.reportId;
    const newLandingJob = seen && landingJobId !== null && landingJobId !== previous.landingJobId;
    const reset = (newReport && !isHold) || newLandingJob;
    if (reset) {
      if (count > 0) {
        count = 0;
        await store('programLaneUpdate', { ticketId: lane.ticketId, stallCount: count, updatedAt: toIso(at) });
      }
      // The episode is over: the strongest progress signal there is re-arms the once-per-episode alert.
      alerted = false;
    } else if (progressed) {
      if (count > 0) {
        count -= 1;
        await store('programLaneUpdate', { ticketId: lane.ticketId, stallCount: count, updatedAt: toIso(at) });
      }
      if (count < WATCHDOG.stallAlertAt) alerted = false; // the episode is over: a new climb re-alerts
    } else if (stage.stage === 'working' && activityMs !== null && at - activityMs >= WATCHDOG.stallIdleMs
      // A lane whose latest report names a landing job still
      // queued or in flight is WAITING on its own dependency — the queue, not the lane, bounds that
      // wait — so it is not counted here. Nothing else about the episode moves: the threshold, the
      // decay and the once-per-episode alert are untouched, and the moment the job settles the next
      // tick counts the lane again.
      // "in flight" now also needs a live runner (`readRunnerAlive`, the same dep
      // the lane steps read through the spread above), so a non-terminal job behind a DEAD runner
      // counts again — the broken queue is the lane's stall.
      && !inFlightLandingJob(lane, reports, readLandingJob, readRunnerAlive)) {
      count += 1;
      await store('programLaneUpdate', { ticketId: lane.ticketId, stallCount: count, updatedAt: toIso(at) });
      if (count >= WATCHDOG.stallAlertAt && !alerted) {
        // "Do not re-alert until it decays and climbs back": the mark is a property of the EPISODE.
        alerted = (await sendAlert(lane.programId, {
          type: 'stall', lane: lane.slug, stall_count: count, idle_ms: at - activityMs,
        })) || alerted;
      }
    }
    stallState.set(lane.ticketId, { activityMs, alerted, reportId, landingJobId });
    return count;
  }

  /** (b): the dependency resolved and the lane has been silent past the grace — alert once. */
  async function waitStep(lane, reports, at) {
    const jobId = landingJobIdFor(lane.waitingOn);
    if (!jobId || !readLandingJob) return false;
    const key = `${lane.ticketId}\u0000${jobId}`;
    if (waitAlerted.has(key)) return false;
    const job = callSafely(() => readLandingJob(jobId, lane));
    if (!job || !WAIT_RESOLVED_STATES.includes(String(job.state || ''))) return false;
    const settledAt = jobSettledAtMs(job);
    if (settledAt === null) return false;
    const reportAt = reports.length ? toMs(reports[0].at) : null;
    if (reportAt !== null && reportAt >= settledAt) return false; // a report followed the settle
    if (at - settledAt < WATCHDOG.waitResolvedGraceMs) return false; // still inside the grace
    const sent = await sendAlert(lane.programId, {
      type: 'wait_resolved_no_report',
      lane: lane.slug,
      job_id: jobId,
      settled_at: toIso(settledAt),
    });
    if (sent) waitAlerted.add(key);
    return sent;
  }

  return { laneActivityMs, hasEvidence, stallStep, waitStep, workerSessionIdsFor };
}

module.exports = { createParticipantSteps };
