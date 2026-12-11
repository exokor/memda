'use strict';
// @test-inputs: ../lib/landing/merge-first.js ../lib/landing/verifier-hold-probe.js ../lib/landing/verifier-tip-rerun.js ../lib/landing/port-census.js ../lib/landing/failure-identity.js ../lib/landing/fence-decision.js ../lib/landing/gate.js ../lib/landing/fence-status.js ../lib/landing/fix-request.js ../lib/landing/queue.js
// The HOLD PROBE replays a hold's identities ALONE on the candidate tip, and ADVANCES the fence on a
// clear (zero gate runs). A STILL-RED probe settles the red early and the caller runs the full gate.
//
//   key round-trip  `parseIdentityKey(identityKey(x))` round-trips for test/lint/phase; malformed -> null.
//   still red       hold, tip fails k1 -> FULL gate, no `hold_probe` row, V moves (accounted red).
//   clearing        every probe passing -> the fence ADVANCES on the probe's own proof, ZERO gate runs;
//                   an INCONCLUSIVE probe -> the gate runs exactly once.
//   applicability   no probe when the switch is off, the hold reason is null/`load_attributed`, the fence
//                   differs, or THIS tip was already probed (`probeAt === due.tip` — a fence whose `tip` IS
//                   the candidate is still probed, because a per-identity replay can tell a flake from a
//                   real failure).
//   timeout         the probe passes `timeoutMs = 900000` by default and `60000` with
//                   `LAND_VERIFIER_PROBE_TIMEOUT_S=60`.
//   meta            five red tips -> five gate runs advancing V (accounted reds); the sixth tip gates too.
//
// The probe also applies to an `unclassified_fail` hold on the
// NARROWER set `holdNewIdentities`, never `holdIdentities` (which carries the uncovered phase and may be
// base-red). A null/empty set is an EMPTY probe set — nothing MEASURED — so it is `inconclusive` and the
// full gate runs. A null/empty `holdNewIdentities` -> no replay; and the kill switch.
//
// `holdNewIdentities` is the probe SET, not the REFERENCE SET — the corresponding cases live in
// `tests/landing-fence-probe-advance.test.js` (this file is at its budget).
// The whole-set cases at the end of this file — the probe measures EVERY held identity (no early exit), the hold is exactly the measured
// failing set, and an identity the budget did not reach is `unprobed`, never passing/failing/held.
//
// The worlds are scratch repositories (`tests/helpers/landing-world.js`) with `gate.runGate` STUBBED for
// the lifetime of each case, so nothing here spawns this repository's gate and a "gate run" is a counted
// call. The probe's own replay is injected through `deps.rerun`, so no test file or lint is executed.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const gate = require('../lib/landing/gate');
const fenceStatus = require('../lib/landing/fence-status');
const failureIdentity = require('../lib/landing/failure-identity');
const holdProbe = require('../lib/landing/verifier-hold-probe');
// The two readers the wiring case below uses — the fix request the settle
// writes and the queue job its quarantine enqueues (both INJECTED in `never-block-settle`'s own suite;
// here they are read from the world to prove `runVerifier` actually reached the settle at all).
const fixRequest = require('../lib/landing/fix-request');
const queue = require('../lib/landing/queue');

const { mkWorld, advanceTarget, runOk, metricLines, cleanup, killChildren } = require('./helpers/landing-world')
  .createWorldRegistry();
// The ONE reader a test uses for module SOURCE (it concatenates a split entry's manifest files when the
// entry has one), so the wiring pins below keep working across a mechanical split (tools/logical-source.js).
const { readLogicalSource } = require('./helpers/source-slice');
// The layout table every sibling landing test resolves project directories through, so nothing here
// spells one (tools/layout-literal-lint.js).
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');

// The layout, resolved — no case spells a project directory.
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];
// The installer project (create-memda), named by its package alias — the same spelling the sibling
// landing tests use, since the lint forbids spelling the directory itself.
const CREATE_MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/installer')];

// A landing test that asserts a GATE runs pins the legacy shape (common rules; `runVerifier` is
// unchanged by land-first, but a world that admits nothing must not depend on the switch).
const SAVED_LAND_FIRST = Object.prototype.hasOwnProperty.call(process.env, 'LAND_FIRST') ? process.env.LAND_FIRST : null;
// The probe's still-red arm now SETTLES — it writes the FAIL's fix request and
// enqueues its auto-quarantine job — so `verify-quarantine.js#holdForQuarantine` (merge-first.js:925)
// holds the NEXT tick until that job lands. That is the fix's point, but the cadence cases in this file
// ("five red tips -> five probe rows") measure the PROBE's own re-run, not the aware hold.
// The hold is switched off for the file so those cases keep measuring cadence; the settle itself still
// runs (it is what the still-red/meta fixtures now exercise), and the wiring case at the end reads its rows.
const SAVED_QUARANTINE_AWARE = Object.prototype.hasOwnProperty.call(process.env, 'LAND_VERIFY_QUARANTINE_AWARE') ? process.env.LAND_VERIFY_QUARANTINE_AWARE : null;
before(() => { process.env.LAND_FIRST = '0'; process.env.LAND_VERIFY_QUARANTINE_AWARE = '0'; });
after(() => {
  if (SAVED_LAND_FIRST === null) delete process.env.LAND_FIRST;
  else process.env.LAND_FIRST = SAVED_LAND_FIRST;
  if (SAVED_QUARANTINE_AWARE === null) delete process.env.LAND_VERIFY_QUARANTINE_AWARE;
  else process.env.LAND_VERIFY_QUARANTINE_AWARE = SAVED_QUARANTINE_AWARE;
});

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The switch is read from the environment on every call, so a case saves and restores it itself.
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
const K_LINT = failureIdentity.identityKey({ kind: 'lint', phase: 'ctm-lint', key: 'node tools/lint-parallel.js' });
// The live shape — an UNCOVERED single-command phase (`privacy`), which is what drives the hold to
// `unclassified_fail`. It names no command and no directory, so it is never replayable.
const K_PHASE = failureIdentity.identityKey({ kind: 'phase', phase: 'privacy', key: 'privacy' });

function ctxFor(world) {
  return { cwd: world.repo, root: path.join(world.repo, '.git', 'landing'), common: path.join(world.repo, '.git') };
}

// A world whose fence is at V and carries a `new_failure` hold with `holdIdentities`. main then moves
// PAST V, which is what makes a verifier run due on a tip the hold was not raised on.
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

