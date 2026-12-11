// @test-inputs: ../../../lib/lane-review/final-review.js ../../../lib/lane-review/reviewer-pick.js ../../../lib/lane-review/constants.js ../../../lib/lane-review/store.js ../../../lib/lane-review/doubt-ledger.js ../../../lib/storage/lane-review-store.js ../../../lib/migrations/v86-lane-final-reviews.js ../../../lib/migrations/v90-lane-review-ledger.js ../../../lib/lane-trial/checkpoint.js ../../../lib/lane-trial/checkpoint-brief.js ../../../lib/program/lane-marker.js ../../../lib/program/report.js ../../../lib/program/staffing.js ../../../lib/program/program-spend.js ../../../lib/storage/program-store.js ../../../lib/api/programs.js ../../../lib/api/programs/ ../../../../shared/work-ledger.js
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const AT = '2026-11-27T00:00:00.000Z';
const SESSION = 'sess-final-lane';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const PRIOR_WORKER = 'sess-reviewer-prior';



function memoryDb() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  return db;
}

/** The door's injected git runner: argv only, ASYNC, `{ok, stdout, stderr, status}` — never throws.
 *  `patch-id` is the REAL `git patch-id --stable` over the diff the door feeds on stdin (the spawn lives
 *  in tests/helpers/git-repo-fixture.js; a spawn call in a `tests/**.test.js` file would reclassify this
 *  file as integration). The patch-id COVERAGE rule is unit-tested through `receiptCovers` in
 *  tests/final-review-settle.test.js. */
function injectedGit(dir) {
  const git = S.gitIn(dir);
  return async (cwd, args, opts = {}) => {
    if (args[0] === 'patch-id') {
      const patchId = S.patchIdOfDiff(dir, opts && opts.input);
      return { ok: true, stdout: `${patchId} 0\n`, stderr: '', status: 0 };
    }
    try {
      return { ok: true, stdout: git(...args), stderr: '', status: 0 };
    } catch (error) {
      /* expected: git legitimately exits non-zero here (an unstaged diff, an empty diff) — the door reads .ok */
      return { ok: false, stdout: error && error.stdout !== undefined ? String(error.stdout) : '', stderr: '', status: error && typeof error.status === 'number' ? error.status : null };
    }
  };
}

/** A throwaway repo whose `main` is the integration target and whose `lane` branch carries the change. */
function laneRepo(t, { files = { 'a.txt': 'a\n' }, commit = true, prefix = 'ctm-final-review-door-' } = {}) {
  const repo = S.makeGitRepo({ branch: 'main', prefix });
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  repo.git('checkout', '-q', '-b', 'lane');
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(repo.dir, name), content);
  if (commit) {
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'lane work');
  }
  return repo;
}

/** Program + lane + review store over one temp handle, with the lane placed at `workspacePath`. */
function world({ workspacePath = null, reviewPolicy = 'final', harness = 'claude-code', doneCriteria = null } = {}) {
  const db = memoryDb();
  const programStore = S.createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = S.createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-final', title: 'Program Final', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  const lane = programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-final', title: 'Lane Final', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'Land the final review door.', ctmSessionId: SESSION, createdAt: AT, harness,
    placementJson: workspacePath ? { workspace: { path: workspacePath } } : null,
    // The lane's RECORDED done criteria, `[{id, text}]` — stored as `program_lanes.done_criteria_json`.
    doneCriteriaJson: doneCriteria ? JSON.stringify(doneCriteria) : null,
  });
  return { db, programStore, laneReviewStore, programId, ticketId: lane.ticket_id, reviewPolicy };
}

/** The door deps — the world's handle, the owner write, injected git/marker/staffing and a stub launcher. */
function doorDeps(w, dir, overrides = {}) {
  const launches = [];
  const deps = {
    db: w.db,
    laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
    git: injectedGit(dir),
    now: () => AT,
    newReviewId: () => `frv_${String((S.SEQ += 1)).padStart(14, '0')}`,
    readLaneMarker: async () => ({ reviewPolicy: w.reviewPolicy }),
    resolveStaffing: async () => ({ model: REVIEWER_MODEL, route: REVIEWER_ROUTE }),
    createWorkerSession: async (args) => { launches.push(args); return { ctm_session_id: 'sess-reviewer-1', generation: 1 }; },
    // The door's tests are NOT the receipt's tests — a receipt would spawn the
    // repo's real runner table against this fixture repo, which is exactly what an injected-deps door
    // test must never do. OFF here, so every existing expectation is byte-identical; the receipt cases opt
    // back in with `receiptEnabled: true` plus an injected `runReceipt` fake.
    receiptEnabled: false,
    ...overrides,
  };
  deps.launches = launches;
  return deps;
}

