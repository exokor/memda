'use strict';
const S = require('../state');
const mkTelemetry = require('../parts/01-mk-telemetry');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');



// --- land status row --------------------------------------------------------
S.describe('status rows', () => {
  S.test('a member row carries [batch b-… k/N]; a non-member row is byte-identical to today', async () => {
    const world = S.mkWorld();
    S.seedWindow(world, 4);
    const wt = path.join(world.dir, 'wt-last');

    const seeded = [];
    for (let index = 1; index <= 3; index += 1) {
      const name = `b${index}`;
      const tip = S.branchWith(world.repo, name, `${name}.txt`, `${index}\n`);
      seeded.push(S.seedJob(world, { branch: name, tip, atMs: Date.now() - (20 - index) * 1000 }));
    }
    S.makeBranch(world.repo, 'b4', { 'b4.txt': 'four\n' }, 'b4: add b4');
    S.addWorktree(world.repo, wt, 'b4');
    const submit = await S.landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const lastId = S.payloadOf(submit).jobId;
    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 4);

    const batch = S.jobById(world, lastId).batch;
    assert.strictEqual(batch.members.length, 4);
    const status = S.landSync(world, world.repo, ['status'], {});
    assert.strictEqual(status.status, 0, status.stderr);
    // Terminal job files do not imply runner exit. Include its valid footer
    // deterministically so row selection cannot depend on that lifecycle race.
    const statusLines = [
      ...status.stdout.split('\n'),
      `runner: pid ${process.pid} job ${all[0].id}`,
    ];
    const rows = new Map();
    for (const line of statusLines) {
      for (const job of all) {
        if (new RegExp(`^  (?:-|\\d+) ${S.escapeRe(job.id)} `).test(line)) rows.set(job.id, line);
      }
    }
    for (const job of all) {
      const row = rows.get(job.id);
      assert.ok(row, `expected a status row for ${job.id}: ${status.stdout}`);
      const index = batch.members.indexOf(job.id) + 1;
      assert.match(row, new RegExp(` \\[batch ${S.escapeRe(batch.id)} ${index}/${batch.members.length}\\]$`),
        `member ${index}/${batch.members.length}: ${row}`);
    }
    // The batch is also on the `--json` payload, so a view renders it without a second read.
    const statusJson = S.payloadOf(S.landSync(world, world.repo, ['status', '--json'], {}));
    for (const job of all) {
      const entry = statusJson.jobs.find((candidate) => candidate.id === job.id);
      assert.strictEqual(entry.batch.id, batch.id);
      assert.strictEqual(entry.batch.members.length, batch.members.length);
    }

    // A job that is not a member: its row is exactly the format every pre-change row had — no gate
    // tag, no batch tag, no conflict suffix.
    await S.waitNoRunner(world);
    S.makeBranch(world.repo, 'b9', { 'b9.txt': 'nine\n' }, 'b9: add b9');
    const wt9 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b9'), 'b9');
    const last = await S.landAsync(world, wt9, ['submit', '--json'], {});
    assert.strictEqual(last.code, 0, last.err);
    const lastJob = await S.waitTerminal(world, S.payloadOf(last).jobId);
    assert.strictEqual(lastJob.batch, undefined, 'a non-member job carries no batch field at all');
    const after = S.landSync(world, world.repo, ['status'], {});
    const plainRow = after.stdout.split('\n').find((line) => line.includes(lastJob.id));
    assert.ok(plainRow, after.stdout);
    assert.strictEqual(plainRow, `  - ${lastJob.id} landed b9 b9: add b9`,
      `a non-member row is byte-identical to today’s: ${plainRow}`);
    // …and the normalized reader agrees: `batch` is an explicit null, never a missing key.
    const plainJson = S.payloadOf(S.landSync(world, world.repo, ['status', '--json'], {}));
    assert.strictEqual(plainJson.jobs.find((candidate) => candidate.id === lastJob.id).batch, null);
    await S.waitNoRunner(world);
  });
});

