'use strict';
const S = require('../state');
const pmemoryDb = require('../parts/01-memory-db');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const AT = '2026-11-25T00:00:00.000Z';
const SESSION_B = 'sess-lane-b';
const SESSION_OTHER = 'sess-nobody';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';



// @test-inputs: ../../../lib/lane-trial/checkpoint.js ../../../lib/lane-trial/checkpoint-brief.js ../../../lib/lane-trial/store.js ../../../lib/lane-trial/guardrail.js ../../../lib/lane-trial/enroll.js ../../../lib/lane-trial/report.js ../../../lib/storage/lane-trial-store.js ../../../lib/migrations/v85-lane-trials.js ../../../lib/api/programs/ ../../../lib/program/lane-create.js ../../../lib/program/board.js ../../../lib/program/watchdog.js ../../../bin/lane-trial-report.js ../../../../../tools/checkpoint-receipt-check.js ../../../../agent/lib/program-tools.js ../../../../agent/memory/ctm-context-client/parts/02-program-lane.js

// The checkpoint DOOR (requestCheckpoint), the REVIEW BRIEF renderer, the SETTLE + RECEIPT writer, the
// HTTP glue, and the Memda tool that reaches it.
//
// Everything is DI'd: an in-memory better-sqlite3 handle, a REAL throwaway git repo (created by
// tests/helpers/git-repo-fixture.js — the spawn lives there, not here) for the staged-tree reads (never
// a mock — the tree the receipt is filed under is git's own), the owner write through
// lib/storage/lane-trial-store.js (the same module the DB-owner worker runs), and an injected
// `createWorkerSession`/`git` so no worker is launched and no port is opened.
//
// The receipt the settle writes is the checkpoint receipt artifact: tools/checkpoint-receipt-check.js#validateReceipt
// must accept it, and the REAL script runs end to end — its exported `main()` is called in-process over
// a repo carrying an arm-B lane marker (exit 1 before settle, 0 after).








// The real-git repo fixture owns every git spawn: a spawn call in a `tests/**.test.js` file is an
// integration/e2e signal to tools/classify-test-tier.js, and tools/tier-placement-lint.js then demands the
// file move out of the unit tier (and, separately, that every git spawn route its env through
// sanitizedGitEnv()). tests/helpers/ is skipped by the classifier (see its header) — the same reason
// tests/em-lane-work-item.test.js requires it.
{ const __split_t = require('../../helpers/git-repo-fixture'); S.makeGitRepo = __split_t.makeGitRepo; S.gitIn = __split_t.gitIn; }
{ const __split_t = require('@memda/shared/repo-root.js'); S.resolveAgentDir = __split_t.resolveAgentDir; }
S.check = require('../../../../../tools/checkpoint-receipt-check.js');
{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
{ const __split_t = require('../../../lib/storage/lane-trial-store'); S.createLaneTrialStore = __split_t.createLaneTrialStore; }
S.programsApi = require('../../../lib/api/programs');
S.checkpoint = require('../../../lib/lane-trial/checkpoint');
S.brief = require('../../../lib/lane-trial/checkpoint-brief');
S.store = require('../../../lib/lane-trial/store');
// The REAL launch-path brief loader: the door's written brief must survive it unchanged, and the
// ordinary placeholder/path rules it enforces must stay exactly as they are for every other brief.
{ const __split_t = require('../../../lib/session-create/worker-brief'); S.loadWorkerBrief = __split_t.loadWorkerBrief; }
// The guardrail, its two callers (enroll, the watchdog tick) and
// the board surface the EM reads.
S.guardrail = require('../../../lib/lane-trial/guardrail');
{ const __split_t = require('../../../lib/lane-trial/enroll'); S.enrollLane = __split_t.enrollLane; }
{ const __split_t = require('../../../lib/program/board'); S.buildBoard = __split_t.buildBoard; }
{ const __split_t = require('../../../lib/program/watchdog'); S.createWatchdog = __split_t.createWatchdog; }









S.OPEN_DBS = [];
test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});

S.gitDirOf = (dir) => S.gitIn(dir)('rev-parse', '--absolute-git-dir').trim();
S.headOf = (dir) => S.gitIn(dir)('rev-parse', 'HEAD').trim();
S.treeOf = (dir) => S.gitIn(dir)('write-tree').trim();

// A module-level counter: build a fresh `doorDeps` per call (so each request sees a fresh
// injected git/launch) and the generated ids stay unique across the whole file.
S.REVIEW_SEQ = 0;

// ===================================================================================================
// The door refusals ===================================================================================================

test('not_trial_b_lane — an arm-A lane and an unenrolled session are both refused', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  // Arm A: enrolled, but the wrong arm.
  const armA = pmemoryDb.world({ arm: 'A', workspacePath: repo.root });
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(armA, repo.root)),
    'not_trial_b_lane',
  );
  // Not enrolled at all: no program_lanes row names this session.
  const enrolled = pmemoryDb.world({ workspacePath: repo.root });
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_OTHER, kind: 'diff' }, pmemoryDb.doorDeps(enrolled, repo.root)),
    'not_trial_b_lane',
  );
  // No session id at all is the same refusal, not a crash.
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: '', kind: 'diff' }, pmemoryDb.doorDeps(enrolled, repo.root)),
    'not_trial_b_lane',
  );
  // Nothing was written for either.
  assert.deepEqual(S.store.listCheckpointReviews(enrolled.db, enrolled.ticketId), []);
});

test('basis_ruling_revoked — the trial\'s basis ruling is no longer active', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  const revoked = pmemoryDb.world({ workspacePath: repo.root, revokedRuling: true });
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(revoked, repo.root)),
    'basis_ruling_revoked',
  );
  // A trial pointing at a ruling that never existed refuses the same way.
  const missing = pmemoryDb.world({ workspacePath: repo.root, trialOverrides: { basisRulingId: 'rul_nope' } });
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(missing, repo.root)),
    'basis_ruling_revoked',
  );
});

test('trial_disabled — the flag off refuses before any git read', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const w = pmemoryDb.world({ workspacePath: repo.root });
  // No staging at all: the flag refusal must fire first (resolveDoor, before the diff checks).
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, repo.root, { flag: () => false })),
    'trial_disabled',
  );
});

test('worktree_unknown — a lane with no recorded workspace', async () => {
  const w = pmemoryDb.world({ workspacePath: null });
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, os.tmpdir())),
    'worktree_unknown',
  );
});

test('unstaged_changes then nothing_staged — the two staged-index refusals', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const w = pmemoryDb.world({ workspacePath: repo.root });
  // (a) nothing staged at all.
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, repo.root)),
    'nothing_staged',
  );
  // (b) a staged change PLUS an unstaged edit the author forgot to stage -> unstaged_changes.
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  fs.writeFileSync(path.join(repo.root, 'a.txt'), 'staged\nbut not restaged\n');
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, repo.root)),
    'unstaged_changes',
  );
  assert.deepEqual(S.store.listCheckpointReviews(w.db, w.ticketId), [], 'no row for a refused request');
});

test('diff_too_large — a staged diff over the 400 000-byte cap', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  // ~500 KB of staged text: comfortably over DIFF_MAX_BYTES.
  const big = `${'x'.repeat(1000)}\n`.repeat(520);
  pmemoryDb.stageFile(repo.root, 'big.txt', big);
  const w = pmemoryDb.world({ workspacePath: repo.root });
  const bytes = Buffer.byteLength(S.gitIn(repo.root)('diff', '--cached', '-U25', '--no-color'), 'utf8');
  assert.ok(bytes > S.checkpoint.DIFF_MAX_BYTES, `fixture must exceed the cap (${bytes} bytes)`);
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, repo.root)),
    'diff_too_large',
  );
});

test('plan_md_required — a plan review with no plan, and an oversized plan is invalid_request', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const w = pmemoryDb.world({ workspacePath: repo.root });
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'plan' }, pmemoryDb.doorDeps(w, repo.root)),
    'plan_md_required',
  );
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'plan', planMd: '' }, pmemoryDb.doorDeps(w, repo.root)),
    'plan_md_required',
  );
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'plan', planMd: 'p'.repeat(S.checkpoint.PLAN_MD_MAX + 1) }, pmemoryDb.doorDeps(w, repo.root)),
    'invalid_request',
  );
  // An unknown kind is invalid_request too (never a silent diff default).
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'nonsense' }, pmemoryDb.doorDeps(w, repo.root)),
    'invalid_request',
  );
});

