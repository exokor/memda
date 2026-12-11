'use strict';
// An incident: a golden-only job whose train ended FAIL "interrupted by SIGTERM" after a
// co-member withdrew.
//
// `runBatchOnce`'s post-gate checkpoint (lib/landing/batch-runner/parts/02-fail-memo.js) settles the
// members a stop request reached while the gate ran and sends the survivors back to the QUEUE at the SAME
// attempt, because the chain that gate judged carries code that will not land: the run is VOIDED and
// judged nothing about those survivors' own code. `refund: true` is added to exactly that requeue —
// without it the take the voided run consumed still counted against `LAND_MAX_UNCHANGED_STARTS` (3), so
// repeated withdrawals (or repeated stopped gates) finished a member
// `failed/retry_exhausted` with `lastFailure.failingFiles: []`: a job that never failed on its own code.
//
// Where each case is driven, and why:
//   * (a co-member's cancel) and (a gate the host stopped with nothing withdrawn) run
//     `batchRunner.runTrain` IN PROCESS on a scratch world with the sentinel gate (the pattern
//     tests/land-gate.test.js uses: `configure` for the runner's own helpers, a real repository for the
//     train build). The gate_stopped half of the branch has no CLI door — the runner's heartbeat aborts a
//     gate only on a stop request (lib/landing/stop.js `shouldAbortTrain`), and every request it can see
//     also removes (cancel) or requeues (preempt) its own member before the checkpoint — so the aborted
//     signal is handed in directly: exactly the abort that heartbeat would have produced.
//   * The co-member cancel also has a CLI case (`land cancel` on a member of a real 2-member train, driven as a child
//     process), which is where the withdraw path and the "rebuilt train, same attempt" contract live.
//   * (a member whose own files keep failing keeps its start, and the cap still fails a repeat
//     offender) is asserted on the queue's own take/requeue pair, so the refund can never silently become
//     "no requeue path counts".
//
// Everything here runs on SCRATCH repositories under os.tmpdir() with their own identity and the host's
// global/system git config switched off; the gate is `fixtures/landing/gate-sentinel.sh`, never this
// repository's own suite.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const queue = require('../lib/landing/queue');
const batchRunner = require('../lib/landing/batch-runner');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

