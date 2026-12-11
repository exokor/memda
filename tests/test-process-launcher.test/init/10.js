'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const pr1Modules = require('../parts/03-r1-modules');
const nestedSkip = require('../parts/04-nested-skip');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DIAG_STALL_GRACE_MS = 100;
const DIAG_PROCESS_TIMEOUT_MS = 300;
const DIAG_RSS_ROOT_KIB = 1024;
const WP19_PARENT_PID = 987_644;
const WP19_CHILD_PID = 987_643;
const WP19_TREE_LATENCY_MS = 300;
const WP19_SAMPLE_LATENCY_MS = 200;

 // >= the constructor's own 100 ms clamp
 // never reached: the stall above always fires first
S.DIAG_FILES = Object.freeze(['diag-a.test.js', 'diag-b.test.js']);
// The launcher's OWN execFile seam now carries THREE
// DIFFERENT `ps` queries plus a non-ps one, so this rig routes by the exact argv
// instead of assuming "not the tree query" means "the CPU probe":
// - the usage sampler's RSS read (startProcessTreeSampler -> sampleProcessTree)
// - the CPU probe / foreign census (same argv, one shared shape in source)
// - the diagnostic process tree (the kill-time scan)
// Every query is recorded with its KIND, so a CPU assertion can only ever see CPU
// rows and an unrecognised shape is recorded and asserted, never silently counted.



// The ONE controlled RSS fact this model declares: a single owned process of
// 1024 KiB, which the production parser must report as 1048576 bytes. Its root is
// this suite process, because production starts the sampler on `process.pid`.

S.DIAG_RSS_TABLE = `PID PPID RSS\n${process.pid} 1 ${DIAG_RSS_ROOT_KIB}\n`;
// A fixed, MONOTONIC epoch for the rig's injected `now` (never a real clock read).

// The modelled native sample is FIXTURE BYTES. This rig takes no native sample and
// its `ps` tree is empty, so it proves the production COPY/FILTER/PERSIST path for a
// `sample.<pid>.txt` name -- never that the product's own sampler produced it.


// A VALID bundle plan whose second member fails, so that member reruns as a
// single test -- the "member rerun" case.
S.DIAG_BUNDLE_TAP = [
  'TAP version 13',
  '# Subtest: tests/diag-a.test.js',
  '    ok 1 - inner pass',
  '    1..1',
  'ok 1 - tests/diag-a.test.js',
  '  ---',
  '  duration_ms: 1',
  "  type: 'suite'",
  '  ...',
  '# Subtest: tests/diag-b.test.js',
  '    not ok 1 - inner assertion',
  '    1..1',
  'not ok 2 - tests/diag-b.test.js',
  '  ---',
  '  duration_ms: 1',
  "  type: 'suite'",
  '  ...',
  '1..2',
  '# tests 2',
  '# suites 2',
  '# pass 1',
  '# fail 1',
  '# cancelled 0',
  '# skipped 0',
  '# todo 0',
  '# duration_ms 2',
  '',
].join('\n');

S.diagReportName = (pid) => `report.20261029.120000.${pid}.0.001.json`;

