'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const l2Suite = require('../parts/02-l2-suite');
const pr1Modules = require('../parts/03-r1-modules');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const LOGICAL_FINALIZATION_REASON = 'suite logical-owner finalization unverified';



test('logical publication: every non-literal-true callback result refuses publication and suite uncertainty merges without erasing existing evidence', async (t) => {
  // (a) Parameterized refusal: only the literal `true` proves the boundary.
  const refusalCases = [
    ['false', () => false],
    ['the string "true"', () => 'true'],
    ['the number 1', () => 1],
    ['a plain object', () => ({ ok: true })],
    ['undefined', () => undefined],
  ];
  for (const [label, refusal] of refusalCases) {
    const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
    const suite = pfakeTimers.controlledPublicationLauncher();
    const nativeAttempt = pfakeTimers.controlledNativePass();
    const snapshot = structuredClone(nativeAttempt);
    suite.launcher._runAttempt = async () => { suite.ops.push('attempt'); return nativeAttempt; };
    const result = await suite.launcher.runSuite({
      project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: 'f'.repeat(64) } }],
      finalizeSuite: () => { suite.ops.push('finalize'); return refusal(); },
    });
    assert.equal(result.verdict, 'INCONCLUSIVE', `${label}: an unverified boundary is never PASS`);
    const row = result.tests[0];
    assert.equal(row.verdict, 'INCONCLUSIVE', label);
    assert.equal(row.exitCode, 3, label);
    assert.equal(row.qualification.ok, false, label);
    assert.equal(row.qualification.reasons.includes(LOGICAL_FINALIZATION_REASON), true, label);
    assert.deepEqual(row.qualification.unverifiedAttempts, [], label);
    assert.deepEqual(row.attempts, [snapshot], label);
    assert.equal(row.attempts[0].verdict, 'PASS', label);
    assert.equal(row.attempts[0].exitCode, 0, label);
    assert.equal(suite.ops.filter((op) => op === 'finalize').length, 1, `${label}: the callback runs once`);
    assert.equal(suite.ops.includes('publish'), false, label);
    assert.deepEqual(suite.records, [], `${label}: no cache publication`);
    assert.deepEqual(pfakeTimers.readSuiteReceipt(world.resultPath).admissionFailure, pfakeTimers.logicalFinalizationEvidence(), `${label}: the normal branch pins the fixed safe evidence`);
  }

  // (b) A throwing callback is uncertainty, never the run's outcome: the completed
  // row is still receipted, and no callback error text may enter persisted evidence.
  const throwWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
  const throwSuite = pfakeTimers.controlledPublicationLauncher();
  const callbackSecret = 'logical-publication-callback-text-9c4f2b7d';
  throwSuite.launcher._runAttempt = async () => { throwSuite.ops.push('attempt'); return pfakeTimers.controlledNativePass(); };
  const thrownResult = await throwSuite.launcher.runSuite({
    project: 'ctm', rootDir: throwWorld.root, runRoot: throwWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: '1'.repeat(64) } }],
    finalizeSuite: () => { throwSuite.ops.push('finalize'); throw new Error(callbackSecret); },
  });
  assert.equal(thrownResult.verdict, 'INCONCLUSIVE', 'a callback throw is unverified uncertainty, never the run outcome');
  assert.equal(thrownResult.tests[0].verdict, 'INCONCLUSIVE');
  assert.equal(thrownResult.tests[0].exitCode, 3);
  assert.equal(thrownResult.tests[0].attempts[0].verdict, 'PASS');
  assert.deepEqual(throwSuite.records, []);
  const throwReceipt = pfakeTimers.readSuiteReceipt(throwWorld.resultPath);
  assert.equal(throwReceipt.verdict, 'INCONCLUSIVE');
  assert.deepEqual(throwReceipt.admissionFailure, pfakeTimers.logicalFinalizationEvidence());
  assert.equal(JSON.stringify(throwReceipt).includes(callbackSecret), false, 'no callback Error text may enter persisted evidence');

  // (c) An arbitrary thenable is never probed and never invoked: its `then` getter
  // and its `then` function both stay at zero calls.
  const thenWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
  const thenSuite = pfakeTimers.controlledPublicationLauncher();
  let thenGetterReads = 0;
  let thenCalls = 0;
  const thenable = { get then() { thenGetterReads += 1; return () => { thenCalls += 1; }; } };
  thenSuite.launcher._runAttempt = async () => { thenSuite.ops.push('attempt'); return pfakeTimers.controlledNativePass(); };
  const thenResult = await thenSuite.launcher.runSuite({
    project: 'ctm', rootDir: thenWorld.root, runRoot: thenWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: '2'.repeat(64) } }],
    finalizeSuite: () => { thenSuite.ops.push('finalize'); return thenable; },
  });
  assert.equal(thenGetterReads, 0, 'an arbitrary thenable is never probed');
  assert.equal(thenCalls, 0, 'an arbitrary thenable is never invoked');
  assert.equal(thenResult.verdict, 'INCONCLUSIVE', 'a thenable is not proof of the boundary');
  assert.equal(thenResult.tests[0].verdict, 'INCONCLUSIVE');
  assert.deepEqual(thenSuite.records, []);
  assert.deepEqual(pfakeTimers.readSuiteReceipt(thenWorld.resultPath).admissionFailure, pfakeTimers.logicalFinalizationEvidence());

  // (d) A GENUINE rejected Promise is observed (so it can never surface as an
  // unhandled rejection) but is never awaited for authority. The approved
  // observation path is the INTRINSIC Promise.prototype.then.call, which bypasses
  // an instance-level `then` -- so a private recording `then` assigned to that very
  // promise must record ZERO reads and ZERO calls. No global
  // 'unhandledRejection' listener is installed and nothing is swallowed here, so a
  // missed observation surfaces as a real unhandled rejection.
  const promiseWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
  const promiseSuite = pfakeTimers.controlledPublicationLauncher();
  const promiseNativeAttempt = pfakeTimers.controlledNativePass();
  const promiseSnapshot = structuredClone(promiseNativeAttempt);
  let callbackCreations = 0;
  let promiseThenGetterReads = 0;
  let promiseThenCalls = 0;
  promiseSuite.launcher._runAttempt = async () => { promiseSuite.ops.push('attempt'); return promiseNativeAttempt; };
  const promiseResult = await promiseSuite.launcher.runSuite({
    project: 'ctm', rootDir: promiseWorld.root, runRoot: promiseWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: '3'.repeat(64) } }],
    finalizeSuite: () => {
      promiseSuite.ops.push('finalize');
      callbackCreations += 1;
      const rejected = Promise.reject(new Error('a rejected promise is not boundary authority'));
      Object.defineProperty(rejected, 'then', {
        configurable: true,
        get() {
          promiseThenGetterReads += 1;
          return (...args) => { promiseThenCalls += 1; return Promise.prototype.then.apply(rejected, args); };
        },
      });
      return rejected;
    },
  });
  assert.equal(callbackCreations, 1, 'the callback ran once and created exactly one rejected promise');
  assert.equal(promiseThenGetterReads, 0, 'the intrinsic observation path never reads an instance then override');
  assert.equal(promiseThenCalls, 0, 'an instance then override is never invoked');
  assert.equal(promiseResult.verdict, 'INCONCLUSIVE', 'a rejected Promise never proves the boundary');
  assert.equal(promiseResult.tests[0].verdict, 'INCONCLUSIVE');
  assert.equal(promiseResult.tests[0].exitCode, 3);
  assert.deepEqual(promiseResult.tests[0].attempts, [promiseSnapshot], 'the native facts are unchanged');
  assert.deepEqual(promiseSuite.records, []);
  assert.deepEqual(pfakeTimers.readSuiteReceipt(promiseWorld.resultPath).admissionFailure, pfakeTimers.logicalFinalizationEvidence());

  // (e) The refusal loop is only meaningful next to the positive: the same
  // controlled suite publishes normally on the literal `true`.
  const literalWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
  const literalSuite = pfakeTimers.controlledPublicationLauncher();
  literalSuite.launcher._runAttempt = async () => { literalSuite.ops.push('attempt'); return pfakeTimers.controlledNativePass(); };
  const literalResult = await literalSuite.launcher.runSuite({
    project: 'ctm', rootDir: literalWorld.root, runRoot: literalWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: '4'.repeat(64) } }],
    finalizeSuite: () => { literalSuite.ops.push('finalize'); return true; },
  });
  assert.equal(literalResult.verdict, 'PASS');
  assert.equal(literalResult.tests[0].qualification, undefined);
  assert.equal(literalSuite.records.length, 1);
  assert.equal(pfakeTimers.readSuiteReceipt(literalWorld.resultPath).admissionFailure, undefined, 'a literal true carries no uncertainty evidence');

  // (f) An existing row qualification is MERGED, never replaced: a bundle row that
  // already carries cleanup uncertainty keeps its reasons, its attempt attribution
  // and its unfinished membership, while a genuine member FAIL still wins.
  const bundleWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js']);
  const bundleSuite = pfakeTimers.controlledPublicationLauncher();
  bundleSuite.launcher._waitForStarvedRerun = async () => assert.fail('an unverified suite must not wait for a starved rerun');
  bundleSuite.launcher._runAttempt = async () => ({
    attempt: 1, verdict: null, bundlePlanValid: true, bundleMembers: [
      { name: 'tests/a.test.js', ok: true, blockText: 'native pass block', failed: [] },
      { name: 'tests/b.test.js', ok: false, blockText: 'native failure block', failed: [{ test: 'native assertion' }] },
    ], cleanup: undefined, starved: true, records: [], skips: [], failed: [], quarantined: [], exitCode: 1,
  });
  const bundleResult = await bundleSuite.launcher.runSuite({
    project: 'ctm', rootDir: bundleWorld.root, runRoot: bundleWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'bundle', bundle: { id: 'logical-publication', files: ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'] } }],
    finalizeSuite: () => { bundleSuite.ops.push('finalize'); return false; },
  });
  assert.equal(bundleSuite.ops.filter((op) => op === 'finalize').length, 1);
  assert.deepEqual(bundleResult.tests.map((row) => row.verdict), ['INCONCLUSIVE', 'FAIL', 'INCONCLUSIVE']);
  for (const row of [bundleResult.tests[0], bundleResult.tests[2]]) {
    assert.equal(row.qualification.ok, false);
    assert.deepEqual(row.qualification.unverifiedAttempts, [1], 'existing attempt attribution survives the merge');
    assert.deepEqual(row.qualification.unfinishedMembers, ['tests/c.test.js'], 'bundle membership metadata survives the merge');
    assert.equal(row.qualification.reasons.includes('cleanup proof unverified for attempt 1: requires terminal fixture and lease success'), true, 'the existing reason survives');
    assert.equal(row.qualification.reasons.filter((reason) => reason === LOGICAL_FINALIZATION_REASON).length, 1, 'the suite reason is merged in exactly once');
    assert.equal(row.attempts.length, 1);
  }
  assert.equal(bundleResult.tests[1].verdict, 'FAIL', 'a genuine native failure wins over suite uncertainty');
  assert.equal(bundleResult.tests[1].exitCode, 1);
  assert.equal(bundleResult.verdict, 'FAIL');
  assert.deepEqual(pfakeTimers.readSuiteReceipt(bundleWorld.resultPath).admissionFailure, pfakeTimers.logicalFinalizationEvidence(),
    'a failing suite still records the unverified suite boundary as fixed safe evidence');

  // (g) CACHED rows and their source metadata stay CACHED and unchanged, but a
  // cache-only suite proves no logical owner, so it is never PASS.
  const cachedWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/cached.test.js']);
  const cachedSource = pr1Modules.writeSyntheticCacheSource(cachedWorld.root, {
    file: 'tests/cached.test.js', digest: 'd'.repeat(64), tree: S.LOGICAL_PUBLICATION_TREE,
  });
  const cachedLookups = [];
  const cachedSuite = pfakeTimers.controlledPublicationLauncher({
    cacheLookup: pr1Modules.ownedCacheLookup(cachedLookups, cachedSource, {
      file: 'tests/cached.test.js', digest: 'd'.repeat(64), tree: S.LOGICAL_PUBLICATION_TREE,
    }),
  });
  cachedSuite.launcher._runAttempt = async () => assert.fail('a cache hit must never execute a native attempt');
  const cachedResult = await cachedSuite.launcher.runSuite({
    project: 'ctm', rootDir: cachedWorld.root, runRoot: cachedWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/cached.test.js', cache: { eligible: true, digest: 'd'.repeat(64) } }],
    finalizeSuite: () => { cachedSuite.ops.push('finalize'); return false; },
  });
  const cachedRow = cachedResult.tests[0];
  // The hit must be OWNED by this run -- a labeled file-scope
  // snapshot under the run's own evidence root, with provenance pointing at the
  // producer (which may already be gone), never at the producer path itself.
  assert.equal(cachedLookups.length, 1, 'the launcher consults the cache once per file');
  assert.equal(cachedLookups[0].digest, 'd'.repeat(64));
  assert.equal(cachedLookups[0].options.evidenceRoot, cachedWorld.runRoot, 'the launcher asks for evidence in its own run root');
  assert.equal(cachedLookups[0].options.consumerReceiptPath, cachedWorld.resultPath, 'and names the receipt that declares it');
  assert.equal(cachedRow.verdict, 'CACHED', 'a cached row is never re-judged by suite uncertainty');
  assert.equal(fs.realpathSync(cachedRow.source).startsWith(fs.realpathSync(cachedWorld.runRoot) + path.sep), true,
    'the CACHED row points at the snapshot this run owns');
  assert.notEqual(cachedRow.source, cachedSource.receiptPath, 'never at a producer path that may already be gone');
  assert.equal(cachedRow.qualification, undefined, 'a cached row gains no suite qualification');
  assert.equal(cachedRow.attempts[0].verdict, 'CACHED');
  assert.equal(cachedRow.attempts[0].source, cachedRow.source);
  const cachedSnapshot = JSON.parse(fs.readFileSync(cachedRow.source, 'utf8'));
  assert.equal(cachedSnapshot.lane, 'cache-source-file-snapshot');
  assert.equal(cachedSnapshot.cacheEvidence.kind, 'first-attempt-source-file-snapshot');
  assert.equal(cachedSnapshot.cacheEvidence.inputDigest, 'd'.repeat(64));
  assert.equal(cachedSnapshot.cacheEvidence.sourceReceiptPath, cachedSource.receiptPath, 'provenance points at the original producer');
  assert.equal(cachedSnapshot.cacheEvidence.consumerReceiptPath, cachedWorld.resultPath);
  assert.equal(cachedSnapshot.tests.length, 1, 'the snapshot is file-scope');
  assert.equal(cachedResult.verdict, 'INCONCLUSIVE', 'a suite with no executed row never proves its logical owner');
  assert.equal(cachedSuite.ops.filter((op) => op === 'finalize').length, 1);
  const cachedReceipt = pfakeTimers.readSuiteReceipt(cachedWorld.resultPath);
  assert.equal(cachedReceipt.verdict, 'INCONCLUSIVE');
  assert.deepEqual(cachedReceipt.admissionFailure, pfakeTimers.logicalFinalizationEvidence(), 'the cache-only branch pins the fixed safe evidence');
  assert.equal(cachedReceipt.cachedCount, 1);
  assert.equal(cachedReceipt.tests[0].verdict, 'CACHED');
  assert.equal(cachedReceipt.tests[0].source, cachedRow.source);
  assert.equal(cachedReceipt.cacheEvidenceRoot, cachedWorld.runRoot, 'the saved receipt declares the evidence root it owns');
});

