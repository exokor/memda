'use strict';

// The two-arm lane TRIAL's metrics report — PURE aggregation over plain row arrays.
//
//   buildTrialReport({trial, enrollments, lanes, jobs, reviews, usage, workers, questions, gitFacts},
//     {now}) -> {arms:{A:{…}, B:{…}}, verdict}
//
// ONE DEFINITION PER COLUMN. Every column named here is computed here, from rows the
// caller already read, and nowhere else:
//   * enrolled / ended / open    — `lane_trial_enrollments` ⋈ `program_lanes.ended_json`
//   * landed                     — ended lanes with >= 1 landing job in state `landed` (joined by the
//                                  lead session OR the lane's branch)
//   * landed_clean, clean_rate    — landed, with NO landed job of the lane reverted and refixedCount = 0
//     (Wilson 95% CI)              within 7 days; rate = landed_clean / ended
//   * rework                     — lanes with a failed landing before their landing, plus the lane's
//                                  workers' `reworked`/`redone` labels (count)
//   * fixes_7d                   — sum of refixedCount over the lanes' landed jobs
//   * owner_corrections          — `program_questions.decided_by='owner'` + `owner_questions` from the
//                                  lane session (a LOWER bound)
//   * cost_per_landed            — `usage_calls.cost_micros` over the lead session and every (recursive)
//                                  descendant worker, split lead / workers / reviewers, and by model
//   * checkpoints                — counts over the arm's `checkpoint_reviews` rows: `diff` and `plan`
//                                  by kind; `approve` / `request_changes` by verdict (both kinds);
//                                  confirmed catches (a diff `request_changes` later followed by a
//                                  `done`/`approve` on a DIFFERENT tree of the same lane); `invalid`;
//                                  and the median confidence by verdict
//   * receipt_violations (B)     — non-merge commits of B lanes' landed jobs whose tree has no
//                                  done/approve review, minus clean-merge replays
//   * plan_compliance (B)        — among B lanes whose landed diff touches >= 2 top-level areas or
//                                  >= 400 changed lines: the share with a `plan` review before their
//                                  first diff review
//   * escalations                — lanes whose `model_choice_json.source` is `escalation`, or whose
//                                  model history shows a switch, by trigger
//   * verdict                    — "B within 10 pts of A: yes|no; B cost/landed <= 0.5 x A: yes|no"
//                                  plus n per arm; below 10 ended lanes per arm it is "too few lanes".
//
// WHAT THIS MODULE DOES NOT DO. It never shells out, never opens a database and never reads a file:
// the CLI (bin/lane-trial-report.js) performs every read (read-only) and hands the rows in. The
// reverted-job set is computed by the SHARED rule (lib/lane-trial/guardrail.js) and arrives as
// `gitFacts.revertedJobIds`; the 7-day refix count is the SAME pure helper the lead scorecard uses
// (`bin/lead-scorecard.js#refixedCount`, cited as lead-scorecard.js:540-555) — no second copy.
//
// OUTPUT IS AGGREGATES ONLY. Counts, rates, dollars and medians — never a prompt, a report, a ruling
// text, a key or an env value. No session id or uuid reaches the output.

const { refixedCount, parseTime } = require('../../bin/lead-scorecard.js');
const { laneBranch } = require('./guardrail');

const MICROS_PER_USD = 1e6;
/** The verdict refuses to compare arms under this many ENDED lanes each (a Wilson CI is wide). */
const MIN_ENDED_PER_ARM = 10;
/** The verdict: a clean-rate gap of at most 10 percentage points keeps B "within 10 pts of A". */
const CLEAN_RATE_TOLERANCE_PTS = 10;
/** The verdict: B's cost per landed lane must be at most half of A's. */
const COST_RATIO_MAX = 0.5;
/** plan_compliance: a "big" landed diff touches >= 2 top-level areas or >= 400 changed lines. */
const PLAN_COMPLIANCE_AREAS = 2;
const PLAN_COMPLIANCE_LINES = 400;
/** The label set counted as rework (library labels the brain writes on `helper_outcomes`). */
const REWORK_LABELS = new Set(['reworked', 'redone']);

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function toNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function microsToUsd(micros) {
  return round(toNumber(micros) / MICROS_PER_USD, 6);
}

