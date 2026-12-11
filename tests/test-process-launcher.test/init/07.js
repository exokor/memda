'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const l2Suite = require('../parts/02-l2-suite');
const pr1Modules = require('../parts/03-r1-modules');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const L2_DEADLINE_A_HELD = 'tests/a-held.test.js';



// C9/C3: this suite's OWN cleanup cancellation must never be manufactured into an
// assertion FAIL or a flake/cache credit, and must never swallow a genuine failure
// that merely happens to be NAMED AbortError.
test('L2 suite: an own-canceled tail preserves the completed native FAIL, and a body error merely named AbortError is still the genuine primary', async (t) => {
  function nativeFailReceipt() {
    return {
      ...pfakeTimers.controlledNativePass(), attempt: 1, verdict: 'FAIL', cause: 'assertion', exitCode: 1,
      records: [{ name: 'l2 native failing identity', ok: false }], failed: [{ test: 'l2 native failing identity' }],
    };
  }

  await t.test('L2 suite: a cleanup abort observed BEFORE the retry is enqueued keeps the completed native FAIL and runs no rerun', async (st) => {
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files: ['tests/a-first.test.js', 'tests/b-second.test.js'],
      releaseFor: (label, call) => (label === 'tests/a-first.test.js' && call === 1 ? 'refuse' : 'success'),
      attemptsFor: { 'tests/b-second.test.js': 2 },
      hold: { 'tests/a-first.test.js': true },
    }));
    const reruns = [];
    const realRunAttempt = S.LogicalPublicationLauncher.prototype._runAttempt.bind(rig.launcher);
    rig.launcher._runAttempt = async (options) => {
      if (options.fileSpec.file !== 'tests/b-second.test.js') return realRunAttempt(options);
      rig.ops.push(`attempt:tests/b-second.test.js:${options.attempt}`);
      if (options.attempt === 1) {
        // The retry decision is made with THIS suite's own cleanup cancellation
        // already observed, so no rerun may be enqueued.
        await rig.releaseRequested;
        return nativeFailReceipt();
      }
      reruns.push(options.attempt);
      return { ...pfakeTimers.controlledNativePass(), attempt: options.attempt };
    };
    const run = l2Suite.l2RunSuite(rig);
    await S.l2SuiteWaitFor(() => rig.ops.includes('attempt:tests/b-second.test.js:1'), {
      intervalMs: 10, label: 'l2 canceled-tail: the failing first attempt really ran',
    });
    rig.controls.get('tests/a-first.test.js').close();
    const outcome = await run;
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT);
    assert.deepEqual(reruns, [], 'no new retry may follow this suite\'s own cleanup cancellation');
    const row = outcome.result.tests.find((entry) => entry.file === 'tests/b-second.test.js');
    assert.ok(row, 'the failed file keeps a row');
    assert.equal(row.verdict, 'FAIL', 'the completed native FAIL is the terminal evidence, not a derived cancellation');
    assert.equal(row.attempts.length, 1, 'exactly the completed first attempt is recorded');
    assert.equal(row.attempts[0].verdict, 'FAIL');
    assert.equal(row.exitCode, 1);
    assert.equal(outcome.result.neverStarted.includes('tests/b-second.test.js'), false,
      'a file with a completed attempt record is never reported as never started, even though its retry was canceled');
    assert.equal(outcome.result.verdict, 'FAIL', 'a real completed native FAIL keeps the suite at FAIL1');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'no cache/streak credit follows cleanup cancellation');
  });

  // There is deliberately NO unit subcase here for "a cleanup abort cancels an
  // ALREADY QUEUED tail admission". It was removed as a LOGICALLY UNREACHABLE
  // duplicate oracle, not to drop coverage:
  //   * the real suite enqueues a rerun on `TailRerunQueue`, and `_drain()` starts a
  //     queued job only once `outstanding === 0` (bin/test-process-launcher.js:1101-1102);
  //     while any earlier first-attempt unit is unfinished, no rerun can reach an
  //     admission at all;
  //   * this file's own scheduler double has no queue to be trapped in -- it THROWS
  //     `l2 suite fixture: unexpected host-slot queueing` for any non-steered second
  //     acquisition (see `state.held >= 1 && !steer[label]` above), so an in-process
  //     "queued tail" state cannot be produced without inventing a fake failure;
  //   * finishing the held first-attempt work is exactly what triggers this suite's
  //     own cleanup abort, and the abort is checked BEFORE enqueueing a retry and
  //     again before its admission -- so the retry never reaches the admission this
  //     oracle asserted on.
  // The two reachable halves stay here: the before-enqueue control immediately above
  // (no rerun may follow an observed cleanup abort) and the body-AbortError control
  // immediately below (a name alone is never an owned admission cancellation). The
  // queued-admission cancellation itself is proved at its REAL stage, with a real
  // scheduler, a real queue and a real native child, by the integration cell
  // `L2 suite: a real queued tail admission is canceled by the suite's own cleanup
  // observer and the first native FAIL survives`.
  // Scheduling is NOT changed to fit an oracle: see "Don't change
  // production scheduling to fit it".
  await t.test('L2 suite: a body error merely NAMED AbortError is a genuine primary, never an owned admission cancellation', async (st) => {
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({ files: ['tests/a-first.test.js'] }));
    const bodyAbort = Object.assign(new Error('l2 body error named AbortError'), { name: 'AbortError' });
    rig.launcher._runAttempt = async () => { throw bodyAbort; };
    const outcome = await l2Suite.l2RunSuite(rig, { awaitRelease: false });
    assert.equal(outcome.escaped, bodyAbort, 'the exact value escapes: a name alone is never this suite\'s own cancellation');
    assert.ok(outcome.receipt, 'a genuine operation failure still publishes its partial receipt');
    assert.equal(outcome.receipt.harnessFailure.message, bodyAbort.message);
    assert.deepEqual(outcome.receipt.tests, []);
    assert.equal(rig.ops.some((op) => String(op).startsWith('admission:')), false,
      'the failure never reached an admission stage, so nothing here may be classified as an owned admission cancellation');
    assert.deepEqual(rig.records, [], 'a genuine body failure grants no cache credit');
    assert.equal(l2Suite.l2CountOp(rig.ops, 'retry-admissions'), 1);
  });
});

