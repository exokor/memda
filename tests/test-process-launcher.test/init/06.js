'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const l2Suite = require('../parts/02-l2-suite');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const CONTROLLED_NATIVE_STARTED_AT = '2026-10-15T00:00:00.000Z';
const CONTROLLED_NATIVE_FINISHED_AT = '2026-10-15T00:00:01.250Z';
const CONTROLLED_NATIVE_DURATION_MS = 1250;
const L2_SUITE_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';



// The release-receipt normalization promises a ONE-READ, contained proof
// projection -- not a comment and not merely an `undefined` receipt. Every cell
// below drives the launcher's ordinary SYNCHRONOUS-SPAWN-THROW receipt path (no
// actual child, the injected FAKE registry above, both host samplers stubbed) and
// feeds its ONE release call a different raw receipt: hostile getters, a legacy raw
// false, and a non-boolean ok. In every case the launcher must RETURN its ordinary
// spawn-error receipt (nothing escapes) with `cleanup.lease` normalized to the
// scheduler's existing negative shape -- or, for the plain positive control, the
// canonical positive shape -- with each canonical proof field read EXACTLY once.
// Awaited subtests, so one RED cannot hide another.
test('release proof getters are contained and read only once', async (t) => {
  const NEGATIVE_LEASE = { ok: false, retryable: true, leaseId: 'l2-primary-lease' };

  // The shared proof for every cell: the attempt returned its ordinary spawn-error
  // receipt, its native facts are unchanged (no child, so no exit fact), the release
  // was attempted exactly ONCE, the real fixture cleanup still ran, and all of the
  // launcher's own registry reads went to the injected double -- which is what shows
  // the real registry (and its real `ps` identity probe) was never constructed.
  async function runContainedReleaseCase({ releaseReceiptFactory = null, releaseOutcome = 'success', label }) {
    const spawnError = Object.freeze(Object.assign(new Error('l2 synthetic synchronous spawn throw'), { code: 'L2_SPAWN_THROW' }));
    const rig = await l2Suite.l2RunPrimaryRig(l2Suite.l2PrimarySetupRig({ releaseOutcome, spawnThrow: spawnError, releaseReceiptFactory }));
    const receipt = rig.escaped && rig.escaped.l2UnexpectedReceipt ? rig.escaped.l2UnexpectedReceipt : null;
    assert.ok(receipt, `${label}: the attempt must RETURN its ordinary spawn-error receipt (observed: ${rig.escaped === S.L2_PRIMARY_NO_THROW ? 'no settlement' : String(rig.escaped && rig.escaped.message)})`);
    assert.equal(rig.calls.spawned, 1, `${label}: the controlled spawn call really happened exactly once`);
    assert.equal(receipt.spawnErrorCode, 'L2_SPAWN_THROW', `${label}: the ordinary spawn-error receipt is retained`);
    assert.equal(receipt.exitCode, null, `${label}: no child ever existed, so no exit code is invented`);
    assert.equal(receipt.signal, null, `${label}: no child ever existed, so no signal is invented`);
    assert.equal(receipt.cleanup.terminal, true, `${label}: the cleanup receipt is terminal`);
    assert.equal(receipt.cleanup.fixture.ok, true, `${label}: the real fixture cleanup still ran and stayed truthful`);
    assert.equal(rig.calls.release, 1, `${label}: the release is attempted exactly ONCE, never a second time`);
    assert.deepEqual(rig.registryCalls, { register: 1, markSpawned: 0, heartbeat: 0, finish: 1, snapshot: 0 },
      `${label}: the launcher's registry reads went to the injected double, so the real registry was never constructed`);
    assert.equal(rig.registryFileExists, false, `${label}: the real registry writes children.json at construction; its absence is the direct proof it never ran`);
    assert.ok(rig.calls.ps <= 1, `${label}: the injected execFile replaced the real ps scan`);
    assert.ok(rig.calls.idle >= 1, `${label}: the injected idle sampler was really used`);
    return { receipt, rig };
  }

  await t.test('a throwing ok getter is contained as the negative receipt', async () => {
    const reads = { ok: 0, alreadyReleased: 0, leaseId: 0 };
    const { receipt } = await runContainedReleaseCase({
      label: 'throwing ok',
      releaseReceiptFactory: () => ({
        get ok() { reads.ok += 1; throw new Error('l2 hostile ok getter'); },
        get alreadyReleased() { reads.alreadyReleased += 1; return false; },
        get leaseId() { reads.leaseId += 1; return 'l2-hostile-lease'; },
      }),
    });
    assert.deepEqual(receipt.cleanup.lease, NEGATIVE_LEASE, 'an unreadable proof field is the existing negative receipt, never an escape');
    assert.deepEqual(reads, { ok: 1, alreadyReleased: 0, leaseId: 0 }, 'the unreadable field is read once and the projection stops there');
  });

  await t.test('a throwing alreadyReleased getter after a true ok is the negative receipt', async () => {
    const reads = { ok: 0, alreadyReleased: 0, leaseId: 0 };
    const { receipt } = await runContainedReleaseCase({
      label: 'throwing alreadyReleased',
      releaseReceiptFactory: () => ({
        get ok() { reads.ok += 1; return true; },
        get alreadyReleased() { reads.alreadyReleased += 1; throw new Error('l2 hostile alreadyReleased getter'); },
        get leaseId() { reads.leaseId += 1; return 'l2-hostile-lease'; },
      }),
    });
    assert.deepEqual(receipt.cleanup.lease, NEGATIVE_LEASE, 'a true ok alone is never enough: unreadable proof is uncertainty');
    assert.deepEqual(reads, { ok: 1, alreadyReleased: 1, leaseId: 0 }, 'each field is read exactly once, and the throwing one stops the projection');
  });

  await t.test('a throwing leaseId getter after a true ok is the negative receipt', async () => {
    const reads = { ok: 0, alreadyReleased: 0, leaseId: 0 };
    const { receipt } = await runContainedReleaseCase({
      label: 'throwing leaseId',
      releaseReceiptFactory: () => ({
        get ok() { reads.ok += 1; return true; },
        get alreadyReleased() { reads.alreadyReleased += 1; return false; },
        get leaseId() { reads.leaseId += 1; throw new Error('l2 hostile leaseId getter'); },
      }),
    });
    assert.deepEqual(receipt.cleanup.lease, NEGATIVE_LEASE, 'an unreadable leaseId is never a positive completion');
    assert.deepEqual(reads, { ok: 1, alreadyReleased: 1, leaseId: 1 }, 'each field is read exactly once, and the throwing one stops the projection');
  });

  await t.test('a positive hostile receipt is projected once into a plain, re-readable receipt', async () => {
    const reads = { ok: 0, alreadyReleased: 0, leaseId: 0 };
    const { receipt } = await runContainedReleaseCase({
      label: 'positive counting getters',
      releaseReceiptFactory: () => ({
        get ok() { reads.ok += 1; return true; },
        get alreadyReleased() { reads.alreadyReleased += 1; return false; },
        get leaseId() { reads.leaseId += 1; return 'l2-primary-lease'; },
      }),
    });
    assert.deepEqual(reads, { ok: 1, alreadyReleased: 1, leaseId: 1 }, 'each canonical proof field is read EXACTLY once');
    // The receipt handed on is PLAIN DATA: no hostile getter escapes to a later
    // consumer, and repeated reads by any number of consumers stay stable.
    for (const field of ['ok', 'alreadyReleased', 'leaseId']) {
      assert.equal(Object.getOwnPropertyDescriptor(receipt.cleanup.lease, field).get, undefined, `${field} must be a plain value, never a getter`);
    }
    for (let read = 0; read < 3; read += 1) {
      assert.equal(receipt.cleanup.lease.ok, true, 'repeated consumer reads stay true');
      assert.equal(receipt.cleanup.lease.alreadyReleased, false, 'repeated consumer reads stay false');
      assert.equal(receipt.cleanup.lease.leaseId, 'l2-primary-lease', 'repeated consumer reads stay the same leaseId');
    }
    assert.deepEqual(reads, { ok: 1, alreadyReleased: 1, leaseId: 1 }, 'later consumer reads never re-enter the raw receipt');
    assert.deepEqual(receipt.cleanup.lease, { ok: true, alreadyReleased: false, leaseId: 'l2-primary-lease' }, 'the canonical positive fields are preserved unchanged');
    assert.equal(receipt.cleanup.ok, true, 'a positively completed release still qualifies');
  });

  await t.test('a legacy raw false release is the negative receipt (control)', async () => {
    const { receipt } = await runContainedReleaseCase({ label: 'raw false', releaseOutcome: 'refuse' });
    assert.deepEqual(receipt.cleanup.lease, NEGATIVE_LEASE, 'the legacy raw false is the existing negative receipt, never a success');
    assert.equal(receipt.cleanup.ok, false, 'a refused release cannot qualify the attempt');
  });

  await t.test('a non-boolean ok is never a success (control)', async () => {
    const reads = { ok: 0, alreadyReleased: 0, leaseId: 0 };
    const { receipt } = await runContainedReleaseCase({
      label: 'non-boolean ok',
      releaseReceiptFactory: () => ({
        get ok() { reads.ok += 1; return 1; },
        get alreadyReleased() { reads.alreadyReleased += 1; return false; },
        get leaseId() { reads.leaseId += 1; return 'l2-primary-lease'; },
      }),
    });
    assert.deepEqual(receipt.cleanup.lease, NEGATIVE_LEASE, 'only the literal boolean true is a success');
    assert.deepEqual(reads, { ok: 1, alreadyReleased: 1, leaseId: 1 }, 'all three proof fields are still read exactly once; only the literal ok === true check rejects the receipt');
  });
});

