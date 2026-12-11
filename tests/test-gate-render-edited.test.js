'use strict';
// @test-inputs: ../tools/test-gate.sh ../tools/lib-test-gate-summary.sh
// @test-inputs: ../packages/ctm/lib/landing/gate.js ../packages/ctm/lib/landing/merge-first.js
// @test-inputs: ../packages/ctm/lib/landing/failure-attribution.js ../packages/ctm/lib/landing/failure-identity.js
// @test-inputs: ../packages/ctm/lib/landing/auto-quarantine.js ../packages/ctm/lib/landing/never-block.js
// The render-edited selector and its content-addressed receipts, exercised against
// throwaway git repositories under os.tmpdir() with a minimal
// packages/ctm/tests/rendering tree. Never against this checkout.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const selector = require('../tools/render-edited-select');
const flakyLedgerLib = require('../tools/flaky-ledger-lib');
const { runRenderLane, mergeRunSummaries } = require('../tools/test-render-lane');
const { binScript } = require('../packages/shared/repo-root');
// Drives the landing gate's own module through its documented seam (the module-level
// `train.runShell`) from a small child driver. The driver is generated at run time and its
// module paths are derived from the layout table -- tools/layout-literal-lint.js forbids a test
// literal spelling `packages/ctm/`, and `tests/dynamic-requires.json` is not this
// task's to extend, so the reachability edge is declared in the `@test-inputs` header above
// instead of being re-spelled as a path join.
const { projectDirs } = require('../tools/lib-repo-layout.js');

const RENDERING = 'packages/ctm/tests/rendering';
const CTM_DIR = projectDirs().ctm;
const ctmLanding = (...segments) => path.join(__dirname, '..', CTM_DIR, 'lib', 'landing', ...segments);
const SUMMARY_LIB = binScript('lib-test-gate-summary.sh', __dirname);

function gitEnv(root) {
  return { ...sanitizedGitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { env: gitEnv(root), encoding: 'utf8' });
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

const SPEC = (name) => `${RENDERING}/scenarios/${name}.spec.js`;

// A tiny rendering tree: two helpers in a require chain (alpha -> beta), two specs
// reaching them (directly / transitively) and one that reaches nothing.
function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-edited-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);

  writeFile(root, `${RENDERING}/helpers/alpha.js`, "require('./beta');\nmodule.exports = 1;\n");
  writeFile(root, `${RENDERING}/helpers/beta.js`, 'module.exports = 2;\n');
  writeFile(root, `${RENDERING}/fixtures/data.json`, '{}\n');
  writeFile(root, SPEC('direct'), `require('../helpers/alpha');\n`);
  writeFile(root, SPEC('indirect'), `require('../helpers/beta');\n`);
  writeFile(root, SPEC('plain'), "require('node:test')('plain', () => {});\n");
  writeFile(root, SPEC('other'), "require('node:test')('other', () => {});\n");
  writeFile(root, 'packages/ctm/public/x.js', 'module.exports = 0;\n');
  writeFile(root, 'packages/ctm/docs/readme.html', '<p>one</p>\n');
  writeFile(root, 'packages/ctm/server.js', 'module.exports = {};\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'baseline']);
  return root;
}

function stage(root, rel, content) {
  writeFile(root, rel, content);
  git(root, ['add', '--', rel]);
}

test('a staged spec is selected, a product-only change selects nothing', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  t.after(() => fs.rmSync(receipts, { recursive: true, force: true }));
  assert.deepEqual(selector.select(root), [], 'nothing staged selects nothing');

  stage(root, SPEC('plain'), "require('node:test')('plain v2', () => {});\n");
  assert.deepEqual(selector.select(root), [SPEC('plain')], 'a staged spec selects itself');

 // Product-only: no spec, no helper -> nothing to run.
  git(root, ['reset', '-q']);
  stage(root, 'packages/ctm/public/x.js', 'module.exports = 1;\n');
  assert.deepEqual(selector.select(root), [], 'a product-only change selects no render spec');
});

test('a staged helper selects the specs that require it, directly or transitively', (t) => {
  const root = makeFixture(t);
  stage(root, `${RENDERING}/helpers/beta.js`, 'module.exports = 3;\n');
  assert.deepEqual(selector.select(root), [SPEC('direct'), SPEC('indirect')].sort(),
    'beta is reached directly by indirect and transitively (alpha -> beta) by direct');

 // A fixture-only edit selects nothing (no spec requires it).
  git(root, ['reset', '-q']);
  stage(root, `${RENDERING}/fixtures/data.json`, '{"v":2}\n');
  assert.deepEqual(selector.select(root), [], 'an unreferenced fixture selects nothing');
});

test('a merge snapshot selects only what the merge itself edited, not the other parent\'s history', (t) => {
  const root = makeFixture(t);
 // Side A (the branch): a product-only commit. Side B (main): a helper every spec reaches.
  git(root, ['checkout', '-q', '-b', 'side-a']);
  stage(root, 'packages/ctm/public/x.js', 'module.exports = 1;\n');
  git(root, ['commit', '-q', '-m', 'side a']);
  git(root, ['checkout', '-q', '-b', 'side-b', 'HEAD~1']);
  stage(root, `${RENDERING}/helpers/beta.js`, 'module.exports = 3;\n');
  git(root, ['commit', '-q', '-m', 'side b']);
  git(root, ['checkout', '-q', 'side-a']);
 // The hook's snapshot of `git merge side-b`: the merged tree committed with BOTH parents.
  git(root, ['merge', '-q', '--no-edit', '--no-ff', 'side-b']);
  assert.equal(git(root, ['rev-list', '--parents', '--max-count=1', 'HEAD']).trim().split(/\s+/).length, 3, 'a merge snapshot has two parents');
  assert.deepEqual(selector.select(root, 'HEAD~1'), [],
    'the helper came from the other parent (already gated there); the merge itself edited nothing');

 // A merge that resolves a conflict in a spec edits that spec against BOTH parents.
  git(root, ['checkout', '-q', '-b', 'side-c', 'HEAD~1']);
  stage(root, SPEC('plain'), "require('node:test')('plain c', () => {});\n");
  git(root, ['commit', '-q', '-m', 'side c']);
  git(root, ['checkout', '-q', 'side-a']);
  stage(root, SPEC('plain'), "require('node:test')('plain a', () => {});\n");
  git(root, ['commit', '-q', '-m', 'side a plain']);
  const merge = spawnSync('git', ['-C', root, 'merge', '-q', '--no-edit', '--no-ff', 'side-c'], { env: gitEnv(root), encoding: 'utf8' });
  assert.notEqual(merge.status, 0, 'the two spec edits conflict');
  stage(root, SPEC('plain'), "require('node:test')('plain merged', () => {});\n");
  git(root, ['-c', 'core.editor=true', 'commit', '-q', '--no-edit']);
  assert.deepEqual(selector.select(root, 'HEAD~1'), [SPEC('plain')],
    'the resolved spec differs from both parents, so the merge edited it');

 // A plain single-parent commit is unchanged: HEAD~1 sees everything it staged.
  stage(root, `${RENDERING}/helpers/beta.js`, 'module.exports = 4;\n');
  git(root, ['commit', '-q', '-m', 'plain']);
  assert.deepEqual(selector.select(root, 'HEAD~1'), [SPEC('direct'), SPEC('indirect')].sort(), 'a single-parent commit keeps the first-parent diff');
});