test('Diagnostic custody: the diagnostic owner follows an explicit resultPath through a single, its retry, a bundle member rerun and a bundle first attempt', async (t) => {
  await t.test('a single attempt records an absolute reference inside the suite\'s own evidence owner', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st);
    const result = await rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
      { file: 'tests/diag-a.test.js', resources: ['pure'], attempts: 1 },
    ])));
    const attempt = result.tests[0].attempts[0];
    const reports = attempt.diagnosticReports;
    assert.equal(reports.length, 2, `exactly the report and the fixture sample the modelled child wrote: ${JSON.stringify(reports)}`);
 // Neither the legacy project-relative location nor the disposable run root may be
 // the durable owner of an explicit result.
    assert.deepEqual(reports.filter((recorded) => recorded.startsWith(path.join(rig.world, 'tests', '.results'))), [],
      `an explicit result must not fall back to the project-relative reports location: ${JSON.stringify(reports)}`);
    assert.deepEqual(reports.filter((recorded) => recorded.startsWith(rig.runRoot + path.sep)), [],
      `the disposable run root is never the durable owner: ${JSON.stringify(reports)}`);
    const spawned = rig.state.spawns[0].child;
    nestedSkip.assertDiagnosticCustody(reports, {
      owner: result.cacheEvidenceRoot, resultPath: rig.resultPath, attempt: 1, relFile: 'tests/diag-a.test.js', pid: spawned.pid, label: 'single',
    });
    nestedSkip.assertGroupTeardown(rig.state, spawned, { label: 'single' });
 // The mocked clock really drove the launcher's OWN stall timer (no real timer ran).
    assert.ok(rig.timers.rows.some((row) => row.kind === 'timeout' && row.ms === DIAG_STALL_GRACE_MS && row.fired === true),
      `the post-test stall really fired on the mocked clock: ${JSON.stringify(rig.timers.rows)}`);
    assert.deepEqual(rig.timers.pending().filter((row) => row.kind === 'interval'), [],
      'every interval the launcher armed (heartbeat, report poll) was cleared before the receipt');
 // Every fake CPU row names the MODELLED child being sampled (`state.activeChild`
 // at the moment the probe ran), so a retry can never be credited with the first
 // attempt's pid -- and the row is a model, not host evidence. The launcher's
 // pre-spawn foreign-process probe has no modelled row to report; the probes taken
 // while the modelled child is live are the ones asserted here.
    const namedCalls = rig.state.psTables.filter((call) => call.kind === 'cpu' && call.sampledPid !== null);
    assert.ok(namedCalls.length >= 1, `the CPU sampler really ran against the modelled child: ${JSON.stringify(rig.state.psTables)}`);
    for (const call of namedCalls) {
      assert.equal(call.sampledPid, spawned.pid, `the probe must sample the modelled child ${spawned.pid}, got ${call.sampledPid}`);
      assert.equal(Number(call.table.trim().split('\n')[1].split(/\s+/)[0]), spawned.pid,
        `the CPU row must name the modelled child ${spawned.pid} being sampled, got ${JSON.stringify(call.table)}`);
    }
    assert.equal(attempt.postTestStall, true, 'the modelled stall is what requested the diagnostic');
    assert.equal(attempt.timedOut, false, 'the post-test stall, never the process budget, ended this attempt');
    assert.equal(attempt.cleanup.ok, true, 'the attempt still released its lease and fixture');
    assert.equal(attempt.cleanup.terminal, true, 'the attempt still terminated its child before the receipt');
 // The usage sample is now taken through THIS launcher's own execFile
 // seam, so the public receipt must carry the model's declared RSS facts -- one
 // owned 1024 KiB row parsed to bytes, one process, no missing sample. The counts
 // are MODEL facts, never a hardware measurement; the declared interval is the
 // product's own unchanged cadence.
    assert.ok(rig.state.rssQueries.length >= 1, `the injected seam really served the usage sample: ${JSON.stringify(rig.state.rssQueries)}`);
    assert.deepEqual(rig.state.rssQueries.filter((query) => query.failed), [], 'no RSS read was refused in this control');
    const usage = result.resources.usage;
    assert.equal(usage.rootPid, process.pid, 'the sampled root is this suite process, exactly as production starts it');
    assert.equal(usage.intervalMs, 2000, 'the product cadence is unchanged');
    assert.ok(usage.samples >= 1, `the modelled RSS read was really parsed into a measurement: ${JSON.stringify(usage)}`);
    assert.equal(usage.missingSamples, 0, 'every modelled RSS read resolved');
    assert.equal(usage.peakRssBytes, DIAG_RSS_ROOT_KIB * 1024, 'the declared 1024 KiB root row is reported as bytes');
    assert.equal(usage.peakProcesses, 1, 'the declared single owned row is reported as one process');
 // An unrecognised query shape can never pass as a silent CPU row.
    assert.deepEqual(rig.state.otherQueries, [], `every modelled query had a known shape: ${JSON.stringify(rig.state.otherQueries)}`);
  });

  await t.test('the retry attempt records its own leaf, under the same suite evidence owner', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st);
    const result = await rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
      { file: 'tests/diag-a.test.js', resources: ['pure'], attempts: 2 },
    ])));
    const attempts = result.tests[0].attempts;
    assert.equal(attempts.length, 2, 'the first attempt failed, so the suite really reran it');
    assert.equal(rig.state.spawns.length, 2, 'exactly two modelled children were spawned');
    for (const [index, attempt] of attempts.entries()) {
      const spawned = rig.state.spawns[index].child;
      nestedSkip.assertDiagnosticCustody(attempt.diagnosticReports, {
        owner: result.cacheEvidenceRoot, resultPath: rig.resultPath, attempt: index + 1,
        relFile: 'tests/diag-a.test.js', pid: spawned.pid, label: `retry attempt ${index + 1}`,
      });
      nestedSkip.assertGroupTeardown(rig.state, spawned, { label: `retry attempt ${index + 1}` });
    }
    assert.deepEqual(attempts[0].diagnosticReports.filter((recorded) => attempts[1].diagnosticReports.includes(recorded)), [],
      'each attempt owns a distinct destination');
 // The retry's own CPU probes name the SECOND modelled child, never reusing the
 // first attempt's pid.
    const sampledPids = rig.state.psTables.filter((call) => call.kind === 'cpu').map((call) => call.sampledPid).filter((pid) => pid !== null);
    assert.deepEqual([...new Set(sampledPids)], rig.state.spawns.map((spawn) => spawn.child.pid),
      `each attempt's CPU probe names its own modelled child, got ${JSON.stringify(sampledPids)}`);
  });

  await t.test('a bundle member rerun records its own absolute leaf for the reran member', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st);
    const result = await rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
      { bundle: { id: 'diag-bundle', files: ['tests/diag-a.test.js', 'tests/diag-b.test.js'] } },
    ])));
    const memberRow = result.tests.find((row) => row.file === 'tests/diag-b.test.js');
    assert.ok(memberRow, `the bundle must report its member (${result.tests.map((row) => row.file).join(', ')})`);
    assert.equal(memberRow.attempts.length, 2, 'the failing member really reran as a single');
    const bundleSpawn = rig.state.spawns.find((spawn) => spawn.isBundle);
    assert.ok(bundleSpawn, 'the launcher really spawned the bundle entry stub');
    assert.equal(bundleSpawn.child.closedBy, null, 'a bundle whose plan completed exits by itself: no teardown was needed');
    const rerun = memberRow.attempts[1];
    assert.equal(rerun.attempt, 2, 'the recorded report belongs to the member RERUN');
    const rerunSpawn = rig.state.spawns.filter((spawn) => !spawn.isBundle).at(-1);
    assert.ok(rerunSpawn, 'the member rerun really spawned its own child');
    nestedSkip.assertDiagnosticCustody(rerun.diagnosticReports, {
      owner: result.cacheEvidenceRoot, resultPath: rig.resultPath, attempt: 2,
      relFile: 'tests/diag-b.test.js', pid: rerunSpawn.child.pid, label: 'bundle member rerun',
    });
    nestedSkip.assertGroupTeardown(rig.state, rerunSpawn.child, { label: 'bundle member rerun' });
  });

  await t.test('a bundle FIRST-attempt stall is diagnosed inside the suite\'s own evidence owner, never a member leaf', async (st) => {
 // The bundle process itself stalls before its plan, and its escalation is
 // driven all the way to the group SIGKILL, so the whole TERM/KILL path is proved.
 // MODEL, not native: the bundle child, its artifacts and its CPU row are all
 // modelled here, so this proves the production destination/copy/filter/record
 // path for a stalled bundle attempt -- the real-process proof stays the native
 // integration case's job.
    const rig = pr1Modules.diagOwnerRig(st, { bundleBehaviour: 'stall', closeOnTerm: false });
    const result = await rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
      { bundle: { id: 'diag-bundle', files: ['tests/diag-a.test.js', 'tests/diag-b.test.js'] } },
    ])));
    const bundleCalls = rig.observed.filter((entry) => entry.options.fileSpec && entry.options.fileSpec.bundle);
    assert.equal(bundleCalls.length, 1, 'exactly one bundle attempt was run');
    assert.equal(bundleCalls[0].options.attempt, 1, 'the observed bundle attempt is the FIRST attempt');
    const raw = await bundleCalls[0].promise;
    const facts = JSON.stringify({ verdict: raw.verdict, postTestStall: raw.postTestStall, timedOut: raw.timedOut, reports: raw.diagnosticReports });
    assert.equal(raw.postTestStall, true, `the bundle process itself stalled, not a member: ${facts}`);
    assert.equal(raw.timedOut, false, `the stall, never the process budget, requested the bundle diagnostic: ${facts}`);
 // The raw bundle attempt receipt carries NO verdict of its own, by design.
 // bin/test-process-launcher.js:2484 deliberately classifies a bundle as
 // `{ verdict: null, records: [], ... }` -- only non-bundles call classifyAttempt
 // there -- and the public per-MEMBER verdict is decided later, from the bundle's
 // own member map, not at this raw stage. So the contract this custody case
 // asserts is the null verdict, not a FAIL: a stranded bundle is proved here by
 // the stall/timedOut/cleanup facts and by the diagnostic it produced.
    assert.equal(raw.verdict, null, `the raw bundle stage deliberately carries no verdict: ${facts}`);
    assert.equal(raw.cleanup.ok, true, `the stranded bundle attempt still released its lease and fixture: ${facts}`);
    assert.equal(raw.cleanup.terminal, true, `the stranded bundle attempt still terminated its child: ${facts}`);
    const bundleSpawn = rig.state.spawns.find((spawn) => spawn.isBundle);
    assert.ok(bundleSpawn, `the launcher really spawned the bundle entry stub: ${JSON.stringify(rig.state.spawns.map((spawn) => spawn.target))}`);
    assert.equal(bundleSpawn.target.endsWith('bundle-entry.js'), true, `the bundle marker is the generated entry stub, got ${bundleSpawn.target}`);
    assert.ok(String(bundleSpawn.reportDir).startsWith(path.join(rig.runRoot, 'reports') + path.sep),
      `the bundle child's temporary CAPTURE stays under runRoot (composed into its own NODE_OPTIONS): ${bundleSpawn.reportDir}`);
    nestedSkip.assertDiagnosticCustody(raw.diagnosticReports, {
      owner: result.cacheEvidenceRoot, resultPath: rig.resultPath, attempt: 1, pid: bundleSpawn.child.pid, label: 'bundle first attempt',
    });
    for (const recorded of raw.diagnosticReports) {
      assert.ok(recorded.includes('bundle-entry.js-a1' + path.sep),
        `the bundle attempt's reference names its OWN file+attempt leaf, not a member's: ${recorded}`);
      assert.equal(recorded.includes('diag-a.test.js'), false, `the bundle attempt's reference is not a member file leaf: ${recorded}`);
      assert.equal(recorded.includes('diag-b.test.js'), false, `the bundle attempt's reference is not a member file leaf: ${recorded}`);
    }
    nestedSkip.assertGroupTeardown(rig.state, bundleSpawn.child, { expectKill: true, label: 'bundle first attempt' });
    assert.deepEqual(result.tests.map((row) => row.file).sort(), ['tests/diag-a.test.js', 'tests/diag-b.test.js'],
      'the stalled bundle still reports both of its members');
  });

  await t.test('an omitted resultPath keeps the legacy project-relative reference', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st);
    const result = await rig.drive(rig.launcher.runSuite({
      project: 'ctm', rootDir: rig.world, runRoot: rig.runRoot, lane: 'unit', mode: 'development',
      files: [{ file: 'tests/diag-a.test.js', resources: ['pure'], attempts: 1 }],
      baseEnv: { PATH: process.env.PATH }, fileTimeoutMs: 30_000,
      processTimeoutMs: DIAG_PROCESS_TIMEOUT_MS,
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
    }));
    assert.equal(result.cacheEvidenceRoot, rig.runRoot, 'an omitted resultPath keeps the run root as the evidence owner');
    const reports = result.tests[0].attempts[0].diagnosticReports;
    assert.equal(reports.length, 2, `the legacy default still persists its report and sample: ${JSON.stringify(reports)}`);
    assert.equal(reports.filter((recorded) => recorded.endsWith('.json')).length, 1, 'exactly one JSON report is recorded');
    for (const recorded of reports) {
      assert.equal(path.isAbsolute(recorded), false, `an omitted resultPath keeps the legacy RELATIVE reference, got ${recorded}`);
      assert.ok(recorded.startsWith('tests/.results/reports/'), `expected the legacy project-relative location, got ${recorded}`);
      assert.ok(recorded.includes('tests__diag-a.test.js-a1/'), `expected the file+attempt leaf, got ${recorded}`);
      assert.match(recorded.split('/')[3], new RegExp(`-${process.pid}$`), `expected the reports dir to end with -${process.pid}`);
      const resolved = path.join(rig.world, recorded);
      assert.equal(fs.existsSync(resolved), true, `the legacy reference must resolve against the project root: ${resolved}`);
      assert.equal(path.relative(rig.runRoot, resolved).startsWith('..'), true, 'the legacy reference must not live under runRoot');
    }
  });
});