// ---------------------------------------------------------------------------
// Suite qualification (the successful-loan-closure contract: an internal
// launcher observer, not a new public runSuite option; direct callers keep
// retained handles, a strict close and unchanged public shapes).
//
// ONE coherent landing: these are the NEW suite-level regressions for the
// successful-loan contract that the direct-child close fence (and the
// explicit release-attempt fact) deliberately left open --
//   * the boundary ORDER is frozen: every nested and top-level scheduled
//     task/rerun settled -> failed-ADMISSION reconciliation -> failed-RELEASE
//     reconciliation -> the adapter's own finalizeSuite -> every existing
//     receipt/cache sink; both collections are observed even when one faults, and
//     the boundary is marked reached BEFORE it is invoked, so no duplicate
//     fallback retry can follow publication;
//   * an unreadable/malformed/thrown release-reconciliation proof is UNKNOWN,
//     STICKY, and never repaired by a later healthy read;
//   * this suite's OWN cleanup cancellation/uncertainty can never manufacture an
//     assertion FAIL, a cache/flake/streak credit or a new retry: with no genuine
//     operation throw the truthful partial receipt is published and RETURNED
//     (FAIL only while a genuine completed native/release-policy FAIL survives,
//     otherwise INCONCLUSIVE), exactly like the vanished-root branch;
//   * a genuine late operation primary still outranks cleanup-origin cancellation
//     and escapes with its EXACT value, and no raw cleanup value/argv/env/claim
//     descriptor ever reaches a receipt;
//   * a bundle's nested fan-in SETTLES every member/rerun before it rejects, and
//     the internal completion observer retains an already-completed member row
//     BEFORE the user callback, so a later member's failure cannot erase it.
//
// Pure by construction: the private host-sample-free launcher class, BOTH cached
// host samplers injected, a COMPLETE in-memory registry double (never the real
// ChildProcessRegistry, whose constructor probes the live pid through
// tools/test-broker-context.js's `ps`), an in-memory scheduler double that mirrors
// the real scheduler's own admitted-request shape and documented abort semantics,
// and an in-process EventEmitter "child" that emits real TAP text and its own
// close. No OS child, port, socket, broker, DB or primary process is involved.
// ---------------------------------------------------------------------------
S.L2_SUITE_TREE = 'c'.repeat(40);
S.L2_SUITE_NO_SETTLEMENT = Symbol('L2 suite: runSuite never settled');
// The sanctioned real-timer poll, used ONLY as this fixture's bounded join in
// teardown -- never as an assertion about how fast real work is.
{ const __split_t = require('../../../tools/wait-for'); S.l2SuiteWaitFor = __split_t.waitFor; }
// The fixed, safe typed code for "the scheduler's own successful-loan cleanup
// is unverified" -- fixed per caller, and never carried as raw cleanup evidence.


// CRITICAL (B2b, reviewed): a modelled child below is an in-process EventEmitter
// with NO OS identity, so it must never carry a POSITIVE pid. The launcher's abort
// path (`terminate('aborted')` -> `finishTermination()`) calls the production
// `safeKillTree(child, 'SIGTERM')`, whose FIRST statement is
// `const pid = Number(child?.pid); if (!Number.isSafeInteger(pid) || pid <= 1) return false;`
// (bin/test-process-launcher.js:830-832) -- i.e. a non-integer pid is refused
// BEFORE either `process.kill(-pid, ...)` or `child.kill(...)` is reached, so no
// real process group can be signalled from this file. A POSITIVE fake pid (e.g.
// ~53000) would reach the real `process.kill(-pid, ...)` on this host and could
// signal an unrelated REAL process group (the abort's SIGKILL escalation timer is
// armed with the same value). `Number.NaN` is deliberately used rather than
// `null`/0: POSIX pid 0 means the caller's own process GROUP, which is exactly
// what the guard's `pid <= 1` clause exists to reject -- NaN is refused by the
// non-integer clause instead, and Node's own `process.kill(NaN)` would throw
// ERR_INVALID_ARG_TYPE even if the guard were removed. The same guard shape
// protects the two other readers of this value:
// `sampleProcessGroupTree` (bin/test-process-launcher.js:1126-1129) and
// `processGroupCpuSeconds` (bin/test-host-sample.js:128-129).
S.L2_SUITE_MODELED_CHILD_PID = Number.NaN;