test('review_in_flight — a second request while a `requested` row exists', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  const w = pmemoryDb.world({ workspacePath: repo.root });
  const first = await S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, repo.root));
  assert.equal(first.ok, true);
  assert.equal(S.store.readCheckpointReview(w.db, first.review_id).state, 'requested');
  await pmemoryDb.refusalCode(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, repo.root)),
    'review_in_flight',
  );
  // Settling the open row clears the gate.
  w.laneTrialStore.mutate('checkpointSettle', { id: first.review_id, state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, invalidReason: null, settledAt: AT });
  const second = await S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, pmemoryDb.doorDeps(w, repo.root));
  assert.equal(second.ok, true);
  assert.equal(second.round, 2, 'the next round counts the settled row for the same head');
});

test('checkpointRefusalStatus maps every door code to its HTTP status', () => {
  assert.equal(S.checkpoint.checkpointRefusalStatus('not_trial_b_lane'), 403);
  assert.equal(S.checkpoint.checkpointRefusalStatus('invalid_request'), 400);
  assert.equal(S.checkpoint.checkpointRefusalStatus('plan_md_required'), 400);
  assert.equal(S.checkpoint.checkpointRefusalStatus('diff_too_large'), 413);
  assert.equal(S.checkpoint.checkpointRefusalStatus('store_unavailable'), 503);
  for (const code of ['trial_disabled', 'basis_ruling_revoked', 'review_in_flight', 'unstaged_changes', 'nothing_staged', 'worktree_unknown']) {
    assert.equal(S.checkpoint.checkpointRefusalStatus(code), 409, `${code} -> 409`);
  }
  // The launch-path refusals (launchRefusal): a refused brief is 422, a typed launch refusal 409, an
  // uncoded launch failure 502.
  assert.equal(S.checkpoint.checkpointRefusalStatus('checkpoint_brief_invalid'), 422);
  assert.equal(S.checkpoint.checkpointRefusalStatus('checkpoint_launch_refused'), 409);
  assert.equal(S.checkpoint.checkpointRefusalStatus('checkpoint_launch_failed'), 502);
});

// ===================================================================================================
// A successful diff request
// ===================================================================================================

test('a diff request writes the brief INSIDE cwd, excludes it once, launches a review worker, inserts the row', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged change MARKER-Z7\n');
  const gitDir = S.gitDirOf(repo.root);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });

  const launched = [];
  const deps = pmemoryDb.doorDeps(w, repo.root, {
    createWorkerSession: async (args) => { launched.push(args); return { ctm_session_id: 'sess-reviewer-1' }; },
  });
  const result = await S.checkpoint.requestCheckpoint(
    { callerCtmSessionId: SESSION_B, kind: 'diff', note: 'check the null path' }, deps,
  );

  const tree = S.treeOf(repo.root);
  const head = S.headOf(repo.root);
  assert.deepEqual(result, {
    ok: true, review_id: result.review_id, worker_ctm_session_id: 'sess-reviewer-1',
    tree, round: 1, reviewer: { model: REVIEWER_MODEL, route: REVIEWER_ROUTE },
  });
  assert.match(result.review_id, /^ckr_[0-9a-f]+$/);

  // 1. the brief file lives INSIDE the lane worktree, at mode 0600, and carries NO caller text.
  const briefPath = path.join(repo.root, '.ctm-checkpoint', `${tree}.md`);
  assert.equal(path.dirname(briefPath).startsWith(repo.root), true, 'inside the worktree');
  assert.equal(fs.existsSync(briefPath), true, 'the brief was written inside cwd');
  assert.equal(fs.statSync(briefPath).mode & 0o777, 0o600, 'mode 0600');
  const briefText = fs.readFileSync(briefPath, 'utf8');
  assert.match(briefText, /# Checkpoint review — staged diff/);
  assert.ok(briefText.includes(`tree: ${tree}`));
  assert.ok(briefText.includes(`head: ${head}`));
  assert.ok(!briefText.includes('MARKER-Z7'), 'the staged diff is NEVER embedded in the brief');
  assert.ok(!briefText.includes('check the null path'), 'the lead note is NEVER embedded in the brief');

  // 1b. the SIDE files: the exact staged diff and the free-text context, both mode 0600 inside cwd.
  const diffPath = path.join(repo.root, '.ctm-checkpoint', `${tree}.diff`);
  const contextPath = path.join(repo.root, '.ctm-checkpoint', `${tree}.context.md`);
  assert.ok(briefText.includes(diffPath), 'the brief names the diff side file');
  assert.ok(briefText.includes(contextPath), 'the brief names the context side file');
  assert.equal(fs.statSync(diffPath).mode & 0o777, 0o600, 'diff side file mode 0600');
  assert.equal(
    fs.readFileSync(diffPath, 'utf8'), S.gitIn(repo.root)('diff', '--cached', '-U25', '--no-color'),
    'the .diff side file is byte-for-byte `git diff --cached -U25 --no-color`',
  );
  assert.equal(fs.statSync(contextPath).mode & 0o777, 0o600, 'context side file mode 0600');
  const contextText = fs.readFileSync(contextPath, 'utf8');
  assert.ok(contextText.includes('Land the checkpoint door.'), 'the lane scope rides the context side file');
  assert.ok(contextText.includes('check the null path'), 'the lead note rides the context side file');

  // 2. the info/exclude line is added exactly once.
  const excludePath = path.join(gitDir, 'info', 'exclude');
  const excludeLines = () => fs.readFileSync(excludePath, 'utf8').split('\n').filter((line) => line.trim() === '.ctm-checkpoint/');
  assert.equal(excludeLines().length, 1, '.ctm-checkpoint/ appears once after the first request');

  // 3. the launch carries EXACTLY profile review + the trial's model/route + the ruling basis + the id.
  assert.equal(launched.length, 1);
  assert.equal(launched[0].workerProfile, 'review');
  assert.equal(launched[0].model, REVIEWER_MODEL);
  assert.equal(launched[0].route, REVIEWER_ROUTE);
  assert.deepEqual(launched[0].routeBasis, { basis: 'ruling', basis_ref: w.rulingId });
  assert.equal(launched[0].checkpointReviewId, result.review_id);
  assert.equal(launched[0].cwd, repo.root);
  assert.equal(launched[0].briefPath, briefPath);

  // 4. the `requested` row was inserted with the right round/tree/head.
  const row = S.store.readCheckpointReview(w.db, result.review_id);
  assert.equal(row.state, 'requested');
  assert.equal(row.kind, 'diff');
  assert.equal(row.tree, tree);
  assert.equal(row.head, head);
  assert.equal(row.round, 1);
  assert.equal(row.ticketId, 'lane-checkpoint-1');
  assert.equal(row.reviewerModel, REVIEWER_MODEL);
  assert.equal(row.reviewerRoute, REVIEWER_ROUTE);
  assert.equal(row.workerCtmSessionId, 'sess-reviewer-1');
  assert.equal(JSON.parse(row.diffStatsJson).bytes > 0, true);

  // 5. a SECOND request (after settling the first) does not duplicate the exclude line.
  w.laneTrialStore.mutate('checkpointSettle', { id: result.review_id, state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, invalidReason: null, settledAt: AT });
  const second = await S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, deps);
  assert.equal(second.round, 2);
  assert.equal(excludeLines().length, 1, '.ctm-checkpoint/ is still a single line');
});