// The zero-completed-row shape: the operation itself is rejected and NOTHING ran
// to completion, so no row exists to derive a verdict from. The OLD partial
// verdict (FAIL) is unchanged whenever the new boundary is absent or verified;
// only the new, explicitly unverified boundary reaches no verdict at all.
test('logical publication: a zero-completed rejected operation is inconclusive only when the new boundary is unverified', async (t) => {
  const capture = pfakeTimers.captureProcessOutput();
  t.after(() => { capture.restore(); });
  const frozenError = pfakeTimers.admissionTimeoutError();
  Object.freeze(frozenError);
  const runRejectedSuite = async (finalizeSuite) => {
    const world = pfakeTimers.logicalPublicationWorld(t, ['tests/rejected.test.js']);
    const suite = pfakeTimers.controlledPublicationLauncher();
    suite.launcher.scheduler.acquire = async () => { suite.ops.push('reject'); throw frozenError; };
    const realRunAttempt = S.LogicalPublicationLauncher.prototype._runAttempt.bind(suite.launcher);
    suite.launcher._runAttempt = async (options) => { suite.ops.push('attempt'); return realRunAttempt(options); };
    const thrown = await suite.launcher.runSuite({
      project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/rejected.test.js', cache: { eligible: true, digest: '5'.repeat(64) } }],
      ...(finalizeSuite ? { finalizeSuite } : {}),
    }).then(() => null, (error) => error);
    return { world, suite, thrown };
  };

  // (a) Present and unverified: no fabricated rows or phases, the original frozen
  // operation Error keeps its identity, and the partial receipt is INCONCLUSIVE
  // with its PRIMARY admission evidence preserved unchanged.
  const unverifiedOps = [];
  const unverified = await runRejectedSuite(() => { unverifiedOps.push('finalize'); return false; });
  assert.equal(unverifiedOps.length, 1, 'the callback runs exactly once for a zero-completed suite');
  assert.equal(unverified.thrown, frozenError, 'the original operation Error keeps its exact identity');
  assert.equal(Object.isFrozen(unverified.thrown), true);
  assert.equal(unverified.thrown.receipt, undefined);
  assert.equal(capture.text().includes(`[test-result] ${unverified.world.resultPath}`), true, 'the frozen error still gets the persisted reference');
  assert.equal(unverified.suite.ops.filter((op) => op === 'retry').length, 1, 'one global reconciliation, no post-publication retry');
  assert.equal(unverified.suite.ops.includes('publish'), false);
  assert.deepEqual(unverified.suite.records, []);
  const unverifiedReceipt = pfakeTimers.readSuiteReceipt(unverified.world.resultPath);
  assert.deepEqual(unverifiedReceipt.tests, [], 'a zero-completed suite never fabricates a test row');
  assert.deepEqual(unverifiedReceipt.phases, [], 'a zero-completed suite never fabricates a phase');
  assert.equal(unverifiedReceipt.verdict, 'INCONCLUSIVE', 'an unverified boundary reaches no verdict');
  assert.deepEqual(unverifiedReceipt.admissionFailure, { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', message: frozenError.message, details: null },
    'the PRIMARY admission evidence is preserved unchanged');
  assert.deepEqual(unverifiedReceipt.neverStarted, ['tests/rejected.test.js']);
  assert.deepEqual(unverifiedReceipt.startedIncomplete, []);

  // (b) No callback at all: the old partial verdict is exactly what it was.
  const absent = await runRejectedSuite(null);
  assert.equal(absent.thrown, frozenError);
  const absentReceipt = pfakeTimers.readSuiteReceipt(absent.world.resultPath);
  assert.equal(absentReceipt.verdict, 'FAIL', 'an absent callback keeps the old partial verdict');
  assert.deepEqual(absentReceipt.tests, []);
  assert.deepEqual(absentReceipt.admissionFailure, { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', message: frozenError.message, details: null });

  // (c) A successful (literal true) callback: still the old partial verdict, not
  // uncertainty -- a verified zero-completed suite is judged exactly as before.
  const verifiedOps = [];
  const verified = await runRejectedSuite(() => { verifiedOps.push('finalize'); return true; });
  assert.equal(verifiedOps.length, 1);
  assert.equal(verified.thrown, frozenError);
  const verifiedReceipt = pfakeTimers.readSuiteReceipt(verified.world.resultPath);
  assert.equal(verifiedReceipt.verdict, 'FAIL', 'a verified zero-completed suite keeps the old partial verdict');
  assert.deepEqual(verifiedReceipt.tests, []);
  assert.deepEqual(verifiedReceipt.admissionFailure, { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', message: frozenError.message, details: null });
});

// A LATER synchronous dispatch failure (the .map() that starts the tasks) used to
// escape runSuite before Promise.allSettled, so the work already in flight was never
// joined and the boundary never ran. The join must happen BEFORE the boundary and
// before the throw.
test('logical publication: a later synchronous task-setup throw joins earlier held native work before the boundary', async (t) => {
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a-held.test.js', 'tests/z-setup.test.js']);
  const suite = pfakeTimers.controlledPublicationLauncher();
  const ops = suite.ops;
  const nativeAttempt = pfakeTimers.controlledNativePass();
  const nativeSnapshot = structuredClone(nativeAttempt);
  let releaseHeld;
  const heldRelease = new Promise((resolve) => { releaseHeld = resolve; });
  let firstStarted = false;
  let setupReads = 0;
  let setupThrows = 0;
  const setupError = new Error('controlled later task-setup failure');
  Object.freeze(setupError);
  suite.launcher._runAttempt = async () => {
    firstStarted = true;
    ops.push('attempt-started');
    await heldRelease;
    ops.push('attempt-settled');
    return nativeAttempt;
  };
  // The SECOND spec is a real object whose `.bundle` getter is a no-op on the
  // presort pass (orderFilesLongestFirst reads `.bundle` for every spec before any
  // task is dispatched) and throws exactly ONCE on the dispatch pass, after the
  // first file's native attempt has really started. Later reads (artifact metadata)
  // return false, so a second getter throw can never mask the primary.
  const laterSpec = {
    file: 'tests/z-setup.test.js',
    get bundle() {
      setupReads += 1;
      if (!firstStarted) return false;
      if (setupThrows > 0) return false;
      setupThrows += 1;
      throw setupError;
    },
  };
  let finalizeCount = 0;
  let heldCompletedWhenFinalized = null;
  const state = { settled: false, fulfilled: false, thrown: undefined };
  const suitePromise = suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: ['tests/a-held.test.js', laterSpec],
    finalizeSuite: () => { finalizeCount += 1; heldCompletedWhenFinalized = ops.includes('attempt-settled'); return true; },
  }).then((value) => { state.settled = true; state.fulfilled = true; return value; },
    (error) => { state.settled = true; state.fulfilled = false; state.thrown = error; return null; });
  try {
    // Bounded yields only (microtask drains plus two immediate turns) so "not settled
    // yet" cannot be an artefact of nothing having had a chance to run. No sleeps and
    // no wall-clock assertion anywhere in this case.
    for (let drain = 0; drain < 8; drain += 1) await Promise.resolve();
    for (let turn = 0; turn < 2; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(state.settled, false, 'the suite must not settle while earlier native work is still held');
    assert.equal(finalizeCount, 0, 'the boundary must not run while earlier native work is still held');
    assert.equal(ops.includes('attempt-settled'), false, 'the held native work really is still in flight');
  } finally {
    releaseHeld();
    await suitePromise;
  }
  assert.equal(state.settled, true);
  assert.equal(state.fulfilled, false, 'the later setup throw rejects the suite, it never returns a receipt');
  assert.equal(state.thrown, setupError, 'the exact setup Error is retained, never replaced by a secondary failure');
  assert.equal(Object.isFrozen(state.thrown), true);
  assert.equal(setupThrows, 1, 'the setup getter throws exactly once');
  // Read on the presort pass (returned false, so nothing threw before dispatch) and
  // again at dispatch; every later read returns false by construction, so an
  // artifact-metadata access can never rethrow over the primary.
  assert.equal(setupReads >= 2, true, 'the getter was read before dispatch and once more at dispatch');
  assert.equal(finalizeCount, 1, 'the boundary runs exactly once, after the held work was joined');
  assert.equal(heldCompletedWhenFinalized, true, 'the held native work really completed before the boundary ran');
  assert.equal(ops.filter((op) => op === 'retry').length, 1, 'one common reconciliation call per path');
  assert.ok(ops.indexOf('retry') > ops.indexOf('attempt-settled'), 'the reconciliation runs after the held work settled');
  const receipt = pfakeTimers.readSuiteReceipt(world.resultPath);
  assert.equal(receipt.verdict, 'FAIL', 'the old partial verdict for this abort is unchanged');
  assert.deepEqual(receipt.tests.map((row) => row.file), ['tests/a-held.test.js'],
    'the held completed row is retained and the never-started second file is never fabricated');
  assert.deepEqual(receipt.tests[0].attempts, [nativeSnapshot], 'the held native attempt fact is untouched');
  assert.equal(receipt.tests[0].attempts[0].verdict, 'PASS');
  pfakeTimers.assertNativePhases(receipt, ['tests/a-held.test.js']);
});

// The reconciliation call is on the common boundary path, so its OWN failure must
// be contained: it can never replace a primary operation error, and with no primary
// error it becomes the primary harness failure instead of a silent success.
test('logical publication: a throwing scheduler reconciliation never replaces the primary operation error', async (t) => {
  const capture = pfakeTimers.captureProcessOutput();
  t.after(() => { capture.restore(); });
  const cleanupError = new Error('controlled secondary reconciliation failure');
  const cleanupSecret = cleanupError.message;
  const callbackSecret = 'logical-publication-callback-raw-text-7b1c';

  // (a) A primary operation error exists: it keeps its exact identity and its own
  // primary metadata even though reconciliation throws a different cleanup Error,
  // and the boundary still runs exactly once.
  const primaryWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/rejected.test.js']);
  const primaryError = pfakeTimers.admissionTimeoutError();
  Object.freeze(primaryError);
  const primarySuite = pfakeTimers.controlledPublicationLauncher();
  primarySuite.launcher.scheduler.acquire = async () => { primarySuite.ops.push('reject'); throw primaryError; };
  primarySuite.launcher.scheduler.retryFailedAdmissions = () => { primarySuite.ops.push('retry'); throw cleanupError; };
  const primaryRunAttempt = S.LogicalPublicationLauncher.prototype._runAttempt.bind(primarySuite.launcher);
  primarySuite.launcher._runAttempt = async (options) => { primarySuite.ops.push('attempt'); return primaryRunAttempt(options); };
  let primaryFinalizes = 0;
  const primaryThrown = await primarySuite.launcher.runSuite({
    project: 'ctm', rootDir: primaryWorld.root, runRoot: primaryWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/rejected.test.js' }],
    finalizeSuite: () => { primaryFinalizes += 1; throw new Error(callbackSecret); },
  }).then(() => null, (error) => error);
  assert.equal(primaryThrown, primaryError, 'the primary operation error keeps its exact identity');
  assert.equal(Object.isFrozen(primaryThrown), true);
  assert.equal(primaryThrown.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT', 'its primary metadata is retained');
  assert.equal(primaryThrown.receipt, undefined);
  assert.equal(capture.text().includes(`[test-result] ${primaryWorld.resultPath}`), true);
  assert.equal(primaryFinalizes, 1, 'the boundary still runs exactly once');
  assert.equal(primarySuite.ops.filter((op) => op === 'retry').length, 1, 'one common reconciliation call per path');
  const primaryReceipt = pfakeTimers.readSuiteReceipt(primaryWorld.resultPath);
  assert.deepEqual(primaryReceipt.tests, [], 'no row is fabricated for a suite that never completed one');
  assert.deepEqual(primaryReceipt.admissionFailure, { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', message: primaryError.message, details: null },
    'the primary admission evidence is preserved over the secondary cleanup failure');
  assert.equal(JSON.stringify(primaryReceipt).includes(cleanupSecret), false, 'the secondary cleanup Error is never serialised over the primary');
  assert.equal(JSON.stringify(primaryReceipt).includes(callbackSecret), false, 'the callback raw error is never serialised over the primary');

  // (b) No primary operation error at all: every native file PASSes and the
  // reconciliation throw becomes the primary harness failure, while the boundary
  // still runs once BEFORE the write and returns false.
  const cleanWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/clean.test.js']);
  const cleanError = new Error('controlled reconciliation failure with no primary operation error');
  cleanError.code = 'TEST_HARNESS_RECONCILE_FAILED';
  const cleanSuite = pfakeTimers.controlledPublicationLauncher();
  cleanSuite.launcher.scheduler.retryFailedAdmissions = () => { cleanSuite.ops.push('retry'); throw cleanError; };
  const cleanNativeAttempt = pfakeTimers.controlledNativePass();
  const cleanSnapshot = structuredClone(cleanNativeAttempt);
  cleanSuite.launcher._runAttempt = async () => { cleanSuite.ops.push('attempt'); return cleanNativeAttempt; };
  let cleanFinalizes = 0;
  let receiptExistedAtCallback = null;
  const cleanThrown = await cleanSuite.launcher.runSuite({
    project: 'ctm', rootDir: cleanWorld.root, runRoot: cleanWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/clean.test.js', cache: { eligible: true, digest: '6'.repeat(64) } }],
    finalizeSuite: () => {
      cleanFinalizes += 1;
      cleanSuite.ops.push('finalize');
      receiptExistedAtCallback = fs.existsSync(cleanWorld.resultPath);
      return false;
    },
  }).then(() => null, (error) => error);
  assert.equal(cleanFinalizes, 1);
  assert.equal(receiptExistedAtCallback, false, 'the boundary runs before the partial receipt is written');
  assert.equal(cleanSuite.ops.filter((op) => op === 'retry').length, 1);
  assert.ok(cleanSuite.ops.indexOf('retry') < cleanSuite.ops.indexOf('finalize'), 'the one reconciliation call precedes the boundary');
  assert.equal(cleanThrown, cleanError, 'with no primary operation error, the reconciliation Error is the primary harness failure');
  const cleanReceipt = pfakeTimers.readSuiteReceipt(cleanWorld.resultPath);
  assert.deepEqual(cleanReceipt.harnessFailure, { code: 'TEST_HARNESS_RECONCILE_FAILED', message: cleanError.message },
    'the reconciliation Error is recorded as the primary harness failure');
  assert.deepEqual(cleanReceipt.admissionFailure, pfakeTimers.logicalFinalizationEvidence(), 'the fixed secondary evidence accompanies it');
  assert.equal(cleanReceipt.verdict, 'INCONCLUSIVE');
  assert.deepEqual(cleanReceipt.tests.map((row) => row.file), ['tests/clean.test.js']);
  assert.equal(cleanReceipt.tests[0].verdict, 'INCONCLUSIVE');
  assert.equal(cleanReceipt.tests[0].exitCode, 3);
  assert.deepEqual(cleanReceipt.tests[0].attempts, [cleanSnapshot]);
  pfakeTimers.assertNativePhases(cleanReceipt, ['tests/clean.test.js']);
  assert.equal(cleanSuite.ops.includes('publish'), false, 'nothing green is published from an unverified suite');
  assert.deepEqual(cleanSuite.records, []);
});

// A failure BEFORE the common boundary is reached: the provided callback must not
// run, the scheduler's pre-boundary fallback is attempted exactly once, and the
// original thrown value survives EXACTLY -- including a frozen Error, the literal
// number 0, and literal undefined (never confused with a fulfilled undefined).
test('logical publication: a pre-boundary setup throw keeps its exact thrown value and skips the boundary', async (t) => {
  const thrownCases = [
    ['a frozen Error', Object.freeze(new Error('controlled pre-boundary setup failure')), (value) => {
      assert.equal(value instanceof Error, true);
      assert.equal(Object.isFrozen(value), true);
    }],
    ['the literal number 0', 0, (value) => { assert.equal(value, 0); }],
    ['literal undefined', undefined, (value) => { assert.equal(value, undefined); }],
  ];
  for (const [label, thrownValue, checkValue] of thrownCases) {
    const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
    const suite = pfakeTimers.controlledPublicationLauncher();
    const secondaryError = new Error(`controlled pre-boundary fallback failure (${label})`);
    let retries = 0;
    suite.launcher.scheduler.retryFailedAdmissions = () => { retries += 1; throw secondaryError; };
    let attempts = 0;
    suite.launcher._runAttempt = async () => { attempts += 1; return pfakeTimers.controlledNativePass(); };
    // The throw is injected at the launcher's OWN first fallible step -- the exact
    // runRoot mkdir, before any task is dispatched. Every other path stays real.
    const realFsImpl = suite.launcher.fsImpl;
    suite.launcher.fsImpl = {
      ...realFsImpl,
      mkdirSync(target, ...rest) {
        if (target === world.runRoot) throw thrownValue;
        return realFsImpl.mkdirSync(target, ...rest);
      },
    };
    let finalizes = 0;
    const state = { settled: false, fulfilled: false, thrown: undefined };
    const suitePromise = suite.launcher.runSuite({
      project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/a.test.js' }],
      finalizeSuite: () => { finalizes += 1; return true; },
    }).then((value) => { state.settled = true; state.fulfilled = true; return value; },
      (error) => { state.settled = true; state.fulfilled = false; state.thrown = error; return null; });
    await suitePromise;
    assert.equal(state.settled, true, label);
    assert.equal(state.fulfilled, false, `${label}: a pre-boundary throw must reject, never fulfil`);
    assert.equal(state.thrown, thrownValue, `${label}: the exact thrown value is retained`);
    checkValue(state.thrown);
    assert.equal(finalizes, 0, `${label}: the provided callback never runs because the common boundary was never reached`);
    assert.equal(retries, 1, `${label}: the scheduler fallback is attempted exactly once`);
    assert.equal(attempts, 0, `${label}: no workload is dispatched`);
    assert.equal(suite.ops.includes('publish'), false, label);
    assert.deepEqual(suite.records, [], label);
    assert.equal(fs.existsSync(world.resultPath), false, `${label}: no receipt is written`);
  }
});

// The no-callback path is the intentional GLOBAL ordering contract: one
// reconciliation call at the boundary, BEFORE the cache sink, and none afterwards.
test('logical publication: a missing callback keeps native outcomes and reconciles pending admissions before publication', async (t) => {
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
  const suite = pfakeTimers.controlledPublicationLauncher();
  const nativeAttempt = pfakeTimers.controlledNativePass();
  const nativeSnapshot = structuredClone(nativeAttempt);
  suite.launcher._runAttempt = async () => { suite.ops.push('attempt'); return nativeAttempt; };
  const result = await suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: '7'.repeat(64) } }],
  });
  assert.deepEqual(suite.ops, ['attempt', 'retry', 'publish'],
    'one native completion, then ONE reconciliation, then the cache sink -- never a post-publication retry');
  assert.equal(result.verdict, 'PASS');
  const row = result.tests[0];
  assert.equal(row.verdict, 'PASS');
  assert.equal(row.exitCode, 0);
  assert.equal(row.qualification, undefined, 'a missing callback adds no qualification');
  assert.deepEqual(row.attempts, [nativeSnapshot]);
  assert.equal(suite.records.length, 1, 'cache eligibility is unchanged without a callback');
  assert.equal(suite.records[0][0], '7'.repeat(64));
  assert.equal(suite.records[0][1].verdict, 'PASS');
  assert.equal(suite.records[0][1].receiptPath, world.resultPath);
  const receipt = pfakeTimers.readSuiteReceipt(world.resultPath);
  assert.equal(receipt.verdict, 'PASS');
  assert.equal(receipt.admissionFailure, undefined, 'a missing callback invents no uncertainty evidence');
  assert.equal(receipt.tests[0].qualification, undefined);
  assert.equal(receipt.tests[0].verdict, 'PASS');
  assert.deepEqual(receipt.tests[0].attempts, [nativeSnapshot]);
  pfakeTimers.assertNativePhases(receipt, ['tests/a.test.js']);
});

// ---------------------------------------------------------------------------
// Three bounded cases at the publication boundary. Each case is
// independent of the other two and pins a contract the current source does not yet
// satisfy; no feature or matrix expansion beyond these three signals:
//   gap 1 -- a spec whose `.bundle` getter throws PERSISTENTLY (the same frozen
//            primary, on every read after the first native work started) must not
//            let the receipt's own neverStarted evidence re-evaluate that getter,
//            mask the primary or discard the receipt;
//   gap 2 -- a GENUINE rejected Promise created in another realm is still a genuine
//            promise rejection, and `instanceof Promise` is false for it, so the
//            intrinsic observation must recognise it and never leave it unhandled;
//   gap 3 -- `finalizeSuite: null` is a SUPPLIED option, not an absent callback: the
//            frozen compatibility contract covers only a missing or `undefined` one.
// ---------------------------------------------------------------------------
test('logical publication: a persistently throwing later spec getter never masks the frozen primary or discards the receipt', async (t) => {
  const capture = pfakeTimers.captureProcessOutput();
  t.after(() => { capture.restore(); });
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a-held.test.js', 'tests/z-persistent.test.js']);
  const suite = pfakeTimers.controlledPublicationLauncher();
  const ops = suite.ops;
  const nativeAttempt = pfakeTimers.controlledNativePass();
  const nativeSnapshot = structuredClone(nativeAttempt);
  const setupError = new Error('controlled persistent later task-setup failure');
  Object.freeze(setupError);
  let releaseHeld;
  const heldRelease = new Promise((resolve) => { releaseHeld = resolve; });
  let firstStarted = false;
  let setupReads = 0;
  let setupThrows = 0;
  suite.launcher._runAttempt = async () => {
    firstStarted = true;
    ops.push('attempt-started');
    await heldRelease;
    ops.push('attempt-settled');
    return nativeAttempt;
  };
  // Persistently hostile metadata: the presort read (before any native work starts)
  // is a no-op, and EVERY later read throws the SAME frozen primary Error. Nothing in
  // the launcher may re-evaluate this getter to discover the spec's own identity --
  // the spec name a receipt needs has to be captured while dispatching, not re-read.
  const laterSpec = {
    file: 'tests/z-persistent.test.js',
    get bundle() {
      setupReads += 1;
      if (!firstStarted) return false;
      setupThrows += 1;
      throw setupError;
    },
  };
  let finalizeCount = 0;
  let heldCompletedWhenFinalized = null;
  const state = { settled: false, fulfilled: false, thrown: undefined };
  const suitePromise = suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: ['tests/a-held.test.js', laterSpec],
    finalizeSuite: () => { finalizeCount += 1; ops.push('finalize'); heldCompletedWhenFinalized = ops.includes('attempt-settled'); return true; },
  }).then((value) => { state.settled = true; state.fulfilled = true; return value; },
    (error) => { state.settled = true; state.fulfilled = false; state.thrown = error; return null; });
  try {
    // Bounded yields only (microtask drains plus two immediate turns): "not settled
    // yet" must not be an artefact of nothing having had a chance to run.
    for (let drain = 0; drain < 8; drain += 1) await Promise.resolve();
    for (let turn = 0; turn < 2; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(state.settled, false, 'the suite must not settle while the earlier held work is still in flight');
    assert.equal(finalizeCount, 0, 'the boundary must not run while earlier native work is still held');
    assert.equal(ops.includes('attempt-settled'), false, 'the held native work really is still in flight');
    assert.equal(setupThrows, 1, 'the later spec getter really threw once, at dispatch');
  } finally {
    releaseHeld();
    await suitePromise;
  }
  assert.equal(state.settled, true);
  assert.equal(state.fulfilled, false, 'the later setup throw rejects the suite, it never returns a receipt');
  assert.equal(state.thrown, setupError, 'the exact frozen primary Error keeps its identity');
  assert.equal(Object.isFrozen(state.thrown), true);
  assert.equal(finalizeCount, 1, 'the boundary runs exactly once, after the held work was joined');
  assert.equal(heldCompletedWhenFinalized, true, 'the held native work really completed before the boundary ran');
  assert.ok(ops.indexOf('finalize') > ops.indexOf('attempt-settled'), 'the boundary ran after the earlier sibling joined');
  assert.equal(ops.filter((op) => op === 'retry').length, 1, 'one common reconciliation call per path');
  assert.equal(ops.includes('publish'), false);
  assert.deepEqual(suite.records, []);
  // The primary failure still owns a durable receipt: an unreadable spec getter is
  // metadata the receipt must describe truthfully, never a reason to drop it.
  const receiptPath = world.resultPath;
  assert.equal(fs.existsSync(receiptPath), true, 'the failed-operation receipt is still persisted, never discarded');
  assert.equal(capture.text().includes(`[test-result] ${receiptPath}`), true, 'the frozen primary still emits the persisted test-result reference');
  const receipt = pfakeTimers.readSuiteReceipt(receiptPath);
  assert.equal(receipt.verdict, 'FAIL', 'the old partial verdict for this abort is unchanged');
  assert.deepEqual(receipt.tests.map((row) => row.file), ['tests/a-held.test.js'], 'the held completed row is retained');
  assert.deepEqual(receipt.tests[0].attempts, [nativeSnapshot], 'the held native attempt fact is untouched');
  assert.equal(receipt.tests[0].attempts[0].verdict, 'PASS');
  assert.deepEqual(receipt.startedIncomplete, [], 'nothing that started is left incomplete');
  assert.deepEqual(receipt.neverStarted, ['tests/z-persistent.test.js'],
    'the never-started file is named from its dispatch identity, never by re-reading the hostile getter');
  assert.deepEqual(receipt.harnessFailure, { code: 'TEST_HARNESS_ERROR', message: setupError.message });
  pfakeTimers.assertNativePhases(receipt, ['tests/a-held.test.js']);
  assert.equal(setupThrows, 1, 'the hostile getter is evaluated at most once per spec, never re-read for receipt metadata');
});

