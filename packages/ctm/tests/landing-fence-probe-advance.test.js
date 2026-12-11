'use strict';
// @test-inputs: ../lib/landing/merge-first.js ../lib/landing/verifier-hold-probe.js ../lib/landing/fence-decision.js ../lib/landing/fence-status.js ../lib/landing/port-census.js ../lib/landing/failure-identity.js ../lib/landing/gate.js ../lib/landing/queue.js ../lib/landing/verifier-tip-rerun.js ../lib/landing/train.js
// PROOF MOVES THE FENCE.
//
// An earlier version left the decision INVERTED: `verifier-hold-probe.js` ended with
// `if (probe.verdict !== 'still_red') return null;`, so a `clear` probe — the one outcome that PROVES
// every held identity is green — fell through to the FULL gate, and the fence never moved
// (a cleared probe did not stop the full gate from starting). Now a discharged hold ADVANCES
// `refs/landing/validated/<target>` onto the probed tip with NO gate, exactly as a PASS does.
//
//   - clear: a `clear` probe advances the fence to the probe tip with ZERO `gate.runGate` invocations.
//   - inconclusive: `verdict: 'inconclusive'` advances nothing and narrows nothing (the hold is untouched).
//   - window: a probe whose tip is > `LAND_FENCE_REUSE_COMMITS` commits from `state.tip` advances nothing.
//   - re-key: a probe can fire on two consecutive runs over the same held set when `probeAt !== due.tip`
//     (a fence whose `tip` IS the candidate tip is still probed when `probeAt` is not).
//     The case takes the AWARE HOLD out of the picture (`LAND_VERIFY_QUARANTINE_AWARE=0`): run 1's
//     still-red probe now SETTLES and enqueues a quarantine job, which `holdForQuarantine` would use
//     to hold run 2 — so it is switched off to keep this case measuring the `probeAt` re-key. The
//     hold at its DEFAULT is pinned by the settled-probe describe below.
//   - settled: the NEW cadence, at the aware hold's DEFAULT: run 1's still-red probe settles and leaves
//     exactly one pending `quarantine` job, so run 2 at a newer tip is HELD (no second replay,
//     `probeAt` unchanged) instead of re-probing the same red.
//   - kill switch: `LAND_PROBE_ADVANCE=0` restores today's behaviour EXACTLY — a `clear` probe runs the
//     full gate and moves no ref.
//   - no arm: the `advance_probe_green` arm once added to `fenceDecision` is DELETED: it was unreachable
//     in production and mis-encoded the verdict (a probe advance is a PASS, not a FAIL). See the
//     `fenceDecision` describe block — the decision now ignores a `probe` argument entirely.
//
// The worlds are scratch repositories (`tests/helpers/landing-world.js`) with `gate.runGate` STUBBED for
// the lifetime of each case (the seam `tests/landing-verifier-hold-probe.test.js` uses), so nothing here
// spawns this repository's gate and a "gate run" is a counted call. The probe's replay is injected
// through `deps.rerun`, and the ref mover through `deps.advance`, so no test file or lint is executed.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const gate = require('../lib/landing/gate');
const fenceStatus = require('../lib/landing/fence-status');
const failureIdentity = require('../lib/landing/failure-identity');
const holdProbe = require('../lib/landing/verifier-hold-probe');
// The skipped/quarantined replay case stubs the ONE launcher call `rerunIdentityAtTip` makes for a test
// identity (`train.rerunOnBase`, the seam tests/landing-culprit.test.js stubs) to read the release env.
const tipRerun = require('../lib/landing/verifier-tip-rerun');
const train = require('../lib/landing/train');
const { fenceDecision } = require('../lib/landing/fence-decision');
// The settled-probe case below reads the quarantine job run 1's settle leaves behind, so this
// file owns that reader (declared in `@test-inputs` too).
const queue = require('../lib/landing/queue');

const { mkWorld, advanceTarget, runOk, metricLines, cleanup, killChildren } = require('./helpers/landing-world')
  .createWorldRegistry();

// The layout, resolved — no case spells a project directory.
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];

// A landing test that asserts a GATE runs pins the legacy shape (see the sibling probe suite).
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

// Flags are read from the environment on every call, so a case saves and restores them itself.
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// --- the fixture world ----------------------------------------------------------------------------

const K1 = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/one.test.js` });
const K2 = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/two.test.js` });

function ctxFor(world) {
  return { cwd: world.repo, root: path.join(world.repo, '.git', 'landing'), common: path.join(world.repo, '.git') };
}

// A world whose fence is at V and whose fence-state is a `new_failure` hold carrying `holdIdentities`.
// main then moves PAST V, which is what makes a verifier run due on a tip the hold was not raised on.
function holdWorld(holdIdentities = [K1, K2]) {
  const world = mkWorld();
  const ctx = ctxFor(world);
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  fenceStatus.noteFenceObservation(ctx.root, {
    validated: world.base, tip: world.base, verdict: 'FAIL', identities: holdIdentities,
    advanced: false, holdReason: 'new_failure', holdJobId: 'verify-main-old', holdIdentities,
  });
  return { world, ctx };
}

function advance(world, name) {
  return advanceTarget(world, name, `${name}\n`, `main: ${name}`);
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
  return fenceStatus.readFenceState(path.join(world.repo, '.git', 'landing'));
}

function verifyRows(world) {
  return metricLines(world).filter((row) => row.event === 'verify');
}

// ONE verifier tick, IN PROCESS, with `gate.runGate` stubbed — the call count is `calls.length`.
async function runTick(world, { deps = {}, calls = [], gateResult } = {}) {
  mergeFirst.verifierReset();
  const ctx = ctxFor(world);
  const saved = gate.runGate;
  gate.runGate = async (gateCtx) => {
    calls.push(gateCtx);
    if (typeof gateResult === 'function') return gateResult(gateCtx);
    fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
    return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
  };
  try {
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due, 'the verifier is due on the world’s newer tip');
    mergeFirst.verifierTick(ctx, null, deps);
    const result = await mergeFirst.verifierSettled();
    return { result, due, calls };
  } finally {
    gate.runGate = saved;
  }
}

// A replay that reports `passed` for every identity it is asked about, recording each call.
function replayAll(passed, seen = []) {
  return async ({ identity, tip }) => {
    seen.push({ key: failureIdentity.identityKey(identity), tip });
    return { passed, seconds: 0.25 };
  };
}

