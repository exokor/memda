// @test-inputs: ../lib/landing/triage.js ../lib/landing/config.js ../lib/landing/failure-identity.js ../lib/landing/train.js ../lib/landing/batch-runner.js ../lib/landing/never-block.js ../lib/landing/never-block-settle.js ../lib/landing/fix-request.js helpers/landing-world.js ../../../tools/test-runner-adapter.js ../../../tools/deps-doctor.js ../lib/landing/batch-runner/ ../../../tools/test-runner-adapter/

'use strict';

// Acceptance: the LINT half of the base check, and the INCONCLUSIVE verdict.
//
// `triageFailures` refuses lints outright ('lint failures are not rerun on base'), so a lint line main
// is already red on names no culprit and clears nothing — every round re-halves the same batch. The fix
// re-runs each lint identity in a base worktree and routes it like a test file.
//
// Everything runs on a scratch repository under os.tmpdir() (`tests/helpers/landing-world.js`), with a
// TOY gate committed in it — never this repository's own suite, never the live landing root. The toy
// gate is the counter: it appends one line to `$LAND_SENTINEL_DIR/tc-gates.log` per run, which is what
// "one gate, 0 halvings" is measured against.
//
// Tier: integration (a real git repo, real worktrees, the real runner). The gate is a shell script the
// world commits, exactly as the existing landing tests drive `fixtures/landing/gate-sentinel.sh`.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const queue = require('../lib/landing/queue');
// Layout names come from the layout itself (layout-literal-lint): a test may not spell a project
// directory or the bin directory, both of which the OSS export moves.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { binDirName } = require('@memda/shared/repo-root');

const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

const batchRunner = require('../lib/landing/batch-runner');
const triage = require('../lib/landing/triage');
const train = require('../lib/landing/train');
const failureIdentity = require('../lib/landing/failure-identity');
// The unlimited `maxFiles` spelling, taken from the module that validates it — never re-spelled
// here, so the test cannot agree with a typo.
const landingConfig = require('../lib/landing/config');
const TRIAGE_UNLIMITED = landingConfig.TRIAGE_MAX_FILES_UNLIMITED;
// The DECISION half of the same count-limit rule — the per-unit quarantine set and the `forward` plan
// that names the non-quarantinable half of one red. Moved here from `tests/landing-never-block.test.js`
// (over its 1500-line cap); same unit tier, same subject (the count limit between a verdict and the
// ledger), so it lives with the `maxFiles: 'unlimited'` suite above.
const never = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const fixRequest = require('../lib/landing/fix-request');

test('an unproven base replay cannot authorize landing, attribution or a flake re-gate', () => {
  for (const known of [
    { baseRed: ['known.test.js'], newFailing: [] },
    { baseRed: [], newFailing: ['known.test.js'] },
  ]) {
    const decision = triage.decideAfterTriage({ triage: {
      skipped: null, lint: false, failing: ['known.test.js', 'unknown.test.js'],
      ...known, unknown: ['unknown.test.js'], phasesCut: false,
    } });
    assert.strictEqual(decision.action, 'unproven');
    assert.deepStrictEqual(decision.unknown, ['unknown.test.js']);
  }
});

test('a structured base assertion failure does not certify debt through a file-level candidate label', async (t) => {
  const file = `${CTM_DIR}/tests/assertion-witness.test.js`;
  const scratch = mkTmp('base-assertion-witness-');
  const logPath = path.join(scratch, 'base.log');
  const output = '\n[test-suite] FAILED (1 file(s)):\n  - tests/assertion-witness.test.js: terminal attempt failed\n';
  fs.writeFileSync(logPath, output);
  t.mock.method(train, 'rerunOnBase', async () => ({
    ranFiles: [file], failedOnBase: [file], unknown: [], aborted: false,
    caseFailures: { [file]: ['the original assertion'] }, seconds: 0, logPath,
  }));
  const record = await triage.triageFailures({
    workdir: scratch, base: 'base', root: scratch, jobId: 'assertion-witness', logText: output,
    config: { triage: { maxFiles: 8 }, cachePaths: [] },
  });
  assert.deepStrictEqual(record.baseRed, [], 'a wrapper label is not proof of the candidate assertion');
  assert.deepStrictEqual(record.newFailing, []);
  assert.deepStrictEqual(record.unknown, [file]);
  assert.strictEqual(triage.decideAfterTriage({ triage: record }).action, 'unproven');
});
const { createWorldRegistry } = require('./helpers/landing-world');

const {
  mkWorld, mkTmp, seedJob, branchWith, runOk, landingDir, jobs, queueOrder, metricLines, sentinelPath, commitFile, cleanup,
} = createWorldRegistry();

// --- pure-decision fixtures (moved verbatim from tests/landing-never-block.test.js) ----------------
// The unit constructors `never-block.js#decide` is driven with; they mirror `failure-attribution`'s own
// shapes, so a decision test cannot invent a unit the real builder never mints.
function testUnit(file, cases = [], over = {}) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase: '', key: file }),
    phase: '',
    file,
    cases,
    paths: [file],
    ...over,
  };
}

function staticUnit(paths, over = {}) {
  return {
    kind: 'static',
    identityKey: failureIdentity.identityKey({ kind: 'phase', phase: 'privacy', key: 'privacy' }),
    phase: 'privacy',
    file: null,
    cases: [],
    paths,
    ...over,
  };
}

function membersOf(...ids) {
  return ids.map((id) => ({ id, jobId: id, tip: `tip-${id}` }));
}

function touchers(pairs) {
  const map = new Map();
  for (const [file, ids] of pairs) map.set(file, new Set(ids));
  return map;
}

function input(over = {}) {
  return {
    units: [],
    unattributable: [],
    skipped: null,
    members: [],
    pathTouchers: new Map(),
    regenerateOwner: () => null,
    counts: { lastHour: 0, lastDay: 0 },
    caps: never.CODE_RED_DEFAULTS,
    ...over,
  };
}

// The scratch test file the mixed-red settle case's log names (`never-block-settle.js` reads it off the log).
const SCRATCH_TEST = `${CTM_DIR}/tests/never-block-scratch.test.js`;

