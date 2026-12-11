// @test-inputs: ../../../lib/lane-review/final-review.js ../../../lib/lane-review/reviewer-pick.js ../../../lib/lane-review/constants.js ../../../lib/lane-review/store.js ../../../lib/lane-review/doubt-ledger.js ../../../lib/storage/lane-review-store.js ../../../lib/migrations/v86-lane-final-reviews.js ../../../lib/migrations/v90-lane-review-ledger.js ../../../lib/lane-trial/checkpoint.js ../../../lib/lane-trial/checkpoint-brief.js ../../../lib/program/lane-marker.js ../../../lib/program/report.js ../../../lib/program/staffing.js ../../../lib/program/program-spend.js ../../../lib/storage/program-store.js ../../../lib/api/programs.js ../../../lib/api/programs/ ../../../../shared/work-ledger.js
'use strict';
const S = require('../state');
const preportWith = require('../parts/01-memory-db');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AT = '2026-11-27T00:00:00.000Z';
const SESSION = 'sess-final-lane';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const PRIOR_WORKER = 'sess-reviewer-prior';



// The ENFORCED final-review DOOR — `requestFinalReview`, its `kind:'final'` dispatch from the
// checkpoint door, its refusal vocabulary and the report hook.
//
// Every git spawn lives in tests/helpers/git-repo-fixture.js (a spawn in a `tests/**.test.js` file
// classifies as integration/e2e and fails tools/tier-placement-lint.js); the launcher is an injected stub,
// so nothing here starts a worker or touches a port.








{ const __split_t = require('../../helpers/git-repo-fixture'); S.gitIn = __split_t.gitIn; S.patchIdOfDiff = __split_t.patchIdOfDiff; S.patchIdRange = __split_t.patchIdRange; S.makeGitRepo = __split_t.makeGitRepo; }
{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
{ const __split_t = require('../../../lib/storage/lane-review-store'); S.createLaneReviewStore = __split_t.createLaneReviewStore; }
{ const __split_t = require('../../../lib/lane-review/store'); S.readFinalReview = __split_t.readFinalReview; S.listFinalReviews = __split_t.listFinalReviews; S.readRequestedFinalReview = __split_t.readRequestedFinalReview; }
S.checkpoint = require('../../../lib/lane-trial/checkpoint');
S.report = require('../../../lib/program/report');
S.finalReview = require('../../../lib/lane-review/final-review');
// The PRODUCTION dep builder (`finalReviewDeps`) and its `configure()` seam — the regression tests at
// the bottom of this file drive the real wiring, not an injected fake.
S.programsApi = require('../../../lib/api/programs');
// the brief renderers and
// the doubt-ledger module — the byte-identity pins and the side-file id round trip.

{ const __split_t = require('../../../lib/lane-trial/checkpoint-brief'); S.renderFinalBrief = __split_t.renderFinalBrief; S.renderDiffBrief = __split_t.renderDiffBrief; S.renderPlanBrief = __split_t.renderPlanBrief; }
S.doubtLedger = require('../../../lib/lane-review/doubt-ledger');
{ const __split_t = require('../../../lib/migrations/v90-lane-review-ledger'); S.ensureLaneReviewDoubtChecksSchema = __split_t.ensureLaneReviewDoubtChecksSchema; }






S.OPEN_DBS = [];
S.SEQ = 0;

test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});

// ===================================================================================================
// the happy path — a requested row, a launched review worker, a brief on disk
// ===================================================================================================

test('a final-lane request inserts a requested row and launches ONE review worker', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir);
  // Snapshot the row at LAUNCH time: the row must already exist, but its worker is not yet attached.
  let rowAtLaunch = null;
  const baseCreate = deps.createWorkerSession;
  deps.createWorkerSession = async (args) => { rowAtLaunch = S.readFinalReview(w.db, args.finalReviewId); return baseCreate(args); };
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.round, 1);
  assert.equal(result.head, repo.git('rev-parse', 'HEAD').trim());
  assert.equal(result.merge_base, repo.git('merge-base', 'main', 'HEAD').trim());
  // the patch-id is the REAL `git diff <merge-base> HEAD | git patch-id --stable` of this repo.
  const expectedPatchId = S.patchIdRange(repo.dir, result.merge_base, result.head);
  assert.match(expectedPatchId, /^[0-9a-f]{40}$/, 'the helper resolved a real patch-id');
  assert.equal(result.patch_id, expectedPatchId, 'the rides the answer');
  assert.equal(result.reviewer.model, REVIEWER_MODEL);
  assert.equal(result.reviewer.route, REVIEWER_ROUTE);
  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.worker_ctm_session_id, 'sess-reviewer-1');

  assert.equal(rowAtLaunch.state, 'requested', 'the row exists BEFORE the launch');
  assert.equal(rowAtLaunch.workerCtmSessionId, null, 'and starts unbound — the worker id is only known after launch');

  const row = S.readFinalReview(w.db, result.review_id);
  assert.equal(row.state, 'requested');
  assert.equal(row.ticketId, w.ticketId);
  assert.equal(row.head, result.head);
  assert.equal(row.round, 1);
  assert.equal(row.patchId, expectedPatchId, 'the row carries the real patch-id');
  assert.equal(row.workerCtmSessionId, 'sess-reviewer-1', 'the launched worker is bound to the row after the launch');
  assert.equal(row.workerGeneration, 1, 'and its generation with it');

  assert.equal(deps.launches.length, 1, 'exactly one launch');
  const launch = deps.launches[0];
  assert.equal(launch.workerProfile, 'review');
  assert.equal(launch.finalReviewId, result.review_id, 'the launch carries the review id the settle reads');
  assert.equal(launch.parentAgentSessionId, SESSION);
  assert.equal(launch.model, REVIEWER_MODEL);
  assert.equal(launch.route, REVIEWER_ROUTE);

  // step 6: the brief names the head/round and the side files, and the exact diff is on disk.
  const briefText = fs.readFileSync(launch.briefPath, 'utf8');
  assert.match(briefText, new RegExp(`head: ${result.head}`));
  assert.match(briefText, /round: 1/);
  const diffPath = path.join(repo.dir, '.ctm-checkpoint', `final-${result.head.slice(0, 12)}.diff`);
  assert.equal(fs.existsSync(diffPath), true, 'the reviewed diff is written verbatim beside the brief');
  assert.equal(fs.readFileSync(diffPath, 'utf8'), repo.git('diff', result.merge_base, 'HEAD', '--no-color'));
  assert.equal(fs.readFileSync(diffPath, 'utf8').includes('+a'), true);
});

