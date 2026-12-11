'use strict';
// Reviewed changed-test policy: a
// test file the plan's `changes` lists runs its ONE first attempt like any other
// file, and carries the `changedTestValidation` marker so the reason a known
// first-attempt failure is not forgiven is legible in the receipt. The marker is
// failure attribution, not an instruction to execute the file repeatedly -- a
// repeated reliability campaign is tools/deflake.sh's job, not the gate's. Execution
// counts are proved with a deterministic counter-file fixture (no timing race, no
// claim of flakiness): the counter is written outside the repo, and `noCache: true`
// is deliberate so every invocation really spawns the file instead of reporting a
// cache hit.
//
// The four `gate plan execution:` cases at the end run the REAL gate script inside
// tests/helpers/gate-native-counter-fixture.js's private Git world, so the counters
// prove which real `node --test` bodies the real gate/wrapper/broker executed --
// twice is a failure, zero is a missing owner. That fixture replaces exactly THREE
// phase commands with small real native commands (release-contracts,
// test-substrate, shared), each naming two real files through the canonical
// wrapper; the lint and render/browser phases remain non-node stubs. The fixture's
// shared command is its own (no --test-force-exit) and does not qualify
// production's default force-exit glob shape.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runProjectTestFiles, buildUnitBundleEntries, planBundles, changedTestFilesForProject, changedPathsFromPlan } = require('../tools/test-runner-adapter');
const coverageApi = require('../tools/test-gate-coverage');
const consumer = require('../tools/test-plan-consumer');
const schema = require('../tools/test-result-schema');
// The project directories this file names come from the ONE layout table, never from a literal: the
// the export moves packages/ctm/ -> packages/ctm/ and packages/agent/ -> packages/agent/, while
// a bare `memda` token is brand-renamed to `memda` (tools/layout-literal-lint.js).
const { projectDirs } = require('../tools/lib-repo-layout');
const { makeGateNativeCounterFixture } = require('../tests/helpers/gate-native-counter-fixture');
// The strict-base gate world below copies the REAL gate and its libs and
// drives it with its own identity, exactly like tests-integration/test-gate-plan-base.test.js.
const { resolveBinDir, binDirName } = require('../packages/shared/repo-root');
const { acquireStableTempRoot } = require('../tests/helpers/stable-temp-root');
const { sh, gitEnvFor } = require('../tests/helpers/deflake-fixture');

// The landing eventual-progress contract prerequisite: the
// --certification-baseline cases and their final-receipt siblings live in their own helpers AND
// their own integration entries -- tests-integration/test-gate-certification-baseline.test.js and
// tests-integration/test-gate-final-receipt.test.js -- so this file keeps only its own cases. The
// three files once shared one integration entry, and their 13 combined real-gate runs blew the
// tier's single 300 s per-file bound (tools/lib-test-env.js TIER_FILE_TIMEOUT_MS.integration).

const REPO_ROOT = path.resolve(__dirname, '..');
const LAYOUT_DIRS = projectDirs();
const CTM_DIR = LAYOUT_DIRS.ctm;
const AGENT_DIR = LAYOUT_DIRS['memda'];
const INSTALLER_DIR = LAYOUT_DIRS['create-memda'];

let base;
let root;

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// A test that records every execution in a counter file and fails on the
// `failOn`-th one (0 = never).
function counterTest(name, failOn) {
  const counter = path.join(base, `${name}.count`);
  fs.writeFileSync(path.join(root, 'tests', `${name}.test.js`), `const fs = require('node:fs');
const counter = ${JSON.stringify(counter)};
let n = 0; try { n = Number(fs.readFileSync(counter, 'utf8')); } catch { /* expected: first execution */ }
n += 1; fs.writeFileSync(counter, String(n));
require('node:test')('counted', () => { if (n === ${failOn}) throw new Error('fails on execution ${failOn}'); });
`);
  return counter;
}

const executions = (counter) => Number(fs.readFileSync(counter, 'utf8'));

test.before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-test-repeat-'));
  root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
});

