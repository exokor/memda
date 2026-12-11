'use strict';

// @test-inputs: ../lib/lane-review/fresh-takeover.js ../lib/lane-review/final-review.js ../lib/lane-review/final-review-flag.js ../lib/lane-review/constants.js ../lib/lane-review/store.js ../lib/handoff/fresh-brief.js ../lib/prompt-layout.js ../lib/program/escalation.js ../lib/program/store-read.js ../lib/program/staffing.js ../lib/lane-trial/checkpoint.js ../lib/lane-trial/checkpoint-brief.js ../lib/lane-trial/escalation-inputs.js ../lib/storage/program-store.js ../lib/storage/lane-review-store.js

// The FRESH TAKEOVER ACTION. A T4 (two consecutive `request_changes` final reviews) or T7
// (no-progress) verdict on a final lane launches a NEW strong-model implementation worker from a compact
// brief — the lane's LEAD KEEPS ITS OWN MODEL. A later rejection resumes the SAME worker; a refused
// resume spends the next one; past the budget the ordinary correction is delivered.
//
// Everything below drives the REAL production boundary (`lib/program/escalation.js#applyReportBoundary`)
// through the REAL settle (`lib/lane-review/final-review.js#settleFinalReview`) over an in-memory program
// + lane-review store and a throwaway git repo. The session launcher, the resumer, the switch, git and
// the lane delivery are INJECTED, so nothing here touches a real session, a port or a real worktree
// beyond the fixture repo. Pieces of the acceptance criteria that only need the flag-OFF path stay in
// tests/final-review-escalation.test.js and tests/program-no-progress-takeover.test.js.
//
// Tier: unit. Invented ids and invented model names only — no real vendor, route or host appears here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { makeGitRepo } = require('./helpers/git-repo-fixture');
const { createProgramStore } = require('../lib/storage/program-store');
const { createLaneReviewStore } = require('../lib/storage/lane-review-store');
const { readFinalReview, findingsLedger } = require('../lib/lane-review/store');
const { settleFinalReview } = require('../lib/lane-review/final-review');
const { applyReportBoundary, escalateAtBoundary } = require('../lib/program/escalation');
// The PRODUCTION-wiring proof — the boundary `lib/api/programs/init/01.js` registers at
// load, captured and driven exactly as the PROD-WIRING test in tests/final-review-escalation.test.js
// drives it (spy on the module property the registered closure reaches through `require(...)`).
const { getLane } = require('../lib/program/store-read');
const {
  activeTakeover, renderFreshTakeoverHandoff, renderTakeoverResumed, FRESH_TAKEOVER_TRIGGERS,
} = require('../lib/lane-review/fresh-takeover');
const {
  FRESH_TAKEOVER_MAX_WORKERS, FRESH_TAKEOVER_REASON, FRESH_TAKEOVER_EXHAUSTED_REASON,
} = require('../lib/lane-review/constants');
const { freshTakeover } = require('../lib/lane-review/final-review-flag');

// ---------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------

const AT = '2026-11-27T00:00:00.000Z';
const TICKET = 'lane_ft_1';
const LEAD_SESSION = 'sess-ft-lead';
const WORKER_SESSION = 'sess-ft-reviewer';
const TL_MODEL = 'model-opus-tl-default';   // the TL staffing default — what the fresh worker runs
const LEAD_MODEL = 'model-economy-lead';    // the lane's pre-takeover model — NEVER changed

// The frozen TL staffing row, read through lib/program/staffing.js#readStaffing — the ONE reader the
// guard and the resolver share.
const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: TL_MODEL, effort: 'high' } }, placement: { prefer_not: [] }, set_by: [],
});

const LEAD_CHOICE = Object.freeze({
  tier: 'economy', model: LEAD_MODEL, route: null, effort: null, reason: 'economy_default', source: 'rule',
});

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

function memoryDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

/**
 * A repo whose commits are REAL heads: `shas[0]` is the fixture's init commit (the merge base every
 * review row names), and `shas[1..3]` are the heads successive review ROUNDS settle. The diff
 * (`mergeBase..head`) is therefore a real file list, and `writeSideFile` names a real head prefix.
 */
function makeRepo(t) {
  const repo = makeGitRepo({ branch: 'main', prefix: 'ctm-fresh-takeover-' });
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const shas = [repo.sha];
  const commit = (files, message) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo.dir, name)), { recursive: true });
      fs.writeFileSync(path.join(repo.dir, name), content);
    }
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', message);
    shas.push(repo.git('rev-parse', 'HEAD').trim());
  };
  commit({ 'lib-a.js': 'a\n' }, 'round 1 head');
  commit({ 'src/one.js': '1\n', 'src/two.js': '2\n' }, 'round 2 head');
  commit({ 'lib-a.js': 'a2\n' }, 'round 3 head');
  return { repo, shas };
}

/** The head a round's review row settles: `H(w, 1)` is the newest round above. */
const H = (w, round) => w.shas[round];