// ===================================================================================================
// the marker's
// work type reaches the final brief the door writes.
// ===================================================================================================

test('a marker workType reaches the final brief as its own `## Work-type checks` lines', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir, {
    readLaneMarker: async () => ({ reviewPolicy: 'final', workType: 'tooling' }),
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.ok, true);
  const briefText = fs.readFileSync(deps.launches[0].briefPath, 'utf8');
  assert.match(
    briefText,
    /## Work-type checks\n- Run the merge-base matcher and the head matcher over every tracked file they scan; list each changed result\.\n- A lost result the scope does not ask to drop is blocking\./,
  );
  assert.ok(briefText.indexOf('## Behaviour the base had') < briefText.indexOf('## Work-type checks'));
  assert.ok(briefText.indexOf('## Work-type checks') < briefText.indexOf('## Severity'));
});

test('a marker with no workType leaves the final brief without the section', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir);
  await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const briefText = fs.readFileSync(deps.launches[0].briefPath, 'utf8');
  assert.equal(briefText.includes('## Work-type checks'), false);
});

test('the door resolves the caller from the session id — a session with no lane is refused 403', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  await preportWith.refusalCode(S.finalReview.requestFinalReview({ callerCtmSessionId: 'nobody' }, preportWith.doorDeps(w, repo.dir)), 'not_final_review_lane');
  await preportWith.refusalCode(S.finalReview.requestFinalReview({}, preportWith.doorDeps(w, repo.dir)), 'not_final_review_lane');
});

test('the lane\'s recorded done criteria reach the reviewer context as `- C1 <text>` lines', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({
    workspacePath: repo.dir,
    doneCriteria: [{ id: 'C1', text: 'alpha' }, { id: 'C2', text: 'beta' }],
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, preportWith.doorDeps(w, repo.dir));

  const contextText = fs.readFileSync(preportWith.contextPathFor(repo.dir, result.head), 'utf8');
  assert.match(contextText, /- C1 alpha/);
  assert.match(contextText, /- C2 beta/);
  assert.equal(contextText.includes('(none recorded)'), false, 'the recorded criteria replace the placeholder');
});

test('a lane with no recorded criteria still renders the `(none recorded)` placeholder', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, preportWith.doorDeps(w, repo.dir));

  const contextText = fs.readFileSync(preportWith.contextPathFor(repo.dir, result.head), 'utf8');
  assert.match(contextText, /## Done criteria\n\(none recorded\)/);
});

test('a criteria READ FAILURE is REPORTED and still renders the placeholder — never refuses', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let result;
  try {
    const deps = preportWith.doorDeps(w, repo.dir, {
      readLaneCriteria: () => { throw new Error('no such column: done_criteria_json'); },
    });
    result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(result.ok, true, 'a broken criteria read never refuses the review');
  const contextText = fs.readFileSync(preportWith.contextPathFor(repo.dir, result.head), 'utf8');
  assert.match(contextText, /## Done criteria\n\(none recorded\)/);
  assert.equal(warnings.some((line) => line.includes('could not read the done criteria')), true, 'the read failure is REPORTED');
});

// ===================================================================================================
// the checkpoint door dispatches kind:'final' and keeps the arm-B path untouched
// ===================================================================================================

test('checkpoint.requestCheckpoint({kind:"final"}) dispatches to the injected final-review door', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir, { requestFinalReview: (input, d) => S.finalReview.requestFinalReview(input, d) });
  const result = await S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION, kind: 'final', note: 'look hard' }, deps);
  assert.equal(result.ok, true);
  assert.equal(S.readFinalReview(w.db, result.review_id).state, 'requested');
  assert.equal(deps.launches.length, 1);
});

test('kind:"final" with no injected door is store_unavailable — never a silent fall-through', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  await preportWith.refusalCode(S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION, kind: 'final' }, preportWith.doorDeps(w, repo.dir)), 'store_unavailable');
});

test('an unknown kind is still refused invalid_request (the KINDS guard is unchanged in shape)', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  await preportWith.refusalCode(S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION, kind: 'nope' }, preportWith.doorDeps(w, repo.dir)), 'invalid_request');
  assert.deepEqual(S.checkpoint.KINDS, ['diff', 'plan', 'final']);
});

test('checkpointRefusalStatus maps the final-review refusals to their HTTP codes', () => {
  assert.equal(S.checkpoint.checkpointRefusalStatus('not_final_review_lane'), 403);
  assert.equal(S.checkpoint.checkpointRefusalStatus('staged_changes'), 409);
  assert.equal(S.checkpoint.checkpointRefusalStatus('unstaged_changes'), 409);
  assert.equal(S.checkpoint.checkpointRefusalStatus('nothing_to_review'), 409);
  assert.equal(S.checkpoint.checkpointRefusalStatus('review_in_flight'), 409);
  assert.equal(S.checkpoint.checkpointRefusalStatus('reviewer_unresolved'), 503);
  assert.equal(S.checkpoint.checkpointRefusalStatus('diff_too_large'), 413);
  // The arm-B codes are unchanged.
  assert.equal(S.checkpoint.checkpointRefusalStatus('not_trial_b_lane'), 403);
  assert.equal(S.checkpoint.checkpointRefusalStatus('nothing_staged'), 409);
});

