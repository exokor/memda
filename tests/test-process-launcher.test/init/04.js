'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const LOGICAL_FINALIZATION_REASON = 'suite logical-owner finalization unverified';
const CONTROLLED_NATIVE_STARTED_AT = '2026-10-15T00:00:00.000Z';
const CONTROLLED_NATIVE_FINISHED_AT = '2026-10-15T00:00:01.250Z';
const CONTROLLED_NATIVE_DURATION_MS = 1250;



test('mixed failed-admission and failed-release debt share one exit listener and never cross-release', async (t) => {
 // Two independent sequential awaited subtests over the same fixture scaffold. The SECOND
 // one is the dangerous ordering: an admission-only reconciliation that tore down the
 // shared exit listener would strand the still-pending failed release behind a debt it
 // cannot reach. Each subtest owns its own scheduler, controller set and teardown proof.
  await t.test('mixed debt, the release heals first', async (st) => {
    const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
    const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker, resourceLimits: { 'local-server': 4 } });
    const baselineExitListeners = process.listenerCount('exit');
    const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
    st.after(async () => {
      await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
      pfakeTimers.assertSchedulerFixtureDrained(scheduler);
    });

 // Debt 1: a handed-off loan whose requested release refuses.
    state.descriptorFault = false;
    const handed = observer.acquire({ id: 'l2-mixed-handoff', resources: ['local-server', 'sqlite-writer:hand.db'], portCount: 1 });
    await observer.settled();
    assert.equal(handed.outcome.state, 'resolved');
    assert.deepEqual(handed.outcome.lease.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
    assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'the failed release installs the one backstop');

 // Debt 2: a POST-GRANT admission failure, in the SAME scheduler.
    state.descriptorFault = true;
    const failedAdmission = observer.acquire({ id: 'l2-mixed-admission', resources: ['local-server', 'sqlite-writer:adm.db'], portCount: 1 });
    await observer.settled();
    assert.equal(failedAdmission.outcome.state, 'rejected');
    assert.equal(failedAdmission.outcome.error, originalError);
    assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'both collections share ONE scheduler-owned listener, never one each');
    assert.equal(state.leases[0].releaseCalls, 1);
    assert.equal(state.leases[1].releaseCalls, 1, 'the failed admission attempted its own cleanup once');
    assert.deepEqual((scheduler.snapshot().failedReleases || []).map((row) => row.leaseId), ['lease-1']);
    assert.deepEqual((scheduler.snapshot().failedAdmissions || []).map((row) => row.leaseId), ['lease-2']);

 // Each public API reconciles ONLY its own collection.
    assert.deepEqual(scheduler.retryFailedAdmissions(), { ok: false, pending: [{ leaseId: 'lease-2', attempts: 2, lastOutcome: 'refused' }] });
    assert.equal(state.leases[0].releaseCalls, 1, "the failed-admission API never calls the handed-off loan's lease");
    assert.deepEqual(scheduler.retryFailedReleases(), { ok: false, pending: [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }] });
    assert.equal(state.leases[1].releaseCalls, 2, 'the failed-release API attempts only its own collection');
    assert.equal(state.leases[0].releaseCalls, 2, 'and attempts the handed-off loan exactly once');

 // Healing ONLY the release keeps the shared listener while the admission debt remains.
    state.releaseBehaviorFor = (lease) => (lease.index === 1 ? 'refuse' : 'success');
    assert.deepEqual(scheduler.retryFailedReleases(), { ok: true, pending: [] });
    assert.equal(state.leases[0].releaseCalls, 3);
    assert.equal(state.leases[0].held, false, 'the handed-off claim is freed');
    assert.equal(state.leases[1].releaseCalls, 2, 'the healed pass never touched the admission claim');
    assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'the shared listener stays while the other category is still pending');
    assert.equal(scheduler.snapshot().failedReleases, undefined);

 // Healing the admission reconciles the last debt and removes the shared listener.
    state.releaseBehaviorFor = null;
    state.releaseBehavior = 'success';
    assert.deepEqual(scheduler.retryFailedAdmissions(), { ok: true, pending: [] });
    assert.equal(state.leases[1].releaseCalls, 3);
    assert.equal(state.leases[0].releaseCalls, 3, 'the admission pass never re-releases the handed-off loan');
    assert.equal(process.listenerCount('exit'), baselineExitListeners, 'the last debt removes the shared listener');
    assert.equal(scheduler.snapshot().failedReleases, undefined);
    assert.equal(scheduler.snapshot().failedAdmissions, undefined);
    assert.equal(scheduler.snapshot().active.length, 0);
    assert.deepEqual(scheduler.snapshot().resourceCounts, {});
  });

  await t.test('mixed debt, the admission heals first', async (st) => {
    const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
    const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker, resourceLimits: { 'local-server': 4 } });
    const baselineExitListeners = process.listenerCount('exit');
    const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
    st.after(async () => {
      await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
      pfakeTimers.assertSchedulerFixtureDrained(scheduler);
    });

    state.descriptorFault = false;
    const handed = observer.acquire({ id: 'l2-inverse-handoff', resources: ['local-server', 'sqlite-writer:hand.db'], portCount: 1 });
    await observer.settled();
    assert.equal(handed.outcome.state, 'resolved');
    assert.deepEqual(handed.outcome.lease.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
    assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'the failed release installs the one backstop');

    state.descriptorFault = true;
    const failedAdmission = observer.acquire({ id: 'l2-inverse-admission', resources: ['local-server', 'sqlite-writer:adm.db'], portCount: 1 });
    await observer.settled();
    assert.equal(failedAdmission.outcome.state, 'rejected');
    assert.equal(failedAdmission.outcome.error, originalError);
    assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'both collections still share ONE listener');
    const releaseCallsBefore = state.leases[0].releaseCalls;
    const admissionCallsBefore = state.leases[1].releaseCalls;
    assert.equal(releaseCallsBefore, 1);
    assert.equal(admissionCallsBefore, 1, 'the failed admission attempted its own cleanup once');

 // Heal ONLY the ADMISSION: its own pass must not call the handed-off loan, must not drop
 // the shared listener while the release debt is pending, and must leave that pending
 // column exactly as it was.
    state.releaseBehaviorFor = (lease) => (lease.index === 1 ? 'success' : 'refuse');
    assert.deepEqual(scheduler.retryFailedAdmissions(), { ok: true, pending: [] });
    assert.equal(state.leases[1].releaseCalls, admissionCallsBefore + 1, 'the healed admission was attempted exactly once more');
    assert.equal(state.leases[1].held, false, 'and its claim is freed');
    assert.equal(state.leases[0].releaseCalls, releaseCallsBefore, "the failed-admission pass never calls the handed-off loan's lease");
    assert.equal(state.leases[0].held, true, 'the handed-off claim is untouched');
    assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'the shared listener STAYS while the failed release is still pending');
    assert.deepEqual(scheduler.snapshot().failedReleases, [{ leaseId: 'lease-1', attempts: 1, lastOutcome: 'refused' }], 'the pending release column is retained, untouched');
    assert.equal(scheduler.snapshot().failedAdmissions, undefined);

 // Only healing the release can now reconcile the last debt and drop that shared listener.
    state.releaseBehaviorFor = null;
    state.releaseBehavior = 'success';
    assert.deepEqual(scheduler.retryFailedReleases(), { ok: true, pending: [] });
    assert.equal(state.leases[0].releaseCalls, releaseCallsBefore + 1, 'the SAME handed-off claim is released exactly once');
    assert.equal(state.leases[0].held, false);
    assert.equal(process.listenerCount('exit'), baselineExitListeners, 'the last debt removes the shared listener');
    assert.equal(scheduler.snapshot().failedReleases, undefined);
    assert.equal(scheduler.snapshot().failedAdmissions, undefined);
    assert.equal(scheduler.snapshot().active.length, 0);
    assert.deepEqual(scheduler.snapshot().resourceCounts, {});
  });
});

