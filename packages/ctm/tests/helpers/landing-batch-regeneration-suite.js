'use strict';
// For the LEGACY batched train (`lib/landing/batch-regeneration.js`).
// An earlier failure: a job was
// SKIPPED on tools/test-broker-protocol.manifest.json — a file `.gitattributes` says must be
// regenerated — so the dependency-cycle fix that member carried never reached the train and the
// batch gate kept failing on it. The singleton path (bin/land.js) has regenerated exactly that case
// since the fix; the batch did not.
//
// Registered from tests-integration/landing-batch-attribution.test.js (the suite that owns batched
// runner behaviour), the same way tests/helpers/landing-eventual-suite.js is registered from
// tests-integration/landing-queue-abuse.test.js: same process, same tier. Everything below drives real
// Git — throwaway repositories from tests/helpers/landing-world.js, real `merge-tree`/`commit-tree`
// objects, real train worktrees — so no case re-implements the rule it checks.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../../lib/landing/queue');
const state = require('../../lib/landing/state');
const gate = require('../../lib/landing/gate');
const landingTrain = require('../../lib/landing/train');
const regeneration = require('../../lib/landing/batch-regeneration');
const { createWorldRegistry } = require('./landing-world');

const { mkTmp, mkWorld, branchWith, commitFile, runOk, cleanup } = createWorldRegistry();

after(() => cleanup());

// `landing.regenerate[].run` executes with the train worktree as its cwd (train.js#runEntriesInWorktree).
// The `-h` probe is what makes the cachePaths link OBSERVABLE: a generator worktree without the linked
// `node_modules` exits 9 and the case fails as `regenerate_failed` instead of quietly passing.
const GEN_ENTRY = {
  paths: ['gen/INDEX.txt'],
  run: "test -h node_modules || exit 9; printf 'regenerated\\n' > gen/INDEX.txt",
};
const GEN_PLAIN = { paths: ['gen/INDEX.txt'], run: "printf 'regenerated\\n' > gen/INDEX.txt" };

function configFor(regenerate, cachePaths = []) {
  return {
    target: 'main',
    gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }],
    batch: { max: 8, waitSeconds: 0 },
    regenerate,
    cachePaths,
  };
}

// `git rev-list --parents -n 1 <commit>` minus its first field — the commit's parents, in order.
function parentsOf(repo, commit) {
  return runOk(repo, ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ').slice(1);
}

// Basenames only: on macOS `os.tmpdir()` is /var/... while git prints the resolved /private/var/....
// `land-warm` is left out: the warm plan keeps that ONE reusable checkout alive by design
// (lib/landing/warm.js), so it is never a leaked train worktree.
function worktreeNames(repo) {
  return runOk(repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.basename(line.slice('worktree '.length).trim()))
    .filter((name) => name !== 'land-warm');
}

async function rejectionOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

// A branch off an ARBITRARY commit — landing-world's makeBranch always branches off HEAD, and the abort
// cases need a member whose merge base with a moved target is the OLDER commit (that is what makes the
// conflict real instead of a fast-forward).
function branchFrom(repo, from, name, files, message) {
  runOk(repo, ['checkout', '-q', '-b', name, from]);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  runOk(repo, ['checkout', '-q', 'main']);
  return runOk(repo, ['rev-parse', name]).trim();
}

// The source of a `landing.cachePaths` entry (`prepareWorktree` → `train.linkCachePaths`), created
// AFTER every commit in its world. Both commit helpers here commit with `git add -A`
// (landing-world#makeBranch does too), so a cache directory that existed earlier would be TRACKED:
// the branch commit would carry it, the switch back to `main` would delete it, and the generator's
// worktree would contain a real `node_modules` from the train tree instead of the symlink this fixture
// is about — the case would then fail (or pass) for a reason that has nothing to do with the rule.
// It is `.git/info/exclude`d as well, and BOTH properties are asserted here, so the fixture cannot
// silently start tracking its own cache.
function addCacheSource(repo, dir) {
  fs.mkdirSync(path.join(repo, dir), { recursive: true });
  fs.writeFileSync(path.join(repo, dir, '.keep'), 'cached dependency\n');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), `${dir}/\n`);
  assert.strictEqual(runOk(repo, ['ls-files', '--', dir]), '', `${dir} must stay UNTRACKED`);
  assert.strictEqual(runOk(repo, ['check-ignore', '--', `${dir}/.keep`]).trim(), `${dir}/.keep`, `${dir}/.keep must be excluded`);
  return dir;
}