// ===================================================================================================
// the refusal vocabulary
// ===================================================================================================

test('a lane whose marker is not reviewPolicy:"final" is refused not_final_review_lane', async (t) => {
  const repo = preportWith.laneRepo(t);
  for (const reviewPolicy of ['checkpoint', 'none', '']) {
    const w = preportWith.world({ workspacePath: repo.dir, reviewPolicy });
    await preportWith.refusalCode(S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, preportWith.doorDeps(w, repo.dir)), 'not_final_review_lane');
  }
});

test('staged / unstaged / empty diffs are refused — a final review reads COMMITTED work only', async (t) => {
  const staged = preportWith.laneRepo(t, { commit: false });
  fs.writeFileSync(path.join(staged.dir, 'new.txt'), 'new\n');
  staged.git('add', 'new.txt');
  await preportWith.refusalCode(
    S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, preportWith.doorDeps(preportWith.world({ workspacePath: staged.dir }), staged.dir)),
    'staged_changes',
  );

  const unstaged = preportWith.laneRepo(t, { commit: false });
  fs.writeFileSync(path.join(unstaged.dir, 'readme.txt'), 'edited\n');
  await preportWith.refusalCode(
    S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, preportWith.doorDeps(preportWith.world({ workspacePath: unstaged.dir }), unstaged.dir)),
    'unstaged_changes',
  );

  // HEAD == merge-base(target, HEAD): the branch carries no change of its own.
  const empty = preportWith.laneRepo(t, { commit: false });
  await preportWith.refusalCode(
    S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, preportWith.doorDeps(preportWith.world({ workspacePath: empty.dir }), empty.dir)),
    'nothing_to_review',
  );
});

test('a diff over the cap is refused diff_too_large, before any row is written', async (t) => {
  const repo = preportWith.laneRepo(t, { files: { 'big.txt': 'x'.repeat(450 * 1024) } });
  const w = preportWith.world({ workspacePath: repo.dir });
  await preportWith.refusalCode(S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, preportWith.doorDeps(w, repo.dir)), 'diff_too_large');
  assert.deepEqual(S.listFinalReviews(w.db, w.ticketId), []);
});

test('an unresolvable reviewer is refused reviewer_unresolved, and nothing is launched', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir, { resolveStaffing: async () => ({}) });
  await preportWith.refusalCode(S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps), 'reviewer_unresolved');
  assert.equal(deps.launches.length, 0);
  assert.deepEqual(S.listFinalReviews(w.db, w.ticketId), []);
});

test('a route-less TL default is stored as "native" and launched with no route', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  // A native TL default: a model, no proxy route. `reviewer_route` is NOT NULL, so the door records the
  // sentinel 'native' and launches WITHOUT a route — createWorkerSession resolves its built-in default
  // alias from the model (lib/session-create/proxy-route-readiness.js:59), it does not refuse.
  const deps = preportWith.doorDeps(w, repo.dir, { resolveStaffing: async () => ({ model: REVIEWER_MODEL, route: null }) });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.reviewer.model, REVIEWER_MODEL);
  assert.equal(result.reviewer.route, 'native');
  const row = S.readFinalReview(w.db, result.review_id);
  assert.equal(row.reviewerModel, REVIEWER_MODEL);
  assert.equal(row.reviewerRoute, 'native');
  const launch = deps.launches[0];
  assert.equal(launch.model, REVIEWER_MODEL);
  assert.equal(Object.prototype.hasOwnProperty.call(launch, 'route'), false, 'no route key when the TL default names none');
});

test('a second request while one is in flight is refused review_in_flight', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir);
  const first = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  await preportWith.refusalCode(S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps), 'review_in_flight');
  assert.equal(deps.launches.length, 1, 'the refused second request launched nothing');
  assert.equal(S.readRequestedFinalReview(w.db, w.ticketId).id, first.review_id);
});

test('a failed launch settles the row invalid (launch_failed) and rethrows typed', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir, {
    createWorkerSession: async () => { const error = new Error('no slot'); error.code = 'launch_refused'; throw error; },
  });
  await preportWith.refusalCode(S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps), 'final_review_launch_refused');
  const rows = S.listFinalReviews(w.db, w.ticketId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'invalid');
  assert.equal(rows[0].invalidReason, 'launch_failed');
});

// ===================================================================================================
// reuse of a settled head, and the round counter
// ===================================================================================================

test('a settled review for the SAME head is reused — no second row, no launch', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir);
  const first = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: first.review_id, state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0,
    invalidReason: null, escalatedTrigger: null, settledAt: AT,
  });
  const second = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(second.reused, true);
  assert.equal(second.review_id, first.review_id);
  assert.equal(second.verdict, 'approve');
  assert.equal(deps.launches.length, 1, 'a reuse never launches');
  assert.equal(S.listFinalReviews(w.db, w.ticketId).length, 1);
});

test('an INVALID row for this head is NOT reused — a new request launches a fresh review', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir);
  const first = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  // The first review dies without a verdict (a failed worker / a bad report): the row goes invalid.
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: first.review_id, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
    invalidReason: 'worker_failed', escalatedTrigger: null, settledAt: AT,
  });
  const second = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(second.reused, undefined, 'an invalid row is never reused');
  assert.notEqual(second.review_id, first.review_id, 'a fresh review, with a fresh id');
  assert.equal(second.head, first.head, 'for the SAME head');
  assert.equal(deps.launches.length, 2, 'the new request launches its own worker');
  assert.equal(S.readFinalReview(w.db, second.review_id).state, 'requested');
  assert.equal(S.listFinalReviews(w.db, w.ticketId).length, 2, 'two rows: the invalid one and the new one');
});