/** The refusal code a rejected door call carries (asserts it IS a typed ProgramError with that code). */
async function refusalCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected refusal ${code}, got ${error && error.code} (${error && error.message})`);
    return true;
  });
  return true;
}

// ===================================================================================================
// The lane's RECORDED done criteria reach the reviewer's context side file
// ===================================================================================================

/** The context side file the door writes for a head (`final-<head12>.context.md`). */
function contextPathFor(dir, head) {
  return path.join(dir, '.ctm-checkpoint', `final-${head.slice(0, 12)}.context.md`);
}

// Two tiny worktrees with a real lane marker: one final, one checkpoint. Built lazily (one temp dir per
// file, removed at exit) so the hook reads a REAL marker through lib/program/lane-marker.js.
function markerDir(name, reviewPolicy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-final-marker-${name}-`));
  const gitDir = path.join(dir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'ctm-program-lane.json'), JSON.stringify({ reviewPolicy }));
  return dir;
}
function finalMarkerDir() { if (!S._finalDir) { S._finalDir = markerDir('final', 'final'); S.MARKER_DIRS.push(S._finalDir); } return S._finalDir; }
function otherMarkerDir() { if (!S._otherDir) { S._otherDir = markerDir('other', 'checkpoint'); S.MARKER_DIRS.push(S._otherDir); } return S._otherDir; }
function osTmp() { return finalMarkerDir(); }
/** Commit one more change on the lane branch — the "previous reviewed head" a warm round diffs from.
 *  @returns {string} the new HEAD */
function commitOnLane(repo, name, content) {
  fs.writeFileSync(path.join(repo.dir, name), content);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', `lane work: ${name}`);
  return repo.git('rev-parse', 'HEAD').trim();
}
/** A resumable worker row, in the shape lib/session-create/workers reads it back. */
function warmWorkerRow(over = {}) {
  return {
    ctm_session_id: PRIOR_WORKER, terminal_at: '2026-11-26T23:59:00.000Z', terminal_status: 'completed',
    agent: 'claude', hidden_at: null, ...over,
  };
}
/** The reviewer's newest usage call, `ageMs` old, with `ctxTokens` of carried context. */
function warmLastCall(ageMs = 60_000, ctxTokens = 70_000) {
  return {
    ts: Date.parse(AT) - ageMs, input: ctxTokens, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
    model: REVIEWER_MODEL,
  };
}
/** Seed one SETTLED prior review of this lane at ANOTHER head — the warm candidate. */
function seedPriorReview(w, over = {}) {
  const id = over.id || 'frv-prior-1';
  w.laneReviewStore.mutate('insertFinalReview', {
    id, ticketId: w.ticketId, round: 1, head: S.OTHER_HEAD, mergeBase: 'c'.repeat(40), patchId: null,
    leadModel: REVIEWER_MODEL, workerCtmSessionId: PRIOR_WORKER, workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'no_prior', reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE,
    state: 'done', verdict: 'request_changes', confidence: 80, findingsCount: 1,
    invalidReason: null, escalatedTrigger: null, requestedAt: AT, settledAt: AT,
    ...over,
  });
  return id;
}

// ===================================================================================================
// PRODUCTION WIRING (dev-proof regression): the door's REAL dep builder must carry the server's staffing
// deps. The dev proof found `POST /api/lane-trials/checkpoint {kind:'final'}` refusing
// `reviewer_unresolved` because `finalReviewDeps` returned no `staffingDeps`; `resolveStaffing('tl', …)`
// then threw `deps.getSetting is required`. These drive the REAL `finalReviewDeps`, not an injected fake.
// ===================================================================================================

/** A frozen TL staffing row, in the shape lib/program/staffing.js#normalizeStaffing produces. */
function tlStaffingRow(model) {
  return { v: 1, em: {}, tl: { 'claude-code': { model, effort: 'high' } }, placement: { prefer_not: [] }, set_by: [] };
}

// ===================================================================================================
// Level L2
// (`reviewPolicy:'final2'`) — TWO blind final reviews per head, one per reviewer slot, distinct workers.
// ===================================================================================================

/** Door deps for a final2 lane: every launch gets its OWN worker session (slots must be distinct). */
function final2DoorDeps(w, dir, overrides = {}) {
  const launches = [];
  const deps = {
    db: w.db,
    laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
    git: injectedGit(dir),
    now: () => AT,
    newReviewId: () => `frv_${String((S.SEQ += 1)).padStart(14, '0')}`,
    readLaneMarker: async () => ({ reviewPolicy: w.reviewPolicy }),
    resolveStaffing: async () => ({ model: REVIEWER_MODEL, route: REVIEWER_ROUTE }),
    createWorkerSession: async (args) => { launches.push(args); return { ctm_session_id: `sess-reviewer-${launches.length}`, generation: 1 }; },
    ...overrides,
  };
  deps.launches = launches;
  return deps;
}

function checkpointPath(dir, name) {
  return path.join(dir, '.ctm-checkpoint', name);
}