test('logical publication: a cross-realm rejected Promise callback is observed intrinsically, never probed or left unhandled', async (t) => {
  // Safe LOCAL instrumentation only: no production/global rejection handler is added
  // by the launcher, and this listener exists for exactly the duration of this case.
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.removeListener('unhandledRejection', onUnhandled); });

  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
  const suite = pfakeTimers.controlledPublicationLauncher();
  const nativeAttempt = pfakeTimers.controlledNativePass();
  const nativeSnapshot = structuredClone(nativeAttempt);
  let callbackCreations = 0;
  let crossRealmInstanceOfPromise = null;
  let constructorGetterReads = 0;
  let thenGetterReads = 0;
  let thenCalls = 0;
  suite.launcher._runAttempt = async () => { suite.ops.push('attempt'); return nativeAttempt; };
  const result = await suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: '8'.repeat(64) } }],
    finalizeSuite: () => {
      suite.ops.push('finalize');
      callbackCreations += 1;
      // A GENUINE rejection from another realm's Promise constructor. The fixture
      // self-check is recorded, never asserted, inside the callback: a throw here
      // would be swallowed as suite uncertainty instead of failing this case.
      const crossRealm = vm.runInNewContext('Promise.reject(new Error("cross-realm rejection"))');
      crossRealmInstanceOfPromise = crossRealm instanceof Promise;
      // Witness for the MANDATED intrinsic observation: Promise.prototype.then reads
      // `constructor` (its SpeciesConstructor step) on the receiver, so this getter
      // records that the intrinsic path really ran on this promise -- independently of
      // how the fix obtains the function reference, and without the fixture ever being
      // inspected through its own `then`.
      Object.defineProperty(crossRealm, 'constructor', {
        configurable: true,
        get() { constructorGetterReads += 1; return Promise; },
      });
      // An instance-level `then` override must stay at zero reads and zero calls.
      Object.defineProperty(crossRealm, 'then', {
        configurable: true,
        get() {
          thenGetterReads += 1;
          return (...args) => { thenCalls += 1; return Promise.prototype.then.apply(crossRealm, args); };
        },
      });
      return crossRealm;
    },
  });
  // Drain microtasks plus two immediate turns: an unhandled rejection is reported on
  // a later turn than its creation, so one tick is not an observation window.
  for (let drain = 0; drain < 8; drain += 1) await Promise.resolve();
  for (let turn = 0; turn < 2; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(crossRealmInstanceOfPromise, false, 'the fixture really is a cross-realm promise: instanceof Promise is false for it');
  assert.equal(constructorGetterReads >= 1, true, 'the genuine cross-realm promise is observed through the intrinsic Promise.prototype.then');
  assert.deepEqual(unhandled, [], 'a genuine cross-realm rejection is observed by the launcher, never left unhandled');
  assert.equal(callbackCreations, 1, 'the callback ran exactly once');
  assert.equal(thenGetterReads, 0, 'the intrinsic observation path never reads an instance then override');
  assert.equal(thenCalls, 0, 'an instance then override is never invoked');
  assert.equal(result.verdict, 'INCONCLUSIVE', 'a rejected Promise never proves the boundary');
  assert.equal(result.tests[0].verdict, 'INCONCLUSIVE');
  assert.equal(result.tests[0].exitCode, 3);
  assert.equal(result.tests[0].qualification.ok, false);
  assert.deepEqual(result.tests[0].attempts, [nativeSnapshot], 'the native facts are unchanged');
  assert.equal(suite.ops.includes('publish'), false, 'an unverified suite publishes no pending cache record');
  assert.deepEqual(suite.records, []);
  assert.deepEqual(pfakeTimers.readSuiteReceipt(world.resultPath).admissionFailure, pfakeTimers.logicalFinalizationEvidence());
});