test('a plan request needs no git, writes plan-<id>.md + side files, and settles with no tree', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const w = pmemoryDb.world({ workspacePath: repo.root });
  const launched = [];
  const planMd = 'Step 1: do the thing.\nStep 2: test it.';
  const result = await S.checkpoint.requestCheckpoint(
    { callerCtmSessionId: SESSION_B, kind: 'plan', planMd },
    pmemoryDb.doorDeps(w, repo.root, { createWorkerSession: async (args) => { launched.push(args); return { ctm_session_id: 'sess-reviewer-2' }; } }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.tree, null, 'a plan has no tree');
  assert.equal(result.round, 1);
  const briefPath = path.join(repo.root, '.ctm-checkpoint', `plan-${result.review_id}.md`);
  assert.equal(fs.existsSync(briefPath), true);
  assert.equal(fs.statSync(briefPath).mode & 0o777, 0o600);
  const planBriefText = fs.readFileSync(briefPath, 'utf8');
  assert.match(planBriefText, /# Checkpoint review — plan/);
  assert.ok(!planBriefText.includes('Step 1: do the thing.'), 'the plan is NEVER embedded in the brief');
  // 1b. the plan and the context live in the side files, the plan byte-for-byte.
  const planSidePath = path.join(repo.root, '.ctm-checkpoint', `plan-${result.review_id}.plan.md`);
  const planContextPath = path.join(repo.root, '.ctm-checkpoint', `plan-${result.review_id}.context.md`);
  assert.equal(fs.readFileSync(planSidePath, 'utf8'), planMd, 'the plan side file is byte-exact');
  assert.equal(fs.statSync(planSidePath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(planContextPath).mode & 0o777, 0o600);
  assert.ok(planBriefText.includes(planSidePath), 'the brief names the plan side file');
  assert.ok(planBriefText.includes(planContextPath), 'the brief names the context side file');
  assert.equal(launched[0].workerProfile, 'review');
  assert.equal(launched[0].model, REVIEWER_MODEL);
  assert.equal(S.store.readCheckpointReview(w.db, result.review_id).kind, 'plan');
});

// ===================================================================================================
// Caller-supplied diff/plan/scope/note text must survive the REAL launch-path brief loader
// ===================================================================================================
//
// The launch path (lib/session-create/worker-brief.js) parses the brief the door writes: a diff context
// line such as ` node tests/deleted.test.js` trims to a runnable command naming a DELETED path, a
// `{{name}}` token anywhere reads as an unknown placeholder, and embedded prose can even look like a
// report declaration. Each of those refuses the launch — so the door must route ALL caller text to the
// side files and emit a brief that is CTM's own text. These tests drive a HOSTILE repo and assert the
// written brief passes the real loader unchanged; on the pre-fix door they fail (the text was embedded).
S.TWO_OPEN = '{'.repeat(2);
S.TWO_CLOSE = '}'.repeat(2);

test('a hostile staged diff, lane scope and note never reach the brief — the REAL loader accepts it', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const token = `${S.TWO_OPEN}x:y${S.TWO_CLOSE}`;
  // Two committed files: a test that the staged change will DELETE, and a script whose staged EDIT has
  // context lines that look like a runnable command naming that (now deleted) path plus a placeholder.
  fs.mkdirSync(path.join(repo.root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo.root, 'tests', 'deleted.test.js'), '// an old test\n');
  fs.writeFileSync(path.join(repo.root, 'run.sh'), [
    '#!/bin/sh',
    `# the text ${S.TWO_OPEN} signal:AbortSignal ${S.TWO_CLOSE}`,
    `/** @param ${S.TWO_OPEN}x:y${S.TWO_CLOSE} opts */`,
    'node tests/deleted.test.js',
    '',
  ].join('\n'));
  S.gitIn(repo.root)('add', '-A');
  S.gitIn(repo.root)('commit', '-q', '-m', 'seed run.sh and a test');
  // Stage: DELETE tests/deleted.test.js and EDIT run.sh. The placeholder token rides a context, a removed
  // and an added line; the stale `node tests/deleted.test.js` stays a CONTEXT line (the shape the old
  // fenced-diff brief path-checked).
  fs.rmSync(path.join(repo.root, 'tests', 'deleted.test.js'));
  fs.writeFileSync(path.join(repo.root, 'run.sh'), [
    '#!/bin/sh',
    `# the text ${S.TWO_OPEN} signal:AbortSignal ${S.TWO_CLOSE}`,
    '/** @param {number} opts */',
    `// added line: ${token}`,
    'node tests/deleted.test.js',
    '',
  ].join('\n'));
  S.gitIn(repo.root)('add', '-A');

  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-hostile', scopeMd: `Guard the ${token} path.` });
  const result = await S.checkpoint.requestCheckpoint(
    { callerCtmSessionId: SESSION_B, kind: 'diff', note: `mind the ${token} token` },
    pmemoryDb.doorDeps(w, repo.root),
  );
  const tree = S.treeOf(repo.root);
  const briefPath = path.join(repo.root, '.ctm-checkpoint', `${tree}.md`);
  assert.equal(fs.existsSync(briefPath), true);

  const briefText = fs.readFileSync(briefPath, 'utf8');
  assert.ok(!briefText.includes(token), 'no lane-scope/note placeholder token reaches the brief');
  assert.ok(!briefText.includes('node tests/deleted.test.js'), 'no diff line reaches the brief');

  // The REAL launch-path loader ACCEPTS the written brief (no brief_placeholder_unknown / missing path).
  const reportPath = path.join(os.tmpdir(), 'ctm-checkpoint-hostile-report.md');
  await assert.doesNotReject(() => S.loadWorkerBrief(briefPath, { reportPath, cwd: repo.root }));

  // ...and the .diff side file is the exact staged diff, byte-for-byte.
  const diffPath = path.join(repo.root, '.ctm-checkpoint', `${tree}.diff`);
  assert.equal(fs.readFileSync(diffPath, 'utf8'), S.gitIn(repo.root)('diff', '--cached', '-U25', '--no-color'));
  assert.ok(fs.readFileSync(diffPath, 'utf8').includes('node tests/deleted.test.js'), 'the diff REALLY carries the hazard');
  assert.ok(result.ok);
});

test('a hostile plan (placeholder + a fenced runnable line) never reaches the plan brief — the loader accepts it', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const token = `${S.TWO_OPEN}x:y${S.TWO_CLOSE}`;
  // A fenced ` node missing/file.js` line and a `{{x:y}}` token — both hazards for the loader.
  const planMd = [`Step 1: touch the ${token} path.`, '```', ' node missing/file.js', '```'].join('\n');
  const w = pmemoryDb.world({ workspacePath: repo.root, scopeMd: `Guard ${token}` });
  const result = await S.checkpoint.requestCheckpoint(
    { callerCtmSessionId: SESSION_B, kind: 'plan', planMd },
    pmemoryDb.doorDeps(w, repo.root),
  );
  const briefPath = path.join(repo.root, '.ctm-checkpoint', `plan-${result.review_id}.md`);
  assert.equal(fs.existsSync(briefPath), true);
  const reportPath = path.join(os.tmpdir(), 'ctm-checkpoint-hostile-plan-report.md');
  await assert.doesNotReject(() => S.loadWorkerBrief(briefPath, { reportPath, cwd: repo.root }));
  // The plan side file keeps the plan exactly; the brief does not carry it.
  const planSidePath = path.join(repo.root, '.ctm-checkpoint', `plan-${result.review_id}.plan.md`);
  assert.equal(fs.readFileSync(planSidePath, 'utf8'), planMd);
  assert.ok(!fs.readFileSync(briefPath, 'utf8').includes(token));
});

// ===================================================================================================
// A launch refusal is a TYPED door refusal (never an uncaught 500) and inserts no row
// ===================================================================================================