test('a NEW head after a settled review opens a second round, and the brief carries the ledger', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir);
  const first = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  w.laneReviewStore.mutate('insertFindings', {
    reviewId: first.review_id,
    findings: [{ findingId: 'F1-1', status: 'new', severity: 'blocking', file: 'a.txt', line: 1, text: 'still wrong' }],
  });
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: first.review_id, state: 'done', verdict: 'request_changes', confidence: 50, findingsCount: 1,
    invalidReason: null, escalatedTrigger: null, settledAt: AT,
  });
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'a2\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'fix');

  const second = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(second.round, 2);
  assert.notEqual(second.head, first.head);
  const briefText = fs.readFileSync(deps.launches[1].briefPath, 'utf8');
  assert.match(briefText, /round: 2/);
  assert.match(briefText, /F1-1/, 'the round-2 brief plays the ledger back');
  assert.match(briefText, /FRESH id `F2-<n>`/, 'the brief states the fresh-id rule');
});

// ===================================================================================================
// the report hook — exactly one request, and never a failure of the report write
// ===================================================================================================

test('a `ready` report on a final lane asks CTM to open exactly one review', async () => {
  const calls = [];
  S.report.configureFinalReviewDoor(() => ({
    requestFinalReview: async (input, deps) => { calls.push({ input, deps }); return { ok: true, review_id: 'frv_x' }; },
    deps: { marker: true },
  }));
  try {
    const lane = { ticketId: 'lane_1', placement: { workspace: { path: preportWith.osTmp() } } };
    const result = await S.report.requestFinalReviewOnReadyReport({ db: {} }, lane, 'ready', SESSION);
    assert.deepEqual(result, { ok: true, review_id: 'frv_x' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input.callerCtmSessionId, SESSION);
    assert.equal(calls[0].deps.marker, true);
  } finally {
    S.report.configureFinalReviewDoor(null);
  }
});

test('only a `ready` state asks; a non-final marker, a missing workspace and no door are no-ops', async () => {
  const calls = [];
  S.report.configureFinalReviewDoor(() => ({ requestFinalReview: async () => { calls.push(1); return { ok: true }; }, deps: {} }));
  try {
    const finalLane = { ticketId: 'lane_1', placement: { workspace: { path: preportWith.finalMarkerDir() } } };
    const otherLane = { ticketId: 'lane_2', placement: { workspace: { path: preportWith.otherMarkerDir() } } };
    assert.equal(await S.report.requestFinalReviewOnReadyReport({ db: {} }, finalLane, 'progress', SESSION), null);
    assert.equal(await S.report.requestFinalReviewOnReadyReport({ db: {} }, finalLane, 'waiting', SESSION), null);
    assert.equal(await S.report.requestFinalReviewOnReadyReport({ db: {} }, otherLane, 'ready', SESSION), null);
    assert.equal(await S.report.requestFinalReviewOnReadyReport({ db: {} }, { ticketId: 'lane_3' }, 'ready', SESSION), null);
    assert.equal(calls.length, 0);
  } finally {
    S.report.configureFinalReviewDoor(null);
  }
  assert.equal(await S.report.requestFinalReviewOnReadyReport({ db: {} }, { ticketId: 'x' }, 'ready', SESSION), null, 'unwired is a no-op');
});

test('a door that throws is REPORTED, never thrown into the report write', async () => {
  S.report.configureFinalReviewDoor(() => ({ requestFinalReview: async () => { throw new Error('boom'); }, deps: {} }));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const lane = { ticketId: 'lane_1', placement: { workspace: { path: preportWith.finalMarkerDir() } } };
    assert.equal(await S.report.requestFinalReviewOnReadyReport({ db: {} }, lane, 'ready', SESSION), null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[program-report\] final review was not requested/);
  } finally {
    console.warn = originalWarn;
    S.report.configureFinalReviewDoor(null);
  }
});
S.MARKER_DIRS = [];
process.on('exit', () => {
  for (const dir of S.MARKER_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* REPORT: best-effort temp cleanup */ }
  }
});
S._finalDir = null;
S._otherDir = null;

// ===================================================================================================
// the WARM re-review — resume the lane's prior reviewer, or fall
// back to a fresh one. The pick itself is unit-tested exhaustively in final-review-pick-reviewer.test.js;
// these cases pin the DOOR: which seam it calls, what it records, and that a refusal never leaves the
// lane without a reviewer.
// ===================================================================================================


/** A settled prior head that is NOT this repo's HEAD (only used where no git object is needed). */
S.OTHER_HEAD = 'b'.repeat(40);