test('one root replay uses the existing adapter config with original budgets and cache policy', async (t) => {
  const root = path.resolve(__dirname, '..', '..', '..');
  const scratch = mkTmp('base-replay-config-');
  const routed = train.launcherFor('tests/example.test.js');
  const evidence = mkTmp('base-replay-evidence-');
  const blockingWrite = t.mock.method(fs, 'writeFileSync', () => {
    assert.fail('base replay config must finish through asynchronous filesystem I/O');
  });
  let launch;
  try {
    launch = await train.baseReplayCommand({ id: 'root', launcher: routed.launcher, files: [routed.file] },
      root, scratch, evidence, 'diagnostic');
  } finally {
    blockingWrite.mock.restore();
  }
  assert.ok(launch.command.includes('test-runner-adapter.js'));
  assert.ok(!launch.command.includes('with-test-slots.js'));
  const config = JSON.parse(fs.readFileSync(path.join(scratch, 'root-config.json'), 'utf8'));
  assert.deepStrictEqual(config.files, ['tests/example.test.js']);
  assert.strictEqual(config.projectRoot, root);
  assert.strictEqual(config.repoRoot, root);
  assert.strictEqual(config.concurrency, 1);
  assert.strictEqual(config.attempts, 1);
  for (const key of ['baseEnv', 'gateInvocation', 'fileTimeoutMs', 'noCache']) {
    assert.ok(!Object.hasOwn(config, key), `${key} is not overridden`);
  }
});

test('partial, interrupted and infrastructure base results cannot certify other files', () => {
  const file = 'tests/subject.test.js';
  const named = { tests: [file] };
  const anonymous = { tests: [] };
  const ok = { status: 0, error: null, signal: null, timedOut: false, aborted: false };
  assert.strictEqual(train.replayVerdict(file, { ...ok, status: 1 }, anonymous, null, false), 'unproven');
  assert.strictEqual(train.replayVerdict(file, { ...ok, status: 1 }, named, null, false), 'failed');
  assert.strictEqual(train.replayVerdict(file, ok, anonymous, null, false), 'passed');
  assert.strictEqual(train.replayVerdict(file, ok, anonymous, null, true), 'unproven');
  for (const change of [{ timedOut: true }, { aborted: true }, { signal: 'SIGTERM' }, { error: new Error('spawn') }]) {
    assert.strictEqual(train.replayVerdict(file, { ...ok, ...change }, named, null, false), 'unproven');
  }
  assert.strictEqual(train.replayVerdict(file, { ...ok, status: 1 }, anonymous,
    { verdict: 'PASS', tests: [{ file, verdict: 'CACHED', cacheDecision: 'hit' }] }, true), 'unproven');
  assert.strictEqual(train.replayVerdict(file, ok, anonymous,
    { verdict: 'PASS', tests: [{ file, verdict: 'PASS', attempts: [] }] }, true), 'unproven');
});

// --- the toy lint and the two toy gates ------------------------------------------------------------

// A lint that reports the SAME violation on any tree it runs in — which is exactly the base-red case's "base
// already violates the toy lint the same way". Committed on the world's base commit, so the base
// worktree and the train worktree both carry it and neither changes what it prints.
const TOY_LINT = `'use strict';
// A toy lint: one frozen file, measured the same way on every tree.
process.stdout.write('[tc-lint] failed\\n');
process.stdout.write('  - ${CTM_DIR}/frozen.txt: 11 lines exceeds its freeze 3 (frozen files only shrink)\\n');
process.exit(1);
`;

// The command is spelled through the layout's own bin-dir name ('bin' here, 'tools' in the OSS
// export): this string is both the gate's log row and the command the base check reruns, so a literal would
// name a file the exported tree does not have.
const TOY_LINT_CMD = `node ${BIN_DIR}/tc-lint.js`;

// One lint phase, one failing lint command, exit 1 — the line shapes of the real gate
// (tools/test-gate.sh:1547 `[test-gate] >>> <phase>`, :593 `failing: phase=`, tools/lint-parallel.js:561).
const LINT_GATE = `#!/bin/sh
# The toy gate for the base-red case: the ctm-lint phase fails, and the ONLY thing it names is a lint command.
[ -n "$LAND_SENTINEL_DIR" ] && echo "gate $(basename "$LAND_TRAIN")" >> "$LAND_SENTINEL_DIR/tc-gates.log"
echo "[test-gate] >>> ctm-lint"
echo "[test-gate]   (cd ${CTM_DIR} && npm run lint)"
echo "[lint-parallel] FAIL ${TOY_LINT_CMD} (12ms)"
cd ${CTM_DIR} || exit 2
node ${BIN_DIR}/tc-lint.js
echo "[test-gate] 1 script, 1 failed, wall 12ms, slowest: ${TOY_LINT_CMD} (12ms)"
echo "[test-gate] failing: phase=ctm-lint rc=1 at=2026-11-10T00:00:00Z"
exit 1
`;

// The same gate with its verdict REMOVED: a real phase header, prose, exit 1, and not one test row and
// not one lint row anywhere in the log. This is the INCONCLUSIVE case — the gate ran and judged nothing
// that can be named, so there is nothing to eject and nothing to halve.
const BLIND_GATE = `#!/bin/sh
[ -n "$LAND_SENTINEL_DIR" ] && echo "gate $(basename "$LAND_TRAIN")" >> "$LAND_SENTINEL_DIR/tc-gates.log"
echo "[test-gate] >>> ctm-lint"
echo "[test-gate]   (cd ${CTM_DIR} && npm run lint)"
echo "some tooling chatter, then the phase died without naming anything"
exit 1
`;

// --- the world -------------------------------------------------------------------------------------

function toyWorld(gateScript) {
  const world = mkWorld({ gateRun: '/bin/sh tc-gate.sh' });
  fs.writeFileSync(path.join(world.repo, 'tc-gate.sh'), gateScript);
  fs.mkdirSync(path.join(world.repo, CTM_DIR, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(world.repo, CTM_DIR, BIN_DIR, 'tc-lint.js'), TOY_LINT);
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'toy gate + toy lint']);
  // The gate runs against the branch's merge base, and the toy files were committed after `mkWorld`.
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  return world;
}