test('a launch refusal maps to checkpoint_brief_invalid / checkpoint_launch_refused / checkpoint_launch_failed', async (t) => {
  const { DelegateError } = require('../../../lib/session-create/proxy-route-readiness');
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-launch' });
  const count = () => S.store.listCheckpointReviews(w.db, 'lane-checkpoint-launch').length;
  const deps = (createWorkerSession) => pmemoryDb.doorDeps(w, repo.root, { createWorkerSession });

  // brief_* -> checkpoint_brief_invalid, cause_code + the brief's own detail preserved, 422.
  await assert.rejects(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, deps(async () => {
      throw new DelegateError('brief_placeholder_unknown', 400, 'brief uses unknown placeholder(s): x:y', { placeholders: ['x:y'] });
    })),
    (error) => {
      assert.equal(error.name, 'ProgramError');
      assert.equal(error.code, 'checkpoint_brief_invalid');
      assert.equal(error.cause_code, 'brief_placeholder_unknown');
      assert.deepEqual(error.placeholders, ['x:y'], 'the brief detail rides the refusal');
      assert.equal(S.checkpoint.checkpointRefusalStatus(error.code), 422);
      return true;
    },
  );
  assert.equal(count(), 0, 'no requested row is inserted when the brief is refused');

  // Any other coded error -> checkpoint_launch_refused (409).
  await assert.rejects(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, deps(async () => {
      throw new DelegateError('route_disabled', 400, 'route is disabled: opencode');
    })),
    (error) => {
      assert.equal(error.code, 'checkpoint_launch_refused');
      assert.equal(error.cause_code, 'route_disabled');
      assert.equal(S.checkpoint.checkpointRefusalStatus(error.code), 409);
      return true;
    },
  );
  assert.equal(count(), 0);

  // An uncoded error -> checkpoint_launch_failed (502), message kept, no cause_code.
  await assert.rejects(
    S.checkpoint.requestCheckpoint({ callerCtmSessionId: SESSION_B, kind: 'diff' }, deps(async () => { throw new Error('the launcher exploded'); })),
    (error) => {
      assert.equal(error.code, 'checkpoint_launch_failed');
      assert.equal(error.cause_code, undefined);
      assert.match(error.message, /the launcher exploded/, 'the message is preserved');
      assert.equal(S.checkpoint.checkpointRefusalStatus(error.code), 502);
      return true;
    },
  );
  assert.equal(count(), 0, 'no row was inserted by any refused launch');
});

// ===================================================================================================
// parseCheckpointVerdict ===================================================================================================

S.TREE = 'a'.repeat(40);

test('parseCheckpointVerdict — every invalid reason, then valid approve and request_changes', () => {
  const parse = S.checkpoint.parseCheckpointVerdict;
  // no_block: no fence at all, and an empty report.
  assert.deepEqual(parse('there is no verdict here', S.TREE), { invalid: 'no_block' });
  assert.deepEqual(parse(''), { invalid: 'no_block' });
  assert.deepEqual(parse(null, S.TREE), { invalid: 'no_block' });
  // bad_json: a fenced block that is not JSON.
  assert.deepEqual(parse('```checkpoint-verdict\nnot json {\n```', S.TREE), { invalid: 'bad_json' });
  // bad_json: a JSON array/primitive is not an object.
  assert.deepEqual(parse(pmemoryDb.verdictBlock([1, 2, 3]), S.TREE), { invalid: 'bad_json' });
  // tree_mismatch: the block names a different tree than the reviewed one.
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: 'b'.repeat(40), verdict: 'approve', confidence: 90, findings: [] }), S.TREE), { invalid: 'tree_mismatch' });
  // bad_verdict: not approve/request_changes.
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'maybe', confidence: 90, findings: [] }), S.TREE), { invalid: 'bad_verdict' });
  // bad_confidence: missing, non-integer, out of range.
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'approve', findings: [] }), S.TREE), { invalid: 'bad_confidence' });
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'approve', confidence: 50.5, findings: [] }), S.TREE), { invalid: 'bad_confidence' });
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'approve', confidence: 101, findings: [] }), S.TREE), { invalid: 'bad_confidence' });
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'approve', confidence: -1, findings: [] }), S.TREE), { invalid: 'bad_confidence' });
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'approve', confidence: 'high', findings: [] }), S.TREE), { invalid: 'bad_confidence' });

  // valid approve.
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'approve', confidence: 90, findings: [] }), S.TREE),
    { verdict: 'approve', confidence: 90, findings: [] });
  // valid request_changes with findings.
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'request_changes', confidence: 40, findings: ['a.js:3 — missing null check'] }), S.TREE),
    { verdict: 'request_changes', confidence: 40, findings: ['a.js:3 — missing null check'] });
  // the LAST block wins when a reviewer drafts then corrects.
  const two = `${pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'request_changes', confidence: 10, findings: ['x'] })}${pmemoryDb.verdictBlock({ tree: S.TREE, verdict: 'approve', confidence: 99, findings: [] })}`;
  assert.deepEqual(parse(two, S.TREE), { verdict: 'approve', confidence: 99, findings: [] });
  // a plan (expectedTree null) carries no tree field.
  assert.deepEqual(parse(pmemoryDb.verdictBlock({ verdict: 'approve', confidence: 80, findings: [] }), null),
    { verdict: 'approve', confidence: 80, findings: [] });
});

test('an approve settle writes a receipt validateReceipt accepts — and the real checker admits', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'reviewed change\n');
  const gitDir = S.gitDirOf(repo.root);
  const tree = S.treeOf(repo.root);
  pmemoryDb.writeMarker(gitDir);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  pmemoryDb.insertRequested(w, { id: 'ckr_approve', tree, head: S.headOf(repo.root) });

  // BEFORE any settle the checker refuses (no receipt for this tree).
  assert.equal(pmemoryDb.runCheck(repo.root).status, 1, 'no receipt yet -> blocked');

  const report = pmemoryDb.verdictBlock({ tree, verdict: 'approve', confidence: 88, findings: [] });
  const settled = await S.checkpoint.settleCheckpoint(
    { reviewId: 'ckr_approve', workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: report, cwd: repo.root },
    { db: w.db, laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db), git: pmemoryDb.injectedGit(repo.root), now: () => AT },
  );
  assert.deepEqual(settled, { ok: true, state: 'done', verdict: 'approve', confidence: 88, findings_count: 0 });

  // The row is settled.
  const row = S.store.readCheckpointReview(w.db, 'ckr_approve');
  assert.equal(row.state, 'done');
  assert.equal(row.verdict, 'approve');
  assert.equal(row.confidence, 88);
  assert.equal(row.settledAt, AT);

  // The receipt exists at <gitDir>/ctm-checkpoint/<tree>.json, mode 0600, and validateReceipt accepts it.
  const receiptPath = path.join(gitDir, 'ctm-checkpoint', `${tree}.json`);
  assert.equal(fs.existsSync(receiptPath), true);
  assert.equal(fs.statSync(receiptPath).mode & 0o777, 0o600);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.confidence, 88, 'EM ruling: the receipt carries confidence');
  assert.equal(S.check.validateReceipt(receipt, { tree, ticketId: 'lane-checkpoint-1' }), null);

  // And the REAL checker now admits the commit.
  const after = pmemoryDb.runCheck(repo.root);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /\[checkpoint\] ok: approved by claude-opus-4-5/);

  // A double settle is a no-op — the row and receipt are never rewritten.
  const again = await S.checkpoint.settleCheckpoint(
    { reviewId: 'ckr_approve', terminalStatus: 'completed', reportText: 'garbage' },
    { db: w.db, laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db), git: pmemoryDb.injectedGit(repo.root) },
  );
  assert.deepEqual(again, { ok: true, noop: true, state: 'done' });
  assert.equal(S.store.readCheckpointReview(w.db, 'ckr_approve').verdict, 'approve');
});

test('a request_changes settle writes a well-formed receipt the checker still refuses', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'needs work\n');
  const gitDir = S.gitDirOf(repo.root);
  const tree = S.treeOf(repo.root);
  pmemoryDb.writeMarker(gitDir);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  pmemoryDb.insertRequested(w, { id: 'ckr_changes', tree, head: S.headOf(repo.root) });

  const report = pmemoryDb.verdictBlock({ tree, verdict: 'request_changes', confidence: 35, findings: ['a.txt:1 — wrong value'] });
  const settled = await S.checkpoint.settleCheckpoint(
    { reviewId: 'ckr_changes', workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: report, cwd: repo.root },
    { db: w.db, laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db), git: pmemoryDb.injectedGit(repo.root), now: () => AT },
  );
  assert.equal(settled.state, 'done');
  assert.equal(settled.verdict, 'request_changes');
  assert.equal(settled.findings_count, 1);

  const receiptPath = path.join(gitDir, 'ctm-checkpoint', `${tree}.json`);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(S.check.validateReceipt(receipt, { tree, ticketId: 'lane-checkpoint-1' }), null, 'well-formed');
  const run = pmemoryDb.runCheck(repo.root);
  assert.equal(run.status, 1, 'the checker refuses a request_changes receipt');
  assert.match(run.stderr, /the reviewer requested changes/);
});