// ---------------------------------------------------------------------------
// At the launcher boundary: retry pending cleanup after
// every scheduled task has settled and before the failed-admission receipt
// snapshot, keep metadata attachment best-effort for frozen/non-extensible/
// conflicting error objects, and never let cleanup recovery replace the original
// error or turn a completed genuine FAIL row into PASS/cache credit.
// ---------------------------------------------------------------------------

// The launcher's own reference marker. Interception stays NARROW: only a chunk
// whose text starts with this exact marker is matched; every other write is
// forwarded unchanged through the bound original.


// The launcher's own default receipt path for this lane.
S.CTM_UNIT_RESULT_RELATIVE_PATH = ['results', 'ctm-unit-result.json'];

test('a frozen admission error is thrown unchanged and its partial receipt is durable on disk', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-frozen-admission-'));
  try {
    const runRoot = path.join(root, 'run');
    const admissionError = pfakeTimers.admissionTimeoutError();
    Object.freeze(admissionError);
 // An old-style injected scheduler: no retryFailedAdmissions method at all.
    const launcher = new S.TestProcessLauncher({
      scheduler: pfakeTimers.makeStubScheduler(async () => { throw admissionError; }),
    });
    const error = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', files: ['fixture.test.js'],
    }).then(() => null, (thrown) => thrown);
    assert.equal(error, admissionError, 'a frozen error must be thrown unchanged, never replaced by a TypeError from metadata attachment');
    const receipt = JSON.parse(fs.readFileSync(path.join(runRoot, ...S.CTM_UNIT_RESULT_RELATIVE_PATH), 'utf8'));
    assert.equal(receipt.verdict, 'FAIL', 'a failed admission is never PASS or cache credit');
    assert.equal(receipt.admissionFailure.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
    assert.equal(typeof receipt.admissionFailure.message, 'string');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('conflicting non-configurable metadata keeps the original error and emits the persisted test-result reference', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-conflicting-metadata-'));
  const runRoot = path.join(root, 'run');
  const capture = pfakeTimers.captureProcessOutput();
  try {
    const admissionError = pfakeTimers.admissionTimeoutError();
    Object.defineProperty(admissionError, 'receipt', {
      value: 'stale-receipt-from-a-foreign-run', enumerable: false, configurable: false, writable: false,
    });
    Object.preventExtensions(admissionError);
    const launcher = new S.TestProcessLauncher({
      scheduler: pfakeTimers.makeStubScheduler(async () => { throw admissionError; }),
    });
    const error = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', files: ['fixture.test.js'],
    }).then(() => null, (thrown) => thrown);
    assert.equal(error, admissionError, 'metadata that cannot be attached must never replace the original error');
    assert.equal(admissionError.receipt, 'stale-receipt-from-a-foreign-run', 'a foreign property is left exactly as it was');
    const resultPath = path.join(runRoot, ...S.CTM_UNIT_RESULT_RELATIVE_PATH);
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(receipt.verdict, 'FAIL');
    assert.equal(receipt.admissionFailure.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
    assert.equal(capture.text().includes('[test-result]'), true, 'the launcher emits the repo\'s existing test-result reference marker');
    assert.equal(capture.text().includes(resultPath), true, 'the reference must name the ACTUAL persisted test-result path');
  } finally {
    capture.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Regression guard: the fallback reference write is
// itself unguarded, so a throwing stdout write replaces the ORIGINAL admission
// error and the caller loses the failure it actually hit.
test('a throwing test-result reference write never replaces the original admission error', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-reference-throw-'));
  const runRoot = path.join(root, 'run');
  const interceptor = pfakeTimers.throwOnTestResultReference();
  try {
    const admissionError = pfakeTimers.admissionTimeoutError();
 // Metadata that cannot be attached, so the launcher takes the fallback path
 // above and tries to emit the persisted reference.
    Object.defineProperty(admissionError, 'receipt', {
      value: 'stale-receipt-from-a-foreign-run', enumerable: false, configurable: false, writable: false,
    });
    Object.preventExtensions(admissionError);
    const launcher = new S.TestProcessLauncher({
      scheduler: pfakeTimers.makeStubScheduler(async () => { throw admissionError; }),
    });
    const error = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', files: ['fixture.test.js'],
    }).then(() => null, (thrown) => thrown);
    assert.equal(error, admissionError, 'the ORIGINAL admission error still wins when the reference write throws');
    assert.notEqual(error, interceptor.diagnosticError, 'the synthetic write failure is never the thrown value');
    assert.ok(interceptor.hits() >= 1, 'the fallback reference write was really attempted (either seam)');
    const resultPath = path.join(runRoot, ...S.CTM_UNIT_RESULT_RELATIVE_PATH);
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(receipt.verdict, 'FAIL', 'the partial receipt stays durable at the actual path');
    assert.equal(receipt.admissionFailure.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  } finally {
    interceptor.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the failed-admission receipt retries pending cleanup after all settled and before the snapshot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-retry-order-'));
  try {
    const runRoot = path.join(root, 'run');
    const ops = [];
    const admissionError = pfakeTimers.admissionTimeoutError();
    const launcher = new S.TestProcessLauncher({
      scheduler: {
        acquire: async () => { ops.push('acquire'); throw admissionError; },
        snapshot: () => { ops.push('snapshot'); return {}; },
        inFlightCount: () => 0,
        retryFailedAdmissions: () => { ops.push('retry'); return { ok: true, pending: [] }; },
      },
    });
    const error = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', files: ['fixture.test.js'],
    }).then(() => null, (thrown) => thrown);
    assert.equal(error, admissionError);
    assert.ok(ops.includes('retry'), 'the launcher must retry pending failed admissions');
    assert.equal(ops.indexOf('retry') < ops.indexOf('snapshot'), true, 'the retry must complete before the receipt snapshot is taken');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an exceptional attachment path still retries pending cleanup', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-retry-finally-'));
  try {
    const runRoot = path.join(root, 'run');
    const ops = [];
    const admissionError = pfakeTimers.admissionTimeoutError();
    Object.freeze(admissionError);
    const launcher = new S.TestProcessLauncher({
      scheduler: {
        acquire: async () => { ops.push('acquire'); throw admissionError; },
        snapshot: () => { ops.push('snapshot'); return {}; },
        inFlightCount: () => 0,
        retryFailedAdmissions: () => { ops.push('retry'); return { ok: true, pending: [] }; },
      },
    });
    const error = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', files: ['fixture.test.js'],
    }).then(() => null, (thrown) => thrown);
    assert.equal(error, admissionError);
 // The publication boundary reconciles pending failed admissions exactly ONCE, before the
 // receipt snapshot -- an exceptional (throwing) attachment path included. No
 // second retry may follow the publication sinks; the pre-boundary fallback is
 // what covers a path that never reaches this boundary at all.
    assert.equal(ops.filter((op) => op === 'retry').length, 1, 'exactly one reconciliation, on the common boundary');
    assert.equal(ops.indexOf('retry') < ops.indexOf('snapshot'), true, 'the one reconciliation precedes the snapshot');
    assert.equal(ops.lastIndexOf('retry') < ops.indexOf('snapshot'), true, 'no retry follows the snapshot, even on the exceptional path');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('startup ownership: a deadline callback that closes the child cannot still signal it', () => {
  const h = pfakeTimers.preparedOwnerHarness({
    startOf: () => 'birth',
    onTimedOut: () => { h.child.emit('close', 42, null); },
  });
  h.owner.attach(h.child);
  assert.equal(h.owner.activate(), true);
  h.timers.run(5);
  assert.deepEqual(h.closes.map((fact) => fact.code), [42], 'the callback-observed close is published once');
  assert.deepEqual(h.kills, [], 'a child closed by the deadline callback is never signalled');
  assert.equal(h.timers.active().length, 0, 'no escalation timer is armed after that close');
  assert.equal(S.getEventListeners(process, 'SIGTERM').length, h.sigtermBefore, 'the owner removed its process handlers');
});