S.describe('the warm run', () => {
  S.test('runDelta runs the planted launcher in land-warm-run with the background tenant flag, and abort kills its process group', async () => {
    const warm = require('../../../lib/landing/warm');
    const world = S.mkWorld();
    const marker = path.join(world.dir, 'warm-launcher.json');
    fs.writeFileSync(path.join(world.repo, 'warm-launcher.js'), mkTelemetry.warmLauncher(marker, 'run'));
    S.runOk(world.repo, ['add', '-A']);
    S.runOk(world.repo, ['commit', '-qm', 'plant the warm launcher']);
    const train = S.runOk(world.repo, ['rev-parse', 'HEAD']).trim();
    const root = S.mkTmp('warm-run-store-');
    S.state.ensureDirs(root);
    const job = {
      id: 'warm-job',
      submittedBy: {},
      warm: {
        base: world.base,
        tree: 'd'.repeat(40),
        train,
        jobTip: null,
        selected: 1,
        delta: [`${S.CTM_DIR}/tests/fixture.test.js`],
        ineligible: 0,
        impact: null,
      },
    };
    const deps = {
      launcherFor: () => ({
        launcher: { id: S.CTM_DIR, dir: null, argv: (files) => ['warm-launcher.js', ...files] },
        file: 'tests/fixture.test.js',
      }),
      readResults: () => null,
      env: {},
    };
    const controller = new AbortController();
    await mkTelemetry.withEnv(mkTelemetry.nodePathEnv(), async () => {
      const run = warm.runDelta({ cwd: world.repo, root, job, config: {}, signal: controller.signal }, deps);
      await S.waitUntil(() => fs.existsSync(marker), 30000, 'the planted warm launcher to run');
      const seen = JSON.parse(fs.readFileSync(marker, 'utf8'));
      assert.strictEqual(seen.tag, 'run');
      assert.strictEqual(seen.background, '1', 'the warm run is a background tenant (CTM_TEST_SLOT_BACKGROUND=1)');
      assert.ok(seen.cwd.endsWith(`${path.sep}land-warm-run`), `the launcher runs in land-warm-run, got ${seen.cwd}`);
      assert.ok(Number.isFinite(seen.pid) && seen.pid > 0);
      controller.abort();
      await run;
      await S.waitUntil(() => !S.pidAlive(seen.pid), 15000, `the warm launcher ${seen.pid} to die with the abort`);
      assert.strictEqual(S.pidAlive(seen.pid), false, 'the whole process group was signalled, not just /bin/sh');
    });
    // The run leaves the run worktree byte-clean: every artefact it writes lives under `<root>/logs`.
    const runDir = path.join(S.trainDirFor(world, 'warm-run'));
    assert.ok(fs.existsSync(runDir), 'the run worktree is land-warm-run');
    assert.strictEqual(S.runOk(world.repo, ['status', '--porcelain']).trim(), '', 'a warm run must not dirty the run worktree');
    assert.strictEqual(S.runOk(runDir, ['status', '--porcelain']).trim(), '', 'a warm run must not dirty the run worktree');
  });
});

// --- a drained runner leaves no live warm child -----------------------------------------
//
// The warm run is a CHILD of the runner (`train.runShell` spawns it in its own process group) and the
// run worktree is a single, shared `land-warm-run`. A runner that exits without stopping it would
// leave a test process running against a worktree the successor is about to move — so the drain loop's
// `finally` aborts the run and awaits it, on the hand-off path too.
//
// The launcher sleeps 600 s: far longer than the runner is allowed to take to exit, so a surviving
// child cannot be mistaken for a finished one.