// A `still_red` probe no longer stands in for the verdict — it
// settles the red and the caller runs the FULL gate. A case asserting "no advance, the gate decided" must
// therefore give the gate a FAIL, because `runTick`'s default stub returns PASS and would advance the fence.
// It names one failing file so the FAIL is a real `new_failure` hold (an identity-less FAIL writes no hold).
function failingGate(gateCtx) {
  fs.writeFileSync(gateCtx.logFile, `[test-gate] >>> ctm-tests\n[test-suite] FAILED (1 file(s)):\n  - ${CTM_DIR}/tests/one.test.js\n`);
  return { verdict: 'FAIL', reason: 'fixture: one test failed', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
}

// A FAIL that names SEVERAL files, one per line of the runner's terminal list — used to give a
// run a red the hold probe never replayed, so the run HOLDS on that unaccounted identity instead of
// advancing on the one the probe settled.
function failingGateOn(files) {
  return (gateCtx) => {
    fs.writeFileSync(gateCtx.logFile, `[test-gate] >>> ctm-tests\n[test-suite] FAILED (${files.length} file(s)):\n${files.map((file) => `  - ${file}`).join('\n')}\n`);
    return { verdict: 'FAIL', reason: 'fixture: named files failed', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
  };
}

// A probe result of the shape `probeHold` returns, for the direct `holdBeforeGate` cases.
function probeResult(verdict, tip) {
  return {
    verdict, seconds: 0.25, results: [], failing: [], unprobed: [], keys: [K1], tip, timeoutMs: 900000,
  };
}

// A `deps` object that stubs the two seams a direct `holdBeforeGate` call needs: a probe RESULT (so
// nothing is replayed) and a counted ref mover (so "advances nothing" is observable without a repo).
function directDeps(probe, advanced = []) {
  return {
    holdProbe: async () => probe,
    advance: (workdir, due) => { advanced.push(due.tip); return { advanced: true, advancedAt: 4242 }; },
    censusProbe: async () => ({ ephemeral: null, estab: null }),
  };
}

// ================================================================================================
// A cleared probe advances the fence with zero gate runs
// ================================================================================================

describe('a `clear` probe advances `validated` to the probe tip with ZERO gate invocations', () => {
  test('every held identity green ⇒ the ref moves to the probe tip, and the gate is never called', async () => {
    const { world } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const calls = [];

    const { result } = await runTick(world, {
      deps: { rerun: replayAll(true), afterValidated: async () => {} },
      calls,
    });

    assert.strictEqual(calls.length, 0, 'the probe’s proof is the run — the full gate is NEVER started');
    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(result.advanced, true, 'the run settles as an advance');
    assert.strictEqual(result.fence, 'hold_probe');
    assert.strictEqual(result.tip, tip);
    assert.strictEqual(validatedTip(world), tip, '`refs/landing/validated/main` moved onto the probed tip');

    const rows = verifyRows(world);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].fence, 'hold_probe');
    assert.strictEqual(rows[0].reason, 'probe_green', 'a distinct reason marks the advance');
    assert.strictEqual(rows[0].verdict, 'PASS');
    assert.strictEqual(rows[0].advanced, true);
    assert.deepStrictEqual(rows[0].identities, [], 'the advance certifies an EMPTY red set');

    const fence = readFence(world);
    assert.strictEqual(fence.validated, tip, 'the observation follows the advance');
    assert.strictEqual(fence.holdReason, null, 'an advance clears the hold reason');
    assert.strictEqual(fence.holdIdentities, null, '…and every held identity');
  });

  test('`merge-first.js` INJECTS its own `advanceValidated` as `deps.advance` at the probe call site', async () => {
    // Injection breaks the last `tools/dependency-lint.js` cycle (`merge-first.js ⇄ verifier-hold-probe.js`) by
    // INJECTING the mover: the probe no longer lazily requires `merge-first.js` back, so the source pin is
    // on the call the production module really makes (the same style the sibling probe suite uses).
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'merge-first.js'), 'utf8');
    const start = source.indexOf('async function runVerifier(');
    assert.ok(start > 0, 'runVerifier is defined in merge-first.js');
    const rest = source.slice(start);
    const end = rest.indexOf('\nasync function ', 1);
    const body = end === -1 ? rest : rest.slice(0, end);
    const call = body.indexOf('holdProbe.holdBeforeGate(');
    assert.ok(call > 0, 'runVerifier consults the hold probe');
    const injected = body.indexOf('deps.advance = advanceValidated;');
    assert.ok(injected > 0, 'runVerifier supplies its own ref mover');
    assert.ok(injected < call, 'the mover is in place BEFORE the probe is consulted');
    const helper = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'verifier-hold-probe.js'), 'utf8');
    assert.ok(!helper.includes("require('./merge-first')"), 'the probe never requires merge-first.js back');

    // Behaviour: the mover the caller supplies is the one that runs — a stub that REALLY moves the ref
    // moves it, and the run settles as an advance (no gate, which a direct call never reaches anyway).
    const { world, ctx } = holdWorld([K1]);
    const tip = advance(world, 'moved.txt');
    const moved = [];
    const held = await holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base, jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: {
        ...directDeps(probeResult('clear', tip), []),
        advance: (workdir, due) => {
          runOk(workdir, ['update-ref', 'refs/landing/validated/main', due.tip]);
          moved.push(due.tip);
          return { advanced: true, advancedAt: 4242 };
        },
      },
    });
    assert.ok(held && held.advanced === true, 'a clear probe settles as an advance');
    assert.deepStrictEqual(moved, [tip], 'the injected mover is the one that ran');
    assert.strictEqual(validatedTip(world), tip, 'and it really moved the ref');

    // The production path (runTick → runVerifier) moves the ref through that same injected mover, with
    // ZERO gate calls — the wiring the clear-probe advance depends on.
    const prod = holdWorld([K1]);
    const prodTip = advance(prod.world, 'moved.txt');
    const calls = [];
    await runTick(prod.world, { deps: { rerun: replayAll(true), afterValidated: async () => {} }, calls });
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(validatedTip(prod.world), prodTip, 'the injected `advanceValidated` moved the production ref');
  });
});

// ================================================================================================
// An inconclusive probe advances nothing and narrows nothing
// ================================================================================================

