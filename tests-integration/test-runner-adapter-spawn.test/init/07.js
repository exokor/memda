'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const withPrivate = require('../parts/02-with-private');
const pwaitFor = require('../parts/03-wait-for');
const gateProducer = require('../parts/04-gate-producer');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';
const CODE_LOGICAL_RELEASE_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';
const LOGICAL_RELEASE_MESSAGE_POOL = 'lint-parallel: logical reservation cleanup is unverified';




// The complete-pool cell must establish BOTH real native facts BEFORE either result is handed to
// runPool or its loan is released: an immediate-exit7 script racing an immediate-exit0 script would
// otherwise let the passing child's release refusal abort the failing child before its own exit, and
// scheduling would decide the oracle. The injected `runScriptImpl` calls the module's ACTUAL
// `runScript` -- so the exact returned objects keep their private provenance and public schema -- and
// holds every caller on an explicit barrier released only once BOTH real children produced results.
// No fabricated status/metadata, no sleep and no timing threshold.
test('L2 callers: lint pool keeps the unchanged complete array for a real native failure beside a refused logical release', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const records = [];
  const nativeResults = [];
  const arrivals = [];
  let facts = null;
  let observations = [];
  let pool = null;
  let outcome = null;
  let releaseBarrier = null;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const injected = pwaitFor.freshLintParallelObservingSpawn();
    observations = injected.observations;
    // The refusal is armed on the SECOND loan, so by the time it runs both worker results are already
    // stored and the abort can never discard an unassigned sibling result.
    facts = pwaitFor.instrumentedLintOwner({
      world,
      state,
      armAt: { release: 2 },
      healAtRetry: true,
      aliveChildren: () => S.openChildCount(observations),
    });
    records.push({ facts, state, dir: tmpRoot });
    facts.create({ descriptor: world.descriptor, owner: { pid: process.pid, ppid: process.ppid } });
    const scripts = [
      withPrivate.lintScriptArgv(path.join(tmpRoot, 'l2-pool-native-fail.marker'), 7),
      withPrivate.lintScriptArgv(path.join(tmpRoot, 'l2-pool-native-pass.marker'), 0),
    ];
    const runScriptImpl = async (argv, cwd, options) => {
      const result = await injected.module.runScript(argv, cwd, options);
      nativeResults.push(result);
      arrivals.push(result.status);
      if (arrivals.length >= 2) releaseBarrier();
      await barrier;
      return result;
    };
    pool = injected.module.runPool(scripts, tmpRoot, 2, {
      delegatedOwner: facts.owner,
      acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
      runScriptImpl,
    });
    outcome = pwaitFor.retainSettlement(pool);
    await S.waitFor(() => facts.refusals.length >= 1, { label: 'the ACTUAL release refusal' });
    await pool.catch(() => {});
  } finally {
    // The barrier is ALWAYS released before any join, so a partial implementation that starts only one
    // script cannot hang this file; the world is deleted only after the join and a verified drain.
    releaseBarrier?.();
    if (pool) await pool.catch(() => {});
    await Promise.allSettled(observations.map((observation) => observation.close));
    const { unverified } = pwaitFor.drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`L2 complete-pool cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((entry) => entry.dir).join(', ')}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  assert.equal(state.faultArmed, true, 'the guard fault really armed at a loan release');
  assert.equal(arrivals.length, 2, 'BOTH real native results existed before either was handed back');
  assert.deepEqual(arrivals.slice().sort((a, b) => a - b), [0, 7], 'with their own real native exit codes');
  assert.equal(nativeResults.length, 2, "the exact objects the module's own runScript produced were retained");
  assert.equal(observations.length, 2, 'both native scripts really ran');
  assert.equal(S.openChildCount(observations), 0, 'and both really closed');
  assert.equal(outcome.status, 'fulfilled',
    `a proven native failure with complete results returns the aggregate (observed ${outcome.status}: ${outcome.value && (outcome.value.code || outcome.value.message)})`);
  assert.equal(Array.isArray(outcome.value), true, 'the public complete-array API is unchanged');
  assert.equal(outcome.value.length, 2, 'the COMPLETE array is returned -- never sparse or partial');
  assert.deepEqual(outcome.value.map((result) => result.status).slice().sort((a, b) => a - b), [0, 7],
    'each script keeps its own real native status');
  for (const retained of nativeResults) {
    assert.ok(outcome.value.includes(retained),
      'the returned aggregate contains the EXACT native-provenance object the module produced, never a rebuilt copy');
  }
  assert.equal(facts.factoryCalls.length, 1, 'ONE owner serves the whole pool');
  assert.equal(facts.retries.length, 1, 'exactly one final failed-only retry');
  assert.equal(facts.retries[0].aliveChildren, 0, 'after every real child had closed');
  assert.equal(facts.closes.length, 1, 'and exactly one close');
  assert.equal(facts.closes[0].aliveChildren, 0, 'with every real child already closed');
});


test('L2 callers: lint pool maps a sticky unverified logical cleanup on otherwise-passing native work to the admission failure', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const records = [];
  let facts = null;
  let observations = [];
  let pool = null;
  let outcome = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const injected = pwaitFor.freshLintParallelObservingSpawn();
    observations = injected.observations;
    // The fault arms at the one loan's release and is NEVER healed, so the unverified cleanup really
    // persists through the final retry/close -- there is no native failure to take precedence.
    facts = pwaitFor.instrumentedLintOwner({
      world,
      state,
      armAt: { release: 1 },
      aliveChildren: () => S.openChildCount(observations),
    });
    records.push({ facts, state, dir: tmpRoot });
    facts.create({ descriptor: world.descriptor, owner: { pid: process.pid, ppid: process.ppid } });
    pool = injected.module.runPool([withPrivate.lintScriptArgv(path.join(tmpRoot, 'l2-pool-sticky.marker'), 0)], tmpRoot, 1, {
      delegatedOwner: facts.owner,
      acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
    });
    outcome = pwaitFor.retainSettlement(pool);
    await S.waitFor(() => facts.refusals.length >= 1, { label: 'the ACTUAL first-loan release refusal' });
    await pool.catch(() => {});
  } finally {
    if (pool) await pool.catch(() => {});
    await Promise.allSettled(observations.map((observation) => observation.close));
    const { unverified } = pwaitFor.drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`L2 pool cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((entry) => entry.dir).join(', ')}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  assert.equal(state.faultArmed, true, 'the guard fault really armed at the release');
  assert.equal(observations.length, 1, 'the passing native script really ran');
  assert.equal(observations[0].exitCode, 0, 'and really exited 0 -- there is no native failure to prefer');
  assert.equal(S.openChildCount(observations), 0, 'and it really closed');
  assert.equal(outcome.status, 'rejected',
    `unverified logical cleanup must never become a green pool (observed ${outcome.status})`);
  assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
    `the fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
  assert.equal(outcome.value && outcome.value.message, LOGICAL_RELEASE_MESSAGE_POOL, 'ONE fixed, detail-free message');
  assert.equal(outcome.value && outcome.value.cause, undefined, 'the raw secondary cleanup value stays private');
  assert.equal(S.isAdmissionError(outcome.value), true, 'this is an admission failure');
  assert.equal(S.ADMISSION_EXIT_CODE, 3, 'and the shared admission exit code is 3');
});


test('L2 callers: lint pair preserves an exact start primary when a loan release refuses under a CLEAN guard proof', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const records = [];
  let facts = null;
  try {
    const frozen = Object.freeze(Object.assign(new Error('start refused under a clean guard'), { code: 'TEST_L2_CLEAN_GUARD_PRIMARY' }));
    const dir = path.join(tmpRoot, 'l2-clean-guard-primary');
    const state = { pending: false, healed: false, faultArmed: false };
    const world = killedBundle.wrapperWorld(dir, { slots: [0, 1] });
    facts = pwaitFor.instrumentedLintOwner({ world, state });
    records.push({ facts, state, dir });
    facts.create({ descriptor: world.descriptor, owner: { pid: process.pid, ppid: process.ppid } });
    // A release that genuinely answers `false` WITHOUT dirtying the guard proof, so the live snapshot
    // the caller reads is positively clean: nothing but the operation primary may decide the outcome.
    const refusal = { returned: null, calls: 0 };
    const wrappedAcquire = facts.owner.acquire;
    facts.owner.acquire = async (options) => {
      const held = await wrappedAcquire(options);
      const origin = held.release;
      held.release = () => {
        refusal.calls += 1;
        if (refusal.calls === 1) { refusal.returned = false; return false; }
        return origin();
      };
      return held;
    };
    let caught = null;
    let startRan = false;
    try {
      await S.runCommand([process.execPath, '-e', '0'], {
        cwd: dir,
        env: {},
        start: async () => { startRan = true; throw frozen; },
        broker: null,
        inherited: world.descriptor,
        phase: 'l2-clean-guard',
        signal: undefined,
        registry: null,
        owner: facts.owner,
      });
    } catch (error) { caught = error; }
    assert.equal(startRan, true, 'the start hook really ran');
    assert.equal(refusal.returned, false, 'and the SAME release handle really answered with the literal false');
    assert.equal(state.pending, false, 'while the guard proof stayed clean -- no fault was armed');
    assert.equal(caught, frozen,
      `the EXACT operation primary survives a clean-guard refusal (observed ${caught && (caught.code || caught.message)})`);
  } finally {
    const { unverified } = pwaitFor.drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`L2 clean-guard cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((entry) => entry.dir).join(', ')}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('L2 callers: root physical pool keeps its legacy cleanup outcome even when a real child exited 7', async (t) => {
  for (const mode of ['false', 'throw']) {
    await t.test(mode === 'throw' ? 'raw physical release throws an exact frozen sentinel' : 'raw physical release returns literal false', async () => {
      const tmpRoot = killedBundle.makeTmpDir();
      const sentinel = Object.freeze(Object.assign(new Error('physical release refused'), { code: 'TEST_L2_ROOT_SENTINEL' }));
      const origins = [];
      let broker = null;
      let observations = [];
      let pool = null;
      let outcome = null;
      let bodyError = null;
      try {
        broker = new S.HostSlotBroker({
          dir: path.join(tmpRoot, 'slots'),
          capacity: 2,
          owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: `l2-root-pool-${mode}` },
          ...gateProducer.alwaysIdleBrokerOptions(),
        });
        const injected = pwaitFor.freshLintParallelObservingSpawn();
        observations = injected.observations;
        const realAcquire = broker.acquire.bind(broker);
        const acquireLease = async (options) => {
          const held = await realAcquire(options);
          origins.push(held.release.bind(held));
          gateProducer.wrapPhysicalHandleFault(held, mode, sentinel);
          return held;
        };
        pool = injected.module.runPool([[process.execPath, '-e', 'process.exitCode = 7;']], tmpRoot, 1, { acquireLease });
        outcome = pwaitFor.retainSettlement(pool);
        await pool.catch(() => {});
      } catch (error) {
        bodyError = error;
      } finally {
        if (pool) await pool.catch(() => {});
        await Promise.allSettled(observations.map((observation) => observation.close));
        gateProducer.releaseOriginHandles(origins);
        gateProducer.assertPrivateWorldDrained(broker, 'L2 root-pool cleanup', tmpRoot);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
      if (bodyError) throw bodyError;
      // NATIVE facts first: the child really ran and really reached its own terminal state.
      assert.equal(observations.length, 1, 'exactly ONE real native child ran');
      assert.equal(observations[0].exitCode, 7, 'and it really exited 7');
      assert.equal(observations[0].closed, true, 'with its real close joined');
      // The ROOT path keeps its legacy ordinary cleanup outcome, even though the child really failed.
      assert.equal(outcome.status, 'rejected',
        `a raw physical cleanup failure keeps its legacy rejection, never a fulfilled native array (observed ${outcome.status})`);
      if (mode === 'throw') {
        assert.equal(outcome.value, sentinel,
          'the EXACT frozen physical release sentinel is rethrown instead of the native result');
      } else {
        assert.equal(outcome.value && outcome.value.message, 'lint-parallel: failed to release script reservation',
          'the legacy ordinary cleanup Error');
        assert.equal(outcome.value && outcome.value.code, undefined, 'with no typed/admission code attached');
      }
    });
  }
});