// ================================================================================================
// the pure rule: which conflicts a generator owns
// ================================================================================================

describe('the conflict rule (conflictDisposition)', () => {
  const CONFIG = { regenerate: [{ paths: ['gen/INDEX.txt'] }, { paths: ['docs/INDEX.html'] }] };

  test('every path owned by an entry -> regenerate, naming the distinct entries to run', () => {
    const decision = regeneration.conflictDisposition(CONFIG, ['gen/INDEX.txt']);
    assert.strictEqual(decision.action, 'regenerate');
    assert.deepStrictEqual(decision.entries, [{ paths: ['gen/INDEX.txt'] }]);
  });

  test('two generated paths owned by two different entries -> both entries, in conflict-path discovery order', () => {
    const decision = regeneration.conflictDisposition({ regenerate: [{ paths: ['a.txt'] }, { paths: ['b.txt'] }] }, ['b.txt', 'a.txt']);
    assert.strictEqual(decision.action, 'regenerate');
    // The existing API walks the CONFLICT LIST and keeps the first entry that owns each path
    // (train.js#matchingRegenerateEntries), so the returned order is the paths' discovery order,
    // never `config.regenerate`'s declaration order. Asserted as-is: no production ordering change.
    assert.deepStrictEqual(decision.entries, [{ paths: ['b.txt'] }, { paths: ['a.txt'] }]);
  });

  test('one hand-written path among generated ones -> skip (a generator never resolves code it does not own)', () => {
    assert.deepStrictEqual(regeneration.conflictDisposition(CONFIG, ['gen/INDEX.txt', 'lib/handwritten.js']), { action: 'skip', entries: [] });
  });

  test('no entry owns the path -> skip', () => {
    assert.deepStrictEqual(regeneration.conflictDisposition(CONFIG, ['lib/handwritten.js']), { action: 'skip', entries: [] });
  });

  test('no configured entries at all -> skip', () => {
    assert.deepStrictEqual(regeneration.conflictDisposition({}, ['gen/INDEX.txt']), { action: 'skip', entries: [] });
  });

  test('a conflict reported with no paths is a refusal, never a skip', () => {
    assert.deepStrictEqual(regeneration.conflictDisposition(CONFIG, []), { action: 'refuse', entries: [] });
  });
});

// ================================================================================================
// the orchestrator, against real scratch Git
// ================================================================================================

