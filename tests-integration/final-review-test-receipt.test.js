// @test-inputs: ../packages/ctm/lib/lane-review/test-receipt.js
'use strict';

// The CTM-run importer receipt, end to end: the REAL planner
// (tools/test-plan.js#buildPlan/#inventory), the REAL shared selector
// (tools/lib-focused-select.js#selectFocusedTests, its DEFAULT_TEST_FILE_BUDGET = 30), the REAL
// per-project runner table (tools/fast-precommit.js#groupByRunner/#chunkFiles/#rootRunnerArgv) and the
// REAL temp merge-base worktree (tools/lib-precommit-base-rerun.js#runFailedFilesOnBase) — over a
// fixture git repo, with the ONE process seam (`runCheck`) replaced by a table so nothing here spawns
// the repository's own suite. This is the root integration tier: no file-count ceiling, and its
// neighbour tests-integration/fast-precommit-root-quarantine.test.js is the pattern it copies.
//
// A regression 3 import levels away is `introduced` and an `approve` settles `request_changes`
//       with finding `T1-1`; a red at merge-base too is `red_at_both`, never a finding;
//       40 importer tests -> 30 run, 10 deferred by name with `deferred_over_budget`;
//       A throwing planner -> `unmeasured`, settling on the reviewer's verdict;
//       The temp merge-base worktree is gone after success, failure and deadline, and nothing
//       contacts the primary CTM ports; a hung runner, a dropped promise (restart) and 200
//       importers each settle within the injected deadline + 5 s, never leaving an unsettled row.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { REPO_ROOT, projectDirs } = require('../tools/lib-repo-layout');
const testPlan = require('../tools/test-plan');
const focused = require('../tools/lib-focused-select');
const fast = require('../tools/fast-precommit');

// The fixture's project directory, in this tree's own spelling (tools/layout-literal-lint.js): the
// fixture writes a real `packages/ctm/`-shaped project, spelled from the layout.
const CTM = projectDirs(REPO_ROOT).ctm;
// The CTM modules under test -- and `better-sqlite3`, a CTM dependency rather than a repo-root one --
// are reached through ONE `createRequire` anchored at the CTM project's `package.json`, the form
// tools/lib-repo-layout.js makes layout-safe. This file is exported, so it may NOT require the
// personal helpers that only the unexported tooling checkout carries; and because `createRequire`'s
// returned function is not named `require`,
// tools/dynamic-require-lint.js sees no undeclared computed site -- the idiom
// tests-integration/landing-fence-debt.test.js already uses.
// `__dirname/..` is the repo root in BOTH layouts; `CTM` is the layout's OWN spelling of the project
// directory, so the anchor is never a literal `packages/ctm...` (tools/layout-literal-lint.js).
const requireCtm = createRequire(path.join(__dirname, '..', CTM, 'package.json'));
const Database = requireCtm('better-sqlite3');
const testReceipt = requireCtm('./lib/lane-review/test-receipt');
const { createProgramStore } = requireCtm('./lib/storage/program-store');
const { createLaneReviewStore } = requireCtm('./lib/storage/lane-review-store');
const { readFinalReview, listFindings } = requireCtm('./lib/lane-review/store');
const { settleFinalReview } = requireCtm('./lib/lane-review/final-review');
const AT = '2026-11-29T00:00:00.000Z';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const OPEN_DBS = [];

test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// ── the fixture repo ────────────────────────────────────────────────────────────────────────────────

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root, rel, body) {
  const absolute = path.join(root, rel);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, body);
}

/**
 * A fixture repo whose `main` is the merge-base and whose `lane` branch carries the change: the one
 * importer `<CTM>/tests/deep.test.js` reaches the changed `lib/a.js` through
 * `lib/c.js` -> `lib/b.js` — THREE import levels. `importers` extra
 * importer files (each requiring `lib/c.js`) back the fixture; they are written on the LANE branch
 * so the merge-base carries only the one.
 */
