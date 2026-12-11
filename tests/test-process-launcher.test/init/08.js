'use strict';
const S = require('../state');
const pr1Modules = require('../parts/03-r1-modules');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



test('only a numeric integer original delay in 1..2147483647 enables the bounded wait', async (t) => {
  await t.test('no release wait is started without a joined native close', async (st) => {
    const controller = new AbortController();
    const spawnError = Object.assign(new Error('r1 synthetic spawn throw'), { code: 'R1_SPAWN_THROW' });
 // Eligible delay, but no child ever existed, so the hard timer was never armed: the release
 // stays the OLD synchronous path (its guarded refusal is the existing negative receipt).
    const rig = pr1Modules.r1LauncherCase(st, { processTimeoutMs: 1000, callerController: controller, spawnThrow: spawnError, blockFromTryRun: 2 });
 // This unchanged legacy no-spawn control JOINS the real row first: the attempt's own async I/O
 // (fixture creation, the injected samplers) completes on later macrotasks, so a single flush
 // cannot prove settlement. Only after the join is settlement asserted.
    const row = await rig.rowPromise;
    assert.equal(rig.outcome.rowSettled, true, 'no awaited cleanup may be derived without a joined native close');
    assert.equal(rig.calls.spawns, 1, 'the spawn was attempted exactly once');
    assert.equal(row.exitCode, 3);
    assert.equal(row.attempts.length, 1, 'the attempt is never replayed');
    assert.deepEqual(row.attempts[0].cleanup.lease, { ok: false, retryable: true, leaseId: rig.world.leases[0].leaseId });
    assert.equal(rig.world.behavior.blockedTryRuns, 1, 'exactly one synchronous release attempt, with no polling');
    assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'the caller listener is disposed on the fallback unwind');
    assert.deepEqual(rig.timers.pending(), []);
  });

  for (const invalid of [1000.5, 2147483648, 0, -5, null]) {
    await t.test(`an original delay of ${String(invalid)} keeps the old synchronous release`, async (st) => {
      const rig = pr1Modules.r1LauncherCase(st, { processTimeoutMs: invalid });
      await pr1Modules.r1DriveToClose(rig);
      await S.r1Flush();
      assert.equal(rig.outcome.rowSettled, true, 'an invalid raw delay can never arm a cleanup allowance');
      const row = await rig.rowPromise;
      assert.equal(row.verdict, 'INCONCLUSIVE');
      assert.equal(row.exitCode, 3);
      assert.equal(row.attempts.length, 1, 'never rerun');
      assert.deepEqual(row.attempts[0].cleanup.lease, { ok: false, retryable: true, leaseId: rig.world.leases[0].leaseId });
      assert.equal(row.attempts[0].timedOut, false);
      assert.equal(rig.world.behavior.blockedTryRuns, 1, 'exactly one synchronous release attempt, with no poll');
      assert.deepEqual(rig.child.killCalls, []);
      assert.deepEqual(rig.timers.pending(), []);
    });
  }

  await t.test('an ABSENT option resolves to the file budget plus grace and does arm the wait', async (st) => {
 // `processTimeoutMs` is genuinely ABSENT here (the rig forwards absence verbatim, never a
 // caller-side default), so the launcher's own resolver substitutes `fileTimeoutMs + 250` --
 // a valid integer -- which means absence is an ENABLING mode, not an invalid raw value.
    const rig = pr1Modules.r1LauncherCase(st, { processTimeoutMs: undefined });
    await pr1Modules.r1DriveToClose(rig);
    await S.r1Flush();
    assert.equal(rig.outcome.rowSettled, false, 'the resolver-derived delay arms the bounded wait');
    rig.world.heal();
    await rig.advance(25);
    const row = await rig.rowPromise;
    assert.equal(row.verdict, 'PASS');
    assert.equal(row.exitCode, 0);
    assert.equal(row.attempts[0].fileTimeoutMs, 60_000, 'the rig file budget is the resolved base');
    assert.equal(row.attempts[0].processTimeoutMs, 60_250,
      'the ACTUAL resolved budget is fileTimeoutMs + 250, never a caller-side 1000 default');
    assert.deepEqual(row.attempts[0].cleanup.lease, { ok: true, alreadyReleased: false, leaseId: rig.world.leases[0].leaseId });
  });

  await t.test('an original delay of 1 arms a bounded wait that expires with the deadline', async (st) => {
    const rig = pr1Modules.r1LauncherCase(st, { processTimeoutMs: 1 });
    await pr1Modules.r1DriveToClose(rig);
    await S.r1Flush();
    assert.equal(rig.outcome.rowSettled, false, 'the smallest legal original delay really enables the bounded wait');
    await rig.advance(2, { step: 1 });
    const row = await rig.rowPromise;
    assert.equal(row.verdict, 'INCONCLUSIVE');
    assert.equal(row.exitCode, 3);
    assert.equal(row.attempts[0].timedOut, false, 'the 1ms original deadline is never rewritten into a native timeout');
    assert.deepEqual(rig.child.killCalls, []);
  });

  await t.test('an original delay of 2147483647 arms without a new cap and heals positively', async (st) => {
    const rig = pr1Modules.r1LauncherCase(st, { processTimeoutMs: 2147483647 });
    await pr1Modules.r1DriveToClose(rig);
    await S.r1Flush();
    assert.equal(rig.outcome.rowSettled, false, 'the maximum legal delay arms the bounded wait');
    rig.world.heal();
    await rig.advance(25);
    const row = await rig.rowPromise;
    assert.equal(row.verdict, 'PASS');
    assert.equal(row.exitCode, 0);
    assert.deepEqual(row.attempts[0].cleanup.lease, { ok: true, alreadyReleased: false, leaseId: rig.world.leases[0].leaseId });
    assert.equal(rig.calls.spawns, 1);
    assert.deepEqual(rig.timers.pending(), []);
  });
});

test('a fault while closing the output artifact unwinds through the synchronous fallback, leaving no timer or listener', async (t) => {
  const controller = new AbortController();
  const rig = pr1Modules.r1LauncherCase(t, { processTimeoutMs: 1000, callerController: controller, fsFault: true });
  await pr1Modules.r1DriveToClose(rig);
  await S.r1Flush();
  await rig.rowPromise;
  assert.equal(rig.calls.closeFaults >= 1, true, 'the injected reporting fault really happened');
  assert.equal(rig.outcome.rowSettled, true, 'the reporting fault settles the attempt instead of arming a cleanup allowance');
  assert.ok(rig.outcome.error, 'the reporting fault is the attempt outcome');
  assert.equal(rig.outcome.row, null);
  assert.equal(rig.world.behavior.blockedTryRuns, 1,
    'the fallback release is the OLD synchronous path: exactly one attempt and never a poll');
  assert.equal(rig.releaseFailures.length, 1, 'the negative fallback receipt notifies the observer exactly once');
  assert.deepEqual(rig.child.killCalls, []);
  assert.deepEqual(rig.kill.calls, []);
  assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'the caller listener is disposed on the reporting-fault unwind');
  assert.deepEqual(rig.timers.pending(), [], 'no timer survives the reporting-fault unwind');
});

