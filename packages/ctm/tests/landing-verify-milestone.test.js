'use strict';
// Unit acceptance: the milestone ring — how far past the fence ONE gate reaches.
//
// The milestone ring changes WHICH TIP the verifier gates, never how a verdict is judged, so every acceptance case
// here is about the PICK: a budget in the gate planner's own units, the longest fitting prefix, at
// least one step, O(log steps) planner calls, the kill switch, and today's range kept whenever the
// range cannot be measured. Nothing in this file spawns the planner, the gate or this repository's
// suite: the step list and `countSelection` are injected (tests/ is a no-spawn tier).

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert');

const verifyMilestone = require('../lib/landing/verify-milestone');
const fenceStatus = require('../lib/landing/fence-status');

// The flags are read from the environment on every call, so a case sets and restores its own —
// awaited, so an async subject reads the flag while it is still set.
async function withEnv(vars, fn) {
  const saved = new Map();
  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null);
    if (value === null) delete process.env[name]; else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === null) delete process.env[name]; else process.env[name] = value;
    }
  }
}

const STEPS = ['c1', 'c2', 'c3', 'c4', 'c5'];
const TIP = 'c5';
const VALIDATED = 'v0';

// A counter in the planner's own units: each landed step contributes 100 selected CTM files, so a
// prefix of n steps measures 100 × n — the shape the milestone-pick cases are written against.
function counterFor(chain, filesPerStep = 100) {
  const calls = [];
  const countSelection = async (base, tip) => {
    calls.push({ base, tip });
    const index = chain.indexOf(tip);
    if (index === -1) throw new Error(`unknown step ${tip}`);
    return (index + 1) * filesPerStep;
  };
  return { countSelection, calls };
}

function dueFor(overrides = {}) {
  return {
    config: { target: 'main', gates: [{ name: 'commit-gate', run: 'true' }] },
    target: 'main',
    tip: TIP,
    validated: VALIDATED,
    base: VALIDATED,
    ...overrides,
  };
}

// `narrowDue` narrows only when the pick is a strictly earlier commit, so its git reads are injected.
// `landedQuarantineSteps` (the quarantine arm's one git read) is injected too, so the mocked tier never
// reaches for a repository. A case that wants the arm uses `deps.landedQuarantineSteps` itself.
function narrowDeps(chain, filesPerStep = 100) {
  const { countSelection, calls } = counterFor(chain, filesPerStep);
  return {
    deps: {
      steps: chain,
      countSelection,
      revParse: (_cwd, rev) => `tree-${rev.replace(/\^\{tree\}$/, '')}`,
      readCachedVerdict: () => null,
      readTreeProof: () => null,
      readFailedVerdict: () => null,
      landedQuarantineSteps: () => [],
    },
    calls,
  };
}

afterEach(() => {
  delete process.env.LAND_VERIFY_MILESTONE;
  delete process.env.LAND_VERIFY_MILESTONE_FILES;
});

describe('milestone pick', () => {
  test('the longest prefix inside the budget, then the next one after the fence advances', async () => {
    const { countSelection, calls } = counterFor(STEPS);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: TIP, maxFiles: 200, steps: STEPS, countSelection,
    });
    assert.strictEqual(pick.tip, 'c2', '5 steps of 100 files each, max 200 → the milestone is step 2');
    assert.strictEqual(pick.steps, 2);
    assert.strictEqual(pick.of, 5);
    assert.strictEqual(pick.files, 200);
    assert.strictEqual(pick.reason, undefined);
    assert.ok(calls.every((call) => call.base === VALIDATED), 'every probe measures from the fence');

    // The gate PASSed, so V is now c2: the same range narrows to the NEXT milestone (c4), not back
    // to the same one — the fence advances one bounded step at a time (the whole point of the ring).
    const rest = ['c3', 'c4', 'c5'];
    const next = counterFor(rest);
    const second = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: 'c2', tip: TIP, maxFiles: 200, steps: rest, countSelection: next.countSelection,
    });
    assert.strictEqual(second.tip, 'c4', 'after advancing V to c2 the next milestone is c4 (200 of 300)');
    assert.strictEqual(second.steps, 2);
    assert.strictEqual(second.of, 3);
    assert.ok(next.calls.every((call) => call.base === 'c2'), 'and the next probes measure from the new fence');
  });

  test('one step over the whole budget is still one step', async () => {
    const { countSelection } = counterFor(['big1', 'big2'], 900);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: 'big2', maxFiles: 200, steps: ['big1', 'big2'], countSelection,
    });
    assert.strictEqual(pick.tip, 'big1', 'a 900-file step is never skipped: the milestone is that step');
    assert.strictEqual(pick.steps, 1);
    assert.strictEqual(pick.files, 900);
  });

  test('a single-step range is its own milestone without calling the planner at all', async () => {
    const { countSelection, calls } = counterFor(['only']);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: 'only', maxFiles: 200, steps: ['only'], countSelection,
    });
    assert.strictEqual(pick.tip, 'only');
    assert.strictEqual(pick.steps, 1);
    assert.strictEqual(calls.length, 0, 'no planner call for a range that cannot be split');
  });
});

describe('planner call count is O(log steps)', () => {
  test('16 steps of 10 files each, max 200 → at most 6 probes, and none per step', async () => {
    const chain = Array.from({ length: 16 }, (_v, index) => `s${index + 1}`);
    const { countSelection, calls } = counterFor(chain, 10);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: chain[15], maxFiles: 200, steps: chain, countSelection,
    });
    assert.strictEqual(pick.tip, chain[15], 'the whole range fits (160 files)');
    assert.strictEqual(pick.steps, 16);
    assert.ok(calls.length <= 6, `expected O(log steps) probes, saw ${calls.length}`);
  });

  test('a range that only fits at the start probes exponentially then bisects', async () => {
    const chain = Array.from({ length: 16 }, (_v, index) => `s${index + 1}`);
    const { countSelection, calls } = counterFor(chain, 10);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: chain[15], maxFiles: 55, steps: chain, countSelection,
    });
    assert.strictEqual(pick.tip, chain[4], '5 steps (50 files) fit, 8 steps (80) do not');
    assert.strictEqual(pick.steps, 5);
    assert.ok(calls.length <= 8, `expected O(log steps) probes, saw ${calls.length}`);
    assert.strictEqual(new Set(calls.map((call) => call.tip)).size, calls.length, 'no prefix is probed twice');
  });
});

describe('unmeasurable ranges keep today\'s behaviour', () => {
  test('an empty range answers `no_steps` and never calls the planner', async () => {
    const { countSelection, calls } = counterFor([]);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: TIP, maxFiles: 200, steps: [], countSelection,
    });
    assert.strictEqual(pick.tip, TIP, 'today\'s range: the target tip');
    assert.strictEqual(pick.steps, 0);
    assert.strictEqual(pick.of, 0);
    assert.strictEqual(pick.reason, 'no_steps');
    assert.strictEqual(calls.length, 0);
  });

  test('countSelection throws → the tip is unchanged and the reason travels with it', async () => {
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo',
      validated: VALIDATED,
      tip: TIP,
      maxFiles: 200,
      steps: STEPS,
      countSelection: async () => { throw new Error('planner exploded'); },
    });
    assert.strictEqual(pick.tip, TIP, 'today\'s range: the target tip');
    assert.strictEqual(pick.steps, 0);
    assert.match(pick.reason, /count_selection_failed: planner exploded/);
  });

  test('narrowDue reports the reason on `due.milestone` and keeps the due facts', async () => {
    const due = dueFor();
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, due, {
      steps: STEPS,
      countSelection: async () => { throw new Error('planner exploded'); },
    });
    assert.strictEqual(narrowed.tip, TIP, 'no narrowing happened');
    assert.strictEqual(narrowed.base, VALIDATED);
    assert.strictEqual(narrowed.validated, VALIDATED);
    assert.strictEqual(narrowed.milestone.steps, 0);
    assert.match(narrowed.milestone.reason, /count_selection_failed/);
  });
});