test('all three publication branches, cache-only and zero-completed reconcile both collections once, in the frozen order, before finalize and every sink', async (t) => {
  const branches = ['normal', 'cache-only', 'rejected-operation', 'vanished-root', 'zero-completed'];
  const publishByBranch = {
    normal: true, 'cache-only': false, 'rejected-operation': true, 'vanished-root': true, 'zero-completed': false,
  };
  for (const branch of branches) {
    await t.test(`the frozen boundary order holds in the ${branch} branch`, async (st) => {
      const genuine = Object.freeze(Object.assign(new Error(`l2 ${branch} genuine operation failure`), { code: 'L2_GENUINE_OPERATION' }));
      const files = branch === 'cache-only' || branch === 'normal' || branch === 'zero-completed'
        ? ['tests/a-first.test.js']
        : ['tests/a-first.test.js', 'tests/b-second.test.js'];
      // A zero-completed suite is one whose ONLY admission never started: its own
      // operation failure is the genuine primary and no row exists to publish.
      const steeredFile = branch === 'zero-completed' ? 'tests/a-first.test.js' : 'tests/b-second.test.js';
      const steer = branch === 'rejected-operation' || branch === 'zero-completed' ? { [steeredFile]: 'throw' } : {};
      // The vanished-root branch is the only one whose override decides WHEN a
      // sibling step happens, so it is also the only one that needs an ordering
      // witness. `completionOrder` records the real event order, and `firstCompleted`
      // is the launcher's OWN per-file progress row (the rig's existing
      // `onFileComplete` option) -- never a fabricated settle and never a timer.
      const completionOrder = [];
      let firstCompleted = null;
      const rig = l2Suite.l2SuiteRig({
        files,
        cacheHit: branch === 'cache-only',
        steer,
        steerErrors: { [steeredFile]: genuine },
        ...(branch === 'vanished-root'
          ? {
            onFileComplete: (row) => {
              completionOrder.push(`file-complete:${row.file}`);
              if (firstCompleted === null) firstCompleted = row;
            },
          }
          : {}),
      });
      l2Suite.l2SuiteFixture(st, rig);
      rig.assertSteerObserved();
      let receiptExistedAtFinalize = null;
      const suite = { finalizeSuite: () => { rig.ops.push('finalize'); receiptExistedAtFinalize = fs.existsSync(rig.resultPath); return true; } };
      if (branch === 'vanished-root') {
        // A vanished run root is an infrastructure fact, not a test verdict: the
        // sibling returns a root-less attempt, exactly like the coverage above, and
        // _runFile turns it into the existing INCONCLUSIVE partial return.
        const vanishedAttempt = {
          attempt: 1, verdict: null, cause: 'infra', rootExists: false, cancelled: false, spawnErrorCode: 'ENOENT',
          startedAt: CONTROLLED_NATIVE_STARTED_AT, finishedAt: CONTROLLED_NATIVE_FINISHED_AT, durationMs: 0,
          fileTimeoutMs: 60000, processTimeoutMs: 60250, exitCode: null, signal: null, timedOut: false,
          outputBytes: 0, outputPath: null, outputDigest: null, outputTruncated: false, stdout: '', stderr: '',
          resources: {}, cleanup: pfakeTimers.controlledCleanupProof(), records: [], failed: [], quarantined: [], skips: [],
        };
        const realRunAttempt = S.LogicalPublicationLauncher.prototype._runAttempt.bind(rig.launcher);
        rig.launcher._runAttempt = async (options) => {
          if (options.fileSpec.file === 'tests/b-second.test.js') {
            // The DETERMINISTIC order this cell was missing: the root-less
            // sibling must not return (and so must not abort the suite) until the
            // FIRST file's own row has really completed. Bounded and condition-based
            // (the sanctioned waitFor poll), never a fixed sleep, and never a
            // fabricated completion.
            await S.l2SuiteWaitFor(() => firstCompleted !== null, {
              intervalMs: 10, label: 'l2 vanished-root: the healthy first file really completed',
            });
            completionOrder.push('vanished-sibling-return');
            rig.ops.push('vanished-sibling-return');
            return vanishedAttempt;
          }
          return realRunAttempt(options);
        };
      }
      const outcome = await l2Suite.l2RunSuite(rig, {
        suite,
        awaitRelease: branch !== 'cache-only' && branch !== 'zero-completed',
      });
      l2Suite.l2AssertBoundaryOrder(rig, { receiptExistedAtFinalize, expectPublish: publishByBranch[branch] });
      assert.equal(rig.ops.length > 0, true);
      if (branch === 'normal') {
        assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'the normal branch RETURNS its receipt');
        assert.equal(outcome.result.verdict, 'PASS');
        assert.deepEqual(outcome.result.tests.map((row) => row.file), ['tests/a-first.test.js']);
        assert.equal(outcome.result.tests[0].attempts[0].verdict, 'PASS');
      }
      if (branch === 'cache-only') {
        assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT);
        assert.deepEqual(outcome.result.tests.map((row) => row.verdict), ['CACHED'], 'a cache hit is never printed as PASS');
        assert.equal(rig.spawnFiles.length, 0, 'a cache hit spawns no child');
        assert.equal(rig.children.length, 0);
      }
      if (branch === 'rejected-operation') {
        assert.equal(outcome.escaped, genuine, 'the exact genuine operation value escapes');
        assert.ok(outcome.receipt, 'the partial receipt is durable even on the throwing branch');
        assert.deepEqual(outcome.receipt.tests.map((row) => row.file), ['tests/a-first.test.js'],
          'the genuinely completed native row is retained in the partial receipt');
        assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 1, 'a PROVEN boundary still publishes the completed row\'s staged record');
      }
      if (branch === 'zero-completed') {
        assert.equal(outcome.escaped, genuine, 'the exact genuine operation value escapes');
        assert.ok(outcome.receipt, 'the zero-completed partial receipt is durable too');
        assert.deepEqual(outcome.receipt.tests, [], 'no row is fabricated for an admission that never started');
        assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'zero completed rows can publish nothing');
      }
      if (branch === 'vanished-root') {
        assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'the vanished-root branch RETURNS its partial receipt');
        assert.ok(outcome.result.infraFailure, 'the infra evidence is intact on the returned partial');
        // ORDER is the contract this branch was missing. The healthy sibling's
        // own per-file completion callback fired FIRST and the root-less sibling
        // returned only afterwards -- so no earlier child was aborted by a sibling
        // that had not finished, and the expectation below is proved rather than
        // assumed. A completed independent row keeps its cache eligibility on the
        // root-missing return; the fix is the ordering, never `expectPublish: false`.
        assert.deepEqual(completionOrder, ['file-complete:tests/a-first.test.js', 'vanished-sibling-return'],
          'the healthy first file really completed before the root-less sibling returned');
        assert.equal(firstCompleted && firstCompleted.file, 'tests/a-first.test.js',
          'the recorded completion is the first file\'s own row');
        assert.equal(firstCompleted && firstCompleted.verdict, 'PASS',
          'the first file really completed as a native PASS row');
        assert.deepEqual(outcome.result.tests.map((row) => row.file), ['tests/a-first.test.js'],
          'the completed independent row survives the root-missing return');
        assert.equal(outcome.result.tests[0].attempts[0].verdict, 'PASS');
        assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 1,
          'a genuinely completed independent row keeps its cache eligibility in the root-missing return');
      }
      assert.ok(rig.ops.indexOf('retry-releases') > rig.ops.lastIndexOf('acquire:tests/a-first.test.js'),
        'no reconciliation can precede the work it reconciles');
    });
  }
});

