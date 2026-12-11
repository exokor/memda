'use strict';

// THE TICK-SIDE NO-PROGRESS TAKEOVER
// (T7) and its HANDOFF.
//
// (WHERE IT IS EVALUATED). A final-policy lane (`reviewPolicy:'final'`, or `'final2'`) whose
// lead is NOT on the TL model is evaluated once per program-watchdog tick (WATCHDOG.tickMs = 60 s,
// lib/program/watchdog.js), through
// the UNCHANGED lib/program/escalation.js#applyReportBoundary — the same boundary the report route and
// the stall hook already apply. A stalled lane produces neither a settle nor a report, so only the tick
// can notice it has stopped making progress.
//
// (ECONOMY ONLY, SILENTLY). A T7 verdict on a lane already on the TL model is refused by the
// boundary itself (`escalation_target_same_model`, no event) — so this module never calls the boundary
// for such a lane in the first place: a post-takeover Opus lane must not re-raise the refusal every
// tick. The one exception is a recorded choice carrying `model_switch_failed` (own retry, see
// `switchFailedOf` below): that lane is handed to the boundary so its bounded retry runs.
//
// (HANDOFF WITHOUT A SETTLE). A T7 escalation delivers the block
// (lib/lane-review/final-review.js#renderTakeoverHandoff — IMPORTED, never edited here) as ONE CTM lane
// message of kind `correction`, built from the lane's NEWEST final-review row when one exists, else
// from the lane branch + its HEAD with no findings. The trigger is recorded on that newest row (when
// there is one) through the lane-review store's own writer op `markFinalReviewEscalated`.
//
// (FAIL CLOSED). An unreadable ledger, git or marker is NO T7 for that tick, REPORTed naming the
// LANE (never a session id). Every fault in this module is caught and reported — it is called from a
// 60 s tick, so nothing here may ever throw into it.
//
// NOT the trigger itself: the active-minute arithmetic, the progress events  and the
// exclusions  live in lib/lane-trial/escalation-inputs.js#noProgressInputOf (gathering) and the
// PURE lib/lane-review/no-progress.js#noProgressVerdict (the rule), and the trigger clause is
// lib/program/escalation.js#escalationTrigger. This module only DECIDES WHETHER TO ASK and then delivers.

const { renderTakeoverHandoff } = require('../lane-review/final-review');
// When the boundary's
// answer is a FRESH-TAKEOVER escalation (`mode:'fresh_worker'`), the lead gets the takeover text instead
// of the model-switch handoff — the lane's lead keeps its own model, and a fresh worker runs the fix.
const { renderFreshTakeoverHandoff } = require('../lane-review/fresh-takeover');
const { listFinalReviews, findingsLedger } = require('../lane-review/store');
const { NO_PROGRESS_TRIGGER } = require('../lane-review/constants');
const { trialEscalationInputs } = require('../lane-trial/escalation-inputs');
const { applyReportBoundary, isOnTlModel, switchFailedOf, collectLaneJobs } = require('./escalation');
const { getLane } = require('./store-read');

// a finding stays unresolved while its NEWEST status is one of these — `fixed` is not. The SAME
// three words lib/lane-review/final-review.js#OPEN_FINDING_STATUSES renders from, re-spelled here so a
// handoff built at the tick is byte-for-byte the block a handoff built at the settle produces.
const OPEN_FINDING_STATUSES = Object.freeze(['new', 'persisting', 'introduced_by_fix']);

/** Trimmed non-empty string test, spelled as lib/program/escalation.js spells it. */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The lane's worktree path (its placement), or '' — the SAME reader escalation-inputs.js uses. */
function laneCwd(lane) {
  return lane && lane.placement && lane.placement.workspace && lane.placement.workspace.path
    ? String(lane.placement.workspace.path) : '';
}