test('Diagnostic custody failure seams: an absent capture, a refused copy and a refused mkdir keep the existing policy', async (t) => {
  await t.test('a refused copy emits only the successful destination and still removes the temporary capture', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st, {
      fsOverrides: (impl, harnessState) => {
        impl.copyFileSync = (from, to, ...rest) => {
          harnessState.copies.push({ from, to });
          if (path.basename(from).startsWith('sample.')) throw Object.assign(new Error('copy refused'), { code: 'EACCES' });
          return fs.copyFileSync(from, to, ...rest);
        };
      },
    });
    const result = await rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
      { file: 'tests/diag-a.test.js', resources: ['pure'], attempts: 1 },
    ])));
    const attempt = result.tests[0].attempts[0];
    const tempReportDir = rig.state.spawns[0].child.reportDir;
    assert.equal(rig.state.copies.length, 2, 'both captured artifacts were really offered to the copy step');
    assert.equal(rig.state.copies.filter((copy) => path.basename(copy.from).startsWith('sample.')).length, 1,
      'the refused artifact really was the fixture sample');
    assert.equal(attempt.diagnosticReports.length, 1, `only the SUCCESSFUL copy is emitted: ${JSON.stringify(attempt.diagnosticReports)}`);
    assert.equal(attempt.diagnosticReports[0].endsWith('.json'), true, 'the emitted reference is the copied JSON report');
    assert.deepEqual(attempt.diagnosticReports.filter((recorded) => recorded.includes('sample.')), [],
      'a refused copy is never emitted as if it had landed');
    assert.equal(fs.existsSync(tempReportDir), false, 'the temporary capture directory is still removed');
    assert.equal(attempt.cleanup.ok, true, 'a per-file copy refusal never changes the attempt/cleanup outcome');
    assert.equal(attempt.cleanup.terminal, true, 'the child still terminated before the receipt');
  });

  await t.test('an absent temporary capture creates no persistent directory at all', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st, {
      fsOverrides: (impl, harnessState) => {
        const reportsPath = `${path.sep}run${path.sep}reports${path.sep}`;
        impl.readdirSync = (target, ...rest) => {
          if (String(target).includes(reportsPath)) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
          return fs.readdirSync(target, ...rest);
        };
        impl.mkdirSync = (target, ...rest) => {
          harnessState.mkdirs.push(String(target));
          if (String(target).includes(reportsPath)) throw Object.assign(new Error('no capture'), { code: 'EROFS' });
          return fs.mkdirSync(target, ...rest);
        };
      },
    });
    const result = await rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
      { file: 'tests/diag-a.test.js', resources: ['pure'], attempts: 1 },
    ])));
    const attempt = result.tests[0].attempts[0];
    assert.deepEqual(attempt.diagnosticReports, [], 'no report was captured, so none may be recorded');
 // The owner checked here is the REAL destination's parent-of-reports
 // (`result.cacheEvidenceRoot`), never the result's `.output` directory, which no
 // report is ever written under.
    const owner = result.cacheEvidenceRoot;
    const reportsDir = path.join(owner, 'reports');
    assert.equal(fs.existsSync(reportsDir), false,
      `an absent capture must not accumulate an empty durable directory (${reportsDir})`);
    assert.deepEqual(rig.state.mkdirs.filter((target) => target === reportsDir || target.startsWith(reportsDir + path.sep)), [],
      `no report-owned directory may be created when the capture is absent: ${JSON.stringify(rig.state.mkdirs)}`);
    assert.equal(attempt.cleanup.ok, true, 'the failed best-effort capture never changes the cleanup outcome');
    assert.equal(attempt.verdict, 'FAIL', 'the attempt verdict is unchanged by the missing capture');
  });

  await t.test('a refused mkdir on the durable owner still propagates and releases the lease', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st, {
      fsOverrides: (impl, harnessState) => {
        impl.mkdirSync = (target, ...rest) => {
          harnessState.mkdirs.push(String(target));
          const value = String(target);
          if (value.includes(`${path.sep}.output${path.sep}`) && value.includes(`${path.sep}reports${path.sep}`)) {
            throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
          }
          return fs.mkdirSync(target, ...rest);
        };
      },
    });
    await assert.rejects(
      rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
        { file: 'tests/diag-a.test.js', resources: ['pure'], attempts: 1 },
      ]))),
      /ENOSPC|no space left/,
      'the existing mkdir error policy is unchanged: a durable-owner failure escapes the attempt',
    );
    assert.equal(rig.launcher.scheduler.snapshot().active.length, 0, 'the scheduler lease must not stay active after the throw');
  });
});