test('gate parent prerequisite: coverage CLI prepares, collects, projects, and reports established evidence', (t) => {
  const evidence = require('../../../tools/test-gate-coverage');
  const consumer = require('../../../tools/test-plan-consumer');
  const tree = 'c'.repeat(40);
  const fixture = S.gateEvidenceFixture(t);
  const paths = {
    root: ['tests/root-a.test.js', 'tests/root-b.test.js', 'tests/root-c.test.js'],
    'shared-storage': ['packages/shared/storage/tests/store-a.test.js', 'packages/shared/storage/tests-integration/store-b.test.js', 'packages/shared/storage/tests-e2e/store-c.test.js'],
    'create-memda': ['packages/installer/tests/package-a.test.js', 'packages/installer/tests-integration/package-b.test.js', 'packages/installer/tests-slow/package-c.test.js'],
    ctm: ['packages/ctm/tests/ctm-a.test.js', 'packages/ctm/tests-integration/ctm-b.test.js', 'packages/ctm/tests-e2e/ctm-c.test.js'],
    'memda': ['packages/agent/tests/memda-a.test.js', 'packages/agent/tests-integration/memda-b.test.js', 'packages/agent/tests-slow/memda-c.test.js'],
  };
  const dispositions = Object.entries(paths).flatMap(([project, [a, b, c]]) => [
    { file: a, project, disposition: 'run' },
    { file: b, project, disposition: 'scheduled-broad-lane' },
    { file: c, project, disposition: 'not-impacted' },
  ]);
  dispositions.push({ file: 'packages/ctm/tests/rendering/deferred.spec.js', project: 'browser', disposition: 'deferred-full-release', obligation: 'complete-non-soak-browser-release' });
  const fallbackFile = {
    root: 'bin/root-owner.js', 'shared-storage': 'packages/shared/storage/lib/owner.js',
    'create-memda': 'packages/installer/lib/owner.js', ctm: 'packages/ctm/lib/owner.js', 'memda': 'packages/agent/lib/owner.js',
  };
  const uncertainty = Object.entries(fallbackFile).map(([component, file]) => ({ file, fallback: 'component', component }));
  const plan = { version: 1, changes: [], dispositions, uncertainty };
  fs.writeFileSync(fixture.planPath, JSON.stringify(plan));
  for (const file of [...dispositions.map((row) => row.file), ...uncertainty.map((row) => row.file)]) S.gateEvidenceFile(fixture.repoRoot, file);

  let stdout = '';
  let stderr = '';
  const out = { write(chunk) { stdout += String(chunk); return true; } };
  const err = { write(chunk) { stderr += String(chunk); return true; } };
  const cli = (argv) => {
    stdout = '';
    stderr = '';
    const code = evidence.runCoverageCli(argv, { stdout: out, stderr: err });
    return { code, stdout, stderr };
  };

  const cliPrepare = path.join(fixture.gateRoot, 'cli-prepared');
  const prepared = cli(['prepare', '--directory', cliPrepare, '--phase', 'root-unit', '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath]);
  assert.equal(prepared.code, 0);
  assert.equal(prepared.stdout, '');
  assert.equal(prepared.stderr, '');
  assert.equal(fs.statSync(cliPrepare).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(cliPrepare, 'request.json')).mode & 0o777, 0o600);

  const partialInvocations = [];
  for (const [project, [file]] of Object.entries(paths)) {
    const directory = path.join(fixture.gateRoot, `partial-${project}`);
    evidence.prepareGateInvocation(directory, { phase: `${project}-partial`, repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
    const handle = evidence.startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [file] });
    const receiptPath = path.join(fixture.root, `partial-${project}-receipt.json`);
    S.gateEvidenceReceipt(receiptPath, { tree, files: [file], planPath: fs.realpathSync(fixture.planPath) });
    evidence.completeGateInvocation(handle, { receiptPath });
    partialInvocations.push(directory);
  }
  const invocationArgs = partialInvocations.flatMap((directory) => ['--invocation', directory]);
  const collected = cli(['collect', '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, ...invocationArgs]);
  assert.equal(collected.code, 0, collected.stderr);
  assert.deepEqual(JSON.parse(collected.stdout).coveredFiles.sort(), Object.values(paths).map(([file]) => file).sort());

  for (const [project, [a, b, c]] of Object.entries(paths)) {
    const projected = cli(['project', '--project', project, '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, ...invocationArgs]);
    assert.equal(projected.code, 0, `${project}: ${projected.stderr}`);
    assert.equal(projected.stdout, [b, c].sort().join('\0') + '\0', `${project} includes scheduled/component obligations and excludes covered/browser rows`);
    assert.equal(projected.stdout.includes('deferred.spec.js'), false);
    assert.notEqual(projected.stdout, [a, b, c].join('\0') + '\0');
  }

  const inProgressDirectory = path.join(fixture.gateRoot, 'in-progress-expected');
  evidence.prepareGateInvocation(inProgressDirectory, { phase: 'in-progress', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  evidence.startGateInvocation(inProgressDirectory, {
    repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [paths.root[0]],
  });
  const inProgressArgs = ['--invocation', inProgressDirectory];
  const inProgressCollect = cli(['collect', '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, ...inProgressArgs]);
  assert.equal(inProgressCollect.code, 3, 'started-but-incomplete evidence is not empty coverage');
  const inProgressProject = cli(['project', '--project', 'root', '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, ...inProgressArgs]);
  assert.equal(inProgressProject.code, 3, 'project projection still validates scheduled invocations');
  const inProgressReportPath = path.join(fixture.root, 'in-progress-unknown-report.json');
  const inProgressCheck = cli(['check', '--output', inProgressReportPath, '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, ...inProgressArgs]);
  assert.equal(inProgressCheck.code, 3);
  const inProgressReport = JSON.parse(fs.readFileSync(inProgressReportPath, 'utf8'));
  assert.equal(inProgressReport.coverageStatus, 'UNKNOWN');
  assert.deepEqual(inProgressReport.invocationDirs, [fs.realpathSync(inProgressDirectory)]);
  assert.equal(inProgressReport.requiredFiles, null);
  assert.equal(inProgressReport.coveredFiles, null);
  assert.equal(inProgressReport.missingFiles, null);

  const missingExpectedDirectory = path.join(fixture.gateRoot, 'missing-expected');
  const missingExpectedReportPath = path.join(fixture.root, 'missing-expected-report.json');
  const missingExpected = cli([
    'check', '--output', missingExpectedReportPath, '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath,
    '--invocation', missingExpectedDirectory,
  ]);
  assert.equal(missingExpected.code, 3);
  const missingExpectedReport = JSON.parse(fs.readFileSync(missingExpectedReportPath, 'utf8'));
  assert.equal(missingExpectedReport.coverageStatus, 'UNKNOWN');
  assert.deepEqual(missingExpectedReport.invocationDirs, [missingExpectedDirectory], 'a missing expected directory remains named in the report');
  assert.equal(missingExpectedReport.requiredFiles, null);
  assert.equal(missingExpectedReport.coveredFiles, null);
  assert.equal(missingExpectedReport.missingFiles, null);

  const noPlanUnfinished = path.join(fixture.gateRoot, 'no-plan-unfinished');
  evidence.prepareGateInvocation(noPlanUnfinished, { phase: 'no-plan-unfinished', repoRoot: fixture.repoRoot, tree });
  evidence.startGateInvocation(noPlanUnfinished, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, files: [paths.root[0]] });
  const noPlanUnfinishedProject = cli([
    'project', '--project', 'root', '--repo-root', fixture.repoRoot, '--tree', tree, '--invocation', noPlanUnfinished,
  ]);
  assert.equal(noPlanUnfinishedProject.code, 3, 'no-plan project projection still validates every supplied invocation');

  const tamperedDirectory = partialInvocations[0];
  const tamperedCompletion = JSON.parse(fs.readFileSync(path.join(tamperedDirectory, 'completed.json'), 'utf8'));
  const tamperedReceiptPath = tamperedCompletion.receiptPath;
  const originalReceiptBytes = fs.readFileSync(tamperedReceiptPath);
  fs.appendFileSync(tamperedReceiptPath, ' ');
  const tamperedCollect = cli(['collect', '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, '--invocation', tamperedDirectory]);
  assert.equal(tamperedCollect.code, 3, 'receipt byte tampering invalidates collection');
  fs.writeFileSync(tamperedReceiptPath, originalReceiptBytes);
  const restoredCollect = cli(['collect', '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, '--invocation', tamperedDirectory]);
  assert.equal(restoredCollect.code, 0, restoredCollect.stderr);
  assert.deepEqual(JSON.parse(restoredCollect.stdout).coveredFiles, [paths.root[0]], 'exact receipt restoration re-establishes collection');
  const duplicateInvocation = cli([
    'collect', '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath,
    '--invocation', tamperedDirectory, '--invocation', tamperedDirectory,
  ]);
  assert.equal(duplicateInvocation.code, 3, 'duplicate invocation claims remain invalid');

  const missingReportPath = path.join(fixture.root, 'missing-coverage-report.json');
  const missingCheck = cli(['check', '--output', missingReportPath, '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, ...invocationArgs]);
  assert.equal(missingCheck.code, 3);
  assert.equal(missingCheck.stdout, '');
  const missingReport = JSON.parse(fs.readFileSync(missingReportPath, 'utf8'));
  assert.equal(missingReport.coverageStatus, 'UNKNOWN');
  assert.equal(missingReport.planProvided, true);
  assert.equal(missingReport.repoRoot, fs.realpathSync(fixture.repoRoot));
  assert.equal(missingReport.tree, tree);
  assert.equal(missingReport.planPath, fs.realpathSync(fixture.planPath));
  assert.equal(missingReport.planDigest, require('node:crypto').createHash('sha256').update(fs.readFileSync(fixture.planPath)).digest('hex'));
  assert.deepEqual(missingReport.invocationDirs, partialInvocations.map((directory) => fs.realpathSync(directory)));
  assert.deepEqual(new Set(missingReport.requiredFiles), new Set(consumer.requiredPlanFiles(plan)));
  assert.deepEqual(new Set(missingReport.coveredFiles), new Set(Object.values(paths).map(([file]) => file)));
  assert.deepEqual(new Set(missingReport.missingFiles), new Set(Object.values(paths).flatMap(([, b, c]) => [b, c])));

  const completeDirectory = path.join(fixture.gateRoot, 'complete-all-node');
  evidence.prepareGateInvocation(completeDirectory, { phase: 'complete-all-node', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  const required = consumer.requiredPlanFiles(plan);
  const completeHandle = evidence.startGateInvocation(completeDirectory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: required });
  const failedReceiptPath = path.join(fixture.root, 'native-fail-still-covers.json');
  S.gateEvidenceReceipt(failedReceiptPath, { tree, files: required, verdict: 'FAIL', planPath: fs.realpathSync(fixture.planPath) });
  evidence.completeGateInvocation(completeHandle, { receiptPath: failedReceiptPath });
  const completeReportPath = path.join(fixture.root, 'complete-coverage-report.json');
  const completeCheck = cli(['check', '--output', completeReportPath, '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', fixture.planPath, '--invocation', completeDirectory]);
  assert.equal(completeCheck.code, 0, completeCheck.stderr);
  assert.equal(completeCheck.stdout, '');
  const completeReport = JSON.parse(fs.readFileSync(completeReportPath, 'utf8'));
  assert.equal(completeReport.coverageStatus, 'COMPLETE');
  assert.deepEqual(new Set(completeReport.requiredFiles), new Set(required));
  assert.deepEqual(new Set(completeReport.coveredFiles), new Set(required));
  assert.deepEqual(completeReport.missingFiles, []);
  assert.equal(JSON.parse(fs.readFileSync(failedReceiptPath, 'utf8')).verdict, 'FAIL', 'coverage completeness never rewrites native verdict');

  const noPlanDirectory = path.join(fixture.gateRoot, 'no-plan-empty');
  evidence.prepareGateInvocation(noPlanDirectory, { phase: 'no-plan-empty', repoRoot: fixture.repoRoot, tree });
  evidence.completeEmptyGateInvocation(noPlanDirectory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree });
  const noPlanReportPath = path.join(fixture.root, 'no-plan-report.json');
  const noPlanCheck = cli(['check', '--output', noPlanReportPath, '--repo-root', fixture.repoRoot, '--tree', tree, '--invocation', noPlanDirectory]);
  assert.equal(noPlanCheck.code, 0);
  const noPlanReport = JSON.parse(fs.readFileSync(noPlanReportPath, 'utf8'));
  assert.equal(noPlanReport.planProvided, false);
  assert.equal(noPlanReport.planPath, null);
  assert.equal(noPlanReport.planDigest, null);
  assert.deepEqual(noPlanReport.requiredFiles, []);
  assert.deepEqual(noPlanReport.coveredFiles, []);
  assert.deepEqual(noPlanReport.missingFiles, []);
  const noPlanProjection = cli(['project', '--project', 'root', '--repo-root', fixture.repoRoot, '--tree', tree, '--invocation', noPlanDirectory]);
  assert.equal(noPlanProjection.code, 0);
  assert.equal(noPlanProjection.stdout, '');
});

test('gate parent prerequisite: coverage CLI rejects malformed authority and keeps unknown report fields null', (t) => {
  const evidence = require('../../../tools/test-gate-coverage');
  const tree = 'd'.repeat(40);
  const fixture = S.gateEvidenceFixture(t);
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: { write(chunk) { stdout += String(chunk); return true; } },
    stderr: { write(chunk) { stderr += String(chunk); return true; } },
  };
  const cli = (argv) => {
    stdout = '';
    stderr = '';
    const code = evidence.runCoverageCli(argv, io);
    return { code, stdout, stderr };
  };
  const invalid = [
    [], ['unknown'], ['prepare'], ['prepare', '--directory'],
    ['prepare', '--directory', path.join(fixture.gateRoot, 'must-not-exist'), '--phase', 'root', '--repo-root', fixture.repoRoot],
    ['prepare', '--directory', path.join(fixture.gateRoot, 'must-not-exist'), '--phase', 'root', '--repo-root', fixture.repoRoot, '--tree', tree, '--unknown', 'SECRET_RAW'],
    ['prepare', '--directory', path.join(fixture.gateRoot, 'must-not-exist'), '--directory', path.join(fixture.gateRoot, 'other'), '--phase', 'root', '--repo-root', fixture.repoRoot, '--tree', tree],
    ['project', '--project', 'browser', '--repo-root', fixture.repoRoot, '--tree', tree],
    ['project', '--project', 'root', '--repo-root', fixture.repoRoot, '--tree', tree, '--output', 'SECRET_RAW'],
    ['check', '--output', path.join(fixture.root, 'partial-report'), '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', ''],
  ];
  for (const argv of invalid) {
    const result = cli(argv);
    assert.equal(result.code, 3, argv.join(' '));
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.includes('SECRET_RAW'), false);
    assert.equal(result.stderr.includes('stack'), false);
  }
  assert.equal(fs.existsSync(path.join(fixture.gateRoot, 'must-not-exist')), false, 'invalid prepare arguments create no authority');

  const malformedPlanPath = path.join(fixture.root, 'malformed-explicit-plan.json');
  fs.writeFileSync(malformedPlanPath, '{bad json');
  const unknownReportPath = path.join(fixture.root, 'unknown-plan-report.json');
  const unknown = cli(['check', '--output', unknownReportPath, '--repo-root', fixture.repoRoot, '--tree', tree, '--plan', malformedPlanPath]);
  assert.equal(unknown.code, 3);
  assert.equal(unknown.stdout, '');
  assert.equal(unknown.stderr.includes('bad json'), false);
  const report = JSON.parse(fs.readFileSync(unknownReportPath, 'utf8'));
  assert.equal(report.coverageStatus, 'UNKNOWN');
  assert.equal(report.planProvided, true);
  assert.equal(report.planPath, null);
  assert.equal(report.planDigest, null);
  assert.equal(report.requiredFiles, null);
  assert.equal(report.coveredFiles, null);
  assert.equal(report.missingFiles, null);

  const protectedReportPath = path.join(fixture.root, 'preexisting-report.json');
  const originalBytes = Buffer.from('preserve report bytes');
  fs.writeFileSync(protectedReportPath, originalBytes, { mode: 0o600 });
  const noClobber = cli(['check', '--output', protectedReportPath, '--repo-root', fixture.repoRoot, '--tree', tree]);
  assert.equal(noClobber.code, 3);
  assert.deepEqual(fs.readFileSync(protectedReportPath), originalBytes);
});

test('gate parent prerequisite: coverage CLI report close failure is bounded and leaves residue', (t) => {
  const evidence = require('../../../tools/test-gate-coverage');
  const fixture = S.gateEvidenceFixture(t);
  const tree = 'e'.repeat(40);
  const invocation = path.join(fixture.gateRoot, 'close-fault-empty');
  evidence.prepareGateInvocation(invocation, { phase: 'close-fault', repoRoot: fixture.repoRoot, tree });
  evidence.completeEmptyGateInvocation(invocation, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree });
  const reportPath = path.join(fixture.root, 'close-fault-report.json');
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  const openPathByFd = new Map();
  let lastClosedReportFd;
  let closeAttempts = 0;
  let repeatedCloseAttempts = 0;
  fs.openSync = function wrappedOpen(file, ...args) {
    const fd = originalOpen.call(fs, file, ...args);
    if (typeof file === 'string') {
      const openedPath = path.resolve(file);
      openPathByFd.set(fd, openedPath);
      if (lastClosedReportFd === fd) lastClosedReportFd = undefined;
    }
    return fd;
  };
  fs.closeSync = function wrappedClose(fd) {
    const openedPath = openPathByFd.get(fd);
    if (openedPath === reportPath) {
      openPathByFd.delete(fd);
      lastClosedReportFd = fd;
      closeAttempts += 1;
      originalClose.call(fs, fd);
      throw new Error('SECRET_REPORT_CLOSE_FAILURE');
    }
    if (lastClosedReportFd === fd && openedPath === undefined) {
      repeatedCloseAttempts += 1;
      throw new Error('SECRET_REPORT_CLOSE_RETRY');
    }
    openPathByFd.delete(fd);
    return originalClose.call(fs, fd);
  };
  let result;
  let stdout = '';
  let stderr = '';
  try {
    result = evidence.runCoverageCli([
      'check', '--output', reportPath, '--repo-root', fixture.repoRoot, '--tree', tree, '--invocation', invocation,
    ], {
      stdout: { write(chunk) { stdout += String(chunk); return true; } },
      stderr: { write(chunk) { stderr += String(chunk); return true; } },
    });
  } finally {
    fs.openSync = originalOpen;
    fs.closeSync = originalClose;
  }
  assert.equal(result, 3);
  assert.equal(stdout, '');
  assert.equal(stderr.includes('SECRET_REPORT_CLOSE_FAILURE'), false);
  assert.equal(closeAttempts, 1);
  assert.equal(repeatedCloseAttempts, 0);
  assert.equal(fs.existsSync(reportPath), true, 'partial report residue is retained after close failure');
});

// Producer evidence primitive: records in these tests are synthetic
// filesystem fixtures, not evidence from an actual gate or adapter run.
test('gate invocation evidence publishes and reconciles exact receipt rows across Node project roots', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const tree = 'a'.repeat(40);
  const expected = [
    ['tests/root-a.test.js', 'root', 'run'],
    ['tests/root-b.test.js', 'root', 'not-impacted'],
    ['packages/shared/tests/store.test.js', 'shared-storage', 'scheduled-broad-lane'],
    ['packages/ctm/tests/ctm.test.js', 'ctm', 'run'],
    ['packages/agent/tests/memda.test.js', 'memda', 'run'],
    ['packages/installer/tests/package.test.js', 'create-memda', 'run'],
    ['packages/ctm/tests/rendering/visual.spec.js', 'browser', 'run'],
    ['packages/ctm/tests/rendering/deferred.spec.js', 'browser', 'deferred-full-release', 'complete-non-soak-browser-release'],
  ];
  const uncertainty = [{ file: 'bin/changed.js', reason: 'component-owner', fallback: 'component', component: 'root' }];
  const dispositions = expected.map(([file, project, disposition, obligation]) => ({
    file, project, disposition, ...(obligation === undefined ? {} : { obligation }),
  }));
  const fixture = S.gateEvidenceFixture(t, { dispositions, uncertainty });
  const projectRoots = {
    root: fixture.repoRoot,
    'shared-storage': path.join(fixture.repoRoot, 'packages/shared'),
    ctm: path.join(fixture.repoRoot, 'packages/ctm'),
    'memda': path.join(fixture.repoRoot, S.MEMDA_PROJECT_DIR),
    'create-memda': path.join(fixture.repoRoot, 'packages/installer'),
  };
  const required = [
    ['root', ['tests/root-a.test.js', 'tests/root-b.test.js']],
    ['shared-storage', ['tests/store.test.js']],
    ['ctm', ['tests/ctm.test.js']],
    ['memda', ['tests/memda.test.js']],
    ['create-memda', ['tests/package.test.js']],
  ];
  for (const [project, files] of required) for (const file of files) S.gateEvidenceFile(projectRoots[project], file);

  const invocationDirs = [];
  for (const [index, [project, files]] of required.entries()) {
    const directory = path.join(fixture.gateRoot, `run-${index}`);
    const request = prepareGateInvocation(directory, { phase: `${project}-tests`, repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
    assert.equal(request.version, 1);
    const startEntries = project === 'root'
      ? [{ bundle: { id: 'fixture-bundle', files } }]
      : project === 'ctm'
        ? files.map((file) => path.join(projectRoots[project], ...file.split('/')))
        : files;
    const handle = startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: projectRoots[project], tree, planPath: fixture.planPath, files: startEntries });
    const receiptPath = path.join(fixture.root, `receipt-${index}.json`);
    S.gateEvidenceReceipt(receiptPath, { tree, files, planPath: fs.realpathSync(fixture.planPath) });
    const completed = completeGateInvocation(handle, { receiptPath });
    assert.equal(completed.state, 'completed');
    invocationDirs.push(directory);
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700, 'invocation directory is private');
    const started = JSON.parse(fs.readFileSync(path.join(directory, 'started.json'), 'utf8'));
    const repoFiles = files.map((file) => path.relative(fixture.repoRoot, path.join(projectRoots[project], ...file.split('/'))).split(path.sep).join('/')).sort();
    assert.deepEqual(started.requestedFiles, repoFiles, 'requested files are sorted repository-relative POSIX identities');
    for (const record of ['request.json', 'started.json', 'completed.json']) {
      assert.equal(fs.statSync(path.join(directory, record)).mode & 0o777, 0o600, `${record} is private`);
    }
  }

  const coverage = reconcileGateCoverage({ invocationDirs, repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  assert.deepEqual(coverage.requiredFiles, [
    'tests/root-a.test.js', 'tests/root-b.test.js', 'packages/shared/tests/store.test.js',
    'packages/ctm/tests/ctm.test.js', 'packages/agent/tests/memda.test.js', 'packages/installer/tests/package.test.js',
  ]);
  assert.deepEqual(new Set(coverage.coveredFiles), new Set(coverage.requiredFiles));
  assert.deepEqual(coverage.missingFiles, []);
});

test('gate invocation evidence distinguishes valid empty completion from unfinished or missing evidence', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeEmptyGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const tree = 'c'.repeat(40);
  const fixture = S.gateEvidenceFixture(t);
  const emptyDir = path.join(fixture.gateRoot, 'empty');
  prepareGateInvocation(emptyDir, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree });
  const empty = completeEmptyGateInvocation(emptyDir, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree });
  assert.equal(empty.state, 'empty');
  assert.equal(empty.receiptPath, null);
  assert.deepEqual(reconcileGateCoverage({ invocationDirs: [emptyDir], repoRoot: fixture.repoRoot, tree }), {
    requiredFiles: [], coveredFiles: [], missingFiles: [],
  });
  assert.deepEqual(reconcileGateCoverage({ invocationDirs: [], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }), {
    requiredFiles: [], coveredFiles: [], missingFiles: [],
  });

  const requiredFixture = S.gateEvidenceFixture(t, {
    dispositions: [{ file: 'tests/required.test.js', project: 'root', disposition: 'scheduled-broad-lane' }],
  });
  const missing = S.expectGateEvidenceError(assert, () => reconcileGateCoverage({
    invocationDirs: [], repoRoot: requiredFixture.repoRoot, tree: 'e'.repeat(40), planPath: requiredFixture.planPath,
  }));
  assert.deepEqual(missing.coverage, {
    requiredFiles: ['tests/required.test.js'], coveredFiles: [], missingFiles: ['tests/required.test.js'],
  });

  S.gateEvidenceFile(fixture.repoRoot, 'tests/unfinished.test.js');
  const unfinishedDir = path.join(fixture.gateRoot, 'unfinished');
  prepareGateInvocation(unfinishedDir, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree });
  startGateInvocation(unfinishedDir, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, files: ['tests/unfinished.test.js'] });
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [unfinishedDir], repoRoot: fixture.repoRoot, tree }));
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [path.join(fixture.gateRoot, 'vanished')], repoRoot: fixture.repoRoot, tree }));
});

test('gate invocation evidence rejects invalid authority, paths, duplicate claims, and tampered receipts', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeGateInvocation, reconcileGateCoverage, isGateEvidenceError } = require('../../../tools/test-gate-coverage');
  const tree = 'd'.repeat(40);
  const plan = { version: 1, changes: [], dispositions: [{ file: 'tests/owned.test.js', project: 'root', disposition: 'run' }], uncertainty: [] };
  const fixture = S.gateEvidenceFixture(t, { dispositions: plan.dispositions });
  S.gateEvidenceFile(fixture.repoRoot, 'tests/owned.test.js');
  const invalidPlanPath = path.join(fixture.root, 'invalid-plan.json');
  fs.writeFileSync(invalidPlanPath, '{broken');
  S.expectGateEvidenceError(assert, () => prepareGateInvocation(path.join(fixture.gateRoot, 'bad-plan'), { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: invalidPlanPath }));
  assert.equal(fs.existsSync(path.join(fixture.gateRoot, 'bad-plan')), false, 'invalid plan must not create prepared evidence');

  const directory = path.join(fixture.gateRoot, 'claimed');
  prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  const requestPath = path.join(directory, 'request.json');
  const originalRequest = fs.readFileSync(requestPath, 'utf8');
  S.expectGateEvidenceError(assert, () => prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  assert.equal(fs.readFileSync(requestPath, 'utf8'), originalRequest, 'a pre-existing invocation remains untouched');
  const symlinkPath = path.join(fixture.gateRoot, 'symlink-invocation');
  fs.symlinkSync(directory, symlinkPath);
  S.expectGateEvidenceError(assert, () => prepareGateInvocation(symlinkPath, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  const unsafeRequests = [
    ['../escape.test.js'],
    ['/absolute.test.js'],
    ['tests/owned.test.js', 'tests/owned.test.js'],
    [{ bundle: { files: ['tests/owned.test.js'] } }],
    [{ bundle: { id: 'empty', files: [] } }],
    [{ bundle: { id: 'non-string', files: [42] } }],
    [{ bundle: { id: 'dup', files: ['tests/owned.test.js', 'tests/owned.test.js'] } }],
    [{ bundle: { id: 'bad', files: ['../escape.test.js'] } }],
  ];
  const outsideFile = S.gateEvidenceFile(fixture.root, 'outside.test.js');
  fs.symlinkSync(outsideFile, path.join(fixture.repoRoot, 'tests', 'escape.test.js'));
  unsafeRequests.push(['tests/escape.test.js'], ['tests/missing.test.js']);
  for (const files of unsafeRequests) {
    S.expectGateEvidenceError(assert, () => startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files }));
  }

  const wrongRepo = path.join(fixture.root, 'other-repo');
  const outsideProject = path.join(fixture.root, 'outside-project');
  fs.mkdirSync(wrongRepo);
  fs.mkdirSync(outsideProject);
  S.expectGateEvidenceError(assert, () => startGateInvocation(directory, { repoRoot: wrongRepo, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: ['tests/owned.test.js'] }));
  S.expectGateEvidenceError(assert, () => startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: outsideProject, tree, planPath: fixture.planPath, files: ['tests/owned.test.js'] }));
  S.expectGateEvidenceError(assert, () => startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree: 'e'.repeat(40), planPath: fixture.planPath, files: ['tests/owned.test.js'] }));
  const originalPlan = fs.readFileSync(fixture.planPath, 'utf8');
  fs.appendFileSync(fixture.planPath, ' ');
  S.expectGateEvidenceError(assert, () => startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: ['tests/owned.test.js'] }));
  fs.writeFileSync(fixture.planPath, originalPlan);

  const handle = startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: ['tests/owned.test.js'] });
  S.expectGateEvidenceError(assert, () => startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: ['tests/owned.test.js'] }));
  const receiptPath = path.join(fixture.root, 'receipt.json');
  S.gateEvidenceReceipt(receiptPath, { tree, files: ['tests/owned.test.js'], verdict: 'FAIL', planPath: fs.realpathSync(fixture.planPath) });
  const record = completeGateInvocation(handle, { receiptPath });
  assert.equal(record.state, 'completed');
  S.expectGateEvidenceError(assert, () => completeGateInvocation(handle, { receiptPath }));
  const covered = reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  assert.deepEqual(new Set(covered.coveredFiles), new Set(['tests/owned.test.js']), 'a real FAIL row remains coverage evidence without changing its verdict');
  assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).verdict, 'FAIL');
  assert.equal(isGateEvidenceError(new Error('ordinary error')), false);

  const requestRecordPath = path.join(directory, 'request.json');
  const requestBytes = fs.readFileSync(requestRecordPath);
  const alteredRequest = JSON.parse(requestBytes.toString('utf8'));
  alteredRequest.invocationId = '00000000-0000-4000-8000-000000000000';
  fs.writeFileSync(requestRecordPath, JSON.stringify(alteredRequest));
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  fs.writeFileSync(requestRecordPath, requestBytes);
  assert.deepEqual(new Set(reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }).coveredFiles), new Set(['tests/owned.test.js']));
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree: 'e'.repeat(40), planPath: fixture.planPath }));
  const changedPlan = fs.readFileSync(fixture.planPath);
  fs.appendFileSync(fixture.planPath, ' ');
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  fs.writeFileSync(fixture.planPath, changedPlan);
  assert.deepEqual(new Set(reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }).coveredFiles), new Set(['tests/owned.test.js']));
  for (const recordName of ['request.json', 'started.json', 'completed.json']) {
    const recordPath = path.join(directory, recordName);
    const bytes = fs.readFileSync(recordPath);
    fs.unlinkSync(recordPath);
    S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
    fs.writeFileSync(recordPath, bytes, { flag: 'wx', mode: 0o600 });
    assert.equal(fs.statSync(recordPath).mode & 0o777, 0o600, `${recordName} restoration retains its private mode`);
    assert.deepEqual(new Set(reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }).coveredFiles), new Set(['tests/owned.test.js']), `${recordName} restoration restores valid evidence`);
  }

  const originalReceipt = fs.readFileSync(receiptPath);
  fs.appendFileSync(receiptPath, 'tamper');
  const invalidEvidence = S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  assert.equal(isGateEvidenceError(invalidEvidence), true);
  fs.writeFileSync(receiptPath, originalReceipt);
  assert.deepEqual(new Set(reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }).coveredFiles), new Set(['tests/owned.test.js']), 'restoring exact receipt bytes restores valid evidence');
  const duplicateDirsError = S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [directory, directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  assert.equal(isGateEvidenceError(duplicateDirsError), true, 'the exact duplicate-directory control starts from valid evidence');
  const duplicate = path.join(fixture.gateRoot, 'duplicate-reference');
  fs.symlinkSync(directory, duplicate);
  const symlinkAliasError = S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [directory, duplicate], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  assert.equal(isGateEvidenceError(symlinkAliasError), true, 'the symlink-alias control also starts from valid evidence');
});

