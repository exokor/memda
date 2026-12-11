'use strict';
// @test-inputs: ../lib/landing/verifier-tip-rerun.js ../lib/landing/merge-first.js ../lib/landing/verifier-hold-probe.js ../lib/landing/port-census.js ../lib/landing/failure-identity.js ../lib/landing/fence-decision.js ../lib/landing/gate.js
// The TIP RERUN answers a `load_attributed` hold (lib/landing/verifier-tip-rerun.js, module header).
//
// The module exists so a one-off flake does not freeze origin for hours. Before this change it answered
// ONLY `new_failure`; a `load_attributed` hold — the reason whose whole meaning is "these failures were
// caused by machine load, not by the code" — was the one reason never replayed, so a fence pinned to a
// ceiling-killed identity that is NOT actually red (e.g. `tests-integration/lint-contract-selection.test.js`
// 146/148.5 s under a 300 s budget) stayed stuck indefinitely.
//
//   A `load_attributed` hold whose identities ALL pass alone on the tip -> the fence ADVANCES, one
//        flake row per identity reaches the store;
//   A `load_attributed` hold with one identity still failing alone -> the hold STANDS unchanged;
//   A `new_failure` hold -> unchanged behaviour (still applies; the load arm does not leak into it);
//   The enable flag off -> no rerun for EITHER reason.
//
// Pins the invariant for the LOAD arm: an identity whose phase ran the file
// through a harness this module cannot reproduce (`export-layout`) is REFUSED, so a native replay can
// never CLEAR it. A `load_attributed` hold on such an identity therefore replays nothing and holds —
// deliberately. See the block at the foot of this file.
//
// Drive the REAL `mergeFirst.verifierTick` over a stub gate, forcing the load attribution
// through the census preflight seam (`deps.censusProbe`, exactly as the production path measures it), so
// the case proves the merge-first WIRING (the load-attributed identities really reach the rerun), and
// the pure half of the rerun-tip identities read `tipRerunApplies`/`rerunTipIdentities` directly with injected `deps`, so no
// test file or lint is ever executed and no machine flake store is touched.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const gate = require('../lib/landing/gate');
const failureIdentity = require('../lib/landing/failure-identity');
const tipRerun = require('../lib/landing/verifier-tip-rerun');

const { mkWorld, advanceTarget, runOk, metricLines, cleanup, killChildren } = require('../tests/helpers/landing-world')
  .createWorldRegistry();

// The layout, resolved — no case spells a project directory.
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];

// `runVerifier` is unchanged by land-first, but a world that admits nothing must not depend on the switch
// (the same pin the hold-probe / tip-rerun suites take).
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

async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// --- the fixture world (integration half) ---------------------------------------------------------

// The gate transcript a FAILING run leaves: one phase header and one failed test row. The phase
// (`ctm-tests`) is what `train-log-parser.js` derives the project directory from, so no directory is
// spelled here.
const FAILING_GATE_LOG = [
  '[test-gate] >>> ctm-tests',
  '[test-suite] FAILED (1 file(s)):',
  '  - tests/one.test.js',
  '',
].join('\n');

// The ONE identity that transcript names, LOAD-attributed — what `identitiesFromLog({ portStarved })`
// mints for a starved box.
const LOAD_IDENTITY = failureIdentity.identityKey(
  failureIdentity.identitiesFromLog(FAILING_GATE_LOG, { portStarved: true }).identities[0],
);

// The kernel's own ephemeral range, so the arithmetic the census applies is the real one: `starved` iff
// `estab > total * fraction` (default fraction 0.5).
const EPHEMERAL = Object.freeze({ first: 32768, last: 60999, total: 28232 });
const STARVED_PROBE = async () => ({ ephemeral: { ...EPHEMERAL }, estab: EPHEMERAL.total - 1000 });
const CALM_PROBE = async () => ({ ephemeral: { ...EPHEMERAL }, estab: 12 });