describe('an `inconclusive` probe advances nothing and does not narrow the hold', () => {
  test('the ref is unchanged, the hold is untouched, and no ref mover was called', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const advanced = [];
    // The whole-probe budget ran out before any identity was reached — nothing was judged.
    const inconclusive = probeResult('inconclusive', tip);

    const held = await holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base, jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: directDeps(inconclusive, advanced),
    });

    assert.strictEqual(held, null, 'an inconclusive probe is not a hold — the caller runs the gate');
    assert.strictEqual(advanced.length, 0, 'and nothing advances');
    assert.strictEqual(validatedTip(world), world.base, 'the validated ref does not move');

    const fence = readFence(world);
    assert.deepStrictEqual(fence.holdIdentities, [K1, K2], 'the hold is not narrowed');
    assert.strictEqual(fence.probeAt, null, 'the probe wrote nothing — no tip is recorded');
    assert.strictEqual(verifyRows(world).length, 0, 'and no verify row was appended for the probe');
  });

  test('a `still_red` probe never advances on its own and never stands in for the gate', async () => {
    const { world } = holdWorld([K1, K2]);
    advance(world, 'moved.txt');
    const calls = [];

    // By decision time the queue OWNS this FAIL's red — the still-red settle filed
    // its fix-request — so the accounted rule would advance V. This case measures the PROBE lane, not the
    // accounted rule, so the accounted cap is pinned to 0 and the run holds exactly as it did before the advance existed.
    const { result } = await withEnv('LAND_FENCE_ACCOUNTED_MAX', '0', () => runTick(world, { deps: { rerun: replayAll(false), afterValidated: async () => {} }, calls, gateResult: failingGate }));

    assert.strictEqual(calls.length, 1, 'a still-red probe runs the FULL gate — it never short-circuits a red');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'), 'the probe writes no row of its own');
    assert.strictEqual(validatedTip(world), world.base, 'the probe moved nothing — a hold never moves the fence');
  });
});

// ================================================================================================
// A probe past the freshness window advances nothing
// ================================================================================================

describe('a probe whose tip is beyond `LAND_FENCE_REUSE_COMMITS` commits advances nothing', () => {
  test('LAND_FENCE_REUSE_COMMITS=0: one commit of movement is already too stale to advance on', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const advanced = [];

    const held = await withEnv('LAND_FENCE_REUSE_COMMITS', '0', () => holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base, jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: directDeps(probeResult('clear', tip), advanced),
    }));

    assert.strictEqual(held, null, 'the window rejected the advance — the caller runs the gate');
    assert.strictEqual(advanced.length, 0, 'no ref mover was called');
    assert.strictEqual(validatedTip(world), world.base, 'the validated ref is unchanged');
  });

  test('the same clear probe DOES advance when the window admits it (the control)', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const advanced = [];

    const held = await withEnv('LAND_FENCE_REUSE_COMMITS', null, () => holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base, jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: directDeps(probeResult('clear', tip), advanced),
    }));

    assert.ok(held && held.advanced === true, 'the default window (1300) admits a one-commit move');
    assert.deepStrictEqual(advanced, [tip], 'and the mover was called with the due facts');
  });

  test('the ref does not move when a stale probe falls through to a FAILING gate', async () => {
    const { world } = holdWorld([K1, K2]);
    advance(world, 'moved.txt');
    const calls = [];

    await withEnv('LAND_FENCE_REUSE_COMMITS', '0', () => runTick(world, {
      deps: { rerun: replayAll(true), afterValidated: async () => {} },
      calls,
      gateResult: (gateCtx) => {
        fs.writeFileSync(gateCtx.logFile, '[gate] fixture: a stale probe fell through\n');
        return { verdict: 'FAIL', reason: 'fixture', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
      },
    }));

    assert.strictEqual(calls.length, 1, 'the stale probe did not skip the gate');
    assert.strictEqual(validatedTip(world), world.base, 'a FAILED gate moves no ref — the probe did not either');
  });

  test('reuseCommits is 1300 by default (Chromium CQ’s number) and follows the flag per call', async () => {
    await withEnv('LAND_FENCE_REUSE_COMMITS', null, () => {
      assert.strictEqual(holdProbe.reuseCommits(), 1300, 'the source default');
    });
    await withEnv('LAND_FENCE_REUSE_COMMITS', '7', () => {
      assert.strictEqual(holdProbe.reuseCommits(), 7);
    });
    assert.strictEqual(process.env.LAND_FENCE_REUSE_COMMITS, undefined, 'and the flag is not left set');
  });
});

// ================================================================================================
// The re-key: `probeAt`, not `tip`, decides whether a run may probe
// ================================================================================================

describe('the probeAt re-key: probeApplies decides whether a run probes, the full gate decides what follows', () => {
  test('two consecutive runs at successive tips each replay the held set, and each falls through to the gate', async () => {
    // Run 1's still-red probe SETTLES — it writes the FAIL's fix request and
    // enqueues its `quarantine` job — and `merge-first.js:925`'s `holdForQuarantine` would use that pending
    // job to hold run 2. This case is about the `probeAt` re-key, not that cadence, so the aware hold is
    // taken out of the picture here; the default (held) cadence is pinned by the settled-probe describe below.
    await withEnv('LAND_VERIFY_QUARANTINE_AWARE', '0', async () => {
      const { world } = holdWorld([K1]);
      const seen = [];
      const calls = [];
      // The gate names a SECOND red (K2) the probe never replayed, so run 1 HOLDS on an
      // unaccounted identity — the accounted rule (which would advance on the settled K1) is out of the
      // picture, and what this case measures is the `probeAt` re-key.
      const twoReds = failingGateOn([`${CTM_DIR}/tests/one.test.js`, `${CTM_DIR}/tests/two.test.js`]);

      const t1 = advance(world, 'moved-1.txt');
      await runTick(world, { deps: { rerun: replayAll(false, seen), afterValidated: async () => {} }, calls, gateResult: twoReds });
      assert.deepStrictEqual(seen.map((entry) => entry.tip), [t1], 'run 1 probed at its own tip (probeApplies)');
      assert.strictEqual(validatedTip(world), world.base, 'the unaccounted K2 holds the run — the fence did not move');

      const t2 = advance(world, 'moved-2.txt');
      await runTick(world, { deps: { rerun: replayAll(false, seen), afterValidated: async () => {} }, calls, gateResult: twoReds });

      assert.deepStrictEqual([...new Set(seen.map((entry) => entry.tip))], [t1, t2],
        'the second run probes again — a still-red probe writes no probe tip, so the hold is never consumed');
      assert.strictEqual(seen.length, 3, 'run 1 replays the held K1; run 2 replays the whole re-stated hold (K1, K2)');
      assert.strictEqual(calls.length, 2, 'both runs fall through to the FULL gate');
      assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'), 'no probe row on either run');
    });
  });

  test('a fence whose `tip` IS the candidate tip is still probed when `probeAt` is not that tip', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    // The gate path wrote this observation: `tip` is the candidate, `probeAt` was never set — the exact
    // shape `state.tip === due.tip` used to suppress (the old re-key bug).
    fenceStatus.noteFenceObservation(ctx.root, {
      validated: world.base, tip, verdict: 'FAIL', identities: [K1],
      advanced: false, holdReason: 'new_failure', holdJobId: 'verify-main-tip', holdIdentities: [K1, K2],
    });
    assert.strictEqual(readFence(world).probeAt, null, 'the fresh observation carries no probe tip');

    const seen = [];
    const calls = [];
    await runTick(world, { deps: { rerun: replayAll(false, seen), afterValidated: async () => {} }, calls, gateResult: failingGate });

    assert.deepStrictEqual([...new Set(seen.map((entry) => entry.tip))], [tip],
      'the probe still fires at the candidate tip');
    assert.strictEqual(calls.length, 1, 'and the full gate still runs');
  });

  test('probeApplies keys on probeAt: same tip already probed ⇒ no probe; different tip ⇒ probe', () => {
    const due = { tip: 'b'.repeat(40), validated: 'a'.repeat(40), target: 'main' };
    const base = { holdReason: 'new_failure', validated: 'a'.repeat(40), tip: 'b'.repeat(40) };
    assert.strictEqual(holdProbe.probeApplies({ state: { ...base, probeAt: 'b'.repeat(40) }, due }), false,
      'this tip was already probed');
    assert.strictEqual(holdProbe.probeApplies({ state: { ...base, probeAt: 'c'.repeat(40) }, due }), true,
      'a different probe tip is fair game even when `tip` matches');
    assert.strictEqual(holdProbe.probeApplies({ state: { ...base }, due }), true,
      'a state with no probeAt (an older writer) is probeable');
  });
});

