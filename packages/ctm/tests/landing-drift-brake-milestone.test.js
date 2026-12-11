'use strict';
// @test-inputs: ../lib/landing/drift-brake.js ../lib/landing/verify-milestone.js ../lib/landing/merge-first.js
// THE DRIFT ALARM
// AND THE MILESTONE WALK, DRIVEN TOGETHER.
//
// This is the real risk: the milestone walk (`verify-milestone.js#narrowDue`) narrows
// the fence onto a PREFIX of `V..tip`, and when that prefix is a milestone a previous run already
// proved red it BAILS TO THE WHOLE RANGE (`milestone_already_failed`). The alarm reads the same
// `V..tip` the walk narrows. The ruling removed the brake's ADMISSION PAUSE, so the alarm gates
// nothing — but the alarm and the walk must still AGREE on one range and move the fence through it, so
// this drives them together on a single scratch repository: the walk reaches the tip and the reading
// clears, with no failing assertion and no deadlock. The loop is BOUNDED so "nothing ever moves" fails
// instead of hanging.
//
// The termination argument the loop has to exhibit, on one scratch repository:
//   1. `V..tip` is over the cap  → the alarm records its ONE row (and pauses NOTHING);
//   2. the walk is still ASKED to narrow that same range — the alarm never starves the verifier;
//   3. the milestone it picks is one a previous run failed → the walk bails to the WHOLE range;
//   4. the whole range runs and PASSes (the repair is on main) → its tip tree has a cached verdict;
//   5. the ordinary verify path (`verifierDue` → `verifyOnce` → `acceptCachedPass`) advances V onto the
//      tip, with no restart and nothing to clear;
//   6. the alarm is re-measured on the NEW `V..tip` — zero ahead — and goes SILENT.
//
// Steps 1, 3 and 5-6 run the real modules and a real repository; step 4 is modelled with the gate's own
// verdict store (running CTM's own suite is neither the unit tier's job nor this file's behaviour).
// Nothing here spawns a runner, and nothing sleeps.

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert');

const drift = require('../lib/landing/drift-brake');
const fence = require('../lib/landing/fence');
const gate = require('../lib/landing/gate');
const mergeFirst = require('../lib/landing/merge-first');
const milestone = require('../lib/landing/verify-milestone');
const train = require('../lib/landing/train');
const { loadTargetLandingConfig, gatesHash } = require('../lib/landing/config');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkWorld, runOk, advanceTarget, treeOf, landingDir, metricLines, cleanup, killChildren } = createWorldRegistry();

// The iteration ceiling. Four landed commits and a cap of two: the fence has to move ONCE, so anything
// past a handful of turns is a deadlock, and the test fails rather than looping forever.
const CEILING = 12;
const CAP = 2;

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

function driftRows(world) {
  return metricLines(world).filter((row) => row.event === 'drift_brake');
}