// A fence-state carrying `unclassified_fail` — an uncovered single-command phase named nothing triage
// could prove base-red — the FULL `holdIdentities` carrying that phase, and the introduced subset in
// `holdNewIdentities`.
function unclassifiedWorld({ holdIdentities = [K_PHASE, K2], holdNewIdentities = [K1] } = {}) {
  const world = mkWorld();
  const ctx = ctxFor(world);
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  fenceStatus.noteFenceObservation(ctx.root, {
    validated: world.base, tip: world.base, verdict: 'FAIL', identities: holdIdentities,
    advanced: false, holdReason: 'unclassified_fail', holdJobId: 'verify-main-old', holdIdentities, holdNewIdentities,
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

// A replay that FAILS the first identity it is asked about and PASSES the rest — the still-red shape.
function failingRerun(targets = [K1], seen = []) {
  const wanted = new Set(targets);
  return async ({ identity, tip, timeoutMs }) => {
    seen.push({ key: failureIdentity.identityKey(identity), tip, timeoutMs });
    return wanted.has(failureIdentity.identityKey(identity))
      ? { passed: false, seconds: 0.25 }
      : { passed: true, seconds: 0.25 };
  };
}

// A `still_red` probe writes no row/observation — it SETTLES the red and returns `null`. A case
// asserting "no advance, the gate decided" must give the gate a FAIL (runTick's stub returns PASS).
function failingGate(log = '[test-gate] >>> ctm-tests\n[test-suite] FAILED (1 file(s)):\n  - tests/one.test.js\n') {
  return (gateCtx) => {
    fs.writeFileSync(gateCtx.logFile, log);
    return {
      verdict: 'FAIL', reason: 'fixture: one test failed', seconds: 1,
      dirtyPaths: [], logPath: gateCtx.logFile, hash: 'fixture-gates-hash', selection: null, shadow: null,
    };
  };
}

// ================================================================================================
// parseIdentityKey is the exact inverse of identityKey
// ================================================================================================

describe('parseIdentityKey round-trips every identity kind', () => {
  test('test / lint / phase identities (including the EMPTY phase a test carries) round-trip', () => {
    const identities = [
      { kind: 'test', phase: '', key: `${CTM_DIR}/tests/x.test.js` },
      { kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/y.test.js` },
      { kind: 'lint', phase: 'ctm-lint', key: 'node tools/lint-parallel.js --config lint/lint-chain.json' },
      { kind: 'lint', phase: 'memda-lint', key: 'npm run lint' },
      { kind: 'phase', phase: 'export-layout', key: 'export-layout' },
    ];
    for (const identity of identities) {
      assert.deepStrictEqual(failureIdentity.parseIdentityKey(failureIdentity.identityKey(identity)), identity);
    }
    // The middle field is EMPTY for a test identity — the split must not collapse it.
    assert.deepStrictEqual(
      failureIdentity.parseIdentityKey('test\u0000\u0000a.test.js'),
      { kind: 'test', phase: '', key: 'a.test.js' },
    );
    // A fourth field means the string is not a triple this module wrote: null, never a partial parse.
    assert.strictEqual(
      failureIdentity.parseIdentityKey('test\u0000p\u0000a\u0000b'),
      null,
      'a four-field key is not an identity this module wrote',
    );
  });

  test('malformed keys are null, never guessed at', () => {
    for (const bad of [null, undefined, 42, {}, [], '', 'test', 'test\u0000only-two-fields', 'nonsense\u0000p\u0000k', 'Test\u0000p\u0000k']) {
      assert.strictEqual(failureIdentity.parseIdentityKey(bad), null, JSON.stringify(bad));
    }
  });
});

// ================================================================================================
// A still-red hold SETTLES early and the FULL gate decides
// ================================================================================================
//
// The earlier rule ("a still-red hold never starts the gate") was reversed: the probe may measure the
// red and settle its fix/quarantine, but never stand in for the verdict — the caller runs the FULL gate.
// The MEASUREMENT is asserted via `probeHold`; the run-level claim is that the gate runs and no row is
// written; the settle makes the red accounted, so the gate FAIL then advances V.

describe('a still-red hold settles early and the full gate decides', () => {
  test('k1 still fails: the FULL gate RUNS, no `hold_probe` row, and the accounted rule advances V', async () => {
    const { world } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    const { result } = await runTick(world, { deps: { rerun: failingRerun([K1], seen), afterValidated: async () => {} }, calls, gateResult: failingGate() });

    assert.strictEqual(calls.length, 1, 'a still-red probe never replaces the full verify — the gate RUNS once');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));
    assert.strictEqual(seen.length, 2, 'BOTH held identities are replayed — the early exit is gone');
    assert.deepStrictEqual(seen.map((entry) => entry.key), [K1, K2], 'k1 fails, and k2 is still measured');
    assert.strictEqual(seen[0].tip, tip, 'the replay runs on the CANDIDATE tip, never on the fence');
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'the probe writes no verdict row — the gate’s own row is the only one');
    assert.strictEqual(result.fence, 'advance_accounted', 'the settled red is owned at decision time');
    assert.strictEqual(validatedTip(world), tip, 'V moves onto the tip the gate failed on');
  });

  test('the probe measures the WHOLE held set (no early exit) and reports the measured failing subset', async () => {
    const { world } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const seen = [];

    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip, validated: world.base, target: 'main', config: {} },
      state: readFence(world),
      deps: { rerun: failingRerun([K1], seen) },
    });

    assert.strictEqual(probe.verdict, 'still_red');
    assert.deepStrictEqual(probe.keys, [K1, K2], 'every held identity is in the probe set');
    assert.deepStrictEqual(seen.map((entry) => entry.key), [K1, K2], 'k1 fails, and k2 is still measured');
    assert.strictEqual(seen[0].tip, tip, 'the replay runs on the CANDIDATE tip');
    assert.deepStrictEqual(probe.failing, [K1], 'the MEASURED failing set is exactly k1');
    assert.deepStrictEqual(probe.unprobed, [], 'nothing was left unprobed');
    assert.deepStrictEqual(probe.results, [
      { key: K1, outcome: 'fail', seconds: 0.25 },
      { key: K2, outcome: 'pass', seconds: 0.25 },
    ], 'the probe carries every outcome it measured, not just the first failure');
  });

  test('lints are replayed before tests, and the whole set is measured', async () => {
    const { world } = holdWorld([K1, K_LINT]);
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    await runTick(world, { deps: { rerun: failingRerun([K_LINT], seen), afterValidated: async () => {} }, calls, gateResult: failingGate() });

    assert.strictEqual(calls.length, 1, 'the full gate runs');
    assert.deepStrictEqual(seen.map((entry) => entry.key), [K_LINT, K1],
      'the lint runs first, then the test — the probe measures the whole set');
  });

  test('the probe set drops identities that cannot be replayed alone (a `phase` identity)', async () => {
    // The `failing: phase=…` identity names no command and no directory, so `rerunnable()` is false and
    // the probe never tries it: the runnable test identity alone decides.
    const phase = failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests' });
    const { world } = holdWorld([phase, K2]);
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    await runTick(world, { deps: { rerun: failingRerun([K2], seen), afterValidated: async () => {} }, calls, gateResult: failingGate() });

    assert.deepStrictEqual(seen.map((entry) => entry.key), [K2]);
    assert.strictEqual(calls.length, 1, 'the full gate runs');
  });
});

// ================================================================================================
// A probe that clears ADVANCES the fence; one that measures nothing lets the full gate decide
// ================================================================================================

describe('a clearing probe advances the fence, and the gate does not run', () => {
  test('every probed identity passes: the fence advances on the probe’s proof, with no gate run', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const calls = [];

    const { result } = await runTick(world, { deps: { rerun: async () => ({ passed: true, seconds: 0.25 }), afterValidated: async () => {} }, calls });

    assert.strictEqual(calls.length, 0, 'the probe’s proof is the run — the full gate is NEVER started');
    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(result.advanced, true, 'a clear probe advances the fence');
    assert.strictEqual(result.tip, tip);
    assert.strictEqual(validatedTip(world), tip, 'the probe’s proof moved `refs/landing/validated/main` onto the probed tip');
    assert.strictEqual(verifyRows(world)[0].fence, 'hold_probe');
    assert.strictEqual(verifyRows(world)[0].reason, 'probe_green', 'a distinct reason marks the advance');
    assert.strictEqual(readFence(world).holdReason, null, 'an advance clears the hold');
  });

  test('an INCONCLUSIVE probe is never a hold: the gate runs once', async () => {
    const { world } = holdWorld([K1, K2]);
    advance(world, 'moved.txt');
    const calls = [];

    const { result } = await runTick(world, {
      deps: {
        rerun: async ({ identity }) => (failureIdentity.identityKey(identity) === K1
          ? { inconclusive: 'the tip rerun was stopped', seconds: 0.1 }
          : { passed: true, seconds: 0.1 }),
        afterValidated: async () => {},
      },
      calls,
    });

    assert.strictEqual(calls.length, 1, 'an unmeasured identity never holds the fence');
    assert.strictEqual(result.verdict, 'PASS');
  });

  test('an empty probe set (no replayable identity) is `inconclusive`, not a hold', async () => {
    const phase = failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests' });
    const { world } = holdWorld([phase]);
    advance(world, 'moved.txt');
    const calls = [];
    const seen = [];

    await runTick(world, { deps: { rerun: failingRerun([], seen), afterValidated: async () => {} }, calls });

    assert.strictEqual(seen.length, 0, 'nothing replayable is attempted');
    assert.strictEqual(calls.length, 1, 'so the gate runs');
  });
});

// ================================================================================================
// When the probe does not apply
// ================================================================================================

describe('the applicability rule', () => {
  const due = { tip: 'b'.repeat(40), validated: 'a'.repeat(40), target: 'main' };
  const holding = { holdReason: 'new_failure', validated: 'a'.repeat(40), tip: 'c'.repeat(40) };

  test('probeApplies is true for a new_failure hold on the SAME fence unless THIS tip was already probed', () => {
    assert.strictEqual(holdProbe.probeApplies({ state: holding, due }), true);
    assert.strictEqual(holdProbe.probeApplies({ state: { ...holding, holdReason: null }, due }), false);
    assert.strictEqual(holdProbe.probeApplies({ state: { ...holding, holdReason: 'load_attributed' }, due }), false);
    assert.strictEqual(holdProbe.probeApplies({ state: { ...holding, validated: 'd'.repeat(40) }, due }), false);
    // `tip` no longer decides — a fence whose `tip` IS the candidate tip is still probeable…
    assert.strictEqual(holdProbe.probeApplies({ state: { ...holding, tip: due.tip }, due }), true);
    // …the re-key is `probeAt`: only a tip a PREVIOUS probe already measured is suppressed.
    assert.strictEqual(holdProbe.probeApplies({ state: { ...holding, probeAt: due.tip }, due }), false);
    assert.strictEqual(holdProbe.probeApplies({ state: null, due }), false);
    assert.strictEqual(holdProbe.probeApplies({ state: holding, due: null }), false);
    assert.strictEqual(holdProbe.probeApplies({}), false);
  });

  test('the probe set is the fence’s keys, parsed and filtered, lints before tests', () => {
    const phase = failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests' });
    assert.deepStrictEqual(
      holdProbe.probeIdentities({ holdIdentities: [K1, K_LINT, phase] }).map((identity) => identity.kind),
      ['lint', 'test'],
      'a `phase` identity is not replayable, and lints come first',
    );
    assert.deepStrictEqual(holdProbe.probeIdentities({ holdIdentities: [phase] }), []);
    assert.deepStrictEqual(holdProbe.probeIdentities({}), []);
    assert.deepStrictEqual(holdProbe.probeIdentities(null), []);
    // A key this module never wrote is dropped, not guessed at: an empty probe set is `clear`.
    assert.deepStrictEqual(holdProbe.probeIdentities({ holdIdentities: ['not-an-identity'] }), []);
  });

  test('the switch is on in source and off only on request, read per call', async () => {
    await withEnv('LAND_VERIFIER_HOLD_PROBE', null, () => {
      assert.strictEqual(holdProbe.holdProbeEnabled(), true, 'the source default');
      assert.strictEqual(holdProbe.probeApplies({ state: holding, due }), true);
    });
    await withEnv('LAND_VERIFIER_HOLD_PROBE', '0', () => {
      assert.strictEqual(holdProbe.holdProbeEnabled(), false);
      assert.strictEqual(holdProbe.probeApplies({ state: holding, due }), false, 'the kill switch');
    });
    assert.strictEqual(process.env.LAND_VERIFIER_HOLD_PROBE, undefined, 'and the flag is not left set');
  });

  test('with the switch OFF a still-red hold runs the gate exactly as before', async () => {
    const { world } = holdWorld([K1, K2]);
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    await withEnv('LAND_VERIFIER_HOLD_PROBE', '0', async () => {
      await runTick(world, { deps: { rerun: failingRerun([K1], seen), afterValidated: async () => {} }, calls });
    });

    assert.strictEqual(seen.length, 0, 'the probe is never consulted');
    assert.strictEqual(calls.length, 1, 'the full gate runs');
  });

  test('a fence whose tip IS the candidate tip IS probed when probeAt is not that tip', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    // The gate path wrote this observation: `tip` is the candidate, `probeAt` was never set — the exact
    // shape `state.tip === due.tip` used to suppress. A per-identity replay can still tell a flake from a
    // real failure, so the guard is keyed on `probeAt` and the probe fires here.
    fenceStatus.noteFenceObservation(ctx.root, {
      validated: world.base, tip, verdict: 'FAIL', identities: [K1],
      advanced: false, holdReason: 'new_failure', holdJobId: 'verify-main-tip', holdIdentities: [K1, K2],
    });
    const seen = [];
    const calls = [];

    await runTick(world, { deps: { rerun: failingRerun([K1], seen), afterValidated: async () => {} }, calls, gateResult: failingGate() });

    assert.strictEqual(seen.length, 2, 'both held identities are replayed at the candidate tip');
    assert.strictEqual(calls.length, 1, 'k1 is still red, so the FULL gate decides');
  });
});

// ================================================================================================
// The per-identity bound
// ================================================================================================

describe('the probe timeout', () => {
  test('probeTimeoutMs is 900 s by default and follows LAND_VERIFIER_PROBE_TIMEOUT_S', async () => {
    await withEnv('LAND_VERIFIER_PROBE_TIMEOUT_S', null, () => {
      assert.strictEqual(holdProbe.probeTimeoutMs(), 900000, 'the source default');
    });
    await withEnv('LAND_VERIFIER_PROBE_TIMEOUT_S', '60', () => {
      assert.strictEqual(holdProbe.probeTimeoutMs(), 60000);
    });
    assert.strictEqual(process.env.LAND_VERIFIER_PROBE_TIMEOUT_S, undefined, 'and the flag is not left set');
  });

  test('the bound reaches every replay — 900000 by default, 60000 under the env override', async () => {
    const first = holdWorld([K1]);
    advance(first.world, 'moved.txt');
    const seen = [];
    await runTick(first.world, { deps: { rerun: failingRerun([K1], seen), afterValidated: async () => {} } });
    assert.strictEqual(seen[0].timeoutMs, 900000);

    const second = holdWorld([K1]);
    advance(second.world, 'moved.txt');
    const overridden = [];
    await withEnv('LAND_VERIFIER_PROBE_TIMEOUT_S', '60', async () => {
      await runTick(second.world, { deps: { rerun: failingRerun([K1], overridden), afterValidated: async () => {} } });
    });
    assert.strictEqual(overridden[0].timeoutMs, 60000);
  });
});

// ================================================================================================
// Enforcement — the wiring is in `runVerifier`, before the gate
// ================================================================================================

describe('runVerifier consults the probe BEFORE it calls the gate', () => {
  test('`holdBeforeGate` is called ahead of `gate.runGate` inside `runVerifier`', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'merge-first.js'), 'utf8');
    const start = source.indexOf('async function runVerifier(');
    assert.ok(start > 0, 'runVerifier is where the wiring expects it');
    const rest = source.slice(start);
    const end = rest.indexOf('\nasync function ', 1);
    const body = end === -1 ? rest : rest.slice(0, end);
    const probe = body.indexOf('holdProbe.holdBeforeGate(');
    const gateCall = body.indexOf('gate.runGate(');
    assert.ok(probe > 0, 'runVerifier consults the hold probe');
    assert.ok(gateCall > 0, 'runVerifier still runs the gate');
    assert.ok(probe < gateCall, 'the probe decision comes BEFORE the full gate');
    const helper = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'verifier-hold-probe.js'), 'utf8');
    assert.ok(helper.includes("fence: 'hold_probe'"), 'and a CLEARED probe records its own fence code (the still-red arm writes no row)');
    assert.ok(helper.includes('`${jobId}-probe`'), 'the replay never shares the run’s own job id / log');
  });

  // The census verdict is only
  // worth measuring if the ONE call site that feeds the fence hands it over. `runVerifier`'s own body is
  // sliced out (never a whole-file grep: `identitiesFromLog` has other callers) and the argument is
  // pinned VERBATIM — `=== true`, deliberately, mirroring `failure-identity.js#runStarved`'s contract so
  // a truthy string can never promote a run to `load_attributed`.
  test('the fence-feeding parse inside `runVerifier` passes the census verdict', () => {
    const source = readLogicalSource(`${CTM_DIR}/lib/landing/merge-first.js`);
    const start = source.indexOf('async function runVerifier(');
    assert.ok(start > 0, 'runVerifier is where the wiring expects it');
    const rest = source.slice(start);
    const end = rest.indexOf('\nasync function ', 1);
    const body = end === -1 ? rest : rest.slice(0, end);
    const call = body.indexOf('failureIdentity.identitiesFromLog(');
    assert.ok(call > 0, 'runVerifier parses this run’s own log');
    const expected = 'failureIdentity.identitiesFromLog(logText, { portStarved: deps.portStarved === true, root: workdir })';
    assert.ok(
      body.startsWith(expected, call),
      `the fence-feeding call must pass the census verdict; found ${JSON.stringify(body.slice(call, call + expected.length + 40))}`,
    );
    // And it is the OBJECT the preflight mutated, never a copy: `holdBeforeGate` is called with this same
    // `deps` further up the same body (the `portPreflight` write `deps.portStarved = …` rides on it).
    // The call string is UNCHANGED by the injected ref mover — `runVerifier` sets `deps.advance`
    // on this very object one line above (pinned in `landing-fence-probe-advance.test.js`), so a spread
    // copy here would silently drop `portStarved` and must stay forbidden.
    assert.ok(body.includes('holdProbe.holdBeforeGate({ ctx, due, base, jobId: job.id, deps })'),
      'and it is the same `deps` object the preflight wrote to');
  });
});

// ================================================================================================
// Meta — a probe storm cannot starve or loop
// ================================================================================================

describe('meta — five red tips each run the full gate and advance V; the sixth gates too', () => {
  test('five red tips -> five gate runs, V at tips[4]; the sixth run gates again (the hold was cleared)', async () => {
    const { world } = holdWorld([K1]);
    const calls = [];
    const tips = [];

    for (let round = 0; round < 5; round += 1) {
      tips.push(advance(world, `moved-${round}.txt`));
      const { result } = await runTick(world, {
        deps: { rerun: async () => ({ passed: false, seconds: 0.25 }), afterValidated: async () => {} },
        calls,
        gateResult: failingGate(),
      });
      assert.notStrictEqual(result.fence, 'hold_probe', `round ${round}`);
      assert.strictEqual(result.tip, tips[round]);
    }

    assert.strictEqual(calls.length, 5, 'five red tips ran five FULL gates — the probe never short-circuits a red');
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'the probe writes no verdict row of its own on the still-red path');
    // The settled red is accounted, so V follows each failed tip; no hold is left to probe.
    assert.strictEqual(validatedTip(world), tips[4], 'V follows the tip the gate failed on');

    // The sixth tip clears; with no hold to probe the FULL gate runs and advances V, as any PASS does.
    const cleared = advance(world, 'cleared.txt');
    const { result } = await runTick(world, {
      deps: { rerun: async () => ({ passed: true, seconds: 0.25 }), afterValidated: async () => {} },
      calls,
    });
    assert.strictEqual(calls.length, 6, 'no hold is left to probe — the sixth tip gates too');
    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(result.advanced, true, 'the clearing tip advances the fence');
    assert.strictEqual(result.tip, cleared);
    assert.strictEqual(validatedTip(world), cleared, 'the fence moved onto the clearing tip');
    assert.strictEqual(readFence(world).holdReason, null);
  });
});

// ================================================================================================
// The probe on an UNCLASSIFIED hold
// ================================================================================================

describe('an unclassified hold probes holdNewIdentities and re-states its ORIGINAL reason', () => {
  test('k1 still fails: the full gate runs, and the probe set is the introduced subset', async () => {
    const { world } = unclassifiedWorld({ holdIdentities: [K_PHASE, K2], holdNewIdentities: [K1] });
    const tip = advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    await runTick(world, { deps: { rerun: failingRerun([K1], seen), afterValidated: async () => {} }, calls, gateResult: failingGate() });

    assert.strictEqual(calls.length, 1, 'the full gate runs');
    assert.deepStrictEqual(seen.map((entry) => entry.key), [K1],
      'the probe set is holdNewIdentities only — never the uncovered phase, never an identity that may be base-red');
    assert.strictEqual(seen[0].tip, tip, 'the replay runs on the CANDIDATE tip');
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'the probe writes no verdict row — the gate decides');
  });

  test('a hold whose introduced subset PASSES is still `inconclusive` while the WHOLE hold is unmeasured', async () => {
    // This does NOT assert `clear` + advance on a green introduced subset — the whole hold is unmeasured.
    const { world } = unclassifiedWorld({ holdIdentities: [K_PHASE, K2], holdNewIdentities: [K1] });
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];
    const passing = async ({ identity, tip: replayTip }) => {
      seen.push({ key: failureIdentity.identityKey(identity), tip: replayTip });
      return { passed: true, seconds: 0.25 };
    };

    const { result } = await runTick(world, { deps: { rerun: passing, afterValidated: async () => {} }, calls });

    assert.deepStrictEqual(seen.map((entry) => entry.key), [K1], 'only the introduced subset is replayed');
    assert.strictEqual(calls.length, 1, 'the uncovered phase and the unproven row keep the hold — the full gate runs');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'no probe row — nothing here cleared anything');
  });
});

describe('a null or empty holdNewIdentities is an EMPTY probe set, so the gate runs', () => {
  test('null and [] both mean `inconclusive`: no replay call, the full gate decides', async () => {
    for (const holdNewIdentities of [null, []]) {
      const { world } = unclassifiedWorld({ holdIdentities: [K_PHASE, K2], holdNewIdentities });
      advance(world, 'moved.txt');
      const seen = [];
      const calls = [];

      await runTick(world, { deps: { rerun: failingRerun([K1, K2], seen), afterValidated: async () => {} }, calls });

      assert.strictEqual(seen.length, 0, `nothing replayable (${JSON.stringify(holdNewIdentities)})`);
      assert.strictEqual(calls.length, 1, 'so the full gate runs');
    }
  });
});

describe('LAND_VERIFIER_PROBE_UNCLASSIFIED is on in source and off only on request', () => {
  const due = { tip: 'b'.repeat(40), validated: 'a'.repeat(40), target: 'main' };
  const unclassified = { holdReason: 'unclassified_fail', validated: 'a'.repeat(40), tip: 'c'.repeat(40) };
  const newFailure = { ...unclassified, holdReason: 'new_failure' };

  test('the switch is read per call, and does not disturb the new_failure rule', async () => {
    await withEnv('LAND_VERIFIER_PROBE_UNCLASSIFIED', null, () => {
      assert.strictEqual(holdProbe.holdProbeUnclassifiedEnabled(), true, 'the source default');
      assert.strictEqual(holdProbe.probeApplies({ state: unclassified, due }), true);
      assert.strictEqual(holdProbe.probeApplies({ state: newFailure, due }), true);
    });
    await withEnv('LAND_VERIFIER_PROBE_UNCLASSIFIED', '0', () => {
      assert.strictEqual(holdProbe.holdProbeUnclassifiedEnabled(), false);
      assert.strictEqual(holdProbe.probeApplies({ state: unclassified, due }), false, 'the kill switch');
      assert.strictEqual(holdProbe.probeApplies({ state: newFailure, due }), true, 'the new_failure behaviour is untouched');
    });
    assert.strictEqual(process.env.LAND_VERIFIER_PROBE_UNCLASSIFIED, undefined, 'and the flag is not left set');
  });

  test('with the switch OFF an unclassified hold runs the gate exactly as it did before the unclassified probe', async () => {
    const { world } = unclassifiedWorld();
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    await withEnv('LAND_VERIFIER_PROBE_UNCLASSIFIED', '0', async () => {
      await runTick(world, { deps: { rerun: failingRerun([K1], seen), afterValidated: async () => {} }, calls });
    });

    assert.strictEqual(seen.length, 0, 'the probe is never consulted');
    assert.strictEqual(calls.length, 1, 'the full gate runs');
  });
});

// ================================================================================================
// The census verdict reaches the FENCE, on the production path
// ================================================================================================
//
// `port-census.js` MEASURES the box's ephemeral-port headroom before the gate, and
// `failure-identity.js#identitiesFromLog({ portStarved })` marks every identity `loadAttributed`, which is
// what makes `fenceDecision` answer `hold_load` instead of blaming the tip — inert until the ONE call site
// that feeds the fence (`runVerifier`) hands the verdict over. The cases below drive the REAL `runVerifier`
// over a stubbed gate and inject the census through `deps.censusProbe` (the seam `portPreflight` reads);
// `deps.portStarved` is never hand-set — the point is that the verdict travelled from the measurement.
//   starved  a FAILING run on a STARVED census holds with the LOAD reason, never a code red; the fence holds.
//   control  NOT starved, or UNAVAILABLE, still holds as `new_failure` — the outcome before the census.

// The gate transcript a FAILING run leaves: one phase header and one failed test row. `train-log-parser.js`
// derives the project directory from the phase (`ctm-tests` -> THIS project), so no directory is spelled.
const FAILING_GATE_LOG = [
  '[test-gate] >>> ctm-tests',
  '[test-suite] FAILED (1 file(s)):',
  '  - tests/one.test.js',
  '',
].join('\n');

// The ONE identity that transcript names — the red the fence is asked to hold on.
const FAILING_IDENTITY = failureIdentity.identityKey({
  kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/one.test.js`,
});

// The kernel's own ephemeral range (32768 60999 -> `total = last - first + 1`), so the arithmetic the
// census applies is the real one: `starved` iff `estab > total * fraction` (default fraction 0.5).
const EPHEMERAL = Object.freeze({ first: 32768, last: 60999, total: 28232 });
// 27232 > 14116: starved. 12 is not. A probe with nothing to report is `unavailable`, never "starved".
const STARVED_PROBE = async () => ({ ephemeral: { ...EPHEMERAL }, estab: EPHEMERAL.total - 1000 });
const CALM_PROBE = async () => ({ ephemeral: { ...EPHEMERAL }, estab: 12 });
const UNAVAILABLE_PROBE = async () => ({ ephemeral: null, estab: null });

// A verifier world whose fence stands at V and whose landing policy has the base-rerun classification
// switched OFF (`landing.triage: false` -> `maxFiles: 0`). Triage is deliberately not part of this case:
// the census verdict is applied to the identity SET before any classification reads it (`identitiesFromLog`
// is the first reader), and a real base rerun would spawn this repository's launcher inside a scratch
// world that has none.
function censusWorld() {
  const world = mkWorld();
  const config = path.join(world.repo, '.ctm.json');
  const parsed = JSON.parse(fs.readFileSync(config, 'utf8'));
  parsed.landing.triage = false;
  fs.writeFileSync(config, `${JSON.stringify(parsed, null, 2)}\n`);
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: the base rerun is off']);
  const validated = runOk(world.repo, ['rev-parse', 'main']).trim();
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', validated]);
  return { world, validated, tip: advanceTarget(world, 'moved.txt', 'moved\n', 'main: somebody else landed') };
}

// ONE verifier run whose gate FAILS, with the census probe injected at the preflight's own seam. The
// never-block settle is off for this case (it is not what these cases measure, and it takes side effects on a
// hold this case only wants to read); `@test-inputs` and `LAND_FIRST=0` are already handled by the file's
// own hooks.
async function runFailingTick(probe) {
  const { world, validated, tip } = censusWorld();
  const calls = [];
  const { result } = await withEnv('LAND_NEVER_BLOCK', '0', () => runTick(world, {
    deps: { censusProbe: probe, afterValidated: async () => {} },
    calls,
    gateResult: (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, FAILING_GATE_LOG);
      return {
        verdict: 'FAIL', reason: 'fixture: one test failed', seconds: 1,
        dirtyPaths: [], logPath: gateCtx.logFile, hash: 'fixture-gates-hash', selection: null, shadow: null,
      };
    },
  }));
  return { world, validated, tip, calls, result };
}

function censusRows(world) {
  return metricLines(world).filter((row) => row.event === 'port_census');
}

describe('a starved box is a LOAD hold, never a code red', () => {
  test('the census reports starved -> `hold_load` / `load_attributed`, and the fence does not move', async () => {
    const { world, validated, tip, calls, result } = await runFailingTick(STARVED_PROBE);

    assert.strictEqual(calls.length, 1, 'the fence was not holding, so the full gate ran');
    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(result.tip, tip);
    assert.strictEqual(result.fence, 'hold_load', JSON.stringify(result));
    assert.notStrictEqual(result.fence, 'hold', 'a starved box is never a CODE red');
    assert.deepStrictEqual(result.identities, [FAILING_IDENTITY], 'the red is still named — it is just attributed to the box');

    // The census really was taken, through the preflight the caller drives — the measurement the verdict
    // had to travel FROM.
    const census = censusRows(world);
    assert.strictEqual(census.length, 1, JSON.stringify(census));
    assert.strictEqual(census[0].starved, true);
    assert.strictEqual(census[0].estab, EPHEMERAL.total - 1000);

    const rows = verifyRows(world);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].fence, 'hold_load', 'the fence code the run answered');

    const fence = readFence(world);
    assert.strictEqual(fence.holdReason, 'load_attributed', 'the reason is the LOAD one');
    assert.strictEqual(fence.tip, tip);
    assert.deepStrictEqual(fence.holdIdentities, [FAILING_IDENTITY], 'the actionable list is the load-attributed identities');
    assert.strictEqual(validatedTip(world), validated, 'the validated ref does not move');
  });
});

describe('the control: without starvation the same run is a NEW FAILURE', () => {
  test('the census reports NOT starved -> `hold` / `new_failure`, the outcome before the census', async () => {
    const { world, validated, calls, result } = await runFailingTick(CALM_PROBE);

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(result.fence, 'hold', JSON.stringify(result));
    assert.deepStrictEqual(result.identities, [FAILING_IDENTITY]);

    const census = censusRows(world);
    assert.strictEqual(census.length, 1, JSON.stringify(census));
    assert.strictEqual(census[0].starved, false);

    const rows = verifyRows(world);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].fence, 'hold', 'the control: a code red, NOT `hold_load`');

    const fence = readFence(world);
    assert.strictEqual(fence.holdReason, 'new_failure', 'the wiring does not over-attribute');
    assert.deepStrictEqual(fence.holdIdentities, [FAILING_IDENTITY]);
    assert.strictEqual(validatedTip(world), validated, 'a code red never advances the fence either');
  });

  test('an UNAVAILABLE census is not a starved one: an unmeasured box keeps the old behaviour', async () => {
    const { world, validated, calls, result } = await runFailingTick(UNAVAILABLE_PROBE);

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(result.fence, 'hold', JSON.stringify(result));

    const census = censusRows(world);
    assert.strictEqual(census.length, 1, JSON.stringify(census));
    assert.strictEqual(census[0].starved, false);
    assert.strictEqual(census[0].unavailable, true);

    assert.strictEqual(readFence(world).holdReason, 'new_failure', 'an unmeasured box is not a starved box');
    assert.strictEqual(validatedTip(world), validated);
  });
});

// ================================================================================================
// The hold is
// the MEASURED failing set, and the probe measures the WHOLE set
// ================================================================================================
//
// The probe must measure the WHOLE set, not stop at its first failure: an early exit writes the whole
// PRE-LOOP list back as the hold, so a test the probe had just proved GREEN stays held and the hold's
// size becomes a fact about test order, not about the tree.
//
//   - 8 held identities, 1 fails and 7 pass at the probed tip ⇒ `holdIdentities` is EXACTLY
//     that 1, and `holdUnprobed` is empty.
//   - the whole-probe budget (`LAND_VERIFY_PROBE_TOTAL_S`, default 1800 s) exhausted ⇒ the
//     identities it did not reach land in `holdUnprobed` and NEVER in `holdIdentities`.
//   - the number of `rerunIdentityAtTip` calls equals the size of the probe set — asserted on
//     CALL COUNT, so a re-added early exit cannot be satisfied by a lucky ordering.
//   - an identity already FIXED at the probed tip is never listed.
//
// The budget's clock is injected (`deps.now`, the seam `lib/landing/forward.js` already uses) so the
// exhaustion case is deterministic and never depends on how loaded the box is.

// N replayable `test` identities, with the non-empty phase an identity requires, in probe order.
function testIdentities(count) {
  return Array.from({ length: count }, (unused, index) => failureIdentity.identityKey({
    kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/probe-${index}.test.js`,
  }));
}

describe('8 held identities, 1 still red: the measured failing set is exactly that 1', () => {
  test('7 green identities drop out of the measured set; the one still-red identity is the whole hold', async () => {
    const held = testIdentities(8);
    const stillRed = held[3];
    const { world } = holdWorld(held);
    const tip = advance(world, 'moved.txt');
    const seen = [];

    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip, validated: world.base, target: 'main', config: {} },
      state: readFence(world),
      deps: { rerun: failingRerun([stillRed], seen) },
    });

    assert.strictEqual(probe.verdict, 'still_red');
    assert.strictEqual(seen.length, 8, 'all 8 identities are replayed');
    assert.deepStrictEqual(probe.failing, [stillRed],
      'the MEASURED failing set is exactly the one still-red identity — the 7 greens are not held');
    assert.deepStrictEqual(probe.unprobed, [], 'nothing was left unprobed');
    assert.strictEqual(probe.tip, tip, 'the probe ran at the candidate tip');
  });
});