function makeRepo(t, { importers = 0, failAtHead = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-final-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  write(root, `${CTM}/package.json`, `${JSON.stringify({ name: '@memda/ctm', private: true })}\n`);
  write(root, `${CTM}/lib/a.js`, 'module.exports = { v: 1 };\n');
  write(root, `${CTM}/lib/b.js`, "module.exports = require('./a.js');\n");
  write(root, `${CTM}/lib/c.js`, "module.exports = require('./b.js');\n");
  write(root, `${CTM}/tests/deep.test.js`, "require('node:test')('deep', () => { require('../lib/c.js'); });\n");
  write(root, 'tests/test-contracts.json', `${JSON.stringify({ version: 1, contracts: [] })}\n`);
  write(root, '.gitignore', `${CTM}/.receipts/\n`);
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '-A'], ['commit', '-qm', 'base']]) git(root, args);
  git(root, ['checkout', '-q', '-b', 'lane']);
  write(root, `${CTM}/lib/a.js`, 'module.exports = { v: 2 };\n');
  for (let n = 1; n <= importers; n += 1) {
    write(root, `${CTM}/tests/imp-${String(n).padStart(3, '0')}.test.js`,
      `require('node:test')('imp ${n}', () => { require('../lib/c.js'); });\n`);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'lane work']);
  return {
    root,
    head: git(root, ['rev-parse', 'HEAD']),
    mergeBase: git(root, ['rev-parse', 'main']),
    deep: `${CTM}/tests/deep.test.js`,
    failAtHead: failAtHead || [`${CTM}/tests/deep.test.js`],
  };
}

// ── the ONE process seam: a runCheck table ──────────────────────────────────────────────────────────
//
// Every case below drives the REAL production glue; only the child process is a table. `git` verbs go
// to the real git (so the merge-base worktree is really created and really removed), the dependency
// materializers succeed without touching the disk, and a test chunk's verdict is written as the real
// `[test-result] <receipt>` line tools/lib-precommit-base-rerun.js#failedFilesFromOutput reads.

function ok(name) {
  return { name, code: 0, killed: false, seconds: 0, output: '' };
}

/** The fail table a check name selects: the base rerun's, or the head run's. */
function atBaseOf(check, failAtBase, failAtHead) {
  return String(check.name).startsWith('base-focused-tests') ? failAtBase : failAtHead;
}

function makeRunCheck({ root, failAtHead = [], failAtBase = [], hang = null, calls = [] } = {}) {
  const receipts = path.join(root, `${CTM}/.receipts`);
  fs.mkdirSync(receipts, { recursive: true });
  let n = 0;
  const runCheck = async (check) => {
    calls.push({ name: check.name, argv: (check.argv || []).map(String) });
    const argv = (check.argv || []).map(String);
    if (check.name === 'base-worktree-add' || check.name === 'base-worktree-remove') {
      const result = spawnSync(argv[0], argv.slice(1), { cwd: check.cwd, encoding: 'utf8', env: sanitizedGitEnv() });
      return { name: check.name, code: result.status === null ? 1 : result.status, killed: false, seconds: 0, output: `${result.stdout || ''}${result.stderr || ''}` };
    }
    if (argv.some((value) => value.endsWith('deps-doctor.js') || value.endsWith('test-gate-coverage.js'))) return ok(check.name);
    if (hang && hang(check.name)) return new Promise(() => {});
    const files = argv.filter((value) => value.endsWith('.test.js'));
    if (!files.length) return ok(check.name);
    // The runner is handed PROJECT-RELATIVE paths (`tests/deep.test.js`), the fixture's fail tables
    // name REPO-relative ones (`packages/ctm/tests/deep.test.js`): match either spelling.
    const fails = atBaseOf(check, failAtBase, failAtHead);
    const failed = files.filter((file) => fails.some((want) => want === file || want.endsWith(`/${file}`)));
    if (!failed.length) return ok(check.name);
    n += 1;
    const receipt = path.join(receipts, `r${n}.json`);
    fs.writeFileSync(receipt, JSON.stringify({ tests: files.map((file) => ({ file, verdict: failed.includes(file) ? 'FAIL' : 'PASS' })) }));
    return { name: check.name, code: 1, killed: false, seconds: 0, output: `[test-result] ${receipt}\n` };
  };
  runCheck.calls = calls;
  return runCheck;
}

