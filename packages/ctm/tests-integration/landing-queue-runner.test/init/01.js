'use strict';
const S = require('../state');
const mkTelemetry = require('../parts/01-mk-telemetry');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const TRIAGE_MARKER = 'TRIAGE_FAIL';


// acceptance: the `land` CLI as a serial queue — FIFO order, `runner: 'other'`, the train
// gate, the verdict cache, regenerate-vs-block, and the two refusals.
// The base-rerun cases are covered too, on their own fixture world so the sentinel gate above is
// untouched.
//
// Everything here runs on SCRATCH repositories under os.tmpdir() with their own identity and with the
// host's global/system git config switched off; the gate is `fixtures/landing/gate-sentinel.sh`,
// never this repository's own suite. The cases that need real lease/process semantics
// drive `node bin/land.js` as CHILD PROCESSES and coordinate through files in a sentinel directory, so
// nothing depends on wall-clock timing except the two bounds stated explicitly below
// ("within 1 s", "landed in < 2 s").
//
// Split on 2026-11-13 (mechanical, no test changes, no assertion changes) out of one 2,499-line
// file that was reaching the 300 s integration-tier file timeout. This file carries the
// gate-timeout, telemetry, runner-exit, base diagnosis, event-row and batch gate,
// window, bisection, proven-tip, waitSeconds and status-row cases. Its siblings carry the
// */*//refresh/land-init cases (tests-integration/landing-queue.test.js) and the
// member withdraw/preempt/stop and retirement cases (tests-integration/landing-queue-batch.test.js).

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.after = __split_t.after; S.afterEach = __split_t.afterEach; }



{ const __split_t = require('child_process'); S.spawnSync = __split_t.spawnSync; }
{ const __split_t = require('@memda/shared/repo-root'); S.binDirName = __split_t.binDirName; S.binScript = __split_t.binScript; S.resolveAgentDir = __split_t.resolveAgentDir; S.resolveRepoRoot = __split_t.resolveRepoRoot; }
{ const __split_t = require('../../../../../tools/lib-repo-layout'); S.projectDirs = __split_t.projectDirs; }
S.train = require('../../../lib/landing/train');
S.gate = require('../../../lib/landing/gate');
S.queue = require('../../../lib/landing/queue');
S.eta = require('../../../lib/landing/eta');
S.state = require('../../../lib/landing/state');
{ const __split_t = require('../../../tests/helpers/landing-world'); S.createWorldRegistry = __split_t.createWorldRegistry; }

// The scratch world, the git/env helpers, the sentinel readers, the queue-state readers and the CLI
// drivers live in tests/helpers/landing-world.js, shared with tests-integration/landing-retip.test.js
// (the re-tip cases). This file owns only its own registry, so its temp dirs and children are
// cleaned up by ITS hooks and nothing the sibling file created is touched.
{ const __split_t = S.createWorldRegistry(); S.LAND = __split_t.LAND; S.SENTINEL = __split_t.SENTINEL; S.TERMINAL = __split_t.TERMINAL; S.mkTmp = __split_t.mkTmp; S.runOk = __split_t.runOk; S.waitUntil = __split_t.waitUntil; S.initRepo = __split_t.initRepo; S.mkWorld = __split_t.mkWorld; S.makeBranch = __split_t.makeBranch; S.commitFile = __split_t.commitFile; S.addWorktree = __split_t.addWorktree; S.sentinelPath = __split_t.sentinelPath; S.readSentinel = __split_t.readSentinel; S.gateCount = __split_t.gateCount; S.gateLines = __split_t.gateLines; S.releaseGates = __split_t.releaseGates; S.landingDir = __split_t.landingDir; S.jobs = __split_t.jobs; S.jobById = __split_t.jobById; S.queueOrder = __split_t.queueOrder; S.metricLines = __split_t.metricLines; S.trainDirFor = __split_t.trainDirFor; S.worktreeNames = __split_t.worktreeNames; S.landEnv = __split_t.landEnv; S.startLand = __split_t.startLand; S.landAsync = __split_t.landAsync; S.landSync = __split_t.landSync; S.payloadOf = __split_t.payloadOf; S.pidAlive = __split_t.pidAlive; S.waitTerminal = __split_t.waitTerminal; S.waitAllTerminal = __split_t.waitAllTerminal; S.leasePathOf = __split_t.leasePathOf; S.waitNoRunner = __split_t.waitNoRunner; S.seedWindow = __split_t.seedWindow; S.readWindowSize = __split_t.readWindowSize; S.waitBatchRows = __split_t.waitBatchRows; S.refusalRows = __split_t.refusalRows; S.seedJob = __split_t.seedJob; S.recordProofFor = __split_t.recordProofFor; S.branchWith = __split_t.branchWith; S.escapeRe = __split_t.escapeRe; S.killChildren = __split_t.killChildren; S.cleanup = __split_t.cleanup; }

S.afterEach(async () => {
  await S.killChildren();
});

S.after(async () => {
  await S.cleanup();
});

// --- fix-3 (lead review): a timed-out gate takes its whole process group with it -----------------
S.describe('gate timeout', () => {
  S.test('a gate that exceeds its timeout is gate_timeout, and its long-lived grandchild dies with it', async () => {
    const world = S.mkWorld({ gateTimeoutSeconds: 3 });
    S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    // The gate blocks (never released) and backgrounds a 300 s `sleep` of its own — the witness that
    // the timeout reaches the whole process group, not just `/bin/sh`.
    fs.writeFileSync(S.sentinelPath(world, 'hold'), '');
    fs.writeFileSync(S.sentinelPath(world, 'release-count'), '0\n');
    fs.writeFileSync(S.sentinelPath(world, 'grandchild'), '');

    const submit = await S.landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(job.reason, 'gate_timeout');
    assert.strictEqual(job.verdict, 'FAIL');
    assert.strictEqual(S.gateCount(world), 1, 'a timed-out gate is never retried by the queue itself');
    assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'a timed-out gate never lands');
    assert.ok(!fs.existsSync(S.trainDirFor(world, job.id)), 'the train worktree is removed');
    assert.deepStrictEqual(S.worktreeNames(world), ['repo', 'wt-b1']);

    const pid = Number(S.readSentinel(world, 'grandchild-pid').trim());
    assert.ok(Number.isFinite(pid) && pid > 0, `the gate must have recorded its grandchild pid, got ${JSON.stringify(S.readSentinel(world, 'grandchild-pid'))}`);
    await S.waitUntil(() => !S.pidAlive(pid), 15000, `the gate's grandchild ${pid} to be killed with the gate`);
    assert.strictEqual(S.pidAlive(pid), false, 'the whole process group was signalled, not just /bin/sh');
  });
});