test('L2 suite: a poisoned registry projection or unreadable primary code can never replace the genuine operation primary', async (t) => {
  const files = ['tests/a-first.test.js', 'tests/b-second.test.js'];

  await t.test('L2 suite: a throwing registry snapshot is contained and invents no started fact', async (st) => {
    const genuine = Object.freeze(Object.assign(new Error('l2 genuine admission sentinel'), { code: 'L2_GENUINE_ADMISSION' }));
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files,
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
      registrySnapshot: () => { throw Object.assign(new Error('l2 registry snapshot fault'), { code: 'L2_REGISTRY_FAULT' }); },
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, genuine, 'the genuine primary keeps its exact identity');
    assert.ok(outcome.receipt, 'the partial receipt is still persisted');
    assert.deepEqual(outcome.receipt.tests.map((row) => row.file), ['tests/a-first.test.js']);
    assert.equal(outcome.receipt.neverStarted.includes('tests/b-second.test.js'), true, 'started facts come from the captured contracts, not from a refused registry read');
    assert.equal(outcome.receipt.neverStarted.includes('tests/a-first.test.js'), false, 'a completed file is never reported as never started');
    assert.equal(JSON.stringify(outcome.receipt).includes('L2_REGISTRY_FAULT'), false);
  });

  await t.test('L2 suite: a throwing children getter is contained and invents no started fact', async (st) => {
    const genuine = Object.freeze(Object.assign(new Error('l2 genuine admission sentinel two'), { code: 'L2_GENUINE_ADMISSION' }));
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files,
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
      registrySnapshot: () => ({ generation: 'l2-poisoned', children: { get length() { throw new Error('l2 poisoned children getter'); } } }),
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, genuine, 'a hostile children projection cannot replace the primary either');
    assert.ok(outcome.receipt);
    assert.equal(outcome.receipt.neverStarted.includes('tests/b-second.test.js'), true);
  });

  await t.test('L2 suite: an unreadable primary code is classified and projected without masking the original', async (st) => {
    const genuine = new Error('l2 primary with an unreadable code');
    Object.defineProperty(genuine, 'code', { get() { throw new Error('l2 poisoned code getter'); }, configurable: true });
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files,
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, genuine, 'the exact original value escapes');
    assert.ok(outcome.receipt, 'the receipt is still persisted');
    const evidence = outcome.receipt.admissionFailure || outcome.receipt.harnessFailure;
    assert.ok(evidence, 'a fixed safe projection is attached');
    assert.equal(typeof evidence.code, 'string');
    assert.equal(typeof evidence.message, 'string');
  });

  // G2 #3a (approved D1/AC9): `Array.isArray` PIERCES a Proxy, so an array-proxy
  // whose `length` projection faults is the case a plain object with a throwing
  // length getter does not cover. The earlier genuine admission rejection must still
  // escape EXACTLY, and a hostile length/iteration in the reporting path must not
  // invent a started fact.
  await t.test('L2 suite: a hostile registry children length projection cannot replace the genuine primary or invent a started fact', async (st) => {
    const genuine = Object.freeze(Object.assign(new Error('l2 genuine admission sentinel hostile length'), { code: 'L2_GENUINE_ADMISSION' }));
    const projectionError = Object.freeze(Object.assign(new Error('l2 hostile registry length projection'), { code: 'L2_REGISTRY_LENGTH' }));
    let lengthReads = 0;
    const hostileChildren = new Proxy([], {
      get(target, key, receiver) {
        if (key === 'length') { lengthReads += 1; throw projectionError; }
        return Reflect.get(target, key, receiver);
      },
    });
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files,
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
      registrySnapshot: () => ({ generation: 'l2-hostile-length', children: hostileChildren }),
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, genuine, 'the genuine steered admission value keeps its exact identity');
    assert.equal(lengthReads >= 1, true, 'the hostile length projection was really reached, so this containment is not vacuous');
    const serialized = JSON.stringify(outcome.receipt ?? null);
    assert.equal(serialized.includes('l2 hostile registry length projection'), false, 'no raw projection error reaches the receipt');
    assert.equal(serialized.includes('L2_REGISTRY_LENGTH'), false, 'no raw projection code reaches the receipt');
    // A receipt is acceptable here; a FABRICATED started fact is not. The captured
    // contracts and the real on-disk evidence stay the only start authority.
    if (outcome.receipt) {
      assert.equal(outcome.receipt.neverStarted.includes('tests/b-second.test.js'), true,
        'a refused registry projection invents no started fact');
      assert.equal(outcome.receipt.neverStarted.includes('tests/a-first.test.js'), false,
        'a completed file is never reported as never started');
      assert.equal(outcome.receipt.tests.map((row) => row.file).includes('tests/b-second.test.js'), false,
        'no row is fabricated for the admission that never started');
    }
    // AC6: a refused projection suppresses nothing wholesale -- A's independent row keeps
    // its own eligibility, and B never earns credit.
    l2Suite.l2AssertIndependentCacheAuthority(rig, outcome);
  });

  // G2 #3b (approved D1/AC9): the FINITE rejected-operation reporting boundary. The
  // completed native row is internally retained BEFORE the user progress callback, so
  // a hostile `attempts` projection installed by that callback must not be able to
  // replace the error the callback itself throws -- and a receipt that cannot be
  // projected must not be falsely claimed.
  await t.test('L2 suite: a poisoned retained-row projection cannot replace the user callback error or claim a receipt', async (st) => {
    const genuine = Object.freeze(Object.assign(new Error('l2 genuine callback primary'), { code: 'L2_GENUINE_CALLBACK' }));
    const poisonError = Object.freeze(Object.assign(new Error('l2 poisoned retained-row projection'), { code: 'L2_POISONED_ROW' }));
    let poisonReads = 0;
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files: ['tests/a-first.test.js'],
      onFileComplete(row) {
        // This row was already retained by the suite's own internal observer; the
        // hostile projection is installed here and the genuine error is thrown after.
        Object.defineProperty(row, 'attempts', {
          configurable: true,
          get() { poisonReads += 1; throw poisonError; },
        });
        throw genuine;
      },
    }));
    const capture = pfakeTimers.captureProcessOutput();
    let escapedSet = false;
    let escapedValue = null;
    try {
      const outcome = await l2Suite.l2RunSuite(rig);
      escapedSet = outcome.escaped !== S.L2_SUITE_NO_SETTLEMENT;
      escapedValue = outcome.escaped;
      // An explicit thrown FACT (never `error` truthiness): the suite threw rather
      // than returning a receipt.
      assert.equal(escapedSet, true, 'the suite really threw; it did not return a receipt');
      assert.ok(Object.is(escapedValue, genuine),
        'the EXACT frozen callback error escapes, never the poisoned row projection');
      assert.equal(poisonReads >= 1, true, 'the poisoned row projection was really reached, so this case is not vacuous');
      assert.equal(l2Suite.l2CountOp(rig.ops, 'publish'), 0, 'a row whose cache intent was discarded publishes nothing');
      // A durable reference may be claimed ONLY for a receipt that really exists.
      assert.equal(capture.text().includes('[test-result] '), outcome.receipt !== null,
        'a durable reference is claimed exactly when the receipt really exists');
    } finally {
      capture.restore();
    }
  });

  // G2 #3c (approved D1/AC9): a genuine admission error whose `code` counts its OWN
  // reads. Classification must run on ONE guarded plain projection, so the getter is
  // read exactly once and the evidence carries that captured code -- never a second
  // raw read.
  await t.test('L2 suite: a genuine admission code getter is read exactly once and its captured code classifies the failure', async (st) => {
    let codeReads = 0;
    const genuine = new Error('l2 genuine admission sentinel with a counted code');
    Object.defineProperty(genuine, 'code', {
      configurable: true,
      get() { codeReads += 1; return 'TEST_RESOURCE_ADMISSION_TIMEOUT'; },
    });
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files,
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, genuine, 'the exact original value escapes');
    assert.equal(codeReads, 1, 'the genuine code is read exactly ONCE, never re-read by a raw classifier');
    assert.ok(outcome.receipt, 'the partial receipt is still persisted');
    assert.equal(outcome.receipt.admissionFailure.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT',
      'the evidence carries the code captured by that single guarded read');
    assert.equal(outcome.receipt.harnessFailure, undefined, 'a coded admission failure is never also a harness failure');
    l2Suite.l2AssertIndependentCacheAuthority(rig, outcome);
  });

  // G2 #3d (approved D1/AC9): a NON-STRING code must never be coerced. No arbitrary
  // `toString`/`valueOf` may run while classifying the primary, and the failure keeps
  // a safe string harness projection.
  await t.test('L2 suite: a non-string genuine code is never coerced and keeps a safe string harness projection', async (st) => {
    let coercions = 0;
    const hostileCode = {
      toString() { coercions += 1; throw new Error('l2 hostile code coercion'); },
      valueOf() { coercions += 1; throw new Error('l2 hostile code coercion'); },
    };
    const genuine = Object.assign(new Error('l2 genuine primary with a hostile code object'), { code: hostileCode });
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files,
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.equal(outcome.escaped, genuine, 'the exact original value escapes');
    assert.equal(coercions, 0, 'a non-string code is never coerced (no arbitrary toString/valueOf)');
    assert.ok(outcome.receipt, 'the partial receipt is still persisted');
    assert.equal(outcome.receipt.harnessFailure.code, 'TEST_HARNESS_ERROR',
      'a non-string code projects the fixed safe harness code');
    assert.equal(outcome.receipt.admissionFailure, undefined, 'a non-string code is never classified as an admission failure');
    assert.equal(typeof outcome.receipt.harnessFailure.message, 'string');
    assert.equal(JSON.stringify(outcome.receipt).includes('l2 hostile code coercion'), false,
      'no raw coercion failure reaches the receipt');
    l2Suite.l2AssertIndependentCacheAuthority(rig, outcome);
  });

  // G5 #2 (approved D1/AC9): the SAME reporting boundary must also contain the
  // CLASSIFICATION read. `primaryValue instanceof InfraRootMissingError` performs
  // `[[GetPrototypeOf]]` on the primary (an operation the reporting `try` does not
  // wrap), so a Proxy whose `getPrototypeOf` trap throws can replace the genuine
  // primary with its own reporting fault before any containment is entered.
  //
  // The trap is COUNTED, so a green result cannot be vacuous, and the identity check
  // goes through `Object.is` inside `assert.ok` so that a FAILING assertion can never
  // itself format (and therefore re-enter) the hostile Proxy.
  await t.test('L2 suite: a hostile getPrototypeOf trap never replaces the genuine thrown Proxy primary', async (st) => {
    const reportingError = Object.freeze(Object.assign(new Error('l2 hostile getPrototypeOf reporting fault'), { code: 'L2_PROTOTYPE_TRAP' }));
    let trapReads = 0;
    const coercions = { count: 0 };
    const genuine = new Proxy(new Error('l2 genuine proxy primary'), {
      getPrototypeOf() { trapReads += 1; throw reportingError; },
      get(target, key, receiver) {
        if (key === 'toString' || key === 'valueOf' || key === Symbol.toPrimitive) coercions.count += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    const rig = l2Suite.l2SuiteFixture(st, l2Suite.l2SuiteRig({
      files,
      steer: { 'tests/b-second.test.js': 'throw' },
      steerErrors: { 'tests/b-second.test.js': genuine },
    }));
    rig.assertSteerObserved();
    const outcome = await l2Suite.l2RunSuite(rig);
    assert.ok(Object.is(outcome.escaped, genuine),
      'the EXACT thrown Proxy primary escapes, never the classification fault it provoked');
    assert.ok(trapReads >= 1,
      'the hostile getPrototypeOf trap was really reached, so this containment is not vacuous');
    assert.equal(coercions.count, 0,
      'the hostile value is never coerced (no arbitrary toString/valueOf/Symbol.toPrimitive read)');
    if (outcome.receipt) {
      const serialized = JSON.stringify(outcome.receipt);
      assert.equal(serialized.includes('l2 hostile getPrototypeOf reporting fault'), false,
        'no raw classification-fault message reaches the receipt');
      assert.equal(serialized.includes('L2_PROTOTYPE_TRAP'), false,
        'no raw classification-fault code reaches the receipt');
    }
    // No receipt/reference/cache is INVENTED either way: a receipt is acceptable when
    // the safe classification/fallback can truthfully persist it, and the independent
    // A row keeps its EXISTING eligibility exactly then.
    l2Suite.l2AssertIndependentCacheAuthority(rig, outcome);
  });
});

// ---------------------------------------------------------------------------
// G5 #3 (approved AC3/AC4/AC9): the ORDER between this suite's first native
// deadline and its own cleanup abort, observed through the ACTUAL `_runAttempt`.
//
// Review found that `terminate(reason)` overwrites `timedOut`/`cancelled` on EVERY
// call: a later cleanup abort erases an earlier genuine deadline, and a deadline
// reached only AFTER the abort re-flags the attempt. Neither direction may be
// "fixed" by a blanket `hasNativeFailure`-after-abort row filter, because that would
// resurrect the second case as a fabricated FAIL. Both directions are pinned below.
//
// Both files are the EXISTING modelled rig children: in-process EventEmitters whose
// `pid` is `Number.NaN`, so the launcher's own `safeKillTree` / `sampleProcessGroupTree`
// / `processGroupCpuSeconds` guards refuse them before any real signal or probe. Every
// receipt is produced by the source itself through the ACTUAL `_runAttempt` -- nothing
// is fabricated, and no source seam is added. The ONE deliberate seam is a
// TRANSPARENT `global.setTimeout` delegator that returns the REAL timer unchanged and
// only REMEMBERS the callback the source registered for a-held's unique configured
// `processTimeoutMs`, so a deadline can be fired deterministically without advancing
// the wall clock, mocking source logic, or invoking anything the source did not
// itself schedule. a-held's configured deadline (61001 ms) is unique to that file, so
// the captured callback can only ever be a-held's own.
// ---------------------------------------------------------------------------





test('L2 suite: the first native deadline is preserved, and a deadline reached only after the suite\'s own cleanup abort never fabricates a FAIL', async (t) => {
  await t.test('L2 suite: a native deadline that fires BEFORE the suite\'s own cleanup abort keeps its genuine FAIL row', async (st) => {
    const cell = await l2Suite.l2RunDeadlineOrderCase(st, { deadlineFirst: true });
    assert.equal(cell.deadlineFiredWhileLive, true,
      'the source deadline really fired while its modelled child was still live');
    assert.equal(cell.abortWitnessedWhileLive, true,
      'the suite\'s own cleanup abort was witnessed while a-held was still live');
    const outcome = cell.outcome;
    assert.ok(outcome, 'the suite really settled');
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT,
      'this suite\'s own cleanup refusal is not a genuine operation throw');
    assert.ok(outcome.result, 'the truthful partial is RETURNED');
    const aRow = outcome.result.tests.find((row) => row.file === L2_DEADLINE_A_HELD);
    assert.ok(aRow, 'the deadline-failed file keeps its own adjudicated row, not only a started-incomplete marker');
    assert.equal(aRow.attempts.length, 1, 'exactly the one modelled attempt is recorded');
    // The ORIGINAL timeout fact is what this case exists to preserve: the later
    // cleanup abort may not erase it. Nothing is asserted about how `cancelled` is
    // represented beyond truthful preservation.
    assert.equal(aRow.attempts[0].timedOut, true,
      'the original native deadline fact is never erased by the later cleanup abort');
    assert.equal(aRow.verdict, 'FAIL', 'a genuine PRE-abort deadline keeps its row at FAIL');
    assert.equal(aRow.exitCode, 1);
    assert.equal(outcome.result.verdict, 'FAIL', 'and the suite stays at FAIL1');
    assert.equal(outcome.result.startedIncomplete.includes(L2_DEADLINE_A_HELD), false,
      'an adjudicated deadline row is never reduced to started-incomplete');
    assert.equal(outcome.result.neverStarted.includes(L2_DEADLINE_A_HELD), false,
      'a file that really started is never reported as never started');
    assert.equal(l2Suite.l2CountOp(cell.rig.ops, 'publish'), 0, 'no cache credit follows cleanup uncertainty');
  });

  // The DISCRIMINATING control: a deadline reached only AFTER this suite's own
  // cleanup abort is DERIVATIVE. It must stay started-incomplete and must never be
  // promoted into an independent native failure -- which is exactly what a blanket
  // `hasNativeFailure`-after-abort row filter would do.
  await t.test('L2 suite: a deadline reached only AFTER the suite\'s own cleanup abort never becomes an adjudicated FAIL', async (st) => {
    const cell = await l2Suite.l2RunDeadlineOrderCase(st, { deadlineFirst: false });
    assert.equal(cell.abortWitnessedWhileLive, true,
      'the suite\'s own cleanup abort was positively witnessed while a-held was still live');
    assert.equal(cell.deadlineFiredWhileLive, true,
      'the later deadline really fired while a-held was still live, so this control is not vacuous');
    assert.ok(cell.rawARow, 'the source really produced a raw a-held row; the deadline callback reached the source');
    assert.equal(cell.rawARow.attempts.length, 1, 'exactly the one modelled attempt exists');
    const outcome = cell.outcome;
    assert.ok(outcome, 'the suite really settled');
    assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'this suite\'s own cleanup refusal is not a genuine operation throw');
    assert.ok(outcome.result, 'the truthful partial is RETURNED');
    assert.equal(outcome.result.verdict, 'INCONCLUSIVE',
      'a deadline reached only AFTER the suite\'s own abort is derivative and never becomes an assertion FAIL');
    assert.equal(outcome.result.tests.some((row) => row.file === L2_DEADLINE_A_HELD), false,
      'no adjudicated row may be manufactured for the post-abort deadline');
    assert.equal(outcome.result.startedIncomplete.includes(L2_DEADLINE_A_HELD), true,
      'the canceled held body stays started-incomplete');
    assert.equal(outcome.result.neverStarted.includes(L2_DEADLINE_A_HELD), false,
      'it really started, so it is never reported as never started');
    assert.equal(l2Suite.l2CountOp(cell.rig.ops, 'publish'), 0, 'no cache credit either');
  });
});