const {
  mkWorld, makeBranch, addWorktree, waitUntil, seedWindow, sentinelPath, releaseGates, gateCount, runOk,
  readWindowSize, landingDir, jobById, batchRows, metricLines, queueOrder,
  landAsync, startLand, payloadOf, waitAllTerminal, waitNoRunner, leasePathOf,
  seedJob, branchWith, escapeRe, killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- helpers -------------------------------------------------------------------------------------

// The sentinel gate reads `$LAND_SENTINEL_DIR`, which `landEnv` exports to CLI CHILDREN only, and the
// land-first admission is ON in source (it would settle a member it can prove without gating it) — so a
// case that drives the runner IN PROCESS sets both here for its own length and restores them after.
function sentinelEnvForProcess(world) {
  const saved = { sentinelDir: process.env.LAND_SENTINEL_DIR, landFirst: process.env.LAND_FIRST };
  process.env.LAND_SENTINEL_DIR = world.sentinelDir;
  process.env.LAND_FIRST = '0';
  return () => {
    if (saved.sentinelDir === undefined) delete process.env.LAND_SENTINEL_DIR;
    else process.env.LAND_SENTINEL_DIR = saved.sentinelDir;
    if (saved.landFirst === undefined) delete process.env.LAND_FIRST;
    else process.env.LAND_FIRST = saved.landFirst;
  };
}

function runnerCtx(world) {
  return { cwd: world.repo, top: world.repo, common: path.join(world.repo, '.git'), root: landingDir(world) };
}

// The runner's own helpers, as bin/land.js hands them over. `runJob` (the SINGLETON tail of a bisection)
// requeues through the real `queue.requeueHalf`, so a draw that reaches it comes back to the queue
// instead of hanging; none of the in-process cases below reach it.
function configureTrainRunner(progress) {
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

// A world with two queued members and its window seeded to 2, so the next draw is a TRAIN (the window is
// persisted state and there is no CLI way to ask for "a window of 2"). `hold` keeps the gate open until
// the case releases it, which is what leaves the abort a window to land in.
function twoMemberWorld() {
  const world = mkWorld();
  seedWindow(world, 2);
  fs.writeFileSync(sentinelPath(world, 'hold'), '');
  fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
  const ids = ['w12a', 'w12b'].map((name, index) => {
    const tip = branchWith(world.repo, name, `${name}.txt`, `${name}\n`);
    return seedJob(world, { branch: name, tip, atMs: Date.now() - 20000 + index * 1000 }).id;
  });
  return { world, ids };
}

// Take the draw and start the train, returning as soon as its gate is really spawned (the sentinel's
// counter is the witness). The controller is the runner's own abort signal, which its heartbeat would
// have fired; the case fires it itself.
async function startTrainWithHeldGate(world, ctx) {
  const members = queue.takeNextBatch(ctx.root, { targetTip: world.base, window: 2 });
  assert.strictEqual(members.length, 2, 'a 2-member train was drawn');
  const controller = new AbortController();
  const run = batchRunner.runTrain(ctx, members, 'test-token', controller.signal);
  await waitUntil(() => gateCount(world) >= 1, 30000, 'the train gate to be spawned');
  return { members, controller, run };
}

// The requeue rows a member got, by the reason the caller labelled them with. `from: 'in_progress'` is
// what says "this row is a requeue": `queue.enqueue` writes a `to: 'queued'` row of its own with no
// reason at all, and the take writes the `to: 'in_progress'` row.
function requeueReasons(world, id) {
  return metricLines(world)
    .filter((row) => row.jobId === id && row.from === 'in_progress' && row.to === 'queued')
    .map((row) => row.reason);
}

describe('a co-member’s cancel voids the run: the survivor’s start is refunded', () => {
  test('the survivor is requeued at the SAME attempt with starts.count back where the take found it', async () => {
    const { world, ids } = twoMemberWorld();
    const restore = sentinelEnvForProcess(world);
    try {
      const ctx = runnerCtx(world);
      const progress = [];
      configureTrainRunner(progress);
      const { members, controller, run } = await startTrainWithHeldGate(world, ctx);
      assert.deepStrictEqual(members.map((member) => member.id).slice().sort(), ids.slice().sort(),
        'the drawn train is the two seeded members');
      const withdrawn = members[0];
      const survivor = members[1];
      assert.strictEqual(jobById(world, survivor.id).starts.count, 1, 'the take charged the survivor one start');

      // The member asks to be withdrawn while the gate runs — the exact record `land cancel` writes for a
      // batch member — and the runner's heartbeat aborts the gate's whole process group on its next tick.
      queue.requestStop(ctx.root, withdrawn.id, { kind: 'cancel', by: null, reason: null });
      controller.abort();
      releaseGates(world);

      assert.deepStrictEqual(await run, [], 'a voided run returns no finished job');
      const canceled = jobById(world, withdrawn.id);
      assert.strictEqual(canceled.state, 'canceled', JSON.stringify(canceled));
      assert.strictEqual(canceled.reason, 'stopped');

      const requeued = jobById(world, survivor.id);
      assert.strictEqual(requeued.state, 'queued', JSON.stringify(requeued));
      assert.strictEqual(requeued.batch.attempt, 1, 'the SAME attempt: a withdrawal is not a bisection round');
      assert.deepStrictEqual(requeued.batch.members, [survivor.id], 'the voided train holds only the survivor');
      // The run judged nothing about the survivor's own code, so the take it consumed is given back
      // — exactly the value the record had before that take (there is no prior record for this tip).
      assert.deepStrictEqual(requeued.starts, { tip: survivor.tip, count: 0 },
        'the voided run’s start is refunded, not charged to the cap');
      assert.deepStrictEqual(requeueReasons(world, survivor.id), ['withdrawn'],
        'the reason label is the pre-existing one; the refund is the change');
      assert.deepStrictEqual(batchRows(world), [], 'a voided train records no verdict row');
      assert.strictEqual(readWindowSize(world), 2, 'and never moves the window');
    } finally {
      restore();
    }
  });
});

describe('a gate the host STOPPED refunds every member', () => {
  test('nothing was withdrawn and nothing was judged — every member is requeued with starts.count 0', async () => {
    const { world, ids } = twoMemberWorld();
    const restore = sentinelEnvForProcess(world);
    try {
      const ctx = runnerCtx(world);
      const progress = [];
      configureTrainRunner(progress);
      const { members, controller, run } = await startTrainWithHeldGate(world, ctx);
      for (const member of members) {
        assert.strictEqual(jobById(world, member.id).starts.count, 1, `${member.id} was charged one start`);
        assert.ok(!jobById(world, member.id).stopRequest, 'no member asked to stop');
      }

      // The SIGTERM case: the gate's signal fires while it runs and no member carries a request, so
      // `dropStoppedMembers` keeps both and the run is voided by the gate alone.
      controller.abort();
      releaseGates(world);

      assert.deepStrictEqual(await run, [], 'a voided run returns no finished job');
      assert.ok(progress.some((line) => /gate stopped/.test(line)),
        `the run really was the stopped branch: ${progress.join(' | ')}`);
      for (const member of members) {
        const requeued = jobById(world, member.id);
        assert.strictEqual(requeued.state, 'queued', JSON.stringify(requeued));
        assert.strictEqual(requeued.batch.attempt, 1, 'the same attempt');
        assert.deepStrictEqual(requeued.starts, { tip: member.tip, count: 0 },
          'the stopped run judged nothing — every member’s start is refunded');
        assert.deepStrictEqual(requeueReasons(world, member.id), ['bisected'],
          'the requeue label is the unchanged pre-existing one; the refund is the change');
      }
      assert.deepStrictEqual(batchRows(world), [], 'a voided train records no verdict row');
      assert.strictEqual(readWindowSize(world), 2, 'and never moves the window');
      assert.deepStrictEqual(queueOrder(world).slice().sort(), ids.slice().sort(), 'both members are back in the queue');
    } finally {
      restore();
    }
  });
});

describe('a verdict-bearing requeue still KEEPS its start', () => {
  test('three `bisected` takes of one tip still reach the cap — the refund is the voided run’s alone', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const tip = branchWith(world.repo, 'w12d', 'w12d.txt', 'w12d\n');
    const seeded = seedJob(world, { branch: 'w12d', tip });

    for (let round = 1; round <= 3; round += 1) {
      const taken = queue.takeNextBatch(root, { targetTip: world.base, window: 1 });
      assert.strictEqual(taken.length, 1, `round ${round}: the job is taken`);
      // The FAIL path's own requeue, exactly as `runBatchOnce` issues it (no `refund`): the bisect IS a
      // verdict about this member, so the take counts toward the cap.
      queue.requeueHalf(root, taken, { batchId: 'w12d-batch', attempt: 2, reason: 'bisected' });
      assert.deepStrictEqual(jobById(world, seeded.id).starts, { tip, count: round },
        'a verdict about the member’s own code keeps its start');
    }
    assert.deepStrictEqual(queue.takeNextBatch(root, { targetTip: world.base, window: 1 }), [],
      'the fourth take is refused');
    const capped = jobById(world, seeded.id);
    assert.strictEqual(capped.state, 'failed');
    assert.strictEqual(capped.reason, 'retry_exhausted');
    assert.strictEqual(capped.starts.count, 3, 'three starts of this tip, no fourth');
  });
});

// --- the CLI door: the real `land cancel` on a member of a real 2-member train --------------------

// A 2-member batch with its gate held open: seed one member, submit the second, and wait until the TRAIN
// (not a singleton) is the thing in flight, then for the gate itself so its counters are on disk.
async function twoMemberTrain(world) {
  seedWindow(world, 2);
  fs.writeFileSync(sentinelPath(world, 'hold'), '');
  fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
  const tip1 = branchWith(world.repo, 'c1', 'c1.txt', 'one\n');
  const j1 = seedJob(world, { branch: 'c1', tip: tip1, atMs: Date.now() - 20000 });
  makeBranch(world.repo, 'c2', { 'c2.txt': 'two\n' }, 'c2: add c2');
  const wt = addWorktree(world.repo, path.join(world.dir, 'wt-c2'), 'c2');

  const submit = await landAsync(world, wt, ['submit', '--json'], {});
  assert.strictEqual(submit.code, 0, submit.err);
  const j2 = payloadOf(submit).jobId;
  await waitUntil(() => {
    const a = jobById(world, j1.id);
    const b = jobById(world, j2);
    return a && b && a.state === 'in_progress' && b.state === 'in_progress'
      && a.batch && Array.isArray(a.batch.members) && a.batch.members.length === 2
      && b.batch && b.batch.members.length === 2;
  }, 60000, 'a 2-member train in flight');
  await waitUntil(() => gateCount(world) >= 1, 30000, 'the train gate to be spawned');
  return { j1: j1.id, j2, batchId: jobById(world, j1.id).batch.id };
}

describe('(CLI) `land cancel` on a batch member refunds the survivor’s start', () => {
  test('the survivor is requeued at the same attempt with one billable start and lands on the rebuilt train', async () => {
    const world = mkWorld();
    const { j1, j2, batchId } = await twoMemberTrain(world);
    const attempt = jobById(world, j1).batch.attempt;
    assert.strictEqual(attempt, 1);

    // The withdraw path is advertised by the LEASE (`jobIds`), which the runner refreshes on its
    // 10 s heartbeat — wait for the advertisement rather than racing the first tick.
    await waitUntil(() => {
      const record = JSON.parse(fs.readFileSync(leasePathOf(world), 'utf8'));
      return Array.isArray(record.jobIds) && record.jobIds.includes(j1);
    }, 30000, 'the lease to advertise the train');

    const run = startLand(world, world.repo, ['cancel', j1]);
    let result = null;
    run.done.then((value) => { result = value; });
    await waitUntil(() => result, 30000, 'land cancel to exit inside its 30 s window');
    assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
    assert.match(result.out,
      new RegExp(`job ${escapeRe(j1)} withdrawn from batch ${escapeRe(batchId)}; 1 other member\\(s\\) requeued`),
      result.out);

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const canceled = jobById(world, j1);
    const survivor = jobById(world, j2);
    assert.strictEqual(canceled.state, 'canceled', JSON.stringify(canceled));
    assert.strictEqual(survivor.state, 'landed', JSON.stringify(survivor));
    // The survivor keeps its batch id and its attempt (a withdrawal is not a bisection round) and
    // is rebuilt WITHOUT the withdrawn member, then gated alone.
    assert.strictEqual(survivor.batch.id, batchId);
    assert.strictEqual(survivor.batch.attempt, attempt, 'the same attempt, never attempt + 1');
    assert.deepStrictEqual(survivor.batch.members, [j2], 'the train was rebuilt without the withdrawn member');
    // The voided run's take was refunded, so only the re-take on the rebuilt train counts.
    // Without the refund this reads 2 — and three such withdrawals reach the cap (3) and fail the member
    // `retry_exhausted` with an empty `failingFiles`.
    assert.strictEqual(survivor.starts.count, 1, JSON.stringify(survivor.starts));
    assert.strictEqual(survivor.starts.tip, survivor.tip, 'the counter names the tip it counted');
    await waitNoRunner(world);
  });
});

// --- The singleton --fail-fast option and the known-red pre-build hold --------------
//
// The rules live in `lib/landing/batch-runner/parts/02-fail-memo.js`:
//   * the gate OPTION (`failFast: singletonFailFast(landing, noFailFast)`), added to the line the
//     `S.gate.runGate({...})` call already owned;
//   * the pre-build draw filter (`holdKnownRedMembers(...)`), wrapped around the filter expression
//     `runBatchOnce` already owned; and
//   * the land-first singleton cap (`singletonFallback(...)`) at the top of `runGateFirst`, so the
//     gate-first TRAIN is one member — the extension, WITHOUT touching `chooseWindow`: the take
//     keeps its window, so `train-async.js` `mergeFirst.admitMembers` still admits a whole draw on ONE
//     lint pass (`LAND_ADMIT_BATCH`) while the lints are uncached.
//
// These cases drive `runBatchOnce` / `runGateFirst` ITSELF (through the split part) rather than
// `runTrain`, so exactly ONE round runs: no admission, no second take — the window/k*/admission
// arithmetic has its own suites. The train build and the gate are stubs, because the subject here is
// the OPTIONS the runner hands the gate and the HOLD it writes, not the git side `land-gate`/
// `landing-batch-*` already cover. Real scratch repositories still supply the tips, the committed
// policy and the landing root, so nothing is faked about the config, the queue or the metrics stream.
// No gate is spawned, no runner is started, no port is touched.

const { before: beforeAll } = require('node:test');
const gateLib = require('../lib/landing/gate');
const trainLib = require('../lib/landing/train');
const failMemo = require('../lib/landing/batch-runner/parts/02-fail-memo');
const { identityKey } = require('../lib/landing/failure-identity');

// A switch is read from the environment on every call, so a case that needs one flipped saves
// and restores it itself — never at module top level, where a sibling file in the same process would
// inherit it.
function withEnv(name, value) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  return () => { if (saved === null) delete process.env[name]; else process.env[name] = saved; };
}

