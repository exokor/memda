'use strict';
// Acceptance cases for the DURABLE FALLBACK REASONS: the admission row's
// reason, the proof refusal, and the landing code a running runner executes.
//
// Three things used to be unmeasurable — why a job fell back to the gate (`reason: null` on the row),
// why a proof was refused (a stderr line in one session), and which landing code a running
// runner is executing. Each case below drives the real writer for one of them: the admission
// row is composed exactly as `merge-first.js#admitTrain` composes it (`admissionFacts` → the fields,
// `recordAdmission` → the row), the refusal row is the `land record-proof` CLI the pre-commit hook
// calls, and the route/reason ledgers are read back through `land stats --json`.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const queue = require('../lib/landing/queue');
const mergeFirst = require('../lib/landing/merge-first');
const stats = require('../lib/landing/stats');
const { binDirName } = require('@memda/shared/repo-root.js');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM = path.basename(projectDirs().ctm);
const { loadTargetLandingConfig } = require('../lib/landing/config');
const {
  createWorldRegistry,
} = require('../tests/helpers/landing-world');

const {
  mkWorld, mkTmp, branchWith, treeOf, landingDir, metricLines, seedJob, recordProofFor,
  landSync, payloadOf, holdLease, cleanup, killChildren,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const rowsOf = (world, event) => metricLines(world).filter((row) => row.event === event);

// `land stats` reads the broker's grant log from the MACHINE-GLOBAL broker directory
// (tools/test-broker-context.js#defaultBrokerDir -> CTM_TEST_HOST_TMPDIR || os.tmpdir()), which on a
// busy host holds every grant/release row the machine ever wrote (hundreds of thousands, growing).
// Left alone, this scratch-world test would report on host state it never created — and pay for it.
// Pin it into the world (a directory that does not exist, so the report's `slots` section is `null`),
// the way tests/land-stats.test.js pins its `grantLogDir` seam.
const statsEnv = (world) => ({ CTM_TEST_HOST_TMPDIR: path.join(world.dir, 'host-broker') });

// The switches are read from the environment on every call, so this file pins them per case and
// restores them afterwards — never at module scope.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// ================================================================================================
// An unproven commit produces {verdict:'GATE_FIRST', reason:'unproven_commits', missing:[oid]}
// ================================================================================================

describe('the admission row carries the verdict, the reason and the missing oids', () => {
  test('an unproven commit is GATE_FIRST / unproven_commits with the commit in `missing`', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    // One commit on a branch off main, and NO proof for it: exactly that cohort (`unproven_commits`
    // used to carry a count and nothing else).
    const tip = branchWith(world.repo, 'b-unproven', 'u.txt', 'u\n');
    const job = { id: 'wp0unproven000001', branch: 'b-unproven', tip, title: 'b-unproven' };

    // The production composer: what `admitTrain` asks about a member it cannot admit. `LAND_FIRST=0` is
    // this case's premise — the PROOF-GATED refusal, and under land-first an unproven tip is
    // admitted with `proven: false` (tests/landing-land-first.test.js covers that row).
    withEnv('LAND_FIRST', '0', () => {
      const facts = mergeFirst.admissionFacts({ workdir: world.repo, root, job, config });
      assert.strictEqual(facts.ok, false, JSON.stringify(facts));
      assert.strictEqual(facts.reason, 'unproven_commits');
      assert.deepStrictEqual(facts.missingOids, [tip], 'the row names the commit, not only its count');
      // ...and the row writer `admitTrain`'s own `toGateFirst` calls with those facts.
      mergeFirst.recordAdmission(root, job, { status: 'not_admitted', reason: facts.reason, missing: facts.missingOids });
    });

    const [row] = rowsOf(world, 'admission');
    assert.ok(row, 'one admission row was appended');
    assert.strictEqual(row.jobId, job.id);
    assert.strictEqual(row.tip, tip);
    assert.strictEqual(row.verdict, 'GATE_FIRST');
    assert.strictEqual(row.reason, 'unproven_commits');
    assert.deepStrictEqual(row.missing, [tip]);
  });

  test('a proven tip is ADMITTED, and an ejection still defaults to lint_new', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const tip = branchWith(world.repo, 'b-proven', 'p.txt', 'p\n');
    recordProofFor(world, tip, `${tip}^`);
    const job = { id: 'wp0proven00000001', branch: 'b-proven', tip, title: 'b-proven' };

    const facts = mergeFirst.admissionFacts({ workdir: world.repo, root, job, config });
    assert.strictEqual(facts.ok, true, JSON.stringify(facts));
    mergeFirst.recordAdmission(root, job, { status: 'landed', facts });
    // The other three verdicts of the mapping, written the same way their callers write them.
    mergeFirst.recordAdmission(root, { id: 'wp0ejected0000001', tip }, { status: 'ejected' });
    mergeFirst.recordAdmission(root, { id: 'wp0refused0000001', tip }, { status: 'refused', reason: 'not_provable' });
    mergeFirst.recordAdmission(root, { id: 'wp0other000000001', tip }, { status: 'something_else' });

    const byId = new Map(rowsOf(world, 'admission').map((row) => [row.jobId, row]));
    assert.strictEqual(byId.get('wp0proven00000001').verdict, 'ADMITTED');
    assert.strictEqual(byId.get('wp0proven00000001').reason, null, 'an admission with no fallback says so with null');
    assert.deepStrictEqual(byId.get('wp0proven00000001').missing, undefined, 'no chain, no `missing` field');
    assert.strictEqual(byId.get('wp0ejected0000001').verdict, 'EJECTED');
    assert.strictEqual(byId.get('wp0ejected0000001').reason, 'lint_new', 'the unchanged default');
    assert.strictEqual(byId.get('wp0refused0000001').verdict, 'REFUSED');
    assert.strictEqual(byId.get('wp0refused0000001').reason, 'not_provable');
    assert.strictEqual(byId.get('wp0other000000001').verdict, 'other', 'an unknown status is never invented');
  });
});