// ================================================================================================
// A settled probe OWNS the red; the next tick still runs the full gate
// ================================================================================================
//
// The mirror image of the re-key describe above. There the aware hold is switched off so the `probeAt` re-key is what
// the case measures; here it is left at its DEFAULT. What the case pins is the settle the fix creates:
// run 1's still-red probe SETTLES through `merge-first.js#runVerifier`'s injected `deps.settleHold`
// (`settleCulprit`), which writes the FAIL's fix request and enqueues its `quarantine` job — so the red is
// OWNED, never left unowned for the next tick to re-discover. The verifier then runs the
// full gate, which is what writes the run's own observation; because the settle lands BEFORE that
// observation, `verify-quarantine.js#holdForQuarantine` (consulted at `merge-first.js:925`) no longer holds
// run 2 — the probe re-fires and the gate runs again (a red is never short-circuited). Previously the
// still_red arm short-circuited the gate, so run 1 wrote its own observation and run 2 was held.

describe('a settled probe owns the red; the next tick still runs the full gate', () => {
  test('run 1 probes, settles (one pending quarantine job) and runs the gate; run 2 gates without probing', async () => {
    const { world, ctx } = holdWorld([K1]);
    const seen = [];
    const calls = [];

    const t1 = advance(world, 'moved-1.txt');
    // Run 1's still-red probe SETTLES through the injected `settleHold`, so by
    // decision time the FAIL's own red is ACCOUNTED (its fix request is open) — the accounted rule, not the
    // probe, advances V onto the tip the gate failed on.
    const first = await runTick(world, { deps: { rerun: replayAll(false, seen), afterValidated: async () => {} }, calls, gateResult: failingGate });
    assert.strictEqual(calls.length, 1, 'run 1 falls through to the FULL gate');
    assert.strictEqual(first.result.fence, 'advance_accounted', 'the queue owns the red at decision time');
    assert.strictEqual(validatedTip(world), t1, 'V moves to the tip the gate failed on');
    assert.deepStrictEqual(seen.map((entry) => entry.tip), [t1], 'run 1 probed at its own tip');

    const pending = queue.listJobs(ctx.root).filter((job) => job.kind === 'quarantine');
    assert.strictEqual(pending.length, 1, JSON.stringify(queue.listJobs(ctx.root).map((job) => job.kind)));
    assert.strictEqual(pending[0].state, 'queued',
      'the still-red settle left this FAIL its OWN quarantine job — the red is owned, not unowned');

    const t2 = advance(world, 'moved-2.txt');
    await runTick(world, { deps: { rerun: replayAll(false, seen), afterValidated: async () => {} }, calls, gateResult: failingGate });

    assert.deepStrictEqual(seen.map((entry) => entry.tip), [t1],
      'run 2 does NOT probe — run 1’s advance cleared the hold, so there is no hold to replay');
    assert.strictEqual(calls.length, 2, 'the full gate runs on both ticks — a red is never short-circuited');
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'), 'no probe row on either tick');
  });
  test('with the accounted rule ON, the still-red gate FAIL advances V — the queue owns its red', async () => {
    const { world } = holdWorld([K1]);
    const calls = [];
    const t1 = advance(world, 'moved-accounted.txt');
    const { result } = await runTick(world, { deps: { rerun: replayAll(false), afterValidated: async () => {} }, calls, gateResult: failingGate });
    assert.strictEqual(calls.length, 1, 'the full gate still runs — the probe never decides on its own');
    assert.notStrictEqual(result.fence, 'hold_probe', 'the advance is the accounted rule, not a probe advance');
    assert.strictEqual(result.fence, 'advance_accounted', 'the FAIL’s red is owned by the queue at decision time');
    assert.strictEqual(validatedTip(world), t1, 'V moves to the tip the gate failed on');
  });
});

// ================================================================================================
// The kill switch restores today's behaviour exactly
// ================================================================================================

describe('LAND_PROBE_ADVANCE=0 restores today’s behaviour exactly', () => {
  test('a `clear` probe runs the full gate and moves no ref', async () => {
    const { world } = holdWorld([K1, K2]);
    advance(world, 'moved.txt');
    const calls = [];

    const { result } = await withEnv('LAND_PROBE_ADVANCE', '0', () => runTick(world, {
      deps: { rerun: replayAll(true), afterValidated: async () => {} },
      calls,
      gateResult: (gateCtx) => {
        fs.writeFileSync(gateCtx.logFile, '[gate] fixture: the kill switch is off\n');
        return { verdict: 'FAIL', reason: 'fixture', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
      },
    }));

    assert.strictEqual(calls.length, 1, 'with the switch off a cleared probe falls through to the gate');
    assert.strictEqual(result.verdict, 'FAIL');
    assert.notStrictEqual(result.advanced, true, 'and the run is not an advance');
    assert.strictEqual(validatedTip(world), world.base, 'no ref moved');
  });

  test('LAND_PROBE_ADVANCE is on in source and off only on request, read per call', async () => {
    await withEnv('LAND_PROBE_ADVANCE', null, () => {
      assert.strictEqual(holdProbe.advanceEnabled(), true, 'the source default');
      assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip: 'b'.repeat(40) }, commitsBetween: 1 }), true);
    });
    await withEnv('LAND_PROBE_ADVANCE', '0', () => {
      assert.strictEqual(holdProbe.advanceEnabled(), false);
      assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip: 'b'.repeat(40) }, commitsBetween: 1 }), false);
    });
    assert.strictEqual(process.env.LAND_PROBE_ADVANCE, undefined, 'and the flag is not left set');
  });
});