const KNOWN_RED_FILE = 'count.txt';
const KNOWN_RED_KEY = identityKey({ kind: 'test', phase: 'ctm-unit', key: KNOWN_RED_FILE });

// A member of the draw: a real branch off the world's base, seeded through the queue and moved
// `in_progress` by hand — the state a take leaves, which is what `runBatchOnce` is handed. The start
// counter is the take's own shape (`{ tip, count: 1 }`), so a re-take of the same tip is visible.
function drawnMember(world, name, index, extra = {}) {
  const tip = branchWith(world.repo, name, `${name}.txt`, `${name}\n`);
  seedJob(world, { id: name, branch: name, tip, atMs: Date.now() - 20000 + index });
  queue.updateJob(landingDir(world), name, { state: 'in_progress', starts: { tip, count: 1 }, ...extra });
  return { id: name, branch: name, tip };
}

// One round of `runBatchOnce` on a scratch world, with the train build and the gate stubbed. `keep`
// decides which drawn members survive the build (the others are reported through the builder's own
// `onSkip`, exactly as a chain conflict is), and `gateReason` is the verdict the stub gate returns —
// `gate_timeout` is a real gate outcome that is NOT a test failure, so the FAIL path below it halves
// the round with no base rerun and no repository of its own. `viaGateFirst` enters through
// `runGateFirst` instead (the land-first singleton cap and the ladder live there; the ladder then
// reaches `runSingle`, whose `runJob` is the stub below).
async function runOneRound(t, world, { members, keep = null, gateReason = 'gate_timeout', viaGateFirst = false } = {}) {
  const root = landingDir(world);
  const ctx = { root, common: path.join(world.repo, '.git'), cwd: world.repo };
  const tree = runOk(world.repo, ['rev-parse', `${world.base}^{tree}`]).trim();
  const observed = { gates: [], builds: [], runJobs: [], progress: [] };
  const saved = {
    runGate: gateLib.runGate,
    buildBatchTrain: trainLib.buildBatchTrain,
    trainsRoot: trainLib.trainsRoot,
    trainDirFor: trainLib.trainDirFor,
    targetWorktreeFor: trainLib.targetWorktreeFor,
    matchingRefreshEntries: trainLib.matchingRefreshEntries,
    landTrain: trainLib.landTrain,
  };
  t.after(() => {
    Object.assign(gateLib, { runGate: saved.runGate });
    Object.assign(trainLib, {
      buildBatchTrain: saved.buildBatchTrain,
      trainsRoot: saved.trainsRoot,
      trainDirFor: saved.trainDirFor,
      targetWorktreeFor: saved.targetWorktreeFor,
      matchingRefreshEntries: saved.matchingRefreshEntries,
      landTrain: saved.landTrain,
    });
  });

  // The gate the runner hands its options to: records the context it was called with, then answers
  // `gateReason`. Nothing here builds a command — the command is `gate.gateCommand`'s job, and the
  // cases below chain the recorded option through it.
  gateLib.runGate = async (gateCtx) => {
    observed.gates.push(gateCtx);
    return {
      verdict: 'FAIL', reason: gateReason, seconds: 1, dirtyPaths: [],
      logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null,
    };
  };
  trainLib.trainsRoot = () => ({ dir: path.join(root, 'trains') });
  trainLib.trainDirFor = (trainsRoot, batchId) => path.join(trainsRoot, batchId);
  trainLib.targetWorktreeFor = () => null;
  trainLib.matchingRefreshEntries = () => [];
  trainLib.landTrain = () => { throw new Error('a FAILing round must never reach the CAS'); };
  trainLib.buildBatchTrain = (cwd, target, list, opts = {}) => {
    observed.builds.push(list.map((member) => member.id));
    const survives = (member) => (typeof keep === 'function' ? keep(member) : true);
    const kept = list.filter(survives);
    for (const member of list) {
      if (!survives(member)) opts.onSkip(member, [KNOWN_RED_FILE], world.base);
    }
    return { kind: 'train', base: world.base, train: world.base, tree, members: kept, skipped: list.filter((member) => !survives(member)) };
  };
  batchRunner.configure({
    progress: (line) => observed.progress.push(String(line)),
    submitterWorkdir: (context, job) => (job && job.submittedBy && job.submittedBy.cwd) || context.cwd,
    gateSelectionTelemetry: () => null,
    sweepConflictPreviews: () => 0,
    branchRef: (name) => `refs/heads/${name}`,
    delay: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    afterTrainLanded: async () => {},
    runJob: async (context, job) => {
      observed.runJobs.push(job.id);
      return queue.finishJob(context.root, job.id, { state: 'landed', reason: null, verdict: 'PASS' });
    },
  });
  seedWindow(world, 8);
  // The records as the runner's own draw left them: the members are already `in_progress`, so this
  // hands `runBatchOnce` exactly what `runGateFirst` hands it (the take itself is `queue-compat`'s
  // subject, not this round's).
  const drawn = members.map((member) => queue.readJob(root, member.id));
  assert.deepStrictEqual(drawn.map((job) => job.id), members.map((job) => job.id), 'the round is handed exactly the prepared members');
  assert.ok(drawn.every((job) => job.state === 'in_progress'), 'every member is in flight');
  const outcome = viaGateFirst
    ? await failMemo.runGateFirst(ctx, drawn, 'test-token', undefined)
    : await failMemo.runBatchOnce(ctx, drawn, 'test-token', undefined);
  return { ctx, observed, outcome, drawn };
}