test('R1 timer ledger retains a fired interval until its explicit disposal', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const timers = pr1Modules.r1TrackTimers();
  let calls = 0;
  const interval = setInterval(() => { calls += 1; }, 10);
  try {
    t.mock.timers.tick(10);
    assert.equal(calls, 1);
    assert.deepEqual(timers.pending(), [{ kind: 'interval', ms: 10 }],
      'an interval remains owned after firing; firing is not disposal');
    clearInterval(interval);
    assert.deepEqual(timers.pending(), []);
  } finally {
    clearInterval(interval);
    timers.restore();
  }
});

test('R1 scheduler release capability: only genuine minted logical leases are capable, and unknown handles are never read', async (t) => {
  const { fixture, schedulerModule } = pr1Modules.r1Modules();
  assert.equal(
    typeof schedulerModule.getSchedulerReleaseWaiter,
    'function',
    'R1 requires tools/test-resource-scheduler.js to EXPORT getSchedulerReleaseWaiter(lease): a property-free lookup returning the minted release waiter for a genuine returned scheduler lease, and null for anything else',
  );
  const getWaiter = schedulerModule.getSchedulerReleaseWaiter;
  const { getLogicalReleaseWaiter } = pr1Modules.r1Modules().delegation;
  assert.equal(typeof getLogicalReleaseWaiter, 'function', 'R0 must export getLogicalReleaseWaiter(grant)');

  const world = fixture.createDelegatedReleaseWorld(t, { maxConcurrent: 1 });
  const lease = await world.acquire({ id: 'capability' });

  let getterReads = 0;
  const forged = Object.defineProperties({}, {
    release: { get() { getterReads += 1; throw new Error('SECRET_FORGED_RELEASE_GETTER'); } },
    then: { get() { getterReads += 1; throw new Error('SECRET_FORGED_THENABLE_GETTER'); } },
  });
  const proxy = new Proxy({}, { get() { getterReads += 1; throw new Error('SECRET_FORGED_PROXY_GETTER'); } });
  assert.equal(getWaiter(forged), null);
  assert.equal(getWaiter(proxy), null);
  assert.equal(getWaiter(undefined), null);
  assert.equal(getWaiter(null), null);
  assert.equal(getWaiter('lease'), null);
  assert.equal(getterReads, 0, 'unknown values are inspected by identity, never by property reads');
  assert.equal(getWaiter({ ...lease }), null, 'a shallow clone of the lease is not the minted object');
  assert.equal(getLogicalReleaseWaiter({ ...world.descriptor }), null);

  // A REAL scheduler lease over NO broker: incapable, and its ordinary synchronous receipt is
  // exactly the existing one.
  const noBroker = new schedulerModule.TestResourceScheduler({ maxConcurrent: 1 });
  const noBrokerLease = await noBroker.acquire({ id: 'no-broker', resources: ['pure'] });
  assert.equal(getWaiter(noBrokerLease), null, 'a no-broker scheduler lease mints no release capability');
  assert.deepEqual(noBrokerLease.release(), { ok: true, alreadyReleased: false, leaseId: noBrokerLease.leaseId });
  assert.deepEqual(noBroker.snapshot().active, []);

  // A REAL scheduler lease over an INJECTED NON-NATIVE broker handle: still incapable, and the
  // legacy convention is untouched -- exactly ONE `release` property read, called as a method of
  // the broker handle, and anything but a literal `false` treated as completion.
  const nonNative = {
    reads: { release: 0 },
    calls: { release: 0, thisWasLease: null },
    async acquire() { return nonNative.lease; },
  };
  nonNative.lease = {
    get release() {
      nonNative.reads.release += 1;
      return function release() {
        nonNative.calls.release += 1;
        nonNative.calls.thisWasLease = this === nonNative.lease;
        return { ok: true, alreadyReleased: false, leaseId: 'non-native-broker-lease' };
      };
    },
  };
  const nonNativeScheduler = new schedulerModule.TestResourceScheduler({ maxConcurrent: 1, slotBroker: nonNative });
  const nonNativeLease = await nonNativeScheduler.acquire({ id: 'non-native', resources: ['pure'] });
  assert.equal(getWaiter(nonNativeLease), null, 'a non-native broker handle mints no release capability');
  assert.equal(nonNative.reads.release, 0, 'the capability lookup reads no property of an incapable lease');
  assert.deepEqual(nonNativeLease.release(), { ok: true, alreadyReleased: false, leaseId: nonNativeLease.leaseId });
  assert.equal(nonNative.reads.release, 1, 'the legacy path reads `release` exactly once');
  assert.equal(nonNative.calls.release, 1);
  assert.equal(nonNative.calls.thisWasLease, true, 'the legacy call keeps its broker-handle `this`');
  assert.deepEqual(nonNativeScheduler.snapshot().active, []);

  const waiter = getWaiter(lease);
  assert.equal(typeof waiter, 'function', 'the actual returned scheduler lease is recognized');
  assert.equal(getWaiter(lease), waiter, 'repeated lookup returns the same private capability');
  assert.equal(Object.isFrozen(lease), true, 'the handed-off lease stays frozen');
  assert.deepEqual(Object.keys(lease).sort(), [
    'acquiredAt', 'id', 'leaseId', 'ports', 'queueWaitMs', 'release', 'reservationDescriptor', 'resource', 'resources', 'tokens',
  ]);
  for (const forbidden of ['waiter', 'waitRelease', 'waitSchedulerRelease', 'async', 'then']) {
    assert.equal(Object.prototype.hasOwnProperty.call(lease, forbidden), false, `the public lease exposes no ${forbidden} field`);
  }
});

