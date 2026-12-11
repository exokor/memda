'use strict';

// the ENFORCED final-review door — its request half (`requestFinalReview`), its pure verdict parser
// (`parseFinalVerdict`), its settle half (`settleFinalReview`) and the landing gate's pure coverage
// test (`receiptCovers`). One review per lane at a time, keyed on the HEAD SHA and bound to the diff's
// `git patch-id`.
//
// WHAT THIS MODULE IS NOT. It is not the trial's checkpoint door (lib/lane-trial/checkpoint.js keeps
// `requestCheckpoint`/`settleCheckpoint` and their tree-keyed receipts, byte-for-byte). It reuses that
// module's side-file writers and its atomic receipt write (one helper, two callers) rather than
// copying them, and it keeps the arm-B path untouched.
//
// NO DIRECT SESSION-CREATE EDGE. Exactly like checkpoint.js, this module must not require
// lib/session-create/delegate-worker: the launcher, the git runner, the clock, the id factory, the
// owner store write, the lane reader, the marker reader and lane-message delivery are all INJECTED
// deps. tools/dependency-lint.js would otherwise see the cycle
// final-review -> delegate-worker -> init/01 -> 02-retire-worker -> final-review.
//
// GIT IS ARGV, NEVER A SHELL, AND ASYNC. Every call is `git(cwd, args[, {input}])` — the same runner
// shape checkpoint.js uses (`{input}` feeds `git patch-id --stable`, which reads its patch from
// stdin). This runs on CTM's single serving thread, so nothing here blocks it.
//
// THE REVIEWER IS A PARAMETER, NEVER A CONSTANT. model/route come from the lane's TL default, resolved
// the ONE way escalation resolves it (`lib/program/staffing.js#resolveStaffing`), so nothing here
// hard-codes a model id.
//
// A `requested` ROW NEVER LOCKS A LANE OUT FOR GOOD. Before refusing `review_in_flight` the door
// settles a row whose worker already went terminal and marks `invalid`/`stale` a row that outlived
// REVIEW_STALE_MS — the SAME recovery the trial door documents, over this module's own store.

const { ProgramError } = require('../program/staffing');
const { getLane } = require('../program/store-read');
const laneStore = require('./store');
const trialStore = require('../lane-trial/store');
// The side-file writers, the git runner and the atomic receipt write live in ONE place
// (checkpoint.js) and are reused here — the trial receipt bytes never change.
const checkpoint = require('../lane-trial/checkpoint');
const brief = require('../lane-trial/checkpoint-brief');
const {
  REVIEW_POLICIES, REVIEWER_WARM_MS, REVIEWER_CONTEXT_MAX, ESCALATE_CONSECUTIVE_RC,
  FINAL_DIFF_MAX_BYTES, FINAL_RECEIPT_DIR, FINAL_RECEIPT_KIND, FINDING_STATUSES,
  FINDINGS_TEXT_MAX, HEAD_RE,
  // The two FIXER precedence/class sentences, ONE literal shared by the
  // correction text, the takeover handoff and fresh-brief.js's JOB_RULES (./note-test.js holds the
  // rule itself). (The reviewer-facing line lives in lane-trial/checkpoint-brief.js.)
  NOTE_TEST_PRECEDENCE_LINES,
  // Level L2
  // (`reviewPolicy:'final2'`) runs TWO blind final reviews per head, one per reviewer slot.
  isFinalPolicy, slotsFor, finalReceiptName,
  // The two correction-text headings, ONE literal each.
  DOUBTS_TO_TEST_HEADING, OPEN_QUESTIONS_HEADING,
} = require('./constants');
const {
  finalReviewPolicyEnabled, warmReviewerEnabled, reviewDoubtLedgerEnabled, noteTestPrecedenceEnabled, reviewerDoubtsEnabled,
  // The CTM-run importer receipt's switch.
  finalReviewTestReceiptEnabled,
  // The receipt-evidence switch (ON = check `test_run`/`probe_run`
  // against the probe_receipts store; OFF = the legacy regex checks).
  probeReceiptEvidenceEnabled,
  // The unchecked-decisive refusal switch (ON = a decisive reasoning belief refuses).
  uncheckedDecisiveRefusalEnabled,
} = require('./final-review-flag');
// The LEDGER
// COLLECTION — the lane's reports into the `<head12>[.s2].ledger.md` side file, plus the required-doubt
// round-trip and the settle/request façades the door calls (see the module's header).
const doubtLedger = require('./doubt-ledger');
// The side-file NAME (`<head12>[.s2].<ext>`) now lives with the ledger module — see its header.
const { sideFileName } = doubtLedger;

// The test-over-note RULE — the three finding fields, the
// `test_change_without_basis` refusal and the correction-listing suffix — extracted into a pure,
// dependency-free module (this door hub is at its file-size cap). The door keeps ONE-LINE calls; each
// takes the flag it already read, so with the flag off every call is the identity.
const noteTest = require('./note-test');
// The
// EVIDENCE rule — the four evidence fields on a finding/`doubts[]` row and the deterministic check that
// downgrades a `test_run`/`probe_run` to `reasoning` when its cited receipts do not hold (`./finding-evidence.js`,
// a pure leaf; the store/location I/O is injected through `ctx`, so this hub adds no reach edge).
const evidence = require('./finding-evidence');
// The takeover-handoff TEXT cluster
// (`renderTakeoverHandoff` + its two private render helpers), moved out of this door hub for its
// file-size cap. Re-exported below, so every existing caller (`lib/program/no-progress-takeover.js`, the
// settle tests) is byte-for-byte unchanged. A later round moved the 'final2' PAIR-COMPLETION cluster
// (`headRowsBySlot`/`pairOwnerSlot`, private here) to the same leaf, for the same cap.
const { renderTakeoverHandoff, headRowsBySlot, pairOwnerSlot } = require('./final-review-parts');
// The PURE warm/fresh decision. Re-exported below, so the
// one home of the rule is also the module the door documents; `./reviewer-pick` requires only
// `./constants`, so this edge adds no cycle and no eager chain.
const { pickReviewer } = require('./reviewer-pick');
// The WARM re-review cluster — the reviewer last-call
// read, the delta side file, the warm/fresh bridge (`selectReviewer`) and the resume path
// (`warmReReview`), plus the warm mode/reason constants — extracted into ./warm-review.js (this door hub
// is at its file-size cap). The door spreads its own store
// seams (`insertReviewRow`, `laneReviewMutate`, `readWorkerRow`) onto `d` at the call sites, so no edge
// comes back into this module. `REVIEWER_REASON_RESUME_FALLBACK` is re-imported for the fresh fallback.
const { warmReReview, selectReviewer, REVIEWER_REASON_RESUME_FALLBACK } = require('./warm-review');
// The CTM-RUN IMPORTER RECEIPT — the `T<round>-<k>` findings a red-at-head,
// green-at-merge-base test produces. The module owns the run, the in-memory promise map and the side
// file; this door keeps ONE-LINE calls (the hub is at its file-size cap). The `.tests.md` side-file name
// and the budget live there too, so nothing is re-spelled here.
//
// It is DEVELOPER tooling (it calls the repo-root `bin/` planner/cache modules), so it is NOT part of the
// packaged (create-memda) payload — in an installed runtime `require('./test-receipt')` throws
// MODULE_NOT_FOUND. Load it on FIRST USE and guarded, the sanctioned `optional_absent_owner_overlay`
// pattern (packages/installer/lib/runtime-closure-policy.json records this exact target): a missing module
// means "the receipt is unavailable", and every call site degrades to exactly the settle without the receipt — the
// brief names no `testsPath`, `startReceipt` starts nothing, and the settle joins nothing, so the
// reviewer's own verdict stands. `d.receiptModule` is the seam the tests use to force that state
// (`null` = unavailable); production never sets it.
let receiptModule;
let receiptModuleLoaded = false;
function testReceiptModule(d) {
  if (d && d.receiptModule !== undefined) return d.receiptModule;
  if (!receiptModuleLoaded) {
    receiptModuleLoaded = true;
    try {
      receiptModule = require('./test-receipt');
    } catch (error) {
      /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — the receipt is unmeasured */
      if (error && error.code === 'MODULE_NOT_FOUND') receiptModule = null;
      else throw error;
    }
  }
  return receiptModule;
}

/** The FULL side-file path a brief NAMES for this slot, or `''` when the receipt is unavailable (the flag
 *  is off, or the runtime ships no `./test-receipt`) — ONE expression, so the fresh brief and the warm
 *  continuation cannot drift apart, and a path is never named that the settle could not write. */
function receiptSidePathFor(d, cwd, head12, slot) {
  const receipt = testReceiptModule(d);
  return receipt ? receipt.receiptSidePath(cwd, checkpoint.BRIEF_DIR, head12, slot) : '';
}
// The
// fresh-takeover action. On an escalation whose `mode` is `fresh_worker` the lead gets the takeover
// handoff INSTEAD of the model-switch handoff; on a `request_changes` settle with NO new escalation the
// settle asks the action to resume the active takeover worker first (its non-null answer replaces the
// ordinary correction delivery). The action module holds no session-create edge, so this adds no cycle.
const { renderFreshTakeoverHandoff, continueFreshTakeover } = require('./fresh-takeover');
// The coverage rule and the ONE patch-id definition live in the LEAF `./receipt` (it
// requires nothing but `./constants`), so a caller that only needs them — the landing gate, reached by
// ~a quarter of all test files through lib/landing/submit.js — never drags in this module's staffing /
// checkpoint / store chain. Re-exported below, so every existing caller is unchanged.
const { PATCH_ID_ARGS, firstPatchIdField, receiptCovers } = require('./receipt');

/** The warm window, reused by the reviewer, is `stop-compact`'s MAX_IDLE_MS. Re-exported for callers. */
const REVIEW_STALE_MS = 40 * 60 * 1000;
/** The one fence the reviewer's verdict block carries. */
const VERDICT_RE = /```final-review-verdict\s*\n([\s\S]*?)```/g;
const VERDICTS = Object.freeze(['approve', 'request_changes']);
const SEVERITIES = Object.freeze(['blocking', 'nit']);
/** The parse refusals, in the order they are checked. */
const PARSE_REASONS = Object.freeze([
  'no_block', 'bad_json', 'head_mismatch', 'bad_verdict', 'bad_confidence', 'bad_finding', 'unknown_prior_id',
  'approve_with_blocking',
  // A test-changing finding must name its test and basis. Checked after
  // `approve_with_blocking`, before the doubt-coverage pair (the array order is the check order).
  'test_change_without_basis',
  // The doubt-coverage pair.
  'doubt_unchecked', 'real_gap_without_finding',
  // A decisive reasoning belief, door available, no `unsettleable` — decided at SETTLE.
  'unchecked_decisive',
]);
/** The reviewer modes a row records. A row launched fresh, or the warm re-review
 *  (./warm-review.js holds `REVIEWER_MODE_WARM` and the warm reasons). */
