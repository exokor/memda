'use strict';
// @test-inputs: ../lib/landing/merge-first.js ../lib/landing/fence-advance.js ../lib/landing/fence-status.js ../lib/landing/verifier-hold-probe.js ../lib/landing/chained-plan-base.js ../lib/landing/gate.js
//
// Regression — OVERLAPPING post-merge verifies. Two verifies of main
// can run at once, both starting from V = `refs/landing/validated/main` = 111111111111:
//
//   run A gated tip 222222222222, PASS, its CAS 1111 -> 2222 succeeded (`advanced: true`);
//   run B gated tip 333333333333 (a DESCENDANT of 2222), PASS later, `advanced: false`,
//   `previous: 1111...`.
//
// Left unserialized, `fence-state.json` can end up saying `validated: 111111111111, tip: 3333..., lastVerdict: PASS`
// while the ref is 2222 — the state file goes BACKWARDS and a verified PASS on a descendant of V is DROPPED. The
// metric rows' `admitted` lists can also name jobs whose landed commit is not in the verified tip.
//
// Three root causes, one fix each (the first two live in `lib/landing/fence-advance.js`, lifted out of
// `merge-first.js` which sits at its 1500-line cap):
//
//   - `advanceValidated` CASed on the V read when the run STARTED; a lost CAS returned `advanced:false`
//       with no re-check, dropping the PASS. The fix re-reads the LIVE V on a loss and retries from it
//       (bounded by `ADVANCE_ATTEMPTS`), and never moves the fence to a non-descendant of the live V.
//   - every writer passed `validated: due.validated` (the stale start-time V), so a run that wrote after
//       another had moved V recorded an OLDER V than the ref. The fix reads the live ref immediately
//       before writing, in ONE helper (`observeFence`), so the state file can never name a V the ref has
//       moved past — and a superseded run records the superseding V, never its own stale tip.
//   - `verifier.admitted` was cleared wholesale at the end of a run, so a job admitted WHILE the run was
//       in flight was attributed to a tip that does not contain it and then lost. The fix partitions it
//       against the verified tip: the contained jobs are reported, the rest stay PENDING for the next run.
//
// The worlds are scratch repositories (`tests/helpers/landing-world.js`) with `gate.runGate` STUBBED for the
// life of each case (the seam `tests/landing-verifier-hold-probe.test.js` uses), so nothing here spawns this
// repository's gate and a "gate run" is a counted call. `LAND_FIRST=0` pins the legacy shape a gating test
// asserts.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const fenceAdvance = require('../lib/landing/fence-advance');
const fenceStatus = require('../lib/landing/fence-status');
const failureIdentity = require('../lib/landing/failure-identity');
const gate = require('../lib/landing/gate');

