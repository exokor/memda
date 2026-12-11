'use strict';
// The resume seam that carries a displaced release-mode run's completed rows
// into a same-revision retry. Every invariant is exercised here at the
// seam the runner actually calls (tools/test-resume-receipt.js), plus the assembled
// receipt's own schema validity.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const resume = require('../tools/test-resume-receipt');
const gateCoverage = require('../tools/test-gate-coverage');
const { binScript } = require('../packages/shared/repo-root');
const { createTestResult, writeTestResultAtomic, validateTestResult } = require('../tools/test-result-schema');


const TREE = 'a'.repeat(40);
const OTHER_TREE = 'b'.repeat(40);
const DIGEST = 'c'.repeat(64);
const LANE = 'root-full';
const FILES = ['a.test.js', 'b.test.js', 'c.test.js'];

function row(file, verdict) {
  return {
    file,
    verdict,
    attempts: [{
      verdict: verdict === 'FAIL' ? 'FAIL' : 'PASS',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 1000,
      records: [],
      stdout: '',
      stderr: '',
    }],
  };
}

function priorReceipt({ rows = [row('a.test.js', 'PASS'), row('b.test.js', 'FAIL')], tree = TREE, lane = LANE, planPath = null, gradingMode = 'release' } = {}) {
  const receipt = createTestResult({
    tree, artifactDigest: DIGEST, lane, phases: [], tests: rows, skips: [], flaky: [],
    quarantined: [], resources: { leases: [] },
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:02.000Z',
    verdict: 'PASS', planPath,
  });
 // Receipts now record the grading mode they were produced under. `gradingMode`
 // is additive (not a RESULT_KEYS entry), so it is attached after createTestResult exactly
 // as the runner attaches it before writeTestResultAtomic.
  if (gradingMode !== null) receipt.gradingMode = gradingMode;
  return receipt;
}