describe('a one-member gate-first train runs --fail-fast', () => {
  test('one member at the gate carries failFast once; two members are unchanged byte for byte', async (t) => {
    const world = mkWorld();
    const a = drawnMember(world, 'wp4a-a', 0);
    const b = drawnMember(world, 'wp4a-b', 1);

    // ONE member: the build skipped the other (a chain conflict, exactly what `settleTrainSkip` handles),
    // so the gate covers a singleton — the k* = 1 case this guard exists for.
    const single = await runOneRound(t, world, {
      members: [a, b],
      keep: (member) => member.id === a.id,
    });
    assert.strictEqual(single.observed.gates.length, 1, 'exactly one gate ran');
    assert.strictEqual(single.observed.gates[0].failFast, true, 'the singleton gate is asked for --fail-fast');
    // The option is what the command is built from (`gate.gateCommand`), so the flag the
    // commit gate would run with is checked here too: ONCE, never twice.
    const singletonCommand = gateLib.gateCommand('bash tools/test-gate.sh --commit', {
      noFailFast: single.observed.gates[0].noFailFast, failFast: single.observed.gates[0].failFast,
    });
    assert.strictEqual(singletonCommand, 'bash tools/test-gate.sh --commit --fail-fast');
    assert.strictEqual(singletonCommand.split('--fail-fast').length - 1, 1, 'the flag appears exactly once');
  });

  test('a two-member train keeps collect-all — no failFast, the command unchanged', async (t) => {
    const world = mkWorld();
    const a = drawnMember(world, 'wp4c-a', 0);
    const b = drawnMember(world, 'wp4c-b', 1);

    const pair = await runOneRound(t, world, { members: [a, b] });
    assert.strictEqual(pair.observed.gates.length, 1);
    assert.strictEqual(pair.observed.gates[0].failFast, false,
      'attribution needs every failing identity, so a multi-member train never cuts');
    assert.strictEqual(gateLib.gateCommand('bash tools/test-gate.sh --commit', {
      noFailFast: pair.observed.gates[0].noFailFast, failFast: pair.observed.gates[0].failFast,
    }), 'bash tools/test-gate.sh --commit', 'the command is unchanged byte for byte');
  });

  describe('with LAND_TRAIN_FAIL_FAST=0', () => {
    let restore = null;
    beforeAll(() => { restore = withEnv('LAND_TRAIN_FAIL_FAST', '0'); });
    after(() => { restore(); });

    test('the switch off restores today’s command for a singleton too', async (t) => {
      const world = mkWorld();
      const a = drawnMember(world, 'wp4-off-a', 0);
      const b = drawnMember(world, 'wp4-off-b', 1);
      const single = await runOneRound(t, world, { members: [a, b], keep: (member) => member.id === a.id });
      assert.strictEqual(single.observed.gates.length, 1);
      assert.strictEqual(single.observed.gates[0].failFast, false, 'LAND_TRAIN_FAIL_FAST=0 turns the cut off');
    });
  });
});

