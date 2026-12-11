'use strict';

// Prerequisite suite:
// `--full` alone never builds a plan, so its Node coverage reconciles against an EMPTY
// obligation set (`requiredPlanFiles(null) === []`) and reads COMPLETE. `--certification-baseline`
// is the ONE opt-in that gives a full run a durable, commit-bound required Node inventory.
//
// These cases drive the REAL gate script inside the private Git world of
// tests/helpers/gate-native-counter-fixture.js, so the counters prove which real `node --test`
// bodies ran: exactly-once per owner, zero for a refused run, and the fixture's `coverageOwner`
// (discovered by the planner's inventory but owned by NO lane in a plan-less --full run) really
// executing. Both layouts run every case: the relay owner is the fixture's `coverageOwner` where
// the tree carries ctm-relay, and the shared-storage integration owner is where it does not.
//
// What these cases do NOT prove, by construction: nothing here is a certificate. The render
// phases are non-node stubs, so "the browser obligation was considered and left to the smoke
// phase" is asserted from the PLAN's own rows, never from a Playwright run. Phase obligations,
// policy/toolchain/platform identity and the certificate itself stay open (an
// evidence constraint) and a green run here is not publication approval.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const consumer = require('../../tools/test-plan-consumer');
const planner = require('../../tools/test-plan');
const finalReceipt = require('../../tools/test-gate-final-receipt');
const { makeGateNativeCounterFixture } = require('./gate-native-counter-fixture');

// Entry split: the final record's own refusal/honesty surface lives in its own helper
// (./gate-final-receipt-suite) with its own integration entry,
// tests-integration/test-gate-final-receipt.test.js. The two suites were once registered into
// tests-integration/test-gate-changed-test-repeat.test.js together, which put 13 real-gate runs
// under ONE 300 s per-file bound and reported TIER TIMEOUT under load; each suite now has its own
// entry and its own budget. This file stays the plan/coverage contract.

const REPORT_PREFIX = '[test-gate] node coverage report: ';
const FINAL_RECEIPT_PREFIX = '[test-gate] final receipt: ';
const sha256 = (bytes) => require('node:crypto').createHash('sha256').update(bytes).digest('hex');

