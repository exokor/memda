'use strict';
// The landing-queue gate-once merge-delta contract: `--selection-out`.
// Every gate explains itself.
//
// These cases drive the REAL tools/test-gate.sh inside tests/helpers/gate-native-counter-fixture.js's
// private Git world (the same world tests-integration/test-gate-changed-test-repeat.test.js uses --
// real fixture files, real runners, non-node phases stubbed through --phases-file). Nothing here
// touches this checkout's own gate, its queue, or ports 3456/3457.
//
// The flag is exercised with a SYNTHETIC $GATE_TMP. The gate's private tmp
// dir is created by mktemp before --phases-file is sourced, and the sourced file runs in the gate's
// own shell, so appending `GATE_TMP=<dir>` points the whole run at a directory this test prepared.
// The writer must then count exactly the `uncached:` lines in the phase logs it finds there -- and
// `--no-cache` guarantees the real lanes contribute none of their own.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const test = require('node:test');

const { makeGateNativeCounterFixture } = require('../tests/helpers/gate-native-counter-fixture');

const SYNTHETIC_LOG = [
  '[test-suite] --tier all: selected 7 test file(s)',
  '[test-suite] cached: 3',
  '[test-suite] uncached: unknown source authority packages/ctm/lib/foo.js',
  '[test-suite] uncached: unknown source authority packages/agent/lib/bar.js',
  '[test-suite] uncached: undeclared source read packages/ctm/tests/x.test.js:12 (declare with // @test-inputs:)',
  '[test-suite] uncached: undeclared source read packages/ctm/tests/y.test.js:44 (declare with // @test-inputs:)',
  '[test-suite] uncached: declared input not found packages/ctm/tests/z.test.js: *.fixture',
  // adversarial: TAP comment / indented / embedded prefix — must NOT count
  '# [test-suite] --tier unit: selected 999 test file(s)',
  '    [test-suite] --tier unit: selected 999 test file(s)',
  'ok 3 - x[test-suite] --tier unit: selected 999 test file(s)',
  '# [test-suite] cached: 999',
  '      [run-hermetic] cached: 999',
  'not ok 1 - embed[x][run-hermetic] cached: 999',
  '# [run-hermetic] uncached: unknown source authority proj/tests/x.test.js',
  '    [test-suite] uncached: undeclared source read proj/tests/y.test.js',
  'ok 5 - nested [run-hermetic] uncached: declared input not found proj/tests/z.test.js',
  // genuine, previously-unknown reason — must count
  '[run-hermetic] uncached: stale artifact proj/tests/genuine.test.js',
  '',
].join('\n');

const SYNTHETIC_UNCACHED = {
  'unknown source authority': 2,
  'undeclared source read': 2,
  'declared input not found': 1,
  'stale artifact': 1,
};