/**
 * The lane' s branch — its recorded worktree branch, else the integration target. The same three fallbacks lib/lane-review/final-review.js's own
 * `laneBranch`/`laneTargetBranch` pair reads, so the handoff names the same branch either way.
 */
function laneBranch(lane) {
  const ws = lane && lane.placement && lane.placement.workspace;
  if (ws && nonEmptyString(ws.branch)) return String(ws.branch).trim();
  const recorded = (lane && (lane.targetBranch || (lane.placement && lane.placement.targetBranch))) || '';
  return nonEmptyString(recorded) ? String(recorded).trim() : 'main';
}

/**
 * PURE: the handoff's FIELDS, from the facts the caller already gathered — the newest final-review
 * row (`null` when the lane has none), the open findings ledger, the lane and the resolved HEAD. No
 * db, no clock, no I/O, exactly like lib/lane-review/final-review.js#takeoverFields, so the block's
 * bytes are a table rather than an integration.
 *
 * @param {{lane?:object, row?:object|null, findings?:Array<object>, head?:string, escalation?:object}} input
 * @returns {object} the `renderTakeoverHandoff` input
 */
function buildNoProgressHandoff({ lane, row, findings, head, escalation } = {}) {
  const openFindings = (Array.isArray(findings) ? findings : [])
    .filter((entry) => entry && entry.severity === 'blocking' && OPEN_FINDING_STATUSES.includes(entry.status))
    .map((entry) => ({
      id: entry.findingId, severity: entry.severity, status: entry.status,
      round: entry.roundFirstSeen, file: entry.file, line: entry.line, text: entry.text,
    }));
  // The "from" model is the row's own record of what the lead ran when it reviewed the head; a lane
  // with no row at all has only its recorded choice to name.
  const fromModel = row && nonEmptyString(row.leadModel)
    ? row.leadModel
    : (lane && lane.modelChoice && nonEmptyString(lane.modelChoice.model) ? String(lane.modelChoice.model) : '');
  // the row is the authority when one exists (its head IS the reviewed content); otherwise the
  // lane's branch HEAD, read through the injected git seam.
  const resolvedHead = String((row && row.head) || head || '');
  return {
    fromModel,
    toModel: escalation && escalation.model_choice ? escalation.model_choice.model : '',
    trigger: escalation && escalation.trigger,
    evidence: escalation && escalation.evidence,
    branch: laneBranch(lane),
    head: resolvedHead,
    mergeBase: row ? row.mergeBase : '',
    // the reviewed diff's side-file, exactly the name requestFinalReview writes.
    diffPath: `.ctm-checkpoint/final-${resolvedHead.slice(0, 12)}.diff`,
    openFindings,
    landingReds: escalation && Array.isArray(escalation.landing_reds) ? escalation.landing_reds : [],
  };
}

/** The lane worktree HEAD through the injected git seam, or '' — a read failure only costs the block
 *  its head (and its diff path), never the handoff ("else the lane branch + HEAD"). */
async function laneHead(lane, git) {
  const cwd = laneCwd(lane);
  if (!cwd || typeof git !== 'function') return '';
  const result = await git(cwd, ['rev-parse', 'HEAD']);
  return result && result.ok === true ? String(result.stdout || '').trim() : '';
}

/**
 * DELIVER the T7 takeover — ONE CTM lane message of kind `correction` through the injected
 * `deliverToLane({ticketId, kind, text})` (lib/program/program-ops.js), and the trigger recorded on the
 * lane's NEWEST final-review row when one exists, through the lane-review store's writer op
 * `markFinalReviewEscalated` (lib/storage/lane-review-store.js).
 *
 * A throw from `deliverToLane` propagates to the caller (`createNoProgressCheck` catches and REPORTS
 * it): a delivery that did not happen must never be reported as `delivered`.
 *
 * @param {{ticketId:string, escalation:object, lane?:object}} input `lane` is the caller's PRE-boundary
 *   lane snapshot: the boundary has already rewritten the row's recorded choice by the time the handoff
 *   is built, so only a snapshot can name the model the lane was ACTUALLY on (the role `row.leadModel`
 *   plays in lib/lane-review/final-review.js#takeoverFields). Absent, the lane is read back by ticket.
 * @param {{db:object|Function, git?:Function, deliverToLane:Function, laneReviewStoreMutate?:Function}} deps
 * @returns {Promise<{delivered:boolean, reviewId?:string}>}
 */