const REVIEWER_MODE_FRESH = 'fresh';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** A typed door refusal — CTM's own code, mapped to a status by `checkpointRefusalStatus`. */
function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

/**
 * Turn a launch-path refusal into a TYPED door refusal (never an uncaught 500), preserving the
 * code and the message — the same shape checkpoint.js's `launchRefusal` produces.
 * @param {Error & {code?:string, extra?:object}} error
 * @returns {ProgramError}
 */
function launchRefusal(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  const message = (error && error.message) || 'unknown error';
  if (code.startsWith('brief_')) {
    const detail = error && error.extra && typeof error.extra === 'object' ? error.extra : {};
    return refuse('final_review_brief_invalid', `The final-review brief was refused: ${message}`, { ...detail, cause_code: code });
  }
  if (code) return refuse('final_review_launch_refused', `The final-review worker launch was refused: ${message}`, { cause_code: code });
  return refuse('final_review_launch_failed', `The final-review worker launch failed: ${message}`, {});
}

/** The injected deps, defaulted — git/now/id/marker/reader/staffing are all overridable for tests. */
function baseDeps(deps = {}) {
  return {
    ...deps,
    git: typeof deps.git === 'function' ? deps.git : checkpoint.defaultGit,
    now: typeof deps.now === 'function' ? deps.now : (() => new Date().toISOString()),
    newReviewId: typeof deps.newReviewId === 'function' ? deps.newReviewId : (() => `frv_${cryptoBytes(8)}`),
    readLaneMarker: typeof deps.readLaneMarker === 'function' ? deps.readLaneMarker : defaultReadLaneMarker,
    readLaneBySession: typeof deps.readLaneBySession === 'function' ? deps.readLaneBySession : trialStore.readLaneBySession,
    // The lane's RECORDED done criteria (`program_lanes.done_criteria_json`), read through
    // the storage LEAF lib/storage/program-criteria-store.js (it requires nothing, so no cycle — the header
    // note's final-review -> delegate-worker edge stays absent). INJECTED like the module's other reads so a
    // test can stub it; the production default is a lazy require so this module holds no eager storage edge.
    readLaneCriteria: typeof deps.readLaneCriteria === 'function' ? deps.readLaneCriteria : defaultReadLaneCriteria,
    resolveStaffing: typeof deps.resolveStaffing === 'function' ? deps.resolveStaffing : defaultResolveStaffing,
    staffingDeps: deps.staffingDeps && typeof deps.staffingDeps === 'object' ? deps.staffingDeps : {},
    getWorkerSession: typeof deps.getWorkerSession === 'function' ? deps.getWorkerSession : null,
    // The warm path's three seams. `warmEnabled` is the flag (default ON in
    // source, read through lib/env-flags.js); `readNewestCall({ctmSessionId})` reads the reviewer's
    // newest usage call (INJECTED — this module keeps no edge into lib/program, so the read-pool op it
    // composes stays in lib/program/program-spend.js#readNewestCall); `resumeWorkerSession` is the
    // internal resume path, injected for exactly the reason `createWorkerSession` is (bin/
    // dependency-lint.js would otherwise see final-review -> delegate-worker -> init/01 ->
    // 02-retire-worker -> final-review).
    warmEnabled: deps.warmEnabled === undefined ? warmReviewerEnabled() : deps.warmEnabled === true,
    readNewestCall: typeof deps.readNewestCall === 'function' ? deps.readNewestCall : null,
    resumeWorkerSession: typeof deps.resumeWorkerSession === 'function' ? deps.resumeWorkerSession : null,
    // The doubt-ledger flag (the collection itself lives in ./doubt-ledger.js).
    doubtLedgerEnabled: deps.doubtLedgerEnabled === undefined ? reviewDoubtLedgerEnabled() : deps.doubtLedgerEnabled === true,
    // The CTM-run importer receipt. Same shape as `warmEnabled` /
    // `doubtLedgerEnabled` — the flag (default ON in source) unless a test names the answer outright.
    // `deps.runReceipt` (the whole run, injected by the tests) and `deps.receiptDeps` (the
    // per-seam overrides) ride the `...deps` spread above; production names neither, so the flag is live.
    receiptEnabled: deps.receiptEnabled === undefined ? finalReviewTestReceiptEnabled() : deps.receiptEnabled === true,
    // The receipt-evidence switch and its store seam. The flag (default ON)
    // unless a test names the answer outright; `lookupReceipts` is INJECTED (a test hands in a Map factory)
    // and defaults to the probe_receipts store over the `d.db` core handle — the SAME handle the program
    // tables share (`lib/db-domain-tables.js`), read through a LAZY require of the leaf `../storage/probe-receipt-store`
    // so this hub keeps no eager storage edge (the reach lint has no headroom). A read that throws answers
    // an empty Map (`./finding-evidence.js` makes the seam total), so a missing table downgrades the row
    // rather than failing the settle.
    receiptEvidence: deps.receiptEvidence === undefined ? probeReceiptEvidenceEnabled() : deps.receiptEvidence === true,
    lookupReceipts: typeof deps.lookupReceipts === 'function' ? deps.lookupReceipts : evidence.makeReceiptLookup(deps.db),
    // The refusal switch (flag default ON) plus the CTM-side budget fact.
    uncheckedDecisiveRefusal: deps.uncheckedDecisiveRefusal === undefined
      ? uncheckedDecisiveRefusalEnabled() : deps.uncheckedDecisiveRefusal === true,
    probeBudgetExhausted: deps.probeBudgetExhausted === true,
  };
}

function cryptoBytes(n) {
  return require('node:crypto').randomBytes(n).toString('hex');
}

/** The production marker reader (async, plain fs — no git subprocess). */
function defaultReadLaneMarker(worktreePath) {
  return require('../program/lane-marker').readLaneMarker(worktreePath);
}

/** The production TL-default resolver — required lazily so this module holds no eager staffing edge. */
function defaultResolveStaffing(role, harness, deps) {
  return require('../program/staffing').resolveStaffing(role, harness, deps);
}

/** The production done-criteria reader — required lazily so this module holds no eager storage edge. */
function defaultReadLaneCriteria(db, ticketId) {
  return require('../storage/program-criteria-store').readLaneCriteria(db, ticketId);
}

/** The owner write, or a coded refusal — the serving process holds no write handle. */
function laneReviewMutate(deps, op, args) {
  const write = deps.laneReviewStoreMutate;
  if (typeof write !== 'function') {
    throw refuse('store_unavailable', 'The lane-review owner store is not available on this server.', { op });
  }
  return write(op, args);
}

/** The lane's worktree path (its placement), or '' — one reader, shared by the door and the settle. */
function laneCwd(lane) {
  return lane && lane.placement && lane.placement.workspace && lane.placement.workspace.path
    ? String(lane.placement.workspace.path) : '';
}

/**
 * The lane's RECORDED done criteria as the reviewer context's `## Done criteria` block —
 * one `- C1 <text>` line per criterion from `readLaneCriteria(db, ticketId)`, which is FAIL-CLOSED on a
 * database without the column and returns `[{id, text}]`. When it returns `[]`, fall back to the lane
 * row's own `doneCriteriaMd` if non-empty; otherwise answer `''`, which `renderContext` renders as the
 * existing `(none recorded)`. A READ FAILURE is REPORTED (console.warn) and answers `''` — a broken
 * criteria read must never refuse the review.
 * @param {object} d the resolved door deps
 * @param {object} lane the lane row
 * @returns {string}
 */
function doneCriteriaMdFor(d, lane) {
  let criteria = [];
  try {
    criteria = d.readLaneCriteria(d.db, lane.ticketId) || [];
  } catch (error) {
    // REPORT: an unreadable criteria column is "no criteria" -- the review still opens.
    console.warn(`[final-review] could not read the done criteria for ${lane.ticketId}: ${error && error.message}`);
    criteria = [];
  }
  const lines = (Array.isArray(criteria) ? criteria : [])
    .filter((row) => row && nonEmptyString(row.id))
    .map((row) => `- ${String(row.id)} ${row.text === null || row.text === undefined ? '' : String(row.text)}`);
  if (lines.length) return lines.join('\n');
  return nonEmptyString(lane.doneCriteriaMd) ? String(lane.doneCriteriaMd) : '';
}

/** The integration target — the lane row's recorded target, else `main`. */
function laneTargetBranch(lane) {
  const recorded = (lane && (lane.targetBranch || (lane.placement && lane.placement.targetBranch))) || '';
  return nonEmptyString(recorded) ? String(recorded).trim() : 'main';
}

/** The reviewer slots the marker's policy needs, normalised (a non-final policy has none). */
function policySlots(policy) {
  return slotsFor(policy);
}

/** `requestFinalReview`'s payload a review worker's launch record carries — or null. PURE. */
function finalReviewOf(row) {
  let recipe = null;
  try {
    recipe = row && row.launch_json ? JSON.parse(row.launch_json) : null;
  } catch {
    // expected: an unreadable launch record carries no final-review payload — no review to settle
    return null;
  }
  const reviewId = recipe && recipe.finalReviewId ? String(recipe.finalReviewId) : '';
  if (!reviewId) return null;
  return { reviewId, cwd: String(recipe.cwd || ''), reportPath: String(recipe.reportPath || (row && row.report_path) || '') };
}

/** Whether a `requested` row has outlived REVIEW_STALE_MS. PURE. */
function isStale(row, nowIso) {
  const requestedMs = Date.parse(String((row && row.requestedAt) || ''));
  const nowMs = Date.parse(String(nowIso || ''));
  return Number.isFinite(requestedMs) && Number.isFinite(nowMs) && nowMs - requestedMs > REVIEW_STALE_MS;
}