test('a warm lane resumes the PRIOR reviewer once — createWorkerSession is NEVER called', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  // A real PREVIOUS head (the commit already reviewed), with a NEW commit on top: the delta side file
  // is `git diff <prior head> HEAD`.
  const priorHead = repo.git('rev-parse', 'HEAD').trim();
  preportWith.commitOnLane(repo, 'b.txt', 'b\n');
  preportWith.seedPriorReview(w, { head: priorHead });
  const resumes = [];
  const deps = preportWith.doorDeps(w, repo.dir, {
    getWorkerSession: (id) => (String(id) === PRIOR_WORKER ? preportWith.warmWorkerRow() : null),
    readNewestCall: async () => preportWith.warmLastCall(),
    resumeWorkerSession: async (id, opts) => { resumes.push({ id, opts }); return { accepted: true, ctm_session_id: String(id), generation: 2 }; },
  });

  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.reviewer.mode, 'warm');
  assert.equal(result.reviewer.reason, 'warm');
  assert.equal(result.worker_ctm_session_id, PRIOR_WORKER, 'the SAME reviewer session, not a new one');
  assert.equal(result.reviewer.generation, 2, 'the resumed generation');
  assert.equal(result.round, 2, 'the second round of the same review');

  assert.equal(deps.launches.length, 0, 'no createWorkerSession on the warm path');
  assert.equal(resumes.length, 1, 'exactly ONE resume');
  const resume = resumes[0];
  assert.equal(resume.id, PRIOR_WORKER);
  assert.equal(resume.opts.workerProfile, 'review');
  assert.equal(resume.opts.continuation, 're_review', 'continuation');
  assert.equal(resume.opts.parentAgentSessionId, SESSION, 'the lane lead is the parent');
  assert.equal(resume.opts.finalReviewId, result.review_id, 'the resume carries the NEW review id');
  assert.equal(resume.opts.clientMessageId, `re-review:${result.review_id}`);
  // The data: the new diff, the merge-base, the head and the round-2 delta.
  assert.equal(resume.opts.reviewContinuation.round, 2);
  assert.equal(resume.opts.reviewContinuation.head, result.head);
  assert.equal(resume.opts.reviewContinuation.mergeBase, result.merge_base);
  assert.equal(resume.opts.reviewContinuation.diffPath, path.join(repo.dir, '.ctm-checkpoint', `final-${result.head.slice(0, 12)}.diff`));
  assert.equal(resume.opts.reviewContinuation.deltaPath, path.join(repo.dir, '.ctm-checkpoint', `final-${result.head.slice(0, 12)}.delta.diff`));

  // The NEW row records the warm mode and is bound to the resumed generation.
  const row = S.readFinalReview(w.db, result.review_id);
  assert.equal(row.state, 'requested');
  assert.equal(row.round, 2);
  assert.equal(row.reviewerMode, 'warm');
  assert.equal(row.reviewerReason, 'warm');
  assert.equal(row.workerCtmSessionId, PRIOR_WORKER);
  assert.equal(row.workerGeneration, 2);
  // And the row was inserted BEFORE the resume (ordering).
  assert.equal(S.listFinalReviews(w.db, w.ticketId).length, 2, 'the prior row plus this round');

  // The delta side file is always written and holds the prior-head..HEAD diff.
  const deltaPath = resume.opts.reviewContinuation.deltaPath;
  assert.equal(fs.existsSync(deltaPath), true, 'the delta file exists');
  assert.equal(fs.readFileSync(deltaPath, 'utf8'), repo.git('diff', priorHead, 'HEAD', '--no-color'));
  assert.match(fs.readFileSync(deltaPath, 'utf8'), /\+b/, 'the round-2 delta carries the new commit');
});

test('the warm path writes NO brief side file for the new head (the resumed worker reads its own)', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const deps = preportWith.doorDeps(w, repo.dir, {
    getWorkerSession: () => preportWith.warmWorkerRow(),
    readNewestCall: async () => preportWith.warmLastCall(),
    resumeWorkerSession: async (id) => ({ accepted: true, ctm_session_id: String(id), generation: 3 }),
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.reviewer.mode, 'warm');
  const briefPath = path.join(repo.dir, '.ctm-checkpoint', `final-${result.head.slice(0, 12)}.md`);
  assert.equal(fs.existsSync(briefPath), false, 'a warm round does not re-write the brief it already has');
  const diffPath = path.join(repo.dir, '.ctm-checkpoint', `final-${result.head.slice(0, 12)}.diff`);
  assert.equal(fs.existsSync(diffPath), true, 'but the new diff IS on disk for the reviewer to read');
});

test('a reviewer last called 51 minutes ago starts FRESH (cache_lapsed) with the ledger in its brief', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const priorId = preportWith.seedPriorReview(w);
  w.laneReviewStore.mutate('insertFindings', {
    reviewId: priorId,
    findings: [
      { findingId: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/x.js', line: 12, text: 'first finding' },
      { findingId: 'F1-2', status: 'new', severity: 'nit', file: 'lib/y.js', line: 3, text: 'second finding' },
    ],
  });
  const deps = preportWith.doorDeps(w, repo.dir, {
    getWorkerSession: () => preportWith.warmWorkerRow(),
    readNewestCall: async () => preportWith.warmLastCall(51 * 60 * 1000),
    resumeWorkerSession: async () => { throw new Error('the warm path must not be reached'); },
  });

  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'cache_lapsed');
  assert.equal(deps.launches.length, 1, 'a fresh reviewer is launched');
  const row = S.readFinalReview(w.db, result.review_id);
  assert.equal(row.reviewerMode, 'fresh');
  assert.equal(row.reviewerReason, 'cache_lapsed');
  assert.equal(row.round, 2);
  assert.equal(row.workerCtmSessionId, 'sess-reviewer-1', 'the FRESH worker, not the lapsed one');

  const briefText = fs.readFileSync(deps.launches[0].briefPath, 'utf8');
  assert.match(briefText, /^## Findings ledger$/m, 'carries the ledger');
  assert.match(briefText, /F1-1/, 'every prior finding id is in the brief');
  assert.match(briefText, /F1-2/, 'every prior finding id is in the brief');
  assert.match(briefText, /first finding/);
  assert.match(briefText, /second finding/);
});

test('an unreadable ledger (readNewestCall throws) is REPORTED and starts fresh, never refused', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let result;
  try {
    const deps = preportWith.doorDeps(w, repo.dir, {
      getWorkerSession: () => preportWith.warmWorkerRow(),
      readNewestCall: async () => { const error = new Error('read pool inactive'); error.code = 'CTM_READ_POOL_INACTIVE'; throw error; },
      resumeWorkerSession: async () => { throw new Error('the warm path must not be reached'); },
    });
    result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
    assert.equal(deps.launches.length, 1);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'cache_lapsed');
  assert.equal(warnings.some((line) => line.includes('could not read the newest call')), true, 'the read failure is REPORTED');
});