// - gate telemetry -----------------------------
//
// The runner has to be able to SAY what the gate did: `job.gate` on the job record, the same object
// on the job's terminal metrics row, and a `gate <mode> <executed>/<selected>` tag on `land status`.
// The world below is `mkWorld()` with the one thing this needs — a gate that writes the runner's
// `--selection-out` record (a fixed, known one, so these cases prove the plumbing rather than
// re-testing the real gate).
S.TELEMETRY_RECORD = {
  contract: 1,
  verdict: 'PASS',
  mode: 'narrow',
  broadReasons: [],
  planBase: null,
  selected: 12,
  cached: 4,
  executed: 8,
  uncached: { 'unknown source authority': 2, 'undeclared source read': 1 },
  phases: { 'ctm-unit': { verdict: 'PASS', seconds: 5 } },
};

// What defines: the mode verbatim, the three counts, the gate's cache-miss map under this
// object's name (`missReasons`), and the two fields that must exist but stay null.
S.TELEMETRY_EXPECTED = {
  files: null,
  mode: 'narrow',
  planBase: null,
  selected: 12,
  executed: 8,
  cached: 4,
  missReasons: { 'unknown source authority': 2, 'undeclared source read': 1 },
  fallbackReason: null,
  intersection: null,
};

S.describe('gate telemetry', () => {
  S.test('the job record and its terminal metrics row carry the same gate description', async () => {
    const world = mkTelemetry.mkTelemetryWorld();
    const { jobId, job } = await mkTelemetry.telemetryJob(world);

    assert.deepStrictEqual(job.gate, S.TELEMETRY_EXPECTED);
    // finishJobLocked writes the terminal job file BEFORE it appends the metrics row (lib/landing/queue.js),
    // and waitTerminal polls the job file outside the queue mutex -- so wait for the row, then count it.
    const landedRows = () => S.metricLines(world).filter((line) => line.jobId === jobId && line.to === 'landed');
    await S.waitUntil(() => landedRows().length > 0, 10000, `job ${jobId}'s landed metrics row`);
    const terminal = landedRows();
    assert.strictEqual(terminal.length, 1, `expected exactly one landed metrics row: ${JSON.stringify(S.metricLines(world))}`);
    assert.deepStrictEqual(terminal[0].gate, job.gate, 'the metrics row carries the job record’s own gate object');
    assert.strictEqual(typeof terminal[0].gateSeconds, 'number', 'the gate seconds stay where they were');
  });

  S.test('land inspect prints the gate object and land status prints gate <mode> <executed>/<selected>', async () => {
    const world = mkTelemetry.mkTelemetryWorld();
    const { jobId } = await mkTelemetry.telemetryJob(world);

    const inspect = S.payloadOf(S.landSync(world, world.repo, ['inspect', jobId]));
    assert.deepStrictEqual(inspect.gate, S.TELEMETRY_EXPECTED);
    assert.ok(inspect.gateLog && fs.existsSync(inspect.gateLog), `the gate transcript is still named: ${inspect.gateLog}`);

    const status = S.landSync(world, world.repo, ['status']);
    assert.strictEqual(status.status, 0, status.stderr);
    const row = status.stdout.split('\n').find((line) => line.includes(jobId));
    assert.ok(row, `expected a status row for ${jobId}: ${status.stdout}`);
    assert.match(row, / gate narrow 8\/12$/, `the row ends with the gate tag: ${row}`);

    const statusJson = S.payloadOf(S.landSync(world, world.repo, ['status', '--json']));
    assert.deepStrictEqual(statusJson.jobs.find((entry) => entry.id === jobId).gate, S.TELEMETRY_EXPECTED);
  });
});

S.describe('runner exit is decided inside the queue mutex (no stranded job)', () => {
  const queue = require('../../../lib/landing/queue');
  const state = require('../../../lib/landing/state');

  S.test('onEmpty runs only for an empty queue and while the mutex is held', () => {
    const root = S.mkTmp('landing-onempty-');
    state.ensureDirs(root);
    const seen = [];
    const onEmpty = () => seen.push(fs.existsSync(state.mutexPath(root)));
    assert.strictEqual(queue.takeNextJob(root, { onEmpty }), null);
    assert.deepStrictEqual(seen, [true], 'released under the mutex an enqueue also takes');
    queue.enqueue(root, { contract: 1, id: 'job-a', state: 'queued', timestamps: { queued: new Date().toISOString() } });
    const job = queue.takeNextJob(root, { onEmpty });
    assert.strictEqual(job.id, 'job-a');
    assert.deepStrictEqual(seen, [true], 'a non-empty queue never releases the lease');
  });
});

// --- the base rerun -------------------------------------------------------------------------
//
// A failure that reproduces WITHOUT the branch is not the branch's failure (Chromium's
// with-patch/without-patch rule), so the runner reruns what the gate named on the BASE commit before
// reporting the job as failed. The fixture below is the smallest world that can show that: a gate
// that runs the same launcher the base rerun runs, one tree apart, so both runs are the same code
// path and the only difference between them is which commit they were materialized from.
// The launcher: the real adapter's failure shape (`[label] FAIL (introduced N, pre-existing 0)`,
// then `[label] FAILED (N file(s)):` and `  - <path>: <reason>` rows — tools/test-runner-adapter.js:915
// /921-936) for every test file whose bytes carry the marker. No argv means "glob this project's
// tests" (how the gate calls it); argv means "exactly these files" (how the base rerun calls it).


S.FIXTURE_RUNNER = [
  '#!/usr/bin/env node',
  "'use strict';",
  '// fixture launcher — never a real runner.',
  "const fs = require('fs');",
  "const path = require('path');",
  `const MARKER = ${JSON.stringify(TRIAGE_MARKER)};`,
  'const args = process.argv.slice(2);',
  "const files = args.length ? args : fs.readdirSync('tests').filter((name) => name.endsWith('.test.js')).sort().map((name) => path.join('tests', name));",
  'const failed = files.filter((file) => {',
  "  try { return fs.readFileSync(file, 'utf8').includes(MARKER); }",
  '  catch (error) { /* expected: the file exists only on the branch — base has no such test */ return false; }',
  '});',
  "if (!failed.length) { process.stdout.write('ok 1 - fixture\\n'); process.exit(0); }",
  "process.stdout.write('\\n[run-hermetic] FAIL (introduced ' + failed.length + ', pre-existing 0)\\n');",
  "process.stdout.write('\\n[run-hermetic] FAILED (' + failed.length + ' file(s)):\\n');",
  "for (const file of failed) process.stdout.write('  - ' + file + ': fixture failure\\n');",
  'process.exit(1);',
  '',
].join('\n');