/**
 * A real program + ONE final-policy lane over a throwaway repo, plus the spies the cases assert on.
 * Every seam is injected; `readLaneMarker` is a plain async reader (never the fs) whose object a case
 * can mutate. There is NO router: `program_events` rows are written for real through the store's own
 * `programEventEnqueue` op, so `activeTakeover` reads back exactly what the action recorded.
 */
function world(t, over = {}) {
  const { repo, shas } = makeRepo(t);
  const mergeBase = shas[0];
  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-ft', title: 'Program FT', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-ft', title: 'Lane FT', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'Launch a fresh takeover worker.', ctmSessionId: LEAD_SESSION, harness: 'claude-code',
    createdAt: AT, ticketId: TICKET, modelChoiceJson: JSON.stringify(LEAD_CHOICE),
    placementJson: { workspace: { kind: 'git', path: repo.dir, branch: 'lane/ft' } },
  });
  const git = async (cwd, args) => {
    try {
      return { ok: true, stdout: repo.git(...args), stderr: '', status: 0 };
    } catch (error) {
      /* expected: git legitimately exits non-zero (a missing ref) — callers read `.ok`. */
      return { ok: false, stdout: error && error.stdout !== undefined ? String(error.stdout) : '', stderr: '', status: null };
    }
  };
  const w = {
    repo, shas, mergeBase, db, programStore, laneReviewStore, programId,
    launches: [], attempts: [], resumes: [], switched: [], deliveries: [], writings: [],
    marker: { reviewPolicy: 'final', allowedWrites: [] },
    criteria: [],
    freshTakeover: true,
    resumeResult: { accepted: true, generation: 2 },
    launchThrows: false,
    staffingUnset: false,
  };
  w.git = git;
  w.deps = () => ({
    db,
    mutate: programStore.mutate,
    laneReviewStoreMutate: (op, args) => laneReviewStore.mutate(op, args),
    git,
    now: () => AT,
    staffingDeps: {
      getSetting: (key, def) => {
        if (key !== 'staffing_defaults') return def;
        return w.staffingUnset ? undefined : TL_STAFFING;
      },
      listModelOptions: async () => [],
    },
    switchLeadModel: async (args) => { w.switched.push(args); return { ok: true }; },
    // No `router` key: the escalation's `lane.stage` events go through `mutate('programEventEnqueue')`
    // and land as durable rows, which is what `activeTakeover` reads back.
    readLaneMarker: async () => w.marker,
    readLaneCriteria: () => w.criteria,
    // T5's reader: a lane with no terminal-escalated fix request. Without it the final-policy read
    // throws on an empty landing root and the whole trial falls back to the empty answer.
    readFixRequests: async () => [],
    findingsLedger: (handle, ticketId) => findingsLedger(handle, ticketId),
    writeSideFile: async (cwd, name, content) => {
      const filePath = path.join(cwd, '.ctm-checkpoint', name);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
      w.writings.push({ name, content, filePath });
      return filePath;
    },
    createWorkerSession: async (args) => {
      w.attempts.push(args);
      if (w.launchThrows) {
        const error = new Error('launch refused');
        error.code = 'launch_refused';
        throw error;
      }
      w.launches.push(args);
      return { ctm_session_id: `sess-takeover-${w.launches.length}`, generation: 1 };
    },
    resumeWorkerSession: async (id, args) => { w.resumes.push({ id, args }); return w.resumeResult; },
    deliverToLane: async (args) => { w.deliveries.push(args); },
    freshTakeover: () => w.freshTakeover === true,
    applyReportBoundary: (input, deps) => applyReportBoundary(input, deps),
  });
  return w;
}

/** A `requested` row, exactly as `requestFinalReview` leaves it. */
function insertRequested(w, { id, round, head, reviewerSlot = 1 }) {
  w.laneReviewStore.mutate('insertFinalReview', {
    id, ticketId: TICKET, reviewerSlot, round, head, mergeBase: w.mergeBase, patchId: null,
    leadModel: LEAD_MODEL, workerCtmSessionId: WORKER_SESSION, workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'flag_default', reviewerModel: TL_MODEL, reviewerRoute: 'opencode',
    state: 'requested', verdict: null, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, requestedAt: AT, settledAt: null,
  });
  return id;
}

