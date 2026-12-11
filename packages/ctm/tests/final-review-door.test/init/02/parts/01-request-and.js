// @test-inputs: ../../../../../lib/lane-review/final-review.js ../../../../../lib/lane-review/reviewer-pick.js ../../../../../lib/lane-review/constants.js ../../../../../lib/lane-review/finding-evidence.js ../../../../../lib/lane-review/store.js ../../../../../lib/lane-review/doubt-ledger.js ../../../../../lib/lane-review/final-review-flag.js ../../../../../lib/storage/lane-review-store.js ../../../../../lib/migrations/v86-lane-final-reviews.js ../../../../../lib/migrations/v90-lane-review-ledger.js ../../../../../lib/landing/final-review-gate.js ../../../../../lib/landing/git.js ../../../../../lib/lane-trial/checkpoint.js ../../../../../lib/lane-trial/checkpoint-brief.js ../../../../../lib/program/lane-marker.js ../../../../../lib/program/report.js ../../../../../lib/program/staffing.js ../../../../../lib/program/program-spend.js ../../../../../lib/storage/program-store.js ../../../../../lib/api/programs.js ../../../../../lib/api/programs/ ../../../../../lib/session-create/delegate-worker/parts/02-retire-worker.js ../../../../../../shared/work-ledger.js
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const path = require('node:path');
const SESSION = 'sess-final-lane';
const BetterSqlite = require('better-sqlite3');



/** Run `fn` with CTM_NOTE_TEST_PRECEDENCE forced, restoring the previous value once it settles. */
async function withNoteTest(value, fn) {
  const saved = process.env.CTM_NOTE_TEST_PRECEDENCE;
  if (value === undefined) delete process.env.CTM_NOTE_TEST_PRECEDENCE;
  else process.env.CTM_NOTE_TEST_PRECEDENCE = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_NOTE_TEST_PRECEDENCE;
    else process.env.CTM_NOTE_TEST_PRECEDENCE = saved;
  }
}

/** The three finder columns the settle must write — read straight off the raw table. */
function findingRows(db, reviewId) {
  return db.prepare(
    'SELECT finding_id, source, changes_test, test_ref, basis FROM lane_review_findings WHERE review_id = ? ORDER BY finding_id',
  ).all(reviewId);
}

/** Drive one door request → settle. `blockFor(head)` builds the verdict object once the head is known. */
async function requestAndSettle(w, repo, blockFor) {
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [],
  });
  const request = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const settled = await S.S.finalReview.settleFinalReview({
    reviewId: request.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText(blockFor(request.head)),
  }, S.preportWith.settleDepsFor(w, deps));
  return { request, settled };
}

/** The `reviewContinuation` the door's warm resume carried, for one fresh lane repo. */
async function warmContinuation(t, receiptEnabled) {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const priorHead = repo.git('rev-parse', 'HEAD').trim();
  S.preportWith.commitOnLane(repo, 'b.txt', 'b\n');
  S.preportWith.seedPriorReview(w, { head: priorHead });
  const resumes = [];
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    receiptEnabled,
    getWorkerSession: (id) => (String(id) === S.preportWith.warmWorkerRow().ctm_session_id ? S.preportWith.warmWorkerRow() : null),
    readNewestCall: async () => S.preportWith.warmLastCall(),
    resumeWorkerSession: async (id, opts) => { resumes.push({ id, opts }); return { accepted: true, ctm_session_id: String(id), generation: 2 }; },
  });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.reviewer.mode, 'warm', 'the warm path resumed the prior reviewer');
  return { repo, result, continuation: resumes[0].opts.reviewContinuation };
}

// ===================================================================================================
// The UNCHECKED-DECISIVE
// refusal, CTM's own labels, the base-before-blame demotion, and the flag-off kill switch — driven
// through the REAL door request→settle, with the probe-door fact read from the reviewer's worker row
// (`launch_json.probeDoor`) exactly as the settle reads it.
// ===================================================================================================

/** Run `fn` with CTM_UNCHECKED_DECISIVE_REFUSAL forced, restoring the previous value once it settles. */
async function withUncheckedDecisive(value, fn) {
  const saved = process.env.CTM_UNCHECKED_DECISIVE_REFUSAL;
  if (value === undefined) delete process.env.CTM_UNCHECKED_DECISIVE_REFUSAL;
  else process.env.CTM_UNCHECKED_DECISIVE_REFUSAL = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_UNCHECKED_DECISIVE_REFUSAL;
    else process.env.CTM_UNCHECKED_DECISIVE_REFUSAL = saved;
  }
}

/** The door + settle deps these cases need: CTM's probe-door fact on the reviewer worker row,
 *  an optional injected `probe_receipts` store, and a delivery capture for the correction text. */