test('one faulting recovery collection never hides the other, and neither replaces a genuine primary', async (t) => {
  // An UNREADABLE/THROWN recovery collection is cleanup
  // uncertainty for BOTH collections -- there is no exemption for failed admissions.
  // With no earlier genuine operation and no independently completed native FAIL the
  // suite must therefore publish and RETURN a truthful INCONCLUSIVE partial with the
  // fixed safe cleanup evidence, and grant no cache credit.
  await t.test('a throwing failed-admission reconciliation is sticky cleanup uncertainty: INCONCLUSIVE partial, no cache, both collections observed', async (st) => {
    const reconcileError = Object.freeze(Object.assign(new Error('l2 failed-admission reconciliation fault'), { code: 'L2_ADMISSION_RECONCILE' }));
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({ reconciliation: { admissions: () => { throw reconcileError; } } }));
    let receiptExistedAtFinalize = null;
    const outcome = await l2Suite.l2RunSuite(rig, {
      suite: { finalizeSuite: () => { rig.ops.push('finalize'); receiptExistedAtFinalize = fs.existsSync(rig.resultPath); return true; } },
    });
    l2Suite.l2AssertBoundaryOrder(rig, { receiptExistedAtFinalize, expectPublish: false });
    assert.equal(l2Suite.l2CountOp(rig.ops, 'retry-releases'), 1, 'the second collection is observed even though the first faulted');
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'cleanup uncertainty is not a genuine operation throw, so the partial is RETURNED');
    assert.equal(outcome.result.verdict, 'INCONCLUSIVE', 'an unreadable recovery proof never becomes a green suite nor an assertion FAIL');
    assert.ok(outcome.receipt, 'the truthful partial receipt is persisted');
    assert.equal(outcome.receipt.verdict, 'INCONCLUSIVE');
    assert.equal(outcome.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE, 'the fixed safe cleanup evidence is used for either collection');
    assert.equal(outcome.receipt.harnessFailure, undefined, 'the reconciliation fault is not projected as a raw harness failure');
    const serialized = JSON.stringify(outcome.receipt);
    assert.equal(serialized.includes('l2 failed-admission reconciliation fault'), false, 'no raw reconciliation message reaches the receipt');
    assert.equal(serialized.includes('L2_ADMISSION_RECONCILE'), false, 'no raw reconciliation code reaches the receipt');
    assert.equal(outcome.result.tests[0].attempts[0].verdict, 'PASS', 'the native attempt fact survives untouched');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'an unreadable recovery proof grants no cache credit');
  });

  await t.test('an earlier genuine operation rejection is still preserved exactly when the admission reconciliation faults', async (st) => {
    const reconcileError = Object.freeze(Object.assign(new Error('l2 failed-admission reconciliation fault'), { code: 'L2_ADMISSION_RECONCILE' }));
    const genuine = Object.freeze(Object.assign(new Error('l2 genuine operation sentinel'), { code: 'L2_GENUINE_OPERATION' }));
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files: ['tests/a-first.test.js', 'tests/b-second.test.js'],
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
      reconciliation: { admissions: () => { throw reconcileError; } },
    }));
    const outcome = await l2Suite.l2RunSuite(rig, { suite: { finalizeSuite: () => { rig.ops.push('finalize'); return true; } } });
    assert.equal(l2Suite.l2CountOp(rig.ops, 'retry-releases'), 1, 'the second collection is still observed');
    assert.equal(outcome.escaped, genuine, 'the EARLIER genuine operation value keeps its exact identity');
    assert.ok(outcome.receipt, 'the partial receipt is still persisted');
    assert.deepEqual(outcome.receipt.tests.map((row) => row.file), ['tests/a-first.test.js'], 'the completed row is retained');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'no cache credit while the suite is unqualified');
  });

  await t.test('an independently completed native FAIL still decides the suite when the admission reconciliation faults', async (st) => {
    const reconcileError = Object.freeze(Object.assign(new Error('l2 failed-admission reconciliation fault'), { code: 'L2_ADMISSION_RECONCILE' }));
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      failingFor: (file) => String(file).includes('a-first'),
      reconciliation: { admissions: () => { throw reconcileError; } },
    }));
    const outcome = await l2Suite.l2RunSuite(rig, { suite: { finalizeSuite: () => { rig.ops.push('finalize'); return true; } } });
    assert.equal(l2Suite.l2CountOp(rig.ops, 'retry-releases'), 1, 'the second collection is observed even though the first faulted');
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'no genuine operation throw exists on this path');
    assert.equal(outcome.result.verdict, 'FAIL', 'an independently completed native FAIL stays FAIL, never softened to INCONCLUSIVE');
    assert.equal(outcome.result.tests[0].verdict, 'FAIL');
    assert.equal(outcome.result.tests[0].attempts[0].verdict, 'FAIL');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'no cache credit either');
  });

  await t.test('a throwing failed-release reconciliation still observes finalize, persists the receipt and refuses cache credit', async (st) => {
    const reconcileError = Object.assign(new Error('l2 failed-release reconciliation fault'), {
      code: 'L2_RAW_CLEANUP', argv: ['--l2-secret-argv'], env: { L2_SECRET_ENV: 'l2-secret-env' },
    });
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({ reconciliation: { releases: () => { throw reconcileError; } } }));
    let receiptExistedAtFinalize = null;
    const outcome = await l2Suite.l2RunSuite(rig, {
      suite: { finalizeSuite: () => { rig.ops.push('finalize'); receiptExistedAtFinalize = fs.existsSync(rig.resultPath); return true; } },
    });
    l2Suite.l2AssertBoundaryOrder(rig, { receiptExistedAtFinalize, expectPublish: false });
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'cleanup uncertainty is not a genuine operation throw, so the partial is RETURNED');
    assert.equal(outcome.result.verdict, 'INCONCLUSIVE', 'unverified cleanup never becomes a green suite nor an assertion FAIL');
    const serialized = JSON.stringify(outcome.receipt);
    assert.equal(serialized.includes('l2 failed-release reconciliation fault'), false, 'no raw cleanup message reaches the receipt');
    assert.equal(serialized.includes('l2-secret-argv'), false, 'no raw cleanup argv reaches the receipt');
    assert.equal(serialized.includes('l2-secret-env'), false, 'no raw cleanup env reaches the receipt');
    assert.equal(outcome.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE, 'the fixed safe cleanup evidence code is used');
    assert.equal(outcome.receipt.admissionFailure.details, null, 'the fixed evidence carries no details payload');
  });

  // -------------------------------------------------------------------------
  // The APPROVED CAPABILITY/AVAILABILITY boundary.
  //
  // `observeRecoveryCollection` currently enters its legacy (no-additive-method)
  // branch and assigns `firstFailure` BEFORE it checks `cleanupObservedUnverified`
  // -- so a secondary fault on that branch is promoted to an operation primary
  // even when this suite's OWN release authority is already known to be unproven.
  // The three cells below pin the APPROVED contract: once the suite's own release
  // really failed, or its retained release authority cannot be RULED OUT, an
  // absent OR unreadable additive capability is cleanup UNCERTAINTY -- the truthful
  // partial is RETURNED INCONCLUSIVE with the fixed safe evidence, never thrown as
  // a fabricated primary, and no cache credit follows.
  //
  // The OLD control above ('logical publication: a throwing scheduler
  // reconciliation never replaces the primary operation error', case (b)) is
  // deliberately NOT touched: with NO actual failed release and NO audible release
  // authority, a missing additive method keeps its old genuine harness-fault
  // behavior. These cells only add the boundary the old control never covered.
  // -------------------------------------------------------------------------
  await t.test('a refused own release with the additive release capability truly ABSENT and a raw admission-recovery fault stays a cleanup-only INCONCLUSIVE return', async (st) => {
    const secondary = Object.assign(new Error('l2 raw admission recovery fault'), {
      code: 'L2_RAW_SECONDARY',
      argv: ['--l2-secondary-argv'],
      env: { L2_SECONDARY_ENV: 'l2-secondary-env' },
      claim: { leaseId: 'l2-secondary-claim' },
    });
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      releaseFor: () => 'refuse',
      reconciliation: { admissions: () => { throw secondary; } },
    }));
    // TRULY absent: the property is DELETED, so even a `typeof` probe reads
    // `undefined` -- never a getter that could be mistaken for present-but-broken.
    delete rig.launcher.scheduler.retryFailedReleases;
    // The adapter finalization is supplied EXPLICITLY (and pushes its own `finalize`
    // op), so the boundary is proved by the two facts that really exist: exactly one
    // admission-reconciliation call and exactly one finalization -- with NO release
    // call at all, because that method was really DELETED.
    const outcome = await l2Suite.l2RunSuite(rig, {
      suite: { finalizeSuite: () => { rig.ops.push('finalize'); return true; } },
    });
    l2Suite.l2AssertCleanupOnlyReturn(rig, outcome, {
      rawTexts: [
        'l2 raw admission recovery fault', 'L2_RAW_SECONDARY',
        '--l2-secondary-argv', 'l2-secondary-env', 'l2-secondary-claim',
      ],
    });
    assert.equal(rig.ops.includes('release:tests/a-first.test.js'), true,
      'this suite\'s own release really failed, so its release authority is really in doubt');
    // Only the deleted method's OWN body could push `retry-releases`, so a
    // count of 1 is an IMPOSSIBLE oracle. The truthful fact is ZERO release-recovery
    // calls -- there is no phantom release call to assert about, and none is faked.
    assert.equal(l2Suite.l2CountOp(rig.ops, 'retry-releases'), 0,
      'the additive method was really deleted, so no release-recovery call can exist');
    assert.equal(rig.ops.some((op) => String(op).startsWith('release:') && String(op) !== 'release:tests/a-first.test.js'), false,
      'no other release call is invented to stand in for the missing capability');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'retry-admissions'), 1,
      'the faulting admission collection is still observed exactly once');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'finalize'), 1,
      'the ONE boundary still ran the adapter finalization exactly once');
  });

  await t.test('an unreadable additive release capability (a throwing getter) is cleanup uncertainty, never a fabricated primary', async (st) => {
    const getterError = Object.assign(new Error('l2 raw capability getter boom'), {
      code: 'L2_RAW_GETTER',
      argv: ['--l2-getter-argv'],
      env: { L2_GETTER_ENV: 'l2-getter-env' },
    });
    // Ordinary native PASS and an ordinary POSITIVE release: the ONLY fault on this
    // path is the unreadable capability itself.
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig());
    const reads = { count: 0 };
    Object.defineProperty(rig.launcher.scheduler, 'retryFailedReleases', {
      configurable: true,
      get() { reads.count += 1; throw getterError; },
    });
    const outcome = await l2Suite.l2RunSuite(rig);
    l2Suite.l2AssertCleanupOnlyReturn(rig, outcome, {
      rawTexts: ['l2 raw capability getter boom', 'L2_RAW_GETTER', '--l2-getter-argv', 'l2-getter-env'],
    });
    // A witness that the capability really was consulted through the throwing
    // getter -- deliberately NOT a fixed lookup-count contract.
    assert.ok(reads.count >= 1,
      `an unreadable capability is UNKNOWN, so it can never be confidently absent (getter reads: ${reads.count})`);
    assert.equal(rig.ops.includes('release:tests/a-first.test.js'), true,
      'the reached release is this fixture\'s ordinary positive one');
    assert.equal(outcome.result.tests[0].attempts[0].cleanup.ok, true,
      'the native attempt\'s own cleanup really succeeded -- the doubt is the capability read, not the release');
  });

  await t.test('a missing additive release capability with an unknown (null) snapshot cannot prove the boundary and stays cleanup-only INCONCLUSIVE', async (st) => {
    // The fault belongs to the boundary's capability observation, not the native
    // attempt's setup bookkeeping. First positively complete the ordinary row.
    let completed = false;
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      snapshot: () => (completed ? null : { active: [], queued: [] }),
      onFileComplete: () => { completed = true; },
    }));
    delete rig.launcher.scheduler.retryFailedReleases;
    const outcome = await l2Suite.l2RunSuite(rig);
    l2Suite.l2AssertCleanupOnlyReturn(rig, outcome);
    // No synthetic native-failure row may be invented for an unreadable projection:
    // the real attempt keeps its own PASS fact and the suite-level cleanup evidence
    // is the only thing that changed.
    assert.equal(outcome.result.tests.length, 1);
    assert.equal(outcome.result.tests[0].file, 'tests/a-first.test.js');
    assert.equal(outcome.result.tests[0].exitCode, 3,
      'the retained row reports the truthful INCONCLUSIVE exit code');
    assert.equal(outcome.result.tests[0].attempts[0].cleanup.ok, true,
      'an unknown snapshot never fabricates a native-failure fact');
  });
});