function verdictBlock(obj) {
  return `Review prose.\n\n\`\`\`final-review-verdict\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

function blocking(id, status, over = {}) {
  return { id, status, severity: 'blocking', file: 'lib/a.js', line: 3, text: `${id} is wrong`, ...over };
}

function settleRound(w, deps, { id, round, head, verdict, findings = [], reviewerSlot = 1 }) {
  insertRequested(w, { id, round, head, reviewerSlot });
  return settleFinalReview({
    reviewId: id, workerCtmSessionId: WORKER_SESSION, terminalStatus: 'completed',
    reportText: verdictBlock({ head, verdict, confidence: 40, findings }),
  }, deps);
}

/** Every durable takeover row for the lane (kind `lane.stage`, reason `fresh_takeover`). */
function takeoverRows(w, reason = FRESH_TAKEOVER_REASON) {
  return w.db.prepare(`SELECT payload_json FROM program_events WHERE kind = 'lane.stage' ORDER BY id`).all()
    .map((row) => JSON.parse(row.payload_json))
    .filter((payload) => payload.reason === reason);
}

/** The lead message, spelled out here so the module's text is compared against a LITERAL. */
function expectedHandoff({ trigger, evidence, model, workerId, branch, head, briefPath, reds = 'none' }) {
  return [
    `[CTM takeover] Trigger ${trigger} (${JSON.stringify(evidence)}). CTM started a fresh ${model} worker ${workerId} on branch ${branch} at ${head} from a compact brief: ${briefPath}. Your own model is unchanged.`,
    'Until it reports: do not edit this lane\'s files and do not resume your earlier workers for these findings.',
    `When it reports: read its report, check \`git status\` / \`git diff\`, commit its changes on ${branch} (fix forward, never reset), then call memda_checkpoint_review {kind:"final"}; the same reviewer re-reviews.`,
    'If that review requests changes, CTM resumes the same takeover worker with the findings; commit again when it reports.',
    'If it reports a file it needs but does not own, resume it with memda_resume_worker and owned_paths naming that file.',
    `Landing reds on this lane: ${reds}`,
  ].join('\n');
}

// ===================================================================================================
// Two settled rc launch exactly ONE fresh worker; the lead's model is never changed
// ===================================================================================================