// One prior phase invocation directory: <dir>/started.json + the phase's receipt.
// Two layouts name a file inside the invocation dir, and both keep started.json
// as the receipt's sibling (planResume's own lookup walks up to the nearest started.json):
// * `artifacts` -- <dir>/artifacts/run-1/result.json, the run dir the slot wrapper
// (tools/with-test-slots.js) creates for root-full;
// * `direct` -- <dir>/result.json, the prepared invocation dir itself, where
// project_result_environment binds <PROJECT>_TEST_RESULT_PATH for ctm-full/memda-full.
function priorWorld(t, { startedFiles = FILES, receipt = priorReceipt(), writeStarted = true, layout = 'artifacts' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp194-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const receiptPath = layout === 'direct' ? path.join(dir, 'result.json') : path.join(dir, 'artifacts', 'run-1', 'result.json');
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  writeTestResultAtomic(receipt, receiptPath);
  if (writeStarted) {
    fs.writeFileSync(path.join(dir, 'started.json'), JSON.stringify({ version: 1, invocationId: 'x', producerPid: process.pid, projectRoot: dir, requestedFiles: startedFiles }));
  }
  return { root: dir, receiptPath };
}

// A launcher-shaped admission primary: the partial receipt is attached with
// Object.defineProperty (non-configurable), exactly as tools/test-process-launcher.js does.
function admissionError(receipt, resultPath) {
  const error = new Error('admission expired');
  error.code = 'ADMISSION_EXPIRED';
  Object.defineProperty(error, 'receipt', { value: receipt });
  Object.defineProperty(error, 'resultPath', { value: resultPath });
  return error;
}

function plan(t, overrides = {}) {
  const world = priorWorld(t, overrides.world || {});
  const result = resume.planResume({
    priorReceiptPath: overrides.priorReceiptPath === undefined ? world.receiptPath : overrides.priorReceiptPath,
    requestedFiles: overrides.requestedFiles || FILES,
    projectRoot: overrides.projectRoot || world.root,
    repoRoot: overrides.repoRoot || world.root,
    tree: overrides.tree === undefined ? TREE : overrides.tree,
    lane: overrides.lane === undefined ? LANE : overrides.lane,
    planPath: overrides.planPath === undefined ? null : overrides.planPath,
    mode: overrides.mode === undefined ? 'release' : overrides.mode,
    noCache: overrides.noCache === undefined ? true : overrides.noCache,
  });
  return { result, world };
}

test('full reuse: terminal rows are carried and only the remainder runs', (t) => {
  const { result } = plan(t);
  assert.equal(result.applied, true, result.reason);
  assert.deepEqual(result.reuseRows.map((r) => r.file).sort(), ['a.test.js', 'b.test.js']);
  assert.deepEqual(result.runIndices, [2], 'only c.test.js (no prior row) runs');
 // Each carried row keeps its own original attempt records...
  const carried = result.reuseRows.find((r) => r.file === 'b.test.js');
  assert.equal(carried.verdict, 'FAIL', 'a prior FAIL row is carried as FAIL');
  assert.equal(carried.attempts.length, 1);
 // ...and gains explicit provenance, never a CACHED relabel.
  assert.equal(carried.cached, undefined);
  assert.match(carried.resumedFrom.receiptSha256, /^[a-f0-9]{64}$/);
  assert.equal(carried.resumedFrom.tree, TREE);
});

test('a prior FAIL row is carried, never re-executed', (t) => {
  const { result } = plan(t, { world: { receipt: priorReceipt({ rows: [row('a.test.js', 'PASS'), row('b.test.js', 'FAIL'), row('c.test.js', 'PASS')] }) } });
  assert.equal(result.applied, true, result.reason);
  assert.deepEqual(result.runIndices, [], 'nothing is re-executed when every row is terminal');
  const failed = result.reuseRows.find((r) => r.file === 'b.test.js');
  assert.equal(failed.verdict, 'FAIL');
});

test('an INCONCLUSIVE row is executed, not carried', (t) => {
  const { result } = plan(t, { world: { receipt: priorReceipt({ rows: [row('a.test.js', 'PASS'), row('b.test.js', 'INCONCLUSIVE')] }) } });
  assert.equal(result.applied, true, result.reason);
  assert.deepEqual(result.reuseRows.map((r) => r.file), ['a.test.js']);
  assert.deepEqual(result.runIndices, [1, 2], 'b (inconclusive) and c (never started) run');
});

test('a mismatched tree reuses nothing', (t) => {
  const { result } = plan(t, { tree: OTHER_TREE });
  assert.equal(result.applied, false);
  assert.match(result.reason, /tree/);
  assert.deepEqual(result.runIndices, [0, 1, 2]);
});

test('a mismatched mode, lane, plan or flags reuse nothing', (t) => {
  for (const overrides of [
    { mode: 'development' },
    { noCache: false },
    { lane: 'ctm-full' },
    { planPath: '/tmp/some-plan.json' },
  ]) {
    const { result } = plan(t, overrides);
    assert.equal(result.applied, false, JSON.stringify(overrides));
    assert.deepEqual(result.runIndices, [0, 1, 2], JSON.stringify(overrides));
  }
});

test('a mismatched requested inventory reuses nothing', (t) => {
  const { result } = plan(t, { world: { startedFiles: ['a.test.js', 'b.test.js'] } });
  assert.equal(result.applied, false);
  assert.match(result.reason, /inventory/);
});

// A reusable row is bound to the prior receipt's GRADING mode, which is a
// requirement SEPARATE from the release-SHAPE (resumeMode) signal. A release-graded receipt
// must never be reused by a development-graded run, and vice versa; the release-shape check
// alone would let both through, so this proves the grading binding is real.
test('A prior receipt is reused only under the SAME grading mode as this run', (t) => {
  const attempt = (world, { mode, resumeMode }) => resume.planResume({
    priorReceiptPath: world.receiptPath, requestedFiles: FILES, projectRoot: world.root, repoRoot: world.root,
    tree: TREE, lane: LANE, planPath: null, mode, resumeMode, noCache: true,
  });
 // A release-graded receipt, resumed by a DEVELOPMENT-graded (release-shaped) root phase: refused.
  const releasePrior = priorWorld(t, { receipt: priorReceipt({ gradingMode: 'release' }) });
  const devResume = attempt(releasePrior, { mode: 'development', resumeMode: 'release' });
  assert.equal(devResume.applied, false);
  assert.match(devResume.reason, /grading mode/, devResume.reason);
  assert.deepEqual(devResume.runIndices, [0, 1, 2]);
 // The SAME release receipt still applies to a release-graded run (CTM/Memda: mode only).
  assert.equal(attempt(releasePrior, { mode: 'release' }).applied, true);
 // Vice versa: a development-graded receipt is refused by a release-graded resume...
  const devPrior = priorWorld(t, { receipt: priorReceipt({ gradingMode: 'development' }) });
  assert.equal(attempt(devPrior, { mode: 'release' }).applied, false);
 // ...and applies to the matching development-graded, release-shaped root phase.
  assert.equal(attempt(devPrior, { mode: 'development', resumeMode: 'release' }).applied, true);
});

test('A receipt with no grading-mode field is refused (fail closed)', (t) => {
  const world = priorWorld(t, { receipt: priorReceipt({ gradingMode: null }) });
  const onDisk = JSON.parse(fs.readFileSync(world.receiptPath, 'utf8'));
  assert.equal(Object.hasOwn(onDisk, 'gradingMode'), false, 'the fixture really omits the field on disk');
  const result = resume.planResume({
    priorReceiptPath: world.receiptPath, requestedFiles: FILES, projectRoot: world.root, repoRoot: world.root,
    tree: TREE, lane: LANE, planPath: null, mode: 'release', noCache: true,
  });
  assert.equal(result.applied, false);
  assert.match(result.reason, /grading mode/, result.reason);
  assert.deepEqual(result.runIndices, [0, 1, 2]);
});

// Every real resume starts here, at the FIRST displacement. The launcher
// writes its own partial receipt to resultPath BEFORE the runner's resume seam is reached
// (tools/test-process-launcher.js), so the first attempt is the one that must label it. Its
// carryIntoPartialReceipt call carries NO rows at all -- there is nothing to carry yet -- and only
// names the grading mode. The return value stays null (an ordinary caller observes no merge), while
// the durable partial is stamped, so the NEXT attempt's planResume binds to it instead of failing
// closed on a receipt that records no grading mode and re-running the whole inventory -- exactly the
// waste this guard exists to prevent. The unstamped-partial refusal is asserted first, so this test
// really depends on the stamp rather than on the planResume binding being absent.
test('A first displacement stamps the launcher partial with the grading mode that produced it', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp204-first-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'started.json'),
    JSON.stringify({ version: 1, invocationId: 'x', producerPid: process.pid, projectRoot: dir, requestedFiles: FILES }),
  );
 // One launcher-shaped partial per attempt: only c.test.js completed, verdict INCONCLUSIVE, and NO
 // gradingMode field -- `gradingMode` is the runner's binding, never something the launcher records.
  const writeLauncherPartial = (name) => {
    const outputPath = path.join(dir, 'artifacts', name, 'result.json');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const partial = priorReceipt({ rows: [row('c.test.js', 'PASS')], gradingMode: null });
    partial.verdict = 'INCONCLUSIVE';
    writeTestResultAtomic(partial, outputPath);
    return outputPath;
  };
  const resumeWith = (outputPath, { mode, resumeMode }) => resume.planResume({
    priorReceiptPath: outputPath, requestedFiles: FILES, projectRoot: dir, repoRoot: dir,
    tree: TREE, lane: LANE, planPath: null, mode, resumeMode, noCache: true,
  });

  for (const gradingMode of ['development', 'release']) {
    const outputPath = writeLauncherPartial(`run-${gradingMode}`);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(outputPath, 'utf8')), 'gradingMode'), false, `${gradingMode}: the launcher fixture really omits the field on disk`);
 // Before the seam runs, the next attempt's resume fails closed on the unstamped partial.
    const before = resumeWith(outputPath, { mode: gradingMode, resumeMode: 'release' });
    assert.equal(before.applied, false, `${gradingMode}: an unstamped partial is not resumable`);
    assert.equal(before.reason, 'prior grading mode differs', before.reason);

 // The FIRST displacement: no rows are carried, only the grading mode is stamped.
    const error = admissionError(JSON.parse(fs.readFileSync(outputPath, 'utf8')), outputPath);
    assert.equal(
      resume.carryIntoPartialReceipt({ reuseRows: [], error, outputPath, gradingMode }),
      null,
      `${gradingMode}: a no-rows displacement still reports no merge`,
    );
    assert.equal(JSON.parse(fs.readFileSync(outputPath, 'utf8')).gradingMode, gradingMode, `${gradingMode}: the durable partial is stamped on disk`);
    assert.equal(error.receipt.gradingMode, gradingMode, `${gradingMode}: the in-process receipt object is stamped too`);
    assert.equal(Object.getOwnPropertyDescriptor(error, 'receipt').configurable, false, `${gradingMode}: the launcher's non-configurable receipt is mutated in place, never replaced`);

 // The NEXT attempt now applies under the SAME grading mode. A gated root phase is release-SHAPED
 // (resumeMode 'release') while GRADING in 'development', so `resumeMode` is always sent here.
    const applied = resumeWith(outputPath, { mode: gradingMode, resumeMode: 'release' });
    assert.equal(applied.applied, true, `${gradingMode}: ${applied.reason}`);
    assert.deepEqual(applied.reuseRows.map((r) => r.file), ['c.test.js'], `${gradingMode}: the completed row is carried`);
    assert.deepEqual(applied.runIndices, [0, 1], `${gradingMode}: only the never-completed files run`);
 // ...and the OTHER grading mode refuses it -- with the grading-mode reason, never the shape one.
    const other = gradingMode === 'release' ? 'development' : 'release';
    const refused = resumeWith(outputPath, { mode: other, resumeMode: 'release' });
    assert.equal(refused.applied, false, `${other}: ${refused.reason}`);
    assert.equal(refused.reason, 'prior grading mode differs', refused.reason);
    assert.deepEqual(refused.runIndices, [0, 1, 2], `${other}: nothing is reused`);
  }
});