test.after(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

// `strict` (optional) writes the plan's SECOND, stricter window (the train since the previous
// verify). Absent it the plan is exactly the earlier shape -- `changes` only -- which is every case
// above and the whole commit-hook/box-gate/nightly population.
async function run(files, changed, strict) {
  const planPath = path.join(base, `plan-${changed.join('_').replace(/\W/g, '')}${strict === undefined ? '' : `-strict${strict.join('_').replace(/\W/g, '')}`}.json`);
  fs.writeFileSync(planPath, JSON.stringify({
    changes: changed.map((to) => ({ status: 'M', to })),
    ...(strict === undefined ? {} : { strictChanges: strict.map((to) => ({ status: 'M', to })) }),
  }));
  const runDir = fs.mkdtempSync(path.join(base, 'run-'));
  const receipt = await runProjectTestFiles({
    noBroker: true, noCache: true, project: 'ctm', projectRoot: root, repoRoot: root, files, concurrency: 2,
    runRoot: path.join(runDir, 'run'), resultPath: path.join(runDir, 'result.json'), timingsPath: path.join(runDir, 'timings.json'),
    flakyLedgerPath: path.join(runDir, 'store.jsonl'), planPath, tree: 'a'.repeat(40), quiet: true,
    baseEnv: { PATH: process.env.PATH, CTM_TEST_QUARANTINE_PATH: path.join(runDir, 'quarantine.json') },
  });
  return { receipt, rows: Object.fromEntries(receipt.result.tests.map((row) => [row.file, row])), store: path.join(runDir, 'store.jsonl') };
}

test('a changed test file runs exactly one attempt, marked changedTestValidation; an unchanged file runs once with no marker', async () => {
  const edited = counterTest('edited', 0);
  const other = counterTest('other', 0);
  const { receipt, rows } = await run(['tests/edited.test.js', 'tests/other.test.js'], ['tests/edited.test.js']);
  assert.equal(receipt.exitCode, 0);
  const editedRow = rows['tests/edited.test.js'];
  assert.equal(editedRow.verdict, 'PASS');
  assert.deepEqual(editedRow.attempts.map((a) => [a.attempt, a.changedTestValidation]), [[1, true]]);
  assert.equal(executions(edited), 1);
  const otherRow = rows['tests/other.test.js'];
  assert.equal(otherRow.verdict, 'PASS');
  assert.equal(otherRow.attempts.length, 1);
  assert.equal(otherRow.attempts[0].changedTestValidation, undefined);
  assert.equal(executions(other), 1);
});

test('a changed file that fails its first attempt is a hard FAIL -- one attempt, no forgiveness rerun, no FLAKY ledger row', async () => {
  const counter = counterTest('failsfirst', 1);
  const { receipt, rows, store } = await run(['tests/failsfirst.test.js'], ['tests/failsfirst.test.js']);
  assert.equal(receipt.exitCode, 1);
  const row = rows['tests/failsfirst.test.js'];
  assert.equal(row.verdict, 'FAIL');
  assert.equal(row.exitCode, 1);
  assert.deepEqual(row.reasons, ['changed test failed on its first attempt']);
  assert.equal(row.attempts.length, 1);
  assert.equal(row.attempts[0].changedTestValidation, true);
  assert.equal(executions(counter), 1, 'a known first-attempt FAIL gets no rerun forgiveness');
  assert.equal(fs.existsSync(store), false, 'a changed-test FAIL is not a FLAKY event');
});

test('the normal gate never runs a passing changed file a second time, so its 2nd-execution failure fixture never fires', async () => {
  const counter = counterTest('passesonce', 2);
  const { receipt, rows } = await run(['tests/passesonce.test.js'], ['tests/passesonce.test.js']);
  assert.equal(receipt.exitCode, 0);
  const row = rows['tests/passesonce.test.js'];
  assert.equal(row.verdict, 'PASS');
  assert.deepEqual(row.reasons, []);
  assert.equal(row.attempts.length, 1);
  assert.equal(row.attempts[0].changedTestValidation, true);
  assert.equal(row.attempts[0].failed.length, 0, 'no failure was ever observed');
  assert.equal(executions(counter), 1, 'the fixture would have failed on execution 2; execution 2 never happened');
});

test('an unchanged file that fails once is still forgiven by its single rerun (FLAKY, as before)', async () => {
  const counter = counterTest('plainflaky', 1);
  const { rows } = await run(['tests/plainflaky.test.js'], []);
  assert.equal(rows['tests/plainflaky.test.js'].verdict, 'FLAKY');
  assert.equal(executions(counter), 2);
});

test('eleven changed test files each run exactly one marked attempt -- no repeat cap, no cap message', async () => {
  const names = Array.from({ length: 11 }, (_, i) => `many${i}`);
  const counters = names.map((name) => counterTest(name, 0));
  const files = names.map((name) => `tests/${name}.test.js`);
  const { rows } = await run(files, files);
  assert.equal(Object.keys(rows).length, 11);
  for (const file of files) {
    const row = rows[file];
    assert.equal(row.verdict, 'PASS', `${file} passed`);
    assert.equal(row.attempts.length, 1, `${file} ran one attempt`);
    assert.equal(row.attempts[0].changedTestValidation, true, `${file} carries the changed marker`);
  }
  assert.deepEqual(counters.map(executions), Array(11).fill(1));
});

test('only a file inside the STRICT window is strict -- a changed file outside it keeps the ordinary rerun', async () => {
  // Both files are in the plan's `changes` (the verifier's plan base is V, which spans the
  // whole repository). Only `insidewindow` is in the strict window -- the train since the previous
  // verify -- so only it carries the no-rerun marker.
  const inside = counterTest('insidewindow', 1);
  const outside = counterTest('outsidewindow', 1);
  const files = ['tests/insidewindow.test.js', 'tests/outsidewindow.test.js'];
  const { receipt, rows } = await run(files, files, ['tests/insidewindow.test.js']);
  assert.equal(receipt.exitCode, 1, 'the strict FAIL still fails the run');
  const insideRow = rows['tests/insidewindow.test.js'];
  assert.equal(insideRow.verdict, 'FAIL');
  assert.deepEqual(insideRow.reasons, ['changed test failed on its first attempt']);
  assert.equal(insideRow.attempts.length, 1, 'a strict file gets no forgiveness rerun');
  assert.equal(insideRow.attempts[0].changedTestValidation, true);
  assert.equal(executions(inside), 1);
  const outsideRow = rows['tests/outsidewindow.test.js'];
  assert.equal(outsideRow.verdict, 'FLAKY', 'outside the strict window the ordinary rerun still applies');
  assert.equal(outsideRow.exitCode, 0);
  assert.equal(executions(outside), 2, 'first attempt failed, the rerun passed');
});

test('an EMPTY strict window is a real answer, not a missing one -- every file keeps the ordinary rerun', async () => {
  const flaky = counterTest('emptystrict', 1);
  const { receipt, rows } = await run(['tests/emptystrict.test.js'], ['tests/emptystrict.test.js'], []);
  assert.equal(receipt.exitCode, 0);
  const row = rows['tests/emptystrict.test.js'];
  assert.equal(row.verdict, 'FLAKY');
  assert.equal(executions(flaky), 2);
});

test('a changed test file is never bundled', () => {
  const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'];
  const planPath = path.join(base, 'plan-bundle.json');
  // Derived (tools/lib-repo-layout.js#projectDirs via NAME_TO_PROJECT): the plan's `to` path and the
  // projectDir argument are one directory, so the prefix a reader strips is the plan's own prefix.
  fs.writeFileSync(planPath, JSON.stringify({ changes: [{ status: 'M', to: `${CTM_DIR}/tests/b.test.js` }] }));
  const entries = buildUnitBundleEntries(files, {
    groupsConfig: { groups: {}, membership: {} }, bundleCount: 1, planPath, projectDir: CTM_DIR,
  });
  const bundled = entries.filter((entry) => entry.bundle).flatMap((entry) => entry.bundle.files);
  assert.ok(!bundled.includes('tests/b.test.js'));
  assert.ok(entries.includes('tests/b.test.js'), 'it stays a plain single');
});

test('a changed Memda unit test file is planned as a single; the CTM prefix is not confused with it', () => {
  // Both directory names come from the ONE layout table (tools/lib-repo-layout.js#projectDirs): the
  // the export moves these projects to packages/agent/ and packages/ctm/ AND brand-renames a
  // bare `memda` token to `memda`, so a literal here would pair a mapped file path with a
  // directory the tree does not have (tools/layout-literal-lint.js).
  const planPath = path.join(base, 'plan-memdae.json');
  fs.writeFileSync(planPath, JSON.stringify({ changes: [
    { status: 'M', to: `${AGENT_DIR}/tests/b.test.js` },
    { status: 'M', to: `${CTM_DIR}/tests/c.test.js` },
  ] }));
  const changed = changedTestFilesForProject(planPath, AGENT_DIR);
  assert.deepEqual([...changed], ['tests/b.test.js']);
  const { bundles, singles } = planBundles(['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'], {
    groupsConfig: { groups: {}, membership: {} }, bundleCount: 1, planPath, projectDir: AGENT_DIR,
  });
  assert.ok(singles.includes('tests/b.test.js'));
  assert.ok(!bundles.flatMap((bundle) => bundle.files).includes('tests/b.test.js'));
});

test('two explicit invocations of a changed file execute it exactly twice, one attempt each -- operator reruns are visible, hidden repeats are not', async () => {
  const counter = counterTest('invokedtwice', 0);
  const first = await run(['tests/invokedtwice.test.js'], ['tests/invokedtwice.test.js']);
  const second = await run(['tests/invokedtwice.test.js'], ['tests/invokedtwice.test.js']);
  assert.equal(first.receipt.exitCode, 0);
  assert.equal(second.receipt.exitCode, 0);
  for (const { rows, store } of [first, second]) {
    const row = rows['tests/invokedtwice.test.js'];
    assert.equal(row.verdict, 'PASS');
    assert.equal(row.attempts.length, 1);
    assert.equal(row.attempts[0].changedTestValidation, true);
    assert.equal(fs.existsSync(store), false);
  }
  assert.equal(executions(counter), 2, 'exactly one execution per invocation');
});

function assertJoinedGate(result, label) {
  assert.equal(result.errorCode, null, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.ok(Number.isSafeInteger(result.status), `${label}: numeric exit status`);
  assert.equal(result.joined, true, `${label}: joined child close`);
}

function assertCounterVector(world, expected, label) {
  assert.deepEqual(world.readCounters(), expected, `${label}: exact native body counter vector`);
}

function expectedCounters(world, omitted = []) {
  const omittedSet = new Set(omitted);
  return Object.fromEntries(world.counterIds.map((id) => [id, omittedSet.has(id) ? 0 : 1]));
}

// Does the gate this fixture world runs own an INSTALLER integration file in the no-plan full mode? The
// answer is the gate's own phase command, never a tools-layout assumption: the installer unit phase runs
// `tests/*.test.js` and, only in a tree whose gate names that tier, `tests-integration/*.test.js`. The
// installer package carries no `tests-integration/` directory in either layout, so this difference is
// invisible in the real trees -- but the fixture writes one, and a gate that globs the unit tier alone runs
// no such owner. The phase is found by the project directory THIS tree spells (tools/lib-repo-layout.js#
// projectDirs, brand-renamed in the export), so no phase name or directory is written here.
//
// The line must be the phase's own `build_node_phase_command` definition, never `project_phase_command`'s
// generic `case` arm: both spell the SAME `$ROOT/<installer dir>` token and `-- node --test`, and in the
// export a project named `installer` (a directory the map re-spells `packages/installer`) sits in a case
// arm ABOVE the real phase, so a bare directory match would read that arm (whose `-- node --test%s` takes
// its file list from a variable) instead of the phase command that enumerates the tiers.
function installerPhaseOwnsIntegration(gateScript) {
  const command = fs.readFileSync(gateScript, 'utf8').split('\n')
    .find((line) => line.includes('build_node_phase_command') && line.includes(`$ROOT/${INSTALLER_DIR}`) && line.includes('-- node --test')) || '';
  return command.includes('tests-integration/*.test.js');
}

function readJson(file, label) {
  assert.equal(typeof file, 'string', `${label}: expected an explicit artifact path`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function verifyNativeCoverage(world, result, { planExpected }) {
  for (const [relativePath, sourcePath] of [
    ['tools/test-gate-coverage.js', require.resolve('../tools/test-gate-coverage')],
    ['tools/test-plan-consumer.js', require.resolve('../tools/test-plan-consumer')],
    ['tools/test-result-schema.js', require.resolve('../tools/test-result-schema')],
  ]) {
    assert.equal(
      Buffer.compare(fs.readFileSync(path.join(world.repoRoot, relativePath)), fs.readFileSync(sourcePath)),
      0,
      `${path.basename(relativePath)} copied bytes match the literal repository module`,
    );
  }
  const reportLines = result.stdout.split(/\r?\n/).filter((entry) => entry.startsWith('[test-gate] node coverage report: '));
  assert.equal(reportLines.length, 1, 'gate emitted exactly one anchored node coverage report path');
  const [line] = reportLines;
  const reportPath = line.slice('[test-gate] node coverage report: '.length);
  assert.ok(path.isAbsolute(reportPath), 'coverage report path is absolute');
  assert.ok(reportPath.startsWith(path.join(world.repoRoot, 'tests', '.results') + path.sep), 'coverage report stays in fixture ignored results');
  const report = readJson(reportPath, 'coverage report');
  assert.equal(report.coverageStatus, 'COMPLETE');
  assert.equal(report.planProvided, planExpected);
  assert.deepEqual(report.missingFiles, []);
  assert.ok(Array.isArray(report.invocationDirs));

  const plan = report.planPath === null ? null : readJson(report.planPath, 'persisted execution plan');
  if (planExpected) assert.ok(plan, 'plan mode points to the real persisted execution plan');
  const required = consumer.requiredPlanFiles(plan);
  assert.deepEqual([...report.requiredFiles].sort(), [...required].sort(), 'report requires the consumer-derived exact plan owners');
  assert.ok(required.every((file) => report.coveredFiles.includes(file)), 'every required owner has actual producer coverage');

  const tree = report.tree;
  assert.match(tree, /^[a-f0-9]{40}$/);
  assert.equal(tree, world.tree, 'coverage report is bound to the private fixture baseline tree');
  const collected = coverageApi.collectGateCoverage({
    invocationDirs: report.invocationDirs,
    repoRoot: world.repoRoot,
    tree,
    planPath: report.planPath,
  });
  assert.deepEqual([...report.coveredFiles].sort(), [...collected.coveredFiles].sort(), 'report coverage is reproducible from explicit invocation records');

  const seen = new Set();
  let sharedHiddenSeen = false;
  for (const directory of report.invocationDirs) {
    const request = readJson(path.join(directory, 'request.json'), 'producer request');
    const started = readJson(path.join(directory, 'started.json'), 'producer start');
    const completed = readJson(path.join(directory, 'completed.json'), 'producer completion');
    assert.equal(request.repoRoot, world.repoRoot);
    assert.equal(request.tree, tree);
    assert.equal(request.planPath, report.planPath);
    assert.equal(started.invocationId, request.invocationId);
    assert.ok(Number.isSafeInteger(started.producerPid) && started.producerPid > 0);
    assert.deepEqual(completed.invocationId, request.invocationId);
    assert.equal(completed.producerPid, started.producerPid);
    if (completed.state === 'empty') {
      assert.deepEqual(started.requestedFiles, []);
      assert.equal(completed.receiptPath, null);
      assert.equal(completed.receiptDigest, null);
      continue;
    }
    assert.equal(completed.state, 'completed');
    const receipt = readJson(completed.receiptPath, 'native producer receipt');
    assert.equal(schema.validateTestResult(receipt).ok, true);
    assert.equal(receipt.verdict, 'PASS');
    assert.equal(receipt.tree, tree);
    assert.equal(receipt.planPath, report.planPath);
    assert.equal(receipt.cachedCount, 0);
    assert.deepEqual(receipt.skips, []);
    assert.deepEqual(receipt.quarantined, []);
    assert.deepEqual(receipt.flaky, []);
    const normalizedReceiptFiles = receipt.tests.map((row) => {
      const absolute = path.resolve(started.projectRoot, row.file);
      const relative = path.relative(world.repoRoot, absolute);
      assert.ok(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
      return relative.split(path.sep).join('/');
    });
    assert.deepEqual([...normalizedReceiptFiles].sort(), [...started.requestedFiles].sort());
    for (let index = 0; index < receipt.tests.length; index += 1) {
      const row = receipt.tests[index];
      const identity = normalizedReceiptFiles[index];
      assert.equal(row.verdict, 'PASS', `${row.file} is a native first-attempt pass`);
      assert.equal(row.attempts.length, 1, `${row.file} has one attempt`);
      assert.equal(row.attempts[0].verdict, 'PASS', `${row.file} first attempt passed`);
      assert.equal(row.attempts[0].outputTruncated, false, `${row.file} output was fully observed`);
      assert.notEqual(row.verdict, 'CACHED');
      if (world.files.createE2e && identity === world.files.createE2e) {
        const attemptResources = row.attempts[0].resources;
        assert.ok(attemptResources.resources.includes('filesystem'), 'the actual create-memda e2e attempt carries filesystem ownership');
        assert.equal(attemptResources.reservation.cpuSlots, 2, 'the actual create-memda e2e attempt records two CPU slots');
        assert.equal(attemptResources.reservation.memoryBytes, 1024 * 1024 * 1024,
          'the actual create-memda e2e attempt records a 1-GiB reservation');
      }
      assert.ok(!seen.has(identity), `${identity} was not duplicated across invocation receipts`);
      seen.add(identity);
      if (identity === world.files.sharedHidden) {
        sharedHiddenSeen = true;
        assert.equal(row.attempts[0].fileTimeoutMs, 300000, 'shared integration proof retains its tier-derived timeout');
      }
    }
  }
  if (Object.hasOwn(world.files, 'sharedHidden') && world.counterIds.includes('sharedHidden')) {
    assert.equal(sharedHiddenSeen, true, 'the hidden shared integration owner has an actual receipt');
  }
  for (const [id, file] of Object.entries(world.files)) {
    if (world.readCounter(id) === 1) assert.ok(seen.has(file), `${file} counter has a corresponding actual receipt row`);
  }
  return { report, plan };
}

// With planner authority ON (the default) only class `infra` makes the shell fall back to
// broad; the fixture's changed runtime-closure-policy.json is class `other`, which the planner now
// decides. The two "shell broad fallback" cases below exist to exercise that fallback path, so they pin
// the legacy class arms (CTM_GATE_PLANNER_AUTHORITY=0), where `other` still widens. The default-mode
// narrowing itself is covered by tests/gate-phase-selection.test.js.
const LEGACY_CLASS_FALLBACK = Object.freeze({ CTM_GATE_PLANNER_AUTHORITY: '0' });

test('gate plan execution: commit shell broad fallback preserves exact native plan coverage', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  world.writeChanges({ server: true, legacy: true, closurePolicy: true });
  const result = await world.runGate('commit-broad', ['--commit', '--no-cache'], LEGACY_CLASS_FALLBACK);
  assertJoinedGate(result, 'commit broad fallback');
  assertCounterVector(world, expectedCounters(world), 'commit broad fallback');
  assert.equal(result.status, 0, `commit broad fallback: ${result.stderr.slice(-1200)}`);
  assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
  assert.match(result.stdout, /shell fallback: broad/);
  assert.doesNotMatch(result.stdout, /planner fallback: broad/);
  const { plan } = verifyNativeCoverage(world, result, { planExpected: true });
  assert.deepEqual(plan.uncertainty, [], 'planner discovery has no uncertainty despite shell class fallback');
  world.cleanupSafe = true;
});

test('gate plan execution: selective commit keeps the full declared owner union', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  world.writeChanges({ server: true, legacy: true });
  const result = await world.runGate('commit-selective', ['--commit', '--no-cache']);
  assertJoinedGate(result, 'selective commit');
  assertCounterVector(world, expectedCounters(world), 'selective commit');
  assert.equal(result.status, 0, `selective commit: ${result.stderr.slice(-1200)}`);
  assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
  assert.doesNotMatch(result.stdout, /shell fallback: broad/);
  const { plan } = verifyNativeCoverage(world, result, { planExpected: true });
  assert.deepEqual(plan.uncertainty, []);
  world.cleanupSafe = true;
});

test('gate plan execution: fast changed broad fallback executes each planned unit owner once', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  world.writeChanges({ server: true, legacy: true, closurePolicy: true });
  const result = await world.runGate('fast-changed-broad', ['--fast', '--changed', '--no-cache'], LEGACY_CLASS_FALLBACK);
  assertJoinedGate(result, 'fast changed broad fallback');
  assertCounterVector(world, expectedCounters(world), 'fast changed broad fallback');
  assert.equal(result.status, 0, `fast changed broad fallback: ${result.stderr.slice(-1200)}`);
  assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
  assert.match(result.stdout, /shell fallback: broad/);
  assert.doesNotMatch(result.stdout, /planner fallback: broad/);
  const { plan } = verifyNativeCoverage(world, result, { planExpected: true });
  assert.deepEqual(plan.uncertainty, []);
  world.cleanupSafe = true;
});

test('gate plan execution: no-plan full control records only actual full-tier fixture owners', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: false });
  // The fixture writes an installer integration owner either way; whether the no-plan full run OWNS it is
  // this tree's gate phase command (installerPhaseOwnsIntegration), so the expected vector is derived from
  // the gate rather than from the tools-layout glob.
  const installerIntegrationOwned = installerPhaseOwnsIntegration(world.gateScript);
  const result = await world.runGate('full-no-plan', ['--full', '--no-cache']);
  assertJoinedGate(result, 'no-plan full');
  assertCounterVector(world, expectedCounters(world, ['createE2e', 'sharedHidden', ...(installerIntegrationOwned ? [] : ['createIntegration'])]), 'no-plan full');
  assert.equal(result.status, 0, `no-plan full: ${result.stderr.slice(-1200)}`);
  assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
  const { report } = verifyNativeCoverage(world, result, { planExpected: false });
  assert.equal(report.planPath, null);
  assert.deepEqual(report.requiredFiles, []);
  assert.equal(world.readCounter('createE2e'), 0, 'the no-plan control does not invent a create-memda e2e owner');
  assert.equal(world.readCounter('createIntegration'), installerIntegrationOwned ? 1 : 0,
    'the no-plan full run owns the installer integration file exactly when this tree\'s installer unit phase names tests-integration/*.test.js');
  assert.equal(world.readCounter('sharedHidden'), 0, 'the no-plan control does not invent shared integration policy');
  world.cleanupSafe = true;
});