test('R1 scheduler release wait: clean contention retains accounting, coalesces one proof and admits queued work once', async (t) => {
  const { performance, fixture } = pr1Modules.r1Modules();
  const world = fixture.createDelegatedReleaseWorld(t, { maxConcurrent: 1 });
  const clock = { now: 0 };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.mock.method(performance, 'now', () => clock.now);

  const held = await world.acquire({ id: 'held' });
  world.blockReleases();
  world.resetCounts();
  let queued = null;
  const queuedOutcome = { error: null, settled: false };
  const queuedPromise = world.acquire({ id: 'queued' }).then(
    (value) => { queued = value; queuedOutcome.settled = true; return value; },
    (error) => { queuedOutcome.error = error; queuedOutcome.settled = true; return null; },
  );
  await S.r1Flush();
  let snapshot = world.scheduler.snapshot();
  assert.equal(snapshot.active.length, 1, 'the handed-off lease is still accounted while its release is deferred');
  assert.deepEqual(snapshot.queued.map((row) => row.id), ['queued'], 'the next acquisition really waits behind maxConcurrent 1');
  assert.equal(snapshot.failedAdmissions, undefined, 'pending clean contention is never a failed admission');

  const waiter = world.schedulerWaiterFor(held);
  assert.equal(typeof waiter, 'function', 'the genuine handed-off lease has one private release waiter');
  const proof = world.beginReleaseWait(held, { deadlineMs: clock.now + 1000 });
  assert.ok(proof.promise instanceof Promise, 'the waiter publishes a native promise');
  assert.equal(waiter({ deadlineMs: clock.now + 5000 }), proof.promise, 'every later call returns the identical promise');
  let observed = null;
  proof.promise.then((value) => { observed = value; });
  await S.r1Flush();
  assert.equal(observed, null, 'clean contention is pending, not a settled receipt');
  assert.equal(world.behavior.blockedTryRuns >= 1, true, 'the deferral came from the guarded clean refusal');
  assert.equal(world.behavior.enteredTryRuns, 0, 'no release pass has entered the guard yet');
  snapshot = world.scheduler.snapshot();
  assert.equal(snapshot.active.length, 1, 'the same entry retains its accounting while the proof is pending');
  assert.deepEqual(snapshot.queued.map((row) => row.id), ['queued'], 'the queue is untouched by the pending proof');
  assert.equal(snapshot.failedAdmissions, undefined);
  assert.equal(world.owner.held(), 1, 'the logical loan is still owned');

  world.heal();
  clock.now += 25;
  t.mock.timers.tick(25);
  await S.r1Flush();
  const receipt = await proof.promise;
  assert.deepEqual(receipt, { ok: true, alreadyReleased: false, leaseId: held.leaseId }, 'the settlement is the EXISTING positive ReleaseReceipt object');
  assert.equal(observed, receipt, 'the observer received that same receipt object');
  assert.equal(waiter({ deadlineMs: clock.now + 60_000 }), proof.promise, 'settlement never replaces or resets the one proof');
  assert.equal(await proof.promise, receipt, 'awaiting the same proof again yields the same object');

  // Bounded: a missing drain leaves the queued request un-admitted, which must fail here rather
  // than wait out the owner's 120 s admission timeout.
  for (let index = 0; index < 4 && !queuedOutcome.settled; index += 1) {
    clock.now += 25;
    t.mock.timers.tick(25);
    await S.r1Flush();
  }
  assert.equal(queuedOutcome.settled, true, 'the queued request was admitted exactly once after the release');
  assert.equal(queuedOutcome.error, null);
  queued = await queuedPromise;
  assert.equal(world.leases.length, 2, 'the queued request was admitted exactly once');
  assert.notEqual(queued.leaseId, held.leaseId);
  snapshot = world.scheduler.snapshot();
  assert.deepEqual(snapshot.active.map((row) => row.leaseId), [queued.leaseId], 'only the newly admitted lease is accounted');
  assert.equal(snapshot.queued.length, 0, 'the queue drained once');
  assert.equal(world.markerRemovals(0), 1, 'exactly one physical marker removal for the one release, never a duplicate');
  assert.equal(fs.existsSync(world.markerFile(0)), true, 'the re-admitted lease owns its own claim');
  assert.equal(world.owner.held(), 1);
});