// ===================================================================================================
// The DOUBT LEDGER at the final-review door — the
// optional `ledger_path` input, the `<head12>[.s2].ledger.md` side file, the doubt checks the reviewer
// must row, the two coverage refusals, and the flag-off briefs staying byte-identical.
// ===================================================================================================

/** A report whose LAST fenced `work-ledger` block is `ledger` — a lead/worker report's shape. */
function reportWithLedger(ledger) {
  return `Report prose.\n\n\`\`\`work-ledger\n${JSON.stringify(ledger)}\n\`\`\`\n`;
}

/** A lane worker's `worker_sessions` row, as `listWorkerSessionsByParent` returns it. */
function laneWorkerRow(over = {}) {
  return {
    ctm_session_id: 'sess-worker-1', report_path: '', created_at: AT, generation: 1, launch_json: null, ...over,
  };
}

/** A verdict block for a final-review settle (the fenced shape the parser accepts). */
function verdictText(obj) {
  return `Review prose.\n\n\`\`\`final-review-verdict\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

/**
 * The TEST's `insertDoubtChecks` store op. The production op body lives in lib/storage/lane-review-store.js
 * (a file outside this workstream), so the test supplies it over the SAME v90 DDL the boot catalog runs.
 * The door's CALL CONTRACT — `('insertDoubtChecks', {reviewId, checks:[{doubtId, checkResult, evidence}]})`
 * — and the row it must write are what these cases pin.
 */
function doubtStore(w) {
  S.ensureLaneReviewDoubtChecksSchema({ getDb: () => w.db });
  const calls = [];
  const mutate = (op, args) => {
    if (op !== 'insertDoubtChecks') return w.laneReviewStore.mutate(op, args);
    calls.push(args);
    const statement = w.db.prepare(
      'INSERT INTO lane_review_doubt_checks (review_id, doubt_id, check_result, evidence)'
      + ' VALUES (@reviewId, @doubtId, @checkResult, @evidence)',
    );
    let inserted = 0;
    for (const check of args.checks) {
      statement.run({
        reviewId: args.reviewId, doubtId: check.doubtId, checkResult: check.checkResult, evidence: check.evidence,
      });
      inserted += 1;
    }
    return inserted;
  };
  mutate.calls = calls;
  return mutate;
}

/** The `lane_review_doubt_checks` rows of one review, id-ordered. */
function doubtRows(w, reviewId) {
  return w.db.prepare(
    'SELECT review_id, doubt_id, check_result, evidence FROM lane_review_doubt_checks WHERE review_id = ? ORDER BY doubt_id',
  ).all(reviewId);
}

/** The settle deps over one world: the store seam, the real git runner and a stub delivery. */
function settleDepsFor(w, deps) {
  return {
    db: w.db,
    laneReviewStoreMutate: deps.laneReviewStoreMutate,
    git: deps.git,
    now: () => AT,
    readLaneMarker: deps.readLaneMarker,
    deliverToLane: async () => {},
  };
}

/** A throwaway directory under the OS temp dir (never in-tree). */
function tmpDir(name = 'ctm-doubt-ledger-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  S.TMP.push(dir);
  return dir;
}

/** The production fs seam shape: async readText/stat over real files. */
function fsSeams() {
  const fsp = fs.promises;
  return { readText: (file, enc) => fsp.readFile(file, enc), stat: (file) => fsp.stat(file) };
}

/** A report whose LAST fenced `work-ledger` block is `block`. */
function reportWith(block) {
  return `Prose.\n\n\`\`\`work-ledger\n${JSON.stringify(block)}\n\`\`\`\n`;
}

function bareDb() {
  const db = new Database(':memory:');
  S.V90_DBS.push(db);
  return db;
}
exports.memoryDb = memoryDb;
exports.injectedGit = injectedGit;
exports.laneRepo = laneRepo;
exports.world = world;
exports.doorDeps = doorDeps;
exports.refusalCode = refusalCode;
exports.contextPathFor = contextPathFor;
exports.markerDir = markerDir;
exports.finalMarkerDir = finalMarkerDir;
exports.otherMarkerDir = otherMarkerDir;
exports.osTmp = osTmp;
exports.commitOnLane = commitOnLane;
exports.warmWorkerRow = warmWorkerRow;
exports.warmLastCall = warmLastCall;
exports.seedPriorReview = seedPriorReview;
exports.tlStaffingRow = tlStaffingRow;
exports.final2DoorDeps = final2DoorDeps;
exports.checkpointPath = checkpointPath;
exports.reportWithLedger = reportWithLedger;
exports.laneWorkerRow = laneWorkerRow;
exports.verdictText = verdictText;
exports.doubtStore = doubtStore;
exports.doubtRows = doubtRows;
exports.settleDepsFor = settleDepsFor;
exports.tmpDir = tmpDir;
exports.fsSeams = fsSeams;
exports.reportWith = reportWith;
exports.bareDb = bareDb;