test('gate plan execution: a failing nested phase emits ONE bounded diagnostic record and stays a failure', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // A non-empty delta is what puts `privacy` in --commit's selected set at all (tools/test-gate.sh:2000
  // appends it only when the class summary is not "none"), so the world carries one CTM source change.
  world.writeChanges({ server: true });
  // The gate's own `privacy` phase, overridden in the fixture world only: a real non-node command
  // that prints a synthetic stdout marker, then a body far larger than the fixture's stdout cap, then
  // exits 1. No server, no network, no real privacy engine is involved.
  const marker = 'FIXTURE_PRIVACY_MARKER beyond-the-8192-byte-stdout-cap';
  const command = `printf '%s\\n' ${world.shQuote(marker)}; printf '%s' ${world.shQuote('🚀'.repeat(8192))}; exit 1`;
  fs.appendFileSync(world.phasesFile, `PHASE_CMD_privacy=${world.shQuote(command)}\n`);

  // Capture what the fixture hands the OUTER test AND forward it to node's own reporter, so the real
  // record text travels the production path into this run's TAP output as well (the capture alone
  // would prove the emit and its content, not the outer delivery). t.after still registers normally.
  const diagnostics = [];
  const originalDiagnostic = t.diagnostic.bind(t);
  t.diagnostic = (message) => {
    diagnostics.push(String(message));
    originalDiagnostic(message);
  };

  const result = await world.runGate('privacy-failure', ['--commit', '--no-cache', '--fail-fast']);

  assertJoinedGate(result, 'privacy failure');
  assert.equal(result.status, 1, `a failed child phase is a FAILED gate, never an accepted one: ${result.stderr.slice(-600)}`);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /\[test-gate\] VERDICT: FAIL/);
  assert.ok(result.stdout.includes(marker), 'the nested gate really printed the marker and the oversized body');

  assert.equal(diagnostics.length, 1, `exactly one record for one non-clean nested run: ${diagnostics.length} emitted`);
  const record = JSON.parse(diagnostics[0]);
  assert.equal(record.kind, 'nested-gate-failure-v1');
  assert.equal(record.label, 'privacy-failure');
  assert.equal(record.status, 1);
  assert.equal(record.signal, null);
  assert.equal(record.errorCode, null);
  assert.equal(record.joined, true);

  // The tails are the run's own output, clamped ON a code-point boundary and never past the cap; the
  // marker sits more than a cap-length before the end, so truncation is what must have dropped it.
  assert.ok(result.stdout.endsWith(record.stdoutTail), 'stdoutTail is the real end of the nested stdout');
  const stdoutBytes = Buffer.byteLength(record.stdoutTail, 'utf8');
  assert.ok(stdoutBytes <= 8192 && stdoutBytes > 8192 - 4, `stdoutTail is clamped to 8192 bytes: ${stdoutBytes}`);
  assert.ok(!record.stdoutTail.includes(marker), 'the report body beyond the cap is not copied into the record');
  assert.ok(Buffer.byteLength(record.stderrTail, 'utf8') <= 4096);
  assert.doesNotMatch(record.stdoutTail, /\uFFFD/, 'a boundary-safe truncation leaves no replacement character');
  assert.doesNotMatch(record.stderrTail, /\uFFFD/);

  // The gate's own verdict lines travel with the record — the phase's FAIL row and the terminal
  // VERDICT — and the per-line cap holds for each of them.
  assert.ok(record.phaseSummary.some((line) => /^\[test-gate\] FAIL\s+privacy\b/.test(line)), record.phaseSummary.join('\n'));
  assert.ok(record.phaseSummary.some((line) => line.startsWith('[test-gate] VERDICT: FAIL')), record.phaseSummary.join('\n'));
  assert.ok(record.phaseSummary.length <= 16);
  for (const line of record.phaseSummary) assert.ok(Buffer.byteLength(line, 'utf8') <= 512, line);

  world.cleanupSafe = true;
});

