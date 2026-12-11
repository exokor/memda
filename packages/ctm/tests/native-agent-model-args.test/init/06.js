'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



// ---------------------------------------------------------------------------------------------
// The PRIVATE resource lifetime:
// commit-before-reservation, the
// independent exit-proof observer, the production cleanup factory, independently idempotent owner/file
// phases, coalesced adoption claims and the shutdown helper. Every case drives the REAL module with
// fakes: no process, no filesystem, no timer, no wall-clock assertion.
// ---------------------------------------------------------------------------------------------
S.describe('native lead private lifetime', () => {
  const lifetime = require('../../../lib/session-create/native-lead-lifetime');
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);
  const HOSTED_EXIT = Object.freeze({ exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' });

  function tupleOwner(sessionId, generation, token) {
    return { token, ctmSessionId: sessionId, processGeneration: generation, providerThreadId: `thread-${generation}`,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: FP, nativeSettingsRef: REF };
  }

  function fakeLease() {
    const state = { commits: 0, releases: 0, removeFilesArgs: [] };
    return {
      state,
      fingerprint: FP, settingsRef: REF, endpoint: 'https://127.0.0.1:3460/native-lead/v1',
      applyToArgs(args) { return { ok: true, args: [...args, '--settings', '/private/settings.json'], inserted: true }; },
      commit() { state.commits += 1; return true; },
      isCommitted: () => state.commits > 0,
      async release(options) {
        state.releases += 1;
        state.removeFilesArgs.push(options ? options.removeFiles === true : null);
        return { ok: true, filesRemoved: true };
      },
    };
  }

  // A phase-events recorder: the OWNER phases (row, then grant) and the FILE phase are asserted
  // independently, which is the whole point.
  function fakePhases(options = {}) {
    const events = [];
    const state = { row: options.row, grant: options.grant };
    return {
      events,
      state,
      rowRevoke: async () => {
        events.push('row');
        if (typeof state.row === 'function') return state.row();
        return state.row === undefined ? true : state.row;
      },
      grantRevoke: async () => {
        events.push('grant');
        if (typeof state.grant === 'function') return state.grant();
        return state.grant === undefined ? true : state.grant;
      },
    };
  }

  function register(sessionId, generation, phases, extras = {}) {
    const ownership = tupleOwner(sessionId, generation, extras.token || `ctml_${sessionId}_${generation}`);
    const lease = extras.lease === undefined ? fakeLease() : extras.lease;
    const registered = lifetime.rememberPreparedLeadRouteLifetime({
      sessionId, ownership, lease, rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
    });
    assert.equal(registered.ok, true, `fixture registration failed: ${registered.reason}`);
    assert.equal('record' in registered, false, 'no raw record is published');
    assert.equal('lease' in registered, false, 'no lease handle is published');
    return { ownership, lease, capture: registered.capture, metadata: registered.metadata };
  }

  // A genuine proof is delivered as a FULL hosted event to the record's own
  // independent observer — never a caller-supplied boolean and never a private field mutation.
  function deliverExit(capture, event = HOSTED_EXIT) {
    const exits = [];
    const pty = { onData() {}, kill() {}, onExit(handler) { exits.push(handler); return { dispose() {} }; } };
    const bound = lifetime.bindLeadRouteLifetimeToProcess(capture, pty, { hosted: true });
    assert.equal(bound.ok, true, 'the proof helper installs the independent observer');
    exits[0](event);
    return bound;
  }

  // Per-case fixture teardown for THIS case's own record only — resolve this case's
  // deferred gates/callbacks first, then deliver a genuine hosted exit through the production factory and
  // await real cleanup. No private phase mutation, no global map clear, no claim about another case.
  function tearDownOwned(t, ownership, phases) {
    t.after(async () => {
      // A teardown failure is NOT swallowed — a real cleanup failure fails this case
      // with evidence instead of leaking a record into the next one. The gate release below is the only
      // step that is tolerant, and only because a fixture may legitimately already have settled.
      if (phases && phases.state) { phases.state.row = true; phases.state.grant = true; }
      const factory = lifetime.createNativeLeadRouteCleanup({
        sessionId: ownership.ctmSessionId, ownership, hosted: true, revokeOwnerWithoutRecord: async () => true,
      });
      const cleaned = await lifetime.runLeadRouteLifetimeCleanup(factory, HOSTED_EXIT, { reason: 'fixture-teardown' });
      const captured = lifetime.captureLeadRouteLifetime(ownership.ctmSessionId, ownership, { purpose: 'exit' });
      if (captured.ok) {
        const released = await lifetime.releaseLeadRouteLifetime(captured.capture, { proof: true });
        assert.equal(released.ok, true, 'fixture teardown completes the owned record');
      }
      assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership), null, 'fixture teardown leaves no owned association');
      void cleaned;
    });
  }

  function fakePty() {
    const listeners = new Set();
    const disposes = { count: 0 };
    return {
      listeners, disposes,
      onExit(handler) {
        listeners.add(handler);
        return { dispose() { disposes.count += 1; listeners.delete(handler); } };
      },
      emit(event) { for (const handler of [...listeners]) handler(event); },
    };
  }

  S.it('commits a prepared lease synchronously and NEVER calls an adopted lease commit()', async (t) => {
    const phases = fakePhases();
    const { capture, lease, ownership } = register('lt-commit', 1, phases);
    tearDownOwned(t, ownership, phases);
    const adoptedOwnership = tupleOwner('lt-commit-adopted', 3, 'ctml_adopted');
    tearDownOwned(t, adoptedOwnership, phases);
    assert.equal(lifetime.commitLeadRouteLifetime(capture), true);
    assert.equal(lease.state.commits, 1);
    const adoptedLease = fakeLease();
    const claim = await lifetime.claimLeadRouteAdoption({
      sessionId: 'lt-commit-adopted', ownership: tupleOwner('lt-commit-adopted', 3, 'ctml_adopted'), lease: adoptedLease,
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke, verify: async () => ({ ok: true, lease: adoptedLease }),
    });
    assert.equal(claim.ok, true);
    assert.equal(lifetime.commitLeadRouteLifetime(claim.capture), false);
    assert.equal(adoptedLease.state.commits, 0, 'an adopted lease is already committed — commit() is never called');
    await lifetime.abandonLeadRouteAdoption(claim.capture);
  });

  S.it('a genuine exit proves cleanup and disposes the observer exactly once', async () => {
    const phases = fakePhases();
    const { capture, lease } = register('lt-exit', 4, phases);
    lifetime.commitLeadRouteLifetime(capture);
    const pty = fakePty();
    const bound = lifetime.bindLeadRouteLifetimeToProcess(capture, pty, { hosted: false });
    assert.equal(bound.ok, true);
    assert.equal(lifetime.bindLeadRouteLifetimeToProcess(capture, pty, { hosted: false }).alreadyBound, true, 'same adapter is idempotent');

    pty.emit({ exitCode: 0, signal: 0 });
    await lifetime.releaseLeadRouteLifetime(capture, { proof: true });
    assert.deepEqual(phases.events, ['row', 'grant']);
    assert.equal(lease.state.releases, 1);
    assert.equal(pty.disposes.count, 1, 'the independent observer is disposed on proof');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(undefined), null, 'handles never leave the module');
  });

  S.it('the cleanup FACTORY keeps files for a synthetic hosted event and removes them on a real one', async () => {
    const phases = fakePhases();
    const { capture, lease, ownership } = register('lt-factory', 5, phases);
    lifetime.commitLeadRouteLifetime(capture);
    // The LEAF factory is the native one (the orchestration wrapper lives in the launcher).
    const factory = lifetime.createNativeLeadRouteCleanup({ sessionId: 'lt-factory', ownership, hosted: true, revokeOwnerWithoutRecord: async () => true });
    assert.equal(factory.hasPrivateRecord, true);
    assert.equal('record' in factory, false, 'the factory publishes no handle');
    assert.equal(JSON.stringify(factory.ownership).includes('lease'), false);

    // A synthetic hosted frame (no explicit spawnFailed:false) is NOT a proof.
    const synthetic = await factory.cleanup({ exitCode: 0, signal: 0, hostClosed: true }, { reason: 'handler' });
    assert.equal(synthetic.ok, true);
    assert.equal(synthetic.filesRemoved, undefined);
    assert.equal(lease.state.releases, 0, 'a hosted synthetic event never removes files');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership).filesRemoved, false);
    assert.deepEqual(phases.events, ['row', 'grant'], 'but the exact owner phases still ran (idempotently)');

    // The same handler, later, with the FULL confirmed event: the files go, and the phases are not redone.
    const proven = await factory.cleanup(HOSTED_EXIT, { reason: 'handler' });
    assert.equal(proven.ok, true);
    assert.equal(proven.filesRemoved, true);
    assert.equal(lease.state.releases, 1);
    assert.deepEqual(phases.events, ['row', 'grant'], 'owner phases are NOT repeated on the file-only pass');
  });

  S.it('the factory never removes a CONSUMED host\'s files without proof, even when invoked with no event', async () => {
    const phases = fakePhases();
    const { capture, lease, ownership } = register('lt-nopr-', 6, phases);
    lifetime.commitLeadRouteLifetime(capture);
    const factory = lifetime.createNativeLeadRouteCleanup({ sessionId: 'lt-nopr-', ownership, hosted: false, revokeOwnerWithoutRecord: async () => true });
    const noEvent = await factory.cleanup(null, { reason: 'handler-without-event' });
    assert.equal(noEvent.filesRetained, true);
    assert.equal(lease.state.releases, 0);
    const release = await lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    assert.equal(release.filesRetained, true, 'a consumed attempt is never releasable without proof');
    assert.equal(release.associationRetained, true, 'and its association stays open for the real exit');
    assert.equal(lease.state.releases, 0);
    deliverExit(capture);
    const final = await lifetime.releaseLeadRouteLifetime(capture, { proof: true });
    assert.equal(final.filesRemoved, true, 'the genuinely proven exit completes the cleanup');
    assert.equal(lease.state.releases, 1);
  });

  S.it('preserveFiles is NON-terminal — the association survives until a proven exit removes the files', async () => {
    const phases = fakePhases();
    const { capture, lease, ownership } = register('lt-preserve', 7, phases);
    lifetime.commitLeadRouteLifetime(capture);
    const preserved = await lifetime.releaseLeadRouteLifetime(capture, { preserveFiles: true });
    assert.equal(preserved.filesRetained, true);
    assert.equal(preserved.nonTerminal, true, 'a preserve is explicitly non-terminal');
    assert.deepEqual(phases.events, [], 'a shutdown survivor keeps its live token');
    assert.equal(lease.state.releases, 0);
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership).preserved, true);
    assert.ok(lifetime.captureLeadRouteLifetime('lt-preserve', ownership, { purpose: 'exit' }).ok, 'the record is still addressable');

    // The host really exits later: a genuine full event on the observer completes the cleanup.
    deliverExit(capture);
    const final = await lifetime.releaseLeadRouteLifetime(capture, { proof: true });
    assert.equal(final.filesRemoved, true);
    assert.equal(lease.state.releases, 1);
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership), null, 'a completed lifetime releases its association');
  });

  S.it('owner phases are independently idempotent — a retry skips the phase that already succeeded', async () => {
    const phases = fakePhases({ grant: false });
    const { capture, lease } = register('lt-phases', 8, phases);
    lifetime.commitLeadRouteLifetime(capture);
    // The proof is a real exit; the FIRST owner phase (grant) still fails, so the files are retained.
    deliverExit(capture);
    const first = await lifetime.releaseLeadRouteLifetime(capture, { proof: true });
    assert.equal(first.ok, false);
    assert.equal(first.code, 'lifetime_owner_revoke_failed');
    assert.equal(first.phase, 'grant');
    assert.equal(lease.state.releases, 0, 'the files are not touched while an owner phase is outstanding');
    assert.deepEqual(phases.events, ['row', 'grant']);

    phases.state.grant = true;
    const retry = await lifetime.releaseLeadRouteLifetime(capture, { proof: true });
    assert.equal(retry.ok, true);
    assert.equal(retry.filesRemoved, true);
    assert.deepEqual(phases.events, ['row', 'grant', 'grant'], 'the row phase is NOT repeated on retry');
    assert.equal(lease.state.releases, 1, 'the retry reaches the file phase');
  });

  S.it('an unconsumed attempt releases its files even when a grant revoke could not be confirmed', async () => {
    const phases = fakePhases({ grant: () => { throw new Error('proxy down'); } });
    const { capture, lease } = register('lt-unconsumed', 9, phases);
    const outcome = await lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    assert.equal(outcome.filesRemoved, true, 'no process ever existed, so the private files are nobody\'s to keep');
    assert.equal(outcome.ownerPhasesOutstanding, true, 'but the unconfirmed grant keeps the record reachable');
    assert.equal(outcome.ok, false);
    assert.equal(lease.state.releases, 1);

    // The association is released ONLY after every phase is confirmed. The OWN fake grant
    // recovers, and the real retry completes exactly the remaining phase.
    phases.state.grant = true;
    const retry = await lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    assert.equal(retry.ok, true);
    assert.deepEqual(phases.events, ['row', 'grant', 'grant'], 'row once, grant retried');
    assert.equal(lease.state.releases, 1, 'the file phase is never repeated');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(tupleOwner('lt-unconsumed', 9, 'ctml_lt-unconsumed_9')), null,
      'the association is released only after full completion');
  });

  S.it('a PENDING claim captured before the exit can never attach to the retired host', async (t) => {
    // This case owns its record only; the assertions are record-scoped rather than depending on the
    // number of records other cases left behind.
    const startCount = lifetime.leadRouteLifetimeCount();
    const phases = fakePhases();
    const { capture, lease, ownership } = register('lt-baseline', 10, phases);
    tearDownOwned(t, ownership, phases);
    lifetime.commitLeadRouteLifetime(capture);

    // The claim is opened FIRST, with a verification that has not settled yet, so it is pending while the
    // host exits — exactly the race this code has to survive without any dead-token tombstone.
    let releaseVerify;
    const verificationStarted = new Promise((resolve) => { releaseVerify = resolve; });
    const pendingPromise = lifetime.claimLeadRouteAdoption({
      sessionId: 'lt-baseline', ownership, rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
      verify: async () => { await verificationStarted; return { ok: true }; },
    });
    await Promise.resolve();
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership).claims, 1, 'the claim is pending while the host exits');

    const pty = fakePty();
    lifetime.bindLeadRouteLifetimeToProcess(capture, pty, { hosted: false });
    pty.emit({ exitCode: 0, signal: 0 });
    try {
      await lifetime.releaseLeadRouteLifetime(capture, { proof: true });
      assert.equal(lease.state.releases, 1, 'the real exit completed the cleanup');
      // BEFORE the pending verification settles, the record is RETAINED with exactly one
      // pending claim — its causal fence is still live.
      const beforeSettle = lifetime.getLeadRouteLifetimeMetadata(ownership);
      assert.ok(beforeSettle, 'a pending verification keeps the association alive');
      assert.equal(beforeSettle.retired, true, 'the exit is latched');
      assert.equal(beforeSettle.filesRemoved, true, 'and the files are gone');
      assert.equal(beforeSettle.pendingClaims, 1, 'with exactly one pending claim outstanding');
    } finally {
      // The owned gate is ALWAYS resolved — a failed assertion above must never strand this case's verifier.
      releaseVerify();
    }

    const pending = await pendingPromise;
    assert.equal(pending.ok, false, 'the pending claim is refused: a retired host cannot be attached');
    assert.equal(pending.reason, 'lifetime_record_retired');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership), null,
      'AFTER settlement the last reference is gone and the association is released');
    assert.ok(lifetime.leadRouteLifetimeCount() <= startCount, 'and this case left no tombstone behind');
  });

  S.it('the observer binds to the EXACT process and refuses a different one', async (t) => {
    const phases = fakePhases();
    const { capture, ownership } = register('lt-observer', 11, phases);
    // This case deliberately leaves an obligation (a mismatched adapter); teardown discharges ITS
    // OWN record only, so a later healthy-shutdown case never inherits it.
    tearDownOwned(t, ownership, phases);
    lifetime.commitLeadRouteLifetime(capture);
    const first = fakePty();
    assert.equal(lifetime.bindLeadRouteLifetimeToProcess(capture, first, { hosted: false }).ok, true);
    const other = fakePty();
    const mismatch = lifetime.bindLeadRouteLifetimeToProcess(capture, other, { hosted: false });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.reason, 'lifetime_observer_process_mismatch');
    assert.equal(first.listeners.size, 1, 'the original observer is untouched');
    assert.equal(other.listeners.size, 0, 'the second adapter is never silently claimed as observed');
    const metadata = lifetime.getLeadRouteLifetimeMetadata(tupleOwner('lt-observer', 11, 'ctml_lt-observer_11'));
    assert.deepEqual(metadata.obligations, [{ code: 'observer_process_mismatch' }]);
    // A caller that cannot state the trusted branch is refused rather than defaulted to direct proof.
    const unclassified = lifetime.bindLeadRouteLifetimeToProcess(capture, first, {});
    assert.equal(unclassified.reason, 'lifetime_host_classification_missing');
    assert.equal(lifetime.classifyLeadRoutePtyExit({ exitCode: 0 }, {}).proven, false);
  });

  S.it('an exit that latches DURING the owner await still authorizes the file cleanup', async () => {
    const phases = fakePhases();
    const { capture, lease } = register('lt-late-proof', 30, phases);
    lifetime.commitLeadRouteLifetime(capture);
    let onExit = null;
    assert.equal(lifetime.bindLeadRouteLifetimeToProcess(capture, { onExit(fn) { onExit = fn; return { dispose() {} }; }, onData() {}, kill() {} }, { hosted: true }).ok, true);
    let releaseRow;
    const rowStarted = new Promise((resolve) => { releaseRow = resolve; });
    let rowContinue;
    const rowGate = new Promise((resolve) => { rowContinue = resolve; });
    phases.state.row = async () => { releaseRow(); await rowGate; return true; };

    // The release starts with NO proof and is coalesced onto the in-flight owner phase; the REAL exit
    // arrives while the row phase is still awaiting.
    const first = lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    await rowStarted;
    onExit({ exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' });
    rowContinue();
    await first;
    assert.equal(lease.state.releases, 1, 'the latched actual exit authorizes THIS release — no second call needed');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(tupleOwner('lt-late-proof', 30, 'ctml_lt-late-proof_30')), null,
      'and the fully discharged association is released');
  });

  S.it('files gone with a pending owner phase stays RETRYABLE until every phase is confirmed', async () => {
    const phases = fakePhases({ grant: false });
    const { capture, lease } = register('lt-pending-grant', 31, phases);
    const first = await lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    assert.equal(first.filesRemoved, true, 'an unconsumed attempt releases its files');
    assert.equal(first.ownerPhasesOutstanding, true, 'but the result is TRUTHFUL: a phase is still outstanding');
    assert.equal(first.ok, false);
    assert.equal(lease.state.releases, 1);
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(tupleOwner('lt-pending-grant', 31, 'ctml_lt-pending-grant_31')).phases.grantRevoked, false,
      'the record is retained with its outstanding phase');

    phases.state.grant = true;
    const retry = await lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    assert.equal(retry.ok, true, 'the retry completes the remaining phase');
    assert.deepEqual(phases.events, ['row', 'grant', 'grant'], 'the confirmed row phase is NOT repeated');
    assert.equal(lease.state.releases, 1, 'and the file phase is not repeated either');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(tupleOwner('lt-pending-grant', 31, 'ctml_lt-pending-grant_31')), null,
      'only a FULLY discharged record releases its association');
  });

  S.it('a concurrent owner-only call and file release run ONE row delete and ONE grant', async () => {
    const phases = fakePhases();
    const { capture } = register('lt-concurrent-phase', 32, phases);
    let rowEntered;
    const rowStarted = new Promise((resolve) => { rowEntered = resolve; });
    let rowContinue;
    const rowGate = new Promise((resolve) => { rowContinue = resolve; });
    // The fakePhases wrapper ALREADY records the call — pushing here as well double-counted the row and
    // made a correct implementation look wrong. Keep the signal/deferred wait only.
    phases.state.row = async () => { rowEntered(); await rowGate; return true; };

    const ownerOnly = lifetime.revokeLeadRouteLifetimeOwner(capture);
    await rowStarted;
    const releasing = lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    const rowCallsWhileHeld = phases.events.filter((event) => event === 'row').length;   // the wrapper's own counter
    rowContinue();
    await Promise.all([ownerOnly, releasing]);
    assert.equal(rowCallsWhileHeld, 1, 'the in-flight owner phase is coalesced, never invoked twice');
    assert.equal(phases.events.filter((event) => event === 'row').length, 1);
    assert.equal(phases.events.filter((event) => event === 'grant').length, 1, 'and the grant runs exactly once');
  });

  S.it('a changed-config claim on a SHARED tuple declines only ITS OWN claim', async () => {
    const phases = fakePhases();
    const lease = fakeLease();
    const ownership = tupleOwner('lt-shared-cfg', 33, 'ctml_lt-shared-cfg_33');
    let releaseVerify;
    const started = new Promise((resolve) => { releaseVerify = resolve; });
    const common = { sessionId: 'lt-shared-cfg', ownership, rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke };
    const good = lifetime.claimLeadRouteAdoption({ ...common, expectedEndpoint: 'https://127.0.0.1:3460/native-lead/v1',
      verify: async () => { await started; return { ok: true, lease }; } });
    await Promise.resolve();
    const bad = lifetime.claimLeadRouteAdoption({ ...common, expectedEndpoint: 'https://127.0.0.1:9999/native-lead/v1',
      verify: async () => { await started; return { ok: true, lease }; } });
    releaseVerify();
    const [goodClaim, badClaim] = await Promise.all([good, bad]);
    assert.equal(goodClaim.ok, true);
    assert.equal(goodClaim.metadata.verifiedEndpoint, 'https://127.0.0.1:3460/native-lead/v1');
    assert.deepEqual({ ok: badClaim.ok, reason: badClaim.reason }, { ok: false, reason: 'native_endpoint_changed' });
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership).claims, 1, 'only the declined claim was dropped');
    assert.equal(lifetime.attachLeadRouteAdoptionClaim(goodClaim.capture), true, 'the surviving claim still attaches');
    assert.deepEqual(phases.events, [], 'no owner phase ran while a claim is still pending');
    assert.equal(lease.state.releases, 0, 'and the shared files were never touched');
    await lifetime.releaseLeadRouteLifetime(goodClaim.capture, { preserveFiles: true });
  });

  S.it('an install failure retains the obligation and never invents a proof, even after a commit', async (t) => {
    const phases = fakePhases();
    const { capture, lease, ownership } = register('lt-no-observer', 12, phases);
    tearDownOwned(t, ownership, phases);
    lifetime.commitLeadRouteLifetime(capture);
    const bound = lifetime.bindLeadRouteLifetimeToProcess(capture, {}, { hosted: true });
    assert.deepEqual({ ok: bound.ok, reason: bound.reason }, { ok: false, reason: 'lifetime_exit_observer_unavailable' });
    assert.equal(lease.state.releases, 0, 'committed files are retained: nothing proved an exit');
    const metadata = lifetime.getLeadRouteLifetimeMetadata(tupleOwner('lt-no-observer', 12, 'ctml_lt-no-observer_12'));
    assert.equal(metadata.exitProven, false);
    assert.deepEqual(metadata.obligations, [{ code: 'observer_install_unavailable' }]);
  });

  S.it('the trusted classification matrix is applied to the event, not to the caller', () => {
    const cases = [
      [undefined, true, false], ['exit', true, false], [{ exitCode: 137 }, true, false],
      [{ spawnFailed: false, hostClosed: true }, true, false],
      [{ spawnFailed: false, killTimedOut: true }, true, false],
      [{ spawnFailed: false, exitSource: 'socket' }, true, false],
      [{ spawnFailed: true, exitSource: 'eof' }, true, false],
      [{ spawnFailed: false }, true, true],
      [{ spawnFailed: false, exitSource: 'eof' }, true, true],
      [{ exitCode: 0, signal: 0 }, false, true],
    ];
    for (const [event, hosted, proven] of cases) {
      assert.equal(lifetime.classifyLeadRoutePtyExit(event, { hosted }).proven, proven,
        `${JSON.stringify(event)} hosted=${hosted}`);
    }
  });

  S.it('concurrent claims share ONE verification, publish their claims BEFORE the await, and never revoke a pending claim\'s grant', async () => {
    let verifications = 0;
    let releaseVerify;
    const started = new Promise((resolve) => { releaseVerify = resolve; });
    const phases = fakePhases();
    const actualLease = fakeLease();
    const options = {
      sessionId: 'lt-adopt', ownership: tupleOwner('lt-adopt', 13, 'ctml_lt-adopt_13'),
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
      verify: async () => { verifications += 1; await started; return { ok: true, lease: actualLease }; },
    };
    const first = lifetime.claimLeadRouteAdoption(options);
    const second = lifetime.claimLeadRouteAdoption(options);
    // Both claims are visible while the shared verification is still running.
    await Promise.resolve();
    const pendingMetadata = lifetime.getLeadRouteLifetimeMetadata(options.ownership);
    assert.equal(pendingMetadata.claims, 2, 'each pending claim is published before the first await');
    releaseVerify();

    const [a, b] = await Promise.all([first, second]);
    assert.equal(verifications, 1, 'the same full tuple is verified once');
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.notEqual(a.capture, b.capture, 'each attempt keeps its own claim');
    assert.equal(a.metadata.claims, 2);

    // Abandoning one claim must not revoke a grant the other pending claim still needs: the phase machine
    // is never even entered (no row/grant call), and the intent is reported explicitly.
    const abandoned = await lifetime.abandonLeadRouteAdoption(a.capture);
    assert.equal(abandoned.grantRetained, true);
    assert.equal(abandoned.grantRevoked, false);
    assert.deepEqual(phases.events, [], 'no owner phase runs while another claim still needs the grant');
    assert.equal(lifetime.attachLeadRouteAdoptionClaim(b.capture), true);
    assert.equal(lifetime.attachLeadRouteAdoptionClaim(a.capture), false, 'a dropped claim never attaches');
    // The coalesced result bound the ACTUAL lease returned by the shared verification.
    assert.deepEqual(lifetime.applyLeadRouteLifetimeArgs(b.capture, ['--chrome']),
      { ok: true, args: ['--chrome', '--settings', '/private/settings.json'], inserted: true });
    assert.equal(actualLease.state.commits, 0);
    await lifetime.releaseLeadRouteLifetime(b.capture, { preserveFiles: true });
  });

  S.it('a failed verification clears only this attempt\'s pending state and is retried, not cached', async () => {
    let attempts = 0;
    const phases = fakePhases();
    const options = {
      sessionId: 'lt-adopt-fail', ownership: tupleOwner('lt-adopt-fail', 14, 'ctml_lt-adopt-fail_14'),
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
      verify: async () => { attempts += 1; return attempts === 1 ? { ok: false, reason: 'native_endpoint_changed' } : { ok: true }; },
    };
    const failed = await lifetime.claimLeadRouteAdoption(options);
    assert.deepEqual({ ok: failed.ok, reason: failed.reason }, { ok: false, reason: 'native_endpoint_changed' });
    // A failed verification DISCARDS the unreferenced empty record — there is no leaked
    // association and no tombstone to assert against.
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(options.ownership), null, 'the unreferenced failed record is discarded');
    const retried = await lifetime.claimLeadRouteAdoption(options);
    assert.equal(retried.ok, true, 'a failed verification is never cached forever');
    assert.equal(attempts, 2);
    assert.equal(lifetime.attachLeadRouteAdoptionClaim(retried.capture), true, 'a real retry attaches normally');
    await lifetime.abandonLeadRouteAdoption(retried.capture);
  });

  S.it('closeNativeLeadResources keeps the required order and reports unknown evidence instead of clean', async () => {
    const order = [];
    const settingsClient = {
      close() { order.push('client-close-start'); return Promise.resolve({ ok: true, obligations: [] }).then((value) => { order.push('client-close-settled'); return value; }); },
      async drain() { order.push('client-drain'); return { ok: true, obligations: [] }; },
    };
    const launchPlanPool = { async close() { order.push('pool-close'); } };
    const reported = [];
    const ok = await lifetime.closeNativeLeadResources({
      settingsClient, launchPlanPool, reason: 'test', report: (event, entry) => reported.push([event, entry]),
    });
    assert.deepEqual(order, ['client-close-start', 'pool-close', 'client-close-settled', 'client-drain']);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.obligations, []);

    // A SYNCHRONOUS throw from close(), a rejected close and a rejected drain each produce explicit
    // UNKNOWN evidence — an empty obligation list never follows a caught failure.
    const syncThrow = await lifetime.closeNativeLeadResources({
      settingsClient: { close() { throw new Error('sync'); }, async drain() { return { ok: true, obligations: [] }; } },
      launchPlanPool: { async close() {} }, reason: 'test',
    });
    assert.equal(syncThrow.ok, false);
    assert.equal(syncThrow.obligations.length, 1);
    assert.equal(syncThrow.obligations[0].phase, 'client-close-invocation');

    const rejected = await lifetime.closeNativeLeadResources({
      settingsClient: { close: () => Promise.reject(new Error('nope')), async drain() { throw new Error('drain'); } },
      launchPlanPool: { async close() { throw new Error('pool'); } }, reason: 'test',
    });
    assert.equal(rejected.ok, false);
    assert.deepEqual(rejected.obligations.map((entry) => entry.phase).sort(), ['client-close', 'client-drain', 'pool-close']);
    assert.equal(rejected.report.unknown, true);

    // A survivor (a committed/adopted host) reports its retained obligations rather than a clean verdict.
    const survivor = await lifetime.closeNativeLeadResources({
      settingsClient: { close: async () => ({ ok: false, obligations: [{ kind: 'adopted-lease', settingsRef: REF }] }), async drain() { return { ok: false, obligations: [] }; } },
      launchPlanPool: { async close() {} }, reason: 'test',
    });
    assert.equal(survivor.ok, false);
    assert.equal(survivor.obligations.length, 3, 'the retained lease obligation plus BOTH unproven-verdict notes');
    assert.equal(survivor.report.unknown, true);
  });

  S.it('shutdown reports a files-gone/pending-grant record, and a resolved retry clears it', async () => {
    const phases = fakePhases({ grant: false });
    const { capture, lease, ownership } = register('lt-shutdown-report', 34, phases);
    // The ACTUAL first release happens BEFORE the shutdown report — an unconsumed
    // attempt releases its files while the failed grant keeps the record outstanding.
    const first = await lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    assert.equal(first.filesRemoved, true, 'the unconsumed attempt releases its files');
    assert.equal(first.ownerPhasesOutstanding, true, 'files gone but the grant is still outstanding');

    const shutdown = await lifetime.closeNativeLeadResources({ settingsClient: null, launchPlanPool: null, reason: 'test' });
    assert.equal(shutdown.client.provided, false, 'an absent client is normal, not an obligation');
    assert.equal(shutdown.report.unknown, true, 'the unresolved private record is reported');
    const reported = shutdown.records.retained.find((record) => record.ctmSessionId === ownership.ctmSessionId);
    assert.ok(reported, 'the files-gone/pending-grant record is reported by session id');
    assert.equal(reported.phases.grantRevoked, false);
    assert.equal(reported.filesRemoved, true);

    phases.state.grant = true;
    const retry = await lifetime.releaseLeadRouteLifetime(capture, { proof: false });
    assert.equal(retry.ok, true);
    assert.equal(lease.state.releases, 1);
    const after = await lifetime.closeNativeLeadResources({ settingsClient: null, launchPlanPool: null, reason: 'test' });
    assert.equal(after.records.retained.some((record) => record.ctmSessionId === 'lt-shutdown-report'), false,
      'a resolved retry leaves nothing retained for that record');

    // A healthy committed SURVIVOR is reported as such, never as an unknown failure.
    const survivor = register('lt-shutdown-survivor', 35, fakePhases());
    lifetime.commitLeadRouteLifetime(survivor.capture);
    const withSurvivor = await lifetime.closeNativeLeadResources({ settingsClient: null, launchPlanPool: null, reason: 'test' });
    assert.ok(withSurvivor.records.survivors.some((record) => record.ctmSessionId === 'lt-shutdown-survivor'),
      'the live host is listed as a survivor');
    assert.equal(withSurvivor.records.retained.some((record) => record.ctmSessionId === 'lt-shutdown-survivor'), false,
      'and is NOT reported as an unresolved obligation');
    await lifetime.releaseLeadRouteLifetime(survivor.capture, { preserveFiles: true });
  });

  S.it('configureNativeLeadResources is the LAZY getter contract the launcher resolves at call time', async () => {
    const routeLaunch = require('../../../lib/session-create/lead-route-launch');
    // A missing export here broke a REAL dev boot, so the public entry point is asserted explicitly.
    assert.equal(typeof routeLaunch.configureNativeLeadResources, 'function');
    let getterCalls = 0;
    let configured = { settingsClient: null, getNativeBaseUrl: null };
    try {
      assert.equal(routeLaunch.configureNativeLeadResources(() => { getterCalls += 1; return configured; }), true);
      const supervisor = {
        isRunning: () => true, start: () => ({ ok: true }),
        registerLeadToken: async () => ({ ok: true, token: 'ctml_cfg_lazy' }),
        revokeLeadToken: async () => ({ ok: true }),
      };
      const readiness = { waitForProxyHealth: async () => true };
      const target = { sessionId: 'cfg-lazy', plannedGeneration: 1, providerThreadId: 'cfg-lazy-thread' };
      // With nothing configured the launcher reports the TYPED refusal, and the getter was consulted AT CALL
      // TIME (not captured at configure time) — that is the lazy contract the server relies on.
      const unconfigured = await routeLaunch.prepareLeadWorkerProxy(target, { supervisor, readiness, store: {} });
      assert.equal(unconfigured.reason, 'native_settings_unavailable');
      assert.ok(getterCalls >= 1, 'the getter is resolved per call, never at configure time');

      // Arm the same already-installed getter: the launcher now resolves those deps without reconfiguring.
      // A LOCAL cohesive fake — this describe owns its fixtures, and a helper from a
      // sibling describe is not in lexical scope in this file.
      const prepared = [];
      const settingsClient = {
        async prepare(input) { prepared.push(input); return { ok: true, lease: fakeLease() }; },
      };
      configured = {
        settingsClient,
        getNativeBaseUrl: () => require('../../../lib/native-lead-endpoint').buildNativeLeadBaseUrl({ port: 3460 }),
      };
      const armed = await routeLaunch.prepareLeadWorkerProxy(target, {
        supervisor, readiness, store: { setSessionLeadToken: async () => true,
          deleteSessionLeadToken: async () => 1 },
      });
      assert.equal(armed.ok, true, 'the lazily configured client is picked up without reconfiguring');
      assert.equal(prepared.length, 1, 'the lazily resolved client prepared exactly once');
      await lifetime.releaseLeadRouteLifetime(armed.lifetimeCapture, { preserveFiles: true });
    } finally {
      // Restore the unconfigured state this test found (no global left behind for other cases).
      routeLaunch.configureNativeLeadResources(null);
    }
  });

  S.it('abandoning a TERMINAL record completes it without replaying phases or releasing again', async () => {
    const phases = fakePhases();
    const lease = fakeLease();
    const ownership = tupleOwner('lt-terminal-abandon', 40, 'ctml_lt-terminal-abandon_40');
    const claim = await lifetime.claimLeadRouteAdoption({
      sessionId: 'lt-terminal-abandon', ownership, lease,
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke, verify: async () => ({ ok: true, lease }),
    });
    assert.equal(claim.ok, true);
    assert.equal(lifetime.attachLeadRouteAdoptionClaim(claim.capture), true);

    // The host's REAL exit retires the attached claim as part of completion.
    deliverExit(claim.capture);
    const released = await lifetime.releaseLeadRouteLifetime(claim.capture, { proof: true });
    assert.equal(released.filesRemoved, true);
    const grantsBefore = phases.events.filter((event) => event === 'grant').length;
    const releasesBefore = lease.state.releases;

    // A later (stale) abandonment of that terminal owner must simply complete: no phase replay, no
    // re-armed grant latch, no second release against files that are already gone, no tombstone.
    const abandoned = await lifetime.abandonLeadRouteAdoption(claim.capture);
    assert.equal(abandoned.ok, true);
    assert.equal(abandoned.terminal, true, 'a proven-exit owner is terminal');
    assert.equal(abandoned.grantRevoked, undefined, 'no grant phase is replayed');
    assert.equal(phases.events.filter((event) => event === 'grant').length, grantsBefore);
    assert.equal(lease.state.releases, releasesBefore, 'and no second release({removeFiles:false}) runs');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership), null, 'no tombstone is left behind');
  });

  S.it('an abandoned unattached adopted lease releases its client tracking while keeping files and row', async () => {
    const phases = fakePhases();
    const adoptedLease = fakeLease();
    const claim = await lifetime.claimLeadRouteAdoption({
      sessionId: 'lt-adopt-abandon', ownership: tupleOwner('lt-adopt-abandon', 15, 'ctml_lt-adopt-abandon_15'),
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke, verify: async () => ({ ok: true, lease: adoptedLease }),
    });
    const abandoned = await lifetime.abandonLeadRouteAdoption(claim.capture);
    assert.equal(abandoned.ok, true);
    assert.equal(abandoned.grantRevoked, true, 'the replayed grant alone is revoked');
    assert.deepEqual(phases.events, ['grant'], 'the durable ROW is preserved (never a generic row-deleting revoke)');
    assert.deepEqual(adoptedLease.state.removeFilesArgs, [false], 'client tracking is released with removeFiles:false');
    assert.equal(adoptedLease.state.releases, 1);
  });

});