describe('the switch and the budget', () => {
  test('LAND_VERIFY_MILESTONE=0 returns due unchanged', async () => {
    const due = dueFor();
    const result = await withEnv({ LAND_VERIFY_MILESTONE: '0' }, () => verifyMilestone.narrowDue(
      { cwd: '/repo', root: '/repo/.git/landing' },
      due,
      { steps: STEPS, countSelection: async () => { throw new Error('must not be called'); } },
    ));
    assert.strictEqual(result, due, 'the very same object, no milestone key, no candidate read');
  });

  test('a due with no fence to walk from is left alone', async () => {
    const due = dueFor({ base: null });
    const result = await verifyMilestone.narrowDue(
      { cwd: '/repo', root: '/repo/.git/landing' },
      due,
      { steps: STEPS, countSelection: async () => { throw new Error('must not be called'); } },
    );
    assert.strictEqual(result, due);
  });

  test('LAND_VERIFY_MILESTONE_FILES reads per call: default 200, a positive integer wins', async () => {
    assert.strictEqual(verifyMilestone.milestoneFiles(), 200, 'the measured default');
    await withEnv({ LAND_VERIFY_MILESTONE_FILES: '64' }, () => {
      assert.strictEqual(verifyMilestone.milestoneFiles(), 64);
      assert.strictEqual(verifyMilestone.milestoneEnabled(), true);
    });
    assert.strictEqual(verifyMilestone.milestoneFiles(), 200, 'and the default is back');
    for (const bad of ['0', '-5', 'nonsense']) {
      await withEnv({ LAND_VERIFY_MILESTONE_FILES: bad }, () => {
        assert.strictEqual(verifyMilestone.milestoneFiles(), 200, `${bad} is the default, never a zero budget`);
      });
    }
  });
});

describe('narrowDue narrows onto a milestone', () => {
  test('the tip becomes the milestone tip and cachedPass is looked up for THAT tree', async () => {
    const { deps } = narrowDeps(STEPS);
    const due = dueFor();
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, due, deps);
    assert.strictEqual(narrowed.tip, 'c2');
    assert.deepStrictEqual(narrowed.milestone, { steps: 2, of: 5, files: 200, overBudget: false });
    assert.strictEqual(narrowed.base, VALIDATED, 'the base the gate is handed is still the fence');
    assert.ok(!('cachedPass' in narrowed), 'no verdict for the milestone tree, so none is carried');
    assert.strictEqual(due.tip, TIP, 'the input due is not mutated');
  });

  test('a milestone tree that already FAILED these gates is never re-picked: the whole range is verified', async () => {
    const { deps } = narrowDeps(STEPS);
    const seen = [];
    deps.readFailedVerdict = (root, tree, hash) => {
      seen.push({ root, tree, hash });
      return tree === 'tree-c2' ? { verdict: 'FAIL', tree, gatesHash: hash } : null;
    };
    const due = dueFor();
    const result = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, due, deps);
    assert.strictEqual(result.tip, TIP, 'the verify covers validated..tip, which carries the repair');
    assert.strictEqual(result.base, VALIDATED);
    assert.strictEqual(result.milestone.steps, 0);
    assert.match(result.milestone.reason, /^milestone_already_failed: c2/);
    assert.ok(!('cachedPass' in result));
    assert.deepStrictEqual(seen.map((entry) => [entry.root, entry.tree]), [['/repo/.git/landing', 'tree-c2']]);
    assert.ok(seen[0].hash, 'looked up under the due config gates hash');
  });

  test('the default FAIL reader matches only a FAIL verdict under the same gates hash', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const gate = require('../lib/landing/gate');
    const { gatesHash } = require('../lib/landing/config');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'milestone-fail-'));
    try {
      const { deps } = narrowDeps(STEPS);
      delete deps.readFailedVerdict;
      const due = dueFor();
      const hash = gatesHash(due.config.gates);
      gate.recordVerdict(root, { tree: 'tree-c2', verdict: 'FAIL', gatesHash: 'other-hash' });
      let result = await verifyMilestone.narrowDue({ cwd: '/repo', root }, due, deps);
      assert.strictEqual(result.tip, 'c2', 'a FAIL under different gates is not this verdict');
      gate.recordVerdict(root, { tree: 'tree-c2', verdict: 'FAIL', gatesHash: hash });
      result = await verifyMilestone.narrowDue({ cwd: '/repo', root }, due, deps);
      assert.strictEqual(result.tip, TIP);
      assert.match(result.milestone.reason, /milestone_already_failed/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a cached PASS for the FULL tip is accepted as is: no milestone, no planner call', async () => {
    const { deps, calls } = narrowDeps(STEPS);
    const due = dueFor({ cachedPass: { verdict: 'PASS', tree: 'tip-tree' } });
    const result = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, due, deps);
    assert.strictEqual(result, due, 'advancing V to the newest tip for free beats any milestone');
    assert.strictEqual(calls.length, 0, 'nothing is measured');
  });

  test('merge-first bounds the drain verifier per RANGE (base..tip), so a milestone PASS re-arms the next one', () => {
    const fs = require('node:fs');
    const src = fs.readFileSync(require.resolve('../lib/landing/merge-first'), 'utf8');
    assert.match(src, /verifier\.attempted\.has\(`\$\{due\.base\}\.\.\$\{due\.tip\}`\)/, 'verifierNeeded reads the range key');
    assert.match(src, /verifier\.attempted\.add\(`\$\{due\.base\}\.\.\$\{due\.tip\}`\)/, 'verifierTick writes the same key');
    assert.doesNotMatch(src, /verifier\.attempted\.add\(n\.tip\)/, 'never the milestone tip alone');
    const once = src.slice(src.indexOf('async function verifyOnce('), src.indexOf('async function acceptCachedPass('));
    // The narrowing moved into chained-plan-base.js#chainNarrow, which
    // skips it for a chained run and otherwise calls narrowDue -- still under the claim.
    assert.ok(once.indexOf('verifierClaim.acquire') >= 0
      && once.indexOf('verifierClaim.acquire') < once.indexOf('chainedPlanBase.chainNarrow'),
      'the operator path narrows under the verifier claim (one probe worktree per root)');
    const chainSrc = fs.readFileSync(require.resolve('../lib/landing/chained-plan-base'), 'utf8');
    assert.match(chainSrc.slice(chainSrc.indexOf('async function chainNarrow(')), /verifyMilestone\.narrowDue\(/,
      'chainNarrow still narrows through verify-milestone when the run is not chained');
  });

  test('a cached PASS for the milestone tree is carried, under the same gates hash', async () => {
    const { deps } = narrowDeps(STEPS);
    const seen = [];
    deps.readCachedVerdict = (root, tree, hash) => {
      seen.push({ root, tree, hash });
      return tree === 'tree-c2' ? { verdict: 'PASS', tree } : null;
    };
    const narrowed = await verifyMilestone.narrowDue(
      { cwd: '/repo', root: '/repo/.git/landing' },
      dueFor(),
      deps,
    );
    assert.strictEqual(narrowed.tip, 'c2');
    assert.deepStrictEqual(narrowed.cachedPass, { verdict: 'PASS', tree: 'tree-c2' });
    assert.strictEqual(seen.length, 1, 'the readers are asked about the milestone tree only');
    assert.strictEqual(seen[0].tree, 'tree-c2');
  });

  test('a range that fits in one milestone changes nothing', async () => {
    const { deps } = narrowDeps(STEPS, 10);
    const due = dueFor();
    const result = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, due, deps);
    assert.strictEqual(result, due, 'the whole range fits, so there is nothing to narrow');
  });
});