// The negative half of the usage control. The injected seam
// refuses the RSS read, so the receipt must stay UNKNOWN -- and the attempt's own
// verdict/stall/cleanup facts must be exactly the ones the modelled-success control
// above asserts, because an unusable usage sample is instrumentation, never a verdict.
test('Diagnostic custody: the modelled RSS usage sample rides the launcher execFile seam, and its refusal stays UNMEASURED', async (t) => {
  await t.test('a refused RSS callback leaves the peaks null, the samples missing and the attempt outcome unchanged', async (st) => {
    const rig = pr1Modules.diagOwnerRig(st, { rssError: Object.assign(new Error('rss sample refused'), { code: 'EPERM' }) });
    const result = await rig.drive(rig.launcher.runSuite(nestedSkip.diagSuiteRequest(rig, [
      { file: 'tests/diag-a.test.js', resources: ['pure'], attempts: 1 },
    ])));
    const attempt = result.tests[0].attempts[0];
    assert.ok(rig.state.rssQueries.length >= 1, `the injected seam really served the RSS read: ${JSON.stringify(rig.state.rssQueries)}`);
    assert.equal(rig.state.rssQueries.every((query) => query.failed), true, 'every RSS read in this control was the refused one');
    assert.deepEqual(rig.state.otherQueries, [], 'the refused read was still a RECOGNISED RSS shape, never an unknown query');
    const usage = result.resources.usage;
    assert.equal(usage.rootPid, process.pid, 'the refused read still targets this suite process');
    assert.equal(usage.intervalMs, 2000, 'a refused read never changes the product cadence');
    assert.equal(usage.samples, 0, 'a refused read is never counted as a measurement');
    assert.ok(usage.missingSamples >= 1, 'a refused read stays UNKNOWN instead of being dropped');
    assert.equal(usage.peakRssBytes, null, 'no RSS was measured, so none is claimed');
    assert.equal(usage.peakProcesses, null, 'no process count was measured, so none is claimed');
    assert.equal(attempt.postTestStall, true, 'the stall still requested the diagnostic');
    assert.equal(attempt.timedOut, false, 'the process budget still did not end this attempt');
    assert.equal(attempt.verdict, 'FAIL', 'the modelled stall still classifies the same way');
    assert.equal(attempt.cleanup.ok, true, 'the lease and fixture are still released');
    assert.equal(attempt.cleanup.terminal, true, 'the child is still terminated before the receipt');
    assert.equal(attempt.diagnosticReports.length, 2, 'the diagnostic custody path is untouched by the unusable usage read');
  });
});

// ---------------------------------------------------------------------------
// The native-sample wait window must start at the
// DIAGNOSTIC moment (the SIGUSR2 in scheduleDiagnosticThenTerminate), not at the
// first sample. The commit gate failed its own check under host load
// (loadavg ~119-154): the `ps` process tree resolves through the launcher's own
// execFile slot, and at that load it can take longer than the report grace
// (reportGraceMs, 1500 ms in production). The pre-fix code set
// `sampleWaitDeadline` only inside startNativeSample, so while the tree was still
// unresolved the deadline stayed 0 and `samplesSettled()` was trivially TRUE
// (`pendingSamples === 0 || now >= 0`). The report-grace cap then called
// finishTermination() at 1.5 s, the tree resolved afterwards into the
// `if (terminationStarted) return;` early exit, and no `sample` was ever taken --
// exactly the gate's `"samples":[]`.
//
// This case models precisely that ordering with injected fakes and REAL timers
// (the launcher's report grace polls on real setInterval): the tree resolves
// AFTER the report grace, and the one native sample takes longer still. On the
// pre-fix launcher the sample is never started (termination already began); after
// the fix the wait window covers the tree + one 1 s sample, so the sample is
// taken and the TERM that ends the attempt lands only after the sample's own
// callback fires.
//
// Two direct Node children of the launcher's own child must be modelled: one is
// the stalled test-file child `node --test` spawned (sampled), the other is a
// non-Node direct child (never sampled -- SIGUSR2's default disposition would
// kill it, and the native sample has nothing useful to say about it).
// ---------------------------------------------------------------------------
 // never a live pid on this host (pid_max is far below)
 // `node --test`'s test-file child: where the stall lives
 // `ps` resolves AFTER reportGraceMs (50 ms): the load-time ordering
 // the fake native sample's own duration