// ================================================================================================
// The probe no longer feeds `fenceDecision` (the `advance_probe_green` arm is deleted)
// ================================================================================================
//
// An earlier change added a `probe`/`state`/`commitsBetween` arm to `fenceDecision` plus the `require` that fed it.
// It was unreachable in production — `holdBeforeGate` short-circuits `merge-first.js` BEFORE the gate, and
// `fenceDecision` runs only on the post-gate FAIL path — and it mis-encoded the verdict, because a probe advance is
// recorded `verdict: 'PASS'`, not a FAIL. Both are now deleted, so a `probe` argument can no longer move the
// decision at all. The mechanism's REAL decision record — the `hold_probe` row with `reason: 'probe_green'`
// and `verdict: 'PASS'`, `result.advanced === true`, ZERO `gate.runGate` calls, and `validatedTip(world)` at
// the probed tip — is pinned where it is observable, through `merge-first.js`: the clear-probe describe above.

describe('`fenceDecision` ignores a probe argument (the arm is deleted)', () => {
  const clear = { verdict: 'clear', tip: 'b'.repeat(40) };
  // A FAIL whose named red is UNKNOWN at V — the shape that holds as `new_failure`/`hold` today.
  const holding = {
    verdict: 'FAIL', validated: 'a'.repeat(40),
    identities: [{ kind: 'test', phase: '', key: 'tests/x.test.js' }],
    newIdentities: [{ kind: 'test', phase: '', key: 'tests/x.test.js' }],
    publishedDebt: new Map(),
  };

  test('a `clear` probe inside the window no longer advances — the probe argument cannot move the decision', () => {
    // This once returned `advance_probe_green`. The reachable behaviour (the advance itself) is asserted
    // through the seam that really performs it — the clear-probe describe: `result.advanced === true`, `validatedTip` at the
    // probed tip, a `hold_probe` row with `reason: 'probe_green'` / `verdict: 'PASS'`, and no gate run.
    assert.strictEqual(fenceDecision({ ...holding, probe: clear, commitsBetween: 1 }), 'hold');
  });

  test('an inconclusive probe and a still_red probe likewise cannot advance', () => {
    assert.strictEqual(fenceDecision({ ...holding, probe: { verdict: 'inconclusive', tip: 'b'.repeat(40) }, commitsBetween: 1 }), 'hold');
    assert.strictEqual(fenceDecision({ ...holding, probe: { verdict: 'still_red', tip: 'b'.repeat(40) }, commitsBetween: 1 }), 'hold');
  });

  test('the freshness window governs the PROBE, never the decision: no `commitsBetween` turns a hold into an advance', async () => {
    await withEnv('LAND_FENCE_REUSE_COMMITS', '5', () => {
      assert.strictEqual(fenceDecision({ ...holding, probe: clear, commitsBetween: 6 }), 'hold');
      assert.strictEqual(fenceDecision({ ...holding, probe: clear, commitsBetween: 5 }), 'hold');
    });
  });

  test('no probe ⇒ the three existing decisions are byte-for-byte unchanged', () => {
    assert.strictEqual(fenceDecision({ verdict: 'PASS' }), 'advance');
    assert.strictEqual(fenceDecision(holding), 'hold');
    assert.strictEqual(fenceDecision({ ...holding, newIdentities: [] }), 'advance_no_new');
    assert.strictEqual(fenceDecision(holding, null), 'hold');
    assert.strictEqual(fenceDecision({ verdict: 'INCONCLUSIVE' }), 'hold');
  });
});

// ================================================================================================
// mayAdvance — the predicate itself (pure, no repository, no clock)
// ================================================================================================

describe('mayAdvance — the pure predicate', () => {
  const tip = 'b'.repeat(40);

  test('true only for a clear probe at a real tip inside the window', () => {
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip }, commitsBetween: 0 }), true);
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip } , commitsBetween: 1300 }), true);
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip }, commitsBetween: 1301 }), false);
  });

  test('false for a missing probe, a non-clear verdict, a missing tip, or an unmeasurable distance', () => {
    assert.strictEqual(holdProbe.mayAdvance({}), false);
    assert.strictEqual(holdProbe.mayAdvance({ probe: null, commitsBetween: 1 }), false);
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'still_red', tip }, commitsBetween: 1 }), false);
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'inconclusive', tip }, commitsBetween: 1 }), false);
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip: '' }, commitsBetween: 1 }), false);
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip }, commitsBetween: Infinity }), false);
    assert.strictEqual(holdProbe.mayAdvance({ probe: { verdict: 'clear', tip }, commitsBetween: null }), false);
  });
});

// ================================================================================================
// The fence catch-up time is measurable from the metric row ALONE (data only; no decision reads these fields)
// ================================================================================================
//
// The goal: "the time from the last held fix reaching
// main to `validated/main` covering it is under one full run." A full run is far longer than a
// bounded probe, so the prediction is that the interval collapses to ~one probe.
// Checking that prediction from `.git/landing/metrics/*.jsonl` alone — without reading a whole log
// — needs the probe row to name WHERE the probe ran (`probeTip`), WHAT it concluded (`probeOutcome`),
// HOW LONG it took in ms (`probeHoldMs`), and what the fence moved (`advancedFrom` → `advancedTo`).
// Only the ADVANCE arm writes a row now: the HOLD row was dropped entirely, so
// a still-red probe writes no `hold_probe` row at all (the full gate's own verdict is the only row). These
// cases pin the five fields on the ADVANCE row, and pin that the still-red arm writes nothing.