/** A worker row for a session id, or null — an unreadable row is REPORTED, never thrown past the door. */
function readWorkerRow(d, workerId) {
  if (!workerId || typeof d.getWorkerSession !== 'function') return null;
  try {
    return d.getWorkerSession(workerId) || null;
  } catch (error) {
    // REPORT: an unreadable worker row is treated as unknown; the stale clock then decides.
    console.warn(`[final-review] could not read the worker row for ${workerId}: ${error && error.message}`);
    return null;
  }
}

/** Settle a stuck `requested` row: worker already terminal → settle it; past the stale clock → invalid. */
async function recoverStuckRequested(row, d) {
  const workerId = String(row.workerCtmSessionId || '');
  const workerRow = readWorkerRow(d, workerId);
  if (workerRow && workerRow.terminal_at) {
    const payload = finalReviewOf(workerRow) || { reviewId: row.id, cwd: '', reportPath: '' };
    await settleFinalReview({
      reviewId: payload.reviewId || row.id,
      workerCtmSessionId: workerId,
      terminalStatus: String(workerRow.terminal_status || '') === 'failed' ? 'failed' : 'completed',
      reportText: await checkpoint.readReportText(payload),
    }, { db: d.db, laneReviewStoreMutate: d.laneReviewStoreMutate, git: d.git, now: d.now, deliverToLane: d.deliverToLane });
    return;
  }
  if (isStale(row, d.now())) {
    laneReviewMutate(d, 'settleFinalReviewRow', {
      id: row.id, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
      invalidReason: 'stale', escalatedTrigger: null, settledAt: d.now(),
      workerCtmSessionId: row.workerCtmSessionId || null,
    });
  }
}

/**
 * Insert the `requested` row BEFORE the launch (or the resume). The partial unique index
 * `lane_final_reviews_open` then makes a concurrent second request a DATABASE fact — `review_in_flight`
 * — rather than a read-then-write window. Any other store failure is a server fault, not a refusal.
 * @param {object} d the resolved door deps
 * @param {object} args the store op's arguments (its `ticketId` names the lane in the refusal)
 */
function insertReviewRow(d, args) {
  try {
    laneReviewMutate(d, 'insertFinalReview', args);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw refuse('review_in_flight', 'A final review is already in flight for this lane.', { ticket_id: args.ticketId });
    }
    throw error; // RETHROW: any other store failure is a server fault, not a refusal
  }
}

/** The lane's reviewer: the TL default, resolved the ONE way escalation resolves it. */
async function resolveReviewerStaffing(d, lane) {
  let resolved;
  try {
    resolved = await d.resolveStaffing('tl', lane.harness, d.staffingDeps);
  } catch (error) {
    throw refuse('reviewer_unresolved', `Could not resolve the reviewer model: ${(error && error.message) || error}`, {
      cause_code: error instanceof ProgramError ? error.code : null,
    });
  }
  const reviewerModel = resolved && nonEmptyString(resolved.model) ? String(resolved.model) : '';
  if (!reviewerModel) throw refuse('reviewer_unresolved', 'The TL default names no reviewer model.', {});
  // A NATIVE TL default has no proxy route. `reviewer_route` is NOT NULL and the launch path
  // reads it as the sentinel `'native'`; the launch itself passes NO `route`, so createWorkerSession
  // resolves its built-in default alias (`proxy-route-readiness.js:59` `route || DEFAULT_ROUTE_ALIAS`
  // = 'anthropic-oauth'), which serves a claude worker with the explicit model — it does NOT refuse.
  const resolvedRoute = resolved && nonEmptyString(resolved.route) ? String(resolved.route) : '';
  return {
    reviewerModel,
    resolvedRoute,
    reviewerRoute: resolvedRoute || 'native',
    leadModel: lane && lane.modelChoice && nonEmptyString(lane.modelChoice.model) ? String(lane.modelChoice.model) : reviewerModel,
  };
}

/**
 * The FRESH reviewer: the context/brief side files, the row inserted BEFORE the launch, the
 * launch, and the bind. A failed launch settles the row `invalid`/`launch_failed` and rethrows typed, so
 * the lane is never locked out. `reviewerReason` is the pick's own reason (`no_prior`, `cache_lapsed`,
 * `warm_disabled`, … ) or `not_resumable` when this launch is the fallback from a refused warm resume.
 *
 * @returns {Promise<{workerCtmSessionId:string, workerGeneration:number}>}
 */
async function launchFreshReviewer(ctx, d) {
  const {
    callerCtmSessionId, lane, cwd, head, head12, mergeBase, patchId, round, reviewId, diffPath,
    reviewerModel, reviewerRoute, resolvedRoute, leadModel, reviewerReason, requestedAt, note, slot = 1,
    // The ledger side file this slot's brief NAMES (null when the flag is off).
    ledgerPath,
    // The conflicts the ledger sources record, handed straight to the
    // brief renderer so its "Raised doubts" section lists them (never a second read of the side file).
    conflicts = [],
    // The lane marker's work type and raise fields, read by the door
    // (`requestFinalReview` already holds the marker) and handed straight to the brief renderer.
    workType, raisedBy, raisedFrom,
  } = ctx;
  const contextPath = await checkpoint.writeSideFile(cwd, sideFileName(head12, slot, 'context.md'),
    brief.renderContext({ scopeMd: lane.scopeMd, doneCriteriaMd: doneCriteriaMdFor(d, lane), note }));
  // Each slot's ledger is its OWN (blind) — the brief never names the other slot's findings.
  const ledger = round >= 2 ? laneStore.findingsLedger(d.db, lane.ticketId, { slot }) : [];
  // The `.tests.md` FULL path the brief NAMES — the CTM-run
  // importer receipt's side file, written at SETTLE. The joined `cwd`+`BRIEF_DIR` path (never the bare
  // name: a reviewer handed only `final-<head12>.tests.md` cannot find it), for the SAME `cwd`
  // `joinReceipt` writes to. Empty when the flag is off, so the flag-off brief (and the pinned
  // bytes) is byte-for-byte what it was.
  const testsPath = d.receiptEnabled === false
    ? ''
    : receiptSidePathFor(d, cwd, head12, slot);
  const briefText = brief.renderFinalBrief({
    head, mergeBase, round, diffPath, contextPath, findings: ledger, workType, raisedBy, raisedFrom,
    ledgerPath, conflicts, testsPath,
  });
  const briefPath = await checkpoint.writeSideFile(cwd, sideFileName(head12, slot, 'md'), briefText);

  // The row is inserted BEFORE the launch, so the partial unique index turns a concurrent second
  // request into `review_in_flight` — the race is a database fact, not a read-then-write window.
  insertReviewRow(d, {
    id: reviewId,
    ticketId: lane.ticketId,
    reviewerSlot: slot,
    round,
    head,
    mergeBase,
    patchId,
    leadModel,
    workerCtmSessionId: null,
    workerGeneration: null,
    reviewerMode: REVIEWER_MODE_FRESH,
    reviewerReason,
    reviewerModel,
    reviewerRoute,
    state: 'requested',
    verdict: null,
    confidence: null,
    findingsCount: null,
    invalidReason: null,
    escalatedTrigger: null,
    requestedAt,
    settledAt: null,
  });

  let launched;
  try {
    launched = await d.createWorkerSession({
      briefPath,
      cwd,
      workerProfile: 'review',
      parentAgentSessionId: callerCtmSessionId,
      // No `route` when the TL default named none: createWorkerSession resolves its built-in default
      // alias from the model (proxy-route-readiness.js:59). A real route is passed through verbatim.
      ...(resolvedRoute ? { route: resolvedRoute } : {}),
      model: reviewerModel,
      finalReviewId: reviewId,
      title: 'final review',
      task: { class: 'review', summary: 'final review' },
    });
  } catch (error) {
    // A failed launch settles the row invalid so the lane is not locked out, then rethrows typed.
    try {
      laneReviewMutate(d, 'settleFinalReviewRow', {
        id: reviewId, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
        invalidReason: 'launch_failed', escalatedTrigger: null, settledAt: d.now(),
        workerCtmSessionId: null,
      });
    } catch (settleError) {
      // REPORT: the launch refusal is the answer the caller must see; a failed invalidate is secondary.
      console.warn(`[final-review] could not invalidate ${reviewId} after a failed launch: ${settleError && settleError.message}`);
    }
    throw launchRefusal(error);
  }
  const workerCtmSessionId = String((launched && (launched.ctm_session_id || launched.ctmSessionId)) || '');
  const rawGeneration = Number((launched && (launched.generation || launched.worker_generation)) || 1);
  const workerGeneration = Number.isFinite(rawGeneration) ? rawGeneration : 1;
  // Bind the launched worker to its row (the row existed before the launch). A worker that
  // already went terminal settled the row first — its own COALESCE keeps this id either way.
  if (workerCtmSessionId) {
    try {
      laneReviewMutate(d, 'attachFinalReviewWorker', { id: reviewId, workerCtmSessionId, workerGeneration });
    } catch (attachError) {
      // REPORT: the worker is launched and the caller must get its answer; an unbound id only costs the
      // stale-recovery / resume a lookup, never the review itself.
      console.warn(`[final-review] could not attach the reviewer worker to ${reviewId}: ${attachError && attachError.message}`);
    }
  }
  return { workerCtmSessionId, workerGeneration };
}

/**
 * `requestFinalReview`: the door body for `memda_checkpoint_review { kind:'final' }`.
 *
 * @param {{callerCtmSessionId:string, note?:string, programId?:string}} input
 * @param {object} deps db (read handle), laneReviewStoreMutate, createWorkerSession, git?, now?,
 *   newReviewId?, readLaneMarker?, readLaneBySession?, resolveStaffing?, staffingDeps?, getWorkerSession?,
 *   warmEnabled?, readNewestCall?, resumeWorkerSession?
 * @returns {Promise<{ok:true, review_id:string, round:number, head:string, merge_base:string,
 *   patch_id:string|null, worker_ctm_session_id:string, reused?:boolean,
 *   reviewer:{ctm_session_id:string, generation:number, mode:string, reason:string, model:string, route:string}}>}
 * @throws {ProgramError} not_final_review_lane | staged_changes | unstaged_changes | nothing_to_review |
 *   review_in_flight | diff_too_large | worktree_unknown | final_review_launch_* | store_unavailable
 */
