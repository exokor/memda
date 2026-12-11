'use strict';
// Acceptance:
// The bounded FAIL — an identical (train tree, gatesHash) is gated twice and replayed from its own memo
// on every request after that, so one unlucky lint line can no longer buy gates forever.
//
// Two layers, deliberately:
//   * the store (`readFailMemo`/`bumpFailMemo`) and the policy (`failMemoReplay`) are PURE over a scratch
//     root, so the counting, the hash binding and the flag are asserted with no git and no gate;
//   * the wiring is driven through the REAL `batchRunner.runTrain` on a scratch repository from
//     `tests/helpers/landing-world.js`, with the sentinel gate as the counter: the third request for the
//     same tree must leave `gate-count` and `gates.log` exactly as they were.
//
// `runJob` is the one dependency stubbed: the bisection tail of a two-member FAIL hands the survivor to
// the SINGLETON path (`bin/land.js`), which is not this file's subject. The stub requeues through the real
// `queue.requeueHalf` — the same path the runner uses — so the member returns to the queue with its
// start counter intact and the next round rebuilds the identical tree, which is what makes the memo
// reachable without a runner process.
//
// Known open item: under the landing
// runner's export-layout phase this file reported "(3/0)" on three landings while passing
// 9/9 everywhere else. That phase now keeps a failing entry's raw TAP under the landing's evidence root
// (`export-layout/`). First kept run: all 9 tests pass, then the process
// never prints its plan — the runner's EXIT-HANG (stalled ~34 s, stuck child in state R), so "(3/0)" was
// the receipt's 3 suites. The phase now also keeps the runner's Node diagnostic reports and sample
// (`diagnostics/`), which name what held this file open after its last test.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const gate = require('../lib/landing/gate');
const batchRunner = require('../lib/landing/batch-runner');
const state = require('../lib/landing/state');
const { gatesHash, loadTargetLandingConfig } = require('../lib/landing/config');
const { createWorldRegistry } = require('./helpers/landing-world');

const {
  mkTmp, mkWorld, seedJob, branchWith, sentinelPath, gateCount, gateLines, landingDir, jobs,
  killChildren, cleanup,
} = createWorldRegistry();

const FLAG = 'LAND_FAIL_MEMO';

const HASH_A = 'aaaaaaaaaaaaaaaa';
const HASH_B = 'bbbbbbbbbbbbbbbb';

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The memo is keyed by TREE, and a tree oid is not predictable from the test — so the runner cases read
// the verdict record the gate wrote and take its name. A second VERDICT record would be a second tree,
// which is exactly what these cases must not silently accept; the `<tree>.fail-memo.json` sidecar is the
// counter itself and is not a verdict record.
const MEMO_SUFFIX = '.fail-memo.json';

function verdictTree(root) {
  const names = fs.readdirSync(path.join(root, 'verdicts'))
    .filter((name) => name.endsWith('.json') && !name.endsWith(MEMO_SUFFIX));
  assert.strictEqual(names.length, 1, `one judged tree, got ${names.join(', ')}`);
  return names[0].slice(0, -'.json'.length);
}

function seededMemo(root, tree, hash, extra = {}) {
  state.writeJsonAtomic(gate.failMemoFile(root, tree), {
    contract: state.CONTRACT, tree, verdict: 'FAIL', gatesHash: hash, regates: 1, ...extra,
  });
}

// ================================================================================================
// The store
// ================================================================================================