// The same stamp as production reaches it, through the adapter's
// displaced-run seam itself (tools/test-runner-adapter/parts/02-read-delegated.js#runSuiteWithResume),
// driven with a stub launcher that fails the run the way the real launcher does: it persists the
// partial receipt this attempt completed to resultPath and throws an error carrying `receipt` and
// `resultPath` as NON-configurable properties. The seam must stamp context.mode into that partial and
// rethrow the SAME error (the exit-code mapping reads error.receipt, so identity matters).
test('runSuiteWithResume stamps the displaced partial and rethrows the same primary', async (t) => {
 // runProjectTestFiles has no launcher-injection seam, and a hand-built copy of the merge site would
 // test the copy. The part module is required directly -- the same resolved path the adapter itself
 // loads, so it is the same module instance -- and the seam is exported for this test.
  const { runSuiteWithResume } = require('../tools/test-runner-adapter/parts/02-read-delegated');
  assert.equal(typeof runSuiteWithResume, 'function', 'the displaced-run seam is exported for this test');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp204-seam-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const mode of ['development', 'release']) {
    const outputPath = path.join(dir, `run-${mode}`, 'result.json');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    let thrown = null;
    const launcher = {
      runSuite: async () => {
 // What tools/test-process-launcher.js does before it rethrows: persist the partial this attempt
 // completed (no gradingMode -- that is the runner's binding) and attach it to the primary.
        const partial = priorReceipt({ rows: [row('c.test.js', 'PASS')], gradingMode: null });
        partial.verdict = 'INCONCLUSIVE';
        writeTestResultAtomic(partial, outputPath);
        thrown = admissionError(partial, outputPath);
        throw thrown;
      },
    };
    let caught = null;
    try {
      await runSuiteWithResume({
        launcher,
        runningSpecs: [FILES[0]], // a suite really ran, so the all-carried shortcut must not be taken
        reuseRows: [],
        outputPath,
        context: {
          project: 'ctm', projectRoot: dir, runRoot: dir, laneName: LANE, mode,
          resolvedTree: TREE, artifactDigest: DIGEST, resolvedPlanPath: null,
          absoluteFiles: FILES.map((file) => path.join(dir, file)),
        },
        buildWholeInventoryReceipt: () => { throw new Error('the whole-inventory shortcut must not run when a suite ran'); },
      });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught, thrown, `${mode}: the SAME primary is rethrown, so the exit-code mapping is unchanged`);
    assert.equal(JSON.parse(fs.readFileSync(outputPath, 'utf8')).gradingMode, mode, `${mode}: the displaced partial is stamped with this run's grading mode`);
    assert.equal(thrown.receipt.gradingMode, mode, `${mode}: the attached in-process receipt is stamped too`);
    assert.equal(thrown.receipt.verdict, 'INCONCLUSIVE', `${mode}: the launcher's own verdict rule stands`);
  }
});