test('L2 callers: root physical runCommand keeps its legacy cleanup outcome even when a real child exited 7', async (t) => {
  for (const mode of ['false', 'throw']) {
    await t.test(mode === 'throw' ? 'raw physical release throws an exact frozen sentinel' : 'raw physical release returns literal false', async () => {
      const tmpRoot = killedBundle.makeTmpDir();
      const sentinel = Object.freeze(Object.assign(new Error('physical release refused'), { code: 'TEST_L2_ROOT_SENTINEL' }));
      const origins = [];
      let broker = null;
      let observations = [];
      let outcome = null;
      let bodyError = null;
      try {
        broker = new S.HostSlotBroker({
          dir: path.join(tmpRoot, 'slots'),
          capacity: 2,
          owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: `l2-root-runcommand-${mode}` },
          ...gateProducer.alwaysIdleBrokerOptions(),
        });
        const injected = pwaitFor.freshLintThenTestObservingSpawn();
        observations = injected.observations;
        const realAcquire = broker.acquire.bind(broker);
        broker.acquire = async (options) => {
          const held = await realAcquire(options);
          origins.push(held.release.bind(held));
          gateProducer.wrapPhysicalHandleFault(held, mode, sentinel);
          return held;
        };
        const promise = injected.module.runCommand([process.execPath, '-e', 'process.exitCode = 7;'], {
          cwd: tmpRoot,
          env: {},
          // The exported spawnTracked on an ACTUAL tiny child: real exit, real close, real provenance.
          start: (command, startOptions) => injected.module.spawnTracked(command, { ...startOptions, captured: true }),
          broker,
          phase: `l2-root-runcommand-${mode}`,
          signal: undefined,
          registry: null,
          owner: null,
        });
        outcome = pwaitFor.retainSettlement(promise);
        await promise.catch(() => {});
      } catch (error) {
        bodyError = error;
      } finally {
        await Promise.allSettled(observations.map((observation) => observation.close));
        gateProducer.releaseOriginHandles(origins);
        gateProducer.assertPrivateWorldDrained(broker, 'L2 root-runCommand cleanup', tmpRoot);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
      if (bodyError) throw bodyError;
      assert.equal(observations.length, 1, 'exactly ONE real native child ran');
      assert.equal(observations[0].exitCode, 7, 'and it really exited 7');
      assert.equal(observations[0].closed, true, 'with its real close joined');
      assert.equal(outcome.status, 'rejected',
        `the standalone root helper keeps its legacy ordinary rejection (observed ${outcome.status})`);
      if (mode === 'throw') {
        assert.equal(outcome.value, sentinel, 'the EXACT frozen sentinel is rethrown');
      } else {
        assert.equal(outcome.value && outcome.value.message, 'lint-then-test: failed to release opaque command reservation',
          'the legacy ordinary cleanup Error');
        assert.equal(outcome.value && outcome.value.code, undefined, 'with no typed/admission code attached');
      }
    });
  }
});