// A verifier world whose fence stands at V and whose landing policy has the base-rerun classification OFF
// (`landing.triage: false` -> `maxFiles: 0`), so `classifiedNewIdentities` never spawns a launcher and the
// load attribution is applied to the identity SET before any classification reads it. main then moves PAST
// V, which is what makes a verifier run due.
function loadWorld() {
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

// ONE verifier run whose gate FAILS, with the census probe injected at the preflight's own seam and the
// tip-rerun replay stubbed through `deps.rerunIdentity`. The never-block settle is off (it is not what
// these cases measure). The flake store is captured in memory (`deps.appendFlakeRecords`) so nothing is
// written to the machine's real store.
async function runFailingTick(probe, { rerunIdentity, env = {}, log = FAILING_GATE_LOG } = {}) {
  const { world, validated, tip } = loadWorld();
  const flakes = [];
  const calls = [];
  const ctx = { cwd: world.repo, root: path.join(world.repo, '.git', 'landing'), common: path.join(world.repo, '.git') };
  const savedGate = gate.runGate;
  gate.runGate = async (gateCtx) => {
    calls.push(gateCtx);
    fs.writeFileSync(gateCtx.logFile, log);
    return {
      verdict: 'FAIL', reason: 'fixture: one test failed', seconds: 1,
      dirtyPaths: [], logPath: gateCtx.logFile, hash: 'fixture-gates-hash', selection: null, shadow: null,
    };
  };
  // The switch is set for the run and restored after, never at module scope. `restore` captures the
  // values that hold BEFORE the switch is set — taken from `process.env`, never from `env` itself (which
  // carries the NEW values, so spreading it would restore every switched flag to the value the case just
  // set and leak it into every later case in the process).
  const restore = { LAND_NEVER_BLOCK: process.env.LAND_NEVER_BLOCK };
  for (const name of Object.keys(env)) restore[name] = process.env[name];
  process.env.LAND_NEVER_BLOCK = '0';
  for (const [name, value] of Object.entries(env)) {
    if (value === null) delete process.env[name]; else process.env[name] = value;
  }
  mergeFirst.verifierReset();
  let result;
  try {
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due, 'the verifier is due on the world’s newer tip');
    mergeFirst.verifierTick(ctx, null, {
      censusProbe: probe,
      rerunIdentity,
      appendFlakeRecords: (records) => { flakes.push(...records); },
      afterValidated: async () => {},
    });
    result = await mergeFirst.verifierSettled();
  } finally {
    gate.runGate = savedGate;
    for (const [name, value] of Object.entries(restore)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  return { world, validated, tip, calls, result, flakes, rows: metricLines(world).filter((row) => row.event === 'verify') };
}

function verifiedTip(world) {
  return runOk(world.repo, ['rev-parse', 'refs/landing/validated/main']).trim();
}

// ================================================================================================
// A load hold whose identity PASSES alone on the tip ADVANCES (the whole point of the change)
// ================================================================================================

describe('a `load_attributed` hold is answered by the tip rerun', () => {
  test('the load identity passes alone on the tip: the fence advances, one flake row is captured', async () => {
    const passed = [];
    const { world, tip, calls, result, flakes } = await runFailingTick(STARVED_PROBE, {
      rerunIdentity: async ({ identity, tip: replayTip }) => {
        passed.push({ identity: failureIdentity.identityKey(identity), tip: replayTip });
        return { identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.5, passed: true, logPath: '/scratch/tip.log' };
      },
    });

    assert.strictEqual(calls.length, 1, 'the fence was not holding, so the full gate ran');
    assert.strictEqual(result.verdict, 'FAIL', 'the gate really failed');
    assert.strictEqual(result.fence, 'advance_flaky', JSON.stringify(result));
    assert.strictEqual(result.advanced, true);
    assert.deepStrictEqual(result.flaky, [LOAD_IDENTITY], 'the load-attributed identity is the one replayed');
    assert.strictEqual(verifiedTip(world), tip, 'the fence advanced onto the tip the gate gated');

    // The replay ran ONCE, on the TIP the gate just failed — never on V.
    assert.strictEqual(passed.length, 1, JSON.stringify(passed));
    assert.strictEqual(passed[0].identity, LOAD_IDENTITY);
    assert.strictEqual(passed[0].tip, tip);

    // The flake store sees the SAME row a `new_failure` flake writes, with this run's provenance.
    assert.strictEqual(flakes.length, 1, JSON.stringify(flakes));
    assert.strictEqual(flakes[0].source, 'verifier-tip-rerun');
    assert.strictEqual(flakes[0].tip, tip);
    assert.strictEqual(flakes[0].identity, LOAD_IDENTITY);
    assert.strictEqual(flakes[0].project, 'ctm');
  });
});

// ================================================================================================
// A load hold whose identity STILL fails alone keeps holding (the other direction is not weakened)
// ================================================================================================

describe('a load hold whose identity still fails alone keeps holding', () => {
  test('the load identity fails again alone on the tip: `hold_load`, the fence does not move', async () => {
    const { world, validated, result, flakes, rows } = await runFailingTick(STARVED_PROBE, {
      rerunIdentity: async ({ identity }) => ({ identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.5, passed: false, logPath: '/scratch/tip.log' }),
    });

    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(result.fence, 'hold_load', JSON.stringify(result));
    assert.notStrictEqual(result.advanced, true);
    assert.strictEqual(verifiedTip(world), validated, 'a reproducing load identity never advances the fence');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].tipRerun.results.length, 1, 'the rerun really ran and reached a verdict');
    assert.strictEqual(rows[0].tipRerun.results[0].passed, false, 'it failed again on the tip');
    assert.deepStrictEqual(flakes, [], 'a reproducing failure is not flake evidence');
  });
});