// The release-SHAPE requirement (resumeMode) is unchanged and still SEPARATE --
// an ordinary development run (no resume signal) is refused before the grading binding, and a
// release-graded prior receipt resumed into a release-grade run still applies.
test('The release-shape check stays a separate requirement', (t) => {
  const world = priorWorld(t, { receipt: priorReceipt({ gradingMode: 'release' }) });
  const ordinary = resume.planResume({
    priorReceiptPath: world.receiptPath, requestedFiles: FILES, projectRoot: world.root, repoRoot: world.root,
    tree: TREE, lane: LANE, planPath: null, mode: 'development', noCache: true,
  });
  assert.equal(ordinary.applied, false);
  assert.match(ordinary.reason, /release mode/, ordinary.reason);
  const release = resume.planResume({
    priorReceiptPath: world.receiptPath, requestedFiles: FILES, projectRoot: world.root, repoRoot: world.root,
    tree: TREE, lane: LANE, planPath: null, mode: 'release', noCache: true,
  });
  assert.equal(release.applied, true, release.reason);
});

test('a receipt DIRECTLY in the invocation dir, beside its started.json, applies', (t) => {
 // The direct layout: project_result_environment routes ctm-full/memda-full to
 // <invocationDir>/result.json, so the receipt and the started.json planResume needs are
 // siblings in the invocation dir itself -- no artifacts/run-* directory at all.
  const { result, world } = plan(t, { world: { layout: 'direct' } });
  assert.equal(world.receiptPath, path.join(world.root, 'result.json'), 'the fixture writes the direct layout');
  assert.equal(fs.existsSync(path.join(world.root, 'artifacts')), false, 'a direct-layout receipt has no run directory');
  assert.equal(result.applied, true, result.reason);
  assert.deepEqual(result.reuseRows.map((r) => r.file).sort(), ['a.test.js', 'b.test.js']);
  assert.deepEqual(result.runIndices, [2], 'only c.test.js runs');
 // The same receipt with NO started.json sibling is still refused: the layout moves, the
 // sibling requirement does not.
  const orphan = plan(t, { world: { layout: 'direct', writeStarted: false } });
  assert.equal(orphan.result.applied, false);
  assert.match(orphan.result.reason, /start record/);
});

test('tampered or unreadable prior evidence reuses nothing', (t) => {
  const attempt = (receiptPath, root, overrides = {}) => resume.planResume({
    priorReceiptPath: receiptPath, requestedFiles: FILES, projectRoot: root, repoRoot: root,
    tree: TREE, lane: LANE, planPath: null, mode: 'release', noCache: true, ...overrides,
  });
 // invalid JSON
  const bad = priorWorld(t);
  fs.writeFileSync(bad.receiptPath, '{not json');
  assert.equal(attempt(bad.receiptPath, bad.root).applied, false, 'invalid JSON');
 // valid JSON, invalid receipt schema (bad tree)
  const schema = priorWorld(t);
  fs.writeFileSync(schema.receiptPath, JSON.stringify({ ...priorReceipt(), tree: 'nope' }));
  assert.equal(attempt(schema.receiptPath, schema.root).applied, false, 'invalid schema');
 // missing started.json
  const noStarted = priorWorld(t, { writeStarted: false });
  assert.equal(attempt(noStarted.receiptPath, noStarted.root).applied, false, 'missing start record');
 // absent prior receipt path
  assert.equal(attempt(path.join(bad.root, 'missing.json'), bad.root).applied, false, 'absent receipt');
});

test('a receipt with no prior receipt path is an ordinary run (everything runs)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp194-none-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = resume.planResume({
    priorReceiptPath: '', requestedFiles: FILES, projectRoot: dir, repoRoot: dir,
    tree: TREE, lane: LANE, planPath: null, mode: 'release', noCache: true,
  });
  assert.equal(result.applied, false);
  assert.deepEqual(result.runIndices, [0, 1, 2]);
});

test('merge carries the rows into the run result and rebuilds the phases', () => {
  const carried = [{ ...row('a.test.js', 'PASS'), resumedFrom: { tree: TREE } }];
  const result = { tests: [row('c.test.js', 'PASS')], phases: [{ id: 'c.test.js' }] };
  resume.mergeResumeRows(result, carried);
  assert.deepEqual(result.tests.map((r) => r.file), ['a.test.js', 'c.test.js']);
  assert.deepEqual(result.phases.map((p) => p.id), ['a.test.js', 'c.test.js']);
  assert.equal(result.phases[0].verdict, 'PASS');
});