test('logical publication: a supplied null callback is unverified while a missing or undefined one keeps the compatibility contract', async (t) => {
  const runCase = async (label, digest, options) => {
    const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
    const suite = pfakeTimers.controlledPublicationLauncher();
    const nativeAttempt = pfakeTimers.controlledNativePass();
    const snapshot = structuredClone(nativeAttempt);
    suite.launcher._runAttempt = async () => { suite.ops.push('attempt'); return nativeAttempt; };
    const result = await suite.launcher.runSuite({
      project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest } }],
      ...options,
    });
    return { label, world, suite, result, snapshot };
  };

  // (a) A SUPPLIED null proves nothing about the boundary: the suite is unverified,
  // the completed row is INCONCLUSIVE/3, nothing is published, and the receipt pins
  // the one fixed safe evidence instead of inventing callback text.
  const nulled = await runCase('null', '9'.repeat(64), { finalizeSuite: null });
  assert.equal(nulled.result.verdict, 'INCONCLUSIVE', 'a supplied null never proves the logical-owner boundary');
  const nulledRow = nulled.result.tests[0];
  assert.equal(nulledRow.verdict, 'INCONCLUSIVE');
  assert.equal(nulledRow.exitCode, 3);
  assert.equal(nulledRow.qualification.ok, false);
  assert.deepEqual(nulledRow.qualification.reasons, [LOGICAL_FINALIZATION_REASON]);
  assert.deepEqual(nulledRow.qualification.unverifiedAttempts, [], 'suite-only uncertainty blames no native attempt');
  assert.deepEqual(nulledRow.attempts, [nulled.snapshot], 'the native attempt fact is untouched');
  assert.equal(nulledRow.attempts[0].verdict, 'PASS');
  assert.equal(nulled.suite.ops.includes('publish'), false, 'a supplied null publishes no pending cache record');
  assert.deepEqual(nulled.suite.records, []);
  const nulledReceipt = pfakeTimers.readSuiteReceipt(nulled.world.resultPath);
  assert.equal(nulledReceipt.verdict, 'INCONCLUSIVE');
  assert.deepEqual(nulledReceipt.admissionFailure, pfakeTimers.logicalFinalizationEvidence(), 'a supplied null pins the fixed safe evidence');
  pfakeTimers.assertNativePhases(nulledReceipt, ['tests/a.test.js']);

  // (b) The frozen compatibility contract covers a MISSING option ...
  const omitted = await runCase('omitted', 'a'.repeat(64), {});
  assert.equal(omitted.result.verdict, 'PASS', 'an omitted callback keeps native outcomes');
  assert.equal(omitted.result.tests[0].qualification, undefined);
  assert.equal(omitted.suite.records.length, 1, 'an omitted callback keeps cache eligibility');
  assert.equal(pfakeTimers.readSuiteReceipt(omitted.world.resultPath).admissionFailure, undefined);

  // (c) ... and an explicitly `undefined` one -- but nothing else is absent.
  const undefinedOption = await runCase('undefined', 'b'.repeat(64), { finalizeSuite: undefined });
  assert.equal(undefinedOption.result.verdict, 'PASS', 'an explicit undefined option is the absent option');
  assert.equal(undefinedOption.result.tests[0].qualification, undefined);
  assert.equal(undefinedOption.suite.records.length, 1, 'an explicit undefined callback keeps cache eligibility');
  assert.equal(pfakeTimers.readSuiteReceipt(undefinedOption.world.resultPath).admissionFailure, undefined);
});