describe('the FAIL memo binds one (tree, gatesHash)', () => {
  test('a missing record, a PASS record and a different gate list are all "no memo"', () => {
    const root = mkTmp('land-gate-');
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_A), null, 'nothing recorded yet');
    assert.strictEqual(gate.readFailMemo(root, null, HASH_A), null);
    assert.strictEqual(gate.readFailMemo(root, 'tree1', null), null);

    state.writeJsonAtomic(gate.verdictFile(root, 'tree1'), {
      contract: state.CONTRACT, tree: 'tree1', verdict: 'PASS', gatesHash: HASH_A, regates: 9,
    });
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_A), null, 'a PASS verdict record is never a FAIL memo');
    assert.notStrictEqual(gate.failMemoFile(root, 'tree1'), gate.verdictFile(root, 'tree1'), 'the counter is a file of its own');

    seededMemo(root, 'tree1', HASH_A, { reason: 'gate_failed', logPath: '/tmp/x.log', seconds: 12 });
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_B), null, 'a changed gate list is a different question');
    const memo = gate.readFailMemo(root, 'tree1', HASH_A);
    assert.deepStrictEqual(memo, {
      verdict: 'FAIL',
      regates: 1,
      identities: null,
      reason: 'gate_failed',
      logPath: '/tmp/x.log',
      seconds: 12,
      at: null,
    });
  });

  test('a record with no readable counter reads as the first FAIL, never as a replayable one', () => {
    const root = mkTmp('land-gate-');
    seededMemo(root, 'tree1', HASH_A, { regates: 'two' });
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_A).regates, 1);
    seededMemo(root, 'tree1', HASH_A, { regates: 0 });
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_A).regates, 1);
  });

  test('bumpFailMemo counts the runs of ONE (tree, hash) and keeps the deciding run’s evidence', () => {
    const root = mkTmp('land-gate-');
    assert.strictEqual(gate.bumpFailMemo(root, 'tree1', HASH_A, { reason: 'lint', dirtyPaths: ['a.js'] }).regates, 1);
    const second = gate.bumpFailMemo(root, 'tree1', HASH_A, null);
    assert.strictEqual(second.regates, 2);
    assert.deepStrictEqual(second.identities, { reason: 'lint', dirtyPaths: ['a.js'] }, 'the run that decided is preserved');
    assert.strictEqual(second.tree, 'tree1');
    assert.strictEqual(second.verdict, 'FAIL');
    assert.strictEqual(second.gatesHash, HASH_A);

    // A changed gate list is a new question: its own two runs start over, and the tree's file holds the
    // LATEST question only (each question gets its own two runs, never a shared counter).
    assert.strictEqual(gate.bumpFailMemo(root, 'tree1', HASH_B).regates, 1);
    assert.strictEqual(gate.bumpFailMemo(root, 'tree1', HASH_B).regates, 2);
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_A), null);
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_B).regates, 2);
    assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_B).reason, null, 'no run named a reason');
    // …and the next tree is its own file, untouched by the first.
    assert.strictEqual(gate.bumpFailMemo(root, 'tree2', HASH_A).regates, 1);
    assert.strictEqual(gate.readFailMemo(root, 'tree2', HASH_A).regates, 1);
  });

  test('the counter survives a rewritten verdict record', () => {
    // `runGate` calls `recordVerdict` on EVERY run — the file the gate rewrites each time cannot be the
    // file the counter lives in, or every run would restart it at 1 and the bound would never engage.
    const root = mkTmp('land-gate-');
    gate.bumpFailMemo(root, 'tree1', HASH_A, { reason: 'x', dirtyPaths: [] });
    gate.recordVerdict(root, {
      tree: 'tree1', verdict: 'FAIL', gatesHash: HASH_A, at: 'now', seconds: 1, reason: 'gate_failed',
    });
    assert.strictEqual(gate.bumpFailMemo(root, 'tree1', HASH_A, null).regates, 2);
    assert.deepStrictEqual(gate.readFailMemo(root, 'tree1', HASH_A).identities, { reason: 'x', dirtyPaths: [] });
  });

  test('refuses to write anything without a tree or a hash', () => {
    const root = mkTmp('land-gate-');
    assert.strictEqual(gate.bumpFailMemo(root, null, HASH_A), null);
    assert.strictEqual(gate.bumpFailMemo(root, 'tree1', null), null);
  });
});

// ================================================================================================
// The policy
// ================================================================================================