// Build ONE real gate phase invocation (request.json + started.json + completed.json +
// the receipt the completion binds) the way the gate itself does, then reconcile it.
// `rowsFor` names the per-file verdicts the merged receipt must carry.
function reconcileMerged(t, { rowsFor, dropRow = null }) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp194-repo-')));
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp194-ev-')));
  t.after(() => { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(parent, { recursive: true, force: true }); });
  for (const file of FILES) fs.writeFileSync(path.join(repo, file), '// fixture\n');
  const priorDir = path.join(parent, 'prior');
  gateCoverage.prepareGateInvocation(priorDir, { phase: 'root-full', repoRoot: repo, tree: TREE, planPath: null });
  gateCoverage.startGateInvocation(priorDir, { repoRoot: repo, projectRoot: repo, tree: TREE, planPath: null, files: FILES });
  const priorReceiptPath = path.join(priorDir, 'artifacts', 'run-1', 'result.json');
  fs.mkdirSync(path.dirname(priorReceiptPath), { recursive: true });
  writeTestResultAtomic(priorReceipt({ rows: rowsFor.filter(([file]) => file !== 'c.test.js').map(([file, verdict]) => row(file, verdict)) }), priorReceiptPath);

  const currentDir = path.join(parent, 'current');
  gateCoverage.prepareGateInvocation(currentDir, { phase: 'root-full', repoRoot: repo, tree: TREE, planPath: null });
  const handle = gateCoverage.startGateInvocation(currentDir, { repoRoot: repo, projectRoot: repo, tree: TREE, planPath: null, files: FILES });
  const planResult = resume.planResume({
    priorReceiptPath, requestedFiles: FILES, projectRoot: repo, repoRoot: repo,
    tree: TREE, lane: LANE, planPath: null, mode: 'release', noCache: true,
  });
  assert.equal(planResult.applied, true, planResult.reason);
  assert.deepEqual(planResult.runIndices, [2], 'only c.test.js is executed');
  const remainder = createTestResult({
    tree: TREE, artifactDigest: DIGEST, lane: LANE, phases: [], tests: [row('c.test.js', rowsFor[2][1])],
    skips: [], flaky: [], quarantined: [], resources: { leases: [] },
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:03.000Z', verdict: 'PASS', planPath: null,
  });
  resume.mergeResumeRows(remainder, planResult.reuseRows);
  if (dropRow !== null) remainder.tests = remainder.tests.filter((r) => r.file !== dropRow);
  const currentReceiptPath = path.join(currentDir, 'artifacts', 'run-1', 'result.json');
  fs.mkdirSync(path.dirname(currentReceiptPath), { recursive: true });
  writeTestResultAtomic(remainder, currentReceiptPath);
  gateCoverage.completeGateInvocation(handle, { receiptPath: currentReceiptPath });
  const args = { invocationDirs: [currentDir], repoRoot: repo, tree: TREE, planPath: null };
  return { repo, parent, currentDir, merged: remainder, args };
}

test('a merged receipt that omits a requested file fails reconciliation (receipt/request mismatch)', (t) => {
  const { args } = reconcileMerged(t, { rowsFor: [['a.test.js', 'PASS'], ['b.test.js', 'PASS'], ['c.test.js', 'PASS']], dropRow: 'c.test.js' });
  assert.throws(() => gateCoverage.reconcileGateCoverage(args), (error) => {
    assert.equal(gateCoverage.isGateEvidenceError(error), true, String(error));
    return true;
  });
});

test('the merged receipt reconciles with full coverage (required == covered, missing 0)', (t) => {
  const { args, merged } = reconcileMerged(t, { rowsFor: [['a.test.js', 'PASS'], ['b.test.js', 'FAIL'], ['c.test.js', 'PASS']] });
  assert.deepEqual(merged.tests.map((r) => r.file).sort(), [...FILES].sort(), 'one row per requested file');
  const reconciled = gateCoverage.reconcileGateCoverage(args);
  assert.deepEqual([...reconciled.coveredFiles].sort(), [...FILES].sort());
  assert.deepEqual(reconciled.missingFiles, [], 'every requested file is covered');
  assert.equal(reconciled.coveredFiles.length, FILES.length);
});

test('item 2: the plan binds by CONTENT, never by its per-invocation path', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp194-plan-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const empty = { version: 1, changes: [], dispositions: [], uncertainty: [] };
  const changed = { ...empty, dispositions: [{ project: 'root', file: 'tests/a.test.js', disposition: 'run' }] };
  const planA = path.join(dir, 'plan-100-1.json');
  const planB = path.join(dir, 'plan-200-2.json');
  const planC = path.join(dir, 'plan-300-3.json');
  fs.writeFileSync(planA, JSON.stringify(empty));
 // A DIFFERENT file path with the same plan content (the gate's own plan file also carries
 // run-varying bookkeeping such as plannerMs, so bytes are not the identity either).
  fs.writeFileSync(planB, JSON.stringify({ ...empty, plannerMs: 4242 }));
  fs.writeFileSync(planC, JSON.stringify(changed));
  const world = priorWorld(t, { receipt: priorReceipt({ planPath: planA }) });
  const attempt = (planPath) => resume.planResume({
    priorReceiptPath: world.receiptPath, requestedFiles: FILES, projectRoot: world.root, repoRoot: world.root,
    tree: TREE, lane: LANE, planPath, mode: 'release', noCache: true,
  });
  assert.equal(attempt(planB).applied, true, 'a different plan PATH with the same content resumes');
  const refused = attempt(planC);
  assert.equal(refused.applied, false);
  assert.match(refused.reason, /plan content differs/);
 // A plan that cannot be identified is never treated as equal.
  assert.equal(resume.planIdentityDigest(path.join(dir, 'absent.json')), null);
  const recorded = priorWorld(t, { receipt: { ...priorReceipt({ planPath: planA }), planIdentity: resume.planIdentityDigest(planB) } });
  assert.equal(resume.planResume({
    priorReceiptPath: recorded.receiptPath, requestedFiles: FILES, projectRoot: recorded.root, repoRoot: recorded.root,
    tree: TREE, lane: LANE, planPath: planB, mode: 'release', noCache: true,
  }).applied, true, 'a recorded identity is compared as content');
  assert.equal(resume.planResume({
    priorReceiptPath: recorded.receiptPath, requestedFiles: FILES, projectRoot: recorded.root, repoRoot: recorded.root,
    tree: TREE, lane: LANE, planPath: planC, mode: 'release', noCache: true,
  }).applied, false, 'a recorded identity that differs refuses');
});

