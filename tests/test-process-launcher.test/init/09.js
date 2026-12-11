'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const l2Suite = require('../parts/02-l2-suite');
const pr1Modules = require('../parts/03-r1-modules');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const M6_PID = 4242;
const W8_PARENT_PID = 987_654;
const W8_NODE_CHILD_PID = 987_653;
const W8_NON_NODE_PID = 987_652;
const W8_NODE_GRANDCHILD_PID = 987_650;
const W8_FOREIGN_PID = 987_651;



test('gate invocation evidence collection validates completed records without requiring full plan coverage', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeGateInvocation, collectGateCoverage, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const tree = '4'.repeat(40);
  const fixture = S.gateEvidenceFixture(t, {
    dispositions: [
      { file: 'tests/owner-a.test.js', project: 'root', disposition: 'run' },
      { file: 'tests/owner-b.test.js', project: 'root', disposition: 'scheduled-broad-lane' },
    ],
  });
  for (const file of ['tests/owner-a.test.js', 'tests/owner-b.test.js']) S.gateEvidenceFile(fixture.repoRoot, file);
  const directory = path.join(fixture.gateRoot, 'partial-a');
  prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  const handle = startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: ['tests/owner-a.test.js'] });
  const receiptPath = path.join(fixture.root, 'partial-a-receipt.json');
  S.gateEvidenceReceipt(receiptPath, { tree, files: ['tests/owner-a.test.js'], planPath: fs.realpathSync(fixture.planPath) });
  completeGateInvocation(handle, { receiptPath });

  assert.deepEqual(collectGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }), {
    coveredFiles: ['tests/owner-a.test.js'],
  }, 'a completed partial group returns its covered set while B remains for a later group');
  const incomplete = S.expectGateEvidenceError(assert, () => reconcileGateCoverage({
    invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath,
  }));
  assert.deepEqual(incomplete.coverage, {
    requiredFiles: ['tests/owner-a.test.js', 'tests/owner-b.test.js'],
    coveredFiles: ['tests/owner-a.test.js'],
    missingFiles: ['tests/owner-b.test.js'],
  });

  const missingDir = path.join(fixture.gateRoot, 'expected-but-missing');
  S.expectGateEvidenceError(assert, () => collectGateCoverage({
    invocationDirs: [directory, missingDir], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath,
  }));

  const unfinishedDir = path.join(fixture.gateRoot, 'unfinished');
  prepareGateInvocation(unfinishedDir, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  startGateInvocation(unfinishedDir, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: ['tests/owner-b.test.js'] });
  S.expectGateEvidenceError(assert, () => collectGateCoverage({
    invocationDirs: [directory, unfinishedDir], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath,
  }));

  const corruptDir = path.join(fixture.gateRoot, 'corrupt');
  prepareGateInvocation(corruptDir, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  fs.writeFileSync(path.join(corruptDir, 'request.json'), '{synthetic-corrupt-record');
  S.expectGateEvidenceError(assert, () => collectGateCoverage({
    invocationDirs: [directory, corruptDir], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath,
  }));
});

// ---------------------------------------------------------------------------
// ACTUAL row IDENTITY in the completed-row merge.
//
// The suite merges each wrapper's fulfilled rows with its own retained rows. That
// merge must key on the ROW OBJECT, never on a mutable display projection: a row's
// `.file` is caller-visible display data that this launcher deliberately allows a
// progress callback to rewrite. Two genuinely distinct completed rows whose `.file`
// is mutated to the SAME alias are still two rows, and a real native FAIL among them
// may never be deduplicated away into a false PASS.
//
// Healthy 2-file suite (A native PASS, B native FAIL) with ordinary positive cleanup.
// `onFileComplete` records each ACTUAL row ref and then rewrites BOTH rows' `.file`
// to one harmless shared alias. The semantic mutation is intentionally supported: the
// cache fingerprint is staged BEFORE the callback and no longer matches afterwards, so
// publication is refused -- but the rows' own identity and native TAP facts must not
// be. The source's own row schema has no duplicate/unique-file rule (verified by
// reading `tools/test-result-schema.js`'s `validateTestResult`, which requires only a
// non-empty string `file` per row), so two rows sharing one display alias are a valid
// receipt.
// ---------------------------------------------------------------------------
test('two genuinely distinct completed rows whose display file is mutated to one shared alias are both retained and the suite still reports FAIL', async (t) => {
  const files = ['tests/a-first.test.js', 'tests/b-second.test.js'];
  const alias = 'tests/l2-display-alias.test.js';
  const sourceRows = [];
  const rig = l2Suite.l2SuiteFixture(t, l2Suite.l2SuiteRig({
    files,
 // A really PASSes and B really FAILs -- a genuine native failure, never a
 // non-existent row that must be constructed somehow.
    failingFor: (file) => String(file).includes('b-second'),
 // Only B is steered. The rig's own `state.held >= 1 && !steer[label]` guard is its
 // queued-sibling DETECTOR, and a steered file parks on the rig's release gate
 // BEFORE it takes a loan, so A's admission can never trip it in either order.
    steer: { 'tests/b-second.test.js': 'allow' },
    onFileComplete: (row) => {
 // The ACTUAL row reference the source itself completed, recorded before the
 // deliberate display mutation below.
      sourceRows.push(row);
      row.file = alias;
    },
  }));
  rig.assertSteerObserved();
  const outcome = await l2Suite.l2RunSuite(rig);
  assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT,
    'this suite returns normally; a genuine native FAIL is not an operation throw');
  assert.ok(outcome.result, 'the suite returned a result');
 // Non-vacuity: the mutation really happened, to BOTH rows, and is shared.
  assert.equal(sourceRows.length, 2, 'the source really completed two rows');
  assert.equal(sourceRows.every((row) => row.file === alias), true,
    'both completed rows really carry the same display alias after the mutation');
  assert.equal(new Set(sourceRows.map((row) => row.file)).size, 1,
    'the shared alias is genuinely shared, so a file-keyed merge must collide');
 // BOTH distinct row objects must survive: identity, not the display projection.
  assert.equal(outcome.result.tests.length, 2,
    'two genuinely distinct completed rows are both retained, never deduplicated by a mutable display field');
  assert.equal(new Set(outcome.result.tests).size, 2,
    'the merged list never duplicates one row object (fulfilled + retained merge)');
  for (const ref of sourceRows) {
    assert.equal(outcome.result.tests.filter((row) => row === ref).length, 1,
      'each actual completed row reference appears exactly once in the merged result');
  }
 // The genuine native FAIL is preserved in full, and the real failing TAP record
 // with it.
  const aRow = sourceRows.find((row) => row.attempts[0].verdict === 'PASS');
  const bRow = sourceRows.find((row) => row.attempts[0].verdict === 'FAIL');
  assert.ok(aRow, 'the genuinely passing file keeps its own completed row');
  assert.ok(bRow, 'the genuinely failing file keeps its own completed row');
  assert.equal(bRow.verdict, 'FAIL');
  assert.equal(bRow.exitCode, 1);
  assert.equal(bRow.attempts[0].records.some((record) => record.ok === false), true,
    'the actual failing TAP record is preserved on the retained row');
  assert.equal(outcome.result.tests.includes(bRow), true, 'the failed row is part of the merged result');
  assert.equal(outcome.result.verdict, 'FAIL',
    'a genuine native FAIL can never be deduplicated into a false PASS');
  assert.equal(outcome.result.tests.some((row) => row.verdict === 'CACHED'), false,
    'no synthetic cache row is invented');
 // The semantic mutation refuses cache publication even though both rows are
 // otherwise recordable: the staged fingerprint no longer matches the mutated row.
  assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'a semantically mutated row publishes no cache record');
  assert.deepEqual(rig.records, [], 'no cache record is emitted for a mutated row');
});