test('L2 callers: root physical pair keeps its legacy cleanup outcome even when a real child exited 7', async (t) => {
  for (const mode of ['false', 'throw']) {
    await t.test(mode === 'throw' ? 'raw physical release throws an exact frozen sentinel' : 'raw physical release returns literal false', async () => {
      const tmpRoot = killedBundle.makeTmpDir();
      const sentinel = Object.freeze(Object.assign(new Error('physical release refused'), { code: 'TEST_L2_ROOT_SENTINEL' }));
      const origins = [];
      let broker = null;
      let observations = [];
      let entry = null;
      let outcome = null;
      let bodyError = null;
      try {
        // An explicitly injected PRIVATE HostSlotBroker: the `broker` option ignores any ambient
        // inherited descriptor, and the idle seam lets BOTH real children finish on a loaded host.
        broker = new S.HostSlotBroker({
          dir: path.join(tmpRoot, 'slots'),
          capacity: 2,
          owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: `l2-root-pair-${mode}` },
          ...gateProducer.alwaysIdleBrokerOptions(),
        });
        const injected = pwaitFor.freshLintThenTestObservingSpawn();
        observations = injected.observations;
        const realAcquire = broker.acquire.bind(broker);
        broker.acquire = async (options) => {
          const held = await realAcquire(options);
          origins.push(held.release.bind(held));
          gateProducer.wrapPhysicalHandleFault(held, options.phase.endsWith(':lint') ? mode : null, sentinel);
          return held;
        };
        entry = injected.module.runLintThenTests({
          lintCommand: [process.execPath, '-e', 'process.exitCode = 7;'],
          testCommand: [process.execPath, '-e', 'process.exitCode = 0;'],
          cwd: tmpRoot,
          env: {},
          stdio: 'pipe',
          broker,
          phase: `l2-root-pair-${mode}`,
        });
        outcome = pwaitFor.retainSettlement(entry);
        await entry.catch(() => {});
      } catch (error) {
        bodyError = error;
      } finally {
        if (entry) await entry.catch(() => {});
        await Promise.allSettled(observations.map((observation) => observation.close));
        gateProducer.releaseOriginHandles(origins);
        gateProducer.assertPrivateWorldDrained(broker, 'L2 root-pair cleanup', tmpRoot);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
      if (bodyError) throw bodyError;
      assert.equal(observations.length, 2, 'both real native commands ran');
      assert.equal(S.openChildCount(observations), 0, 'and both real closes were joined');
      assert.equal(observations[0].exitCode, 7, 'the first command really exited 7');
      assert.equal(observations[1].closed, true, 'the sibling result reflects its actual native close, including legitimate cancellation');
      assert.equal(outcome.status, 'rejected',
        `a ROOT physical pair keeps its legacy ordinary rejection, never a fulfilled native aggregate (observed ${outcome.status})`);
      if (mode === 'throw') {
        assert.equal(outcome.value, sentinel, 'the EXACT frozen sentinel is rethrown');
      } else {
        assert.equal(outcome.value && outcome.value.message, 'lint-then-test: failed to release opaque command reservation',
          'the legacy ordinary cleanup Error');
        assert.equal(outcome.value && outcome.value.code, undefined, 'with no typed/admission code attached');
      }
    });
  }
});