test('docs/ and tests/.deflake/ changes do not change the receipt treeKey', (t) => {
  const root = makeFixture(t);
  const before = selector.computeTreeKey(root);
  stage(root, 'packages/ctm/docs/readme.html', '<p>two</p>\n');
  assert.equal(selector.computeTreeKey(root), before, 'a docs/ change keeps the treeKey');
  stage(root, `${RENDERING}/../.deflake/ledger.json`, '{}\n');
  assert.equal(selector.computeTreeKey(root), before, 'a tests/.deflake/ change keeps the treeKey');
 // A real tracked change under packages/ctm/ does move it.
  stage(root, 'packages/ctm/server.js', 'module.exports = { v: 2 };\n');
  assert.notEqual(selector.computeTreeKey(root), before, 'a product change moves the treeKey');
});

test('a receipt covers its spec for its tree only', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  t.after(() => fs.rmSync(receipts, { recursive: true, force: true }));
  stage(root, SPEC('plain'), "require('node:test')('plain v2', () => {});\n");

  let plan = selector.printStaged(root, { base: 'HEAD', receipts });
  assert.deepEqual(plan.selected, [SPEC('plain')]);
  assert.deepEqual(plan.covered, []);
  assert.deepEqual(plan.uncovered, [SPEC('plain')]);
  assert.equal(plan.maxSpecs, 3);

  selector.writeReceipt(receipts, plan.treeKey, SPEC('plain'));
  plan = selector.printStaged(root, { base: 'HEAD', receipts });
  assert.deepEqual(plan.covered, [SPEC('plain')]);
  assert.deepEqual(plan.uncovered, []);

 // Same spec, different staged tree -> the receipt no longer matches.
  stage(root, 'packages/ctm/server.js', 'module.exports = { v: 9 };\n');
  plan = selector.printStaged(root, { base: 'HEAD', receipts });
  assert.deepEqual(plan.covered, [], 'a receipt is never valid for another tree');
  assert.deepEqual(plan.uncovered, [SPEC('plain')]);
});

test('over the cap the selector reports every uncovered spec and the cap', (t) => {
  const root = makeFixture(t);
  for (const name of ['direct', 'indirect', 'plain', 'other']) {
    stage(root, SPEC(name), `require('node:test')('${name} v2', () => {});\n`);
  }
  const plan = selector.printStaged(root, { base: 'HEAD', receipts: path.join(os.tmpdir(), 'ctm-render-none') });
  assert.equal(plan.maxSpecs, 3);
  assert.equal(plan.uncovered.length, 4, 'four edited specs are four uncovered specs; the gate decides the cap');
  assert.deepEqual(plan.uncovered, ['direct', 'indirect', 'other', 'plain'].map((n) => SPEC(n)).sort());
});

test('--write-receipt refuses a run-summary whose pass needed a retry', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  t.after(() => fs.rmSync(receipts, { recursive: true, force: true }));
  const treeKey = selector.computeTreeKey(root);
  const summaryPath = path.join(root, 'retry-summary.json');
  const spec = SPEC('plain');
  const relative = 'tests/rendering/scenarios/plain.spec.js';

  const expectedCases = [{ id: 'p2', file: relative, name: 'plain v2' }];
  fs.writeFileSync(summaryPath, JSON.stringify({
    expectedCases,
    observedCases: [{ id: 'p2', file: relative, name: 'plain v2', status: 'passed', retry: 1 }],
  }));
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath }), /refusing receipt/);
  assert.equal(selector.readReceipt(receipts, treeKey, spec), null, 'a retry-only pass is not a receipt');

 // Same summary with a first-attempt pass writes exactly one receipt.
  fs.writeFileSync(summaryPath, JSON.stringify({
    expectedCases,
    observedCases: [{ id: 'p2', file: relative, name: 'plain v2', status: 'passed', retry: 0 }],
  }));
  const payload = selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath });
  assert.deepEqual({ treeKey: payload.treeKey, spec: payload.spec, verdict: payload.verdict, retries: payload.retries },
    { treeKey, spec, verdict: 'pass', retries: 0 });
  assert.ok(selector.readReceipt(receipts, treeKey, spec));

 // And a failing case is refused the same way.
  fs.writeFileSync(summaryPath, JSON.stringify({
    expectedCases,
    observedCases: [{ id: 'p2', file: relative, name: 'plain v2', status: 'failed', retry: 0 }],
  }));
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath }), /refusing receipt/);
});

test('a declared skip (expectedStatus skipped) is receipted and listed; an unexpected skip is refused', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  t.after(() => fs.rmSync(receipts, { recursive: true, force: true }));
  const treeKey = selector.computeTreeKey(root);
  const summaryPath = path.join(root, 'skip-summary.json');
  const spec = SPEC('plain');
  const relative = 'tests/rendering/scenarios/plain.spec.js';
  const expectedCases = [{ id: 'a', file: relative, name: 'plain a' }, { id: 'b', file: relative, name: 'plain b' }];
  const write = (bRow) => fs.writeFileSync(summaryPath, JSON.stringify({
    expectedCases,
    observedCases: [{ id: 'a', file: relative, name: 'plain a', status: 'passed', expectedStatus: 'passed', retry: 0 },
      { id: 'b', file: relative, name: 'plain b', retry: 0, ...bRow }],
  }));

 // A serial describe skips the rest after a failure: Playwright still expected a pass.
  write({ status: 'skipped', expectedStatus: 'passed' });
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath }),
    /refusing receipt .*plain b status=skipped retry=0 expectedStatus=passed/);
 // An older summary that does not say what was expected proves nothing about the skip.
  write({ status: 'skipped' });
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath }), /refusing receipt/);
  assert.equal(selector.readReceipt(receipts, treeKey, spec), null);

 // test.skip / test.fixme: the spec's own verdict for this host.
  write({ status: 'skipped', expectedStatus: 'skipped' });
  const payload = selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath });
  assert.deepEqual(payload.declaredSkips, ['plain b']);
  assert.ok(selector.readReceipt(receipts, treeKey, spec));
});