test('an invalid settle writes NO receipt and marks the row invalid', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  const gitDir = S.gitDirOf(repo.root);
  const tree = S.treeOf(repo.root);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  pmemoryDb.insertRequested(w, { id: 'ckr_bad', tree, head: S.headOf(repo.root) });

  const settled = await S.checkpoint.settleCheckpoint(
    { reviewId: 'ckr_bad', workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: 'no block here', cwd: repo.root },
    { db: w.db, laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db), git: pmemoryDb.injectedGit(repo.root), now: () => AT },
  );
  assert.deepEqual(settled, { ok: true, state: 'invalid', reason: 'no_block', verdict: null, confidence: null, findings_count: 0 });
  assert.equal(S.store.readCheckpointReview(w.db, 'ckr_bad').state, 'invalid');
  assert.equal(S.store.readCheckpointReview(w.db, 'ckr_bad').invalidReason, 'no_block');
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-checkpoint', `${tree}.json`)), false, 'no receipt for an invalid review');

  // A failed worker is invalid (worker_failed) before any parse.
  pmemoryDb.insertRequested(w, { id: 'ckr_failed', tree, head: S.headOf(repo.root), round: 2 });
  const failed = await S.checkpoint.settleCheckpoint(
    { reviewId: 'ckr_failed', terminalStatus: 'failed', reportText: pmemoryDb.verdictBlock({ tree, verdict: 'approve', confidence: 99, findings: [] }) },
    { db: w.db, laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db), git: pmemoryDb.injectedGit(repo.root), now: () => AT },
  );
  assert.equal(failed.state, 'invalid');
  assert.equal(failed.reason, 'worker_failed', 'a failed worker is never trusted, even with a valid block');
  // An unknown review id is reported, never thrown.
  assert.deepEqual(await S.checkpoint.settleCheckpoint({ reviewId: 'ckr_nope', terminalStatus: 'completed' }, { db: w.db, laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db) }),
    { ok: false, code: 'unknown_review' });
});

test('a plan settle writes only the row — no receipt', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const gitDir = S.gitDirOf(repo.root);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  pmemoryDb.insertRequested(w, { id: 'ckr_plan', tree: null, head: null, kind: 'plan' });
  const report = pmemoryDb.verdictBlock({ verdict: 'approve', confidence: 70, findings: [] });
  const settled = await S.checkpoint.settleCheckpoint(
    { reviewId: 'ckr_plan', workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: report, cwd: repo.root },
    { db: w.db, laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db), git: pmemoryDb.injectedGit(repo.root), now: () => AT },
  );
  assert.equal(settled.state, 'done');
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-checkpoint')), false, 'a plan writes no receipt directory');
});

// ===================================================================================================
// A stuck `requested` row never locks a lane out for good (the stuck-row recovery step)
// ===================================================================================================

test('a terminal-but-unsettled review is settled on the next request — receipt written, new request accepted', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  const gitDir = S.gitDirOf(repo.root);
  const tree = S.treeOf(repo.root);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  pmemoryDb.insertRequested(w, { id: 'ckr_stuck_terminal', tree, head: S.headOf(repo.root) });

  // The review worker EXITED (terminal_at stamped) but markWorkerTerminal never settled the row (a CTM
  // restart between the exit and the settle). Its report file carries a valid approve block.
  const reportPath = path.join(repo.root, 'reviewer-report.md');
  fs.writeFileSync(reportPath, pmemoryDb.verdictBlock({ tree, verdict: 'approve', confidence: 91, findings: [] }));
  const workerRows = {
    'sess-reviewer-1': {
      ctm_session_id: 'sess-reviewer-1', terminal_at: AT, terminal_status: 'completed',
      launch_json: JSON.stringify({ checkpointReviewId: 'ckr_stuck_terminal', cwd: repo.root, reportPath }),
    },
  };
  const result = await S.checkpoint.requestCheckpoint(
    { callerCtmSessionId: SESSION_B, kind: 'diff' },
    pmemoryDb.doorDeps(w, repo.root, { getWorkerSession: (id) => workerRows[id] }),
  );

  // The stuck row was settled (done/approve) through the SAME settle path the exit hook uses.
  const stuck = S.store.readCheckpointReview(w.db, 'ckr_stuck_terminal');
  assert.equal(stuck.state, 'done');
  assert.equal(stuck.verdict, 'approve');
  assert.equal(stuck.confidence, 91);
  // ...and its receipt exists at <gitDir>/ctm-checkpoint/<tree>.json (approve, so the checker admits).
  const receiptPath = path.join(gitDir, 'ctm-checkpoint', `${tree}.json`);
  assert.equal(fs.existsSync(receiptPath), true, 'the recovered settle wrote the receipt');
  assert.equal(S.check.validateReceipt(JSON.parse(fs.readFileSync(receiptPath, 'utf8')), { tree, ticketId: 'lane-checkpoint-1' }), null);
  // The new request went through, and its round counts the settled row.
  assert.equal(result.ok, true);
  assert.equal(result.round, 2);
  assert.equal(S.store.readCheckpointReview(w.db, result.review_id).state, 'requested');
});

test('a stale `requested` row (worker never terminal, older than REVIEW_STALE_MS) is marked invalid and the new request proceeds', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  const gitDir = S.gitDirOf(repo.root);
  const tree = S.treeOf(repo.root);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  const staleAt = new Date(Date.parse(AT) - (S.checkpoint.REVIEW_STALE_MS + 60_000)).toISOString();
  pmemoryDb.insertRequested(w, { id: 'ckr_stuck_stale', tree, head: S.headOf(repo.root), requestedAt: staleAt });

  // The worker row exists but never went terminal; the row is past the 30-min deadline + margin.
  const result = await S.checkpoint.requestCheckpoint(
    { callerCtmSessionId: SESSION_B, kind: 'diff' },
    pmemoryDb.doorDeps(w, repo.root, { getWorkerSession: () => ({ ctm_session_id: 'sess-reviewer-1', terminal_at: null }) }),
  );

  const stale = S.store.readCheckpointReview(w.db, 'ckr_stuck_stale');
  assert.equal(stale.state, 'invalid');
  assert.equal(stale.invalidReason, 'stale');
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-checkpoint', `${tree}.json`)), false, 'no receipt for a stale review');
  assert.equal(S.checkpoint.INVALID_REASONS.includes('stale'), true, "'stale' is a declared invalid reason");
  assert.equal(result.ok, true);
  assert.equal(result.round, 2);
  assert.equal(S.store.readCheckpointReview(w.db, result.review_id).state, 'requested');
});

test('a live, fresh review still refuses review_in_flight, carrying the worker id', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged\n');
  const tree = S.treeOf(repo.root);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  pmemoryDb.insertRequested(w, { id: 'ckr_live', tree, head: S.headOf(repo.root) });

  await assert.rejects(
    S.checkpoint.requestCheckpoint(
      { callerCtmSessionId: SESSION_B, kind: 'diff' },
      pmemoryDb.doorDeps(w, repo.root, { getWorkerSession: () => ({ ctm_session_id: 'sess-reviewer-1', terminal_at: null }) }),
    ),
    (error) => {
      assert.equal(error.code, 'review_in_flight');
      // The worker id rides the refusal so the lead can `memda_worker_wait` on it.
      assert.equal(error.worker_ctm_session_id, 'sess-reviewer-1');
      return true;
    },
  );
  assert.equal(S.store.readCheckpointReview(w.db, 'ckr_live').state, 'requested', 'the live row is untouched');
  assert.equal(S.store.listCheckpointReviews(w.db, w.ticketId).length, 1, 'nothing was inserted');
});

// ===================================================================================================
// The brief renderer ===================================================================================================