test('the failed-release proof is read once, contained, sticky, and only a literal {ok:true,pending:[]} verifies the boundary', async (t) => {
  // A thenable whose OWN fields look exactly like the healthy proof. The
  // existing shape-only thenable below carries no `ok`/`pending` at all, so it never
  // exercised "superficially healthy fields AND a `then`". Its `then` counts its own
  // invocations -- the synchronous proof read must never invoke it (and if it ever
  // did, it would throw here).
  const healthyFieldsThenable = (() => {
    const calls = { then: 0 };
    return {
      calls,
      proof: {
        ok: true,
        pending: [],
        then() { calls.then += 1; throw new Error('must never invoke then'); },
      },
    };
  })();
  const weird = [
    ['undefined', () => undefined],
    ['null', () => null],
    ['literal false', () => false],
    ['a bare object', () => ({})],
    ['a non-boolean ok', () => ({ ok: 'true', pending: [] })],
    ['a still-pending debt', () => ({ ok: true, pending: [{ leaseId: 'l2-lease-1', attempts: 2, lastOutcome: 'refused' }] })],
    ['an immediately-resolving thenable', () => ({ then(resolve) { resolve({ ok: true, pending: [] }); } })],
    ['a thenable carrying superficially healthy fields', () => healthyFieldsThenable.proof],
    ['a thrown proof', () => { throw Object.assign(new Error('l2 release proof throw'), { code: 'L2_RAW_CLEANUP' }); }],
  ];
  for (const [label, produce] of weird) {
    await t.test(`${label} is unknown and never heals the suite`, async (st) => {
      const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
        reconciliation: { releases: produce },
        // A LATER healthy read must never clear an unreadable proof: the projection
        // a caller would consult after the fact reports no pending release debt.
        snapshot: () => ({ active: [], queued: [], failedReleases: [] }),
      }));
      let receiptExistedAtFinalize = null;
      const outcome = await l2Suite.l2RunSuite(rig, {
        suite: { finalizeSuite: () => { rig.ops.push('finalize'); receiptExistedAtFinalize = fs.existsSync(rig.resultPath); return true; } },
      });
      l2Suite.l2AssertBoundaryOrder(rig, { receiptExistedAtFinalize, expectPublish: false });
      assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'cleanup uncertainty alone never throws an admission over the outcome');
      assert.equal(outcome.result.verdict, 'INCONCLUSIVE');
      assert.equal(outcome.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE, 'the fixed safe cleanup evidence is pinned');
      assert.equal(outcome.result.tests[0].attempts[0].verdict, 'PASS', 'the native attempt fact survives untouched');
      assert.equal(l2Suite.l2CountOp(rig.ops, 'retry-releases'), 1, 'the boundary is marked reached BEFORE it is invoked, so no fallback re-runs it');
      if (label === 'a thenable carrying superficially healthy fields') {
        // Superficially healthy fields are NOT proof: verification is SYNCHRONOUS, so
        // this object owns no verified boundary, its own `then` is never invoked
        // (never awaited, never then-probed), and no cache credit follows.
        assert.equal(healthyFieldsThenable.calls.then, 0,
          'a synchronous proof read never invokes the proof object\'s own then');
        assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'a thenable proof grants no cache credit');
      }
    });
  }

  await t.test('the literal healthy proof is the positive control', async (st) => {
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig());
    let receiptExistedAtFinalize = null;
    const outcome = await l2Suite.l2RunSuite(rig, {
      suite: { finalizeSuite: () => { rig.ops.push('finalize'); receiptExistedAtFinalize = fs.existsSync(rig.resultPath); return true; } },
    });
    l2Suite.l2AssertBoundaryOrder(rig, { receiptExistedAtFinalize, expectPublish: true });
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT);
    assert.equal(outcome.result.verdict, 'PASS');
    assert.equal(outcome.receipt.admissionFailure, undefined, 'a proven boundary carries no uncertainty evidence');
  });
});