test('warmEnabled:false keeps the door on the fresh path (reason warm_disabled) with no resume attempt', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const deps = preportWith.doorDeps(w, repo.dir, {
    warmEnabled: false,
    getWorkerSession: () => preportWith.warmWorkerRow(),
    readNewestCall: async () => preportWith.warmLastCall(),
    resumeWorkerSession: async () => { throw new Error('the warm path must not be reached'); },
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'warm_disabled');
  assert.equal(deps.launches.length, 1);
  assert.equal(S.readFinalReview(w.db, result.review_id).reviewerReason, 'warm_disabled');
});

test('a REFUSED warm resume falls back to a fresh reviewer (reason not_resumable) — never reviewerless', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const deps = preportWith.doorDeps(w, repo.dir, {
    getWorkerSession: () => preportWith.warmWorkerRow(),
    readNewestCall: async () => preportWith.warmLastCall(),
    resumeWorkerSession: async () => ({ accepted: false, code: 'worker_resume_unsupported', status: 'blocked', message: 'this agent cannot resume' }),
  });

  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'not_resumable');
  assert.equal(deps.launches.length, 1, 'the lane still gets a reviewer');
  const rows = S.listFinalReviews(w.db, w.ticketId).filter((row) => row.id !== 'frv-prior-1');
  assert.equal(rows.length, 2, 'the abandoned warm row AND the new fresh row');
  const warmRow = rows.find((row) => row.reviewerMode === 'warm');
  const freshRow = rows.find((row) => row.reviewerMode === 'fresh');
  assert.equal(warmRow.state, 'invalid');
  assert.equal(warmRow.invalidReason, 'resume_refused');
  assert.equal(freshRow.state, 'requested');
  assert.equal(freshRow.reviewerReason, 'not_resumable');
  assert.equal(freshRow.id !== warmRow.id, true, 'the fresh row carries a NEW id (no PK collision)');
  assert.equal(result.review_id, freshRow.id);
  assert.equal(result.reviewer.mode, 'fresh');
});

test('a THROWN warm resume is the same fallback — fresh, reason not_resumable', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const deps = preportWith.doorDeps(w, repo.dir, {
    getWorkerSession: () => preportWith.warmWorkerRow(),
    readNewestCall: async () => preportWith.warmLastCall(),
    resumeWorkerSession: async () => { const error = new Error('busy'); error.code = 'worker_busy'; throw error; },
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'not_resumable');
  assert.equal(deps.launches.length, 1);
});

test('a HIDDEN prior reviewer is fresh with reason hidden, and nothing is resumed', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const deps = preportWith.doorDeps(w, repo.dir, {
    getWorkerSession: () => preportWith.warmWorkerRow({ hidden_at: '2026-11-26T22:00:00.000Z' }),
    readNewestCall: async () => preportWith.warmLastCall(),
    resumeWorkerSession: async () => { throw new Error('the warm path must not be reached'); },
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'hidden');
  assert.equal(deps.launches.length, 1);
});

test('no prior review at all is fresh/no_prior — the happy path is unchanged', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const deps = preportWith.doorDeps(w, repo.dir, { resumeWorkerSession: async () => { throw new Error('the warm path must not be reached'); } });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'no_prior');
  assert.equal(result.round, 1);
});

// ===================================================================================================
// the seam's PRODUCTION reader. `lib/program/program-spend.js#readNewestCall` is the only
// reader of the reviewer's newest `usage_calls` row; the cases above stub it, these two drive it, so
// the arguments the door supplies and the "unreadable page" degradation are pinned to real code.
// ===================================================================================================

test('the PRODUCTION readNewestCall reads ONE newest self-row of the REVIEWER, and the pick goes warm', async (t) => {
  const { readNewestCall } = require('../../../lib/program/program-spend');
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const ops = [];
  // The op pages newest-first, so calls[0] is the newest call: 70k of context 60 s ago — warm.
  const runReadPoolOp = async (op, payload, options) => {
    ops.push({ op, payload, options });
    return { available: true, calls: [preportWith.warmLastCall(), preportWith.warmLastCall(9 * 60 * 1000)] };
  };
  const resumes = [];
  const deps = preportWith.doorDeps(w, repo.dir, {
    getWorkerSession: () => preportWith.warmWorkerRow(),
    readNewestCall: (args) => readNewestCall(runReadPoolOp, { dbPath: '/tmp/ctm-ledger.sqlite', ...args }),
    resumeWorkerSession: async (id, opts) => { resumes.push({ id, opts }); return { accepted: true, ctm_session_id: String(id), generation: 2 }; },
  });

  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  assert.equal(result.reviewer.mode, 'warm');
  assert.equal(result.reviewer.reason, 'warm');
  assert.equal(ops.length, 1, 'exactly one ledger read');
  assert.equal(ops[0].op, 'readUsageLedgerCalls');
  assert.deepEqual(
    ops[0].payload,
    { dbPath: '/tmp/ctm-ledger.sqlite', ctmSessionId: PRIOR_WORKER, limit: 1, scopeRoles: ['self'] },
    'the door reads the PRIOR REVIEWER session, newest-first, self-scoped',
  );
  assert.equal(resumes.length, 1, 'and the read is what made the resume possible');
});