// ---------------------------------------------------------------------------
// One REAL deadlock at the publication boundary the twelve native-PASS cases
// never exercised. `runSuite` sizes its one tail queue to the number of specs
// (`new TailRerunQueue(orderedFiles.length)`) and every unit is released by the
// async wrapper `_runFile`/`_runBundleFile` owns (`finally { firstDone(); }`). A spec
// whose `.bundle` getter throws while DISPATCHING never reaches that wrapper, so its
// unit is never released: a sibling whose first attempt genuinely FAILs (attempts: 2)
// releases its own unit, queues its rerun, and then waits forever for a queue that can
// never reach zero outstanding units -- so allSettled, the boundary, the finalizer and
// the receipt are never reached at all.
//
// This case runs the ACTUAL `_runFile`/`_runFileAttempts` pipeline (only the native
// attempt is a controlled double) and captures the suite's REAL tail queue through the
// existing `options` contract of `_runFile` -- no new seam, no source text, no tail
// API change, and no wall-clock budget: the deadlock is a promise/queue state, and the
// failure facts are snapshotted after explicit microtask/immediate barriers, BEFORE
// the private fixture releases the leaked unit so the suite can join and clean up.
// ---------------------------------------------------------------------------
test('logical publication: a never-dispatched unit cannot deadlock the tail queue behind a failing sibling\'s rerun', async (t) => {
  const capture = pfakeTimers.captureProcessOutput();
  t.after(() => { capture.restore(); });
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/a-tail.test.js', 'tests/z-throwing.test.js']);
  const suite = pfakeTimers.controlledPublicationLauncher();
  const ops = suite.ops;
  const frozenError = new Error('controlled later dispatch failure with a rerun already queued');
  Object.freeze(frozenError);
  // Verified-cleanup attempt pair: the existing policy really queues attempt 2 for a
  // genuine first-attempt FAIL (and never for unproven cleanup).
  const firstAttempt = {
    ...pfakeTimers.controlledNativePass(), verdict: 'FAIL', cause: 'assertion', exitCode: 1,
    records: [{ name: 'native failure', ok: false }], failed: [{ test: 'native assertion' }],
  };
  const rerunAttempt = { ...pfakeTimers.controlledNativePass(), attempt: 2 };
  let firstAttemptStarted = false;
  let rerunAttempts = 0;
  let setupThrows = 0;
  suite.launcher._runAttempt = async (options) => {
    if (options.attempt >= 2) { rerunAttempts += 1; ops.push('attempt-2'); return rerunAttempt; }
    firstAttemptStarted = true;
    ops.push('attempt-1');
    return firstAttempt;
  };
  // The suite's REAL tail queue, observed through _runFile's existing options contract.
  const runFile = S.LogicalPublicationLauncher.prototype._runFile.bind(suite.launcher);
  let capturedTail = null;
  suite.launcher._runFile = async (options) => {
    capturedTail = options.tail;
    ops.push('dispatch');
    return runFile(options);
  };
  // The later spec (file order puts it second) throws only once native work started, so
  // its dispatch fails AFTER a sibling unit is already in flight -- and never on the
  // presort pass, which would fail the suite synchronously before the queue exists.
  const laterSpec = {
    file: 'tests/z-throwing.test.js',
    get bundle() {
      if (!firstAttemptStarted) return false;
      setupThrows += 1;
      throw frozenError;
    },
  };
  let finalizeCount = 0;
  const state = { settled: false, fulfilled: false, error: undefined };
  const suitePromise = suite.launcher.runSuite({
    project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a-tail.test.js', resources: ['pure'], attempts: 2 }, laterSpec],
    finalizeSuite: () => { finalizeCount += 1; ops.push('finalize'); return true; },
  }).then((value) => { state.settled = true; state.fulfilled = true; return value; },
    (error) => { state.settled = true; state.fulfilled = false; state.error = error; return null; });
  let snapshot = null;
  let artificialReleases = 0;
  try {
    // Deterministic barriers only: microtask drains plus immediate turns.
    for (let round = 0; round < 3; round += 1) {
      for (let drain = 0; drain < 8; drain += 1) await Promise.resolve();
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    // CAUSAL QUEUE EVIDENCE ONLY, captured before any fixture cleanup can change it: the
    // unit counters and the rerun flag are settled by pure promise/microtask work of the
    // real tail queue, so a finite barrier is a proof for them. The suite's own
    // completion is NOT: runSuite joins its usage sampler's scheduled sample Promise (the
    // sampler the suite started at entry, stopped on its way out) before it resolves, which
    // no finite number of immediate yields can prove -- so `settled`,
    // the finalizer count, the receipt's existence and the finalizer-after-rerun order
    // are asserted at the JOIN below, on live facts.
    snapshot = {
      rerunAttempts,
      outstanding: capturedTail ? capturedTail.outstanding : null,
      queuedJobs: capturedTail ? capturedTail.jobs.length : null,
    };
  } finally {
    // PRIVATE fixture cleanup, strictly after the snapshot: a unit that never reached
    // its async wrapper never signals firstDone, so the suite would otherwise stay
    // joined forever. This is not a passing claim and not a source workaround -- the
    // fixed source must need it ZERO times, and the total must still balance exactly.
    if (capturedTail && capturedTail.outstanding > 0) { artificialReleases += 1; capturedTail.firstDone(); }
    await suitePromise;
  }
  assert.equal(snapshot.outstanding, 0,
    'exactly one release per scheduled unit: no unit is left outstanding and none is counted twice');
  assert.equal(snapshot.queuedJobs, 0, 'the queued tail rerun drains instead of blocking behind an unowned unit');
  assert.equal(snapshot.rerunAttempts, 1, 'the queued rerun really ran under the existing policy');
  assert.equal(artificialReleases, 0, 'the fixed source needs no artificial release at all');
  // Observed at the JOIN, not from the pre-completion snapshot: the suite really joined
  // every scheduled unit and reached its normal terminal state.
  assert.equal(state.settled, true, 'the suite joins every scheduled unit and settles');
  assert.equal(finalizeCount, 1, 'the boundary runs exactly once, after every child joined');
  assert.equal(fs.existsSync(world.resultPath), true, 'the failed-operation receipt is persisted');
  assert.ok(ops.indexOf('finalize') > ops.lastIndexOf('attempt-2'),
    'the finalizer runs only after the queued rerun settled');
  // The suite's own outcome stays the ORIGINAL frozen dispatch failure, with a normal
  // receipt that keeps the failing sibling's whole attempt pair.
  assert.equal(state.error, frozenError, 'the exact frozen primary Error is retained');
  assert.equal(Object.isFrozen(state.error), true);
  assert.equal(capture.text().includes(`[test-result] ${world.resultPath}`), true, 'the frozen primary still emits the persisted test-result reference');
  const receipt = pfakeTimers.readSuiteReceipt(world.resultPath);
  assert.equal(receipt.verdict, 'FAIL');
  assert.deepEqual(receipt.tests.map((row) => row.file), ['tests/a-tail.test.js']);
  assert.deepEqual(receipt.tests[0].attempts.map((attempt) => attempt.verdict), ['FAIL', 'PASS']);
  assert.deepEqual(receipt.tests[0].attempts.map((attempt) => attempt.attempt), [1, 2]);
  assert.equal(receipt.tests[0].attempts[0].cleanup.ok, true, 'the rerun was legitimate under the existing cleanup policy');
  assert.equal(receipt.tests[0].verdict, 'FLAKY', 'a FAIL-then-PASS pair keeps its existing verdict');
  assert.deepEqual(receipt.startedIncomplete, []);
  assert.deepEqual(receipt.neverStarted, ['tests/z-throwing.test.js']);
  assert.deepEqual(receipt.harnessFailure, { code: 'TEST_HARNESS_ERROR', message: frozenError.message });
  pfakeTimers.assertNativePhases(receipt, ['tests/a-tail.test.js']);
});

// ---------------------------------------------------------------------------
// The outer release fallback must be steered by an EXPLICIT
// release-attempt fact, never by the truthiness of the normal-path release
// receipt, and a secondary cleanup failure must never replace a genuine escaping
// setup/body throw -- frozen or falsy. Pure by construction: the private
// host-sample-free launcher class, BOTH cached host samplers injected, an
// in-memory scheduler double, a COMPLETE in-memory registry double (see below --
// without it the real ChildProcessRegistry would be constructed on any path that
// gets past the pre-spawn setup step, and its constructor calls
// processStart(process.pid): a real `ps` identity probe through
// tools/test-broker-context.js, NOT this rig's injected execFileImpl), and ONE
// controlled injected filesystem operation that throws the exact intended sentinel
// AFTER the real lease grant and BEFORE any spawn. No ps, no child, no port, no
// socket, no DB.
// ---------------------------------------------------------------------------
S.L2_PRIMARY_NO_THROW = Symbol('L2 primary: _runAttempt returned without throwing');

test('a genuine outer setup throw survives its own failed cleanup exactly', async (t) => {
  await t.test('a frozen setup sentinel survives a refused release, attempted once', async () => {
    const { calls, escaped, sentinels } = await l2Suite.l2RunPrimarySetupCase({ releaseOutcome: 'refuse', sentinelKind: 'frozen' });
    assert.equal(calls.spawned, 0, 'the sentinel is thrown before any child starts');
    assert.ok(calls.ps <= 1, 'the injected execFile replaced the real ps (at most the one memoised scan)');
    assert.equal(escaped, sentinels.frozen, 'the exact frozen original must escape unchanged');
    assert.equal(Object.isFrozen(escaped), true);
    assert.equal(escaped.code, 'L2_SETUP_SENTINEL');
    assert.equal(calls.release, 1, 'the refused release is attempted exactly once');
  });

  await t.test('a frozen setup sentinel is never replaced by a throwing release', async () => {
    const { calls, escaped, sentinels, cleanupError } = await l2Suite.l2RunPrimarySetupCase({ releaseOutcome: 'throw', sentinelKind: 'frozen' });
    assert.notEqual(escaped, cleanupError, 'the secondary cleanup failure must never become the escape');
    assert.equal(escaped, sentinels.frozen, 'the exact frozen original must escape unchanged');
    assert.equal(calls.release, 1, 'the throwing release is attempted exactly once');
  });

  for (const sentinelKind of ['null', 'undefined', 'zero']) {
    await t.test(`a ${sentinelKind === 'zero' ? 'literal 0' : sentinelKind} setup sentinel is never replaced by a throwing release`, async () => {
      const { calls, escaped, sentinels } = await l2Suite.l2RunPrimarySetupCase({ releaseOutcome: 'throw', sentinelKind });
      assert.equal(escaped, sentinels[sentinelKind], `the exact ${sentinelKind} original must escape unchanged`);
      assert.equal(calls.release, 1, 'the throwing release is attempted exactly once');
    });
  }

  await t.test('a synchronous spawn throw has no child and keeps its ordinary receipt path', async () => {
    const spawnError = Object.freeze(Object.assign(new Error('l2 synthetic synchronous spawn throw'), { code: 'L2_SPAWN_THROW' }));
    const { calls, registryCalls, registryFileExists, escaped } = await l2Suite.l2RunPrimaryRig(l2Suite.l2PrimarySetupRig({ releaseOutcome: 'success', spawnThrow: spawnError }));
    assert.equal(calls.spawned, 1, 'the spawn call really happened, exactly once');
    const receipt = escaped && escaped.l2UnexpectedReceipt ? escaped.l2UnexpectedReceipt : null;
    assert.ok(receipt, `a synchronous spawn throw keeps its ordinary receipt path (observed: ${escaped === S.L2_PRIMARY_NO_THROW ? 'no settlement' : String(escaped && escaped.message)})`);
    assert.equal(receipt.spawnErrorCode, 'L2_SPAWN_THROW', 'the caught spawn failure is the receipt\'s own code');
    assert.equal(receipt.cleanup.lease.ok, true, 'the ordinary release still runs for a spawn that never produced a child');
    assert.equal(calls.release, 1, 'the release is attempted exactly once');
    // This path reaches the registry construction site, so it is the one
    // that must prove the launcher's own registry calls ran against the INJECTED
    // double (register/finish really ran, no child was ever marked spawned) and that
    // the real ChildProcessRegistry -- whose constructor probes the live pid through
    // tools/test-broker-context.js's real `ps` -- was never constructed.
    assert.deepEqual(registryCalls, { register: 1, markSpawned: 0, heartbeat: 0, finish: 1, snapshot: 0 },
      'the launcher\'s registry reads went to the injected double, so the real registry was never constructed');
    assert.equal(registryFileExists, false, 'the real registry writes children.json at construction; its absence is the direct proof it never ran');
    assert.ok(calls.ps <= 1, 'the injected execFile replaced the real ps scan');
    assert.ok(calls.idle >= 1, 'the injected idle sampler was really used');
  });
});