function probeDoorDeps(w, repo, { mounted = true, receipts = null } = {}) {
  const delivered = [];
  const door = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [],
  });
  const settle = {
    ...S.preportWith.settleDepsFor(w, door),
    // CTM's OWN door fact, read from the reviewer session's `launch_json.probeDoor` — the real seam
    // the refusal keys on (a `{mounted:false}` row is the door CTM could not mount).
    getWorkerSession: (id) => ({
      ctm_session_id: String(id),
      launch_json: JSON.stringify({ probeDoor: mounted ? { mounted: true } : { mounted: false, reason: 'harness_without_mcp' } }),
    }),
    deliverToLane: async (message) => { delivered.push(message); },
    ...(receipts ? { lookupReceipts: () => new Map(receipts) } : {}),
  };
  return { door, settle, delivered };
}

/** One door request → settle over `probeDoorDeps`, with `blockFor(head)` building the verdict once the head is known. */
async function requestAndSettleWithOpts(w, repo, blockFor, opts = {}) {
  const { door, settle, delivered } = probeDoorDeps(w, repo, opts);
  const request = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, door);
  const settled = await S.S.finalReview.settleFinalReview({
    reviewId: request.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText(blockFor(request.head)),
  }, settle);
  return { request, settled, delivered };
}

/** A decisive `blocking` behaviour finding carrying only the evidence fields the case names. */
function decisiveFinding(over = {}) {
  return { id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 3, text: 'the value is wrong', evidence_kind: 'reasoning', ...over };
}

// ===================================================================================================
// An APPROVE whose
// `doubts[]` row DISMISSES a doubt (`handled_ok`/`not_a_gap`) on reasoning evidence becomes an R doubt,
// persisted on the covering approve row as `doubts_open` + `reviewer_doubt_ids` so the landing gate can
// name and hold it until closed.
// ===================================================================================================

/** Run `fn` with CTM_REVIEWER_DOUBTS forced, restoring the previous value once it settles. */
async function withReviewerDoubtsFlag(value, fn) {
  const saved = process.env.CTM_REVIEWER_DOUBTS;
  if (value === undefined) delete process.env.CTM_REVIEWER_DOUBTS;
  else process.env.CTM_REVIEWER_DOUBTS = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_REVIEWER_DOUBTS;
    else process.env.CTM_REVIEWER_DOUBTS = saved;
  }
}

/** The reviewer-doubt facts of one review row, read straight off the raw table. */
function doubtFacts(db, reviewId) {
  const row = db.prepare('SELECT doubts_open, reviewer_doubt_ids FROM lane_final_reviews WHERE id = ?').get(reviewId);
  return row ? { doubts_open: row.doubts_open, reviewer_doubt_ids: row.reviewer_doubt_ids } : null;
}

/**
 * A world shaped like `preportWith.world`, but over a REAL FILE db: the gate's store reader opens a
 * `node:sqlite` READ-ONLY handle on the same file, which a `:memory:` world cannot share.
 */
function fileWorld(dir) {
  const db = new BetterSqlite(path.join(dir, 'core.db'));
  S.S.OPEN_DBS.push(db);
  const programStore = S.S.createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = S.S.createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-final', title: 'Program Final', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: '2026-11-27T00:00:00.000Z',
  }).id;
  const lane = programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-final', title: 'Lane Final', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'Land the final review door.', ctmSessionId: SESSION, harness: 'claude-code',
    createdAt: '2026-11-27T00:00:00.000Z', placementJson: JSON.stringify({ workspace: { path: dir } }),
  });
  return { db, programStore, laneReviewStore, programId, ticketId: lane.ticket_id, reviewPolicy: 'final' };
}

/** The PRODUCTION gate decision for `tip` — the real precheck over the real read-only store reader. */
function gateDecisionFor(repo, dbPath, tip) {
  return S.gate.finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
    readLaneMarker: () => ({ state: 'present', marker: { reviewPolicy: 'final' } }),
    gitDir: () => path.join(repo.dir, '.git'),
    git: S.runGitRaw,
    readFinalReviewRow: (id) => S.gate.readFinalReviewRowFromStore(id, dbPath),
  });
}
exports.withNoteTest = withNoteTest;
exports.findingRows = findingRows;
exports.requestAndSettle = requestAndSettle;
exports.warmContinuation = warmContinuation;
exports.withUncheckedDecisive = withUncheckedDecisive;
exports.probeDoorDeps = probeDoorDeps;
exports.requestAndSettleWithOpts = requestAndSettleWithOpts;
exports.decisiveFinding = decisiveFinding;
exports.withReviewerDoubtsFlag = withReviewerDoubtsFlag;
exports.doubtFacts = doubtFacts;
exports.fileWorld = fileWorld;
exports.gateDecisionFor = gateDecisionFor;