test('--write-receipt refuses a spec whose expected cases did not all run (lane timed out mid-file)', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  t.after(() => fs.rmSync(receipts, { recursive: true, force: true }));
  const treeKey = selector.computeTreeKey(root);
  const summaryPath = path.join(root, 'timedout-summary.json');
  const spec = SPEC('plain');
  const relative = 'tests/rendering/scenarios/plain.spec.js';

 // The shape: runStatus timedout, every OBSERVED case a first-attempt pass, but the
 // second expected case never ran. That is not a proof of the spec.
  fs.writeFileSync(summaryPath, JSON.stringify({
    runStatus: 'timedout',
    expectedCases: [{ id: 'a', file: relative, name: 'plain a' }, { id: 'b', file: relative, name: 'plain b' }],
    observedCases: [{ id: 'a', file: relative, name: 'plain a', status: 'passed', retry: 0 }],
  }));
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath }),
    /refusing receipt .*1 of 2 expected cases never ran \(first: plain b\)/);
  assert.equal(selector.readReceipt(receipts, treeKey, spec), null, 'a partial run is not a receipt');

 // A summary with no expected list for the spec proves nothing either.
  fs.writeFileSync(summaryPath, JSON.stringify({
    observedCases: [{ id: 'a', file: relative, name: 'plain a', status: 'passed', retry: 0 }],
  }));
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath }), /no expected cases/);
});

// ---------------------------------------------------------------------------
// (a) QUARANTINE: every other test phase is quarantine-aware and the render phase was not, so a
// single flake could hold main with no automatic way out. The phase now honours the SAME
// ledger every runner and the render reporter honour (`packages/ctm/tests/quarantine.json`)
// through the SAME matching (`tools/quarantine-lib.js`). A covered case is excused -- failed OR
// never run -- and listed under `quarantined`; it is never counted as a proof. An EXPIRED row
// does not excuse, exactly as everywhere else.
// ---------------------------------------------------------------------------
const QUARANTINE_ROW = (over = {}) => ({
  file: 'tests/rendering/scenarios/plain.spec.js',
  test: 'plain v2',
  evidence: 'bash tools/deflake.sh tests/rendering/scenarios/plain.spec.js 10',
  owner: 'land-verifier',
  created: '2026-11-01',
  expires: '2099-01-01',
  ...over,
});

function writeCtmQuarantine(root, entries) {
 // The project directory from the layout table, never a literal (tools/layout-literal-lint.js).
  writeFile(root, `${CTM_DIR}/tests/quarantine.json`, `${JSON.stringify({ entries }, null, 2)}\n`);
}

test('--write-receipt excuses a quarantined case (failed or unrun) and refuses an expired row', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  t.after(() => fs.rmSync(receipts, { recursive: true, force: true }));
  const treeKey = selector.computeTreeKey(root);
  const summaryPath = path.join(root, 'quarantine-summary.json');
  const spec = SPEC('plain');
  const relative = 'tests/rendering/scenarios/plain.spec.js';
  const writeSummary = (observedCases, expectedCases = [{ id: 'p2', file: relative, name: 'plain v2' }]) =>
    fs.writeFileSync(summaryPath, JSON.stringify({ expectedCases, observedCases }));

 // A quarantined case whose first attempt FAILED no longer holds the phase; the receipt
 // lists it under `quarantined` and never counts it as proven.
  writeCtmQuarantine(root, [QUARANTINE_ROW()]);
  writeSummary([{ id: 'p2', file: relative, name: 'plain v2', status: 'failed', retry: 0 }]);
  const excused = selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath, root });
  assert.deepEqual(excused.quarantined, [{ name: 'plain v2', test: 'plain v2', owner: 'land-verifier' }]);
  assert.equal(excused.flaky, undefined, 'an excused case is not flaky');
  assert.ok(selector.readReceipt(receipts, treeKey, spec), 'the rest of the spec is still proven');

 // A quarantined case that never ran for the spec is excused too (its row is the ledger's).
  writeCtmQuarantine(root, [QUARANTINE_ROW({ test: 'plain b' })]);
  writeSummary(
    [{ id: 'a', file: relative, name: 'plain a', status: 'passed', retry: 0 }],
    [{ id: 'a', file: relative, name: 'plain a' }, { id: 'b', file: relative, name: 'plain b' }],
  );
  const unrunExcused = selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath, root });
  assert.equal(unrunExcused.quarantined[0].name, 'plain b');

 // An EXPIRED row does not excuse -- the run is refused, as everywhere else.
  writeCtmQuarantine(root, [QUARANTINE_ROW({ expires: '2020-01-01' })]);
  writeSummary([{ id: 'p2', file: relative, name: 'plain v2', status: 'failed', retry: 0 }]);
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath, root }),
    /refusing receipt .*plain v2 status=failed/);

 // And an empty ledger refuses the same run: the row is what excuses it, nothing else.
  writeCtmQuarantine(root, []);
  assert.throws(() => selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath, root }),
    /refusing receipt .*status=failed/);
});

