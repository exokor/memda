'use strict';
const S = require('../state');
const plintLauncher = require('../parts/01-lint-launcher');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');


// acceptance: MERGE FIRST — admission for one queued job
// without the full gate, then ONE verifier for the target's newest tip.
//
// Scratch repositories under os.tmpdir(), driven as real `bin/land.js` processes, with a scripted gate
// (the shared sentinel) and a scripted lint chain. No fixture spells the repository layout: the project
// directory comes from `failure-identity.PHASE_PROJECT` and the bin directory from `binDirName()`, so
// the same file runs unchanged in any checkout layout.
//
// The lint chain is what makes the admission path observable without a gate: the merged tree carries
// `<project>/lint/lint-chain.json` and `node <prefix><bin>/lint-parallel.js --config lint/lint-chain.json`
// records every invocation in `$LAND_SENTINEL_DIR/lints.log` and decides its exit status from
// `$LAND_SENTINEL_DIR/lint-mode` — exactly the file-coordinated style the gate sentinel uses.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.before = __split_t.before; S.after = __split_t.after; S.afterEach = __split_t.afterEach; }

// The never-block decision now acts on
// the SAME held FAIL these cases pin — it reverts a known-fast offender and writes its own `never_block`
// row beside the `verify_culprit` row. Three describes below assert today's `settleCulprit` (the fix
// forward, the culprit scan, the row shape), so they run against the pre-path (`LAND_NEVER_BLOCK=0`).
// The switch is read from the environment on every call, and `S.landEnv` (tests/helpers/landing-world.js)
// spreads `process.env` into every spawned `land.js`, so setting it here is what the child sees. Scoped to
// the describes that need it, saved and restored.
function withoutNeverBlock() {
  const saved = Object.prototype.hasOwnProperty.call(process.env, 'LAND_NEVER_BLOCK') ? process.env.LAND_NEVER_BLOCK : null;
  S.before(() => { process.env.LAND_NEVER_BLOCK = '0'; });
  S.after(() => {
    if (saved === null) delete process.env.LAND_NEVER_BLOCK;
    else process.env.LAND_NEVER_BLOCK = saved;
  });
}



{ const __split_t = require('child_process'); S.spawnSync = __split_t.spawnSync; }

S.failureIdentity = require('../../../lib/landing/failure-identity');
S.rewake = require('../../../lib/landing/rewake-watch');
{ const __split_t = require('../../../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('@memda/shared/repo-root'); S.binDirName = __split_t.binDirName; }

{ const __split_t = require('../../../tests/helpers/landing-world').createWorldRegistry(); S.mkTmp = __split_t.mkTmp; S.mkWorld = __split_t.mkWorld; S.makeBranch = __split_t.makeBranch; S.branchWith = __split_t.branchWith; S.addWorktree = __split_t.addWorktree; S.commitFile = __split_t.commitFile; S.seedJob = __split_t.seedJob; S.seedWindow = __split_t.seedWindow; S.recordProofFor = __split_t.recordProofFor; S.advanceTarget = __split_t.advanceTarget; S.releaseGates = __split_t.releaseGates; S.landAsync = __split_t.landAsync; S.landSync = __split_t.landSync; S.startLand = __split_t.startLand; S.payloadOf = __split_t.payloadOf; S.jobs = __split_t.jobs; S.jobById = __split_t.jobById; S.metricLines = __split_t.metricLines; S.gateCount = __split_t.gateCount; S.waitBatchRows = __split_t.waitBatchRows; S.gateFields = __split_t.gateFields; S.readSentinel = __split_t.readSentinel; S.runOk = __split_t.runOk; S.waitUntil = __split_t.waitUntil; S.waitTerminal = __split_t.waitTerminal; S.waitAllTerminal = __split_t.waitAllTerminal; S.waitNoRunner = __split_t.waitNoRunner; S.killChildren = __split_t.killChildren; S.cleanup = __split_t.cleanup; S.landingDir = __split_t.landingDir; S.leasePathOf = __split_t.leasePathOf; }

S.afterEach(async () => {
  await S.killChildren();
});

S.after(async () => {
  await S.cleanup();
});

// The layout, resolved — never spelled (`binDirName` walks the same bin-dir probe the runner uses).
S.CTM_DIR = S.failureIdentity.PHASE_PROJECT['ctm-lint'];
S.BIN_DIR = S.binDirName(path.join(S.__dirname, '..', 'lib', 'landing'));
S.LINT_CHAIN = path.join('lint', 'lint-chain.json');

// ================================================================================================
// a proved member with green lints advances the target with no full gate
// ================================================================================================

S.describe('merge first: admission without the full gate', () => {
  S.test('a proved tip on a moved target lands via admission, with the lint phases and no gate run', async () => {
    const world = plintLauncher.mkMergeWorld();
    const tip = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, tip, `${tip}^`);
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const wt = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const started = Date.now();
    const submit = await S.landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);
    const wall = Number(((Date.now() - started) / 1000).toFixed(3));

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.admission, 'merge_first');
    assert.strictEqual(job.reason, 'merge_first');
    assert.ok(job.proof && job.proof.tree && job.proof.planBaseTree, `the record carries the proof key: ${JSON.stringify(job.proof)}`);
    assert.strictEqual(job.proof.commit, tip);
    assert.strictEqual(plintLauncher.targetTip(world), job.train, 'the target is the train the admission built');
    assert.strictEqual(S.runOk(world.repo, ['show', 'main:count.txt']), 'one\n', 'the member’s content landed');
    assert.strictEqual(S.runOk(world.repo, ['show', 'main:other.txt']), 'moved\n', 'and it is a MERGE onto main’s tip');

    // no full gate is charged to this job — the admission runs the COMBINATION test pass instead,
    // as a synthetic run of its own (`admit-tests-<train>`, `admitTestRows`). The runner starts the
    // ONE verifier run once the train is settled, so the case waits for the run rather than for it to have
    // already happened.
    assert.deepStrictEqual(plintLauncher.jobGateRows(world, job.id), [], 'the admission ran no gate for this job');
    await S.waitUntil(() => plintLauncher.metricRows(world, 'verify').length === 1, 30000, 'the ONE verifier run');
    // the world's gate rows are the admission's own run and/or the verifier's — never a
    // member's, and never a batch's. Which of the two EXISTS depends on the switch, so the case states
    // both worlds rather than pinning one.
    for (const row of plintLauncher.gateRows(world)) {
      assert.match(row.job, /^(admit-tests-|verify-main-)/, `every gate run is a synthetic run: ${JSON.stringify(row)}`);
    }
    if (plintLauncher.admissionTestsEnabled()) {
      // The admission tested the COMBINATION on the train it admitted — the run names the train commit it
      // gated. Its PASS is a real `gate.recordVerdict` for that tree, and the verifier gates exactly that
      // tree, so the ONE run above is served from it with no second gate (`fence: advance_cached`).
      const admissionRuns = plintLauncher.admitTestRows(world);
      assert.deepStrictEqual(admissionRuns.map((row) => row.job), [`admit-tests-${job.id}`], 'the admission ran its combination test on the train it admitted');
      assert.strictEqual(admissionRuns[0].tip, job.train, 'and it gated exactly that train commit');
    } else {
      assert.deepStrictEqual(plintLauncher.admitTestRows(world), [], 'LAND_MERGE_FIRST_TESTS=0: the admission runs no test pass');
      assert.deepStrictEqual(plintLauncher.verifierRows(world).map((row) => row.job), [plintLauncher.verifierRunId(plintLauncher.targetTip(world))], 'the only gate is the ONE verifier');
    }

    // ...and the lint commands ran, on the MERGED tree (`LAND_BASE` is the train commit the worktree was
    // checked out at), through the gate's own chain spelling.
    const lints = plintLauncher.lintRows(world);
    assert.strictEqual(lints.length, 1, JSON.stringify(lints));
    assert.strictEqual(lints[0].merged, 'true');
    assert.strictEqual(lints[0].base, job.train, 'the lint ran on the train commit, not on the branch tip');
    assert.match(lints[0].cwd, new RegExp(`/land-admit-${job.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`));

    // The admission's own evidence row: which lints ran, the proof key it was admitted on, and how long
    // the admission took.
    const [admission] = plintLauncher.metricRows(world, 'admission').filter((row) => row.jobId === job.id);
    assert.ok(admission, 'one admission row');
    assert.strictEqual(admission.verdict, 'ADMITTED');
    assert.deepStrictEqual(admission.lints, ['ctm-lint']);
    assert.strictEqual(admission.proof.commit, tip);
    assert.ok(Number.isFinite(admission.seconds), `admission wall time is measured: ${admission.seconds}`);
    assert.ok(admission.seconds < 60, `admission took ${admission.seconds}s (whole submit ${wall}s)`);
  });

  S.test("' — a member WITHOUT a proof takes the existing gate-first path, one gate", async () => {
    const world = plintLauncher.mkMergeWorld();
    S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const wt = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS');
    assert.strictEqual(job.admission, undefined, 'nothing was admitted: the gate decided');
    assert.strictEqual(plintLauncher.jobGateRows(world, job.id).length, 1, 'exactly one gate for this job');
    assert.strictEqual(S.gateCount(world), 1, 'and no verifier run followed it (nothing was admitted)');
    assert.strictEqual(plintLauncher.validatedTip(world), null, 'no fence is written for a gate-first landing');
    assert.strictEqual(plintLauncher.lintRows(world).length, 0, 'the admission lint pass never ran');
  });
});