/** The production seams, bound to the REAL planner/selector/runner table with `runCheck` faked. */
function realSeams(runCheck) {
  return {
    buildPlan: (args) => testPlan.buildPlan(args),
    inventory: (root) => testPlan.inventory(root),
    selectFocusedTests: (args) => focused.selectFocusedTests(args),
    runFiles: (args) => testReceipt.productionRunFiles({ ...args, runCheck }),
    checkoutAt: (args) => testReceipt.productionCheckoutAt({ ...args, runCheck }),
  };
}

/** Every `precommit-base.*` directory left under the fixture's `.worktrees/` (must be none). */
function baseWorktrees(root) {
  const dir = path.join(root, '.worktrees');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith(baseRerunPrefix()));
}
function baseRerunPrefix() {
  return require('../tools/lib-precommit-base-rerun').BASE_WORKTREE_PREFIX;
}

// ── the door world (a review row the settle can own) ────────────────────────────────────────────────

function world(t, root) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-receipt', title: 'Program Receipt', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  const lane = programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-receipt', title: 'Lane Receipt', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'Land the receipt.', ctmSessionId: 'sess-lane', createdAt: AT,
    placementJson: { workspace: { path: root } },
  });
  return { db, programStore, laneReviewStore, ticketId: lane.ticket_id, root };
}



function insertReview(w, { id, head, mergeBase, round = 1 }) {
  w.laneReviewStore.mutate('insertFinalReview', {
    id, ticketId: w.ticketId, round, head, mergeBase, patchId: null,
    leadModel: REVIEWER_MODEL, workerCtmSessionId: 'sess-reviewer', workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'no_prior', reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE,
    state: 'requested', verdict: null, confidence: null, findingsCount: 0,
    invalidReason: null, escalatedTrigger: null, requestedAt: AT, settledAt: null,
  });
}

/** The door's git seam: the fixture repo's REAL git, as the receipt write needs it. */
function realGitRunner(root) {
  return async (cwd, args) => {
    const result = spawnSync('git', args, { cwd: cwd || root, encoding: 'utf8', env: sanitizedGitEnv() });
    return { ok: result.status === 0, stdout: result.stdout || '', stderr: result.stderr || '', status: result.status };
  };
}

/** The settle deps over one world: the store seam, the fixture's real git and a stub delivery. */
function doorDeps(w, over = {}) {
  const deliveries = [];
  const deps = {
    db: w.db,
    laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
    git: realGitRunner(w.root),
    now: () => AT,
    readLaneMarker: async () => ({ reviewPolicy: 'final' }),
    deliverToLane: async (args) => { deliveries.push(args); },
    receiptEnabled: true,
    ...over,
  };
  deps.deliveries = deliveries;
  return deps;
}