function readJson(file, label) {
  assert.equal(typeof file, 'string', `${label}: expected an explicit artifact path`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function assertJoined(result, label) {
  assert.equal(result.errorCode, null, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.ok(Number.isSafeInteger(result.status), `${label}: numeric exit status`);
  assert.equal(result.joined, true, `${label}: joined child close`);
}

function reportPathFrom(result, label) {
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith(REPORT_PREFIX));
  assert.equal(lines.length, 1, `${label}: exactly one anchored node coverage report path (stderr tail: ${result.stderr.slice(-1200)})`);
  const reportPath = lines[0].slice(REPORT_PREFIX.length);
  assert.ok(path.isAbsolute(reportPath), `${label}: report path is absolute`);
  return reportPath;
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

const zeroCounters = (world) => Object.fromEntries(world.counterIds.map((id) => [id, 0]));
const oneOfEach = (world, omitted = []) => {
  const omittedSet = new Set(omitted);
  return Object.fromEntries(world.counterIds.map((id) => [id, omittedSet.has(id) ? 0 : 1]));
};

function plannerBaseline(world, extraArgs) {
  return execFileSync(process.execPath, [
    path.join(world.binDir, 'test-plan.js'), '--root', world.repoRoot, '--mode', 'baseline', ...extraArgs, '--json',
  ], { cwd: world.repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function refusal(error, pattern, label) {
  assert.ok(error instanceof Error, `${label}: expected a refused subprocess`);
  assert.notEqual(error.status, 0, `${label}: nonzero exit`);
  assert.match(String(error.stderr || ''), pattern, `${label}: refusal message`);
  return true;
}

function registerCertificationBaselineCases(test) {
  test('gate baseline plan: rebuilding another checkout uses that candidate project table', (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: true });
    const expected = JSON.parse(plannerBaseline(world, ['--target', world.headOid]));
    const rebuilt = planner.buildBaselinePlan({ root: world.repoRoot, target: world.headOid });
    for (const field of ['snapshot', 'dispositions', 'selectedByProject', 'inventorySizes', 'inventories']) {
      assert.deepEqual(rebuilt[field], expected[field], `${field} belongs to the candidate, not the caller checkout`);
    }
    assert.deepEqual(rebuilt.inventories, planner.projectsFor(world.repoRoot));
    world.cleanupSafe = true;
  });

  test('gate baseline plan: a normal --full stays plan-less even under an explicit --evidence-root', async (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: false });
    const result = await world.runGate('full-no-baseline', ['--full', '--no-cache', '--evidence-root', world.evidenceRoot]);
    assertJoined(result, 'full without the opt-in');
    assert.equal(result.status, 0, `full without the opt-in: ${result.stderr.slice(-1200)}`);
    assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
    assert.doesNotMatch(result.stdout, /certification baseline/);
    assert.deepEqual(world.readCounters(), oneOfEach(world, ['createE2e', 'sharedHidden']), 'the plan-less full control runs its own owners only');

    const report = readJson(reportPathFrom(result, 'full without the opt-in'), 'coverage report');
    assert.equal(report.planProvided, false, 'no plan was provided');
    assert.equal(report.planPath, null);
 // The gap the opt-in closes, stated as a fact rather than a claim: an empty obligation set
 // still reconciles COMPLETE.
    assert.deepEqual(report.requiredFiles, []);
    assert.equal(report.coverageStatus, 'COMPLETE');
    assert.equal(fs.readdirSync(world.evidenceRoot).filter((name) => name.startsWith('plan-')).length, 0, 'no plan was persisted for a plan-less full run');
    world.cleanupSafe = true;
  });

  test('gate baseline plan: the opt-in requires every discovered Node owner once, and its evidence outlives the checkout', async (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: true, certificationBaseline: true });
    const headOid = world.headOid;
    const result = await world.runGate('full-certification-baseline', [
      '--full', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot,
    ]);
    assertJoined(result, 'certification baseline');
    assert.equal(result.status, 0, `certification baseline: ${result.stderr.slice(-2000)}\n${result.stdout.slice(-2000)}`);
    assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
    assert.match(result.stdout, /\[test-gate\] certification baseline plan: /);

 // Exactly once per owner: twice is a repeated body, zero is a missing owner.
    assert.deepEqual(world.readCounters(), oneOfEach(world), 'every Node owner ran exactly once');
    if (world.layoutHasRelay) {
 // The relay-specific half of the same fact, asserted only where the project really exists:
 // ctm-relay has NO lane in a plan-less --full run, so only the baseline inventory can make
 // its owner run.
      assert.equal(world.readCounters().relayUnit, 1, 'ctm-relay ran: the inventory reaches an owner no plan-less --full lane has');
    }

 // The plan and the report are addressed from the explicit root, never the checkout.
    const reportPath = reportPathFrom(result, 'certification baseline');
    assert.ok(isInside(world.evidenceRoot, reportPath), 'the report lives under the explicit evidence root');
    const report = readJson(reportPath, 'coverage report');
    assert.equal(report.planProvided, true);
    assert.equal(report.coverageStatus, 'COMPLETE');
    assert.deepEqual(report.missingFiles, []);
    assert.ok(isInside(world.evidenceRoot, report.planPath), 'the persisted plan lives under the explicit evidence root');
    const plan = readJson(report.planPath, 'persisted baseline plan');
    assert.equal(plan.snapshot.mode, 'baseline');
    assert.equal(plan.snapshot.base, null);
    assert.equal(plan.snapshot.target, headOid);
    assert.deepEqual(plan.snapshot.includes, ['full-node-inventory']);
    assert.deepEqual(plan.changes, [], 'a baseline has no change set: an empty delta is not an empty inventory');
    assert.deepEqual(plan.uncertainty, []);
    assert.equal(plan.phaseObligations, undefined, 'lint/render obligations are a later receipt profile, never invented here');

    const required = consumer.requiredPlanFiles(plan);
    assert.ok(required.length > 0, 'a baseline plan is never an empty obligation set');
    assert.ok(required.includes(world.coverageOwner.file), `${world.coverageOwner.counterId} is a required Node owner`);
    assert.deepEqual([...report.requiredFiles].sort(), [...required].sort());
    assert.ok(required.every((file) => report.coveredFiles.includes(file)), 'every required owner has a real producer receipt');
    assert.equal(plan.selectedByProject.browser, 0, 'no browser row is counted as Node work');

    const files = plan.dispositions.map((row) => row.file);
    assert.deepEqual(files, [...files].sort(), 'dispositions are sorted');
    assert.equal(new Set(files).size, files.length, 'dispositions are deduped');
    for (const row of plan.dispositions) {
      if (row.project === 'browser') {
        assert.equal(row.disposition, 'not-impacted', `${row.file}: a browser row is never Node work`);
        assert.equal(row.reasons[0].reason, planner.BASELINE_BROWSER_REASON);
      } else {
        assert.equal(row.disposition, 'run', `${row.file}: every non-browser inventory path is required`);
        assert.equal(row.reasons[0].reason, 'full-node-baseline');
      }
    }
    const browserRows = plan.dispositions.filter((row) => row.project === 'browser');
    assert.equal(browserRows.length, 1, 'the fixture world carries one rendering spec');
    assert.equal(browserRows[0].file, world.baselineFiles.renderSpec);
    assert.match(result.stdout, /baseline inventory browser: 1 spec file\(s\) not-impacted/);
 // The smoke phase is the browser owner and never becomes a plan-driven browser selection. A
 // nightly run owns the render lane itself (CTM_NIGHTLY_RENDER_OWNED=1), so the positive smoke
 // marker is asserted only when this gate really ran that lane.
    if (process.env.CTM_NIGHTLY_RENDER_OWNED !== '1') assert.match(result.stdout, /FIXTURE_NON_NODE:ctm-render-smoke\b/);
    assert.doesNotMatch(result.stdout, /FIXTURE_NON_NODE:ctm-render-selected/);

 // Durable evidence: read every receipt from the explicit root after the checkout is gone.
 // Prerequisite: the run also published its durable FINAL RECORD inside the
 // same node-evidence directory, bound to the exact commit, tree, plan and coverage bytes.
    const finalLines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith(FINAL_RECEIPT_PREFIX));
    assert.equal(finalLines.length, 1, 'exactly one anchored final receipt line');
    const finalPath = finalLines[0].slice(FINAL_RECEIPT_PREFIX.length);
    assert.ok(isInside(world.evidenceRoot, path.dirname(finalPath)), 'the record lives under the explicit evidence root');
    const finalRecord = finalReceipt.readFinalReceipt(finalPath);
    assert.equal(finalRecord.oid, headOid);
    assert.equal(finalRecord.tree, report.tree);
    assert.equal(finalRecord.planDigest, sha256(fs.readFileSync(report.planPath)));
    assert.equal(finalRecord.coverageDigest, sha256(fs.readFileSync(reportPath)));
    assert.equal(finalRecord.coverage.requiredFiles, report.requiredFiles.length);
    assert.equal(finalRecord.coverage.missingFiles, 0);
    assert.equal(finalRecord.verdict, 'PASS');

    const receiptPaths = report.invocationDirs
      .filter((directory) => fs.existsSync(path.join(directory, 'completed.json')))
      .map((directory) => readJson(path.join(directory, 'completed.json'), 'producer completion').receiptPath)
      .filter(Boolean);
    assert.ok(receiptPaths.length > 0, 'at least one real producer receipt exists');
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
    assert.equal(fs.existsSync(world.repoRoot), false, 'the checkout is really gone');
    assert.equal(consumer.loadExecutionPlan(report.planPath).snapshot.target, headOid);
    assert.deepEqual(readJson(reportPath, 'coverage report').requiredFiles, report.requiredFiles);
 // The record is readable with its checkout gone: it is a self-contained file, not a pointer.
    assert.equal(finalReceipt.readFinalReceipt(finalPath, finalRecord.digest).digest, finalRecord.digest);
    for (const receiptPath of receiptPaths) {
      const receipt = readJson(receiptPath, 'native producer receipt');
      assert.equal(receipt.planPath, report.planPath, 'every receipt binds the SAME persistent plan');
      assert.equal(receipt.tree, report.tree);
    }
    world.cleanupSafe = true;
  });

  test('gate baseline plan: a dirty tracked tree or an untracked test input is refused before any Node owner runs', async (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: true, certificationBaseline: true });
    const args = ['--full', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot];

    const untracked = path.join(world.repoRoot, 'tests-integration', 'baseline-untracked.test.js');
    fs.mkdirSync(path.dirname(untracked), { recursive: true });
    fs.writeFileSync(untracked, "require('node:test')('untracked', () => {});\n");
    const untrackedRun = await world.runGate('baseline-untracked-input', args);
    assertJoined(untrackedRun, 'untracked test input');
    assert.equal(untrackedRun.status, 3, `an unclean candidate is INCONCLUSIVE: ${untrackedRun.stdout.slice(-600)}`);
    assert.match(untrackedRun.stderr, /VERDICT: INCONCLUSIVE/);
    assert.match(untrackedRun.stderr, /untracked test or executable inputs/);
    assert.deepEqual(world.readCounters(), zeroCounters(world), 'no Node owner ran for a refused candidate');

    fs.rmSync(untracked);
    fs.appendFileSync(path.join(world.repoRoot, world.files.ctmUnit), '\n// mutated after the inventory was planned\n');
    const dirtyRun = await world.runGate('baseline-dirty-tracked', args);
    assertJoined(dirtyRun, 'dirty tracked tree');
    assert.equal(dirtyRun.status, 3, `a mutated tracked tree is INCONCLUSIVE: ${dirtyRun.stdout.slice(-600)}`);
    assert.match(dirtyRun.stderr, /VERDICT: INCONCLUSIVE/);
    assert.match(dirtyRun.stderr, /uncommitted tracked changes/);
    assert.deepEqual(world.readCounters(), zeroCounters(world), 'no Node owner ran for a dirty tracked tree');
    world.cleanupSafe = true;
  });

  test('gate baseline plan: a required owner with no producer receipt is never reported COMPLETE', async (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: true, certificationBaseline: true });
 // The lane that carries the fixture's `coverageOwner` is stubbed to exit 0 WITHOUT producing a
 // producer receipt. The run therefore owes that required owner and cannot prove it:
 // reconciliation must fail closed (nonzero, UNKNOWN) instead of shrinking the inventory to what
 // happened to run. The owner is the ONE the plan's remaining-owner projection reaches through
 // its `<project>-selected` lane -- ctm-relay where the tree carries it, the shared-storage
 // integration file where it does not.
    const owner = world.coverageOwner;
    fs.appendFileSync(
      world.phasesFile,
      `${world.phaseCommandVar(owner.phase)}=${world.shQuote(`printf '%s\\n' 'FIXTURE_NON_NODE:${owner.phase}'`)}\n`,
    );
    const result = await world.runGate('baseline-missing-owner-receipt', [
      '--full', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot,
    ]);
    assertJoined(result, 'missing owner receipt');
    assert.notEqual(result.status, 0, `a required owner with no receipt is never a PASS: ${result.stdout.slice(-1200)}`);
    assert.match(result.stdout, /\[test-gate\] VERDICT: (FAIL|INCONCLUSIVE)/);
    assert.equal(world.readCounter(owner.counterId), 0, `the stubbed ${owner.phase} lane really ran no ${owner.counterId} owner`);
 // If a report was produced at all, it must not claim COMPLETE for a set it could not prove.
    const reportLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith(REPORT_PREFIX));
    if (reportLine) assert.notEqual(readJson(reportLine.slice(REPORT_PREFIX.length), 'coverage report').coverageStatus, 'COMPLETE');
    world.cleanupSafe = true;
  });

  test('gate baseline plan: misuse and an unusable target are refused, never silently downgraded', async (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: true, certificationBaseline: true });
 // Two DISTINCT refusals, each with its own exact message: the flag requires --full, and a
 // diff-scoped lane is refused even when --full is also present. Cases are split so the
 // expectation always names the guard that really fires first.
    const cases = [
 // without --full: the first guard fires
      ['commit without full', ['--commit', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /--certification-baseline requires --full/],
      ['fast without full', ['--fast', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /--certification-baseline requires --full/],
 // with --full: only the diff-scoped lanes are refused
      ['commit with full', ['--commit', '--full', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /legal only as --full alone/],
      ['fast with full', ['--fast', '--full', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /legal only as --full alone/],
      ['changed with full', ['--full', '--changed', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /legal only as --full alone/],
      ['slow with full', ['--full', '--slow', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /legal only as --full alone/],
      ['merged-tree', ['--full', '--merged-tree', 'HEAD', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /cannot run against --merged-tree/],
 // --full is present, so the shared `--print-phases requires --commit or --full` guard does not
 // fire; the certification-baseline block owns its own, clearer
 // guard for this combination, and that is the message this misuse gets.
      ['print-phases', ['--full', '--print-phases', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot], /--certification-baseline cannot be combined with --print-phases/],
 // --full but no explicit durable destination
      ['missing evidence root', ['--full', '--no-cache', '--certification-baseline'], /--certification-baseline requires an explicit --evidence-root/],
    ];
    for (const [label, args, pattern] of cases) {
      const result = await world.runGate(`baseline-misuse-${label.replace(/\W+/g, '-')}`, args);
      assertJoined(result, label);
      assert.equal(result.status, 2, `${label}: a usage error, never a silent downgrade (${result.stdout.slice(-400)})`);
      assert.match(result.stderr, pattern, label);
    }
    assert.deepEqual(world.readCounters(), zeroCounters(world), 'no misuse ran a Node owner');
    assert.equal(fs.readdirSync(world.evidenceRoot).filter((name) => name.startsWith('plan-')).length, 0, 'no misuse persisted a plan');

 // The planner refuses a target that is not the full, nonzero object id of the checkout.
    const headOid = world.headOid;
    assert.throws(() => plannerBaseline(world, ['--target', 'abc123']), (error) => refusal(error, /full, nonzero object id/, 'short target'));
    assert.throws(() => plannerBaseline(world, ['--target', '0'.repeat(40)]), (error) => refusal(error, /full, nonzero object id/, 'zero target'));
    assert.throws(() => plannerBaseline(world, ['--target', 'a'.repeat(40)]), (error) => refusal(error, /is not the checked-out commit/, 'foreign target'));
    assert.throws(() => plannerBaseline(world, []), (error) => refusal(error, /full, nonzero object id/, 'absent target'));
 // Positive control: the same CLI accepts the checkout's own commit, so the refusals above are
 // the candidate check and not a permanently failing invocation.
    const plan = JSON.parse(plannerBaseline(world, ['--target', headOid]));
    assert.equal(plan.snapshot.target, headOid);
    assert.equal(plan.snapshot.mode, 'baseline');
    world.cleanupSafe = true;
  });
}

module.exports = { registerCertificationBaselineCases };