// ================================================================================================
// A `new_failure` hold is UNCHANGED (the load arm does not leak into it)
// ================================================================================================

describe('`new_failure` behaviour is unchanged', () => {
  test('a `new_failure` hold still applies to the rerun exactly as before', () => {
    const identity = { kind: 'test', phase: '', key: `${CTM_DIR}/tests/x.test.js` };
    assert.strictEqual(
      tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [identity], introduced: [identity] }),
      true,
      'a `new_failure` hold with a rerun set is still answered',
    );
    // The load fence code is NOT accepted for the new_failure reason (each reason is matched to its OWN code).
    assert.strictEqual(
      tipRerun.tipRerunApplies({ decision: 'hold_load', holdReason: 'new_failure', identities: [identity], introduced: [identity] }),
      false,
    );
  });

  test('a non-load (calm census) hold does not rerun the load set: the fence holds', async () => {
    const { world, validated, result, flakes, rows } = await runFailingTick(CALM_PROBE, {
      rerunIdentity: async ({ identity }) => ({ identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.5, passed: true }),
    });
    assert.strictEqual(result.fence, 'hold', JSON.stringify(result));
    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(verifiedTip(world), validated, 'the calm control never advances');
    assert.strictEqual(rows[0].tipRerun, undefined, 'no rerun was due (the introduced set was never classified)');
    assert.deepStrictEqual(flakes, []);
  });
});

// ================================================================================================
// The enable flag: no rerun for EITHER reason
// ================================================================================================

describe('`LAND_VERIFIER_TIP_RERUN=0` disables the rerun for both reasons', () => {
  test('with the flag off `tipRerunApplies` is false for `load_attributed` AND `new_failure`', async () => {
    const identity = { kind: 'test', phase: '', key: `${CTM_DIR}/tests/x.test.js` };
    await withEnv('LAND_VERIFIER_TIP_RERUN', '0', async () => {
      assert.strictEqual(
        tipRerun.tipRerunApplies({ decision: 'hold_load', holdReason: 'load_attributed', identities: [identity], introduced: [identity] }),
        false,
      );
      assert.strictEqual(
        tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [identity], introduced: [identity] }),
        false,
      );
    });
  });

  test('with the flag off a starved load hold holds the fence: no rerun, no flake row', async () => {
    const { world, validated, result, flakes, rows } = await runFailingTick(STARVED_PROBE, {
      rerunIdentity: async () => { throw new Error('the replay must not run with the flag off'); },
      env: { LAND_VERIFIER_TIP_RERUN: '0' },
    });

    assert.strictEqual(result.fence, 'hold_load', JSON.stringify(result));
    assert.strictEqual(verifiedTip(world), validated, 'the fence does not move');
    assert.strictEqual(rows[0].tipRerun, undefined, 'no rerun ran, so the row carries no rerun field');
    assert.deepStrictEqual(flakes, []);
  });
});

