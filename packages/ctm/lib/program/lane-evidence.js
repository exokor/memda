'use strict';

// The derived LANE EVIDENCE record — the "dual control" half: "A lane's 'done/landed/tests
// pass' is never accepted on the TL's word."
//
// WHAT THIS IS, AND WHY IT IS NOT A STORE. The strongest verifier in this repo is already running: the
// landing queue knows whether a lane's branch was submitted, whether the job landed, and whether main
// stayed green afterwards (lib/landing/status.js, lib/landing/merge-first.js, lib/program/watchdog.js
// #landingJobIdOf/#inFlightLandingJob). The rule is "derive the record from state CTM owns" — so this
// module is a READER, never a writer: no table, no column, no event, no clock of its own beyond the
// `read_at` stamp. Everything it returns is either a fact the queue already holds or `null`.
//
// PURITY. Every reader is INJECTED and every one is OPTIONAL: a missing reader answers `null`,
// and a reader that throws is "no reading" rather than a failed board. With no readers at all,
// `laneEvidence(lane, reports, {})` returns the empty record — `jobs: []`, `jobs_source: null`,
// `on_main: null`, `tip_sha: null` — and never throws. That is the whole contract: a caller that wired
// nothing gets an honest "nothing is checkable", never an exception on the EM's board.
//
// THE TWO JOIN PATHS (`jobs_source`):
//   * 'recorded' — the REQUIRED path: the landing job id the lane itself NAMED (the newest report's
//     `landing_job_id`, else a `waiting_on` landing job on the lane or on that report). The id-choosing
//     rule is lib/program/watchdog.js#landingJobIdOf — required LAZILY, because watchdog-lane-steps.js
//     (which needs this module for its refusal) is itself required by watchdog.js, and a top-level
//     require here would close that cycle with a half-built exports object.
//   * 'branch' — the SECONDARY path (an open question): the landing job(s) whose branch
//     is the lane's slug branch. Nothing records a lane's branch today, so this path is only taken when
//     the caller injects `readBranchJobs`; with no such reader it answers `null` and no acceptance criterion depends on
//     it ("the required path is the recorded landing_job_id/waiting_on, and the check is
//     written so the branch source may return null without failing").
//
// `unverified_ready`. NOTHING IN THE RECORD IS EVIDENCE — no LANDED landing job, no
// push target, nothing saying the tip is on main — while the newest report claims `ready`. That is the
// exact shape a lane reporting "all tests pass; landed on main" in prose produces today, and the record
// shows it is indistinguishable from a verified one. This flag is the difference; it is an INPUT to the
// EM's verdict, NEVER a verdict of its own ("NEVER auto-end a lane from the evidence record
// alone").
//
// WHAT "A LANDING JOB" MEANS. A job the lane NAMED is evidence only when the QUEUE
// calls it `landed` (JOB_LANDED_STATE below). Before this fix the clause was `jobs.length === 0`, so a
// lane that reported `ready` beside a job the queue had not yet run — queued, in_progress, failed,
// canceled, parked_conflict — read as VERIFIED on the board, and the lane-end gate let it end
// `completed` with nothing landed. A job that has not landed is a hand-in CTM cannot confirm, so it
// leaves the flag exactly where a missing job leaves it. (The reverse shape — a lane that named its
// landed job only in report PROSE — is the landing_job_id field's job, not this module's: this reader
// takes the job id from the report's structured fields alone, lib/program/landing-job-of.js.)

// The 'recorded' join path's
// id-choosing rule. It is lib/program/landing-job-of.js — a LEAF that requires only
// lib/program/events-render.js — so this module can read it at TOP LEVEL. (It used to be
// lib/program/watchdog.js#landingJobIdOf, required lazily inside `laneEvidence` because watchdog.js
// requires ./watchdog-lane-steps, which requires this module; that four-module cycle is why the rule
// moved down, and the lazy require is gone.)
const { landingJobIdOf } = require('./landing-job-of');
// The closed set of review
// policies — the ONE definition (lib/lane-review/constants.js), never re-spelled here.
const { REVIEW_POLICIES, isFinalPolicy, slotsFor } = require('../lane-review/constants');