// Every gate in this world counts itself in `$LAND_SENTINEL_DIR/gate-count`, which is what
// `gateCount()` reads — the assertions that count gates ("exactly one gate ran", "the HELD
// job ran no gate at all") are about the GATE, and the base rerun is deliberately not a gate.
S.GATE_COUNT = [
  'count="$LAND_SENTINEL_DIR/gate-count"',
  'n=$(cat "$count" 2>/dev/null || echo 0)',
  "printf '%s\\n' \"$((n + 1))\" > \"$count\"",
];

// The gate: tools/test-gate.sh:1242's form — the project's runner, run from the project directory of
// the TRAIN worktree, so the log holds the runner-relative paths the real gate prints.
// The fixture's agent project directory, by PROBE rather than by a literal project name
// (packages/shared/repo-root.js, the same resolver the layout table uses), so the value stays
// correct under either on-disk layout. It is repo-relative, so the fixture code below still joins
// it under the scratch repo.
S.AGENT_DIR = path.relative(S.resolveRepoRoot(S.__dirname), S.resolveAgentDir(S.__dirname));

S.FIXTURE_TEST = `${S.AGENT_DIR}/tests/fixture.test.js`;

S.FIXTURE_GATE = [
  '#!/bin/sh',
  '# fixture gate — never this repository’s own suite.',
  ...S.GATE_COUNT,
  `cd "$LAND_TRAIN/${S.AGENT_DIR}" || exit 1`,
  'exec node tests/run-hermetic.js',
  '',
].join('\n');

// The repo bin dir by probe (`bin/` in the tools tree, `tools/` in the export), so the fixture
// prints and the assertion looks for the same spelling of the lint script in either layout.
S.REPO_BIN_DIR = S.binDirName(S.__dirname);
// The CTM project directory by the layout table (the tools checkout's spelling in the tools tree,
// `packages/ctm` in the export), so a fixture repo is laid out the way the destination's own tests
// expect it.
S.CTM_DIR = S.projectDirs().ctm;

// The lint-only failure: a `[lint-parallel] FAIL` line (tools/lint-parallel.js:561) and no FAILED
// block, so the log names no test file and there is nothing to rerun.
S.FIXTURE_LINT_GATE = [
  '#!/bin/sh',
  ...S.GATE_COUNT,
  `printf '%s\\n' '[lint-parallel] FAIL node ../${S.REPO_BIN_DIR}/test-file-count-lint.js --config lint/test-file-count-baseline.json (64ms)'`,
  'exit 1',
  '',
].join('\n');

