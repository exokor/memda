'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const withPrivate = require('../parts/02-with-private');
const pwaitFor = require('../parts/03-wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';
const CODE_OWNER_CLOSED = 'TEST_RESOURCE_ADMISSION_BORROW_OWNER_CLOSED';
const CODE_LOGICAL_RELEASE_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';
const LOGICAL_RELEASE_MESSAGE_POOL = 'lint-parallel: logical reservation cleanup is unverified';




// ===========================================================================
// ACTUAL-NATIVE wrapper controls. The matrix above
// drives startWrapper's MODELED child seam -- a promise this test settles -- so it is
// PROTOCOL evidence, not native-child evidence. These three cells spawn a REAL native
// child through the EXISTING exported spawnDetachedWithSignalForwarding, the SAME
// supervision manager production's own default seam uses, injected through
// startWrapper's existing spawnDetached seam: no new production seam, no new export,
// no alternate supervision manager, and no driver ever signalling a pid it guessed.
// ===========================================================================
test('a REAL native child outcome survives the same sticky cleanup refusal', async (t) => {
  const tmpRoot = killedBundle.makeTmpDir();
  // A world is removed only when its own real child and owner were POSITIVELY joined and drained; an
  // unproven one is retained here and the whole temporary root is kept with it.
  const retained = [];
  const cells = [
    { name: 'a REAL native exit 0 with an ordinary release refusal is admission exit 3', expected: 3, closedWith: { code: 0, signal: null } },
    { name: 'a REAL native exit 7 keeps its own code under an ordinary release refusal', expected: 7, closedWith: { code: 7, signal: null } },
    { name: 'a REAL native self-SIGTERM keeps its 128+signum mapping under the same refusal', expected: 143, closedWith: { code: null, signal: 'SIGTERM' } },
  ];
  try {
    for (const cell of cells) {
      // Each native outcome is its own RED evidence: a failing cell never stops the others.
      await t.test(cell.name, async () => {
        const caseRoot = path.join(tmpRoot, cell.name.replace(/\W+/g, '-').slice(0, 48));
        const world = killedBundle.wrapperWorld(path.join(caseRoot, 'world'), { slots: [0] });
        const markerDir = S.markerPath(world.dir, world.record, 0);
        const poolDir = path.dirname(markerDir);
        // The ORDINARY refusal this control is about: the canonical own-claim removal is refused, so
        // the initial release and its ONE bounded same-handle retry both report false while the
        // owner's guard proof stays positively clean.
        const fault = { armed: true, path: markerDir, code: 'EACCES' };
        const { shim, calls } = killedBundle.claimCountingFs(poolDir, fault);
        const state = killedBundle.proofState();
        const pidFile = path.join(caseRoot, 'native-pid.json');
        const readyFile = path.join(caseRoot, 'native-ready.json');
        const goFile = path.join(caseRoot, 'native-go');
        // A REAL workload child: it reports its OWN pid, prepares its cooperative control channel
        // BEFORE it reports READY (the file's existing WATCH_CONTROL_SOURCE helper), and then reaches
        // its OWN terminal outcome -- its own exit code, or a SELF-delivered SIGTERM.
        const nativeArgv = [process.execPath, '-e', [
          "const fs = require('node:fs');",
          S.WATCH_CONTROL_SOURCE,
          `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid }));`,
          `function ready() { fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, ready: true })); }`,
          cell.closedWith.signal
            ? "function leave() { process.kill(process.pid, 'SIGTERM'); }"
            : `function leave() { process.exit(${cell.closedWith.code}); }`,
          `watchControl(${JSON.stringify(goFile)}, leave, ready);`,
        ].join('\n')];
        const order = [];
        const releaseFacts = [];
        const spawnCalls = [];
        let owner = null;
        let originRelease = null;
        // The ACTUAL bound retry/close, saved before the observation wrappers below.
        let realRetry = null;
        let realClose = null;
        let observation = null;
        // ONE carrier per wrapper CELL: this case's own native argv is the only command it prepares,
        // and its real child's pipes are attached inside the actual onSpawn observer.
        const controls = S.createNativeControlSession();
        const run = killedBundle.startWrapper({
          root: caseRoot,
          // CRITICAL: this case MUST wrap ITS OWN native argv. Without it startWrapper
          // falls back to L1_ARGV's `node -e 0`, which has no READY/GO control at all, so the frame
          // below would never see a real child. No production exception and no change to L1_ARGV.
          argv: ['--phase', 'l2-wrapper-native', '--max', '1', '--', ...nativeArgv],
          reservation: JSON.stringify(world.descriptor),
          spawnDetached: (command, args, options) => {
            spawnCalls.push({ command, args });
            // The caller's own stdio ('ignore' here, i.e. all three entries) is preserved EXACTLY;
            // the carrier appends its two owned pipes only for marker-bearing fixture code.
            return S.spawnDetachedWithSignalForwarding(command, args, controls.prepareSpawn(command, args, {
              ...options,
              stdio: 'ignore',
              // The INDEPENDENT observer, installed with the REAL child the moment it exists.
              onSpawn: (child) => {
                controls.attach(child);
                observation = pwaitFor.observeChild(child);
                child.once('close', () => order.push('child-close'));
              },
            }));
          },
          createDelegatedBroker: (options) => {
            owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
            realRetry = owner.retryFailedBorrows.bind(owner);
            realClose = owner.close.bind(owner);
            const realBorrow = owner.borrowUpTo.bind(owner);
            owner.borrowUpTo = (borrowOptions) => {
              order.push('borrow');
              const grant = realBorrow(borrowOptions);
              originRelease = grant.release.bind(grant);
              // The grant's OWN public handle is completed -- never a fabricated status -- and every
              // attempt records whether the REAL child's close had already been observed.
              grant.release = () => {
                order.push('release');
                const attempt = {
                  childClosed: Boolean(observation) && observation.closed === true,
                  childClosedWith: observation ? observation.closedWith : null,
                  result: null,
                  recovery: null,
                };
                releaseFacts.push(attempt);
                try {
                  attempt.result = originRelease();
                  return attempt.result;
                } finally {
                  attempt.recovery = killedBundle.recoveryView(owner.snapshotRecovery());
                }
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
        const settlement = pwaitFor.retainSettlement(run.finish());
        // The record's cleanup calls are the SAVED REAL retry/close (never the order
        // observation wrappers), and -- because the shared helper treats an absent owner as clean --
        // this teardown requires the owner POSITIVELY below instead of relying on the helper to notice.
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
        let bodyError = null;
        try {
          // A CUSTOM spawnDetached never sets facts.started/markStarted (that happens
          // only in the default MODELED seam), so waitForChildOrTerminal would wait on a flip that
          // never comes and deadlock. Stage on this run's OWN real READY report, or on main having
          // settled first -- a bounded waitFor, and the stage itself is the ownership assertion.
          await pwaitFor.waitForProgressOrTerminal(() => fs.existsSync(readyFile), settlement,
            `${cell.name}: the real native child's own READY report`);
          assert.equal(settlement.settled, false, `${cell.name}: the real child started instead of main settling first`);
          assert.ok(observation && Number.isInteger(observation.pid), `${cell.name}: an independent close observer holds the real child`);
          assert.equal(pwaitFor.readReportedPid(pidFile), observation.pid,
            `${cell.name}: the pid the child reported about ITSELF is the child process the launcher holds`);
          assert.equal(spawnCalls.length, 1, `${cell.name}: exactly ONE real native child was spawned`);
          // The wrapped command must be THIS case's native GO/READY argv -- never the
          // L1_ARGV fallback (`node -e 0`), which has no control files at all.
          assert.deepEqual(spawnCalls[0], { command: nativeArgv[0], args: nativeArgv.slice(1) },
            `${cell.name}: the wrapper really wrapped this case's native argv`);
          assert.equal(observation.closed, false, `${cell.name}: and it is still running at its GO`);
          // GO: the real child reaches its own terminal outcome from here.
          controls.signal(goFile);
          await S.waitFor(() => releaseFacts.length >= 1, { label: `${cell.name}: the first release attempt at the child-joined boundary` });
          await S.waitFor(() => settlement.settled, { label: `${cell.name}: main to settle after the real child closed` });
          const outcome = await run.finish();
          await observation.close;

          assert.equal(observation.closed, true, `${cell.name}: the real child's OWN close was observed`);
          // The carrier is drained only AFTER the real join above: every attached channel was closed
          // by its own native peer and the protocol is clean (it closes nothing itself).
          await pwaitFor.waitForControlDrain(controls, cell.name);
          assert.deepEqual(observation.closedWith, cell.closedWith, `${cell.name}: the REAL native terminal facts`);
          assert.equal(releaseFacts.length, 2, `${cell.name}: the initial release plus the ONE bounded same-handle retry, both refused`);
          assert.equal(releaseFacts[0].result, false, `${cell.name}: the initial release really reports false`);
          assert.equal(releaseFacts[1].result, false, `${cell.name}: and so does the bounded retry (the refusal persists)`);
          assert.equal(releaseFacts[0].childClosed, true,
            `${cell.name}: the REAL child close was already recorded BEFORE the FIRST release attempt`);
          assert.deepEqual(releaseFacts[0].childClosedWith, cell.closedWith, `${cell.name}: with the real exit facts already observed`);
          assert.deepEqual(releaseFacts[0].recovery, { ok: true, pending: 0, guardPending: false },
            `${cell.name}: the refusal is ORDINARY -- its guard proof is positively clean`);
          assert.ok(calls.refusals >= 2, `${cell.name}: both refusals really reached the canonical own claim (refusals ${calls.refusals})`);
          assert.equal(owner.held(), 1, `${cell.name}: the refused loan is RETAINED, never fabricated away`);
          assert.equal(outcome.error, null, `${cell.name}: no unexpected throw (observed ${outcome.error && outcome.error.message})`);
          assert.deepEqual(order.filter((step) => step !== 'snapshot'), ['borrow', 'child-close', 'release', 'release', 'retry', 'close'],
            `${cell.name}: the REAL child closed before the first release, then the ONE bounded retry, the failed-only retry and ONE close (observed ${JSON.stringify(order)})`);
          assert.equal(killedBundle.mappedExit(outcome), cell.expected,
            `${cell.name}: a genuine REAL native outcome is never overwritten by the cleanup refusal (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
          // The listener-count precondition belongs to the PROVEN owner drain below, not to this
          // point. A refused release RETAINS the requested loan, so the real owner legitimately keeps its
          // OWN exit backstop next to the wrapper's until the saved real handle heals that same claim --
          // a correct run observes 2 here. The assertion itself is UNCHANGED (never loosened, never
          // releaseAll'd, no listener hand-removal); it moved to the finally, immediately after the drain
          // proof. Every native proof/order assertion above stays exactly as it was.
        } catch (error) {
          bodyError = error;
        } finally {
          // STOP-BEFORE-HEAL: open EVERY cooperative control first (rescuing any
          // wait), then wait for the ACTUAL real child close AND the ACTUAL run settlement. If either
          // is missing, NOTHING is healed, released, closed or swept -- the world is retained and this
          // fails, because releasing or closing under a live/unknown child is exactly what must not
          // happen. Only after both joins are positive: heal, drain, verify held0/strict-close/live
          // proof, then listener removal and world removal.
          try { controls.signal(goFile); } catch { /* the world may already be gone */ }
          // (A throw BEFORE startWrapper returned never enters this frame at all: positively nothing was
          // constructed then -- no run, no owner, no child -- so the parent may remove the fixture files.)
          try { await S.waitFor(() => settlement.settled, { label: `${cell.name}: main to settle after GO` }); } catch { /* joined stays false */ }
          if (observation) { try { await S.waitFor(() => observation.closed, { label: `${cell.name}: the real native child to close` }); } catch { /* joined stays false */ } }
          const joined = settlement.settled === true && run.facts.done === true
            && Boolean(observation) && observation.closed === true;
          // The helper treats an absent owner as clean, so the owner is required positively.
          const owned = owner !== null;
          if (!joined || !owned) {
            // OBSERVATION ONLY, immediately BEFORE this control's own throw: one fixed-prefix fd-2 line
            // with the primitive facts observed at the failing control -- which of THIS cell's own
            // control files the fixture actually produced, what the independent observer saw of the REAL
            // child, and how the run settled. `state`/`facts` are deliberately NULL: this case's `state`
            // is the guard proofState(), which is NOT the lint-owner facts shape, and mislabelling it as
            // that proof would be worse than omitting it. Nothing is chosen here, no control file is
            // written, no join is attempted and the throw below is unchanged.
            pwaitFor.emitSpawnOrderingDiagnostic({
              label: cell.name,
              outcome: settlement,
              observations: observation ? [observation] : [],
              files: [pidFile, readyFile, goFile],
            });
            // The run is NOT joined, so finish() will never reach its own reporter restoration: it is
            // restored HERE, before this retained world throws, so a leaked capture can never swallow
            // the diagnostics of the cells that follow. It is idempotent, and it settles no child,
            // releases no owner and removes no release backstop.
            run.restoreCapture();
            retained.push(caseRoot);
            throw new Error(`${cell.name}: the REAL child and run were not positively joined, so no cleanup was `
              + `attempted (joined=${joined}, owner=${owned}); world retained: ${caseRoot}`
              + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
          }
          fault.armed = false;
          state.pending = false;
          state.healed = true;
          const { unverified } = pwaitFor.drainOwnersVerified([drainRecord]);
          const held = owner ? owner.held() : null;
          if (unverified.length > 0 || held !== 0) {
            // Same reporter boundary as the unjoined branch above: a world this fixture RETAINS must
            // never leave that capture installed for the diagnostics of the cases that follow it.
            run.restoreCapture();
            retained.push(caseRoot);
            throw new Error(`${cell.name}: the REAL child's owner was not positively drained `
              + `(held=${held}, unverified=${unverified.length}); world retained: ${caseRoot}`
              + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
          }
          // This is the point where the "exactly ONE added exit listener" precondition is actually
          // true -- the SAVED real handle healed the SAME claim, the failed-only retry ran, ONE strict
          // close succeeded and the live proof reported held 0, so the owner's own exit backstop is
          // legitimately gone and only the wrapper's release backstop remains. The assertion is the SAME
          // exact call (expectedBackstops 1, nothing loosened); a failure here retains this world -- never
          // erased by the parent -- and reports the earlier body failure for context instead of masking it.
          try {
            run.assertExitListenersRestored({ expectedBackstops: 1 });
          } catch (error) {
            retained.push(caseRoot);
            throw new Error(`${cell.name}: the wrapper-owned release backstop was not the only remaining exit listener `
              + `after the PROVEN owner drain (${error.message}); world retained: ${caseRoot}`
              + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
          }
          // The listener sweep runs LAST, only once the drain proof was positively verified.
          run.drainExitListeners();
          fs.rmSync(caseRoot, { recursive: true, force: true });
        }
        if (bodyError) throw bodyError;
      }).catch(() => { /* the runner records the cell failure; keep the remaining native cells running */ });
    }
  } finally {
    if (retained.length === 0) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// The reporter boundary of the native cells above, driven by the wrapper's OWN modeled child seam.
// It pins the ONE property the retained-world path needs: restoring the two replaced reporter
// functions is NOT a join -- it settles no child, releases no owner and removes no backstop -- while
// the later ACTUAL finish still joins the still-pending child exactly once.
test('restoring the reporter capture neither settles the pending child nor releases its owner', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const { shim } = killedBundle.claimCountingFs(path.dirname(markerDir), { path: markerDir, armed: false });
    const state = killedBundle.proofState();
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, 'the modeled child seam was really reached');
    assert.equal(run.facts.childSettles, 0, 'and its child is still pending');
    assert.ok(owner && owner.held() >= 1, 'the real owner is holding the loan the wrapper borrowed for it');
    // Exactly what the native cell's retained-world failure path does before it throws.
    run.restoreCapture();
    assert.equal(run.facts.childSettles, 0, 'restoring the reporter capture must NOT settle the child');
    assert.equal(run.facts.done, false, 'and must NOT finish the run');
    assert.equal(owner.held() >= 1, true, 'and it releases no owner');
    // The later ACTUAL finish still joins that one pending child.
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();
    assert.equal(run.facts.childSettles, 1, 'the child was settled exactly once -- by this test, never by the restore');
    assert.equal(run.facts.done, true, 'and the run really finished');
    assert.equal(killedBundle.mappedExit(outcome), 0, `the real settled outcome is reported unchanged (observed ${killedBundle.mappedExit(outcome)}: ${outcome.stderr})`);
  } finally {
    // JOIN FIRST, whatever happened above: the run's own captures are restored and its modeled child is
    // settled by finish() itself (no native process is signalled), and only then do the listener sweep
    // and the world removal run. A finish failure never replaces the body's primary error.
    if (run) {
      try {
        run.restoreCapture();
        await run.finish();
      } catch { /* the body's primary failure is preserved */ }
    }
    run?.drainExitListeners?.();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// The identity half of the same boundary: restoration uninstalls only the functions THIS scope
// installed, so a later/nested fixture that replaced either sink keeps its own, and repeated
// restoration is a no-op rather than a clobber. process.exitCode still keeps its actual-finish timing.
test('reporter restoration uninstalls only the function identities that scope installed', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const realWrite = process.stderr.write;
  const realWriteSync = fs.writeSync;
  const replacedText = [];
  let run = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const { shim } = killedBundle.claimCountingFs(path.dirname(markerDir), { path: markerDir, armed: false });
    const state = killedBundle.proofState();
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        const owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        return owner;
      },
    });
    const installedWrite = process.stderr.write;
    const installedWriteSync = fs.writeSync;
    assert.notEqual(installedWrite, realWrite, 'the wrapper really installed its own reporter sink');
    assert.notEqual(installedWriteSync, realWriteSync, 'and its own fd-2 sink');
    // A later/nested fixture replaces the reporter sink: restoration must NOT clobber it.
    const replaced = (chunk) => { replacedText.push(String(chunk)); return true; };
    process.stderr.write = replaced;
    process.stderr.write('replacement-probe\n');
    assert.deepEqual(replacedText, ['replacement-probe\n'], 'the replacement sink really is the active one');
    run.restoreCapture();
    assert.equal(process.stderr.write, replaced, 'the wrapper never uninstalls a sink it did not install');
    run.restoreCapture();
    assert.equal(process.stderr.write, replaced, 'and repeated restoration stays a no-op for it');
    // The fd-2 sink was still the wrapper's OWN identity at that first restoration, so it really was
    // uninstalled -- exactly once, and never re-installed afterwards.
    assert.equal(fs.writeSync, realWriteSync, "the wrapper's own fd-2 sink was uninstalled while it was still current");
    // The same rule for the fd-2 sink itself: this test's own synthetic replacement must survive
    // restoration, and restoration must not clobber it.
    const replacementWriteSync = () => 0;
    fs.writeSync = replacementWriteSync;
    run.restoreCapture();
    assert.equal(fs.writeSync, replacementWriteSync, 'a replacement fd-2 sink is likewise never clobbered');
    run.restoreCapture();
    assert.equal(fs.writeSync, replacementWriteSync, 'and repeated restoration stays a no-op for it too');
    // Only with its OWN identity back in place is that one uninstalled.
    fs.writeSync = installedWriteSync;
    run.restoreCapture();
    assert.equal(fs.writeSync, realWriteSync, 'its own fd-2 sink is uninstalled while it is still the current one');
    // ... and the same for the reporter sink identity, which the replacement above had displaced.
    process.stderr.write = installedWrite;
    run.restoreCapture();
    assert.equal(process.stderr.write, realWrite, 'its own sink is uninstalled while it is still the current one');
    // The run itself is untouched by any of this and still finishes at its own boundary.
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, 'the modeled child seam was really reached');
    assert.equal(run.facts.childSettles, 0, 'and its child is still pending');
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();
    assert.equal(run.facts.childSettles, 1, 'the child was settled exactly once -- by this test');
    assert.equal(run.facts.done, true, 'and the run really finished');
    assert.equal(killedBundle.mappedExit(outcome), 0, `the real settled outcome is reported unchanged (observed ${killedBundle.mappedExit(outcome)}: ${outcome.stderr})`);
  } finally {
    // JOIN FIRST, whatever happened above: the run's own captures are restored and its modeled child is
    // settled by finish() itself (no native process is signalled), then the listener sweep and the world
    // removal run. A finish failure never replaces the body's primary error.
    if (run) {
      try {
        run.restoreCapture();
        await run.finish();
      } catch { /* the body's primary failure is preserved */ }
    }
    // This test's OWN synthetic replacements are cleaned up last and unconditionally.
    process.stderr.write = realWrite;
    fs.writeSync = realWriteSync;
    run?.drainExitListeners?.();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// ===========================================================================
// Lint-caller integration. These cases drive the two lint
// callers' OWN entry points -- tools/lint-parallel.js main() and tools/lint-then-test.js
// runLintThenTests() -- which resolve a real broker context/registry identity and therefore
// observe real `ps`: they belong in the 300 s integration tier even when a workload is a
// tiny stub. The private pure-guard/fault scaffolding is this file's own, reused; the
// fixtures below add only the lint-caller drivers. These are the only tests for the frozen
// source contract these pin is not implemented yet, so they are authored RED.
// ===========================================================================

{ const __split_t = require('../../../tools/test-broker-context.js'); S.CONTEXT_ENV = __split_t.CONTEXT_ENV; S.PROTOCOL_ENV = __split_t.PROTOCOL_ENV; }
{ const __split_t = require('../../../tools/lint-parallel.js'); S.lintParallelMain = __split_t.main; }
{ const __split_t = require('../../../tools/lint-then-test.js'); S.runLintThenTests = __split_t.runLintThenTests; S.runCommand = __split_t.runCommand; S.isBrokerAwareCommand = __split_t.isBrokerAwareCommand; }


// The ONE cooperative release every long-lived native fixture uses, as source for `node -e`. It is
// the TEST-ONLY carrier (tests/helpers/native-control-pipes.js): its private control channel is the
// extra stdio pipe fd 3 that `prepareSpawn` adds for marker-bearing fixture code, and a release is a
// newline JSON frame the parent sends over that pipe. The legacy `watchControl(file, onRelease,
// onReady)` name/signature is preserved, `onReady` runs only after the buffered channel is prepared,
// and there is NO fs.watch/fs.watchFile/poll/timer/socket-path/TCP port anywhere in it. No SIGTERM
// handler is installed, so the pool's OWN cancellation policy still terminates a fixture that is
// never released.
S.WATCH_CONTROL_SOURCE = S.controlSource(3);


// Bounded passive stderr retention for the diagnostic sink below, in characters.


// The one fixed prefix of the single diagnostic line this file emits.



// The count a case may legitimately assert: children whose OWN close event has not been observed yet.
S.openChildCount = (observations) => observations.filter((observation) => !observation.closed).length;


test('an unusable inherited authority refuses before the delegated factory and claims no root slot', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const factoryCalls = [];
  try {
    const configPath = pwaitFor.writeLintChain(tmpRoot, 'lint-chain.json', [[process.execPath, '-e', '0']]);
    for (const [label, reservation] of [
      ['malformed JSON', 'not json'],
      ['an unsupported declared version', JSON.stringify({ version: 99, dir: path.join(tmpRoot, 'unusable-slots'), root: { issuer: { pid: 1, ppid: 0, delegationNonce: 'a'.repeat(32), since: new Date().toISOString() }, slots: [{ slot: 0, owner: { pid: 1, ppid: 0, delegationNonce: 'a'.repeat(32), since: new Date().toISOString() } }] }, chain: [] })],
    ]) {
      const worldRoot = path.join(tmpRoot, label.replace(/\W+/g, '-'));
      fs.mkdirSync(worldRoot, { recursive: true });
      await withPrivate.withPrivateLintEnv({ tmpRoot: worldRoot, reservation }, async () => {
        await assert.rejects(
          S.lintParallelMain(['--config', configPath], {
            createDelegatedBroker: (options) => { factoryCalls.push(options); throw new Error('the delegated factory must not run for an unusable inheritance'); },
          }),
          (error) => {
            assert.equal(error.code, CODE_DELEGATION_PROTOCOL, `${label}: the fixed typed protocol refusal (observed ${error.code})`);
            return true;
          },
        );
      });
      // No root/serial fallback: a fallback would have published a numbered physical claim.
      const brokerDir = path.join(worldRoot, 'broker');
      const claims = fs.existsSync(brokerDir) ? fs.readdirSync(brokerDir).filter((entry) => /^\d+$/.test(entry)) : [];
      assert.deepEqual(claims, [], `${label}: an unusable inheritance never falls back to a root claim`);
    }
    assert.deepEqual(factoryCalls, [], 'the delegated factory is never invoked for an unusable inheritance');

    // A V2 SHAPE-VALID authority whose actual owner stamp is deliberately mismatched.
    // `decodeDescriptor` accepts the shape, so the refusal must come from the SHARED LIVE validation --
    // and it must happen BEFORE either entry point invokes the delegated factory. The injected factory
    // increments and throws a fixed sentinel, so a factory call can never masquerade as that refusal.
    const stampWorld = killedBundle.wrapperWorld(path.join(tmpRoot, 'stamp-mismatch'), { slots: [0, 1] });
    // Break the DECLARED identity only, and consistently: the declared issuer and EVERY declared slot
    // owner carry the same replacement nonce, so `validateDescriptorShape` is satisfied (slot owners
    // must agree with their declared issuer, and at least one must BE it) while the on-disk owner.json
    // stamps keep their original value. Shape passes; the LIVE stamp comparison is what refuses. No
    // other metadata is tampered with.
    const declaredOwner = { ...stampWorld.record, delegationNonce: 'c'.repeat(32) };
    const tampered = {
      ...stampWorld.descriptor,
      root: {
        ...stampWorld.descriptor.root,
        issuer: declaredOwner,
        slots: stampWorld.descriptor.root.slots.map((slotEntry) => ({ ...slotEntry, owner: declaredOwner })),
      },
    };
    const tamperedReservation = JSON.stringify(tampered);
    const sentinel = new Error('the delegated factory must not run before live validation');
    const poolFactoryCalls = [];
    let poolError = null;
    const poolRoot = path.join(tmpRoot, 'stamp-mismatch-pool');
    await withPrivate.withPrivateLintEnv({ tmpRoot: poolRoot, reservation: tamperedReservation }, async () => {
      try {
        await S.lintParallelMain(['--config', configPath], {
          createDelegatedBroker: (options) => { poolFactoryCalls.push(options); throw sentinel; },
        });
      } catch (error) { poolError = error; }
    });
    assert.ok(poolError, 'the pool entry point must refuse a live-invalid inheritance');
    assert.notEqual(poolError, sentinel, 'the pool refusal is the SHARED live validation error, never a factory sentinel');
    assert.equal(poolError.code, undefined, 'the live validation refusal is a plain Error with no admission code');
    assert.equal(poolError.message, 'nested slot reservation owner is unavailable',
      `the shared live owner-stamp refusal (observed ${poolError.message})`);
    assert.deepEqual(poolFactoryCalls, [], 'the pool factory is never invoked before live validation');

    const pairRoot = path.join(tmpRoot, 'stamp-mismatch-pair');
    const pairModule = pwaitFor.freshLintThenTestObservingSpawn();
    const pairFactoryCalls = [];
    let pairError = null;
    try {
      await pairModule.module.runLintThenTests({
        lintCommand: [process.execPath, '-e', '0'],
        testCommand: [process.execPath, '-e', '0'],
        cwd: tmpRoot,
        env: killedBundle.wrapperEnv(pairRoot, tamperedReservation),
        stdio: 'pipe',
        createDelegatedBroker: (options) => { pairFactoryCalls.push(options); throw sentinel; },
      });
    } catch (error) { pairError = error; }
    assert.ok(pairError, 'the pair entry point must refuse a live-invalid inheritance');
    assert.notEqual(pairError, sentinel, 'the pair refusal is the SHARED live validation error, never a factory sentinel');
    assert.equal(pairError.message, poolError.message, 'both entry points share ONE live validation refusal');
    assert.equal(pairError.code, undefined, 'and it stays a plain Error with no admission code');
    assert.deepEqual(pairFactoryCalls, [], 'the pair factory is never invoked before live validation');
    assert.deepEqual(pairModule.observations.length, 0, 'no workload was ever spawned for a live-invalid inheritance');
    for (const [entryLabel, dir] of [['pool', poolRoot], ['pair', pairRoot]]) {
      const brokerDir = path.join(dir, 'broker');
      const claims = fs.existsSync(brokerDir) ? fs.readdirSync(brokerDir).filter((entry) => /^\d+$/.test(entry)) : [];
      assert.deepEqual(claims, [], `${entryLabel}: a live-invalid inheritance never falls back to a root claim`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('exactly ONE actual inherited owner is retained across every script and closed after the pool finishes', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  let facts = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const markers = ['one', 'two'].map((name) => path.join(tmpRoot, `${name}.json`));
    const configPath = pwaitFor.writeLintChain(tmpRoot, 'lint-chain.json', [
      withPrivate.lintScriptArgv(markers[0], 0),
      withPrivate.lintScriptArgv(markers[1], 1),
    ]);
    facts = pwaitFor.instrumentedLintOwner({ world, state });
    const outcome = await withPrivate.withPrivateLintEnv({ tmpRoot, reservation: JSON.stringify(world.descriptor) }, async (lines) => {
      await S.lintParallelMain(['--config', configPath], { createDelegatedBroker: facts.create });
      return { exitCode: process.exitCode, lines };
    });

    assert.equal(facts.factoryCalls.length, 1, 'exactly ONE owner is constructed for the whole pool');
    assert.equal(facts.factoryCalls[0].owner.pid, process.pid, 'the owner is bound to this pool process');
    assert.deepEqual(facts.factoryCalls[0].descriptor, world.descriptor, 'the VALIDATED inheritance is what the factory receives');
    assert.equal(facts.acquires.length, 2, 'every script borrows exactly once, through that ONE owner');
    assert.ok(facts.acquires.every((options) => options.resource?.cpuSlots === 1), 'each borrow is exactly ONE CPU');
    assert.equal(facts.retries.length, 1, 'the failed-only retry runs exactly once, after every loan was released');
    assert.equal(facts.retries[0].held, 0, 'with no live loan left');
    assert.equal(facts.closes.length, 1, 'the owner is closed exactly once, with no live sibling loan');
    assert.equal(facts.closes[0].held, 0);
    assert.equal(outcome.exitCode, 1, 'a nonzero script keeps the existing aggregate exit 1');
    assert.ok(outcome.lines.some((line) => line.includes('[lint-parallel] FAIL')), `the failing script is reported (lines: ${JSON.stringify(outcome.lines)})`);
    for (const marker of markers) {
      const child = S.decodeDescriptor(JSON.parse(fs.readFileSync(marker, 'utf8')).reservation);
      assert.equal(child.chain.length, 1, 'the script inherits the borrowed slot as a CHAIN stage');
      assert.equal(child.root.slots.length, 2, 'the ancestor ROOT is preserved, never shrunk to the borrowed count');
      assert.equal(child.version, S.VERSION);
    }
    assert.throws(() => facts.owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, 'the SAME owner is terminal after the pool finally');
  } finally {
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('a claim the ACTUAL owner published and then failed surfaces its exact primary after the running sibling is joined', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  // A REAL post-publication failure: the first borrow is completely clean, and the second one
  // publishes its canonical claim and only then becomes unprovable. The gate is the reviewed
  // contention answer, so the fault can never land before the sibling has proven it is really up.
  const state = { pending: false, healed: false, faultArmed: false, gateOnCall: 2, faultOnCall: 2 };
  const sibling = path.join(tmpRoot, 'sibling.json');
  const siblingRelease = path.join(tmpRoot, 'sibling-release');
  let facts = null;
  let observations = [];
  let controls = null;
  let pool = null;
  let outcome = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const failedClaim = S.markerPath(world.dir, world.record, 1);
    const { shim, calls } = killedBundle.claimCountingFs(path.dirname(failedClaim), { path: failedClaim, armed: false });
    const configPath = pwaitFor.writeLintChain(tmpRoot, 'lint-chain.json', [
      // The workload is RELEASABLE by the fixture, so a RED run can always drain it instead of
      // leaving a native child alive.
      withPrivate.lintScriptArgv(sibling, 0, { longLived: true, releaseFile: siblingRelease }),
      [process.execPath, '-e', '0'],
    ]);
    const injected = pwaitFor.freshLintParallelObservingSpawn();
    observations = injected.observations;
    controls = injected.controls;
    facts = pwaitFor.instrumentedLintOwner({
      world,
      state,
      fsImpl: shim,
      readyMarker: sibling,
      markerDir: failedClaim,
      healAtRetry: true,
      aliveChildren: () => S.openChildCount(observations),
    });
    await withPrivate.withPrivateLintEnv({ tmpRoot, reservation: JSON.stringify(world.descriptor) }, async () => {
      pool = injected.module.main(['--config', configPath], { createDelegatedBroker: facts.create });
      // The settlement is RETAINED the moment it happens (a premature rejection is a recorded fact,
      // never something this case waits for) and the fixture is released in the finally below.
      outcome = pwaitFor.retainSettlement(pool);
      // Stages, in order. Each is a MONOTONIC fact raced against the terminal settlement, so an
      // unwired source (0 factory calls, no owner) fails the OWNER stage as an ownership assertion
      // rather than stalling inside a readiness wait.
      await pwaitFor.waitForProgressOrTerminal(() => facts.owner, outcome, 'OWNER: the delegated owner (factory) must be constructed before any child is ready');
      await pwaitFor.waitForProgressOrTerminal(() => fs.existsSync(sibling), outcome, "the running sibling's own READY report");
      await pwaitFor.waitForProgressOrTerminal(() => facts.primary, outcome, "the owner's post-publication failure");
      // The pool's own settlement (after the running sibling is joined and the failed-only retry has
      // run) is the last gate: every fact asserted below is then already recorded.
      await S.waitFor(() => outcome.settled, { label: 'the pool to reject after joining the running sibling' });
    });
    // These run BEFORE the fixture's own drain, so they observe the run itself; the drain and world
    // removal below cannot be skipped by a failing assertion here.
    assert.equal(outcome.status, 'rejected', 'the pool rejects with the owner primary once the sibling is joined');
    assert.equal(outcome.value, facts.primary, 'the EXACT primary the owner threw is what surfaces');
    assert.ok(facts.primary, 'the owner really threw');
    assert.equal(facts.primary.code, CODE_GUARD_CLEANUP, `the owner's OWN typed primary (observed ${facts.primary.code})`);
    assert.equal(Object.isFrozen(facts.primary), true, 'the captured primary is frozen, so nothing downstream could rewrite it');
    assert.equal(facts.primaryFacts.pending, 1, 'a REAL claim was published and retained when the owner threw');
    assert.equal(facts.primaryFacts.claimOnDisk, true, 'and it really is on disk at that moment');
    assert.equal(facts.acquires.length, 2, 'the sibling borrowed cleanly; the second borrow is the one that failed');
    assert.equal(facts.factoryCalls.length, 1, 'ONE owner for the whole pool -- no replacement manager is ever constructed');
    assert.equal(calls.removals, 1, 'the retained claim is reconciled exactly once');
    assert.equal(fs.existsSync(failedClaim), false, 'and it is gone afterwards');
    assert.equal(facts.owner.snapshotRecovery().pending.length, 0, 'the failed-only retry drained the pending failed claim');
    assert.equal(facts.owner.snapshotRecovery().guardPending, false, 'and left no uncertainty behind');
    assert.equal(facts.retries.length, 1, 'the failed-only retry runs exactly once');
    assert.equal(facts.retries[0].aliveChildren, 0, 'every native child was already joined when cleanup ran');
    assert.equal(facts.closes.length, 1, 'and the owner is closed exactly once');
    assert.equal(facts.closes[0].aliveChildren, 0, 'after the native children were joined');
    assert.equal(observations.length, 1, 'exactly ONE native workload really ran -- the refused borrow never reached a spawn');
    assert.equal(S.openChildCount(observations), 0, 'and it is really closed: its own close event was observed');
    await pwaitFor.waitForControlDrain(controls, 'L1 lint pool post-publication failure');
  } finally {
    // Release every cooperative hold BEFORE awaiting anything, then join the entry point and every
    // real child close -- a RED run must never leave a native workload alive.
    try { controls.signal(siblingRelease); } catch { /* the private world may already be gone */ }
    if (pool) await pool.catch(() => {});
    await Promise.allSettled(observations.map((observation) => observation.close));
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('a genuine independent nonzero script keeps the existing aggregate even with guard doubt', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  let facts = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const configPath = pwaitFor.writeLintChain(tmpRoot, 'lint-chain.json', [withPrivate.lintScriptArgv(path.join(tmpRoot, 'exit3.marker'), 3)]);
    // The doubt is installed only AFTER the real retry returned its summary, so the release and the
    // child's own terminal exit were both observed while nothing was cancelled.
    facts = pwaitFor.instrumentedLintOwner({ world, state, armAt: 'retry' });
    const outcome = await withPrivate.withPrivateLintEnv({ tmpRoot, reservation: JSON.stringify(world.descriptor) }, async (lines) => {
      await S.lintParallelMain(['--config', configPath], { createDelegatedBroker: facts.create });
      return { exitCode: process.exitCode, lines };
    });
    assert.equal(outcome.exitCode, 1, 'a PROVEN independent native failure keeps the existing ordinary aggregate (exit 1)');
    assert.ok(outcome.lines.some((line) => line.includes('[lint-parallel] FAIL')), `the genuine failure is reported (lines: ${JSON.stringify(outcome.lines)})`);
    assert.deepEqual(facts.releases, [1], 'the loan was still released positively');
    assert.equal(facts.closes.length, 1, 'and the owner was closed exactly once');
    assert.equal(facts.closes[0].held, 0);
  } finally {
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('a guard-induced cancellation never demotes the typed admission failure into an ordinary status-1', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const cancelled = path.join(tmpRoot, 'cancelled.json');
  const cancelledRelease = path.join(tmpRoot, 'cancelled-release');
  let facts = null;
  let observations = [];
  let controls = null;
  let pool = null;
  let outcome = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const configPath = pwaitFor.writeLintChain(tmpRoot, 'lint-chain.json', [
      // The workload is RELEASABLE by the fixture, so a RED run (or any run whose cancellation never
      // reaches it) can always drain it instead of leaving a native child alive.
      withPrivate.lintScriptArgv(cancelled, 0, { longLived: true, releaseFile: cancelledRelease }),
      [process.execPath, '-e', '0'],
    ]);
    // The SECOND loan's release is where the guard stops being provable: the release is refused, the
    // pool aborts, and the still-running sibling is terminated by the EXISTING cancellation policy --
    // its nonzero status is therefore NOT an independent failure.
    const injected = pwaitFor.freshLintParallelObservingSpawn();
    observations = injected.observations;
    controls = injected.controls;
    facts = pwaitFor.instrumentedLintOwner({ world, state, armAt: { release: 2 }, aliveChildren: () => S.openChildCount(observations) });
    await withPrivate.withPrivateLintEnv({ tmpRoot, reservation: JSON.stringify(world.descriptor) }, async () => {
      pool = injected.module.main(['--config', configPath], { createDelegatedBroker: facts.create });
      // Retention and the cooperative release come first: the pool's own settlement is a recorded
      // fact, never something this case can hang on.
      outcome = pwaitFor.retainSettlement(pool);
      // Stages, in order, each a MONOTONIC fact raced against the terminal settlement: an unwired
      // source fails the OWNER stage as an ownership assertion instead of stalling in a readiness wait.
      await pwaitFor.waitForProgressOrTerminal(() => facts.owner, outcome, 'OWNER: the delegated owner (factory) must be constructed before any child is ready');
      await pwaitFor.waitForProgressOrTerminal(() => state.faultArmed, outcome, "the guard's post-publication fault to arm");
      await S.waitFor(() => outcome.settled, { label: "the pool's own cancellation to settle it" });
    });
    // These run BEFORE the fixture heals anything, so the retained L2 loans are still observable --
    // and every native child is already independently proven closed.
    assert.equal(outcome.status, 'rejected', `the pool must reject rather than report an ordinary failure (observed ${outcome.status})`);
    const error = outcome.value;
    assert.equal(error && error.code, CODE_LOGICAL_RELEASE_CLEANUP, `the typed release-cleanup admission code (observed ${error && error.code}: ${error && error.message})`);
    assert.equal(error.message, LOGICAL_RELEASE_MESSAGE_POOL);
    assert.equal(error.details, undefined, 'no recovery object may masquerade as timeout details');
    assert.equal(facts.acquires.length, 2);
    assert.equal(observations.length, 2, 'both native workloads really ran');
    assert.equal(S.openChildCount(observations), 0, 'and both really closed: their own close events were observed');
    await pwaitFor.waitForControlDrain(controls, 'L1 lint pool guard cancellation');
    assert.equal(facts.retries.length, 1, 'the failed-only retry ran exactly once, after every sibling settled');
    assert.ok(facts.retries[0].held >= 1, `a refused release RETAINS its successful loan, so the failed-only retry sees it (observed ${JSON.stringify(facts.retries)})`);
    assert.equal(facts.retries[0].aliveChildren, 0, 'every native child was already closed when the retry ran');
    assert.equal(facts.closes.length, 1, 'and close ran exactly once after that');
    assert.equal(facts.closes[0].aliveChildren, 0, 'with every native child already closed');
    assert.ok(facts.owner.held() >= 1, 'the successful loans are RETAINED, never implicitly released by retry/close (L2)');
  } finally {
    // Release every cooperative hold BEFORE awaiting anything, then join the entry point and every
    // real child close: retained L2 loans are healed only here, through the SAME public handles.
    try { controls.signal(cancelledRelease); } catch { /* the private world may already be gone */ }
    if (pool) await pool.catch(() => {});
    await Promise.allSettled(observations.map((observation) => observation.close));
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  // Reached only when the body succeeded: fixture-only healing through the SAME retained handles
  // proves the retained loans were the only obstacle, and cannot replace the run's error, because
  // it runs after the try/finally.
  assert.equal(facts.owner.held(), 0, 'healing the SAME handles releases the retained loans');
  assert.equal(facts.owner.snapshotRecovery().guardPending, false, 'and clears the recorded uncertainty');
});


test('ONE actual inherited owner serves both opaque commands and is closed after both settle', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  let facts = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const lintStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-lint', 0);
    const testStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-test', 0);
    facts = pwaitFor.instrumentedLintOwner({ world, state });
    const result = await S.runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: killedBundle.wrapperEnv(tmpRoot, S.encodeDescriptor(world.descriptor)),
      stdio: 'pipe',
      createDelegatedBroker: facts.create,
    });
    assert.equal(result.exitCode, 0, 'both commands succeeded');
    assert.equal(facts.factoryCalls.length, 1, 'ONE owner serves the whole pair -- never one per command');
    assert.equal(facts.factoryCalls[0].owner.pid, process.pid, 'bound to this pair process');
    assert.equal(facts.acquires.length, 2, 'each opaque command borrows exactly once from that owner');
    assert.ok(facts.acquires.every((options) => options.resource?.cpuSlots === 1), 'each borrow is exactly ONE CPU');
    assert.equal(facts.retries.length, 1, 'the failed-only retry runs exactly once, after BOTH commands settled');
    assert.equal(facts.retries[0].held, 0, 'with no live loan left');
    assert.equal(facts.closes.length, 1, 'and the owner is closed exactly once, after that');
    assert.equal(facts.closes[0].held, 0);
    for (const stub of [lintStub, testStub]) {
      const child = S.decodeDescriptor(JSON.parse(fs.readFileSync(stub.outFile, 'utf8')).reservation);
      assert.equal(child.chain.length, 1, 'the command inherits the borrowed slot as a CHAIN stage');
      assert.equal(child.root.slots.length, 2, 'the ancestor ROOT is preserved, never shrunk to the borrowed count');
      assert.equal(child.version, S.VERSION);
    }
    assert.throws(() => facts.owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, 'the SAME owner is terminal afterwards');
  } finally {
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('a claim the ACTUAL owner published and then failed surfaces its exact primary after both commands settled', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  // The same REAL post-publication failure as the pool case: the lint command borrows cleanly and is
  // natively running (it reports its own pid) before the second borrow publishes and then fails.
  const state = { pending: false, healed: false, faultArmed: false, gateOnCall: 2, faultOnCall: 2 };
  const lintReady = path.join(tmpRoot, 'pair-lint-ready.json');
  const lintRelease = path.join(tmpRoot, 'pair-lint-release');
  let facts = null;
  let observations = [];
  let controls = null;
  let pair = null;
  let outcome = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const failedClaim = S.markerPath(world.dir, world.record, 1);
    const { shim, calls } = killedBundle.claimCountingFs(path.dirname(failedClaim), { path: failedClaim, armed: false });
    // The running command is RELEASABLE by the fixture, so a RED run can always drain it.
    const lintStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-lint-rejected', 0, { longLived: true, readyFile: lintReady, releaseFile: lintRelease });
    const testStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-test-rejected', 0);
    const injected = pwaitFor.freshLintThenTestObservingSpawn();
    observations = injected.observations;
    controls = injected.controls;
    facts = pwaitFor.instrumentedLintOwner({
      world,
      state,
      fsImpl: shim,
      readyMarker: lintReady,
      markerDir: failedClaim,
      healAtRetry: true,
      aliveChildren: () => S.openChildCount(observations),
    });
    pair = injected.module.runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: killedBundle.wrapperEnv(tmpRoot, S.encodeDescriptor(world.descriptor)),
      stdio: 'pipe',
      createDelegatedBroker: facts.create,
    });
    // The settlement is RETAINED the moment it happens, and the fixture is released in the finally.
    outcome = pwaitFor.retainSettlement(pair);
    // Stages, in order, each a MONOTONIC fact raced against the terminal settlement: an unwired
    // source fails the OWNER stage as an ownership assertion instead of stalling in a readiness wait.
    await pwaitFor.waitForProgressOrTerminal(() => facts.owner, outcome, 'OWNER: the delegated owner (factory) must be constructed before any command is ready');
    await pwaitFor.waitForProgressOrTerminal(() => fs.existsSync(lintReady), outcome, "the running command's own READY report");
    await pwaitFor.waitForProgressOrTerminal(() => facts.primary, outcome, "the owner's post-publication failure");
    // The pair's own settlement (after both commands settled and the failed-only retry has run) is
    // the last gate: every fact asserted below is then already recorded.
    await S.waitFor(() => outcome.settled, { label: 'the pair to reject after both commands settled' });
    // These run BEFORE the fixture's own drain, so they observe the run itself; the drain and world
    // removal below cannot be skipped by a failing assertion here.
    assert.equal(outcome.status, 'rejected', `the pair rejects with the owner primary once both commands settled (observed ${outcome.status})`);
    assert.equal(outcome.value, facts.primary, 'the EXACT primary the owner threw is what surfaces');
    assert.ok(facts.primary, 'the owner really threw');
    assert.equal(facts.primary.code, CODE_GUARD_CLEANUP, `the owner's OWN typed primary (observed ${facts.primary.code})`);
    assert.equal(Object.isFrozen(facts.primary), true, 'the captured primary is frozen, so nothing downstream could rewrite it');
    assert.equal(facts.primaryFacts.pending, 1, 'a REAL claim was published and retained when the owner threw');
    assert.equal(facts.primaryFacts.claimOnDisk, true, 'and it really is on disk at that moment');
    assert.equal(facts.acquires.length, 2, 'the lint command borrowed cleanly; the second borrow is the one that failed');
    assert.equal(observations.length, 1, 'exactly ONE native command really ran -- the refused borrow never reached a spawn');
    assert.equal(S.openChildCount(observations), 0, 'and it is really closed: its own close event was observed');
    await pwaitFor.waitForControlDrain(controls, 'L1 lint pair failed borrow');
    assert.equal(facts.factoryCalls.length, 1, 'ONE owner for the whole pair -- no replacement manager is ever constructed');
    assert.equal(calls.removals, 1, 'the retained claim is reconciled exactly once');
    assert.equal(fs.existsSync(failedClaim), false, 'and it is gone afterwards');
    assert.equal(facts.owner.snapshotRecovery().pending.length, 0, 'the failed-only retry drained the pending failed claim');
    assert.equal(facts.retries.length, 1, 'the failed-only retry runs exactly once');
    assert.equal(facts.retries[0].aliveChildren, 0, 'every native command was already joined when cleanup ran');
    assert.equal(facts.closes.length, 1, 'and the owner is closed exactly once');
    assert.equal(facts.closes[0].aliveChildren, 0, 'after the native commands were joined');
  } finally {
    // Release every cooperative hold BEFORE awaiting anything, then join the pair and every real
    // command close -- a RED run must never leave a native command alive.
    try { controls.signal(lintRelease); } catch { /* the private world may already be gone */ }
    if (pair) await pair.catch(() => {});
    await Promise.allSettled(observations.map((observation) => observation.close));
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('acquired-lease unwind covers descriptor encoding, so a refused encode never strands the loan', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const testRelease = path.join(tmpRoot, 'pair-test-encode-release');
  let facts = null;
  let observations = [];
  let controls = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const lintStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-lint-encode', 0);
    // The keep-alive fixture is the pair's OTHER command -- the one production's OWN cancellation
    // policy targets once the refused encode aborts the pair. It is a controlled long-lived source
    // (same body exit 0) with its OWN cooperative release, so the fixture can always be drained even if
    // that cancellation never reached it. The rescue below is opened from the finally ONLY, and the
    // body's original cancellation/unwind assertions are unchanged.
    const testStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-test-encode', 0, { longLived: true, releaseFile: testRelease });
    // The FIRST borrowed descriptor cannot be encoded (a BigInt throws inside JSON.stringify), which
    // is exactly the setup step that used to sit OUTSIDE the acquire/unwind try.
    facts = pwaitFor.instrumentedLintOwner({ world, state, descriptorFault: { at: 1, value: (descriptor) => ({ ...descriptor, bad: 10n }) } });
    // A FRESH observed module: its real child (the still-running test command) is observed from the
    // moment it exists, so "this native command really closed" is an observed fact. The rescue below can
    // release the same fixture, so the close alone does NOT attribute WHICH trigger ended it.
    const injected = pwaitFor.freshLintThenTestObservingSpawn();
    observations = injected.observations;
    controls = injected.controls;
    await assert.rejects(
      injected.module.runLintThenTests({
        lintCommand: lintStub.argv,
        testCommand: testStub.argv,
        cwd: tmpRoot,
        env: killedBundle.wrapperEnv(tmpRoot, S.encodeDescriptor(world.descriptor)),
        stdio: 'pipe',
        createDelegatedBroker: facts.create,
      }),
      (error) => {
        // encodeDescriptor catches the JSON TypeError and throws its OWN fixed typed refusal.
        assert.equal(error.code, CODE_DELEGATION_PROTOCOL,
          `the shared typed protocol refusal (observed ${error.code}: ${error.message})`);
        return true;
      },
    );
    assert.ok(facts.releases.length >= 1, 'the acquired lease is still unwound through its own handle');
    assert.equal(facts.owner.held(), 0, 'no loan is stranded by the failed setup');
    assert.equal(facts.closes.length, 1, 'and the owner is still drained exactly once');
  } finally {
    // The cooperative rescue is opened ONLY here, and only AFTER the body's original cancellation/unwind
    // assertions had their chance: nothing in the body releases this fixture, so those assertions keep
    // exactly the meaning they had, and the rescue can neither run early nor be what they observed.
    try { controls.signal(testRelease); } catch { /* the private world may already be gone */ }
    await Promise.allSettled(observations.map((observation) => observation.close));
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  // Reached only when the body succeeded: every native command that really spawned is really closed (its
  // own close event was observed) and the carrier is drained. The rescue above may be what released it,
  // so this proves CLOSURE, not which trigger ended it; and the pair may legitimately abort before the
  // sibling ever spawns, so it proves closure, never a command count.
  assert.equal(S.openChildCount(observations), 0, 'every native command production spawned is really closed: its own close event was observed');
  assert.equal(controls.facts.prepared.length, observations.length,
    'every real native child of this pair was one of the carrier-prepared private fixture commands');
  await pwaitFor.waitForControlDrain(controls, 'L1 lint pair refused-encode cancellation');
});