function readSelection(file) {
  assert.ok(fs.existsSync(file), `expected ${file} to exist`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function verdictForStatus(status) {
  if (status === 0) return 'PASS';
  if (status === 3) return 'INCONCLUSIVE';
  return 'FAIL';
}

// A stable view of the gate's transcript: which phases ran, in which group, with which
// verdict. Wall-clock/cpu/host numbers and render-owner ids are deliberately excluded -- two runs are
// two runs, and only the phase outcome set is claimed to be identical.
function phaseOutcomeLines(stdout) {
  return stdout
    .split('\n')
    .map((line) => {
      const verdict = /^\[test-gate\] (PASS|FAIL|INCONCLUSIVE)\s+(\S+) \(/.exec(line);
      if (verdict) return `${verdict[1]} ${verdict[2]}`;
      return line;
    })
    .filter((line) => /^(\[test-gate\] (>>> |group |--- summary ---|VERDICT:)|(PASS|FAIL|INCONCLUSIVE) )/.test(line))
    .sort();
}

test('validated file accounting ignores synthetic selected/cache log lines', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  const syntheticGateTmp = path.join(world.root, 'synthetic-gate-tmp');
  fs.mkdirSync(syntheticGateTmp, { recursive: true, mode: 0o700 });
  // A phase log for a lane that does NOT run in --fast: it can only be counted because the writer
  // reads the directory, never because it re-derived anything from the run.
  fs.writeFileSync(path.join(syntheticGateTmp, 'ctm-full.log'), SYNTHETIC_LOG, { mode: 0o600 });
  fs.appendFileSync(world.phasesFile, `\nGATE_TMP=${world.shQuote(syntheticGateTmp)}\n`);

  const selectionOut = path.join(world.outputRoot, 'wp0.selection.json');
  const result = await world.runGate('wp0-selection', ['--fast', '--no-cache', '--selection-out', selectionOut]);
  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.ok(result.joined, 'the gate process must be joined (no signal, integer status)');

  const selection = readSelection(selectionOut);
  assert.equal(selection.contract, 1);
  assert.equal(selection.verdict, verdictForStatus(result.status), `verdict must match exit ${result.status}:\n${result.stderr.slice(-1500)}`);
  // --fast with no plan: the planner never widened the change set and the commit lane never ran.
  assert.equal(selection.mode, 'narrow');
  assert.deepEqual(selection.broadReasons, []);
  // A narrow run names no broad rule and no file. The two fields are the same decision seen
  // twice — `broadReasons` in its original shape, `broadRules` per rule and file.
  assert.deepEqual(selection.broadRules, []);
  assert.equal(selection.planBase, null, 'no plan was built, so there is no plan base to name');

  assert.equal(result.status, 0, result.stdout.slice(-3000));
  const bodies = Object.values(world.readCounters()).reduce((sum, count) => sum + count, 0);
  assert.ok(bodies > 0, "real fixture bodies ran");
  assert.equal(selection.files.contract, 2);
  assert.equal(selection.files.unit, 'logical-file');
  assert.equal(selection.files.evidence, 'validated');
  assert.equal(selection.files.covered, bodies);
  assert.equal(selection.files.byVerdict.PASS, bodies);
  assert.equal(selection.files.byVerdict.CACHED, 0);
  assert.equal(selection.files.cacheDecisions.disabled, bodies);
  assert.equal(selection.files.required, null, 'no plan means an unknown required denominator');
  assert.equal(selection.files.missing, null);
  assert.equal(selection.selected, null);
  assert.equal(selection.cached, 0, 'synthetic cache lines cannot add receipt rows');
  assert.equal(selection.executed, null, 'outcomes are not an execution count');
  assert.equal(selection.uncachedEvidence, 'legacy-log');
  assert.deepEqual(selection.uncached, SYNTHETIC_UNCACHED);

  // `phases` is the per-phase verdict/seconds map the summary already prints.
  const phases = Object.entries(selection.phases);
  assert.ok(phases.length > 0, 'the run recorded at least one phase');
  for (const [name, entry] of phases) {
    assert.ok(['PASS', 'FAIL', 'INCONCLUSIVE'].includes(entry.verdict), `${name}: ${JSON.stringify(entry)}`);
    assert.ok(entry.seconds === null || typeof entry.seconds === 'number', `${name}: ${JSON.stringify(entry)}`);
  }
  // …and the phases the gate actually ran are all present.
  for (const name of ['doc-lint', 'ctm-unit']) {
    assert.ok(selection.phases[name], `phase ${name} missing from ${JSON.stringify(Object.keys(selection.phases))}`);
  }
  world.cleanupSafe = true;
});

test('without --selection-out the gate writes no record and reports the same phases', async (t) => {
  // One gate run per world: the fixture's counters fail a body that runs twice, so a single world
  // cannot host two runs. The comparison is therefore between two independent worlds built from the
  // same fixture -- which is exactly the claim: the flag is invisible to the run.
  const withFlagWorld = makeGateNativeCounterFixture(t, { planMode: true });
  const withoutFlagWorld = makeGateNativeCounterFixture(t, { planMode: true });
  const selectionOut = path.join(withFlagWorld.outputRoot, 'wp0-with-flag.selection.json');

  const withFlag = await withFlagWorld.runGate('with-flag', ['--fast', '--no-cache', '--selection-out', selectionOut]);
  assert.equal(withFlag.errorCode, null, `with flag: ${withFlag.errorCode}`);
  assert.ok(fs.existsSync(selectionOut), 'the flag writes the record');
  assert.equal(JSON.parse(fs.readFileSync(selectionOut, 'utf8')).verdict, verdictForStatus(withFlag.status));

  const withoutFlag = await withoutFlagWorld.runGate('without-flag', ['--fast', '--no-cache']);
  assert.equal(withoutFlag.errorCode, null, `without flag: ${withoutFlag.errorCode}`);
  assert.deepEqual(
    fs.readdirSync(withoutFlagWorld.outputRoot).filter((name) => name.endsWith('.selection.json')),
    [],
    'a flag-free run writes no selection record anywhere in its own output root',
  );
  assert.equal(withoutFlag.status, withFlag.status, 'the flag must not change the verdict');
  assert.deepEqual(
    phaseOutcomeLines(withoutFlag.stdout),
    phaseOutcomeLines(withFlag.stdout),
    'the flag must not change which phases ran, or their outcomes',
  );
  assert.deepEqual(withFlagWorld.readCounters(), withoutFlagWorld.readCounters(), 'nor how many bodies ran');
  withFlagWorld.cleanupSafe = true;
  withoutFlagWorld.cleanupSafe = true;
});

test('a fatal path that never reaches a phase still writes its own record', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // The broker bootstrap is the last thing the gate needs before it can run any phase, and its
  // failure exits BEFORE the EXIT trap is installed -- the one class of fatal path that has to write
  // its record inline (tools/test-gate.sh does).
  fs.rmSync(path.join(world.repoRoot, REPO_BIN_DIR, 'test-broker-context.js'), { force: true });
  const selectionOut = path.join(world.outputRoot, 'fatal.selection.json');

  const result = await world.runGate('wp0-fatal', ['--fast', '--no-cache', '--selection-out', selectionOut]);
  assert.equal(result.status, 1, result.stderr.slice(-800));
  assert.match(result.stderr, /missing broker context bootstrap/);

  const selection = readSelection(selectionOut);
  assert.equal(selection.contract, 1);
  assert.equal(selection.verdict, 'FAIL');
  assert.deepEqual(selection.phases, {}, 'no phase ran, so no phase is claimed');
  assert.equal(selection.selected, null);
  assert.equal(selection.cached, null);
  assert.equal(selection.executed, null);
  assert.equal(selection.files.evidence, 'unavailable');
  assert.deepEqual(selection.uncached, {});
  world.cleanupSafe = true;
});

test('an INCONCLUSIVE run says INCONCLUSIVE, in its own verdict and in the phase that degraded', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // The sourced phases file is last-wins, so this replaces the doc-lint stub with a phase that
  // degrades the run (exit 3) without failing it.
  fs.appendFileSync(world.phasesFile, "\nPHASE_CMD_doc_lint='exit 3'\n");
  const selectionOut = path.join(world.outputRoot, 'inconclusive.selection.json');

  const result = await world.runGate('wp0-inconclusive', ['--fast', '--no-cache', '--selection-out', selectionOut]);
  assert.equal(result.status, 3, `expected an INCONCLUSIVE exit, stdout tail:\n${result.stdout.slice(-800)}`);
  assert.match(result.stdout, /\[test-gate\] VERDICT: INCONCLUSIVE/);

  const selection = readSelection(selectionOut);
  assert.equal(selection.verdict, 'INCONCLUSIVE');
  assert.equal(selection.phases['doc-lint'].verdict, 'INCONCLUSIVE');
  // `mode` describes the change set this gate was asked to test, not how it went: a degraded lane in
  // a normal `--fast` run is still a narrow run.
  assert.equal(selection.mode, 'narrow');
  world.cleanupSafe = true;
});