test('an UNAVAILABLE ledger page is a fresh reviewer (cache_lapsed) with a REPORT, never a refusal', async (t) => {
  const { readNewestCall } = require('../../../lib/program/program-spend');
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  preportWith.seedPriorReview(w);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let result;
  try {
    const deps = preportWith.doorDeps(w, repo.dir, {
      getWorkerSession: () => preportWith.warmWorkerRow(),
      // `available:false` is the read pool's "ledger gone", the same class as a pool that never answered.
      readNewestCall: (args) => readNewestCall(async () => ({ available: false, calls: [] }), { dbPath: '/tmp/ctm-ledger.sqlite', ...args }),
      resumeWorkerSession: async () => { throw new Error('the warm path must not be reached'); },
    });
    result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
    assert.equal(deps.launches.length, 1, 'the lane still gets a reviewer');
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(result.reviewer.mode, 'fresh');
  assert.equal(result.reviewer.reason, 'cache_lapsed');
  assert.equal(warnings.some((line) => line.includes('could not read the newest call')), true, 'the read failure is REPORTED');
});

test('PROD WIRING: finalReviewDeps(db) carries the configured staffingDeps (getSetting + listModelOptions)', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const getSetting = (key, def) => (key === 'staffing_defaults' ? preportWith.tlStaffingRow(REVIEWER_MODEL) : def);
  const listModelOptions = async () => [{ model: REVIEWER_MODEL, health: 'healthy' }];
  S.programsApi.configure({ getSetting, setSetting: () => {}, listModelOptions });

  const deps = S.programsApi.finalReviewDeps(w.db);
  assert.equal(typeof deps.staffingDeps.getSetting, 'function', 'the door deps carry a getSetting');
  assert.equal(deps.staffingDeps.getSetting, getSetting, 'and it is the CONFIGURED function (read from S._deps)');
  assert.equal(deps.staffingDeps.listModelOptions, listModelOptions, 'and the configured listModelOptions');
});

test('PROD WIRING: requestFinalReview with the real deps resolves the reviewer (never reviewer_unresolved)', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const getSetting = (key, def) => (key === 'staffing_defaults' ? preportWith.tlStaffingRow(REVIEWER_MODEL) : def);
  S.programsApi.configure({ getSetting, setSetting: () => {}, listModelOptions: async () => [] });

  const launches = [];
  // The REAL production deps, with only the launch and git seams stubbed (the point is the staffing path).
  const deps = {
    ...S.programsApi.finalReviewDeps(w.db),
    laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
    git: preportWith.injectedGit(repo.dir),
    now: () => AT,
    newReviewId: () => 'frv_prod_1',
    readLaneMarker: async () => ({ reviewPolicy: 'final' }),
    createWorkerSession: async (args) => { launches.push(args); return { ctm_session_id: 'sess-reviewer-prod', generation: 1 }; },
  };

  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.ok, true, 'the door resolved a reviewer — no reviewer_unresolved refusal');
  assert.equal(result.reviewer.model, REVIEWER_MODEL, 'the TL default from the configured staffing row');
  assert.equal(launches.length, 1, 'and launched exactly one review worker');
});

test('a final2 request opens TWO rows (slots 1 and 2) with DISTINCT reviewer sessions', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir, reviewPolicy: 'final2' });
  const deps = preportWith.final2DoorDeps(w, repo.dir);
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  assert.equal(result.ok, true);
  assert.equal(deps.launches.length, 2, 'a final2 lane launches two reviewers');
  assert.equal(Array.isArray(result.reviews), true, 'the result carries its per-slot reviews');
  assert.deepEqual(result.reviews.map((review) => review.slot), [1, 2]);
  const slotOne = result.reviews.find((review) => review.slot === 1);
  const slotTwo = result.reviews.find((review) => review.slot === 2);
  assert.notEqual(slotOne.worker_ctm_session_id, slotTwo.worker_ctm_session_id, 'the two reviewers are DISTINCT sessions');
  assert.equal(slotOne.worker_ctm_session_id, result.worker_ctm_session_id, 'the top-level keys come from slot 1');

  const rows = S.listFinalReviews(w.db, w.ticketId);
  assert.equal(rows.length, 2, 'two rows');
  assert.deepEqual(rows.map((row) => row.reviewerSlot).sort(), [1, 2], 'one per reviewer slot');
  assert.equal(S.readRequestedFinalReview(w.db, w.ticketId, 1).reviewerSlot, 1);
  assert.equal(S.readRequestedFinalReview(w.db, w.ticketId, 2).reviewerSlot, 2);

  // each slot's side files are its own, and neither brief names the other slot's files.
  const head12 = result.head.slice(0, 12);
  const briefOne = fs.readFileSync(preportWith.checkpointPath(repo.dir, `final-${head12}.md`), 'utf8');
  const briefTwo = fs.readFileSync(preportWith.checkpointPath(repo.dir, `final-${head12}.s2.md`), 'utf8');
  assert.equal(fs.existsSync(preportWith.checkpointPath(repo.dir, `final-${head12}.diff`)), true);
  assert.equal(fs.existsSync(preportWith.checkpointPath(repo.dir, `final-${head12}.context.md`)), true);
  assert.equal(fs.existsSync(preportWith.checkpointPath(repo.dir, `final-${head12}.s2.diff`)), true);
  assert.equal(fs.existsSync(preportWith.checkpointPath(repo.dir, `final-${head12}.s2.context.md`)), true);
  assert.equal(briefOne.includes('.s2.'), false, 'slot 1 brief names NO slot-2 side file');
  assert.equal(briefTwo.includes(`final-${head12}.diff`), false, 'slot 2 brief names NO slot-1 side file');
  assert.equal(briefTwo.includes(`final-${head12}.context.md`), false);

  // A second request while BOTH are open is review_in_flight (today's single-slot behaviour, per slot).
  await preportWith.refusalCode(S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps), 'review_in_flight');
  assert.equal(deps.launches.length, 2, 'the refused second request launched nothing');
});