describe('the replay policy and its flag', () => {
  test('one recorded FAIL is a flake: the gate runs again; the second is the memo', () => {
    const first = { verdict: 'FAIL', regates: 1 };
    const second = { verdict: 'FAIL', regates: 2 };
    assert.strictEqual(batchRunner.failMemoReplay(first), null);
    assert.strictEqual(batchRunner.failMemoReplay(second), second);
    assert.strictEqual(batchRunner.failMemoReplay({ verdict: 'FAIL', regates: 5 }).regates, 5, 'and it stays a replay');
    assert.strictEqual(batchRunner.failMemoReplay(null), null, 'no memo to replay');
  });

  test('LAND_FAIL_MEMO=0 disables the rule and every request gates as before', () => {
    assert.strictEqual(gate.failMemoEnabled(), true, 'default ON in source');
    const memo = { verdict: 'FAIL', regates: 9 };
    assert.strictEqual(batchRunner.failMemoReplay(memo), memo);
    process.env[FLAG] = '0';
    try {
      assert.strictEqual(gate.failMemoEnabled(), false);
      assert.strictEqual(batchRunner.failMemoReplay(memo), null, 'the caller stops consulting the memo');
      // The record is still WRITTEN when the gate fails (the flag gates the consult, not the store), so
      // turning it back on is enough — the counter is not lost.
      const root = mkTmp('land-gate-');
      assert.strictEqual(gate.bumpFailMemo(root, 'tree1', HASH_A).regates, 1);
      assert.strictEqual(gate.readFailMemo(root, 'tree1', HASH_A).regates, 1);
    } finally {
      delete process.env[FLAG];
    }
  });
});

// ================================================================================================
// The wiring, driven through the real batch runner
// ================================================================================================

// A scratch world whose sentinel gate always exits 1, with two queued members that never conflict.
function failWorld() {
  const world = mkWorld();
  fs.writeFileSync(sentinelPath(world, 'exit-code'), '1\n');
  const seeded = [];
  for (const name of ['g1', 'g2']) {
    const tip = branchWith(world.repo, name, `${name}.txt`, `${name}\n`);
    seeded.push(seedJob(world, { branch: name, tip, atMs: Date.now() - 20000 + seeded.length * 1000 }));
  }
  world.members = seeded.map((job) => job.id);
  return world;
}

// The sentinel gate coordinates through `$LAND_SENTINEL_DIR`, which `landEnv` exports to land.js
// CHILDREN. These cases run the runner in-process, so the variable is set here for the length of the
// case: without it the gate dies on its own `${LAND_SENTINEL_DIR:?}` and nothing is counted.
function sentinelEnv(world) {
  const saved = process.env.LAND_SENTINEL_DIR;
  process.env.LAND_SENTINEL_DIR = world.sentinelDir;
  // These cases assert the gate-first path; land-first (on in source) would land an unproven train
  // without a gate, so they pin it off for the length of the case, as landing-world's landEnv does.
  const savedLandFirst = process.env.LAND_FIRST;
  process.env.LAND_FIRST = '0';
  return () => {
    if (saved === undefined) delete process.env.LAND_SENTINEL_DIR;
    else process.env.LAND_SENTINEL_DIR = saved;
    if (savedLandFirst === undefined) delete process.env.LAND_FIRST;
    else process.env.LAND_FIRST = savedLandFirst;
  };
}

function ctxOf(world) {
  return {
    cwd: world.repo,
    top: world.repo,
    common: path.join(world.repo, '.git'),
    root: landingDir(world),
  };
}

// The runner's own helpers, with `runJob` (the SINGLETON tail of a bisection) stubbed to requeue through
// the real `queue.requeueHalf`: a two-member FAIL leaves one survivor for the serial path, and this test
// is about the train gate, not about `bin/land.js`.
function configureRunner(progress) {
  batchRunner.configure({
    progress: (line) => progress.push(String(line)),
    submitterWorkdir: (ctx, job) => (job && job.submittedBy && job.submittedBy.cwd) || ctx.cwd,
    runJob: async (ctx, job) => {
      progress.push(`stub runJob ${job.id}`);
      queue.requeueHalf(ctx.root, [job], {
        batchId: (job.batch && job.batch.id) || job.id,
        attempt: (job.batch && job.batch.attempt) || 1,
        reason: 'withdrawn',
      });
      return null;
    },
    gateSelectionTelemetry: () => null,
    sweepConflictPreviews: () => 0,
    branchRef: (name) => `refs/heads/${name}`,
    delay: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    afterTrainLanded: async () => {},
  });
}