async function deliverNoProgressTakeover({ ticketId, escalation, lane: givenLane } = {}, deps = {}) {
  const handle = typeof deps.db === 'function' ? deps.db() : deps.db;
  const lane = givenLane && (givenLane.ticketId || givenLane.placement) ? givenLane : getLane(handle, ticketId);
  if (!lane) return { delivered: false };
  // the NEWEST row decides head/mergeBase/leadModel; `listFinalReviews` orders newest first.
  const rows = listFinalReviews(handle, ticketId);
  const row = rows.length ? rows[0] : null;
  const findings = row ? findingsLedger(handle, ticketId) : [];
  const head = row ? '' : await laneHead(lane, deps.git);
  // A fresh-takeover escalation delivers the takeover text (the lead's model is unchanged).
  const text = escalation && escalation.mode === 'fresh_worker'
    ? renderFreshTakeoverHandoff({
      trigger: escalation.trigger,
      evidence: escalation.evidence,
      model: escalation.model,
      workerId: escalation.worker_ctm_session_id,
      briefPath: escalation.brief_path,
      branch: laneBranch(lane),
      head: String((row && row.head) || head || ''),
      landingReds: escalation.landing_reds,
    })
    : renderTakeoverHandoff(buildNoProgressHandoff({ lane, row, findings, head, escalation }));
  if (typeof deps.deliverToLane !== 'function') return { delivered: false };
  await deps.deliverToLane({ ticketId, kind: 'correction', text });
  if (!row) return { delivered: true };
  try {
    deps.laneReviewStoreMutate('markFinalReviewEscalated', { id: row.id, trigger: escalation && escalation.trigger });
  } catch (error) {
    // REPORT: the handoff still went out; only the row's trigger column is missing (a later boundary
    // re-derives it), never a reason to withhold delivery.
    console.warn(`[program-watchdog] could not record escalated_trigger for ${row.id}: ${(error && error.message) || error}`);
  }
  return { delivered: true, reviewId: row.id };
}

/**
 * The per-tick T7 CHECK, built once per watchdog (its in-flight guard lives exactly
 * as long as the watchdog does).
 *
 * PER CALL:
 *   1. skip an ended lane, a lane with no ticket id, and a lane already on the TL model per
 *      `isOnTlModel` — UNLESS its recorded choice carries `switchFailedOf` (then fall through so the
 *      boundary's own bounded retry runs);
 *   2. a per-lane IN-FLIGHT guard: a second call for the same lane while one is running is
 *      `{skipped:'in_flight'}`;
 *   3. `trialEscalationInputs({ticketId, landingJobs}, deps)` — landing jobs via the same
 *      `collectLaneJobs(lane, reports, readLandingJob)` the boundary uses. A `noProgress` that is null
 *      or `fire !== true` answers `{escalated:false, reason:'no_trigger'}` and calls NOTHING: the
 *      boundary reconciles models and applies pending EM choices, which must stay on their own
 *      boundaries (a lane that is not due must not be re-boundaried every 60 s);
 *   4. only when due, `applyReportBoundary({ticketId, readLandingJob}, deps)`; when it answers
 *      `{escalated:true, trigger:'T7'}`, `deliverNoProgressTakeover` runs EXACTLY ONCE. A boundary that
 *      escalated on a more specific verdict instead (T1..T5 win `escalationTrigger` order) delivers no
 *      T7 handoff and answers `{escalated:false, reason:'not_t7', trigger}` — the T7 block is T7's alone.
 *
 * @param {{db:object|Function, mutate?:Function, readLandingJob?:Function, git?:Function,
 *   runReadPoolOp?:Function, getDbPath?:Function, deliverToLane?:Function, laneReviewStoreMutate?:Function,
 *   usageLimitService?:object|Function, now?:Function|Date|string, staffingDeps?:object,
 *   switchLeadModel?:Function, router?:object, apply?:Function}} deps the stall hook's deps plus the
 *   T7 read seams (`git`, `runReadPoolOp`, `getDbPath`) and the handoff's (`deliverToLane`,
 *   `laneReviewStoreMutate`). `apply` is the boundary seam a test injects.
 * @returns {Function} `async ({lane, reports}) => object` — never throws, never rejects.
 */