// The milestone deadlock. The first milestone is the first step; it FAILed
// on oss-isolation-lint, a red that later main already fixed. `pickMilestone` reads only the file budget,
// so it re-picked that step on every new main tip, FAILed again, and the fence could never advance
// (deadlock). The fence only needs SOME later step's tree to pass, so the observation of the last FAIL
// on THIS V steers the next pick past the red prefix.
describe('redMilestone: the FAIL the fence may step past', () => {
  const observation = (over = {}) => ({
    validated: VALIDATED, lastVerdict: 'FAIL', identities: ['phase\u0000x\u0000x'], tip: 'c1', ...over,
  });

  test('a FAIL with named identities, for this same V, answers its tip', () => {
    assert.strictEqual(verifyMilestone.redMilestone(observation(), VALIDATED), 'c1');
  });

  test('a FAIL that names nothing (gate timeout, no verdict) answers null — infrastructure, not a red', () => {
    assert.strictEqual(verifyMilestone.redMilestone(observation({ identities: [] }), VALIDATED), null);
    assert.strictEqual(verifyMilestone.redMilestone(observation({ identities: null }), VALIDATED), null);
    assert.strictEqual(verifyMilestone.redMilestone(observation({ identities: undefined }), VALIDATED), null);
  });

  test('a PASS answers null: there is no red to step past', () => {
    assert.strictEqual(verifyMilestone.redMilestone(observation({ lastVerdict: 'PASS' }), VALIDATED), null);
  });

  test('a FAIL for a different V answers null: the observation is about one fence', () => {
    assert.strictEqual(verifyMilestone.redMilestone(observation({ validated: 'another-v' }), VALIDATED), null);
  });

  test('no observation, or a FAIL that names no tip, answers null', () => {
    assert.strictEqual(verifyMilestone.redMilestone(null, VALIDATED), null);
    assert.strictEqual(verifyMilestone.redMilestone(undefined, VALIDATED), null);
    assert.strictEqual(verifyMilestone.redMilestone(observation({ tip: null }), VALIDATED), null);
  });
});

// The step past a red used to be `Math.max(lo, 2 × failedPrefix)`, so a red
// could override the file budget and — on a long red train — inflate ONE milestone into a very large
// file set. The step past is now CAPPED by the same budget the
// rest of the pick obeys; the walk still advances (never re-picks the same red prefix) via a floor of
// exactly one step past the red when the budget admits nothing further.
describe('the pick steps past a red milestone (pastTip), bounded by the budget', () => {
  // 8 landed steps of 100 selected files each; maxFiles 100, so the budget alone only ever fits ONE
  // step — exactly the live deadlock, where the red prefix is the only milestone the budget allows.
  const CHAIN = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'];
  const pickWith = (pastTip, maxFiles = 100) => {
    const { countSelection, calls } = counterFor(CHAIN);
    return {
      calls,
      promise: verifyMilestone.pickMilestone({
        cwd: '/repo', validated: VALIDATED, tip: CHAIN[7], maxFiles, steps: CHAIN, countSelection, pastTip,
      }),
    };
  };

  test('a red at step 1 steps one step past it instead of re-picking the same prefix', async () => {
    const pick = await pickWith(CHAIN[0]).promise;
    assert.strictEqual(pick.tip, CHAIN[1], 'the next pick clears the red step (2 steps), never repeats it');
    assert.strictEqual(pick.steps, 2);
    assert.strictEqual(pick.of, 8);
    assert.strictEqual(pick.pastRed, CHAIN[0], 'the red milestone travels with the pick');
  });

  test('the red\'s growth is capped by the budget, not the force-grown prefix', async () => {
    // 10 steps × 100 files, maxFiles 300 → the budget admits exactly 3 steps. A red at step 2 would
    // force-grow to 2 × (1 + 1) = 4 steps (400 files), past the budget; the pick must stay at 3.
    const chain = Array.from({ length: 10 }, (_v, index) => `t${index + 1}`);
    const { countSelection, calls } = counterFor(chain);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: chain[9], maxFiles: 300, steps: chain, countSelection, pastTip: chain[1],
    });
    assert.strictEqual(pick.steps, 3, 'capped at the budget-admissible 3 steps, never the force-grown 4');
    assert.strictEqual(pick.tip, chain[2]);
    assert.strictEqual(pick.files, 300, 'the selection sits exactly at the budget, never above it');
    assert.ok(pick.steps > 2, 'and it is still strictly past the 2-step red prefix');
    assert.strictEqual(pick.pastRed, chain[1]);
    assert.ok(calls.every((call) => call.base === VALIDATED), 'every probe measures from the fence');
  });

  test('with no red the same range picks the same bounded prefix: the cap changed nothing', async () => {
    const chain = Array.from({ length: 10 }, (_v, index) => `t${index + 1}`);
    const { countSelection } = counterFor(chain);
    const pick = await verifyMilestone.pickMilestone({
      cwd: '/repo', validated: VALIDATED, tip: chain[9], maxFiles: 300, steps: chain, countSelection,
    });
    assert.strictEqual(pick.steps, 3);
    assert.strictEqual(pick.files, 300);
    assert.ok(!('pastRed' in pick));
  });

  test('the doubling still applies when it fits inside the budget', async () => {
    // maxFiles 1000 admits all 8 steps, so nothing caps the red's 2 × step — the doubling is kept.
    const pick = await pickWith(CHAIN[0], 1000).promise;
    assert.strictEqual(pick.steps, 2, 'the red still doubles the failed prefix, well inside the budget');
    assert.strictEqual(pick.tip, CHAIN[1]);
  });

  test('the walk advances past a red prefix in bounded runs, never re-picking the same prefix', async () => {
    // One red run per step: run k proves chain[k] red and the next pick must be strictly longer. With a
    // one-step budget the pick advances exactly one step each run until it reaches the range tip — a
    // bounded number of runs, and never the same prefix twice.
    const seen = [];
    for (let k = 0; k < CHAIN.length - 1; k += 1) {
      // eslint-disable-next-line no-await-in-loop
      const pick = await pickWith(CHAIN[k]).promise;
      assert.notStrictEqual(pick.tip, CHAIN[k], `run ${k}: the red prefix is never re-picked`);
      assert.ok(pick.steps > k + 1, `run ${k}: the pick is strictly past the ${k + 1}-step red prefix`);
      assert.ok(pick.steps <= CHAIN.length, `run ${k}: and never past the range tip`);
      seen.push(pick.steps);
    }
    assert.deepStrictEqual(seen, [2, 3, 4, 5, 6, 7, 8], 'each run advances one step, bounded by of = 8');
  });

  test('a red at the LAST step has nothing past it: the whole range stands, un-narrowed', async () => {
    // failedAt 7 is the range tip itself: there is no later step to pick, so the pick is the whole range
    // and `narrowDue` (tip === due.tip) leaves `due` as the honest broad verify rather than a narrowed
    // milestone — never a re-picked tree, never a wrong one.
    const pick = await pickWith(CHAIN[7]).promise;
    assert.strictEqual(pick.steps, CHAIN.length);
    assert.strictEqual(pick.tip, CHAIN[7]);
    const { deps } = narrowDeps(CHAIN);
    deps.readFenceState = () => ({
      validated: VALIDATED, lastVerdict: 'FAIL', identities: ['phase\u0000x\u0000x'], tip: CHAIN[7],
    });
    const due = dueFor({ tip: CHAIN[7] });
    const result = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, due, deps);
    assert.strictEqual(result, due, 'the range is not narrowed onto the red tip');
  });

  test('a pastTip that is not in the chain leaves the pick unchanged', async () => {
    const pick = await pickWith('not-a-step').promise;
    assert.strictEqual(pick.tip, CHAIN[0], 'an unknown red is no red: the 1-step budget pick stands');
    assert.strictEqual(pick.steps, 1);
    assert.ok(!('pastRed' in pick), 'nothing to carry when nothing was proven red on this chain');
  });
});