S.describe('a drained runner exits with no live warm children', () => {
  S.test('the runner stops a warm run of a non-head job before it exits', async () => {
    const world = S.mkWorld({ gateRun: 'sleep 2; exit 0' });
    const marker = path.join(world.dir, 'warm-launcher.json');
    // The planted ctm runner (reached through the REAL `train.launcherFor`, which routes
    // `packages/ctm/**` to `node bin/run-test-suite.js <files>` inside the run worktree) and
    // the three tooling blobs the cache descriptor needs to call a file cache-ELIGIBLE.
    // Plant the fake runner exactly where the REAL launcher runs it: train.launcherFor's ctm argv is
    // package-relative in BOTH layouts, whereas REPO_BIN_DIR is the repository ROOT's bin dir (`tools`
    // in the memda-oss export) and stays for the root copies below.
    const ctmRunner = S.train.launcherFor(`${S.CTM_DIR}/tests/warmfixture.test.js`).launcher.argv([])[0];
    const ctmBinDir = path.join(world.repo, S.CTM_DIR, path.dirname(ctmRunner));
    fs.mkdirSync(ctmBinDir, { recursive: true });
    fs.mkdirSync(path.join(world.repo, S.CTM_DIR, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(world.repo, S.REPO_BIN_DIR), { recursive: true });
    fs.writeFileSync(path.join(world.repo, S.CTM_DIR, ctmRunner), mkTelemetry.longWarmLauncher(marker));
    fs.writeFileSync(path.join(world.repo, S.CTM_DIR, 'tests', 'warmfixture.test.js'), "'use strict';\n");
    // The planner's PUBLIC declaration file (tools/test-plan.js:147 `loadContracts`): the real planner
    // refuses a tree without it, so the world declares no contracts rather than no file.
    fs.mkdirSync(path.join(world.repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(world.repo, 'tests', 'test-contracts.json'), `${JSON.stringify({ version: 1, contracts: [] }, null, 2)}\n`);
    // A split entry's toolchain identity covers its section/part files too (test-input-digest.js
    // toolchainEntrySha): an entry copied without its sibling `<name>/` directory has no known sha, the
    // descriptor calls the file `unknown-blob`, and no warm run ever starts. So each entry carries its
    // split directory when the tree has one (the export splits test-process-launcher.js this way).
    for (const name of ['test-runner-adapter.js', 'test-process-launcher.js', 'lib-test-env.js']) {
      const source = S.binScript(name, S.__dirname);
      fs.copyFileSync(source, path.join(world.repo, S.REPO_BIN_DIR, name));
      const splitDir = source.slice(0, -'.js'.length);
      if (fs.existsSync(splitDir) && fs.statSync(splitDir).isDirectory()) {
        fs.cpSync(splitDir, path.join(world.repo, S.REPO_BIN_DIR, path.basename(splitDir)), { recursive: true });
      }
    }
    S.runOk(world.repo, ['add', '-A']);
    S.runOk(world.repo, ['commit', '-qm', 'plant the warm fixtures']);
    // j1 changes an ordinary file; j2 changes a TEST file, so the planner's selection on j2's
    // predicted tree names it and the run half has a Δ to run.
    S.makeBranch(world.repo, 'b1', { 'one.txt': 'one\n' }, 'b1');
    S.makeBranch(world.repo, 'b2', { [`${S.CTM_DIR}/tests/warmfixture.test.js`]: "'use strict';\n// changed by b2\n" }, 'b2');
    // Both jobs are IN the queue before the runner starts, so the runner's start-up sweep sees a queued
    // non-head job and the run cannot depend on a landing/take race.
    S.seedJob(world, { id: 'warm-head', branch: 'b1', tip: S.runOk(world.repo, ['rev-parse', 'b1']).trim() });
    S.seedJob(world, { id: 'warm-behind', branch: 'b2', tip: S.runOk(world.repo, ['rev-parse', 'b2']).trim() });
    const runner = S.startLand(world, world.repo, ['run'], { LAND_WARM: '1', LAND_WARM_RUN: '1' });
    await S.waitUntil(() => fs.existsSync(marker), 60000, 'the warm run of the non-head job to start a launcher');
    const seen = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.strictEqual(seen.background, '1');
    assert.ok(seen.cwd.endsWith(`${path.sep}land-warm-run${path.sep}${S.CTM_DIR}`), `the launcher runs in land-warm-run, got ${seen.cwd}`);
    // The runner drains, lands both jobs and exits — long before the launcher's own timer.
    const finished = await runner.done;
    assert.strictEqual(finished.code, 0, finished.err);
    await S.waitUntil(() => !S.pidAlive(seen.pid), 30000, `the warm child ${seen.pid} to die with the drained runner`);
    assert.strictEqual(S.pidAlive(seen.pid), false, 'a drained runner leaves no live warm child');
    assert.strictEqual(S.jobs(world).filter((job) => job.state === 'landed').length, 2, 'both jobs landed');
  });
});