// ---------------------------------------------------------------------------
// The output-budget authority — already-written policy, not new policy.
//
// The pre-abort snapshot (`capturePreAbortNativeFacts`, tools/test-process-launcher.js
// ~:1911-1918) records `ceiling: Boolean(timedOut || postTestStall || terminalExitStall)`
// — it does NOT consult the spool's ALREADY-OBSERVED `parseTruncated` fact, even
// though the terminal classification treats that same fact as a genuine non-infra
// failure cause (`:2152` builds the bounded-parse-window Error, and `attemptCause`
// then yields 'assertion'). A parse-window overflow that really happened BEFORE this
// suite's own cleanup abort is therefore filed as DERIVATIVE and its row is dropped,
// while an overflow reached only AFTER the abort must stay derivative. Both
// directions are pinned below.
//
// Both files are the EXISTING modelled rig children: in-process EventEmitters whose
// `pid` is `Number.NaN`, so the launcher's own `safeKillTree` / sampler guards refuse
// them before any real signal or probe; every receipt is produced by the source itself
// through the ACTUAL `_runAttempt`. No timer seam, no wall clock, no source export, no
// new limit and no fabricated receipt is involved: the overflow is ordinary text
// pushed through the child's own stdout EventEmitter, one byte past the EXISTING
// sticky 1 MiB parse window (`TAP_PARSE_BYTES = 1024 * 1024`) and three orders of
// magnitude below the 64 MiB output cap, so no timeout, stall or output-limit reason
// can be involved and the mechanism is a bounded COUNT, never a duration.
// ---------------------------------------------------------------------------
test('an output-budget fact observed BEFORE the suite\'s own cleanup abort is preserved, while one reached only after it never fabricates a FAIL', async (t) => {
  const aHeld = 'tests/a-held.test.js';
  const bOrigin = 'tests/b-origin.test.js';
 // One byte past the existing sticky parse window; far below the 64 MiB output cap.
  const overflow = Buffer.alloc(1024 * 1024 + 1, 'x');

  const runCase = async (st, { budgetFirst }) => {
    const completedRows = [];
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files: [aHeld, bOrigin],
      hold: { 'a-held': true, 'b-origin': true },
 // The rig's own `state.held >= 1 && !steer[label]` guard is its queued-sibling
 // DETECTOR, not a scheduler failure: steering BOTH labels is how this rig admits
 // the modelled two-loan scenario in either dispatch order.
      steer: { [aHeld]: 'allow', [bOrigin]: 'allow' },
 // ONLY b-origin's own successful-loan release is refused; a-held's succeeds.
      releaseFor: (label) => (label === bOrigin ? 'refuse' : 'success'),
 // The raw completed row the source itself produced, captured through the
 // EXISTING option so the budget fact can be witnessed even for a row the suite
 // later filters out.
      onFileComplete: (row) => { completedRows.push(row); },
    }));
    rig.assertSteerObserved();
    const options = { [aHeld]: null, [bOrigin]: null };
    const realRunAttempt = rig.launcher._runAttempt.bind(rig.launcher);
    rig.launcher._runAttempt = async (attemptOptions) => {
 // Record the ACTUAL internal options the source passes (its private signal and
 // cleanupAbortContext included), then delegate -- never a fake receipt.
      if (options[attemptOptions.fileSpec.file] === null) options[attemptOptions.fileSpec.file] = attemptOptions;
      return realRunAttempt(attemptOptions);
    };
    const job = l2Suite.l2RunSuite(rig, { awaitRelease: false });
    await S.l2SuiteWaitFor(() => rig.controls.size === 2
      && options[aHeld] !== null && options[bOrigin] !== null, {
      intervalMs: 10, label: 'l2 output budget: both held loans plus their private options',
    });
    const aControl = rig.controls.get('a-held');
    const bControl = rig.controls.get('b-origin');
    const aLive = () => aControl.child.exitCode === null && aControl.child.signalCode === null;
    assert.equal(aLive(), true, 'the a-held modelled child is live before either event');
    assert.equal(bControl.closed, false, 'the b-origin modelled child is live before either event');
    const observeRefusal = () => S.l2SuiteWaitFor(() => rig.ops.includes(`release:${bOrigin}`), {
      intervalMs: 10, label: 'l2 output budget: the b-origin release refusal',
    });
    const observeAbort = () => S.l2SuiteWaitFor(() => options[aHeld].signal.aborted === true
      && options[aHeld].signal.reason === options[aHeld].cleanupAbortContext.reason, {
      intervalMs: 10, label: 'l2 output budget: the suite\'s own abort reached a-held',
    });
    const witness = { emittedWhileLive: null, abortWhileLive: null };
    if (budgetFirst) {
 // 1. The output-budget fact is produced FIRST, through this child's ACTUAL
 // modelled stdout, while it is still live and nothing else has happened.
      aControl.child.stdout.emit('data', overflow);
      witness.emittedWhileLive = aLive();
 // 2. ONLY THEN: b-origin closes, its own release refuses, and this suite's own
 // cleanup abort reaches a-held while it is still live.
      bControl.close();
      await observeRefusal();
      await observeAbort();
      witness.abortWhileLive = aLive();
 // 3. a-held closes with its ORDINARY modelled TAP PASS, so ONLY the prior
 // output-budget fact can decide failure.
      aControl.close();
    } else {
 // 1. b-origin closes FIRST, its own release refuses, and this suite's own
 // cleanup abort is positively witnessed at a-held while it is still live.
      bControl.close();
      await observeRefusal();
      await observeAbort();
      witness.abortWhileLive = aLive();
 // 2. ONLY NOW is the output-budget fact produced, still live.
      aControl.child.stdout.emit('data', overflow);
      witness.emittedWhileLive = aLive();
      aControl.close();
    }
    const outcome = await job;
    return { rig, outcome, completedRows, witness };
  };

  await t.test('a pre-abort parse-window overflow keeps its genuine FAIL row', async (st) => {
    const cell = await runCase(st, { budgetFirst: true });
    assert.equal(cell.witness.emittedWhileLive, true,
      'the output-budget fact was really produced while its modelled child was still live');
    assert.equal(cell.witness.abortWhileLive, true,
      'the suite\'s own cleanup abort was witnessed while a-held was still live');
    const outcome = cell.outcome;
    assert.ok(outcome, 'the suite really settled');
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT,
      'this suite\'s own cleanup refusal is not a genuine operation throw');
    assert.ok(outcome.result, 'the truthful partial is RETURNED');
 // The raw row the source itself produced: the existing sticky parse window really
 // overflowed, so the EXISTING predicate classifies a genuine non-infra failure.
    const rawA = cell.completedRows.find((row) => row.file === aHeld);
    assert.ok(rawA, 'the source really produced a raw a-held row');
    assert.equal(rawA.attempts[0].outputTruncated, true,
      'the ordinary text really overflowed the existing sticky parse window');
    assert.equal(rawA.attempts[0].cause, 'assertion',
      'the existing predicate classifies a genuine non-infra failure cause');
    const aRow = outcome.result.tests.find((row) => row.file === aHeld);
    assert.ok(aRow, 'a PRE-abort output-budget failure keeps its own adjudicated row');
    assert.equal(aRow.verdict, 'FAIL', 'and that row is FAIL');
    assert.equal(aRow.exitCode, 1);
    assert.equal(aRow.attempts[0].outputTruncated, true,
      'the retained row keeps the original budget fact');
    assert.equal(outcome.result.verdict, 'FAIL',
      'a prior parse-budget failure cannot be erased by the later cleanup abort');
    assert.equal(outcome.result.startedIncomplete.includes(aHeld), false,
      'an adjudicated row is never reduced to started-incomplete');
    assert.equal(outcome.result.neverStarted.includes(aHeld), false,
      'a file that really started is never reported as never started');
    assert.equal(l2Suite.l2CountOp(cell.rig.ops, 'publish'), 0, 'no cache credit follows cleanup uncertainty');
  });

 // The DISCRIMINATING control: an output-budget fact produced only AFTER this
 // suite's own cleanup abort is DERIVATIVE. It must stay started-incomplete and must
 // never be promoted into an independent failure.
  await t.test('a parse-window overflow reached only after the suite\'s own cleanup abort never becomes an adjudicated FAIL', async (st) => {
    const cell = await runCase(st, { budgetFirst: false });
    assert.equal(cell.witness.abortWhileLive, true,
      'the suite\'s own cleanup abort was positively witnessed while a-held was still live');
    assert.equal(cell.witness.emittedWhileLive, true,
      'the later output-budget fact really was produced while a-held was still live, so this control is not vacuous');
    const outcome = cell.outcome;
    assert.ok(outcome, 'the suite really settled');
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'this suite\'s own cleanup refusal is not a genuine operation throw');
    assert.ok(outcome.result, 'the truthful partial is RETURNED');
    const rawA = cell.completedRows.find((row) => row.file === aHeld);
    assert.ok(rawA, 'the source really produced a raw a-held row');
    assert.equal(rawA.attempts[0].outputTruncated, true,
      'the later overflow really did exceed the parse window, so the witness is real');
    assert.equal(outcome.result.verdict, 'INCONCLUSIVE',
      'a budget fact reached only AFTER the suite\'s own abort is derivative and never becomes an assertion FAIL');
    assert.equal(outcome.result.tests.some((row) => row.file === aHeld), false,
      'no adjudicated row may be manufactured for the post-abort budget fact');
    assert.equal(outcome.result.startedIncomplete.includes(aHeld), true,
      'the canceled held body stays started-incomplete');
    assert.equal(outcome.result.neverStarted.includes(aHeld), false,
      'it really started, so it is never reported as never started');
    assert.equal(l2Suite.l2CountOp(cell.rig.ops, 'publish'), 0, 'no cache credit either');
  });
});