// ---------------------------------------------------------------------------
// The strict changed-test window, driven through the REAL gate.
//
// The world is deliberately bare: the gate's own bytes (copied wholesale), one tiny contract, and
// NOTHING ELSE -- no package.json anywhere, so the deps preflight has no install to verify, and
// `--print-phases` stops the run the moment the plan exists (no phase is ever executed). Three
// commits: V (the plan base the verifier passes), S (the tip the PREVIOUS verify completed on) and
// the tip being verified, with one test file edited in each of the last two.
// ---------------------------------------------------------------------------
const REPO_BIN_DIR = binDirName(__dirname);

function makeStrictBaseGateWorld(t) {
  const { root, release } = acquireStableTempRoot('gate-strict-changed-base');
  const repo = fs.realpathSync(root);
  t.after(() => release());
  const gitEnv = gitEnvFor(repo);
  const git = (...args) => sh('git', args, repo, gitEnv).trim();
  const write = (relative, contents) => {
    const target = path.join(repo, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };

  git('init', '-q', '-b', 'main');
  // A fixture commit otherwise spawns a detached `git maintenance run --auto` writer that keeps
  // repacking .git/objects after teardown, racing release() as ENOTEMPTY on .git/objects/info/packs.
  git('config', 'maintenance.auto', 'false');
  git('config', 'gc.auto', '0');
  git('config', 'user.email', 'strict-base-gate@example.test');
  git('config', 'user.name', 'Strict Base Gate Fixture');
  git('config', 'commit.gpgsign', 'false');

  fs.cpSync(resolveBinDir(__dirname, { root: path.resolve(__dirname, '..') }), path.join(repo, REPO_BIN_DIR), { recursive: true });
  fs.chmodSync(path.join(repo, REPO_BIN_DIR, 'test-gate.sh'), 0o755);
  // The planner's own parser (acorn) is resolved from the CTM project directory; node_modules is
  // hoisted to the repository root in a workspaces tree and may sit per package here, so walk up to
  // the nearest ancestor carrying one instead of spelling a package directory (the same rule
  // tests-integration/test-gate-plan-base.test.js uses). ONE link covers every package directory,
  // which is what module resolution reaches from `packages/ctm/`.
  for (let dir = path.resolve(__dirname, '..'); ; dir = path.dirname(dir)) {
    const install = path.join(dir, 'node_modules');
    if (fs.existsSync(install)) { fs.symlinkSync(install, path.join(repo, 'node_modules'), 'dir'); break; }
    if (path.dirname(dir) === dir) break;
  }
  // The gate's own mask library, resolved rather than spelled: `tools/lib/lint-mask.js` reaches `tools/lib/`
  // in the OSS export, and a join segment there carries the bin directory's name.
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
  fs.copyFileSync(require.resolve('../tools/lib/lint-mask.js'), path.join(repo, 'lib', 'lint-mask.js'));
  // The gate's own `tools/` modules reach the shared layout root (packages/shared/repo-root.js) at load time --
  // the export layout suite is the one this run needs before `--print-phases`. The
  // directory name comes from the ONE layout table, never from a literal.
  const sharedDir = LAYOUT_DIRS['shared-storage'] || 'shared';
  fs.mkdirSync(path.join(repo, sharedDir), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, sharedDir, 'repo-root.js'), path.join(repo, sharedDir, 'repo-root.js'));
  // the export layout owner stamp requires packages/shared/platform/procfs at LOAD time
  // and tools/test-gate.sh loads the export layout suite through its
  // `--select` probe before `--print-phases` prints anything, so a world without it crashes the gate
  // with "export-layout selection probe failed". procfs.js requires only node built-ins.
  fs.mkdirSync(path.join(repo, sharedDir, 'platform'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, sharedDir, 'platform', 'procfs.js'), path.join(repo, sharedDir, 'platform', 'procfs.js'));
  // The planner the gate loads for `--print-phases` is the SPLIT entry tools/test-impact-graph.js, whose
  // generated prologue requires `<shared>/module-link` at LOAD time (the whole tools/ dir rides along
  // above, so its parts directory is present). A world without module-link.js dies with MODULE_NOT_FOUND
  // before any phase is printed, which the strict-window cases read as "not a clean gate". The directory
  // name comes from the ONE layout table; module-link.js itself requires only node built-ins.
  fs.copyFileSync(path.join(REPO_ROOT, sharedDir, 'module-link.js'), path.join(repo, sharedDir, 'module-link.js'));

  write('.gitignore', ['/node_modules', '/tests/.results/', `/${CTM_DIR}/tests/.results/`, ''].join('\n'));
  write('tests/dynamic-requires.json', JSON.stringify({ version: 1, sites: [] }));
  write('tests/test-contracts.json', JSON.stringify({
    version: 1,
    contracts: [{
      id: 'strict-base-fixture',
      component: 'ctm',
      inputs: [`${CTM_DIR}/server.js`],
      tests: [`${CTM_DIR}/tests/one.test.js`, `${CTM_DIR}/tests/two.test.js`],
      lane: 'ctm-unit',
      command: 'inert fixture metadata; never executed',
    }],
  }));
  write(`${CTM_DIR}/server.js`, 'module.exports = {};\n');
  write(`${CTM_DIR}/tests/one.test.js`, "require('node:test')('one', () => {});\n");
  write(`${CTM_DIR}/tests/two.test.js`, "require('node:test')('two', () => {});\n");
  git('add', '-A');
  git('commit', '-qm', 'V: the plan base the verifier measures from');
  const v = git('rev-parse', 'HEAD');

  write(`${CTM_DIR}/tests/two.test.js`, "require('node:test')('two', () => {});\n// S: the previous verify's tip\n");
  git('add', '-A');
  git('commit', '-qm', 'S: the tip the previous verify completed on');
  const s = git('rev-parse', 'HEAD');

  write(`${CTM_DIR}/tests/one.test.js`, "require('node:test')('one', () => {});\n// tip: what THIS run newly sees\n");
  git('add', '-A');
  git('commit', '-qm', 'tip: the tip this run verifies');
  const tip = git('rev-parse', 'HEAD');

  // A commit that is on NO path to the tip: the "previous verify of a different target/rewound
  // branch" shape refuses.
  git('checkout', '-q', '-b', 'elsewhere', v);
  write(`${CTM_DIR}/tests/three.test.js`, "require('node:test')('three', () => {});\n");
  git('add', '-A');
  git('commit', '-qm', 'unrelated tip');
  const unrelated = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');

  return { repo, gitEnv, v, s, tip, unrelated, git };
}