test('cleanup-only release uncertainty publishes and returns a truthful partial instead of manufacturing an assertion FAIL', async (t) => {
  await t.test('a refused release with a native PASS and an own-canceled queued sibling is INCONCLUSIVE, never assertion FAIL', async (st) => {
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files: ['tests/a-first.test.js', 'tests/b-second.test.js'],
      releaseFor: (label, call) => (label === 'tests/a-first.test.js' && call === 1 ? 'refuse' : 'success'),
      steer: { 'tests/b-second.test.js': 'abort' },
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'this suite\'s own cleanup refusal is not a genuine operation throw');
    assert.equal(outcome.result.verdict, 'INCONCLUSIVE', 'owned cleanup cancellation alone never becomes an assertion FAIL');
    assert.equal(rig.ops.includes('goto:tests/b-second.test.js:aborted=true'), true,
      'the queued sibling\'s admission is really reached under THIS suite\'s own aborted cleanup signal');
    assert.deepEqual(outcome.result.tests.map((row) => row.file), ['tests/a-first.test.js'], 'the completed native row is retained');
    assert.equal(outcome.result.tests[0].attempts[0].verdict, 'PASS', 'the native PASS fact is untouched');
    assert.equal(outcome.result.tests[0].attempts[0].exitCode, 0);
    assert.equal(outcome.result.tests[0].verdict, 'INCONCLUSIVE');
    assert.equal(outcome.result.tests[0].exitCode, 3);
    assert.equal(outcome.result.neverStarted.includes('tests/b-second.test.js'), true, 'the canceled queued sibling is named, and no row is invented for it');
    assert.deepEqual(outcome.result.startedIncomplete, [], 'a first admission that never started is never reported as started-incomplete');
    assert.equal(rig.spawnFiles.length, 1, 'the canceled sibling never spawned a child');
    assert.equal(rig.children.length, 1, 'exactly one modelled child was ever created');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'acquire:tests/b-second.test.js'), 1, 'no new retry follows cleanup uncertainty');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'release:tests/a-first.test.js'), 1, 'the refused release is attempted exactly once, never a double release');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'cleanup uncertainty grants no cache credit');
    assert.equal(outcome.result.tests[0].attempts[0].cleanup.ok, false);
    assert.equal(outcome.result.tests[0].attempts[0].cleanup.lease.ok, false);
    assert.equal(outcome.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE, 'the fixed safe cleanup evidence is pinned');
  });

  await t.test('a native FAIL with its own refused release stays an overall FAIL and keeps its retained row', async (st) => {
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files: ['tests/a-first.test.js', 'tests/b-second.test.js'],
      failingFor: (file) => String(file).includes('a-first'),
      releaseFor: (label, call) => (label === 'tests/a-first.test.js' && call === 1 ? 'refuse' : 'success'),
      steer: { 'tests/b-second.test.js': 'abort' },
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT);
    assert.equal(outcome.result.verdict, 'FAIL', 'a genuine completed native FAIL survives its own cleanup uncertainty');
    assert.equal(outcome.result.tests[0].verdict, 'FAIL');
    assert.equal(outcome.result.tests[0].exitCode, 1);
    assert.equal(outcome.result.tests[0].attempts[0].verdict, 'FAIL');
    assert.equal(rig.ops.includes('goto:tests/b-second.test.js:aborted=true'), true,
      'the queued sibling\'s admission is really reached under THIS suite\'s own aborted cleanup signal');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0);
  });

  await t.test('a throwing release with a raw payload never leaks that payload into the returned partial', async (st) => {
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({ releaseFor: (label, call) => (call === 1 ? 'throw' : 'success') }));
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT);
    assert.equal(outcome.result.verdict, 'INCONCLUSIVE');
    assert.equal(outcome.result.tests[0].attempts[0].verdict, 'PASS', 'the classified native output is never discarded by a cleanup throw');
    const serialized = JSON.stringify(outcome.receipt);
    for (const raw of ['l2 raw cleanup boom', 'L2_RAW_CLEANUP', '--l2-secret-argv', 'l2-secret-env', 'l2-claim-descriptor']) {
      assert.equal(serialized.includes(raw), false, `no raw cleanup evidence (${raw}) may reach the receipt`);
    }
    assert.equal(outcome.receipt && outcome.receipt.admissionFailure && outcome.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE,
      'the fixed safe cleanup evidence is pinned on the returned partial');
  });
});

test('a genuine late operation primary outranks cleanup-origin cancellation and escapes with its exact value', async (t) => {
  const capture = pfakeTimers.captureProcessOutput();
  const genuine = Object.freeze(Object.assign(new Error('l2 genuine late acquire failure'), { code: 'L2_GENUINE_LATE' }));
  const rig = l2Suite.l2SuiteFixture(t, l2Suite.l2SuiteRig({
    files: ['tests/a-first.test.js', 'tests/b-second.test.js'],
    releaseFor: (label, call) => (label === 'tests/a-first.test.js' && call === 1 ? 'refuse' : 'success'),
    steer: { 'tests/b-second.test.js': 'throw' },
    steerErrors: { 'tests/b-second.test.js': genuine },
  }));
  rig.assertSteerObserved();
  try {
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, genuine, 'the genuine operation value is exact -- not an AbortError, not the cleanup error');
    assert.equal(Object.isFrozen(outcome.escaped), true);
    const late = rig.ops.findIndex((op) => String(op).startsWith('goto:tests/b-second.test.js:'));
    assert.equal(rig.ops[late], 'goto:tests/b-second.test.js:aborted=true',
      'the late sibling really ran under THIS suite\'s own aborted cleanup signal');
    assert.ok(rig.ops.indexOf('release:tests/a-first.test.js') < late,
      'the genuine late primary really happened AFTER this suite\'s own cleanup cancellation');
    assert.ok(outcome.receipt, 'the partial receipt is published before the exact primary is rethrown');
    assert.deepEqual(outcome.receipt.tests.map((row) => row.file), ['tests/a-first.test.js'], 'completed evidence is retained, not discarded');
    assert.equal(outcome.receipt.tests[0].attempts[0].verdict, 'PASS');
    assert.equal(capture.text().includes(`[test-result] ${rig.resultPath}`), true, 'a frozen primary still emits the durable test-result reference');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'no cache credit while the suite is unqualified');
  } finally {
    capture.restore();
  }
});