describe('the whole-probe budget bounds the probe, and unprobed is its own state', () => {
  test('past the budget the unreached identities are `unprobed`, never `failing`', async () => {
    const held = testIdentities(4);
    const { world } = holdWorld(held);
    const tip = advance(world, 'moved.txt');
    const seen = [];
    // A 1 s budget and a replay that burns 600 ms per identity: the first two are measured (the first
    // fails), and the last two are never reached.
    let clock = 0;
    const rerun = async ({ identity }) => {
      const key = failureIdentity.identityKey(identity);
      seen.push(key);
      clock += 600;
      return key === held[0] ? { passed: false, seconds: 0.25 } : { passed: true, seconds: 0.25 };
    };

    const probe = await withEnv('LAND_VERIFY_PROBE_TOTAL_S', '1', () => holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip, validated: world.base, target: 'main', config: {} },
      state: readFence(world),
      deps: { rerun, now: () => clock },
    }));

    assert.deepStrictEqual(seen, [held[0], held[1]], 'the budget stopped the probe after two identities');
    assert.strictEqual(probe.verdict, 'still_red', 'one measured failure is still a red');
    // `failing` is the MEASURED failing set; an identity the budget never reached is `unprobed`.
    assert.deepStrictEqual(probe.failing, [held[0]], 'an unprobed identity is never failing');
    assert.deepStrictEqual(probe.unprobed, [held[2], held[3]], 'it is reported unprobed instead');
    assert.strictEqual(probe.tip, tip);
  });

  test('`LAND_VERIFY_PROBE_TOTAL_S=0` disables only the CAP: every identity is still measured', async () => {
    const held = testIdentities(4);
    const { world } = holdWorld(held);
    const tip = advance(world, 'moved.txt');
    const seen = [];
    // The clock races ahead of any budget; with the cap off, nothing is `unprobed`.
    let clock = 0;
    const rerun = async ({ identity }) => {
      seen.push(failureIdentity.identityKey(identity));
      clock += 60_000;
      return { passed: failureIdentity.identityKey(identity) === held[0] ? false : true, seconds: 0.25 };
    };

    const probe = await withEnv('LAND_VERIFY_PROBE_TOTAL_S', '0', () => holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip, validated: world.base, target: 'main', config: {} },
      state: readFence(world),
      deps: { rerun, now: () => clock },
    }));

    assert.deepStrictEqual(seen, held, 'the probe still runs — `0` is not a kill switch');
    assert.deepStrictEqual(probe.failing, [held[0]]);
    assert.deepStrictEqual(probe.unprobed, [], 'no cap ⇒ nothing is unprobed');
  });

  test('a probe that reached NO identity is `inconclusive`: the gate runs and nothing is held', async () => {
    const held = testIdentities(3);
    const { world } = holdWorld(held);
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    await withEnv('LAND_VERIFY_PROBE_TOTAL_S', '1', () => runTick(world, {
      deps: {
        // `now()` returns 0 once and then jumps past the 1 s budget, so the FIRST identity is already
        // out of budget — the maximum-unprobed shape.
        now: (() => { let clock = 0; return () => { const value = clock; clock += 5000; return value; }; })(),
        rerun: async ({ identity }) => { seen.push(failureIdentity.identityKey(identity)); return { passed: false, seconds: 0.25 }; },
        afterValidated: async () => {},
      },
      calls,
    }));

    assert.strictEqual(seen.length, 0, 'the budget was gone before the first identity');
    assert.strictEqual(calls.length, 1, 'an inconclusive probe never holds the fence — the gate decides');
    assert.strictEqual(readFence(world).holdIdentities, null, 'an unprobed identity is not a failing one');
  });

  test('the budget defaults to 1800 s and follows `LAND_VERIFY_PROBE_TOTAL_S` per call', async () => {
    await withEnv('LAND_VERIFY_PROBE_TOTAL_S', null, () => {
      assert.strictEqual(holdProbe.probeTotalMs(), 1_800_000, 'the source default');
    });
    await withEnv('LAND_VERIFY_PROBE_TOTAL_S', '60', () => {
      assert.strictEqual(holdProbe.probeTotalMs(), 60_000);
    });
    await withEnv('LAND_VERIFY_PROBE_TOTAL_S', '0', () => {
      assert.strictEqual(holdProbe.probeTotalMs(), Infinity, '`0` disables the CAP, not the probe');
    });
    assert.strictEqual(process.env.LAND_VERIFY_PROBE_TOTAL_S, undefined, 'and the flag is not left set');
  });
});