describe('the five catch-up fields on the `hold_probe` ADVANCE row (the hold row is gone)', () => {
  test('the ADVANCE row (production path) names the probed tip, outcome, clock, and the movement', async () => {
    const { world } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const calls = [];

    await runTick(world, { deps: { rerun: replayAll(true), afterValidated: async () => {} }, calls });

    const rows = verifyRows(world).filter((row) => row.reason === 'probe_green');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    const row = rows[0];
    assert.strictEqual(row.probeTip, tip, 'probeTip is the tip the probe actually replayed at');
    assert.strictEqual(row.probeOutcome, 'clear', 'probeOutcome is the probe verdict');
    assert.strictEqual(row.probeHoldMs, Math.round(row.seconds * 1000), 'probeHoldMs is the probe wall clock in ms');
    assert.strictEqual(row.advancedFrom, world.base, 'advancedFrom is the fence value the advance moved off');
    assert.strictEqual(row.advancedTo, tip, 'advancedTo is the fence value after the advance');
    // Every pre-existing field survives — this is a data-only change and drops nothing.
    assert.strictEqual(row.previous, world.base);
    assert.strictEqual(row.advanced, true);
    assert.strictEqual(row.verdict, 'PASS');
    assert.strictEqual(row.fence, 'hold_probe');
    assert.deepStrictEqual(row.identities, []);
    assert.ok(Array.isArray(row.probe.results), 'the nested probe results survive');
  });

  test('a direct `clear` probe with a known clock yields the exact `probeHoldMs`', async () => {
    const { world, ctx } = holdWorld([K1]);
    const tip = advance(world, 'moved.txt');
    const probe = { ...probeResult('clear', tip), seconds: 0.25 };

    const held = await holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base, jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: directDeps(probe, []),
    });

    assert.ok(held && held.advanced === true, 'a clear probe settles as an advance');
    const row = verifyRows(world).find((entry) => entry.reason === 'probe_green');
    assert.strictEqual(row.probeHoldMs, 250, '0.25 s of probe wall clock is 250 ms');
    assert.strictEqual(row.probeTip, tip);
    assert.strictEqual(row.probeOutcome, 'clear');
    assert.strictEqual(row.advancedFrom, world.base);
    assert.strictEqual(row.advancedTo, tip);
  });

  test('the still-red path writes NO `hold_probe` row — the gate’s own verdict is the only one', async () => {
    const { world } = holdWorld([K1, K2]);
    advance(world, 'moved.txt');
    const calls = [];

    await runTick(world, { deps: { rerun: replayAll(false), afterValidated: async () => {} }, calls, gateResult: failingGate });

    assert.strictEqual(calls.length, 1, 'the full gate runs');
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'a `verdict: FAIL` probe row would be counted as a verifier FAIL by stats.js#verifyFrom');
  });

  test('a direct `still_red` probe returns null (no verdict row, no observation)', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const probe = { ...probeResult('still_red', tip), failing: [K1, K2], keys: [K1, K2], seconds: 1.5 };

    const held = await holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base, jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: directDeps(probe, []),
    });

    assert.strictEqual(held, null, 'a still-red probe never returns a verdict — the caller runs the full gate');
    assert.strictEqual(verifyRows(world).length, 0, 'and the probe writes no metric row of its own');
    assert.strictEqual(readFence(world).probeAt, null, 'nor any fence observation');
  });
});
// ================================================================================================
// The probe may not advance past a hold identity it did not replay
// ================================================================================================
//
// Narrated at `lib/landing/verifier-hold-probe.js#failedVerdictIdentities`: a verify held
// `unclassified_fail` over [test ctm-changed <file>, phase ctm-changed, phase ctm-render-edited] with
// `holdNewIdentities` = [that test, unphased]. The probe replayed it green, took the narrow list as its
// reference set, called `clear`, and advanced the fence onto itself — hiding the render red.
//
// These cases live here rather than in `tests/landing-verifier-hold-probe.test.js` because that file is at
// its file-size budget (`lint/file-size.config.json`, maxFileLines 1500); the fixtures are the same ones.

const HOLD_FILE = `${CTM_DIR}/tests-integration/fleet-origin-follower.test.js`;
const HOLD_TEST_PHASED = failureIdentity.identityKey({ kind: 'test', phase: 'ctm-changed', key: HOLD_FILE });
const HOLD_TEST_UNPHASED = failureIdentity.identityKey({ kind: 'test', phase: '', key: HOLD_FILE });
const HOLD_PHASE_CHANGED = failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-changed', key: 'ctm-changed' });
const HOLD_PHASE_RENDER = failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-render-edited', key: 'ctm-render-edited' });

// The fence-state left behind (for an unclassified hold the run's own list IS the hold list).
function narrowHoldState(world) {
  const hold = [HOLD_TEST_PHASED, HOLD_PHASE_CHANGED, HOLD_PHASE_RENDER];
  return {
    holdReason: 'unclassified_fail', validated: world.base, tip: world.base,
    identities: hold, holdIdentities: hold, holdNewIdentities: [HOLD_TEST_UNPHASED],
  };
}

function narrowHoldWorld() {
  const world = mkWorld();
  const ctx = ctxFor(world);
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  fenceStatus.noteFenceObservation(ctx.root, {
    ...narrowHoldState(world), verdict: 'FAIL', advanced: false, holdJobId: 'verify-main-000000000002',
  });
  return { world, ctx };
}

describe('a probe may not advance past a hold identity it did not replay', () => {
  test('the exact incident: ctm-changed covered by its replayed test, ctm-render-edited unmeasured -> `inconclusive`', async () => {
    const world = mkWorld();
    const state = narrowHoldState(world);
    const seen = [];
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip: world.base, validated: world.base, target: 'main', config: {} },
      state,
      deps: { rerun: replayAll(true, seen) },
    });

    // The probe set is still the introduced subset (the narrowing is preserved); the WHOLE hold was not replayed.
    assert.deepStrictEqual(probe.keys, [HOLD_TEST_UNPHASED], 'only the introduced subset is replayed');
    assert.deepStrictEqual(seen.map((row) => row.key), [HOLD_TEST_UNPHASED]);
    assert.deepStrictEqual(probe.results.map((row) => row.outcome), ['pass']);
    assert.strictEqual(probe.verdict, 'inconclusive');
    // `phase\0ctm-changed` is redundant with the green `test\0ctm-changed\0<file>` the replay accounted for;
    // `phase\0ctm-render-edited` names a phase the reference set has NO row for, so nothing measured it.
    assert.deepStrictEqual(probe.unreplayable, [HOLD_PHASE_RENDER],
      'only the phase with no same-phase row in the hold is unmeasured');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), false,
      'this is the advance that hid the render red behind a green replay');
  });

  test('the incident run does not advance the fence — the full gate decides, no probe row is written', async () => {
    const { world } = narrowHoldWorld();
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    const { result } = await runTick(world, { deps: { rerun: replayAll(true, seen), afterValidated: async () => {} }, calls });

    assert.deepStrictEqual(seen.map((row) => row.key), [HOLD_TEST_UNPHASED], 'the one replayable hold identity, green');
    assert.strictEqual(calls.length, 1, 'the unmeasured render phase keeps the hold — the full gate decides');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'), 'no probe row — nothing was cleared');
  });

  test('the COMMON hold still clears: one flaky test, its phase covered by the replay', async () => {
    // The shape an unclassified_fail hold has in practice: triage proves the UNPHASED test row new against
    // V, while the run's own list also carries the PHASED spelling of the same file and the `phase` line the
    // gate printed. The one green replay is proof enough for all three — the 15 s advance must survive.
    const world = mkWorld();
    const state = {
      holdReason: 'unclassified_fail', validated: world.base, tip: world.base,
      identities: [HOLD_TEST_PHASED, HOLD_PHASE_CHANGED],
      holdIdentities: [HOLD_TEST_PHASED, HOLD_PHASE_CHANGED],
      holdNewIdentities: [HOLD_TEST_UNPHASED],
    };
    const seen = [];
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip: world.base, validated: world.base, target: 'main', config: {} },
      state,
      deps: { rerun: replayAll(true, seen) },
    });

    assert.deepStrictEqual(probe.keys, [HOLD_TEST_UNPHASED], 'the introduced subset is what is replayed');
    assert.deepStrictEqual(seen.map((row) => row.key), [HOLD_TEST_UNPHASED]);
    assert.deepStrictEqual(probe.unreplayable, [], 'the phased row and its phase line are covered by that replay');
    assert.strictEqual(probe.verdict, 'clear');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), true);
  });

  test('the common run advances `validated` onto the probed tip with ZERO gate runs', async () => {
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    fenceStatus.noteFenceObservation(ctx.root, {
      validated: world.base, tip: world.base, verdict: 'FAIL', advanced: false,
      holdReason: 'unclassified_fail', holdJobId: 'verify-main-common',
      identities: [HOLD_TEST_PHASED, HOLD_PHASE_CHANGED],
      holdIdentities: [HOLD_TEST_PHASED, HOLD_PHASE_CHANGED],
      holdNewIdentities: [HOLD_TEST_UNPHASED],
    });
    const tip = advance(world, 'moved.txt');
    const calls = [];

    const { result } = await runTick(world, { deps: { rerun: replayAll(true), afterValidated: async () => {} }, calls });

    assert.strictEqual(calls.length, 0, 'the covered phase is proof, not a reason to run the full gate');
    assert.strictEqual(result.fence, 'hold_probe');
    assert.strictEqual(validatedTip(world), tip, 'the fence advanced onto the probed tip');
    const row = verifyRows(world).find((entry) => entry.fence === 'hold_probe');
    assert.strictEqual(row.reason, 'probe_green');
    assert.deepStrictEqual(row.identities, [], 'the advance certifies an EMPTY red set');
  });
});