// ================================================================================================
// `land record-proof` on a FLAKY log writes one proof_refused row with reason:'flaky'
// ================================================================================================

describe('the refusal ledger', () => {
  test('a FLAKY gate log is refused (exit 3) and appended as one proof_refused row', () => {
    const world = mkWorld();
    const tree = treeOf(world.repo, 'main');
    const log = path.join(world.dir, 'flaky.log');
    // The shape `proof.js#proofRefusal` reads: the gate's PASS line and the runner's own FLAKY
    // evidence on one of its phases.
    fs.writeFileSync(log, [
      '[test-gate] >>> ctm-tests',
      '[test-suite] FLAKY (passed on isolated rerun): tests/example.test.js',
      '[test-gate] VERDICT: PASS',
      '',
    ].join('\n'));

    const res = landSync(world, world.repo, ['record-proof', '--tree', tree, '--plan-base', 'HEAD', '--log', log, '--seconds', '3']);
    assert.strictEqual(res.status, 3, `a refusal exits 3: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /refused \(flaky\)/);

    const refusals = rowsOf(world, 'proof_refused');
    assert.strictEqual(refusals.length, 1, JSON.stringify(refusals));
    const [row] = refusals;
    assert.strictEqual(row.reason, 'flaky');
    assert.strictEqual(row.tree, tree);
    assert.strictEqual(row.planBaseTree, treeOf(world.repo, 'HEAD'), 'the row names the plan base TREE it was read against');
    assert.strictEqual(row.contract, 2, 'an event row on the metrics stream');
    assert.ok(!Number.isNaN(Date.parse(row.at)), `the row is stamped: ${row.at}`);
    // A refusal is a statement about a LOG: nothing was written to the proof store.
    const verdicts = path.join(landingDir(world), 'verdicts');
    assert.deepStrictEqual(fs.existsSync(verdicts) ? fs.readdirSync(verdicts) : [], [], 'the refusal is not a proof');
  });

  test('a green log records the proof and appends NO refusal row', () => {
    const world = mkWorld();
    const tree = treeOf(world.repo, 'main');
    const log = path.join(world.dir, 'pass.log');
    fs.writeFileSync(log, '[test-gate] VERDICT: PASS\n');

    const res = landSync(world, world.repo, ['record-proof', '--tree', tree, '--plan-base', 'HEAD', '--log', log, '--seconds', '3']);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.deepStrictEqual(rowsOf(world, 'proof_refused'), [], 'recording a proof refuses nothing');
  });
});

// ================================================================================================
// `land stats --json` has routes.merge_first.waitP50 and gateFirstReasons
// ================================================================================================

describe('the scorecard carries the route split and the fallback reasons', () => {
  test('routes.merge_first.waitP50 and gateFirstReasons are reported by the CLI', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const tip = branchWith(world.repo, 'b-stats', 's.txt', 's\n');

    // A real take (the production writer of the `in_progress` row), then the landing every caller
    // writes through `finishJob`. The route reader derives its answer from these rows alone.
    const landedJob = seedJob(world, { id: 'wp0statslanded001', branch: 'b-stats', tip });
    const taken = queue.takeNextBatch(root, { window: 1 });
    assert.strictEqual(taken.length, 1, 'the seeded job was taken');
    queue.finishJob(root, landedJob.id, { state: 'landed', reason: 'merge_first' }, { gateSeconds: 2 });
    // The admission row a merge-first landing writes, and one gate-first fallback with its reason.
    queue.recordAdmissionMetric(root, { jobId: landedJob.id, tip, verdict: 'ADMITTED', reason: 'merge_first', missing: undefined });
    const gated = seedJob(world, { id: 'wp0statsgated0001', branch: 'b-stats-2', tip: world.base });
    queue.recordAdmissionMetric(root, { jobId: gated.id, tip: world.base, verdict: 'GATE_FIRST', reason: 'unproven_commits', missing: [world.base] });
    queue.appendMetric(root, { contract: 2, event: 'proof_refused', reason: 'flaky', commit: tip, tree: null, planBaseTree: null, host: null, at: queue.nowIso() });

    const payload = payloadOf(landSync(world, world.repo, ['stats', '--json'], statsEnv(world)));
    assert.strictEqual(payload.routes.merge_first.n, 1, JSON.stringify(payload.routes));
    assert.strictEqual(typeof payload.routes.merge_first.waitP50, 'number', `waitP50 is measured: ${JSON.stringify(payload.routes.merge_first)}`);
    assert.strictEqual(typeof payload.routes.merge_first.runP50, 'number');
    // Every route of the vocabulary is present, zeroes included, so "never taken" is readable.
    for (const route of stats.ROUTES) assert.ok(Object.hasOwn(payload.routes, route), `${route} is in the report`);
    assert.strictEqual(payload.routes['gate:narrow'].n, 0);
    assert.deepStrictEqual(payload.gateFirstReasons, { unproven_commits: 1 });
    assert.deepStrictEqual(payload.proofRefusals, { flaky: 1 });
  });

  test('a GATE_FIRST row with a null reason is counted as `none`, never dropped', () => {
    const world = mkWorld();
    const root = landingDir(world);
    queue.recordAdmissionMetric(root, { jobId: 'wp0nullreason0001', tip: world.base, verdict: 'GATE_FIRST', reason: null });
    const payload = payloadOf(landSync(world, world.repo, ['stats', '--json'], statsEnv(world)));
    assert.deepStrictEqual(payload.gateFirstReasons, { none: 1 });
  });
});

// ================================================================================================
// Regression — the slot gauge folds a log larger than a call's argument list
// ================================================================================================
//
// `land stats` measures the report's `slots` section over the WHOLE host grant log, whose row count is
// cumulative (the whole-host grant/release row count grows without bound). The
// gauge's maximum used to be `Math.max(...concurrent)`, and a call's argument list is stack-bounded in
// V8 (~125,975 on this platform), so once the log crossed that the report threw
// `RangeError: Maximum call stack size exceeded` and the CLI printed its error envelope — which is how
// the stats case failed. 200,000 samples (below) keep the open-lease set at one, so the true peak has to be
// found by folding; the spread form of this same call throws on this input.

describe('the landing slot gauge over a log bigger than a call', () => {
  test('slotsFrom folds a 200k-row sample: the maximum is the true peak, never a spread into a call', () => {
    const STAMP = '2026-11-14T10:00:00.000Z';
    const rows = [
      { at: STAMP, event: 'grant', role: 'train', leaseId: 'wide', cpuSlots: 7, waitMs: 1 },
      { at: STAMP, event: 'release', role: 'train', leaseId: 'wide', cpuSlots: 7 },
    ];
    for (let i = 0; rows.length < 200000; i += 1) {
      rows.push({ at: STAMP, event: 'grant', role: 'train', leaseId: `l${i}`, cpuSlots: 1, waitMs: 1 });
      rows.push({ at: STAMP, event: 'release', role: 'train', leaseId: `l${i}`, cpuSlots: 1 });
    }
    assert.strictEqual(rows.length, 200000, 'more samples than a call may carry arguments');
    const slots = stats.slotsFrom(rows);
    assert.strictEqual(slots.samples, 200000);
    assert.strictEqual(slots.landingMaxConcurrent, 7, 'the true peak, folded over every sample');
    assert.strictEqual(slots.landingP90Concurrent, 1, '90% of the samples hold one lease');
    assert.strictEqual(slots.landingWaitP90Ms, 1);
  });
});

// ================================================================================================
// `land status` names a stale runner script and exits 3
// ================================================================================================

describe('the runner script', () => {
  test('a lease whose pid runs another worktree’s land.js prints runner: STALE and exits 3', async () => {
    const world = mkWorld();
    // A live process whose command line names a land.js that is NOT main's: a stale lease, without
    // starting a real runner (`ps` only has to be able to read it).
    const foreignDir = path.join(mkTmp('landing-foreign-land-'), binDirName(__dirname));
    fs.mkdirSync(foreignDir, { recursive: true });
    const foreignLand = path.join(foreignDir, 'land.js');
    fs.writeFileSync(foreignLand, 'setTimeout(() => {}, 60000);\n');
    const child = spawn(process.execPath, [foreignLand], { env: { ...process.env, NODE_OPTIONS: '' }, stdio: 'ignore' });
    try {
      holdLease(world, child.pid);

      const res = landSync(world, world.repo, ['status']);
      assert.strictEqual(res.status, 3, `a stale runner is the verb's verdict: ${res.stdout}${res.stderr}`);
      assert.match(res.stdout, /^runner: STALE script=.*land\.js expected=.*land\.js$/m, res.stdout);
      assert.ok(res.stdout.includes(`script=${foreignLand}`), `the line names the script in use: ${res.stdout}`);

      // The same facts are on the JSON payload, which is what the fleet doctor reads.
      const payload = payloadOf(landSync(world, world.repo, ['status', '--json']));
      assert.strictEqual(payload.runner.stale, true);
      assert.strictEqual(payload.runner.script, foreignLand);
      assert.strictEqual(path.basename(payload.runner.expectedScript), 'land.js', payload.runner.expectedScript);
      assert.notStrictEqual(payload.runner.expectedScript, foreignLand, 'the expected script is main\'s, not the foreign one');
    } finally {
      child.kill('SIGKILL');
    }
  });

  test('no runner prints `runner: none` and exits 0', () => {
    const world = mkWorld();
    const res = landSync(world, world.repo, ['status']);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /^runner: none$/m);
  });

  test('the reader is byte-identical for a healthy runner, and never cries wolf on an unreadable `ps`', () => {
    const selfFile = path.join(path.sep, 'main', CTM, binDirName(__dirname), 'land.js');
    const runner = { pid: 4242, jobId: 'j1', host: null, startedAt: null, heartbeatAt: null, alive: true };
    const healthy = stats.runnerStatus(runner, { commandOf: () => `node ${selfFile} run`, mainDir: path.sep, selfFile });
    assert.strictEqual(healthy.stale, false);
    assert.strictEqual(stats.runnerLine(healthy), 'runner: pid 4242 job j1', 'the pre-change line');
    const unreadable = stats.runnerStatus(runner, { commandOf: () => null, mainDir: path.sep, selfFile });
    assert.strictEqual(unreadable.script, null);
    assert.strictEqual(unreadable.stale, false, 'an unreadable `ps` is not evidence of a stale runner');
  });
});