describe('the probe calls the replay once per held identity', () => {
  test('8 held identities ⇒ exactly 8 `rerunIdentityAtTip` calls, even though the FIRST one fails', async () => {
    const held = testIdentities(8);
    const { world } = holdWorld(held);
    advance(world, 'moved.txt');
    const seen = [];

    await runTick(world, { deps: { rerun: failingRerun([held[0]], seen), afterValidated: async () => {} }, calls: [] });

    // The failing identity is FIRST in probe order: the old early-exit `break` at verifier-hold-probe.js:151
    // would stop here and call the replay exactly once. The COUNT is the proof — not any value — so this
    // case cannot be satisfied by a lucky ordering.
    assert.strictEqual(seen.length, 8, '8 held identities ⇒ 8 replay calls');
    assert.deepStrictEqual(seen.map((entry) => entry.key), held, 'every identity, in probe order');
    assert.ok(seen.every((entry) => entry.tip), '…and all on the candidate tip');
  });
});

describe('an identity already fixed at the probed tip is never held', () => {
  test('a file fixed at the tip drops out; the identities that are still red stay', async () => {
    // A hold raised before a fix: the probe re-runs the held identities at the candidate tip, sees the
    // fix, and drops the fixed file — while the still-red identities stay held.
    const fixed = failureIdentity.identityKey({
      kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/example-fixed.test.js`,
    });
    const stillRed = testIdentities(2);
    const { world } = holdWorld([fixed, ...stillRed]);
    const tip = advance(world, 'moved.txt');
    const seen = [];

    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip, validated: world.base, target: 'main', config: {} },
      state: readFence(world),
      deps: { rerun: failingRerun(stillRed, seen) },
    });

    assert.strictEqual(probe.verdict, 'still_red');
    assert.ok(seen.some((entry) => entry.key === fixed), 'the fixed identity IS replayed (it is in the probe set)');
    assert.ok(!probe.failing.includes(fixed),
      `a fixed identity must not stay in the measured set; got ${JSON.stringify(probe.failing)}`);
    assert.deepStrictEqual(probe.failing, stillRed, 'only the identities still red at the tip are measured');
    assert.strictEqual(probe.tip, tip);
  });
});

describe('noteFenceObservation carries `holdUnprobed` (≤ 8) and `probeAt`', () => {
  test('a hold writes both, defaults them when nothing is passed, and an advance clears both', () => {
    const world = mkWorld();
    const root = path.join(world.repo, '.git', 'landing');
    const many = Array.from({ length: 10 }, (unused, index) => `unprobed-${index}`);

    fenceStatus.noteFenceObservation(root, {
      validated: 'a'.repeat(40), tip: 'b'.repeat(40), verdict: 'FAIL', identities: ['k0'], advanced: false,
      holdReason: 'new_failure', holdJobId: 'verify-main-1', holdIdentities: ['k0'],
      holdUnprobed: many, probeAt: 'b'.repeat(40),
    });
    let state = fenceStatus.readFenceState(root);
    assert.deepStrictEqual(state.holdUnprobed, many.slice(0, 8), 'the same ≤ 8 cap as holdIdentities');
    assert.strictEqual(state.probeAt, 'b'.repeat(40));

    // A caller that passes nothing — an older writer, or a hold raised without a probe — gets the
    // defaults, so an older state file still reads.
    fenceStatus.noteFenceObservation(root, {
      validated: 'a'.repeat(40), tip: 'c'.repeat(40), verdict: 'FAIL', identities: ['k0'], advanced: false,
      holdReason: 'new_failure', holdJobId: 'verify-main-2', holdIdentities: ['k0'],
    });
    state = fenceStatus.readFenceState(root);
    assert.deepStrictEqual(state.holdUnprobed, [], 'default: an empty list, never a stale one');
    assert.strictEqual(state.probeAt, null);

    // An advance is not a hold: both are cleared, exactly like holdIdentities/holdNewIdentities.
    fenceStatus.noteFenceObservation(root, {
      validated: null, tip: 'd'.repeat(40), verdict: 'PASS', identities: [], advanced: true,
    });
    state = fenceStatus.readFenceState(root);
    assert.strictEqual(state.holdUnprobed, null);
    assert.strictEqual(state.probeAt, null);
  });
});

// ================================================================================================
// A phase-qualified `test` identity is NOT replayable by this module's runner
// ================================================================================================
//
// The `export-layout` phase runs its files inside an exported tree (`packages/ctm/tests/…`, `npm ci`'d
// apart), so a `test` identity qualified by that phase measures a DIFFERENT tree than the native replay
// does — the native replay can pass while the exported run is red. `probeIdentities` must therefore drop
// the `phase` identity and refuse to replay the phase-qualified `test` identity: the probe set goes
// empty, the verdict is `inconclusive`, nothing advances, and the full gate decides. These cases pin the
// selection, `probeHold`'s verdict, and the run.

const EXPORT_LAYOUT_FILE = `${CTM_DIR}/tests/landing-fence-recovery-wiring.test.js`;
const EXPORT_LAYOUT_PHASE = failureIdentity.identityKey({ kind: 'phase', phase: 'export-layout', key: 'export-layout' });
const EXPORT_LAYOUT_TEST = failureIdentity.identityKey({ kind: 'test', phase: 'export-layout', key: EXPORT_LAYOUT_FILE });
// The SAME file under a native-runner phase — the control that keeps this from over-refusing.
const NATIVE_PHASE_TEST = failureIdentity.identityKey({ kind: 'test', phase: 'ctm-unit', key: EXPORT_LAYOUT_FILE });
// The ordinary pre-gate shape: a `test` identity with no enclosing phase.
const UNPHASED_TEST = failureIdentity.identityKey({ kind: 'test', phase: '', key: EXPORT_LAYOUT_FILE });

describe('an export-layout hold is `inconclusive`, never `clear`', () => {
  test('the probe set refuses the phase-qualified test identity, and only it', () => {
    assert.deepStrictEqual(
      holdProbe.probeIdentities({ holdReason: 'new_failure', holdIdentities: [EXPORT_LAYOUT_PHASE, EXPORT_LAYOUT_TEST] }),
      [],
      'neither identity can be faithfully replayed by this module’s runner',
    );
    // Controls: a native-runner phase, and an unphased identity, are untouched.
    assert.deepStrictEqual(holdProbe.probeIdentities({ holdReason: 'new_failure', holdIdentities: [NATIVE_PHASE_TEST] }).map((i) => i.kind), ['test']);
    assert.deepStrictEqual(holdProbe.probeIdentities({ holdReason: 'new_failure', holdIdentities: [UNPHASED_TEST] }).map((i) => i.kind), ['test']);
  });

  test('`probeHold` reaches `inconclusive`: nothing measured, nothing cleared, nothing advanceable', async () => {
    const world = mkWorld();
    const ctx = ctxFor(world);
    const state = {
      holdReason: 'new_failure', validated: world.base, tip: world.base,
      holdIdentities: [EXPORT_LAYOUT_PHASE, EXPORT_LAYOUT_TEST],
    };
    const due = { tip: world.base, validated: world.base, target: 'main', config: {} };
    const seen = [];
    const probe = await holdProbe.probeHold({
      ctx,
      due,
      state,
      deps: {
        rerun: async ({ identity }) => {
          seen.push(failureIdentity.identityKey(identity));
          return { passed: true, seconds: 0.1 }; // would have cleared — the replay this guard refuses
        },
      },
    });

    assert.strictEqual(probe.verdict, 'inconclusive', JSON.stringify(probe));
    assert.deepStrictEqual(probe.keys, [], 'the probe set is empty');
    assert.deepStrictEqual(probe.results, [], 'nothing was measured');
    assert.strictEqual(seen.length, 0, 'the replay is never asked');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), false,
      'an `inconclusive` probe never advances, whatever the commit distance');
  });

  test('the run falls through to the full gate, and no probe row is ever written', async () => {
    const { world } = holdWorld([EXPORT_LAYOUT_PHASE, EXPORT_LAYOUT_TEST]);
    advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    const { result } = await runTick(world, { deps: { rerun: failingRerun([], seen), afterValidated: async () => {} }, calls });

    assert.strictEqual(seen.length, 0, 'nothing replayable is attempted — the probe never runs');
    assert.strictEqual(calls.length, 1, 'the full gate decides — the designed conservative path');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'the run is the gate’s own, never a probe row');
  });
});

// ================================================================================================
// A hold probe may never clear a red it did not run
// ================================================================================================
//
// A FAILED verdict can carry more identities than the narrower HOLD LIST (`holdIdentities`) the probe
// reads — here a `test` row, a `phase` row and a `lint` row, where the hold list carried only the first,
// spelled without a phase. Replaying just the hold list can measure green and advance the fence onto a
// tip where an unrun identity is still red.
//
// The rule enforced in `probeHold`: `clear` requires that EVERY identity of the FAILED VERDICT was
// measured green by this probe or is a `phase` identity covered by a green identity of the SAME phase.
// The cases below pin that rule; the cases after it pin what must NOT be refused. The same reference set
// extends to the `unclassified_fail` reason.

const INCIDENT_TEST_PHASED = failureIdentity.identityKey({
  kind: 'test', phase: 'create-memda-unit', key: `${CREATE_MEMDA_DIR}/tests/public-runtime-win32-owner.test.js`,
});
// The SAME file as the hold list spelled it — no phase. `merge-first.js#newIdentities` mints every test
// identity this way (it re-derives the files from the base rerun, which knows no gate phase).
const INCIDENT_TEST_UNPHASED = failureIdentity.identityKey({
  kind: 'test', phase: '', key: `${CREATE_MEMDA_DIR}/tests/public-runtime-win32-owner.test.js`,
});
const INCIDENT_PHASE = failureIdentity.identityKey({ kind: 'phase', phase: 'oss-isolation-lint', key: 'oss-isolation-lint' });
const INCIDENT_LINT = failureIdentity.identityKey({
  kind: 'lint', phase: 'oss-isolation-lint', key: 'tests/release-filesystem-win32-dir-fsync.test.js',
});

// A fence-state whose run's OWN identity list (`identities`) and narrower HOLD LIST (`holdIdentities`)
// differ — the whole point of the case.
function incidentWorld() {
  const world = mkWorld();
  const ctx = ctxFor(world);
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  fenceStatus.noteFenceObservation(ctx.root, {
    validated: world.base, tip: world.base, verdict: 'FAIL',
    identities: [INCIDENT_TEST_PHASED, INCIDENT_PHASE, INCIDENT_LINT],
    advanced: false, holdReason: 'new_failure', holdJobId: 'verify-main-example-j6',
    holdIdentities: [INCIDENT_TEST_UNPHASED],
  });
  return { world, ctx };
}

const allGreen = () => async () => ({ passed: true, seconds: 0.1 });

describe('a probe may never clear a red it did not run', () => {
  test('a green probe SET over a wider verdict -> `inconclusive`, and the unrun rows are listed', async () => {
    const world = mkWorld();
    const due = { tip: world.base, validated: world.base, target: 'main', config: {} };
    const state = {
      holdReason: 'new_failure', validated: world.base, tip: world.base,
      identities: [INCIDENT_TEST_PHASED, INCIDENT_PHASE, INCIDENT_LINT],
      holdIdentities: [INCIDENT_TEST_UNPHASED],
    };
    const seen = [];
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due,
      state,
      deps: { rerun: async ({ identity }) => { seen.push(failureIdentity.identityKey(identity)); return { passed: true, seconds: 0.1 }; } },
    });

    // ONE unphased file measured green.
    assert.deepStrictEqual(probe.keys, [INCIDENT_TEST_UNPHASED]);
    assert.strictEqual(seen.length, 1);
    assert.deepStrictEqual(probe.results.map((row) => row.outcome), ['pass']);
    // …and the verdict it replaces named two rows nothing here measured.
    assert.notStrictEqual(probe.verdict, 'clear', JSON.stringify(probe));
    assert.strictEqual(probe.verdict, 'inconclusive');
    assert.deepStrictEqual(probe.unreplayable, [INCIDENT_PHASE, INCIDENT_LINT],
      'the phase and the lint row of the FAIL are named as unmeasured');
    // …and neither was unmeasured because it cannot be replayed: `probeIdentities` KEEPS the lint row
    // (it resolves to the isolation-ratchet command through `triage.lintRerunPlan`). It was simply never in
    // the HOLD LIST — the writer loss in `merge-first.js` this guard now catches.
    assert.deepStrictEqual(
      holdProbe.probeIdentities({ holdReason: 'new_failure', holdIdentities: [INCIDENT_LINT] }).map((identity) => identity.kind),
      ['lint'],
    );
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), false,
      'this is the advance that cleared a red the probe never ran');
  });

  test('the incident run: the fence does not advance on the probe — the full gate decides', async () => {
    const { world } = incidentWorld();
    advance(world, 'moved.txt');
    const calls = [];
    const seen = [];

    const { result } = await runTick(world, { deps: { rerun: failingRerun([], seen), afterValidated: async () => {} }, calls });

    assert.strictEqual(seen.length, 1, 'only the one replayable hold identity is replayed — green');
    assert.strictEqual(calls.length, 1, 'the full gate decides, never the probe');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));
    assert.ok(!verifyRows(world).some((row) => row.fence === 'hold_probe'),
      'no probe row — nothing here cleared anything');
  });

  test('a replay that judged nothing is unmeasured too: `inconclusive` is in `unreplayable`', async () => {
    const world = mkWorld();
    const state = { holdReason: 'new_failure', validated: world.base, tip: world.base, identities: [K1, K2], holdIdentities: [K1, K2] };
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip: world.base, validated: world.base, target: 'main', config: {} },
      state,
      deps: {
        rerun: async ({ identity }) => (failureIdentity.identityKey(identity) === K1
          ? { inconclusive: 'the tip rerun was stopped', seconds: 0.1 }
          : { passed: true, seconds: 0.1 }),
      },
    });

    assert.strictEqual(probe.verdict, 'inconclusive');
    assert.deepStrictEqual(probe.unreplayable, [K1], 'a replay that judged nothing measured nothing');
  });

  test('a `phase` identity covered by a green identity of the SAME phase still clears (no regression)', async () => {
    const world = mkWorld();
    const phasedTest = failureIdentity.identityKey({ kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/three.test.js` });
    const coveredPhase = failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests' });
    const state = {
      holdReason: 'new_failure', validated: world.base, tip: world.base,
      identities: [phasedTest, coveredPhase], holdIdentities: [coveredPhase, phasedTest],
    };
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip: world.base, validated: world.base, target: 'main', config: {} },
      state,
      deps: { rerun: allGreen() },
    });

    assert.deepStrictEqual(probe.keys, [phasedTest], 'a `phase` identity is never replayed — it names no command');
    assert.deepStrictEqual(probe.unreplayable, [], 'the green ctm-tests row covers the ctm-tests phase identity');
    assert.strictEqual(probe.verdict, 'clear');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), true);
  });

  test('an unclassified hold’s REFERENCE set is the WHOLE hold, not `holdNewIdentities`', async () => {
    // The narrow subset is still replayed, but unmeasured rows of the WHOLE hold keep the hold — so an
    // unclassified run never advances on a subset alone.
    const world = mkWorld();
    const state = {
      holdReason: 'unclassified_fail', validated: world.base, tip: world.base,
      identities: [K_PHASE, K2], holdIdentities: [K_PHASE, K2], holdNewIdentities: [K1],
    };
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip: world.base, validated: world.base, target: 'main', config: {} },
      state,
      deps: { rerun: allGreen() },
    });

    assert.deepStrictEqual(probe.keys, [K1], 'the probe set is still the introduced subset');
    assert.strictEqual(probe.verdict, 'inconclusive', JSON.stringify(probe));
    assert.deepStrictEqual(probe.unreplayable, [K_PHASE, K2],
      'the uncovered phase AND the unproven row are held against an unclassified run');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), false);
  });

  test('the export-layout shape is STILL `inconclusive`, and both rows are named', async () => {
    const world = mkWorld();
    const state = {
      holdReason: 'new_failure', validated: world.base, tip: world.base,
      identities: [EXPORT_LAYOUT_PHASE, EXPORT_LAYOUT_TEST],
      holdIdentities: [EXPORT_LAYOUT_PHASE, EXPORT_LAYOUT_TEST],
    };
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip: world.base, validated: world.base, target: 'main', config: {} },
      state,
      deps: { rerun: allGreen() },
    });

    assert.strictEqual(probe.verdict, 'inconclusive', JSON.stringify(probe));
    assert.deepStrictEqual(probe.unreplayable, [EXPORT_LAYOUT_PHASE, EXPORT_LAYOUT_TEST],
      'a native replay never stands in for a foreign harness phase');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), false);
  });

  test('every identity replayable and green -> `clear`, unchanged', async () => {
    const world = mkWorld();
    const state = {
      holdReason: 'new_failure', validated: world.base, tip: world.base,
      identities: [K1, K2, K_LINT], holdIdentities: [K1, K2, K_LINT],
    };
    const probe = await holdProbe.probeHold({
      ctx: ctxFor(world),
      due: { tip: world.base, validated: world.base, target: 'main', config: {} },
      state,
      deps: { rerun: allGreen() },
    });

    assert.deepStrictEqual(probe.keys, [K_LINT, K1, K2], 'lints first, then the fence’s own order');
    assert.deepStrictEqual(probe.results.map((row) => row.outcome), ['pass', 'pass', 'pass']);
    assert.deepStrictEqual(probe.unreplayable, []);
    assert.strictEqual(probe.verdict, 'clear');
    assert.strictEqual(holdProbe.mayAdvance({ probe, state, commitsBetween: 0 }), true);
  });

  // The still-red arm must SETTLE the union of the rows MEASURED red and the FAIL's
  // unmeasured rows, so fix request + quarantine cover every row, not just the replayable file.
  test('a still_red probe settles the union of the measured failure and the FAIL’s unreplayable rows', async () => {
    const { world, ctx } = incidentWorld();
    const tip = advance(world, 'moved.txt');
    const settled = [];

    const result = await holdProbe.holdBeforeGate({
      ctx,
      due: { target: 'main', tip, validated: world.base, config: null },
      base: world.base,
      jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: {
        censusProbe: async () => ({ ephemeral: null, estab: null }),
        holdProbe: async () => ({
          verdict: 'still_red', failing: [INCIDENT_TEST_UNPHASED], unreplayable: [INCIDENT_PHASE, INCIDENT_LINT],
          results: [], unprobed: [], keys: [INCIDENT_TEST_UNPHASED], seconds: 0.1, tip,
        }),
        settleHold: async (payload) => { settled.push(payload); },
      },
    });

    assert.strictEqual(result, null, 'a still-red probe never returns a verdict — the caller runs the full gate');
    assert.strictEqual(settled.length, 1, 'the red is SETTLED early — fix request + quarantine start in parallel');
    assert.deepStrictEqual(settled[0].identities, [INCIDENT_TEST_UNPHASED, INCIDENT_PHASE, INCIDENT_LINT],
      'the settle names the measured failure AND the rows the probe could not measure — failing first');
    assert.strictEqual(settled[0].fence, 'hold_probe', 'the settle records the fence that produced it');
    assert.strictEqual(settled[0].debt, true, 'a revert is forbidden on the probe path');
    assert.strictEqual(validatedTip(world), world.base, 'a hold never moves the fence');
  });
});

// ================================================================================================
// A `hold_probe` FAIL SETTLES through the gate FAIL's own settle
// ================================================================================================
//
// A `still_red` probe writes its `hold_probe` row, re-states the hold, then returns — `merge-first.js#runVerifier`
// returns `held` BEFORE it reaches `settleCulprit` — so the FAIL must still be OWNED: the settle must
// write its fix request and quarantine job, or `verify-quarantine.js#holdForQuarantine` (which waits for
// this FAIL's own auto-quarantine) never sees one and the next tick probes again.
//
// This case pins the WIRING, not the settle's own contract (`tests/landing-never-block-settle.test.js`
// pins that): `runVerifier` injects `settleCulprit` as `deps.settleHold`, `holdBeforeGate`'s still-red
// arm calls it with the verdict's OWN identities, and the settle writes ONE `never_block` row, its fix
// request and its auto-quarantine job. `deps.settleHold` is deliberately NOT injected here — the point is
// that production's own injection is what fires.
describe('a still-red probe is SETTLED, never left unowned', () => {
  test('one never_block row, a fix request for the held identities, and a quarantine job', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advance(world, 'moved.txt');
    const seen = [];
    const calls = [];

    const { result } = await runTick(world, { deps: { rerun: failingRerun([K1], seen), afterValidated: async () => {} }, calls });

    // The probe still SETTLES the red, but the FULL gate produces the verdict (the runTick stub
    // returns PASS, so no second settle fires here).
    assert.strictEqual(calls.length, 1, 'the full gate runs after the probe settles');
    assert.notStrictEqual(result.fence, 'hold_probe', JSON.stringify(result));

    // (1) EXACTLY ONE `never_block` row for the run, naming the fence that produced it.
    const rows = metricLines(world).filter((row) => row.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].fence, 'hold_probe', 'the row names the fence that produced it');
    assert.strictEqual(rows[0].verifierTip, tip);
    assert.strictEqual(rows[0].action, 'quarantine', JSON.stringify(rows[0]));

    // (2) a fix request exists for the run's OWN identities (the probe's verdict, not a log parse).
    const requests = await fixRequest.readFixRequests(ctx.root);
    const naming = requests.filter((record) => (record.units || []).some((unit) => unit.identityKey === K1));
    assert.strictEqual(naming.length, 1, JSON.stringify(requests.map((record) => record.id)));
    assert.strictEqual(naming[0].kind, 'quarantine_fix', 'the request is the quarantine arm’s own kind');
    assert.strictEqual(naming[0].id, rows[0].fixRequest, 'the row names the request it wrote');

    // (3) a quarantine job is ENQUEUED — the red is owned, which is what un-blocks the next tick.
    const quarantineJobs = queue.listJobs(ctx.root).filter((job) => job.kind === 'quarantine');
    assert.strictEqual(quarantineJobs.length, 1, JSON.stringify(queue.listJobs(ctx.root).map((job) => job.kind)));
    assert.strictEqual(rows[0].job, quarantineJobs[0].id, 'and the row names the job it enqueued');
  });
});

// ================================================================================================
// The probe sequence — the replay is DEVELOPMENT mode; a quarantined case is its own outcome;
// a still-red probe returns null, so the full gate runs.
// ================================================================================================

const Q_CTM = `test\u0000ctm-unit\u0000${CTM_DIR}/tests/mcp-risk.test.js`;
const Q_MEMDA = `test\u0000memda-unit\u0000${failureIdentity.PHASE_PROJECT['memda-lint']}/tests/knowledge-read-bounds.test.js`;

// The replay: `quarantined` — UNLESS the call carries the old `bypassQuarantine` (release mode).
function quarantineAwareRerun(seen = []) {
  return async (args) => {
    seen.push(args);
    const key = failureIdentity.identityKey(args.identity);
    if (args.bypassQuarantine === true) return { identity: key, key: args.identity.key, file: args.identity.key, passed: false, seconds: 0.2 };
    return { identity: key, key: args.identity.key, file: args.identity.key, quarantined: true, seconds: 0.2 };
  };
}

// A world whose fence holds both identities as a `new_failure` hold at V.
function incidentHoldWorld() {
  const world = mkWorld();
  const ctx = ctxFor(world);
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  fenceStatus.noteFenceObservation(ctx.root, {
    validated: world.base, tip: world.base, verdict: 'FAIL', identities: [Q_CTM, Q_MEMDA],
    advanced: false, holdReason: 'new_failure', holdJobId: 'verify-main-example-j7', holdIdentities: [Q_CTM, Q_MEMDA],
  });
  return { world, ctx };
}

function incidentDeps(rerun, settled = []) {
  return {
    censusProbe: async () => ({ ephemeral: null, estab: null }),
    rerun, settleHold: async (payload) => { settled.push(payload); },
  };
}

describe('a quarantined red never lets the probe replace the full gate', () => {
  test('the quarantined identities replay as `quarantined`: probe `inconclusive`, no FAIL observation, `holdBeforeGate` → null', async () => {
    const { world, ctx } = incidentHoldWorld();
    const tip = advance(world, 'moved.txt');
    const before = readFence(world);
    const seen = [];
    const seenGate = [];
    const settled = [];

    const probe = await holdProbe.probeHold({
      ctx, due: { target: 'main', tip, validated: world.base, config: {} },
      state: readFence(world), deps: { rerun: quarantineAwareRerun(seen) },
    });
    assert.strictEqual(probe.verdict, 'inconclusive', JSON.stringify(probe));
    assert.deepStrictEqual(probe.results.map((row) => row.outcome), ['quarantined', 'quarantined'], 'neither red nor green');
    assert.deepStrictEqual(probe.failing, [], 'a quarantined row never enters `failing`');

    const result = await holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null }, base: world.base,
      jobId: `verify-main-${tip.slice(0, 12)}`, deps: incidentDeps(quarantineAwareRerun(seenGate), settled),
    });

    assert.strictEqual(result, null, 'the caller runs the FULL gate');
    assert.deepStrictEqual(seenGate.map((entry) => failureIdentity.identityKey(entry.identity)), [Q_CTM, Q_MEMDA],
      'the hold path replays both identities, never with `bypassQuarantine`');
    assert.ok([...seen, ...seenGate].every((entry) => entry.bypassQuarantine === undefined), 'no call bypasses quarantine');
    assert.strictEqual(readFence(world).verdict, before.verdict, 'the probe wrote no FAIL observation');
    assert.strictEqual(readFence(world).probeAt, null, 'the probe wrote no observation at all');
    assert.strictEqual(settled.length, 0, 'a quarantined case is not red — nothing to settle');
  });

  test('a really-red identity: `settleHold` still fires and `holdBeforeGate` still returns null', async () => {
    const { world, ctx } = incidentHoldWorld();
    const tip = advance(world, 'moved.txt');
    const settled = [];

    const result = await holdProbe.holdBeforeGate({
      ctx, due: { target: 'main', tip, validated: world.base, config: null }, base: world.base,
      jobId: `verify-main-${tip.slice(0, 12)}`,
      deps: incidentDeps(async () => ({ passed: false, seconds: 0.2 }), settled),
    });

    assert.strictEqual(result, null, 'a still-red probe still returns null — the full gate decides');
    assert.strictEqual(settled.length, 1, 'the red is SETTLED early (fix request + quarantine in parallel)');
    assert.deepStrictEqual(settled[0].identities, [Q_CTM, Q_MEMDA]);
    assert.strictEqual(settled[0].fence, 'hold_probe');
    assert.strictEqual(validatedTip(world), world.base, 'a hold never moves the fence');
  });
});