test('--selection-out without a value is a usage error (exit 2), like every other flag', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // The fixture appends `--phases-file <path>` to every invocation, so the empty value is what makes
  // this the "no argument" case rather than a swallowed next flag.
  const result = await world.runGate('wp0-missing-value', ['--fast', '--selection-out', '']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /\[test-gate\] --selection-out requires a <file> argument/);
  world.cleanupSafe = true;
});

// ---------------------------------------------------------------------------
// warm-queue: retain the per-file cache-miss reason for every gate.
//
// `tools/test-gate.sh write_gate_selection_out()` now writes a sidecar beside the
// selection record: `<x>.selection.json` -> `<x>.selection.cache-misses.json`,
// one `[file, reason, digest]` row per non-`hit` receipt row, so the question ("their
// digests moved, or no pass was ever recorded") can be answered from records.
// The record itself is unchanged, and the sidecar is pure telemetry: an
// unavailable walk or a write failure can never change the gate.
// ---------------------------------------------------------------------------

// `plannerMs` is the writer's own test-planner timing: the writer records
// the test planner's own milliseconds beside the phases, so a run's planning cost is readable from the
// record alone. It is additive — nothing else about the shape moved.
const SELECTION_RECORD_KEYS = Object.freeze([
  'contract', 'at', 'verdict', 'mode', 'broadReasons', 'broadRules', 'planBase', 'plannerMs',
  'files', 'selected', 'cached', 'executed', 'uncachedEvidence', 'uncached',
  'phases', 'phaseObligations', 'phaseOccurrences',
]);