test('R1 scheduler release wait: a synchronous recovery during a pending proof completes accounting once and cannot reset the proof', async (t) => {
  const { performance, fixture } = pr1Modules.r1Modules();
  const world = fixture.createDelegatedReleaseWorld(t, { maxConcurrent: 1 });
  const clock = { now: 0 };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.mock.method(performance, 'now', () => clock.now);

  const held = await world.acquire({ id: 'recovered' });
  let queued = null;
  const queuedOutcome = { settled: false, error: null };
  const queuedPromise = world.acquire({ id: 'behind-recovery' }).then(
    (value) => { queued = value; queuedOutcome.settled = true; return value; },
    (error) => { queuedOutcome.error = error; queuedOutcome.settled = true; return null; },
  );
  world.blockReleases();
  world.resetCounts();
  const proof = world.beginReleaseWait(held, { deadlineMs: clock.now + 60_000 });
  await S.r1Flush();
  assert.equal(world.scheduler.snapshot().active.length, 1, 'the deferral is pending before the synchronous recovery');
  assert.equal(world.behavior.enteredTryRuns, 0);

  // The private SYNCHRONOUS recovery completes the same ownership while the proof is still pending.
  world.heal();
  assert.deepEqual(world.scheduler.retryFailedReleases(), { ok: true, pending: [] });
  assert.equal(world.scheduler.snapshot().active.length, 1, 'the released lease is unaccounted while the queued one takes its place');
  assert.equal(world.markerRemovals(0), 1, 'exactly one physical removal for the one release');

  clock.now += 25;
  t.mock.timers.tick(25);
  await S.r1Flush();
  const receipt = await proof.promise;
  assert.equal(receipt.ok, true, 'the pending proof settles positively from the live entry, never from a stale boolean');
  assert.equal(receipt.leaseId, held.leaseId);
  assert.deepEqual(Object.keys(receipt).sort(), ['alreadyReleased', 'leaseId', 'ok'], 'the receipt keeps the existing three-field shape');
  assert.equal(world.markerRemovals(0), 1, 'the live-entry recheck never removes the claim a second time');
  for (let index = 0; index < 4 && !queuedOutcome.settled; index += 1) {
    clock.now += 25;
    t.mock.timers.tick(25);
    await S.r1Flush();
  }
  assert.equal(queuedOutcome.settled, true, 'the queued request was admitted exactly once after the synchronous recovery');
  assert.equal(queuedOutcome.error, null);
  queued = await queuedPromise;
  assert.equal(world.leases.length, 2, 'the queued request was admitted exactly once');
  assert.deepEqual(world.scheduler.snapshot().active.map((row) => row.leaseId), [queued.leaseId]);
  assert.equal(world.scheduler.snapshot().queued.length, 0);
});