S.m6Report = (pid = M6_PID) => JSON.stringify({ header: { processId: pid, trigger: 'SIGUSR2' } });
S.m6ReportName = (pid = M6_PID) => `report.20261018.120000.${pid}.0.001.json`;

test('report poll: a complete report on poll 3 terminates at that tick, before the cap', async (t) => {
  const rig = pr1Modules.m6ReportPollRig(t, { reportsByPoll: [{}, {}, { [S.m6ReportName()]: S.m6Report() }] });
  await rig.started;
  await rig.tick(1_000); // the process timeout asks for the diagnostic
  assert.deepEqual(rig.child.killCalls, ['SIGUSR2'], 'the diagnostic notification went to the known Node child');
  assert.equal(rig.polls.count, 0, 'no poll before the first 50 ms interval');
  await rig.tick(50);
  await rig.tick(50);
  assert.equal(rig.polls.count, 2);
  assert.equal(rig.terminated(), false, 'no report yet: termination waits');
  await rig.tick(50);
  assert.equal(rig.polls.count, 3);
  assert.equal(rig.terminated(), true, 'the written report ends the grace on the poll that saw it');
  const termAt = rig.events.indexOf(`group:-${M6_PID}:SIGTERM`);
  assert.deepEqual(rig.events.slice(0, termAt + 1), ['child.kill:SIGUSR2', 'poll:1', 'poll:2', 'poll:3', `group:-${M6_PID}:SIGTERM`]);
 // The cap and the poll were both disposed: running past the cap sends nothing more.
  await rig.tick(1_500);
  assert.equal(rig.events.filter((event) => event === `group:-${M6_PID}:SIGTERM`).length, 1, 'finishTermination ran exactly once');
  assert.equal(rig.polls.count, 3, 'the poll stopped at the terminating tick');
  await rig.closeChild();
  assert.deepEqual(rig.timers.pending(), [], 'the poll interval and every owned timer were cleared');
});

test('report poll: with no report the reportGraceMs cap still terminates', async (t) => {
  const rig = pr1Modules.m6ReportPollRig(t, { reportsByPoll: [{}] });
  await rig.started;
  await rig.tick(1_000);
  assert.deepEqual(rig.child.killCalls, ['SIGUSR2']);
  for (let index = 0; index < 29; index += 1) await rig.tick(50);
  assert.equal(rig.polls.count, 29);
  assert.equal(rig.terminated(), false, 'one tick short of the 1 500 ms default cap: still waiting');
  await rig.tick(50);
  assert.equal(rig.terminated(), true, 'the cap fires at DEFAULT_REPORT_GRACE_MS');
  assert.equal(rig.events.filter((event) => event === `group:-${M6_PID}:SIGTERM`).length, 1);
  await rig.closeChild();
  assert.deepEqual(rig.timers.pending(), []);
});

test('report poll: a torn report and another pid\'s report are ignored until this child\'s report parses', async (t) => {
  const torn = S.m6Report().slice(0, 20);
  const rig = pr1Modules.m6ReportPollRig(t, {
    reportsByPoll: [
      { [S.m6ReportName(9999)]: S.m6Report(9999) },
      { [S.m6ReportName()]: torn },
      { [S.m6ReportName()]: torn },
      { [S.m6ReportName()]: S.m6Report() },
    ],
  });
  await rig.started;
  await rig.tick(1_000);
  for (let index = 0; index < 3; index += 1) await rig.tick(50);
  assert.equal(rig.polls.count, 3);
  assert.equal(rig.terminated(), false, 'neither a foreign pid\'s report nor a torn file ends the grace');
  await rig.tick(50);
  assert.equal(rig.polls.count, 4);
  assert.equal(rig.terminated(), true, 'the report terminates on the poll where it first parses');
  await rig.closeChild();
  assert.deepEqual(rig.timers.pending(), []);
});