S.describe('a failed train is diagnosed on base before it is reported', () => {
  S.test('every named file fails on base too: the job LANDS base-red and the debt goes on the record', async () => {
    const world = mkTelemetry.mkTriageWorld();
    S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt1, ['submit', '--json'], mkTelemetry.nodePathEnv());
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await mkTelemetry.waitSettled(world, S.payloadOf(submit).jobId);
    await S.waitNoRunner(world);

    // not a failure of this branch AND no longer a park — main is already red for every file
    // the gate named, so the train LANDS and the debt is recorded instead of hidden (retired stall).
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.reason, 'landed_base_red');
    assert.strictEqual(job.verdict, 'FAIL', 'a base-red landing is NOT a PASS verdict');
    assert.strictEqual(job.retryAfterTargetMoves, undefined, 'nothing is parked waiting for main to move');
    assert.deepStrictEqual(job.baseRed, [S.FIXTURE_TEST]);
    assert.strictEqual(job.triage.base, world.base, 'the rerun was measured against the tip it names');
    assert.deepStrictEqual(job.triage.failedOnBase, [S.FIXTURE_TEST]);
    assert.deepStrictEqual(job.triage.files, [S.FIXTURE_TEST]);
    assert.strictEqual(typeof job.triage.seconds, 'number');

    // The train really reached the target, and exactly one gate ran: the diagnosis is not a second gate.
    assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), job.train, 'the base-red train landed');
    assert.strictEqual(S.gateCount(world), 1);
    // Both runs are in the job's one log: the gate's FAILED block and the rerun under its header.
    const log = fs.readFileSync(job.gateLog, 'utf8');
    assert.match(log, /\[run-hermetic\] FAILED \(1 file\(s\)\):/);
    assert.match(log, /  - tests\/fixture\.test\.js: fixture failure/);
    assert.match(log, new RegExp(`\\[triage\\] rerun on base ${world.base.slice(0, 12)}`));

    // ONE metrics line, the SINGLETON's `landed_base_red` promotion — a `job` row, never a batch row.
    const metrics = S.metricLines(world).filter((line) => line.reason === 'landed_base_red');
    assert.strictEqual(metrics.length, 1, JSON.stringify(S.metricLines(world)));
    assert.strictEqual(metrics[0].event, 'job');
    assert.strictEqual(metrics[0].jobId, job.id);
    assert.strictEqual(metrics[0].verdict, 'FAIL');
    assert.deepStrictEqual(metrics[0].baseRed, [S.FIXTURE_TEST]);

    // The debt is on the record, keyed by file, naming the job that found it — and `land status` prints it.
    const records = await S.queue.listMainRed(S.landingDir(world));
    assert.deepStrictEqual(records.map((record) => record.file), [S.FIXTURE_TEST]);
    assert.deepStrictEqual(records[0].by, [job.id]);
    const status = S.landSync(world, wt1, ['status'], mkTelemetry.nodePathEnv());
    assert.strictEqual(status.status, 0, status.stderr);
    assert.ok(
      status.stdout.includes(S.queue.mainRedLine(records)),
      `land status must print the main-red line: ${JSON.stringify(status.stdout)}`);

    // A landed job is terminal, so it leaves queue.json — and no worktree (train or base) was left behind.
    assert.ok(!S.queueOrder(world).includes(job.id), 'a landed job does not stay in the queue');
    assert.deepStrictEqual(S.worktreeNames(world), ['repo', 'wt-b1']);
  });

  S.test('(LAND_NO_NEW_FAILURES=0) restores the retired park: queued as base_broken, no main-red record', async () => {
    await mkTelemetry.withEnv({ LAND_NO_NEW_FAILURES: '0' }, async () => {
      const world = mkTelemetry.mkTriageWorld();
      S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
      const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

      const submit = await S.landAsync(world, wt1, ['submit', '--json'], mkTelemetry.nodePathEnv());
      assert.strictEqual(submit.code, 0, submit.err);
      const job = await mkTelemetry.waitSettled(world, S.payloadOf(submit).jobId);
      await S.waitNoRunner(world);

      // Not a failure of this branch: it stays queued, flagged for the target to move.
      assert.strictEqual(job.state, 'queued', JSON.stringify(job));
      assert.strictEqual(job.reason, 'base_broken');
      assert.strictEqual(job.retryAfterTargetMoves, true, 'the hold is what makes the state meaningful');
      assert.strictEqual(job.verdict, 'FAIL');
      assert.strictEqual(job.triage.base, world.base, 'the rerun was measured against the tip it names');
      assert.deepStrictEqual(job.triage.failedOnBase, [S.FIXTURE_TEST]);
      assert.deepStrictEqual(job.triage.files, [S.FIXTURE_TEST]);
      assert.strictEqual(typeof job.triage.seconds, 'number');

      // The target never moved, and exactly one gate ran: the diagnosis is not a second gate.
      assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), world.base);
      assert.strictEqual(S.gateCount(world), 1);
      // Both runs are in the job's one log: the gate's FAILED block and the rerun under its header.
      const log = fs.readFileSync(job.gateLog, 'utf8');
      assert.match(log, /\[run-hermetic\] FAILED \(1 file\(s\)\):/);
      assert.match(log, /  - tests\/fixture\.test\.js: fixture failure/);
      assert.match(log, new RegExp(`\\[triage\\] rerun on base ${world.base.slice(0, 12)}`));

      // ONE metrics line, the base_broken transition — and it really is a `to: queued` move.
      const metrics = mkTelemetry.baseBrokenMetrics(world);
      assert.strictEqual(metrics.length, 1, JSON.stringify(S.metricLines(world)));
      assert.strictEqual(metrics[0].jobId, job.id);
      assert.strictEqual(metrics[0].from, 'in_progress');
      assert.strictEqual(metrics[0].to, 'queued');

      // with the flag off nothing landed base-red, so main carries no recorded debt at all.
      assert.deepStrictEqual(await S.queue.listMainRed(S.landingDir(world)), []);
      assert.strictEqual(S.metricLines(world).filter((line) => line.reason === 'landed_base_red').length, 0);

      // Still queue.json's business, and no worktree (train or base) was left behind.
      assert.ok(S.queueOrder(world).includes(job.id), 'a parked job stays in the queue, it does not leave it');
      assert.deepStrictEqual(S.worktreeNames(world), ['repo', 'wt-b1']);
    });
  });

  S.test('a file that fails only on the train is this branch’s failure, and triage says so', async () => {
    const world = mkTelemetry.mkTriageWorld({ fixture: 'clean\n' });
    S.makeBranch(world.repo, 'b1', {
      'a.txt': 'one\n',
      [S.FIXTURE_TEST]: `${TRIAGE_MARKER}\n`,
    }, 'b1: break the fixture test');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt1, ['submit', '--json'], mkTelemetry.nodePathEnv());
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'failed', JSON.stringify(job));
    assert.ok(['train_only', 'gate_failed'].includes(job.reason), `unexpected reason ${job.reason}`);
    assert.strictEqual(job.retryAfterTargetMoves === true, false, 'a real failure is never held');
    assert.deepStrictEqual(job.triage.failedOnBase, [], 'base is green: nothing failed there');
    assert.deepStrictEqual(job.triage.files, [S.FIXTURE_TEST]);
    assert.match(fs.readFileSync(job.gateLog, 'utf8'), /\[triage\] rerun on base/);
    assert.deepStrictEqual(mkTelemetry.baseBrokenMetrics(world), [], 'a train-only failure is not a base_broken job');
    assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'a FAIL never lands');
  });

  S.test('more failing files than triage.maxFiles is skipped, and says why', async () => {
    const world = mkTelemetry.mkTriageWorld({ fixture: 'clean\n', triage: { maxFiles: 8 } });
    const extra = {};
    for (let index = 1; index <= 9; index += 1) extra[`${S.AGENT_DIR}/tests/fail-${index}.test.js`] = `${TRIAGE_MARKER}\n`;
    S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n', ...extra }, 'b1: nine red files');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt1, ['submit', '--json'], mkTelemetry.nodePathEnv());
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'failed', JSON.stringify(job));
    assert.strictEqual(job.triage, null, 'a skipped pass records null, never a half-diagnosis');
    const log = fs.readFileSync(job.gateLog, 'utf8');
    assert.match(log, /\[run-hermetic\] FAILED \(9 file\(s\)\):/, 'the gate really did name nine files');
    assert.doesNotMatch(log, /\[triage\] rerun on base/, 'nothing was rerun, so nothing was appended');
    assert.match(mkTelemetry.runnerLogs(world), /triage skipped \(9 failing files > triage\.maxFiles 8\)/);
  });

  S.test('a lint-only failure outside a known lint phase has nothing to rerun on base', async () => {
    const world = mkTelemetry.mkTriageWorld({ fixture: 'clean\n', gateScript: S.FIXTURE_LINT_GATE });
    S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt1, ['submit', '--json'], mkTelemetry.nodePathEnv());
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'failed', JSON.stringify(job));
    assert.strictEqual(job.triage, null);
    const log = fs.readFileSync(job.gateLog, 'utf8');
    assert.match(log, new RegExp(`\\[lint-parallel\\] FAIL node \\.\\./${S.REPO_BIN_DIR}/test-file-count-lint\\.js`));
    assert.doesNotMatch(log, /\[triage\] rerun on base/);
    // lints ARE rerun on base now, but only under a known lint phase; this fixture prints no
    // `[test-gate] >>> <phase>` header, so there is no project directory to rerun it in.
    assert.match(mkTelemetry.runnerLogs(world), /triage skipped \(lint failures outside a known lint phase cannot be rerun on base\)/);
  });

  S.test('a base-red job is SPENT: a later runner has nothing to do, and main-red is on the record', async () => {
    const world = mkTelemetry.mkTriageWorld();
    S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt1, ['submit', '--json'], mkTelemetry.nodePathEnv());
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await mkTelemetry.waitSettled(world, S.payloadOf(submit).jobId);
    await S.waitNoRunner(world);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.reason, 'landed_base_red');

    // A runner that finds only this job does nothing at all: it has already LANDED, so the queue
    // is empty as far as the runner is concerned (and it releases the lease).
    const held = S.landSync(world, wt1, ['run', '--once'], mkTelemetry.nodePathEnv());
    assert.strictEqual(held.status, 0, held.stderr);
    assert.match(held.stderr, /queue is empty/);
    assert.strictEqual(S.gateCount(world), 1, 'a spent job runs no second gate');
    const stillLanded = S.jobById(world, job.id);
    assert.strictEqual(stillLanded.state, 'landed');
    assert.strictEqual(stillLanded.retryAfterTargetMoves, undefined, 'there is no hold to spend');

    // `land status` says what main is red on — the debt is what makes the landing legible.
    const records = await S.queue.listMainRed(S.landingDir(world));
    assert.deepStrictEqual(records.map((record) => record.file), [S.FIXTURE_TEST]);
    const status = S.landSync(world, wt1, ['status'], {});
    assert.strictEqual(status.status, 0, status.stderr);
    assert.ok(
      status.stdout.includes(S.queue.mainRedLine(records)),
      `land status must print the main-red line: ${JSON.stringify(status.stdout)}`);

    // The target moves — and is green again — but the job is spent: nothing re-gates it.
    const moved = S.commitFile(world.repo, S.FIXTURE_TEST, 'fixed\n', 'fix: main is green');
    assert.notStrictEqual(moved, world.base);

    const run = S.landSync(world, wt1, ['run', '--once'], mkTelemetry.nodePathEnv());
    assert.strictEqual(run.status, 0, run.stderr);
    assert.strictEqual(S.gateCount(world), 1, 'a spent job is never taken again, whatever main does');
    const landed = S.jobById(world, job.id);
    assert.strictEqual(landed.state, 'landed', JSON.stringify(landed));
    assert.strictEqual(landed.train, job.train);
  });

  S.test('(LAND_NO_NEW_FAILURES=0) restores the park: waits for the target to move, then runs and is spent', async () => {
    await mkTelemetry.withEnv({ LAND_NO_NEW_FAILURES: '0' }, async () => {
      const world = mkTelemetry.mkTriageWorld();
      S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
      const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

      const submit = await S.landAsync(world, wt1, ['submit', '--json'], mkTelemetry.nodePathEnv());
      assert.strictEqual(submit.code, 0, submit.err);
      const parked = await mkTelemetry.waitSettled(world, S.payloadOf(submit).jobId);
      await S.waitNoRunner(world);
      assert.strictEqual(parked.reason, 'base_broken');

      // A runner that finds only this job does nothing at all: the target tip still IS `triage.base`,
      // so the queue is empty as far as it is concerned (and it releases the lease).
      const held = S.landSync(world, wt1, ['run', '--once'], mkTelemetry.nodePathEnv());
      assert.strictEqual(held.status, 0, held.stderr);
      assert.match(held.stderr, /queue is empty/);
      assert.strictEqual(S.gateCount(world), 1, 'the held job ran no gate at all');
      const stillParked = S.jobById(world, parked.id);
      assert.strictEqual(stillParked.state, 'queued');
      assert.strictEqual(stillParked.retryAfterTargetMoves, true);

      // `land status` says why it is not running, in the job's own row.
      const status = S.landSync(world, wt1, ['status'], {});
      assert.strictEqual(status.status, 0, status.stderr);
      assert.match(status.stdout, /base_broken \(waiting for main to move\)/);

      // nothing landed base-red, so main carries no recorded debt and status prints no line.
      const records = await S.queue.listMainRed(S.landingDir(world));
      assert.deepStrictEqual(records, []);
      assert.strictEqual(S.queue.mainRedLine(records), null);
      assert.strictEqual(S.metricLines(world).filter((line) => line.reason === 'landed_base_red').length, 0);

      // The target moves — and is green again — so the job has something new to be gated on.
      const moved = S.commitFile(world.repo, S.FIXTURE_TEST, 'fixed\n', 'fix: main is green');
      assert.notStrictEqual(moved, parked.triage.base);

      const run = S.landSync(world, wt1, ['run', '--once'], mkTelemetry.nodePathEnv());
      assert.strictEqual(run.status, 0, run.stderr);
      assert.strictEqual(S.gateCount(world), 2, 'once the target moved, the job was taken and re-gated');
      const landed = S.jobById(world, parked.id);
      assert.strictEqual(landed.state, 'landed', JSON.stringify(landed));
      assert.strictEqual(landed.retryAfterTargetMoves, false, 'taking the job spends the hold');
      assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), landed.train);
    });
  });
});