// A minimal, real gate-evidence world: one private invocation whose receipt
// carries exactly `rows`. The same public API the accounting cases drive
// (prepare/start/complete) is used here, so the walk under test is the real one.
function cacheMissWorld(t, rows) {
  const evidence = require('../tools/test-gate-coverage');
  const { createTestResult, writeTestResultAtomic } = require('../tools/test-result-schema');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac0e-cache-miss-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  const tree = 'f'.repeat(40);
  for (const row of rows) {
    const file = path.join(repoRoot, ...row.file.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// warm-queue fixture file\n');
  }
  const gateRoot = path.join(root, 'gate');
  fs.mkdirSync(gateRoot, { mode: 0o700 });
  const directory = path.join(gateRoot, 'root-tests');
  evidence.prepareGateInvocation(directory, { phase: 'root-tests', repoRoot, tree, planPath: null });
  const handle = evidence.startGateInvocation(directory, {
    repoRoot, projectRoot: repoRoot, tree, planPath: null, files: rows.map((row) => row.file),
  });
  const receiptPath = path.join(root, 'receipt.json');
  writeTestResultAtomic(createTestResult({
    tree,
    artifactDigest: 'b'.repeat(64),
    lane: 'warm-queue-ac0e-lane',
    phases: [], tests: rows, skips: [], flaky: [], quarantined: [], resources: { leases: [] },
    startedAt: '2026-11-14T00:00:00.000Z', finishedAt: '2026-11-14T00:00:01.000Z',
    verdict: 'PASS', planPath: null,
  }), receiptPath);
  evidence.completeGateInvocation(handle, { receiptPath });
  return { root, repoRoot, tree, directory, receiptPath };
}

test('warm-queue: a gate run writes the cache-miss sidecar beside its selection record', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  const selectionOut = path.join(world.outputRoot, 'wq.selection.json');
  const sidecarOut = path.join(world.outputRoot, 'wq.selection.cache-misses.json');

  const result = await world.runGate('wq-cache-misses', ['--fast', '--no-cache', '--selection-out', selectionOut]);
  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.ok(result.joined, 'the gate process must be joined (no signal, integer status)');

  const selection = readSelection(selectionOut);
  const sidecar = readSelection(sidecarOut);
  assert.equal(sidecar.contract, 1);
  assert.deepEqual(sidecar.columns, ['file', 'reason', 'digest']);
  // One clock, not two: the sidecar's `at` is the record's own write time.
  assert.equal(sidecar.at, selection.at);
  assert.equal(sidecar.error, null, 'a validated walk records no error');
  // --no-cache: every covered file carries the `disabled` decision, so the rows are exactly the
  // covered set -- no more, no fewer.
  assert.equal(selection.files.evidence, 'validated');
  assert.ok(selection.files.covered > 0, 'the fixture run covers at least one file');
  assert.equal(sidecar.rows.length, selection.files.covered);
  for (const row of sidecar.rows) {
    assert.equal(row.length, 3, `row must be [file, reason, digest]: ${JSON.stringify(row)}`);
    assert.equal(typeof row[0], 'string');
    assert.equal(row[1], 'disabled');
    assert.ok(row[2] === null || /^[0-9a-f]{64}$/.test(row[2]), `digest must be 64-hex or null: ${row[2]}`);
  }
  const files = sidecar.rows.map((row) => row[0]);
  assert.deepEqual(files, [...files].sort(), 'rows are sorted by file');
  world.cleanupSafe = true;
});

