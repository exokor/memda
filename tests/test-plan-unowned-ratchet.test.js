'use strict';
// @test-inputs: ../tools/test-plan.js ../tools/lib-repo-layout.js ../packages/shared/repo-root.js ../lint/plan-unowned-ratchet-baseline.json

// The ratchet that keeps the planner's `unowned-path` rows under a ceiling.
//
// tests/test-plan-ownership.test.js proves the rule over a fixture; this
// ratchet proves the real corpus stopped producing the rows the planner emits for an input it cannot
// place. It counts `uncertainty[].reason === 'unowned-path'` over the most recent persisted plans under
// `<git-common-dir>/landing/evidence/` and compares the total against the ceiling recorded in
// `lint/plan-unowned-ratchet-baseline.json`.
//
// WHY EXACTLY ONE REASON. The planner names three different states and they are not interchangeable:
// * `unowned-path` -- a non-test input with no graph node, resolved through `.ctm.json`
// `planning.ownership[]` (or the path's own component) instead of the
// repository-wide fallback (tools/test-plan.js#unownedPathOutcome);
// * `zeroInbound` -- a file INSIDE a graph root the graph parsed but found no inbound
// require/read/exec edge;
// * `unownedTestSelfSelect` -- not an uncertainty reason at all: a DISPOSITION reason
// (`dispositions[].reasons[].unownedTestSelfSelect`).
// Folding any of the three into one number would hide a real change, so the counter reads exactly one,
// and the first case below pins that it does.
//
// THE CORPUS, AND WHY THE POST-MERGE VERIFIER'S RUNS ARE NOT IN IT. The corpus is bimodal:
// * change-set runs (`<gate run id>/`, `b-<landing branch id>/`, `train-<id>/`) plan only the delta
// of one change set;
// * the post-merge verifier's whole-base runs (`verify-main-<tip12>/`) plan everything main has not
// verified yet, so their row count measures how far main moved, not what the planner emitted for a
// change set.
// Counting the verifier runs would make any ceiling simultaneously meaningless and red within the
// hour. The ratchet therefore measures change-set runs and PRINTS the number of batch runs it
// skipped, so the exclusion is visible in the output rather than silent (see `batchRuns`).
//
// HOW TO RE-MEASURE. The numbers are the ratchet, and they live in
// `lint/plan-unowned-ratchet-baseline.json` -- a `lint/*baseline*.json` ledger, so
// (`tools/check-isolated-commit.js`) allows it to move only by an isolated commit, never as a drive-by
// edit to this file. To re-measure, run this file and read the diagnostic it prints (window, corpus
// size, batch runs skipped, total, per-plan counts):
// PATH="$(dirname "$(bash tools/node-bin.sh)"):$PATH" \
// node tools/with-test-slots.js -- node --test tests/test-plan-unowned-ratchet.test.js
//
// POINT IT AT ANOTHER CORPUS (this is how the skip and failure paths are demonstrated):
// PLAN_UNOWNED_RATCHET_EVIDENCE_ROOT=<dir> node tools/with-test-slots.js -- \
// node --test tests/test-plan-unowned-ratchet.test.js
// An absent corpus -- a fresh clone, CI, or an override naming nothing -- SKIPS with a printed reason.
// It never passes vacuously: a skip is reported as a skip, and a corpus that exists but holds a
// truncated plan FAILS rather than counting it as zero rows.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { projectDirs } = require('../tools/lib-repo-layout');
const { binDirName } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
// Component names in a plan row are project directory names, so the fixture's come from the layout
// table, never from a literal (tools/layout-literal-lint.js) -- which keeps the case meaningful in the
// OSS export, where the same projects live under different directory names.
const LAYOUT = projectDirs(REPO_ROOT);
// The script directory's NAME in this tree (renamed by the export), so a fixture path modeled on the
// repository keeps the same meaning there.
const BIN_DIR = binDirName(__dirname);

// The most recent change-set plans the ratchet reads, and the ceiling over them.
//
// Both numbers come from `lint/plan-unowned-ratchet-baseline.json` -- the checked-in ledger G-6 guards
// (`isLintBaseline` in tools/check-isolated-commit.js matches any `lint/*baseline*.json`), so the ceiling
// can only be raised in its own isolated commit, never in the same commit as the change it would cover.
// The ledger's `reason` carries the measurement and the rationale; this file only reads them. A ledger
// that cannot be read is never a silent pass: the read throws, and loading this test file fails.
const LEDGER_FILE = path.join(REPO_ROOT, 'lint', 'plan-unowned-ratchet-baseline.json');