// - --------------------------------------------------------------
S.describe('a refusal is an event', () => {
  S.test('a tip_not_descendant refusal appends exactly one {event:"refused"} row, still exits 1, and land status counts it', async () => {
    const world = S.mkWorld();
    S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    // Hold the gate open so the first job is still the session's live job when the second submit
    // arrives.
    fs.writeFileSync(S.sentinelPath(world, 'hold'), '');
    fs.writeFileSync(S.sentinelPath(world, 'release-count'), '0\n');
    const first = S.startLand(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-refused' });
    await S.waitUntil(() => S.gateCount(world) >= 1, 60000, 'gate 1');

    // The branch is REWRITTEN (amend): the job's tip is no longer an ancestor of the new tip, so this
    // is the refusal — the one refusal still produced (duplicate_submitter is retired).
    S.runOk(wt1, ['commit', '--amend', '-q', '-m', 'b1: amended under the queue']);

    assert.deepStrictEqual(S.refusalRows(world), [], 'nothing has been refused yet');
    const second = S.spawnSync(process.execPath, [S.LAND, 'submit', '--json'], {
      cwd: wt1, env: S.landEnv(world, { CTM_SESSION_ID: 'session-refused' }), encoding: 'utf8',
    });
    assert.strictEqual(second.status, 1, `a refusal still exits 1: ${second.stdout}${second.stderr}`);
    const payload = S.payloadOf(second);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'tip_not_descendant');
    assert.strictEqual(S.jobs(world).length, 1, 'the refused submit enqueues nothing');

    // EXACTLY one row, and it is the refusal — the whole point.
    const refusals = S.refusalRows(world);
    assert.strictEqual(refusals.length, 1, JSON.stringify(S.metricLines(world)));
    assert.strictEqual(refusals[0].reason, 'tip_not_descendant');
    assert.strictEqual(refusals[0].session, 'session-refused');
    assert.strictEqual(refusals[0].branch, 'b1');
    assert.strictEqual(typeof refusals[0].at, 'string');
    assert.strictEqual(refusals[0].contract, 2, 'an event row carries the metrics schema');

    // `land status` always prints the line — 1 here, and the JSON carries the same number.
    const status = S.landSync(world, world.repo, ['status'], {});
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, /^refused today: 1$/m, status.stdout);
    assert.strictEqual(S.payloadOf(S.landSync(world, world.repo, ['status', '--json'], {})).refusedToday, 1);

    S.releaseGates(world);
    const firstResult = await first.done;
    assert.strictEqual(firstResult.code, 0, firstResult.err);
  });

  S.test('a world that refused nothing prints "refused today: 0" — the line is a metric, not a hint', () => {
    const world = S.mkWorld();
    const status = S.landSync(world, world.repo, ['status'], {});
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, /^refused today: 0$/m, status.stdout);
    assert.strictEqual(S.payloadOf(S.landSync(world, world.repo, ['status', '--json'], {})).refusedToday, 0);
  });
});