describe('narrowDue reads the fence observation to step past a red milestone', () => {
  // 150 files/step against the 200 default: the budget fits only ONE step, so a two-step pick can
  // only come from the observation — the assertion proves the red milestone steered the walk.
  const withFence = (state) => {
    const { deps } = narrowDeps(STEPS, 150);
    deps.readFenceState = () => state;
    return deps;
  };

  test('the red milestone from fence-state pushes the pick one step past it', async () => {
    const deps = withFence({ validated: VALIDATED, lastVerdict: 'FAIL', identities: ['phase\u0000x\u0000x'], tip: STEPS[0] });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, STEPS[1], 'the milestone clears the red step');
    assert.strictEqual(narrowed.milestone.pastRed, STEPS[0]);
  });

  test('a FAIL that names nothing re-runs the same milestone', async () => {
    const deps = withFence({ validated: VALIDATED, lastVerdict: 'FAIL', identities: [], tip: STEPS[0] });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, STEPS[0], 'the same milestone runs again');
    assert.ok(!('pastRed' in narrowed.milestone), 'no red to carry when nothing was named');
  });
});

// The rule. THE MEASURED DEFECT: `pickMilestone`
// picked the 3-step prefix the planner still calls narrow — every later range contains a
// gate-infrastructure change, so the planner falls back to `mode: broad` and reports the whole CTM
// inventory — and the progress floor then advanced exactly ONE first-parent step past the last red. The
// verifier gated a six-hour-old tip that predated main's own released quarantines, so no run could pass
// and the fence never advanced. `narrowDue` must REFUSE to narrow in exactly two situations and verify
// main's newest tip instead; both are driven here with no repository, no planner and no child process.
describe("the narrowing rule: narrowDue never picks a tip missing what the last FAIL released", () => {
  // The metrics store's own verify rows (the period is MEASURED from run history, never a constant):
  // median 8,584.684 s ≈ 2.38 h. These are the five measured durations, in file order.
  const VERIFY_ROWS = [
    { event: 'verify', seconds: 6110.845 },
    { event: 'verify', seconds: 8584.684 },
    { event: 'verify', seconds: 9743.675 },
    { event: 'verify', seconds: 10567.257 },
    { event: 'verify', seconds: 7896.412 },
  ];
  const NOW = Date.parse('2026-11-21T08:00:00.000Z');
  // A fence observed one minute ago — under any measured period, so the stale-fence arm cannot hold by default.
  const freshFence = (over = {}) => ({
    validated: VALIDATED,
    since: new Date(NOW - 60_000).toISOString(),
    lastVerdict: 'PASS',
    identities: [],
    tip: TIP,
    ...over,
  });
  // 100 files/step against the 200 default → the budget-fitted pick alone is two steps (c2).
  const ruleDeps = (over = {}) => {
    const { deps, calls } = narrowDeps(STEPS);
    deps.now = NOW;
    deps.readMetrics = async () => ({ rows: VERIFY_ROWS });
    deps.readFenceState = () => freshFence();
    deps.readFixRequests = async () => [];
    deps.isAncestor = () => true;
    Object.assign(deps, over);
    return { deps, calls };
  };

  test("a fence stale for longer than one measured verify period verifies main's newest tip", async () => {
    const sixHoursAgo = new Date(NOW - 6 * 3_600_000).toISOString();
    const { deps, calls } = ruleDeps({ readFenceState: () => freshFence({ since: sixHoursAgo }) });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, TIP, "the stale pick is discarded: main's newest tip is verified");
    assert.strictEqual(narrowed.base, VALIDATED, 'the gate is still handed the fence as its base');
    assert.strictEqual(narrowed.milestone.steps, 0, 'no narrowing was applied');
    assert.match(narrowed.milestone.reason, /^stale_fence: /);
    assert.strictEqual(calls.length, 0, 'decided BEFORE the pick — the planner is never consulted');
  });

  test('the boundary case — a fence stale but UNDER the measured period still narrows', async () => {
    // One hour stale, the measured period ≈ 2.38 h: the condition must be the PERIOD, not staleness.
    const oneHourAgo = new Date(NOW - 3_600_000).toISOString();
    const { deps } = ruleDeps({ readFenceState: () => freshFence({ since: oneHourAgo }) });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, STEPS[1], 'under one period, narrowing keeps its job');
    assert.strictEqual(narrowed.milestone.steps, 2);
  });

  test("a landed fix for the last FAIL that the picked milestone lacks verifies main's newest tip", async () => {
    const { deps, calls } = ruleDeps({
      // FAIL on this V whose red is the first step, so the pick steps to c2 — the milestone to test.
      readFenceState: () => freshFence({ lastVerdict: 'FAIL', identities: ['phase\u0000x\u0000x'], tip: STEPS[0] }),
      readFixRequests: async () => [{ id: 'fr1', verifierTip: STEPS[0], members: ['commit-abc1234'] }],
      isAncestor: () => false, // the repair is NOT contained in the picked milestone
    });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, TIP, "the narrowed pick is discarded: main's newest tip is verified");
    assert.strictEqual(narrowed.base, VALIDATED);
    assert.strictEqual(narrowed.milestone.steps, 0, 'no narrowing was applied');
    assert.match(narrowed.milestone.reason, /^landed_fix_outside_milestone: abc1234 /);
    assert.ok(calls.length > 0, 'the pick ran first — the question is about the tip it picked');
  });

  test('the negative — a landed fix the picked milestone ALREADY contains does not stop the narrowing', async () => {
    const { deps } = ruleDeps({
      readFenceState: () => freshFence({ lastVerdict: 'FAIL', identities: ['phase\u0000x\u0000x'], tip: STEPS[0] }),
      readFixRequests: async () => [{ id: 'fr1', verifierTip: STEPS[0], members: ['commit-abc1234'] }],
      isAncestor: () => true, // the repair IS inside the milestone: nothing to fix, keep narrowing
    });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, STEPS[1], 'the milestone past the red stands');
    assert.strictEqual(narrowed.milestone.steps, 2);
  });

  test('with NEITHER condition holding, narrowing keeps its real job', async () => {
    const { deps } = ruleDeps(); // fresh PASS fence, no fix requests
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, STEPS[1], 'the budget-fitted milestone (two steps)');
    assert.strictEqual(narrowed.milestone.steps, 2);
    assert.strictEqual(narrowed.milestone.overBudget, false, 'and its own selection is inside the budget');
  });

  test('a store with no verify history cannot prove staleness: the run narrows exactly as before', async () => {
    const { deps } = ruleDeps({
      readMetrics: async () => ({ rows: [{ event: 'advance', seconds: 5 }] }),
      readFenceState: () => freshFence({ since: new Date(NOW - 30 * 3_600_000).toISOString() }),
    });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, STEPS[1], 'no period means no staleness claim, never a guess');
  });
});