// ---------------------------------------------------------------------------
// A cache HIT is only usable when the CONSUMING run
// owns the evidence for it, and both gate seams must verify that ownership.
//
// Every fixture below is SYNTHETIC PROTOCOL DATA -- bytes and receipts this test
// writes itself under os.tmpdir(), in the exact shape a producer
// persists. None of it claims that this process performed a native execution.
// ---------------------------------------------------------------------------



test('an unowned injected PASS is refused and the native body really executes', async (t) => {
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/unowned.test.js']);
  const digest = 'e'.repeat(64);
  const lookups = [];
  const suite = pfakeTimers.controlledPublicationLauncher({
 // A fabricated hit: a verdict and a path that was never verified for THIS
 // run, with no owned snapshot anywhere.
    cacheLookup: (lookedUpDigest, options = {}) => {
      lookups.push({ digest: lookedUpDigest, options });
      return {
        verdict: 'PASS',
        file: 'tests/unowned.test.js',
        tree: S.LOGICAL_PUBLICATION_TREE,
        receiptPath: path.join(world.root, 'cache-e-gone-source.json'),
        recordedAt: '2026-10-18T00:00:00.000Z',
        hostId: 'unowned-hit-control',
      };
    },
  });
  let executions = 0;
  suite.launcher._runAttempt = async () => { executions += 1; return pfakeTimers.controlledNativePass(); };
  const result = await suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/unowned.test.js', cache: { eligible: true, digest } }],
  });
  assert.equal(lookups.length, 1, 'the launcher still consults the cache once');
  assert.equal(lookups[0].options.evidenceRoot, world.runRoot, 'and asks for evidence it can own');
  assert.equal(lookups[0].options.consumerReceiptPath, world.resultPath);
  assert.equal(executions, 1, 'an unowned hit never elides the native body');
  assert.equal(result.tests[0].verdict, 'PASS', 'the REAL verdict is what is reported');
  assert.notEqual(result.tests[0].verdict, 'CACHED');
  assert.equal(result.tests[0].cached, undefined, 'no cached marker is manufactured from metadata alone');
  assert.equal(pfakeTimers.readSuiteReceipt(world.resultPath).tests[0].verdict, 'PASS');
});

test('malformed returned cache data is a MISS, while an injected thrown callout stays the operation primary', async (t) => {
 // A returned hit that carries no evidence at all is cache-DATA failure: the body runs.
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/malformed-hit.test.js']);
  const suite = pfakeTimers.controlledPublicationLauncher({ cacheLookup: () => ({ verdict: 'PASS' }) });
  let executions = 0;
  suite.launcher._runAttempt = async () => { executions += 1; return pfakeTimers.controlledNativePass(); };
  const result = await suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/malformed-hit.test.js', cache: { eligible: true, digest: 'f'.repeat(64) } }],
  });
  assert.equal(executions, 1, 'a malformed hit falls through to real execution');
  assert.equal(result.tests[0].verdict, 'PASS', 'and the real verdict is what is reported');
  assert.equal(result.tests[0].attempts[0].cached, undefined);

  // An EXPLICITLY injected callout that throws keeps its existing contract --
  // the thrown value is the operation primary, never swallowed into a cache miss.
  const sentinel = new Error('injected cache callout fault');
  const throwingSuite = pfakeTimers.controlledPublicationLauncher({ cacheLookup: () => { throw sentinel; } });
  throwingSuite.launcher._runAttempt = async () => assert.fail('the body must not run when the injected callout throws');
  await assert.rejects(throwingSuite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/malformed-hit.test.js', cache: { eligible: true, digest: 'f'.repeat(64) } }],
  }), (error) => error === sentinel, 'the thrown value stays the operation primary, byte for byte');
});

test('gate completion rejects a cached-marked row whose evidence this run does not own', (t) => {
  const { completeGateInvocation } = require('../../../tools/test-gate-coverage');
  const world = pr1Modules.cachedGateFixture(t);
 // A forged fresh PASS: the cached marker is present in every place a reader
 // might look, and the declared evidence root holds no owned snapshot at all.
  const forged = S.gateCachedRow(world.file, world.digest, path.join(world.cacheEvidenceRoot, 'absent-snapshot.json'), { verdict: 'PASS', cached: true });
  forged.attempts = [{ attempt: 0, verdict: 'PASS', cached: true, exitCode: 0, source: path.join(world.cacheEvidenceRoot, 'absent-snapshot.json') }];
  S.writeGateCachedReceipt(world.receiptPath, {
    tree: world.tree, planPath: fs.realpathSync(world.planPath), rows: [forged], cacheEvidenceRoot: world.cacheEvidenceRoot,
  });
  S.expectGateEvidenceError(assert, () => completeGateInvocation(world.handle, { receiptPath: world.receiptPath }));
});

test('final coverage consumption fails closed when cached evidence is deleted after completion', (t) => {
  const { completeGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const world = pr1Modules.cachedGateFixture(t);
  const owned = world.source.materialize(world.cacheEvidenceRoot, world.receiptPath);
  const row = S.gateCachedRow(world.file, world.digest, owned.snapshotPath);
  S.writeGateCachedReceipt(world.receiptPath, {
    tree: world.tree, planPath: fs.realpathSync(world.planPath), rows: [row], cacheEvidenceRoot: world.cacheEvidenceRoot,
  });

 // Positive control first: with the owned snapshot intact, completion and final
 // consumption both succeed, so the failure below is the deletion and nothing else.
  const completed = completeGateInvocation(world.handle, { receiptPath: world.receiptPath });
  assert.equal(completed.state, 'completed');
  const coverage = reconcileGateCoverage({
    invocationDirs: [world.directory], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planPath,
  });
  assert.deepEqual(coverage.coveredFiles, [world.file]);

 // The producer is gone AND the owned copy is gone: the receipt is no longer evidence.
  fs.rmSync(world.source.receiptPath, { force: true });
  fs.rmSync(owned.snapshotPath, { force: true });
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({
    invocationDirs: [world.directory], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planPath,
  }));
});