test('renderDiffBrief and renderPlanBrief carry checklist items (a)/(b)/(c) and the confidence verdict block', () => {
  const diffBrief = S.brief.renderDiffBrief({ tree: S.TREE, head: 'h'.repeat(40), round: 1, diffPath: '/tmp/x.diff', contextPath: '/tmp/x.context.md' });
  const planBrief = S.brief.renderPlanBrief({ round: 2, planPath: '/tmp/p.plan.md', contextPath: '/tmp/p.context.md' });
  for (const [name, text] of [['diff', diffBrief], ['plan', planBrief]]) {
    assert.match(text, /## Required checklist \(EM ruling\)/, `${name}: checklist section`);
    assert.ok(text.includes('(a) every interface, symbol, function or field'), `${name}: item (a)`);
    assert.ok(text.includes('(b) error and exception contracts'), `${name}: item (b)`);
    assert.ok(text.includes('(c) unstated edge values'), `${name}: item (c)`);
    assert.ok(text.includes('`request_changes` finding'), `${name}: a miss is a request_changes finding`);
    assert.match(text, /## Verdict \(REQUIRED\)/, `${name}: verdict section`);
    assert.ok(text.includes('```checkpoint-verdict'), `${name}: the fenced block`);
    assert.ok(text.includes('"confidence"'), `${name}: confidence is required in the block`);
    assert.ok(text.includes('"findings"'), `${name}: findings is required in the block`);
  }
  // The diff brief names the tree; the plan brief does not.
  assert.ok(diffBrief.includes(`tree: ${S.TREE}`));
  assert.ok(!planBrief.includes('tree:'));
  // Both briefs NAME the side files (in prose, inline-backticked) rather than embedding their text.
  assert.ok(diffBrief.includes('/tmp/x.diff'), 'diff brief names the diff side file');
  assert.ok(diffBrief.includes('/tmp/x.context.md'), 'diff brief names the context side file');
  assert.ok(diffBrief.includes('git diff --cached -U25 --no-color'), 'the diff side file is declared the exact staged diff');
  assert.ok(planBrief.includes('/tmp/p.plan.md'), 'plan brief names the plan side file');
  assert.ok(planBrief.includes('/tmp/p.context.md'), 'plan brief names the context side file');
  assert.equal(S.brief.CHECKLIST.length, 3);

  // renderContext is the one home for the free text that used to ride the brief.
  const context = S.brief.renderContext({ scopeMd: 'the scope', doneCriteriaMd: 'C1: ship it', note: 'a note' });
  assert.ok(context.includes('## Lane scope') && context.includes('the scope'));
  assert.ok(context.includes('## Done criteria') && context.includes('C1: ship it'));
  assert.ok(context.includes('## Lead note') && context.includes('a note'));
  assert.ok(!S.brief.renderContext({}).includes('## Lead note'), 'no note section when there is no note');
});

test('the checkpoint route answers 401 without the bearer, 403 for a non-lane caller, 200 for an arm-B lane', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  pmemoryDb.stageFile(repo.root, 'a.txt', 'staged for the route\n');
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-1' });
  S.programsApi.configure({ dbModule: w.dbModule, machines: [], now: () => new Date(AT) });
  S.programsApi.setCheckpointDeps({
    git: pmemoryDb.injectedGit(repo.root),
    now: () => AT,
    createWorkerSession: async () => ({ ctm_session_id: 'sess-reviewer-http' }),
  });

  // 401: no runtime bearer.
  const unauthed = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', async () => S.programsApi.handlePostLaneTrialCheckpoint(
    pmemoryDb.jsonReq({ kind: 'diff' }, { sessionId: SESSION_B }), unauthed,
  ));
  assert.equal(unauthed.status, 401);

  // 403: a caller who is no lane's arm-B lead.
  const notLane = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', async () => S.programsApi.handlePostLaneTrialCheckpoint(
    pmemoryDb.jsonReq({ kind: 'diff' }, { bearer: 'the-token', sessionId: SESSION_OTHER }), notLane,
  ));
  assert.equal(notLane.status, 403);
  assert.equal(JSON.parse(notLane.body).code, 'not_trial_b_lane');

  // 200: the enrolled arm-B lane, with the door's git/launch injected.
  const ok = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', async () => S.programsApi.handlePostLaneTrialCheckpoint(
    pmemoryDb.jsonReq({ kind: 'diff' }, { bearer: 'the-token', sessionId: SESSION_B }), ok,
  ));
  assert.equal(ok.status, 200);
  const body = JSON.parse(ok.body);
  assert.equal(body.ok, true);
  assert.equal(body.reviewer.model, REVIEWER_MODEL);
  assert.equal(body.round, 1);

  // A refusal through the same glue maps to its own status (nothing is staged now).
  const nothingStaged = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', async () => S.programsApi.handlePostLaneTrialCheckpoint(
    pmemoryDb.jsonReq({ kind: 'plan' }, { bearer: 'the-token', sessionId: SESSION_B }), nothingStaged,
  ));
  assert.equal(nothingStaged.status, 400);
  assert.equal(JSON.parse(nothingStaged.body).code, 'plan_md_required');

  // A throwing createWorkerSession answers its TYPED status (422), never an uncaught 500. Settle the
  // open diff row first so the door reaches the launch instead of refusing review_in_flight.
  w.laneTrialStore.mutate('checkpointSettle', { id: body.review_id, state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, invalidReason: null, settledAt: AT });
  const { DelegateError } = require('../../../lib/session-create/proxy-route-readiness');
  S.programsApi.setCheckpointDeps({
    git: pmemoryDb.injectedGit(repo.root),
    now: () => AT,
    createWorkerSession: async () => { throw new DelegateError('brief_placeholder_unknown', 400, 'brief uses unknown placeholder(s): x:y'); },
  });
  const briefRefused = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', async () => S.programsApi.handlePostLaneTrialCheckpoint(
    pmemoryDb.jsonReq({ kind: 'diff' }, { bearer: 'the-token', sessionId: SESSION_B }), briefRefused,
  ));
  assert.equal(briefRefused.status, 422, 'a refused brief is a typed 422, not a 500');
  const refusedBody = JSON.parse(briefRefused.body);
  assert.equal(refusedBody.ok, false);
  assert.equal(refusedBody.code, 'checkpoint_brief_invalid');
  // The door's underlying brief_* cause travels through the route JSON body (init/01.js forwards it).
  assert.equal(refusedBody.cause_code, 'brief_placeholder_unknown');
});

test('the checkpoint route forwards `ledger_path` to the final-review door verbatim', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const w = pmemoryDb.world({ workspacePath: repo.root, ticketId: 'lane-checkpoint-ledger' });
  S.programsApi.configure({ dbModule: w.dbModule, machines: [], now: () => new Date(AT) });
  // A SPY door. `kind:'final'` dispatches to `requestFinalReview` BEFORE any lane/enrollment lookup
  // (checkpoint.js), so this proves the ROUTE's argument mapping (init/01.js) and nothing else. The
  // spy wins because `checkpointRouteDeps()` spreads `S._deps.checkpointDeps` LAST.
  const seen = [];
  S.programsApi.setCheckpointDeps({
    requestFinalReview: async (args) => {
      seen.push(args);
      return { ok: true, review_id: 'fr_http', reviewer: { model: REVIEWER_MODEL, route: 'opencode' } };
    },
  });
  const ok = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', async () => S.programsApi.handlePostLaneTrialCheckpoint(
    pmemoryDb.jsonReq({ kind: 'final', ledger_path: '/tmp/lead.ledger.md', note: 'final look' }, { bearer: 'the-token', sessionId: SESSION_B }),
    ok,
  ));
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).ok, true);
  assert.equal(seen.length, 1, 'the door was reached exactly once');
  assert.equal(seen[0].ledgerPath, '/tmp/lead.ledger.md', '`ledger_path` rides through verbatim as `ledgerPath`');
  assert.equal(seen[0].note, 'final look', '`note` rides through too');
  assert.equal(seen[0].callerCtmSessionId, SESSION_B, 'the caller identity is the authenticated bearer session');

  // An ABSENT `ledger_path` is `undefined` — a missing SOURCE, never a refusal.
  const seenAbsent = [];
  S.programsApi.setCheckpointDeps({
    requestFinalReview: async (args) => {
      seenAbsent.push(args);
      return { ok: true, review_id: 'fr_http2', reviewer: { model: REVIEWER_MODEL, route: 'opencode' } };
    },
  });
  const absent = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', async () => S.programsApi.handlePostLaneTrialCheckpoint(
    pmemoryDb.jsonReq({ kind: 'final' }, { bearer: 'the-token', sessionId: SESSION_B }), absent,
  ));
  assert.equal(absent.status, 200);
  assert.equal(seenAbsent[0].ledgerPath, undefined);
});