// The helpers the rule is built from, exercised directly so the rule never needs a second implementation.
describe("the narrowing rule: the measured period and the fix-request readers", () => {
  test('the period is the MEDIAN of the verify rows — measured, never a constant', () => {
    const rows = [
      { event: 'advance', seconds: 1 },
      { event: 'verify', seconds: 300 },
      { event: 'verify', seconds: 200 },
      { event: 'verify', seconds: 100 },
    ];
    assert.strictEqual(verifyMilestone.measuredVerifyPeriodMs(rows), 200_000, 'median of 100/200/300 s');
  });

  test('non-numeric and non-positive durations are ignored, and no verify row means no period', () => {
    const rows = [{ event: 'verify', seconds: 'nope' }, { event: 'verify', seconds: 0 }, { event: 'verify', seconds: 50 }];
    assert.strictEqual(verifyMilestone.measuredVerifyPeriodMs(rows), 50_000);
    assert.strictEqual(verifyMilestone.measuredVerifyPeriodMs([{ event: 'advance', seconds: 5 }]), null);
    assert.strictEqual(verifyMilestone.measuredVerifyPeriodMs([]), null);
    assert.strictEqual(verifyMilestone.measuredVerifyPeriodMs(null), null);
  });

  test("fenceStaleMs reads the observation's own `since`, and only for THIS V", () => {
    const now = Date.parse('2026-11-21T08:00:00Z');
    const obs = { validated: VALIDATED, since: '2026-11-21T06:00:00Z' };
    assert.strictEqual(verifyMilestone.fenceStaleMs(obs, VALIDATED, now), 2 * 3_600_000);
    assert.strictEqual(verifyMilestone.fenceStaleMs(obs, 'other-v', now), null, "another V's observation is not this fence's");
    assert.strictEqual(verifyMilestone.fenceStaleMs({ validated: VALIDATED, since: null }, VALIDATED, now), null);
    assert.strictEqual(verifyMilestone.fenceStaleMs(null, VALIDATED, now), null);
  });

  test("landedCommitsOf reads a request's members and a close's fixCommit", () => {
    assert.deepStrictEqual(
      verifyMilestone.landedCommitsOf({ members: ['commit-abc1234', 'phase:whatever'], closed: { fixCommit: 'def5678' } }),
      ['abc1234', 'def5678'],
    );
    assert.deepStrictEqual(verifyMilestone.landedCommitsOf({ members: ['not-a-commit'] }), []);
    assert.deepStrictEqual(verifyMilestone.landedCommitsOf(null), []);
  });

  test('fixRequestForVerdict matches the verifier tip or the blamed job — open or closed alike', () => {
    const obs = { tip: 'c1', holdJobId: 'verify-main-c1' };
    assert.strictEqual(verifyMilestone.fixRequestForVerdict({ verifierTip: 'c1' }, obs), true);
    assert.strictEqual(verifyMilestone.fixRequestForVerdict({ culpritJobId: 'verify-main-c1' }, obs), true);
    assert.strictEqual(verifyMilestone.fixRequestForVerdict({ quarantineJobId: 'verify-main-c1' }, obs), true);
    assert.strictEqual(verifyMilestone.fixRequestForVerdict({ verifierTip: 'other' }, obs), false);
    assert.strictEqual(verifyMilestone.fixRequestForVerdict(null, obs), false);
  });

  test('landedFixMissingFrom requires a FAIL, and a probe that cannot answer counts as "not contained"', () => {
    const obs = { lastVerdict: 'FAIL', tip: 'c1' };
    const requests = [{ id: 'fr1', verifierTip: 'c1', members: ['commit-abc1234'] }];
    assert.deepStrictEqual(
      verifyMilestone.landedFixMissingFrom('/repo', obs, 'c2', requests, () => false),
      { commit: 'abc1234', id: 'fr1' },
    );
    assert.strictEqual(verifyMilestone.landedFixMissingFrom('/repo', obs, 'c2', requests, () => true), null);
    assert.strictEqual(
      verifyMilestone.landedFixMissingFrom('/repo', { ...obs, lastVerdict: 'PASS' }, 'c2', requests, () => false),
      null, 'no FAIL verdict, nothing to check',
    );
    assert.strictEqual(
      verifyMilestone.landedFixMissingFrom('/repo', obs, 'c2', requests, () => { throw new Error('bad object'); }).commit,
      'abc1234', 'an unreadable pair is the conservative direction, never a throw',
    );
  });
});