function createNoProgressCheck(deps = {}) {
  const apply = typeof deps.apply === 'function' ? deps.apply : applyReportBoundary;
  const inFlight = new Set();

  return async function noProgressCheck({ lane, reports } = {}) {
    const slug = lane && lane.slug ? String(lane.slug) : '';
    const ticketId = lane && lane.ticketId ? String(lane.ticketId).trim() : '';
    if (!lane || !ticketId || lane.ended) return { skipped: 'no_lane' };
    // an economy-only trigger. A lane already on the TL model has nothing to switch TO, and the
    // boundary would refuse it (`escalation_target_same_model`) — so T7 is not even evaluated for it.
    // EXCEPT a lane whose recorded choice carries the failed-switch marker: `retryFailedSwitch` inside
    // the boundary is what converges it, and withholding the call would strand it .
    if (isOnTlModel(lane, deps) && !switchFailedOf(lane.modelChoice)) return { skipped: 'on_tl_model' };
    if (inFlight.has(ticketId)) return { skipped: 'in_flight' };
    inFlight.add(ticketId);
    try {
      const handle = typeof deps.db === 'function' ? deps.db() : deps.db;
      if (!handle) return { skipped: 'no_store' };
      const jobs = collectLaneJobs(lane, Array.isArray(reports) ? reports : [], deps.readLandingJob);
      const inputs = await trialEscalationInputs({ ticketId, landingJobs: jobs }, { ...deps, db: handle });
      const noProgress = inputs && inputs.noProgress;
      // Not due (or the read failed closed): the boundary must NOT run — it reconciles the model
      // and applies a pending EM choice, and those belong to their own boundaries.
      if (!noProgress || noProgress.fire !== true) return { escalated: false, reason: 'no_trigger' };
      const answer = await apply({ ticketId, readLandingJob: deps.readLandingJob }, { ...deps, db: handle });
      if (!answer || answer.escalated !== true) {
        return { escalated: false, reason: (answer && answer.reason) || 'no_trigger' };
      }
      // The boundary escalated — but T1..T5 win its order, so a lane with BOTH a no-progress level and an
      // earlier verdict takes that verdict. The T7 handoff is T7's alone, so this module delivers
      // nothing; it reports the trigger that WAS applied rather than a misleading `no_trigger`.
      if (answer.trigger !== NO_PROGRESS_TRIGGER) {
        return { escalated: false, reason: 'not_t7', trigger: answer.trigger };
      }
      // `lane` is the PRE-boundary snapshot: the boundary above has already rewritten the row's recorded
      // choice, so handing it on is what lets a rowless handoff name the model the lane really left.
      const delivered = await deliverNoProgressTakeover({ ticketId, escalation: answer, lane }, { ...deps, db: handle });
      return { escalated: true, trigger: NO_PROGRESS_TRIGGER, ...delivered };
    } catch (error) {
      // REPORT: a failed evaluation is NO T7 for this tick — the next tick re-derives the same
      // level-triggered fact. The line names the LANE, never a session id.
      console.error(`[program-watchdog] no-progress check failed for lane ${slug}:`, (error && error.message) || error);
      return { escalated: false, reason: 'error' };
    } finally {
      inFlight.delete(ticketId);
    }
  };
}