// ================================================================================================
// A FAILED phase the hold dropped, and phases nobody measured, keep the hold
// ================================================================================================
//
// Narrated at `lib/landing/failure-identity.js#holdKeysFor` and `verifier-tip-rerun.js#tipRerunApplies`:
// a fence held `load_attributed` over [test F1, test F2,
// phase ctm-selected] — `ctm-selected` a real exit-126 FAIL — with `holdIdentities` publishing only the
// two tests, while the gate reported three more phases INCONCLUSIVE (`node-evidence-planned`,
// `node-evidence-final`, `ctm-render-edited`). The fix (a) makes `holdIdentities` carry the run’s FAILED
// phases too and (b) records the INCONCLUSIVE phases as `holdUnmeasured`. These cases pin what the PROBE
// does with such a state: even after both root tests replay GREEN, no advance — a phase nobody measured,
// and a FAILED phase no replay can reproduce, hold.

const DROPPED_F1 = failureIdentity.identityKey({ kind: 'test', phase: 'root-selected', key: `${CTM_DIR}/tests-integration/retire-move-private-since.test.js` });
const DROPPED_F2 = failureIdentity.identityKey({ kind: 'test', phase: 'root-selected', key: `${CTM_DIR}/tests/export-personal-capabilities.test.js` });
const DROPPED_PHASE_SELECTED = failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-selected', key: 'ctm-selected' });
const DROPPED_UNMEASURED = ['node-evidence-planned', 'node-evidence-final', 'ctm-render-edited']
  .map((name) => failureIdentity.identityKey({ kind: 'phase', phase: name, key: name }));

// The fence-state the incident left: the run named the two tests AND `phase ctm-selected`; the hold
// published only the tests (the older spelling), and the three INCONCLUSIVE phases sit beside it.
function droppedPhaseState(world, overrides = {}) {
  return {
    holdReason: 'load_attributed', validated: world.base, tip: world.base,
    identities: [DROPPED_F1, DROPPED_F2, DROPPED_PHASE_SELECTED],
    holdIdentities: [DROPPED_F1, DROPPED_F2],
    holdNewIdentities: null,
    holdUnmeasured: DROPPED_UNMEASURED,
    ...overrides,
  };
}

function droppedPhaseDue(world) {
  return { tip: world.base, validated: world.base, target: 'main', config: {} };
}

describe('an unmeasured phase, or a dropped FAILED phase, keeps the hold', () => {
  test('the incident: both root tests replay GREEN, yet the dropped FAILED phase and the unmeasured phases hold', async () => {
    const world = mkWorld();
    // `new_failure` (not the incident’s `load_attributed`) so the probe path itself is exercised; the
    // identity lists are the incident’s own.
    const state = droppedPhaseState(world, { holdReason: 'new_failure' });
    const seen = [];
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world), due: droppedPhaseDue(world), state, deps: { rerun: replayAll(true, seen) },
    });

    assert.deepStrictEqual(seen.map((row) => row.key), [DROPPED_F1, DROPPED_F2], 'both root tests were replayed, green');
    assert.deepStrictEqual(probe.results.map((row) => row.outcome), ['pass', 'pass']);
    assert.strictEqual(probe.verdict, 'inconclusive', 'a phase of the run was never measured');
    assert.deepStrictEqual(probe.unreplayable, [DROPPED_PHASE_SELECTED, ...DROPPED_UNMEASURED],
      'the FAILED phase (no same-phase green row) and the three INCONCLUSIVE phases');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), false, 'the fence does not move');
  });

  test('the incident run through `holdBeforeGate`: a load hold is never probed, and the fence does not move', async () => {
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    fenceStatus.noteFenceObservation(ctx.root, {
      ...droppedPhaseState(world), verdict: 'FAIL', advanced: false, holdJobId: 'verify-main-000000000003',
    });
    assert.deepStrictEqual(readFence(world).holdUnmeasured, DROPPED_UNMEASURED,
      'the run’s INCONCLUSIVE phases are recorded on the fence state');
    const tip = advance(world, 'moved.txt');
    const advanced = [];
    const seen = [];

    const held = await holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base, jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: { ...directDeps(probeResult('clear', tip), advanced), rerun: replayAll(true, seen) },
    });

    assert.strictEqual(held, null, 'a load_attributed hold is not the probe’s to answer');
    assert.strictEqual(seen.length, 0, 'nothing was even replayed');
    assert.strictEqual(advanced.length, 0, 'nothing advances');
    assert.strictEqual(validatedTip(world), world.base, 'the fence stays at V');
  });

  test('positive control: a hold with nothing unmeasured and every identity green still clears', async () => {
    const world = mkWorld();
    const state = {
      holdReason: 'new_failure', validated: world.base, tip: world.base,
      identities: [DROPPED_F1, DROPPED_F2], holdIdentities: [DROPPED_F1, DROPPED_F2], holdNewIdentities: null,
      holdUnmeasured: [],
    };
    const probe = await holdProbe.probeHold({ ctx: ctxFor(world), due: droppedPhaseDue(world), state, deps: { rerun: replayAll(true) } });

    assert.strictEqual(probe.verdict, 'clear');
    assert.deepStrictEqual(probe.unreplayable, []);
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), true);
  });

  test('the wiring: `runVerifier` records the INCONCLUSIVE phases and unions the FAILED ones into the hold', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'merge-first.js'), 'utf8');
    assert.match(source, /unmeasured: unmeasuredPhases,/, 'the tip rerun is told what was never measured');
    assert.match(source, /holdUnmeasured: unmeasuredPhases\.map\(failureIdentity\.identityKey\)/,
      'and the fence state records it, so the next probe reads it as reference');
    assert.match(source, /const holdKeys = failureIdentity\.holdKeysFor\(\{ reason: cutHold\.holdReason/,
      'the published hold unions the run’s FAILED phase identities');
  });
});
// ================================================================================================
// A SKIPPED/QUARANTINED case is never a pass
// ================================================================================================
//
// A verify fails on `curated-render-budget.test.js` and `worker-sessions-single-writer.test.js`; an
// auto-quarantine commit lands their cases in `tests/quarantine.json`, so the next HOLD PROBE replays
// both files on that tip with the runner in DEVELOPMENT mode, which SKIPS a quarantined case and exits 0.
// The probe read the skip as `pass`, returned `clear`, and advanced the fence (`probe_green`) with no fix
// in the tree. Rule: a pass needs POSITIVE evidence; anything less is
// `inconclusive`, never `clear` — and a quarantined case is its
// own `quarantined` outcome, never a pass and never a red, so the full gate decides.