// The rule's follow-up. THE INCIDENT: the fence advanced onto
// its gate tip (a run whose FAIL was attributed to reds main already carried, so the
// fence moved onto the tip it gated — `since: null`, `advancedAt` set, every hold field null). The next
// run claimed, found main three first-parent steps on, and narrowed to step 1 via the
// budget-fits search: one of many files selected for the one-step tree, over budget at two steps
// because step 2 is gate infrastructure. Step 2 is the repair — it pins the gzip
// sibling digests in the reviewed canonical policy record — and no fix request existed for it, so the
// original rule was blind: the run re-failed `not ok 65` in release-contracts on a tree that predated
// its own fix and V never reached main. Both structural blind spots are pinned here, with no repository,
// no planner and no child process.
describe("the narrowing rule, follow-up: the advance-branch clock and the commit-graph arm", () => {
  // The landed first-parent chain V..main's newest tip, oldest first: three steps, exactly the range
  // `listSteps(V, tip)` returned.
  const CHAIN3 = ['s1', 's2', 's3'];
  const NEWEST = CHAIN3[2];
  const NOW = Date.parse('2026-11-21T08:51:46.000Z');
  // The FAIL's own identities, byte for byte: the release-contracts test whose fixture step 2 repairs.
  const FAIL_IDENTITY = 'test\u0000release-contracts\u0000tests/release-baseline.test.js';
  // The metrics store's own verify rows; the median (8,584.684 s ≈ 2.38 h) is the measured period.
  const VERIFY_ROWS = [
    { event: 'verify', seconds: 6110.845 },
    { event: 'verify', seconds: 8584.684 },
    { event: 'verify', seconds: 9743.675 },
    { event: 'verify', seconds: 10567.257 },
    { event: 'verify', seconds: 7896.412 },
  ];
  // THE ADVANCE-BRANCH OBSERVATION: what `noteFenceObservation` leaves when a run moves V onto the tip
  // it gated — `since: null`, `advancedAt` stamped, the hold fields cleared. `tip` is the gated tip, so
  // it equals V (which is why `redMilestone` cannot steer the pick either).
  const advanceFence = (over = {}) => ({
    validated: VALIDATED,
    tip: VALIDATED,
    since: null,
    unchanged: 0,
    lastVerdict: 'FAIL',
    identities: [FAIL_IDENTITY],
    alarmed: null,
    advancedAt: NOW - 102_000, // V was moved onto its tip 102 s before this run claimed
    holdReason: null,
    holdJobId: null,
    ...over,
  });
  // 150 files/step against the 200 default: `fits(1)` true, `fits(2)` false — the budget-fits search
  // picks step 1, which is the narrowed tip the repair sits outside of.
  const graphDeps = (over = {}) => {
    const { deps, calls } = narrowDeps(CHAIN3, 150);
    deps.now = NOW;
    deps.readMetrics = async () => ({ rows: VERIFY_ROWS });
    deps.readFenceState = () => advanceFence();
    deps.readFixRequests = async () => [];
    deps.isAncestor = () => true;
    deps.changedFiles = (_cwd, sha) => ({
      s2: ['tests/release-baseline.test/init/03.js'],
      s3: ['docs/unrelated.md'],
    }[sha] || []);
    Object.assign(deps, over);
    return { deps, calls };
  };

  test("the landed repair sitting on the NEXT step pushes the run onto main's newest tip", async () => {
    const { deps, calls } = graphDeps();
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor({ tip: NEWEST }), deps);
    assert.strictEqual(narrowed.tip, NEWEST, "the 1-step pick (s1) is discarded: main's newest tip is verified");
    assert.strictEqual(narrowed.base, VALIDATED, 'the gate is still handed the fence as its base');
    assert.strictEqual(narrowed.milestone.steps, 0, 'no narrowing was applied');
    assert.match(narrowed.milestone.reason, /^landed_repair_outside_milestone: s2 /);
    assert.match(narrowed.milestone.reason, /tests\/release-baseline\.test\/init\/03\.js/);
    assert.ok(calls.length > 0, 'the pick ran first — the question is about the tip it picked');
  });

  test("the negative — a fresh advance with no landed repair outside the milestone still narrows", async () => {
    // Steps 2 and 3 touch files the FAIL never named: nothing landed in response to it, so the pick
    // stands exactly as it did before this arm existed. This is the shape the arm must NOT widen.
    const { deps } = graphDeps({ changedFiles: () => ['docs/unrelated.md'] });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor({ tip: NEWEST }), deps);
    assert.strictEqual(narrowed.tip, CHAIN3[0], 'the budget-fitted 1-step milestone stands');
    assert.strictEqual(narrowed.milestone.steps, 1);
    assert.strictEqual(narrowed.milestone.reason, undefined);
  });

  test('the negative — a repair the picked milestone ALREADY contains does not stop the narrowing', async () => {
    // 100 files/step admits two steps, so the pick (s2) CONTAINS the repair on step 2: the question is
    // about what the milestone lacks, and it lacks nothing, so the narrowing stands.
    const { deps } = graphDeps({ countSelection: narrowDeps(CHAIN3, 100).deps.countSelection });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor({ tip: NEWEST }), deps);
    assert.strictEqual(narrowed.tip, CHAIN3[1], 'the two-step milestone (s2) — the repair is inside it');
    assert.strictEqual(narrowed.milestone.steps, 2);
    assert.strictEqual(narrowed.milestone.reason, undefined);
  });

  test('the advance-branch record IS stale once `advancedAt` is older than the measured period', async () => {
    // The structural hole: `since` is null on the advance branch, so reading it alone made the staleness condition
    // unreachable on the only kind of run that follows a red the fence just absorbed. Three hours is
    // well past the measured ≈2.38 h, and the pick's own reads must still never run.
    const { deps, calls } = graphDeps({
      readFenceState: () => advanceFence({ advancedAt: NOW - 3 * 3_600_000 }),
    });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor({ tip: NEWEST }), deps);
    assert.strictEqual(narrowed.tip, NEWEST, "main's newest tip is verified");
    assert.match(narrowed.milestone.reason, /^stale_fence: /);
    assert.strictEqual(calls.length, 0, 'decided BEFORE the pick — the planner is never consulted');
  });

  test('the negative — a FRESH advance (advancedAt seconds ago) is not stale and narrows as before', async () => {
    const { deps } = graphDeps({
      readFenceState: () => advanceFence({ advancedAt: NOW - 30_000 }),
      changedFiles: () => ['docs/unrelated.md'],
    });
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor({ tip: NEWEST }), deps);
    assert.strictEqual(narrowed.tip, CHAIN3[0], 'a fence moved onto its tip 30 s ago is not stale');
    assert.strictEqual(narrowed.milestone.steps, 1);
  });

  test('the identity paths are the `test` identities, and a fixture directory is part of its test', () => {
    assert.deepStrictEqual(
      verifyMilestone.identityFilePaths([FAIL_IDENTITY, 'phase\u0000release-contracts\u0000release-contracts', null]),
      ['tests/release-baseline.test.js'],
      'a phase identity names a phase, not a repo path',
    );
    assert.strictEqual(verifyMilestone.pathNamedBy('tests/release-baseline.test/init/03.js', 'tests/release-baseline.test.js'), true);
    assert.strictEqual(verifyMilestone.pathNamedBy('tests/release-baseline.test.js', 'tests/release-baseline.test.js'), true);
    assert.strictEqual(verifyMilestone.pathNamedBy('tests/release-baseline.test-other.js', 'tests/release-baseline.test.js'), false);
    assert.strictEqual(verifyMilestone.pathNamedBy('docs/unrelated.md', 'tests/release-baseline.test.js'), false);
  });

  test('landedRepairMissingFrom walks the steps OUTSIDE the pick, newest first, and survives an unreadable one', () => {
    const obs = { lastVerdict: 'FAIL', identities: [FAIL_IDENTITY] };
    const seen = [];
    const read = (_cwd, sha) => { seen.push(sha); return { s2: ['tests/release-baseline.test/init/03.js'], s3: ['docs/x.md'] }[sha] || []; };
    assert.deepStrictEqual(
      verifyMilestone.landedRepairMissingFrom('/repo', obs, { chain: CHAIN3, pickSteps: 1 }, read),
      { commit: 's2', path: 'tests/release-baseline.test/init/03.js' },
    );
    assert.deepStrictEqual(seen, ['s3', 's2'], 'newest first, and the steps INSIDE the pick are never read');
    assert.strictEqual(
      verifyMilestone.landedRepairMissingFrom('/repo', obs, { chain: CHAIN3, pickSteps: 3 }, read),
      null, 'a repair inside the milestone is not missing',
    );
    assert.strictEqual(
      verifyMilestone.landedRepairMissingFrom('/repo', { ...obs, lastVerdict: 'PASS' }, { chain: CHAIN3, pickSteps: 1 }, read),
      null, 'no FAIL verdict, nothing to repair',
    );
    assert.strictEqual(
      verifyMilestone.landedRepairMissingFrom('/repo', obs, { chain: null, pickSteps: 1 }, read),
      null, 'no chain, no answer — never a claim about a graph that was not read',
    );
    assert.strictEqual(
      verifyMilestone.landedRepairMissingFrom('/repo', obs, { chain: CHAIN3, pickSteps: 1 }, () => { throw new Error('bad object'); }),
      null, 'an unreadable delta is not evidence of a repair, never a throw',
    );
  });
});