// ================================================================================================
// '' — the lint rule on the merged tree
// ================================================================================================

S.describe("'' — a lint failure on the merged tree", () => {
  S.test('a NEW lint failure ejects the member with its identity and rerun command, and does not land', async () => {
    const world = plintLauncher.mkMergeWorld();
    world.lintMode('fail-new');
    const tip = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, tip, `${tip}^`);
    const moved = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const wt = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    // (c): the member is HELD `gate_failed` in place (it keeps `queued` and its position); the
    // attribution that named it — and the wake paragraph below — ride on the hold's record.
    assert.strictEqual(job.state, 'queued', JSON.stringify(job));
    assert.strictEqual(job.hold.reason, 'gate_failed');
    assert.strictEqual(job.hold.by, 'attribution');
    assert.strictEqual(job.verdict, null, 'a hold names no verdict — the gate judged the train, not this member');
    // The gate's own spelling, reached FROM the project directory: one `../` per level of depth, so the
    // same expectation holds where the project sits at the root (the export moves it one level deeper).
    const cmd = `node ${'../'.repeat(S.CTM_DIR.split('/').length)}${S.BIN_DIR}/lint-parallel.js --config ${S.LINT_CHAIN.split(path.sep).join('/')}`;
    assert.deepStrictEqual(job.attributed.failingFiles, [cmd], 'the identity is the lint command');
    assert.deepStrictEqual(job.hold.failing, [cmd], 'the hold names the same identity list');
    assert.match(job.attributed.wake, /Re-run it: /);
    assert.ok(job.attributed.wake.includes(`cd ${S.CTM_DIR} && ${cmd}`), job.attributed.wake);
    assert.strictEqual(plintLauncher.targetTip(world), moved, 'the target did not move');
    assert.deepStrictEqual(plintLauncher.jobGateRows(world, job.id), [], 'the eject cost no gate run');
    assert.deepStrictEqual(plintLauncher.lintRows(world).map((row) => row.merged), ['true', 'false'], 'the merged tree, then the base check');

    // The record reaching `failed` is not a promise that the runner has flushed its metric line: wait for
    // the row rather than race the write (an observed flake, `reading 'verdict'`).
    const [admission] = await S.waitUntil(() => {
      const rows = plintLauncher.metricRows(world, 'admission').filter((row) => row.jobId === job.id);
      return rows.length ? rows : null;
    }, 30000, 'the admission metric row');
    assert.strictEqual(admission.verdict, 'EJECTED');
    assert.strictEqual(admission.reason, 'lint_new');
  });

  S.test('a lint main is ALREADY red on does not block admission', async () => {
    const world = plintLauncher.mkMergeWorld();
    world.lintMode('fail-base');
    const tip = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, tip, `${tip}^`);
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const wt = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.admission, 'merge_first');
    assert.deepStrictEqual(plintLauncher.jobGateRows(world, job.id), []);
    assert.deepStrictEqual(plintLauncher.lintRows(world).map((row) => row.merged), ['true', 'false'], 'the base check ran and reproduced it');
  });
});

// ================================================================================================
// The switch — `admission: 'gate-first'` and `LAND_MERGE_FIRST=0`
// ================================================================================================

S.describe('the switch back to gate-first', () => {
  S.test("landing.admission 'gate-first' restores today's behaviour for the same proved member", async () => {
    const world = plintLauncher.mkMergeWorld({ admission: 'gate-first' });
    const tip = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, tip, `${tip}^`);
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const wt = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS');
    assert.strictEqual(job.admission, undefined);
    assert.strictEqual(plintLauncher.jobGateRows(world, job.id).length, 1, 'the gate ran for the job, as before');
    assert.strictEqual(plintLauncher.metricRows(world, 'admission').length, 0, 'no admission was attempted');
  });

  S.test('LAND_MERGE_FIRST=0 restores it for one runner start', async () => {
    const world = plintLauncher.mkMergeWorld();
    const tip = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, tip, `${tip}^`);
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const wt = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt, ['submit', '--json'], { LAND_MERGE_FIRST: '0' });
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS');
    assert.strictEqual(job.admission, undefined);
    assert.strictEqual(plintLauncher.jobGateRows(world, job.id).length, 1, 'the env kill switch is the source default off');
    assert.strictEqual(plintLauncher.metricRows(world, 'admission').length, 0);
  });
});

// ================================================================================================
// six admissions, ONE verifier, newest tip
// ================================================================================================