async function requestFinalReview(input = {}, deps = {}) {
  const d = baseDeps(deps);
  const db = d.db;
  const callerCtmSessionId = String(input.callerCtmSessionId || '').trim();
  const lane = callerCtmSessionId ? d.readLaneBySession(db, callerCtmSessionId) : null;
  if (!lane) throw refuse('not_final_review_lane', 'Only a lane lead on a final-review lane may request a final review.', {});
  const cwd = laneCwd(lane);
  if (!cwd) throw refuse('worktree_unknown', 'This lane has no recorded workspace; nothing to review.', { ticket_id: lane.ticketId });

  // The marker must name a FINAL policy — 'final' (one reviewer) or 'final2' (two, blind,
  // one per reviewer slot). An unreadable marker is the same "no".
  let marker = null;
  try {
    marker = await d.readLaneMarker(cwd);
  } catch (error) {
    throw refuse('worktree_unknown', `Could not read the lane marker: ${(error && error.message) || error}`, { ticket_id: lane.ticketId });
  }
  if (!marker || !isFinalPolicy(marker.reviewPolicy)) {
    throw refuse('not_final_review_lane', 'This lane is not on the final-review policy.', { ticket_id: lane.ticketId });
  }

  // A clean worktree — nothing staged, nothing unstaged.
  const git = d.git;
  const staged = await git(cwd, ['diff', '--cached', '--quiet']);
  if (!staged.ok) throw refuse('staged_changes', 'The worktree has staged changes; commit them first.', { ticket_id: lane.ticketId });
  const unstaged = await git(cwd, ['diff', '--quiet']);
  if (!unstaged.ok) throw refuse('unstaged_changes', 'The worktree has unstaged edits; commit or stash them first.', { ticket_id: lane.ticketId });

  const headResult = await git(cwd, ['rev-parse', 'HEAD']);
  const head = headResult.ok ? headResult.stdout.trim() : '';
  if (!HEAD_RE.test(head)) throw refuse('worktree_unknown', 'Could not resolve the lane worktree HEAD.', { ticket_id: lane.ticketId });

  const target = laneTargetBranch(lane);
  const mbResult = await git(cwd, ['merge-base', target, 'HEAD']);
  const mergeBase = mbResult.ok ? mbResult.stdout.trim() : '';
  if (!mbResult.ok || !HEAD_RE.test(mergeBase)) throw refuse('worktree_unknown', `Could not resolve merge-base(${target}, HEAD).`, { ticket_id: lane.ticketId });
  if (head === mergeBase) throw refuse('nothing_to_review', `HEAD equals merge-base(${target}, HEAD): there is no change to review.`, { ticket_id: lane.ticketId });

  const ctx = {
    callerCtmSessionId, lane, cwd, git, target, head, head12: head.slice(0, 12), mergeBase, marker, input,
  };
  // The ledgers are collected ONCE per request; each slot
  // writes its own side file from the same sources, and the conflicts those sources record ride along
  // (no second file read). The whole collection is one call into ./doubt-ledger.js.
  await doubtLedger.attachRequestLedgers(d, ctx);
  const slots = policySlots(marker.reviewPolicy);

  // 'final' (and, defensively, any policy with a single slot): today's single-reviewer path, unchanged.
  if (slots.length <= 1) {
    const { result } = await openReviewSlot(1, ctx, d, new Map());
    recordReviewLedgerAggregate(d, result, ctx);
    startReceipt(ctx, d, [result], { cwd, mergeBase, head });
    return result;
  }

  // 'final2' opens (or reuses) BOTH reviewer slots. Each slot's round, warm chain
  // and ledger are its OWN, and the two launches are DISTINCT worker sessions — the reviews are blind.
  const opened = new Map();
  for (const slot of slots) {
    const { result } = await openReviewSlot(slot, ctx, d, opened);
    recordReviewLedgerAggregate(d, result, ctx);
    opened.set(slot, result);
  }
  // ONE importer receipt per REQUEST, shared by both slots (the tests are a
  // property of the change, not of a reviewer), started AFTER both reviewer launches so it can never delay
  // them (decision: "concurrent with the reviewer; settle joins"). A slot that reused an
  // already-settled review contributes no id — there is nothing left to settle for it.
  startReceipt(ctx, d, slots.map((slot) => opened.get(slot)), { cwd, mergeBase, head });
  const primary = opened.get(1);
  return {
    ...primary,
    reviews: slots.map((slot) => {
      const result = opened.get(slot);
      return {
        slot,
        review_id: result.review_id,
        worker_ctm_session_id: result.worker_ctm_session_id || '',
        reused: result.reused === true,
      };
    }),
  };
}

/**
 * Start the CTM-run importer receipt for THIS request — fire-and-forget, so
 * the reviewer launch is never delayed. Those of `results` that are FRESH contribute their review id (a
 * reused row is already settled, so its verdict cannot change); one call into ./test-receipt.js keeps this
 * hub at its file-size cap.
 */
function startReceipt(ctx, d, results, args) {
  const receipt = testReceiptModule(d);
  if (!receipt) return;
  const reviewIds = (Array.isArray(results) ? results : [])
    .map((result) => (result && result.reused !== true ? result.review_id : null))
    .filter(Boolean);
  if (!reviewIds.length) return;
  receipt.startRequestReceipt(ctx, d, { reviewIds, ticketId: ctx.lane.ticketId, ...args });
}

/**
 * Persist the request's ledger AGGREGATE on the freshly-opened review row, so the
 * lane outcome writer can count the ledgers after the lane ends. ONE call for BOTH the single-slot and
 * the `final2` slot path, and for a WARM row too (the row is already inserted when the warm resume
 * returns, so this cannot go through `insertFinalReview`). A REUSED row is skipped — it was settled by
 * an earlier request and its aggregate is whatever that request recorded. The write itself lives in
 * ./doubt-ledger.js (`storeReviewLedger`), which reports a failed write rather than throwing.
 */
function recordReviewLedgerAggregate(d, result, ctx) {
  if (!result || result.reused === true) return;
  doubtLedger.storeReviewLedger((op, args) => laneReviewMutate(d, op, args), result.review_id, ctx.ledgerSources);
}

/**
 * Open (or reuse) the final review of ONE reviewer slot, for the request the caller has
 * already validated. The slot decides the reuse, the round, the warm chain, the findings ledger and
 * the side-file names — so a `final2` lane's two slots never see each other. `opened` is the map of
 * slots already resolved in THIS request, whose worker sessions are excluded from this slot's warm pick
 * (the two reviewers must be distinct sessions).
 *
 * @returns {Promise<{reused:boolean, result:object}>}
 */
async function openReviewSlot(slot, ctx, d, opened = new Map()) {
  const { callerCtmSessionId, lane, cwd, git, head, head12, mergeBase, marker, input } = ctx;
  const db = d.db;

  // A DONE review for this head AND this slot is REUSED, and nothing is launched. An invalid row
  // (a failed launch/worker, a bad report, a head mismatch, a stale row) is NOT reused — the head is
  // reviewed afresh with a new id, or the lane could never be reviewed again.
  //
  // Reuse is NOT granted when the lane still OWES an open reviewer doubt —
  // then a WARM re-review of this same head opens instead, with those ids as required doubts, so a lane
  // whose code is finished can always clear `final_review_doubts_open` without a dummy commit. The owed
  // ids are the request's own collected sources (./doubt-ledger.js#reReviewDoubtIds), so the branch and
  // the side file can never disagree; `[]` — every other path — keeps today's reuse byte-for-byte.
  const doneForHead = laneStore.readDoneFinalReviewForHead(db, { ticketId: lane.ticketId, head, slot });
  if (doneForHead && !doubtLedger.reReviewDoubtIds(ctx).length) return { reused: true, result: reuseResult(doneForHead) };

  const diffResult = await git(cwd, ['diff', `${mergeBase}`, 'HEAD', '--no-color']);
  const diff = diffResult.ok ? diffResult.stdout : '';
  const diffBytes = Buffer.byteLength(diff, 'utf8');
  if (diffBytes > FINAL_DIFF_MAX_BYTES) throw refuse('diff_too_large', `The diff exceeds ${FINAL_DIFF_MAX_BYTES} bytes.`, { bytes: diffBytes });

  const patchId = await patchIdOf(git, cwd, diff);

  // The round: 1 + the settled rows OF THIS SLOT for this ticket at a DIFFERENT head.
  const slotRows = laneStore.listFinalReviews(db, lane.ticketId).filter((row) => row.reviewerSlot === slot);
  const round = 1 + slotRows.filter((row) => row.state !== 'requested' && row.head !== head).length;

  // The "one in flight" rule, per slot, made non-permanent: resolve a stuck row before refusing.
  const inFlight = laneStore.readRequestedFinalReview(db, lane.ticketId, slot);
  if (inFlight) {
    try {
      await recoverStuckRequested(inFlight, d);
    } catch (error) {
      // REPORT: recovery is best-effort — a failure leaves the row requested and the door refuses below.
      console.warn(`[final-review] stuck-review recovery failed for ${inFlight.id}: ${error && error.message}`);
    }
    const remaining = laneStore.readRequestedFinalReview(db, lane.ticketId, slot);
    if (remaining) {
      throw refuse('review_in_flight', 'A final review is already in flight for this lane.', {
        ticket_id: lane.ticketId, worker_ctm_session_id: remaining.workerCtmSessionId || null,
      });
    }
  }

  // The reviewer: the lane's TL default, resolved the ONE way escalation resolves it.
  const { reviewerModel, reviewerRoute, resolvedRoute, leadModel } = await resolveReviewerStaffing(d, lane);
  if (typeof d.createWorkerSession !== 'function') {
    throw refuse('store_unavailable', 'createWorkerSession was not injected for the final-review door.', {});
  }

  let reviewId = d.newReviewId();
  // Embedded text goes to SIDE FILES, never into the brief (see checkpoint-brief.js's note). Slot 2's
  // files carry the `.s2` infix so neither reviewer reads the other's evidence.
  await checkpoint.ensureExcludeLine(git, cwd);
  const diffPath = await checkpoint.writeSideFile(cwd, sideFileName(head12, slot, 'diff'), diff);
  // The ledger side file — `<head12>[.s2].ledger.md`, the SAME content per slot.
  const ledgerPath = await doubtLedger.writeLedgerSideFile({
    writeSideFile: checkpoint.writeSideFile, cwd, head12, slot, sources: ctx.ledgerSources, receipts: ctx.ledgerReceipts,
  });

  // The warm candidate is this SLOT's newest settled row — and never a worker another slot in
  // THIS request already holds (the two reviewers must be distinct sessions).
  const usedWorkers = new Set([...opened.values()].map((result) => result.worker_ctm_session_id).filter(Boolean));
  const prior = slotRows.filter((row) => !usedWorkers.has(row.workerCtmSessionId));
  // The door's OWN store seams the warm cluster calls back through — spread onto `d` so ./warm-review.js
  // holds no edge into this module (`insertReviewRow`/`laneReviewMutate`/`readWorkerRow` are defined above).
  const warmDeps = { ...d, insertReviewRow, laneReviewMutate, readWorkerRow };
  const pick = await selectReviewer(warmDeps, lane, prior);
  // On `fresh` this IS the reason; a refused warm resume overwrites it with `not_resumable` below.
  let reviewerMode = REVIEWER_MODE_FRESH;
  let reviewerReason = pick.reason;
  const requestedAt = d.now();

  if (pick.mode === 'warm') {
    // The warm re-review continuation NAMES this round's receipt side
    // file too, through the SAME expression `launchFreshReviewer` uses — the joined full path, for THIS
    // slot's head, `cwd` being the same lane worktree `joinReceipt` writes to. Empty when the receipt flag
    // is off, so the flag-off continuation stays byte-for-byte what it was.
    const testsPath = d.receiptEnabled === false
      ? ''
      : receiptSidePathFor(d, cwd, head12, slot);
    const warm = await warmReReview({
      callerCtmSessionId, lane, cwd, head, mergeBase, patchId, round, reviewId, reviewerModel,
      reviewerRoute, leadModel, priorWorkerId: String(pick.workerCtmSessionId), priorHead: prior[0].head,
      diffPath, ledgerPath, requestedAt, slot, testsPath,
    }, warmDeps);
    if (warm) return { reused: false, result: warm };
    // The resume was refused/blocked -- the lane still gets a reviewer. The warm row is already
    // settled `invalid`/`resume_refused`, so this fresh launch opens a NEW row with a NEW id.
    reviewerMode = REVIEWER_MODE_FRESH;
    reviewerReason = REVIEWER_REASON_RESUME_FALLBACK;
    reviewId = d.newReviewId();
  }

  const { workerCtmSessionId, workerGeneration } = await launchFreshReviewer({
    callerCtmSessionId, lane, cwd, head, head12, mergeBase, patchId, round, reviewId, diffPath,
    reviewerModel, reviewerRoute, resolvedRoute, leadModel, reviewerReason, requestedAt, slot,
    // The ledger side file this slot's brief NAMES (null when the flag is off).
    ledgerPath,
    // The marker this door already read carries the work type and, when the level was
    // raised mid-lane, the raise fields. Absent keys mean no work type (the brief stays plain).
    workType: marker.workType, raisedBy: marker.raisedBy, raisedFrom: marker.raisedFrom,
    note: nonEmptyString(input.note) ? String(input.note).slice(0, checkpoint.NOTE_MAX) : '',
  }, d);

  return {
    reused: false,
    result: {
      ok: true,
      review_id: reviewId,
      round,
      head,
      merge_base: mergeBase,
      patch_id: patchId,
      worker_ctm_session_id: workerCtmSessionId,
      reviewer: { ctm_session_id: workerCtmSessionId, generation: workerGeneration, mode: reviewerMode, reason: reviewerReason, model: reviewerModel, route: reviewerRoute },
    },
  };
}