describe('a member known red on its current tip is held, not drawn', () => {
  // The record `queue-batches.js` writes when a tip has spent the start cap: a failed outcome, no tip
  // of its own — the `starts` counter names the tip the failure belongs to.
  function knownRedFailure() {
    return { reason: 'retry_exhausted', at: new Date().toISOString(), gateLog: null, failingFiles: [KNOWN_RED_FILE] };
  }

  test('the same-tip known-red member is held (reason known_red) and NO train is built for it', async (t) => {
    const world = mkWorld();
    const red = drawnMember(world, 'wp4b-red', 0, { lastFailure: knownRedFailure() });
    const other = drawnMember(world, 'wp4b-other', 1);

    const round = await runOneRound(t, world, { members: [red, other] });

    // The draw for it is what is refused: no train was built and no gate ran for this round at all —
    // the one live member is left to the singleton path (`runJob`), exactly as a train of one is.
    assert.deepStrictEqual(round.observed.builds, [], 'no train was built');
    assert.deepStrictEqual(round.observed.gates, [], 'no gate ran');
    assert.deepStrictEqual(round.observed.runJobs, [other.id], 'the survivor went down the singleton path');

    const held = jobById(world, red.id);
    assert.strictEqual(held.state, 'queued', JSON.stringify(held));
    assert.strictEqual(held.hold.reason, 'known_red');
    assert.strictEqual(held.hold.by, 'known_red');
    assert.deepStrictEqual(held.hold.failing, [KNOWN_RED_FILE], 'the hold names the identity it was rung on');
    assert.deepStrictEqual(held.starts, { tip: red.tip, count: 0 },
      'the take is refunded: no gate judged this draw');
    assert.ok(round.observed.progress.some((line) => /already failed on tip .* not base red — held, not drawn/.test(line)),
      round.observed.progress.join(' | '));
    const rows = metricLines(world).filter((row) => row.jobId === red.id && row.from === 'in_progress');
    assert.deepStrictEqual(rows.map((row) => [row.to, row.reason]), [['queued', 'known_red']],
      'one transition row, labelled with the hold’s own reason');
  });

  describe('with LAND_KNOWN_RED_HOLD=0', () => {
    let restore = null;
    beforeAll(() => { restore = withEnv('LAND_KNOWN_RED_HOLD', '0'); });
    after(() => { restore(); });

    test('the switch off restores today’s draw — the same member is a train member again', async (t) => {
      const world = mkWorld();
      const red = drawnMember(world, 'wp4e-red', 0, { lastFailure: knownRedFailure() });
      const other = drawnMember(world, 'wp4e-other', 1);

      const round = await runOneRound(t, world, { members: [red, other] });
      // The train is built ONE MEMBER AT A TIME (`buildBatchTrainWithRegeneration`), so the build
      // traces are per member; what matters is that both were handed to it.
      assert.deepStrictEqual(round.observed.builds.flat().slice().sort(), [red.id, other.id].sort(),
        'both members are drawn into the train');
      assert.strictEqual(round.observed.gates.length, 1, 'and gated');
      const job = jobById(world, red.id);
      assert.strictEqual(job.hold, undefined, 'nothing is held');
      assert.deepStrictEqual(round.observed.runJobs, [], 'no singleton path: the round really was a train');
    });
  });

  test('a failure main is already red on (every identity in base-red) is drawn exactly as today', async (t) => {
    const world = mkWorld();
    const red = drawnMember(world, 'wp4c-main-red', 0, { lastFailure: knownRedFailure() });
    const other = drawnMember(world, 'wp4c-clean', 1);
    // What the verifier leaves behind: main is red on this identity at the tip the round is built on.
    queue.appendMetric(landingDir(world), {
      event: 'verify', verdict: 'FAIL', tip: world.base, identities: [KNOWN_RED_KEY], at: new Date().toISOString(),
    });

    const round = await runOneRound(t, world, { members: [red, other] });
    assert.deepStrictEqual(round.observed.builds.flat().slice().sort(), [red.id, other.id].sort(),
      'base red is main’s own debt, not this member’s — the member keeps its train');
    assert.strictEqual(jobById(world, red.id).hold, undefined);
  });
});