S.describe('the verifier is not on the admissions’ critical path', () => {
  S.test('six members advance the target while the ONE verifier run is held, then it verifies the newest tip', async () => {
    const world = plintLauncher.mkMergeWorld({ batch: { max: 8, waitSeconds: 0 } });
    S.seedWindow(world, 8);
    const members = [];
    for (let index = 1; index <= 6; index += 1) {
      const tip = S.branchWith(world.repo, `b${index}`, `m${index}.txt`, `${index}\n`);
      S.recordProofFor(world, tip, `${tip}^`);
      members.push(S.seedJob(world, { branch: `b${index}`, tip, atMs: Date.now() - 60000 + index }).id);
    }
    // The target moves AFTER the proofs were recorded: every member's train is then a MERGE onto a tip
    // its own commit gate never saw, which is the case admission exists for.
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    // The gate is HELD: the verifier's run blocks on the sentinel's release counter, so the six
    // admissions below complete while a verifier run is in flight.
    fs.writeFileSync(path.join(world.sentinelDir, 'hold'), '');

    // note: this case is about the VERIFIER, so its world runs the GOLDEN admission
    // (`LAND_MERGE_FIRST_TESTS=0`, the lint-only path) — this comment is the one the sibling verifier
    // cases refer to.
    // admission RUNS the landing gate on the train it lands, and a PASS there is a real
    // `gate.recordVerdict` for that train's tree; the verifier is due on the target's NEWEST tip, which
    // after a merge-first landing IS that train, so `verifierNeeded` finds the cached PASS and
    // `acceptCachedPass` advances the fence with NO gate run (observed: `fence: 'advance_cached'`). A
    // world whose gate HOLDS would then never hold anything and this case would time out. The flag
    // switches ONLY the admission's own test pass off: the six members are still admitted merge-first.
    //
    // note: this case is about the VERIFIER, not about batching — it needs six ADMISSIONS
    // (six target moves) while the held gate is in flight, so it pins the pre-one-member-at-a-time
    // admission (`LAND_ADMIT_BATCH=0`). With the batch default on, the same six members are one train
    // and one CAS; own covers that shape.
    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_ADMIT_BATCH: '0', LAND_MERGE_FIRST_TESTS: '0' });
    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 6, 'every member reached a terminal state');
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.admission, 'merge_first', job.id);
    }
    assert.strictEqual(new Set(all.map((job) => job.train)).size, 6, 'six admissions, six different trains');
    // The whole point of the target advanced six times with the gate still held — the ONE
    // verifier run is the only gate in the world, and it was never awaited by any admission. The run is
    // started once the train is settled, so wait for its LOG ROW (the last thing the sentinel writes)
    // rather than its counter, which it publishes one step earlier.
    await S.waitUntil(() => plintLauncher.gateRows(world).length === 1, 30000, 'the ONE held verifier run to start');
    assert.strictEqual(S.gateCount(world), 1, 'exactly one gate run so far — the held verifier');
    const held = plintLauncher.gateRows(world);
    assert.deepStrictEqual(held.map((row) => row.job), [plintLauncher.verifierRunId(plintLauncher.targetTip(world))]);
    assert.strictEqual(held[0].tip, plintLauncher.targetTip(world), 'it gates the NEWEST tip, never an intermediate one');
    assert.strictEqual(plintLauncher.validatedTip(world), null, 'the held run has advanced nothing yet');

    S.releaseGates(world);
    const exit = await runner.done;
    assert.strictEqual(exit.code, 0, exit.err);

    // ONCE, on the NEWEST tip: the six admissions are covered by one run, the intermediate tips skipped.
    assert.strictEqual(S.gateCount(world), 1, 'still exactly one verifier run after the release');
    const newest = plintLauncher.targetTip(world);
    assert.strictEqual(plintLauncher.validatedTip(world), newest, 'refs/landing/validated/main is the tip the verifier gated');
    assert.ok(new Set(all.map((job) => job.train)).has(newest), 'and that tip is an admitted train');
    const rows = plintLauncher.metricRows(world, 'verify');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'PASS');
    assert.strictEqual(rows[0].tip, newest);
    assert.ok(Number.isFinite(rows[0].seconds), 'the verifier measures its own run');
    assert.deepStrictEqual(rows[0].admitted.slice().sort(), members.slice().sort(), 'the row names every job the run covered');
  });
});

// ================================================================================================
// fix — ONE runner, ONE verifier: the lease is held while a run is in flight
// ================================================================================================

// The invariant this pins: the lease is held for as long as a run is in flight. Releasing it the
// moment the queue looks empty — while the runner's own verifier run is still in flight — would let
// the next `land submit` start a SECOND runner and run the same directory and the same log again.
S.describe('an empty queue does not release the lease while the verifier is in flight', () => {
  S.test('the runner waits, keeps the lease, and takes a job submitted meanwhile in the SAME process', async () => {
    const world = plintLauncher.mkMergeWorld();
    const first = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, first, `${first}^`);
    // The target moves after the proof, so this member is admitted (no full gate) and the ONE verifier
    // is then due on the new tip.
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    // The verifier's gate is HELD for the whole case: the run is in flight, and it is the runner — not
    // the gate — that has to keep the lease while it works.
    fs.writeFileSync(path.join(world.sentinelDir, 'hold'), '');
    // The job is enqueued BEFORE the runner starts, so the runner's first take finds it (a runner that
    // starts on an empty queue is a different case: it has nothing to wait for and legitimately exits).
    S.seedJob(world, { branch: 'b1', tip: first });

    // `run` without `--once`: a long-lived runner, which is the process that must hold the lease.
    // `LAND_TARGET_DIRTY_POLL_MS` is the runner's own wait poll (default 30 s) — its test seam, so this
    // case observes the loop's decision in milliseconds instead of half a minute.
    // `LAND_MERGE_FIRST_TESTS=0` for the reason spelled out in own comment —
    // this case is about the VERIFIER (it must be the run in flight), and with pass on, the
    // admission's own PASS is the verdict `verifierNeeded` serves the newest tip from, so no verifier run
    // would ever be in flight. The admission itself is unchanged: still merge-first, still one CAS.
    const runner = S.startLand(world, world.repo, ['run'], { LAND_TARGET_DIRTY_POLL_MS: '100', LAND_MERGE_FIRST_TESTS: '0' });
    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 1, 'the seeded member reached a terminal state');
    assert.strictEqual(all[0].state, 'landed', JSON.stringify(all[0]));
    assert.strictEqual(all[0].admission, 'merge_first');

    // The verifier run is now in flight on the newest tip and the queue is EMPTY.
    await S.waitUntil(() => plintLauncher.gateRows(world).length === 1, 30000, 'the held verifier run to start');
    const newest = plintLauncher.targetTip(world);
    const heldRows = plintLauncher.gateRows(world);
    assert.deepStrictEqual(heldRows.map((row) => row.job), [plintLauncher.verifierRunId(newest)],
      'the run is identified by target AND tip, so two runs can never share a dir or a log');
    assert.strictEqual(heldRows[0].tip, newest);

    // A causal barrier on the new behaviour: the runner has looked at the empty queue, decided to stay,
    // and said so once. Nothing else can release the lease before this line.
    await S.waitUntil(() => runner.sink.err.includes('idle: waiting for the verifier on'), 30000,
      'the runner to hold for the verifier');
    const lease = JSON.parse(fs.readFileSync(S.leasePathOf(world), 'utf8'));
    assert.strictEqual(lease.pid, runner.child.pid, 'the lease still names the runner that is waiting');

    // A job submitted while the run is in flight joins the SAME runner: the submit sees a live lease, so
    // it starts no second process — which is exactly what the bug did.
    const second = S.branchWith(world.repo, 'b2', 'b2.txt', 'two\n');
    S.recordProofFor(world, second, `${second}^`);
    S.advanceTarget(world, 'other2.txt', 'moved again\n', 'main: a third party landed again');
    const wt2 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');
    const submit2 = await S.landAsync(world, wt2, ['submit', '--json']);
    assert.strictEqual(submit2.code, 0, submit2.err);
    assert.strictEqual(S.payloadOf(submit2).runner, 'other', 'a live runner was found: no second process');
    const job2 = await S.waitTerminal(world, S.payloadOf(submit2).jobId);
    assert.strictEqual(job2.state, 'landed', JSON.stringify(job2));
    assert.strictEqual(job2.runnerPid, runner.child.pid, 'the waiting runner took the job itself');
    assert.strictEqual(S.gateCount(world), 1, 'and the admission ran no gate: the held verifier is still the only one');

    // Let the verifier settle: the runner gives the lease up and exits on its own, and the fence is the
    // tip a run actually GATED, never "whatever main is now". Whether it also started the catch-up
    // run for the tip job2's admission produced before it exited is timing, not contract — a fence left
    // behind is caught up by the next runner start — so the assertion is that the fence is the newest tip
    // the gate ran on.
    S.releaseGates(world);
    const exit = await runner.done;
    assert.strictEqual(exit.code, 0, exit.err);
    await S.waitNoRunner(world);
    const gated = [...new Set(plintLauncher.gateRows(world).map((row) => row.tip))];
    assert.ok(gated.includes(heldRows[0].tip), 'the held run gated a tip of this target');
    assert.strictEqual(plintLauncher.validatedTip(world), gated[gated.length - 1], 'the fence is the newest tip the gate ran on');
  });
});