test('a valid-plan bundle fan-in settles a later held member rerun before it rejects, and retains every completed member row', async (t) => {
  const fanIn = l2Suite.l2FanInFixture(t, 'valid-plan serial rerun fan-in');
  const frozen = Object.freeze(Object.assign(new Error('l2 member rerun sentinel'), { code: 'L2_MEMBER_RERUN' }));
  const ops = [];
  const records = [];
  // A LATER rerun that stays outstanding past the earlier genuine rejection.
  // The tail is serial, so the rejection of member one advances the tail to member
  // two, which this cell then holds open long enough to prove the wrapper did NOT
  // reject early and abandon it. The control is owned AND tracked by the fixture, so
  // a RED cell still opens it and positively joins the nested task before the world
  // is removed.
  const heldRerun = fanIn.hold();
  const members = [
    { name: 'tests/l2-m1.test.js', ok: false, failed: [{ file: 'tests/l2-m1.test.js', test: 'l2 member one' }], blockText: 'not ok 1 - l2 member one\n', durationMs: 5 },
    { name: 'tests/l2-m2.test.js', ok: false, failed: [{ file: 'tests/l2-m2.test.js', test: 'l2 member two' }], blockText: 'not ok 1 - l2 member two\n', durationMs: 6 },
    { name: 'tests/l2-m3.test.js', ok: false, failed: [{ file: 'tests/l2-m3.test.js', test: 'l2 member three' }], blockText: 'not ok 1 - l2 member three\n', durationMs: 7 },
  ];
  const bundleAttempt = {
    attempt: 1,
    verdict: null,
    cause: null,
    bundle: 'l2-bundle',
    bundlePlanValid: true,
    bundleMembers: members,
    bundleMemberCompletionAuthority: members.map((member) => member.name),
    bundleCleanupFailure: false,
    starved: false,
    timedOut: false,
    cancelled: false,
    startedAt: CONTROLLED_NATIVE_STARTED_AT,
    finishedAt: CONTROLLED_NATIVE_FINISHED_AT,
    durationMs: CONTROLLED_NATIVE_DURATION_MS,
    exitCode: 1,
    signal: null,
    records: [],
    failed: [],
    skips: [],
    quarantined: [],
    cleanup: pfakeTimers.controlledCleanupProof(),
    resources: {},
    inFlightAtStart: 0,
    hostLoad1m: 0,
    hostIdleCores: 9,
    foreignTestProcs: 0,
    brokerSlots: null,
    outputBytes: 0,
    outputPath: null,
    outputDigest: null,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    spawnErrorCode: null,
    rootExists: true,
    terminalSummaryComplete: false,
    failureOutput: '',
    cpuSecondsAtKill: -1,
    cpuSecondsAtGraceArm: -1,
    idleCoresAtKill: -1,
    budgetMs: 0,
  };
  const launcher = new S.LogicalPublicationLauncher({
    scheduler: {
      async acquire() { throw new Error('the controlled bundle rig never acquires a host slot'); },
      snapshot: () => ({ active: [], queued: [] }),
      inFlightCount: () => 0,
      retryFailedAdmissions: () => ({ ok: true, pending: [] }),
      retryFailedReleases: () => ({ ok: true, pending: [] }),
    },
    registry: l2Suite.l2SuiteRegistryDouble(),
    resultCache: { lookup: () => null, record: (...args) => records.push(args) },
  });
  launcher._runAttempt = async (options) => {
    const label = options.fileSpec.bundle ? `bundle:${options.fileSpec.bundle.id}` : options.fileSpec.file;
    ops.push(`attempt:${label}:${options.attempt}`);
    if (options.fileSpec.bundle) return bundleAttempt;
    if (options.fileSpec.file === 'tests/l2-m2.test.js') {
      // The HELD later task: outstanding until this cell opens its control. Tracked
      // the moment it exists -- a wrapper that rejected early (a RED cell) leaves
      // this modelled work running, and teardown must join it before it deletes the
      // world rather than deleting paths underneath live work.
      return fanIn.track(`held member rerun ${label}`, (async () => {
        await heldRerun.promise;
        ops.push(`held-released:${label}`);
        return { ...pfakeTimers.controlledNativePass(), attempt: 2, durationMs: 11 };
      })());
    }
    if (options.fileSpec.file === 'tests/l2-m3.test.js') {
      return { ...pfakeTimers.controlledNativePass(), attempt: 2, durationMs: 12 };
    }
    ops.push(`reject:${label}`);
    throw frozen;
  };
  let escaped = S.L2_SUITE_NO_SETTLEMENT;
  let result = null;
  let suiteSettled = false;
  const pending = fanIn.track('the tracked suite task', launcher.runSuite({
    project: 'ctm', rootDir: fanIn.world, runRoot: fanIn.runRoot, lane: 'unit', tree: S.L2_SUITE_TREE,
    files: [{ bundle: { id: 'l2-bundle', files: members.map((member) => member.name) }, resources: ['pure'] }],
  }).then((value) => { suiteSettled = true; result = value; return value; }, (error) => { suiteSettled = true; escaped = error; throw error; }));
  pending.catch(() => { /* observed through `escaped` */ });
  let discriminatorFailure = null;
  try {
    // Wait for the LATER held task to really start before judging settlement: a
    // fail-fast nested fan-in would already have rejected (and abandoned it).
    await S.l2SuiteWaitFor(() => ops.includes('attempt:tests/l2-m2.test.js:2'), {
      intervalMs: 10, label: 'l2 bundle fan-in: the later held member rerun really started',
    });
    assert.equal(suiteSettled, false, 'the bundle wrapper must not reject while a later member rerun is still outstanding');
  } catch (error) {
    // Kept, never swallowed: the held control is still opened below and the tracked
    // join still has to be proven before this cell may read any receipt.
    discriminatorFailure = error;
  } finally {
    heldRerun.open();
  }
  // Positively join EVERY tracked task with a BOUND. An unsettled wrapper or nested
  // task is reported here (instead of being awaited forever), and the fixture's own
  // teardown then keeps the world because its join cannot be proven either.
  const unproven = await fanIn.joinTracked();
  assert.deepEqual(unproven, [], `every tracked fan-in task must settle before its receipts are read (unproven: ${unproven.join(', ')})`);
  if (discriminatorFailure) throw discriminatorFailure;
  const resultPath = path.join(fanIn.runRoot, ...S.CTM_UNIT_RESULT_RELATIVE_PATH);
  assert.equal(escaped, frozen, 'the exact FIRST genuine rejection escapes, never a wrapper error');
  assert.ok(ops.indexOf('reject:tests/l2-m1.test.js') < ops.indexOf('attempt:tests/l2-m2.test.js:2'),
    'the genuine rejection really preceded the later held task');
  assert.ok(ops.includes('attempt:tests/l2-m3.test.js:2'), 'the LAST member rerun was joined too, not abandoned');
  assert.ok(ops.indexOf('attempt:tests/l2-m3.test.js:2') > ops.indexOf('held-released:tests/l2-m2.test.js'),
    'the tail drained every earlier held task before the last one');
  assert.equal(result, null);
  const partial = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.deepEqual(partial.tests.map((row) => row.file), ['tests/l2-m2.test.js', 'tests/l2-m3.test.js'],
    'every completed member row survives the enclosing bundle wrapper rejection, deduped by file');
  for (const row of partial.tests) {
    assert.equal(row.verdict, 'FLAKY', 'a retained row keeps its own real attempt pair');
    assert.equal(row.attempts.length, 2);
    assert.equal(row.attempts[0].verdict, 'FAIL', 'the member\'s own COMPLETED first attempt is retained, not lost');
    assert.equal(row.attempts[1].verdict, 'PASS');
  }
  // Provenance: a member whose row was really assembled reported a completed
  // depth-0 record, so it may never be claimed as never started -- not even when a
  // LATER member's rerun is the genuine failure. (Member one's own rerun IS that
  // genuine primary, so no row is assembled for it here; the tail-cancellation test
  // below is where a completed attempt must survive its own canceled retry.)
  for (const row of partial.tests) {
    assert.equal(partial.neverStarted.includes(row.file), false, `${row.file} completed and is never "never started"`);
  }
  assert.equal(partial.neverStarted.includes('tests/l2-m3.test.js'), false,
    'the last member completed after the earlier genuine rejection and is never "never started"');
  assert.deepEqual(records, [], 'a suite that never reached its boundary grants no cache credit');
});