test('item 2: a receipt whose rows already carry resumedFrom still resumes, keeping the ORIGINAL provenance', (t) => {
  const original = { receiptPath: '/prior/attempt-1/result.json', receiptSha256: 'd'.repeat(64), tree: TREE, lane: LANE };
  const world = priorWorld(t, { receipt: priorReceipt({ rows: [{ ...row('a.test.js', 'PASS'), resumedFrom: { ...original } }] }) });
  const result = resume.planResume({
    priorReceiptPath: world.receiptPath, requestedFiles: FILES, projectRoot: world.root, repoRoot: world.root,
    tree: TREE, lane: LANE, planPath: null, mode: 'release', noCache: true,
  });
  assert.equal(result.applied, true, result.reason);
  const carried = result.reuseRows.find((r) => r.file === 'a.test.js');
  assert.deepEqual(carried.resumedFrom, original, 'the second carrier keeps the first carrier provenance');
  assert.equal(carried.resumedFrom.resumedFrom, undefined, 'provenance never nests');
});

test('item 1: a second displacement merges the carried rows into the partial receipt the launcher left', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp194-partial-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outputPath = path.join(dir, 'artifacts', 'run-2', 'result.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
 // This attempt completed only c.test.js, then hit admission expiry (verdict INCONCLUSIVE).
  const partial = priorReceipt({ rows: [row('c.test.js', 'PASS')] });
  partial.verdict = 'INCONCLUSIVE';
  writeTestResultAtomic(partial, outputPath);
  const error = admissionError(partial, outputPath);
  const carried = [{ ...row('a.test.js', 'PASS'), resumedFrom: { receiptPath: '/p/1/result.json', receiptSha256: 'e'.repeat(64), tree: TREE, lane: LANE } }];

  const merged = resume.carryIntoPartialReceipt({ reuseRows: carried, error, outputPath });
  assert.ok(merged, 'the partial was merged');
  assert.deepEqual([...merged.tests.map((r) => r.file)].sort(), ['a.test.js', 'c.test.js']);
  assert.equal(merged.verdict, 'INCONCLUSIVE', 'no FAIL row was carried, so the launcher verdict stands');
 // error.receipt is a NON-configurable data property, so the merge is observed in place.
  assert.equal(Object.getOwnPropertyDescriptor(error, 'receipt').configurable, false);
  assert.deepEqual(error.receipt.tests.map((r) => r.file).sort(), ['a.test.js', 'c.test.js']);
  const onDisk = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  assert.deepEqual(onDisk.tests.map((r) => r.file).sort(), ['a.test.js', 'c.test.js'], 'the durable partial now carries both attempts');
  assert.equal(onDisk.tests.find((r) => r.file === 'a.test.js').resumedFrom.receiptSha256, 'e'.repeat(64));

 // A carried FAIL keeps the suite red, per the launcher's own rule.
  const output2 = path.join(dir, 'artifacts', 'run-3', 'result.json');
  fs.mkdirSync(path.dirname(output2), { recursive: true });
  const partial2 = priorReceipt({ rows: [row('c.test.js', 'PASS')] });
  partial2.verdict = 'INCONCLUSIVE';
  writeTestResultAtomic(partial2, output2);
  const merged2 = resume.carryIntoPartialReceipt({ reuseRows: [row('b.test.js', 'FAIL')], error: admissionError(partial2, output2), outputPath: output2 });
  assert.equal(merged2.verdict, 'FAIL');

 // No carried rows (an ordinary run) changes nothing.
  assert.equal(resume.carryIntoPartialReceipt({ reuseRows: [], error, outputPath }), null);
 // An unusable partial is left exactly as it was, never a throw.
  assert.equal(resume.carryIntoPartialReceipt({ reuseRows: carried, error: new Error('x'), outputPath: path.join(dir, 'absent.json') }), null);
});