// ================================================================================================
// a FAILing verifier records identities and leaves the fence where it was
// ================================================================================================

S.describe('a verifier FAIL is recorded, never a fence move', () => {
  S.test('the FAIL row carries identities, the fence stays put, and the next admitted tip runs again', async () => {
    const world = plintLauncher.mkMergeWorld({ gateRun: `/bin/sh ${plintLauncher.failingGate()}` });
    const first = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, first, `${first}^`);
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    // fix: the runner now holds its lease until its verifier has settled, so its own
    // wait poll is what decides how long this case takes. `LAND_TARGET_DIRTY_POLL_MS` is that poll's test
    // seam (default 30 s) and reaches the DETACHED runner through the submit's environment.
    // `LAND_MERGE_FIRST_TESTS=0` — this case is about the verifier's FAIL row, and with
    // on the admission's own gate PASS is the verdict the newest tip is served from (comment).
    const submit1 = await S.landAsync(world, wt1, ['submit', '--json'], { LAND_TARGET_DIRTY_POLL_MS: '100', LAND_MERGE_FIRST_TESTS: '0' });
    assert.strictEqual(submit1.code, 0, submit1.err);
    const job1 = await S.waitTerminal(world, S.payloadOf(submit1).jobId);
    assert.strictEqual(job1.state, 'landed', JSON.stringify(job1));
    assert.strictEqual(job1.admission, 'merge_first', 'the FAILing gate is not on the admission’s path');

    const firstRows = await S.waitUntil(() => {
      const rows = plintLauncher.metricRows(world, 'verify');
      return rows.length ? rows : null;
    }, 30000, 'the verifier’s FAIL row');
    assert.strictEqual(firstRows.length, 1, JSON.stringify(firstRows));
    assert.strictEqual(firstRows[0].verdict, 'FAIL');
    assert.strictEqual(firstRows[0].tip, plintLauncher.targetTip(world));
    assert.ok(firstRows[0].identities.length >= 1, `the row carries the gate’s identity: ${JSON.stringify(firstRows[0].identities)}`);
    assert.match(firstRows[0].identities[0], /phase/);
    assert.strictEqual(plintLauncher.validatedTip(world), null, 'a FAIL never advances the fence');

    // The next admitted tip: a NEW branch off the tip the first admission produced, the target moved
    // once more, and a fresh runner process — so a fresh verifier run on the new newest tip. The lease
    // barrier is what makes "a fresh runner process" true (fix): a runner that is still
    // in its verifier wait would take this job itself and gate the tip main has BEFORE the admission.
    await S.waitNoRunner(world);
    const second = S.branchWith(world.repo, 'b2', 'b2.txt', 'two\n');
    S.recordProofFor(world, second, `${second}^`);
    S.advanceTarget(world, 'other2.txt', 'moved again\n', 'main: a third party landed again');
    const wt2 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');
    const submit2 = await S.landAsync(world, wt2, ['submit', '--json'], { LAND_TARGET_DIRTY_POLL_MS: '100', LAND_MERGE_FIRST_TESTS: '0' });
    assert.strictEqual(submit2.code, 0, submit2.err);
    const job2 = await S.waitTerminal(world, S.payloadOf(submit2).jobId);
    assert.strictEqual(job2.state, 'landed', JSON.stringify(job2));
    assert.strictEqual(job2.admission, 'merge_first');
    assert.notStrictEqual(job2.train, job1.train);

    const rows = await S.waitUntil(() => {
      const all = plintLauncher.metricRows(world, 'verify');
      return all.length >= 2 ? all : null;
    }, 30000, 'the second verifier run');
    assert.strictEqual(rows.length, 2, 'one run per newest tip');
    assert.strictEqual(rows[1].verdict, 'FAIL');
    assert.strictEqual(rows[1].tip, plintLauncher.targetTip(world), 'the second run gates the NEW tip');
    assert.strictEqual(S.gateCount(world), 2, 'and it is a real gate run');
    assert.strictEqual(plintLauncher.validatedTip(world), null, 'still nothing verified by a FAILing gate');
    // fix: two runs on two tips never share a log (`landing/logs/<id>.log`), so a reader can tell
    // which run's evidence it is holding even when both are in flight.
    const logs = fs.readdirSync(path.join(S.landingDir(world), 'logs'))
      .filter((name) => /^verify-main-[0-9a-f]{12}\.log$/.test(name)).sort();
    assert.deepStrictEqual(logs, [firstRows[0].tip, rows[1].tip].map((tip) => `${plintLauncher.verifierRunId(tip)}.log`).sort());
    // A causal barrier, not a delay: once the runner has released the lease nothing in this
    // world can tick again, so "no third run" is a statement about the state, not a race won by waiting.
    await S.waitNoRunner(world);
    assert.strictEqual(plintLauncher.metricRows(world, 'verify').length, 2, 'no third run for a tip already attempted');
    assert.strictEqual(S.gateCount(world), 2, 'and no third gate');
    assert.strictEqual(S.jobs(world).filter((job) => job.state === 'landed').length, 2);
    assert.strictEqual(S.jobById(world, job2.id).state, 'landed');
  });
});

// The project's OWN runner directory, derived rather than spelled: `train.launcherFor` runs a CTM test
// file as `node bin/run-test-suite.js <file>` from inside the project, and the export moves that file
// with the project it belongs to (`packages/ctm/bin/` -> `packages/ctm/bin/`).
S.CTM_BIN = path.relative(path.join(S.__dirname, '..'), path.dirname(S.__require.resolve('../bin/run-test-suite.js')));