test('startup ownership: prepared phase misuse is refused without probing, signalling or leaking a child listener', () => {
  const h = pfakeTimers.preparedOwnerHarness({ startOf: () => 'birth' });
  try {
    assert.equal(h.owner.activate(), false, 'activate before attach is refused');
    assert.equal(h.probes.length, 0, 'no identity probe runs before attach');
    h.timers.run(5);
    h.timers.run(2);
    h.timers.run(3);
    assert.deepEqual(h.kills, [], 'no signal is owned before attach');
    assert.equal(h.timers.active().length, 0, 'no deadline is armed before attach');

    assert.equal(h.owner.abandon(), true, 'an unattached owner can be abandoned');
    assert.equal(h.owner.attach(h.child), false, 'an abandoned owner never attaches a child');
    assert.equal(h.owner.activate(), false, 'an abandoned owner never activates');
    assert.equal(h.probes.length, 0, 'an abandoned owner never probes an identity');
    assert.equal(h.child.listenerCount('exit'), 0, 'no exit listener is leaked by a refused attach');
    assert.equal(h.child.listenerCount('close'), 0, 'no close listener is leaked by a refused attach');
    assert.equal(S.getEventListeners(process, 'SIGTERM').length, h.sigtermBefore, 'abandon released the process handlers');
  } finally {
 // Even a failing negative-control assertion above must not leave the
 // prepared owner's process handlers installed for the rest of the file.
    h.owner.abandon();
  }
});

test('startup ownership: a failed attach validation leaves a terminal owner that cannot be resurrected', () => {
  const h = pfakeTimers.preparedOwnerHarness({ startOf: () => 'birth' });
  try {
    assert.throws(() => h.owner.attach(null), /supervision requires a child process/, 'attach validates its child');
    assert.equal(h.owner.attach(h.child), false, 'a validation-failed owner never attaches a child afterwards');
    assert.equal(h.owner.activate(), false, 'a validation-failed owner never activates');
    assert.equal(h.probes.length, 0, 'no identity probe runs for a validation-failed owner');
    assert.equal(h.child.listenerCount('exit'), 0, 'no exit listener is installed by the refused attach');
    assert.equal(h.child.listenerCount('close'), 0, 'no close listener is installed by the refused attach');
    h.timers.run(5);
    h.timers.run(2);
    h.timers.run(3);
    assert.deepEqual(h.kills, [], 'no signal is owned by a validation-failed owner');
    assert.equal(h.timers.active().length, 0, 'no timer is armed by a validation-failed owner');
    assert.equal(S.getEventListeners(process, 'SIGTERM').length, h.sigtermBefore, 'the validation failure removed the prepared process handlers');
  } finally {
 // Drain an owner the pre-fix source can leave resurrected: the fake close is
 // retained while inactive, so activate() replays it and removes the child
 // listeners before the owner is abandoned.
    h.child.emit('close', 99, null);
    h.owner.activate();
    h.owner.abandon();
  }
});

// Regression guard: activate() marks the owner active before it replays a retained
// exit through onExit, so a cancellation raised inside that callback used to reach
// beginCancel directly -- overtaking a cancellation queued before attach and arming
// a second timer on top of the escalation deadline. These two cases pin the ordering
// contracts that replay must never break: the first queued tuple wins (SIGTERM, not
// the reentrant SIGINT) and a replay-started cancellation arms only its escalation
// timer, never the activation deadline. Observations are stored first and the fake
// child is closed in `finally` before any assertion, so a RED observation cannot
// leave harness listeners or fake timers behind.
test('startup ownership: a replayed exit callback cannot overtake an already-queued cancellation', () => {
  let activated = null;
  let kills = null;
  let timerMs = null;
  const h = pfakeTimers.preparedOwnerHarness({
    startOf: () => { h.child.emit('exit', 11, null); return 'birth'; },
    onExit: () => { h.owner.cancel('signal', 'SIGINT'); },
  });
  h.owner.cancel('signal', 'SIGTERM');
  try {
    h.owner.attach(h.child);
    activated = h.owner.activate();
    kills = h.kills.slice();
    timerMs = h.timers.active().map((job) => job.ms);
  } finally {
    h.child.emit('close', 99, null);
    h.owner.activate();
    h.owner.abandon();
  }
  assert.equal(activated, true, 'the prepared, attached owner activates');
  assert.deepEqual(kills, ['SIGTERM'], 'the cancellation queued before attach is the one forwarded, and the reentrant SIGINT from the replayed exit cannot overtake it');
  assert.deepEqual(timerMs, [2], 'exactly one escalation deadline is armed for that cancellation');
  assert.equal(h.timers.active().length, 0, 'the retained close released every owned timer');
  assert.equal(h.child.listenerCount('exit'), 0, 'the owned exit listener is removed after the retained close');
  assert.equal(h.child.listenerCount('close'), 0, 'the owned close listener is removed after the retained close');
  assert.equal(S.getEventListeners(process, 'SIGTERM').length, h.sigtermBefore, 'the owner removed its process handlers');
});