test('the route row is registered on the program surface', () => {
  assert.equal(
    S.programsApi.OPS_ROUTES.some((route) => route.method === 'POST' && route.path === '/api/lane-trials/checkpoint'),
    true,
  );
  assert.equal(typeof S.programsApi.handlePostLaneTrialCheckpoint, 'function');
});

test('the Memda tool maps its args to the client call (implied by the declaration)', async () => {
  const PROGRAM_TOOLS = S.__require(path.join(S.resolveAgentDir(S.__dirname), 'lib', 'program-tools.js'));
  const entry = PROGRAM_TOOLS.TOOLS.find((tool) => tool.name === 'memda_checkpoint_review');
  assert.ok(entry, 'declared in the Memda program-tools TOOLS list');
  assert.ok(PROGRAM_TOOLS.TOOL_NAMES.includes('memda_checkpoint_review'), 'served in TOOL_NAMES');
  assert.deepEqual(entry.inputSchema.properties.kind.enum, ['diff', 'plan', 'final']);
  assert.deepEqual(entry.inputSchema.required, ['kind']);
  assert.equal('parent_agent_session_id' in entry.inputSchema.properties, false, 'the injected caller identity is never an argument');
  assert.deepEqual(PROGRAM_TOOLS.ANNOTATIONS.memda_checkpoint_review, {
    readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
  });

  const calls = [];
  const stub = { checkpointReview: async (args) => { calls.push(args); return { ok: true }; } };
  await PROGRAM_TOOLS.runProgramTool('memda_checkpoint_review', {
    kind: 'diff', note: 'look closely', parent_agent_session_id: 'sess-lane-b',
  }, {}, stub);
  assert.deepEqual(calls[0], {
    callerSessionId: 'sess-lane-b', kind: 'diff', planMd: undefined, note: 'look closely', ledgerPath: undefined, timeoutMs: 30000,
  });

  const planCalls = [];
  await PROGRAM_TOOLS.runProgramTool('memda_checkpoint_review', {
    kind: 'plan', plan_md: 'Step 1', parent_agent_session_id: 'sess-lane-b',
  }, {}, { checkpointReview: async (args) => { planCalls.push(args); return { ok: true }; } });
  assert.equal(planCalls[0].planMd, 'Step 1');
  assert.equal(planCalls[0].note, undefined, 'an unmentioned note is not invented');
  assert.equal(planCalls[0].ledgerPath, undefined, 'an unmentioned ledger_path is not invented');

  // `kind:"final"`'s optional `ledger_path` maps to `ledgerPath` on the client
  // call — the lead's report file whose last `work-ledger` block the reviewer is given beside the diff.
  const finalCalls = [];
  await PROGRAM_TOOLS.runProgramTool('memda_checkpoint_review', {
    kind: 'final', ledger_path: '/tmp/lead-report.md', parent_agent_session_id: 'sess-lane-b',
  }, {}, { checkpointReview: async (args) => { finalCalls.push(args); return { ok: true }; } });
  assert.equal(finalCalls[0].ledgerPath, '/tmp/lead-report.md', 'ledger_path rides through verbatim');
  assert.equal(finalCalls[0].kind, 'final');

  // `kind` is required: the executor refuses before any client call.
  await assert.rejects(
    () => PROGRAM_TOOLS.runProgramTool('memda_checkpoint_review', { parent_agent_session_id: 'sess-lane-b' }, {}, stub),
    /kind/,
  );
});

S.OID_A = 'a'.repeat(40);

test('0 or 1 reverted arm-B landing does not pause', async () => {
  const w = pmemoryDb.world({});
  const oneReverted = [
    pmemoryDb.job({ id: 'job_b1', submittedBy: { session: SESSION_B } }),
    pmemoryDb.job({ id: 'job_rev1', kind: 'revert', revertOf: { jobId: 'job_b1' } }),
  ];
  const trial = S.store.readLiveTrial(w.db, w.programId);
  assert.equal((await S.guardrail.evaluateGuardrail({ trial }, pmemoryDb.guardrailDepsFor(w.db, oneReverted))).pause, false, 'one revert is under the threshold');
  assert.equal((await S.guardrail.evaluateGuardrail({ trial }, pmemoryDb.guardrailDepsFor(w.db, []))).pause, false, 'no jobs at all never pauses');
});

test('2 reverted arm-B landings pause — one via a revert job, one via a "This reverts commit" log line', async () => {
  const w = pmemoryDb.world({});
  const jobs = [
    pmemoryDb.job({ id: 'job_b1', submittedBy: { session: SESSION_B } }),
    pmemoryDb.job({ id: 'job_b2', submittedBy: { session: SESSION_B }, progress: { integrationOid: S.OID_A } }),
    // Shape (1): an auto-revert job naming job_b1.
    pmemoryDb.job({ id: 'job_rev1', kind: 'revert', revertOf: { jobId: 'job_b1' } }),
  ];
  const log = `Merge job_b2\n\nThis reverts commit ${S.OID_A}.\n`;
  const trial = S.store.readLiveTrial(w.db, w.programId);
  const out = await S.guardrail.evaluateGuardrail({ trial }, pmemoryDb.guardrailDepsFor(w.db, jobs, log));
  assert.equal(out.pause, true);
  assert.deepEqual(out.reverted_job_ids.sort(), ['job_b1', 'job_b2']);
});

test('a reverted ARM-A landing does not count', async () => {
  const w = pmemoryDb.world({});
  const laneA = w.programStore.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-a', title: 'Lane A', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'x', ctmSessionId: 'sess-lane-a', createdAt: AT,
  });
  w.laneTrialStore.mutate('enrollmentInsert', {
    ticketId: laneA.ticket_id, trialId: 'trl_1', arm: 'A', seq: 2, leadModel: 'claude-opus-4-5', enrolledAt: AT, allocJson: null,
  });
  const jobs = [
    pmemoryDb.job({ id: 'job_a1', submittedBy: { session: 'sess-lane-a' } }),
    pmemoryDb.job({ id: 'job_rev_a1', kind: 'revert', revertOf: { jobId: 'job_a1' } }),
    pmemoryDb.job({ id: 'job_rev_a2', kind: 'revert', revertOf: { jobId: 'job_a1' } }),
  ];
  const trial = S.store.readLiveTrial(w.db, w.programId);
  const out = await S.guardrail.evaluateGuardrail({ trial }, pmemoryDb.guardrailDepsFor(w.db, jobs));
  assert.equal(out.pause, false, 'arm-A reverts are not the trial\'s evidence');
  assert.deepEqual(out.reverted_job_ids, []);
});

test('jobs created before the trial do not count', async () => {
  const w = pmemoryDb.world({});
  const before = '2026-11-24T00:00:00.000Z'; // trial.createdAt is AT (2026-11-25)
  const jobs = [
    pmemoryDb.job({ id: 'job_old1', submittedBy: { session: SESSION_B }, timestamps: { queued: before } }),
    pmemoryDb.job({ id: 'job_old2', submittedBy: { session: SESSION_B }, timestamps: { queued: before } }),
    pmemoryDb.job({ id: 'job_rev_old1', kind: 'revert', revertOf: { jobId: 'job_old1' } }),
    pmemoryDb.job({ id: 'job_rev_old2', kind: 'revert', revertOf: { jobId: 'job_old2' } }),
  ];
  const trial = S.store.readLiveTrial(w.db, w.programId);
  const out = await S.guardrail.evaluateGuardrail({ trial }, pmemoryDb.guardrailDepsFor(w.db, jobs));
  assert.equal(out.pause, false);
  assert.deepEqual(out.reverted_job_ids, []);
});

test('a read failure degrades to {pause:false} and never throws', async () => {
  const w = pmemoryDb.world({});
  const trial = S.store.readLiveTrial(w.db, w.programId);
  const deps = { ...pmemoryDb.guardrailDepsFor(w.db, []), git: async () => { throw new Error('boom'); } };
  // A git read is only reached when an arm-B job carries an integration oid; force one so the throw is exercised.
  deps.listJobs = () => [pmemoryDb.job({ id: 'job_b1', submittedBy: { session: SESSION_B }, progress: { integrationOid: S.OID_A } })];
  const out = await S.guardrail.evaluateGuardrail({ trial }, deps);
  assert.equal(out.pause, false);
});