/** The shape `verifier` always has — an unknown verdict is stated, never omitted. */
const UNKNOWN_VERIFIER = Object.freeze({ state: 'unknown', culprit: null, at: null });
/** The states lib/landing/queue-read-models.js calls TERMINAL for a job that MATCHED its target. */
const VERIFIER_STATES = Object.freeze(['green', 'red', 'unknown']);
/**
 * THE ONE JOB STATE that means "the branch is in": `landed` (lib/landing/queue#JOB_STATES' own name for
 * it — a single state name compared directly is ordinary code, so no second vocabulary is declared here;
 * only the canonical module may declare a SET of them, bin/landing-state-vocab-lint.js). Every other
 * state — queued, in_progress, forwarded/forwarding (handed to another box, no outcome on this one yet),
 * failed, blocked, canceled, parked_conflict — is a hand-in CTM cannot confirm.
 */
const JOB_LANDED_STATE = 'landed';

function isFn(value) {
  return typeof value === 'function';
}

/**
 * Run one reader and answer `null` for anything it throws. A reader is an injected platform fact (a
 * queue file, a git call, a store read); a refusing one is "no reading", which every clause below
 * already distinguishes from a negative answer.
 */
function callSafely(fn) {
  try {
    return fn();
  } catch {
    /* expected: a reader that refuses (an unreadable queue root, a thrown git call) is "no reading" —
       never a failed board and never a thrown report (REPORT: value) */
    return null;
  }
}

/** A non-empty string, else null. Never throws on an object/array. */
function textOrNull(value) {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : String(value);
  return text.length ? text : null;
}

/** A boolean reading, or null when the reader answered nothing at all. */
function boolOrNull(value) {
  return typeof value === 'boolean' ? value : null;
}

/**
 * One landing job as the record publishes it: the id the lane named plus the fields the queue's own
 * record carries (lib/landing/queue-read-models.js#jobSummary's `state`/`branch`/`tip`/`verdict`).
 * The row exists so the board and the refusal can NAME the job; naming a job id is NOT by itself
 * evidence — the flag needs `JOB_LANDED_STATE`, so a job the reader could NOT produce
 * (absent reader, missing record) still yields the row, with every unread field `null`.
 * @param {string} id
 * @param {object|null} job
 * @returns {object}
 */
function jobShape(id, job) {
  const raw = job && typeof job === 'object' ? job : null;
  return {
    id: String(id),
    state: raw ? textOrNull(raw.state) : null,
    branch: raw ? textOrNull(raw.branch) : null,
    tip_sha: raw ? textOrNull(raw.tip) || textOrNull(raw.tip_sha) : null,
    verdict: raw ? textOrNull(raw.verdict) : null,
    at: raw ? textOrNull(raw.landed_at) || textOrNull(raw.settled_at) || null : null,
  };
}

/**
 * The push target a report carries (`push: {remote_url, ref, sha}`), read from the report the
 * caller handed in — the mapped shape's `push`, or the RAW row's `push_json` — or from the caller's own
 * reader (`deps.readPushTarget(report)`), which is how lib/program/board.js reads the JSON column its
 * report mapper does not carry. A malformed/absent target is `null` (fail closed, never a throw).
 */
function pushTargetOf(report, readPushTarget) {
  if (isFn(readPushTarget)) {
    const read = callSafely(() => readPushTarget(report));
    if (read) return read;
  }
  const raw = report && typeof report === 'object' ? report : null;
  if (!raw) return null;
  const candidate = raw.push !== undefined ? raw.push : (raw.pushJson !== undefined ? raw.pushJson : raw.push_json);
  if (!candidate) return null;
  if (typeof candidate === 'object') return candidate;
  try {
    return JSON.parse(String(candidate));
  } catch {
    /* expected: a hand-edited push_json is not a push target — the record says "nothing declared"
       rather than failing the board (REPORT: value) */
    return null;
  }
}

/** `{branch, tip_sha, base_sha}` from a reader that may answer an object, a bare sha, or nothing. */
function branchTipOf(value) {
  if (!value) return { branch: null, tip_sha: null, base_sha: null };
  if (typeof value === 'string') return { branch: null, tip_sha: value, base_sha: null };
  if (typeof value !== 'object') return { branch: null, tip_sha: null, base_sha: null };
  return {
    branch: textOrNull(value.branch),
    tip_sha: textOrNull(value.tip_sha) || textOrNull(value.tip),
    base_sha: textOrNull(value.base_sha) || textOrNull(value.base),
  };
}

/** The post-merge verdict, normalized to a fixed shape (`unknown` is stated, never omitted). */
function verifierOf(value) {
  const raw = value && typeof value === 'object' ? value : null;
  if (!raw) return { ...UNKNOWN_VERIFIER };
  const state = textOrNull(raw.state);
  return {
    state: state && VERIFIER_STATES.includes(state) ? state : 'unknown',
    culprit: textOrNull(raw.culprit),
    at: textOrNull(raw.at),
  };
}