// ---------------------------------------------------------------------------
// (b) RERUN PASS: the render lane already reruns a failed case once in isolation
// and writes its flake row before exiting 0. A rerun pass is FLAKY, handled as the unit runners
// handle it: the phase does not fail, the case is listed under `flaky` and is NOT a proof, and
// the lane's own store row is the evidence. A rerun FAILURE stays a real failure (refusal).
// ---------------------------------------------------------------------------
test('a first-attempt failure that passed the lane rerun is FLAKY; a rerun failure stays a red', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  const refused = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts2-'));
  t.after(() => { fs.rmSync(receipts, { recursive: true, force: true }); fs.rmSync(refused, { recursive: true, force: true }); });
  const treeKey = selector.computeTreeKey(root);
  const runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'render-run-')));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const summaryPath = path.join(runDir, 'run-summary.json');
  const spec = SPEC('plain');
  const relative = 'tests/rendering/scenarios/plain.spec.js';
  const expected = [{ id: 'p2', file: relative, name: 'plain v2' }];
  fs.writeFileSync(summaryPath, JSON.stringify({
    expectedCases: expected,
    observedCases: [{ id: 'p2', file: relative, name: 'plain v2', status: 'failed', retry: 0 }],
  }));
  const writeRerun = (row) => {
    fs.mkdirSync(path.join(runDir, 'rerun'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'rerun', 'run-summary.json'), JSON.stringify({ expectedCases: expected, observedCases: [row] }));
  };
 // The lane's own row (`source: 'render-lane-rerun'`), in a private store -- exactly what
 // tools/test-render-lane.js appends before returning 0 for a rerun pass.
  const store = path.join(runDir, 'flake-events.jsonl');
  flakyLedgerLib.appendFlakeEvents(
    flakyLedgerLib.buildLedgerRecords(
      [{ file: relative, test: 'plain v2', at: new Date().toISOString(), attempt: 1, concurrency: 1, tier: 'render', failureText: 'boom' }],
      { project: 'ctm', runId: 'test-run' },
    ).map((row) => ({ ...row, source: 'render-lane-rerun' })),
    { storePath: store },
  );

 // The isolated rerun passed: FLAKY -- the receipt is written, the case is not a proof.
  writeRerun({ id: 'p2', file: relative, name: 'plain v2', status: 'passed', retry: 0 });
  const payload = selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath, storePath: store });
  assert.deepEqual(payload.flaky, ['plain v2']);
  assert.equal(payload.flakeEvidenceMissing, undefined, "the lane's own flake row is the evidence");
  assert.ok(selector.readReceipt(receipts, treeKey, spec), 'a rerun pass still receipts the spec');

 // A flake row that is NOT there is REPORTED, never silently assumed.
  const missing = selector.writeReceiptFromSummary({ dir: receipts, treeKey, spec, runSummary: summaryPath, storePath: path.join(runDir, 'empty.jsonl') });
  assert.deepEqual(missing.flakeEvidenceMissing, ['plain v2']);

 // The rerun failed too: a real failure -- the receipt is refused.
  writeRerun({ id: 'p2', file: relative, name: 'plain v2', status: 'failed', retry: 0 });
  assert.throws(() => selector.writeReceiptFromSummary({ dir: refused, treeKey, spec, runSummary: summaryPath, storePath: store }),
    /refusing receipt .*plain v2 status=failed/);
  assert.equal(selector.readReceipt(refused, treeKey, spec), null);

 // A first-attempt failure with NO rerun at all stays a refusal -- no widened tolerance.
  fs.rmSync(path.join(runDir, 'rerun'), { recursive: true, force: true });
  assert.throws(() => selector.writeReceiptFromSummary({ dir: refused, treeKey, spec, runSummary: summaryPath, storePath: store }),
    /refusing receipt .*status=failed/);
});

test('the CLI prints the documented JSON plan and exits 0', (t) => {
  const root = makeFixture(t);
  stage(root, SPEC('plain'), "require('node:test')('plain v3', () => {});\n");
  const out = execFileSync(process.execPath, [
    binScript('render-edited-select.js', __dirname),
    '--staged', '--json', '--receipts', path.join(os.tmpdir(), 'ctm-render-none'),
  ], { cwd: root, env: { ...process.env, ...gitEnv(root) }, encoding: 'utf8' });
  const plan = JSON.parse(out);
  assert.deepEqual(Object.keys(plan).sort(), ['covered', 'maxSpecs', 'selected', 'treeKey', 'uncovered']);
  assert.deepEqual(plan.selected, [SPEC('plain')]);
  assert.equal(plan.maxSpecs, 3);
  assert.equal(plan.treeKey.length, 64);
});

// ---------------------------------------------------------------------------
// A render run's artifacts live in the run's lifecycle root. tools/test-render-lane.js pins the dev server's
// port/log files there when the caller left them unset, and drops the lifecycle
// root (children.json/supervision.json scratch, server log, port) on a PASS; a FAIL
// keeps it beside the traces. A fake Playwright CLI stands in for the real one
// (injected through runRenderLane's `cli`): like the real one it runs globalSetup
// (writes the port file) and then empties its outputDir, logs the env it was handed
// and whether the port file survived, and writes .last-run.json + run-summary.json.
// ---------------------------------------------------------------------------
const FAKE_PLAYWRIGHT_ARTIFACTS = `
const fs = require('node:fs');
const path = require('node:path');
const out = process.env.CTM_RENDER_OUTPUT_DIR;
const portFile = process.env.CTM_RENDER_PORT_FILE;
if (portFile) { fs.mkdirSync(path.dirname(portFile), { recursive: true }); fs.writeFileSync(portFile, '1'); }
if (out) { fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true }); }
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({
  args: process.argv.slice(2), out: out || null,
  logFile: process.env.CTM_RENDER_LOG_FILE || null,
  portFile: portFile || null,
  portSurvived: !!portFile && fs.existsSync(portFile),
}) + '\\n');
const passed = process.env.FAKE_MODE === 'pass';
const failure = { file: 'scenarios/fake.spec.js', name: 'fake › renders cleanly', status: 'failed', error: 'boom', id: 'full:abc' };
const expected = { id: 'full:abc', file: 'scenarios/fake.spec.js', name: 'fake › renders cleanly', project: 'full' };
const summary = {
  schema: 1, runStatus: passed ? 'passed' : 'failed', finalStatus: passed ? 'passed' : 'failed', observed: 1,
  counts: { passed: passed ? 1 : 0, failed: passed ? 0 : 1, timedOut: 0, interrupted: 0, skipped: 0 },
  unquarantinedFailures: passed ? [] : [failure], quarantinedFailures: 0, reporterErrors: [],
  expectedCases: [expected], observedCases: [{ ...expected, status: passed ? 'passed' : 'failed', retry: 0 }],
};
if (out) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, '.last-run.json'), JSON.stringify({ status: passed ? 'passed' : 'failed', failedTests: passed ? [] : [failure.id] }));
  fs.writeFileSync(path.join(out, 'run-summary.json'), JSON.stringify(summary));
}
process.exit(passed ? 0 : 1);
`;

async function laneRun(t, mode, env = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'render-lane-artifacts-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'fake-playwright.js');
  fs.writeFileSync(cli, FAKE_PLAYWRIGHT_ARTIFACTS);
  const log = path.join(dir, 'invocations.jsonl');
  const lines = [];
  const code = await runRenderLane({
    projectRoot: dir, projects: ['full'], budgetMs: 60000, cli,
    env: { PATH: process.env.PATH, FAKE_MODE: mode, FAKE_LOG: log, ...env },
    write: (s) => lines.push(s), writeErr: (s) => lines.push(s),
  });
  const invocations = fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { code, text: lines.join(''), invocations, dir };
}