function verdictText(obj) {
  return `Review prose.\n\n\`\`\`final-review-verdict\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

function sideFile(root, head, slot) {
  // The path is NOT re-spelled here — it is the production `receiptSidePath`, the one
  // helper `final-review.js` hands the brief and (by construction) the one the settle writes to. If the
  // door's path and the written file ever diverge, this fixture diverges with it and the test fails.
  return testReceipt.receiptSidePath(root, '.ctm-checkpoint', head.slice(0, 12), Number(slot) === 2 ? 2 : 1);
}

// ===================================================================================================
// A test THREE import levels away is `introduced`, and an `approve` settles `request_changes`
// ===================================================================================================

test('a regression 3 import levels away is `introduced`; an `approve` settles `request_changes` as finding T1-1', async (t) => {
  const repo = makeRepo(t);
  const runCheck = makeRunCheck({ root: repo.root, failAtHead: [repo.deep], failAtBase: [] });

  const receipt = await testReceipt.runImporterReceipt({
    cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 120_000, ...realSeams(runCheck),
  });
  assert.equal(receipt.measured, true, 'the receipt was measured');
  assert.deepEqual(receipt.run.map((row) => row.file), [repo.deep], 'the real planner reached the test 3 levels away');
  assert.deepEqual(receipt.deferred, [], 'nothing was deferred');
  assert.deepEqual(receipt.red_at_both, [], 'green at merge-base');
  assert.deepEqual(receipt.introduced, [{ file: repo.deep }], 'red at head, green at merge-base');

  // …and the door's settle turns the reviewer's `approve` into `request_changes` with the CTM finding.
  const w = world(t, repo.root);
  insertReview(w, { id: 'frv_ac4a', head: repo.head, mergeBase: repo.mergeBase });
  const d = doorDeps(w, { receiptDeps: { runFiles: realSeams(runCheck).runFiles, checkoutAt: realSeams(runCheck).checkoutAt } });
  testReceipt.startRequestReceipt({}, d, { ticketId: w.ticketId, head: repo.head, mergeBase: repo.mergeBase, cwd: repo.root, reviewIds: ['frv_ac4a'] });

  const outcome = await settleFinalReview({
    reviewId: 'frv_ac4a', workerCtmSessionId: 'sess-reviewer', terminalStatus: 'completed',
    reportText: verdictText({ head: repo.head, verdict: 'approve', confidence: 91, findings: [] }),
  }, d);

  assert.equal(outcome.ok, true);
  const row = readFinalReview(w.db, 'frv_ac4a');
  assert.equal(row.state, 'done');
  assert.equal(row.verdict, 'request_changes', 'the receipt overrode the approve');
  const findings = listFindings(w.db, 'frv_ac4a');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].findingId, 'T1-1');
  assert.equal(findings[0].severity, 'blocking');
  assert.equal(findings[0].line, null);
  assert.equal(findings[0].file, repo.deep);
  // `lane-review/store.js#toFindingRow` does not map `source`, so read the row the door actually wrote
  // (the provenance column).
  const [raw] = w.db.prepare('SELECT finding_id, severity, source, line, file FROM lane_review_findings WHERE review_id = ?').all('frv_ac4a');
  assert.equal(raw.source, 'ctm_test_receipt', 'the finding carries the CTM receipt provenance');
  // The side file records the one control-flow change this design makes.
  const receiptFile = sideFile(repo.root, repo.head, null);
  assert.ok(fs.existsSync(receiptFile), `the .tests.md side file exists (${receiptFile})`);
  // The path the BRIEF names is that same file — the door's own helper resolves to the
  // file the settle wrote, so a reviewer handed the brief is handed a path that exists on disk.
  assert.equal(testReceipt.receiptSidePath(repo.root, '.ctm-checkpoint', repo.head.slice(0, 12), 1), receiptFile);
  assert.match(fs.readFileSync(receiptFile, 'utf8'), /reviewer verdict: approve; settled request_changes by the receipt/);
});

// ===================================================================================================
// A test red at merge-base too is red_at_both — shown, never a finding
// ===================================================================================================