test('R1 scheduler release wait: an interrupted, cancelled or hard-faulted proof is sticky and keeps native ownership', async (t) => {
  const { fixture } = pr1Modules.r1Modules();

  await t.test('R1 scheduler release wait: a deferred proof that reaches its own deadline settles the negative receipt', async (st) => {
    const { performance } = pr1Modules.r1Modules();
    const clock = { now: 0 };
    st.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    st.mock.method(performance, 'now', () => clock.now);
    const world = fixture.createDelegatedReleaseWorld(st, { maxConcurrent: 1 });
    const held = await world.acquire({ id: 'deadline' });
    world.blockReleases();
    const proof = world.beginReleaseWait(held, { deadlineMs: clock.now + 20 });
    let observed = null;
    proof.promise.then((value) => { observed = value; });
    await S.r1Flush();
    assert.equal(observed, null, 'the clean deferral waits while the deadline still permits it');
    for (let index = 0; index < 4; index += 1) { clock.now += 25; st.mock.timers.tick(25); await S.r1Flush(); }
    const receipt = await proof.promise;
    assert.deepEqual(receipt, { ok: false, retryable: true, leaseId: held.leaseId }, 'an exhausted deadline settles the existing negative receipt');
    assert.equal(observed, receipt);
    assert.equal(world.scheduler.snapshot().active.length, 1, 'ownership is retained, not silently released');
    assert.equal(world.behavior.releaseBlocked, true, 'the refusal was never reclassified as a completion');
    assert.equal(world.schedulerWaiterFor(held)({ deadlineMs: clock.now + 60_000 }), proof.promise, 'the negative proof cannot be reset');
    // A later SYNCHRONOUS raw recovery frees the claim, but the proof object stays exactly as it was.
    world.heal();
    assert.deepEqual(held.release(), { ok: true, alreadyReleased: false, leaseId: held.leaseId });
    assert.equal(await proof.promise, receipt, 'the earlier negative receipt object is immutable');
    assert.deepEqual(world.scheduler.snapshot().active, []);
  });

  await t.test('R1 scheduler release wait: a caller abort settles the negative receipt without a native timeout', async (st) => {
    const { performance } = pr1Modules.r1Modules();
    const clock = { now: 0 };
    st.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    st.mock.method(performance, 'now', () => clock.now);
    const world = fixture.createDelegatedReleaseWorld(st, { maxConcurrent: 1 });
    const held = await world.acquire({ id: 'abort' });
    world.blockReleases();
    const proof = world.beginReleaseWait(held, { deadlineMs: clock.now + 60_000 });
    await S.r1Flush();
    proof.controller.abort();
    await S.r1Flush();
    assert.deepEqual(await proof.promise, { ok: false, retryable: true, leaseId: held.leaseId }, 'the caller abort reaches the pending proof without another poll or budget');
    assert.equal(world.scheduler.snapshot().active.length, 1, 'the claim stays owned after the cancellation');
    world.heal();
    assert.equal(held.release().ok, true);
    assert.deepEqual(world.scheduler.snapshot().active, []);
  });

  await t.test('R1 scheduler release wait: a hard negative stays sticky after the raw recovery that follows', async (st) => {
    const { performance } = pr1Modules.r1Modules();
    const clock = { now: 0 };
    st.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    st.mock.method(performance, 'now', () => clock.now);
    const world = fixture.createDelegatedReleaseWorld(st, { maxConcurrent: 1 });
    const held = await world.acquire({ id: 'hard-negative' });
    const original = fs.readFileSync(world.markerFile(0), 'utf8');
    fs.writeFileSync(world.markerFile(0), JSON.stringify({ ...JSON.parse(original), pid: 424242 }));
    const proof = world.beginReleaseWait(held, { deadlineMs: clock.now + 60_000 });
    const receipt = await proof.promise;
    assert.deepEqual(receipt, { ok: false, retryable: true, leaseId: held.leaseId }, 'a claim this owner does not own is an unverified negative, never a deferral');
    assert.equal(world.scheduler.snapshot().active.length, 1, 'native ownership is retained');
    fs.writeFileSync(world.markerFile(0), original);
    assert.equal(held.release().ok, true, 'a later raw recovery can still clean the claim');
    assert.equal(await proof.promise, receipt, 'but it cannot replace the earlier negative receipt object');
    assert.equal(world.schedulerWaiterFor(held)({ deadlineMs: clock.now + 1000 }), proof.promise);
  });
});