test('A native sample is still taken when the process tree resolves after the report grace', async (t) => {
  if (process.platform !== 'darwin') { t.skip('native sample is darwin-only'); return; }
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-wp19-late-tree-'));
  const runRoot = path.join(world, 'run');
  fs.mkdirSync(path.join(world, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(world, 'tests', 'wp19-late-tree.test.js'), '// fixture: the injected spawnImpl produces the modelled child\n');
  const timeline = [];
  const sampleCalls = [];
  const child = new S.EventEmitter();
  child.pid = WP19_PARENT_PID;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new S.EventEmitter();
  child.stderr = new S.EventEmitter();
  child.kill = (signal) => {
    timeline.push(`parent:${signal}`);
    if (signal === 'SIGKILL') {
      child.signalCode = 'SIGKILL';
      process.nextTick(() => child.emit('close', null, 'SIGKILL'));
    }
    return true;
  };
  const realProcessKill = process.kill;
  process.kill = (pid) => { throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: 'ESRCH' }); };
  const treeSample = [
    `${WP19_PARENT_PID} 1 ${WP19_PARENT_PID} S 00:20 node --test --test-concurrency=1 tests/wp19-late-tree.test.js`,
    `${WP19_CHILD_PID} ${WP19_PARENT_PID} ${WP19_PARENT_PID} S 00:19 ${process.execPath} tests/wp19-late-tree.test.js`,
    '',
  ].join('\n');
  const launcher = new S.TestProcessLauncher({
    scheduler: new S.TestResourceScheduler({ maxConcurrent: 1 }),
    registry: pr1Modules.r1RegistryDouble(),
    noCache: true,
    postTestStallGraceMs: 100,
    reportGraceMs: 50, // the cap fires long before the tree (300 ms) and the sample (500 ms)
    cancelGraceMs: 50,
    terminalExitGraceMs: 100,
    sampleIdleCoresImpl: async () => 8,
    loadavgImpl: () => [0, 0, 0],
    spawnImpl() {
 // The recorded incident shape: one real record, then silence -- the file
 // keeps its handle and never prints a plan.
      process.nextTick(() => child.stdout.emit('data', Buffer.from('TAP version 13\n# Subtest: wp19-late-tree.test.js\nok 1 - passes, then the file never exits\n')));
      return child;
    },
    execFileImpl(file, args, options, callback) {
      if (file === '/usr/bin/sample') {
        sampleCalls.push({ file, args: [...args] });
        timeline.push(`sample:start:${args[0]}`);
        setTimeout(() => {
          try { fs.writeFileSync(String(args[args.indexOf('-file') + 1]), 'fake native sample\n'); } catch { /* fixture write is best-effort */ }
          timeline.push(`sample:done:${args[0]}`);
          callback(null, 'fake sample output');
        }, WP19_SAMPLE_LATENCY_MS);
        return { on() { /* not a ChildProcess */ } };
      }
      if (Array.isArray(args) && args.includes('pid=,ppid=,pgid=,stat=,etime=,command=')) {
 // The load-time ordering under test: the kill-time tree sample resolves
 // WELL AFTER reportGraceMs.
        setTimeout(() => callback(null, treeSample), WP19_TREE_LATENCY_MS);
        return { on() { /* not a ChildProcess */ } };
      }
 // Every other host probe (cpu seconds, RSS tree) answers promptly and empty.
      setImmediate(() => callback(null, ''));
      return { on() { /* not a ChildProcess */ } };
    },
  });
  let attempt = null;
  try {
    const result = await launcher.runSuite({
      project: 'ctm',
      rootDir: world,
      runRoot,
      lane: 'unit',
      mode: 'development',
      files: [{ file: 'tests/wp19-late-tree.test.js', resources: ['pure'], attempts: 1 }],
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 30_000,
      processTimeoutMs: 30_000,
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
    });
    attempt = result.tests[0].attempts[0];
  } finally {
    process.kill = realProcessKill;
  }
  const facts = JSON.stringify({ timeline, sampleCalls, processTreeAtKill: attempt?.processTreeAtKill });
  try {
 // The diagnostic really fired (the state this case is about).
    assert.ok(timeline.includes('parent:SIGUSR2'), `the diagnostic notification fired: ${facts}`);
 // Exactly one native sample, of the stalled DIRECT Node child.
    assert.deepEqual(sampleCalls.map((call) => call.file), ['/usr/bin/sample'],
      `exactly one native sample was started, despite the late tree: ${facts}`);
    assert.equal(sampleCalls[0].args[0], String(WP19_CHILD_PID),
      `the sample names the stalled test-file child: ${facts}`);
 // It was started at all (pre-fix: never), and started before termination.
    const sampleStart = timeline.indexOf(`sample:start:${WP19_CHILD_PID}`);
    const sampleDone = timeline.indexOf(`sample:done:${WP19_CHILD_PID}`);
    assert.ok(sampleStart >= 0, `the sample was started (pre-fix: never, the tree resolved after termination began): ${facts}`);
    assert.ok(sampleDone > sampleStart, `the sample's own callback fired: ${facts}`);
 // THE regression assertion: termination waited for the sample, i.e. the wait
 // window was still open when the tree finally resolved.
    const termAt = timeline.indexOf('parent:SIGTERM');
    assert.ok(termAt >= 0, `the attempt still terminated (TERM reached the child): ${facts}`);
    assert.ok(sampleDone < termAt,
      `termination began only after the native sample settled (sample done at ${sampleDone}, TERM at ${termAt}): ${facts}`);
    assert.equal(attempt.postTestStall, true, `the stall path is what requested the diagnostic: ${facts}`);
  } finally {
    fs.rmSync(world, { recursive: true, force: true });
  }
});