// The INVALID-plan fan-in runs its unfinished members as fresh
// singles CONCURRENTLY. A genuine rejection from one of them must not let the
// wrapper reject while another fresh single is still outstanding, and the two
// completed siblings must still be retained.
test('an invalid-plan bundle fan-in joins every concurrent fresh single before it rejects', async (t) => {
  const fanIn = l2Suite.l2FanInFixture(t, 'invalid-plan concurrent fallback fan-in');
  const frozen = Object.freeze(Object.assign(new Error('l2 fresh single sentinel'), { code: 'L2_FRESH_SINGLE' }));
  const ops = [];
  const records = [];
  // The concurrent sibling stays outstanding on purpose: it is this cell's
  // discriminator that the fan-in did not reject while a fresh single was still
  // live. The control is owned AND tracked by the fixture, so a RED cell still opens
  // it and positively joins the nested task before the world is removed.
  const held = fanIn.hold();
  const freshFiles = ['tests/l2-f1.test.js', 'tests/l2-f2.test.js', 'tests/l2-f3.test.js'];
  // The bundle PROCESS is unattributable (no plan, no member records), which is
  // exactly the path that re-queues every unfinished member as a fresh single.
  const bundleAttempt = {
    attempt: 1, verdict: null, cause: null, bundle: 'l2-invalid-bundle', bundlePlanValid: false,
    bundleMembers: [], bundleMemberCompletionAuthority: [], bundleCleanupFailure: false,
    starved: false, timedOut: false, cancelled: false, exitCode: 1, signal: null,
    startedAt: CONTROLLED_NATIVE_STARTED_AT, finishedAt: CONTROLLED_NATIVE_FINISHED_AT,
    durationMs: CONTROLLED_NATIVE_DURATION_MS, records: [], failed: [], skips: [], quarantined: [],
    cleanup: pfakeTimers.controlledCleanupProof(), resources: {}, inFlightAtStart: 0, hostLoad1m: 0, hostIdleCores: 9,
    foreignTestProcs: 0, brokerSlots: null, outputBytes: 0, outputPath: null, outputDigest: null,
    outputTruncated: false, stdout: '', stderr: '', spawnErrorCode: null, rootExists: true,
    terminalSummaryComplete: false, failureOutput: '', cpuSecondsAtKill: -1, cpuSecondsAtGraceArm: -1,
    idleCoresAtKill: -1, budgetMs: 0,
  };
  const launcher = new S.LogicalPublicationLauncher({
    scheduler: {
      async acquire() { throw new Error('the controlled bundle rig never acquires a host slot'); },
      snapshot: () => ({ active: [], queued: [] }),
      inFlightCount: () => 0,
      retryFailedAdmissions: () => ({ ok: true, pending: [] }),
      retryFailedReleases: () => ({ ok: true, pending: [] }),
    },
    registry: l2Suite.l2SuiteRegistryDouble(),
    resultCache: { lookup: () => null, record: (...args) => records.push(args) },
  });
  launcher._runAttempt = async (options) => {
    const label = options.fileSpec.bundle ? `bundle:${options.fileSpec.bundle.id}` : options.fileSpec.file;
    ops.push(`attempt:${label}:${options.attempt}`);
    if (options.fileSpec.bundle) return bundleAttempt;
    if (options.fileSpec.file === 'tests/l2-f2.test.js') {
      // Tracked the moment it exists, so teardown joins this modelled work even when
      // the wrapper rejected early and nobody awaits it any more.
      return fanIn.track(`held fresh single ${label}`, (async () => {
        await held.promise;
        ops.push('held-released:tests/l2-f2.test.js');
        return { ...pfakeTimers.controlledNativePass() };
      })());
    }
    if (options.fileSpec.file === 'tests/l2-f1.test.js') {
      ops.push(`reject:${label}`);
      throw frozen;
    }
    return { ...pfakeTimers.controlledNativePass() };
  };
  let escaped = S.L2_SUITE_NO_SETTLEMENT;
  let result = null;
  let suiteSettled = false;
  const pending = fanIn.track('the tracked suite task', launcher.runSuite({
    project: 'ctm', rootDir: fanIn.world, runRoot: fanIn.runRoot, lane: 'unit', tree: S.L2_SUITE_TREE,
    files: [{ bundle: { id: 'l2-invalid-bundle', files: freshFiles }, resources: ['pure'] }],
  }).then((value) => { suiteSettled = true; result = value; return value; }, (error) => { suiteSettled = true; escaped = error; throw error; }));
  pending.catch(() => { /* observed through `escaped` */ });
  let discriminatorFailure = null;
  try {
    await S.l2SuiteWaitFor(() => ops.includes('attempt:tests/l2-f2.test.js:1'), {
      intervalMs: 10, label: 'l2 invalid-plan fan-in: the held fresh single really started',
    });
    assert.equal(suiteSettled, false, 'the fan-in must not reject while a concurrent fresh single is still outstanding');
  } catch (error) {
    // Kept, never swallowed: the held control is still opened below and the tracked
    // join still has to be proven before this cell may read any receipt.
    discriminatorFailure = error;
  } finally {
    held.open();
  }
  // Positively join EVERY tracked task (the suite task and every nested fresh
  // single) with a BOUND before anything is read or removed.
  const unproven = await fanIn.joinTracked();
  assert.deepEqual(unproven, [], `every tracked fan-in task must settle before its receipts are read (unproven: ${unproven.join(', ')})`);
  if (discriminatorFailure) throw discriminatorFailure;
  assert.equal(escaped, frozen, 'the exact first genuine rejection escapes');
  assert.equal(result, null);
  assert.equal(ops.includes('held-released:tests/l2-f2.test.js'), true, 'the held sibling was really joined before the rejection was observed');
  const partial = JSON.parse(fs.readFileSync(path.join(fanIn.runRoot, ...S.CTM_UNIT_RESULT_RELATIVE_PATH), 'utf8'));
  assert.deepEqual(partial.tests.map((row) => row.file).sort(), ['tests/l2-f2.test.js', 'tests/l2-f3.test.js'],
    'both completed fresh singles are retained even though a sibling rejected');
  for (const row of partial.tests) assert.equal(row.verdict, 'PASS');
  assert.deepEqual(records, [], 'a suite that never reached its boundary grants no cache credit');
});