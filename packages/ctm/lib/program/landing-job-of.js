'use strict';

// The two PURE landing-job rules —
// "which job does this lane name?" and "is that job in flight?" — as a LEAF module.
//
// WHY THEY MOVED HERE. They were defined in lib/program/watchdog.js. That module requires
// lib/program/watchdog-lane-steps.js (the lane-lifecycle steps), which requires lib/program/report.js
// (its `pushTargetOfRow`), which requires lib/program/lane-evidence.js — so the evidence record,
// which needs `landingJobIdOf`, closed a four-module require cycle the moment it reached for
// watchdog.js (dependency-lint: `report.js -> lane-evidence.js -> watchdog-lane-steps.js ->
// watchdog.js`). Moving the two rules DOWN into a module that requires nothing from that cycle —
// instead of a lazy `require` at the call site, which dependency-lint still counts — is the fix.
//
// ONE COPY OF EACH RULE. lib/program/watchdog.js re-exports both from here (its own exports are
// unchanged, so `require('./watchdog').landingJobIdOf` and `WAIT_RESOLVED_STATES` keep working), and
// lib/program/lane-evidence.js requires this leaf at TOP LEVEL.
//
// WHAT IT REACHES. `landingJobIdFor` (the `{kind:'landing_job'|'landing', id|job_id}` spelling of the
// wait) is lib/program/events-render.js's own — one reading of that spelling, not a second copy of it.
// events-render.js requires only store-read/attention/session-asks/reference-notes, none of which reach
// report.js, lane-evidence.js or watchdog.js, so this edge closes no cycle. Nothing else is required.

const { landingJobIdFor } = require('./events-render');

// A wait is RESOLVED when the landing job it names has settled in one of these states.
// `canceled` is ADDED: a
// canceled job is TERMINAL — the lane is no longer waiting on anything the queue will ever finish —
// so leaving it out exempted such a lane from the stall count FOREVER (the gap recorded as
// a state-only test). The distinction drawn between "resolved"
// and "removed" is still real, but it is an EM-FACING wording question the wait alert's own payload
// settles, never a reason for the stall counter to stop seeing the lane.
//
// The literal that used to
// be here is DELETED — it was the canonical `TERMINAL_STATES` minus `parked_conflict`, so a lane waiting
// on a PARKED job counted as in flight FOREVER and no wait alert ever fired (landing-job-of.js:99,
// reached through watchdog.js:1028 and watchdog-wiring.js:555, which both import this constant). The
// settle alert's `settled_at` comes off the job's `timestamps` exactly as it does for the other states,
// so the wait step needs no special case. Imported at TOP LEVEL, not lazily: lib/landing/queue does not
// reach lib/program, so this edge closes no cycle (dependency-lint counts a lazy require the same way).
// The canonical `isWaitResolved` predicate (`WAIT_RESOLVED_STATES` = every terminal state),
// named here rather than re-slicing `TERMINAL_STATES` so its intent is explicit at this site.
const WAIT_RESOLVED_STATES = require('../landing/queue').WAIT_RESOLVED_STATES;

/**
 * One injected reader call, never throwing: a reader that refuses is "no reading", never a failed
 * tick. Module-local because the shared copy lives in lib/program/watchdog-lane-steps.js, which
 * requires lib/program/report.js — the very edge this leaf exists to keep out of reach.
 * @param {Function} fn
 * @returns {*} the call's value, or null when it threw or refused
 */
function callSafely(fn) {
  try {
    return fn();
  } catch {
    /* expected: a reader that refuses (a job file mid-removal, a queue root that cannot be read) is
       "no reading" — the honest answer, never a dead watchdog (REPORT: value) */
    return null;
  }
}

/**
 * The landing job a lane's
 * own reports NAME — the latest report's `landingJobId`, else a `waiting_on` landing job on the lane,
 * else on that latest report. This is the id-choosing half of the rule below, EXPORTED because
 * the waiters reader (lib/program/attention-sweeps.js#createWaitersOf) asks the same question INVERTED — job →
 * the lanes waiting on it — and one rule with two readers beats a second copy of it.
 * @param {{waitingOn?:object|null}} lane
 * @param {Array<{landingJobId?:string|null, waitingOn?:object|null}>} reports newest first
 * @returns {string|null} the landing job id the lane names, or null
 */
function landingJobIdOf(lane, reports) {
  const latest = (Array.isArray(reports) ? reports : [])[0];
  return (latest && latest.landingJobId)
    || landingJobIdFor(lane && lane.waitingOn)
    || landingJobIdFor(latest && latest.waitingOn)
    || null;
}

/**
 * The in-flight landing job
 * a lane is WAITING on, derived from the reports the lane already sent. A lane waiting on a
 * queued/running job is waiting, not stalled; a wait that cannot be CHECKED is not a wait,
 * so a missing reader, a throw, a missing record or a settled job all answer null — which is
 * exactly "count this lane the way it always did".
 *
 * NARROWS "in flight" by the
 * RUNNER: non-terminal is no longer enough on its own. A job that is non-terminal while the landing
 * root's runner is PROVABLY DEAD is not in flight — the lane is waiting on a broken queue, which is a
 * real stall and must count — while an ALIVE runner (a queued job behind it counts too: the alive
 * runner is the queue's) keeps the exemption. `readRunnerAlive(lane)` answers `true`/`false` when the
 * lease was readable and `null` when the question could not be asked at all, and UNKNOWN keeps
 * today's answer (in flight): only `false` — a runner the lease itself calls dead — releases the lane
 * (lib/landing/queue-read-models.js#runnerSummary's `alive`, i.e. `!lease.isDead`). A THROWING reader
 * is unknown too, exactly as a throwing `readLandingJob` is.
 * @param {{waitingOn?:object|null}} lane
 * @param {Array<{landingJobId?:string|null, waitingOn?:object|null}>} reports newest first
 * @param {Function|null} readLandingJob (jobId, lane) => job|null — the queue's own job record
 * @param {Function|null} [readRunnerAlive] (lane) => boolean|null — is the lane's landing-root runner
 *   alive? Absent/null/unknown → the earlier state-only answer (the exemption is kept)
 * @returns {string|null} the in-flight landing job id, or null
 */
function inFlightLandingJob(lane, reports, readLandingJob, readRunnerAlive) {
  const id = landingJobIdOf(lane, reports);
  if (!id || typeof readLandingJob !== 'function') return null;
  const job = callSafely(() => readLandingJob(id, lane));
  if (!job || WAIT_RESOLVED_STATES.includes(String(job.state || ''))) return null;
  if (typeof readRunnerAlive === 'function' && callSafely(() => readRunnerAlive(lane)) === false) return null;
  return id;
}

module.exports = { WAIT_RESOLVED_STATES, landingJobIdOf, inFlightLandingJob };