// The gate run the verifier makes, stopped at `--print-phases`: the plan is built, validated and
// persisted, every phase selection decision is printed, and no phase executes.
//
// Every landing/verifier variable tools/test-gate.sh reads off its environment (grep the script for
// LAND_ reads: the train identity, the chained plan base and its include file, the strict changed
// base, and the selection-out sink) is stripped from the inherited environment FIRST. The worlds
// here build their own commit identity, so an ambient value from the post-merge verifier -- which
// exports exactly these to the gate it spawns -- would otherwise leak into a run that sets NO
// landing variable and change what the plan records. A case that wants
// one sets it through `extraEnv`, which is applied last so it still wins.
const LANDING_ENV_KEYS = Object.freeze([
  'LAND_TRAIN', 'LAND_JOB', 'LAND_TOKEN', 'LAND_JOB_KIND', 'LAND_BASE', 'LAND_TIP',
  'LAND_PLAN_BASE', 'LAND_PLAN_INCLUDE_FILE', 'LAND_CHANGED_BASE', 'LAND_SELECTION_OUT',
]);

function runStrictGate(world, label, extraEnv = {}) {
  const args = [
    path.join(world.repo, REPO_BIN_DIR, 'test-gate.sh'),
    '--commit', '--staged-snapshot', '--no-cache', '--print-phases',
    '--root', world.repo, '--plan-base', world.v,
  ];
  const env = { ...process.env, ...world.gitEnv };
  for (const key of LANDING_ENV_KEYS) delete env[key];
  try {
    return { status: 0, out: execFileSync('bash', args, { cwd: world.repo, encoding: 'utf8', env: { ...env, ...extraEnv }, maxBuffer: 64 * 1024 * 1024 }) };
  } catch (error) {
    return { status: error.status ?? 1, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

// The ONE plan the run persisted: read from the tree the gate really planned.
function persistedPlan(world) {
  const dir = path.join(world.repo, 'tests', '.results');
  const plans = fs.readdirSync(dir).filter((name) => name.startsWith('plan-') && name.endsWith('.json'));
  assert.equal(plans.length, 1, `exactly one persisted plan: ${plans.join(', ')}`);
  return JSON.parse(fs.readFileSync(path.join(dir, plans[0]), 'utf8'));
}

test('LAND_CHANGED_BASE adds a strict window the runner marks from, and changes nothing else', (t) => {
  const world = makeStrictBaseGateWorld(t);
  // The verifier's plan base is V; the strict base is the tip the previous verify completed on.
  const strict = runStrictGate(world, 'strict', { LAND_CHANGED_BASE: world.s });
  assert.equal(strict.status, 0, `the strict run is a clean gate: ${strict.out.slice(-1200)}`);
  // Exactly one line, naming both bases (12-char shas) and the count of strict TEST files.
  const line = strict.out.split('\n').filter((entry) => entry.includes('strict changed base'));
  assert.deepEqual(line, [`[test-gate] strict changed base ${world.s.slice(0, 12)} (plan base ${world.v.slice(0, 12)}): 1 changed test file(s) strict`]);
  const withStrict = persistedPlan(world);
  assert.equal(withStrict.snapshot.changedBase, world.s, 'the resolved strict base travels with the plan');
  assert.equal(withStrict.snapshot.base, world.v, 'the plan base is untouched');
  assert.deepEqual(withStrict.strictChanges, [{ status: 'M', to: `${CTM_DIR}/tests/one.test.js` }]);
  assert.deepEqual(
    withStrict.changes.map((change) => change.to).sort(),
    [`${CTM_DIR}/tests/one.test.js`, `${CTM_DIR}/tests/two.test.js`],
    'selection still measures V..tip',
  );

  // No LAND_CHANGED_BASE, no new keys -- the plan is today's bytes (the volatile
  // planner facts -- plannerMs, the graph cache -- are run facts, never plan content).
  fs.rmSync(path.join(world.repo, 'tests', '.results'), { recursive: true, force: true });
  const plain = runStrictGate(world, 'plain');
  assert.equal(plain.status, 0, `the plain run is a clean gate: ${plain.out.slice(-1200)}`);
  assert.doesNotMatch(plain.out, /strict changed base/, 'unset: no flag, no line');
  const withoutStrict = persistedPlan(world);
  assert.equal(Object.hasOwn(withoutStrict, 'strictChanges'), false, 'unset: no strictChanges key at all');
  assert.equal(Object.hasOwn(withoutStrict.snapshot, 'changedBase'), false, 'unset: no snapshot.changedBase key at all');
  const strip = (plan) => {
    const copy = JSON.parse(JSON.stringify(plan));
    delete copy.plannerMs;
    delete copy.cacheHit;
    delete copy.graph;
    delete copy.strictChanges;
    delete copy.snapshot.changedBase;
    return copy;
  };
  assert.deepEqual(strip(withoutStrict), strip(withStrict), 'changes, classes, dispositions and selection are identical');
});

test('a strict base the repository cannot prove is IGNORED with a printed reason, never guessed', (t) => {
  const world = makeStrictBaseGateWorld(t);
  // A commit on no path to the tip: the previous verify observed a different side of history.
  const unrelated = runStrictGate(world, 'unrelated', { LAND_CHANGED_BASE: world.unrelated });
  assert.equal(unrelated.status, 0, `an ignored strict base is not a gate failure: ${unrelated.out.slice(-800)}`);
  assert.match(unrelated.out, new RegExp(`\\[test-gate\\] strict changed base ignored: ${world.unrelated} is not an ancestor of HEAD`));
  assert.doesNotMatch(unrelated.out, /changed test file\(s\) strict/);
  const plan = persistedPlan(world);
  assert.equal(Object.hasOwn(plan, 'strictChanges'), false, 'an unprovable strict base never reaches the planner');
  assert.equal(Object.hasOwn(plan.snapshot, 'changedBase'), false);

  // A base that does not resolve at all is ignored the same way, and so is one that is not a
  // descendant of the plan base -- neither may silently widen or narrow the window.
  fs.rmSync(path.join(world.repo, 'tests', '.results'), { recursive: true, force: true });
  const missing = runStrictGate(world, 'missing', { LAND_CHANGED_BASE: 'f'.repeat(40) });
  assert.match(missing.out, /\[test-gate\] strict changed base ignored: f{40} does not resolve to a commit/);
  const before = runStrictGate(world, 'plan-base-equal', { LAND_CHANGED_BASE: world.v });
  assert.equal(before.status, 0);
  assert.doesNotMatch(before.out, /strict changed base/, 'equal to the plan base: today\'s window, no line');
});

// The plan's
// `strictChanges` -- the train since the PREVIOUS verify -- is what the runner marks from, and an
// EMPTY strict window is a real answer ("nothing changed in this train"), never "fall back to the
// plan base". This is the single read the marker and the bundle exclusion both go through.
test('changedPathsFromPlan prefers plan.strictChanges (even empty) over plan.changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-window-'));
  const planFile = (name, plan) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(plan));
    return file;
  };
  const changes = [{ status: 'M', to: `${CTM_DIR}/tests/from-plan-base.test.js` }];
  const strict = [{ status: 'M', to: `${CTM_DIR}/tests/from-strict-base.test.js` }];

  assert.deepEqual(
    [...changedPathsFromPlan(planFile('both.json', { changes, strictChanges: strict }))],
    [`${CTM_DIR}/tests/from-strict-base.test.js`],
    'a strict window that exists wins, whatever the plan base says',
  );
  assert.deepEqual(
    [...changedPathsFromPlan(planFile('empty.json', { changes, strictChanges: [] }))],
    [],
    'an empty strict window marks nothing -- it is not a missing window',
  );
  assert.deepEqual(
    [...changedPathsFromPlan(planFile('legacy.json', { changes }))],
    [`${CTM_DIR}/tests/from-plan-base.test.js`],
    'without the key the reader is exactly the earlier `changes` read',
  );
  assert.deepEqual([...changedPathsFromPlan(planFile('no-plan.json', {}))], [], 'no plan, no paths, no throw');
  assert.deepEqual([...changedPathsFromPlan(null)], [], 'no plan path, no paths, no throw');
  // A non-array `strictChanges` is not a strict window: only the array form is honoured (the planner
  // writes an array or nothing at all).
  try {
  assert.deepEqual(
    [...changedPathsFromPlan(planFile('not-an-array.json', { changes, strictChanges: null }))],
    [`${CTM_DIR}/tests/from-plan-base.test.js`],
  );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// The CHAINED plan
// base. The verifier hands the gate M -- the tip the previous GATED verify completed on, which is S in
// this world -- beside the fence V, plus the list of test files M's run named. Both halves are driven
// through the REAL gate, exactly like the strict-window cases above: the shell validation
// (`LAND_PLAN_BASE`) and the planner flag (`LAND_PLAN_INCLUDE_FILE`).
// ---------------------------------------------------------------------------
function writeIncludeFile(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chained-plan-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'plan-include.txt');
  fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(''));
  return file;
}