describe('the batched train regenerates a generated-only conflict', () => {
  test('the conflicting member is RETAINED, the next member is built on it, and both parents are reachable', async () => {
    const world = mkWorld();
    const m1 = branchWith(world.repo, 'm1', 'gen/INDEX.txt', 'm1 side\n');
    const m2 = branchWith(world.repo, 'm2', 'gen/INDEX.txt', 'm2 side\n');
    const m3 = branchWith(world.repo, 'm3', 'a3.txt', 'three\n');
    // Only now: the cache source must not be in any branch commit (see addCacheSource). The entry's
    // `test -h node_modules` still fails the case if `prepareWorktree` did not link it in.
    addCacheSource(world.repo, 'node_modules');
    const trainsRoot = mkTmp('landing-regen-keep-');
    const dirs = [];
    const progress = [];
    const skips = [];

    const built = await regeneration.buildBatchTrainWithRegeneration({
      cwd: world.repo,
      target: 'main',
      members: [
        { id: 'm1', branch: 'm1', tip: m1 },
        { id: 'm2', branch: 'm2', tip: m2 },
        { id: 'm3', branch: 'm3', tip: m3 },
      ],
      config: configFor([GEN_ENTRY], ['node_modules']),
      onSkip: (member, paths, head) => skips.push({ id: member.id, paths, head }),
      progress: (line) => progress.push(line),
      sourceDir: world.repo,
      cachePaths: ['node_modules'],
      dirFor: (member, seq) => {
        const dir = path.join(trainsRoot, `land-${member.id}-${seq}`);
        dirs.push(dir);
        return dir;
      },
    });

    assert.strictEqual(built.kind, 'train');
    assert.strictEqual(built.base, world.base, 'the chain is rooted at the pinned target tip');
    assert.deepStrictEqual(built.members.map((member) => member.id), ['m1', 'm2', 'm3'], 'the generated-only conflict is RETAINED');
    assert.deepStrictEqual(built.skipped, [], 'nothing was skipped');
    assert.deepStrictEqual(skips, [], 'onSkip was never called');
    assert.strictEqual(built.chain.length, 3);
    assert.strictEqual(built.chain[0], m1, 'a member ahead of the target keeps its own commit');
    assert.deepStrictEqual(parentsOf(world.repo, built.chain[1]), [m1, m2], 'the regenerated commit holds BOTH sides');
    assert.strictEqual(runOk(world.repo, ['show', `${built.chain[1]}:gen/INDEX.txt`]), 'regenerated\n');
    assert.deepStrictEqual(parentsOf(world.repo, built.chain[2]), [built.chain[1], m3], 'the next member is built on the regenerated head');
    assert.strictEqual(built.train, built.chain[2]);
    assert.strictEqual(dirs.length, 1, 'exactly one member needed a generator');
    assert.strictEqual(fs.existsSync(dirs[0]), false, 'the task worktree is removed');
    assert.deepStrictEqual(worktreeNames(world.repo).filter((name) => name.startsWith('land-')), [], 'and it is no longer registered');
    assert.ok(progress.some((line) => line.includes('m2: conflict on gen/INDEX.txt is entirely generated')), progress.join('\n'));
  });

  test('a hand-written conflict is skipped once at the current head and a later independent member is retained', async () => {
    const world = mkWorld();
    const h1 = branchWith(world.repo, 'h1', 'count.txt', 'one\n');
    const h2 = branchWith(world.repo, 'h2', 'count.txt', 'two\n');
    const h3 = branchWith(world.repo, 'h3', 'a3.txt', 'three\n');
    const trainsRoot = mkTmp('landing-regen-skip-');
    const dirs = [];
    const skips = [];

    const built = await regeneration.buildBatchTrainWithRegeneration({
      cwd: world.repo,
      target: 'main',
      members: [
        { id: 'h1', branch: 'h1', tip: h1 },
        { id: 'h2', branch: 'h2', tip: h2 },
        { id: 'h3', branch: 'h3', tip: h3 },
      ],
      config: configFor([GEN_PLAIN]),
      onSkip: (member, paths, head) => skips.push({ id: member.id, paths, head }),
      progress: () => {},
      sourceDir: world.repo,
      dirFor: (member, seq) => {
        const dir = path.join(trainsRoot, `land-${member.id}-${seq}`);
        dirs.push(dir);
        return dir;
      },
    });

    assert.deepStrictEqual(skips, [{ id: 'h2', paths: ['count.txt'], head: h1 }], 'the caller is told ONCE, at the current head');
    assert.deepStrictEqual(built.members.map((member) => member.id), ['h1', 'h3']);
    assert.deepStrictEqual(built.skipped, [{ id: 'h2', paths: ['count.txt'] }]);
    assert.strictEqual(built.chain[0], h1);
    assert.deepStrictEqual(parentsOf(world.repo, built.chain[1]), [h1, h3], 'the later member is built on the head the skipped one saw');
    assert.deepStrictEqual(dirs, [], 'hand-written code is never handed to a generator');
    assert.strictEqual(runOk(world.repo, ['show', `${built.chain[0]}:count.txt`]), 'one\n');
  });

  test('a failing generator refuses with its typed error and still removes the task worktree', async () => {
    const world = mkWorld();
    const f1 = branchWith(world.repo, 'f1', 'gen/INDEX.txt', 'f1 side\n');
    const f2 = branchWith(world.repo, 'f2', 'gen/INDEX.txt', 'f2 side\n');
    const trainsRoot = mkTmp('landing-regen-fail-');
    const dirs = [];

    const error = await rejectionOf(regeneration.buildBatchTrainWithRegeneration({
      cwd: world.repo,
      target: 'main',
      members: [{ id: 'f1', branch: 'f1', tip: f1 }, { id: 'f2', branch: 'f2', tip: f2 }],
      config: configFor([{ paths: ['gen/INDEX.txt'], run: 'exit 7' }]),
      progress: () => {},
      sourceDir: world.repo,
      dirFor: (member, seq) => {
        const dir = path.join(trainsRoot, `land-${member.id}-${seq}`);
        dirs.push(dir);
        return dir;
      },
    }));

    assert.strictEqual(error.code, 'regenerate_failed', `${error.code}: ${error.message}`);
    assert.strictEqual(dirs.length, 1, 'the failure happened inside the generator worktree');
    assert.strictEqual(fs.existsSync(dirs[0]), false, 'cleanup ran on the failure path too');
    assert.deepStrictEqual(worktreeNames(world.repo).filter((name) => name.startsWith('land-')), [], 'and it is no longer registered');
  });

  test('an already-aborted signal refuses BEFORE the first member with the existing `stopped` error', async () => {
    const world = mkWorld();
    const a1 = branchWith(world.repo, 'a1', 'a1.txt', 'one\n');
    const controller = new AbortController();
    controller.abort();
    const saved = landingTrain.buildBatchTrain;
    const builds = [];
    landingTrain.buildBatchTrain = (...args) => {
      builds.push(args[2].map((member) => member.id));
      return saved(...args);
    };

    try {
      const error = await rejectionOf(regeneration.buildBatchTrainWithRegeneration({
        cwd: world.repo,
        target: 'main',
        members: [{ id: 'a1', branch: 'a1', tip: a1 }],
        config: configFor([GEN_PLAIN]),
        signal: controller.signal,
        progress: () => {},
      }));
      assert.strictEqual(error.code, 'stopped');
      assert.strictEqual(error.jobId, 'a1');
    } finally {
      landingTrain.buildBatchTrain = saved;
    }
    assert.deepStrictEqual(builds, [], 'no member was built after the stop');
  });

  test('an abort while a member is being regenerated refuses with `stopped` and cleans its task worktree up', async () => {
    // The target moves past the first commit, so the member branched off that commit really conflicts
    // with the pinned chain head instead of fast-forwarding. The generator is aborted as it starts:
    // `runShell` honours the signal (SIGTERM to the entry's process group, then SIGKILL) and reports
    // `aborted`, which `runEntriesInWorktree` turns into the same `stopped` error the member boundary
    // raises — so this case covers BOTH the in-flight cancellation and "the remaining member is never
    // built", and the task worktree must not survive either.
    const world = mkWorld();
    const older = world.base;
    commitFile(world.repo, 'gen/INDEX.txt', 'main side\n', 'main: change gen');
    const a1 = branchFrom(world.repo, older, 'a1', { 'gen/INDEX.txt': 'a1 side\n' }, 'a1: change gen');
    const a2 = branchWith(world.repo, 'a2', 'a2.txt', 'two\n');
    const trainsRoot = mkTmp('landing-regen-abort-');
    const dirs = [];
    const controller = new AbortController();

    const error = await rejectionOf(regeneration.buildBatchTrainWithRegeneration({
      cwd: world.repo,
      target: 'main',
      members: [{ id: 'a1', branch: 'a1', tip: a1 }, { id: 'a2', branch: 'a2', tip: a2 }],
      config: configFor([GEN_PLAIN]),
      signal: controller.signal,
      progress: (line) => {
        if (line.includes('is entirely generated')) controller.abort();
      },
      sourceDir: world.repo,
      dirFor: (member, seq) => {
        const dir = path.join(trainsRoot, `land-${member.id}-${seq}`);
        dirs.push(dir);
        return dir;
      },
    }));

    assert.strictEqual(error.code, 'stopped', `${error.code}: ${error.message}`);
    assert.strictEqual(dirs.length, 1, 'the second member was never built');
    assert.strictEqual(fs.existsSync(dirs[0]), false, 'its task worktree is gone');
  });

  test('no configured regenerator keeps the ONE legacy call, and the legacy skip, byte for byte', async () => {
    const world = mkWorld();
    const l1 = branchWith(world.repo, 'l1', 'gen/INDEX.txt', 'l1 side\n');
    const l2 = branchWith(world.repo, 'l2', 'gen/INDEX.txt', 'l2 side\n');
    const saved = landingTrain.buildBatchTrain;
    const calls = [];
    landingTrain.buildBatchTrain = (cwd, target, list, opts) => {
      calls.push({ cwd, target, ids: list.map((member) => member.id), opts });
      return saved(cwd, target, list, opts);
    };
    const skips = [];

    try {
      const built = await regeneration.buildBatchTrainWithRegeneration({
        cwd: world.repo,
        target: 'main',
        members: [{ id: 'l1', branch: 'l1', tip: l1 }, { id: 'l2', branch: 'l2', tip: l2 }],
        config: configFor([]),
        onSkip: (member, paths, head) => skips.push({ id: member.id, paths, head }),
        progress: () => {},
      });

      assert.strictEqual(calls.length, 1, 'the legacy path is ONE call for the whole train');
      assert.deepStrictEqual(calls[0].ids, ['l1', 'l2']);
      assert.strictEqual(calls[0].cwd, world.repo);
      assert.strictEqual(calls[0].target, 'main');
      assert.strictEqual(calls[0].opts.baseOid, undefined, 'no per-member pinning without a regenerator');
      assert.strictEqual(typeof calls[0].opts.onSkip, 'function');
      // This is the failing path's own behaviour, and it is still correct for a repository that configures
      // no generator: the conflicting member is skipped, never silently regenerated.
      assert.deepStrictEqual(built.members.map((member) => member.id), ['l1']);
      assert.deepStrictEqual(built.skipped, [{ id: 'l2', paths: ['gen/INDEX.txt'] }]);
      assert.deepStrictEqual(skips, [{ id: 'l2', paths: ['gen/INDEX.txt'], head: l1 }]);
    } finally {
      landingTrain.buildBatchTrain = saved;
    }
  });
});