test('R1 scheduler never promotes a negative proof through synchronous recovery', async (t) => {
  const { performance, fixture } = pr1Modules.r1Modules();
  for (const mode of ['recovery before reaction', 'historical negative before first wait']) {
    await t.test(mode, async (st) => {
      const world = fixture.createDelegatedReleaseWorld(st);
      const held = await world.acquire();
      if (mode === 'historical negative before first wait') {
        world.blockReleases();
        assert.equal(held.release().ok, false);
        world.heal();
        assert.equal(held.release().ok, true);
      }
      const proof = world.beginReleaseWait(held, {
        deadlineMs: mode === 'recovery before reaction' ? NaN : performance.now() + 1_000,
      });
      if (mode === 'recovery before reaction') assert.equal(held.release().ok, true);
      const receipt = await proof.promise;
      assert.deepEqual(receipt, { ok: false, retryable: true, leaseId: held.leaseId },
        'physical recovery never rewrites native proof uncertainty');
      assert.equal(await proof.promise, receipt);
      assert.deepEqual(world.scheduler.snapshot().active, []);
    });
  }
});

test('R1 scheduler exit backstop still performs synchronous recovery during a pending proof', async (t) => {
  const { performance, fixture } = pr1Modules.r1Modules();
  const world = fixture.createDelegatedReleaseWorld(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const held = await world.acquire();
  world.blockReleases();
  const before = new Set(process.listeners('exit'));
  const savedExitCode = process.exitCode;
  const proof = world.beginReleaseWait(held, { deadlineMs: 1_000 });
  try {
    const listeners = process.listeners('exit').filter((listener) => !before.has(listener));
    assert.equal(listeners.length, 2, 'the scheduler and logical owner each retain their existing backstop');
    world.heal();
    for (const listener of listeners) listener(0);
    assert.deepEqual(world.scheduler.snapshot().active, [],
      'exit recovery is synchronous, not deferred to a promise reaction that cannot run at exit');
    assert.equal(world.owner.held(), 0);
    assert.equal(process.exitCode, savedExitCode);
    t.mock.timers.tick(25);
    assert.equal((await proof.promise).ok, true);
  } finally {
    process.exitCode = savedExitCode;
    proof.controller.abort();
    await proof.promise;
  }
});

test('R1 original deadline never gains time spent inside the original timer arm', async (t) => {
  const rig = pr1Modules.r1LauncherCase(t, { processTimeoutMs: 1_000 });
  const original = globalThis.setTimeout;
  let delayedArm = false;
  globalThis.setTimeout = (callback, delay, ...args) => {
    const handle = original(callback, delay, ...args);
    if (!delayedArm && delay === 1_000) {
      delayedArm = true;
      rig.clock.now += 100;
      t.mock.timers.tick(100);
    }
    return handle;
  };
  try {
    await pr1Modules.r1DriveToClose(rig);
    assert.equal(delayedArm, true, 'the original hard arm really consumed100ms of its own budget');
    await rig.advance(900);
    assert.equal(rig.clock.now, 1_000);
    assert.equal(rig.outcome.rowSettled, true, 'cleanup cannot extend the original absolute deadline to1100');
    const row = await rig.rowPromise;
    assert.equal(row.verdict, 'INCONCLUSIVE');
    assert.equal(row.attempts[0].timedOut, false);
    assert.deepEqual(rig.kill.calls, []);
  } finally {
    globalThis.setTimeout = original;
  }
});

test('R1 cleanup timer is owned even if its post-arm unref call throws', async (t) => {
  const rig = pr1Modules.r1LauncherCase(t, { processTimeoutMs: 1_000 });
  await rig.started;
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const wrapped = new Map();
  let faultReached = false;
  globalThis.setTimeout = (callback, delay, ...args) => {
    const handle = originalSet(callback, delay, ...args);
    if (!faultReached && delay > 100) {
      faultReached = true;
      const wrapper = { unref() { throw null; } };
      wrapped.set(wrapper, handle);
      return wrapper;
    }
    return handle;
  };
  globalThis.clearTimeout = (handle) => originalClear(wrapped.get(handle) ?? handle);
  try {
    await pr1Modules.r1DriveToClose(rig);
    await rig.rowPromise;
    assert.equal(faultReached, true, 'the cleanup-only timer armed before its failing callout');
    assert.deepEqual(rig.timers.pending(), [], 'an armed cleanup timer cannot escape its disposer');
    assert.deepEqual(rig.kill.calls, []);
  } finally {
    for (const handle of wrapped.values()) originalClear(handle);
    globalThis.setTimeout = originalSet;
    globalThis.clearTimeout = originalClear;
  }
});

test('R1 cleanup detaches its caller listener even if only the cleanup removal throws', async (t) => {
  const caller = new AbortController();
  // Declared BEFORE the instrumented methods below, which read it while the attempt runs.
  let rig = null;
  let cleanupHandler = null;
  let cleanupRegistrations = 0;
  let faultReached = false;
  const add = caller.signal.addEventListener;
  const remove = caller.signal.removeEventListener;
  t.mock.method(caller.signal, 'addEventListener', function (type, handler, options) {
    const result = add.apply(this, [type, handler, options]);
    // The release-wait cleanup listener is the ONE caller listener attached only AFTER the native
    // close was observed. The launcher's own admission/child listener (and any supervision one) is
    // attached while the child is still live, so this identity target leaves them untouched.
    if (type === 'abort' && rig !== null && rig.child.exitCode !== null) {
      cleanupRegistrations += 1;
      if (cleanupHandler === null) cleanupHandler = handler;
    }
    return result;
  });
  t.mock.method(caller.signal, 'removeEventListener', function (type, handler, options) {
    if (type === 'abort' && cleanupHandler !== null && handler === cleanupHandler) {
      faultReached = true;
      throw null;   // a falsy removal throw must still leave the caller signal clean
    }
    return remove.apply(this, [type, handler, options]);
  });
  rig = pr1Modules.r1LauncherCase(t, { processTimeoutMs: 1_000, callerController: caller });
  await pr1Modules.r1DriveToClose(rig);
  rig.world.heal();
  await rig.advance(25);
  const row = await rig.rowPromise;
  assert.equal(row.verdict, 'PASS');
  assert.equal(cleanupRegistrations, 1, 'exactly one post-close cleanup listener was attached to the caller signal');
  assert.equal(faultReached, true, 'the cleanup listener removal is the reached fault');
  assert.equal(S.getEventListeners(caller.signal, 'abort').length, 0, 'the real caller listener is still detached');
  assert.deepEqual(rig.timers.pending(), []);
});

test('R1 launcher cleanup: a clean release deferral heals inside the ORIGINAL hard deadline and keeps the native PASS', async (t) => {
  const controller = new AbortController();
  const rig = pr1Modules.r1LauncherCase(t, { processTimeoutMs: 1000, callerController: controller });
  await pr1Modules.r1DriveToClose(rig);
  await S.r1Flush();
  assert.equal(rig.outcome.rowSettled, false, 'a clean release deferral keeps the attempt open instead of reporting a negative receipt');
  assert.equal(rig.world.behavior.blockedTryRuns >= 1, true, 'the deferral came from the guarded clean refusal');
  assert.equal(rig.world.behavior.enteredTryRuns, 0, 'no release pass has entered the guard yet');

  // Past the RE-ARMED terminal-exit grace (100ms), still short of the ORIGINAL hard deadline
  // (1000ms): the cleanup wait must still be open, so the deadline it holds is the original hard
  // arm and never the latest terminal timer.
  await rig.advance(150);
  assert.equal(rig.outcome.rowSettled, false, 'the cleanup wait outlives the terminal-exit grace');
  assert.deepEqual(rig.child.killCalls, [], 'a closed child is never signalled while its cleanup waits');
  assert.deepEqual(rig.kill.calls, [], 'no process-level signal is ever sent');

  rig.world.heal();
  await rig.advance(25);
  const row = await rig.rowPromise;
  assert.equal(rig.outcome.error, null);
  assert.equal(row.verdict, 'PASS');
  assert.equal(row.exitCode, 0);
  assert.equal(row.qualification, undefined, 'a positive existing receipt needs no qualification');
  const attempt = row.attempts[0];
  assert.equal(attempt.verdict, 'PASS');
  assert.equal(attempt.exitCode, 0);
  assert.equal(attempt.timedOut, false, 'the cleanup wait never marks the closed child as timed out');
  assert.equal(attempt.cancelled, false);
  assert.equal(attempt.cleanup.terminal, true);
  assert.deepEqual(attempt.cleanup.lease, { ok: true, alreadyReleased: false, leaseId: rig.world.leases[0].leaseId });
  assert.equal(attempt.records.length, 1, 'the body was observed exactly once');
  assert.equal(rig.calls.spawns, 1, 'exactly one child was started');
  assert.equal(rig.world.behavior.enteredTryRuns, 1, 'the release pass entered the guard exactly once: no replay, no duplicate removal');
  assert.deepEqual(rig.child.killCalls, []);
  assert.equal(rig.releaseFailures.length, 0, 'a positively completed release never notifies the L2 uncertainty observer');
  assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'the caller listener is disposed on success');
  assert.deepEqual(rig.timers.pending(), [], 'no timer survives the successful unwind');
});