/** The reuse answer — the settled row, presented exactly like a fresh request's result. */
function reuseResult(row) {
  return {
    ok: true,
    review_id: row.id,
    round: row.round,
    head: row.head,
    merge_base: row.mergeBase,
    patch_id: row.patchId,
    worker_ctm_session_id: row.workerCtmSessionId || '',
    reused: true,
    verdict: row.verdict,
    reviewer: { ctm_session_id: row.workerCtmSessionId || '', generation: row.workerGeneration || 1, mode: row.reviewerMode || '', reason: row.reviewerReason || '', model: row.reviewerModel, route: row.reviewerRoute },
  };
}

/** Whether a store error is SQLite's UNIQUE-constraint failure (the `lane_final_reviews_open` index). */
function isUniqueViolation(error) {
  const message = String((error && error.message) || '');
  return /UNIQUE constraint failed/i.test(message) && /lane_final_reviews/i.test(message);
}

/**
 * The first field of `git patch-id --stable` fed `diff` on stdin — `''` when git refuses or emits
 * nothing (a patch-id is a nice-to-have for the landing gate, never a reason to refuse a review).
 * ASYNC: the runner resolves `{ok, stdout, stderr, status}`.
 * @returns {Promise<string>}
 */
async function patchIdOf(git, cwd, diff) {
  try {
    const result = await git(cwd, PATCH_ID_ARGS, { input: String(diff || '') });
    if (!result || !result.ok) return '';
    return firstPatchIdField(result.stdout);
  } catch (error) {
    // REPORT: a failed patch-id only loses the patch-id coverage; the head SHA still covers.
    console.warn(`[final-review] git patch-id failed: ${error && error.message}`);
    return '';
  }
}

/**
 * PURE `parseFinalVerdict`: the reviewer's report text into a verdict + findings, or the FIRST
 * refusal reason. `expectedHead` must be echoed by the block (a mismatch is `head_mismatch`).
 *
 * The status/id rule: a `persisting`/`fixed` finding MUST name an id in `priorFindingIds`
 * (`unknown_prior_id` otherwise); a `new`/`introduced_by_fix` finding MUST carry a fresh id (a
 * collision is `bad_finding`).
 *
 * The OPTIONAL `doubts[]` rows are parsed here too; a malformed row is the
 * existing `bad_finding`, and the two coverage refusals are appended after `approve_with_blocking`.
 * `requiredDoubtIds` defaults to `[]`, so a caller that omits it parses exactly as before.
 *
 * @param {string} text the worker's report text
 * @param {string} expectedHead the 40-hex head the block must echo
 * @param {string[]} [priorFindingIds] the ledger ids known before this round
 * @param {string[]} [requiredDoubtIds] the ids the ledger side file says the reviewer must row
 * @returns {{ok:true, verdict:string, confidence:number, findings:Array<object>, doubts?:Array<object>}
 *   | {ok:false, reason:string}}
 */
function parseFinalVerdict(text, expectedHead, priorFindingIds, requiredDoubtIds = []) {
  // The test-over-note flag, read at CALL time (lib/lane-review/final-review-flag.js).
  const noteTestOn = noteTestPrecedenceEnabled();
  const prior = new Set((Array.isArray(priorFindingIds) ? priorFindingIds : []).map((id) => String(id)));
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'no_block' };
  const matches = [...text.matchAll(VERDICT_RE)];
  if (!matches.length) return { ok: false, reason: 'no_block' };
  let block;
  try {
    block = JSON.parse(matches[matches.length - 1][1]);
  } catch {
    // expected: a reviewer's malformed JSON block -- refused as bad_json, never thrown past the door
    return { ok: false, reason: 'bad_json' };
  }
  if (!block || typeof block !== 'object' || Array.isArray(block)) return { ok: false, reason: 'bad_json' };
  if (expectedHead !== null && expectedHead !== undefined && block.head !== expectedHead) return { ok: false, reason: 'head_mismatch' };
  if (!VERDICTS.includes(block.verdict)) return { ok: false, reason: 'bad_verdict' };
  if (!Number.isInteger(block.confidence) || block.confidence < 0 || block.confidence > 100) return { ok: false, reason: 'bad_confidence' };
  if (block.findings !== undefined && !Array.isArray(block.findings)) return { ok: false, reason: 'bad_finding' };
  const findings = [];
  for (const raw of Array.isArray(block.findings) ? block.findings : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'bad_finding' };
    const id = nonEmptyString(raw.id) ? String(raw.id).trim() : '';
    if (!id) return { ok: false, reason: 'bad_finding' };
    if (!FINDING_STATUSES.includes(raw.status)) return { ok: false, reason: 'bad_finding' };
    if (!SEVERITIES.includes(raw.severity)) return { ok: false, reason: 'bad_finding' };
    if (!nonEmptyString(raw.text)) return { ok: false, reason: 'bad_finding' };
    const line = raw.line === null || raw.line === undefined || raw.line === '' ? null : Number(raw.line);
    if (line !== null && !Number.isInteger(line)) return { ok: false, reason: 'bad_finding' };
    const isPriorStatus = raw.status === 'persisting' || raw.status === 'fixed';
    if (isPriorStatus && !prior.has(id)) return { ok: false, reason: 'unknown_prior_id' };
    if (!isPriorStatus && prior.has(id)) return { ok: false, reason: 'bad_finding' };
    const finding = {
      id,
      status: String(raw.status),
      severity: String(raw.severity),
      file: raw.file === null || raw.file === undefined ? null : String(raw.file),
      line,
      text: String(raw.text).slice(0, FINDINGS_TEXT_MAX),
    };
    // The three test-over-note fields onto the finding, or `bad_finding`
    // (./note-test.js). Absent keys leave the finding's shape exactly as before; the flag off ignores all three.
    const noteProblem = noteTest.readNoteTestFields(raw, finding, noteTestOn);
    if (noteProblem) return { ok: false, reason: noteProblem };
    // The evidence fields (`evidence_kind`/`evidence`/`unsettleable`/`tried`)
    // onto the finding, or `bad_finding` (./finding-evidence.js). Absent keys leave the finding's shape as
    // before; the CHECK itself runs at settle, where the door holds the injected receipt store.
    const evidenceProblem = evidence.readEvidenceFields(raw, finding);
    if (evidenceProblem) return { ok: false, reason: evidenceProblem };
    Object.defineProperty(finding, 'fullText', { value: String(raw.text), enumerable: false }); // untruncated, for the doubt-citation + evidence checks (./doubt-ledger.js, ./finding-evidence.js); non-enumerable → never stored/serialized
    findings.push(finding);
  }
  // The optional `doubts[]` rows — shape first, so a malformed row is
  // `bad_finding` whatever the verdict, then the two coverage refusals named here.
  const doubtRows = doubtLedger.readDoubtRows(block.doubts);
  if (!doubtRows.ok) return { ok: false, reason: 'bad_finding' };
  // A behaviour regression is never a nit. An `approve` may carry only findings
  // that change no behaviour — any `blocking` finding not yet `fixed` refuses the block, so a reviewer
  // cannot approve over a real regression by labelling it a nit. The only refusal that needs the parsed
  // findings, so it is checked LAST (a malformed finding is still `bad_finding`).
  if (block.verdict === 'approve' && findings.some((row) => row.severity === 'blocking' && row.status !== 'fixed')) {
    return { ok: false, reason: 'approve_with_blocking' };
  }
  // A `changes_test` finding must carry a non-blank `test` AND `basis` — checked
  // after `approve_with_blocking`, before the doubt-coverage pair (./note-test.js holds the rule).
  const testGap = noteTest.testChangeGap(findings, noteTestOn);
  if (testGap) return { ok: false, reason: testGap };
  const doubtProblem = doubtLedger.doubtGaps(doubtRows.doubts, requiredDoubtIds, findings);
  if (doubtProblem) return { ok: false, reason: doubtProblem };
  const result = { ok: true, verdict: block.verdict, confidence: block.confidence, findings };
  if (doubtRows.doubts.length) result.doubts = doubtRows.doubts;
  return result;
}