S.describe('the culprit over the LANDED commits', () => {
  withoutNeverBlock();
  S.test('six admissions: the member that added the failing test is named in three runs, and nothing is reverted', async () => {
    const world = plintLauncher.mkMergeWorld({ batch: { max: 8, waitSeconds: 0 }, gateRun: `/bin/sh ${plintLauncher.identityGate()}` });
    plintLauncher.commitToyTest(world);
    S.seedWindow(world, 8);
    for (let index = 1; index <= 6; index += 1) {
      const files = { [`m${index}.txt`]: `${index}\n` };
      // b3 is the culprit: it adds the marker the toy launcher keys its failure on.
      if (index === 3) files[`${S.CTM_DIR}/tests/broken.marker`] = 'broken\n';
      const tip = S.makeBranch(world.repo, `b${index}`, files, `b${index}: member ${index}`);
      S.recordProofFor(world, tip, `${tip}^`);
      S.seedJob(world, { branch: `b${index}`, tip, atMs: Date.now() - 60000 + index });
    }
    // The target moves AFTER the proofs: six admissions, six landed commits, one after another.
    const base = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    // V: the last VALIDATED tip is the tip those six admissions grew from — so the scan's chain is
    // exactly those six commits, and the base is a commit main was still green at.
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', base]);

    // note: the scan below reads main's first-parent chain and maps each commit back to the job
    // that landed it (`job.train`), so it needs six SEPARATE landings — the pre-admission, pinned
    // here. With the batch default on those six are ONE train whose members share one `train` commit.
    // `LAND_MERGE_FIRST_TESTS=0` — the scan is TRIGGERED by the verifier's FAIL, and
    // with pass on the newest tip is served from the verdict the admission just recorded, so no
    // verifier run (and so no scan) happens at all. See comment.
    // Verifier tip rerun: pinned OFF — this gate fails on every run while its launcher passes,
    // so a tip rerun would clear it as a flake; this case is about the culprit scan alone.
    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_ADMIT_BATCH: '0', LAND_MERGE_FIRST_TESTS: '0', LAND_VERIFIER_TIP_RERUN: '0' });
    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 6, 'six members reached a terminal state');
    for (const job of all) assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
    const exit = await runner.done;
    assert.strictEqual(exit.code, 0, exit.err);

    const newest = plintLauncher.targetTip(world);
    const chain = S.runOk(world.repo, ['rev-list', '--first-parent', '--reverse', `${base}..${newest}`]).trim().split('\n');
    assert.strictEqual(chain.length, 6, `six landed commits: ${chain.join(' ')}`);

    const rows = await S.waitUntil(() => {
      const found = plintLauncher.metricRows(world, 'verify_culprit');
      return found.length ? found : null;
    }, 30000, 'the post-merge culprit row');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    const [found] = rows;
    assert.strictEqual(found.reason, 'found');
    assert.strictEqual(found.commit, chain[2], 'the third landed commit introduced it');
    assert.strictEqual(found.runs, 3, 'binary search over six: ⌈log₂(6-1)⌉ = 3 probes');
    assert.match(found.identity, /toy\.test\.js$/);
    assert.strictEqual(found.verifierTip, newest, 'the scan is about the tip the verifier failed on');

    // The blamed job is still `landed` (fix forward, never revert) and carries the VERDICT — the
    // evidence, never a wake.
    const blamed = S.jobs(world).find((job) => job.train === found.commit);
    assert.ok(blamed, 'the culprit commit belongs to a queued job');
    assert.strictEqual(blamed.branch, 'b3');
    assert.strictEqual(blamed.state, 'landed', 'nothing is reverted');
    assert.strictEqual(found.jobId, blamed.id);
    const post = blamed.postMergeCulprit;
    assert.ok(post, JSON.stringify(blamed));
    assert.strictEqual(post.verifierTip, newest);
    assert.match(post.rerun, /run-test-suite\.js/, post.rerun);
    assert.strictEqual(post.wake, undefined, 'no wake text is written on the record');
    assert.deepStrictEqual(post.identities, [post.identity], 'the identity list is the evidence');
    // the record is EVIDENCE (`land status` / `land inspect`), never a notice — the job's own
    // reader prints only the landed sentence.
    const printed = S.rewake.outcomeText(S.jobById(world, blamed.id), { target: 'main' });
    assert.doesNotMatch(printed, /broke|Fix forward|toy\.test\.js/, printed);
    // And every other landed member carries nothing at all: the verdict is on the culprit only.
    for (const job of S.jobs(world)) {
      if (job.id === blamed.id) continue;
      assert.strictEqual(job.postMergeCulprit, undefined, `${job.id}: no verdict on a non-culprit`);
    }

    // Cost: ONE base classification plus the three probes — never one run per member.
    assert.strictEqual(plintLauncher.testRuns(world).length, 4, JSON.stringify(plintLauncher.testRuns(world)));
    // main is exactly where the six admissions left it: the scan built prefix trees and moved nothing.
    assert.strictEqual(plintLauncher.targetTip(world), newest, 'the scan did not move main');
    assert.strictEqual(plintLauncher.validatedTip(world), base, 'a FAIL never advances the fence');
    assert.deepStrictEqual(plintLauncher.metricRows(world, 'verify').map((row) => row.verdict), ['FAIL']);
  });

  S.test('an identity that is already red at V never triggers a scan — the fence advances instead', async () => {
    const world = plintLauncher.mkMergeWorld({ batch: { max: 8, waitSeconds: 0 }, gateRun: `/bin/sh ${plintLauncher.identityGate()}` });
    plintLauncher.commitToyTest(world);
    // main itself is red on this identity BEFORE the admissions: the marker is committed on main, so V
    // reproduces it and it is main's debt, not a landed member's (read backwards).
    fs.writeFileSync(path.join(world.repo, `${S.CTM_DIR}/tests/broken.marker`), 'broken\n');
    S.runOk(world.repo, ['add', '-A']);
    S.runOk(world.repo, ['commit', '-qm', 'main: already red on the toy test']);
    S.seedWindow(world, 8);
    for (let index = 1; index <= 2; index += 1) {
      const tip = S.branchWith(world.repo, `b${index}`, `m${index}.txt`, `${index}\n`);
      S.recordProofFor(world, tip, `${tip}^`);
      S.seedJob(world, { branch: `b${index}`, tip, atMs: Date.now() - 60000 + index });
    }
    const base = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', base]);

    // `LAND_MERGE_FIRST_TESTS=0` — the run under test is the VERIFIER's (its FAIL
    // decides the fence), and with pass on the newest tip is served from the verdict the admission
    // recorded, so the verifier never runs. See comment.
    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_MERGE_FIRST_TESTS: '0' });
    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 2, 'two members landed');
    const exit = await runner.done;
    assert.strictEqual(exit.code, 0, exit.err);

    // supersedes "a FAIL never advances the fence" for exactly this input: every
    // identity the gate named already fails at V, so the fence moves onto the tip the gate DID see —
    // and there is nothing to narrow down, so no scan row exists at all (the old case asserted one,
    // reason `no_new_identity`; the row is now absent because the decision is taken before the scan).
    const newest = plintLauncher.targetTip(world);
    const rows = await S.waitUntil(() => {
      const found = plintLauncher.metricRows(world, 'verify');
      return found.length ? found : null;
    }, 30000, 'the verifier row');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].fence, 'advance_no_new', JSON.stringify(rows[0]));
    assert.strictEqual(rows[0].advanced, true);
    assert.ok(rows[0].identities.length >= 1, 'the red main carries is still named on the row');
    assert.strictEqual(plintLauncher.validatedTip(world), newest, 'the fence advanced onto the tip the gate gated');
    await S.waitNoRunner(world);
    // Quarantine first: nothing new, so nobody is blamed -- but the red main carries is
    // quarantined, so the ONE culprit row is the debt settle's quarantine, with no culprit job.
    const culpritRows = plintLauncher.metricRows(world, 'verify_culprit');
    assert.strictEqual(culpritRows.length, 1, JSON.stringify(culpritRows));
    assert.strictEqual(plintLauncher.debtQuarantineRows(world).length, 1, `nothing new, so nothing to blame: ${JSON.stringify(culpritRows)}`);
    // No cost beyond the ONE base classification the decision itself needed.
    assert.strictEqual(plintLauncher.testRuns(world).length, 1, JSON.stringify(plintLauncher.testRuns(world)));
    for (const job of S.jobs(world)) assert.strictEqual(job.postMergeCulprit, undefined, job.id);
  });
});