// Root cause of the `exitHang: false` race: `exitHang`
// must be judged on the TAP text observed at the moment the launcher DECIDED to
// terminate a post-test-stall/timeout attempt, not on the post-kill output. The
// launcher kills the stalled file's process GROUP with SIGTERM; the FINAL output
// then contains the record `node --test` emits BECAUSE OF that kill
// (`not ok N - <file>` with `signal: 'SIGTERM'`) plus a complete TAP summary. That
// record is our own kill, not a test failure, so it must not erase exitHang.
test('classifyAttempt: exitHang ignores the not-ok record the launcher\'s own SIGTERM adds after the decision point', () => {
 // What the file had actually printed BEFORE we decided to terminate: every record
 // ok, and no plan yet -- the recorded exit-hang shape.
  const decisionOutput = 'TAP version 13\nok 1 - passes, then the file never exits\n';
 // The FINAL output: the same record, plus the record `node --test` emits BECAUSE
 // of our own group SIGTERM, and the complete summary it prints for the killed run.
  const output = pfakeTimers.completionTap({
    body: 'ok 1 - passes, then the file never exits\n'
      + 'not ok 2 - tests/wp19-late-tree.test.js\n'
      + '  ---\n'
      + '  duration_ms: 3.2\n'
      + "  type: 'test'\n"
      + "  failureType: 'testCodeFailure'\n"
      + '  exitCode: 1\n'
      + "  signal: 'SIGTERM'\n"
      + "  error: 'test failed'\n"
      + "  code: 'ERR_TEST_FAILURE'\n"
      + '  ...\n',
    plan: 2, tests: 2, suites: 0, pass: 1, fail: 1,
  });
  const result = S.classifyAttempt({
    mode: 'development', output, exitCode: 1, error: null,
    timedOut: false, postTestStall: true,
    file: 'tests/wp19-late-tree.test.js', rootDir: '.',
    decisionOutput,
  });
 // The verdict is FAIL regardless (a stall is a failure) -- exitHang is a
 // classification ON TOP of it, never a way to bless the FAIL.
  assert.equal(result.verdict, 'FAIL', 'a post-test stall is a FAIL regardless of exitHang');
  assert.equal(result.exitHang, true,
    'the not-ok record our own SIGTERM produced must not erase the exit-hang classification');
 // Sanity on the fix itself: the SAME inputs judged on the post-kill output alone
 // (the pre-fix behaviour, no decision snapshot) are NOT an exit hang -- this is the
 // race the decision-time snapshot closes.
  assert.equal(S.classifyAttempt({
    mode: 'development', output, exitCode: 1, error: null,
    timedOut: false, postTestStall: true,
    file: 'tests/wp19-late-tree.test.js', rootDir: '.',
  }).exitHang, false,
  'pre-fix behaviour: judging the final (own-kill-shaped) output loses exitHang');
});

test('classifyAttempt: a genuine not-ok record present BEFORE the decision still yields exitHang === false', () => {
 // A real failure the test itself produced before the launcher intervened -- this
 // must stay a genuine non-exit-hang, identical with or without the snapshot.
  const decisionOutput = 'TAP version 13\nok 1 - passes\nnot ok 2 - genuine pre-decision failure\n';
  const output = decisionOutput + 'not ok 3 - tests/wp19-late-tree.test.js\n  ---\n  signal: \'SIGTERM\'\n';
  const withSnapshot = S.classifyAttempt({
    mode: 'development', output, exitCode: 1, error: null,
    timedOut: false, postTestStall: true,
    file: 'tests/wp19-late-tree.test.js', rootDir: '.',
    decisionOutput,
  });
  assert.equal(withSnapshot.verdict, 'FAIL');
  assert.equal(withSnapshot.exitHang, false,
    'a genuine failure before the decision is not an exit hang');
 // No snapshot (e.g. the attempt was not killed by a stall/timeout): unchanged.
  const withoutSnapshot = S.classifyAttempt({
    mode: 'development', output, exitCode: 1, error: null,
    timedOut: false, postTestStall: true,
    file: 'tests/wp19-late-tree.test.js', rootDir: '.',
  });
  assert.equal(withoutSnapshot.exitHang, false, 'absent snapshot => identical behaviour');
});