// ================================================================================================
// the wiring: runBatchOnce builds through the orchestrator — and still gates ONCE
// ================================================================================================

// `require.resolve` is kept ONLY for the `require.cache` operations below (a resolved path key); the
// module itself is loaded through the LITERAL specifier so the planner's static walk sees the exact
// `tests/helpers -> lib/landing/batch-runner` edge instead of an undeclared dynamic require.
const BATCH_RUNNER_PATH = require.resolve('../../lib/landing/batch-runner');

// batch-runner destructures `loadTargetLandingConfig` at require time, so the stub goes in BEFORE the
// module is loaded: stub, drop the cache entry, require fresh, restore after the test (the same seam
// tests-integration/landing-batch-attribution.test.js uses for its own harness).
function loadBatchRunner(t, config) {
  const configModule = require('../../lib/landing/config');
  const savedLoad = configModule.loadTargetLandingConfig;
  configModule.loadTargetLandingConfig = () => config;
  t.after(() => {
    configModule.loadTargetLandingConfig = savedLoad;
    delete require.cache[BATCH_RUNNER_PATH];
  });
  delete require.cache[BATCH_RUNNER_PATH];
  return require('../../lib/landing/batch-runner');
}

function jobRecord(id, branch, tip) {
  return {
    contract: state.CONTRACT,
    id,
    branch,
    tip,
    title: `${branch}: fixture`,
    submittedBy: { session: null, pid: process.pid, cwd: '/' },
    state: 'in_progress',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: null,
    runnerPid: null,
    timestamps: { queued: new Date().toISOString(), started: new Date().toISOString() },
    gateLog: null,
    batch: { id: 'b-regen-fixture', attempt: 1 },
  };
}