describe('under land-first the gate-first TRAIN is a singleton (the window is not)', () => {
  test('a three-member gate-first draw gates ONE member; the other two are queued, starts refunded', async (t) => {
    const world = mkWorld();
    const first = drawnMember(world, 'wp4f-a', 0);
    const second = drawnMember(world, 'wp4f-b', 1);
    const third = drawnMember(world, 'wp4f-c', 2);
    const restore = withEnv('LAND_FIRST', '1');
    t.after(() => restore());

    const round = await runOneRound(t, world, { members: [first, second, third], viaGateFirst: true });

    // The train the gate-first path runs is a singleton: no train was built and no gate ran for the
    // draw — the ONE member left is the singleton path (`runJob`), exactly as a train of one is.
    assert.deepStrictEqual(round.observed.builds, [], 'no train is built for the draw');
    assert.deepStrictEqual(round.observed.gates, [], 'the multi-member gate never runs');
    assert.deepStrictEqual(round.observed.runJobs, [first.id], 'exactly one member — the first — is gated');
    assert.ok(round.observed.progress.some((line) => /land-first: gating wp4f-a alone; 2 member\(s\) of the draw requeued/.test(line)),
      round.observed.progress.join(' | '));

    // …and the members left behind are UNHARMED: back in the queue at the same attempt, their take
    // refunded (the ladder never ran, so nothing was judged about their own code).
    for (const [index, member] of [second, third].entries()) {
      const queued = jobById(world, member.id);
      assert.strictEqual(queued.state, 'queued', JSON.stringify(queued));
      assert.strictEqual(queued.batch.attempt, 1, `member ${index + 1} keeps the draw’s attempt`);
      assert.deepStrictEqual(queued.starts, { tip: member.tip, count: 0 },
        `member ${index + 1} keeps its start (the draw’s take is given back)`);
      assert.deepStrictEqual(
        metricLines(world).filter((row) => row.jobId === member.id && row.from === 'in_progress').map((row) => [row.to, row.reason]),
        [['queued', 'singleton_fallback']],
      );
    }
    assert.deepStrictEqual(queueOrder(world).filter((id) => id !== first.id).slice().sort(),
      [second.id, third.id].slice().sort(), 'both requeued members are back in the queue');
  });

  test('with LAND_FIRST=0 the whole draw is one train, exactly as before', async (t) => {
    const world = mkWorld();
    const first = drawnMember(world, 'wp4g-a', 0);
    const second = drawnMember(world, 'wp4g-b', 1);
    const third = drawnMember(world, 'wp4g-c', 2);
    const restore = withEnv('LAND_FIRST', '0');
    t.after(() => restore());

    const round = await runOneRound(t, world, { members: [first, second, third], viaGateFirst: true });
    // The FIRST round is the whole draw (built one member at a time), and the ladder below it is the
    // pre-existing 3 → 2 → 1: two batch gates, then the singleton path for the last member.
    assert.deepStrictEqual(round.observed.builds.slice(0, 3).flat(), [first.id, second.id, third.id],
      'the whole draw is the train');
    assert.strictEqual(round.observed.gates.length, 2, 'both batch rounds ran — the ladder is untouched');
    assert.deepStrictEqual(round.observed.runJobs, [first.id], 'the last member is the singleton path');
    for (const member of [first, second, third]) {
      assert.ok(!metricLines(world).some((row) => row.jobId === member.id && row.reason === 'singleton_fallback'),
        `${member.id}: the cap never fired with the switch off`);
    }
  });

  test('chooseWindow is UNCHANGED under land-first — the draw still fills the window', async (t) => {
    const world = mkWorld();
    const root = landingDir(world);
    const ctx = { root, common: path.join(world.repo, '.git'), cwd: world.repo };
    const ids = ['wp4w-0', 'wp4w-1', 'wp4w-2', 'wp4w-3'].map((name, index) => drawnMember(world, name, index).id);
    for (const id of ids) queue.updateJob(root, id, { state: 'queued' });
    seedWindow(world, 8);
    const restore = withEnv('LAND_FIRST', '1');
    t.after(() => restore());

    // The cap belongs to the TRAIN, not the window: `bin/land.js` uses one window for the take, and
    // the drawn set goes through `mergeFirst.admitMembers`, which admits a whole draw on ONE lint pass
    // — so the window must keep filling while the lints are uncached.
    const window = await batchRunner.chooseWindow(ctx, world.base);
    assert.ok(window > 1, `land-first must not shrink the admission window: ${window}`);
    const members = queue.takeNextBatch(root, { targetTip: world.base, window });
    assert.deepStrictEqual(members.map((job) => job.id).slice().sort(), ids.slice().sort(),
      'the whole backlog is still one draw (one admission lint pass)');
  });
});