/** The read clock: the caller's own (the same optional `deps.now` the board takes), else the wall. */
function readAtIso(now) {
  const value = isFn(now) ? callSafely(() => now()) : null;
  const date = value === null || value === undefined ? new Date()
    : (value instanceof Date ? value : new Date(value));
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * The one entry function. PURE except for the readers it is given, null-safe, never throws.
 *
 * @param {object} lane the `program_lanes` row (camelCase, as lib/program/store-read.js maps it)
 * @param {Array} reports the lane's reports, NEWEST FIRST (lib/program/store-read.js#latestReports)
 * @param {{readLandingJob?:Function, readRunnerAlive?:Function, readBranchTip?:Function,
 *   readOnMain?:Function, readVerifier?:Function, readReview?:Function, readBranchJobs?:Function,
 *   readPushTarget?:Function, now?:Function}} [deps] every reader OPTIONAL — a missing one answers null
 * @returns {{branch:string|null, tip_sha:string|null, base_sha:string|null, on_main:boolean|null,
 *   jobs:Array, jobs_source:'recorded'|'branch'|null,
 *   verifier:{state:'green'|'red'|'unknown', culprit:string|null, at:string|null},
 *   review:{verdict:string, findings:string[], at:string, worker_ctm_session_id:string|null}|null,
 *   unverified_ready:boolean, read_at:string, stale:boolean}}
 */
function laneEvidence(lane, reports, deps = {}) {
  const readers = deps && typeof deps === 'object' ? deps : {};
  const list = Array.isArray(reports) ? reports.filter((row) => row && typeof row === 'object') : [];
  const latest = list[0] || null;

  const readLandingJob = isFn(readers.readLandingJob) ? readers.readLandingJob : null;
  const readRunnerAlive = isFn(readers.readRunnerAlive) ? readers.readRunnerAlive : null;
  const readBranchTip = isFn(readers.readBranchTip) ? readers.readBranchTip : null;
  const readOnMain = isFn(readers.readOnMain) ? readers.readOnMain : null;
  const readVerifier = isFn(readers.readVerifier) ? readers.readVerifier : null;

  // --- the branch half (secondary; unmeasured, may answer null) -----------------------------------
  const tip = branchTipOf(readBranchTip ? callSafely(() => readBranchTip(lane)) : null);

  // --- the landing job(s) the lane NAMED (the REQUIRED path) ---------------------------------------
  const jobs = [];
  let jobsSource = null;
  if (latest || lane) {
    // The id rule itself is ./landing-job-of (required at the top of this file) — a leaf that
    // requires nothing from watchdog.js's own cycle, so this read needs no lazy require any more.
    const jobId = textOrNull(callSafely(() => landingJobIdOf(lane, list)));
    if (jobId) {
      const job = readLandingJob ? callSafely(() => readLandingJob(jobId, lane)) : null;
      jobs.push(jobShape(jobId, job));
      jobsSource = 'recorded';
    } else if (isFn(readers.readBranchJobs) && tip.branch) {
      const rows = callSafely(() => readers.readBranchJobs(tip.branch, lane));
      if (Array.isArray(rows) && rows.length) {
        for (const row of rows) {
          const rowId = textOrNull(row && (row.id || row.jobId));
          if (rowId) jobs.push(jobShape(rowId, row));
        }
        if (jobs.length) jobsSource = 'branch';
      }
    }
  }

  // --- is the tip on main, and did the post-merge verifier pass? ----------------------------------
  const onMain = readOnMain
    ? boolOrNull(callSafely(() => readOnMain(lane, { branch: tip.branch, tip_sha: tip.tip_sha })))
    : null;
  const verifier = verifierOf(readVerifier ? callSafely(() => readVerifier(lane)) : null);
  const review = normalizeReview(isFn(readers.readReview) ? callSafely(() => readers.readReview(lane, list)) : null);

  // --- the flag: a `ready` nothing in the record can vouch for ------------------------------------
  // The `landed` clause (see this file's header): the queue's OWN state, never
  // the lane's word about it, and never "a job exists".
  const push = pushTargetOf(latest, readers.readPushTarget);
  const landed = jobs.some((job) => job.state === JOB_LANDED_STATE);
  const unverifiedReady = String(latest && latest.state ? latest.state : '') === 'ready'
    && !landed
    && !push
    && onMain !== true;

  // `stale` = this record carries no live reading at all (no reader was wired, or every one refused).
  // It is NOT "the lane is old": a record with a job, a tip, a verdict or a review is a reading.
  const stale = !jobs.length
    && !tip.tip_sha && !tip.branch
    && onMain === null
    && !push
    && verifier.state === 'unknown'
    && !review;

  return {
    branch: tip.branch,
    tip_sha: tip.tip_sha,
    base_sha: tip.base_sha,
    on_main: onMain,
    jobs,
    jobs_source: jobsSource,
    verifier,
    review,
    unverified_ready: unverifiedReady,
    read_at: readAtIso(readers.now),
    stale,
  };
}

/** The review verdict attached to the record (a writer fills it; this module only carries the shape). */
function normalizeReview(value) {
  const raw = value && typeof value === 'object' ? value : null;
  if (!raw || !textOrNull(raw.verdict)) return null;
  return {
    verdict: String(raw.verdict),
    findings: Array.isArray(raw.findings) ? raw.findings.filter((row) => typeof row === 'string') : [],
    at: textOrNull(raw.at) || readAtIso(null),
    worker_ctm_session_id: textOrNull(raw.worker_ctm_session_id),
  };
}

/**
 * The record's one boolean, for a caller that has the lane and its reports but does not need the rest
 * (the auto-close refusal, the lane_end gate). Same readers, same rule — one truth.
 * @returns {boolean} true only when the newest report is `ready` with nothing LANDED behind it
 */
function isUnverifiedReady(lane, reports, deps = {}) {
  return laneEvidence(lane, reports, deps).unverified_ready === true;
}

/**
 * The flag, RE-READ AT TICK TIME. `program_reports.unverified_ready` is a
 * REPORT-TIME column: written once, when the report is appended, and never revised. A lane that reports
 * `ready` a moment after land submit therefore carries `1` on that row for good — so the progress ledger
 * would keep it in `needs_em` with reason `unverified_ready`, and push, even after the job it named
 * LANDED, which the record's own rule (JOB_LANDED_STATE above) says is verified.
 *
 * WHY THIS ASKS THE RECORD RATHER THAN TAKING A JOB LIST. The first cut was handed every
 * landing job the lane's last 5 reports name (lib/program/escalation.js#collectLaneJobs) and failed in both
 * directions: an OLDER report naming a job that had landed cleared the flag while the newest `ready` named
 * a job that had not (fail-open — the board said UNVERIFIED and the lane-end gate refused), and a job named
 * only in `waitingOn` was never collected at all (stale forever). The record, the board and the gate judge
 * ONE job — the one lib/program/landing-job-of.js#landingJobIdOf picks — so the re-derivation asks the
 * record itself, with the same reader the tick holds.
 *
 * IT ONLY EVER CLEARS. A stored `0` short-circuits to `false`: a hand-in the report door already accepted
 * is never re-flagged by a tick that cannot see everything that door saw. With no reader wired the record
 * is empty and the stored flag STANDS — the same fail-closed direction as the record itself.
 * @param {boolean} stored the newest report row's own `unverified_ready`
 * @param {object} lane the `program_lanes` row
 * @param {Array} reports the lane's reports, newest first
 * @param {Function|null} readLandingJob (jobId, lane) => job|null — the tick's own queue reader
 * @returns {boolean} true only while the record still cannot vouch for the newest `ready`
 */
function unverifiedReadyNow(stored, lane, reports, readLandingJob) {
  if (stored !== true) return false;
  const readers = typeof readLandingJob === 'function' ? { readLandingJob } : {};
  return laneEvidence(lane, reports, readers).unverified_ready === true;
}

/**
 * The record's ONE GAP, for the lane-end gate (program-ops.js#laneEnd): which
 * clause does this lane's record FAIL — a landing job the queue calls `landed`, a declared push target,
 * a tip read as on main? The gate asks the record's three halves DIRECTLY rather than reading
 * `unverified_ready`, because an EM ends a lane whose newest report is anything at all (a lane that went
 * quiet on `working` is the common case), and the flag is that same predicate plus "the newest report
 * is `ready`" — because it is written ON a report row.
 *
 * `job` names the job the lane NAMED when none of them has landed, with the state the queue reported for
 * it (`null` when there was no readable record), so the refusal can say which job, in which state, is
 * the reason. Same readers, same rule, same push parser as the record itself — never a second copy.
 * @param {object} lane the `program_lanes` row
 * @param {Array} reports the lane's reports, newest first
 * @param {object} [deps] the reader bag (`readPushTarget` included)
 * @returns {{missing:boolean, job:{id:string, state:string|null}|null}}
 */
function laneEvidenceGap(lane, reports, deps = {}) {
  const readers = deps && typeof deps === 'object' ? deps : {};
  const record = laneEvidence(lane, reports, readers);
  if (record.jobs.some((job) => job.state === JOB_LANDED_STATE)) return { missing: false, job: null };
  if (record.on_main === true) return { missing: false, job: null };
  const newest = Array.isArray(reports) && reports.length ? reports[0] : null;
  if (pushTargetOf(newest, readers.readPushTarget)) return { missing: false, job: null };
  const named = record.jobs.length ? record.jobs[0] : null;
  return { missing: true, job: named ? { id: named.id, state: named.state } : null };
}

/**
 * The board's ONE line for the
 * enforced final-review policy — a PURE read of whatever the caller already holds (the lane marker's
 * `reviewPolicy` value, if a reader supplied one, and the lane's `lane_final_reviews` rows).
 *
 * `review_policy` is published only when it is KNOWN: a valid marker value, or `'final'` once the lane
 * has any review row (only a final lane ever writes one). `final_review` is published only for a
 * final-policy lane (`'final'` or `'final2'`), so every other lane row stays byte-for-byte what
 * it was. A `'final2'` lane's `final_review` additionally carries `slots` — the newest settled verdict
 * per reviewer slot (two blind reviews per head). `null`/absent everywhere means "nothing says
 * this lane is final-policy" — which is exactly a pre-existing lane and the intended no-retroactive-gating
 * case. Never throws.
 *
 * @param {Array} reviews the lane's `lane_final_reviews` rows (camelCase), newest-or-any order
 * @param {string|null} [markerPolicy] the lane marker's `reviewPolicy`, or null when none was read
 * @returns {{review_policy:string, final_review:{policy:string, rounds:number,
 *   last_verdict:string|null, escalated_trigger:string|null, slots?:Array<{slot:number, verdict:string|null}>}}|null}
 */
function finalReviewLine(reviews, markerPolicy) {
  const list = Array.isArray(reviews) ? reviews.filter((row) => row && typeof row === 'object') : [];
  const known = REVIEW_POLICIES.includes(markerPolicy) ? String(markerPolicy) : (list.length ? 'final' : null);
  if (known === null) return null;
  if (!isFinalPolicy(known)) return { review_policy: known, final_review: null };
  const ordered = list.slice().sort((a, b) => (Number(a.round) || 0) - (Number(b.round) || 0));
  const settled = ordered.filter((row) => textOrNull(row.verdict));
  const escalated = ordered.find((row) => textOrNull(row.escalatedTrigger));
  const final_review = {
    policy: known,
    rounds: list.length,
    last_verdict: settled.length ? String(settled[settled.length - 1].verdict) : null,
    escalated_trigger: escalated ? String(escalated.escalatedTrigger) : null,
  };
  // A 'final2' lane's per-slot newest verdicts — its two blind reviewers' outcomes, in slot order.
  if (known === 'final2') final_review.slots = reviewerSlotVerdicts(ordered);
  return { review_policy: known, final_review };
}

/** The reviewer slot a stored row belongs to: 2 for a slot-2 row, 1 otherwise (a missing column is 1). PURE. */
function reviewRowSlot(row) {
  return Number(row && row.reviewerSlot) === 2 ? 2 : 1;
}

/**
 * The NEWEST settled verdict per reviewer slot of a 'final2' lane, in slot order. A slot
 * with no settled row answers `verdict: null` (its review has not landed yet). `ordered` is ascending by
 * round, so the slot's newest row is its last. PURE.
 * @param {Array<object>} ordered
 * @returns {Array<{slot:number, verdict:string|null}>}
 */
function reviewerSlotVerdicts(ordered) {
  return slotsFor('final2').map((slot) => {
    const settled = ordered.filter((row) => reviewRowSlot(row) === slot && textOrNull(row.verdict));
    return { slot, verdict: settled.length ? String(settled[settled.length - 1].verdict) : null };
  });
}

module.exports = { JOB_LANDED_STATE, laneEvidence, laneEvidenceGap, isUnverifiedReady, unverifiedReadyNow, finalReviewLine };
