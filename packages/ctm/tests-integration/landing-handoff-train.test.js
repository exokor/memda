'use strict';
// A runner handoff must CO-EXIST with the old runner's in-flight train —
// never adopt it, and never let the successor reap, re-gate or re-land what the old train still owns.
//
// The state a handoff leaves on disk is the whole subject here: the successor holds the LEASE (the old
// runner released it before its train settled), while the old train's CLAIM still names the members
// it is gating. Every case builds exactly that pair and drives the real reader — `queue.takeNextBatch`
// for the reap, `train.landTrain` + `batch-reconcile.requeueRefusedTrain` for the CAS race
// and `train-async.tick` / `merge-first.verifierDue` for the gate decision.
//
// A real two-process race is not practical here (the winner is decided by a git compare-and-swap
// microseconds wide), so the two runners are driven IN PROCESS with distinct lease/claim records — the
// sanctioned form. The old runner is stood in for by this test process's parent: `kill -0` is
// what reads liveness, and the parent is unambiguously alive.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const queue = require('../lib/landing/queue');
const train = require('../lib/landing/train');
const trainClaim = require('../lib/landing/train-claim');
const trainAsync = require('../lib/landing/train-async');
const mergeFirst = require('../lib/landing/merge-first');
const reconcile = require('../lib/landing/batch-reconcile');

// The canonical condition poller's budget for this file: 90% of the integration tier's own ceiling
// (135 s), evaluated here rather than a hand-rolled wall-clock deadline. `waitFor` spends it as an
// attempt count at its 25 ms interval, so it is a hang guard, never a verdict.
const HANG_GUARD_MS = hangGuardMsFor();

const world = createWorldRegistry();

after(() => world.cleanup());

// `gate_busy` is the land-first question (`verifierDue`), so the file pins the flag on —
// it is ON in source, and a test that silently ran the legacy path would assert nothing. Set here (never
// at module scope) and restored after.
let prevLandFirst;
before(() => {
  prevLandFirst = process.env.LAND_FIRST;
  process.env.LAND_FIRST = '1';
});

after(() => {
  if (prevLandFirst === undefined) delete process.env.LAND_FIRST;
  else process.env.LAND_FIRST = prevLandFirst;
});

// The OLD runner's claim, written by a process that is unambiguously ALIVE (`kill -0` answers 0 for the
// test parent) and is not this one — exactly the state a handoff leaves behind.
function foreignClaim(root, { token = 'old-token', trainId = 'train-old', jobIds = [], base = null } = {}) {
  assert.strictEqual(
    trainClaim.acquire(root, { token, trainId, jobIds, base, pid: process.ppid }),
    true,
    'the foreign runner takes the claim',
  );
  return trainClaim.read(root);
}

function deadPid() {
  for (let pid = 40000; pid < 44000; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error && error.code === 'ESRCH') return pid;
    }
  }
  throw new Error('no dead pid found in 40000..44000');
}