S.describe('the validated push fence', () => {
  S.test('a tip ahead of validated is refused (unvalidated_tip) and origin holds the validated tip instead', async () => {
    const world = plintLauncher.mkPublishWorld();
    const validated = S.commitFile(world.repo, 'one.txt', 'one\n', 'main: one');
    const ahead = S.commitFile(world.repo, 'two.txt', 'two\n', 'main: two');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', validated]);

    const result = await S.landAsync(world, world.repo, ['sync', '--json']);
    assert.strictEqual(result.code, 0, result.err);
    const payload = S.payloadOf(result);
    assert.strictEqual(payload.error.code, 'unvalidated_tip', JSON.stringify(payload));
    assert.strictEqual(payload.error.refused, ahead, 'the refused tip is main’s own');
    assert.strictEqual(payload.error.validated, validated);
    assert.strictEqual(payload.verdict, 'pushed');
    assert.strictEqual(plintLauncher.originTip(world), validated, 'origin holds the validated tip, never the unvalidated one');
    assert.notStrictEqual(plintLauncher.originTip(world), ahead);
  });

  S.test('a tip AT the fence is pushed as today', async () => {
    const world = plintLauncher.mkPublishWorld();
    const validated = S.commitFile(world.repo, 'one.txt', 'one\n', 'main: one');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', validated]);

    const result = await S.landAsync(world, world.repo, ['sync', '--json']);
    assert.strictEqual(result.code, 0, result.err);
    const payload = S.payloadOf(result);
    assert.strictEqual(payload.error, undefined, JSON.stringify(payload));
    assert.strictEqual(payload.verdict, 'pushed');
    assert.strictEqual(plintLauncher.originTip(world), validated);
  });

  S.test('LAND_VALIDATED_FENCE=0 pushes main as today', async () => {
    const world = plintLauncher.mkPublishWorld();
    const validated = S.commitFile(world.repo, 'one.txt', 'one\n', 'main: one');
    const ahead = S.commitFile(world.repo, 'two.txt', 'two\n', 'main: two');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', validated]);

    const result = await S.landAsync(world, world.repo, ['sync', '--json'], { LAND_VALIDATED_FENCE: '0' });
    assert.strictEqual(result.code, 0, result.err);
    const payload = S.payloadOf(result);
    assert.strictEqual(payload.error, undefined, JSON.stringify(payload));
    assert.strictEqual(plintLauncher.originTip(world), ahead, 'the fence is off: main is published as before');
  });

  S.test("admission 'gate-first' turns the fence off too — every tip was verified before it landed", async () => {
    const world = plintLauncher.mkPublishWorld({ admission: 'gate-first' });
    const validated = S.commitFile(world.repo, 'one.txt', 'one\n', 'main: one');
    const ahead = S.commitFile(world.repo, 'two.txt', 'two\n', 'main: two');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', validated]);

    const result = await S.landAsync(world, world.repo, ['sync', '--json']);
    assert.strictEqual(result.code, 0, result.err);
    const payload = S.payloadOf(result);
    assert.strictEqual(payload.error, undefined, JSON.stringify(payload));
    assert.strictEqual(plintLauncher.originTip(world), ahead);
  });

  S.test('land status names the fence and how far behind main it is', async () => {
    const world = plintLauncher.mkPublishWorld();
    const validated = S.commitFile(world.repo, 'one.txt', 'one\n', 'main: one');
    S.commitFile(world.repo, 'two.txt', 'two\n', 'main: two');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', validated]);

    const status = S.landSync(world, world.repo, ['status']);
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`^validated: ${validated.slice(0, 12)} \\(1 commit\\(s\\) behind main\\)$`, 'm'), status.stdout);
    const json = S.payloadOf(S.landSync(world, world.repo, ['status', '--json']));
    assert.strictEqual(json.validated.sha, validated);
    assert.strictEqual(json.validated.behind, 1);
  });
});

S.identityKey = (kind, phase, key) => S.failureIdentity.identityKey({ kind, phase: phase || '', key });
// `kind\0phase\0key` (failure-identity) — a test identity's key is the repo-relative file the parser
// named, a `phase` identity's is the failing phase itself. `identityKey` is the writer's own spelling of
// the same string, kept beside these readers so the two can never drift.
S.parseIdentity = (key) => {
  const [kind, phase, name] = String(key).split('\u0000');
  return { kind, phase, name };
};
S.testFiles = (keys) => keys.map(S.parseIdentity).filter((entry) => entry.kind === 'test').map((entry) => entry.name);
S.phases = (keys) => keys.map(S.parseIdentity).filter((entry) => entry.kind === 'phase').map((entry) => entry.name);

// The measured contamination: a run on a tip appends to `landing/logs/verify-main-<tip12>.log`, and a
// FAIL advances no fence — so the NEXT run in a fresh process gates the SAME tip, reads the same file,
// and (before) parsed the whole of it. Three runs on one tip: FAIL naming tests/first.test.js,
// FAIL naming tests/second.test.js, then a PASS — each one's row must carry only its own identities.
S.describe('a verifier run reads only its own log bytes', () => {
  withoutNeverBlock();
  S.test('an earlier run’s FAIL block never becomes this run’s evidence, and the later PASS is clean', async () => {
    const gate = plintLauncher.scriptedGate();
    const world = plintLauncher.mkMergeWorld({ gateRun: `/bin/sh ${gate.file}` });
    // The scripted launcher (`commitToyTest`) is what the base classification reruns: it PASSes unless
    // the tree carries `tests/broken.marker`, so a file this run named is NEW, never base-red.
    plintLauncher.commitToyTest(world);
    // main moves ONCE and the fence is left at the commit before it, so the verifier is due on that tip
    // with no admission at all — the "a fence a previous runner left behind is still caught up" path.
    const fence = S.runOk(world.repo, ['rev-parse', 'main']).trim();
    const tip = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', fence]);
    const logFile = path.join(S.landingDir(world), 'logs', `${plintLauncher.verifierRunId(tip)}.log`);

    // ---- run 1: FAIL, naming tests/first.test.js --------------------------------------------------
    gate.write(plintLauncher.failBlock('memda-lint', 'tests/first.test.js'));
    const first = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await first.done).code, 0, first.sink.err);
    const [row1] = await S.waitUntil(() => {
      const rows = plintLauncher.metricRows(world, 'verify');
      return rows.length === 1 ? rows : null;
    }, 30000, 'the first verifier row');
    assert.strictEqual(row1.verdict, 'FAIL');
    assert.strictEqual(row1.tip, tip);
    assert.strictEqual(row1.identities.length, 2, JSON.stringify(row1.identities));
    assert.deepStrictEqual(S.testFiles(row1.identities), [`${S.CTM_DIR}/tests/first.test.js`]);
    assert.deepStrictEqual(S.phases(row1.identities), ['memda-lint']);
    assert.ok(fs.readFileSync(logFile, 'utf8').includes('tests/first.test.js'), 'the run appended to its own tip’s log');

    // ---- run 2: the SAME tip (a FAIL advanced nothing), a different FAIL block --------------------
    gate.write(plintLauncher.failBlock('ctm-lint', 'tests/second.test.js'));
    const second = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await second.done).code, 0, second.sink.err);
    const rows = await S.waitUntil(() => {
      const all = plintLauncher.metricRows(world, 'verify');
      return all.length === 2 ? all : null;
    }, 30000, 'the second verifier row');
    const row2 = rows[1];
    assert.strictEqual(row2.tip, tip, 'a FAIL moved the fence nowhere, so the same tip is gated again');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes('tests/first.test.js'),
      'the earlier run’s FAIL block is STILL in this run’s log file — the offset is the only thing keeping it out of the row');
    // only this run’s identities.
    assert.strictEqual(row2.identities.length, 2, `an earlier run’s identity reached the row: ${JSON.stringify(row2.identities)}`);
    assert.deepStrictEqual(S.testFiles(row2.identities), [`${S.CTM_DIR}/tests/second.test.js`]);
    assert.deepStrictEqual(S.phases(row2.identities), ['ctm-lint']);

    // `settleCulprit` is handed this run’s text too — the row it writes names only this run.
    const culpritRows = await S.waitUntil(() => {
      const found = plintLauncher.metricRows(world, 'verify_culprit');
      return found.length === 2 ? found : null;
    }, 30000, 'the second culprit row');
    const culprit = culpritRows[1];
    assert.deepStrictEqual(culprit.identities, [S.identityKey('test', '', `${S.CTM_DIR}/tests/second.test.js`)],
      `the culprit row must name this run’s identity and nothing an earlier run printed: ${JSON.stringify(culprit.identities)}`);

    // ---- run 3: the same tip again, and THIS run’s gate PASSes ------------------------------------
    gate.write(['exit 0']);
    const third = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await third.done).code, 0, third.sink.err);
    const all = await S.waitUntil(() => {
      const found = plintLauncher.metricRows(world, 'verify');
      return found.length === 3 ? found : null;
    }, 30000, 'the third verifier row');
    assert.strictEqual(all[2].verdict, 'PASS', JSON.stringify(all[2]));
    // The PASS branch records no identities field at all — an empty identity set either way, and the
    // point of the case: the two FAIL blocks below are still in the file this run read.
    assert.deepStrictEqual(all[2].identities ?? [], []);
    assert.strictEqual(plintLauncher.validatedTip(world), tip, 'the PASS advances the fence to the tip it gated');
    const logText = fs.readFileSync(logFile, 'utf8');
    for (const file of ['tests/first.test.js', 'tests/second.test.js']) {
      assert.ok(logText.includes(file), `the earlier FAIL block naming ${file} is still in the run’s log`);
    }
  });
});