test('gate invocation evidence rejects receipt/request mismatches and duplicate current coverage', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const tree = 'f'.repeat(40);
  const relative = 'tests/owner.test.js';
  const fixture = S.gateEvidenceFixture(t, { dispositions: [{ file: relative, project: 'root', disposition: 'run' }] });
  S.gateEvidenceFile(fixture.repoRoot, relative);
  S.gateEvidenceFile(fixture.repoRoot, 'tests/other.test.js');
  const makeInvocation = (name, receiptFiles) => {
    const directory = path.join(fixture.gateRoot, name);
    prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
    const handle = startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [relative] });
    const receiptPath = path.join(fixture.root, `${name}-receipt.json`);
    S.gateEvidenceReceipt(receiptPath, { tree, files: receiptFiles, planPath: fs.realpathSync(fixture.planPath) });
    completeGateInvocation(handle, { receiptPath });
    return directory;
  };

  const mismatchDir = makeInvocation('mismatch', ['tests/other.test.js']);
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [mismatchDir], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  const duplicateRowsDir = makeInvocation('duplicate-rows', [relative, relative]);
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [duplicateRowsDir], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
  const first = makeInvocation('first-coverage', [relative]);
  const second = makeInvocation('second-coverage', [relative]);
  S.expectGateEvidenceError(assert, () => reconcileGateCoverage({ invocationDirs: [first, second], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }));
});