test('final coverage consumption fails closed when owned cached evidence is tampered after completion', (t) => {
  const { completeGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const world = pr1Modules.cachedGateFixture(t, { digest: 'b'.repeat(64), file: 'tests/cached-tamper.test.js', tree: 'e'.repeat(40) });
  const owned = world.source.materialize(world.cacheEvidenceRoot, world.receiptPath);
  const row = S.gateCachedRow(world.file, world.digest, owned.snapshotPath);
  S.writeGateCachedReceipt(world.receiptPath, {
    tree: world.tree, planPath: fs.realpathSync(world.planPath), rows: [row], cacheEvidenceRoot: world.cacheEvidenceRoot,
  });
  assert.equal(completeGateInvocation(world.handle, { receiptPath: world.receiptPath }).state, 'completed');
  assert.deepEqual(reconcileGateCoverage({
    invocationDirs: [world.directory], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planPath,
  }).coveredFiles, [world.file]);

 // The copied raw output is altered in place: the copied bytes no longer hash to
 // the recorded digest, so the cached verdict is no longer evidence.
  fs.writeFileSync(owned.copiedOutput, Buffer.from('TAP version 13\nnot ok 1 - tampered\n1..1\n'));
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({
    invocationDirs: [world.directory], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planPath,
  }));

 // And a receipt that declares no evidence root at all while carrying a cached
 // marker is refused too.
  const unowned = pr1Modules.cachedGateFixture(t, { digest: 'c'.repeat(64), file: 'tests/cached-unowned.test.js', tree: 'd'.repeat(40) });
  const unownedRow = S.gateCachedRow(unowned.file, unowned.digest, path.join(unowned.worldRoot, 'never-written.json'));
  S.writeGateCachedReceipt(unowned.receiptPath, {
    tree: unowned.tree, planPath: fs.realpathSync(unowned.planPath), rows: [unownedRow],
  });
  S.expectGateEvidenceError(assert, () => completeGateInvocation(unowned.handle, { receiptPath: unowned.receiptPath }));
});

// ---------------------------------------------------------------------------
// The code under test still reads returned hit fields
// outside any containment boundary. These controls pin the required contract:
// a hostile/unreadable projection is a MISS that really executes the body, an
// explicitly injected throwing callout keeps its exact primary, and the known
// cache inputs are captured once.
// ---------------------------------------------------------------------------

test('a hostile returned hit is a contained MISS and the native body really executes', async (t) => {
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/hostile-hit.test.js']);
  const digest = 'a'.repeat(64);

  const hostileCases = [
    ['throwing receiptPath getter', () => {
      const hit = { verdict: 'PASS', file: 'tests/hostile-hit.test.js', inputDigest: digest };
      Object.defineProperty(hit, 'receiptPath', { enumerable: true, get() { throw new Error('SECRET_GETTER_FAULT'); } });
      return hit;
    }],
    ['throwing inputDigest getter', () => {
      const hit = { verdict: 'PASS', file: 'tests/hostile-hit.test.js', receiptPath: '/tmp/never.json' };
      Object.defineProperty(hit, 'inputDigest', { enumerable: true, get() { throw new Error('SECRET_GETTER_FAULT'); } });
      return hit;
    }],
    ['throwing toString on the hit', () => {
      const hit = { verdict: 'PASS', file: 'tests/hostile-hit.test.js', inputDigest: digest, receiptPath: '/tmp/never.json' };
      hit.toString = () => { throw new Error('SECRET_STRING_FAULT'); };
      return hit;
    }],
    ['mutating verdict getter', () => {
      let reads = 0;
      const hit = { file: 'tests/hostile-hit.test.js', inputDigest: digest, receiptPath: '/tmp/never.json' };
      Object.defineProperty(hit, 'verdict', { enumerable: true, get() { reads += 1; return reads === 1 ? 'PASS' : 'FAIL'; } });
      return hit;
    }],
  ];

  for (const [name, makeHit] of hostileCases) {
    const suite = pfakeTimers.controlledPublicationLauncher({ cacheLookup: () => makeHit() });
    let executions = 0;
    suite.launcher._runAttempt = async () => { executions += 1; return pfakeTimers.controlledNativePass(); };
    let result = null;
    await assert.doesNotReject(async () => {
      result = await suite.launcher.runSuite({
        project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
        files: [{ file: 'tests/hostile-hit.test.js', cache: { eligible: true, digest } }],
      });
    }, `${name}: a malformed hit is a miss, never a native failure`);
    assert.equal(executions, 1, `${name}: the body really executes`);
    assert.equal(result.tests[0].verdict, 'PASS', `${name}: the real verdict is reported`);
    assert.equal(result.tests[0].attempts[0].cached, undefined, `${name}: no cached marker is manufactured`);
  }

 // An EXPLICITLY injected callout that throws keeps its own contract, exactly.
  const sentinel = new Error('injected explicit callout fault');
  const throwing = pfakeTimers.controlledPublicationLauncher({ cacheLookup: () => { throw sentinel; } });
  throwing.launcher._runAttempt = async () => assert.fail('the body must not run when the injected callout throws');
  await assert.rejects(throwing.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/hostile-hit.test.js', cache: { eligible: true, digest } }],
  }), (error) => error === sentinel, 'the thrown value stays the operation primary, byte for byte');
});

test('a valid hit is captured once per field and an unlisted property is never touched', async (t) => {
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/capture-once.test.js']);
  const digest = 'b'.repeat(64);
  const source = pr1Modules.writeSyntheticCacheSource(world.root, {
    file: 'tests/capture-once.test.js', digest, tree: S.LOGICAL_PUBLICATION_TREE,
  });
  const reads = { version: 0, tree: 0, verdict: 0, file: 0, inputDigest: 0, receiptPath: 0, recordedAt: 0, hostId: 0 };
  let unlistedReads = 0;
  let ownedPath = null;
  const suite = pfakeTimers.controlledPublicationLauncher({
    cacheLookup: (lookedUpDigest, options = {}) => {
      if (!options.evidenceRoot) return null;
      const owned = source.materialize(options.evidenceRoot, options.consumerReceiptPath);
      ownedPath = owned.snapshotPath;
      const hit = {
        get version() { reads.version += 1; return 2; },
        get tree() { reads.tree += 1; return S.LOGICAL_PUBLICATION_TREE; },
        get verdict() { reads.verdict += 1; return 'PASS'; },
        get file() { reads.file += 1; return 'tests/capture-once.test.js'; },
        get inputDigest() { reads.inputDigest += 1; return digest; },
        get receiptPath() { reads.receiptPath += 1; return owned.snapshotPath; },
        get recordedAt() { reads.recordedAt += 1; return '2026-10-18T00:00:00.000Z'; },
        get hostId() { reads.hostId += 1; return 'cache-e-capture-fixture'; },
      };
      Object.defineProperty(hit, 'unlistedSecret', { enumerable: true, get() { unlistedReads += 1; throw new Error('SECRET_UNLISTED'); } });
      hit[Symbol.iterator] = () => { unlistedReads += 1; throw new Error('SECRET_ITERATOR'); };
      return hit;
    },
  });
  suite.launcher._runAttempt = async () => assert.fail('a valid owned hit must never execute a native attempt');
  const result = await suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/capture-once.test.js', cache: { eligible: true, digest } }],
  });
  assert.equal(result.tests[0].verdict, 'CACHED', 'the valid owned hit is accepted');
  assert.equal(result.tests[0].source, ownedPath, 'and it names the owned snapshot');
  for (const [field, count] of Object.entries(reads)) {
    assert.equal(count, 1, `${field} is read exactly once`);
  }
  assert.equal(unlistedReads, 0, 'an unlisted property is never touched');
});