test('a provable chained plan base IS the planner base; one the repository cannot prove is IGNORED', (t) => {
  const world = makeStrictBaseGateWorld(t);
  // M = S, the tip the previous verify completed on: an ancestor of the tip and a descendant of V.
  const chained = runStrictGate(world, 'chained', { LAND_PLAN_BASE: world.s });
  assert.equal(chained.status, 0, `a chained run is a clean gate: ${chained.out.slice(-1200)}`);
  assert.doesNotMatch(chained.out, /chained plan base ignored/, 'a base the repository can prove is used');
  const plan = persistedPlan(world);
  assert.equal(plan.snapshot.base, world.s, 'the planner measures M..tip');
  assert.deepEqual(plan.changes.map((change) => change.to), [`${CTM_DIR}/tests/one.test.js`],
    'which is exactly the train this run newly sees — not the two commits since V');

  // A commit on no path to the tip: the previous verify observed a different side of history, so the
  // chain is refused with a printed reason and the run plans from V as before.
  fs.rmSync(path.join(world.repo, 'tests', '.results'), { recursive: true, force: true });
  const unrelated = runStrictGate(world, 'chained-unrelated', { LAND_PLAN_BASE: world.unrelated });
  assert.equal(unrelated.status, 0, `an ignored chained base is not a gate failure: ${unrelated.out.slice(-800)}`);
  assert.match(unrelated.out, new RegExp(`\\[test-gate\\] chained plan base ignored: ${world.unrelated} is not an ancestor of HEAD`));
  assert.equal(persistedPlan(world).snapshot.base, world.v, 'an unprovable chain keeps the fence V');

  // …and so is a base that does not resolve at all, or one that does not descend from V.
  fs.rmSync(path.join(world.repo, 'tests', '.results'), { recursive: true, force: true });
  const missing = runStrictGate(world, 'chained-missing', { LAND_PLAN_BASE: 'f'.repeat(40) });
  assert.match(missing.out, /\[test-gate\] chained plan base ignored: f{40} does not resolve to a commit/);
  assert.equal(persistedPlan(world).snapshot.base, world.v);
});