test('gate invocation evidence isolates producer, record, receipt, and no-clobber failures', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const tree = '9'.repeat(40);
  const relative = 'tests/owner.test.js';
  const fixture = S.gateEvidenceFixture(t, { dispositions: [{ file: relative, project: 'root', disposition: 'run' }] });
  S.gateEvidenceFile(fixture.repoRoot, relative);

  const directory = path.join(fixture.gateRoot, 'valid');
  prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  const handle = startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [relative] });
  const receiptPath = path.join(fixture.root, 'valid-receipt.json');
  S.gateEvidenceReceipt(receiptPath, { tree, files: [relative], planPath: fs.realpathSync(fixture.planPath) });
  completeGateInvocation(handle, { receiptPath });
  const reconcile = () => reconcileGateCoverage({ invocationDirs: [directory], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  assert.deepEqual(new Set(reconcile().coveredFiles), new Set([relative]));

  const completedPath = path.join(directory, 'completed.json');
  const completedBytes = fs.readFileSync(completedPath);
  const completed = JSON.parse(completedBytes.toString('utf8'));
  completed.producerPid = process.pid + 1;
  fs.writeFileSync(completedPath, JSON.stringify(completed));
  S.expectGateEvidenceError(assert, reconcile);
  fs.writeFileSync(completedPath, completedBytes);
  assert.deepEqual(new Set(reconcile().coveredFiles), new Set([relative]), 'restoring the actual producer identity restores valid evidence');

  for (const recordName of ['request.json', 'started.json', 'completed.json']) {
    const recordPath = path.join(directory, recordName);
    const bytes = fs.readFileSync(recordPath);
    const syntheticSecret = 'SYNTHETIC_RECORD_SECRET_MUST_NOT_LEAK';
    fs.writeFileSync(recordPath, recordName === 'request.json' ? `{"token":"${syntheticSecret}"` : '{malformed');
    const malformedRecordError = S.expectGateEvidenceError(assert, reconcile);
    if (recordName === 'request.json') {
      assert.equal(malformedRecordError.message.includes(syntheticSecret), false);
      assert.equal(malformedRecordError.stack.includes(syntheticSecret), false);
    }
    fs.writeFileSync(recordPath, bytes);
    assert.deepEqual(new Set(reconcile().coveredFiles), new Set([relative]), `${recordName} malformed-JSON control has a valid positive restoration`);
  }

  const heldReceipt = path.join(fixture.root, 'held-receipt.json');
  fs.renameSync(receiptPath, heldReceipt);
  S.expectGateEvidenceError(assert, reconcile);
  fs.renameSync(heldReceipt, receiptPath);
  assert.deepEqual(new Set(reconcile().coveredFiles), new Set([relative]), 'restoring the exact receipt path restores valid evidence');

  const schemaDir = path.join(fixture.gateRoot, 'schema-retry');
  prepareGateInvocation(schemaDir, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  const schemaHandle = startGateInvocation(schemaDir, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [relative] });
  const schemaReceipt = path.join(fixture.root, 'schema-receipt.json');
  S.gateEvidenceReceipt(schemaReceipt, { tree, files: [relative], planPath: fs.realpathSync(fixture.planPath) });
  const schemaBytes = fs.readFileSync(schemaReceipt);
  const malformedSchema = JSON.parse(schemaBytes.toString('utf8'));
  delete malformedSchema.startedAt;
  fs.writeFileSync(schemaReceipt, JSON.stringify(malformedSchema));
  S.expectGateEvidenceError(assert, () => completeGateInvocation(schemaHandle, { receiptPath: schemaReceipt }));
  assert.equal(fs.existsSync(path.join(schemaDir, 'completed.json')), false, 'malformed receipt cannot publish a terminal completion');
  fs.writeFileSync(schemaReceipt, schemaBytes);
  assert.equal(completeGateInvocation(schemaHandle, { receiptPath: schemaReceipt }).state, 'completed');
  assert.deepEqual(new Set(reconcileGateCoverage({ invocationDirs: [schemaDir], repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath }).coveredFiles), new Set([relative]));

  const noClobberDir = path.join(fixture.gateRoot, 'no-clobber');
  prepareGateInvocation(noClobberDir, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  const noClobberHandle = startGateInvocation(noClobberDir, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [relative] });
  const noClobberReceipt = path.join(fixture.root, 'no-clobber-receipt.json');
  S.gateEvidenceReceipt(noClobberReceipt, { tree, files: [relative], planPath: fs.realpathSync(fixture.planPath) });
  const completionPath = path.join(noClobberDir, 'completed.json');
  const sentinel = Buffer.from('pre-existing completion must remain byte-for-byte\n');
  fs.writeFileSync(completionPath, sentinel, { flag: 'wx', mode: 0o600 });
  S.expectGateEvidenceError(assert, () => completeGateInvocation(noClobberHandle, { receiptPath: noClobberReceipt }));
  assert.deepEqual(fs.readFileSync(completionPath), sentinel, 'failed no-clobber publication preserves foreign bytes exactly');
});