test('R1 launcher cleanup: a deferral held through the ORIGINAL hard deadline is the existing sticky uncertainty, never a fabricated timeout', async (t) => {
  const controller = new AbortController();
  const rig = pr1Modules.r1LauncherCase(t, { processTimeoutMs: 1000, callerController: controller });
  await pr1Modules.r1DriveToClose(rig);
  await rig.advance(1125);
  const row = await rig.rowPromise;
  assert.equal(rig.outcome.error, null);
  assert.equal(row.verdict, 'INCONCLUSIVE');
  assert.equal(row.exitCode, 3);
  assert.equal(row.qualification.ok, false);
  const attempt = row.attempts[0];
  assert.equal(attempt.verdict, 'PASS', 'the native body facts are preserved exactly');
  assert.equal(attempt.exitCode, 0);
  assert.equal(attempt.signal, null);
  assert.equal(attempt.timedOut, false, 'the cleanup deadline does not manufacture a native timeout');
  assert.equal(attempt.cancelled, false, 'and does not manufacture a cancellation');
  assert.equal(attempt.cleanup.ok, false);
  assert.deepEqual(attempt.cleanup.lease, { ok: false, retryable: true, leaseId: rig.world.leases[0].leaseId });
  assert.deepEqual(rig.child.killCalls, [], 'the closed child is never signalled by a cleanup deadline');
  assert.deepEqual(rig.kill.calls, []);
  assert.equal(rig.calls.spawns, 1, 'no rerun follows an unverified cleanup');
  assert.equal(row.attempts.length, 1);
  assert.equal(rig.releaseFailures.length, 1, 'the one L2 uncertainty notification is emitted for the one failed release');
  assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'the caller listener is disposed on the deadline outcome');
  assert.deepEqual(rig.timers.pending(), [], 'no timer survives the failing unwind');
});

test('R1 launcher cleanup: a caller abort after the native close cancels promptly and never outranks a genuine body failure', async (t) => {
  await t.test('R1 launcher cleanup: a caller abort reaches the pending wait immediately', async (st) => {
    const controller = new AbortController();
    const rig = pr1Modules.r1LauncherCase(st, { processTimeoutMs: 1000, callerController: controller });
    await pr1Modules.r1DriveToClose(rig);
    await S.r1Flush();
    assert.equal(rig.outcome.rowSettled, false, 'the deferral is legitimately pending before the abort');
    controller.abort();
    await S.r1Flush();
    assert.equal(rig.outcome.rowSettled, true, 'the abort settles the attempt without another poll, another budget or a timer advance');
    const row = await rig.rowPromise;
    const attempt = row.attempts[0];
    assert.equal(row.verdict, 'INCONCLUSIVE');
    assert.equal(row.exitCode, 3);
    assert.equal(attempt.timedOut, false);
    assert.equal(attempt.cancelled, false, 'the child was already closed: this is not a native cancellation');
    assert.deepEqual(attempt.cleanup.lease, { ok: false, retryable: true, leaseId: rig.world.leases[0].leaseId });
    assert.deepEqual(rig.child.killCalls, []);
    assert.deepEqual(rig.kill.calls, []);
    assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'the caller listener is disposed on the cancelled outcome');
    assert.deepEqual(rig.timers.pending(), [], 'no timer survives the cancelled unwind');
  });

  await t.test('R1 launcher cleanup: a genuine failing body keeps its exact native FAIL', async (st) => {
    const controller = new AbortController();
    const failing = pfakeTimers.completionTap({ body: 'not ok 1 - observed', pass: 0, fail: 1 });
    const rig = pr1Modules.r1LauncherCase(st, { processTimeoutMs: 1000, callerController: controller });
    await pr1Modules.r1DriveToClose(rig, { tap: failing, exitCode: 1 });
    controller.abort();
    await S.r1Flush();
    assert.equal(rig.outcome.rowSettled, true, 'the abort settles the pending cleanup wait');
    const row = await rig.rowPromise;
    assert.equal(row.verdict, 'FAIL', 'the original body failure keeps precedence over the cleanup uncertainty');
    assert.equal(row.exitCode, 1);
    assert.equal(row.attempts.length, 1);
    assert.equal(row.attempts[0].verdict, 'FAIL');
    assert.deepEqual(row.attempts[0].failed.map((entry) => entry.test), ['observed']);
    assert.equal(row.attempts[0].cleanup.lease.ok, false);
    assert.deepEqual(rig.child.killCalls, []);
    assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0);
  });
});