test('a passing render lane pins the server log/port inside the lifecycle root and removes it', async (t) => {
  const r = await laneRun(t, 'pass');
  assert.equal(r.code, 0, r.text);
  assert.equal(r.invocations.length, 1, r.text);
  const [call] = r.invocations;
  assert.ok(call.out, 'the lane tells the dev server which dir this run owns');
  const lifecycleRoot = path.dirname(call.out);
  assert.match(path.basename(lifecycleRoot), /^ctm-render-lifecycle-/, lifecycleRoot);
  assert.equal(call.logFile, path.join(lifecycleRoot, 'server.log'), 'the run log defaults into the lifecycle root, not $TMPDIR');
  assert.equal(call.portFile, path.join(lifecycleRoot, 'port'), 'the port file defaults into the lifecycle root, not $TMPDIR');
  assert.equal(call.portSurvived, true, "Playwright emptying its outputDir must not take globalSetup's port file with it");
  assert.equal(fs.existsSync(lifecycleRoot), false, 'a passing lane leaves no lifecycle root behind');
});

test('a failing render lane keeps its lifecycle root and honours a caller-pinned log/port path', async (t) => {
  const pinned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'render-lane-pinned-')));
  t.after(() => fs.rmSync(pinned, { recursive: true, force: true }));
  const r = await laneRun(t, 'fail', {
    CTM_TEST_RERUN_FAILED_ONCE: '0',
    CTM_RENDER_LOG_FILE: path.join(pinned, 'caller.log'),
    CTM_RENDER_PORT_FILE: path.join(pinned, 'caller.port'),
  });
  assert.equal(r.code, 1, r.text);
  const [call] = r.invocations;
  assert.equal(call.logFile, path.join(pinned, 'caller.log'), 'a caller-pinned log path is never overridden');
  assert.equal(call.portFile, path.join(pinned, 'caller.port'), 'a caller-pinned port path is never overridden');
  const lifecycleRoot = path.dirname(call.out);
  t.after(() => fs.rmSync(lifecycleRoot, { recursive: true, force: true }));
  assert.equal(fs.existsSync(lifecycleRoot), true, 'a failing lane keeps its lifecycle root');
  assert.equal(fs.existsSync(path.join(lifecycleRoot, 'supervision.json')), true, 'and the supervision receipt with it');
});

test('--run removes a self-created output dir only when the lane passed, never a caller dir', (t) => {
  const root = makeFixture(t);
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-receipts-'));
  t.after(() => fs.rmSync(receipts, { recursive: true, force: true }));
  const spec = SPEC('plain');
  const relative = 'tests/rendering/scenarios/plain.spec.js';
  const treeKey = selector.computeTreeKey(root);
  const passingSummary = JSON.stringify({
    expectedCases: [{ id: 'p', file: relative, name: 'plain' }],
    observedCases: [{ id: 'p', file: relative, name: 'plain', status: 'passed', retry: 0 }],
  });
  const stubLane = (status) => {
    const calls = [];
    return {
      calls,
      spawnLane(args, options) {
        calls.push({ args, options });
        if (status === 0) {
          fs.mkdirSync(options.env.CTM_RENDER_OUTPUT_DIR, { recursive: true });
          fs.writeFileSync(path.join(options.env.CTM_RENDER_OUTPUT_DIR, 'run-summary.json'), passingSummary);
        }
        return { status };
      },
    };
  };
  const saved = process.env.CTM_RENDER_OUTPUT_DIR;
  try {
 // No caller dir: the wrapper makes its own run dir and takes it back on a pass.
    delete process.env.CTM_RENDER_OUTPUT_DIR;
    const pass = stubLane(0);
    assert.equal(selector.runSpecs(root, { specs: [spec], receipts }, { spawnLane: pass.spawnLane }), 0);
    assert.deepEqual(pass.calls[0].args.slice(0, 3).map((a) => path.basename(a)), ['test-render-lane.js', '--project', 'full']);
    const created = pass.calls[0].options.env.CTM_RENDER_OUTPUT_DIR;
    assert.match(path.basename(created), /^ctm-render-edited-/, created);
    assert.ok(selector.readReceipt(receipts, treeKey, spec), 'the receipt is written before the dir goes');
    assert.equal(fs.existsSync(created), false, 'a passing run leaves no output dir behind');

 // No caller dir, failing lane: kept -- it holds the traces.
    const fail = stubLane(1);
    assert.equal(selector.runSpecs(root, { specs: [spec], receipts }, { spawnLane: fail.spawnLane }), 1);
    const kept = fail.calls[0].options.env.CTM_RENDER_OUTPUT_DIR;
    t.after(() => fs.rmSync(kept, { recursive: true, force: true }));
    assert.equal(fs.existsSync(kept), true, 'a failing run keeps its output dir');

 // A caller dir is never ours to remove, pass or fail.
    const callerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-edited-caller-'));
    t.after(() => fs.rmSync(callerDir, { recursive: true, force: true }));
    process.env.CTM_RENDER_OUTPUT_DIR = callerDir;
    const callerPass = stubLane(0);
    assert.equal(selector.runSpecs(root, { specs: [spec], receipts }, { spawnLane: callerPass.spawnLane }), 0);
    assert.equal(callerPass.calls[0].options.env.CTM_RENDER_OUTPUT_DIR, callerDir);
    assert.equal(fs.existsSync(callerDir), true, 'a caller-provided output dir is never removed');
  } finally {
    if (saved === undefined) delete process.env.CTM_RENDER_OUTPUT_DIR;
    else process.env.CTM_RENDER_OUTPUT_DIR = saved;
  }
});

// ---------------------------------------------------------------------------
// The main-verifier deferral: the ctm-render-edited OVER-BUDGET branch,
// which tools/test-gate.sh now reaches through
// tools/lib-test-gate-summary.sh#report_render_edited_over_budget. The branch is driven
// through that real function -- `source`d with a hand-made $GATE_TMP and a hand-made
// selector JSON -- never re-implemented here (the failure this file pins: the branch
// used to call report_phase_result with wait status 1, so an over-budget AUTHOR commit
// read `producer-result-missing`/INCONCLUSIVE instead of the FAIL).
// ---------------------------------------------------------------------------

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