S.describe('the fence follows no new failures', () => {
  withoutNeverBlock();
  S.test('a FAIL whose identities are ALL base-red at V advances the fence, and says so', async () => {
    const { world, fence, tip } = plintLauncher.redMainWorld();
    assert.notStrictEqual(fence, tip, 'the fence is behind the tip the run will gate');

    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);

    const [row] = await plintLauncher.verifyRows(world);
    assert.strictEqual(row.verdict, 'FAIL');
    assert.strictEqual(row.fence, 'advance_no_new');
    assert.strictEqual(row.tip, tip);
    assert.strictEqual(row.previous, fence);
    assert.strictEqual(row.advanced, true);
    assert.ok(row.identities.length >= 1, `the debt main carries is named on the row: ${JSON.stringify(row.identities)}`);
    // + quarantine first: V advanced onto the tip the gate gated, then onto the
    // quarantine the debt settle landed on top of it; no new identity, so no scan and nobody blamed.
    assert.strictEqual(plintLauncher.validatedTip(world), plintLauncher.fenceAfterDebt(world, tip), 'V advanced onto the tip the gate gated');
    // (The run may verify the quarantine commit too; that row is the same debt, already quarantined.)
    const culpritRows = plintLauncher.metricRows(world, 'verify_culprit');
    assert.deepStrictEqual(culpritRows, plintLauncher.debtQuarantineRows(world), 'no new identity, so no scan and no wake');
    assert.ok(culpritRows.length >= 1, 'the debt is quarantined');
  });

  S.test('a FAIL with one NEW identity holds the fence and runs the culprit scan', async () => {
    // The SAME world, one commit earlier: the toy test and its launcher are on main, but nothing is red
    // on them at V — the failure the gate reports is new, so the fence must not move.
    const world = plintLauncher.mkMergeWorld({ gateRun: `/bin/sh ${plintLauncher.identityGate()}` });
    plintLauncher.commitToyTest(world);
    const fence = S.runOk(world.repo, ['rev-parse', 'main']).trim();
    // A REAL regression on the tip (the marker the toy launcher fails on), so the verifier's isolated tip
    // rerun reproduces it and the hold is earned — not a one-off the tip rerun would clear as a flake.
    const tip = S.advanceTarget(world, `${S.CTM_DIR}/tests/broken.marker`, 'broken\n', 'main: the regression');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', fence]);

    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);

    const [row] = await plintLauncher.verifyRows(world);
    assert.strictEqual(row.verdict, 'FAIL');
    assert.strictEqual(row.fence, 'hold');
    assert.strictEqual(row.tip, tip);
    assert.strictEqual(plintLauncher.validatedTip(world), fence, 'V is untouched: this failure is not main’s debt');
    // The scan ran (one landed commit between V and the tip, so it stops at the prefix case) — and the
    // classification it used is the one the decision already paid for: ONE base rerun, not two.
    const [scan] = await S.waitUntil(() => {
      const rows = plintLauncher.metricRows(world, 'verify_culprit');
      return rows.length ? rows : null;
    }, 30000, 'the post-merge culprit row');
    assert.strictEqual(scan.reason, 'too_few_members', JSON.stringify(scan));
    // ONE base classification + ONE isolated tip rerun that reproduced the failure.
    assert.strictEqual(plintLauncher.testRuns(world).length, 2, JSON.stringify(plintLauncher.testRuns(world)));
    assert.strictEqual(row.tipRerun.results[0].passed, false, JSON.stringify(row.tipRerun));
  });

  S.test('LAND_NO_NEW_FAILURES=0 restores PASS-only — the same world holds the fence', async () => {
    const { world, fence, tip } = plintLauncher.redMainWorld();

    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_NO_NEW_FAILURES: '0', LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);

    const [row] = await plintLauncher.verifyRows(world);
    assert.strictEqual(row.verdict, 'FAIL');
    assert.strictEqual(row.tip, tip);
    assert.strictEqual(row.fence, 'hold', 'the kill switch is the pre-rule: only a PASS advances');
    assert.strictEqual(plintLauncher.validatedTip(world), fence, 'a FAIL never advances the fence with the flag off');
    assert.strictEqual(plintLauncher.metricRows(world, 'verify_culprit').length, 1, 'and today’s path (the scan) is what runs');
  });
});