// One drain iteration: take the runnable window and run the train for it.
async function round(world, ctx, window = 2) {
  const members = queue.takeNextBatch(ctx.root, { targetTip: world.base, window });
  if (!members.length) return [];
  return batchRunner.runTrain(ctx, members, 'test-token', new AbortController().signal);
}

// The two properties the replay turns on: the same tree was rebuilt (so the same question was asked) and the
// gate did not run for it.
function assertNoNewGate(world, count, lines) {
  assert.strictEqual(gateCount(world), count, 'the gate count did not move');
  assert.strictEqual(gateLines(world).length, lines, 'the gate log gained no line');
}

describe('the same tree is not gated forever', () => {
  test('FAIL, FAIL, REPLAY — the third request for an identical tree spawns no gate', async () => {
    const world = failWorld();
    const restore = sentinelEnv(world);
    try {
      const ctx = ctxOf(world);
      const progress = [];
      configureRunner(progress);
      const hash = gatesHash(loadTargetLandingConfig(world.repo).gates);

      // The gate runs and FAILs. One FAIL is a flake, so the memo is recorded but not replayed.
      await round(world, ctx);
      assert.strictEqual(gateCount(world), 1);
      const tree = verdictTree(ctx.root);
      const memo1 = gate.readFailMemo(ctx.root, tree, hash);
      assert.strictEqual(memo1.regates, 1);
      assert.strictEqual(batchRunner.failMemoReplay(memo1), null, 'one recorded FAIL does not replay');

      // The SAME tree (both members are back with the same tips), so the same question: the gate
      // runs its second and last time.
      await round(world, ctx);
      assert.strictEqual(gateCount(world), 2);
      assert.strictEqual(verdictTree(ctx.root), tree, 'the runner rebuilt the tree it just judged');
      const memo2 = gate.readFailMemo(ctx.root, tree, hash);
      assert.strictEqual(memo2.regates, 2);
      assert.strictEqual(memo2.reason, 'gate_failed', 'the recorded reason is carried, never re-derived');
      assert.ok(memo2.logPath && fs.existsSync(memo2.logPath), 'the replay carries the deciding run’s log');
      assert.strictEqual(memo2.identities.reason, 'gate_failed');
      assert.deepStrictEqual(memo2.identities.dirtyPaths, []);
      assert.strictEqual(batchRunner.failMemoReplay(memo2), memo2, 'the second FAIL is the memo');

      // The replay. No gate spawns, and the run is still a FAIL (the recorded one).
      const before = gateLines(world).length;
      progress.length = 0;
      await round(world, ctx);
      assertNoNewGate(world, 2, before);
      assert.ok(
        progress.some((line) => /FAIL REPLAYED from the memo/.test(line)),
        `the replay is reported: ${progress.join(' | ')}`,
      );

      // The cap: the same tip has now been started three times, so the job is finished
      // `failed`/`retry_exhausted` instead of being taken again. The two bounds meet here.
      progress.length = 0;
      assert.deepStrictEqual(await round(world, ctx), [], 'nothing is left to take');
      assertNoNewGate(world, 2, before);
      const finalJobs = jobs(world).filter((job) => world.members.includes(job.id));
      assert.strictEqual(finalJobs.length, 2);
      for (const job of finalJobs) {
        assert.strictEqual(job.state, 'failed', `${job.id} is terminal`);
        assert.strictEqual(job.reason, 'retry_exhausted');
        assert.strictEqual(job.starts.count, 3, 'three starts of this tip, no fourth');
      }
    } finally {
      restore();
    }
  });

  test('with LAND_FAIL_MEMO=0 the third request gates again (the pre-memo loop)', async () => {
    process.env[FLAG] = '0';
    const world = failWorld();
    const restore = sentinelEnv(world);
    try {
      const ctx = ctxOf(world);
      const progress = [];
      configureRunner(progress);

      await round(world, ctx);
      await round(world, ctx);
      await round(world, ctx);
      assert.strictEqual(gateCount(world), 3, 'every request pays for its own gate, exactly as before this rule');
      assert.ok(!progress.some((line) => /FAIL REPLAYED from the memo/.test(line)));
    } finally {
      restore();
      delete process.env[FLAG];
    }
  });
});