const OVER_BUDGET_SPECS = ['a', 'b', 'c', 'd'].map((name) => SPEC(name));

// The plan tools/render-edited-select.js --json prints, over the cap: four uncovered specs
// against the selector's own maxSpecs of 3.
function writeOverBudgetPlan(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-over-budget-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planPath = path.join(dir, 'ctm-render-edited.json');
  fs.writeFileSync(planPath, `${JSON.stringify({
    treeKey: 'deadbeef'.repeat(8),
    selected: OVER_BUDGET_SPECS,
    covered: [],
    uncovered: [...OVER_BUDGET_SPECS].reverse(),
    maxSpecs: 3,
  })}\n`);
  return { dir, planPath };
}

// `source` the real summary lib, call the real over-budget branch with that plan, then let
// the real print_gate_summary render the row and exit on the real OVERALL_STATUS.
function runOverBudgetBranch(t, { env = {}, evidenceRoot } = {}) {
  const { dir, planPath } = writeOverBudgetPlan(t);
  const assignments = Object.entries(env)
    .map(([name, value]) => `${name}=${shQuote(value)}`)
    .join('\n    ');
  const script = `
    set -uo pipefail
    GATE_TMP=${shQuote(dir)}
    unset LAND_JOB_KIND LAND_VERIFIER_RENDER_DEFER EVIDENCE_ROOT_OVERRIDE
    source ${shQuote(SUMMARY_LIB)}
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0
    ${evidenceRoot === undefined ? '' : `EVIDENCE_ROOT_OVERRIDE=${shQuote(evidenceRoot)}`}
    ${assignments}
    report_render_edited_over_budget ${shQuote(planPath)}
    echo "OVERALL_STATUS=\${OVERALL_STATUS}"
    echo "STATUSES=\${PHASE_STATUSES[*]}"
    echo "DETAILS=\${PHASE_DETAILS[*]}"
    TOTAL_SECONDS=0
    print_gate_summary
    exit "$OVERALL_STATUS"
  `;
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  result.out = `${result.stdout}${result.stderr}`;
  return { ...result, dir, planPath };
}

function readReceipt(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'render-deferral.json'), 'utf8'));
}

test('an over-budget AUTHOR commit FAILs with the exceed-max detail, never producer-result-missing', (t) => {
  const result = runOverBudgetBranch(t, { env: { LAND_TIP: 'tip-aaa', LAND_BASE: 'base-bbb', LAND_JOB: 'job-ccc' } });
  const out = result.out;
  assert.equal(result.status, 1, out);
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}ctm-render-edited \(exit 1, 0s wall, 4 edited specs exceed max 3\)$/m, out);
  assert.match(result.stdout, /^\[test-gate\] VERDICT: FAIL \(ctm-render-edited\)$/m, out);
 // The mislabel this pins: wait status 1 forced the producer-result-missing branch.
  assert.doesNotMatch(out, /producer-result-missing/, out);
  assert.doesNotMatch(out, /INCONCLUSIVE/, out);
  assert.equal(fs.existsSync(path.join(result.dir, 'render-deferral.json')), false, 'an author commit never defers');
});

test('the verifier lane DEFERS the over-budget set to the nightly render owner, with a receipt', (t) => {
  const result = runOverBudgetBranch(t, {
    env: { LAND_JOB_KIND: 'verifier', LAND_TIP: 'tip-aaa', LAND_BASE: 'base-bbb', LAND_JOB: 'verify-main-tipaaa' },
  });
  const out = result.out;
  assert.equal(result.status, 0, out);
  assert.match(result.stdout, /^\[test-gate\] DEFERRED {2}ctm-render-edited \(DEFERRED: 4 edited specs over the commit budget \(3\) deferred to the nightly render owner; receipt \S+render-deferral\.json\)$/m, out);
  assert.doesNotMatch(out, /VERDICT: FAIL/, out);
  assert.doesNotMatch(out, /INCONCLUSIVE/, out);
  assert.match(result.stdout, /^\[test-gate\] VERDICT: PASS$/m, out);
  assert.match(out, /^OVERALL_STATUS=0$/m, out);
  assert.match(out, /^STATUSES=0$/m, out);
  assert.doesNotMatch(out, /PASS {2}ctm-render-edited/, 'a deferral is never printed as a PASS row');
  assert.doesNotMatch(out, /prove them once/, 'the verifier is not told to prove specs the range owns');
  assert.doesNotMatch(out, /render-edited-select\.js --run/, out);

  const receipt = readReceipt(result.dir);
  assert.equal(receipt.kind, 'render-edited-deferral-v1');
  assert.equal(receipt.owner, 'nightly');
  assert.equal(receipt.tip, 'tip-aaa');
  assert.equal(receipt.base, 'base-bbb');
  assert.equal(receipt.job, 'verify-main-tipaaa');
  assert.equal(receipt.treeKey, 'deadbeef'.repeat(8));
  assert.equal(receipt.maxSpecs, 3);
  assert.deepEqual(receipt.specs, [...OVER_BUDGET_SPECS].sort(), 'the receipt lists every uncovered spec, sorted');
});

test('with --evidence-root the deferral receipt lands in the evidence root, not $GATE_TMP', (t) => {
  const evidenceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-evidence-')));
  t.after(() => fs.rmSync(evidenceRoot, { recursive: true, force: true }));
  const result = runOverBudgetBranch(t, { env: { LAND_JOB_KIND: 'verifier' }, evidenceRoot });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, new RegExp(`receipt ${evidenceRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/render-deferral\\.json`));
  assert.equal(fs.existsSync(path.join(evidenceRoot, 'render-deferral.json')), true);
  assert.equal(fs.existsSync(path.join(result.dir, 'render-deferral.json')), false, '$GATE_TMP holds no second copy');
});

test('LAND_VERIFIER_RENDER_DEFER=0 restores the author FAIL inside the verifier lane', (t) => {
  const result = runOverBudgetBranch(t, {
    env: { LAND_JOB_KIND: 'verifier', LAND_VERIFIER_RENDER_DEFER: '0' },
  });
  assert.equal(result.status, 1, result.out);
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}ctm-render-edited \(exit 1, 0s wall, 4 edited specs exceed max 3\)$/m, result.out);
  assert.doesNotMatch(result.out, /DEFERRED/, result.out);
  assert.equal(fs.existsSync(path.join(result.dir, 'render-deferral.json')), false);
});