test('a pre-existing red at merge-base is `red_at_both` and settles on the reviewer\'s approve', async (t) => {
  const repo = makeRepo(t);
  const runCheck = makeRunCheck({ root: repo.root, failAtHead: [repo.deep], failAtBase: [repo.deep] });

  const receipt = await testReceipt.runImporterReceipt({
    cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 120_000, ...realSeams(runCheck),
  });
  assert.equal(receipt.measured, true);
  assert.deepEqual(receipt.run, [{ file: repo.deep, result: 'fail', baseResult: 'fail' }]);
  assert.deepEqual(receipt.introduced, [], 'a red at both ends is never a CTM finding');
  assert.deepEqual(receipt.red_at_both, [repo.deep]);
  assert.deepEqual(testReceipt.receiptFindings(receipt, 1), [], 'no findings for a pre-existing red');

  const w = world(t, repo.root);
  insertReview(w, { id: 'frv_ac4b', head: repo.head, mergeBase: repo.mergeBase });
  const d = doorDeps(w, { receiptDeps: { runFiles: realSeams(runCheck).runFiles, checkoutAt: realSeams(runCheck).checkoutAt } });
  testReceipt.startRequestReceipt({}, d, { ticketId: w.ticketId, head: repo.head, mergeBase: repo.mergeBase, cwd: repo.root, reviewIds: ['frv_ac4b'] });
  const outcome = await settleFinalReview({
    reviewId: 'frv_ac4b', workerCtmSessionId: 'sess-reviewer', terminalStatus: 'completed',
    reportText: verdictText({ head: repo.head, verdict: 'approve', confidence: 88, findings: [] }),
  }, d);

  assert.equal(outcome.ok, true);
  const row = readFinalReview(w.db, 'frv_ac4b');
  assert.equal(row.verdict, 'approve', 'the reviewer\'s verdict stands: no introduced red');
  assert.deepEqual(listFindings(w.db, 'frv_ac4b'), [], 'no CTM findings were filed');
  const body = fs.readFileSync(sideFile(repo.root, repo.head, null), 'utf8');
  assert.match(body, /## Red at both head and merge-base \(shown, never a finding\)/);
  assert.match(body, new RegExp(`- ${repo.deep.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
});

// ===================================================================================================
// 40 importer tests -> the planner's budget runs 30, the other 10 are deferred BY NAME
// ===================================================================================================

test('40 importer tests run 30 and defer 10 by name with `deferred_over_budget`', async (t) => {
  const repo = makeRepo(t, { importers: 39 }); // 39 extra + deep.test.js = 40 importers
  const runCheck = makeRunCheck({ root: repo.root, failAtHead: [], failAtBase: [] });

  const receipt = await testReceipt.runImporterReceipt({
    cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 120_000, ...realSeams(runCheck),
  });
  assert.equal(receipt.measured, true);
  assert.equal(receipt.run.length, testReceipt.FINAL_REVIEW_TEST_BUDGET, `the budget is ${testReceipt.FINAL_REVIEW_TEST_BUDGET}`);
  assert.equal(receipt.run.length, 30);
  assert.equal(receipt.deferred.length, 10, 'the other 10 are named, never dropped');
  assert.deepEqual([...new Set(receipt.deferred.map((row) => row.reason))], [testReceipt.DEFERRED_OVER_BUDGET]);
  for (const row of receipt.deferred) assert.match(row.file, /\.test\.js$/);
  assert.equal(receipt.introduced.length, 0);
  // The deferred files are exactly the ones the selector could not fit — no churn, no duplicates.
  const ran = new Set(receipt.run.map((row) => row.file));
  for (const row of receipt.deferred) assert.equal(ran.has(row.file), false);
});

// ===================================================================================================
// A planner that throws -> `unmeasured`, settling on the reviewer's verdict
// ===================================================================================================

test('a throwing planner yields `unmeasured: planner_failed` and the reviewer\'s approve stands', async (t) => {
  const repo = makeRepo(t);
  const runCheck = makeRunCheck({ root: repo.root });
  const receipt = await testReceipt.runImporterReceipt({
    cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 30_000,
    ...realSeams(runCheck),
    buildPlan: async () => { throw new Error('planner exploded'); },
  });
  assert.equal(receipt.measured, false);
  assert.equal(receipt.unmeasured, 'planner_failed');
  assert.match(receipt.reason, /planner exploded/);

  const w = world(t, repo.root);
  insertReview(w, { id: 'frv_ac4d', head: repo.head, mergeBase: repo.mergeBase });
  const d = doorDeps(w, { receiptDeps: { buildPlan: async () => { throw new Error('planner exploded'); } } });
  testReceipt.startRequestReceipt({}, d, { ticketId: w.ticketId, head: repo.head, mergeBase: repo.mergeBase, cwd: repo.root, reviewIds: ['frv_ac4d'] });
  const outcome = await settleFinalReview({
    reviewId: 'frv_ac4d', workerCtmSessionId: 'sess-reviewer', terminalStatus: 'completed',
    reportText: verdictText({ head: repo.head, verdict: 'approve', confidence: 80, findings: [] }),
  }, d);

  assert.equal(outcome.ok, true);
  assert.equal(readFinalReview(w.db, 'frv_ac4d').verdict, 'approve', 'an unmeasured receipt changes nothing');
  assert.deepEqual(listFindings(w.db, 'frv_ac4d'), []);
  assert.match(fs.readFileSync(sideFile(repo.root, repo.head, null), 'utf8'), /unmeasured: planner_failed/);
});

// ===================================================================================================
// The temp merge-base worktree is gone after success, failure AND deadline; no primary port
// ===================================================================================================

test('the temp merge-base worktree is removed after success, after an inconclusive base run and after the deadline', async (t) => {
  const repo = makeRepo(t);

  // (1) success — a real worktree is added and removed by runFailedFilesOnBase's own finally.
  const okCheck = makeRunCheck({ root: repo.root, failAtHead: [repo.deep], failAtBase: [] });
  const success = await testReceipt.runImporterReceipt({ cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 120_000, ...realSeams(okCheck) });
  assert.equal(success.measured, true);
  assert.ok(okCheck.calls.some((call) => call.name === 'base-worktree-add'), 'the base worktree was really added');
  assert.deepEqual(baseWorktrees(repo.root), [], 'and removed');

  // (2) failure — the base rerun is INCONCLUSIVE (rc=3), so the receipt is unmeasured; still removed.
  const badCheck = makeRunCheck({ root: repo.root, failAtHead: [repo.deep] , failAtBase: [] });
  const inconclusive = async (check) => {
    if (String(check.name).startsWith('base-focused-tests')) return { name: check.name, code: 3, killed: false, seconds: 0, output: '' };
    return badCheck(check);
  };
  inconclusive.calls = badCheck.calls;
  const failed = await testReceipt.runImporterReceipt({ cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 120_000, ...realSeams(inconclusive) });
  assert.equal(failed.measured, false);
  assert.equal(failed.unmeasured, 'deps_unavailable');
  assert.deepEqual(baseWorktrees(repo.root), [], 'the worktree is removed on the failure path too');

  // (3) deadline — the runner hangs, the receipt expires, and nothing was left behind. No wall-clock
  // bound is asserted (tools/test-timing-lint.js TM-2): the runner's promise NEVER settles, so the fact
  // that this `await` returned at all is itself the proof the deadline fired and unblocked it.
  // The planner's clock is FROZEN (`now: () => 0`): under host load the real planner can spend the whole
  // budget before the runner is reached, and productionRunFiles then DEFERS the chunk over budget instead
  // of calling the hung runner. The
  // deadline itself is still the real `setTimeout`, so the `deadline` outcome below is the genuine one.
  const hangCheck = makeRunCheck({ root: repo.root, failAtHead: [repo.deep], hang: (name) => name.startsWith('receipt-tests') });
  const expired = await testReceipt.runImporterReceipt({ cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 1000, now: () => 0, ...realSeams(hangCheck) });
  assert.ok(hangCheck.calls.some((call) => call.name.startsWith('receipt-tests')), 'the hung runner was really reached');
  assert.equal(expired.measured, false);
  assert.equal(expired.unmeasured, 'deadline');
  assert.deepEqual(baseWorktrees(repo.root), [], 'no worktree survives the deadline (none was created)');

  // No case spawned anything that names the primary CTM ports (3456/3457).
  for (const check of [...okCheck.calls, ...badCheck.calls, ...hangCheck.calls]) {
    assert.doesNotMatch(check.argv.join(' '), /345[67]/, `no primary-port contact in ${check.name}`);
  }
  // …and the new module's own source names neither port.
  const source = fs.readFileSync(path.join(__dirname, '..', `${CTM}/lib/lane-review/test-receipt.js`), 'utf8');
  assert.doesNotMatch(source, /345[67]/);
});

// ===================================================================================================
// A hung runner, a dropped promise (CTM restart) and 200 importers — each settles within the
// injected deadline + 5 s and never leaves an unsettled row
// ===================================================================================================

test('a runner hung past the deadline settles `unmeasured: deadline` within deadline + 5 s', async (t) => {
  const repo = makeRepo(t, { importers: 5 });
  const w = world(t, repo.root);
  insertReview(w, { id: 'frv_t6_hang', head: repo.head, mergeBase: repo.mergeBase });
  const hangCheck = makeRunCheck({ root: repo.root, hang: (name) => name.startsWith('receipt-tests') });
  // `receiptDeadlineMs` is tagged `timing-keep` (tools/test-timing-lint.js TM-6): the run is ONE-SIDED —
  // the runner's promise never settles — so the deadline is the subject, never a load-dependent verdict.
  const d = doorDeps(w, { receiptDeadlineMs: 250, /* timing-keep: one-sided; the receipt runner hangs forever, so this deadline is the subject */ receiptDeps: { runFiles: (args) => testReceipt.productionRunFiles({ ...args, runCheck: hangCheck }) } });
  testReceipt.startRequestReceipt({}, d, { ticketId: w.ticketId, head: repo.head, mergeBase: repo.mergeBase, cwd: repo.root, reviewIds: ['frv_t6_hang'] });

  // No wall-clock bound here either: the runner never settles, so the settle returning at all IS
  // the proof that the deadline unblocked it.
  const outcome = await settleFinalReview({
    reviewId: 'frv_t6_hang', workerCtmSessionId: 'sess-reviewer', terminalStatus: 'completed',
    reportText: verdictText({ head: repo.head, verdict: 'approve', confidence: 70, findings: [] }),
  }, d);

  assert.equal(outcome.ok, true, 'the settle completed');
  const row = readFinalReview(w.db, 'frv_t6_hang');
  assert.equal(row.state, 'done', 'never left unsettled');
  assert.equal(row.verdict, 'approve');
  const body = fs.readFileSync(sideFile(repo.root, repo.head, null), 'utf8');
  assert.match(body, /unmeasured: deadline/);
});

test('a receipt promise LOST to a CTM restart settles `unmeasured: restarted` and never blocks', async (t) => {
  const repo = makeRepo(t);
  const w = world(t, repo.root);
  insertReview(w, { id: 'frv_t6_restart', head: repo.head, mergeBase: repo.mergeBase });
  // No startRequestReceipt call at all: the in-memory map is empty, exactly as after a CTM restart.
  testReceipt.resetReceipts();
  const d = doorDeps(w);
  const outcome = await settleFinalReview({
    reviewId: 'frv_t6_restart', workerCtmSessionId: 'sess-reviewer', terminalStatus: 'completed',
    reportText: verdictText({ head: repo.head, verdict: 'request_changes', confidence: 60, findings: [
      { id: 'F1-1', status: 'new', severity: 'blocking', file: repo.deep, line: 1, text: 'broken' },
    ] }),
  }, d);

  assert.equal(outcome.ok, true);
  const row = readFinalReview(w.db, 'frv_t6_restart');
  assert.equal(row.state, 'done', 'never left unsettled');
  assert.equal(row.verdict, 'request_changes', 'the reviewer\'s own verdict');
  const body = fs.readFileSync(sideFile(repo.root, repo.head, null), 'utf8');
  assert.match(body, /unmeasured: restarted/);
});

test('200 importer tests settle fast — 30 run, 170 deferred by name, within the deadline', async (t) => {
  const repo = makeRepo(t, { importers: 199 });
  const runCheck = makeRunCheck({ root: repo.root, failAtHead: [], failAtBase: [] });
  const receipt = await testReceipt.runImporterReceipt({
    cwd: repo.root, mergeBase: repo.mergeBase, head: repo.head, deadlineMs: 120_000, ...realSeams(runCheck),
  });

  // "Fast" is asserted CAUSALLY, not as a wall clock (tools/test-timing-lint.js TM-2): the budget bounds
  // the WORK (30 files spawned, 170 named and never started), which is the whole reason it is fast.
  assert.equal(receipt.measured, true, 'the receipt completed');
  assert.equal(receipt.run.length, 30);
  assert.equal(receipt.deferred.length, 170);
  assert.equal(receipt.run.length + receipt.deferred.length, 200, 'every importer is either run or named — none is silent');
  for (const row of receipt.deferred) assert.equal(row.reason, testReceipt.DEFERRED_OVER_BUDGET);
});