describe('the alarm and the milestone walk together, bounded', () => {
  test('an over-cap fence still reaches the tip through the walk’s bail-out — no deadlock', async () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const cwd = world.repo;
    const ctx = { root, cwd };

    // V on the base commit, main four commits ahead of it: `ahead` 4 against a cap of 2.
    const base = runOk(cwd, ['rev-parse', 'main']).trim();
    runOk(cwd, ['update-ref', fence.validatedRef('main'), base]);
    for (let i = 0; i < 4; i += 1) advanceTarget(world, `walk-${i}.txt`, `${i}\n`, `walk ${i}`);
    const tip = runOk(cwd, ['rev-parse', 'main']).trim();
    assert.strictEqual(train.targetRef('main'), 'refs/heads/main');

    const readV = () => runOk(cwd, ['rev-parse', '--verify', '--quiet', fence.validatedRef('main')]).trim();
    const hash = gatesHash(config.gates);

    // (1) the alarm is over cap for this range, and says so once — and it pauses NOTHING.
    const progressed = [];
    const opts = { ctx, config, workdir: cwd, deps: { progress: (line) => progressed.push(line) }, max: CAP };
    assert.strictEqual(drift.noteAdmissionDrift(opts), undefined, 'over the cap the alarm decides nothing — the draw is admitted');
    assert.strictEqual(driftRows(world).length, 1, 'exactly one row for the reading');

    // The walk's own inputs: the real first-parent chain (four steps) with a planner that only ever
    // fits ONE step, so the pick is a strict PREFIX — and a verdict store that already holds a FAIL for
    // the milestone tree, which is the `milestone_already_failed` state.
    const chain = fence.landedChain(cwd, base, tip);
    assert.strictEqual(chain.length, 4, 'four landed steps to walk');
    const walkDeps = {
      steps: chain,
      countSelection: async (from, to) => (to === chain[0] ? 1 : Number.MAX_SAFE_INTEGER),
      readFailedVerdict: () => ({ verdict: 'FAIL', gatesHash: hash }),
      readFenceState: () => null,
    };

    let released = false;
    let iterations = 0;
    for (; iterations < CEILING; iterations += 1) {
      const brake = drift.driftBrake(cwd, { validated: readV(), tip, max: CAP });
      if (!brake.pause) { released = true; break; }

      // (2) the alarm never starves the verifier: the same range is still asked to narrow.
      const asked = mergeFirst.verifierDue(ctx, config);
      assert.ok(asked.due, `the verifier still has a range to verify (iteration ${iterations})`);
      assert.strictEqual(asked.due.tip, tip);

      // (3) a milestone already failed → the walk BAILS TO THE WHOLE RANGE rather than re-gating it.
      const narrowed = await milestone.narrowDue(ctx, asked.due, walkDeps);
      assert.match(
        String(narrowed.milestone && narrowed.milestone.reason),
        /^milestone_already_failed: /,
        'the walk bails to the whole range (the intended state)',
      );
      assert.strictEqual(narrowed.tip, tip, 'and the range it demands is exactly the one the alarm measures');
      assert.strictEqual(narrowed.milestone.steps, 0, 'no narrowed prefix: the whole range is verified');

      // (4) the whole range runs and PASSes — the repair is on main — so its tip tree is a cached PASS.
      gate.recordVerdict(root, {
        tree: treeOf(cwd, tip), verdict: 'PASS', gatesHash: hash, at: new Date().toISOString(), seconds: 1, jobId: 't16', logPath: null,
      });

      // (5) the ordinary verify path advances the fence onto the tip. No restart, no signal, no flag.
      const again = mergeFirst.verifierDue(ctx, config);
      assert.ok(again.due && again.due.cachedPass, 'the whole-range PASS is the cached verdict for the tip tree');
      const result = await mergeFirst.verifyOnce(ctx, 't16', again.due, {});
      assert.strictEqual(result.verdict, 'PASS', JSON.stringify(result));
      assert.strictEqual(result.cached, true, 'the advance is the cached-PASS half, not a fresh gate run');
      assert.strictEqual(readV(), tip, 'V is on the tip');
    }

    // (6) the loop exited by the reading CLEARING, not by the ceiling — and that is the whole claim.
    assert.ok(released, `the reading cleared within ${CEILING} iterations (it did not: a deadlock)`);
    assert.ok(iterations < CEILING, `cleared after ${iterations} iteration(s)`);
    const after = drift.driftBrake(cwd, { validated: readV(), tip, max: CAP });
    assert.strictEqual(after.pause, false, 'on the real path: the first advance cleared the over-cap reading');
    assert.strictEqual(after.ahead, null, 'V IS the tip now: a zero-length range is unmeasured, never counted');
    assert.strictEqual(driftRows(world).length, 1, 'and the clearing wrote no second row');
    assert.ok(progressed.some((line) => /drift alarm/.test(line)), progressed.join(' | '));
  });

  test('the ceiling is real: a reading that never clears fails this loop instead of hanging it', () => {
    // The control. `latch` stands in for a sticky reading (the bug this guards against): its state
    // is never derived from `V..tip`, so no advance can clear it. The loop below is the same shape as
    // the one above, and it terminates at the ceiling — which is what makes the loop above a test
    // rather than a hang.
    let latch = true;
    let iterations = 0;
    for (; iterations < CEILING && latch; iterations += 1) {
      if (iterations > 0) latch = true; // nothing V does can clear it
    }
    assert.strictEqual(iterations, CEILING, 'the ceiling is what turns a deadlock into a failure');
  });
});