test('--include-file selects the listed test files (reason chain-include) and reports the missing ones', (t) => {
  const world = makeStrictBaseGateWorld(t);
  const MISSING = `${CTM_DIR}/tests/gone.test.js`;
  // `two.test.js` is in the inventory but NOT in M..tip (it was edited AT S), so the include list is
  // the only reason this plan runs it — exactly the case it exists for.
  const includeFile = writeIncludeFile(t, [`${CTM_DIR}/tests/two.test.js`, MISSING]);
  const run = runStrictGate(world, 'include', { LAND_PLAN_BASE: world.s, LAND_PLAN_INCLUDE_FILE: includeFile });
  assert.equal(run.status, 0, `an include list is not a gate failure: ${run.out.slice(-1200)}`);
  const plan = persistedPlan(world);
  assert.equal(plan.snapshot.base, world.s, 'the plan base is still M');
  const two = plan.dispositions.find((row) => row.file === `${CTM_DIR}/tests/two.test.js`);
  assert.equal(two.disposition, 'run', 'a listed test file runs whatever the diff says');
  assert.deepEqual(two.reasons, [{ reason: 'chain-include' }], 'with the reason the design names');
  // A listed path the inventory does not know is REPORTED in uncertainty, never silently dropped.
  assert.deepEqual(
    plan.uncertainty.filter((entry) => entry.reason === 'chain-include-missing'),
    [{ file: MISSING, reason: 'chain-include-missing', fallback: 'component', component: 'ctm' }],
  );

  // A path that is not a file at all is no include list: the plan is the plain M..tip plan.
  fs.rmSync(path.join(world.repo, 'tests', '.results'), { recursive: true, force: true });
  const absent = runStrictGate(world, 'include-absent', { LAND_PLAN_BASE: world.s, LAND_PLAN_INCLUDE_FILE: path.join(world.repo, 'no-such-file.txt') });
  assert.equal(absent.status, 0);
  const absentPlan = persistedPlan(world);
  assert.deepEqual(
    absentPlan.dispositions.filter((row) => (row.reasons || []).some((reason) => reason.reason === 'chain-include')),
    [],
    'an include file that is not there adds nothing',
  );
  assert.doesNotMatch(absent.out, /chained plan base ignored/, 'and the plan base itself was still provable');
});