describe('a replay with no executed case is `inconclusive`, never a pass', () => {
  // The two identities — both CTM test files whose cases the auto-quarantine excused.
  const SKIP_RENDER = failureIdentity.identityKey({ kind: 'test', phase: 'ctm-unit', key: `${CTM_DIR}/tests/curated-render-budget.test.js` });
  const SKIP_WRITER = failureIdentity.identityKey({ kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/worker-sessions-single-writer.test.js` });

  test('the replay is NEVER asked to bypass quarantine — a replay is diagnostic (development mode)', async () => {
    const { world } = holdWorld([SKIP_RENDER, SKIP_WRITER]);
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    await runTick(world, {
      deps: {
        rerun: async (args) => { seen.push(args); return { passed: false, seconds: 0.2 }; },
        afterValidated: async () => {},
      },
      calls, gateResult: failingGate,
    });

    assert.strictEqual(seen.length, 2, 'both held identities are replayed');
    assert.ok(seen.every((entry) => entry.bypassQuarantine === undefined),
      `no replay may request a quarantine bypass; got ${JSON.stringify(seen.map((entry) => entry.bypassQuarantine))}`);
    assert.strictEqual(calls.length, 1, 'the full gate decides');
  });

  test('`probeHold` reads no positive evidence (`passed` absent, or `skipped`) as `inconclusive` — never `clear`, never advance', async () => {
    // The two shapes the incident and its guard produce: a replay with NO `passed` field, and one the
    // launcher reports as skipped/quarantined. Both must be `inconclusive`.
    for (const fake of [{ seconds: 0.1 }, { passed: undefined, seconds: 0.1 }, { passed: null, seconds: 0.1 }, { skipped: true, seconds: 0.1 }]) {
      const { world } = holdWorld([SKIP_RENDER, SKIP_WRITER]);
      const state = {
        holdReason: 'new_failure', validated: world.base, tip: world.base,
        holdIdentities: [SKIP_RENDER, SKIP_WRITER], identities: [SKIP_RENDER, SKIP_WRITER],
      };
      const probe = await holdProbe.probeHold({
        ctx: ctxFor(world),
        due: { tip: 'a'.repeat(40), validated: world.base, target: 'main', config: {} },
        state,
        deps: { rerun: async () => fake },
      });
      const label = JSON.stringify(fake);

      assert.strictEqual(probe.verdict, 'inconclusive', label);
      assert.notStrictEqual(probe.verdict, 'clear', label);
      assert.deepStrictEqual(probe.results.map((row) => row.outcome), ['inconclusive', 'inconclusive'], label);
      assert.ok(probe.results.every((row) => typeof row.reason === 'string' && row.reason.length > 0),
        `an inconclusive row carries a reason; got ${JSON.stringify(probe.results)}`);
      assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), false,
        `${label}: an inconclusive probe never advances the fence`);
    }
  });

  test('the run does not advance and does not hold on the probe — the full gate decides', async () => {
    const { world } = holdWorld([SKIP_RENDER, SKIP_WRITER]);
    advance(world, 'moved.txt');
    const calls = [];

    const { result } = await runTick(world, {
      deps: { rerun: async () => ({ skipped: true, seconds: 0.1 }), afterValidated: async () => {} },
      calls,
    });

    assert.strictEqual(calls.length, 1, 'an inconclusive probe never stands in for the gate — it runs once');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'no probe row — a skip cleared nothing');
  });

  test('`rerunIdentityAtTip` threads NO release mode — `rerunOnBase` forces development mode itself', async () => {
    const identity = { kind: 'test', phase: '', key: `${CTM_DIR}/tests/one.test.js` };
    const opts = [];
    const real = train.rerunOnBase;
    train.rerunOnBase = async (cwd, o) => {
      opts.push(o);
      return { ranFiles: [identity.key], failedOnBase: [], unknown: [], outcomes: { [identity.key]: 'passed' }, aborted: false, logPath: null };
    };
    try {
      await tipRerun.rerunIdentityAtTip({ workdir: '/scratch', tip: 'a'.repeat(40), identity, root: '/scratch/landing', jobId: 'verify-main-probe', config: {} });
    } finally {
      train.rerunOnBase = real;
    }

    assert.strictEqual(Object.prototype.hasOwnProperty.call(opts[0], 'env'), false,
      'the module adds no `env` — `rerunOnBase` itself forces both release vars to 0');
  });

  test('a QUARANTINED base outcome is its own replay shape — never `passed`', async () => {
    const identity = { kind: 'test', phase: '', key: `${CTM_DIR}/tests/one.test.js` };
    const real = train.rerunOnBase;
    train.rerunOnBase = async () => ({
      ranFiles: [identity.key], failedOnBase: [], unknown: [], quarantined: [identity.key],
      outcomes: { [identity.key]: 'quarantined' }, aborted: false, logPath: null,
    });
    let result;
    try {
      result = await tipRerun.rerunIdentityAtTip({ workdir: '/scratch', tip: 'a'.repeat(40), identity, root: '/scratch/landing', jobId: 'verify-main-probe', config: {} });
    } finally {
      train.rerunOnBase = real;
    }

    assert.strictEqual(result.quarantined, true, 'the quarantined flag is set');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(result, 'passed'), false, 'never `passed`');
    assert.match(result.inconclusive, /is quarantined at the tip — the full gate decides/);
    assert.strictEqual(result.key, identity.key);
  });
});