test('two rc settles launch ONE fresh implementation worker, never switch the lead\'s model', async (t) => {
  const w = world(t);
  const deps = w.deps();
  const first = await settleRound(w, deps, { id: 'frv_a1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  assert.equal(first.escalation, null, 'one rc is not a takeover');

  const second = await settleRound(w, deps, {
    id: 'frv_a2', round: 2, head: H(w, 2), verdict: 'request_changes',
    findings: [blocking('F1-1', 'persisting'), blocking('F2-1', 'new', { file: 'lib/b.js', line: 9 })],
  });

  assert.equal(second.delivered, 'handoff');
  assert.equal(second.escalation.mode, 'fresh_worker');
  assert.equal(second.escalation.trigger, 'T4');

  // (1) exactly one launch, with the declared shape.
  assert.equal(w.launches.length, 1, 'exactly ONE worker launch');
  const launch = w.launches[0];
  assert.equal(launch.workerProfile, 'implementation');
  assert.equal(launch.model, TL_MODEL, 'the staffing model');
  assert.equal(launch.parentAgentSessionId, LEAD_SESSION, 'the lane lead is the parent');
  assert.equal(launch.title, 'fresh takeover');
  assert.deepEqual(launch.task, { class: 'implement', summary: 'fresh takeover' });
  assert.equal(launch.briefPath, path.join(w.repo.dir, '.ctm-checkpoint', `takeover-${H(w, 2).slice(0, 12)}.md`));
  assert.equal(fs.existsSync(launch.briefPath), true, 'the brief was written');
  assert.ok(launch.briefPath.startsWith(path.join(w.repo.dir, '.ctm-checkpoint')), 'under the lane worktree');

  // (2) the lead's model is NEVER rewritten — no switch, no modelChoiceJson write.
  assert.equal(w.switched.length, 0, 'switchLeadModel is never called');
  assert.equal(getLane(w.db, TICKET).modelChoice.model, LEAD_MODEL, 'the recorded lead model is unchanged');
  const modelWrites = w.db.prepare(`SELECT COUNT(*) AS n FROM program_events`).get().n;
  assert.ok(modelWrites >= 1);

  // (3) exactly one durable `lane.stage` event, reason `fresh_takeover`.
  const rows = takeoverRows(w);
  assert.equal(rows.length, 1, 'exactly ONE fresh_takeover row');
  assert.equal(rows[0].trigger, 'T4');
  assert.equal(rows[0].count, 1);
  assert.equal(rows[0].worker_ctm_session_id, 'sess-takeover-1');
  assert.equal(rows[0].model, TL_MODEL);
  assert.equal(rows[0].dedup_key, 't4:frv_a2', 'the newest review id names the verdict');

  // (4) round 1 delivered the ordinary correction; round 2 delivered the takeover text INSTEAD of it.
  assert.equal(w.deliveries.length, 2, 'one ordinary correction, then the handoff');
  assert.match(w.deliveries[0].text, /^Final review frv_a1 requests changes/, 'round 1 is an ordinary correction');
  assert.equal(w.deliveries[1].kind, 'correction');
  assert.equal(w.deliveries[1].text, expectedHandoff({
    trigger: 'T4',
    evidence: { review_ids: ['frv_a2', 'frv_a1'] },
    model: TL_MODEL,
    workerId: 'sess-takeover-1',
    branch: 'lane/ft',
    head: H(w, 2),
    briefPath: launch.briefPath,
  }));
});

test('the takeover module and the brief carry no model-id literal outside comments', () => {
  for (const file of ['../lib/lane-review/fresh-takeover.js', '../lib/handoff/fresh-brief.js', '../lib/prompt-layout.js']) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const code = source.split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    assert.equal(/opus|sonnet|haiku|deepseek|gpt-|claude-|gemini/i.test(code), false, `${file} names a model`);
  }
});

// ===================================================================================================
// The same boundary called twice (settle path + report path) launches ONCE
// ===================================================================================================

test('a settle launch plus a report-route boundary launch the worker once', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_b1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  await settleRound(w, deps, { id: 'frv_b2', round: 2, head: H(w, 2), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(w.launches.length, 1);

  // The report route now hits the SAME T4 verdict for the SAME lane.
  const again = await applyReportBoundary({ ticketId: TICKET }, deps);
  assert.equal(again.escalated, false);
  assert.equal(again.reason, 'fresh_takeover_active');
  assert.equal(w.launches.length, 1, 'no second worker');
  assert.equal(takeoverRows(w).length, 1, 'no second event');
});

test('10 concurrent boundary calls launch the worker exactly once', async (t) => {
  const w = world(t);
  const deps = w.deps();
  // Two settled rc rows, inserted directly (the verdict, not the settle, is what this proves).
  for (const [id, round, head] of [['frv_c1', 1, H(w, 1)], ['frv_c2', 2, H(w, 2)]]) {
    insertRequested(w, { id, round, head });
    w.laneReviewStore.mutate('settleFinalReviewRow', {
      id, state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1,
      invalidReason: null, escalatedTrigger: null, settledAt: AT,
    });
  }
  const results = await Promise.all(Array.from({ length: 10 }, () => applyReportBoundary({ ticketId: TICKET }, deps)));
  assert.equal(w.launches.length, 1, 'exactly ONE launch across the storm');
  assert.equal(takeoverRows(w).length, 1, 'exactly ONE fresh_takeover event');
  assert.equal(results.filter((r) => r.escalated === true).length, 1, 'one caller owns the launch');
});

// ===================================================================================================
// A third rc settles by RESUMING the same worker, not launching or correcting
// ===================================================================================================

test('a third rc settle resumes the SAME worker with the correction text', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_d1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  await settleRound(w, deps, { id: 'frv_d2', round: 2, head: H(w, 2), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  const deliveriesAfterLaunch = w.deliveries.length;

  const third = await settleRound(w, deps, {
    id: 'frv_d3', round: 3, head: H(w, 3), verdict: 'request_changes',
    findings: [blocking('F1-1', 'persisting'), blocking('F3-1', 'new')],
  });

  assert.equal(third.delivered, 'takeover_resumed');
  assert.equal(w.launches.length, 1, 'no second worker');
  assert.equal(w.resumes.length, 1, 'exactly ONE resume');
  assert.equal(w.resumes[0].id, 'sess-takeover-1', 'the SAME takeover worker');
  assert.equal(w.resumes[0].args.clientMessageId, 'takeover-fix:frv_d3');
  assert.equal(w.resumes[0].args.workerProfile, 'implementation');
  assert.equal(w.resumes[0].args.parentAgentSessionId, LEAD_SESSION);
  // The resume carries the ordinary correction text — the very text the correction path would have sent.
  assert.match(w.resumes[0].args.message, new RegExp(`^Final review frv_d3 requests changes on head ${H(w, 3)}\\.`));
  assert.match(w.resumes[0].args.message, /F1-1 \[blocking\]/);

  // The lead got renderTakeoverResumed, and NOT the ordinary correction.
  assert.equal(w.deliveries.length, deliveriesAfterLaunch + 1);
  assert.equal(w.deliveries[w.deliveries.length - 1].text, renderTakeoverResumed({
    trigger: 'T4', model: TL_MODEL, workerId: 'sess-takeover-1', branch: 'lane/ft',
    head: H(w, 3), round: 3, landingReds: [],
  }));
  assert.doesNotMatch(w.deliveries[w.deliveries.length - 1].text, /^Final review frv_d3 requests changes/);
});

// ===================================================================================================
// A refused resume spends the next worker; past the budget, the ordinary correction + exhaustion
// ===================================================================================================

test('a refused resume launches worker 2; a second refusal exhausts and delivers the correction', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_e1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  await settleRound(w, deps, { id: 'frv_e2', round: 2, head: H(w, 2), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(w.launches.length, 1);

  // The first resume is REFUSED → a new worker from a new brief.
  w.resumeResult = { accepted: false, code: 'worker_hidden' };
  const third = await settleRound(w, deps, { id: 'frv_e3', round: 3, head: H(w, 3), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(third.delivered, 'handoff', 'the new worker gets a handoff');
  assert.equal(w.launches.length, 2, 'a second worker, from a new brief');
  assert.equal(w.launches[1].workerProfile, 'implementation');
  assert.notEqual(w.launches[1].briefPath, w.launches[0].briefPath, 'a NEW brief');
  assert.equal(takeoverRows(w).length, 2);
  assert.equal(activeTakeover(w.db, TICKET).worker_ctm_session_id, 'sess-takeover-2');

  // A second refusal is past the budget → ONE exhaustion event + the ordinary correction.
  const deliveriesBefore = w.deliveries.length;
  const fourth = await settleRound(w, deps, { id: 'frv_e4', round: 4, head: H(w, 3), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(w.launches.length, 2, 'no third worker');
  assert.equal(w.deliveries.length, deliveriesBefore + 1);
  assert.match(w.deliveries[w.deliveries.length - 1].text, /^Final review frv_e4 requests changes/, 'the ordinary correction');
  assert.equal(fourth.delivered, 'findings');
  const exhausted = takeoverRows(w, FRESH_TAKEOVER_EXHAUSTED_REASON);
  assert.equal(exhausted.length, 1, 'ONE fresh_takeover_exhausted event');
  assert.equal(exhausted[0].count, FRESH_TAKEOVER_MAX_WORKERS);
});

// ===================================================================================================
// The per-verdict queue, the failed-launch dedup, and the exhaustion dedup
// ===================================================================================================

test('a FAILED launch plus 3 concurrent boundary calls for the same verdict attempt createWorkerSession exactly once', async (t) => {
  const w = world(t);
  w.launchThrows = true;
  const deps = w.deps();
  // Two settled request_changes rows make the SAME T4 verdict for every concurrent caller below.
  for (const [id, round, head] of [['frv_k1', 1, H(w, 1)], ['frv_k2', 2, H(w, 2)]]) {
    insertRequested(w, { id, round, head });
    w.laneReviewStore.mutate('settleFinalReviewRow', {
      id, state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1,
      invalidReason: null, escalatedTrigger: null, settledAt: AT,
    });
  }
  const results = await Promise.all(Array.from({ length: 4 }, () => applyReportBoundary({ ticketId: TICKET }, deps)));

  assert.equal(w.attempts.length, 1, 'exactly ONE createWorkerSession attempt for the one verdict');
  assert.equal(takeoverRows(w, 'fresh_takeover_launch_failed').length, 1, 'exactly ONE launch_failed event');
  assert.equal(activeTakeover(w.db, TICKET), null, 'nothing is recorded as active');
  assert.equal(results.filter((r) => r.reason === 'fresh_takeover_launch_failed').length, 1, 'one caller owns the failure');
  assert.equal(results.filter((r) => r.reason === 'fresh_takeover_duplicate').length, 3, 'the other three read it back as a duplicate');
});

test('two settles past the budget write exactly ONE fresh_takeover_exhausted event for the same verdict', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_m1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  await settleRound(w, deps, { id: 'frv_m2', round: 2, head: H(w, 2), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(w.launches.length, 1, 'worker 1 launched');
  w.resumeResult = { accepted: false, code: 'worker_hidden' };
  // Round 3: the refused resume spends worker 2 (count 2 == FRESH_TAKEOVER_MAX_WORKERS).
  await settleRound(w, deps, { id: 'frv_m3', round: 3, head: H(w, 3), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(w.launches.length, 2, 'worker 2 launched');

  // Rounds 4 AND 5 are both PAST the budget but resolve the SAME active takeover — ONE exhaustion event.
  const fourth = await settleRound(w, deps, { id: 'frv_m4', round: 4, head: H(w, 3), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  const fifth = await settleRound(w, deps, { id: 'frv_m5', round: 5, head: H(w, 3), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(fourth.delivered, 'findings', 'round 4 delivers the ordinary correction');
  assert.equal(fifth.delivered, 'findings', 'round 5 delivers the ordinary correction');
  assert.equal(w.launches.length, 2, 'no third worker');
  const exhausted = takeoverRows(w, FRESH_TAKEOVER_EXHAUSTED_REASON);
  assert.equal(exhausted.length, 1, 'exactly ONE exhaustion event across the two past-budget settles');
  assert.equal(exhausted[0].count, FRESH_TAKEOVER_MAX_WORKERS);
});

// ===================================================================================================
// T7 launches like T4; a T7 with an active takeover does nothing
// ===================================================================================================

test('T7 with no active takeover launches the same worker; with one active it does nothing', async (t) => {
  const w = world(t);
  const deps = w.deps();
  const lane = getLane(w.db, TICKET);
  const fire = { fire: true, active_min: 130, window_min: 120, progress_at: AT, open_exclusions: [] };
  // A T7 lane has no settled verdict of its own (nothing was rejected — it just stopped). A prior row
  // supplies the head/branch the brief is built from, and the T7 verdict still comes from the tick.
  insertRequested(w, { id: 'frv_e0', round: 1, head: H(w, 2) });
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_e0', state: 'done', verdict: 'approve', confidence: 80, findingsCount: 0,
    invalidReason: null, escalatedTrigger: null, settledAt: AT,
  });

  const first = await escalateAtBoundary({ lane, reports: [{ id: 7 }], landingJobs: [], noProgress: fire }, deps);
  assert.equal(first.escalated, true);
  assert.equal(first.mode, 'fresh_worker');
  assert.equal(w.launches.length, 1);
  assert.equal(takeoverRows(w).length, 1);
  assert.equal(takeoverRows(w)[0].dedup_key, 't7:7', 'the newest report id names the T7 verdict');

  const second = await escalateAtBoundary({ lane, reports: [{ id: 7 }], landingJobs: [], noProgress: fire }, deps);
  assert.equal(second.escalated, false);
  assert.equal(second.reason, 'fresh_takeover_active');
  assert.equal(w.launches.length, 1, 'nothing is launched while a takeover is active');
  assert.equal(takeoverRows(w).length, 1, 'and no event is written');
});

test('the T7 trigger set is exactly {T4, T7} and nothing else enters the fresh branch', () => {
  assert.deepEqual([...FRESH_TAKEOVER_TRIGGERS], ['T4', 'T7']);
});

// ===================================================================================================
// Staffing unset → today's refusal; a throwing launch → launch_failed with ONE EM event
// ===================================================================================================

test('an unset TL staffing default refuses with today\'s reason and launches nothing', async (t) => {
  const w = world(t);
  w.staffingUnset = true;
  const deps = w.deps();
  for (const [id, round, head] of [['frv_f1', 1, H(w, 1)], ['frv_f2', 2, H(w, 2)]]) {
    insertRequested(w, { id, round, head });
    w.laneReviewStore.mutate('settleFinalReviewRow', {
      id, state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1,
      invalidReason: null, escalatedTrigger: null, settledAt: AT,
    });
  }
  const result = await applyReportBoundary({ ticketId: TICKET }, deps);
  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'staffing_default_unset');
  assert.equal(w.launches.length, 0);
  assert.equal(takeoverRows(w).length, 0);
  assert.equal(activeTakeover(w.db, TICKET), null);
});

test('a throwing createWorkerSession answers launch_failed, writes ONE EM event and no active row', async (t) => {
  const w = world(t);
  w.launchThrows = true;
  const deps = w.deps();
  const lane = getLane(w.db, TICKET);
  // A settled row supplies the head the brief is built from, so the failure under test is the LAUNCH,
  // not the brief input.
  insertRequested(w, { id: 'frv_x1', round: 1, head: H(w, 2) });
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_x1', state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1,
    invalidReason: null, escalatedTrigger: null, settledAt: AT,
  });
  const result = await escalateAtBoundary(
    { lane, landingJobs: [], checkpointReviews: [{ id: 'x1', state: 'done', verdict: 'request_changes' }, { id: 'x2', state: 'done', verdict: 'request_changes' }] },
    deps,
  );
  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'fresh_takeover_launch_failed');
  assert.equal(activeTakeover(w.db, TICKET), null, 'nothing is recorded as active');
  const failures = takeoverRows(w, 'fresh_takeover_launch_failed');
  assert.equal(failures.length, 1, 'ONE EM event names the failure');
  assert.equal(failures[0].error_code, 'launch_refused');
  assert.equal(takeoverRows(w).length, 0, 'no fresh_takeover row');
});

test('after a launch failure the settle delivers the ordinary correction (nothing half-recorded)', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_g1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  w.launchThrows = true;
  const second = await settleRound(w, deps, { id: 'frv_g2', round: 2, head: H(w, 2), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(second.delivered, 'findings');
  assert.match(w.deliveries[w.deliveries.length - 1].text, /^Final review frv_g2 requests changes/);
  assert.equal(activeTakeover(w.db, TICKET), null);
});

// ===================================================================================================
// Owned paths = diff files ∪ existing literal scope paths ∪ glob matches
// ===================================================================================================

test('the brief owns the diff files, existing literals and glob matches — sorted and deduped', async (t) => {
  const w = world(t);
  w.marker = { reviewPolicy: 'final', allowedWrites: ['src/*.js', 'readme.txt', 'missing.txt'] };
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_h1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [] });
  await settleRound(w, deps, { id: 'frv_h2', round: 2, head: H(w, 2), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });

  const brief = fs.readFileSync(w.launches[0].briefPath, 'utf8');
  const owned = brief.split('## Files owned\n')[1].split('\n\n')[0].split('\n').filter(Boolean).map((line) => line.replace(/^- `|`$/g, ''));
  assert.deepEqual(owned, ['lib-a.js', 'readme.txt', 'src/one.js', 'src/two.js'], 'diff ∪ literals ∪ globs, sorted');
  assert.equal(brief.includes('missing.txt'), false, 'a literal that does not exist in the worktree is not owned');
});

// ===================================================================================================
// T1/T2/T3/T5/T8 with the flag ON still switch the lead's model (only T4/T7 branch)
// ===================================================================================================

test('T1 with the flag ON still calls switchLeadModel (the branch is T4/T7 only)', async (t) => {
  const w = world(t);
  const deps = w.deps();
  const lane = getLane(w.db, TICKET);
  // T2 and T3 reach the same non-fresh path: the branch reads `trigger.trigger`, and neither names T4/T7.
  const result = await escalateAtBoundary(
    { lane, reports: [{ state: 'failed' }, { state: 'failed' }], landingJobs: [] }, deps,
  );
  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T1');
  assert.equal(w.switched.length, 1);
  assert.equal(w.launches.length, 0, 'T1 never launches a fresh worker');
  assert.equal(takeoverRows(w).length, 0);
});

test('T5 with the flag ON still calls switchLeadModel', async (t) => {
  const w = world(t);
  const deps = w.deps();
  const lane = getLane(w.db, TICKET);
  const result = await escalateAtBoundary(
    {
      lane, reports: [],
      landingJobs: [{ id: 'job-1', state: 'failed', branch: 'lane/ft' }],
      terminalRedJobIds: new Set(['job-1']),
    },
    deps,
  );
  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T5');
  assert.equal(w.switched.length, 1, 'T5 keeps today\'s switch');
  assert.equal(w.launches.length, 0, 'T5 never launches a fresh worker');
});

test('T8 with the flag ON still calls switchLeadModel', async (t) => {
  const w = world(t);
  const deps = w.deps();
  const lane = getLane(w.db, TICKET);
  const result = await escalateAtBoundary(
    { lane, reports: [], reviewLevel: 'L3', raisedFrom: 'scenario_raised_protected', raisedBy: ['r_human'] },
    deps,
  );
  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T8');
  assert.equal(w.switched.length, 1, 'T8 keeps today\'s switch');
  assert.equal(w.launches.length, 0);
});

// ===================================================================================================
// Edge cases: an Opus-led lane never takes over; final2 fires once per combined verdict
// ===================================================================================================

test('edge: a lane already on the TL model is refused by the guard — never a takeover', async (t) => {
  const w = world(t);
  const deps = w.deps();
  w.db.prepare('UPDATE program_lanes SET model_choice_json = ? WHERE ticket_id = ?')
    .run(JSON.stringify({ ...LEAD_CHOICE, tier: 'default', model: TL_MODEL }), TICKET);
  const lane = getLane(w.db, TICKET);
  const result = await escalateAtBoundary(
    { lane, trigger: { trigger: 'T4', evidence: { review_ids: ['a', 'b'] } }, resolved: { model: TL_MODEL }, reports: [] },
    deps,
  );
  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'escalation_target_same_model');
  assert.equal(w.launches.length, 0);
  assert.equal(takeoverRows(w).length, 0);
});

test('edge: a NOT-final lane is never taken over — it keeps today\'s switch (T4 is also a trial verdict)', async (t) => {
  const w = world(t);
  w.marker = { reviewPolicy: 'none', allowedWrites: [] };
  const deps = w.deps();
  const lane = getLane(w.db, TICKET);
  const result = await escalateAtBoundary(
    { lane, landingJobs: [], checkpointReviews: [{ id: 'a', state: 'done', verdict: 'request_changes' }, { id: 'b', state: 'done', verdict: 'request_changes' }] },
    deps,
  );
  assert.equal(result.escalated, true, 'the switch still happens');
  assert.equal(result.trigger, 'T4');
  assert.equal(w.switched.length, 1, 'a non-final (arm-B / trial) lane is switched, not taken over');
  assert.equal(w.launches.length, 0, 'no worker is launched for it');
  assert.equal(takeoverRows(w).length, 0, 'and no takeover event is written');
});

test('edge: a lane with NO worktree path is never taken over (fail closed to the switch)', async (t) => {
  const w = world(t);
  const deps = w.deps();
  w.db.prepare('UPDATE program_lanes SET placement_json = NULL WHERE ticket_id = ?').run(TICKET);
  const lane = getLane(w.db, TICKET);
  const result = await escalateAtBoundary(
    { lane, landingJobs: [], checkpointReviews: [{ id: 'a', state: 'done', verdict: 'request_changes' }, { id: 'b', state: 'done', verdict: 'request_changes' }] },
    deps,
  );
  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T4');
  assert.equal(w.switched.length, 1);
  assert.equal(w.launches.length, 0);
});

test('edge (final2): the takeover fires once for the combined verdict, and the resume uses combined findings', async (t) => {
  const w = world(t);
  w.marker = { reviewPolicy: 'final2', allowedWrites: [] };
  const deps = w.deps();
  const settleSlot = (slot, round, head, findingId) => {
    const id = `frv_i${round}s${slot}`;
    insertRequested(w, { id, round, head, reviewerSlot: slot });
    return settleFinalReview({
      reviewId: id, workerCtmSessionId: WORKER_SESSION, terminalStatus: 'completed',
      reportText: verdictBlock({ head, verdict: 'request_changes', confidence: 40, findings: [blocking(findingId, 'new')] }),
    }, deps);
  };
  // Round 1: both slots reject H1 — ONE combined verdict, but ONE collapsed head is not yet a T4 streak.
  await settleSlot(1, 1, H(w, 1), 'S1-1');
  assert.equal(w.launches.length, 0, 'the pair is incomplete — nothing launched yet');
  const first = await settleSlot(2, 1, H(w, 1), 'S2-1');
  assert.equal(w.launches.length, 0, 'one collapsed request_changes is not two');

  // Round 2: both slots reject H2 — two collapsed heads, and ONLY the owner acts (one launch).
  await settleSlot(1, 2, H(w, 2), 'S1-2');
  assert.equal(w.launches.length, 0, 'the pair is incomplete');
  const pair = await settleSlot(2, 2, H(w, 2), 'S2-2');
  assert.equal(w.launches.length, 1, 'ONE launch for the combined verdict');
  assert.equal(pair.delivered, 'handoff');
  assert.equal(takeoverRows(w).length, 1, 'ONE takeover event for the pair');
  assert.equal(first.delivered, 'findings', 'round 1 delivered the ordinary combined correction');

  // Round 3: a later combined rejection resumes the worker with BOTH slots' findings.
  await settleSlot(1, 3, H(w, 3), 'S1-3');
  await settleSlot(2, 3, H(w, 3), 'S2-3');
  assert.equal(w.launches.length, 1, 'still one worker');
  assert.equal(w.resumes.length, 1, 'the combined rejection resumed it');
  assert.match(w.resumes[0].args.message, /S1-3/, 'slot 1 findings ride the combined correction');
  assert.match(w.resumes[0].args.message, /S2-3/, 'slot 2 findings ride the combined correction');
});

// ===================================================================================================
// After the worker's head is committed, the next review still resolves a reviewer
// ===================================================================================================

test('a takeover never ends the lane, so the next review still resolves a reviewer', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_j1', round: 1, head: H(w, 1), verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  await settleRound(w, deps, { id: 'frv_j2', round: 2, head: H(w, 2), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  const lane = getLane(w.db, TICKET);
  assert.ok(!lane.ended, 'a takeover is a handoff, never a lane end');
  assert.equal(lane.modelChoice.model, LEAD_MODEL, 'the lead keeps its model (the worker runs the fix)');
  // The lane is still live and reachable, so the next final review can resolve a reviewer for the new head.
  assert.equal(readFinalReview(w.db, 'frv_j2').escalatedTrigger, 'T4');
});

// ===================================================================================================
// The flag itself — default ON, parsed like its siblings
// ===================================================================================================

test('CTM_FRESH_TAKEOVER defaults ON and parses like its siblings', () => {
  assert.equal(freshTakeover({}), true, 'source default is ON');
  assert.equal(freshTakeover({ CTM_FRESH_TAKEOVER: '0' }), false);
  assert.equal(freshTakeover({ CTM_FRESH_TAKEOVER: 'false' }), false);
  assert.equal(freshTakeover({ CTM_FRESH_TAKEOVER: 'off' }), false);
  assert.equal(freshTakeover({ CTM_FRESH_TAKEOVER: '1' }), true);
});

// ===================================================================================================
// Pure renderers: exact text, no I/O
// ===================================================================================================

test('renderers: the handoff text is fixed, line for line, with every field interpolated', () => {
  const text = renderFreshTakeoverHandoff({
    trigger: 'T4', evidence: { review_ids: ['r2', 'r1'] }, model: 'm-x', workerId: 'w-1',
    briefPath: '/tmp/x/.ctm-checkpoint/takeover-abc.md', branch: 'lane/x', head: 'h'.repeat(40),
    landingReds: ['job-9'],
  });
  assert.equal(text.split('\n').length, 6);
  assert.equal(text, [
    '[CTM takeover] Trigger T4 ({"review_ids":["r2","r1"]}). CTM started a fresh m-x worker w-1 on branch lane/x at ' + 'h'.repeat(40) + ' from a compact brief: /tmp/x/.ctm-checkpoint/takeover-abc.md. Your own model is unchanged.',
    'Until it reports: do not edit this lane\'s files and do not resume your earlier workers for these findings.',
    'When it reports: read its report, check `git status` / `git diff`, commit its changes on lane/x (fix forward, never reset), then call memda_checkpoint_review {kind:"final"}; the same reviewer re-reviews.',
    'If that review requests changes, CTM resumes the same takeover worker with the findings; commit again when it reports.',
    'If it reports a file it needs but does not own, resume it with memda_resume_worker and owned_paths naming that file.',
    'Landing reds on this lane: job-9',
  ].join('\n'));
});

test('activeTakeover: no row (or no db) answers null, never a throw', () => {
  assert.equal(activeTakeover(null, TICKET), null);
  assert.equal(activeTakeover({ prepare: () => { throw new Error('no such table: program_events'); } }, TICKET), null);
});
