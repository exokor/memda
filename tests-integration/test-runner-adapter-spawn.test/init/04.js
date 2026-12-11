'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const pwaitFor = require('../parts/03-wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const CODE_OWNER_CLOSED = 'TEST_RESOURCE_ADMISSION_BORROW_OWNER_CLOSED';



// (3) An UNREADABLE release proof: the marker removal is really refused and the release really
// reports false, but the recovery observation itself throws a frozen error. Unreadable is NOT
// clean, so otherwise-successful work must be admission exit3 -- and the observation error must
// never propagate or be reported as the outcome.
test('L1 wrapper: an unreadable release proof is admission exit 3, never a silent success', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  let realSnapshot = null;
  // G3 finding 4: the ACTUAL bound retry/close, saved before any observation wrapper exists.
  let realRetry = null;
  let realClose = null;
  let hideRecovery = true;
  let bodyError = null;
  const state = killedBundle.proofState();
  const frozenObserver = Object.freeze(Object.assign(new Error('EIO: reading the logical recovery summary failed'), { code: 'EIO' }));
  const fault = { armed: true, path: null, code: 'EACCES' };
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    fault.path = markerDir;
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, fault);
    const releaseFacts = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        realRetry = owner.retryFailedBorrows.bind(owner);
        realClose = owner.close.bind(owner);
        realSnapshot = owner.snapshotRecovery.bind(owner);
        owner.snapshotRecovery = () => { if (hideRecovery) throw frozenObserver; return realSnapshot(); };
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          grant.release = () => { const result = originRelease(); releaseFacts.push(result); return result; };
          return grant;
        };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(releaseFacts.length, 2, 'the initial in-process release attempt plus the ONE bounded same-handle retry');
    assert.equal(releaseFacts[0], false, 'the real release is refused');
    assert.equal(releaseFacts[1], false, 'the bounded retry is refused too (the removal refusal is persistent)');
    assert.equal(calls.refusals >= 2, true, `the canonical removal refusal really fired for both attempts (refusals ${calls.refusals})`);
    assert.equal(fs.existsSync(markerDir), true, 'the loan and its canonical marker are retained');
    assert.equal(owner.held(), 1, 'the owner still holds the successful loan');
    assert.equal(outcome.error, null, 'the unreadable-proof error is never propagated as the outcome');
    assert.equal(killedBundle.mappedExit(outcome), 3,
      `an unreadable release proof cannot classify as ordinary-clean success (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
  } catch (error) {
    bodyError = error;
  } finally {
    // STOP-BEFORE-HEAL: prove the join FIRST (finish() is the cached join and also
    // opens the modeled child / restores the captured globals when the body failed before settling it),
    // and attempt NO healing, release, close or listener sweep while the join is unknown.
    const join = run ? pwaitFor.retainSettlement(run.finish()) : null;
    // A setup throw BEFORE startWrapper returned constructed POSITIVELY NOTHING (no run, no owner, no
    // child), so there is no join to wait for and nothing to drain -- only fixture files exist.
    const nothingConstructed = run === null && owner === null;
    let joined = nothingConstructed;
    if (join) {
      try { await S.waitFor(() => join.settled, { label: 'the unreadable-release-proof run to settle' }); } catch { /* joined stays false */ }
      joined = join.settled === true && run.facts.done === true;
    }
    // G3 finding 5: the helper treats an absent owner as clean, so an owner is required POSITIVELY for
    // every run that really was constructed.
    if (!joined || (owner === null && !nothingConstructed)) {
      throw new Error('L1 wrapper unreadable-release-proof cleanup: the run/owner was not positively joined, '
        + `so no cleanup was attempted (joined=${joined}, owner=${owner !== null}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // The ACTUAL child closed and the run settled: only now restore the exact fs/proof fault and
    // complete the SAME public handle through the SAVED REAL retry/close.
    fault.armed = false;
    hideRecovery = false;
    state.healed = true;
    const { unverified } = pwaitFor.drainOwnersVerified([{
      state,
      dir: tmpRoot,
      facts: {
        get owner() { return owner; },
        originReleases: [() => originRelease?.()],
        realRetry: () => realRetry?.(),
        realClose: () => realClose?.(),
      },
    }]);
    const held = owner ? owner.held() : null;
    if (unverified.length > 0 || (held !== 0 && !nothingConstructed)) {
      throw new Error('L1 wrapper unreadable-release-proof cleanup: the delegated owner was not positively drained '
        + `(held=${held}, unverified=${unverified.length}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // G5: the listener sweep runs LAST, only once the drain proof was positively verified.
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (bodyError) throw bodyError;
});

// (4) An UNREADABLE finalization proof: the real close runs, but reading its result throws a frozen
// error, so no positive close proof is available. That is new L1 uncertainty, so the outcome is
// admission exit3 even though the live failed-only summary is clean -- and it never replaces the
// primary/native outcome the source already captured.
test('L1 wrapper: an unreadable finalization proof is admission exit 3 even with a clean live summary', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  let realClose = null;
  let hideCloseResult = true;
  const state = killedBundle.proofState();
  const frozenCloseObservation = Object.freeze(Object.assign(new Error('EIO: reading the logical close proof failed'), { code: 'EIO' }));
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const closeFacts = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          return grant;
        };
        realClose = owner.close.bind(owner);
        owner.close = (...args) => {
          closeFacts.push(1);
          const result = realClose(...args);      // the real close DOES run and does succeed
          if (hideCloseResult) throw frozenCloseObservation; // ...but its proof cannot be observed
          return result;
        };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(closeFacts.length, 1, 'the owner was finalized exactly once');
    assert.equal(calls.removals, 1, 'the successful release really removed the marker');
    assert.equal(outcome.error, null, 'the unreadable close observation never becomes the captured outcome');
    assert.equal(owner.held(), 0, 'the successful loan is released');
    hideCloseResult = false;
    assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
      'the live failed-only summary is clean -- so the exit below cannot come from lingering state');
    assert.equal(killedBundle.mappedExit(outcome), 3,
      `an unreadable finalization proof is new L1 uncertainty (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
  } finally {
    try { await run?.finish(); } catch { /* already settled */ }
    hideCloseResult = false;
    try { originRelease?.(); } catch { /* private-world cleanup only */ }
    state.healed = true;
    try { owner?.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { owner?.close(); } catch { /* private-world cleanup only */ }
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// (5) A REFUSING diagnostic: the release guard failure is real, and every diagnostic write (both
// the ordinary stderr path and the synchronous fd-2 path) refuses with an error whose text carries
// a synthetic secret. The status must survive unchanged, the owner must stay retained, and the
// secret must never surface -- a diagnostic is never allowed to become the release status.
test('L1 wrapper: a refusing fd-2 release diagnostic neither replaces the status nor leaks its text', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  // G3 finding 4: the ACTUAL bound retry/close, saved before any observation wrapper exists.
  let realRetry = null;
  let realClose = null;
  let bodyError = null;
  const SECRET = 'SYNTHETIC-SECRET-l1';
  const refusal = Object.freeze(Object.assign(new Error(`EACCES: refusing the release diagnostic ${SECRET}`), { code: 'EACCES' }));
  const diagnostics = killedBundle.captureDiagnostics({ refuseWith: refusal, stderrMatch: /failed to release reservation/, refuseEveryFd2: true });
  const state = killedBundle.proofState();
  fs.writeSync = diagnostics.sync;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const releaseFacts = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      stderrWrite: diagnostics.write,
      // This case owns the fd-2 sink itself (it is the refusing diagnostic under test).
      captureFd2: false,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        realRetry = owner.retryFailedBorrows.bind(owner);
        realClose = owner.close.bind(owner);
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          grant.release = () => {
            const result = originRelease();
            releaseFacts.push({ result, recovery: killedBundle.recoveryView(owner.snapshotRecovery()) });
            return result;
          };
          return grant;
        };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    assert.equal(owner.held(), 1, 'the healthy borrow holds one loan');
    state.arm = true; // the release loses its proof from here on
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(releaseFacts.length, 2, 'the initial in-process release attempt plus the ONE bounded same-handle retry');
    assert.equal(releaseFacts[0].result, false, 'the real release is refused');
    assert.deepEqual(releaseFacts[0].recovery, { ok: false, pending: 0, guardPending: true }, 'the actual owner reports guard-only uncertainty');
    assert.equal(releaseFacts[1].result, false, 'the bounded retry is refused too: the guard proof is still pending');
    assert.deepEqual(releaseFacts[1].recovery, { ok: false, pending: 0, guardPending: true }, 'and still reports guard-only uncertainty');
    assert.equal(outcome.error, null, 'a refusing diagnostic never becomes the outcome');
    assert.equal(killedBundle.mappedExit(outcome), 3,
      `the observed guard failure keeps its admission status despite the refusing diagnostic (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode})`);
    assert.equal(owner.held(), 1, 'the owner is still retained: no implicit release');
    assert.equal(diagnostics.all().includes(SECRET), false,
      'no raw diagnostic-refusal text (secret included) may reach the captured output');
  } catch (error) {
    bodyError = error;
  } finally {
    // G3 finding 2 (STOP-BEFORE-HEAL): prove the join FIRST (finish() is the cached join and also opens
    // the modeled child / restores the captured globals when the body failed before settling it), and
    // attempt NO healing, release, close or listener sweep while the join is unknown. The fixture's OWN
    // diagnostic sinks are still restored on both paths -- they are this fixture's globals, not the
    // wrapper's release backstop, which is deliberately left registered while the join is unproven.
    const join = run ? pwaitFor.retainSettlement(run.finish()) : null;
    // A setup throw BEFORE startWrapper returned constructed POSITIVELY NOTHING (no run, no owner, no
    // child), so there is no join to wait for and nothing to drain -- only fixture files exist.
    const nothingConstructed = run === null && owner === null;
    let joined = nothingConstructed;
    if (join) {
      try { await S.waitFor(() => join.settled, { label: 'the refusing-diagnostic run to settle' }); } catch { /* joined stays false */ }
      joined = join.settled === true && run.facts.done === true;
    }
    // G3 finding 5: the helper treats an absent owner as clean, so an owner is required POSITIVELY for
    // every run that really was constructed.
    if (!joined || (owner === null && !nothingConstructed)) {
      diagnostics.restore();
      throw new Error('L1 wrapper refusing-diagnostic cleanup: the run/owner was not positively joined, so no '
        + `cleanup was attempted (joined=${joined}, owner=${owner !== null}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // The ACTUAL child closed and the run settled: only now restore the exact diagnostic/guard faults
    // and complete the SAME public handle through the SAVED REAL retry/close.
    state.arm = false;
    state.pending = false;
    state.healed = true;
    const { unverified } = pwaitFor.drainOwnersVerified([{
      state,
      dir: tmpRoot,
      facts: {
        get owner() { return owner; },
        originReleases: [() => originRelease?.()],
        realRetry: () => realRetry?.(),
        realClose: () => realClose?.(),
      },
    }]);
    const held = owner ? owner.held() : null;
    diagnostics.restore();
    if (unverified.length > 0 || (held !== 0 && !nothingConstructed)) {
      throw new Error('L1 wrapper refusing-diagnostic cleanup: the delegated owner was not positively drained '
        + `(held=${held}, unverified=${unverified.length}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // G5: the listener sweep runs LAST, only once the drain proof was positively verified.
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (bodyError) throw bodyError;
});

test('L1 wrapper: an unreadable live-proof property is unknown, never an escape or a skipped close', async () => {
  await killedBundle.runPropertyFaultCase({ faultAt: 'live', property: 'ok' });
});

test('L1 wrapper: an unreadable retry-summary property is unknown, never an escape or a skipped close', async () => {
  await killedBundle.runPropertyFaultCase({ faultAt: 'retry', property: 'pending' });
});

test('L1 wrapper: an unreadable close-result property is unknown, never an escape or a skipped close', async () => {
  await killedBundle.runPropertyFaultCase({ faultAt: 'close', property: 'recovery' });
});


// The LAST unknown-proof shape: the three cases above make a proof property THROW, which is a
// different contract from a proof that reads perfectly well and is nevertheless not a value -- a THENABLE.
// Each cell below drives the REAL owner and decorates exactly ONE real proof with an own `then` FUNCTION:
// the actual method runs FIRST and returns its REAL object, no ok/reason/pending/guardPending is fabricated,
// and the decorator counts every invocation and throws if this synchronous boundary ever treats the proof as
// a promise. Pre-fix the field readers accept the healthy thenable, so an otherwise-successful run is exit 0;
// the sticky exit 3 is the causal observation, taken with the retry/close/live observations still recorded.
test('L2 wrapper: a healthy-looking thenable proof is never accepted as a positive close', async (t) => {
  const tmpRoot = killedBundle.makeTmpDir();
  // POSITIVE joined-teardown contract: a world is removed only when its own run and owner were positively
  // joined AND drained; an unproven one is retained here so the parent guard below can never erase it.
  const retained = [];
  const cells = [
    { name: 'the ACTUAL retry summary carries its own then', target: 'retry' },
    { name: 'the ACTUAL close result carries its own then', target: 'close' },
    { name: 'the ACTUAL close nested recovery carries its own then', target: 'recovery' },
  ];
  try {
    for (const cell of cells) {
      // Each unknown-proof shape is its own RED evidence: a failing cell never stops the others.
      await t.test(cell.name, async () => {
        const caseRoot = path.join(tmpRoot, cell.name.replace(/\W+/g, '-').slice(0, 48));
        const world = killedBundle.wrapperWorld(path.join(caseRoot, 'world'), { slots: [0] });
        const markerDir = S.markerPath(world.dir, world.record, 0);
        const poolDir = path.dirname(markerDir);
        const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
        const state = killedBundle.proofState();
        // Every binding the teardown below reads is declared HERE, in the subtest scope -- never inside
        // the `try` (a try-scoped binding made a sibling teardown throw instead of reporting its case).
        let owner = null;
        let originRelease = null;
        let realRetry = null;
        let realClose = null;
        let realSnapshot = null;
        let releaseCalls = 0;
        let thenCalls = 0;
        let decorated = null;
        const observed = { retry: 0, close: 0, snapshot: 0 };
        let bodyError = null;
        const run = killedBundle.startWrapper({
          root: caseRoot,
          reservation: JSON.stringify(world.descriptor),
          createDelegatedBroker: (options) => {
            owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
            // The ACTUAL bound methods, saved BEFORE any wrapper exists: the teardown drives THESE, never
            // an observation wrapper. retry = the failed-only retry summary, close = the close result,
            // snapshot = the live recovery summary.
            realRetry = owner.retryFailedBorrows.bind(owner);
            realClose = owner.close.bind(owner);
            realSnapshot = owner.snapshotRecovery.bind(owner);
            const realBorrow = owner.borrowUpTo.bind(owner);
            owner.borrowUpTo = (borrowOptions) => {
              const grant = realBorrow(borrowOptions);
              originRelease = grant.release.bind(grant);
              // The REAL result is returned unchanged; only the call count is observed here.
              grant.release = () => { releaseCalls += 1; return originRelease(); };
              return grant;
            };
            // A thenable is an UNKNOWN proof: this adds an own `then` FUNCTION to the REAL, otherwise
            // healthy proof object, counts every time it is invoked, and throws if the boundary ever calls
            // it -- so `thenCalls === 0` is a positive observation, not an absence of evidence.
            const withThen = (value) => {
              decorated = value;
              value.then = () => { thenCalls += 1; throw new Error('a proof must never be treated as a promise'); };
              return value;
            };
            // ONE small loop over the three SAVED REAL methods: call the real method first, return its REAL
            // object, count the observation, and decorate ONLY this cell's selected proof. Cells 1 and 2
            // decorate the retry summary / the close result itself; cell 3 decorates the close result's
            // NESTED recovery IN PLACE, so the object handed back is still the real one.
            for (const [label, real] of [['retry', realRetry], ['close', realClose], ['snapshot', realSnapshot]]) {
              const instrumented = (...args) => {
                const value = real(...args);
                observed[label] += 1;
                if (label === cell.target) return withThen(value);
                if (label === 'close' && cell.target === 'recovery' && value && typeof value === 'object' && value.recovery && typeof value.recovery === 'object') {
                  withThen(value.recovery);
                }
                return value;
              };
              if (label === 'retry') owner.retryFailedBorrows = instrumented;
              else if (label === 'close') owner.close = instrumented;
              else owner.snapshotRecovery = instrumented;
            }
            return owner;
          },
        });
        const drainRecord = {
          state,
          dir: caseRoot,
          facts: {
            get owner() { return owner; },
            originReleases: [() => originRelease?.()],
            realRetry: () => realRetry?.(),
            realClose: () => realClose?.(),
          },
        };
        try {
          const started = await run.waitForChildOrTerminal();
          assert.equal(started, true, `${cell.name}: the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
          assert.equal(owner.held(), 1, `${cell.name}: the healthy borrow really holds one loan before the child is settled`);
          // Modeled native work: the child's own outcome is a clean 0, so ONLY the proof shape can decide.
          run.settleChild({ code: 0, signal: null });
          const outcome = await run.finish();

          // The decorated object is the REAL proof, with REAL healthy fields -- and an own then FUNCTION.
          assert.equal(typeof decorated.then, 'function', `${cell.name}: the real proof really carries its own then`);
          if (cell.target === 'close') {
            assert.equal(decorated.ok, true, `${cell.name}: the real close result is otherwise healthy (ok true)`);
            assert.equal(decorated.reason, null, `${cell.name}: with its own real reason field (a positive close reports no reason)`);
            assert.deepEqual(killedBundle.recoveryView(decorated.recovery), { ok: true, pending: 0, guardPending: false },
              `${cell.name}: and its nested recovery is otherwise healthy -- only then is unknown`);
          } else {
            assert.deepEqual({ ok: decorated.ok, pending: decorated.pending, guardPending: decorated.guardPending },
              { ok: true, pending: [], guardPending: false },
              `${cell.name}: the real proof object is otherwise exactly healthy -- only then is unknown`);
          }
          assert.equal(thenCalls, 0, `${cell.name}: the synchronous boundary never treated a proof as a promise`);
          assert.equal(killedBundle.mappedExit(outcome), 3,
            `${cell.name}: a healthy-looking thenable is NOT a positive proof, so otherwise-successful work is admission exit 3 (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
          assert.equal(releaseCalls, 1, `${cell.name}: the real public handle really completed, exactly once`);
          assert.ok(observed.retry >= 1, `${cell.name}: the failed-only retry summary was still observed (observed ${observed.retry})`);
          assert.equal(observed.close, 1, `${cell.name}: and the close ran exactly ONCE (observed ${observed.close})`);
          assert.ok(observed.snapshot >= 1, `${cell.name}: and the live recovery summary was still observed (observed ${observed.snapshot})`);
          assert.equal(calls.removals, 1, `${cell.name}: the canonical own claim was removed exactly once`);
          assert.equal(fs.existsSync(markerDir), false, `${cell.name}: and it is really gone`);
          assert.equal(owner.held(), 0, `${cell.name}: the successful loan is released, so held()===0 cannot explain exit 3`);
          assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
            `${cell.name}: the end state is positively clean -- the observed exit is STICKY doubt over an unknown proof`);
          run.assertExitListenersRestored({ expectedBackstops: 1 });
        } catch (error) {
          bodyError = error;
        } finally {
          // STOP-BEFORE-HEAL: prove the join FIRST (finish() is the cached join and also opens the modeled
          // child when the body failed before settling it). Nothing is healed, released, closed or swept
          // while the join is unknown, and an unjoined world is RETAINED.
          const join = pwaitFor.retainSettlement(run.finish());
          let joined = false;
          try { await S.waitFor(() => join.settled, { label: `${cell.name}: the run to settle` }); } catch { /* joined stays false */ }
          joined = join.settled === true && run.facts.done === true;
          if (!joined || owner === null) {
            retained.push(caseRoot);
            throw new Error(`${cell.name}: the run/owner was not positively joined, so no cleanup was attempted `
              + `(joined=${joined}, owner=${owner !== null}); world retained: ${caseRoot}`
              + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
          }
          // Restore THIS fixture's own addition before the real handles run, then heal the proof state and
          // drain the SAME real owner through the SAVED REAL retry/close plus the live snapshot.
          if (decorated) { try { delete decorated.then; } catch { /* never masks the case outcome */ } }
          state.arm = false;
          state.pending = false;
          state.healed = true;
          const { unverified } = pwaitFor.drainOwnersVerified([drainRecord]);
          const held = owner ? owner.held() : null;
          if (unverified.length > 0 || held !== 0) {
            retained.push(caseRoot);
            throw new Error(`${cell.name}: the delegated owner was not positively drained `
              + `(held=${held}, unverified=${unverified.length}); world retained: ${caseRoot}`
              + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
          }
          // Only NOW the listener sweep and the world removal.
          run.drainExitListeners();
          fs.rmSync(caseRoot, { recursive: true, force: true });
        }
        if (bodyError) throw bodyError;
      }).catch(() => { /* the runner records the cell failure; keep the remaining thenable cells running */ });
    }
  } finally {
    // The parent is removed ONLY when every cell world drained positively; a retained cell must never be
    // erased by this outer path.
    if (retained.length === 0) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// ===========================================================================
// Strict-close additions: the post-child boundary order.
// The wrapper's same public handle is retried ONCE at its child-joined boundary
// after a failed first attempt, the doubt it observed is STICKY, and a close that
// refuses solely because a successful loan is still held is never accepted as a
// positive close. Both cases drive the ACTUAL DelegatedSlotBroker with the
// reviewed pure guard; nothing here is a stubbed owner.
// ===========================================================================

// The wrapper's OWN loan is released positively, so the cleanup proof itself is clean
// and the guard is clean -- while ONE untouched sibling loan stays held through the same real owner.
// The close can therefore only refuse for `active-loans`, and that refusal is NOT a positive close:
// the run is the shared admission exit3, the sibling is retained (never implicitly released, never
// releaseAll'd) and the wrapper's own canonical claim is really gone.
test('L2 wrapper: a close refused by an untouched sibling loan is never accepted as positive', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  let originSiblingRelease = null;
  let releaseAllCalls = 0;
  // G3 finding 4: the ACTUAL bound retry/close, saved before the observation wrappers below, so
  // fixture teardown drives the real implementation rather than an instrumented wrapper.
  let realRetry = null;
  let realClose = null;
  let bodyError = null;
  const state = killedBundle.proofState();
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const releaseFacts = [];
    const closeFacts = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        realRetry = owner.retryFailedBorrows.bind(owner);
        realClose = owner.close.bind(owner);
        const realReleaseAll = owner.releaseAll.bind(owner);
        owner.releaseAll = (...args) => { releaseAllCalls += 1; return realReleaseAll(...args); };
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          // The wrapper's OWN public handle completes positively: the cleanup proof stays clean.
          grant.release = () => {
            const result = originRelease();
            releaseFacts.push({ result, heldAfter: owner.held() });
            return result;
          };
          // ONE untouched sibling loan on the SAME real owner, so the close's only refusal is it.
          const sibling = realBorrow({ max: 1, memoryBytes: 0 });
          originSiblingRelease = sibling.release.bind(sibling);
          return grant;
        };
        owner.close = (...args) => {
          const result = realClose(...args);
          closeFacts.push({ ok: result.ok === true, reason: result.reason, recovery: killedBundle.recoveryView(result.recovery) });
          return result;
        };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    assert.equal(owner.held(), 2, 'the wrapper loan and the untouched sibling loan are both held while the child runs');
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(outcome.error, null, `no unexpected throw (observed ${outcome.error && outcome.error.message})`);
    assert.deepEqual(releaseFacts, [{ result: true, heldAfter: 1 }], 'the wrapper released its OWN loan exactly once, positively');
    assert.equal(calls.removals, 1, 'and really removed its canonical own claim');
    assert.equal(closeFacts.length, 1, 'the owner is finalized exactly once');
    assert.equal(closeFacts[0].ok, false, 'the real close refuses: a successful loan is still held');
    assert.equal(closeFacts[0].reason, 'active-loans', `the refusal is SOLELY the untouched sibling (observed ${closeFacts[0].reason})`);
    assert.deepEqual(closeFacts[0].recovery, { ok: true, pending: 0, guardPending: false },
      'and its own recovery proof is otherwise clean -- the refusal SHAPE alone must be doubt');
    assert.equal(owner.held(), 1, 'the untouched sibling loan is RETAINED, never implicitly released');
    assert.equal(releaseAllCalls, 0, 'and the wrapper never calls releaseAll to fabricate closure');
    assert.equal(killedBundle.mappedExit(outcome), 3,
      `an otherwise-successful run whose only doubt is a refused close is admission exit 3 (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
    run.assertExitListenersRestored({ expectedBackstops: 1 });
  } catch (error) {
    bodyError = error;
  } finally {
    // G3 finding 2 (STOP-BEFORE-HEAL): prove the join FIRST (finish() is the cached join and also opens
    // the modeled child / restores the captured globals when the body failed before settling it), and
    // attempt NO healing, release, close or listener sweep while the join is unknown.
    const join = run ? pwaitFor.retainSettlement(run.finish()) : null;
    // A setup throw BEFORE startWrapper returned constructed POSITIVELY NOTHING (no run, no owner, no
    // child), so there is no join to wait for and nothing to drain -- only fixture files exist.
    const nothingConstructed = run === null && owner === null;
    let joined = nothingConstructed;
    if (join) {
      try { await S.waitFor(() => join.settled, { label: 'the sibling-loan control run to settle' }); } catch { /* joined stays false */ }
      joined = join.settled === true && run.facts.done === true;
    }
    // G3 finding 5: the helper treats an absent owner as clean, so an owner is required POSITIVELY for
    // every run that really was constructed.
    if (!joined || (owner === null && !nothingConstructed)) {
      throw new Error('L2 wrapper sibling-loan cleanup: the run/owner was not positively joined, so no cleanup '
        + `was attempted (joined=${joined}, owner=${owner !== null}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // The ACTUAL child closed and the run settled: only now complete BOTH original public handles (the
    // wrapper's own loan and the untouched sibling) through the SAVED REAL retry/close and require a
    // POSITIVE drain (close ok true, clean summary, held 0) before the listener sweep and removal.
    state.healed = true;
    const { unverified } = pwaitFor.drainOwnersVerified([{
      state,
      dir: tmpRoot,
      facts: {
        get owner() { return owner; },
        originReleases: [() => originRelease?.(), () => originSiblingRelease?.()],
        realRetry: () => realRetry?.(),
        realClose: () => realClose?.(),
      },
    }]);
    const held = owner ? owner.held() : null;
    if (unverified.length > 0 || (held !== 0 && !nothingConstructed)) {
      throw new Error('L2 wrapper sibling-loan cleanup: the real owner was not positively drained '
        + `(held=${held}, unverified=${unverified.length}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // G5: the listener sweep runs LAST, only once the drain proof was positively verified.
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (bodyError) throw bodyError;
});

// The boundary attempts the SAME public handle once, and ONE bounded
// additional same-handle retry follows ONLY because that first attempt failed. A first-attempt THROW
// is a failed cleanup, so the retry runs; when the retry heals the handle the doubt is still STICKY,
// so otherwise-successful native work is the shared admission exit3 -- not the obsolete generic 1 --
// and no third release, no double close and no fabricated status is involved.
test('L2 wrapper: a thrown first release is retried exactly once through the same handle and stays sticky after it heals', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  // G3 finding 4: the ACTUAL bound retry/close, saved before the observation wrappers below.
  let realRetry = null;
  let realClose = null;
  let bodyError = null;
  const state = killedBundle.proofState();
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const order = [];
    const releaseFacts = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        realRetry = owner.retryFailedBorrows.bind(owner);
        realClose = owner.close.bind(owner);
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          order.push('borrow');
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          // The SAME public handle is completed on the retry: the first attempt throws before it is
          // reached, so the retry is the call that really releases the loan.
          grant.release = () => {
            order.push('attempt');
            const attempt = { index: releaseFacts.length + 1, result: null, threw: null };
            releaseFacts.push(attempt);
            if (attempt.index === 1) {
              attempt.threw = new Error('injected: the first logical release threw');
              throw attempt.threw;
            }
            attempt.result = originRelease();
            return attempt.result;
          };
          return grant;
        };
        owner.retryFailedBorrows = (...args) => { order.push('retry'); return realRetry(...args); };
        owner.close = (...args) => { order.push('close'); return realClose(...args); };
        const realSnapshot = owner.snapshotRecovery.bind(owner);
        owner.snapshotRecovery = (...args) => { order.push('snapshot'); return realSnapshot(...args); };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    assert.equal(owner.held(), 1, 'the real loan is held while the child runs');
    assert.deepEqual(order, ['borrow'], 'nothing but the borrow is observed while the native child is still running');
    order.push('child-close');
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(outcome.error, null, `no unexpected throw (observed ${outcome.error && outcome.error.message})`);
    assert.deepEqual(order.filter((step) => step !== 'snapshot'), ['borrow', 'child-close', 'attempt', 'attempt', 'retry', 'close'],
      `the boundary retries the SAME handle once, then retries failed borrows, then closes ONCE (observed ${JSON.stringify(order)})`);
    assert.equal(releaseFacts.length, 2, 'exactly two release attempts through the one public handle -- no third release from the finally');
    assert.equal(releaseFacts[0].threw instanceof Error, true, 'the first attempt really threw');
    assert.equal(releaseFacts[1].result, true, 'and the bounded retry completed through the SAME real handle');
    assert.equal(order.lastIndexOf('snapshot') > order.indexOf('close'), true, 'the live proof is still observed after that close');
    assert.equal(calls.removals, 1, 'the canonical marker is removed exactly once');
    assert.equal(owner.held(), 0, 'the loan is released');
    assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
      'the healed end state is positively clean, so the exit below is STICKY doubt -- never lingering state');
    assert.equal(order.filter((step) => step === 'close').length, 1, 'the owner is closed exactly once, never a double close');
    assert.equal(outcome.stderr.includes('injected: the first logical release threw'), false,
      'the raw release error text is never reported');
    assert.equal(killedBundle.mappedExit(outcome), 3,
      `otherwise-successful work with a healed-but-observed unverified cleanup is admission exit 3 (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
    assert.throws(() => owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, 'the SAME actual owner is terminal afterwards');
    run.assertExitListenersRestored({ expectedBackstops: 1 });
  } catch (error) {
    bodyError = error;
  } finally {
    // G3 finding 2 (STOP-BEFORE-HEAL): prove the join FIRST (finish() is the cached join and also opens
    // the modeled child / restores the captured globals when the body failed before settling it), and
    // attempt NO healing, release, close or listener sweep while the join is unknown.
    const join = run ? pwaitFor.retainSettlement(run.finish()) : null;
    // A setup throw BEFORE startWrapper returned constructed POSITIVELY NOTHING (no run, no owner, no
    // child), so there is no join to wait for and nothing to drain -- only fixture files exist.
    const nothingConstructed = run === null && owner === null;
    let joined = nothingConstructed;
    if (join) {
      try { await S.waitFor(() => join.settled, { label: 'the thrown-first-release control run to settle' }); } catch { /* joined stays false */ }
      joined = join.settled === true && run.facts.done === true;
    }
    // G3 finding 5: the helper treats an absent owner as clean, so an owner is required POSITIVELY for
    // every run that really was constructed.
    if (!joined || (owner === null && !nothingConstructed)) {
      throw new Error('L2 wrapper thrown-first-release cleanup: the run/owner was not positively joined, so no '
        + `cleanup was attempted (joined=${joined}, owner=${owner !== null}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // The ACTUAL child closed and the run settled: only now complete the SAME public handle through the
    // SAVED REAL retry/close and require a POSITIVE drain before the listener sweep and removal.
    state.healed = true;
    const { unverified } = pwaitFor.drainOwnersVerified([{
      state,
      dir: tmpRoot,
      facts: {
        get owner() { return owner; },
        originReleases: [() => originRelease?.()],
        realRetry: () => realRetry?.(),
        realClose: () => realClose?.(),
      },
    }]);
    const held = owner ? owner.held() : null;
    if (unverified.length > 0 || (held !== 0 && !nothingConstructed)) {
      throw new Error('L2 wrapper thrown-first-release cleanup: the real owner was not positively drained '
        + `(held=${held}, unverified=${unverified.length}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // G5: the listener sweep runs LAST, only once the drain proof was positively verified.
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (bodyError) throw bodyError;
});


// The exceptional pre-child unwind uses the SAME bounded release pass: the wrapper's own `finally` is the ONLY cleanup pass when a genuine
// post-grant, pre-child failure escapes `main`, so it must run the SAME bounded same-handle
// pass as the child-joined boundary -- the initial attempt plus ONE additional attempt of the
// SAME public handle, and only when that first logical attempt really failed. The failure here
// is a GENUINE post-grant throw: the wrapper itself reads its own raw grant's `descriptor`
// (handed to the child unreshaped), so the throw happens AFTER `installRelease()` published the
// real handle and BEFORE the spawn seam is ever reached -- no child is created, fabricated or
// settled. The fixture's refusal is its own: the first attempt ARMS a real canonical-marker
// removal refusal (a REAL `false`, canonical claim retained), and the fault is healed the moment
// that attempt returned, so the bounded retry really completes on the same handle. The EXACT
// primary -- a frozen Error object, and a literal falsy `0` -- must escape `main` unchanged.
test('L2 wrapper: an exceptional pre-child unwind retries the same public handle once and keeps its exact primary', async (t) => {
  const tmpRoot = killedBundle.makeTmpDir();
  // A world is removed only when its own run and owner were POSITIVELY joined and drained; an
  // unproven one is retained here so the parent guard below can never erase it.
  const retained = [];
  const frozenPrimary = Object.freeze(Object.assign(new Error('post-grant descriptor read exploded'), { code: 'L2_EXCEPTIONAL_DESCRIPTOR' }));
  const cases = [
    { name: 'a frozen Error primary', primary: frozenPrimary },
    // A literal falsy primary is the other half of the same contract: it must reach the caller as
    // the throw VALUE, never be coerced into a status, a message or a truthiness check.
    { name: 'a literal falsy 0 primary', primary: 0 },
  ];
  try {
    for (const scenario of cases) {
      // Each primary is its own awaited subcase: a failing one never stops the other.
      await t.test(scenario.name, async () => {
        const caseRoot = path.join(tmpRoot, scenario.name.replace(/\W+/g, '-').slice(0, 48));
        const world = killedBundle.wrapperWorld(path.join(caseRoot, 'world'), { slots: [0] });
        const markerDir = S.markerPath(world.dir, world.record, 0);
        const poolDir = path.dirname(markerDir);
        // This fixture's OWN refusal seam, armed BY the first release attempt and healed right after
        // it: the canonical removal genuinely fails once (a real refusal, a real retained claim) and
        // genuinely succeeds on the bounded retry -- so `removals === 1` is observed, not simulated.
        const fault = { armed: false, path: markerDir, code: 'EACCES' };
        const { shim, calls } = killedBundle.claimCountingFs(poolDir, fault);
        const state = killedBundle.proofState();
        // Every binding the teardown below reads is declared HERE, in the subtest scope -- never
        // inside the `try` (a try-scoped binding made a sibling teardown throw instead of reporting).
        let owner = null;
        let originRelease = null;
        let realRetry = null;
        let realClose = null;
        let restoreDescriptor = null;
        let releaseAllCalls = 0;
        let bodyError = null;
        const order = [];
        const releaseFacts = [];
        const closeFacts = [];
        // The wrapper must never reach its own spawn call for this case. An injected recording seam
        // makes `spawnAttempts.length === 0` DIRECT evidence of that (any call would be recorded),
        // while `facts.started` reports the harness's own seam flag.
        const spawnAttempts = [];
        const run = killedBundle.startWrapper({
          root: caseRoot,
          reservation: JSON.stringify(world.descriptor),
          spawnDetached: (command, args, options) => {
            spawnAttempts.push({ command, args, options });
            return Promise.resolve({ code: 0, signal: null });
          },
          createDelegatedBroker: (options) => {
            owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
            // The ACTUAL bound methods, saved BEFORE any observation wrapper: the teardown drives
            // THESE, never an observation wrapper.
            realRetry = owner.retryFailedBorrows.bind(owner);
            realClose = owner.close.bind(owner);
            const realReleaseAll = owner.releaseAll.bind(owner);
            owner.releaseAll = (...args) => { releaseAllCalls += 1; return realReleaseAll(...args); };
            const realBorrow = owner.borrowUpTo.bind(owner);
            owner.borrowUpTo = (borrowOptions) => {
              order.push('borrow');
              const grant = realBorrow(borrowOptions);
              originRelease = grant.release.bind(grant);
              // The ONE public handle this run can reach: the wrapper only ever calls `grant.release`,
              // so every recorded attempt below IS an attempt of this same handle. The call is
              // recorded BEFORE it runs, and the REAL completion happens first -- never a fabricated
              // status. The first attempt arms the fixture's own refusal and the fault is healed as
              // soon as that attempt returned `false`, so the bounded retry really succeeds.
              grant.release = () => {
                order.push('release');
                const attempt = { heldBefore: owner.held(), result: null, threw: null };
                releaseFacts.push(attempt);
                if (releaseFacts.length === 1) fault.armed = true;
                try {
                  attempt.result = originRelease();
                  return attempt.result;
                } catch (error) {
                  attempt.threw = error;
                  throw error;
                } finally {
                  fault.armed = false;
                }
              };
              // A GENUINE post-grant, pre-child failure: the wrapper reads this exact raw property
              // itself, after the release handle exists and before any descriptor encode or spawn.
              restoreDescriptor = killedBundle.faultProperty(grant, 'descriptor', scenario.primary);
              return grant;
            };
            owner.retryFailedBorrows = (...args) => { order.push('retry'); return realRetry(...args); };
            owner.close = (...args) => {
              order.push('close');
              const result = realClose(...args);
              closeFacts.push({ ok: result.ok === true, reason: result.reason, recovery: killedBundle.recoveryView(result.recovery) });
              return result;
            };
            const realSnapshot = owner.snapshotRecovery.bind(owner);
            owner.snapshotRecovery = (...args) => { order.push('snapshot'); return realSnapshot(...args); };
            return owner;
          },
        });
        try {
          const started = await run.waitForChildOrTerminal();
          assert.equal(started, false,
            `${scenario.name}: the genuine descriptor throw happens BEFORE the child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
          const outcome = await run.finish();

          // The exact primary escapes `main` UNCHANGED: the same frozen object, and the literal 0.
          assert.equal(run.facts.started, false, `${scenario.name}: the spawn seam was never reached`);
          assert.deepEqual(spawnAttempts, [], `${scenario.name}: and no spawn was ever attempted, so nothing could be fabricated`);
          if (scenario.primary === 0) {
            assert.equal(Object.is(outcome.error, 0), true, `${scenario.name}: the literal falsy 0 really is the throw value (observed ${String(outcome.error)})`);
          } else {
            assert.equal(outcome.error, frozenPrimary, `${scenario.name}: the EXACT frozen primary escapes main unchanged`);
            assert.equal(Object.isFrozen(frozenPrimary), true, `${scenario.name}: and nothing decorated it`);
            assert.equal(outcome.error.code, 'L2_EXCEPTIONAL_DESCRIPTOR', `${scenario.name}: its own fields are untouched`);
          }

          // The exceptional unwind is the SAME bounded pass as the child-joined boundary -- the
          // initial in-process attempt plus exactly ONE additional attempt of the same public handle,
          // reached BECAUSE that first logical attempt really failed.
          assert.equal(releaseFacts.length, 2,
            `${scenario.name}: the initial attempt plus the ONE bounded same-handle retry (observed ${releaseFacts.length})`);
          assert.equal(releaseFacts[0].result, false, `${scenario.name}: the first attempt really refused -- the canonical removal genuinely failed`);
          assert.equal(releaseFacts[0].threw, null, `${scenario.name}: and it was a refusal, not a throw`);
          assert.equal(releaseFacts[0].heldBefore, 1, `${scenario.name}: it ran while the real loan was still held`);
          assert.equal(releaseFacts[1].result, true, `${scenario.name}: the bounded retry completed through the SAME real handle once the fixture healed its own fault`);
          assert.equal(releaseFacts[1].heldBefore, 1, `${scenario.name}: and it also ran while the loan was still retained`);
          assert.equal(calls.refusals, 1, `${scenario.name}: exactly ONE canonical removal was refused`);
          assert.equal(calls.removals, 1, `${scenario.name}: the canonical marker was really removed exactly once`);
          assert.equal(fs.existsSync(markerDir), false, `${scenario.name}: and it is really gone`);
          assert.equal(owner.held(), 0, `${scenario.name}: the loan is released`);
          assert.deepEqual(order.filter((step) => step !== 'snapshot'), ['borrow', 'release', 'release', 'retry', 'close'],
            `${scenario.name}: the unwind retries the SAME handle once, then retries failed borrows, then closes ONCE (observed ${JSON.stringify(order)})`);
          assert.equal(order.filter((step) => step === 'close').length, 1, `${scenario.name}: the owner is closed exactly once, never a double close`);
          assert.equal(closeFacts.length, 1, `${scenario.name}: exactly ONE strict close was observed`);
          assert.equal(closeFacts[0].ok, true,
            `${scenario.name}: and it is a POSITIVE close once the same-handle pass released the loan (observed ${JSON.stringify(closeFacts[0])})`);
          assert.deepEqual(closeFacts[0].recovery, { ok: true, pending: 0, guardPending: false },
            `${scenario.name}: with its own clean nested recovery`);
          assert.equal(order.lastIndexOf('snapshot') > order.indexOf('close'), true, `${scenario.name}: the live proof is still observed after that close`);
          assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
            `${scenario.name}: the healed end state is positively clean, so no lingering state can explain the observed order`);
          assert.equal(releaseAllCalls, 0, `${scenario.name}: no successful sibling or own claim is ever implicitly released`);
          // The refused attempt emits the EXISTING fixed safe diagnostic and no raw secondary payload.
          assert.equal(outcome.stderr.includes('injected refusal of a canonical logical marker removal'), false,
            `${scenario.name}: the raw refusal text never reaches the captured output`);
          assert.equal(outcome.stderr.includes('EACCES'), false, `${scenario.name}: and neither does its errno text`);
          assert.equal(outcome.stderr.includes('[with-test-slots] failed to release reservation; retrying at process exit'), true,
            `${scenario.name}: while the existing fixed release diagnostic is still emitted for the refused attempt`);
          assert.throws(() => owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, `${scenario.name}: the SAME actual owner is terminal afterwards`);
          run.assertExitListenersRestored({ expectedBackstops: 1 });
        } catch (error) {
          bodyError = error;
        } finally {
          // STOP-BEFORE-HEAL: prove the join FIRST (finish() is the cached join and also restores the
          // captured globals when the body failed before settling), and attempt NO healing, release,
          // close or listener sweep while the join is unknown.
          const join = pwaitFor.retainSettlement(run.finish());
          let joined = false;
          try { await S.waitFor(() => join.settled, { label: `${scenario.name}: the run to settle` }); } catch { /* joined stays false */ }
          joined = join.settled === true && run.facts.done === true;
          if (!joined || owner === null) {
            retained.push(caseRoot);
            throw new Error(`${scenario.name}: the run/owner was not positively joined, so no cleanup was attempted `
              + `(joined=${joined}, owner=${owner !== null}); world retained: ${caseRoot}`
              + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
          }
          // Restore THIS fixture's own added descriptor property before the real handles run, then
          // drain the SAME real owner through the SAVED REAL retry/close plus the live snapshot.
          if (restoreDescriptor) { try { restoreDescriptor(); } catch { /* never masks the case outcome */ } }
          state.healed = true;
          const { unverified } = pwaitFor.drainOwnersVerified([{
            state,
            dir: caseRoot,
            facts: {
              get owner() { return owner; },
              originReleases: [() => originRelease?.()],
              realRetry: () => realRetry?.(),
              realClose: () => realClose?.(),
            },
          }]);
          const held = owner ? owner.held() : null;
          if (unverified.length > 0 || held !== 0) {
            retained.push(caseRoot);
            throw new Error(`${scenario.name}: the delegated owner was not positively drained `
              + `(held=${held}, unverified=${unverified.length}); world retained: ${caseRoot}`
              + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
          }
          // Only NOW the listener sweep and this case's world removal.
          run.drainExitListeners();
          fs.rmSync(caseRoot, { recursive: true, force: true });
        }
        if (bodyError) throw bodyError;
      }).catch(() => { /* the runner records this subcase failure; keep the other subcase running */ });
    }
  } finally {
    // The parent is removed ONLY when every subcase world drained positively; a retained subcase
    // world must never be erased by this outer path.
    if (retained.length === 0) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});