// The successor's lease record — the token its own landTrain carries, and the one the old train's no
// longer matches.
function writeLease(root, token, pid = process.pid) {
  const dir = path.join(root, 'runner', 'lease');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify({
    contract: 1,
    pid,
    token,
    host: 'test',
    jobId: null,
    startedAt: queue.nowIso(),
    heartbeatAt: queue.nowIso(),
    caps: ['stop'],
  })}\n`);
}

function take(root, job) {
  queue.updateJob(root, job.id, { state: 'in_progress', timestamps: { ...(job.timestamps || {}), started: queue.nowIso() } });
  return queue.readJob(root, job.id);
}

function reapedRows(w) {
  return world.metricLines(w).filter((row) => row.reason === 'runner_reaped');
}

// The handoff order ---------------------------------------------------------------

// A behavioural two-process handoff is not reachable from a scratch world: `shouldHandOff` compares the
// landing-code revision COMMITTED at main (`packages/ctm/lib/landing` + `bin/land.js`),
// and a world that carried that tree would have to run its copy of the CLI (including the successor it
// spawns). So this pins the ORDER ITSELF — the one thing changes — as the sequence of steps in
// `bin/land.js`'s handoff branch: lease → successor launch → train settle → verifier settle. It fails on
// exactly the regression this change is about (the previous order waited out `trainSettled()` first).
describe('the handoff order', () => {
  test('the lease goes, the successor is launched, and only then is the old train awaited', () => {
    // The CLI is this PROJECT's own `bin/land.js` (a sibling of `lib/`, not the repo-root bin dir, which
    // the OSS export renames): resolved like every other landing test resolves it, so it is the same
    // file in the tools tree and in `packages/ctm/` of the export.
    const source = fs.readFileSync(require.resolve('../bin/land.js'), 'utf8');
    const start = source.indexOf('if (handOff) {');
    assert.ok(start > 0, 'the drain loop still has its handoff branch');
    const block = source.slice(start, source.indexOf('} else {', start));
    assert.ok(block.includes('clearInterval(timer)'), 'the heartbeat stops on the handoff path');

    const order = [
      'lease.release(ctx.root, token)',
      'spawnRunner(ctx)',
      'await batchRunner.trainSettled()',
      'await mergeFirst.verifierSettled()',
    ];
    let at = -1;
    for (const step of order) {
      const index = block.indexOf(step);
      assert.ok(index > at, `${step} must come after the previous step`);
      at = index;
    }
  });
});

// The reap ------------------------------------------------------------------------------

describe('the successor does not reap a foreign live train’s members', () => {
  test('the claim’s members keep their place, and the claim’s jobIds never leave it', () => {
    const w = world.mkWorld();
    const root = world.landingDir(w);
    const mine = take(root, world.seedJob(w, { id: 'job-claim-mine', branch: 'bA', tip: w.base }));
    const leftover = take(root, world.seedJob(w, { id: 'job-claim-leftover', branch: 'bB', tip: w.base }));
    foreignClaim(root, { token: 'old-token', trainId: 'train-old', jobIds: [mine.id], base: w.base });

    const drawn = queue.takeNextBatch(root, { targetTip: 'not-the-tip' });

    assert.deepStrictEqual(drawn.map((job) => job.id), [leftover.id], 'only the dead runner’s leftover is drawn');
    assert.strictEqual(queue.readJob(root, mine.id).state, 'in_progress', 'the foreign train’s member was never reaped');
    assert.ok(!reapedRows(w).some((row) => row.jobId === mine.id), 'and no runner_reaped row names it');
    assert.ok(reapedRows(w).some((row) => row.jobId === leftover.id), 'the ordinary reap still recovers a dead runner’s leftover');
  });

  test('once the claim’s pid is dead its members are reaped like any other leftover', () => {
    const w = world.mkWorld();
    const root = world.landingDir(w);
    const stale = take(root, world.seedJob(w, { id: 'job-claim-stale', branch: 'bA', tip: w.base }));
    foreignClaim(root, { token: 'old-token', trainId: 'train-dead', jobIds: [stale.id], base: w.base, });
    // Re-stamp the very same claim with a DEAD pid: the runner that wrote it is gone.
    const dead = deadPid();
    fs.writeFileSync(trainClaim.claimPath(root), `${JSON.stringify({ contract: 1, pid: dead, token: 'old-token', trainId: 'train-dead', jobIds: [stale.id], base: w.base, since: queue.nowIso() }, null, 2)}\n`);
    assert.strictEqual(trainClaim.foreignLive(root), null, 'a dead claim is not a holder');

    const drawn = queue.takeNextBatch(root, { targetTip: 'not-the-tip' });

    assert.deepStrictEqual(drawn.map((job) => job.id), [stale.id], 'the stale claim blocks nothing');
    assert.ok(reapedRows(w).some((row) => row.jobId === stale.id), 'and its member is reaped back to the queue');
    assert.strictEqual(queue.readJob(root, stale.id).state, 'in_progress', 'the take then owns it');
  });
});

// The race ------------------------------------------------------------------------------

describe('the handoff race — the CAS loser requeues, and each job lands exactly once', () => {
  test('the old train built on the old base loses the CAS, its member requeues, and A then lands once', () => {
    const w = world.mkWorld();
    const root = world.landingDir(w);
    const tipA = world.makeBranch(w.repo, 'bA', { 'A.txt': 'a\n' }, 'A: add A.txt');
    const tipB = world.makeBranch(w.repo, 'bB', { 'B.txt': 'b\n' }, 'B: add B.txt');
    // Nothing holds the target checked out, so lands through the compare-and-swap — the arm this
    // race is about (`train.landTrain`'s `via: 'cas'`).
    world.runOk(w.repo, ['checkout', '-q', '--detach']);
    const jobA = take(root, world.seedJob(w, { id: 'job-race-a', branch: 'bA', tip: tipA }));
    const jobB = world.seedJob(w, { id: 'job-race-b', branch: 'bB', tip: tipB });

    // The handoff, on disk: the successor holds the lease, the old runner's train claim is still live.
    writeLease(root, 'successor-token');
    foreignClaim(root, { token: 'old-token', trainId: 'train-old', jobIds: [jobA.id], base: w.base });

    // 1. The successor lands B on main, under ITS token.
    const landedB = train.landTrain(w.repo, 'main', tipB, w.base, { env: { LAND_TOKEN: 'successor-token' } });
    assert.strictEqual(landedB.via, 'cas');
    assert.strictEqual(world.runOk(w.repo, ['rev-parse', 'main']).trim(), tipB, 'B is on main');

    // 2. The old train's CAS for A — built on the OLD base — loses. It must never move main.
    let casError = null;
    try {
      train.landTrain(w.repo, 'main', tipA, w.base, { env: { LAND_TOKEN: 'old-token' } });
    } catch (error) {
      casError = error;
    }
    assert.ok(casError, 'the stale train must be refused');
    assert.strictEqual(casError.code, 'cas_lost');
    assert.strictEqual(casError.current, tipB, 'and it names the tip that beat it');
    assert.strictEqual(world.runOk(w.repo, ['rev-parse', 'main']).trim(), tipB, 'main did not move');

    // 3. The EXISTING refusal path requeues the losers — never a failure, never a land on a moved main.
    reconcile.configure({ progress: () => {} });
    const outcome = reconcile.requeueRefusedTrain({ root }, [jobA], casError, {
      batchId: 'train-old', attempt: 2, built: { base: w.base, tree: null, train: tipA }, gateLog: null, gate: null,
    });
    assert.deepStrictEqual(outcome, { jobs: [], bisect: null });
    const requeued = queue.readJob(root, jobA.id);
    assert.strictEqual(requeued.state, 'queued', 'A is back in the queue');
    assert.ok(!['landed', 'failed', 'blocked'].includes(requeued.state), 'and it is not a verdict about A');
    assert.ok(
      world.metricLines(w).some((row) => row.jobId === jobA.id && row.from === 'in_progress' && row.to === 'queued'),
      'the requeue is in durable history',
    );
    assert.ok(
      !world.metricLines(w).some((row) => row.jobId === jobA.id && row.to === 'landed'),
      'A never reached landed on the moved main',
    );
    assert.strictEqual(queue.readJob(root, jobB.id).state, 'queued', 'B was never touched by the requeue');

    // 4. A then lands ONCE, on the NEW base (the rebuild the next round would produce).
    const merged = mergeInto(w, 'bA', tipB);
    const landedA = train.landTrain(w.repo, 'main', merged, tipB, { env: { LAND_TOKEN: 'successor-token' } });
    assert.strictEqual(landedA.via, 'cas');
    assert.strictEqual(world.runOk(w.repo, ['rev-parse', 'main']).trim(), merged, 'A is on main exactly once');

    // Each job's own commit appears exactly once on the first-parent chain: neither landed twice, and
    // neither was rebased over.
    const chain = world.runOk(w.repo, ['rev-list', '--first-parent', 'main']).trim().split('\n');
    assert.strictEqual(chain.filter((sha) => sha === tipB).length, 1, 'B landed once');
    assert.strictEqual(chain.filter((sha) => sha === merged).length, 1, 'the rebuild of A landed once');
    assert.notStrictEqual(tipA, tipB, 'the two jobs land distinct commits');
    assert.doesNotThrow(() => world.runOk(w.repo, ['merge-base', '--is-ancestor', tipA, 'main']), 'A’s own commit is reachable');
  });
});

// A merge of `branch` onto `onto`, made in a scratch worktree so the world's own checkout stays put —
// the commit a rebuilt train would carry.
function mergeInto(w, branch, onto) {
  const dir = path.join(w.dir, `merge-${branch}`);
  world.runOk(w.repo, ['worktree', 'add', '-q', '--detach', dir, onto]);
  world.runOk(dir, ['merge', '--no-ff', '-m', `merge ${branch}`, branch]);
  const sha = world.runOk(dir, ['rev-parse', 'HEAD']).trim();
  world.runOk(w.repo, ['worktree', 'remove', '--force', dir]);
  return sha;
}

// The gate decision ---------------------------------------------------------------------

describe('a foreign live train claim is gate_busy, and admission still runs', () => {
  test('verifierDue/gateBusy see the claim, tick admits and starts no gate', async () => {
    const w = world.mkWorld();
    const root = world.landingDir(w);
    const ctx = { root, cwd: w.repo };
    const held = world.seedJob(w, { id: 'job-held', branch: 'bA', tip: w.base });
    const other = world.seedJob(w, { id: 'job-other', branch: 'bB', tip: w.base });

    // Before the claim: this process has no train in flight and nothing claims one.
    assert.notStrictEqual(mergeFirst.verifierDue(ctx).reason, 'gate_busy');
    assert.strictEqual(trainAsync.gateBusy(root), false);

    foreignClaim(root, { token: 'old-token', trainId: 'train-old', jobIds: [held.id], base: w.base });

    // The gate decision both callers read: this process's own train, or another LIVE process's claim.
    assert.strictEqual(trainAsync.gateBusy(root), true);
    assert.strictEqual(trainAsync.gateBusy(null), false, 'a caller with no landing dir keeps today’s answer');
    assert.strictEqual(mergeFirst.verifierDue(ctx).reason, 'gate_busy', 'the gate-first selection reports gate_busy');

    // The hold names the foreign train’s members only: every other runnable job is still drawn, so
    // merge-first admission keeps taking work while the old train gates.
    const drawn = queue.takeNextBatch(root, { targetTip: 'not-the-tip', window: 2 });
    assert.deepStrictEqual(drawn.map((job) => job.id), [other.id]);
    for (const job of drawn) queue.updateJob(root, job.id, { state: 'in_progress' });

    // `tick` runs ADMISSION first (the members are admitted/settled here) and only then refuses the
    // GATE: no gate-first train starts while the old one gates, and nothing is left in_progress.
    const calls = { admitted: 0, gates: 0 };
    const result = await trainAsync.tick(ctx, drawn, 'successor-token', {}, {
      admitInline: async (c, members) => { calls.admitted += members.length; return { settled: [], rest: members }; },
      runGateFirst: async () => { calls.gates += 1; return []; },
      progress: () => {},
    });
    assert.strictEqual(result.started, false, 'no gate-first train started');
    assert.strictEqual(calls.admitted, drawn.length, 'merge-first admissions still ran');
    assert.strictEqual(calls.gates, 0, 'and no gate ran');
    assert.strictEqual(queue.readJob(root, other.id).state, 'queued', 'the refused member is back in the queue, not stranded');
    assert.ok(world.metricLines(w).some((row) => row.jobId === other.id && row.reason === 'train_busy'), 'with the train_busy reason recorded');

    // The loop's own "is this runner done?" question. `idle(root)` reports the foreign train so the
    // successor keeps its lease while the old one gates (the claim IS this runner's train for
    // that purpose); the no-argument call, which is all `batch-runner.js#idleWait` makes today, stays
    // exactly as it was — this is the call-site change that must land with the one-line edit.
    const idle = trainAsync.idle(root);
    assert.strictEqual(idle.kind, 'train');
    assert.strictEqual(idle.tip, 'train-old');
    assert.deepStrictEqual(idle.jobIds, [held.id]);
    assert.strictEqual(trainAsync.idle(), null, 'with no landing dir the pure lifecycle answer is unchanged');

    // Leave no module-level residue for the rest of the file: the claim goes, so `busyHeld` (cleared
    // only by a settling local train) can never leak into another case’s draw.
    fs.rmSync(trainClaim.claimPath(root), { force: true });
  });
});