test('L2 callers: a pair logical cleanup refusal cancels an ALREADY-RUNNING sibling before its own GO', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const records = [];
  const failingPid = path.join(tmpRoot, 'l2-cancel-failing-pid.json');
  const failingReady = path.join(tmpRoot, 'l2-cancel-failing-ready.json');
  const failingGo = path.join(tmpRoot, 'l2-cancel-failing-go');
  const failingSigterm = path.join(tmpRoot, 'l2-cancel-failing-sigterm');
  const siblingPid = path.join(tmpRoot, 'l2-cancel-sibling-pid.json');
  const siblingReady = path.join(tmpRoot, 'l2-cancel-sibling-ready.json');
  const siblingGo = path.join(tmpRoot, 'l2-cancel-sibling-go');
  const siblingSigterm = path.join(tmpRoot, 'l2-cancel-sibling-sigterm');
  const goFiles = [failingGo, siblingGo];
  let facts = null;
  let observations = [];
  let controls = null;
  let entry = null;
  let outcome = null;
  let bodyError = null;
  try {
    // TWO slots: both commands are genuinely RUNNING before the refusal, so this is not a queued-sibling
    // exemption. Both children own cooperative READY/GO controls; neither is released before READY.
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const injected = pwaitFor.freshLintThenTestObservingSpawn();
    observations = injected.observations;
    controls = injected.controls;
    facts = pwaitFor.instrumentedLintOwner({ world, state, armAt: { release: 1 }, aliveChildren: () => S.openChildCount(observations) });
    records.push({ facts, state, dir: tmpRoot });
    const failing = pwaitFor.nativeOrderingArgv({ pidFile: failingPid, readyFile: failingReady, exitCode: 7, sigtermFile: failingSigterm, releaseFile: failingGo });
    const sibling = pwaitFor.nativeOrderingArgv({ pidFile: siblingPid, readyFile: siblingReady, exitCode: 0, sigtermFile: siblingSigterm, releaseFile: siblingGo });
    entry = injected.module.runLintThenTests({
      lintCommand: failing,
      testCommand: sibling,
      cwd: tmpRoot,
      env: killedBundle.wrapperEnv(tmpRoot, S.encodeDescriptor(world.descriptor)),
      stdio: 'pipe',
      createDelegatedBroker: facts.create,
    });
    outcome = pwaitFor.retainSettlement(entry);
    await S.waitFor(() => observations.length === 2, { label: 'both real commands to be spawned' });
    await S.waitFor(() => fs.existsSync(failingReady) && fs.existsSync(siblingReady),
      { label: 'both cooperative children to report READY on their own' });
    assert.equal(fs.existsSync(siblingGo), false, 'the sibling has never been released');
    // Only now is the failing command permitted to reach its own real exit 7; the sibling keeps running.
    controls.signal(failingGo);
    await S.waitFor(() => facts.refusals.length >= 1, { label: 'the ACTUAL logical release refusal' });
    // The PRESERVED policy cancels an already-running sibling promptly, BEFORE any join and before the
    // driver ever opens that sibling's GO. A queued-only exemption would leave this unmet.
    await pwaitFor.waitForProgressOrTerminal(
      () => fs.existsSync(siblingSigterm) || S.openChildCount(observations) === 0,
      outcome,
      'the preserved cancellation policy to reach the ALREADY-RUNNING sibling before its GO',
    );
    assert.equal(fs.existsSync(siblingGo), false,
      'the sibling was cancelled natively while its GO was still closed');
  } catch (error) {
    bodyError = error;
  } finally {
    // Open EVERY cooperative control first (rescuing any wait), then join the pair and every real close,
    // then positively drain the owner before the world may be deleted.
    for (const goFile of goFiles) { try { controls.signal(goFile); } catch { /* world may be gone */ } }
    if (entry) await entry.catch(() => {});
    await Promise.allSettled(observations.map((observation) => observation.close));
    const { unverified } = pwaitFor.drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`L2 running-sibling cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((record) => record.dir).join(', ')}${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (bodyError) throw bodyError;
  assert.equal(outcome.settled, true, 'the pair settled with the sibling cancellation joined');
  assert.equal(S.openChildCount(observations), 0, 'and every real child close resolved');
  await pwaitFor.waitForControlDrain(controls, 'L2 already-running sibling cancellation');
});


// ===========================================================================
// L1 adapter logical-owner finalization.
//
// The adapter is the ONE construction site of runProjectTestFiles' delegated owner
// (`createDelegatedBroker`) and the ONE place the launcher's SYNCHRONOUS `finalizeSuite`
// callback is supplied -- and only for an INHERITED delegated owner. These cases drive the
// REAL runProjectTestFiles against a private inherited V2 authority world and a private broker
// dir: resolveBrokerContext performs a real `ps`, a real broker-context registration and a real
// ChildProcessRegistry write, so -- like the wrapper cases above -- they belong to the 300 s
// integration tier. Every workload child is a CONTROLLED in-process EventEmitter settled by a
// real signal (never a real native process), and every private world is removed only after the
// owners it produced proved closure.
//
// All guard/proof machinery is the EXISTING reviewed scaffolding in this file
// (instrumentedLintOwner / lintGuard / proofGuard / faultProperty / claimCountingFs); nothing
// here invents owner state, a canonical claim or a primary error.
// ===========================================================================

S.MiB = 1024 * 1024;
{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; }
S.quarantineLib = require('../../../tools/quarantine-lib');
// The ONE fixed suite-level reason/code the logical-owner boundary reports
// (tools/test-process-launcher.js: markSuiteFinalizationUnverified / suiteFinalizationEvidence).



S.CLEAN_TAP = [
  'TAP version 13', 'ok 1 - a', 'ok 2 - b', '1..2',
  '# tests 2', '# suites 0', '# pass 2', '# fail 0',
  '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 5.0', '',
].join('\n');

// A native FAIL cell needs BOTH one `not ok` AND a controlled nonzero exit: FAILING_TAP alone
// with a 0 exit would not prove the native exit fact is preserved.
S.FAILING_TAP = [
  'TAP version 13', 'not ok 1 - a', 'ok 2 - b', '1..2',
  '# tests 2', '# suites 0', '# pass 1', '# fail 1',
  '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 5.0', '',
].join('\n');


// LITERAL existing relative module paths: this workspace loader resolves the SAME modules this
// file already requires, so it adds no new dynamic require site and needs no generic path API.
S.ADAPTER_MODULE_PATH = S.__require.resolve('../tools/test-runner-adapter');
S.DELEGATION_MODULE_PATH = S.__require.resolve('../tools/test-slot-delegation');


// Style: an unusable inherited authority refuses BEFORE the factory is invoked, and it never
// degrades into a root/serial host claim. Two finite variants: one refused at the DECODE stage (an
// unsupported declared version) and one that is a SHAPE-VALID V2 authority whose ACTUAL on-disk owner
// stamp is incompatible -- a bad stamp is not absence, so only the shared LIVE validation can refuse
// it, and a fallback root claim would be the silent degradation this pins.
test('L1 adapter: an unusable inherited authority is refused before the delegated factory and claims no workload', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const worlds = [];
  try {
    for (const label of ['unsupported-declared-version', 'incompatible-actual-owner-stamp']) {
      const caseRoot = path.join(tmpRoot, label);
      const world = gateProducer.adapterWorld(caseRoot, { files: { 'pass.test.js': "require('node:test')('passes', () => {});\n" } });
      const paths = gateProducer.adapterPaths(caseRoot);
      let reservation = JSON.stringify(world.descriptor);
      if (label === 'unsupported-declared-version') {
        // DECODE-SHAPE refusal: the authority is descriptor-shaped apart from its declared version, so
        // only the declared-version rule can refuse it.
        reservation = JSON.stringify({ ...world.descriptor, version: S.VERSION + 7 });
        assert.throws(() => S.decodeDescriptor(reservation), (error) => error.code === CODE_DELEGATION_PROTOCOL,
          `${label}: the wire value is refused at the DECODE stage`);
      } else {
        // LIVE-VALIDATE refusal: the DECLARED identity is tampered with consistently (issuer and every
        // declared slot owner agree), so `validateDescriptorShape` is satisfied, while the on-disk
        // owner.json stamps keep their original value. Proof that this variant cannot be a decode
        // refusal: the SAME wire value decodes cleanly.
        const declaredOwner = { ...world.record, delegationNonce: 'c'.repeat(32) };
        const tampered = {
          ...world.descriptor,
          root: {
            ...world.descriptor.root,
            issuer: declaredOwner,
            slots: world.descriptor.root.slots.map((slotEntry) => ({ ...slotEntry, owner: declaredOwner })),
          },
        };
        reservation = JSON.stringify(tampered);
        assert.doesNotThrow(() => S.decodeDescriptor(reservation),
          `${label}: this variant is shape-valid V2, so only LIVE validation can refuse it`);
      }

      const fixture = gateProducer.adapterOwnerFixture({ world, state: { pending: false, healed: false, faultArmed: false } });
      const factory = gateProducer.makeControlledChildFactory();
      const { runProjectTestFiles, entries: captures } = gateProducer.loadAdapterWithCapturedOwner();
      const started = gateProducer.startAdapterRun(runProjectTestFiles, {
        project: 'ctm',
        projectRoot: world.project,
        repoRoot: world.project,
        files: ['tests/pass.test.js'],
        concurrency: 1,
        noCache: true,
        runRoot: paths.runRoot,
        resultPath: paths.resultPath,
        timingsPath: paths.timingsPath,
        flakyLedgerPath: paths.flakyLedgerPath,
        streaksPath: paths.streaksPath,
        groupConfigPath: paths.groupConfigPath,
        quarantinePath: paths.quarantinePath,
        tree: 'a'.repeat(40),
        quiet: true,
        baseEnv: gateProducer.adapterBaseEnv({ reservation, brokerDir: paths.brokerDir }),
        createDelegatedBroker: fixture.create,
        spawnImpl: factory.spawnImpl,
      });
      worlds.push({ dir: caseRoot, run: started.run, factory, entries: () => gateProducer.adapterEntryRecords({ entries: fixture.entries, captures }) });

      let error = null;
      try { await started.run; } catch (caught) { error = caught; }
      assert.ok(error, `${label}: the run must refuse`);
      assert.equal(factory.facts.labels.length, 0, `${label}: no workload child may be spawned`);
      assert.deepEqual(fixture.facts.factoryCalls, [], `${label}: the delegated factory is never invoked`);
      // No root/serial fallback: a fallback would have published a numbered physical claim.
      const claims = fs.existsSync(paths.brokerDir) ? fs.readdirSync(paths.brokerDir).filter((entry) => /^\d+$/.test(entry)) : [];
      assert.deepEqual(claims, [], `${label}: an unusable inheritance never falls back to a root claim`);
      if (label === 'unsupported-declared-version') {
        assert.equal(error.code, CODE_DELEGATION_PROTOCOL, `${label}: the fixed typed protocol refusal (observed ${error.code})`);
      } else {
        assert.equal(error.message, 'nested slot reservation owner is unavailable',
          `${label}: the SHARED live owner-stamp refusal (observed ${error.code} / ${error.message})`);
      }
      assert.equal(fs.existsSync(path.join(world.dir, '0', 'owner.json')), true, `${label}: the private world is untouched (control)`);
    }
  } finally {
    await gateProducer.cleanupAdapterWorlds(tmpRoot, worlds);
  }
});


// The owner is retained immediately after the factory returns and finalized by the adapter's own
// fallback when the launcher was never entered (world 1), and by the launcher's ONE common boundary
// -- after every controlled sibling really closed -- when a REAL post-publication acquisition failure
// occurred (world 2).
test('L1 adapter: the retained owner finalizes after exceptional setup or a rejected acquisition', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const worlds = [];
  try {
    // --- World 1: exceptional setup AFTER the factory returned, BEFORE the launcher ran.
    {
      const caseRoot = path.join(tmpRoot, 'exceptional-setup');
      const world = gateProducer.adapterWorld(caseRoot, { files: { 'pass.test.js': "require('node:test')('passes', () => {});\n" } });
      const paths = gateProducer.adapterPaths(caseRoot);
      const state = { pending: false, healed: false, faultArmed: false };
      const fixture = gateProducer.adapterOwnerFixture({ world, state });
      const factory = gateProducer.makeControlledChildFactory();
      const { runProjectTestFiles, entries: captures } = gateProducer.loadAdapterWithCapturedOwner();
      const frozen = Object.freeze(Object.assign(new Error('frozen adapter setup primary'), { code: 'L1_FROZEN_ADAPTER_SETUP' }));
      const savedWrite = process.stdout.write;
      let thrown = 0;
      // The adapter's FIRST unconditional post-factory write is its `[adapter] concurrency=...` line.
      // The sink RESTORES the real method synchronously BEFORE it throws, so this instrumentation can
      // never capture the node:test reporter across an await.
      process.stdout.write = (chunk, ...rest) => {
        if (String(chunk).startsWith('[adapter] concurrency=')) {
          process.stdout.write = savedWrite;
          thrown += 1;
          throw frozen;
        }
        return savedWrite.call(process.stdout, chunk, ...rest);
      };
      const started = gateProducer.startAdapterRun(runProjectTestFiles, {
        project: 'ctm',
        projectRoot: world.project,
        repoRoot: world.project,
        files: ['tests/pass.test.js'],
        concurrency: 1,
        noCache: true,
        runRoot: paths.runRoot,
        resultPath: paths.resultPath,
        timingsPath: paths.timingsPath,
        flakyLedgerPath: paths.flakyLedgerPath,
        streaksPath: paths.streaksPath,
        groupConfigPath: paths.groupConfigPath,
        quarantinePath: paths.quarantinePath,
        tree: 'a'.repeat(40),
        quiet: true,
        baseEnv: gateProducer.adapterBaseEnv({ reservation: JSON.stringify(world.descriptor), brokerDir: paths.brokerDir }),
        createDelegatedBroker: fixture.create,
        spawnImpl: factory.spawnImpl,
      });
      worlds.push({ dir: caseRoot, run: started.run, factory, entries: () => gateProducer.adapterEntryRecords({ entries: fixture.entries, captures }), guardState: state });

      let error = null;
      try { await started.run; } catch (caught) { error = caught; } finally { process.stdout.write = savedWrite; }
      assert.equal(thrown, 1, 'the instrumented sink really fired exactly once');
      assert.equal(error, frozen, 'the EXACT frozen primary identity is preserved');
      assert.equal(factory.facts.labels.length, 0, 'the launcher was never entered, so no controlled child exists');
      assert.equal(fixture.facts.factoryCalls.length, 1, 'the factory is invoked exactly once');
      assert.equal(fixture.facts.owners.length, 1, 'and produces exactly ONE owner');
      assert.equal(fixture.facts.retries.length, 1, 'the adapter fallback runs the failed-only retry exactly once');
      assert.equal(fixture.facts.closes.length, 1, 'and closes the retained owner exactly once');
      assert.equal(fixture.facts.closes[0].aliveChildren, 0, 'with no launcher task still running');
    }

    // --- World 2: a REAL post-publication acquisition failure, produced by the EXISTING reviewed
    // lintGuard gate/fault mechanism: the second guarded callback answers BUSY until the running
    // sibling proves it is really up, then publishes its canonical claim and only AFTERWARDS becomes
    // unprovable -- so the ACTUAL owner throws its own typed primary with that claim retained.
    {
      const caseRoot = path.join(tmpRoot, 'rejected-acquisition');
      let openChildrenAtPrimary = null;
      const world = gateProducer.adapterWorld(caseRoot, {
        slots: [0, 1],
        memoryBytes: 512 * S.MiB,
        files: {
          'a-sibling.test.js': "require('node:test')('sibling', () => {});\n",
          'b-rejected.test.js': "require('node:test')('rejected', () => {});\n",
        },
      });
      const paths = gateProducer.adapterPaths(caseRoot);
      const state = { pending: false, healed: false, faultArmed: false, gateOnCall: 2, faultOnCall: 2 };
      const failedClaim = S.markerPath(world.dir, world.record, 1);
      const { shim, calls } = killedBundle.claimCountingFs(path.dirname(failedClaim), { path: failedClaim, armed: false });
      const readyMarker = path.join(caseRoot, 'sibling-ready.json');
      const factory = gateProducer.makeControlledChildFactory({
        holdFor: () => true,
        // The controlled sibling writes its own READY report the moment it really starts and is held.
        onSpawn: (label) => { if (!fs.existsSync(readyMarker)) fs.writeFileSync(readyMarker, label); },
      });
      const fixture = gateProducer.adapterOwnerFixture({
        world, state, fsImpl: shim, readyMarker, markerDir: failedClaim, healAtRetry: true,
        openChildren: () => factory.openLabels().length,
      });
      const { runProjectTestFiles, entries: captures } = gateProducer.loadAdapterWithCapturedOwner();
      const started = gateProducer.startAdapterRun(runProjectTestFiles, {
        project: 'ctm',
        projectRoot: world.project,
        repoRoot: world.project,
        files: ['tests/a-sibling.test.js', 'tests/b-rejected.test.js'],
        concurrency: 2,
        noCache: true,
        runRoot: paths.runRoot,
        resultPath: paths.resultPath,
        timingsPath: paths.timingsPath,
        flakyLedgerPath: paths.flakyLedgerPath,
        streaksPath: paths.streaksPath,
        groupConfigPath: paths.groupConfigPath,
        quarantinePath: paths.quarantinePath,
        tree: 'a'.repeat(40),
        quiet: true,
        baseEnv: gateProducer.adapterBaseEnv({ reservation: JSON.stringify(world.descriptor), brokerDir: paths.brokerDir }),
        createDelegatedBroker: (options) => {
          const owner = fixture.create(options);
          const realAcquire = owner.acquire.bind(owner);
          // The sibling-open count is recorded AT THE MOMENT the ACTUAL owner's primary
          // escapes -- before that SAME error is rethrown UNCHANGED to the launcher, whose
          // cancellation may already be closing the child. A later poll would be a race, not evidence.
          owner.acquire = async (...args) => {
            try {
              return await realAcquire(...args);
            } catch (error) {
              if (openChildrenAtPrimary === null && error === fixture.facts.primary) {
                openChildrenAtPrimary = factory.openLabels().length;
              }
              throw error;
            }
          };
          return owner;
        },
        spawnImpl: factory.spawnImpl,
      });
      const settlement = pwaitFor.retainSettlement(started.run);
      worlds.push({ dir: caseRoot, run: started.run, factory, entries: () => gateProducer.adapterEntryRecords({ entries: fixture.entries, captures }), guardState: state });

      // Stages, in order: an INDEPENDENTLY reachable controlled child start first, then the ownership
      // assertion, then the owner's own primary, then the run's settlement. An unwired source
      // therefore fails CAUSALLY at the ownership assertion instead of waiting on an unreachable
      // fixture, and the finally always drains what exists.
      await pwaitFor.waitForProgressOrTerminal(() => factory.facts.labels.length > 0, settlement,
        "the controlled sibling's own child start");
      assert.equal(fixture.facts.factoryCalls.length, 1, 'the factory is invoked exactly once');
      assert.equal(fixture.facts.owners.length, 1, 'and produces exactly ONE owner for the whole suite');
      await pwaitFor.waitForProgressOrTerminal(() => fixture.facts.primary, settlement, "the owner's post-publication failure");
      // The hold is released as soon as the primary was observed, BEFORE the run is awaited.
      factory.release(() => true);
      await pwaitFor.waitForProgressOrTerminal(() => settlement.settled, settlement, 'the run to settle after joining the sibling');

      assert.equal(settlement.status, 'rejected', 'a rejected acquisition rejects the run');
      assert.equal(settlement.value, fixture.facts.primary, 'the EXACT primary the owner threw is what surfaces');
      assert.equal(fixture.facts.primary.code, CODE_GUARD_CLEANUP,
        `the owner's OWN typed primary (observed ${fixture.facts.primary.code})`);
      assert.equal(Object.isFrozen(fixture.facts.primary), true, 'the captured primary is frozen, so nothing downstream could rewrite it');
      assert.equal(fixture.facts.primaryFacts.pending, 1, 'a REAL claim was published and retained when the owner threw');
      assert.equal(fixture.facts.primaryFacts.claimOnDisk, true, 'and it really is on disk at that moment');
      assert.ok(openChildrenAtPrimary !== null && openChildrenAtPrimary >= 1,
        `the controlled sibling was still running at the exact moment that acquisition threw (observed ${openChildrenAtPrimary})`);
      assert.equal(fixture.facts.acquires.length, 2, 'the sibling borrowed cleanly; the second borrow is the one that failed');
      assert.equal(calls.removals, 1, 'the retained claim is reconciled exactly once');
      assert.equal(fs.existsSync(failedClaim), false, 'and it is gone afterwards');
      assert.equal(fixture.facts.retries.length, 1, 'the failed-only retry runs exactly once');
      assert.equal(fixture.facts.retries[0].aliveChildren, 0, 'with every controlled child already closed');
      assert.equal(fixture.facts.closes.length, 1, 'and exactly one close');
      assert.equal(fixture.facts.closes[0].aliveChildren, 0, 'also with every controlled child already closed');
      // The sibling's successful loan is RETAINED, so the owner's real close refuses for
      // `active-loans` -- which is no longer an accepted closure proof, just an unverified finalization
      // on top of the exact primary this world is actually about. Production is never required (or
      // allowed) to release that untouched loan to make the close succeed.
      assert.equal(fixture.facts.owner.snapshotRecovery().pending.length, 0, 'the failed-only retry drained the pending failed claim');
      assert.equal(fixture.facts.owner.snapshotRecovery().guardPending, false, 'and left no uncertainty behind');
      assert.equal(fixture.facts.owner.held() >= 1, true,
        'the untouched successful sibling loan is still held after the finalization attempt');
    }
  } finally {
    await gateProducer.cleanupAdapterWorlds(tmpRoot, worlds);
  }
});