test('noCache never reads the cache descriptor, and a mutated digest never publishes', async (t) => {
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/no-cache.test.js']);
  const digest = 'c'.repeat(64);
  let descriptorReads = 0;
  const descriptor = {};
  for (const field of ['eligible', 'digest', 'reason']) {
    Object.defineProperty(descriptor, field, { enumerable: true, get() { descriptorReads += 1; throw new Error(`SECRET_${field.toUpperCase()}`); } });
  }
  const suite = pfakeTimers.controlledPublicationLauncher({ noCache: true });
  let executions = 0;
  suite.launcher._runAttempt = async () => { executions += 1; return pfakeTimers.controlledNativePass(); };
  const result = await suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/no-cache.test.js', cache: descriptor }],
  });
  assert.equal(executions, 1, '--no-cache always executes the body');
  assert.equal(result.tests[0].verdict, 'PASS');
  assert.equal(descriptorReads, 0, 'a disabled cache never reads eligibility or the digest');

 // A fresh digest mutation by a progress callback cannot publish a cache row:
 // the digest is part of the private semantic fingerprint captured before it.
  const mutated = pfakeTimers.controlledPublicationLauncher({ onFileComplete(row) { row.digest = 'f'.repeat(64); } });
  mutated.launcher._runAttempt = async () => pfakeTimers.controlledNativePass();
  const mutatedResult = await mutated.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/no-cache.test.js', cache: { eligible: true, digest } }],
  });
  assert.equal(mutatedResult.tests[0].verdict, 'PASS', 'the native verdict is untouched');
  assert.equal(mutated.ops.filter((op) => op === 'publish').length, 0, 'a digest-mutated row publishes no cache record');
  assert.deepEqual(mutated.records, []);
});

// Nightly follow-ups, instrumentation only: a SILENT non-zero attempt --
// no TAP plan at all (tapAttribution === 'no-plan') AND no stderr to explain it --
// is the exact shape of the unexplained merge-gate exit (attempt 1 exited 1 in
// 462ms, no plan, empty stderr, attempt 2 green). The launcher must leave ONE
// line on its own stderr naming the file, attempt, exit code, signal and
// duration, and must leave nothing when the child DID print a TAP plan.
test('launcher: a silent non-zero attempt writes one [launcher] silent-exit line to stderr', async (t) => {
  const realSpawn = require('node:child_process').spawn;
  const runAttempt = async (producerSource, relFile) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-silent-exit-'));
    const runRoot = path.join(root, 'run');
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, relFile), '// fixture: the injected spawnImpl produces the child\n');
    const captured = [];
    const originalStderrWrite = process.stderr.write;
    process.stderr.write = function captureStderr(chunk, encoding, callback) {
      captured.push(String(chunk));
      return originalStderrWrite.call(process.stderr, chunk, encoding, callback);
    };
    try {
      const launcher = new S.TestProcessLauncher({
        scheduler: new S.TestResourceScheduler({ maxConcurrent: 1 }),
        noCache: true,
        spawnImpl(command, _args, options) { return realSpawn(command, ['-e', producerSource], options); },
      });
      const result = await launcher.runSuite({
        project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development',
        files: [{ file: relFile, resources: ['pure'], attempts: 1 }],
        baseEnv: { PATH: process.env.PATH }, fileTimeoutMs: 5_000, processTimeoutMs: 6_000,
        tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
      });
      return { result, captured: captured.join('') };
    } finally {
      process.stderr.write = originalStderrWrite;
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  await t.test('launcher: a child that exits 1 printing nothing is reported once', async () => {
    const { result, captured } = await runAttempt('process.exit(1);', 'tests/silent.test.js');
    const attempt = result.tests[0].attempts[0];
    assert.equal(attempt.tapAttribution, 'no-plan', 'the fixture really produced no TAP plan');
    assert.equal(String(attempt.stderr || '').trim(), '', 'the fixture really produced no stderr');
    assert.equal(attempt.exitCode, 1);
    const lines = captured.split('\n').filter((line) => line.includes('[launcher] silent-exit'));
    assert.equal(lines.length, 1, `exactly one silent-exit line, got: ${JSON.stringify(lines)}`);
    assert.match(
      lines[0],
      /^\[launcher\] silent-exit file=tests\/silent\.test\.js attempt=1 exit=1 signal=none durationMs=\d+$/,
    );
  });

  await t.test('launcher: a child that printed a TAP plan is never reported as a silent exit', async () => {
 // A genuine FAILURE with a complete plan: exitCode is 1, so only the
 // tapAttribution half of the guard can suppress the line.
    const tap = [
 // fs.writeSync, not process.stdout.write: a piped stdout write is async and
 // process.exit would drop it, so the plan would never reach the launcher.
      "require('node:fs').writeSync(1, 'TAP version 13\\n# Subtest: plan.test.js\\nnot ok 1 - failing thing\\n  ---\\n  error: \\'boom\\'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1.5\\n');",
      'process.exit(1);',
    ].join('\n');
    const { result, captured } = await runAttempt(tap, 'tests/plan.test.js');
    const attempt = result.tests[0].attempts[0];
    assert.equal(attempt.exitCode, 1, 'the fixture really failed');
    assert.equal(attempt.tapAttribution, null, 'a complete TAP plan is attributable');
    assert.equal(captured.includes('[launcher] silent-exit'), false, `no silent-exit line for an attributed failure: ${captured}`);
  });
});

// ---------------------------------------------------------------------------
// Nightly follow-ups, instrumentation only: the stall diagnostic report
// must come from the process that is ACTUALLY stuck. `node --test` runs one
// test-file child per file (for a bundle, the generated `bundle-entry` stub) and
// the launcher's own direct child then just waits on it -- so the parent's report
// has an empty JS stack and nothing live but two pipes and one
// `{type: 'process'}` handle, which is exactly what every persisted
// stall report shows (records of kind `bundle-no-plan`): the
// process that hung (the test-file child) never wrote one.
//
// The fix notifies the attempt's DIRECT Node children in addition to the parent
// (`ppid === child.pid` AND the command's executable is Node), and never a
// non-Node process (SIGUSR2's default disposition terminates a process that has no
// report handler). The rule was narrowed from "every Node descendant": a Node
// grandchild may have been spawned with a scrubbed environment, so it may have no
// report handler either, and signalling it would kill it. The process tree was
// ALREADY sampled at kill time for the exit-hang evidence, so that one `ps` result
// is reused -- no second scan, and no change to the reportGrace window, the
// TERM/KILL sequence, or any verdict.
// ---------------------------------------------------------------------------
 // never a live pid on this host (pid_max is far below)
 // `node --test`'s test-file child: where the stall lives
 // a non-Node DIRECT child of the launcher's own child (e.g. a /bin/bash helper)
 // a Node GRANDCHILD: spawned by the test-file child, possibly with a scrubbed env