// - (item 2), amended by an `event` row is not a transition ------------
S.describe('event rows are not transitions', () => {
  S.test('the train reader counts the batch row as the train\'s ONE sample and skips the row it claims', () => {
    const world = S.mkWorld();
    const dir = S.landingDir(world);
    const day = S.queue.nowIso().slice(0, 10);
    fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
    // The batch row CARRIES `gateSeconds` (it is the gate's own duration), so a reader that decided
    // "a row with gateSeconds is a transition" would count this train twice — once per member row and
    // once for the batch. The rows below are deliberately the shape the runner writes: one member
    // transition, the batch event that claims it, one refusal.
    //
    // The sample is the BATCH
    // row; a transition row is a train only when no batch/job event row claimed its job in the
    // newest-first scan, and the batch row here is the newer line, so the transition is not a sample.
    const rows = [
      { contract: 1, jobId: 'j-transition', from: 'in_progress', to: 'landed', gateSeconds: 10 },
      { contract: 2, event: 'batch', batchId: 'b-0000000000', members: ['j-transition'], verdict: 'PASS', gateSeconds: 99999 },
      { contract: 2, event: 'refused', reason: 'duplicate_submitter', session: null, branch: null },
    ];
    fs.writeFileSync(path.join(dir, 'metrics', `${day}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    assert.deepStrictEqual(S.eta.recentTrainSeconds(dir), [99999], 'the batch row is the train sample; the row it claims is not');
    assert.strictEqual(S.queue.refusalsToday(dir), 1, 'the refusal is counted, the batch row is not');
  });
});

// - ----------------------------------------------------------------
S.describe('one gate for a whole batch', () => {
  S.test('5 queued jobs at window 8 are gated ONCE, all five land on the one train, and the window stays at the ceiling', async () => {
    const world = S.mkWorld();
    S.seedWindow(world, 8);
    const wt = path.join(world.dir, 'wt-last');

    // Four seeded jobs plus one real `land submit`: the submit that starts the runner is the fifth
    // member, so all five are in the queue before the runner's first look.
    const seeded = [];
    for (let index = 1; index <= 4; index += 1) {
      const name = `b${index}`;
      const tip = S.branchWith(world.repo, name, `${name}.txt`, `${index}\n`);
      seeded.push(S.seedJob(world, { branch: name, tip, atMs: Date.now() - (20 - index) * 1000 }));
    }
    S.makeBranch(world.repo, 'b5', { 'b5.txt': 'five\n' }, 'b5: add b5');
    S.addWorktree(world.repo, wt, 'b5');

    const submit = await S.landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const lastId = S.payloadOf(submit).jobId;

    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 5, JSON.stringify(all.map((job) => [job.id, job.state])));
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.verdict, 'PASS');
      assert.ok(job.batch, `${job.id} must carry its batch: ${JSON.stringify(job.batch)}`);
      assert.strictEqual(job.batch.members.length, 5, `${job.id} is in a batch of ${job.batch.members.length}`);
      assert.strictEqual(job.batch.attempt, 1);
    }
    const members = S.jobById(world, lastId).batch.members;
    assert.deepStrictEqual(members.slice().sort(), [lastId, ...seeded.map((job) => job.id)].sort(),
      'the batch names exactly the five jobs that were queued');

    // ONE gate (the whole point) and ONE ref move: every member shares the same train, and
    // the target is that train.
    assert.strictEqual(S.gateCount(world), 1, `expected exactly one gate: ${JSON.stringify(S.gateLines(world))}`);
    const trains = new Set(all.map((job) => job.train));
    assert.strictEqual(trains.size, 1, `every member lands the same train: ${JSON.stringify([...trains])}`);
    assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), all[0].train);
    assert.ok(['ff', 'cas'].includes(all[0].landedVia), JSON.stringify(all[0].landedVia));
    // …and exactly one `event: 'batch'` row records the verdict.
    const rows = await S.waitBatchRows(world, 1);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'PASS');
    assert.deepStrictEqual(rows[0].members.slice().sort(), members.slice().sort());
    assert.strictEqual(rows[0].windowBefore, 8);
    assert.strictEqual(rows[0].windowAfter, 8, 'a PASS at the ceiling stays at the ceiling');
    assert.strictEqual(S.readWindowSize(world), 8);

    // one train worktree, removed when the gate finished — nothing is left behind.
    assert.deepStrictEqual(mkTelemetry.trainWorktreeNames(world), []);
    assert.deepStrictEqual(S.worktreeNames(world), ['repo', 'wt-last']);
    await S.waitNoRunner(world);
  });
});

S.describe('the window leaves serial', () => {
  S.test('a singleton that lands at the default window grows it to 2, so the next train can batch', async () => {
    const world = S.mkWorld();
    const wt = path.join(world.dir, 'wt-one');
    S.makeBranch(world.repo, 'one', { 'one.txt': 'one\n' }, 'one: add one');
    S.addWorktree(world.repo, wt, 'one');

    const submit = await S.landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 1);
    assert.strictEqual(all[0].state, 'landed', JSON.stringify(all[0]));
    assert.strictEqual(all[0].batch, undefined, 'a window of one writes no batch field');
    // The bump follows the job's terminal write, so read the window once the runner is gone.
    await S.waitNoRunner(world);
    assert.strictEqual(S.readWindowSize(world), 2, 'without the singleton bump the window could never leave 1');
  });
});

// - ----------------------------------------------------------------
S.describe('bisection', () => {
  S.test('4 queued, member 3 bad: gates [1234] FAIL, [12] PASS, [34] FAIL, [3] FAIL, [4] PASS — exactly 5 gates, window back to 1', async () => {
    // The failing marker lives in the TRAIN tree, so the FAIL follows whichever train contains member
    // 3 — which is what makes the sequence below a fact about bisection and not about the gate.
    const world = S.mkWorld({ gateRun: `/bin/sh ${S.SENTINEL}; if [ -e bad3.txt ]; then exit 1; fi` });
    S.seedWindow(world, 4);
    const wt = path.join(world.dir, 'wt-last');

    const seeded = [];
    for (let index = 1; index <= 3; index += 1) {
      const name = `b${index}`;
      const files = { [`a${index}.txt`]: `${index}\n` };
      if (index === 3) files['bad3.txt'] = 'bad\n';
      const tip = S.makeBranch(world.repo, name, files, `${name}: add a${index}`);
      seeded.push(S.seedJob(world, { branch: name, tip, atMs: Date.now() - (20 - index) * 1000 }));
    }
    S.makeBranch(world.repo, 'b4', { 'a4.txt': 'four\n' }, 'b4: add a4');
    S.addWorktree(world.repo, wt, 'b4');

    const submit = await S.landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const lastId = S.payloadOf(submit).jobId;

    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 4);
    const byId = new Map(all.map((job) => [job.id, job]));
    const [j1, j2, j3] = seeded.map((job) => job.id);
    assert.strictEqual(byId.get(j1).state, 'landed', JSON.stringify(byId.get(j1)));
    assert.strictEqual(byId.get(j2).state, 'landed', JSON.stringify(byId.get(j2)));
    assert.strictEqual(byId.get(j3).state, 'failed', JSON.stringify(byId.get(j3)));
    assert.strictEqual(byId.get(j3).reason, 'gate_failed', 'the singleton FAIL is today’s path, unchanged');
    assert.strictEqual(byId.get(lastId).state, 'landed', JSON.stringify(byId.get(lastId)));

    // The sequence, read off the batch rows: [1234] FAIL, [12] PASS, [34] FAIL.
    const rows = await S.waitBatchRows(world, 3);
    assert.deepStrictEqual(rows.map((row) => row.members), [[j1, j2, j3, lastId], [j1, j2], [j3, lastId]]);
    assert.deepStrictEqual(rows.map((row) => row.verdict), ['FAIL', 'PASS', 'FAIL']);
    // …and the window on each verdict: halve, +1, halve — never below 1.
    assert.deepStrictEqual(rows.map((row) => [row.windowBefore, row.windowAfter]), [[4, 2], [2, 3], [3, 1]]);

    // 3 batch gates + the two singleton gates the bisected halves reach = 5 — not 4 (a re-gate) and
    // never more than N.
    assert.strictEqual(S.gateCount(world), 5, JSON.stringify(S.gateLines(world)));
    assert.strictEqual(S.readWindowSize(world), 1, 'after a FAIL the window is back to serial');
    assert.strictEqual(byId.get(j1).verdict, 'PASS');
    assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), byId.get(lastId).train);
    assert.deepStrictEqual(mkTelemetry.trainWorktreeNames(world), []);
    await S.waitNoRunner(world);
  });

  S.test('the bisected half goes back AHEAD of a job queued after it, and one `bisected` row is written per member', () => {
    const world = S.mkWorld();
    const members = [];
    for (let index = 1; index <= 4; index += 1) {
      const name = `b${index}`;
      const tip = S.branchWith(world.repo, name, `${name}.txt`, `${index}\n`);
      members.push(S.seedJob(world, { branch: name, tip, atMs: Date.now() - (20 - index) * 1000 }));
    }
    const later = S.seedJob(world, { branch: 'b9', tip: S.branchWith(world.repo, 'b9', 'b9.txt', 'z\n'), atMs: Date.now() });
    const half = members.slice(2);
    S.queue.requeueHalf(S.landingDir(world), half, { batchId: 'b-test', attempt: 2, batchMembers: members.map((job) => job.id) });

    for (const job of half) {
      const fresh = S.jobById(world, job.id);
      assert.strictEqual(fresh.state, 'queued');
      assert.strictEqual(fresh.batch.id, 'b-test');
      assert.strictEqual(fresh.batch.attempt, 2);
      assert.strictEqual(fresh.timestamps.started, undefined, 'the bisected half has not started');
    }
    // The order the RUNNER will consider: the half sorts by arrival (its ids are older), so it is
    // ahead of the job that was queued after it, with no extra ordering state.
    const runnable = S.queue.peekRunnable(S.landingDir(world), { targetTip: null });
    assert.deepStrictEqual(runnable, [members[0].id, members[1].id, ...half.map((job) => job.id), later.id]);
    assert.strictEqual(S.metricLines(world).filter((line) => line.reason === 'bisected').length, 2);
  });
});

// - --------------------------------------------------------------------
S.describe('a member that conflicts with the chain', () => {
  S.test('the conflicting member is skipped (still queued, its preview naming the chain head) and the others land in the same gate', async () => {
    const world = S.mkWorld();
    S.seedWindow(world, 3);
    const wt = path.join(world.dir, 'wt-last');

    // b1 and b2 both write `shared.txt`: b1 lands first and becomes the chain head, so b2's merge onto
    // the chain is a real conflict. b3 is independent and must land anyway.
    const t1 = S.branchWith(world.repo, 'b1', 'shared.txt', 'one\n');
    const t2 = S.branchWith(world.repo, 'b2', 'shared.txt', 'two\n');
    const j1 = S.seedJob(world, { branch: 'b1', tip: t1, atMs: Date.now() - 30000 });
    const j2 = S.seedJob(world, { branch: 'b2', tip: t2, atMs: Date.now() - 20000 });
    S.makeBranch(world.repo, 'b3', { 'b3.txt': 'three\n' }, 'b3: add b3');
    S.addWorktree(world.repo, wt, 'b3');

    const submit = await S.landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const j3 = S.payloadOf(submit).jobId;

    const landed = await S.waitUntil(() => {
      const a = S.jobById(world, j1.id);
      const c = S.jobById(world, j3);
      return a && c && S.TERMINAL.includes(a.state) && S.TERMINAL.includes(c.state) ? [a, c] : null;
    }, 60000, 'the two non-conflicting members to land');
    for (const job of landed) assert.strictEqual(job.state, 'landed', JSON.stringify(job));

    // ONE gate: the skip costs no second train.
    assert.strictEqual(S.gateCount(world), 1, JSON.stringify(S.gateLines(world)));
    const rows = await S.waitBatchRows(world, 1);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'PASS');
    assert.deepStrictEqual(rows[0].members, [j1.id, j3], 'the skipped member is not a member of the train');

    // The skip itself, in the runner's own words: the member was measured against the CHAIN HEAD and
    // was not carried into the train.
    const head = S.runOk(world.repo, ['rev-parse', 'b1']).trim();
    assert.match(mkTelemetry.runnerLogs(world), new RegExp(`job ${j2.id}: conflicts with the train chain at ${head.slice(0, 12)} — skipped \\(shared\\.txt\\)`),
      mkTelemetry.runnerLogs(world));

    // The skipped member is NOT failed and NOT landed: the queue keeps it, carrying the preview the
    // skip wrote. Because the runner then finds it alone in the queue, it reaches the ordinary
    // singleton conflict verdict — still `blocked (conflict)`, exactly as before this change.
    const skipped = await S.waitUntil(() => {
      const job = S.jobById(world, j2.id);
      return job && job.conflictPreview && job.conflictPreview.paths.length ? job : null;
    }, 60000, 'the conflicting member to carry its preview');
    assert.deepStrictEqual(skipped.conflictPreview.paths, ['shared.txt']);
    assert.notStrictEqual(skipped.state, 'landed', JSON.stringify(skipped));
    // The preview's base is the chain the skip was measured against, or the target the post-landing
    // sweep re-measured it on (which is built on that chain head) — never an unrelated commit.
    const train = S.jobById(world, j3).train;
    assert.ok([head, train, S.runOk(world.repo, ['rev-parse', 'main']).trim()].includes(skipped.conflictPreview.base),
      `preview base ${skipped.conflictPreview.base} must name the chain head ${head} or a commit built on it`);
    assert.doesNotThrow(() => S.runOk(world.repo, ['merge-base', '--is-ancestor', head, skipped.conflictPreview.base]),
      'the chain head is an ancestor of the preview’s base');
    assert.strictEqual(S.runOk(world.repo, ['rev-parse', 'main']).trim(), train);
    assert.deepStrictEqual(mkTelemetry.trainWorktreeNames(world), []);
    await S.waitNoRunner(world);
  });
});

// - (last sentence) ----------------------------------------------
S.describe('a proven tip lands alone', () => {
  S.test('a PROVEN head lands first and alone; the two jobs behind it batch together in one gate', async () => {
    const world = S.mkWorld();
    S.seedWindow(world, 2);
    fs.writeFileSync(path.join(world.dir, 'pass.log'), '[test-gate] VERDICT: PASS\n');
    const wt = path.join(world.dir, 'wt-last');

    const t1 = S.branchWith(world.repo, 'b1', 'b1.txt', 'one\n');
    S.recordProofFor(world, t1, world.base);
    const j1 = S.seedJob(world, { branch: 'b1', tip: t1, atMs: Date.now() - 30000 });
    const t2 = S.branchWith(world.repo, 'b2', 'b2.txt', 'two\n');
    const j2 = S.seedJob(world, { branch: 'b2', tip: t2, atMs: Date.now() - 20000 });
    S.makeBranch(world.repo, 'b3', { 'b3.txt': 'three\n' }, 'b3: add b3');
    S.addWorktree(world.repo, wt, 'b3');

    const submit = await S.landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const j3 = S.payloadOf(submit).jobId;

    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 3);
    const first = S.jobById(world, j1.id);
    assert.strictEqual(first.state, 'landed', JSON.stringify(first));
    assert.strictEqual(first.verdict, 'PROVEN', 'the proof chain, not a gate verdict');
    assert.strictEqual(first.batch, undefined, 'a proven job is never a batch member — no batch field at all');
    assert.strictEqual(first.train, t1, 'the tip is its own train');

    // The two behind it still batch — ONE gate for the pair, and the proven job is in no batch row.
    assert.strictEqual(S.gateCount(world), 1, JSON.stringify(S.gateLines(world)));
    const rows = await S.waitBatchRows(world, 1);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.deepStrictEqual(rows[0].members, [j2.id, j3]);
    for (const id of rows[0].members) {
      const job = S.jobById(world, id);
      assert.strictEqual(job.state, 'landed', JSON.stringify(job));
      assert.strictEqual(job.batch.members.length, 2);
    }
    assert.ok(!rows[0].members.includes(j1.id), 'the proven job appears in no batch row');
    await S.waitNoRunner(world);
  });
});

// - --------------------------------------------------------------------
S.describe('waitSeconds', () => {
  S.test('a lone job waits for company and a submit inside the wait joins the SAME batch — one gate, two landed', async () => {
    const world = S.mkWorld({ batch: { max: 8, waitSeconds: 5 } });
    S.seedWindow(world, 8);
    S.makeBranch(world.repo, 'b1', { 'a1.txt': 'one\n' }, 'b1: add a1');
    S.makeBranch(world.repo, 'b2', { 'a2.txt': 'two\n' }, 'b2: add a2');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const wt2 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');

    const first = await S.landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(first.code, 0, first.err);
    const firstId = S.payloadOf(first).jobId;
    // Inside `waitSeconds`: the runner holds the lease and the lone job, polling for company.
    await S.waitUntil(() => fs.existsSync(S.leasePathOf(world)), 10000, 'the runner to take the lease');
    assert.strictEqual(S.gateCount(world), 0, 'the lone job is waiting, not gating');
    const second = await S.landAsync(world, wt2, ['submit', '--json'], {});
    assert.strictEqual(second.code, 0, second.err);
    const secondId = S.payloadOf(second).jobId;

    const all = await S.waitAllTerminal(world);
    assert.strictEqual(all.length, 2);
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', JSON.stringify(job));
      assert.ok(job.batch, `${job.id} joined the batch: ${JSON.stringify(job.batch)}`);
      assert.strictEqual(job.batch.members.length, 2, `${job.id} joined the batch: ${JSON.stringify(job.batch)}`);
    }
    assert.strictEqual(S.gateCount(world), 1, 'two members, one gate');
    const rows = await S.waitBatchRows(world, 1);
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual(rows[0].members.slice().sort(), [firstId, secondId].sort());
    await S.waitNoRunner(world);
  });

  S.test('waitSeconds 0 never waits: a lone job is gated immediately', async () => {
    const world = S.mkWorld({ batch: { max: 8, waitSeconds: 0 } });
    S.seedWindow(world, 8);
    S.makeBranch(world.repo, 'b1', { 'a1.txt': 'one\n' }, 'b1: add a1');
    const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await S.landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await S.waitTerminal(world, S.payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.batch, undefined, 'a window of one writes no batch field');
    assert.strictEqual(S.gateCount(world), 1);
  });
});