// ---------------------------------------------------------------------------------------------
// A FAILED
// verification is NOT an attempt that replayed a grant. The settings client may already have granted a
// committed adopted lease, but the proxy replay was refused — so the grant this record names still
// belongs to the SURVIVING host, and revoking it (the unconditional `_abandonClaim` grant phase at
// base) is what left a live survivor unauthenticated. Every case drives the REAL module with
// fakes: no process, no filesystem, no timer, no wall-clock assertion.
// ---------------------------------------------------------------------------------------------
S.describe('native adoption failed verification', () => {
  const lifetime = require('../../../lib/session-create/native-lead-lifetime');
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);
  const HOSTED_EXIT = Object.freeze({ exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' });
  let claimSequence = 0;

  function makeOwner(label) {
    claimSequence += 1;
    return { token: `ctml_${label}_${claimSequence}`, ctmSessionId: `lt-${label}-${claimSequence}`,
      processGeneration: 200 + claimSequence, providerThreadId: `lt-thread-${claimSequence}`,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: FP, nativeSettingsRef: REF };
  }

  function makeLease() {
    const state = { releases: 0, removeFilesArgs: [] };
    return {
      state,
      fingerprint: FP, settingsRef: REF, endpoint: 'https://127.0.0.1:3460/native-lead/v1',
      commit: () => true, isCommitted: () => true,
      async release(options) {
        state.releases += 1;
        state.removeFilesArgs.push(options ? options.removeFiles === true : null);
        return { ok: true, filesRemoved: options ? options.removeFiles === true : false };
      },
    };
  }

  function makePhases() {
    const events = [];
    return {
      events,
      rowRevoke: async () => { events.push('row'); return true; },
      grantRevoke: async () => { events.push('grant'); return true; },
    };
  }

  S.it('the LAST claimant of a failed verification releases the borrowed tracking and never runs the grant phase', async () => {
    const ownership = makeOwner('last-claim');
    const phases = makePhases();
    const lease = makeLease();
    const claim = await lifetime.claimLeadRouteAdoption({
      sessionId: ownership.ctmSessionId, ownership,
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
      verify: async () => ({ ok: false, reason: 'native_settings_adopt_failed', lease, partialLease: lease }),
    });

    assert.equal(claim.ok, false);
    assert.equal(claim.reason, 'native_settings_adopt_failed', 'the generic reason stays compatible');
    assert.equal(claim.grantRevoked, false, 'the SURVIVOR\'s grant is retained, never revoked');
    assert.equal(claim.grantRetained, true);
    assert.deepEqual(phases.events, [], 'neither owner phase runs for a failed verification');
    assert.equal(lease.state.releases, 1, 'the borrowed partial tracking is released exactly once');
    assert.deepEqual(lease.state.removeFilesArgs, [false], 'client tracking only — the survivor files stay');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership), null,
      'and the now-unreferenced association is dropped, leaving no tombstone to retry against');
  });

  S.it('a concurrent failed claimant retains the grant a still-pending claimant needs, releasing once', async () => {
    const ownership = makeOwner('concurrent-failed');
    const phases = makePhases();
    const lease = makeLease();
    const options = {
      sessionId: ownership.ctmSessionId, ownership,
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
      verify: async () => ({ ok: false, reason: 'native_settings_adopt_failed', lease, partialLease: lease }),
    };
    const [a, b] = await Promise.all([
      lifetime.claimLeadRouteAdoption(options), lifetime.claimLeadRouteAdoption(options),
    ]);

    assert.equal(a.ok, false);
    assert.equal(b.ok, false);
    assert.equal(a.grantRevoked, false);
    assert.equal(b.grantRevoked, false);
    assert.deepEqual(phases.events, [], 'no owner phase ran while a claimant was still pending');
    assert.equal(lease.state.releases, 1, 'the SHARED partial lease releases exactly once across both failures');
    assert.deepEqual(lease.state.removeFilesArgs, [false]);
  });

  S.it('a retained record releases a LATER attempt\'s own partial lease (an earlier release never poisons it)', async () => {
    const ownership = makeOwner('retained');
    const phases = makePhases();
    const firstLease = makeLease();
    // A successful claim whose OWN independent observer is installed keeps the record addressable after
    // its claim is dropped — by design, because that host may still exit and still need its cleanup.
    const first = await lifetime.claimLeadRouteAdoption({
      sessionId: ownership.ctmSessionId, ownership,
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
      verify: async () => ({ ok: true, lease: firstLease }),
    });
    assert.equal(first.ok, true);
    const adapter = { onData() {}, kill() {}, onExit() { return { dispose() {} }; } };
    assert.equal(lifetime.bindLeadRouteLifetimeToProcess(first.capture, adapter, { hosted: true }).ok, true);
    const abandoned = await lifetime.abandonLeadRouteAdoption(first.capture);
    assert.equal(abandoned.grantRevoked, true, 'a VERIFIED claim still revokes exactly its own replayed grant');
    assert.equal(firstLease.state.releases, 1);
    assert.ok(lifetime.getLeadRouteLifetimeMetadata(ownership), 'the installed observer keeps the record');

    // A LATER adoption attempt on that retained record fails verification with its OWN partial lease.
    const secondLease = makeLease();
    const second = await lifetime.claimLeadRouteAdoption({
      sessionId: ownership.ctmSessionId, ownership,
      rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke,
      verify: async () => ({ ok: false, reason: 'native_settings_adopt_failed', lease: secondLease, partialLease: secondLease }),
    });
    assert.equal(second.ok, false);
    assert.equal(secondLease.state.releases, 1,
      'the new attempt releases its OWN tracking — an earlier release must never poison a later attempt');
    assert.deepEqual(secondLease.state.removeFilesArgs, [false]);
    assert.deepEqual(phases.events, ['grant'], 'only the VERIFIED claim\'s own cleanup ever ran');
  });

  // The reproduced overlap. Attempt A's failed verification obtained leaseA and
  // its client release is IN FLIGHT (a deterministic gate); attempt B starts a FRESH verification on the
  // SAME record while that release is still running. At base, B's failure joined A's in-flight release
  // (`_releaseAbandonedLease` coalesces on `record.inflightClientRelease`), returned, and never released
  // leaseB: secondLeaseReleases=0. The new verification must therefore wait behind that release barrier and
  // re-arm the release latch only afterwards.
  S.it('a NEW verification waits for the in-flight release and still releases its OWN lease', async () => {
    const ownership = makeOwner('overlap');
    const phases = makePhases();
    const events = [];
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    let releaseEntered;
    const releaseInFlight = new Promise((resolve) => { releaseEntered = resolve; });

    const leaseA = {
      fingerprint: FP, settingsRef: REF, commit: () => true, isCommitted: () => true,
      async release() { events.push('releaseA:entered'); releaseEntered(); await gate; events.push('releaseA:settled'); },
    };
    const leaseB = {
      fingerprint: FP, settingsRef: REF, commit: () => true, isCommitted: () => true, releases: 0,
      async release(options) { this.releases += 1; events.push('releaseB'); void options; },
    };
    const common = { sessionId: ownership.ctmSessionId, ownership, rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke };

    const first = lifetime.claimLeadRouteAdoption({
      ...common, verify: async () => ({ ok: false, reason: 'verify_refused', partialLease: leaseA }),
    });
    await releaseInFlight;                       // A's client release is now IN FLIGHT, holding the gate
    const second = lifetime.claimLeadRouteAdoption({
      ...common, verify: async () => { events.push('verifyB'); return { ok: false, reason: 'verify_refused', partialLease: leaseB }; },
    });
    openGate();                                  // release the barrier; B may now verify and release
    const [a, b] = await Promise.all([first, second]);

    assert.equal(a.ok, false);
    assert.equal(b.ok, false);
    assert.equal(leaseB.releases, 1,
      'the second attempt releases its OWN lease — joining the earlier release must never stand in for it');
    assert.deepEqual(events, ['releaseA:entered', 'releaseA:settled', 'verifyB', 'releaseB'],
      'the fresh verification is serialized BEHIND the in-flight release, then releases its own lease');
    assert.equal(a.grantRevoked, false);
    assert.equal(b.grantRevoked, false);
    assert.deepEqual(phases.events, [], 'still no owner phase for a failed verification');
  });

  S.it('an in-flight release that THROWS still lets the next attempt verify and release its own lease', async () => {
    const ownership = makeOwner('overlap-throw');
    const phases = makePhases();
    const events = [];
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    let releaseEntered;
    const releaseInFlight = new Promise((resolve) => { releaseEntered = resolve; });

    const leaseA = {
      fingerprint: FP, settingsRef: REF, commit: () => true, isCommitted: () => true,
      async release() { events.push('releaseA:entered'); releaseEntered(); await gate; throw new Error('release failed'); },
    };
    const leaseB = {
      fingerprint: FP, settingsRef: REF, commit: () => true, isCommitted: () => true, releases: 0,
      async release(options) { this.releases += 1; events.push('releaseB'); void options; },
    };
    const common = { sessionId: ownership.ctmSessionId, ownership, rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke };

    const first = lifetime.claimLeadRouteAdoption({
      ...common, verify: async () => ({ ok: false, reason: 'verify_refused', partialLease: leaseA }),
    });
    await releaseInFlight;
    const second = lifetime.claimLeadRouteAdoption({
      ...common, verify: async () => { events.push('verifyB'); return { ok: false, reason: 'verify_refused', partialLease: leaseB }; },
    });
    openGate();
    const [a, b] = await Promise.all([first, second]);

    assert.equal(a.ok, false);
    assert.equal(b.ok, false);
    assert.equal(leaseB.releases, 1, 'the failed barrier is waited for, never treated as this attempt\'s release');
    assert.deepEqual(events, ['releaseA:entered', 'verifyB', 'releaseB']);
    assert.deepEqual(phases.events, [], 'a throwing release never falls through to an owner phase');
    const retained = lifetime.getLeadRouteLifetimeMetadata(ownership);
    assert.ok(retained, 'the failed release keeps the record addressable instead of reporting false success');
    assert.ok(retained.obligations.some((entry) => entry.code === 'abandoned_lease_release_failed'),
      'and its obligation survives the wait');
  });

  // NEGATIVE CONTROL: while attempt B waits behind attempt A's in-flight release, the
  // survivor's host REALLY exits. The proof is latched through the production-used factory (the sanctioned
  // seam), and B must then refuse WITHOUT ever borrowing: no `verify`, no re-acquisition, no release.
  S.it('(negative control): a proven exit during the release barrier refuses the next attempt before it verifies', async () => {
    const ownership = makeOwner('barrier-terminal');
    const phases = makePhases();
    const events = [];
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    let releaseEntered;
    const releaseInFlight = new Promise((resolve) => { releaseEntered = resolve; });

    const leaseA = {
      fingerprint: FP, settingsRef: REF, commit: () => true, isCommitted: () => true,
      async release() { events.push('releaseA:entered'); releaseEntered(); await gate; events.push('releaseA:settled'); },
    };
    const leaseB = {
      fingerprint: FP, settingsRef: REF, commit: () => true, isCommitted: () => true, releases: 0,
      async release(options) { this.releases += 1; events.push('releaseB'); void options; },
    };
    const common = { sessionId: ownership.ctmSessionId, ownership, rowRevoke: phases.rowRevoke, grantRevoke: phases.grantRevoke };

    const first = lifetime.claimLeadRouteAdoption({
      ...common, verify: async () => ({ ok: false, reason: 'verify_refused', partialLease: leaseA }),
    });
    await releaseInFlight;
    const second = lifetime.claimLeadRouteAdoption({
      ...common, verify: async () => { events.push('verifyB'); return { ok: false, reason: 'verify_refused', partialLease: leaseB }; },
    });

    // The host is genuinely gone: the production factory classifies a REAL hosted exit event and latches the
    // proof on this record while B is still waiting behind A's release.
    const factory = lifetime.createNativeLeadRouteCleanup({
      sessionId: ownership.ctmSessionId, ownership, hosted: true, revokeOwnerWithoutRecord: async () => true,
    });
    await lifetime.runLeadRouteLifetimeCleanup(factory, HOSTED_EXIT, { reason: 'barrier-terminal' });
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership).exitProven, true,
      'the real exit proof is latched on the record before the barrier opens');

    openGate();
    const [a, b] = await Promise.all([first, second]);

    assert.equal(a.ok, false);
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'lifetime_record_retired', 'the waiting attempt is refused, not attached');
    assert.equal(events.includes('verifyB'), false,
      'a record with a proven exit is refused BEFORE the new verification borrows anything');
    assert.equal(leaseB.releases, 0, 'and no client tracking is acquired or released for it');
    assert.deepEqual(events, ['releaseA:entered', 'releaseA:settled'],
      'the only release that ran is the IN-FLIGHT one that was already under way');
    assert.deepEqual(phases.events, ['row', 'grant'],
      'the sanctioned terminal cleanup of a PROVEN exit still revokes the owned owner phases exactly once');
  });
});