test('gate invocation evidence canonicalizes raw temp and owned ancestor-alias paths', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-evidence-path-alias-'));
  t.after(() => fs.rmSync(rawRoot, { recursive: true, force: true }));
  const repoAlias = path.join(rawRoot, 'repo');
  const gateAliasTarget = path.join(rawRoot, 'private-gate-real');
  fs.mkdirSync(repoAlias);
  fs.mkdirSync(gateAliasTarget, { mode: 0o700 });
  const gateAlias = path.join(rawRoot, 'private-gate-alias');
  fs.symlinkSync(gateAliasTarget, gateAlias, 'dir');
  const fileAlias = S.gateEvidenceFile(repoAlias, 'tests/alias.test.js');
  const planAlias = path.join(rawRoot, 'plan.json');
  fs.writeFileSync(planAlias, JSON.stringify({
    version: 1, changes: [], dispositions: [{ file: 'tests/alias.test.js', project: 'root', disposition: 'run' }], uncertainty: [],
  }));
  const tree = '8'.repeat(40);
  const directoryAlias = path.join(gateAlias, 'invocation');
  const request = prepareGateInvocation(directoryAlias, { phase: 'root-tests', repoRoot: repoAlias, tree, planPath: planAlias });
  const repoRoot = fs.realpathSync(repoAlias);
  const planPath = fs.realpathSync(planAlias);
  assert.equal(request.repoRoot, repoRoot);
  assert.equal(request.planPath, planPath);
  const handle = startGateInvocation(directoryAlias, {
    repoRoot: repoAlias, projectRoot: repoAlias, tree, planPath: planAlias, files: [fileAlias],
  });
  const receiptAlias = path.join(rawRoot, 'receipt.json');
  S.gateEvidenceReceipt(receiptAlias, { tree, files: ['tests/alias.test.js'], planPath });
  completeGateInvocation(handle, { receiptPath: receiptAlias });
  const coverage = reconcileGateCoverage({ invocationDirs: [directoryAlias], repoRoot: repoAlias, tree, planPath: planAlias });
  assert.deepEqual(new Set(coverage.coveredFiles), new Set(['tests/alias.test.js']));
  assert.equal(fs.lstatSync(path.join(gateAliasTarget, 'invocation')).isSymbolicLink(), false,
    'the invocation leaf is real even though its owned parent was reached through an alias');
});