/**
 * : the PRODUCTION deps of the no-progress step, built from the boot scope `S` — the
 * stall hook's own deps (`base`, spread first) plus the seams T7 alone needs:
 *
 *   * `git` — lib/lane-trial/checkpoint.js#defaultGit, the async runner the final-review door and the
 *     escalation inputs already share (never a sync git on the serving thread);
 *   * `runReadPoolOp` / `getDbPath` — the SAME read-pool client and core db path the settle's
 *     `readNewestCall` and the board's spend reader use, so the active-minute read pages through the
 *     process's one read pool (the read is async and never blocks the tick);
 *   * `deliverToLane` — lib/program/program-ops.js#deliverToLane, the INTERNAL CTM lane delivery
 *     (`from:'CTM'`), bound to this process's program store writer. `S.deliverToLane`, when the boot
 *     scope publishes one, wins;
 *   * `laneReviewStoreMutate` — the lane-review owner store (`S.dbModule.laneReviewStoreMutate`), the
 *     same binding lib/api/programs/init/01.js#finalReviewDeps reaches.
 *
 * @param {object} S the server boot scope (server/init/14.js)
 * @param {object} base the stall hook's resolved deps (`{db, mutate, router, readLandingJob, …}`),
 *   spread through so the boundary and the inputs reader see exactly one dep set.
 * @returns {object} the `createNoProgressCheck` deps
 */
function productionNoProgressDeps(S, base = {}) {
  const scope = S && typeof S === 'object' ? S : {};
  const dbModule = scope.dbModule;
  const resolveDb = () => (typeof base.db === 'function' ? base.db() : base.db);
  const programOps = require('./program-ops');
  return {
    ...base,
    git: typeof base.git === 'function' ? base.git : require('../lane-trial/checkpoint').defaultGit,
    runReadPoolOp: (op, payload, options) => require('../read-pool-client').requestOnActiveReadPool(op, payload, options),
    getDbPath: () => (dbModule && typeof dbModule.getDbPath === 'function' ? String(dbModule.getDbPath() || '') : ''),
    deliverToLane: typeof scope.deliverToLane === 'function'
      ? (args) => scope.deliverToLane(args, { db: resolveDb(), mutate: base.mutate })
      : (args) => programOps.deliverToLane(args, { db: resolveDb(), mutate: base.mutate }),
    laneReviewStoreMutate: (op, args) => {
      if (dbModule && typeof dbModule.laneReviewStoreMutate === 'function') return dbModule.laneReviewStoreMutate(op, args);
      const error = new Error('program/watchdog: no lane-review store is configured');
      error.code = 'store_unavailable';
      throw error;
    },
    // With the
    // fresh-takeover flag ON, the T7 boundary LAUNCHES a fresh worker — so the tick's deps carry the same
    // seams the settle's boundary does (a launch/resume, the marker, the ledger, the brief writer).
    createWorkerSession: (...args) => require('../session-create/delegate-worker').createWorkerSession(...args),
    resumeWorkerSession: (...args) => require('../session-create/delegate-worker').resumeWorkerSession(...args),
    readLaneMarker: (worktreePath) => require('./lane-marker').readLaneMarker(worktreePath),
    readLaneCriteria: (handle, ticketId) => require('../storage/program-criteria-store').readLaneCriteria(handle, ticketId),
    findingsLedger: (handle, ticketId) => require('../lane-review/store').findingsLedger(handle, ticketId),
    writeSideFile: (cwd, name, content) => require('../lane-trial/checkpoint').writeSideFile(cwd, name, content),
  };
}

module.exports = {
  createNoProgressCheck,
  buildNoProgressHandoff,
  deliverNoProgressTakeover,
  productionNoProgressDeps,
  OPEN_FINDING_STATUSES,
};