// A ceiling kill's SIGTERM can let the `node --test` parent report the interrupted bundle entry
// before SIGKILL lands:
// its depth-0 record numbers from 1 and names the stub. It must not void the members before it.
test('readBundleMemberCompletionEvidence keeps member records written before the runner reports the killed entry', async () => {
  const { readBundleMemberCompletionEvidence } = require('../../../tools/test-process-launcher');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-evidence-'));
  try {
    const entry = path.join(dir, 'bundle-entry.js');
    const tap = [
      'TAP version 13',
      '# Subtest: tests/done.test.js',
      '    # Subtest: done passes',
      '    ok 1 - done passes',
      '    1..1',
      'ok 1 - tests/done.test.js',
      '  ---',
      "  type: 'suite'",
      '  ...',
      `# Subtest: ${entry}`,
      `not ok 1 - ${entry}`,
      '  ---',
      "  signal: 'SIGTERM'",
      '  ...',
      '1..2',
      '',
    ].join('\n');
    const outputPath = path.join(dir, 'out.log');
    fs.writeFileSync(outputPath, tap);
    const bytes = Buffer.byteLength(tap);
    const digest = crypto.createHash('sha256').update(tap).digest('hex');
    const members = ['tests/done.test.js', 'tests/slow.test.js', 'tests/later.test.js'];
    assert.deepEqual(
      await readBundleMemberCompletionEvidence(fs, outputPath, members, bytes, digest, entry),
      [{ id: 1, name: 'tests/done.test.js', ok: true }],
    );
 // Any OTHER unexpected depth-0 record still voids the proof.
    assert.equal(await readBundleMemberCompletionEvidence(fs, outputPath, members, bytes, digest, path.join(dir, 'other.js')), null);
    assert.equal(await readBundleMemberCompletionEvidence(fs, outputPath, members, bytes, digest), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('nested skip observations retain actual labels, duplicate directives and empty reasons without expanding depth-0 records', () => {
  const output = nestedSkip.nestedSkipObservationTap();
  const records = S.parseTapRecords(output);
  const result = S.classifyAttempt({ mode: 'development', output, exitCode: 0, file: 'tests/observations.test.js', rootDir: '.' });
  assert.equal(S.classifyHarnessAttribution(output), null);
  assert.deepEqual(records.map(row => row.name), ['outer observations', 'top native label']);
  assert.deepEqual(result.records, records, 'observation projection never changes the verdict record inventory');
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.quarantined, []);
  assert.deepEqual(nestedSkip.sortSkipObservations(result.skips), nestedSkip.sortSkipObservations(nestedSkip.nestedSkipObservationInventory()));
});

test('nested skip observations ignore TAP-looking YAML diagnostics and comments', () => {
  const output = nestedSkip.nestedSkipObservationTap().replace('    ok 4 - executed control', [
    '    ok 4 - executed control',
    '      ---',
    '      message: |-',
    '        ok 91 - quoted diagnostic skip # SKIP never observed',
    '        not ok 92 - quoted diagnostic todo # TODO never observed',
    '      ...',
    '    # ok 93 - comment skip # SKIP never observed',
    '# not ok 94 - root comment todo # TODO never observed',
  ].join('\n'));
  const result = S.classifyAttempt({ mode: 'development', output, exitCode: 0, file: 'tests/observations.test.js', rootDir: '.' });
  assert.equal(S.classifyHarnessAttribution(output), null);
  assert.deepEqual(nestedSkip.sortSkipObservations(result.skips), nestedSkip.sortSkipObservations(nestedSkip.nestedSkipObservationInventory()));
  assert.equal(result.verdict, 'PASS');
});

test('nested skip observations feed the existing expectedSkips release policy by actual printed name', async () => {
  const output = pfakeTimers.completionTap({ body: '# Subtest: release suite\n    ok 1 - actual release skip # SKIP host absent\n    ok 2 - executed control\n    1..2\nok 1 - release suite', tests: 2, suites: 1, pass: 1, skipped: 1 });
  for (const expectedSkips of [[], ['actual release skip']]) {
    const suite = pfakeTimers.controlledPublicationLauncher();
    suite.launcher._runAttempt = async () => ({ ...pfakeTimers.controlledNativePass(), ...S.classifyAttempt({ mode: 'release', output, exitCode: 0, file: 'tests/release.test.js', rootDir: '.' }) });
    const row = await suite.launcher._runFile({ mode: 'release', rootDir: '/controlled', fileSpec: { file: 'tests/release.test.js', attempts: 1, expectedSkips }, fileTimeoutMs: 60000 });
    assert.equal(row.verdict, expectedSkips.length ? 'PASS' : 'FAIL');
    assert.deepEqual(row.skips, [{ id: 'actual release skip', name: 'actual release skip', reason: 'host absent', kind: 'SKIP' }]);
  }
});

test('nested skip observations preserve genuine failure and quarantined rollup precedence', () => {
  const file = 'tests-e2e/model-proxy-load.test.js';
  const output = pfakeTimers.memberTapFixture().replace('    1..2', '    ok 3 - independent native skip # SKIP host absent\n    1..3')
    .replace('# tests 12', '# tests 13').replace('# skipped 0', '# skipped 1');
  for (const quarantine of [false, true]) {
    const quarantineIndex = quarantine ? S.quarantineLib.buildQuarantineIndex([{ file, test: 'rollup suite', owner: 'example', evidence: 'Controlled nested-observation fixture; no production quarantine claim' }]) : null;
    const result = S.classifyAttempt({ mode: 'development', output, exitCode: 1, file, rootDir: '.', quarantineIndex });
    assert.equal(S.classifyHarnessAttribution(output), null);
    assert.equal(result.records.length, 11);
    assert.equal(result.verdict, quarantine ? 'QUARANTINED' : 'FAIL');
    assert.deepEqual(result.failed.map(row => row.test), quarantine ? [] : ['member one', 'member two']);
    assert.deepEqual(result.quarantined.map(row => row.test), quarantine ? ['rollup suite'] : []);
    assert.deepEqual(result.skips, [{ id: 'independent native skip', name: 'independent native skip', reason: 'host absent', kind: 'SKIP' }]);
  }
});

test('nested skip observations belong only to the matched modeled bundle member block', async (t) => {
  const files = ['tests/observed-a.test.js', 'tests/observed-b.test.js'];
  const world = pfakeTimers.logicalPublicationWorld(t, files);
  const suite = pfakeTimers.controlledPublicationLauncher();
  let attempts = 0;
  suite.launcher._runAttempt = async () => {
    attempts += 1;
    return { ...pfakeTimers.controlledNativePass(), verdict: null, bundlePlanValid: true, bundleCleanupFailure: false,
      bundleMemberCompletionAuthority: files,
      bundleMembers: files.map((name, i) => ({ name, ok: true, failed: [], durationMs: 1,
        blockText: `# Subtest: member suite ${i}\n    ok 1 - actual member ${i} # ${i ? 'TODO pending member b' : 'SKIP absent member a'}\n    ok 2 - executed control\n    1..2\nok 1 - member suite ${i}\n` })),
    };
  };
  const result = await suite.launcher.runSuite({ project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ bundle: { id: 'nested-observation-members', files } }] });
  assert.equal(attempts, 1, 'one modeled bundle attempt, without member retries');
  assert.deepEqual(result.tests.map(row => row.cacheDecision), ['bundle', 'bundle']);
  assert.deepEqual(result.tests.map(row => row.file), files);
  for (const [i, row] of result.tests.entries()) {
    const expected = [{ id: `actual member ${i}`, name: `actual member ${i}`, reason: i ? 'pending member b' : 'absent member a', kind: i ? 'TODO' : 'SKIP' }];
    assert.equal(row.verdict, 'PASS');
    assert.equal(row.attempts.length, 1);
    assert.equal(row.attempts[0].records.length, 1, 'one logical member remains one verdict record');
    assert.equal(row.attempts[0].records[0].name, files[i]);
    assert.deepEqual(row.skips, expected);
    assert.deepEqual(row.attempts[0].skips, expected);
  }
  assert.deepEqual(result.skips.map(({ file, name }) => ({ file, name })), files.map((file, i) => ({ file, name: `actual member ${i}` })));
});

test('nested skip observations on an owned CACHED row copy only recorded source facts without aliasing or source mutation', async (t) => {
 // Modeled native protocol: the first source ALREADY records its observed directives.
 // This isolates historical copying from the fresh native projection tested above.
  const cacheLib = require('../../../tools/test-result-cache');
  const file = 'tests/known-history.test.js';
  const world = pfakeTimers.logicalPublicationWorld(t, [file]);
  const digest = '9'.repeat(64);
  const cacheDir = path.join(world.root, 'private-cache');
  const known = [{ id: 'historical native skip', name: 'historical native skip', reason: '', kind: 'SKIP' }];
 // An older projection omitted another raw directive: a cache hit must not repair
 // that historical omission by reparsing raw bytes into new first-source metadata.
  const output = Buffer.from(pfakeTimers.completionTap({ body: '# Subtest: historical suite\n    ok 1 - historical native skip # SKIP\n    ok 2 - omitted historical directive # SKIP legacy projection absent\n    ok 3 - executed control\n    1..3\nok 1 - historical suite', tests: 3, suites: 1, pass: 1, skipped: 2 }));
  const outputPath = path.join(world.root, 'original-native.output'); fs.writeFileSync(outputPath, output);
  const suite = pfakeTimers.controlledPublicationLauncher();
  let bodies = 0;
  suite.launcher.resultCache = { lookup: (d, options) => cacheLib.lookup(d, { ...options, dir: cacheDir }), record: (d, row) => cacheLib.record(d, row, { dir: cacheDir }) };
  suite.launcher._runAttempt = async () => { bodies += 1; return { ...pfakeTimers.controlledNativePass(), terminalSummaryComplete: true,
    records: S.parseTapRecords(output.toString()), skips: structuredClone(known), outputPath, outputDigest: pr1Modules.cacheESha256(output), outputBytes: output.length }; };
  const options = { project: 'ctm', rootDir: world.root, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file, cache: { eligible: true, digest } }] };
  const first = await suite.launcher.runSuite({ ...options, runRoot: path.join(world.root, 'first-run'), resultPath: path.join(world.root, 'first-result.json') });
  assert.equal(first.tests[0].verdict, 'PASS');
  assert.equal(first.tests[0].cacheDecision, 'no-entry');
  const sourceBytes = fs.readFileSync(first.resultPath);
  assert.deepEqual(first.tests[0].skips, known);
  const second = await suite.launcher.runSuite({ ...options, runRoot: path.join(world.root, 'second-run'), resultPath: path.join(world.root, 'second-result.json') });
  const row = second.tests[0];
  assert.equal(bodies, 1, 'the historical cache hit owns zero new modeled body executions');
  assert.equal(row.verdict, 'CACHED');
  assert.equal(row.cacheDecision, 'hit');
  assert.equal(row.attempts[0].attempt, 0);
  assert.equal(row.attempts[0].outputBytes, 0);
  assert.deepEqual(row.attempts[0].records, []);
  const snapshotBytes = fs.readFileSync(row.source);
  const snapshot = JSON.parse(snapshotBytes);
  assert.deepEqual(snapshot.tests[0].skips, known, 'the owned original snapshot already carries known observations');
  assert.equal(snapshot.cacheEvidence.sourceReceiptPath, first.resultPath);
  assert.equal(snapshot.cacheEvidence.sourceReceiptDigest, pr1Modules.cacheESha256(sourceBytes));
  const copiedOutput = snapshot.tests[0].attempts[0].outputPath;
  assert.deepEqual(fs.readFileSync(copiedOutput), output);
  assert.deepEqual(row.skips, known);
  assert.deepEqual(row.attempts[0].skips, known);
  assert.deepEqual(second.skips, known.map(skip => ({ file, ...skip })));
  row.skips[0].reason = 'caller changed row';
  row.attempts[0].skips[0].name = 'caller changed attempt';
  assert.deepEqual(first.tests[0].skips, known);
  assert.deepEqual(fs.readFileSync(first.resultPath), sourceBytes);
  assert.deepEqual(fs.readFileSync(row.source), snapshotBytes);
  assert.deepEqual(fs.readFileSync(outputPath), output);
  assert.deepEqual(fs.readFileSync(copiedOutput), output);
});