function metricRows(root) {
  const dir = path.join(root, 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: nothing has been recorded in this scratch landing directory yet */
    return [];
  }
  const rows = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) rows.push(JSON.parse(line));
  }
  return rows;
}

describe('runBatchOnce wiring', () => {
  test('a generated conflict lands with the batch through ONE gate, built member by member on the pinned head', async (t) => {
    const world = mkWorld();
    const m1 = branchWith(world.repo, 'm1', 'gen/INDEX.txt', 'm1 side\n');
    const m2 = branchWith(world.repo, 'm2', 'gen/INDEX.txt', 'm2 side\n');
    const m3 = branchWith(world.repo, 'm3', 'a3.txt', 'three\n');
    const trainsRoot = mkTmp('landing-regen-wire-trains-');
    const root = mkTmp('landing-regen-wire-root-');
    state.ensureDirs(root);

    const runner = loadBatchRunner(t, configFor([GEN_PLAIN]));
    // Land-first (land-first-test-after) would admit these unproven members without a
    // gate; this case is about the gate-first regeneration path, so it pins that path and restores the env.
    const savedLandFirst = process.env.LAND_FIRST;
    process.env.LAND_FIRST = '0';
    t.after(() => { if (savedLandFirst === undefined) delete process.env.LAND_FIRST; else process.env.LAND_FIRST = savedLandFirst; });
    const saved = {
      buildBatchTrain: landingTrain.buildBatchTrain,
      regenerateTrain: landingTrain.regenerateTrain,
      trainsRoot: landingTrain.trainsRoot,
      runGate: gate.runGate,
    };
    t.after(() => {
      landingTrain.buildBatchTrain = saved.buildBatchTrain;
      landingTrain.regenerateTrain = saved.regenerateTrain;
      landingTrain.trainsRoot = saved.trainsRoot;
      gate.runGate = saved.runGate;
    });

    const builds = [];
    const regens = [];
    const gates = [];
    const progress = [];
    landingTrain.trainsRoot = () => ({ dir: trainsRoot });
    landingTrain.buildBatchTrain = (cwd, target, list, opts) => {
      builds.push({ ids: list.map((member) => member.id), baseOid: opts && opts.baseOid });
      return saved.buildBatchTrain(cwd, target, list, opts);
    };
    landingTrain.regenerateTrain = async (args) => {
      const built = await saved.regenerateTrain(args);
      regens.push({ id: args.job.id, base: args.base, conflicts: args.conflicts, dir: args.dir, commit: built.train });
      return built;
    };
    // A PASS gate, one round, no base rerun and no publish: the case is about what the TRAIN contains
    // and how many times the batch was gated.
    gate.runGate = async (gateCtx) => {
      gates.push(gateCtx);
      fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
      return {
        verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile,
        hash: 'gates-hash', selection: null, shadow: null,
      };
    };

    runner.configure({
      runJob: async () => { throw new Error('a batch of three never reaches the singleton path'); },
      progress: (line) => progress.push(line),
      submitterWorkdir: () => world.repo,
      gateSelectionTelemetry: () => null,
      sweepConflictPreviews: () => {},
      branchRef: () => 'refs/heads/main',
      delay: async () => {},
      afterTrainLanded: async () => {},
    });

    const members = [
      jobRecord('m1', 'm1', m1),
      jobRecord('m2', 'm2', m2),
      jobRecord('m3', 'm3', m3),
    ];
    for (const member of members) queue.enqueue(root, member);

    const results = await runner.runTrain({ root, common: path.join(world.repo, '.git'), cwd: world.repo }, members, 'tok', undefined);

    assert.strictEqual(builds.length, 3, 'the orchestrator built ONE member at a time');
    assert.deepStrictEqual(builds.map((call) => call.ids), [['m1'], ['m2'], ['m3']]);
    assert.strictEqual(builds[0].baseOid, world.base, 'the target tip is pinned once, before the first member');
    assert.strictEqual(builds[1].baseOid, m1, 'm2 is measured against the head m1 produced');
    assert.strictEqual(regens.length, 1, 'only the generated conflict was handed to a generator');
    assert.strictEqual(regens[0].id, 'm2');
    assert.strictEqual(regens[0].base, m1);
    assert.deepStrictEqual(regens[0].conflicts, ['gen/INDEX.txt']);
    assert.strictEqual(regens[0].dir, path.join(trainsRoot, 'land-b-regen-fixture-regen-1'));
    assert.strictEqual(builds[2].baseOid, regens[0].commit, 'm3 is built on the REGENERATED head, not on the skipped one');
    assert.strictEqual(gates.length, 1, 'ONE gate for the whole batch — never one per member');
    assert.deepStrictEqual(results.map((job) => job.state), ['landed', 'landed', 'landed']);
    assert.strictEqual(fs.existsSync(regens[0].dir), false, 'the task worktree is gone once the train was built');
    const landed = runOk(world.repo, ['rev-list', 'main']).split('\n');
    for (const tip of [m1, m2, m3]) assert.ok(landed.includes(tip), `${tip} is reachable from main`);
    const rows = metricRows(root).filter((row) => row.event === 'batch');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'PASS');
    assert.ok(progress.some((line) => line.includes('conflict on gen/INDEX.txt is entirely generated')), progress.join('\n'));
  });
});