const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];
const K1 = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/one.test.js` });

const {
  mkWorld, advanceTarget, makeBranch, runOk, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

const SAVED_LAND_FIRST = Object.prototype.hasOwnProperty.call(process.env, 'LAND_FIRST') ? process.env.LAND_FIRST : null;
before(() => { process.env.LAND_FIRST = '0'; });
after(() => {
  if (SAVED_LAND_FIRST === null) delete process.env.LAND_FIRST;
  else process.env.LAND_FIRST = SAVED_LAND_FIRST;
});

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- the fixture world ----------------------------------------------------------------------------

function ctxFor(world) {
  const root = path.join(world.repo, '.git', 'landing');
  fs.mkdirSync(root, { recursive: true });
  return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
}

// mn: one commit ON TOP of the current target — the other run's advance, or this run's tip.
function advance(world, name) {
  return advanceTarget(world, name, `${name}\n`, `main: ${name}`);
}

function setValidated(world, sha) {
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', sha]);
}

function setMain(world, sha) {
  runOk(world.repo, ['update-ref', 'refs/heads/main', sha]);
}

function validatedTip(world) {
  try {
    return runOk(world.repo, ['rev-parse', 'refs/landing/validated/main']).trim();
  } catch (error) {
    /* expected: the fence was never created in this world */
    return null;
  }
}

function readFence(world) {
  return fenceStatus.readFenceState(ctxFor(world).root);
}

function verifyRows(world) {
  return metricLines(world).filter((row) => row.event === 'verify');
}

function stubGate(t, runGate) {
  const saved = gate.runGate;
  t.after(() => { gate.runGate = saved; });
  gate.runGate = runGate;
}

function passingGate(gateCtx) {
  fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
  return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
}

// ONE verifier tick, IN PROCESS, with `gate.runGate` stubbed — the call count is `calls.length`.
// `seed` runs AFTER the reset and BEFORE the tick, so a case can install per-process state
// (`recordAdmitted`) the reset would otherwise wipe; `reset: false` continues ONE process across two
// ticks, which is exactly the "the next run reports it" half of C3.
async function tick(world, { deps = {}, calls = [], gateResult, seed, reset = true } = {}) {
  if (reset) mergeFirst.verifierReset();
  if (seed) seed();
  const ctx = ctxFor(world);
  const saved = gate.runGate;
  gate.runGate = async (gateCtx) => {
    calls.push(gateCtx);
    if (typeof gateResult === 'function') return gateResult(gateCtx);
    return passingGate(gateCtx);
  };
  try {
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due, 'the verifier is due on the world’s newer tip');
    mergeFirst.verifierTick(ctx, null, deps);
    return { result: await mergeFirst.verifierSettled(), due, calls };
  } finally {
    gate.runGate = saved;
  }
}

// ================================================================================================
// C1 — the fence MOVER: a lost CAS re-reads the live V and retries from it (bounded)
// ================================================================================================

describe('C1 — `advanceValidated` recovers a lost CAS without ever moving the fence backwards', () => {
  test('the bounded retry is 3 attempts, exported so the bound is not a comment', () => {
    assert.strictEqual(fenceAdvance.ADVANCE_ATTEMPTS, 3);
  });

  test('the late run with a STALE `due.validated` recovers: the CAS is re-issued from the LIVE V', () => {
    const world = mkWorld();
    const X = world.base;
    const Y = advance(world, 'y.txt'); // the tip run A verified (V is now Y)
    const T = advance(world, 't.txt'); // THIS run's tip — a DESCENDANT of Y
    setValidated(world, Y); // run A already moved the fence X -> Y while this run was in flight

    // This run read V = X when it started, so its CAS X -> T loses against the live Y.
    const out = fenceAdvance.advanceValidated(world.repo, { target: 'main', tip: T, validated: X });

    assert.strictEqual(out.advanced, true, 'the verified PASS on a descendant of V is NOT dropped');
    assert.strictEqual(out.validated, T, 'the live V after the call is the run’s tip');
    assert.strictEqual(out.casFrom, Y, 'the winning CAS swapped from the LIVE V, never the stale start-time V');
    assert.strictEqual(validatedTip(world), T, 'the ref really moved onto the verified tip');
  });

  test('a live V that already DESCENDS the run’s tip is left alone — never moved backwards', () => {
    const world = mkWorld();
    const X = world.base;
    const T = advance(world, 't.txt'); // this late run’s tip
    const ahead = advance(world, 'ahead.txt'); // …and another run got FURTHER, first
    setValidated(world, ahead);

    const out = fenceAdvance.advanceValidated(world.repo, { target: 'main', tip: T, validated: X });

    assert.strictEqual(out.advanced, false, 'a verified tip main has moved past is not re-verified over');
    assert.strictEqual(out.validated, ahead, 'the live V is reported, unchanged');
    assert.strictEqual(validatedTip(world), ahead, 'the ref was NOT moved backwards');
  });

  test('a live V that IS the run’s tip is a no-op', () => {
    const world = mkWorld();
    const T = advance(world, 't.txt');
    setValidated(world, T);

    const out = fenceAdvance.advanceValidated(world.repo, { target: 'main', tip: T, validated: world.base });

    assert.strictEqual(out.advanced, false);
    assert.strictEqual(out.validated, T);
    assert.strictEqual(out.casFrom, null);
  });

  test('an UNRELATED live V is left alone — a sideways move is not a verification', () => {
    const world = mkWorld();
    const X = world.base;
    // A commit off X that is NEITHER the run's tip nor an ancestor of it.
    const side = makeBranch(world.repo, 'side', { 'side.txt': 'side\n' }, 'side: unrelated');
    const T = advance(world, 't.txt'); // the run's tip, also off X
    setValidated(world, side);

    const out = fenceAdvance.advanceValidated(world.repo, { target: 'main', tip: T, validated: X });

    assert.strictEqual(out.advanced, false, 'T and the live V share only X — nothing is proven about T');
    assert.strictEqual(out.validated, side);
    assert.strictEqual(validatedTip(world), side, 'the ref is untouched');
  });

  test('the first advance (no fence yet) still CASes from the empty old value and advanced is true', () => {
    const world = mkWorld();
    const T = advance(world, 't.txt');

    const out = fenceAdvance.advanceValidated(world.repo, { target: 'main', tip: T, validated: null });

    assert.strictEqual(out.advanced, true);
    assert.strictEqual(out.validated, T);
    assert.strictEqual(out.casFrom, null, 'there was no old value to swap from');
    assert.strictEqual(validatedTip(world), T);
  });
});

// ================================================================================================
// C2 — the fence WRITER: `fence-state.json` never records a `validated` older than the live ref
// ================================================================================================

describe('C2 — the observation writer records the LIVE ref, read immediately before the write', () => {
  test('a run that lost its CAS records the LIVE ref, never its stale start-time V', () => {
    const world = mkWorld();
    const X = world.base;
    const Y = advance(world, 'y.txt');
    const T = advance(world, 't.txt');
    setValidated(world, Y); // another run moved V X -> Y

    // The late run's own write: it believes it did NOT advance (it lost the CAS), and it names its tip.
    fenceAdvance.observeFence(ctxFor(world).root, world.repo, 'main', {
      tip: T, verdict: 'PASS', identities: [], advanced: false, advancedAt: null,
    });

    const fence = readFence(world);
    assert.strictEqual(fence.validated, Y, 'the state file names the LIVE ref');
    assert.notStrictEqual(fence.validated, X, '…and never the stale start-time V (the regression)');
    assert.strictEqual(fence.tip, T, 'the run’s own tip is still recorded as what it gated');
    assert.strictEqual(fence.advancedAt, null, 'it did not advance, so no advance stamp');
  });

  test('the reverse race: a run whose advance was SUPERSEDED writes the superseding V, not its own tip', () => {
    const world = mkWorld();
    const T = advance(world, 't.txt'); // this run’s verified tip
    const ahead = advance(world, 'ahead.txt'); // another run got further, and wrote first
    setValidated(world, ahead);

    // The stale run writes its own PASS — it believes `advanced` (its CAS may well have won and then been
    // superseded, or it may never have run). The ref at WRITE time is not its tip.
    const fence = fenceAdvance.observeFence(ctxFor(world).root, world.repo, 'main', {
      tip: T, verdict: 'PASS', identities: [], advanced: true, advancedAt: 4242,
    });

    assert.strictEqual(fence.validated, ahead, 'the live ref at write time, never the run’s own stale tip');
    assert.strictEqual(fence.advancedAt, null, 'the run’s `advanced` claim is dropped — the ref is not its tip');
    assert.strictEqual(readFence(world).validated, ahead);
  });

  test('a genuine advance still records `validated: tip` with the advance stamp (no regression)', () => {
    const world = mkWorld();
    const T = advance(world, 't.txt');
    setValidated(world, T);

    const fence = fenceAdvance.observeFence(ctxFor(world).root, world.repo, 'main', {
      tip: T, verdict: 'PASS', identities: [], advanced: true, advancedAt: 999,
    });

    assert.strictEqual(fence.validated, T);
    assert.strictEqual(fence.advancedAt, 999);
    assert.strictEqual(fence.holdReason, null, 'an advance holds nothing');
  });

  test('a probe advance still SETTLES the run (no gate) and writes the live ref — the probe path is untouched', async (t) => {
    // Regression guard for the `return held;` the §C edit must keep: a `clear` probe advance IS the run's
    // result, so the full gate never starts — and its observation now reads the live ref too.
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    fenceStatus.noteFenceObservation(ctx.root, {
      validated: world.base, tip: world.base, verdict: 'FAIL', identities: [K1],
      advanced: false, holdReason: 'new_failure', holdJobId: 'verify-main-old', holdIdentities: [K1],
    });
    const tip = advance(world, 'moved.txt');
    const calls = [];

    const { result } = await tick(world, {
      deps: { rerun: async () => ({ passed: true, seconds: 0.25 }), afterValidated: async () => {} },
      calls,
    });

    assert.strictEqual(calls.length, 0, 'the probe’s proof is the run — the gate is NEVER started');
    assert.strictEqual(result.fence, 'hold_probe');
    assert.strictEqual(result.advanced, true);
    assert.strictEqual(validatedTip(world), tip, 'the fence moved onto the probed tip');
    assert.strictEqual(readFence(world).validated, tip, 'and the observation records the live ref');
  });

  test('END TO END: a PASS whose CAS was lost advances the ref and the state file follows it', async (t) => {
    const world = mkWorld();
    const X = world.base;
    const Y = advance(world, 'y.txt'); // run A’s verified tip
    const T = advance(world, 't.txt'); // run B’s tip, a DESCENDANT of Y
    setValidated(world, Y); // run A already moved the fence X -> Y
    stubGate(t, passingGate);

    const ctx = ctxFor(world);
    const facts = mergeFirst.verifierDue(ctx);
    assert.ok(facts.due, 'a run is due on the unverified tip');
    // Run B read V = X when it STARTED — the stale `due.validated` this case pins.
    const due = { ...facts.due, validated: X, base: X };
    const result = await mergeFirst.verifyOnce(ctx, null, due, { afterValidated: async () => {} });

    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(result.advanced, true, 'the PASS on a descendant of V is not dropped');
    assert.strictEqual(validatedTip(world), T, 'the fence is on the verified tip');

    const fence = readFence(world);
    assert.strictEqual(fence.validated, T, 'the state file follows the ref — it does not regress to X');
    assert.strictEqual(fence.lastVerdict, 'PASS');

    const row = verifyRows(world).find((entry) => entry.tip === T);
    assert.strictEqual(row.advanced, true);
    assert.strictEqual(row.previous, X, 'the row still reports the run’s OWN start-time V as `previous`');
  });
});

// ================================================================================================
// C3 — `admitted` lists only the jobs whose landed commit is in the verified tip
// ================================================================================================

describe('C3 — the admitted list is partitioned against the tip the run verified', () => {
  test('a job admitted while the run was in flight stays PENDING, and the NEXT run reports it', async (t) => {
    const world = mkWorld();
    const X = world.base;
    const c1 = advance(world, 'c1.txt'); // the run’s tip
    const c2 = advance(world, 'c2.txt'); // a commit that lands AFTER c1 (admitted in flight)
    setMain(world, c1); // main is back at the run’s tip; c2 is still a live object
    stubGate(t, passingGate);

    const first = await tick(world, {
      deps: { afterValidated: async () => {} },
      seed: () => {
        mergeFirst.recordAdmitted('job-contained', X); // lands before the run started
        mergeFirst.recordAdmitted('job-inflight', c2); // lands DURING the run — not in c1
        mergeFirst.recordAdmitted('job-nocommit', null); // no known commit: attributed + flagged
      },
    });

    assert.strictEqual(first.result.verdict, 'PASS');
    const row1 = verifyRows(world).find((entry) => entry.tip === c1);
    assert.deepStrictEqual(row1.admitted, ['job-contained', 'job-nocommit'],
      'only the jobs whose commit is in the verified tip are attributed');
    assert.ok(!row1.admitted.includes('job-inflight'), 'the in-flight job is NOT attributed to a tip without it');
    assert.deepStrictEqual(row1.admittedUnverified, ['job-nocommit'],
      'a job with no known commit is attributed AND flagged, never silently dropped');
    assert.deepStrictEqual(first.result.admitted, ['job-contained', 'job-nocommit']);
    assert.deepStrictEqual(mergeFirst.verifierState().admitted, ['job-inflight'],
      'the in-flight job survives the run, pending — and the field stays an array of job IDS');

    // The next run’s tip CONTAINS the in-flight job’s commit.
    setMain(world, c2);
    const second = await tick(world, { deps: { afterValidated: async () => {} }, reset: false });

    assert.strictEqual(second.result.verdict, 'PASS');
    const row2 = verifyRows(world).find((entry) => entry.tip === c2);
    assert.deepStrictEqual(row2.admitted, ['job-inflight'], 'the run whose tip contains it reports it');
    assert.strictEqual(row2.admittedUnverified, undefined, 'nothing is flagged once the commit is verified');
    assert.deepStrictEqual(mergeFirst.verifierState().admitted, [], 'and it is no longer pending');
  });

  test('a job whose commit is exactly the verified tip, or a strict ancestor of it, is contained', () => {
    const world = mkWorld();
    const tip = advance(world, 't.txt');
    const { admitted, unverified, pending } = fenceAdvance.partitionAdmitted(
      [{ id: 'exact', commit: tip }, { id: 'older', commit: world.base }, { id: 'future', commit: null }],
      world.repo,
      tip,
    );
    assert.deepStrictEqual(admitted, ['exact', 'older', 'future'], 'the tip itself and its ancestors are contained');
    assert.deepStrictEqual(unverified, ['future'], 'only the commit-less job is flagged');
    assert.deepStrictEqual(pending, [], 'nothing is left pending and nothing is dropped');
  });

  test('a commit git cannot resolve is treated as NOT contained (kept pending, never a crash)', () => {
    const world = mkWorld();
    const tip = advance(world, 't.txt');
    const { admitted, pending } = fenceAdvance.partitionAdmitted(
      [{ id: 'gone', commit: '0'.repeat(40) }],
      world.repo,
      tip,
    );
    assert.deepStrictEqual(admitted, [], 'an unresolvable commit is not an ancestor');
    assert.deepStrictEqual(pending, [{ id: 'gone', commit: '0'.repeat(40) }], 'it stays pending for the next run');
  });
});