test('applyGuardrail writes state=paused + pause_json through the real store, and enqueues ONE attention event', async () => {
  const w = pmemoryDb.world({});
  const jobs = [
    pmemoryDb.job({ id: 'job_b1', submittedBy: { session: SESSION_B } }),
    pmemoryDb.job({ id: 'job_b2', submittedBy: { session: SESSION_B }, progress: { integrationOid: S.OID_A } }),
    pmemoryDb.job({ id: 'job_rev1', kind: 'revert', revertOf: { jobId: 'job_b1' } }),
  ];
  const events = [];
  const deps = {
    ...pmemoryDb.guardrailDepsFor(w.db, jobs, `This reverts commit ${S.OID_A}.\n`),
    laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db),
    mutate: async (op, args) => { events.push({ op, args }); },
    now: () => AT,
  };
  const trial = S.store.readLiveTrial(w.db, w.programId);
  const first = await S.guardrail.applyGuardrail({ trial }, deps);
  assert.equal(first.paused, true);
  assert.deepEqual(first.reverted_job_ids.sort(), ['job_b1', 'job_b2']);

  const row = S.store.readTrialById(w.db, 'trl_1');
  assert.equal(row.state, 'paused');
  const pause = JSON.parse(row.pauseJson);
  assert.equal(pause.reason, 'b_reverted');
  assert.deepEqual(pause.reverted_job_ids.sort(), ['job_b1', 'job_b2']);

  assert.equal(events.length, 1, 'exactly one program_events enqueue');
  assert.equal(events[0].op, 'programEventEnqueue');
  assert.equal(events[0].args.kind, 'attention');
  const payload = JSON.parse(events[0].args.payloadJson);
  assert.equal(payload.source, 'lane_trial');
  assert.equal(payload.reason, 'trial:b_paused');
  assert.equal(payload.trial_id, 'trl_1');

  // A second call is a no-op: the row is already paused, so nothing is re-paused or re-enqueued.
  const second = await S.guardrail.applyGuardrail({ trial: S.store.readTrialById(w.db, 'trl_1') }, deps);
  assert.equal(second.paused, false);
  assert.equal(events.length, 1, 'no second attention event');
});

test('after the pause, enrollLane skips with trial_paused — and the lane that trips the guardrail is itself not enrolled', async () => {
  const w = pmemoryDb.world({});
  const jobs = [
    pmemoryDb.job({ id: 'job_b1', submittedBy: { session: SESSION_B } }),
    pmemoryDb.job({ id: 'job_b2', submittedBy: { session: SESSION_B } }),
    pmemoryDb.job({ id: 'job_rev1', kind: 'revert', revertOf: { jobId: 'job_b1' } }),
    pmemoryDb.job({ id: 'job_rev2', kind: 'revert', revertOf: { jobId: 'job_b2' } }),
  ];
  const events = [];
  const enrollment = await S.enrollLane(
    { programId: w.programId, laneArgs: {}, ruleArgs: {}, modelChoice: {} },
    {
      db: w.db,
      flag: () => true,
      laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db),
      mutate: async (op, args) => { events.push({ op, args }); },
      now: () => AT,
      ...pmemoryDb.guardrailDepsFor(w.db, jobs),
      // NOTE: no `guardrail` dep — the default (the REAL applyGuardrail) is what runs.
    },
  );
  assert.equal(enrollment.skip, 'trial_paused');
  assert.equal(enrollment.enrollment, null);
  assert.equal(S.store.readTrialById(w.db, 'trl_1').state, 'paused', 'the guardrail paused the trial as a side effect');
  assert.equal(events.length, 1);

  // A subsequent call is refused by the STATE check before the guardrail is even consulted.
  const second = await S.enrollLane(
    { programId: w.programId, laneArgs: {}, ruleArgs: {}, modelChoice: {} },
    { db: w.db, flag: () => true, rand: () => { throw new Error('allocation must not be reached'); } },
  );
  assert.equal(second.skip, 'trial_paused');
});

test('buildBoard carries the program trial block and per-lane trial_arm', async () => {
  const w = pmemoryDb.world({});
  const board = S.buildBoard(w.db, w.programId, {});
  assert.ok(board.trial, 'the program block carries `trial`');
  assert.equal(board.trial.id, 'trl_1');
  assert.equal(board.trial.state, 'active');
  assert.equal(board.trial.pause, null);
  assert.deepEqual(board.trial.counts, { A: 0, B: 1 });
  const lane = board.lanes.find((row) => row.ticket_id === w.ticketId);
  assert.equal(lane.trial_arm, 'B');

  // After the guardrail pauses the trial, the block shows the state and WHY.
  const jobs = [
    pmemoryDb.job({ id: 'job_b1', submittedBy: { session: SESSION_B } }),
    pmemoryDb.job({ id: 'job_b2', submittedBy: { session: SESSION_B } }),
    pmemoryDb.job({ id: 'job_rev1', kind: 'revert', revertOf: { jobId: 'job_b1' } }),
    pmemoryDb.job({ id: 'job_rev2', kind: 'revert', revertOf: { jobId: 'job_b2' } }),
  ];
  await S.guardrail.applyGuardrail(
    { trial: S.store.readLiveTrial(w.db, w.programId) },
    { ...pmemoryDb.guardrailDepsFor(w.db, jobs), laneTrialMutate: pmemoryDb.laneTrialMutateFor(w.db), now: () => AT },
  );
  const paused = S.buildBoard(w.db, w.programId, {});
  assert.equal(paused.trial.state, 'paused');
  assert.equal(paused.trial.pause.reason, 'b_reverted');
  assert.deepEqual(paused.trial.pause.reverted_job_ids.sort(), ['job_b1', 'job_b2']);
});

test('the watchdog tick runs the guardrail at most once per GUARDRAIL_EVAL_MS per trial', async () => {
  const w = pmemoryDb.world({});
  let calls = 0;
  const fakeTrial = { id: 'trl_1', programId: w.programId, state: 'active' };
  const watchdog = S.createWatchdog({
    db: () => w.db,
    store: (op, args) => w.programStore.mutate(op, args),
    router: { onWatchdogAlert: () => {} },
    now: () => nowMs,
    readLiveTrial: () => fakeTrial,
    guardrail: async () => { calls += 1; return { paused: false, reverted_job_ids: [] }; },
    guardrailDeps: () => ({}),
  });
  let nowMs = Date.parse(AT);
  await watchdog.tickOnce();
  assert.equal(calls, 1, 'first tick evaluates');
  nowMs += 1000;
  await watchdog.tickOnce();
  assert.equal(calls, 1, 'a tick inside the window is throttled');
  nowMs += S.guardrail.GUARDRAIL_EVAL_MS;
  await watchdog.tickOnce();
  assert.equal(calls, 2, 're-evaluated once the window has elapsed');
});

test('the watchdog skips a trial that is not `active`', async () => {
  const w = pmemoryDb.world({});
  let calls = 0;
  const watchdog = S.createWatchdog({
    db: () => w.db,
    store: (op, args) => w.programStore.mutate(op, args),
    router: { onWatchdogAlert: () => {} },
    now: () => Date.parse(AT),
    readLiveTrial: () => ({ id: 'trl_paused', programId: w.programId, state: 'paused' }),
    guardrail: async () => { calls += 1; return { paused: false, reverted_job_ids: [] }; },
    guardrailDeps: () => ({}),
  });
  await watchdog.tickOnce();
  assert.equal(calls, 0, 'a non-active trial is never evaluated');
});

// ===================================================================================================
// The trial report (its column table). The pure aggregation (lib/lane-trial/report.js#buildTrialReport) and the
// read-only CLI (bin/lane-trial-report.js#main) — the CLI runs IN-PROCESS through its exported main
// (this is a unit-tier file: no spawn).
// ===================================================================================================

{ const __split_t = require('../../../lib/lane-trial/report'); S.buildTrialReport = __split_t.buildTrialReport; }
S.laneTrialReport = require('../../../bin/lane-trial-report');
{ const __split_t = require('../../../lib/migrations/v85-lane-trials'); S.LANE_TRIALS_DDL = __split_t.LANE_TRIALS_DDL; }


 // +1 day: inside the 7-day refix window