test('LAND_JOB_KIND=train keeps the author FAIL', (t) => {
  const result = runOverBudgetBranch(t, { env: { LAND_JOB_KIND: 'train' } });
  assert.equal(result.status, 1, result.out);
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}ctm-render-edited \(exit 1, 0s wall, 4 edited specs exceed max 3\)$/m, result.out);
  assert.doesNotMatch(result.out, /DEFERRED/, result.out);
});

test('print_gate_summary prints DEFERRED, never PASS, for a status-0 deferral row', (t) => {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-report-deferred-'));
  t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));
  const script = `
    set -uo pipefail
    GATE_TMP=${shQuote(gateTmp)}
    source ${shQuote(SUMMARY_LIB)}
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0
    report_phase_deferred ctm-render-edited 'DEFERRED: 260 edited specs over the commit budget (3) deferred to the nightly render owner; receipt /tmp/x/render-deferral.json'
    echo "STATUSES=\${PHASE_STATUSES[*]}  RCS=\$(cat "$GATE_TMP/ctm-render-edited.rc")"
    TOTAL_SECONDS=0
    print_gate_summary
    exit "$OVERALL_STATUS"
  `;
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  const out = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, out);
  assert.match(result.stdout, /^\[test-gate\] DEFERRED {2}ctm-render-edited \(DEFERRED: 260 edited specs/, out);
  assert.match(result.stdout, /^\[test-gate\] DEFERRED {2}ctm-render-edited \(0s wall, DEFERRED: 260 edited specs/m, out);
  assert.doesNotMatch(out, /PASS {2}ctm-render-edited/, out);
  assert.doesNotMatch(out, /INCONCLUSIVE|FAIL/, out);
  assert.match(out, /^\[test-gate\] VERDICT: PASS$/m, out);
  assert.match(out, /^STATUSES=0 {2}RCS=0$/m, out);
});

// runGate's own seam for the gate process is the module-level `train.runShell` (the same
// one packages/ctm/tests/landing-gate-telemetry.test.js drives): stub it, run ONE gate, and
// read the env it was handed. Driven in a child process because this file lives in the repo-root
// `tests/` tree, where a literal `packages/ctm...` path is a tools/layout-literal-lint.js
// failure and a computed one would be an undeclared dynamic require -- the paths are derived from
// the layout table here and handed to the driver as arguments.
const RUN_GATE_DRIVER = `
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const [, gatePath, trainPath, statePath, root, kind] = process.argv;
const gate = require(gatePath);
const train = require(trainPath);
const state = require(statePath);
const extras = [];
train.runShell = async (command, options) => { extras.push(options.extra); return { status: 0, signal: null }; };
train.addTrainWorktree = () => {};
train.removeTrainWorktree = () => ({ removed: true });
train.linkCachePaths = () => [];
(async () => {
  state.ensureDirs(root);
 // The run's own dir must EXIST before the post-run dirt check spawns git in it.
  const dir = path.join(root, 'train');
  fs.mkdirSync(dir, { recursive: true });
  const job = { id: 'job-1', tip: 'tip-1', branch: 'main' };
  if (kind !== 'none') job.kind = kind;
  const result = await gate.runGate({
    cwd: root, dir, config: { gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }], cachePaths: [] },
    job, built: { train: 'train-1', base: 'base-1', tree: 'tree-1' }, token: 'tok', root,
    logFile: path.join(root, 'logs', 'job-1.log'), sourceDir: root,
  });
  process.stdout.write(JSON.stringify({ extras, verdict: result.verdict }) + '\\n');
})().catch((error) => { process.stderr.write(String((error && error.stack) || error) + '\\n'); process.exit(1); });
`;