test('launcher: a ceiling kill notifies the Node test-file child that actually hangs, and never a non-Node descendant', async (t) => {
  let baseline = null;

  await t.test('post-test-stall: the parent AND its Node test-file child are asked for a report', async () => {
    const facts = await pr1Modules.w8FakeAttempt({ reason: 'post-test-stall' });
    const { attempt, timeline, signalCalls, groupSignals, treeScans } = facts;
    assert.equal(attempt.postTestStall, true, 'the post-test stall is what requested the diagnostic');
    assert.equal(attempt.timedOut, false, 'the stall path fires well before the process timeout');
 // Exactly ONE `ps` scan: the kill-time sample the exit-hang evidence already
 // takes. A second scan would show up here.
    assert.equal(treeScans, 1, 'the existing kill-time process-tree sample is reused, never re-run');
 // The parent is notified exactly as before ...
    assert.deepEqual(timeline.filter((entry) => entry.endsWith(':SIGUSR2')),
      ['parent:SIGUSR2', `pid:${W8_NODE_CHILD_PID}:SIGUSR2`],
      'the parent and the Node test-file child are each asked exactly once');
 // ... the Node DIRECT child is the ONLY pid this change signals ...
    assert.deepEqual(signalCalls, [[W8_NODE_CHILD_PID, 'SIGUSR2']],
      'the node test-file child (and nothing else) receives the per-pid notification');
 // ... inside the diagnostic grace, i.e. before the existing TERM/KILL sequence.
    assert.ok(timeline.indexOf(`pid:${W8_NODE_CHILD_PID}:SIGUSR2`) < timeline.indexOf('parent:SIGTERM'),
      'the descendant notification lands inside the reportGrace window, before TERM');
    assert.deepEqual(groupSignals, [-W8_PARENT_PID, -W8_PARENT_PID], 'the group broadcast is still exactly the unchanged TERM/KILL pair');
    assert.deepEqual(timeline.filter((entry) => entry === 'parent:SIGTERM' || entry === 'parent:SIGKILL'), ['parent:SIGTERM', 'parent:SIGKILL']);
 // The row really came from the sample the receipt records, and really is Node.
    const row = attempt.processTreeAtKill.find((entry) => entry.pid === W8_NODE_CHILD_PID);
    assert.ok(row, 'the signalled descendant is the row the kill-time sample already contained');
    assert.equal(path.basename(String(row.command).split(/\s+/)[0]), 'node');
    assert.equal(row.ppid, W8_PARENT_PID, 'the signalled row is a DIRECT child of the launcher\'s own child');
    assert.equal(signalCalls.some(([pid]) => pid === W8_NON_NODE_PID), false, 'the non-Node descendant keeps its default disposition');
 // A Node GRANDCHILD is exactly the row the old rule would have
 // signalled. It must not be: it may have been spawned with a scrubbed
 // environment, in which case it has no report handler and SIGUSR2 kills it.
    assert.equal(signalCalls.some(([pid]) => pid === W8_NODE_GRANDCHILD_PID), false,
      'a Node grandchild (spawned by the test-file child) is never signalled -- it may have no report handler armed');
    assert.equal(signalCalls.some(([pid]) => pid === W8_FOREIGN_PID), false, 'a Node process outside this attempt group is never signalled');
    assert.equal(signalCalls.some(([pid]) => pid === W8_PARENT_PID), false, 'the parent is notified through its own child handle, never twice');
  });

  await t.test('timeout: the same notification, on the other ceiling reason', async () => {
    const facts = await pr1Modules.w8FakeAttempt({ reason: 'timeout' });
    const { attempt, timeline, signalCalls, treeScans } = facts;
 // The untouched-sender baseline every failure-mode case below is compared
 // against: same ceiling, same injected seams, only the sample/sender behaviour
 // differs. Captured BEFORE this subtest's own assertions so the comparison
 // cases stay meaningful even if one of them is the thing that regressed.
    baseline = pr1Modules.w8OutcomeFields(attempt, timeline);
    assert.equal(attempt.timedOut, true, 'the process timeout is what requested the diagnostic');
    assert.equal(treeScans, 1, 'still exactly one process-tree scan');
    assert.deepEqual(signalCalls, [[W8_NODE_CHILD_PID, 'SIGUSR2']], 'the Node test-file child is notified on the timeout path too');
    assert.equal(signalCalls.some(([pid]) => pid === W8_NODE_GRANDCHILD_PID), false,
      'still only the DIRECT Node child, never a grandchild');
    assert.ok(timeline.indexOf(`pid:${W8_NODE_CHILD_PID}:SIGUSR2`) < timeline.indexOf('parent:SIGTERM'),
      'the descendant notification still lands before TERM');
    assert.deepEqual(timeline.filter((entry) => entry === 'parent:SIGTERM' || entry === 'parent:SIGKILL'), ['parent:SIGTERM', 'parent:SIGKILL']);
  });

  await t.test('a failing ps sample: no descendant notification, and the attempt terminates exactly as before', async () => {
    const facts = await pr1Modules.w8FakeAttempt({ reason: 'timeout', treeFailure: true });
    const { attempt, timeline, signalCalls, treeScans } = facts;
    assert.equal(treeScans, 1, 'the sample was still attempted (and still only once)');
    assert.deepEqual(signalCalls, [], 'an unreadable sample asks nobody for a report');
    assert.equal(attempt.timedOut, true, 'the timeout verdict is unchanged by the failed diagnostic sample');
    assert.deepEqual(pr1Modules.w8OutcomeFields(attempt, timeline), baseline,
      'a rejected sample must not change a single outcome field or the TERM -> KILL order');
  });

  await t.test('an empty ps sample: same outcome, no notification', async () => {
    const facts = await pr1Modules.w8FakeAttempt({ reason: 'timeout', treeSample: '' });
    const { attempt, timeline, signalCalls } = facts;
    assert.deepEqual(signalCalls, [], 'an empty sample asks nobody for a report');
    assert.deepEqual(pr1Modules.w8OutcomeFields(attempt, timeline), baseline,
      'an empty sample must not change a single outcome field or the TERM -> KILL order');
  });

  await t.test('a throwing per-pid sender: contained, and the attempt still terminates as before', async () => {
    const facts = await pr1Modules.w8FakeAttempt({ reason: 'timeout', signalPidThrows: true });
    const { attempt, timeline, signalCalls } = facts;
    assert.deepEqual(signalCalls, [[W8_NODE_CHILD_PID, 'SIGUSR2']], 'the throwing sender was really reached for the Node child');
    assert.deepEqual(pr1Modules.w8OutcomeFields(attempt, timeline), baseline,
      'a throwing signal must not change a single outcome field or the TERM -> KILL order');
  });
});