// ================================================================================================
// Quarantine awareness: a narrowed pick
// must never PREDATE a quarantine-add commit already on main. `narrowDue`'s quarantine arm asks the steps
// OUTSIDE the pick — `chain.slice(pick.steps)`, i.e. `landedQuarantineSteps(cwd, pick.tip, due.tip)` —
// and refuses the pick when one of them is a quarantine-add, keeping main's newest tip exactly as the
// landed-fix arms do. Unlike them it is NOT gated on the last verdict. These cases drive the rule with no repository;
// the real-repo cases further down prove the same rule on git.
describe('a landed quarantine outside the pick refuses the narrowing', () => {
  // A ledger-only ADD step, in the shape `landedQuarantineSteps` returns.
  const QADD = 'deadbeefcafe00000000';
  const aQuarantineStep = { commit: QADD, ledgers: ['tests/quarantine.json'], added: 1 };
  // Records the range the arm asks about and answers a hit only for the pick these cases produce (c2).
  const quarantineOutside = (seen) => (_cwd, from, to) => {
    seen.push({ from, to });
    return from === 'c2' ? [aQuarantineStep] : [];
  };

  test("a quarantine-add step past the pick verifies main's newest tip, naming its sha12", async () => {
    const { deps, calls } = narrowDeps(STEPS); // 100 files/step → the budget-fitted pick is the 2-step c2
    const seen = [];
    deps.landedQuarantineSteps = quarantineOutside(seen);
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, TIP, "the narrowed pick is discarded: main's newest tip is verified");
    assert.strictEqual(narrowed.base, VALIDATED, 'the gate is still handed the fence as its base');
    assert.strictEqual(narrowed.milestone.steps, 0, 'no narrowing was applied');
    assert.strictEqual(narrowed.milestone.of, STEPS.length, "the refusal carries the pick's own step total");
    assert.strictEqual(narrowed.milestone.files, null);
    assert.match(narrowed.milestone.reason, /^landed_quarantine_outside_milestone: deadbeefcafe$/);
    assert.deepStrictEqual(seen, [{ from: 'c2', to: TIP }], 'asked about exactly the steps OUTSIDE the pick');
    assert.ok(calls.length > 0, 'the pick ran first — the question is about the tip it picked');
  });

  test('no quarantine-add outside the pick leaves the narrowing exactly as it was', async () => {
    const { deps } = narrowDeps(STEPS);
    const seen = [];
    deps.landedQuarantineSteps = (_cwd, from, to) => { seen.push({ from, to }); return []; };
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, 'c2', 'the budget-fitted two-step milestone stands');
    assert.strictEqual(narrowed.milestone.steps, 2);
    assert.strictEqual(narrowed.milestone.reason, undefined);
    assert.deepStrictEqual(seen, [{ from: 'c2', to: TIP }]);
  });

  test('the rule is NOT gated on the last verdict: a PASS fence is still refused for a landed quarantine', async () => {
    const { deps } = narrowDeps(STEPS);
    deps.readFenceState = () => ({ validated: VALIDATED, lastVerdict: 'PASS', identities: [], tip: TIP, since: null });
    deps.landedQuarantineSteps = () => [aQuarantineStep];
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, TIP);
    assert.strictEqual(narrowed.milestone.steps, 0);
    assert.match(narrowed.milestone.reason, /^landed_quarantine_outside_milestone: deadbeefcafe$/);
  });

  test('a quarantine helper that finds nothing never refuses — a non-answer is never a verdict', async () => {
    const { deps } = narrowDeps(STEPS);
    deps.landedQuarantineSteps = () => [];
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, 'c2');
    assert.strictEqual(narrowed.milestone.reason, undefined);
  });

  test('no landed quarantine outside the pick: the pre-existing "NEITHER condition" shape still narrows', async () => {
    // The same shape as the `with NEITHER condition holding` case: a fresh PASS fence, no fix requests and
    // no quarantine step. Seed the two landed-fix arms as *positive* answers to prove they are not the
    // reason the run narrows — the quarantine arm must also stay silent.
    const { deps } = narrowDeps(STEPS);
    deps.readFixRequests = async () => [{ id: 'fr1', verifierTip: TIP, members: ['commit-abc1234'] }];
    deps.isAncestor = () => true; // a fix request that the milestone already CONTAINS is not a refusal
    deps.landedQuarantineSteps = () => [];
    const narrowed = await verifyMilestone.narrowDue({ cwd: '/repo', root: '/repo/.git/landing' }, dueFor(), deps);
    assert.strictEqual(narrowed.tip, 'c2');
    assert.strictEqual(narrowed.milestone.steps, 2);
    assert.strictEqual(narrowed.milestone.reason, undefined);
  });

  test('REPAIR_SCAN_MAX is the ONE landed-step bound, exported by both modules (the quarantine-awareness change moved it)', () => {
    // The quarantine-awareness change moved the definition into verify-quarantine.js so the dependency runs one way; the milestone
    // module re-exports the very same value, so both import paths keep working.
    const quarantine = require('../lib/landing/verify-quarantine');
    assert.strictEqual(verifyMilestone.REPAIR_SCAN_MAX, quarantine.REPAIR_SCAN_MAX);
    assert.strictEqual(verifyMilestone.REPAIR_SCAN_MAX, 20);
  });
});

// The rule: the `land status` disclosure, so a run
// that did NOT narrow can never silently claim the saving narrowing exists to make. `narrowingLine`
// renders the record `narrowDue` leaves on the observation (`merge-first.statusSummary` carries it to
// here); a milestone that really saved prints nothing, and a repository with no record prints the same
// lines it printed before.
describe("the narrowing rule: land status discloses when narrowing was refused or bought nothing", () => {
  test('a refusal (stale fence / landed fix outside the milestone) says so, with its reason', () => {
    const reason = 'landed_fix_outside_milestone: abc1234 (fix request fr1)';
    assert.strictEqual(fenceStatus.narrowingLine({ narrowing: { steps: 0, of: 0, files: null, reason } }),
      `narrowing: not applied (${reason}) — this run verifies main's newest tip`);
  });

  test('a milestone whose OWN selection is over the budget says the run still plans V..tip broad', () => {
    assert.strictEqual(fenceStatus.narrowingLine({ narrowing: { steps: 3, of: 79, files: 3282, overBudget: true } }),
      'narrowing: milestone 3 of 79 step(s) selected 3282 files — over the budget, so the run still plans V..tip broad and saves nothing');
  });

  test('a milestone inside the budget, and a repository with no record, print nothing extra', () => {
    assert.strictEqual(fenceStatus.narrowingLine({ narrowing: { steps: 2, of: 5, files: 200, overBudget: false } }), null);
    assert.strictEqual(fenceStatus.narrowingLine({}), null);
    assert.strictEqual(fenceStatus.narrowingLine(null), null);
  });
});

describe('the planner output is read, never re-derived', () => {
  test('selectedByProject.ctm is the count', () => {
    assert.strictEqual(verifyMilestone.ctmSelectionCount({
      selectedByProject: { ctm: 7, other: 3 },
      inventorySizes: { ctm: 900 },
    }), 7);
  });

  test('a broad plan reads as the whole CTM inventory, never as zero', () => {
    assert.strictEqual(verifyMilestone.ctmSelectionCount({
      fallback: true,
      selectedByProject: { ctm: 0 },
      inventorySizes: { ctm: 1234 },
    }), 1234);
  });

  test('an unreadable plan throws rather than guessing a count', () => {
    assert.throws(() => verifyMilestone.ctmSelectionCount(null), /no plan/);
    assert.throws(() => verifyMilestone.ctmSelectionCount({}), /no ctm selection count/);
  });
});

// False code red: `validated` joined main through a merge's SECOND parent, so the bare
// `--first-parent validated..tip` range also listed an older first-parent step that does not descend
// from it, and the gate refused that milestone ("--plan-base … is not an ancestor of HEAD").
describe('listSteps on a real repo: validated joined main through a merge second parent', () => {
  const { runGitRaw } = require('../lib/landing/git');
  const world = require('./helpers/landing-world').createWorldRegistry();
  after(async () => { await world.cleanup(); });

  test('lists only the first-parent steps that descend from validated', () => {
    const w = world.mkWorld();
    const git = (args) => {
      const res = runGitRaw(w.repo, args);
      assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return String(res.stdout || '').trim();
    };
    const mainBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    world.commitFile(w.repo, 'a.txt', 'a\n', 'base');
    git(['checkout', '-q', '-b', 'side']);
    world.commitFile(w.repo, 'v.txt', 'v\n', 'validated');
    const validated = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', mainBranch]);
    world.commitFile(w.repo, 'b.txt', 'b\n', 'older first-parent step, not a descendant of validated');
    const older = git(['rev-parse', 'HEAD']);
    git(['merge', '-q', '--no-ff', '-m', 'join side', 'side']);
    const merge = git(['rev-parse', 'HEAD']);
    world.commitFile(w.repo, 'c.txt', 'c\n', 'after the join');
    const tip = git(['rev-parse', 'HEAD']);

    const steps = verifyMilestone.listSteps(w.repo, validated, tip);
    assert.deepStrictEqual(steps, [merge, tip], 'the join and what follows it, oldest first');
    assert.ok(!steps.includes(older), 'a first-parent step that does not descend from validated is never a milestone');
  });

  test('lists every later first-parent step when validated is itself on the first-parent chain', () => {
    const w = world.mkWorld();
    const git = (args) => {
      const res = runGitRaw(w.repo, args);
      assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return String(res.stdout || '').trim();
    };
    const mainBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    world.commitFile(w.repo, 'a.txt', 'a\n', 'base');
    const validated = git(['rev-parse', 'HEAD']);
    world.commitFile(w.repo, 'b.txt', 'b\n', 'first step');
    const first = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', '-b', 'side']);
    world.commitFile(w.repo, 's.txt', 's\n', 'side work');
    const side = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', mainBranch]);
    git(['merge', '-q', '--no-ff', '-m', 'join side', 'side']);
    const merge = git(['rev-parse', 'HEAD']);
    world.commitFile(w.repo, 'c.txt', 'c\n', 'after the join');
    const tip = git(['rev-parse', 'HEAD']);

    const steps = verifyMilestone.listSteps(w.repo, validated, tip);
    assert.deepStrictEqual(steps, [first, merge, tip], 'every first-parent step after validated, oldest first');
    assert.ok(!steps.includes(side), 'a second-parent commit is never a step');
  });

  // V sat TWO hops down the join's second-parent line, and `--first-parent --ancestry-path`
  // listed zero steps, so the verifier never narrowed and every run gated the whole range.
  test('lists the steps when validated is two hops down the second-parent line', () => {
    const w = world.mkWorld();
    const git = (args) => {
      const res = runGitRaw(w.repo, args);
      assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return String(res.stdout || '').trim();
    };
    const mainBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    world.commitFile(w.repo, 'a.txt', 'a\n', 'base');
    git(['checkout', '-q', '-b', 'side']);
    world.commitFile(w.repo, 'v.txt', 'v\n', 'validated');
    const validated = git(['rev-parse', 'HEAD']);
    world.commitFile(w.repo, 'w.txt', 'w\n', 'side work after validated');
    git(['checkout', '-q', mainBranch]);
    world.commitFile(w.repo, 'b.txt', 'b\n', 'older first-parent step, not a descendant of validated');
    const older = git(['rev-parse', 'HEAD']);
    git(['merge', '-q', '--no-ff', '-m', 'join side', 'side']);
    const merge = git(['rev-parse', 'HEAD']);
    world.commitFile(w.repo, 'c.txt', 'c\n', 'after the join');
    const tip = git(['rev-parse', 'HEAD']);

    const steps = verifyMilestone.listSteps(w.repo, validated, tip);
    assert.deepStrictEqual(steps, [merge, tip], 'the join and what follows it, oldest first');
    assert.ok(!steps.includes(older), 'a first-parent step that does not descend from validated is never a milestone');
  });
});