test('re-request after slot 2 went invalid launches ONLY slot 2 and reuses slot 1', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir, reviewPolicy: 'final2' });
  const deps = preportWith.final2DoorDeps(w, repo.dir);
  const first = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const slotOne = first.reviews.find((review) => review.slot === 1);
  const slotTwo = first.reviews.find((review) => review.slot === 2);
  // Slot 1 approves; slot 2 dies without a verdict.
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: slotOne.review_id, state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: AT,
  });
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: slotTwo.review_id, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
    invalidReason: 'worker_failed', settledAt: AT,
  });

  const second = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const againOne = second.reviews.find((review) => review.slot === 1);
  const againTwo = second.reviews.find((review) => review.slot === 2);
  assert.equal(againOne.reused, true, 'slot 1 done row is reused');
  assert.equal(againOne.review_id, slotOne.review_id);
  assert.equal(againTwo.reused, false, 'slot 2 is re-launched');
  assert.notEqual(againTwo.review_id, slotTwo.review_id, 'a fresh id for the re-request');
  assert.equal(deps.launches.length, 3, 'ONLY slot 2 launched on the re-request');
});

test('a worker open_risk becomes a `## Doubts you must row` id the settle requires', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  // A worker report INSIDE the lane worktree (an allowed ledger root) with one open_risk.
  const workerReport = path.join(repo.dir, 'w1-report.md');
  fs.writeFileSync(workerReport, preportWith.reportWithLedger({
    claims: [],
    doubts: [{ id: 'D2', text: 'the cache may be stale', disposition: 'open_risk', evidence: 'no test covers this path' }],
    probes: [], tests: [], conflicts: [],
  }));
  const storeMutate = preportWith.doubtStore(w);
  const deps = preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: storeMutate, listLeadWorkers: () => [preportWith.laneWorkerRow({ report_path: workerReport })],
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.ok, true);
  const head12 = result.head.slice(0, 12);

  // The ledger side file is written beside the brief, and names the namespaced open_risk id.
  const side = fs.readFileSync(preportWith.checkpointPath(repo.dir, `final-${head12}.ledger.md`), 'utf8');
  assert.match(side, /## Doubts you must row\n- W1\.D2/, 'the open_risk id is namespaced by its worker label');
  // ROUND TRIP: the ids the settle re-reads from the side file are EXACTLY the ids the shared rule
  // demands over the same sources (the lead was `no_block`, the one worker carried `W1.D2`).
  const sources = [
    { label: 'L', title: 'lead', ok: false, reason: 'no_block' },
    { label: 'W1', title: 'worker', ok: true, ledger: S.doubtLedger.parseWorkLedger(fs.readFileSync(workerReport, 'utf8')).ledger },
  ];
  assert.deepEqual(S.doubtLedger.requiredDoubtIdsOf(sources), ['W1.D2'], 'the shared predicate demands W1.D2');
  assert.deepEqual(S.doubtLedger.parseRequiredDoubtIds(side), S.doubtLedger.requiredDoubtIdsOf(sources),
    'the side-file id list IS the shared rule over the same sources');

  // The fresh reviewer's brief names the ledger side file and carries the framing.
  const briefText = fs.readFileSync(deps.launches[0].briefPath, 'utf8');
  assert.match(briefText, /\.ledger\.md/, 'the brief names the ledger side file');
  assert.match(briefText, /W1\.D2/, 'and lists the id under "Doubts you must row"');
  assert.match(briefText, /## Your job: find defects/);

  // A verdict WITHOUT the required row is refused `doubt_unchecked`; the row settles invalid.
  const refused = await S.finalReview.settleFinalReview({
    reviewId: result.review_id, terminalStatus: 'completed',
    reportText: preportWith.verdictText({ head: result.head, verdict: 'approve', confidence: 90, findings: [] }),
  }, preportWith.settleDepsFor(w, deps));
  assert.equal(refused.state, 'invalid');
  assert.equal(refused.reason, 'doubt_unchecked');
  assert.equal(S.readFinalReview(w.db, result.review_id).invalidReason, 'doubt_unchecked');
  assert.equal(preportWith.doubtRows(w, result.review_id).length, 0, 'a refused verdict writes no doubt rows');
});

test('a verdict that rows the doubt settles done and writes one `lane_review_doubt_checks` row', async (t) => {
  const repo = preportWith.laneRepo(t);
  const w = preportWith.world({ workspacePath: repo.dir });
  const workerReport = path.join(repo.dir, 'w1-report.md');
  fs.writeFileSync(workerReport, preportWith.reportWithLedger({
    doubts: [{ id: 'D2', text: 'the cache may be stale', disposition: 'open_risk', evidence: 'no test covers this path' }],
  }));
  const storeMutate = preportWith.doubtStore(w);
  const deps = preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: storeMutate, listLeadWorkers: () => [preportWith.laneWorkerRow({ report_path: workerReport })],
  });
  const result = await S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  const settled = await S.finalReview.settleFinalReview({
    reviewId: result.review_id, terminalStatus: 'completed',
    reportText: preportWith.verdictText({
      head: result.head, verdict: 'request_changes', confidence: 80,
      findings: [{
        id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 1,
        text: 'W1.D2 is a real gap: the cache is stale for every writer',
      }],
      doubts: [{ id: 'W1.D2', check: 'real_gap', evidence: 'lib/a.js:1' }],
    }),
  }, preportWith.settleDepsFor(w, deps));

  assert.equal(settled.state, 'done');
  assert.equal(settled.verdict, 'request_changes');
  assert.deepEqual(preportWith.doubtRows(w, result.review_id), [{
    review_id: result.review_id, doubt_id: 'W1.D2', check_result: 'real_gap', evidence: 'lib/a.js:1',
  }], 'one row per verdict `doubts[]` row, with the mapped column names');
  assert.equal(storeMutate.calls.length, 1, 'exactly one insertDoubtChecks op call');
  assert.equal(storeMutate.calls[0].reviewId, result.review_id);
  assert.deepEqual(storeMutate.calls[0].checks, [{ doubtId: 'W1.D2', checkResult: 'real_gap', evidence: 'lib/a.js:1' }]);
});