/**
 * `settleFinalReview`: settle ONE review row from its worker's terminal status + report text.
 * Idempotent — the row is settled EXACTLY once via `settleFinalReviewRow` (0 changed rows → a no-op
 * that writes nothing and sends nothing). On a parsed verdict it inserts the findings, writes the
 * receipt for EITHER verdict, runs the escalation seam (a no-op today) and delivers per the delivery rule.
 *
 * @param {{reviewId:string, workerCtmSessionId?:string, terminalStatus:string, reportText?:string}} input
 * @param {object} deps db, laneReviewStoreMutate, git?, now?, deliverToLane?, applyReportBoundary?
 * @returns {Promise<{ok:boolean, code?:string, noop?:boolean, state?:string, verdict?:string|null,
 *   receipt_path?:string|null, escalation?:object|null, delivered?:string|null, reason?:string}>}
 */
async function settleFinalReview(input = {}, deps = {}) {
  const d = baseDeps(deps);
  const db = d.db;
  const reviewId = String(input.reviewId || '').trim();
  const row = laneStore.readFinalReview(db, reviewId);
  if (!row) return { ok: false, code: 'unknown_review' };
  if (row.state !== 'requested') return { ok: true, noop: true, state: row.state };

  const workerCtmSessionId = String(input.workerCtmSessionId || row.workerCtmSessionId || '');
  const settledAt = d.now();
  // Is this a 'final2' lane (two reviewer slots per head)? A slot-2 row says so outright;
  // for a slot-1 row the lane marker decides, read the same way the door reads it.
  const final2 = Number(row.reviewerSlot) === 2 ? true : await laneUsesFinal2(d, row);

  // A failed worker is invalid before any parse — there is no report to trust, and nothing is sent.
  let perRow;
  if (input.terminalStatus === 'failed') {
    perRow = settleInvalid(d, row, 'worker_failed', settledAt, workerCtmSessionId);
  } else {
    // The prior ids are THIS SLOT's own ledger — the two reviewers of an L2 lane are blind.
    const priorFindingIds = laneStore.findingsLedger(db, row.ticketId, { slot: row.reviewerSlot })
      .map((finding) => finding.findingId);
    // The required ids come from THIS row's own ledger side file (./doubt-ledger.js
    // resolves the lane worktree and re-reads the file), so the check survives a CTM restart.
    let parsed = parseFinalVerdict(input.reportText, row.head, priorFindingIds,
      await doubtLedger.requiredDoubtIdsForSettleRow(d, row, { briefDir: checkpoint.BRIEF_DIR }));
    if (!parsed.ok) {
      perRow = settleInvalid(d, row, parsed.reason, settledAt, workerCtmSessionId);
    } else {
      // JOIN the CTM-run importer receipt — bounded by the deadline it
      // has left — write its `<head12>[.s2].tests.md` side file, and merge its `T<round>-<k>` findings
      // into the parsed verdict, forcing `request_changes` when it introduced a red. The reviewer's own
      // approve parsed NORMALLY above (so `approve_with_blocking` never sees a CTM finding); the override
      // happens here, after the parse. A receipt lost to a CTM restart is `unmeasured: restarted`, and the
      // path degrades to exactly today's settle.
      // A runtime with no receipt module (the packaged install) joins nothing: today's settle exactly.
      const receipt = testReceiptModule(d);
      // The receipt's measured/unmeasured state, recorded on the row at settle so
      // the outcome writer can count `receipt_unmeasured`. NULL when the receipt module is absent.
      let receiptState = null;
      if (receipt) {
        const joined = await receipt.joinReceipt(d, row, parsed, {
          cwd: doubtLedger.laneWorktree(d, row.ticketId), writeSideFile: checkpoint.writeSideFile,
        });
        parsed = joined.parsed;
        receiptState = typeof receipt.receiptStateOf === 'function' ? receipt.receiptStateOf(joined.receipt) : null;
      }
      // CHECK every finding's and every doubt
      // row's evidence kind against the receipts it cites. The verdict is NEVER refused here (the decisive rules decide
      // refusals) — a row whose declared kind fails its lookup is DOWNGRADED to `reasoning` with ONE
      // recorded reason; the count is persisted below (the `counts`) and rides the settle answer. The
      // rows are stamped in memory (`evidence_kind_effective` / `evidence_downgraded`) — kinds are not stored.
      const evidenceDowngradedCount = evidence.applyEvidenceCheck(d, row, parsed);
      // The DECISIVE-BELIEF rules, ONE call into the pure
      // leaf: label the door, file base-and-head BEFORE the refusal, then refuse.
      const decisive = evidence.applyDecisiveRules(d, row, parsed, workerCtmSessionId);
      if (decisive.reason) perRow = settleInvalid(d, row, decisive.reason, settledAt, workerCtmSessionId);
      else {
        // Settle FIRST — the UPDATE's `WHERE state='requested'` is the once-only lock.
        const changed = laneReviewMutate(d, 'settleFinalReviewRow', {
          id: row.id, state: 'done', verdict: parsed.verdict, confidence: parsed.confidence,
          findingsCount: parsed.findings.length, invalidReason: null, escalatedTrigger: null, settledAt,
          workerCtmSessionId: workerCtmSessionId || null, receiptState, counts: { ...evidence.reviewEvidenceCounts(parsed, decisive), ...evidence.reviewerDoubtCounts(parsed, row.round, reviewerDoubtsEnabled() && d.doubtLedgerEnabled !== false) },
        });
        if (changed === 0) return { ok: true, noop: true, state: 'requested' };

        // The store's column is `finding_id` (lib/storage/lane-review-store.js#insertFindings reads
        // `finding.findingId`); the parser's own field is `id`. Map once, here.
        laneReviewMutate(d, 'insertFindings', {
          reviewId: row.id,
          findings: parsed.findings.map((finding) => ({
            findingId: finding.id, status: finding.status, severity: finding.severity,
            file: finding.file, line: finding.line, text: finding.text,
            // The three fields into the new `lane_review_findings` columns. Absent
            // keys store as the column defaults (`source='reviewer'`, `changes_test=0`, NULL test/basis).
            // A CTM-authored receipt finding carries `source:'ctm_test_receipt'`, and
            // the store writes whatever it is handed (`|| 'reviewer'` is the store's own fallback).
            source: finding.source || 'reviewer', changesTest: finding.changesTest, testRef: finding.testRef, basis: finding.basis,
          })),
        });

        // The doubt checks, and the closures those rows write.
        doubtLedger.storeDoubtOutcomes((op, args) => laneReviewMutate(d, op, args), row, parsed.doubts, d);

        const receiptPath = await writeReceipt(d, row, parsed, workerCtmSessionId, settledAt, final2);
        perRow = {
          ok: true, state: 'done', verdict: parsed.verdict, confidence: parsed.confidence,
          findings_count: parsed.findings.length, receipt_path: receiptPath, parsed,
          evidence_downgraded_count: evidenceDowngradedCount,
          // The outcome columns — rows CTM labelled, and the demoted-to-question count.
          evidence_labelled_count: decisive.labelled, preexisting_demoted_count: decisive.demoted,
        };
      }
    }
  }
  if (perRow.noop) return perRow;

  // A 'final' lane (the single-slot path) keeps today's per-row delivery and escalation, unchanged.
  if (!final2) {
    if (perRow.state === 'invalid') return perRow;
    // SEAM: the
    // report-boundary escalation runs HERE, after the row is written and BEFORE delivery. On escalation
    // the correction is replaced by the ONE takeover handoff, and the row's trigger is recorded.
    const escalation = await settleEscalation(d, row, perRow.parsed);
    // A `request_changes` settle with NO new escalation asks the action
    // to resume the ACTIVE takeover worker. A non-null answer means CTM already delivered
    // `renderTakeoverResumed`, so the ordinary correction is NOT delivered here.
    if (perRow.parsed.verdict === 'request_changes' && !(escalation && escalation.escalated === true)) {
      const continued = await takeoverContinuation(d, row, perRow.parsed);
      if (continued) {
        return {
          ok: true, state: 'done', verdict: perRow.verdict, confidence: perRow.confidence,
          findings_count: perRow.findings_count, receipt_path: perRow.receipt_path,
          evidence_downgraded_count: perRow.evidence_downgraded_count, parsed: perRow.parsed,
          // The two decisive-belief counts ride the settle answer beside the downgrade count.
          evidence_labelled_count: perRow.evidence_labelled_count, preexisting_demoted_count: perRow.preexisting_demoted_count,
          escalation: null,
          delivered: continued.mode === 'relaunched' ? 'handoff' : 'takeover_resumed',
        };
      }
    }
    const delivered = await deliver(d, row, perRow.parsed, escalation);
    return {
      ok: true, state: 'done', verdict: perRow.verdict, confidence: perRow.confidence,
      findings_count: perRow.findings_count, receipt_path: perRow.receipt_path,
      evidence_downgraded_count: perRow.evidence_downgraded_count, parsed: perRow.parsed,
      evidence_labelled_count: perRow.evidence_labelled_count, preexisting_demoted_count: perRow.preexisting_demoted_count,
      escalation: escalation && escalation.escalated ? escalation : null, delivered,
    };
  }

  // A 'final2' lane — delivery and escalation WAIT for the pair of slots at this head.
  return settleFinal2Pair(d, row, perRow);
}

/** Settle a row `invalid` with a reason — a once-only UPDATE, nothing written or sent. The worker id
 *  (when known) rides the same COALESCE, so a worker that went terminal before the door's attach still
 *  lands on the row. */