function runGateDriver(t, kind) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-land-job-kind-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [
    '-e', RUN_GATE_DRIVER,
    ctmLanding('gate.js'), ctmLanding('train.js'), ctmLanding('state.js'), root, kind,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('runGate hands the gate process LAND_JOB_KIND=verifier for the verifier lane, train otherwise', (t) => {
  const verifier = runGateDriver(t, 'verifier');
  assert.equal(verifier.extras.length, 1, JSON.stringify(verifier));
  assert.equal(verifier.extras[0].LAND_JOB_KIND, 'verifier');
  assert.equal(verifier.extras[0].LAND_JOB, 'job-1', 'the existing gate env is untouched');

  const author = runGateDriver(t, 'none');
  assert.equal(author.extras[0].LAND_JOB_KIND, 'train', 'a job with no kind is an author/batch train');

  const batch = runGateDriver(t, 'batch');
  assert.equal(batch.extras[0].LAND_JOB_KIND, 'train', 'only the verifier lane is the verifier');
});

// ---------------------------------------------------------------------------
// (c) AUTO-QUARANTINE, END TO END. The post-merge verifier used to record ONLY the phase
// identity for `ctm-render-edited` ("bisect pending"), because nothing would have honoured a case row.
// (a) is what changes that: a `packages/ctm/tests/quarantine.json` row now excuses a render case.
// This drives the WHOLE chain in a child process (this file lives in the root `tests/` tree, where a
// literal CTM path is a layout-literal-lint failure and a computed require is undeclared): the render
// FAIL log -> `identitiesFromLog` -> `unitsFromFailure` -> `never_block.decide` -> `entriesFor` (the
// ledger row auto-quarantine commits) -> `writeReceiptFromSummary` excusing that row.
// ---------------------------------------------------------------------------
const RENDER_CHAIN_DRIVER = `
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const [, landingDir, ctmRel, binDir, tip, fixId, today, workRoot] = process.argv;
const attribution = require(path.join(landingDir, 'failure-attribution.js'));
const autoQuarantine = require(path.join(landingDir, 'auto-quarantine.js'));
const failureIdentity = require(path.join(landingDir, 'failure-identity.js'));
const neverBlock = require(path.join(landingDir, 'never-block.js'));
const renderEditable = require(path.join(binDir, 'render-edited-select.js'));

const SPEC = 'tests/rendering/scenarios/example-widget-chip.spec.js';
const DESCRIBE = 'example widget-chip';
const TITLE = 'a slow frame shows the chip and no parked card';
const caseRow = '  ✘  1 [full] › ' + SPEC + ':98:3 › ' + DESCRIBE + ' › ' + TITLE + ' (1.1m)';
const summaryRow = '  1) [full] › ' + SPEC + ':98:3 › ' + DESCRIBE + ' › ' + TITLE + ' ';
const log = [
  '[test-gate] >>> ctm-render-edited',
  caseRow,
  '',
  summaryRow,
  '',
  '  1 failed',
  '[render-lane] rerun 1/1: 1 failed case(s) alone (CTM_TEST_RERUN_FAILED_ONCE=0 disables)',
  caseRow,
  '',
  summaryRow,
  '',
  '  1 failed',
  '[render-lane] VERDICT: FAIL (rerun: ' + SPEC + ' failed again)',
  '[test-gate] FAIL  ctm-render-edited (exit 1, 247s wall)',
].join('\\n');

const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
const { units } = attribution.unitsFromFailure(identities, log);
const decision = neverBlock.decide({ units, unattributable: [], sawGatePhase, members: [], pathTouchers: new Map() });
const rows = autoQuarantine.entriesFor({ decision, verifierTip: tip, fixRequestId: fixId, today });

// The NEXT render-edited run, against a fixture CTM tree carrying exactly those rows.
const root = fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'chain-')));
fs.mkdirSync(path.join(root, ctmRel, 'tests'), { recursive: true });
fs.writeFileSync(path.join(root, ctmRel, 'tests', 'quarantine.json'), JSON.stringify({ entries: rows }, null, 2) + '\\n');
const runDir = fs.mkdtempSync(path.join(workRoot, 'chain-run-'));
const name = 'full › ' + DESCRIBE + ' › ' + TITLE;
fs.writeFileSync(path.join(runDir, 'run-summary.json'), JSON.stringify({
  expectedCases: [{ id: 'full:1', file: SPEC, name }],
  observedCases: [{ id: 'full:1', file: SPEC, name, status: 'failed', retry: 0 }],
}));
const receipts = fs.mkdtempSync(path.join(workRoot, 'chain-receipts-'));
const payload = renderEditable.writeReceiptFromSummary({
  dir: receipts, treeKey: 'k'.repeat(64), spec: ctmRel + '/' + SPEC, runSummary: path.join(runDir, 'run-summary.json'), root,
});
process.stdout.write(JSON.stringify({ action: decision.action, rows, quarantined: payload.quarantined, spec: payload.spec }) + '\\n');
`;

function runRenderChain(t) {
  const workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-chain-driver-')));
  t.after(() => fs.rmSync(workRoot, { recursive: true, force: true }));
 // `today` drives autoQuarantine.entriesFor, whose row expires 7 days later; a fixed date would
 // make that row look expired (quarantine-lib treats expires < now as expired) and the chain red.
  const today = new Date().toISOString().slice(0, 10);
  const result = spawnSync(process.execPath, [
    '-e', RENDER_CHAIN_DRIVER,
    ctmLanding(), CTM_DIR, path.dirname(binScript('render-edited-select.js', __dirname)),
    '0000000000000', '1111111111111', today, workRoot,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('a render red becomes a case ledger row that the next render-edited run is excused by', (t) => {
  const chain = runRenderChain(t);
  assert.equal(chain.action, 'quarantine', JSON.stringify(chain));
  assert.equal(chain.rows.length, 1);
 // The row auto-quarantine commits: project-relative file, the case TITLE as `test`.
  assert.deepEqual({ file: chain.rows[0].file, test: chain.rows[0].test },
    { file: 'tests/rendering/scenarios/example-widget-chip.spec.js', test: 'a slow frame shows the chip and no parked card' });
 // (a) is what makes the row work: the next run's receipt lists the case as quarantined, never proven.
  assert.equal(chain.quarantined.length, 1);
  assert.equal(chain.quarantined[0].test, chain.rows[0].test);
  assert.equal(chain.quarantined[0].owner, 'land-verifier');
});

// ---------------------------------------------------------------------------
// SHARDING: a named-spec run above the
// per-invocation cap becomes several sequential invocations (see
// tests/test-render-lane-flake-evidence.test.js). tools/test-render-lane.js hands
// its callers ONE merged run-summary.json -- the shards' case lists concatenated
// (mergeRunSummaries). The verify reads that file through
// tools/render-edited-select.js#writeReceiptFromSummary, so it must accept the
// merged form and must STILL fail closed when a shard's cases never arrived.
// ---------------------------------------------------------------------------
test('a multi-shard merged run-summary feeds the receipt reader, and still fails closed', (t) => {
  const root = makeFixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-shard-receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = SPEC('plain');
  const relative = 'tests/rendering/scenarios/plain.spec.js';
  const treeKey = selector.computeTreeKey(root);
  const shard = (ids) => ({
    schema: 1, runStatus: 'passed', finalStatus: 'passed', observed: ids.length,
    counts: { passed: ids.length, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 },
    unquarantinedFailures: [], quarantinedFailures: 0, reporterErrors: [],
    expectedCases: ids.map((id) => ({ id, file: relative, name: id, project: 'full' })),
    observedCases: ids.map((id) => ({ id, file: relative, name: id, project: 'full', status: 'passed', retry: 0 })),
  });

  const runSummary = path.join(dir, 'run-summary.json');
  const merged = mergeRunSummaries([shard(['p1', 'p2']), shard(['p3'])]);
  assert.equal(merged.expectedCases.length, 3, 'the merged summary carries every shard\'s cases');
  assert.equal(merged.runStatus, 'passed');
  fs.writeFileSync(runSummary, JSON.stringify(merged));
  assert.ok(selector.writeReceiptFromSummary({ dir, treeKey, spec, runSummary, storePath: null }),
    'the merged summary receipts the whole spec across its shards');

 // A red shard in the union: the merged summary still refuses the receipt (fail closed).
  const redShard = {
    ...shard(['p1', 'p2']),
    runStatus: 'failed', finalStatus: 'failed', counts: { passed: 1, failed: 1, timedOut: 0, interrupted: 0, skipped: 0 },
    unquarantinedFailures: [{ id: 'p2', file: relative, name: 'p2', status: 'failed' }],
    observedCases: [
      { id: 'p1', file: relative, name: 'p1', project: 'full', status: 'passed', retry: 0 },
      { id: 'p2', file: relative, name: 'p2', project: 'full', status: 'failed', retry: 0 },
    ],
  };
  const redSummary = path.join(dir, 'red-summary.json');
  fs.writeFileSync(redSummary, JSON.stringify(mergeRunSummaries([redShard, shard(['p3'])])));
  assert.throws(() => selector.writeReceiptFromSummary({ dir, treeKey, spec, runSummary: redSummary, storePath: null }),
    /refusing receipt for .*plain\.spec\.js: p2 status=failed retry=0/,
    'a red shard in the union stays a refusal');
});