// --- the installed copy: rule (a′) must actually reach a box ---------------------------------------

// The installed guard is a COPY: the hook a box enforces is rendered at INSTALL time,
// so rule (a′) changes nothing until that copy is refreshed — the failure observed live with rule
// (c). A runner start refreshes ONLY our own stale copy, through `runner-code.js#refreshInstalledGuard`,
// which `runnerScriptFor` calls when the runner's own start passes `refreshGuard: true`.
describe('a runner start refreshes the installed guard copy', () => {
  test('our own copy that predates rule (a′) is brought up to the current render', () => {
    const guardInstall = require('../lib/landing/guard-install');
    const runnerCode = require('../lib/landing/runner-code');
    const w = world.mkWorld();
    const common = path.join(w.repo, '.git');
    const hook = guardInstall.guardHookPath(common, guardInstall.GUARD_HOOK_NAME);
    // The refresh installs the LANDED guard (refs/heads/main's tree), so main carries it first.
    world.commitFile(w.repo, guardInstall.guardScriptRelativePath(), fs.readFileSync(guardInstall.GUARD_SCRIPT, 'utf8'), 'land the guard');

    guardInstall.installGuard(common, 'main');
    const fresh = fs.readFileSync(hook, 'utf8');
    assert.ok(fresh.includes("# (a')"), 'the source of truth carries rule (a′)');

    // The copy a box that last ran `land guard install` BEFORE this change carries: the same render with
    // the rule (a′) block cut out (its outer `  fi` closes it).
    const lines = fresh.split('\n');
    const start = lines.findIndex((line) => line.includes("# (a')"));
    const end = lines.findIndex((line, index) => index > start && line === '  fi');
    assert.ok(start >= 0 && end > start, 'the rule (a′) block is locatable');
    const stale = [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
    assert.ok(!stale.includes('claim_token=$(sed'), 'the stale copy really predates rule (a′) — its header text may still name the claim');
    fs.writeFileSync(hook, stale, { mode: 0o755 });

    runnerCode.runnerScriptFor(w.repo, require.resolve('../bin/land.js'), { refreshGuard: true });

    const refreshed = fs.readFileSync(hook, 'utf8');
    assert.notStrictEqual(refreshed, stale);
    assert.strictEqual(refreshed, fresh, 'exactly the current render, and nothing else');
    assert.ok(refreshed.includes("# (a')"), 'the runner start put rule (a′) on the box');
  });
});

// --- one verifier per tip, across REAL processes ----------------------------------------

// The unit tier may not require `child_process` (the merge-first test file says so in its own header),
// so the race lives here. It is a genuine race, not a mock: four real `node` children, each
// announced by a `ready` file and released together by a `barrier` file, each calling the REAL
// `verifierClaim.acquire` for the SAME tip. Exactly one may win. The winner then stays ALIVE for the
// round — a runner holds its claim for the whole gate — and that liveness is precisely what makes the
// losers' refusal the one a handoff successor gets. (Contrast the git compare-and-swap cases above,
// where the winner is the git CAS; here the winner is the on-disk claim.)
describe('one verifier per tip across real processes', () => {
  const { spawn } = require('node:child_process');
  const os = require('node:os');
  const verifierClaim = require('../lib/landing/verifier-claim');

  const CLAIM_MODULE = require.resolve('../lib/landing/verifier-claim');
  const TIP = 'a'.repeat(40);

  // One real acquirer. `ready`/`barrier` are files: announce, wait for the release, acquire, report one
  // word, and (if the claim was won) stay alive so this pid reads as LIVE to everybody else.
  const CHILD = [
    "const fs = require('fs');",
    'const claim = require(process.argv[1]);',
    'const [root, tip, ready, barrier, holdMs] = process.argv.slice(2);',
    "fs.writeFileSync(ready, '');",
    'while (!fs.existsSync(barrier)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);',
    'const record = claim.acquire(root, { tip });',
    "process.stdout.write(record ? 'WON ' + record.token + '\\n' : 'LOST\\n');",
    'if (record) { const until = Date.now() + Number(holdMs); while (Date.now() < until) {} }',
  ].join('\n');

  function freshRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vhand-claim-'));
  }

  // Release N real acquirers at once and collect their one-word verdicts.
  async function race(root, tip, n, holdMs) {
    const barrier = path.join(root, 'barrier');
    const kids = Array.from({ length: n }, (_, index) => {
      const ready = path.join(root, `ready-${index}`);
      const child = spawn(process.execPath, ['-e', CHILD, CLAIM_MODULE, root, tip, ready, barrier, String(holdMs)],
        { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      return { ready, done: new Promise((resolve) => { child.on('exit', () => resolve(out)); }) };
    });
    // The wait is the canonical condition poller, never a wall-clock deadline: `HANG_GUARD_MS` is the
    // integration tier's own hang guard (90% of min(budget, stall grace) = 135 s), an ATTEMPT budget at
    // `waitFor`'s 25 ms interval — ~5,400 polls, orders of magnitude more than four cold `node` boots
    // (each ~100-300 ms, so within a couple of seconds even on a loaded box) need to write `ready`.
    await waitFor(() => kids.every((kid) => fs.existsSync(kid.ready)),
      { label: 'every acquirer to come up', timeoutMs: HANG_GUARD_MS });
    fs.writeFileSync(barrier, ''); // the gun
    return Promise.all(kids.map((kid) => kid.done));
  }

  test('four real processes race for one tip: exactly one wins, every round', async () => {
    const ROUNDS = 12;
    const N = 4;
    const winners = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const root = freshRoot();
      const outputs = await race(root, TIP, N, 700);
      const won = outputs.filter((line) => line.startsWith('WON')).length;
      winners.push(won);
      assert.strictEqual(won, 1, `round ${round}: ${JSON.stringify(outputs)}`);
      fs.rmSync(root, { recursive: true, force: true });
    }
    console.log(`    ${ROUNDS} rounds x ${N} real processes — WON per round: ${JSON.stringify(winners)}`);
    assert.ok(winners.every((n) => n === 1), 'exactly one acquisition, in every round');
  });

  test('a claim whose owner is GONE frees the tip: the dead-pid rule still holds', async () => {
    const root = freshRoot();
    const [output] = await race(root, TIP, 1, 0); // wins, then exits at once
    assert.ok(output.startsWith('WON'), `the lone acquirer won (got ${JSON.stringify(output)})`);
    assert.notStrictEqual(verifierClaim.read(root).pid, process.pid, 'the record names the child, not this process');
    assert.strictEqual(verifierClaim.foreignLive(root), null, 'its owner is gone: the claim is STALE, not held');
    assert.notStrictEqual(verifierClaim.acquire(root, { tip: TIP }), null, 'so the next acquirer takes the tip');
  });
});

// --- a refused attempt materializes NOTHING ------------------------------------------

// The incident's damage came from a second `materialize` — a git worktree operation under a live gate.
// So the guard has to fire before the probe worktree is even asked for. Here a foreign live claim
// stands, and both entry points are driven with the two steps that could touch a worktree
// instrumented: `chainedPlanBase.chainNarrow` (the probe worktree) and `gate.runGate`.
describe('a refused attempt reaches no worktree step', () => {
  const gate = require('../lib/landing/gate');
  const chainedPlanBase = require('../lib/landing/chained-plan-base');
  const verifierClaim = require('../lib/landing/verifier-claim');
  const { loadTargetLandingConfig } = require('../lib/landing/config');

  test('a foreign live claim refuses the tick AND the verb before chainNarrow or runGate', async () => {
    mergeFirst.verifierReset();
    const w = world.mkWorld();
    const root = path.join(w.repo, '.git', 'landing');
    fs.mkdirSync(root, { recursive: true });
    const ctx = { cwd: w.repo, root, common: path.join(w.repo, '.git') };
    world.runOk(w.repo, ['update-ref', 'refs/landing/validated/main', w.base]);
    const moved = world.advanceTarget(w, 'other.txt', 'moved\n', 'main: the tip nobody has verified');
    assert.ok(mergeFirst.verifierNeeded(ctx), 'the tip IS due while no claim stands');

    verifierClaim.acquire(root, { tip: moved, pid: process.ppid }); // the predecessor runner, still alive
    assert.strictEqual(verifierClaim.foreignLive(root).pid, process.ppid, 'another live process holds it');

    const steps = [];
    const savedNarrow = chainedPlanBase.chainNarrow;
    const savedGate = gate.runGate;
    try {
      chainedPlanBase.chainNarrow = async (...args) => { steps.push('chainNarrow'); return savedNarrow.apply(chainedPlanBase, args); };
      gate.runGate = async (...args) => { steps.push('runGate'); return savedGate.apply(gate, args); };

      assert.strictEqual(mergeFirst.verifierTick(ctx, null), null, 'the tick refuses');
      const due = { config: loadTargetLandingConfig(ctx.cwd), target: 'main', tip: moved, validated: null, base: null };
      assert.strictEqual((await mergeFirst.verifyOnce(ctx, null, due, {})).refused, 'foreign_verifier', 'and so does the verb');
      assert.deepStrictEqual(steps, [], 'neither the probe worktree nor the gate was entered');
    } finally {
      chainedPlanBase.chainNarrow = savedNarrow;
      gate.runGate = savedGate;
      await verifierClaim.release(root, process.ppid);
    }
  });
});