function settleInvalid(d, row, reason, settledAt, workerCtmSessionId) {
  const changed = laneReviewMutate(d, 'settleFinalReviewRow', {
    id: row.id, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
    invalidReason: reason, escalatedTrigger: null, settledAt,
    workerCtmSessionId: workerCtmSessionId || null,
  });
  if (changed === 0) return { ok: true, noop: true, state: row.state };
  return { ok: true, state: 'invalid', reason, verdict: null, confidence: null, findings_count: 0, receipt_path: null, evidence_downgraded_count: 0, escalation: null, delivered: null };
}

/** Write `<absolute-git-dir>/ctm-final-review/<head>.json` (0600, tmp + rename). A
 *  `final2` lane writes `<head>.s2.json` for slot 2 and adds `reviewer_slot` to the JSON; a `final`
 *  lane's receipt is byte-for-byte as today (no `reviewer_slot` key). */
async function writeReceipt(d, row, parsed, workerCtmSessionId, settledAt, final2 = false) {
  let lane = null;
  try {
    lane = getLane(d.db, row.ticketId);
  } catch (error) {
    // REPORT: a missing lane row only costs the recorded reviewer cwd — the receipt still writes.
    console.warn(`[final-review] could not read lane ${row.ticketId} for the receipt: ${error && error.message}`);
  }
  const cwd = laneCwd(lane);
  if (!cwd) return null;
  return checkpoint.writeReceiptFile(d.git, cwd, FINAL_RECEIPT_DIR, finalReceiptName(row.head, row.reviewerSlot), {
    version: 1,
    kind: FINAL_RECEIPT_KIND,
    review_id: row.id,
    ticket_id: row.ticketId,
    head: row.head,
    merge_base: row.mergeBase,
    patch_id: row.patchId || '',
    // A `final2` receipt names its reviewer slot; a `final` receipt omits the key. The
    // landing gate reads a receipt with no `reviewer_slot` as slot 1, so both shapes are covered.
    ...(final2 ? { reviewer_slot: row.reviewerSlot } : {}),
    round: row.round,
    verdict: parsed.verdict,
    confidence: parsed.confidence,
    findings_count: parsed.findings.length,
    reviewer: {
      model: row.reviewerModel, route: row.reviewerRoute,
      worker_ctm_session_id: workerCtmSessionId, generation: row.workerGeneration || 1, mode: row.reviewerMode || REVIEWER_MODE_FRESH,
    },
    at: settledAt,
  });
}

/**
 * Deliver the verdict through the injected `deliverToLane({ticketId, kind, text})`. On an
 * escalation the delivered text is the TAKEOVER HANDOFF (kind `'correction'`), not the
 * ordinary correction — ONE message, and the settle answers `delivered:'handoff'`.
 */
async function deliver(d, row, parsed, escalation) {
  if (typeof d.deliverToLane !== 'function') return null;
  const escalated = escalation && escalation.escalated === true;
  // A fresh-takeover escalation hands the lead the takeover text (the lead's model is
  // unchanged), not the model-switch handoff.
  const freshWorker = escalated && escalation.mode === 'fresh_worker';
  const kind = escalated ? 'correction' : (parsed.verdict === 'approve' ? 'decision' : 'correction');
  const text = freshWorker
    ? renderFreshTakeoverHandoff(freshTakeoverFields(d, row, escalation))
    : escalated
      ? renderTakeoverHandoff(takeoverFields(d, row, escalation))
      : (parsed.verdict === 'approve' ? `approved ${row.head}` : correctionText(row, parsed.findings, parsed.openQuestions));
  try {
    await d.deliverToLane({ ticketId: row.ticketId, kind, text });
    if (escalated) return 'handoff';
    return parsed.verdict === 'approve' ? 'approved' : 'findings';
  } catch (error) {
    // REPORT: the row, the findings and the receipt are already written; a failed delivery is retried by
    // the lane's next door call, and must never un-settle a review.
    console.warn(`[final-review] delivery failed for ${row.id}: ${error && error.message}`);
    return null;
  }
}

/**
 * The fresh-takeover handoff's fields — the escalation answer's own worker/brief/trigger,
 * plus the lane's branch and the reviewed head. `renderFreshTakeoverHandoff` is PURE over this object.
 */
function freshTakeoverFields(d, row, escalation) {
  let lane = null;
  try {
    lane = getLane(d.db, row.ticketId);
  } catch (error) {
    console.warn(`[final-review] could not read lane ${row.ticketId} for the takeover handoff: ${error && error.message}`);
  }
  return {
    trigger: escalation && escalation.trigger,
    evidence: escalation && escalation.evidence,
    model: escalation && escalation.model,
    workerId: escalation && escalation.worker_ctm_session_id,
    briefPath: escalation && escalation.brief_path,
    branch: laneBranch(lane),
    head: String(row.head || ''),
    landingReds: escalation && Array.isArray(escalation.landing_reds) ? escalation.landing_reds : [],
  };
}

/**
 * The settle's takeover-resume seam. When the verdict is `request_changes` and
 * NO new escalation fired, the action is asked to resume the active takeover worker; a non-null answer
 * means CTM already delivered `renderTakeoverResumed` and the caller must NOT deliver the ordinary
 * correction. The module-local `correctionText` is threaded in so the resume carries the SAME text.
 */
async function takeoverContinuation(d, row, parsed) {
  return continueFreshTakeover(row, parsed, { ...d, correctionText });
}

// ===================================================================================================
// The settle's
// PAIR half — a 'final2' lane delivers and escalates ONCE, when the second of the head's two slots
// settles, with the COMBINED verdict.
// ===================================================================================================

/** Whether the lane this row belongs to is on 'final2' (the marker decides; an unreadable marker is "no"). */
async function laneUsesFinal2(d, row) {
  try {
    const lane = getLane(d.db, row.ticketId);
    const cwd = laneCwd(lane);
    if (!cwd) return false;
    const marker = await d.readLaneMarker(cwd);
    return Boolean(marker) && String(marker.reviewPolicy || '') === 'final2';
  } catch (error) {
    // REPORT: an unreadable marker means "not final2" — a slot-1 row then behaves as a plain 'final'
    // review (the pair is still completed for the other slot's sake); a slot-2 row was answered by its slot.
    console.warn(`[final-review] could not read the lane marker for ${row.ticketId}: ${error && error.message}`);
    return false;
  }
}

/** One review's findings, or [] — an unreadable ledger only costs the correction its list, never the block. */
function safeListFindings(d, reviewId) {
  try {
    return laneStore.listFindings(d.db, reviewId);
  } catch (error) {
    console.warn(`[final-review] findings unreadable for ${reviewId}: ${error && error.message}`);
    return [];
  }
}

/** For 'final2': the ONE correction — the UNION of both slots' blocking findings, each line
 *  labelled by its slot, plus any invalid slot's reason (that slot must be re-requested). */
function final2CorrectionText(d, row, bySlot) {
  const lines = [`Final review on head ${row.head} requests changes (2 reviews).`, '', 'Blocking findings:'];
  let any = false;
  for (const slot of [1, 2]) {
    const review = bySlot.get(slot);
    if (!review) continue;
    if (review.state === 'invalid') {
      lines.push(`[slot ${slot}] this review did not complete (${review.invalidReason || 'invalid'}); re-request it.`);
      any = true;
      continue;
    }
    for (const finding of safeListFindings(d, review.id)) {
      if (finding.severity !== 'blocking') continue;
      const where = finding.file || '(no file)';
      const line = finding.line === null || finding.line === undefined ? '' : `:${finding.line}`;
      lines.push(`[slot ${slot}] ${finding.findingId} [blocking] ${where}${line} — ${finding.text}`);
      any = true;
    }
  }
  if (!any) lines.push('(none)');
  lines.push('', 'Next: fix the blocking findings, commit, then call memda_checkpoint_review {kind:"final"}.');
  return lines.join('\n');
}

/**
 * After ONE 'final2' row settles, complete the pair. If the OTHER slot's row for the
 * same head is still `requested`, deliver and escalate NOTHING (the later settle finishes the pair).
 * When both slots are settled, the pair is delivered and escalated EXACTLY once — by `pairOwnerSlot`'s
 * owner, so two settles racing to complete the pair never both fire. The owner sends ONE message —
 * `approved <head> (2 of 2 reviews)` when both approve, else the ONE combined correction — and runs the
 * report-boundary escalation ONCE with the COMBINED verdict (`request_changes` if any slot requested
 * changes, else `approve`).
 */
async function settleFinal2Pair(d, row, perRow) {
  const bySlot = headRowsBySlot(laneStore.listFinalReviews(d.db, row.ticketId), row.head);
  const mySlot = Number(row.reviewerSlot) === 2 ? 2 : 1;
  const otherSlot = mySlot === 2 ? 1 : 2;
  const other = bySlot.get(otherSlot);
  if (!other || other.state === 'requested') {
    // The pair is not complete: the row is settled (its receipt is written), but nothing is sent and the
    // escalation does not run — the settle of the second slot owns both.
    return { ...perRow, awaiting_slot: otherSlot, pair_owner: null, escalation: null, delivered: null };
  }
  // The pair is complete. Both slots' settles can reach this line concurrently (each marks its own row
  // done, then reads); the owner — and only the owner — delivers and escalates. The non-owner answers
  // `pair_owner` and stays silent, so the pair is completed EXACTLY once.
  const ownerSlot = pairOwnerSlot(bySlot);
  if (ownerSlot !== mySlot) {
    return { ...perRow, awaiting_slot: null, pair_owner: ownerSlot, escalation: null, delivered: null };
  }
  const settled = [1, 2].map((slot) => bySlot.get(slot)).filter(Boolean);
  const combinedVerdict = settled.some((review) => review.state === 'done' && review.verdict === 'request_changes')
    ? 'request_changes' : 'approve';
  const escalation = await settleEscalation(d, row, { verdict: combinedVerdict });
  // The combined-verdict resume — the same seam as the single-slot path, with the
  // UNION of both slots' findings so the resumed worker sees every blocking item.
  if (combinedVerdict === 'request_changes' && !(escalation && escalation.escalated === true)) {
    const combinedFindings = settled
      .flatMap((review) => safeListFindings(d, review.id))
      .map((finding) => ({
        id: finding.findingId, severity: finding.severity, status: finding.status,
        file: finding.file, line: finding.line, text: finding.text,
      }));
    const continued = await takeoverContinuation(d, row, { verdict: combinedVerdict, findings: combinedFindings });
    if (continued) {
      return {
        ...perRow,
        verdict: combinedVerdict,
        awaiting_slot: null,
        pair_owner: ownerSlot,
        escalation: null,
        delivered: continued.mode === 'relaunched' ? 'handoff' : 'takeover_resumed',
      };
    }
  }
  const delivered = await deliverFinal2(d, row, bySlot, escalation);
  return {
    ...perRow,
    verdict: combinedVerdict,
    awaiting_slot: null,
    pair_owner: ownerSlot,
    escalation: escalation && escalation.escalated ? escalation : null,
    delivered,
  };
}

