'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const pwaitFor = require('../parts/03-wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const crypto = require('node:crypto');


// A completed member's depth-0 record is real evidence; an unfinished member's
// first attempt is its fresh single, never a synthetic failure. So a bundle killed
// at its ceiling must keep every completed member's verdict and re-run only the
// unfinished members -- never a synthetic FAIL + rerun FLAKY row.
//
// Arrangement: the bundle's ceiling and its two graces are driven on Node's
// OWN mocked clock (t.mock.timers, setTimeout only -- no Date/performance fake), so the
// kill can never race the members' real startup. Before the clock is advanced AT ALL, a
// positive NATIVE barrier proves the scenario this test claims: the first member's depth-0
// record is complete (newline-terminated) in the child's own stdout, the blocking member
// has really entered its first-run body, and the bundle child is still live. Only then are
// 1000/1500/2000 ms ticked, and the SOURCE itself sends SIGUSR2 -> SIGTERM -> SIGKILL to
// the child it owns. Nothing here signals a process, injects a clock, retries or widens a
// limit, and the clock is restored inside the first fresh single's spawn so the singles
// keep their real, original deadlines.
test('bundle run: a bundle killed at its ceiling keeps every completed member\'s verdict and runs the unfinished members as fresh singles -- no FLAKY row for a run that never happened', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-bundle-cut-'));
  const testsDir = killedBundle.writeBundleFixtureProject(root);
  fs.writeFileSync(path.join(testsDir, 'done.test.js'), "require('node:test')('done passes', () => {});\n");
  // Blocks forever on its first run (inside the bundle) and passes at once on its
  // fresh single, so the member is genuinely unfinished when the bundle is killed.
  fs.writeFileSync(path.join(testsDir, 'slow.test.js'), [
    "const fs = require('node:fs');",
    "const marker = require('node:path').join(__dirname, '.slow-first-run');",
    "require('node:test')('slow passes', async () => {",
    "  if (fs.existsSync(marker)) return;",
    "  fs.writeFileSync(marker, '');",
    "  setInterval(() => {}, 60_000);",
    "  await new Promise(() => {});",
    "});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(testsDir, 'later.test.js'), "require('node:test')('later passes', () => {});\n");
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  const slowMarkerPath = path.join(testsDir, '.slow-first-run');
  // The EXACT current values, named so the ticks below and the adapter options cannot drift
  // apart -- equal to today's limits, never wider ones.
  const bundleCeilingMs = 1_000;
  const reportGraceMs = 1_500;
  const cancelGraceMs = 2_000;
  const memberFileTimeoutMs = 60_000;
  const tapTeeLimit = 64 * 1024;
  // Captured BEFORE any mocking: the sanctioned waitFor() clock is the REAL one.
  const realSetTimeout = globalThis.setTimeout;
  // Every REAL child this run spawns, observed the moment it exists (its own 'close', never a
  // stand-in ChildProcess).
  const observations = [];
  let bundleTee = '';
  let clockEnabled = false;
  let clockDisabled = false;
  let runSettlement = null;
  let settlement = null;
  const restoreClock = () => {
    if (!clockEnabled || clockDisabled) return;
    clockDisabled = true;
    t.mock.timers.reset();
  };
  // The EXISTING spawnImpl seam: the REAL spawn, with the caller's ORIGINAL command, args and
  // options. A bundle child is identified ONLY by its real last-argv basename (the private
  // generated stub), never by spawn order.
  const spawnImpl = (command, args, options) => {
    const lastArg = String(args[args.length - 1] || '');
    const isBundleChild = path.basename(lastArg) === 'bundle-entry.js';
    // The clock-restore boundary: by the time production spawns a fresh single, the bundle
    // child's native close/cleanup has already run, and that single's own process timers are
    // armed only AFTER this call returns -- so the bundle's mocked handles are cleared under
    // their own clock while the single keeps its real, original deadlines.
    if (!isBundleChild) restoreClock();
    const child = S.spawn(command, args, options);
    const observation = pwaitFor.observeChild(child);
    observation.bundle = isBundleChild;
    observation.lastArg = lastArg;
    observations.push(observation);
    if (isBundleChild && child.stdout && typeof child.stdout.on === 'function') {
      // PASSIVE tee of the child's OWN stdout: a second 'data' listener simply receives the same
      // chunks production already reads. Bounded, and used only to prove that a COMPLETE
      // newline-terminated depth-0 record existed BEFORE the clock was advanced.
      child.stdout.on('data', (chunk) => { bundleTee = `${bundleTee}${String(chunk)}`.slice(-tapTeeLimit); });
    }
    return child;
  };
  // COMPLETE lines only: a partial member record is not evidence that a member finished.
  const completedMembers = () => {
    const lastNewline = bundleTee.lastIndexOf('\n');
    return lastNewline === -1 ? [] : S.parseBundleMembers(bundleTee.slice(0, lastNewline + 1));
  };
  let primaryError = null;
  try {
    const files = [{
      bundle: { id: 'unit-bundle-cut', files: ['tests/done.test.js', 'tests/slow.test.js', 'tests/later.test.js'] },
      resources: ['pure'],
      fileTimeoutMs: 60_000,
    }];
    t.mock.timers.enable({ apis: ['setTimeout'] });
    clockEnabled = true;
    const runPromise = S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm', projectRoot: root, repoRoot: root, files, concurrency: 1, attempts: 2,
      runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath, tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true,
      // The bundle's own ceiling only (fresh singles run under the tier ceiling, exactly as
      // before: 60_250 ms).
      processTimeoutMs: (rel) => (rel.startsWith('__bundle__/') ? bundleCeilingMs : memberFileTimeoutMs + 250),
      // The two graces the ticks below drive, passed through the EXISTING adapter options.
      reportGraceMs,
      cancelGraceMs,
      // A wide-open host: the kill is a BLOCKED process, never a starved one.
      sampleIdleCoresImpl: async () => 99,
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      spawnImpl,
    });
    // The run is joined LATER; its rejection is captured HERE so it can never surface as an
    // unhandled rejection while the barrier below is being polled.
    runSettlement = runPromise.then(
      (value) => { settlement = { status: 'fulfilled', value }; return settlement; },
      (reason) => { settlement = { status: 'rejected', reason }; return settlement; },
    );
    // POSITIVE NATIVE BARRIER, on real timers only (the mocked clock moves when this test ticks
    // it) and bounded by the EXISTING memberFileTimeoutMs budget.
    await S.waitFor(() => {
      if (settlement) {
        // REAL receipt facts, never a fabricated PASS: whatever the run did instead of blocking
        // inside its second member is named here.
        const facts = settlement.status === 'rejected'
          ? `rejected: ${settlement.reason && settlement.reason.message ? settlement.reason.message : String(settlement.reason)}`
          : `fulfilled exitCode=${settlement.value?.exitCode} verdict=${settlement.value?.result?.verdict} rows=${JSON.stringify((settlement.value?.result?.tests || []).map((row) => [row.file, row.verdict, row.attempts.length]))}`;
        throw new Error(`the run settled (${facts}) before the bundle's first member completed -- refusing to advance the ceiling over an unproven input scenario`);
      }
      const bundleObservation = observations.find((observation) => observation.bundle);
      if (!bundleObservation || bundleObservation.exited || bundleObservation.closed) return false;
      if (!fs.existsSync(slowMarkerPath)) return false;
      const members = completedMembers();
      return members.length === 1 && members[0].name === 'tests/done.test.js' && members[0].ok === true;
    }, {
      label: 'the bundle\'s first member to be proven complete before its ceiling',
      timeoutMs: memberFileTimeoutMs,
      setTimeoutFn: realSetTimeout,
    });
    // Positive facts, asserted BEFORE time is advanced: the scenario the assertions below
    // attribute to the ceiling really happened, and nothing has been killed yet.
    const bundleObservations = observations.filter((observation) => observation.bundle);
    assert.equal(bundleObservations.length, 1, 'exactly one real bundle child was spawned');
    assert.equal(path.basename(bundleObservations[0].lastArg), 'bundle-entry.js', 'the bundle child is the real generated stub, identified by its own argv');
    assert.equal(bundleObservations[0].exited, false, 'the bundle child is STILL LIVE when the ceiling is advanced');
    assert.equal(fs.existsSync(slowMarkerPath), true, 'the blocking member really entered its own first-run body');
    assert.deepEqual(completedMembers().map((member) => [member.name, member.ok]), [['tests/done.test.js', true]], 'exactly the first member had completed, newline-terminated, before any clock advance');
    // The REAL production sequence, one stage per tick: the ceiling runs terminate('timeout'),
    // which sends SIGUSR2 to its own child and arms reportGraceMs; the report grace runs
    // finishTermination, which sends SIGTERM and arms cancelGraceMs; the cancel grace sends
    // SIGKILL. This test never signals a process itself.
    t.mock.timers.tick(bundleCeilingMs);
    t.mock.timers.tick(reportGraceMs);
    t.mock.timers.tick(cancelGraceMs);
    await runSettlement;
    if (settlement.status === 'rejected') throw settlement.reason;
    const receipt = settlement.value;
    assert.equal(receipt.exitCode, 0);
    const doneRow = receipt.result.tests.find((r) => r.file === 'tests/done.test.js');
    assert.equal(doneRow.verdict, 'PASS', JSON.stringify({ world: root, row: doneRow }));
    assert.equal(doneRow.attempts.length, 1, 'a member that completed inside the bundle needs no rerun');
    assert.equal(doneRow.attempts[0].bundle, 'unit-bundle-cut', 'its attempt is the bundle-attributed record');
    for (const rel of ['tests/slow.test.js', 'tests/later.test.js']) {
      const row = receipt.result.tests.find((r) => r.file === rel);
      assert.equal(row.verdict, 'PASS', rel);
      assert.equal(row.attempts.length, 1, `${rel}: its fresh single is attempt 1, not a rerun after a synthetic failure`);
      assert.equal(row.attempts[0].attempt, 1, rel);
      assert.equal(row.attempts[0].bundle, undefined, rel);
    }
    assert.deepEqual(S.flakeRows(flakyLedgerPath), [], 'no member failed-then-passed, so no flaky row is written');
    const harnessLines = S.infraRows(flakyLedgerPath);
    assert.equal(harnessLines.length, 1, 'exactly one bundle-level harness row');
    assert.equal(harnessLines[0].kind, 'bundle-timeout');
    assert.match(harnessLines[0].detail, /bundle=unit-bundle-cut files=3 completed=1 requeued=2/);
    // Real terminal proof, taken before the world is removed: every child this run spawned
    // reached its OWN close, and the member split is exactly one bundle + two fresh singles.
    await Promise.all(observations.map((observation) => observation.close));
    assert.equal(observations.filter((observation) => observation.bundle).length, 1, 'exactly one bundle child');
    assert.equal(observations.filter((observation) => !observation.bundle).length, 2, 'exactly the two unfinished members ran as fresh singles');
    assert.equal(S.openChildCount(observations), 0, 'every real child really closed: its own close event was observed');
  } catch (error) {
    primaryError = error;
  } finally {
    // Honest teardown: restore the clock at one of the two sanctioned boundaries, join the run
    // and every real child, and remove the world ONLY once that join is positive. No retry, no
    // forced exit, no hidden loop, and never a world removed from under a live child.
    let teardownError = null;
    try {
      if (clockEnabled && !clockDisabled) {
        if (settlement === null) {
          // A failed precondition left the run in flight UNDER the mocked clock: drive the SAME
          // three production stages the passing path drives (a stage that already fired is a
          // no-op) rather than abandoning a live child behind a clock that never ticks.
          t.mock.timers.tick(bundleCeilingMs);
          t.mock.timers.tick(reportGraceMs);
          t.mock.timers.tick(cancelGraceMs);
        }
        restoreClock();
      }
      if (settlement === null && runSettlement) await runSettlement;
      await Promise.all(observations.map((observation) => observation.close));
      const unjoined = observations.filter((observation) => !observation.closed);
      if (unjoined.length > 0) {
        throw new Error(`${unjoined.length} real child(ren) did not positively close (${unjoined.map((observation) => `pid=${observation.pid} closed=${observation.closed} error=${observation.error ? observation.error.message : 'none'}`).join('; ')})`);
      }
    } catch (error) {
      teardownError = error;
    }
    if (teardownError) {
      throw new Error(`teardown did not prove a full native join: ${teardownError.message}; world retained: ${root}${primaryError ? `; primary failure preserved: ${primaryError.message}` : ''}`);
    }
    if (!primaryError) fs.rmSync(root, { recursive: true, force: true });
    else process.stderr.write(`[bundle-cut] failed world retained at ${root}\n`);
  }
  if (primaryError) throw primaryError;
});
test('bundle run: a member that leaks a ref\'d handle does not hang the bundle -- the entry exits after every member reported and the plan stays trusted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-bundle-leak-'));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  const testsDir = killedBundle.writeBundleFixtureProject(root);
  fs.writeFileSync(path.join(testsDir, 'leaky.test.js'), "setInterval(() => {}, 1000);\nrequire('node:test')('leaks an interval', () => {});\n");
  fs.writeFileSync(path.join(testsDir, 'clean.test.js'), "require('node:test')('clean', () => {});\n");
  try {
    const files = [{
      bundle: { id: 'unit-bundle-leak', files: ['tests/leaky.test.js', 'tests/clean.test.js'] },
      resources: ['pure'],
    }];
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm', projectRoot: root, repoRoot: root, files, concurrency: 1, attempts: 2,
      runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath, tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true,
      // Every grace below is one-sided: the leaky member never exits, so a shorter grace only reaches the
      // asserted FAIL / postTestStall / cleanup verdicts sooner, and a loaded host cannot make it exit in time.
      terminalExitGraceMs: 300, /* timing-keep: one-sided; the leaky bundle never exits on its own */
      // This fixture intentionally leaks a ref'd interval. Bound its own natural
      // single-file rerun so the test proves the leak is classified, rather than
      // outliving the outer test's post-test quiet window.
      postTestStallGraceMs: 1_000, /* timing-keep: one-sided; the leaky rerun never exits on its own */
      reportGraceMs: 100, /* timing-keep: one-sided cap; no assertion reads the report */
      cancelGraceMs: 100, /* timing-keep: one-sided; SIGTERM escalation against a child that never exits */
    });
    assert.equal(receipt.exitCode, 1);
    for (const rel of ['tests/leaky.test.js', 'tests/clean.test.js']) {
      const row = receipt.result.tests.find((r) => r.file === rel);
      assert.equal(row.verdict, 'FAIL', rel);
      assert.equal(row.attempts.length, 2, `${rel} must rerun after the bundle cleanup failure`);
      assert.equal(row.attempts[0].bundle, 'unit-bundle-leak');
    }
    const leaky = receipt.result.tests.find((r) => r.file === 'tests/leaky.test.js');
    assert.equal(leaky.attempts[1].verdict, 'FAIL', 'the natural rerun must not bless the leaked handle');
    assert.equal(leaky.attempts[1].postTestStall, true, 'fixture-local detector bounds the intentional handle leak');
    // exitHang is a TAP-shape-specific label, not the safety contract here.
    // Assert failed verdict, detected stall, and completed cleanup instead.
    assert.equal(leaky.attempts[1].cleanup.terminal, true, 'the bounded leaked child is fully drained');
    assert.equal(leaky.attempts[1].cleanup.ok, true, 'leak detection must retain successful fixture and lease cleanup');
    assert.ok(S.infraRows(flakyLedgerPath).length > 0, 'a forced bundle exit must be recorded as cleanup evidence');
    // Without the entry's root after() exit timer this runs to the file's process
    // timeout (node --test's parent prints no summary until the child exits) and
    // re-queues both members as singles with a bundle-timeout harness row.
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundle ending abnormally: Node\'s own failed file-wrapper row for the generated stub is a terminal harness suffix, so a member that already reported keeps its disk-verified PASS', async () => {
  const { root, rows, observed } = await killedBundle.runBundleArtifactProbe({
    bundleId: 'wrapper-suffix',
    files: ['tests/member.test.js', 'tests/later.test.js'],
    artifactFor: (stubPath) => killedBundle.killedBundleArtifactText({
      members: ['tests/member.test.js'],
      tail: killedBundle.killedBundleWrapperRow(stubPath),
    }),
  });
  try {
    assert.equal(path.basename(observed.stubPath), 'bundle-entry.js');
    const [memberRow, laterRow] = rows;
    assert.equal(memberRow.file, 'tests/member.test.js');
    assert.deepEqual(memberRow.attempts.map((attempt) => attempt.verdict), ['PASS'],
      'the genuine member row BEFORE the wrapper is real evidence -- no synthetic FAIL, no rerun');
    assert.equal(memberRow.attempts[0].bundleMemberOutputComplete, true);
    assert.equal(memberRow.attempts[0].bundle, 'wrapper-suffix', 'its attempt stays the bundle-attributed record');
    assert.equal(memberRow.attempts[0].outputTruncated, false);
    assert.equal(laterRow.file, 'tests/later.test.js');
    assert.equal(laterRow.verdict, 'PASS');
    assert.equal(laterRow.attempts.length, 1, 'the unfinished member still runs as a fresh single');
    assert.equal(laterRow.attempts[0].attempt, 1);
    assert.equal(laterRow.attempts[0].bundle, undefined);
    assert.equal(laterRow.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true), false,
      'the wrapper row is not a member claim for anybody else');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundle ending abnormally: a wrapper row with any id other than the measured `not ok 1` is refused like any unknown record', async () => {
  const { root, rows, observed } = await killedBundle.runBundleArtifactProbe({
    bundleId: 'wrapper-wrong-id',
    files: ['tests/member.test.js'],
    artifactFor: (stubPath) => killedBundle.killedBundleArtifactText({
      members: ['tests/member.test.js'],
      tail: killedBundle.killedBundleWrapperRow(stubPath, 2),
    }),
  });
  try {
    assert.equal(path.basename(observed.stubPath), 'bundle-entry.js');
    const [row] = rows;
    assert.equal(row.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true), false,
      'only the measured id 1 protocol row may be dropped');
    assert.equal(row.attempts.length, 2, 'without proof the member is rerun as a single, never blessed');
    assert.notEqual(row.verdict, 'PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundle ending abnormally: a wrapper row that is not this attempt\'s own generated stub path is refused', async () => {
  const { root, rows, observed } = await killedBundle.runBundleArtifactProbe({
    bundleId: 'wrapper-lookalike',
    files: ['tests/member.test.js'],
    artifactFor: () => killedBundle.killedBundleArtifactText({
      members: ['tests/member.test.js'],
      tail: killedBundle.killedBundleWrapperRow(path.join(os.tmpdir(), 'foreign-wrapper', 'bundle-entry.js')),
    }),
  });
  try {
    assert.equal(path.basename(observed.stubPath), 'bundle-entry.js');
    assert.notEqual(observed.stubPath, path.join(os.tmpdir(), 'foreign-wrapper', 'bundle-entry.js'));
    const [row] = rows;
    assert.equal(row.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true), false,
      'an unknown path must still invalidate the whole artifact');
    assert.equal(row.attempts.length, 2);
    assert.notEqual(row.verdict, 'PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundle ending abnormally: every member claim that follows the recognized wrapper row is refused (late or duplicate rows)', async () => {
  for (const late of ['ok 2 - tests/later.test.js', 'ok 2 - tests/member.test.js']) {
    const { root, rows, observed } = await killedBundle.runBundleArtifactProbe({
      bundleId: 'wrapper-late-row',
      files: ['tests/member.test.js', 'tests/later.test.js'],
      artifactFor: (stubPath) => killedBundle.killedBundleArtifactText({
        members: ['tests/member.test.js'],
        tail: [...killedBundle.killedBundleWrapperRow(stubPath), late],
      }),
    });
    try {
      assert.equal(path.basename(observed.stubPath), 'bundle-entry.js');
      assert.equal(rows.some((row) => row.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true)), false,
        `${late}: a depth-0 row after the terminal wrapper invalidates authority outright`);
      const memberRow = rows.find((row) => row.file === 'tests/member.test.js');
      assert.equal(memberRow.attempts.length, 2, `${late}: the one genuine record is not blessed -- the member is rerun as a single`);
      assert.notEqual(memberRow.verdict, 'PASS', late);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a clean exit 0 that still carries the wrapper row is inconsistent and gets no suffix allowance', async () => {
  const { root, rows } = await killedBundle.runBundleArtifactProbe({
    bundleId: 'wrapper-clean-exit',
    files: ['tests/member.test.js'],
    exitCode: 0,
    artifactFor: (stubPath) => killedBundle.killedBundleArtifactText({
      members: ['tests/member.test.js'],
      tail: killedBundle.killedBundleWrapperRow(stubPath),
    }),
  });
  try {
    const [row] = rows;
    assert.equal(row.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true), false,
      'the wrapper row is only recognized for a source-observed abnormal completion');
    assert.equal(row.attempts.length, 2);
    assert.notEqual(row.verdict, 'PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('disk authority still enforces the size/digest proof over bytes that carry the recognized wrapper row', async () => {
  const streamProof = { reads: 0 };
  let artifactText = null;
  let mutatedText = null;
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property === 'createReadStream') {
        return () => ({
          [Symbol.asyncIterator]() { return this; },
          async next() {
            streamProof.reads += 1;
            if (streamProof.reads > 1) return { done: true };
            return { done: false, value: Buffer.from(mutatedText) };
          },
          async return() { return { done: true }; },
        });
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { root, rows } = await killedBundle.runBundleArtifactProbe({
    bundleId: 'wrapper-digest',
    files: ['tests/member.test.js'],
    artifactFor: (stubPath) => {
      artifactText = killedBundle.killedBundleArtifactText({
        members: ['tests/member.test.js'],
        tail: killedBundle.killedBundleWrapperRow(stubPath),
      });
      // Same length, different bytes: only the sha256 proof can refuse this.
      mutatedText = artifactText.replace("signal: 'SIGTERM'", "signal: 'SIGKILL'");
      return artifactText;
    },
    fsImpl,
  });
  try {
    assert.equal(mutatedText.length, artifactText.length);
    assert.notEqual(mutatedText, artifactText);
    const [row] = rows;
    assert.equal(row.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true), false,
      'a digest mismatch is still a refusal, wrapper row or not');
    assert.equal(row.attempts.length, 2);
    assert.notEqual(row.verdict, 'PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adapter retains the exact plan behind an immediate absolute or relative results alias after snapshot removal', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-retained-plan-')));
  try {
    for (const relative of [false, true]) {
      const snapshot = path.join(root, relative ? 'relative-snapshot' : 'absolute-snapshot');
      const retained = path.join(root, relative ? 'relative-retained' : 'absolute-retained');
      const testsDir = killedBundle.writeBundleFixtureProject(snapshot);
      const alias = path.join(testsDir, '.results');
      fs.mkdirSync(retained, { recursive: true });
      fs.symlinkSync(relative ? path.relative(testsDir, retained) : retained, alias);
      fs.writeFileSync(path.join(testsDir, 'pass.test.js'), "require('node:test')('retained plan native pass', () => {});\n");
      const physicalPlan = path.join(retained, 'exact-plan.json');
      const planBytes = Buffer.from(JSON.stringify({
        changes: [{ to: 'tests/pass.test.js' }],
        dispositions: [{ file: 'tests/pass.test.js', disposition: 'run' }],
      }));
      fs.writeFileSync(physicalPlan, planBytes);
      const aliasPlan = path.join(alias, 'exact-plan.json');
      const providedPlan = relative ? path.relative(process.cwd(), aliasPlan) : aliasPlan;
      const receipt = await S.runProjectTestFiles({
        noBroker: true, noCache: true, project: 'ctm', projectRoot: snapshot, repoRoot: snapshot,
        files: ['tests/pass.test.js'], concurrency: 1, attempts: 1, runRoot: path.join(snapshot, 'run'),
        resultPath: path.join(alias, 'receipt.json'), planPath: providedPlan,
        timingsPath: path.join(snapshot, 'timings.json'), tree: 'a'.repeat(40),
        baseEnv: { PATH: process.env.PATH }, quiet: true,
      });
      assert.equal(receipt.exitCode, 0);
      assert.equal(receipt.result.verdict, 'PASS');
      assert.ok(receipt.result.tests[0].attempts.every((attempt) => attempt.verdict === 'PASS' && attempt.cleanup.terminal === true));
      assert.equal(receipt.result.tests[0].attempts[0].verdict, 'PASS');
      assert.equal(receipt.result.tests[0].attempts[0].cleanup.terminal, true);
      assert.equal(receipt.resultPath, path.join(retained, 'receipt.json'));
      fs.rmSync(snapshot, { recursive: true, force: true });
      const saved = JSON.parse(fs.readFileSync(receipt.resultPath, 'utf8'));
      assert.equal(fs.existsSync(saved.planPath), true, 'saved plan pointer must survive removal of its disposable snapshot alias');
      assert.equal(saved.planPath, physicalPlan);
      assert.deepEqual(fs.readFileSync(saved.planPath), planBytes);
      assert.ok(fs.existsSync(saved.tests[0].attempts[0].outputPath));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('adapter rejects a dangling immediate plan alias before running its native test body', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-dangling-plan-')));
  try {
    const testsDir = killedBundle.writeBundleFixtureProject(root);
    const marker = path.join(root, 'body-ran');
    fs.writeFileSync(path.join(testsDir, 'pass.test.js'), `require('node:test')('must not run', () => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'));\n`);
    const alias = path.join(root, 'dangling-plan-results');
    fs.symlinkSync(path.join(root, 'absent-results'), alias);
    await assert.rejects(S.runProjectTestFiles({
      noBroker: true, noCache: true, project: 'ctm', projectRoot: root, repoRoot: root,
      files: ['tests/pass.test.js'], concurrency: 1, attempts: 1, runRoot: path.join(root, 'run'),
      resultPath: path.join(root, 'receipt.json'), planPath: path.join(alias, 'exact-plan.json'),
      timingsPath: path.join(root, 'timings.json'), tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH }, quiet: true,
    }), { code: 'ENOENT' });
    assert.equal(fs.existsSync(marker), false, 'dangling plan parent must not silently admit native execution');
    assert.equal(fs.existsSync(path.join(root, 'receipt.json')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('adapter preserves ordinary, null and absent plan pointer contracts', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-ordinary-plan-')));
  try {
    const testsDir = killedBundle.writeBundleFixtureProject(root);
    fs.writeFileSync(path.join(testsDir, 'pass.test.js'), "require('node:test')('ordinary plan native pass', () => {});\n");
    const ordinaryPlan = path.join(root, 'ordinary-plan.json');
    fs.writeFileSync(ordinaryPlan, JSON.stringify({ changes: [], dispositions: [] }));
    for (const [index, input] of [{ planPath: ordinaryPlan }, { planPath: null }, {}].entries()) {
      const receipt = await S.runProjectTestFiles({
        noBroker: true, noCache: true, project: 'ctm', projectRoot: root, repoRoot: root,
        files: ['tests/pass.test.js'], concurrency: 1, attempts: 1, runRoot: path.join(root, `run-${index}`),
        resultPath: path.join(root, `receipt-${index}.json`), timingsPath: path.join(root, 'timings.json'),
        tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true, ...input,
      });
      assert.equal(receipt.exitCode, 0);
      assert.equal(receipt.result.planPath, input.planPath ?? null);
      assert.equal(JSON.parse(fs.readFileSync(receipt.resultPath, 'utf8')).planPath, input.planPath ?? null);
    }
    const missingParent = path.join(root, 'not-created', 'plan.json');
    assert.equal(S.canonicalizeImmediateResultParent(missingParent), missingParent);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('nested real Git wrapper preserves labels/cwd and caches only complete root, closure and tooling inputs', () => {
  const root = fs.realpathSync(killedBundle.makeTmpDir());
  try {
    const { projectDirs } = require('../../../tools/lib-repo-layout');
    const { materializeWorktreeDeps } = require('../../../tools/deps-doctor');
    const { copyFixtureClosure } = require('../../../tests/helpers/fixture-tree');
    const sourceDirs = projectDirs(S.REPO_ROOT);
    const repoSharedDir = sourceDirs['shared-storage'];
    const repoCtmDir = sourceDirs.ctm;
    assert.equal(typeof repoSharedDir, 'string', 'the real source tree owns its shared package');
    assert.equal(typeof repoCtmDir, 'string', 'the real source tree owns its CTM package');
    fs.cpSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR), path.join(root, S.REPO_BIN_DIR), { recursive: true });
    copyFixtureClosure({ sourceRoot: S.REPO_ROOT, destRoot: root, entries: [
      path.join(S.REPO_BIN_DIR, 'with-test-slots.js'),
      path.join(S.REPO_BIN_DIR, 'test-runner-adapter.js'),
      path.join(repoSharedDir, 'sandbox-cli-env.js'),
      path.join(repoSharedDir, 'network', 'external-network-guard.js'),
      // The runner preloads the live-data shield into every test child (tools/lib-test-env.js);
      // its closure brings live-data-guard.js along.
      path.join(repoSharedDir, 'live-data-shield.cjs'),
    ] });
    fs.mkdirSync(path.join(root, repoCtmDir), { recursive: true });
    fs.copyFileSync(path.join(S.REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
    fs.copyFileSync(path.join(S.REPO_ROOT, repoCtmDir, 'package.json'), path.join(root, repoCtmDir, 'package.json'));
    materializeWorktreeDeps({ source: S.REPO_ROOT, target: root, subs: ['', repoCtmDir] });
    const project = path.join(root, 'proj');
    fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\nslots\ncache\n');
    fs.writeFileSync(path.join(project, 'lib', 'deep.js'), "module.exports = 'ok';\n");
    fs.writeFileSync(path.join(project, 'lib', 'helper.js'), "module.exports = require('./deep');\n");
    // A repository-wide declaration remains valid when this nested runner's
    // own files live in another project. It must not silently disable caching.
    const declarationDir = sourceDirs['create-memda'];
    fs.mkdirSync(path.join(root, declarationDir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(root, declarationDir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, declarationDir, 'tests', 'payload-registry.js'), 'module.exports = require(process.argv[2]);\n');
    fs.writeFileSync(path.join(root, declarationDir, 'bin', 'build-helper.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(root, 'tests', 'dynamic-requires.json'), JSON.stringify({ version: 1, sites: [{
      file: path.posix.join(declarationDir, 'tests', 'payload-registry.js'), kind: 'resolves',
      resolves: [path.posix.join(declarationDir, 'bin', 'build-helper.js')],
    }] }));
    for (const name of ['a', 'b']) fs.writeFileSync(path.join(project, 'tests', `${name}.test.js`),
      `const fs = require('node:fs'); const assert = require('node:assert/strict'); const value = require('../lib/helper');\nrequire('node:test')('${name}', () => { assert.equal(value, 'ok'); fs.writeFileSync(${JSON.stringify(path.join(root, `seen-${name}.json`))}, JSON.stringify({cwd:process.cwd()})); });\n`);
    killedBundle.initializeGitRoot(root);
    // This spawn is STANDALONE (no
    // --gate-invocation), so the wrapper's artifact root would land in the host
    // $TMPDIR and leak one `root-node-test-wrapper-artifacts-*` dir per invoke.
    // Give the child its own private tmp under this test's root, created before
    // the spawn -- the same shape tests/with-test-slots.test.js already uses.
    const childTmp = path.join(root, 'tmp');
    fs.mkdirSync(childTmp, { recursive: true });
    const invoke = () => {
      const run = S.spawnSync(process.execPath, [path.join(root, S.REPO_BIN_DIR, 'with-test-slots.js'), '--slot-dir', path.join(root, 'slots'), '--phase', 'nested-owned', '--', process.execPath, '--test', 'tests/a.test.js', 'tests/b.test.js'],
        { cwd: project, env: { ...process.env, TMPDIR: childTmp, XDG_CACHE_HOME: path.join(root, 'cache'), NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: '' }, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr + run.stdout);
      const receipt = run.stdout.match(/^\[test-result\] (.+)$/m);
      assert.ok(receipt, run.stdout);
      return JSON.parse(fs.readFileSync(receipt[1].trim(), 'utf8'));
    };
    const first = invoke();
    assert.equal(first.cachedCount, 0);
    assert.deepEqual(first.tests.map(row => row.file).sort(), ['tests/a.test.js', 'tests/b.test.js']);
    for (const row of first.tests) { assert.equal(row.verdict, 'PASS'); assert.equal(row.attempts.length, 1); }
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'seen-a.json'))).cwd, project);
    const second = invoke();
    assert.equal(second.cachedCount, 2);
    assert.ok(second.tests.every(row => row.verdict === 'CACHED'));
    fs.appendFileSync(path.join(project, 'lib', 'deep.js'), '// dirty transitive dependency\n');
    const dependency = invoke();
    assert.equal(dependency.cachedCount, 0, 'an unscanned synthetic closure target must not hide dependency changes');
    fs.appendFileSync(path.join(root, S.REPO_BIN_DIR, 'test-runner-adapter.js'), '// dirty runner policy\n');
    const policy = invoke();
    assert.equal(policy.cachedCount, 0, 'a sibling core policy change must invalidate both nested files');
    // The private tmp took every standalone root this test produced, and
    // each one is attributable -- nothing landed in the host $TMPDIR.
    killedBundle.assertPrivateWrapperRoots(childTmp, 'nested-owned');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


// Fair-admission contract: a private broker is filled by one exact vector,
// leaving precisely two slots for the public wrapper's two files. Both children
// wait on their own release file. A third, distinct tenant is queued while both
// leases are held; releasing only the short child admits that tenant while the
// slow child remains blocked.
test('CLI: an explicit multi-file root wrapper releases a completed sibling lease while another child is held', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const slotDir = path.join(tmpRoot, 'slots');
  const slowReady = path.join(tmpRoot, 'slow.ready');
  const shortReady = path.join(tmpRoot, 'short.ready');
  const slowRelease = path.join(tmpRoot, 'slow.release');
  const shortRelease = path.join(tmpRoot, 'short.release');
  const slow = path.join(tmpRoot, 'slow.test.js');
  const short = path.join(tmpRoot, 'short.test.js');
  const waitForPath = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'wait-for.js');
  const writeWaitingTest = (ready, release, name) => `const fs = require('node:fs');
const test = require('node:test');
const { waitFor } = require(${JSON.stringify(waitForPath)});
test(${JSON.stringify(name)}, async () => {
  fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
  await waitFor(() => fs.existsSync(${JSON.stringify(release)}), { label: ${JSON.stringify(name + ' release')} });
});
`;
  fs.writeFileSync(slow, writeWaitingTest(slowReady, slowRelease, 'slow'));
  fs.writeFileSync(short, writeWaitingTest(shortReady, shortRelease, 'short'));
  // This case verifies per-file lease release, not the host-idle growth gate.
  // The wrapper is a separate process, so give its private broker the same
  // always-idle CPU sample used by the in-process broker tests. Otherwise a
  // saturated host can admit one child, then hold the second past waitFor's
  // readiness budget even though the private directory has a free slot.
  const idleCpusPreload = path.join(tmpRoot, 'idle-cpus.cjs');
  fs.writeFileSync(idleCpusPreload, `const os = require('node:os');
let idle = 0;
os.cpus = () => [{ times: { user: 0, nice: 0, sys: 0, idle: idle += 1000, irq: 0 } }];
`);
  killedBundle.initializeGitRoot(tmpRoot);
  // This wrapper is STANDALONE, so give it a
  // private TMPDIR instead of leaking its artifact root into the host one.
  const childTmp = path.join(tmpRoot, 'tmp');
  fs.mkdirSync(childTmp, { recursive: true });
  const capacity = new S.HostSlotBroker({ dir: slotDir }).capacity;
  const MiB = 1024 * 1024;
  const blocker = new S.HostSlotBroker({ dir: slotDir, capacity, owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'fair-blocker', tenantId: 'a'.repeat(64) } });
  const peer = new S.HostSlotBroker({ dir: slotDir, capacity, owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'fair-peer', tenantId: 'b'.repeat(64) } });
  let held;
  let peerLease;
  let wrapper;
  let wrapperExit;
  try {
    held = await blocker.acquire({ phase: 'fair-blocker', resource: { cpuSlots: capacity - 2, memoryBytes: (capacity - 2) * 512 * MiB } });
    wrapper = S.spawn(process.execPath, [S.BIN, '--slot-dir', slotDir, '--max', '2', '--phase', 'fair-root', '--', process.execPath, '--test', slow, short], {
      cwd: tmpRoot,
      env: { ...process.env, TMPDIR: childTmp, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${idleCpusPreload}`.trim() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = [];
    wrapper.stdout.on('data', (chunk) => output.push(chunk));
    wrapper.stderr.on('data', (chunk) => output.push(chunk));
    wrapperExit = new Promise((resolve) => wrapper.once('exit', (code, signal) => resolve({ code, signal })));
    await S.waitFor(() => fs.existsSync(slowReady) && fs.existsSync(shortReady), { label: 'both root children ready' });
    let peerGranted = false;
    const peerPromise = peer.acquire({ phase: 'fair-peer' }).then((lease) => { peerGranted = true; return lease; });
    await Promise.resolve();
    assert.equal(peerGranted, false, 'the peer queues while both wrapper children hold the last two slots');
    fs.writeFileSync(shortRelease, 'release');
    peerLease = await S.waitFor(() => peerGranted && peerPromise, { label: 'peer admission after short release' });
    assert.equal(fs.existsSync(slowRelease), false, 'the slow child remains held when the peer is admitted');
    fs.writeFileSync(slowRelease, 'release');
    const exited = await wrapperExit;
    assert.deepEqual(exited, { code: 0, signal: null }, Buffer.concat(output).toString());
    // The standalone root landed in the private tmp, not the host one.
    killedBundle.assertPrivateWrapperRoots(childTmp, 'fair-root');
  } finally {
    for (const release of [shortRelease, slowRelease]) if (!fs.existsSync(release)) fs.writeFileSync(release, 'release');
    try { peerLease?.release(); } catch {}
    try { held?.release(); } catch {}
    if (wrapperExit) await wrapperExit;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});



test('CLI: injects --test-concurrency=<granted> into a bare node --test invocation (verified by the fake node writing the argv it actually received)', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const argvOut = path.join(tmpRoot, 'argv.txt');
    const env = killedBundle.makeFakeNodeOnPath(tmpRoot, argvOut);
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 't8-inject', '--max', '2',
      '--', 'node', '--test', 'fixture.js',
    ], {
      encoding: 'utf8', cwd: tmpRoot, env,
    });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    const argv = fs.readFileSync(argvOut, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(argv.slice(0, 1), ['--test']);
    assert.ok(/^--test-concurrency=\d+$/.test(argv[1]), `expected an injected --test-concurrency=N token right after --test, got: ${JSON.stringify(argv)}`);
    assert.deepEqual(argv.slice(2), ['fixture.js']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: leaves an existing --test-concurrency alone', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const argvOut = path.join(tmpRoot, 'argv.txt');
    const env = killedBundle.makeFakeNodeOnPath(tmpRoot, argvOut);
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 't8-existing', '--max', '2',
      '--', 'node', '--test', '--test-concurrency=1', 'fixture.js',
    ], {
      encoding: 'utf8', cwd: tmpRoot, env,
    });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    const argv = fs.readFileSync(argvOut, 'utf8').split('\n').filter(Boolean);
    const concurrencyTokens = argv.filter((token) => token.startsWith('--test-concurrency'));
    assert.deepEqual(concurrencyTokens, ['--test-concurrency=1'], 'must not add a second --test-concurrency token');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: a non-node command gets no injection and its exit code passes through', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 't8-nonnode', '--max', '2',
      '--', process.execPath, '-e', 'process.exitCode = 3;',
    ], { encoding: 'utf8', cwd: tmpRoot });

    assert.equal(result.status, 3, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// Default --max = the *.test.js file
// count, capped by capacity -- proven end to end via the "granted/max slots"
// stderr line the wrapper always prints on start.
test('CLI: no --max given, 8 test files -> max is 8, not the whole broker capacity', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const argvOut = path.join(tmpRoot, 'argv.txt');
    const env = killedBundle.makeFakeNodeOnPath(tmpRoot, argvOut);
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.test.js`);
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 't8-default-max',
      '--', 'node', '--test', ...files,
    ], {
      encoding: 'utf8', cwd: tmpRoot, env,
    });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /\[with-test-slots\] t8-default-max: \d+\/8 slots \(capacity \d+\)/, result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: no --max given, a non-node command -> max defaults to 1', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 't8-default-nonnode',
      '--', process.execPath, '-e', 'process.exitCode = 0;',
    ], { encoding: 'utf8', cwd: tmpRoot });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /\[with-test-slots\] t8-default-nonnode: \d+\/1 slots \(capacity \d+\)/, result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: explicit --max wins over the file-count default', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const argvOut = path.join(tmpRoot, 'argv.txt');
    const env = killedBundle.makeFakeNodeOnPath(tmpRoot, argvOut);
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.test.js`);
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 't8-explicit-max', '--max', '3',
      '--', 'node', '--test', ...files,
    ], {
      encoding: 'utf8', cwd: tmpRoot, env,
    });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /\[with-test-slots\] t8-explicit-max: \d+\/3 slots \(capacity \d+\)/, result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: exit code passthrough for a real child (exit 3 -> wrapper exits 3)', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 't8-exit', '--max', '1',
      '--', process.execPath, '-e', 'process.exit(3);',
    ], { encoding: 'utf8', cwd: tmpRoot });

    assert.equal(result.status, 3, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: slots are released once the wrapper exits (inspected via HostSlotBroker.inspect)', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const slotDir = path.join(tmpRoot, 'slots');
  try {
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', slotDir, '--phase', 't8-release', '--max', '2',
      '--', process.execPath, '-e', 'process.exit(0);',
    ], { encoding: 'utf8', cwd: tmpRoot });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    const held = S.HostSlotBroker.inspect(slotDir).filter((row) => row.alive);
    assert.equal(held.length, 0, `expected no live-held slots after exit, got: ${JSON.stringify(held)}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// Two wrappers with
// `--exclusive browser` invoked from two different cwd values hold two
// DIFFERENT token dirs (browser@<hash-a>, browser@<hash-b>) concurrently --
// they never serialize on each other, only a second run from the SAME cwd
// would. Each wrapper's child sleeps briefly so both leases are observable
// live via HostSlotBroker.inspect.
test('--exclusive browser claims the shared browser shard vector (3 cpu slots, 3 GiB)', () => {
  const { BROWSER_SHARD_CPU_SLOTS, BROWSER_SHARD_MEMORY_BYTES } = require('../../../tools/with-test-slots.js');
  assert.deepEqual([BROWSER_SHARD_CPU_SLOTS, BROWSER_SHARD_MEMORY_BYTES], [3, 3221225472]);
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const probe = "const {DESCRIPTOR_ENV,decodeDescriptor}=require(process.argv[1]);console.log(JSON.stringify(decodeDescriptor(process.env[DESCRIPTOR_ENV]).reservationCoverage))";
    const r = S.spawnSync(process.execPath, [S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--exclusive', 'browser', '--',
      process.execPath, '-e', probe, path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-slot-delegation.js')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const coverage = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.equal(coverage.memoryBytes, 3221225472);
    assert.equal(coverage.cpuSlots, 3);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: --exclusive browser acquires a per-worktree token; two different cwd values hold different tokens concurrently', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const slotDir = path.join(tmpRoot, 'slots');
  const cwdA = path.join(tmpRoot, 'worktree-a');
  const cwdB = path.join(tmpRoot, 'worktree-b');
  S.createWorktree(cwdA);
  S.createWorktree(cwdB);
  const readyA = path.join(tmpRoot, 'token-a.ready');
  const readyB = path.join(tmpRoot, 'token-b.ready');
  // Each wrapped child announces readiness on its own marker and then HOLDS on its
  // own stdin. No sleep decides how long a token stays held, and no poll has to
  // race an exit: the test itself ends the hold and awaits the real close.
  const holdScript = "require('node:fs').writeFileSync(process.env.CTM_TOKEN_READY, 'ready');process.stdin.resume();process.stdin.on('end', () => process.exit(0));";
  const children = [];
  try {
    const spawnOne = (cwd, phase, ready) => {
      const child = S.spawn(process.execPath, [
        S.BIN, '--slot-dir', slotDir, '--phase', phase, '--exclusive', 'browser',
        '--', process.execPath, '-e', holdScript,
      ], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CTM_TOKEN_READY: ready, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: '' } });
      // Both terminal joins are attached the moment this child exists -- 'close' is the real
      // terminal event, 'exit' only reports the native code/signal -- and both pipes are drained
      // so an unread wrapper/child stream can never stall the hold.
      child.stdout.resume();
      const join = S.joinChild(child);
      require('../../../tests/helpers/browser-wrapper-diagnostics').capture(child, join);
      children.push(join);
      return join;
    };
    const childA = spawnOne(cwdA, 't8-token-a', readyA);
    const childB = spawnOne(cwdB, 't8-token-b', readyB);

    // Hash against the REALPATH, not the literal cwd string passed to spawn():
    // process.cwd() inside the child resolves symlinks (macOS /tmp -> /private/tmp),
    // so that's what resolveExclusiveToken() inside the wrapper actually hashes.
    const hashA = crypto.createHash('sha1').update(fs.realpathSync(cwdA)).digest('hex').slice(0, 8);
    const hashB = crypto.createHash('sha1').update(fs.realpathSync(cwdB)).digest('hex').slice(0, 8);
    assert.notEqual(hashA, hashB);
    // ...and the production resolver agrees: the fixture's own Git root IS the token namespace.
    assert.equal(S.resolveExclusiveToken('browser', cwdA), `browser@${hashA}`);
    assert.equal(S.resolveExclusiveToken('browser', cwdB), `browser@${hashB}`);

    const tokensDir = path.join(slotDir, 'tokens');
    const tokenHeld = (name) => {
      try {
        JSON.parse(fs.readFileSync(path.join(tokensDir, name, 'owner.json'), 'utf8'));
        return true;
      } catch {
        return false;
      }
    };
    // Both children are stdin-held from here on, so both per-worktree tokens must be
    // observable at the SAME time -- proof they did NOT serialize on a single
    // `browser` token. Readiness comes first so a live token cannot be missed.
    await S.waitFor(() => require('../../../tests/helpers/browser-wrapper-diagnostics').ready([childA, childB], [readyA, readyB]), { label: 'both browser token wrappers reached their readiness markers' });
    await S.waitFor(() => tokenHeld(`browser@${hashA}`) && tokenHeld(`browser@${hashB}`),
      { label: `both browser@${hashA} and browser@${hashB} held concurrently under ${tokensDir}` });
    assert.ok(tokenHeld(`browser@${hashA}`) && tokenHeld(`browser@${hashB}`),
      `both browser@${hashA} and browser@${hashB} are still held while their children are stdin-held`);

    // Cooperate: end both stdin holds, then await the ACTUAL closes.
    childA.child.stdin.end();
    childB.child.stdin.end();
    const closedA = await childA.close;
    const closedB = await childB.close;
    assert.equal(closedA.error, null, `browser token child A failed to spawn: ${closedA.error && closedA.error.message}`);
    assert.equal(closedB.error, null, `browser token child B failed to spawn: ${closedB.error && closedB.error.message}`);
    assert.equal(closedA.code, 0, `browser token child A (${cwdA})`);
    assert.equal(closedB.code, 0, `browser token child B (${cwdB})`);
    assert.equal((await childA.exit).code, 0, 'the recorded native exit code for child A agrees');
    assert.equal((await childB.exit).code, 0, 'the recorded native exit code for child B agrees');
  } finally {
    for (const join of children) { try { join.child.stdin.end(); } catch { /* already closed */ } }
    // Await the ACTUAL closes (never just 'exit') before the private world is removed.
    for (const join of children) { try { await join.close; } catch { /* the real assertion already ran */ } }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('CLI: SIGTERM to the wrapper forwards to the child, and the wrapper exits 128+SIGTERM (143)', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const slotDir = path.join(tmpRoot, 'slots');
  const aliveMarker = path.join(tmpRoot, 'alive');
  let join = null;
  try {
    // Deliberately NO SIGTERM handler -- the child must be killed BY the
    // signal (default disposition), the same shape a real `node --test`
    // child has (it never installs its own SIGTERM handler either), so the
    // wrapper's own child.on('exit') sees signal='SIGTERM', not a graceful
    // exit code. It stays alive on an OPEN STDIN HOLD instead of a timer, so
    // readiness (not a startup delay) is what the test waits for.
    const childScript = path.join(tmpRoot, 'sigterm-child.js');
    fs.writeFileSync(childScript, `
      require('fs').writeFileSync(${JSON.stringify(aliveMarker)}, 'alive');
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
    `);

    const wrapper = S.spawn(process.execPath, [
      S.BIN, '--slot-dir', slotDir, '--phase', 't8-signal', '--max', '1',
      '--', process.execPath, childScript,
    ], { cwd: tmpRoot, stdio: ['pipe', 'pipe', 'pipe'] });
    wrapper.stdout.resume();
    wrapper.stderr.resume();
    // Both terminal joins exist from the moment the wrapper does: 'exit' records the native
    // code/signal and 'close' is the real terminal event this case awaits before cleanup.
    join = S.joinChild(wrapper);

    await S.waitFor(() => fs.existsSync(aliveMarker), { label: 'the SIGTERM child reached its readiness marker' });

    wrapper.kill('SIGTERM');

    const closed = await join.close;
    assert.equal(join.state.error, null, `the wrapper failed to spawn: ${join.state.error && join.state.error.message}`);
    assert.equal(closed.code, 143, `wrapper must exit 128+SIGTERM(=${os.constants.signals.SIGTERM}); got code=${closed.code} signal=${closed.signal}`);
    assert.equal((await join.exit).code, 143, 'the recorded native exit code agrees with close');
  } finally {
    try { join?.child.stdin.end(); } catch { /* already closed */ }
    // Await the ACTUAL close, not just 'exit', before the private world is removed.
    try { await join?.close; } catch { /* the real assertion already ran */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});