S.describe('the fence bootstraps at origin on the first runner start', () => {
  S.test('no fence + origin/main an ancestor of main → the runner creates it at origin/main', async () => {
    // A gate that FAILs without naming anything the triage can check: the run holds the fence, so the
    // case observes the BOOTSTRAP rather than an advance.
    const world = plintLauncher.mkPublishWorld({ gateRun: `/bin/sh ${plintLauncher.failingGate()}` });
    const originSha = plintLauncher.originTip(world);
    assert.strictEqual(plintLauncher.validatedTip(world), null, 'no fence exists on this box yet');
    const ahead = S.commitFile(world.repo, 'two.txt', 'two\n', 'main: two');
    assert.notStrictEqual(ahead, originSha);

    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    assert.strictEqual(plintLauncher.validatedTip(world), originSha, 'the fence starts where the fleet already is');
    const [row] = await plintLauncher.verifyRows(world);
    assert.strictEqual(row.fence, 'hold', 'the run certified nothing, so the fence is still origin');

    // …and the publish funnel reads that fence: origin/main is what origin may hold, the newer tip is
    // refused with the typed code (origin is never moved onto a commit no verifier has seen).
    const sync = await S.landAsync(world, world.repo, ['sync', '--json'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual(sync.code, 0, sync.err);
    const payload = S.payloadOf(sync);
    assert.strictEqual(payload.error.code, 'unvalidated_tip', JSON.stringify(payload));
    assert.strictEqual(payload.error.refused, ahead);
    assert.strictEqual(payload.error.validated, originSha);
    assert.strictEqual(plintLauncher.originTip(world), originSha, 'origin still holds exactly what the fence allows');
  });

  S.test('LAND_FENCE_BOOTSTRAP=0 leaves the box unfenced', async () => {
    const world = plintLauncher.mkPublishWorld({ gateRun: `/bin/sh ${plintLauncher.failingGate()}` });
    const ahead = S.commitFile(world.repo, 'two.txt', 'two\n', 'main: two');

    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_FENCE_BOOTSTRAP: '0', LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    assert.strictEqual(plintLauncher.validatedTip(world), null, 'the flag off is the pre-behaviour: no fence is written');
    const sync = await S.landAsync(world, world.repo, ['sync', '--json'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual(sync.code, 0, sync.err);
    assert.strictEqual(S.payloadOf(sync).error, undefined, 'with no fence there is nothing to refuse');
    assert.strictEqual(plintLauncher.originTip(world), ahead);
  });
});

S.describe('a stale fence prints STALE and raises exactly one alarm per V', () => {
  S.test('V behind longer than LAND_FENCE_STALE_MS → `land status` says STALE, once per V', async () => {
    const world = plintLauncher.mkMergeWorld({ gateRun: `/bin/sh ${plintLauncher.failingGate()}` });
    const fence = S.runOk(world.repo, ['rev-parse', 'main']).trim();
    const tip = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', fence]);
    const env = { LAND_FENCE_STALE_MS: '1000', LAND_TARGET_DIRTY_POLL_MS: '100' };

    // The observation that starts the clock is a real verifier run (FAIL, held).
    const runner = S.startLand(world, world.repo, ['run', '--once'], env);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    const [row] = await plintLauncher.verifyRows(world);
    assert.strictEqual(row.fence, 'hold');
    assert.strictEqual(plintLauncher.validatedTip(world), fence);

    // The window IS the unit under test, so it is the one thing here that needs the clock: wait it out,
    // bounded, with the observation already on disk.
    const observedAt = Date.now();
    await S.waitUntil(() => Date.now() - observedAt >= 1100, 10000, 'the stale window to elapse');

    const first = S.landSync(world, world.repo, ['status'], env);
    assert.strictEqual(first.status, 0, first.stderr);
    assert.match(first.stdout, new RegExp(`^validated: ${fence.slice(0, 12)} STALE \\(1 behind, since .+; last verifier: FAIL \\[.+\\]\\)$`, 'm'), first.stdout);
    const alarms = plintLauncher.metricRows(world, 'fence_stale');
    assert.strictEqual(alarms.length, 1, JSON.stringify(alarms));
    assert.strictEqual(alarms[0].validated, fence);
    assert.strictEqual(alarms[0].behind, 1);
    assert.ok(alarms[0].since, 'the alarm names when the fence went behind');

    // ONE alarm per V: every later read prints the line again, appends no second row, and reports that
    // this V has already been alarmed (`alarm: null` is the dedupe, not a missing alarm).
    const second = S.landSync(world, world.repo, ['status'], env);
    assert.strictEqual(second.status, 0, second.stderr);
    assert.match(second.stdout, new RegExp(`^validated: ${fence.slice(0, 12)} STALE \\(1 behind, since `, 'm'), second.stdout);
    assert.strictEqual(plintLauncher.metricRows(world, 'fence_stale').length, 1, 'deduplicated on the V it names');

    const json = S.payloadOf(S.landSync(world, world.repo, ['status', '--json'], env));
    assert.strictEqual(json.validated.sha, fence);
    assert.strictEqual(json.validated.stale.validated, fence);
    assert.strictEqual(json.validated.stale.lastVerdict, 'FAIL');
    assert.strictEqual(json.validated.stale.behind, 1);
    assert.strictEqual(json.validated.alarm, null, 'this V was alarmed by the read above');
    assert.strictEqual(tip, plintLauncher.targetTip(world), 'nothing moved the target while the fence sat behind');
  });

  S.test('a fence that is current again prints today’s line and alarms nothing', async () => {
    const world = plintLauncher.mkMergeWorld({ gateRun: `/bin/sh ${plintLauncher.failingGate()}` });
    const fence = S.runOk(world.repo, ['rev-parse', 'main']).trim();
    const tip = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', fence]);
    // The window is deliberately far longer than this test can take: the point is that a fence which is
    // CURRENT is never stale, whatever the clock says.
    const env = { LAND_FENCE_STALE_MS: '600000', LAND_TARGET_DIRTY_POLL_MS: '100' };
    const runner = S.startLand(world, world.repo, ['run', '--once'], env);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    await plintLauncher.verifyRows(world);

    // The verifier catches up: the fence is the tip, so nothing is stale however long it took.
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
    const status = S.landSync(world, world.repo, ['status'], env);
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`^validated: ${tip.slice(0, 12)} \\(0 commit\\(s\\) behind main\\)$`, 'm'), status.stdout);
    assert.strictEqual(plintLauncher.metricRows(world, 'fence_stale').length, 0, 'a current fence is never an alarm');
  });
});

// meta-test: a world whose main carries ONE base-red test, three verifier runs on three
// successive tips. V must advance on EVERY run, and the publish funnel must accept each new V — this is
// the proof that origin cannot freeze on old debt, which is what a PASS-only fence did.
S.describe('the meta-test: three tips, three advances, origin never frozen', () => {
  S.test('each run advances the fence onto its own tip, and the funnel publishes what it stands on', async () => {
    const world = plintLauncher.mkPublishWorld({ gateRun: `/bin/sh ${plintLauncher.identityGate()}` });
    plintLauncher.commitToyTest(world);
    fs.writeFileSync(path.join(world.repo, `${S.CTM_DIR}/tests/broken.marker`), 'broken\n');
    S.runOk(world.repo, ['add', '-A']);
    S.runOk(world.repo, ['commit', '-qm', 'main: the one base-red test']);
    S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', S.runOk(world.repo, ['rev-parse', 'main']).trim()]);

    const advanced = [];
    const gated = [];
    for (let step = 1; step <= 3; step += 1) {
      const tip = S.advanceTarget(world, `step${step}.txt`, `${step}\n`, `main: tip ${step}`);
      gated.push(tip);
      const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
      assert.strictEqual((await runner.done).code, 0, runner.sink.err);
      // Quarantine first: a run may also verify the quarantine commit it landed, so this
      // step's row is the one naming its own tip, not the step-th row.
      const row = await S.waitUntil(() => plintLauncher.metricRows(world, 'verify').find((found) => found.tip === tip) || null, 30000, `the verifier row for tip ${step}`);
      assert.strictEqual(row.verdict, 'FAIL', JSON.stringify(row));
      assert.strictEqual(row.fence, 'advance_no_new', JSON.stringify(row));
      assert.strictEqual(row.tip, tip);
      // Quarantine first: the fence holds the gated tip, or the quarantine landed on it.
      const held = plintLauncher.fenceAfterDebt(world, tip);
      assert.strictEqual(plintLauncher.validatedTip(world), held, `run ${step}: the fence advanced onto the tip it gated`);
      advanced.push(held);
    }
    assert.strictEqual(new Set(advanced).size, 3, 'three successive tips, three advances');
    const verifyRowsAll = plintLauncher.metricRows(world, 'verify');
    for (const tip of gated) assert.strictEqual(verifyRowsAll.filter((row) => row.tip === tip).length, 1, 'exactly one run per tip');
    for (const row of verifyRowsAll.filter((found) => !gated.includes(found.tip))) {
      assert.match(S.runOk(world.repo, ['log', '-1', '--format=%s', row.tip]), /^land: quarantine /, 'any other run is on a quarantine commit');
    }

    // an old-debt FAIL never freezes origin. The verifier's fence advance is a
    // pure record (`afterValidated` pushes nothing) and the ONE writer of origin is the landing's
    // `syncOnce` -> `pushMain` funnel, in both fence states. These tips reached main directly (no
    // landing), so the funnel publishes the newest of them on the next sync -- the fence does not gate it.
    const sync = await S.landAsync(world, world.repo, ['sync', '--json'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual(sync.code, 0, sync.err);
    const payload = S.payloadOf(sync);
    assert.strictEqual(payload.error, undefined, JSON.stringify(payload));
    assert.ok(['pushed', 'in_sync'].includes(payload.verdict), JSON.stringify(payload));
    assert.strictEqual(plintLauncher.originTip(world), advanced[2], 'origin holds the newest validated tip');

    // …and the funnel then has nothing left to do, which is the proof it is not stuck: `in_sync`.
    const again = await S.landAsync(world, world.repo, ['sync', '--json'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual(again.code, 0, again.err);
    assert.strictEqual(S.payloadOf(again).verdict, 'in_sync', JSON.stringify(S.payloadOf(again)));
    assert.strictEqual(plintLauncher.originTip(world), advanced[2], 'origin still holds the newest validated tip');
  });
});

// The lint command an identity names, in the gate's own spelling reached FROM the project directory.
S.LINT_CMD = `node ${'../'.repeat(S.CTM_DIR.split('/').length)}${S.BIN_DIR}/lint-parallel.js --config ${S.LINT_CHAIN.split(path.sep).join('/')}`;