function seedTwo(world) {
  const seeded = [];
  for (const name of ['t1', 't2']) {
    const tip = branchWith(world.repo, name, `${name}.txt`, `${name}\n`);
    seeded.push(seedJob(world, { branch: name, tip, atMs: Date.now() - 20000 + seeded.length * 1000 }));
  }
  return seeded;
}

function ctxOf(world) {
  return { cwd: world.repo, top: world.repo, common: path.join(world.repo, '.git'), root: landingDir(world) };
}

// The gate reads `$LAND_SENTINEL_DIR`, which `landEnv` exports to land.js CHILDREN. These cases run the
// runner IN-PROCESS, so the variable is set here for the length of the case (same seam land-gate.test.js
// uses for the sentinel gate).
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

function tcGates(world) {
  try {
    return fs.readFileSync(sentinelPath(world, 'tc-gates.log'), 'utf8').split('\n').filter(Boolean);
  } catch (error) {
    /* expected: the toy gate has not run in this world yet */
    return [];
  }
}

// The runner's own dependency table, with `runJob` (the SINGLETON tail of a bisection) stubbed: a case
// that took that path is a FAIL of this case, and the stub records it instead of quietly requeueing.
function configureRunner(progress, singletonTails) {
  batchRunner.configure({
    progress: (line) => progress.push(String(line)),
    submitterWorkdir: (ctx, job) => (job && job.submittedBy && job.submittedBy.cwd) || ctx.cwd,
    runJob: async (ctx, job) => {
      singletonTails.push(job.id);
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

async function round(world, ctx, window = 2) {
  const members = queue.takeNextBatch(ctx.root, { targetTip: world.base, window });
  if (!members.length) return [];
  return batchRunner.runTrain(ctx, members, 'test-token', new AbortController().signal);
}

function batchRows(world) {
  return metricLines(world).filter((line) => line.event === 'batch');
}

function mainRedRecords(world) {
  const dir = path.join(landingDir(world), 'main-red');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: nothing has been promoted main-red in this world */
    return [];
  }
  return names.map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

function triageConfig(overrides = {}) {
  return { triage: { maxFiles: 8 }, cachePaths: [], gates: [], ...overrides };
}

// The gate transcript the runner would have written, in the toy gate's own shape.
const LINT_LOG = [
  '[test-gate] >>> ctm-lint',
  `[lint-parallel] FAIL ${TOY_LINT_CMD} (12ms)`,
  `  - ${CTM_DIR}/frozen.txt: 11 lines exceeds its freeze 3 (frozen files only shrink)`,
  '[test-gate] failing: phase=ctm-lint rc=1 at=2026-11-10T00:00:00Z',
].join('\n');

after(async () => {
  await cleanup();
});

test('unreadable lint replay evidence stays unproven instead of becoming a new failure', async (t) => {
  const world = toyWorld(LINT_GATE);
  const cmd = TOY_LINT_CMD;
  for (const result of [
    { status: null, error: new Error('spawn failed') },
    { status: null, signal: 'SIGTERM' },
    { status: null, timedOut: true },
    { status: 1, output: "Error: Cannot find module 'base-parser'\n" },
  ]) {
    const mock = t.mock.method(train, 'runShell', async (_command, options) => {
      if (result.output) fs.writeSync(options.logFd, result.output);
      return result;
    });
    let record;
    try {
      record = await triage.triageFailures({
        workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'unknown-lint',
        logText: LINT_LOG, config: triageConfig(), signal: new AbortController().signal,
      });
      const candidateLog = path.join(world.repo, 'candidate.log');
      fs.writeFileSync(candidateLog, LINT_LOG);
      const diagnosis = await triage.triageFailedJob({ root: landingDir(world) }, {
        workdir: world.repo, built: { base: world.base }, config: triageConfig(), job: { id: 'lint-singleton' },
        cached: false, reason: 'gate_failed', jobVerdict: 'FAIL', logFile: candidateLog, gateSeconds: 1,
      });
      assert.strictEqual(diagnosis.landBaseRed, false);
      assert.strictEqual(diagnosis.requeued, false);
      assert.strictEqual(triage.reasonAfterTriage(diagnosis, 'gate_failed'), 'base_unproven');
    } finally {
      mock.mock.restore();
    }
    assert.deepStrictEqual(record.lintBaseRed, []);
    assert.deepStrictEqual(record.lintNew, [], 'unreadable base lint is not an introduced violation');
    assert.deepStrictEqual(record.unknown, [cmd]);
    assert.strictEqual(triage.decideAfterTriage({ triage: record }).action, 'unproven');
  }
});

// ==================================================================================================
// Base already violates the toy lint: base-red, landed, ZERO halvings
// ==================================================================================================

describe('a lint main is already red on is main’s debt, not the train’s', () => {
  test('triage re-runs the lint on base and classifies it baseRed', async () => {
    const world = toyWorld(LINT_GATE);
    const record = await triage.triageFailures({
      workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'ac2b-triage',
      logText: LINT_LOG, config: triageConfig(), signal: new AbortController().signal,
    });
    // The lint identity was checked against base (the record is not `skipped`), and base reproduced the
    // very same violation line — the exact opposite of the deleted 'lint failures are not rerun on base'.
    assert.strictEqual(record.skipped, null, `the lint pass reached a verdict: ${record.skipped}`);
    assert.strictEqual(record.lint, true);
    assert.deepEqual(record.failing, []);
    assert.deepEqual(record.lintBaseRed, [TOY_LINT_CMD]);
    assert.deepEqual(record.lintNew, []);
    assert.equal(record.triage.base, world.base);
    assert.deepEqual(record.triage.cmds, [TOY_LINT_CMD]);
    // The rerun really ran a command: its output is appended to the job log under its own header.
    const log = fs.readFileSync(path.join(landingDir(world), 'logs', 'ac2b-triage.log'), 'utf8');
    assert.match(log, /\[triage\] lint rerun on base /);
    assert.match(log, /\[tc-lint\] failed/);
    // …and the base check's decision is `land_base_red`, not a halving.
    assert.deepStrictEqual(triage.decideAfterTriage({ triage: record }), {
      action: 'land_base_red', baseRed: [], lintBaseRed: [TOY_LINT_CMD],
    });
  });

  test('the batch lands the train after ONE gate, with 0 halvings', async () => {
    const world = toyWorld(LINT_GATE);
    const restore = sentinelEnv(world);
    try {
      const seeded = seedTwo(world);
      const ctx = ctxOf(world);
      const progress = [];
      const singletonTails = [];
      configureRunner(progress, singletonTails);

      const landed = await round(world, ctx);
      assert.strictEqual(landed.length, 2, `both members were settled: ${JSON.stringify(landed)}`);
      assert.deepStrictEqual(singletonTails, [], 'no member reached the singleton tail — nothing was halved');

      // ONE gate — the loop this fix exists to stop never re-runs the batch per lint line.
      assert.strictEqual(tcGates(world).length, 1, `one gate: ${tcGates(world).join(' | ')}`);

      // Nothing is left to take, and nothing was requeued: a landing is not a round of bisection.
      assert.deepStrictEqual(queueOrder(world), [], 'no member was requeued');
      const finished = jobs(world).filter((job) => seeded.some((member) => member.id === job.id));
      assert.strictEqual(finished.length, 2);
      for (const job of finished) {
        assert.strictEqual(job.state, 'landed', `${job.id} landed`);
        assert.strictEqual(job.reason, 'landed_base_red');
        assert.strictEqual(job.verdict, 'FAIL', 'a base-red landing is never recorded as a PASS');
        assert.strictEqual(job.starts.count, 1, `${job.id} was started exactly once`);
        assert.deepStrictEqual(job.baseRed, []);
      }

      // The batch's one row says why a FAILing train landed anyway, and names the lint debt.
      const rows = batchRows(world);
      assert.strictEqual(rows.length, 1, JSON.stringify(rows));
      assert.strictEqual(rows[0].reason, 'landed_base_red');
      assert.strictEqual(rows[0].verdict, 'FAIL');
      assert.deepStrictEqual(rows[0].lintBaseRed, [TOY_LINT_CMD]);
      assert.deepStrictEqual(rows[0].baseRed, []);
      assert.strictEqual(rows[0].mainRed, 1, 'one main-red record was opened');

      // The debt is VISIBLE — one record per base-red identity, keyed by the lint command.
      const records = mainRedRecords(world);
      assert.deepStrictEqual(records.map((record) => record.file), [TOY_LINT_CMD]);
      assert.strictEqual(records[0].base, world.base);
      assert.strictEqual(records[0].count, 1);

      assert.ok(
        progress.some((line) => /base-red \(0 file\(s\), 1 lint command\(s\)/.test(line)),
        `the promotion names the lint debt: ${progress.join(' | ')}`,
      );
    } finally {
      restore();
    }
  });
});

// ==================================================================================================
// An unreadable log is INCONCLUSIVE, never bisect
// ==================================================================================================

describe('a log that names no failure is never halved blind', () => {
  test('decideFailedBatch refuses to halve a gate transcript that names nothing', () => {
    const text = `[test-gate] >>> ctm-lint\n[test-gate]   (cd ${CTM_DIR} && npm run lint)\nsome chatter\n`;
    const identities = failureIdentity.identitiesFromLog(text);
    assert.deepStrictEqual(identities.identities, []);
    assert.strictEqual(identities.readable, false);
    assert.strictEqual(identities.sawGatePhase, true, 'this IS a gate transcript — it named nothing');
    assert.deepStrictEqual(
      batchRunner.decideFailedBatch({ logText: text, rounds: {}, attributeEnabled: true }),
      { action: 'inconclusive', reason: 'unreadable', identities: [] },
    );
    // An unreadable log is never `bisect`, whatever the rounds say.
    for (const rounds of [{}, { ejectUsed: true }, { noFailFastUsed: true }]) {
      assert.strictEqual(batchRunner.decideFailedBatch({ logText: text, rounds, attributeEnabled: true }).action, 'inconclusive');
    }
  });

  test('the batch HOLDS the members through the existing INCONCLUSIVE path', async () => {
    const world = toyWorld(BLIND_GATE);
    const restore = sentinelEnv(world);
    try {
      const seeded = seedTwo(world);
      const ctx = ctxOf(world);
      const progress = [];
      const singletonTails = [];
      configureRunner(progress, singletonTails);

      const result = await round(world, ctx);
      assert.deepStrictEqual(result, [], 'nothing was settled by an unreadable run');
      assert.deepStrictEqual(singletonTails, [], 'the singleton tail is never reached from INCONCLUSIVE');
      assert.strictEqual(tcGates(world).length, 1);

      // The window is untouched and the members are HELD: an unreadable run judged nothing, so it is
      // not a verdict about how wide the next train should be.
      const held = jobs(world).filter((job) => seeded.some((member) => member.id === job.id));
      assert.strictEqual(held.length, 2);
      for (const job of held) {
        assert.strictEqual(job.state, 'queued', `${job.id} is held, not failed`);
        assert.strictEqual(job.inconclusiveAttempts, 1);
        assert.ok(job.retryNotBefore > Date.now(), `${job.id} carries the hold deadline`);
      }
      assert.deepStrictEqual(queueOrder(world).sort(), seeded.map((job) => job.id).sort(), 'still queued, in order');

      const rows = batchRows(world);
      assert.strictEqual(rows.length, 1, JSON.stringify(rows));
      assert.strictEqual(rows[0].verdict, 'INCONCLUSIVE');
      assert.strictEqual(rows[0].reason, 'unreadable');
      assert.deepStrictEqual(rows[0].identities, []);
      assert.strictEqual(rows[0].windowBefore, rows[0].windowAfter, 'the window was not halved');
    } finally {
      restore();
    }
  });
});

// ==================================================================================================
// The lint rerun is bounded by config.triage.lintTimeoutMs and by the signal
// ==================================================================================================

describe('the lint rerun is bounded by its own timeout and the job signal', () => {
  // The "toy lint" is a `sleep` tail whose LAST statement drops a marker: the rerun's contract is
  // `cd <base>/<project> && <cmd>`, so the command's identity in the log IS the thing that runs.
  //
  // "The bound fired" is read from the marker that never appears, never from elapsed wall clock: a
  // budget assertion (`Date.now() - started < 4s`) is exactly what test-timing-lint TM-2 forbids,
  // because a loaded box can fail it — while a missing marker is causal (the shell was killed before
  // its own last statement) and no amount of load can fake it.
  const TICKS = fs.mkdtempSync(path.join(os.tmpdir(), 'land-triage-tick-'));
  const sleepLint = (name) => {
    const marker = path.join(TICKS, name);
    // `&&`, not `;`: the marker means "the 5 s command COMPLETED". With `;` a loaded box could let the
    // shell outlive a killed (or never-started) `sleep` and still write the marker.
    return { cmd: `sleep 5 && echo survived > ${marker}`, marker };
  };
  const sleepLog = (cmd) => [
    '[test-gate] >>> ctm-lint',
    `[lint-parallel] FAIL ${cmd} (5ms)`,
    `  - ${CTM_DIR}/frozen.txt: 11 lines exceeds its freeze 3 (frozen files only shrink)`,
  ].join('\n');

  after(() => {
    fs.rmSync(TICKS, { recursive: true, force: true });
  });

  test('lintTimeoutMs (here 400 ms) kills the lint and is never read as base-red', async () => {
    const world = toyWorld(LINT_GATE);
    const { cmd, marker } = sleepLint('timeout');
    const record = await triage.triageFailures({
      workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'ac2d-timeout',
      logText: sleepLog(cmd), config: triageConfig({ triage: { maxFiles: 8, lintTimeoutMs: 400 } }),
      signal: new AbortController().signal,
    });
    assert.strictEqual(fs.existsSync(marker), false, 'the 400 ms bound killed the 5 s lint before its last statement');
    // The bound preserves the actual candidate failure without inventing a base verdict or blame.
    assert.deepStrictEqual(record.lintBaseRed, []);
    assert.deepStrictEqual(record.lintNew, []);
    assert.deepStrictEqual(record.unknown, [cmd]);
    assert.strictEqual(triage.decideAfterTriage({ triage: record }).action, 'unproven');
    assert.strictEqual(record.skipped, null, 'the attempted diagnostic is retained with unknown evidence');
  });

  test('an aborted rerun is not a verdict at all', async () => {
    const world = toyWorld(LINT_GATE);
    const { cmd, marker } = sleepLint('aborted');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 250);
    let record;
    try {
      record = await triage.triageFailures({
        workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'ac2d-abort',
        logText: sleepLog(cmd), config: triageConfig(), signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    assert.strictEqual(fs.existsSync(marker), false, 'the signal reached the child process group');
    assert.match(String(record.skipped), /the base lint rerun was stopped/);
    assert.deepStrictEqual(record.lintBaseRed, [], 'a stopped diagnosis classifies nothing');
    assert.deepStrictEqual(record.lintNew, []);
    // Stopped evidence cannot authorize landing, blame or a flake re-gate.
    assert.deepStrictEqual(record.unknown, [cmd]);
    assert.strictEqual(triage.decideAfterTriage({ triage: record }).action, 'unproven');
  });

  test('the rerun’s cwd is the identity’s project directory, not the tree root', async () => {
    const world = toyWorld(LINT_GATE);
    const { cmd } = sleepLint('cwd');
    await triage.triageFailures({
      workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'ac2d-cwd',
      logText: sleepLog(cmd), config: triageConfig({ triage: { maxFiles: 8, lintTimeoutMs: 400 } }),
      signal: new AbortController().signal,
    });
    // `PHASE_PROJECT` is the ONLY source of that directory — a phase this module does not know becomes a
    // `phase` identity and runs no command at all (asserted in landing-failure-identity.test.js).
    const log = fs.readFileSync(path.join(landingDir(world), 'logs', 'ac2d-cwd.log'), 'utf8');
    assert.ok(log.includes(`$ (cd ${CTM_DIR} && sleep 5 && echo survived > `), `the rerun announced its own cwd: ${log}`);
    assert.match(log, /\[triage\] lint rerun on base [0-9a-f]{12}/);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════
// THE UNLIMITED `maxFiles` SPELLING.
//
// The count-limit rule removes the count limit between a red verdict and a ledger entry. A verdict naming
// more files than the budget (`triage.maxFiles`) SKIPS the base rerun, so nothing is classified — and
// nothing can be quarantined.
//
// `0` may NOT become the new default. `triage.js` reads `!(config.triage.maxFiles > 0)` as "the base
// rerun is OFF" (its own skip line says so, and `landing.triage: false` normalizes to exactly that), so
// an unlimited budget needs its own token. The spelling is the STRING `'unlimited'`, validated by
// `config.js#normalizeTriage`, and read back as a NUMBER in exactly one place
// (`triage.js#maxFilesBudget`) — because `'unlimited' > 0` is FALSE, which is the collision this file
// pins first.
// ════════════════════════════════════════════════════════════════════════════════════════════════════

describe("`maxFiles: 'unlimited'` is its own spelling, never the `> 0` 'rerun off' case", () => {
  const NINE = Array.from({ length: 9 }, (unused, index) => `tests/many-${index}.test.js`);
  const manyLog = () => `\n[test-suite] FAILED (${NINE.length} file(s)):\n${NINE.map((file) => `  - ${file}: terminal attempt failed`).join('\n')}\n`;

  test('the spelling maps to a number in the ONE reader — the raw string is NOT `> 0`', () => {
    // The collision, stated as a fact: every reader asks `maxFiles > 0`, and the raw spelling fails it.
    assert.strictEqual('unlimited' > 0, false, 'the raw spelling fails the `> 0` test every reader uses');
    assert.strictEqual(triage.maxFilesBudget(TRIAGE_UNLIMITED), Infinity);
    assert.ok(triage.maxFilesBudget(TRIAGE_UNLIMITED) > 0, 'mapped, it is not "off"');
    assert.strictEqual(triage.maxFilesBudget(8), 8, 'an integer budget is passed through untouched');
    assert.strictEqual(triage.maxFilesBudget(0), 0, 'and 0 keeps its own meaning: the base rerun is off');
    assert.strictEqual(TRIAGE_UNLIMITED, 'unlimited');
  });

  test('9 failing files: the default budget SKIPS the base rerun, the unlimited spelling RUNS it', async (t) => {
    const scratch = mkTmp('triage-unlimited-');
    const logPath = path.join(scratch, 'base.log');
    fs.writeFileSync(logPath, manyLog());
    // The rerun is stubbed: this case is about WHETHER it is reached, not about a base verdict.
    const calls = [];
    t.mock.method(train, 'rerunOnBase', async (workdir, options) => {
      calls.push(options.files.slice());
      return { ranFiles: options.files.slice(), failedOnBase: [], unknown: [], aborted: false, caseFailures: {}, seconds: 0, logPath };
    });
    // The control: with the default budget the same log is REFUSED before the rerun — the 19 h brake.
    const bounded = await triage.triageFailures({
      workdir: scratch, base: 'base', root: scratch, jobId: 'bounded', logText: manyLog(),
      config: { triage: { maxFiles: 8 }, cachePaths: [] },
    });
    assert.strictEqual(bounded.skipped, '9 failing files > triage.maxFiles 8');
    assert.strictEqual(calls.length, 0, 'the bounded run never reached the rerun');
    // ...and with the unlimited spelling the same log is DIAGNOSED, never read as "the base rerun is off".
    const unlimited = await triage.triageFailures({
      workdir: scratch, base: 'base', root: scratch, jobId: 'unlimited', logText: manyLog(),
      config: { triage: { maxFiles: TRIAGE_UNLIMITED }, cachePaths: [] },
    });
    assert.strictEqual(unlimited.skipped, null, `the unlimited spelling must not read as "the base rerun is off": ${JSON.stringify(unlimited)}`);
    assert.strictEqual(calls.length, 1, 'the rerun ran');
    assert.strictEqual(calls[0].length, 9, 'and it ran for every file, with no count limit');
  });

  test('`0` still means the base rerun is OFF — the spelling did not take that meaning over', async (t) => {
    const scratch = mkTmp('triage-off-');
    const spy = t.mock.method(train, 'rerunOnBase', async () => {
      throw new Error('maxFiles: 0 must never reach the rerun');
    });
    const record = await triage.triageFailures({
      workdir: scratch, base: 'base', root: scratch, jobId: 'off', logText: manyLog(),
      config: { triage: { maxFiles: 0 }, cachePaths: [] },
    });
    assert.strictEqual(record.skipped, 'landing.triage.maxFiles is 0 (the base rerun is off)');
    assert.strictEqual(spy.mock.callCount(), 0);
  });

  test('config.js normalizes the spelling and still refuses anything else that is not an integer ≥ 0', () => {
    const world = mkWorld({ gateRun: '/bin/sh tc-gate.sh' });
    const configPath = path.join(world.repo, '.ctm.json');
    const base = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const write = (triage) => {
      fs.writeFileSync(configPath, `${JSON.stringify({ ...base, landing: { ...base.landing, triage } })}\n`);
      return landingConfig.loadLandingConfig(world.repo);
    };
    assert.strictEqual(write({ maxFiles: TRIAGE_UNLIMITED }).triage.maxFiles, TRIAGE_UNLIMITED, 'the spelling survives validation');
    assert.strictEqual(write({ maxFiles: 12 }).triage.maxFiles, 12);
    assert.strictEqual(write({}).triage.maxFiles, landingConfig.DEFAULT_TRIAGE_MAX_FILES);
    assert.strictEqual(landingConfig.DEFAULT_TRIAGE_MAX_FILES, 8, 'the default is NOT raised — the count-limit rule is not a default change');
    for (const bad of ['unlimited!', 'Infinity', -1, 1.5, null, true]) {
      assert.throws(
        () => write({ maxFiles: bad }),
        (error) => error && error.code === 'config_invalid',
        `maxFiles ${JSON.stringify(bad)} must be refused`,
      );
    }
  });
});

// The DECISION half
// of the same rule the `maxFiles: 'unlimited'` suite above pins — the count limit no longer stands
// between a red verdict and a ledger entry. Moved here from
// `tests/landing-never-block.test.js`, which was over its 1500-line cap; the two halves of the count-limit rule —
// the base rerun's budget and the quarantine set — now live in one host. Both files are the unit
// tier (`bin/run-test-suite.js` maps the tier by directory, not by file), so nothing changed tier.
// ════════════════════════════════════════════════════════════════════════════════════════════════════
// THE DECISION IS PER UNIT, AND ONE RED CARRIES BOTH HALVES.
//
// Policy: the count limit must not stand between a red verdict and a ledger entry —
// quarantine every unit that can be quarantined, ratchet failures included, and let other merges in.
//
// The vertical slice this replaces (`never-block.js` step 3/4) was ALL-OR-NOTHING:
//
//   const quarantinable = testUnits.length > 0 && !unattributable.length && testUnits.every((u) => u.file);
//   const untouched = testUnits.every((u) => (pathTouchers.get(u.file) || new Set()).size === 0);
//   if (skipped && !staticOnly && !(quarantinable && untouched)) return { action:'code_red', reason:'run_unresolved', units };
//
// ONE touched test unit, or ONE unattributable identity, vetoed the quarantine of every other unit, and
// the whole red degraded to `run_unresolved` → `code_red` → fix-forward: every unit went to a single fix
// request and none were quarantined — the brake this rule removes.
//
// The per-unit rule makes the decision PER UNIT and lets ONE red carry BOTH halves: `action: 'quarantine'` with
// the entries of the units that could be quarantined, and `forward: { reason, units, unattributable,
// members }` naming the units that could not (a file-less/static unit, an unattributable non-lint
// identity — a later change since made touched test units and lint identities quarantinable too). The quarantine branch sits ABOVE the `run_unresolved` guard and above the
// three rolling caps, so no count and no identity-kind test stands between a verdict and a ledger entry.
// The caps still bound ESCALATION — they no longer bound quarantine — and `0`-valued
// `triage.maxFiles` keeps its own meaning ("the base rerun is off", `tests/land-triage.test.js`).
//
// The settle half lives here because `tests/landing-never-block-settle.test.js` does not
// exist on this branch, and no new test file is added for it.
// ════════════════════════════════════════════════════════════════════════════════════════════════════

describe('one red, two halves: quarantine what can be quarantined, fix-forward the rest', () => {
  const FILE = `${CTM_DIR}/tests/never-block-mixed-untouched.test.js`;
  const TOUCHED = `${CTM_DIR}/tests/never-block-mixed-touched.test.js`;
  const SOURCE = `${CTM_DIR}/lib/landing/mixed-red.js`;
  // The `phase`-kind identity `failure-attribution.js#unitsFromFailure` cannot place at a file — the
  // identity key shape `phaseUnitsFrom` re-mints for the fix request (settle.js).
  const PHASE_KEY = 'phase\u0000export-layout\u0000export-layout';
  // A skip cause naming more files than the budget.
  const SKIP = '35 failing files > triage.maxFiles 8';
  const TWO = membersOf('A', 'B');

  test('a MIXED red quarantines the untouched test and fix-forwards the rest, in ONE decision', () => {
    const units = [
      testUnit(FILE, ['the untouched case']),
      testUnit(TOUCHED, ['the touched case']),
      staticUnit([SOURCE]),
    ];
    const decision = never.decide(input({
      units,
      unattributable: [PHASE_KEY],
      skipped: SKIP,
      sawGatePhase: true,
      members: TWO,
      pathTouchers: touchers([[TOUCHED, ['A', 'B']], [SOURCE, ['A']]]),
    }));
    // ...the QUARANTINE half: EVERY test unit that names a file. A later change
    // REBASED this, deliberately: the "nobody in V..tip touched the file" veto is
    // gone (step 2's fast revert already ran and found no single offender, so the red is main's debt), so
    // the touched test quarantines beside the untouched one, and its entry NAMES its touchers.
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.deepStrictEqual(decision.entries, [
      { file: FILE, test: 'the untouched case', evidenceHint: null },
      { file: TOUCHED, test: 'the touched case', evidenceHint: 'touched by A, B in V..tip' },
    ]);
    // ...the FIX-FORWARD half, carried by the SAME decision: what can name no ledger entry — the static
    // unit and the unattributable non-lint phase identity. Under the old all-or-nothing predicate these vetoed
    // the quarantine of `FILE` and this red quarantined nothing at all.
    assert.ok(decision.forward, 'the units that cannot be quarantined are NAMED, never dropped');
    assert.deepStrictEqual(decision.forward.units.map((unit) => unit.file), [null]);
    assert.deepStrictEqual(decision.forward.unattributable, [PHASE_KEY]);
    // The forward half names the toucher of ITS paths (SOURCE ← A); with no file-bearing multi-toucher
    // test left on it, its reason is step 6's `main_red`, not `test_multi_toucher`.
    assert.deepStrictEqual(decision.forward.members, ['A']);
    assert.strictEqual(decision.forward.reason, 'main_red');
    // ...and the decision still reports EVERY unit it was handed (the request names them all).
    assert.strictEqual(decision.units.length, 3);
  });

  test('a red whose only units are phase-shaped quarantines nothing and still reaches fix-forward', () => {
    // (i) a phase identity no unit could attribute: there is no file to write an entry for, so the
    //     decision is `fix_forward` with no `entries` and no `forward` half to claim.
    //
    //     A later change (merged here) RENAMED this reason from `main_red` to `main_red_no_units`, and the
    //     rename is the rule, not a loosening: a red that names no `test` unit is never a `code_red`, and
    //     the reason now says which shape was degraded. The action (`fix_forward`), the absent `entries`
    //     and the absent `forward` half are all unchanged — read this beside the never-block suite's own case, which
    //     asserts the identical rename for the identical shape.
    const phaseOnly = never.decide(input({ units: [], unattributable: [PHASE_KEY], sawGatePhase: true }));
    assert.strictEqual(phaseOnly.action, 'fix_forward', JSON.stringify(phaseOnly));
    assert.strictEqual(phaseOnly.reason, 'main_red_no_units');
    assert.strictEqual(phaseOnly.entries, undefined, 'no entry is minted for an identity that names no file');
    assert.strictEqual(phaseOnly.forward, undefined, 'and no second half is claimed');
    // (ii) a phase red that DID name its files (the `static`-unit shape `unitsFromFailure` builds) is
    //      likewise never quarantined — a static/lint unit is never a ledger entry (and the step-3a
    //      guard names the degradation `main_red_no_units`, since no unit of the red is a `test`).
    const staticRed = never.decide(input({ units: [staticUnit([SOURCE, `${CTM_DIR}/docs/x.html`])], skipped: SKIP }));
    assert.strictEqual(staticRed.action, 'fix_forward');
    assert.strictEqual(staticRed.reason, 'main_red_no_units');
    assert.strictEqual(staticRed.forward, undefined);
  });

  test('35 untouched tests + 2 phase identities quarantine 35, not 0', () => {
    const units = Array.from({ length: 35 }, (unused, index) => testUnit(`${CTM_DIR}/tests/many-${index}.test.js`, [`case ${index}`]));
    const decision = never.decide(input({
      units,
      unattributable: ['phase\u0000example-phase\u0000example-phase', PHASE_KEY],
      skipped: SKIP,
      sawGatePhase: true,
      members: TWO,
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.entries.length, 35, 'all 35 — the count limit no longer stands between the verdict and the ledger');
    // The two phase identities are still carried, on the decision's own forward set (the request names
    // them too, as `phase` units — `never-block-settle.js` keeps writing every unit of the red).
    assert.deepStrictEqual(decision.forward.units, []);
    assert.deepStrictEqual(decision.forward.unattributable, ['phase\u0000example-phase\u0000example-phase', PHASE_KEY]);
    assert.strictEqual(decision.forward.reason, 'main_red');
  });

  test('no cap can route a quarantinable red away, and a fully quarantinable red claims no second half', () => {
    // per_verify (15), per_hour (15) and per_day (180) are all exhausted in the counts below, and 16
    // units cross `per_verify` on their own: the quarantine still happens (the count-limit rule — "the rolling caps keep
    // bounding escalation; they stop bounding quarantine").
    const units = Array.from({ length: 16 }, (unused, index) => testUnit(`${CTM_DIR}/tests/many-${index}.test.js`, [`case ${index}`]));
    const decision = never.decide(input({
      units,
      skipped: SKIP,
      sawGatePhase: true,
      members: TWO,
      counts: { lastHour: never.CODE_RED_DEFAULTS.perHour, lastDay: never.CODE_RED_DEFAULTS.perDay },
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.entries.length, 16);
    assert.strictEqual(decision.forward, null, 'nothing was left over, so no fix-forward half is claimed');
  });

  test('the caps and the run_unresolved guard are KEPT: a red with nothing quarantinable still escalates', () => {
    // The ONE sentence of the task is "never let one unit that cannot be quarantined block the rest" —
    // it is not "remove the back-pressure". A red where NO unit can be quarantined (every test file has
    // two touchers) still spends the per-verify cap, and the skipped guard still stops it.
    //
    // A later change REBASED the fixtures, deliberately (the same rebase `landing-never-block.test.js`
    // carries): a file-bearing test unit is quarantinable now WHATEVER touched it, so "nothing
    // quarantinable" is a FILE-LESS test unit (`kind:'test'`, `file:''`) — it can name no ledger entry.
    const units = Array.from({ length: 16 }, (unused, index) => testUnit('', [`case ${index}`]));
    const capped = never.decide(input({ units }));
    assert.strictEqual(capped.action, 'code_red');
    assert.strictEqual(capped.reason, 'per_verify');
    const guarded = never.decide(input({
      units: [testUnit('', ['a case'])],
      skipped: SKIP,
      members: TWO,
    }));
    assert.strictEqual(guarded.action, 'code_red');
    assert.strictEqual(guarded.reason, 'run_unresolved');
    // ...and the old fixture — sixteen files, each touched by two members — now quarantines all sixteen.
    const touchedFiles = Array.from({ length: 16 }, (unused, index) => testUnit(`${CTM_DIR}/tests/many-${index}.test.js`, ['a case']));
    const quarantined = never.decide(input({ units: touchedFiles, pathTouchers: touchers(touchedFiles.map((unit) => [unit.file, ['A', 'B']])) }));
    assert.strictEqual(quarantined.action, 'quarantine', JSON.stringify(quarantined));
    assert.strictEqual(quarantined.entries.length, 16);
  });

  // --- the settle half ---------------------------------------------------------------------------
  // The ONE request the red writes names every unit of the red, so this change keeps ONE request per red
  // rather than minting a second one. A later change REBASED
  // the lint half, deliberately: a lint identity used to be "never an entry, always a fixer's" and rode
  // out on `forward`; it now becomes a WHOLE-PHASE ledger entry (`phase:<phase>` / `<cmd>`), so this mixed
  // red quarantines BOTH units and no fix-forward half is left (`tests/landing-auto-quarantine.test.js`
  // pins the `phase:` entry from the ledger side).
  const MIXED_LOG = [
    '[test-gate] >>> ctm-tests',
    '[test-suite] FAILED (1 file(s)):',
    `  - ${SCRATCH_TEST}: the scratch case`,
    '[test-gate] FAIL  ctm-tests (exit 1, 10s wall)',
    '[test-gate] >>> ctm-lint',
    '[lint-parallel] FAIL node tools/file-size-lint.js',
    '  - lib/a.js:1 too big',
    '[test-gate] FAIL  ctm-lint (exit 1, 4s wall)',
  ].join('\n');

  test('settle quarantines a mixed test+lint red whole, and writes ONE request naming every unit', async () => {
    const world = mkWorld();
    const quarantined = [];
    const tips = [
      commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member a'),
      commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member b'),
    ];
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[tips.length - 1], base: world.base, config: { regenerate: [] } },
      logText: MIXED_LOG,
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip })),
      // The real parsers, so the units are the ones the log actually names: a test file NEITHER member
      // touched beside a lint row in the same red — both quarantinable since the lint-identity change.
      diagnosis: { identities: failureIdentity.identitiesFromLog(MIXED_LOG).identities, triaged: { skipped: null } },
      jobId: 'verify-main-mixed-red',
      row: (entry) => entry,
      deps: {
        quarantine: async ({ decision }) => { quarantined.push(...decision.entries); return { jobId: 'job-quarantine' }; },
        recordVerdict: () => null,
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    // The ledger entries: the test case AND the lint command as a whole-phase entry.
    assert.deepStrictEqual(quarantined.map((entry) => [entry.file, entry.test]), [
      [SCRATCH_TEST, 'the scratch case'],
      ['phase:ctm-lint', 'node tools/file-size-lint.js'],
    ]);
    // The row: the action, and NO fix-forward half — nothing was left over.
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine');
    assert.strictEqual(rows[0].forward, undefined, JSON.stringify(rows[0]));
    // The caller row agrees, so `merge-first.js#settleCulprit`'s reader sees no second half either.
    assert.ok(!result.forward, JSON.stringify(result.forward));
    assert.strictEqual(result.fixRequest, rows[0].fixRequest);
    // ONE request, naming every unit of the red (test first, in log order).
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests.map((request) => request.kind)));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.deepStrictEqual(requests[0].units.map((unit) => unit.kind), ['test', 'lint']);
    // ...and a non-quarantine red never claims a forward half.
    assert.strictEqual(never.decide(input({ units: [staticUnit([SOURCE])] })).forward, undefined);
  });
});