test('startup ownership: a replay-started cancellation arms no extra activation deadline', () => {
  let activated = null;
  let kills = null;
  let timerMs = null;
  const h = pfakeTimers.preparedOwnerHarness({
    startOf: () => { h.child.emit('exit', 12, null); return 'birth'; },
    onExit: () => { h.owner.cancel('signal', 'SIGINT'); },
  });
  try {
    h.owner.attach(h.child);
    activated = h.owner.activate();
    kills = h.kills.slice();
    timerMs = h.timers.active().map((job) => job.ms);
  } finally {
    h.child.emit('close', 99, null);
    h.owner.activate();
    h.owner.abandon();
  }
  assert.equal(activated, true, 'the prepared, attached owner activates');
  assert.deepEqual(kills, ['SIGINT'], 'the replayed exit callback owns exactly one initial signal');
  assert.deepEqual(timerMs, [2], 'a cancellation started by the replay arms only its escalation timer, never the activation deadline');
  assert.equal(h.timers.active().length, 0, 'the retained close released every owned timer');
  assert.equal(h.child.listenerCount('exit'), 0, 'the owned exit listener is removed after the retained close');
  assert.equal(h.child.listenerCount('close'), 0, 'the owned close listener is removed after the retained close');
  assert.equal(S.getEventListeners(process, 'SIGTERM').length, h.sigtermBefore, 'the owner removed its process handlers');
});

// ---------------------------------------------------------------------------
// The suite-publication boundary. runSuite writes its receipt and
// publishes pending cache records INTERNALLY, before the adapter regains control,
// in THREE branches: the normal return, the rejected-operation partial throw, and
// the vanished-run-root partial return. An optional SYNCHRONOUS `finalizeSuite`
// callback in runSuite options is the one place the new native logical owner can be
// observed BEFORE any of those writes; adapter-exit cleanup cannot substitute for
// it. Callback contract: it runs exactly once, after every scheduled task/rerun has
// settled and after the scheduler's failed-admission reconciliation, and only a
// literal `true` proves the boundary. false, any other return, a throw, a thenable
// or a rejected Promise leave the SUITE unverified -- that is suite-level
// uncertainty, never a native fixture failure, so it grants no cache or flake
// credit and never blames an attempt. ALL THREE publication branches pin the same
// fixed safe `admissionFailure` evidence under that one field name (never a
// differently named alternate), while an operation Error keeps its exact identity
// and its own primary metadata. Scheduler reconciliation is one global call: there
// is no second retry after the receipt/cache sinks. A zero-completed unverified
// suite reaches no verdict (INCONCLUSIVE); absent or verified callbacks keep the old
// partial verdict. "Absent callback preserves behavior" means native outcomes, API,
// cache eligibility and row qualification -- not the redundant internal retry count.
// ---------------------------------------------------------------------------
// HOST-SAMPLE ISOLATION for this block only (tier hygiene, not behavior).
// runSuite UNCONDITIONALLY starts a process-tree sampler on entry, and that
// sampler's default reads the host process table (`ps`). The registrations below
// are pure unit tests: controlled attempts replace workload execution, the
// scheduler refuses before any native/registry/spawn path, and no
// ChildProcessRegistry is ever constructed, so this instrumentation is the ONLY
// process edge they can reach. The launcher binds the sampler ONCE at module load
// (`const { startProcessTreeSampler } = require('./test-host-sample')`), so the
// seam is that module-load destructuring -- never the constructor, and never a
// launcher option. Capture a PRIVATE launcher class for this block synchronously:
// save the exact host-sample export descriptor and the exact launcher require.cache
// entry, swap in a counting wrapper that calls the REAL saved sampler with its own
// EXISTING `sample` option, drop ONLY the launcher's cache entry, require the
// launcher by literal path, then restore BOTH facts -- before any test runs. The
// real sampler keeps its own interval/stop semantics; only the host read is
// replaced, and with an UNKNOWN (null) sample, so no receipt can claim a fabricated
// zero RSS or process count. The shared module export, production code and every
// older registration in this file are untouched at every await boundary.
S.hostSampleModule = require('../../../tools/test-host-sample');
S.launcherModulePath = S.__require.resolve('../tools/test-process-launcher.js');
S.hostSampleExportDescriptor = Object.getOwnPropertyDescriptor(S.hostSampleModule, 'startProcessTreeSampler');
S.realStartProcessTreeSampler = S.hostSampleExportDescriptor.value;
S.launcherCacheHadEntry = Object.prototype.hasOwnProperty.call(S.__require.cache, S.launcherModulePath);
S.launcherCacheEntry = S.launcherCacheHadEntry ? S.__require.cache[S.launcherModulePath] : undefined;
// Private instrumentation: proves the injected sample really ran. Deliberately a
// count, never an exact host-time-dependent tick count -- the cadence belongs to
// the real sampler, and a slow host may collect more samples than a fast one.
S.logicalPublicationSampleCalls = { calls: 0 };
S.hostFreeProcessTreeSample = async () => {
  S.logicalPublicationSampleCalls.calls += 1;
  return { rssBytes: null, processCount: null };
};
S.LogicalPublicationLauncher = undefined;
try {
  Object.defineProperty(S.hostSampleModule, 'startProcessTreeSampler', {
    ...S.hostSampleExportDescriptor,
    value: function hostFreeStartProcessTreeSampler(rootPid, options) {
      return S.realStartProcessTreeSampler(rootPid, { ...options, sample: S.hostFreeProcessTreeSample });
    },
  });
  delete S.__require.cache[S.launcherModulePath];
  S.LogicalPublicationLauncher = require('../../../tools/test-process-launcher.js').TestProcessLauncher;
} finally {
  Object.defineProperty(S.hostSampleModule, 'startProcessTreeSampler', S.hostSampleExportDescriptor);
  delete S.__require.cache[S.launcherModulePath];
  if (S.launcherCacheHadEntry) S.__require.cache[S.launcherModulePath] = S.launcherCacheEntry;
}
// A leaked override or a failed restore would silently change every other
// registration in this file, so the capture is checked before any test runs.
if (typeof S.LogicalPublicationLauncher !== 'function' || S.LogicalPublicationLauncher === S.TestProcessLauncher
  || !S.LogicalPublicationLauncher.prototype) {
  throw new Error('host-sample isolation failed to capture a private launcher class');
}




S.LOGICAL_PUBLICATION_TREE = 'a'.repeat(40);