test('the assembled whole-inventory receipt is a valid test result', (t) => {
  const { result } = plan(t, { world: { receipt: priorReceipt({ rows: FILES.map((file) => row(file, 'PASS')) }) } });
  assert.equal(result.applied, true, result.reason);
  assert.deepEqual(result.runIndices, []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp194-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const built = resume.buildResumedResult({
    reuseRows: result.reuseRows, tree: TREE, lane: LANE, planPath: null, planIdentity: 'f'.repeat(64), projectRoot: dir, files: FILES,
  });
  assert.equal(validateTestResult(built).ok, true, JSON.stringify(validateTestResult(built).errors));
  assert.deepEqual(built.tests.map((r) => r.file).sort(), [...FILES].sort());
  assert.equal(built.cachedCount, 0, 'carried rows are never CACHED');
  assert.equal(built.tree, TREE);
  assert.equal(built.planIdentity, 'f'.repeat(64));
  assert.deepEqual(Object.keys(createTestResult({ ...built })).includes('planIdentity'), false, 'planIdentity is additive, not a schema key');
});

// The adapter's gated resume is the one path that cannot be driven from a unit test without a live
// launcher, and it is exactly where a temporal-dead-zone bug hid: the resume plan is bound to the
// resolved lane, so resolving it before `const laneName` makes EVERY gated run throw
// "Cannot access 'laneName' before initialization". Pin the order structurally.
test('the adapter resolves the resume plan AFTER the lane it binds to', () => {
  const partPath = binScript('test-runner-adapter/parts/02-read-delegated.js', __dirname, { root: path.resolve(__dirname, '..') });
  const body = fs.readFileSync(partPath, 'utf8').slice(fs.readFileSync(partPath, 'utf8').indexOf('async function runProjectTestFiles({'));
  const laneAt = body.indexOf('const laneName = lane ||');
  const planAt = body.indexOf('planGateResume({');
  assert.ok(laneAt >= 0, 'the resolved lane is declared inside runProjectTestFiles');
  assert.ok(planAt >= 0, 'the resume plan is resolved inside runProjectTestFiles');
  assert.ok(laneAt < planAt, 'the resume plan must be resolved after laneName, or every gated run trips the temporal dead zone');
});

// A root-adapter phase runs through tools/with-test-slots.js, which calls the
// test-runner adapter IN PROCESS. The wrapper passed no mode, so EVERY gated root phase
// (root-full included) reached the adapter as 'development' and its release-mode resume was
// refused ("resume requires release mode"); the phase then re-ran its whole inventory just to
// reuse what it had already banked. The fix is RESUME-ONLY: the wrapper forwards the release
// signal as `resumeMode` and leaves `mode` at 'development', because `mode` also drives
// GRADING (quarantine -> FAIL, all-SKIPPED -> FAIL, attemptsFor) and a gated root phase is not
// a release run. Prove BOTH halves:
// (1) the wrapper's seam -- a release-mode gate run sends resumeMode 'release' but mode
// 'development'; an ordinary run sends neither override;
// (2) a REAL adapter run that carries a prior row over (resume applied) yet STILL grades a
// quarantined row QUARANTINED -- and the same run in mode 'release' grades it FAIL, so
// grading genuinely keys on `mode` and not on the resume signal.
test('The root wrapper forwards a resume-only release signal; grading stays development', async (t) => {
  const wrapper = require('../tools/with-test-slots');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp201-root-mode-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
 // A `.git` dir makes the wrapper resolve repoRoot === cwd (a root-full phase runs FROM the
 // worktree root), so the prior started.json's relative inventory resolves against the same root.
  fs.mkdirSync(path.join(tmp, '.git'));
  const invocation = path.join(tmp, 'root-full');
  fs.mkdirSync(invocation, { mode: 0o700 });
  const files = ['a.test.js', 'b.test.js'].map((name) => path.join(tmp, name));
  for (const file of files) fs.writeFileSync(file, '// fixture\n');
 // A prior root-full invocation dir: started.json beside its artifacts/run-*/result.json receipt.
  const priorDir = path.join(tmp, 'prior', 'root-full');
  fs.mkdirSync(path.join(priorDir, 'artifacts', 'run-1'), { recursive: true });
  fs.writeFileSync(path.join(priorDir, 'started.json'), JSON.stringify({ version: 1, invocationId: 'p', producerPid: 1, projectRoot: priorDir, requestedFiles: ['a.test.js', 'b.test.js'] }));
  const priorReceiptPath = path.join(priorDir, 'artifacts', 'run-1', 'result.json');
  writeTestResultAtomic(priorReceipt({ rows: [row('a.test.js', 'PASS'), row('b.test.js', 'PASS')], gradingMode: 'development' }), priorReceiptPath);

  const runIn = async (env) => {
    let seen = null;
    await wrapper.runExplicitRootTests({
      opts: { max: null, phase: 'root-full', exclusive: null, slotDir: path.join(tmp, 'slots'), noCache: true, plan: null, gateInvocation: invocation, resumeFrom: priorReceiptPath, command: [] },
      files, phase: 'root-full', cwd: tmp, env,
      runTests: async (options) => { seen = options; return { exitCode: 0 }; },
    });
    return seen;
  };
  const release = await runIn({ ...process.env, CTM_TEST_RELEASE_MODE: '1', MEMDA_TEST_RELEASE_MODE: '1' });
 // Grading stays development: the wrapper no longer sets `mode` at all, so the adapter keeps its
 // own `mode = 'development'` default. Only `resumeMode` carries the release signal.
  assert.equal(release.mode ?? 'development', 'development', 'the wrapper must NOT flip the adapter grading mode for a root phase');
  assert.equal(release.resumeMode, 'release', 'a release-mode gate run forwards the resume-only release signal');
  const development = await runIn({ ...process.env, CTM_TEST_RELEASE_MODE: undefined, MEMDA_TEST_RELEASE_MODE: undefined });
  assert.equal(development.mode ?? 'development', 'development', 'an ordinary run keeps development grading');
  assert.equal(development.resumeMode, undefined, 'an ordinary run sends no resume override');

 // The wrapper forwards BOTH signals to the adapter: the resume-only `resumeMode` AND, via the
 // adapter's own default, the 'development' GRADING mode. The wrapper feeds both to planResume: the
 // development-graded prior receipt applies under the release shape, and a release-graded receipt
 // would be refused by the grading binding (covered by the B tests above).
  const planWith = (gradingMode, resumeMode) => resume.planResume({
    priorReceiptPath: release.resumeFrom, requestedFiles: release.files, projectRoot: release.projectRoot,
    repoRoot: release.repoRoot, tree: TREE, lane: release.lane, planPath: null, mode: gradingMode, resumeMode, noCache: release.noCache,
  });
  const applied = planWith(release.mode ?? 'development', release.resumeMode);
  assert.equal(applied.applied, true, applied.reason);
  assert.deepEqual(applied.reuseRows.map((r) => r.file).sort(), ['a.test.js', 'b.test.js'], 'both completed rows are carried');
  assert.equal(planWith('release', undefined).applied, false, 'a differently graded prior receipt is refused even with a release shape');

 // (2) Functional: a real adapter run, mode 'development' + resumeMode 'release' over a gate
 // invocation. The prior row must be carried AND the quarantined row must stay QUARANTINED.
  const { runProjectTestFiles, resolveTree } = require('../tools/test-runner-adapter');
  const { execFileSync } = require('node:child_process');
  const { EventEmitter } = require('node:events');
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp201-grade-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'wp201', GIT_AUTHOR_EMAIL: 'wp201@example.invalid', GIT_COMMITTER_NAME: 'wp201', GIT_COMMITTER_EMAIL: 'wp201@example.invalid' };
  execFileSync('git', ['init', '-q'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'wp201 fixture'], { cwd: repo, env: gitEnv });
  const tree = resolveTree(repo);
  const testsDir = path.join(repo, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'carried.test.js'), '// carried fixture\n');
  fs.writeFileSync(path.join(testsDir, 'q.test.js'), '// quarantined fixture\n');
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'platform-skips.json'), JSON.stringify({ entries: [] }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [{
    file: 'tests/q.test.js', test: 'q-fails', evidence: 'wp201 A fixture', owner: 'wp201',
    created: '2026-01-01T00:00:00.000Z', expires: '2099-01-01T00:00:00.000Z',
  }] }));
 // Prior phase invocation dir (started.json + artifacts/run-1/result.json), carrying the PASS row.
  const gPriorDir = path.join(repo, 'prior', 'root-full');
  fs.mkdirSync(path.join(gPriorDir, 'artifacts', 'run-1'), { recursive: true });
  fs.writeFileSync(path.join(gPriorDir, 'started.json'), JSON.stringify({ version: 1, invocationId: 'p', producerPid: 1, projectRoot: repo, requestedFiles: ['tests/carried.test.js', 'tests/q.test.js'] }));
  const gPriorReceipt = path.join(gPriorDir, 'artifacts', 'run-1', 'result.json');
  writeTestResultAtomic(priorReceipt({ rows: [row('tests/carried.test.js', 'PASS')], tree, lane: 'root-full', gradingMode: 'development' }), gPriorReceipt);
 // A fake child that FAILS its one record, so the quarantined test is the only override at play.
  const failingChildFactory = () => () => {
    const child = new EventEmitter();
    child.pid = 999999999; child.exitCode = null; child.signalCode = null;
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from([
        'TAP version 13', 'not ok 1 - q-fails', '1..1',
        '# tests 1', '# suites 0', '# pass 0', '# fail 1',
        '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 5.0', '',
      ].join('\n')));
      child.exitCode = 1; child.emit('close', 1, null);
    });
    return child;
  };
  const runGate = async (mode, resumeMode) => {
    const gateInvocation = path.join(repo, `inv-${mode}-${resumeMode || 'none'}`);
    gateCoverage.prepareGateInvocation(gateInvocation, { phase: 'root-full', repoRoot: repo, tree, planPath: null });
    return runProjectTestFiles({
      noBroker: true, project: 'root', projectRoot: repo, repoRoot: repo, lane: 'root-full',
      files: [path.join(testsDir, 'carried.test.js'), path.join(testsDir, 'q.test.js')],
      concurrency: 1, mode, resumeMode, gateInvocation, resumeFrom: gPriorReceipt, noCache: true, attempts: 1,
      runRoot: path.join(repo, `run-${mode}-${resumeMode || 'none'}`),
      resultPath: path.join(repo, `result-${mode}-${resumeMode || 'none'}.json`),
      timingsPath: path.join(repo, `timings-${mode}-${resumeMode || 'none'}.json`),
      streaksPath: path.join(repo, `streaks-${mode}-${resumeMode || 'none'}.json`),
      flakyLedgerPath: path.join(repo, `flaky-${mode}-${resumeMode || 'none'}.jsonl`),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000, processTimeoutMs: 20_250,
      postTestStallGraceMs: 100, reportGraceMs: 100, cancelGraceMs: 100,
      spawnImpl: failingChildFactory(),
      execFileImpl: (file, args, options, callback) => { setImmediate(() => callback(null, '')); return { on: () => {} }; },
      sampleIdleCoresImpl: async () => 8, loadavgImpl: () => [0, 0, 0], quiet: true,
    });
  };
  const dev = await runGate('development', 'release');
  const devCarried = dev.result.tests.find((r) => r.file === 'tests/carried.test.js');
  assert.ok(devCarried && devCarried.resumedFrom, 'the prior row is carried over -- resume applied under resumeMode');
  assert.equal(devCarried.verdict, 'PASS', 'the carried row keeps its banked verdict');
 // The run records the grading mode it produced its receipt under, so a later
 // attempt binds to it.
  assert.equal(dev.result.gradingMode, 'development', 'a development-graded root run records its grading mode');
  const devQ = dev.result.tests.find((r) => r.file === 'tests/q.test.js');
  assert.equal(devQ.verdict, 'QUARANTINED', 'grading stays development: a quarantined row is QUARANTINED, never FAIL');
  const rel = await runGate('release', undefined);
  assert.equal(rel.result.gradingMode, 'release', 'a release-graded run records its grading mode');
  const relQ = rel.result.tests.find((r) => r.file === 'tests/q.test.js');
  assert.equal(relQ.verdict, 'FAIL', 'release grading still fails the quarantined row, so grading keys on `mode`');
});