// ================================================================================================
// Quarantine awareness on a REAL repo. The refusal is proven on git, not on a stub: the real
// `landedQuarantineSteps` walks the first-parent chain and compares ledger entry sets, so a ledger-only
// ADD is a hit and a RELEASE (entries removed), a plain commit and a step inside the pick are not. The
// same world also proves the `LAND_VERIFY_QUARANTINE_AWARE=0` switch off end to end.
describe('on a real repo: a ledger-only add is the refusal the pick predates', () => {
  const path = require('node:path');
  const { runGitRaw } = require('../lib/landing/git');
  const verifyQuarantine = require('../lib/landing/verify-quarantine');
  const world = require('./helpers/landing-world').createWorldRegistry();
  after(async () => { await world.cleanup(); });

  const ENTRY = { file: 'tests/a.test.js', test: 'a', owner: 'o', expires: '2099-01-01T00:00:00.000Z' };
  const ledger = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;

  // One scratch repo: V (= the world base), then a plain step, a ledger ADD, a ledger RELEASE (the entry
  // removed — it grows nothing) and a final plain step. `of` is therefore 4 steps.
  function buildWorld() {
    const w = world.mkWorld();
    const git = (args) => {
      const res = runGitRaw(w.repo, args);
      assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return String(res.stdout || '').trim();
    };
    const validated = git(['rev-parse', 'main']);
    const s1 = world.commitFile(w.repo, 's1.txt', 's1\n', 'step 1 (plain)');
    const qadd = world.commitFile(w.repo, 'tests/quarantine.json', ledger([ENTRY]), 'quarantine: add a');
    const release = world.commitFile(w.repo, 'tests/quarantine.json', ledger([]), 'quarantine: release a');
    const s4 = world.commitFile(w.repo, 's4.txt', 's4\n', 'step 4 (plain)');
    const chain = verifyMilestone.listSteps(w.repo, validated, s4);
    assert.deepStrictEqual(chain, [s1, qadd, release, s4], 'the real first-parent chain, oldest first');
    return { w, validated, s1, qadd, release, s4, chain };
  }

  // Only the PICK is steered: 150 files/step admits exactly one step (s1) against the 200 default, and
  // 100 files/step admits two (…qadd). Everything about git — including the quarantine arm's walk — is REAL.
  function depsFor(chain, filesPerStep, validated) {
    const { countSelection } = counterFor(chain, filesPerStep);
    return {
      steps: chain,
      countSelection,
      revParse: (_cwd, rev) => `tree-${rev.replace(/\^\{tree\}$/, '')}`,
      readCachedVerdict: () => null,
      readTreeProof: () => null,
      readFailedVerdict: () => null,
      readFenceState: () => ({ validated, lastVerdict: 'PASS', identities: [], tip: null, since: null }),
    };
  }

  test("the quarantine-add step past the pick makes the run verify main's newest tip", async () => {
    const { w, validated, qadd, s1, s4, chain } = buildWorld();
    const ctx = { cwd: w.repo, root: path.join(w.repo, '.git', 'landing') };
    const due = { ...dueFor(), tip: s4, base: validated, validated };
    const narrowed = await verifyMilestone.narrowDue(ctx, due, depsFor(chain, 150, validated));
    assert.strictEqual(narrowed.tip, s4, "the 1-step pick (s1) is discarded: main's newest tip is verified");
    assert.strictEqual(narrowed.base, validated);
    assert.strictEqual(narrowed.milestone.steps, 0);
    assert.strictEqual(narrowed.milestone.of, chain.length);
    assert.strictEqual(
      narrowed.milestone.reason,
      `landed_quarantine_outside_milestone: ${qadd.slice(0, 12)}`,
      'the real git walk names the quarantine-add commit the pick predates',
    );
    assert.notStrictEqual(narrowed.tip, s1, 'the pick is never kept');
  });

  test('a quarantine-add INSIDE the pick, and only a release outside it, do not refuse', async () => {
    const { w, validated, qadd, s4, chain } = buildWorld();
    const ctx = { cwd: w.repo, root: path.join(w.repo, '.git', 'landing') };
    const due = { ...dueFor(), tip: s4, base: validated, validated };
    // 100 files/step → the pick is the two-step qadd, so the quarantine is INSIDE it and the only
    // ledger-touching step outside is the RELEASE commit, which adds nothing.
    const narrowed = await verifyMilestone.narrowDue(ctx, due, depsFor(chain, 100, validated));
    assert.strictEqual(narrowed.tip, qadd, 'the two-step milestone (ending at the quarantine-add) stands');
    assert.strictEqual(narrowed.milestone.steps, 2);
    assert.strictEqual(narrowed.milestone.reason, undefined, 'a release outside the pick is not a quarantine-add');
  });

  test('LAND_VERIFY_QUARANTINE_AWARE=0: the switch turns the quarantine arm off end to end', async () => {
    const { w, validated, s1, s4, chain } = buildWorld();
    const ctx = { cwd: w.repo, root: path.join(w.repo, '.git', 'landing') };
    const due = { ...dueFor(), tip: s4, base: validated, validated };
    // The very same range and pick that REFUSED above (150 files/step) narrows once the switch is off,
    // because the real helper returns [] without walking anything.
    const off = await withEnv({ [verifyQuarantine.FLAG]: '0' }, () => verifyMilestone.narrowDue(
      ctx, due, depsFor(chain, 150, validated),
    ));
    assert.strictEqual(off.tip, s1, 'with the switch off the budget-fitted one-step pick stands');
    assert.strictEqual(off.milestone.steps, 1);
    assert.strictEqual(off.milestone.reason, undefined);
    // And the switch is the reason: with it back ON the same call refuses.
    const on = await verifyMilestone.narrowDue(ctx, due, depsFor(chain, 150, validated));
    assert.strictEqual(on.tip, s4);
    assert.match(on.milestone.reason, /^landed_quarantine_outside_milestone: /);
  });
});