// The controlled native fact every case shares: a genuinely completed attempt
// with a verified terminal fixture/lease proof AND the complete timing/output/
// resource fields a real attempt carries, so receipt phases and resource rows are
// real values and the row would qualify (and its staged pending cache record would
// publish) if the suite boundary were verified.




test('logical publication: a native PASS suite with an unverified logical-owner finalization stays unqualified and publishes no cache record', async (t) => {
 // Sub-scenario A: the callback is present and returns false. The boundary is NOT
 // verified, so the completed PASS row becomes INCONCLUSIVE/3, blames no attempt,
 // and its staged pending cache record never reaches the sink.
  const unverified = pfakeTimers.logicalPublicationWorld(t, ['tests/a.test.js']);
  const unverifiedSuite = pfakeTimers.controlledPublicationLauncher();
  const unverifiedAttempt = pfakeTimers.controlledNativePass();
 // The pre-call value copy: asserting against the live object would be vacuous if
 // the suite boundary mutated it in place.
  const unverifiedSnapshot = structuredClone(unverifiedAttempt);
  let receiptExistedAtCallback = null;
 // Host-sample control: a "at least one more call" delta proves the injected
 // host-free sample function really ran for this sub-scenario, without asserting
 // an exact count (the cadence belongs to the real sampler, not to this test).
  const sampleCallsBeforeRefusal = S.logicalPublicationSampleCalls.calls;
  unverifiedSuite.launcher._runAttempt = async () => { unverifiedSuite.ops.push('attempt'); return unverifiedAttempt; };
  const refused = await unverifiedSuite.launcher.runSuite({
    project: 'ctm', rootDir: unverified.root, runRoot: unverified.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/a.test.js', cache: { eligible: true, digest: 'a'.repeat(64) } }],
    finalizeSuite: () => {
      unverifiedSuite.ops.push('finalize');
      receiptExistedAtCallback = fs.existsSync(unverified.resultPath);
      return false;
    },
  });
  const { ops, records } = unverifiedSuite;
  assert.equal(ops.filter((op) => op === 'finalize').length, 1, 'the suite callback runs exactly once');
  assert.equal(ops.filter((op) => op === 'attempt').length, 1);
  assert.ok(ops.indexOf('finalize') > ops.lastIndexOf('attempt'), 'the callback runs after every scheduled native attempt settled');
  assert.ok(ops.indexOf('finalize') > ops.lastIndexOf('retry'), 'the callback runs after the scheduler reconciled pending failed admissions');
  assert.equal(ops.filter((op) => op === 'retry').length, 1, 'the publication path reconciles pending failed admissions exactly once, never again after the receipt/cache sinks');
  assert.equal(ops.includes('publish'), false, 'an unverified suite publishes no pending cache record');
  assert.equal(receiptExistedAtCallback, false, 'the callback runs before any receipt is persisted');
  assert.deepEqual(records, []);
  assert.equal(refused.verdict, 'INCONCLUSIVE');
  const refusedRow = refused.tests[0];
  assert.equal(refusedRow.file, 'tests/a.test.js');
  assert.equal(refusedRow.verdict, 'INCONCLUSIVE');
  assert.equal(refusedRow.exitCode, 3);
  assert.equal(refusedRow.qualification.ok, false);
  assert.deepEqual(refusedRow.qualification.reasons, [LOGICAL_FINALIZATION_REASON], 'the reason is the fixed suite reason, never callback text');
  assert.deepEqual(refusedRow.qualification.unverifiedAttempts, [], 'suite-only uncertainty blames no attempt');
  assert.equal(refusedRow.reasons.includes(LOGICAL_FINALIZATION_REASON), true);
  assert.deepEqual(refusedRow.attempts, [unverifiedSnapshot], 'the native attempt fact is untouched');
  assert.equal(refusedRow.attempts[0].verdict, 'PASS');
  assert.equal(refusedRow.attempts[0].exitCode, 0);
  assert.equal(refusedRow.attempts[0].durationMs, CONTROLLED_NATIVE_DURATION_MS);
  const refusedReceipt = pfakeTimers.readSuiteReceipt(unverified.resultPath);
  assert.equal(refusedReceipt.verdict, 'INCONCLUSIVE');
  assert.equal(refusedReceipt.tree, S.LOGICAL_PUBLICATION_TREE);
 // The normal return is one of the three publication branches: it pins the same
 // fixed safe evidence, under the same field name, as the two partial branches.
  assert.deepEqual(refusedReceipt.admissionFailure, pfakeTimers.logicalFinalizationEvidence(),
    'the normal branch pins the same fixed safe admission evidence');
  pfakeTimers.assertNativePhases(refusedReceipt, ['tests/a.test.js']);
 // SUITE USAGE under host-sample isolation: the real sampler keeps its own
 // interval/stop semantics and the real launcher pid, while a host-free sample is
 // UNKNOWN -- never a fabricated zero RSS or zero process count.
  const refusedUsage = refusedReceipt.resources.usage;
  assert.equal(S.logicalPublicationSampleCalls.calls > sampleCallsBeforeRefusal, true,
    'the injected host-free sample really ran for the refused sub-scenario');
  assert.equal(refusedUsage.rootPid, process.pid, 'the sampled root is this suite process, not a synthetic pid');
  assert.equal(refusedUsage.intervalMs, 2000, 'the real sampler keeps its own default cadence');
  assert.equal(refusedUsage.samples, 0, 'an unmeasured sample is never counted as a real measurement');
  assert.equal(refusedUsage.missingSamples >= 1, true, 'missing samples stay UNKNOWN instead of being dropped');
  assert.equal(refusedUsage.peakRssBytes, null, 'no RSS was measured, so none is claimed');
  assert.equal(refusedUsage.peakProcesses, null, 'no process count was measured, so none is claimed');
  assert.equal(refusedReceipt.tests.length, 1);
  assert.equal(refusedReceipt.tests[0].verdict, 'INCONCLUSIVE');
  assert.equal(refusedReceipt.tests[0].exitCode, 3);
  assert.equal(refusedReceipt.tests[0].qualification.ok, false);
  assert.equal(refusedReceipt.tests[0].qualification.reasons.includes(LOGICAL_FINALIZATION_REASON), true);
  assert.deepEqual(refusedReceipt.tests[0].qualification.unverifiedAttempts, []);
  assert.deepEqual(refusedReceipt.tests[0].attempts, [unverifiedSnapshot]);
  assert.equal(refusedReceipt.cachedCount, 0);
 // The real fixture input was hashed, not the '<missing>' placeholder.
  assert.equal(/^[a-f0-9]{64}$/.test(String(refusedReceipt.artifactDigest)), true, 'a real artifact digest is persisted');
  assert.notEqual(refusedReceipt.artifactDigest, '0'.repeat(64));

 // Sub-scenario B (positive control): the literal `true` DOES prove the boundary --
 // the same controlled suite stays a qualified PASS and publishes its record.
  const verified = pfakeTimers.logicalPublicationWorld(t, ['tests/b.test.js']);
  const verifiedSuite = pfakeTimers.controlledPublicationLauncher();
  const verifiedAttempt = pfakeTimers.controlledNativePass();
  const verifiedSnapshot = structuredClone(verifiedAttempt);
  const sampleCallsBeforeVerification = S.logicalPublicationSampleCalls.calls;
  verifiedSuite.launcher._runAttempt = async () => { verifiedSuite.ops.push('attempt'); return verifiedAttempt; };
  const passed = await verifiedSuite.launcher.runSuite({
    project: 'ctm', rootDir: verified.root, runRoot: verified.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
    files: [{ file: 'tests/b.test.js', cache: { eligible: true, digest: 'b'.repeat(64) } }],
    finalizeSuite: () => { verifiedSuite.ops.push('finalize'); return true; },
  });
  assert.equal(passed.verdict, 'PASS');
  const passedRow = passed.tests[0];
  assert.equal(passedRow.verdict, 'PASS');
  assert.equal(passedRow.exitCode, 0);
  assert.equal(passedRow.qualification, undefined, 'a literal true is the only proof of the suite boundary');
  assert.equal(passedRow.reasons.includes(LOGICAL_FINALIZATION_REASON), false);
  assert.deepEqual(passedRow.attempts, [verifiedSnapshot]);
  assert.equal(verifiedSuite.records.length, 1, 'a verified suite publishes its pending cache record');
  assert.equal(verifiedSuite.records[0][0], 'b'.repeat(64));
  assert.equal(verifiedSuite.records[0][1].verdict, 'PASS');
  assert.equal(verifiedSuite.records[0][1].receiptPath, verified.resultPath);
  assert.equal(verifiedSuite.ops.filter((op) => op === 'finalize').length, 1);
  assert.ok(verifiedSuite.ops.indexOf('publish') > verifiedSuite.ops.indexOf('finalize'), 'publication follows the verified boundary');
  const passedReceipt = pfakeTimers.readSuiteReceipt(verified.resultPath);
  assert.equal(passedReceipt.verdict, 'PASS');
  assert.equal(passedReceipt.admissionFailure, undefined, 'a verified boundary carries no uncertainty evidence');
  assert.equal(passedReceipt.tests[0].verdict, 'PASS');
  assert.equal(passedReceipt.tests[0].qualification, undefined);
  pfakeTimers.assertNativePhases(passedReceipt, ['tests/b.test.js']);
  const passedUsage = passedReceipt.resources.usage;
  assert.equal(S.logicalPublicationSampleCalls.calls > sampleCallsBeforeVerification, true,
    'the injected host-free sample really ran for the verified sub-scenario too');
  assert.equal(passedUsage.rootPid, process.pid, 'the verified branch samples the same real suite process');
  assert.equal(passedUsage.samples, 0, 'a verified boundary still claims no measurement it never took');
  assert.equal(passedUsage.missingSamples >= 1, true, 'the verified branch keeps the missing sample UNKNOWN');
  assert.equal(passedUsage.peakRssBytes, null, 'the verified branch claims no unmeasured RSS');
  assert.equal(passedUsage.peakProcesses, null, 'the verified branch claims no unmeasured process count');
});