/** The 'final2' delivery: the ONE message for a completed pair (or the handoff on escalation). */
async function deliverFinal2(d, row, bySlot, escalation) {
  if (typeof d.deliverToLane !== 'function') return null;
  const escalated = escalation && escalation.escalated === true;
  const settled = [1, 2].map((slot) => bySlot.get(slot)).filter(Boolean);
  const incomplete = settled.some((review) => review.state !== 'done');
  const requestedChanges = settled.some((review) => review.state === 'done' && review.verdict === 'request_changes');
  const approved = !incomplete && !requestedChanges;
  const kind = escalated || !approved ? 'correction' : 'decision';
  // A fresh-takeover escalation on a final2 pair hands the lead the takeover text.
  const freshWorker = escalated && escalation.mode === 'fresh_worker';
  const text = freshWorker
    ? renderFreshTakeoverHandoff(freshTakeoverFields(d, row, escalation))
    : escalated
      ? renderTakeoverHandoff(takeoverFields(d, row, escalation))
      : (approved ? `approved ${row.head} (2 of 2 reviews)` : final2CorrectionText(d, row, bySlot));
  try {
    await d.deliverToLane({ ticketId: row.ticketId, kind, text });
    if (escalated) return 'handoff';
    return approved ? 'approved' : 'findings';
  } catch (error) {
    // REPORT: the rows, the findings and the receipts are already written; a failed delivery is retried by
    // the lane's next door call, and must never un-settle a review.
    console.warn(`[final-review] delivery failed for ${row.id}: ${error && error.message}`);
    return null;
  }
}

// ===================================================================================================
// The settle's escalation
// seam — the boundary call, the once-only trigger write, and the takeover handoff.
// ===================================================================================================

/**
 * The module-level escalation boundary, registered ONCE at route-registration time
 * (lib/api/programs/init/01.js) so the settle never needs an edge into lib/session-create/delegate-worker
 * nor into server/init (tools/dependency-lint.js: settle -> delegate-worker -> init/01 -> 02-retire-worker
 * -> final-review is a cycle). `null` clears it. A caller's own `deps.applyReportBoundary` still WINS, so
 * a unit test can wire its own boundary without touching this registration.
 */
let _escalationBoundary = null;

/** Register (or clear, with a non-function) the settle's escalation boundary. Returns the previous one. */
function configureFinalReviewEscalation(fn) {
  const previous = _escalationBoundary;
  _escalationBoundary = typeof fn === 'function' ? fn : null;
  return previous;
}

/**
 * Run the report-boundary escalation for ONE settled row, then record its TRIGGER on the row.
 * The boundary is the caller's `deps.applyReportBoundary` when present, else the module-level
 * registration; a caller that wires neither gets `null` — the previous no-op. Never throws.
 *
 * @returns {Promise<object|null>} the boundary's answer
 */
async function settleEscalation(d, row, parsed) {
  const boundary = typeof d.applyReportBoundary === 'function' ? d.applyReportBoundary : _escalationBoundary;
  if (typeof boundary !== 'function') return null;
  const escalation = await boundary({ ticketId: row.ticketId, verdict: parsed.verdict }, d);
  if (!escalation || escalation.escalated !== true) return escalation;
  // The row is ALREADY settled, so `settleFinalReviewRow` (a `state='requested'` predicate) can never
  // reach it — the trigger gets its own once-only UPDATE, and the FIRST trigger wins.
  const trigger = nonEmptyString(escalation.trigger) ? String(escalation.trigger).trim() : '';
  if (!trigger) return escalation;
  try {
    laneReviewMutate(d, 'markFinalReviewEscalated', { id: row.id, trigger });
  } catch (error) {
    // REPORT: the escalation happened and the handoff still goes out; only the row's trigger column is
    // missing (a later boundary re-derives it), never a reason to un-settle or block delivery.
    console.warn(`[final-review] could not record escalated_trigger for ${row.id}: ${error && error.message}`);
  }
  return escalation;
}

/** A finding stays unresolved while its newest status is one of these — `fixed` is not. */
const OPEN_FINDING_STATUSES = Object.freeze(['new', 'persisting', 'introduced_by_fix']);

/** The lane's branch — its recorded worktree branch, else the integration target. */
function laneBranch(lane) {
  const ws = lane && lane.placement && lane.placement.workspace;
  if (ws && nonEmptyString(ws.branch)) return String(ws.branch).trim();
  return laneTargetBranch(lane);
}

/** The findings ledger, or [] — an unreadable ledger only costs the handoff its list, never the block. */
function safeFindingsLedger(d, ticketId) {
  try {
    return laneStore.findingsLedger(d.db, ticketId);
  } catch (error) {
    console.warn(`[final-review] findings ledger unreadable for ${ticketId}: ${error && error.message}`);
    return [];
  }
}

/**
 * Gather the handoff's fields from the row, the lane and the boundary's answer. `renderTakeoverHandoff`
 * is PURE over this object — no I/O, no clock — so the block's bytes are a table, not an integration.
 */
function takeoverFields(d, row, escalation) {
  let lane = null;
  try {
    lane = getLane(d.db, row.ticketId);
  } catch (error) {
    console.warn(`[final-review] could not read lane ${row.ticketId} for the takeover handoff: ${error && error.message}`);
  }
  const openFindings = safeFindingsLedger(d, row.ticketId)
    .filter((entry) => entry.severity === 'blocking' && OPEN_FINDING_STATUSES.includes(entry.status))
    .map((entry) => ({
      id: entry.findingId, severity: entry.severity, status: entry.status,
      round: entry.roundFirstSeen, file: entry.file, line: entry.line, text: entry.text,
    }));
  const head = String(row.head || '');
  return {
    fromModel: row.leadModel,
    toModel: escalation && escalation.model_choice ? escalation.model_choice.model : '',
    trigger: escalation && escalation.trigger,
    evidence: escalation && escalation.evidence,
    branch: laneBranch(lane),
    head,
    mergeBase: row.mergeBase,
    // The reviewed diff's side-file, exactly the name requestFinalReview writes (`final-<head12>.diff`).
    diffPath: `.ctm-checkpoint/final-${head.slice(0, 12)}.diff`,
    openFindings,
    landingReds: escalation && Array.isArray(escalation.landing_reds) ? escalation.landing_reds : [],
  };
}

/** The `request_changes` correction: every blocking finding with its id, then the nits, then the
 *  next step (fix, commit, call `memda_checkpoint_review {kind:"final"}`). With the
 *  flag on a `changes_test` finding also shows its test and basis, and the two fixer sentences follow
 *  the next-step line; off, this text is byte-identical to the output without the rule. */
function correctionText(row, findings, openQuestions = []) {
  const noteTestOn = noteTestPrecedenceEnabled();
  // A row whose evidence could not be
  // verified (`./finding-evidence.js#isUncheckedRow`) is routed to "Doubts to test"; each `openQuestions[]` row
  // is listed with its kind. A row with NO reason keeps today's "Blocking findings" bytes.
  const line = (finding, tag) => `${finding.id} [${tag}] ${finding.file || '(no file)'}${finding.line === null ? '' : ':' + finding.line} — ${finding.text}`
    + noteTest.findingNoteSuffix(finding, noteTestOn);
  const blocking = findings.filter((finding) => finding.severity === 'blocking' && !evidence.isUncheckedRow(finding));
  const doubts = findings.filter((finding) => finding.severity === 'blocking' && evidence.isUncheckedRow(finding));
  const nits = findings.filter((finding) => finding.severity !== 'blocking');
  const questions = Array.isArray(openQuestions) ? openQuestions : [];
  return [
    `Final review ${row.id} requests changes on head ${row.head}.`,
    '',
    'Blocking findings:',
    ...(blocking.length ? blocking.map((finding) => line(finding, 'blocking')) : ['(none)']),
    ...(doubts.length ? ['', DOUBTS_TO_TEST_HEADING,
      ...doubts.map((finding) => `${line(finding, 'unchecked')} (unchecked: ${evidence.uncheckedLabel(finding)})`)] : []),
    ...(nits.length ? ['', 'Nits:', ...nits.map((finding) => line(finding, 'nit'))] : []),
    ...(questions.length ? ['', OPEN_QUESTIONS_HEADING, ...questions.map(evidence.openQuestionLine)] : []),
    '',
    'Next: fix the blocking findings, commit, then call memda_checkpoint_review {kind:"final"}.',
    ...(noteTestOn ? ['', ...NOTE_TEST_PRECEDENCE_LINES] : []),
  ].join('\n');
}

module.exports = {
  // constants
  REVIEW_POLICIES, REVIEWER_WARM_MS, REVIEWER_CONTEXT_MAX, ESCALATE_CONSECUTIVE_RC,
  FINAL_DIFF_MAX_BYTES, FINAL_RECEIPT_DIR, FINAL_RECEIPT_KIND, FINDING_STATUSES,
  finalReviewPolicyEnabled, warmReviewerEnabled, reviewDoubtLedgerEnabled,
  // The CTM-run importer receipt's switch, beside the door's other flag reads.
  finalReviewTestReceiptEnabled,
  // functions
  requestFinalReview, parseFinalVerdict, settleFinalReview, receiptCovers,
  // The PURE warm/fresh rule, re-exported from lib/lane-review/reviewer-pick.js so
  // the module surface (`module.exports = { … pickReviewer, … }`) is what callers see.
  pickReviewer,
  // Re-exported from the leaf `./receipt` — the ONE patch-id definition, shared by the
  // door's async runner and the landing gate's sync one, so neither site can grow a second spelling.
  PATCH_ID_ARGS, firstPatchIdField,
  // helpers used by the wiring and the tests
  finalReviewOf, isStale, REVIEW_STALE_MS, PARSE_REASONS,
  // The settle's escalation seam — the module-level boundary
  // registration (lib/api/programs/init/01.js) and the PURE handoff renderer.
  configureFinalReviewEscalation, renderTakeoverHandoff, OPEN_FINDING_STATUSES,
};