function readLedger(file = LEDGER_FILE) {
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  const window = document && document.window;
  const ceiling = document && document.ceiling;
  if (!Number.isInteger(window) || window <= 0) {
    throw new Error(`${file}: \`window\` must be a positive integer, got ${JSON.stringify(window)}`);
  }
  if (!Number.isInteger(ceiling) || ceiling < 0) {
    throw new Error(`${file}: \`ceiling\` must be a non-negative integer, got ${JSON.stringify(ceiling)}`);
  }
  return { window, ceiling };
}

const { window: WINDOW, ceiling: CEILING } = readLedger();

// The post-merge verifier's run directory (`LAND_JOB=verify-main-<tip12>`): a whole-base batch, not a
// change set. See the header.
const BATCH_RUN_PREFIX = 'verify-main';

// `<evidence>/<run>/plan-<gate start ms>-<pid>.json`; the gate start is the ordering key, so ordering
// never depends on a checkout's mtimes.
const PLAN_FILE_RE = /^plan-(\d+)-(\d+)\.json$/;

const EVIDENCE_ROOT_ENV = 'PLAN_UNOWNED_RATCHET_EVIDENCE_ROOT';

// The `<git-common-dir>` of THIS checkout, or null outside a work tree.
function gitCommonDir() {
  const result = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout || !result.stdout.trim()) return null;
  const raw = result.stdout.trim();
  return path.isAbsolute(raw) ? raw : path.resolve(REPO_ROOT, raw);
}

// The corpus root, resolved the same way every time: an explicit override, else
// `<git-common-dir>/landing/evidence`. Returns null when neither exists (no git).
function evidenceRoot() {
  const override = process.env[EVIDENCE_ROOT_ENV];
  if (override) return path.resolve(override);
  const common = gitCommonDir();
  return common ? path.join(common, 'landing', 'evidence') : null;
}

// Every persisted plan under `root`, newest first, with the verifier's batch runs counted but not read.
// Returns null when `root` does not exist.
function collectPlans(root) {
  if (!fs.existsSync(root)) return null;
  const plans = [];
  let batchRuns = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(BATCH_RUN_PREFIX)) { batchRuns += 1; continue; }
    const runDir = path.join(root, entry.name);
    for (const name of fs.readdirSync(runDir)) {
      const match = PLAN_FILE_RE.exec(name);
      if (match) plans.push({ run: entry.name, file: path.join(runDir, name), ts: Number(match[1]) });
    }
  }
  plans.sort((a, b) => b.ts - a.ts || (a.file < b.file ? -1 : 1));
  return { plans, batchRuns };
}

// The rows this ratchet counts: `uncertainty[].reason === 'unowned-path'`, and nothing else. The two
// neighbouring states (`zeroInbound`, `unownedTestSelfSelect`) are deliberately NOT matched here.
function unownedPathRows(plan) {
  const rows = plan && Array.isArray(plan.uncertainty) ? plan.uncertainty : [];
  return rows.filter((row) => row && row.reason === 'unowned-path');
}

// measure(root, window) -> one of
// { status: 'absent', root } -- nothing to measure
// { status: 'empty', root, batchRuns } -- present, no change-set plan
// { status: 'measured', root, window, corpus, batchRuns, total, perPlan, unreadable }
function measure(root, window = WINDOW) {
  const collected = collectPlans(root);
  if (!collected) return { status: 'absent', root };
  if (collected.plans.length === 0) return { status: 'empty', root, batchRuns: collected.batchRuns };
  const sample = collected.plans.slice(0, window);
  const perPlan = [];
  const unreadable = [];
  let total = 0;
  for (const plan of sample) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(plan.file, 'utf8'));
    } catch (error) {
      unreadable.push({ file: plan.file, error: error.message });
      continue;
    }
    const rows = unownedPathRows(parsed);
    total += rows.length;
    if (rows.length) perPlan.push({ run: plan.run, file: plan.file, count: rows.length, inputs: rows.map((row) => row.file) });
  }
  return {
    status: 'measured',
    root,
    window: sample.length,
    corpus: collected.plans.length,
    batchRuns: collected.batchRuns,
    total,
    perPlan,
    unreadable,
  };
}

// The one-line-per-plan evidence the diagnostic prints, so a red run names what grew.
function describePerPlan(perPlan) {
  return perPlan.map((entry) => `${entry.count}\t${entry.run}`).join('; ');
}