test('warm-queue: the selection record itself gains no new key', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  const selectionOut = path.join(world.outputRoot, 'wq-keys.selection.json');
  const result = await world.runGate('wq-keys', ['--fast', '--no-cache', '--selection-out', selectionOut]);
  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  const selection = readSelection(selectionOut);
  assert.deepEqual(
    Object.keys(selection).sort(),
    [...SELECTION_RECORD_KEYS].sort(),
    'the cache-miss sidecar must not change the record shape',
  );
  world.cleanupSafe = true;
});

test('warm-queue: a fatal path that never reaches a phase still writes a sidecar', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // Same fatal seam the record's own case uses: the broker bootstrap is the last thing the gate needs
  // before any phase, and its failure exits BEFORE the EXIT trap is installed.
  fs.rmSync(path.join(world.repoRoot, REPO_BIN_DIR, 'test-broker-context.js'), { force: true });
  const selectionOut = path.join(world.outputRoot, 'wq-fatal.selection.json');
  const sidecarOut = path.join(world.outputRoot, 'wq-fatal.selection.cache-misses.json');

  const result = await world.runGate('wq-fatal', ['--fast', '--no-cache', '--selection-out', selectionOut]);
  assert.equal(result.status, 1, result.stderr.slice(-800));

  const selection = readSelection(selectionOut);
  assert.equal(selection.files.evidence, 'unavailable');
  const sidecar = readSelection(sidecarOut);
  assert.equal(sidecar.contract, 1);
  assert.deepEqual(sidecar.rows, [], 'no walk ran, so no row is claimed');
  assert.equal(typeof sidecar.error, 'string', 'an unavailable walk records a reason');
  assert.ok(sidecar.error.length > 0, 'the reason is non-empty');
  assert.equal(sidecar.at, selection.at, 'the sidecar still shares the record write time');
  world.cleanupSafe = true;
});

test('warm-queue: without --selection-out no cache-miss sidecar is written', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  const result = await world.runGate('wq-no-flag', ['--fast', '--no-cache']);
  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.deepEqual(
    fs.readdirSync(world.outputRoot).filter((name) => name.includes('cache-misses')),
    [],
    'a flag-free run writes no cache-miss sidecar anywhere in its own output root',
  );
  world.cleanupSafe = true;
});

test('warm-queue: collectGateCacheMissRows keeps a non-hit reason and digest, drops a hit', (t) => {
  const evidence = require('../tools/test-gate-coverage');
  const digest = 'c'.repeat(64);
  const world = cacheMissWorld(t, [
    { file: 'tests/hit.test.js', verdict: 'PASS', cacheDecision: 'hit', digest: 'a'.repeat(64), attempts: [{ verdict: 'PASS' }] },
    { file: 'tests/no-entry.test.js', verdict: 'PASS', cacheDecision: 'no-entry', digest, attempts: [{ verdict: 'PASS' }] },
    { file: 'tests/bundle.test.js', verdict: 'PASS', cacheDecision: 'bundle', attempts: [{ verdict: 'PASS' }] },
  ]);
  const { rows } = evidence.collectGateCacheMissRows({
    invocationDirs: [world.directory], repoRoot: world.repoRoot, tree: world.tree, planPath: null,
  });
  // Sorted by file; the `hit` row is excluded, the `no-entry` row keeps its digest, and a row with no
  // 64-hex digest (the `bundle` member) reports null rather than a fabricated value.
  assert.deepEqual(rows, [
    ['tests/bundle.test.js', 'bundle', null],
    ['tests/no-entry.test.js', 'no-entry', digest],
  ]);
  // The same walk still yields the accounting object the record carries, unchanged.
  assert.equal(evidence.collectGateFileAccounting({
    invocationDirs: [world.directory], repoRoot: world.repoRoot, tree: world.tree, planPath: null,
  }).evidence, 'validated');
});