/** The median of a numeric list, or null when the list is empty. */
function median(values) {
  const nums = values.map(Number).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  const value = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return round(value, 6);
}

/**
 * The Wilson score interval for a binomial proportion `p = successes / n` at 95% (z = 1.96), clamped
 * to [0, 1]. Returns `{lo, hi}` (nulls when n is 0) — the "Wilson 95% CI" beside clean_rate.
 */
function wilsonInterval(successes, n, z = 1.96) {
  if (!(n > 0)) return { lo: null, hi: null };
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { lo: round(Math.max(0, centre - margin), 6), hi: round(Math.min(1, centre + margin), 6) };
}

/** A JSON column the caller may have handed over parsed (object) or raw (string); never throws. */
function asObject(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // expected: a corrupt/hand-edited JSON column reads as absent, never a crash (store-read.js's rule)
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * joins: lanes, jobs, sessions
 * ------------------------------------------------------------------ */

/** The job's lead session (`submittedBy.session`), or ''. */
function jobSession(job) {
  return job && job.submittedBy ? text(job.submittedBy.session) : '';
}

/** True when the job belongs to this lane — by its lead session or its branch spelling. */
function jobBelongsToLane(job, lane, branch) {
  const session = jobSession(job);
  if (session && lane.ctmSessionId && session === text(lane.ctmSessionId)) return true;
  const jobBranch = job ? text(job.branch) : '';
  return Boolean(jobBranch && branch && jobBranch === branch);
}

/** The generic 7-day refix shape lead-scorecard's `refixedCount` consumes: {session, ts, paths}. */
function landedJobRows(jobs) {
  return jobs
    .filter((job) => job && text(job.state) === 'landed')
    .map((job) => ({ session: jobSession(job), ts: jobTimeOf(job), paths: jobPathsOf(job) }));
}

/** Lead-scorecard's timestamp-key order, so the refix window matches its own reading. */
function jobTimeOf(job) {
  const stamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  for (const key of ['landed', 'completed', 'started', 'queued', 'failed']) {
    const parsed = parseTime(stamps[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** The job's changed paths under any known key, or null when it carries none. */
function jobPathsOf(job) {
  for (const key of ['changedPaths', 'changed_paths', 'paths', 'files']) {
    const value = job ? job[key] : null;
    if (Array.isArray(value)) return value.map(text).filter(Boolean);
  }
  return null;
}

/** parent session id -> [child session ids], from the worker rows. */
function childIndex(workers) {
  const index = new Map();
  for (const row of Array.isArray(workers) ? workers : []) {
    if (!row) continue;
    const child = text(row.ctmSessionId);
    const parent = text(row.parentCtmSessionId);
    if (!child || !parent) continue;
    if (!index.has(parent)) index.set(parent, []);
    index.get(parent).push(child);
  }
  return index;
}

/** The (recursive) descendant session ids of `root`, breadth-first, de-duplicated. */
function descendantsOf(root, children) {
  const seen = new Set();
  const queue = [...(children.get(root) || [])];
  while (queue.length) {
    const id = queue.shift();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    for (const next of children.get(id) || []) queue.push(next);
  }
  return [...seen];
}

/** A reviewer worker is one whose `launch_json.checkpointReviewId` is set. */
function isReviewerWorker(row) {
  const launch = asObject(row && row.launchJson);
  return Boolean(launch && launch.checkpointReviewId);
}

/* ------------------------------------------------------------------ *
 * per-arm aggregation
 * ------------------------------------------------------------------ */

/**
 * The cost split of one arm: totals, the lead/worker/reviewer thirds, and the per-model totals. The
 * lead's own calls are the arm's lead money; a descendant's calls are reviewers (its launch carried a
 * `checkpointReviewId`) or workers, otherwise.
 */
function costOfArm(laneSessions, usageBySession, children, reviewerIds, landed) {
  let leadMicros = 0;
  let workerMicros = 0;
  let reviewerMicros = 0;
  const byModel = new Map();
  const add = (sessionId, bucket) => {
    for (const call of usageBySession.get(sessionId) || []) {
      const micros = toNumber(call.costMicros);
      if (bucket === 'lead') leadMicros += micros;
      else if (bucket === 'reviewer') reviewerMicros += micros;
      else workerMicros += micros;
      const model = text(call.model) || 'unknown';
      byModel.set(model, (byModel.get(model) || 0) + micros);
    }
  };
  for (const lead of laneSessions) {
    add(lead, 'lead');
    for (const child of descendantsOf(lead, children)) add(child, reviewerIds.has(child) ? 'reviewer' : 'worker');
  }
  const total = leadMicros + workerMicros + reviewerMicros;
  return {
    total_usd: microsToUsd(total),
    lead_usd: microsToUsd(leadMicros),
    workers_usd: microsToUsd(workerMicros),
    reviewers_usd: microsToUsd(reviewerMicros),
    per_landed_usd: landed > 0 ? microsToUsd(total / landed) : null,
    by_model: Object.fromEntries([...byModel].sort((a, b) => a[0].localeCompare(b[0])).map(([model, micros]) => [model, microsToUsd(micros)])),
  };
}

/** The checkpoint column of one arm, over the arm's own ticket reviews. */
function checkpointsOfArm(armReviews) {
  const byLane = new Map();
  for (const row of armReviews) {
    const ticket = text(row.ticketId);
    if (!byLane.has(ticket)) byLane.set(ticket, []);
    byLane.get(ticket).push(row);
  }
  let confirmed = 0;
  for (const rows of byLane.values()) {
    const diff = rows.filter((row) => text(row.kind) === 'diff').sort((a, b) => (parseTime(a.requestedAt) || 0) - (parseTime(b.requestedAt) || 0));
    for (let index = 0; index < diff.length; index += 1) {
      const row = diff[index];
      if (text(row.state) !== 'done' || text(row.verdict) !== 'request_changes') continue;
      // A catch is CONFIRMED when a LATER review of the same lane approves a DIFFERENT tree.
      const confirmedHere = diff.slice(index + 1).some((later) => text(later.state) === 'done'
        && text(later.verdict) === 'approve' && text(later.tree) !== text(row.tree));
      if (confirmedHere) confirmed += 1;
    }
  }
  const doneRows = armReviews.filter((row) => text(row.state) === 'done');
  return {
    diff: armReviews.filter((row) => text(row.kind) === 'diff').length,
    plan: armReviews.filter((row) => text(row.kind) === 'plan').length,
    approve: doneRows.filter((row) => text(row.verdict) === 'approve').length,
    request_changes: doneRows.filter((row) => text(row.verdict) === 'request_changes').length,
    confirmed_catches: confirmed,
    invalid: armReviews.filter((row) => text(row.state) === 'invalid').length,
    median_confidence: {
      approve: median(doneRows.filter((row) => text(row.verdict) === 'approve').map((row) => row.confidence)),
      request_changes: median(doneRows.filter((row) => text(row.verdict) === 'request_changes').map((row) => row.confidence)),
    },
  };
}

/** receipt_violations (arm B only): non-merge commits whose tree carries no done/approve review. */
function receiptViolations(landedLaneJobs, jobCommits, approvedTrees) {
  let violations = 0;
  for (const jobId of landedLaneJobs) {
    for (const commit of jobCommits[jobId] || []) {
      if (!commit || commit.isMerge) continue;
      if (commit.cleanMergeReplay) continue;
      const tree = text(commit.tree);
      if (tree && approvedTrees.has(tree)) continue;
      violations += 1;
    }
  }
  return violations;
}

/** plan_compliance (arm B only): the share of big-diff B lanes with a plan review first. */
function planCompliance(landedLaneTickets, reviewsByTicket, laneDiff) {
  let denominator = 0;
  let numerator = 0;
  for (const ticket of landedLaneTickets) {
    const diff = laneDiff[ticket] || {};
    const areas = Array.isArray(diff.areas) ? diff.areas : [];
    const lines = toNumber(diff.changedLines);
    if (areas.length < PLAN_COMPLIANCE_AREAS && lines < PLAN_COMPLIANCE_LINES) continue;
    denominator += 1;
    const rows = reviewsByTicket.get(ticket) || [];
    const firstDiff = rows
      .filter((row) => text(row.kind) === 'diff')
      .map((row) => parseTime(row.requestedAt))
      .filter((ms) => ms !== null)
      .sort((a, b) => a - b)[0];
    if (firstDiff === undefined) continue;
    const planFirst = rows.some((row) => text(row.kind) === 'plan'
      && parseTime(row.requestedAt) !== null && parseTime(row.requestedAt) < firstDiff);
    if (planFirst) numerator += 1;
  }
  return denominator > 0 ? round(numerator / denominator, 6) : null;
}

/** escalations: lanes whose choice source is `escalation`, or whose history shows a switch. */
function escalationsOfArm(armLanes) {
  let count = 0;
  const byTrigger = new Map();
  const bump = (trigger) => {
    count += 1;
    byTrigger.set(trigger, (byTrigger.get(trigger) || 0) + 1);
  };
  for (const lane of armLanes) {
    const choice = asObject(lane.modelChoice) || {};
    const history = Array.isArray(choice.history) ? choice.history.filter((entry) => entry && typeof entry === 'object') : [];
    const models = new Set(history.map((entry) => text(entry.model)).filter(Boolean));
    if (text(choice.source) === 'escalation') bump(text(choice.reason) || 'escalation');
    else if (models.size > 1) bump('history_switch');
  }
  return { count, by_trigger: Object.fromEntries([...byTrigger].sort((a, b) => a[0].localeCompare(b[0]))) };
}

/**
 * One arm's columns. `arm` is 'A' or 'B'; `ctx` carries the joined world (see buildTrialReport).
 */
function buildArm(arm, ctx) {
  const { laneByTicket, jobs, reviews, usageBySession, questions, gitFacts } = ctx;
  const armEnrollments = ctx.enrollments.filter((row) => text(row.arm) === arm);
  // JOIN: an enrollment counts only when a `program_lanes` row exists for its ticket.
  const armLanes = [];
  for (const enrollment of armEnrollments) {
    const lane = laneByTicket.get(text(enrollment.ticketId));
    if (lane) armLanes.push(lane);
  }
  const enrolled = armLanes.length;
  const endedLanes = armLanes.filter((lane) => lane.ended !== null && lane.ended !== undefined);
  const open = enrolled - endedLanes.length;
  const armTickets = new Set(armLanes.map((lane) => text(lane.ticketId)));

  const landedRows = landedJobRows(jobs);
  const reverted = new Set((gitFacts.revertedJobIds || []).map(text));
  const byLaneJobs = new Map();
  const failedBefore = new Set();
  for (const lane of endedLanes) {
    const branch = laneBranch(lane);
    const laneJobs = jobs.filter((job) => jobBelongsToLane(job, lane, branch));
    byLaneJobs.set(text(lane.ticketId), laneJobs);
    const landedStamps = laneJobs.filter((job) => text(job.state) === 'landed').map(jobTimeOf).filter((ms) => ms !== null);
    if (landedStamps.length) {
      const firstLanding = Math.min(...landedStamps);
      const failed = laneJobs.some((job) => text(job.state) === 'failed' && jobTimeOf(job) !== null && jobTimeOf(job) < firstLanding);
      if (failed) failedBefore.add(text(lane.ticketId));
    }
  }
  const landedLanes = endedLanes.filter((lane) => (byLaneJobs.get(text(lane.ticketId)) || []).some((job) => text(job.state) === 'landed'));

  let landedClean = 0;
  let fixes = 0;
  for (const lane of landedLanes) {
    const laneJobs = byLaneJobs.get(text(lane.ticketId)) || [];
    const laneLandedIds = laneJobs.filter((job) => text(job.state) === 'landed').map((job) => text(job.id));
    const revertedHere = laneLandedIds.some((id) => reverted.has(id));
    const taskRows = laneJobs.filter((job) => text(job.state) === 'landed').map((job) => ({ session: jobSession(job), ts: jobTimeOf(job), paths: jobPathsOf(job) }));
    const refixed = refixedCount(taskRows, landedRows);
    fixes += refixed;
    if (!revertedHere && refixed === 0) landedClean += 1;
  }

  // rework: failed-before-landing lanes + the lane's workers' reworked/redone labels.
  const labelRework = new Set();
  for (const lane of endedLanes) {
    const lead = text(lane.ctmSessionId);
    if (!lead) continue;
    for (const sessionId of [lead, ...descendantsOf(lead, ctx.children)]) {
      const label = text(ctx.labelByWorker.get(sessionId)).trim().toLowerCase();
      if (REWORK_LABELS.has(label)) labelRework.add(sessionId);
    }
  }
  const rework = failedBefore.size + labelRework.size;

  const ownerCorrections = questions.filter((row) => {
    if (!row) return false;
    if (text(row.kind) === 'program') return text(row.decidedBy) === 'owner' && armTickets.has(text(row.ticketId));
    if (text(row.kind) === 'owner') return armLanes.some((lane) => text(lane.ctmSessionId) && text(lane.ctmSessionId) === text(row.sessionId));
    return false;
  }).length;

  const laneSessions = armLanes.map((lane) => text(lane.ctmSessionId)).filter(Boolean);
  const cost = costOfArm(laneSessions, usageBySession, ctx.children, ctx.reviewerIds, landedLanes.length);

  const armReviews = reviews.filter((row) => armTickets.has(text(row.ticketId)));
  const approvedTrees = new Set(armReviews.filter((row) => text(row.state) === 'done' && text(row.verdict) === 'approve').map((row) => text(row.tree)));
  const landedLaneJobs = landedLanes.flatMap((lane) => (byLaneJobs.get(text(lane.ticketId)) || [])
    .filter((job) => text(job.state) === 'landed').map((job) => text(job.id)));
  const isB = arm === 'B';

  return {
    arm,
    enrolled,
    ended: endedLanes.length,
    open,
    landed: landedLanes.length,
    landed_clean: landedClean,
    clean_rate: endedLanes.length ? round(landedClean / endedLanes.length, 6) : null,
    clean_rate_ci: wilsonInterval(landedClean, endedLanes.length),
    rework,
    fixes_7d: fixes,
    owner_corrections: ownerCorrections,
    cost,
    checkpoints: checkpointsOfArm(armReviews),
    receipt_violations: isB ? receiptViolations(landedLaneJobs, gitFacts.jobCommits || {}, approvedTrees) : null,
    plan_compliance: isB ? planCompliance(landedLanes.map((lane) => text(lane.ticketId)), ctx.reviewsByTicket, gitFacts.laneDiff || {}) : null,
    escalations: escalationsOfArm(armLanes),
  };
}

/** The verdict line: compares the two arms, or refuses under MIN_ENDED_PER_ARM ended lanes each. */
function verdictOf(armA, armB) {
  const n = { A: armA.ended, B: armB.ended };
  if (n.A < MIN_ENDED_PER_ARM || n.B < MIN_ENDED_PER_ARM) {
    return {
      too_few_lanes: true,
      n,
      within_10pts: null,
      cost_ratio_ok: null,
      line: `too few lanes (A n=${n.A}, B n=${n.B}; need ${MIN_ENDED_PER_ARM} ended lanes per arm)`,
    };
  }
  const gapPts = armA.clean_rate === null || armB.clean_rate === null
    ? null
    : Math.abs(armB.clean_rate - armA.clean_rate) * 100;
  const within10 = gapPts === null ? null : gapPts <= CLEAN_RATE_TOLERANCE_PTS;
  const perA = armA.cost.per_landed_usd;
  const perB = armB.cost.per_landed_usd;
  const costOk = perA === null || perB === null || perA === 0 ? null : perB <= COST_RATIO_MAX * perA;
  const yesNo = (value) => (value === null ? 'n/a' : (value ? 'yes' : 'no'));
  return {
    too_few_lanes: false,
    n,
    within_10pts: within10,
    cost_ratio_ok: costOk,
    line: `B within 10 pts of A: ${yesNo(within10)}; B cost/landed ≤ 0.5 × A: ${yesNo(costOk)} (n A=${n.A}, B=${n.B})`,
  };
}

/**
 * Build the whole two-arm report from plain rows. PURE — no I/O, no git, no database.
 *
 * @param {{trial?:object, enrollments?:Array, lanes?:Array, jobs?:Array, reviews?:Array, usage?:Array,
 *   workers?:Array, questions?:Array, gitFacts?:object}} input
 *   * `trial`       the trial row (camelCase, lib/lane-trial/store.js#toTrialRow) or null
 *   * `enrollments` `lane_trial_enrollments` rows (camelCase)
 *   * `lanes`       `program_lanes` rows (camelCase, lib/program/store-read.js#toLaneRow)
 *   * `jobs`        landing-queue job records (their `state`, `submittedBy.session`, `branch`,
 *                   `timestamps`, `progress`, and a changed-paths list where present)
 *   * `reviews`     `checkpoint_reviews` rows (camelCase)
 *   * `usage`       `[{sessionId, model, costMicros}]` from `usage_calls`
 *   * `workers`     `[{ctmSessionId, parentCtmSessionId, launchJson, label}]` from `worker_sessions`
 *                   (`label` is the brain's `helper_outcomes` label for that worker, when read)
 *   * `questions`   `[{kind:'program'|'owner', ticketId, sessionId, decidedBy}]`
 *   * `gitFacts`    `{revertedJobIds?:string[], jobCommits?:{jobId:commit[]},
 *                   laneDiff?:{ticketId:{areas:string[], changedLines:number}}}` — `revertedJobIds` is
 *                   the rule's output (lib/lane-trial/guardrail.js#evaluateGuardrail), `jobCommits`
 *                   are `{oid, tree, isMerge, cleanMergeReplay}` rows from `git log`
 * @param {{now?:string|number}} [options] the report's own clock (accepted for callers; the columns are
 *   all functions of the rows)
 * @returns {{trial:object|null, arms:{A:object, B:object}, verdict:object}}
 */
function buildTrialReport(input = {}, options = {}) {
  const rows = input || {};
  const enrollments = Array.isArray(rows.enrollments) ? rows.enrollments : [];
  const lanes = Array.isArray(rows.lanes) ? rows.lanes : [];
  const jobs = Array.isArray(rows.jobs) ? rows.jobs : [];
  const reviews = Array.isArray(rows.reviews) ? rows.reviews : [];
  const usage = Array.isArray(rows.usage) ? rows.usage : [];
  const workers = Array.isArray(rows.workers) ? rows.workers : [];
  const questions = Array.isArray(rows.questions) ? rows.questions : [];
  const gitFacts = rows.gitFacts && typeof rows.gitFacts === 'object' ? rows.gitFacts : {};

  const laneByTicket = new Map();
  for (const lane of lanes) {
    if (lane) laneByTicket.set(text(lane.ticketId), lane);
  }
  const usageBySession = new Map();
  for (const call of usage) {
    if (!call) continue;
    const sessionId = text(call.sessionId);
    if (!sessionId) continue;
    if (!usageBySession.has(sessionId)) usageBySession.set(sessionId, []);
    usageBySession.get(sessionId).push(call);
  }
  const labelByWorker = new Map();
  for (const row of workers) {
    if (row && text(row.ctmSessionId)) labelByWorker.set(text(row.ctmSessionId), text(row.label));
  }
  const reviewerIds = new Set(workers.filter((row) => row && isReviewerWorker(row)).map((row) => text(row.ctmSessionId)));
  const reviewsByTicket = new Map();
  for (const row of reviews) {
    if (!row) continue;
    const ticket = text(row.ticketId);
    if (!reviewsByTicket.has(ticket)) reviewsByTicket.set(ticket, []);
    reviewsByTicket.get(ticket).push(row);
  }

  const ctx = {
    enrollments, jobs, reviews, usageBySession, workers, questions, gitFacts,
    laneByTicket, labelByWorker, reviewerIds, reviewsByTicket, children: childIndex(workers),
    now: options && options.now !== undefined ? options.now : null,
  };
  const armA = buildArm('A', ctx);
  const armB = buildArm('B', ctx);
  const trial = rows.trial || null;
  return {
    trial: trial
      ? { id: text(trial.id), program_id: text(trial.programId), state: text(trial.state), target_per_arm: toNumber(trial.targetPerArm) }
      : null,
    arms: { A: armA, B: armB },
    verdict: verdictOf(armA, armB),
  };
}

module.exports = {
  buildTrialReport,
  wilsonInterval,
  median,
  MICROS_PER_USD,
  // The per-arm cost helpers (additive export, no behaviour change): the fair-compare harness's
  // read-only cost reader (bin/lib/fair-compare/cost.js) reuses these instead of forking copies.
  childIndex,
  descendantsOf,
  costOfArm,
  MIN_ENDED_PER_ARM,
  CLEAN_RATE_TOLERANCE_PTS,
  COST_RATIO_MAX,
  PLAN_COMPLIANCE_AREAS,
  PLAN_COMPLIANCE_LINES,
  REWORK_LABELS,
};