test('the counter reads `unowned-path` and never folds in a neighbouring state', () => {
 // A plan carrying all four row shapes the planner can emit next to each other. Only the
 // `unowned-path` row is this ratchet's business; `zeroInbound` is a different uncertainty reason and
 // `unownedTestSelfSelect` is not an uncertainty reason at all (it is a disposition reason).
  const plan = {
    uncertainty: [
      { file: 'manifests/one.json', reason: 'unowned-path', fallback: 'component', component: 'root' },
      { file: 'want-two.mjs', reason: 'unowned-path', fallback: 'component', component: LAYOUT.ctm },
      { file: 'inside-a-root.js', reason: 'zeroInbound', fallback: 'component', component: LAYOUT.agent },
      { file: 'out-of-tree.test.js', reason: 'unownedTestSelfSelect', fallback: 'component', component: 'root' },
      { file: `${BIN_DIR}/test-gate.sh`, reason: 'gate-infrastructure', fallback: 'broad' },
    ],
    dispositions: [
      { file: 'out-of-tree.test.js', project: 'root', disposition: 'run', reasons: [{ unownedTestSelfSelect: true }] },
    ],
  };
  assert.deepEqual(
    unownedPathRows(plan).map((row) => row.file),
    ['manifests/one.json', 'want-two.mjs'],
    'exactly the two unowned-path rows -- zeroInbound, unownedTestSelfSelect and gate-infrastructure are not it',
  );
  assert.equal(unownedPathRows({}).length, 0, 'a plan with no uncertainty array counts zero, never throws');
});

test('the verifier\'s whole-base batch runs are skipped, and the skip is counted', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-unowned-ratchet-'));
  try {
    const batch = path.join(scratch, `${BATCH_RUN_PREFIX}-0123456789ab`);
    const changeSet = path.join(scratch, 'landing-run-1');
    fs.mkdirSync(batch, { recursive: true });
    fs.mkdirSync(changeSet, { recursive: true });
    const rows = (count) => Array.from({ length: count }, (unused, index) => ({
      file: `manifests/f${index}.json`, reason: 'unowned-path', fallback: 'component', component: 'root',
    }));
    fs.writeFileSync(path.join(batch, 'plan-1794910000000-1.json'), JSON.stringify({ uncertainty: rows(900) }));
    fs.writeFileSync(path.join(changeSet, 'plan-1794910000001-2.json'), JSON.stringify({ uncertainty: rows(3) }));

    const result = measure(scratch);
    assert.equal(result.status, 'measured');
    assert.equal(result.batchRuns, 1, 'the batch run directory is reported, not silently dropped');
    assert.equal(result.corpus, 1, 'only the change-set plan is in the corpus');
    assert.equal(result.total, 3, 'the batch run\'s 900 rows are not counted');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('a corpus over the ceiling is over the ceiling -- the failure path is honest', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-unowned-ratchet-'));
  try {
    const run = path.join(scratch, 'landing-run-2');
    fs.mkdirSync(run, { recursive: true });
    const rows = Array.from({ length: CEILING + 1 }, (unused, index) => ({
      file: `manifests/f${index}.json`, reason: 'unowned-path', fallback: 'component', component: 'root',
    }));
    fs.writeFileSync(path.join(run, 'plan-1794910000002-3.json'), JSON.stringify({ uncertainty: rows }));

    const result = measure(scratch);
    assert.equal(result.status, 'measured');
    assert.equal(result.total, CEILING + 1);
    assert.ok(result.total > CEILING, 'one row over the ceiling must read as over the ceiling');
    assert.match(describePerPlan(result.perPlan), new RegExp(`^${CEILING + 1}\\t`), 'the diagnostic names the plan that grew');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('the corpus holds: `unowned-path` rows over the most recent change-set plans stay under the ceiling', (t) => {
  const root = evidenceRoot();
  if (!root) {
    t.skip('no git common directory (not a work tree): the plan corpus cannot be located, so nothing was measured');
    return;
  }
  const result = measure(root);
  if (result.status === 'absent') {
    t.skip(`plan corpus absent at ${root} (fresh clone or CI): nothing was measured, and this ratchet did NOT pass`);
    return;
  }
  if (result.status === 'empty') {
    t.skip(`plan corpus at ${root} holds no change-set plan (${result.batchRuns} batch run(s) skipped): nothing was measured`);
    return;
  }

  t.diagnostic(`corpus ${root}`);
  t.diagnostic(`window ${result.window} change-set plan(s) of ${result.corpus}; ${result.batchRuns} batch run(s) skipped`);
  t.diagnostic(`unowned-path rows ${result.total} (ceiling ${CEILING}); per planning run: ${describePerPlan(result.perPlan) || 'none'}`);

 // A plan cut off mid-write is not a plan with zero rows: counting it as zero would let a real
 // regression hide behind a truncated file, so the corpus must be readable before its total counts.
  assert.deepEqual(
    result.unreadable, [],
    'a plan in the window could not be parsed; restore or re-run the gate that wrote it rather than trusting a partial total',
  );
  assert.ok(
    result.total <= CEILING,
    `unowned-path rows over the ${result.window} most recent change-set plans: ${result.total} > ceiling ${CEILING}`
      + ` -- per planning run: ${describePerPlan(result.perPlan)}`,
  );
});