test('gate file accounting counts validated project and bundle members and rejects invalid evidence', (t) => {
  const evidence = require('../../../tools/test-gate-coverage');
  const { VERDICTS } = require('../../../tools/task-verdict');
  const tree = 'a'.repeat(40);
  const fixture = S.gateEvidenceFixture(t, { dispositions: [
    { file: 'tests/a.test.js', project: 'root', disposition: 'run' },
    { file: 'tests/b.test.js', project: 'root', disposition: 'run' },
    { file: 'packages/agent/tests/c.test.js', project: 'memda', disposition: 'scheduled-broad-lane' },
    { file: 'tests/later.test.js', project: 'root', disposition: 'run' },
  ] });
  const invocationDirs = [];
  for (const [name, projectRoot, files, verdict] of [
    ['root', fixture.repoRoot, ['tests/a.test.js', 'tests/b.test.js'], 'PASS'],
    ['memda', path.join(fixture.repoRoot, S.MEMDA_PROJECT_DIR), ['tests/c.test.js'], 'SKIPPED'],
  ]) {
    for (const file of files) S.gateEvidenceFile(projectRoot, file);
    const directory = path.join(fixture.gateRoot, name);
    evidence.prepareGateInvocation(directory, { phase: name, repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
    const handle = evidence.startGateInvocation(directory, {
      repoRoot: fixture.repoRoot, projectRoot, tree, planPath: fixture.planPath,
      files: name === 'root' ? [{ bundle: { id: 'accounting-bundle', files } }] : files,
    });
    const receiptPath = path.join(fixture.root, `${name}-accounting.json`);
    S.gateEvidenceReceipt(receiptPath, { tree, files, verdict, planPath: fs.realpathSync(fixture.planPath) });
    evidence.completeGateInvocation(handle, { receiptPath });
    invocationDirs.push(directory);
  }
  const options = { invocationDirs, repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath };
  const byVerdict = Object.fromEntries(VERDICTS.map(v => [v, v === 'PASS' ? 2 : v === 'SKIPPED' ? 1 : 0]));
  assert.deepEqual(evidence.collectGateFileAccounting(options), {
    contract: 2, unit: 'logical-file', required: 4, covered: 3, missing: 1, byVerdict, cacheDecisions: { unknown: 3 }, evidence: 'validated',
  });
  S.expectGateEvidenceError(assert, () => evidence.reconcileGateCoverage(options));
  const unknown = { contract: 2, unit: 'logical-file', required: null, covered: null, missing: null, byVerdict: null, cacheDecisions: null, evidence: 'unavailable' };
  assert.deepEqual(evidence.collectGateFileAccounting({ ...options, invocationDirs: [...invocationDirs, invocationDirs[0]] }), unknown);
  fs.appendFileSync(path.join(fixture.root, 'root-accounting.json'), '\n');
  assert.deepEqual(evidence.collectGateFileAccounting(options), unknown);
  S.expectGateEvidenceError(assert, () => evidence.reconcileGateCoverage(options));
  assert.deepEqual(evidence.collectGateFileAccounting({ invocationDirs: [], repoRoot: fixture.repoRoot, tree }), {
    contract: 2, unit: 'logical-file', required: null, covered: 0, missing: null,
    byVerdict: Object.fromEntries(VERDICTS.map(v => [v, 0])), cacheDecisions: {}, evidence: 'validated',
  });
});

test('gate file accounting validates owned cache evidence before counting a hit', (t) => {
  const evidence = require('../../../tools/test-gate-coverage');
  const world = pr1Modules.cachedGateFixture(t);
  const owned = world.source.materialize(world.cacheEvidenceRoot, world.receiptPath);
  S.writeGateCachedReceipt(world.receiptPath, {
    tree: world.tree, planPath: fs.realpathSync(world.planPath),
    rows: [S.gateCachedRow(world.file, world.digest, owned.snapshotPath)], cacheEvidenceRoot: world.cacheEvidenceRoot,
  });
  evidence.completeGateInvocation(world.handle, { receiptPath: world.receiptPath });
  const options = { invocationDirs: [world.directory], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planPath };
  const accounted = evidence.collectGateFileAccounting(options);
  assert.equal(accounted.evidence, 'validated');
  assert.equal(accounted.required, 1);
  assert.equal(accounted.covered, 1);
  assert.equal(accounted.byVerdict.CACHED, 1);
  assert.equal(accounted.byVerdict.PASS, 0);
  fs.rmSync(owned.snapshotPath);
  assert.equal(evidence.collectGateFileAccounting(options).evidence, 'unavailable');
  S.expectGateEvidenceError(assert, () => evidence.reconcileGateCoverage(options));
});