// ================================================================================================
// An `export-layout` identity is REFUSED: no native replay can ever CLEAR it.
//
// A past export-layout hold carried `test\u0000export-layout\u0000<file>`, whose NATIVE replay is GREEN
// while the exported tree's run is RED. `verifier-tip-rerun.js#foreignHarnessPhase` refuses a `test`
// identity whose phase ran the file through a harness this module cannot reproduce, so that identity is
// never re-runnable. For a LOAD hold this means the identity drops out, `tipRerunApplies` answers false,
// the run replays nothing and the hold STANDS — the designed conservative path, and the price of a
// correct refusal, never a native replay that would advance the fence past a red the probe never
// reproduced.
//
// The integration case is the falsifier: revert the guard (`FOREIGN_HARNESS_PHASES = new Set()` so
// `foreignHarnessPhase` is always false) and the run becomes re-runnable, the (green) replay IS
// attempted, and the fence advances `advance_flaky` — the exact false clear the guard exists to stop.
// ================================================================================================

// The gate transcript for this shape: the `export-layout` phase failed, and its section names the
// tools-side file whose native replay is green (the phase runs it inside the export, `packages/ctm/…`).
const EXPORT_LAYOUT_LOG = [
  '[test-gate] >>> export-layout',
  `export-layout: ${CTM_DIR}/tests/landing-fence-recovery-wiring.test.js fails in the export layout as packages/ctm/tests/landing-fence-recovery-wiring.test.js (pass 7, fail 1; exit 1; tap)`,
  'export-layout:   not ok 8 - the fence advances past a real red',
  '[test-gate] failing: phase=export-layout rc=1 at=2026-01-01T00:00:00Z',
  '[test-gate] FAIL  export-layout (exit 1, 900s wall, 720.0 cpu-s, 0.80 cores, idle@start 0.3, foreign-test-procs 18)',
  '',
].join('\n');

describe('an `export-layout` identity is refused, so no native replay can clear it', () => {
  test('a starved `export-layout` hold HOLDS: the replay is refused, nothing advances, no flake row', async () => {
    // The replay the guard must prevent: it WOULD report green (the false clear). It must never run.
    const replayed = [];
    const { world, validated, result, flakes, rows } = await runFailingTick(STARVED_PROBE, {
      log: EXPORT_LAYOUT_LOG,
      rerunIdentity: async ({ identity }) => {
        replayed.push(failureIdentity.identityKey(identity));
        return { identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.5, passed: true, logPath: '/scratch/tip.log' };
      },
    });

    assert.strictEqual(result.verdict, 'FAIL', 'the gate really failed');
    assert.strictEqual(result.fence, 'hold_load', JSON.stringify(result));
    assert.notStrictEqual(result.advanced, true, 'a green native replay never advances past an export-layout red');
    assert.strictEqual(verifiedTip(world), validated, 'the fence holds where it stood');
    assert.deepStrictEqual(replayed, [], 'the native replay is never even attempted for an `export-layout` identity');
    assert.deepStrictEqual(flakes, [], 'a refused identity is never flake evidence');
    assert.strictEqual(rows[0].tipRerun, undefined, 'no rerun ran, so the row carries no rerun field');
  });

  test('the pure rule: this shape is refused, and the refusal is per-PHASE not per-file', () => {
    const exported = { kind: 'test', phase: 'export-layout', key: `${CTM_DIR}/tests/landing-fence-recovery-wiring.test.js` };
    const exportedPhase = { kind: 'phase', phase: 'export-layout', key: 'export-layout', project: null };

    assert.strictEqual(tipRerun.rerunnable(exported), false, 'this module cannot faithfully replay an exported file');
    assert.strictEqual(tipRerun.phaseCovered(exportedPhase, [exported, exportedPhase]), false,
      'an identity that cannot be re-run covers nothing');
    assert.strictEqual(
      tipRerun.tipRerunApplies({ decision: 'hold_load', holdReason: 'load_attributed', identities: [exported, exportedPhase], introduced: [exported] }),
      false,
      'a LOAD hold on an export-layout identity is never tip-rerun — the hold stands, the gate decides',
    );

    // Controls — the SAME file under a phase this module DOES run natively stays re-runnable, and the
    // load arm still answers an ordinary rerunnable identity: the rule is per-phase, never per-file.
    const native = { kind: 'test', phase: 'ctm-tests', key: exported.key };
    assert.strictEqual(tipRerun.rerunnable(native), true);
    assert.strictEqual(
      tipRerun.tipRerunApplies({ decision: 'hold_load', holdReason: 'load_attributed', identities: [native], introduced: [native] }),
      true,
    );
  });
});