// The real proof: a REAL `node --test` run of a fixture whose last test
// passes and then leaves a referenced handle. The launcher's direct child is the
// `node --test` parent; the stall lives in the test-file child it spawned. With
// the fix, BOTH write a report into the attempt's reportsDir -- and the child's is
// the one that names the live handle (`libuv` timer), which is exactly the evidence
// a persisted stall report was missing.
test('launcher (real processes): a stalled `node --test` file yields a report from the test-file child too, and that report names the live handle', async (t) => {
  const realSpawn = require('node:child_process').spawn;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-wp8-real-'));
  const runRoot = path.join(root, 'run');
  const relFile = 'tests/wp8-real-hang.test.js';
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, relFile), [
    "'use strict';",
    "const test = require('node:test');",
    '',
    "test('passes, then the file keeps a referenced timer alive', () => {",
    '  // Referenced on purpose (no unref): the file process can never exit, so the',
    '  // `node --test` parent prints this record and then waits forever -- the exact',
    '  // recorded incident shape (a record, never a plan).',
    '  setInterval(() => {}, 1000);',
    '});',
    '',
  ].join('\n'));
 // A REAL spawn wrapper: command, arguments and environment are forwarded
 // verbatim; it exists only to observe the ONE child the launcher owns, so the
 // parent's report can be told apart from the grandchild's by pid.
  const launched = [];
  let attempt = null;
  const reports = [];
  try {
    const launcher = new S.TestProcessLauncher({
      scheduler: new S.TestResourceScheduler({ maxConcurrent: 1 }),
      noCache: true,
      postTestStallGraceMs: 1_500,
      reportGraceMs: 2_000,
      cancelGraceMs: 500,
      terminalExitGraceMs: 1_000,
      sampleIdleCoresImpl: async () => 8, // never read the real host's idle level
      loadavgImpl: () => [0, 0, 0],
      spawnImpl(command, args, options) {
        const child = realSpawn(command, args, options);
        launched.push(child);
        return child;
      },
    });
    const result = await launcher.runSuite({
      project: 'ctm',
      rootDir: root,
      runRoot,
      lane: 'unit',
      mode: 'development',
      files: [{ file: relFile, resources: ['pure'], attempts: 1 }],
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 30_000,
      processTimeoutMs: 20_000,
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
    });
    attempt = result.tests[0].attempts[0];
 // Read every owned native artifact BEFORE this test removes its world.
 // On darwin the list also carries a native `sample.<pid>.txt` per stalled
 // direct Node child; this case is about the SIGUSR2 JSON reports only.
    for (const rel of (attempt.diagnosticReports || []).filter((reportRel) => reportRel.endsWith('.json'))) {
      const abs = path.join(root, rel);
      reports.push({
        rel,
        exists: fs.existsSync(abs),
        report: fs.existsSync(abs) ? JSON.parse(fs.readFileSync(abs, 'utf8')) : null,
      });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  assert.ok(attempt, 'the suite must report the real fixture file');
  assert.equal(launched.length, 1, 'the launcher owns exactly one direct child: the `node --test` parent');
  const parentPid = launched[0].pid;
  assert.equal(attempt.postTestStall, true, 'the post-test stall is what requested the diagnostic (not the process timeout)');
  assert.equal(attempt.timedOut, false);
  assert.deepEqual(reports.filter((entry) => !entry.exists).map((entry) => entry.rel), [], 'every recorded report path must exist and be readable');
  const parentReport = reports.find((entry) => entry.report?.header?.processId === parentPid);
  const childReport = reports.find((entry) => entry.report?.header?.processId !== parentPid);
  const reportPids = reports.map((entry) => entry.report?.header?.processId);
  const facts = JSON.stringify({
    childPid: parentPid,
    reportCount: reports.length,
    reportPids,
 // Where each report was persisted, relative to the world: the naming makes it
 // obvious that both land in the SAME per-attempt directory.
    reportRels: reports.map((entry) => entry.rel),
    reportCommandsAreTestParents: reports.map((entry) => entry.report?.header?.commandLine?.includes('--test') ?? null),
    processTreeAtKill: attempt.processTreeAtKill,
    childCommandLine: childReport?.report?.header?.commandLine,
    childTrigger: childReport?.report?.header?.trigger,
    childLibuv: childReport?.report?.libuv,
  });
  t.diagnostic(`real-process evidence ${facts}`);
 // TWO reports: the launcher's direct child AND the test-file child it spawned.
  assert.equal(reports.length, 2, `expected the parent's report and the test-file child's, got ${facts}`);
  assert.ok(parentReport, `the launcher's own child (pid ${parentPid}) must have written one: ${facts}`);
  assert.ok(childReport, `a process other than the launcher's child must have written the other: ${facts}`);
 // The parent is the process the launcher spawned; the child is `node --test`'s
 // own per-file process, which the launcher never spawned directly.
  assert.equal(parentReport.report.header.commandLine.includes('--test'), true, `the launcher's child is the \`--test\` parent: ${facts}`);
  assert.equal(childReport.report.header.commandLine.includes('--test'), false, `the test-file child is not the spawn the launcher made: ${facts}`);
  assert.equal(childReport.report.header.commandLine.some((token) => String(token).includes('wp8-real-hang.test.js')), true,
    `the child's command line must name the fixture file it is running: ${facts}`);
  assert.equal(childReport.report.header.trigger, 'Signal', 'the report is the SIGUSR2 diagnostic, not a crash dump');
 // ... and it is exactly the row the kill-time process-tree sample already
 // contained (one `ps`, reused -- never a second scan).
  const childRow = attempt.processTreeAtKill.find((row) => row.pid === childReport.report.header.processId);
  assert.ok(childRow, `the signalled descendant must be the row the kill-time sample already contained: ${facts}`);
  assert.equal(path.basename(String(childRow.command).split(/\s+/)[0]), 'node', `only a Node row may be signalled: ${facts}`);
 // The whole point: the child's report NAMES the handle that keeps the file alive.
  assert.ok(Array.isArray(childReport.report.libuv), 'a Node report carries the live libuv handle list');
  assert.equal(childReport.report.libuv.some((handle) => handle.type === 'timer' && handle.is_active === true), true,
    `the child's report must name its live timer handle: ${facts}`);
});

// ---------------------------------------------------------------------------
// Deterministic controls for the
// diagnostic OWNER. Each case drives the PUBLIC runSuite -- a single, its retry,
// a bundle member rerun, a bundle FIRST-attempt stall, the legacy
// omitted-resultPath default, and the failure seams.
//
// Clock and signals are the EXISTING sanctioned fakes, never real ones:
// - `t.mock.timers` (setTimeout/setInterval) plus r1TrackTimers()'s ledger, so
// every timer the launcher arms is fired by an explicit mocked tick;
// - r1StubProcessKill(), whose no-op recorder is the ONLY callee of the wrapper
// installed here -- the OS is never signalled, so a fabricated pid is an
// identifier this model resolves, never authority over a live process.
// The wrapper exists because production's own teardown is a GROUP broadcast
// (`safeKillTree` -> `process.kill(-pid, ...)`), which the constructor's
// `signalPidImpl` never sees; routing that modelled group's SIGTERM/SIGKILL into
// the matching modelled child's close transition is what proves the real teardown
// path without a real process.
//
// The modelled child writes its artifacts into the `--report-directory` the
// launcher ACTUALLY composed into its NODE_OPTIONS (read off the real spawn call,
// exactly like the adapter's T2 case), and the one CPU `ps` row names the MODELLED
// child being sampled. Nothing here is a source-text pin, a self-mirroring
// assertion or a helper export: the derived destination, the copy, the filter and
// the recorded reference are the production ones.
// ---------------------------------------------------------------------------
 // an IDENTIFIER this model resolves; no live process is involved
 // one mocked report-poll cadence, used to drive the launcher's own timers
 // >= the constructor's own 100 ms clamp, so the value really takes effect
 // the report-grace CAP; the poll normally ends the wait first
 // the TERM -> KILL escalation the group wrapper has to route