test('logical publication: a rejected operation keeps its exact frozen error and primary evidence while suite finalization is unverified', async (t) => {
  const capture = pfakeTimers.captureProcessOutput();
  t.after(() => { capture.restore(); });

 // (a) The rejected operation is a GENUINE launcher operation, in a fixed order:
 // one file completes natively, then an independent sibling rejects inside the
 // real _runAttempt (its scheduler.acquire throws the frozen admission error).
 // A private fence -- not a forced sequence -- holds the rejected sibling until
 // the completed file's REAL _runFile has actually returned; a completed-path
 // failure rejects the fence so the sibling can never hang.
  const admissionWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/completed.test.js', 'tests/rejected.test.js']);
  const admissionError = pfakeTimers.admissionTimeoutError();
  Object.freeze(admissionError);
  const admissionSuite = pfakeTimers.controlledPublicationLauncher();
  admissionSuite.launcher.scheduler.acquire = async () => { admissionSuite.ops.push('reject'); throw admissionError; };
  const admissionRunAttempt = S.LogicalPublicationLauncher.prototype._runAttempt.bind(admissionSuite.launcher);
  const { fence: admissionFence, nativeSnapshot: admissionSnapshot } = pfakeTimers.orderedRejectionFence(admissionSuite.launcher, {
    rejectedFile: 'tests/rejected.test.js', nativeAttempt: pfakeTimers.controlledNativePass(), runAttempt: admissionRunAttempt, ops: admissionSuite.ops,
  });
  let receiptExistedAtCallback = null;
  let thrown;
  try {
    thrown = await admissionSuite.launcher.runSuite({
      project: 'ctm', rootDir: admissionWorld.root, runRoot: admissionWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/completed.test.js', cache: { eligible: true, digest: 'c'.repeat(64) } }, { file: 'tests/rejected.test.js' }],
      finalizeSuite: () => {
        admissionSuite.ops.push('finalize');
        receiptExistedAtCallback = fs.existsSync(admissionWorld.resultPath);
        return false;
      },
    }).then(() => null, (error) => error);
  } finally {
    admissionFence.complete(null);
  }
  assert.equal(thrown, admissionError, 'the original operation Error keeps its exact identity');
  assert.equal(Object.isFrozen(thrown), true, 'nonextensibility survives the suite boundary');
  assert.equal(thrown.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT', 'primary metadata is retained');
  assert.equal(thrown.receipt, undefined, 'a frozen error keeps exactly the properties it had; the reference line names the real path');
  assert.equal(capture.text().includes(`[test-result] ${admissionWorld.resultPath}`), true, 'a frozen error still emits the persisted test-result reference');
  assert.equal(admissionSuite.ops.filter((op) => op === 'finalize').length, 1);
  assert.ok(admissionSuite.ops.indexOf('finalize') > admissionSuite.ops.lastIndexOf('attempt'), 'the boundary runs after the completed native row settled');
  assert.ok(admissionSuite.ops.indexOf('finalize') > admissionSuite.ops.indexOf('reject'), 'the boundary runs after the operation rejection');
  assert.ok(admissionSuite.ops.indexOf('finalize') > admissionSuite.ops.lastIndexOf('retry'));
  assert.equal(admissionSuite.ops.filter((op) => op === 'retry').length, 1, 'one global reconciliation, never a second retry after the receipt/cache sinks');
  assert.equal(admissionSuite.ops.includes('publish'), false, 'an unverified suite publishes no pending cache record');
  assert.deepEqual(admissionSuite.records, []);
  assert.equal(receiptExistedAtCallback, false, 'the boundary is observed before the failed-operation receipt is persisted');
  const admissionReceipt = pfakeTimers.readSuiteReceipt(admissionWorld.resultPath);
  assert.deepEqual(admissionReceipt.admissionFailure, { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', message: admissionError.message, details: null },
    'the PRIMARY admission evidence is preserved, never replaced by suite finalization evidence');
  assert.equal(admissionReceipt.harnessFailure, undefined);
  assert.equal(admissionReceipt.verdict, 'INCONCLUSIVE', 'a suite whose only completed row is a native PASS is inconclusive, not failed');
  assert.deepEqual(admissionReceipt.tests.map((row) => row.file), ['tests/completed.test.js'], 'the genuinely completed native row is never discarded');
  const admissionRow = admissionReceipt.tests[0];
  assert.equal(admissionRow.verdict, 'INCONCLUSIVE');
  assert.equal(admissionRow.exitCode, 3);
  assert.equal(admissionRow.qualification.ok, false);
  assert.deepEqual(admissionRow.qualification.reasons, [LOGICAL_FINALIZATION_REASON]);
  assert.deepEqual(admissionRow.qualification.unverifiedAttempts, []);
  assert.deepEqual(admissionRow.attempts, [admissionSnapshot], 'the completed native attempt fact is untouched');
  assert.equal(admissionRow.attempts[0].verdict, 'PASS');
  assert.equal(admissionRow.attempts[0].exitCode, 0);
  pfakeTimers.assertNativePhases(admissionReceipt, ['tests/completed.test.js']);

 // (b) A non-admission (harness) operation rejection: the primary harnessFailure
 // is retained unchanged and -- because no PRIMARY admissionFailure exists -- the
 // suite's own fixed safe evidence is attached alongside it.
 // Same private completion fence as (a): the harness rejection may not fire
 // before the completed file's REAL _runFile returned, and a completed-path
 // failure rejects the fence instead of hanging the sibling.
  const harnessWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/completed.test.js', 'tests/rejected.test.js']);
  const harnessError = new Error('controlled harness operation failure');
  Object.freeze(harnessError);
  const harnessSuite = pfakeTimers.controlledPublicationLauncher();
  harnessSuite.launcher.scheduler.acquire = async () => { harnessSuite.ops.push('reject'); throw harnessError; };
  const harnessRunAttempt = S.LogicalPublicationLauncher.prototype._runAttempt.bind(harnessSuite.launcher);
  const { fence: harnessFence, nativeSnapshot: harnessSnapshot } = pfakeTimers.orderedRejectionFence(harnessSuite.launcher, {
    rejectedFile: 'tests/rejected.test.js', nativeAttempt: pfakeTimers.controlledNativePass(), runAttempt: harnessRunAttempt, ops: harnessSuite.ops,
  });
  let harnessThrown;
  try {
    harnessThrown = await harnessSuite.launcher.runSuite({
      project: 'ctm', rootDir: harnessWorld.root, runRoot: harnessWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/completed.test.js' }, { file: 'tests/rejected.test.js' }],
      finalizeSuite: () => { harnessSuite.ops.push('finalize'); return false; },
    }).then(() => null, (error) => error);
  } finally {
    harnessFence.complete(null);
  }
  assert.equal(harnessThrown, harnessError, 'the original harness Error keeps its exact identity');
  assert.equal(Object.isFrozen(harnessThrown), true);
  assert.equal(capture.text().includes(`[test-result] ${harnessWorld.resultPath}`), true);
  assert.equal(harnessSuite.ops.filter((op) => op === 'finalize').length, 1);
  assert.ok(harnessSuite.ops.indexOf('finalize') > harnessSuite.ops.lastIndexOf('attempt'), 'the boundary runs after the completed native row settled');
  assert.ok(harnessSuite.ops.indexOf('finalize') > harnessSuite.ops.indexOf('reject'), 'the boundary runs after the operation rejection');
  assert.equal(harnessSuite.ops.filter((op) => op === 'retry').length, 1, 'one global reconciliation per path');
  const harnessReceipt = pfakeTimers.readSuiteReceipt(harnessWorld.resultPath);
  assert.deepEqual(harnessReceipt.harnessFailure, { code: 'TEST_HARNESS_ERROR', message: harnessError.message },
    'the primary harness failure is retained unchanged, with no details key invented');
  assert.equal('details' in harnessReceipt.harnessFailure, false);
  assert.deepEqual(harnessReceipt.admissionFailure, pfakeTimers.logicalFinalizationEvidence(),
    'with no primary admission evidence, the suite attaches its own fixed safe evidence');
  assert.equal(harnessReceipt.verdict, 'INCONCLUSIVE');
  assert.deepEqual(harnessReceipt.tests.map((row) => row.file), ['tests/completed.test.js']);
  assert.deepEqual(harnessReceipt.tests[0].attempts, [harnessSnapshot], 'the completed native attempt fact is untouched');
  assert.equal(harnessReceipt.tests[0].attempts[0].verdict, 'PASS');
  assert.equal(harnessReceipt.tests[0].verdict, 'INCONCLUSIVE');
  assert.equal(harnessReceipt.tests[0].exitCode, 3);
  pfakeTimers.assertNativePhases(harnessReceipt, ['tests/completed.test.js']);
  assert.equal(harnessSuite.ops.includes('publish'), false);
  assert.deepEqual(harnessSuite.records, []);

 // (c) A genuine native/release-policy FAIL wins over suite uncertainty: neither
 // the completed FAIL row nor the receipt may be softened to INCONCLUSIVE.
 // Same private completion fence again: the completed FAIL row is real before the
 // sibling rejection fires.
  const failWorld = pfakeTimers.logicalPublicationWorld(t, ['tests/completed.test.js', 'tests/rejected.test.js']);
  const failSuite = pfakeTimers.controlledPublicationLauncher();
  const failAttempt = {
    ...pfakeTimers.controlledNativePass(), verdict: 'FAIL', cause: 'assertion', exitCode: 1,
    records: [{ name: 'native failure', ok: false }], failed: [{ test: 'native assertion' }],
  };
  failSuite.launcher.scheduler.acquire = async () => { failSuite.ops.push('reject'); throw admissionError; };
  const failRunAttempt = S.LogicalPublicationLauncher.prototype._runAttempt.bind(failSuite.launcher);
  const { fence: failFence, nativeSnapshot: failSnapshot } = pfakeTimers.orderedRejectionFence(failSuite.launcher, {
    rejectedFile: 'tests/rejected.test.js', nativeAttempt: failAttempt, runAttempt: failRunAttempt, ops: failSuite.ops,
  });
  let failThrown;
  try {
    failThrown = await failSuite.launcher.runSuite({
      project: 'ctm', rootDir: failWorld.root, runRoot: failWorld.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/completed.test.js' }, { file: 'tests/rejected.test.js' }],
      finalizeSuite: () => { failSuite.ops.push('finalize'); return false; },
    }).then(() => null, (error) => error);
  } finally {
    failFence.complete(null);
  }
  assert.equal(failThrown, admissionError);
  assert.equal(failSuite.ops.filter((op) => op === 'finalize').length, 1);
  assert.ok(failSuite.ops.indexOf('finalize') > failSuite.ops.lastIndexOf('attempt'), 'the boundary runs after the completed FAIL row settled');
  assert.equal(failSuite.ops.filter((op) => op === 'retry').length, 1);
  const failReceipt = pfakeTimers.readSuiteReceipt(failWorld.resultPath);
  assert.equal(failReceipt.verdict, 'FAIL', 'a genuine native failure wins over suite uncertainty');
  assert.deepEqual(failReceipt.tests.map((row) => row.file), ['tests/completed.test.js']);
  assert.deepEqual(failReceipt.tests[0].attempts, [failSnapshot], 'the completed FAIL attempt fact is untouched');
  assert.equal(failReceipt.tests[0].verdict, 'FAIL');
  assert.equal(failReceipt.tests[0].exitCode, 1);
  assert.equal(failReceipt.tests[0].attempts[0].verdict, 'FAIL');
  assert.equal(failReceipt.tests[0].attempts[0].exitCode, 1);
  pfakeTimers.assertNativePhases(failReceipt, ['tests/completed.test.js']);
  assert.deepEqual(failReceipt.admissionFailure, { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', message: admissionError.message, details: null });
});

test('logical publication: the vanished-root partial return observes the unverified boundary before it persists and never publishes an unqualified row', async (t) => {
  const world = pfakeTimers.logicalPublicationWorld(t, ['tests/clean.test.js', 'tests/vanished.test.js']);
  const suite = pfakeTimers.controlledPublicationLauncher();
  const nativeAttempt = pfakeTimers.controlledNativePass();
  const nativeSnapshot = structuredClone(nativeAttempt);
 // A vanished run root is an infrastructure fact, not a test verdict: the attempt
 // carries no verdict of its own and never becomes a FAIL row.
  const vanishedAttempt = {
    attempt: 1, verdict: null, cause: 'infra', rootExists: false, cancelled: false, spawnErrorCode: 'ENOENT',
    startedAt: CONTROLLED_NATIVE_STARTED_AT, finishedAt: CONTROLLED_NATIVE_FINISHED_AT, durationMs: 0,
    fileTimeoutMs: 60000, processTimeoutMs: 60250, signal: null, timedOut: false, outputBytes: 0, outputPath: null,
    outputDigest: null, outputTruncated: false, stdout: '', stderr: '', resources: {},
    cleanup: pfakeTimers.controlledCleanupProof(), records: [], failed: [], quarantined: [], skips: [], exitCode: 1,
  };
 // Same private fence as case 2: the vanished sibling only runs after the clean
 // file's REAL _runFile returned, and a clean-path failure rejects the fence.
  const runFile = S.LogicalPublicationLauncher.prototype._runFile.bind(suite.launcher);
  const fence = pfakeTimers.completionFence();
  suite.launcher._runFile = async (options) => {
    if (options.fileSpec.file === 'tests/vanished.test.js') {
      await fence.promise;
      return runFile(options);
    }
    try {
      const row = await runFile(options);
      fence.complete(row);
      return row;
    } catch (error) {
      fence.fail(error);
      throw error;
    }
  };
  suite.launcher._runAttempt = async (options) => {
    if (options.fileSpec.file === 'tests/vanished.test.js') return vanishedAttempt;
    suite.ops.push('attempt');
    return nativeAttempt;
  };
  let receiptExistedAtCallback = null;
  let partial;
  try {
    partial = await suite.launcher.runSuite({
      project: 'ctm', rootDir: world.root, runRoot: world.runRoot, lane: 'unit', tree: S.LOGICAL_PUBLICATION_TREE,
      files: [{ file: 'tests/clean.test.js', cache: { eligible: true, digest: 'e'.repeat(64) } }, { file: 'tests/vanished.test.js' }],
      finalizeSuite: () => {
        suite.ops.push('finalize');
        receiptExistedAtCallback = fs.existsSync(world.resultPath);
        return false;
      },
    });
  } finally {
    fence.complete(null);
  }
  assert.equal(suite.ops.filter((op) => op === 'finalize').length, 1, 'the suite callback runs exactly once');
  assert.equal(receiptExistedAtCallback, false, 'the boundary is observed before the vanished-root receipt is persisted');
  assert.equal(suite.ops.includes('publish'), false, 'no cache write for an unqualified executed row');
  assert.deepEqual(suite.records, []);
  assert.ok(suite.ops.indexOf('finalize') > suite.ops.lastIndexOf('retry'), 'the completed row settles and the scheduler reconciles before the boundary');
  assert.equal(suite.ops.filter((op) => op === 'retry').length, 1);
  assert.equal(partial.verdict, 'INCONCLUSIVE');
  assert.equal(partial.infraFailure.code, 'ENOENT', 'the vanished-root evidence is intact');
  assert.equal(partial.infraFailure.path, world.root);
  assert.equal(partial.infraFailure.file, 'tests/vanished.test.js');
  assert.equal(partial.infraFailure.at, vanishedAttempt.finishedAt);
  assert.deepEqual(partial.startedIncomplete, []);
  assert.deepEqual(partial.neverStarted, ['tests/vanished.test.js']);
  const receipt = pfakeTimers.readSuiteReceipt(world.resultPath);
  assert.equal(receipt.verdict, 'INCONCLUSIVE');
  assert.equal(receipt.infraFailure.code, 'ENOENT');
  assert.equal(receipt.infraFailure.path, world.root);
  assert.equal(receipt.infraFailure.file, 'tests/vanished.test.js');
  assert.deepEqual(receipt.startedIncomplete, []);
  assert.deepEqual(receipt.neverStarted, ['tests/vanished.test.js']);
  assert.deepEqual(receipt.admissionFailure, pfakeTimers.logicalFinalizationEvidence(), 'the vanished-root return carries the suite\'s own fixed safe evidence');
  pfakeTimers.assertNativePhases(receipt, ['tests/clean.test.js']);
  assert.deepEqual(receipt.tests.map((row) => row.file), ['tests/clean.test.js'], 'the completed genuine row remains');
  const row = receipt.tests[0];
  assert.equal(row.attempts[0].verdict, 'PASS');
  assert.equal(row.attempts[0].exitCode, 0);
  assert.deepEqual(row.attempts, [nativeSnapshot], 'the completed native attempt fact is untouched');
  assert.equal(row.verdict, 'INCONCLUSIVE');
  assert.equal(row.exitCode, 3);
  assert.equal(row.qualification.ok, false);
  assert.deepEqual(row.qualification.reasons, [LOGICAL_FINALIZATION_REASON]);
  assert.deepEqual(row.qualification.unverifiedAttempts, []);
});