test('gate invocation evidence expands real CTM and Memda bundle executor entries', (t) => {
  const { prepareGateInvocation, startGateInvocation, completeGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const { buildUnitBundleEntries } = require('../../../tools/test-runner-adapter');
  const ctmFiles = ['tests/bundle-a.test.js', 'tests/bundle-b.test.js'];
  const memdaFiles = ['tests/memda-a.test.js', 'tests/memda-b.test.js'];
  const dispositions = [
    ...ctmFiles.map((file) => ({ file: `packages/ctm/${file}`, project: 'ctm', disposition: 'run' })),
    ...memdaFiles.map((file) => ({ file: `packages/agent/${file}`, project: 'memda', disposition: 'run' })),
  ];
  const fixture = S.gateEvidenceFixture(t, { dispositions });
  const ctmRoot = path.join(fixture.repoRoot, 'packages/ctm');
  const memdaRoot = path.join(fixture.repoRoot, S.MEMDA_PROJECT_DIR);
  for (const file of ctmFiles) S.gateEvidenceFile(ctmRoot, file);
  for (const file of memdaFiles) S.gateEvidenceFile(memdaRoot, file);
  const actualCtmEntries = buildUnitBundleEntries(ctmFiles, {
    bundleCount: 1,
    groupsConfig: { groups: {}, membership: {} },
    quarantinedFiles: new Set(),
    projectDir: 'packages/ctm',
  });
  assert.equal(actualCtmEntries.length, 1, 'the actual CTM constructor emitted one bundle entry');
  assert.deepEqual(new Set(actualCtmEntries[0].bundle.files), new Set(ctmFiles));
  assert.deepEqual(actualCtmEntries[0].resources, ['pure']);
  assert.equal(Number.isInteger(actualCtmEntries[0].fileTimeoutMs), true);
  assert.equal(typeof actualCtmEntries[0].resource, 'object');
  const memdaEntry = {
    bundle: { id: 'memda-fixture-bundle', files: memdaFiles },
    resources: ['pure'],
    fileTimeoutMs: 300_000,
  };

  const invocationDirs = [];
  for (const [index, spec] of [
    { project: 'ctm', projectRoot: ctmRoot, entries: actualCtmEntries, files: ctmFiles },
    { project: 'memda', projectRoot: memdaRoot, entries: [memdaEntry], files: memdaFiles },
  ].entries()) {
    const directory = path.join(fixture.gateRoot, `bundle-${index}`);
    prepareGateInvocation(directory, { phase: `${spec.project}-unit`, repoRoot: fixture.repoRoot, tree: '7'.repeat(40), planPath: fixture.planPath });
    const handle = startGateInvocation(directory, {
      repoRoot: fixture.repoRoot, projectRoot: spec.projectRoot, tree: '7'.repeat(40), planPath: fixture.planPath, files: spec.entries,
    });
    const receiptPath = path.join(fixture.root, `bundle-${index}-receipt.json`);
    S.gateEvidenceReceipt(receiptPath, { tree: '7'.repeat(40), files: spec.files, planPath: fs.realpathSync(fixture.planPath) });
    completeGateInvocation(handle, { receiptPath });
    invocationDirs.push(directory);
  }
  const coverage = reconcileGateCoverage({ invocationDirs, repoRoot: fixture.repoRoot, tree: '7'.repeat(40), planPath: fixture.planPath });
  assert.deepEqual(new Set(coverage.coveredFiles), new Set(dispositions.map((row) => row.file)));
});

test('gate invocation evidence refuses write, read, and completion close failures', async (t) => {
  const evidence = require('../../../tools/test-gate-coverage');
  const tree = '5'.repeat(40);
  const file = 'tests/close-owner.test.js';
  const makeFixture = (st) => {
    const fixture = S.gateEvidenceFixture(st, { dispositions: [{ file, project: 'root', disposition: 'run' }] });
    S.gateEvidenceFile(fixture.repoRoot, file);
    return fixture;
  };
  const assertNoSyntheticDiagnostic = (error) => {
    for (const marker of ['SYNTHETIC_CLOSE_SECRET', 'SYNTHETIC_PRIMARY_SECRET']) {
      assert.equal(error.message.includes(marker), false);
      assert.equal(error.stack.includes(marker), false);
    }
  };

  await t.test('request record close failure prevents prepared success and retains residue', (st) => {
    const fixture = makeFixture(st);
    const directory = path.join(fixture.gateRoot, 'write-close');
    const requestPath = path.join(directory, 'request.json');
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    let ownedFd;
    let closeCalls = 0;
    st.mock.method(fs, 'openSync', function (target, ...args) {
      const fd = realOpen.call(fs, target, ...args);
      if (target === requestPath) ownedFd = fd;
      return fd;
    });
    st.mock.method(fs, 'closeSync', function (fd) {
      if (fd === ownedFd) {
        closeCalls += 1;
        if (closeCalls === 1) realClose.call(fs, fd);
        throw new Error('SYNTHETIC_CLOSE_SECRET');
      }
      return realClose.call(fs, fd);
    });
    const error = S.expectGateEvidenceError(assert, () => evidence.prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree }));
    assert.equal(closeCalls, 1, 'the owned descriptor is closed exactly once before the injected throw');
    assertNoSyntheticDiagnostic(error);
    assert.equal(fs.existsSync(requestPath), true, 'failed preparation retains the incomplete record');
  });

  await t.test('primary request write failure stays primary when closing also throws', (st) => {
    const fixture = makeFixture(st);
    const directory = path.join(fixture.gateRoot, 'write-primary-close');
    const requestPath = path.join(directory, 'request.json');
    const realOpen = fs.openSync;
    const realWrite = fs.writeFileSync;
    const realClose = fs.closeSync;
    let ownedFd;
    let closeCalls = 0;
    st.mock.method(fs, 'openSync', function (target, ...args) {
      const fd = realOpen.call(fs, target, ...args);
      if (target === requestPath) ownedFd = fd;
      return fd;
    });
    st.mock.method(fs, 'writeFileSync', function (target, ...args) {
      if (target === ownedFd) throw new Error('SYNTHETIC_PRIMARY_SECRET');
      return realWrite.call(fs, target, ...args);
    });
    st.mock.method(fs, 'closeSync', function (fd) {
      if (fd === ownedFd) {
        closeCalls += 1;
        if (closeCalls === 1) realClose.call(fs, fd);
        throw new Error('SYNTHETIC_CLOSE_SECRET');
      }
      return realClose.call(fs, fd);
    });
    const error = S.expectGateEvidenceError(assert, () => evidence.prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree }));
    assert.equal(error.message, 'gate invocation evidence request publication is invalid', 'cleanup failure does not replace the primary write boundary');
    assert.equal(closeCalls, 1);
    assertNoSyntheticDiagnostic(error);
  });

  await t.test('request record read close failure prevents the start claim', (st) => {
    const fixture = makeFixture(st);
    const directory = path.join(fixture.gateRoot, 'read-close');
    evidence.prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree });
    const requestPath = path.join(directory, 'request.json');
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    let ownedFd;
    let closeCalls = 0;
    st.mock.method(fs, 'openSync', function (target, ...args) {
      const fd = realOpen.call(fs, target, ...args);
      if (target === requestPath) ownedFd = fd;
      return fd;
    });
    st.mock.method(fs, 'closeSync', function (fd) {
      if (fd === ownedFd) {
        closeCalls += 1;
        if (closeCalls === 1) realClose.call(fs, fd);
        throw new Error('SYNTHETIC_CLOSE_SECRET');
      }
      return realClose.call(fs, fd);
    });
    const error = S.expectGateEvidenceError(assert, () => evidence.startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, files: [file] }));
    assert.equal(error.message, 'gate invocation evidence request record is invalid');
    assert.equal(closeCalls, 1);
    assertNoSyntheticDiagnostic(error);
    assert.equal(fs.existsSync(path.join(directory, 'started.json')), false, 'failed read close never qualifies the claim');
  });

  await t.test('primary request read failure stays primary when closing also throws', (st) => {
    const fixture = makeFixture(st);
    const directory = path.join(fixture.gateRoot, 'read-primary-close');
    evidence.prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree });
    const requestPath = path.join(directory, 'request.json');
    const realOpen = fs.openSync;
    const realRead = fs.readFileSync;
    const realClose = fs.closeSync;
    let ownedFd;
    let closeCalls = 0;
    st.mock.method(fs, 'openSync', function (target, ...args) {
      const fd = realOpen.call(fs, target, ...args);
      if (target === requestPath) ownedFd = fd;
      return fd;
    });
    st.mock.method(fs, 'readFileSync', function (target, ...args) {
      if (target === ownedFd) throw new Error('SYNTHETIC_PRIMARY_SECRET');
      return realRead.call(fs, target, ...args);
    });
    st.mock.method(fs, 'closeSync', function (fd) {
      if (fd === ownedFd) {
        closeCalls += 1;
        if (closeCalls === 1) realClose.call(fs, fd);
        throw new Error('SYNTHETIC_CLOSE_SECRET');
      }
      return realClose.call(fs, fd);
    });
    const error = S.expectGateEvidenceError(assert, () => evidence.startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, files: [file] }));
    assert.equal(error.message, 'gate invocation evidence request record is invalid', 'cleanup failure does not replace the primary read boundary');
    assert.equal(closeCalls, 1);
    assertNoSyntheticDiagnostic(error);
    assert.equal(fs.existsSync(path.join(directory, 'started.json')), false);
  });

  await t.test('completion close failure makes one close attempt, publishes no link and retains its temp', (st) => {
    const fixture = makeFixture(st);
    const directory = path.join(fixture.gateRoot, 'completion-close');
    evidence.prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
    const handle = evidence.startGateInvocation(directory, { repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [file] });
    const receiptPath = path.join(fixture.root, 'completion-close-receipt.json');
    S.gateEvidenceReceipt(receiptPath, { tree, files: [file], planPath: fs.realpathSync(fixture.planPath) });
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    let ownedFd;
    let closeCalls = 0;
    st.mock.method(fs, 'openSync', function (target, ...args) {
      const fd = realOpen.call(fs, target, ...args);
      if (typeof target === 'string' && target.startsWith(path.join(directory, 'completed.')) && target.endsWith('.tmp')) ownedFd = fd;
      return fd;
    });
    st.mock.method(fs, 'closeSync', function (fd) {
      if (fd === ownedFd) {
        closeCalls += 1;
        if (closeCalls === 1) realClose.call(fs, fd);
        throw new Error('SYNTHETIC_CLOSE_SECRET');
      }
      return realClose.call(fs, fd);
    });
    const error = S.expectGateEvidenceError(assert, () => evidence.completeGateInvocation(handle, { receiptPath }));
    assert.equal(closeCalls, 1, 'the already-closed owned descriptor is never retried');
    assertNoSyntheticDiagnostic(error);
    assert.equal(fs.existsSync(path.join(directory, 'completed.json')), false, 'failed close prevents terminal link publication');
    assert.equal(fs.readdirSync(directory).some((name) => /^completed\..+\.tmp$/.test(name)), true, 'the failed temporary publication remains as residue');
  });
});