// -----------------------------------------------------------------------------------------------
// The
// ENTRY SOURCE for the inline Memda MCP server. CTM is forbidden from writing ~/.config/opencode, so
// this is inline-only; only an explicit opt-out suppresses it, because a test/dev instance
// (`transient_instance`) writes no file and is exactly where the feature is verified live.
// -----------------------------------------------------------------------------------------------
S.describe('opencode lead: Memda MCP entry source', () => {
  const { opencodeMemdaMcpEntry } = require('../../../lib/memda-mcp-auto-config');
  const { memdaMcpStdioConfig } = require('@memda/agent/lib/mcp-integration');

  S.it('an explicit opt-out returns null; a test/dev instance still gets the entry', () => {
    for (const value of ['0', 'false', 'no', 'off']) {
      assert.equal(opencodeMemdaMcpEntry({ MEMDA_MCP_AUTO_CONFIG: value }), null, 'MEMDA_MCP_AUTO_CONFIG=' + value);
    }
    // `transient_instance` writes no file, so it must NOT suppress an inline entry.
    const transient = opencodeMemdaMcpEntry({ NODE_TEST_CONTEXT: '1' });
    assert.ok(transient && typeof transient.command === 'string' && transient.command, 'a transient instance still resolves a command');
  });

  S.it('the entry is Memda\'s own canonical stdio-proxy tuple (never a hand-built path)', () => {
    const expected = memdaMcpStdioConfig();
    const entry = opencodeMemdaMcpEntry({});
    assert.equal(entry.command, expected.command);
    assert.deepEqual(entry.args, expected.args);
    assert.equal(entry.args.length, 1);
    assert.match(entry.args[0], /memda-mcp-stdio\.js$/);
  });
});