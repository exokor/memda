'use strict';
// A train that CHANGES THE LANDING CODE is probed with its
// OWN CLI before it lands (`lib/landing/admission-dry-run.js`, called from `merge-first.js#admitTrain`
// after the refresh pass and before the lint pass).
//
// Why the probe is the only observable. The train's landing code is a COMMITTED FILE, and the runner
// that would refuse the train executes its own checkout's `bin/land.js` — the real one — so nothing in
// this world runs the member's copy unless the dry run does. So the world commits a scripted CLI at the
// layout-derived `<ctm>/<bin>/land.js` (never spelled: `CTM_DIR` from `failure-identity.PHASE_PROJECT`,
// the bin directory NAME from packages/shared/repo-root) and the script records every invocation it sees, in the
// shared sentinel directory, with its own `process.argv[1]` (the TRAIN WORKTREE's path), its cwd (the
// MAIN worktree) and its own version literal — so "the dry run ran the TRAIN's copy, read-only, from
// main" is a statement about bytes on disk, and "no dry run happened" is the absence of that line while
// the file the probe would have run is sitting in the tree.
//
// The scripted CLI answers like the real one: `healthy` writes the `status --json` payload with
// `config.ok: true`; `refuse` writes `land: error: repo_not_trusted: ...` to stderr and exits 1 (the line
// `bin/land.js` prints for a typed refusal, and the one the successor probe reads); `refuse-status` writes a
// payload with `config.ok: false` and exits 0 (the shape `cmdStatus` CATCHES — exit code alone is not a
// verdict); `hang` never answers, so the probe's own bound decides.
//
// Tier: integration, on scratch repositories under os.tmpdir() with the shared sentinel gate — never this
// repository's own suite, never its `.ctm.json`, never a port, never the real landing store.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const dryRun = require('../lib/landing/admission-dry-run');
const train = require('../lib/landing/train');
const git = require('../lib/landing/git');
const failureIdentity = require('../lib/landing/failure-identity');
const { binDirName, projectBinDirName, BIN_DIR_CANDIDATES } = require('@memda/shared/repo-root');

const {
  mkWorld, makeBranch, branchWith, seedJob, seedWindow, recordProofFor, advanceTarget, runOk,
  jobById, metricLines, landingDir, worktreeNames, startLand, readSentinel, escapeRe, killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The layout, resolved — never spelled (the OSS export moves both directories).
// The project NAME comes from the walk; the project's SCRIPT directory comes from the project-scoped
// resolver, NOT from the repo root's — the export renames only the ROOT's tool directory, so
// `binDirName(...)` here would dial a project-relative path the exported tree does
// not carry (see the layout describe at the foot of this file).
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];
const CTM_PROJECT_DIR = path.resolve(__dirname, '..');
const BIN_DIR = projectBinDirName(CTM_PROJECT_DIR);
const CLI_REL = `${CTM_DIR}/${BIN_DIR}/land.js`;

// ==================================================================================================
// The scripted landing CLI and the world
// ==================================================================================================

// Committed at `<ctm>/<bin>/land.js` — the exact path `admission-dry-run.js` derives, and the path a
// hand-off to a successor would execute. Its mode comes from the sentinel, so one committed file can be
// every shape tonight produced; every invocation appends one JSON line to `dry-run-probe.log` (the
// seam/counter the "no dry run" cases read), and `version`/`argv[1]`/cwd make "which tree, from where,
// what for" checkable.
function trainLandCli(version) {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    `const version = ${JSON.stringify(version)};`,
    "const dir = process.env.LAND_SENTINEL_DIR || '';",
    "let mode = 'healthy';",
    "try { mode = fs.readFileSync(path.join(dir, 'landing-code'), 'utf8').trim(); } catch (error) { /* expected: no mode file means the healthy CLI */ }",
    "if (dir) fs.appendFileSync(path.join(dir, 'dry-run-probe.log'), JSON.stringify({ version: version, mode: mode, script: process.argv[1], cwd: process.cwd(), argv: process.argv.slice(2) }) + '\\n');",
    "if (mode === 'hang') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600000); }",
    "if (mode === 'refuse') { process.stderr.write('land: error: repo_not_trusted: repository /nowhere is not trusted by CTM\\n'); process.exit(1); }",
    "if (mode === 'refuse-status') { process.stdout.write(JSON.stringify({ contract: 1, config: { ok: false, error: { code: 'repo_not_trusted', message: 'repository /nowhere is not trusted by CTM' } } }) + '\\n'); process.exit(0); }",
    "process.stdout.write(JSON.stringify({ contract: 1, queue: { depth: 0 }, config: { ok: true, gates: [] } }) + '\\n');",
    'process.exit(0);',
    '',
  ].join('\n');
}

// A world that carries NO landing code of its own: `<ctm>/<bin>/land.js` is committed by the MEMBER, so
// the scripted CLI exists in the train worktree and nowhere else. That is deliberate — `bin/land.js#cmdRun`
// re-execs MAIN's copy of the runner (`runner-code.js#runnerScriptFor`), so a world whose main carried the
// fixture would have the fixture answering for the runner itself instead of running the admission.
function mkDryRunWorld(opts = {}) {
  const world = mkWorld(opts);
  fs.writeFileSync(path.join(world.sentinelDir, 'landing-code'), 'healthy\n');
  world.landingCode = (mode) => fs.writeFileSync(path.join(world.sentinelDir, 'landing-code'), `${mode}\n`);
  return world;
}

// The member that ADDS the landing code — the train's diff then touches `<ctm>/<bin>/land.js`, which is
// the trigger — committed with its own version literal so the probe log says WHICH copy ran.
function cliMember(world, branch) {
  const tip = makeBranch(world.repo, branch, {
    [CLI_REL]: trainLandCli(branch),
    [`${branch}.txt`]: `${branch}\n`,
  }, `${branch}: change the landing CLI`);
  recordProofFor(world, tip, `${tip}^`);
  return tip;
}

// The member that touches NOTHING the trigger names — the other half of a two-member train.
function plainMember(world, branch) {
  const tip = branchWith(world.repo, branch, `${branch}.txt`, `${branch}\n`);
  recordProofFor(world, tip, `${tip}^`);
  return tip;
}

// One `land run --once` pass over the seeded queue. Foreground, so `exit` is the runner's own truth.
async function pass(world, env = {}) {
  const exit = await startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100', ...env }).done;
  assert.strictEqual(exit.code, 0, `the runner exited ${exit.code}: ${exit.err}`);
  return exit;
}

function targetTip(world) {
  return runOk(world.repo, ['rev-parse', 'main']).trim();
}

// The probe's own log: one row per invocation of the scripted CLI, whatever spawned it.
function probeRows(world) {
  return readSentinel(world, 'dry-run-probe.log').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function dryRunWorktrees(world) {
  return worktreeNames(world).filter((name) => name.startsWith('land-dryrun-'));
}

// The reason a member went back on the queue: one row per requeue (`queue.requeueHalf`).
function requeueReasons(world, jobId) {
  return metricLines(world)
    .filter((row) => row.jobId === jobId && row.from === 'in_progress' && row.to === 'queued')
    .map((row) => row.reason);
}

function failedRows(world, jobId) {
  return metricLines(world).filter((row) => row.jobId === jobId && row.to === 'failed');
}

// ==================================================================================================
// A train whose own landing code cannot serve the queue is refused
// ==================================================================================================

describe('a train that breaks the landing CLI is refused before it lands', () => {
  test('a member whose bin/land.js dies `repo_not_trusted` FAILS, nothing lands, the target ref is untouched', async () => {
    const world = mkDryRunWorld();
    world.landingCode('refuse');
    const tip = cliMember(world, 'b1');
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });

    const exit = await pass(world);

    const settled = jobById(world, job.id);
    assert.strictEqual(settled.state, 'failed', JSON.stringify(settled));
    assert.strictEqual(settled.reason, 'landing_dry_run_failed');
    assert.strictEqual(settled.verdict, 'FAIL');
    // The probe's OWN code and message are on the record: tonight's failure is named by the successor's
    // own error, never as "unparseable".
    assert.strictEqual(settled.error.code, 'repo_not_trusted', JSON.stringify(settled.error));
    assert.match(settled.error.message, /not trusted by CTM/);
    // ONE progress line naming the error (the runner's stderr is where a person reads it).
    assert.match(exit.err, /landing_dry_run_failed/);
    assert.match(exit.err, /repo_not_trusted/);

    // Nothing landed: the target is exactly the commit it was, and the member's file is not on it.
    assert.strictEqual(targetTip(world), moved, 'the target did not move');
    assert.strictEqual(failedRows(world, job.id).length, 1);

    // ...and the dry run DID run the train's own CLI, from the train worktree, read-only, cwd = main.
    const rows = probeRows(world);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].version, 'b1', 'the copy that ran is the TRAIN’s, not main’s');
    assert.deepStrictEqual(rows[0].argv, ['status', '--json', '--read-only'], 'the read-only status probe, nothing else');
    assert.strictEqual(rows[0].cwd, fs.realpathSync(world.repo), 'run from MAIN’s worktree, like the successor a hand-off starts');
    assert.match(rows[0].script, new RegExp(`[/\\\\]land-dryrun-${escapeRe(job.id)}[/\\\\]`), `the train worktree’s own copy: ${rows[0].script}`);
    // The probe worktree is gone; a landing leaves no worktree behind.
    assert.deepStrictEqual(dryRunWorktrees(world), [], 'the dry run’s worktree was removed');
  });

  test('a status that reports `config.ok: false` while exiting 0 is refused the same way', async () => {
    const world = mkDryRunWorld();
    world.landingCode('refuse-status');
    const tip = cliMember(world, 'b1');
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });

    const exit = await pass(world);

    const settled = jobById(world, job.id);
    assert.strictEqual(settled.state, 'failed', JSON.stringify(settled));
    assert.strictEqual(settled.reason, 'landing_dry_run_failed');
    assert.strictEqual(settled.error.code, 'repo_not_trusted', 'the code comes from the payload, not from the exit code');
    assert.match(exit.err, /landing_dry_run_failed/);
    assert.strictEqual(probeRows(world).length, 1);
  });
});

// ==================================================================================================
// Two members, ONE culprit
// ==================================================================================================

describe('only the member whose own commits touch the landing code is failed', () => {
  test('member B breaks land.js, member A is requeued unharmed with its start given back', async () => {
    const world = mkDryRunWorld({ batch: { max: 8, waitSeconds: 0 } });
    seedWindow(world, 8);
    world.landingCode('refuse');
    const a = plainMember(world, 'a');
    const b = cliMember(world, 'b');
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const jobA = seedJob(world, { branch: 'a', tip: a, atMs: Date.now() - 60000 });
    const jobB = seedJob(world, { branch: 'b', tip: b, atMs: Date.now() - 59000 });

    const exit = await pass(world);

    // B changed the landing CLI, so B carries the refusal.
    const guilty = jobById(world, jobB.id);
    assert.strictEqual(guilty.state, 'failed', JSON.stringify(guilty));
    assert.strictEqual(guilty.reason, 'landing_dry_run_failed');
    assert.strictEqual(guilty.error.code, 'repo_not_trusted');
    assert.strictEqual(guilty.train, null, 'the refused train never landed');

    // A's own commits touch no landing path, so nothing is charged to it: it is back on the queue, it
    // keeps its place, and its take is REFUNDED (`starts.count` 0 — the counter an admitted member is
    // left with is 1).
    const innocent = jobById(world, jobA.id);
    assert.strictEqual(innocent.state, 'queued', JSON.stringify(innocent));
    assert.strictEqual(innocent.reason, null, 'a requeued member carries no failure reason');
    assert.deepStrictEqual(innocent.starts, { tip: a, count: 0 }, 'the take judged nothing about A');
    assert.strictEqual(innocent.hold, undefined, 'A is requeued, not held');
    assert.strictEqual(innocent.dryRunInconclusive, undefined, 'the refusal is not the counted, unattributable path');
    assert.deepStrictEqual(requeueReasons(world, jobA.id), ['landing_dry_run_failed'], 'and the record says why');
    // One train, one probe, and nothing landed for either member.
    assert.strictEqual(targetTip(world), moved, 'the target did not move');
    assert.match(exit.err, /1 member\(s\) failed landing_dry_run_failed, 1 requeued unharmed/);
    assert.strictEqual(probeRows(world).length, 1, 'ONE probe for the whole train');
    assert.strictEqual(probeRows(world)[0].version, 'b');
  });
});

// ==================================================================================================
// A train that touches no landing path is never probed
// ==================================================================================================

describe('a train that changes nothing the trigger names runs no dry run at all', () => {
  test('the member lands as before, on a run whose diff touches no landing path', async () => {
    const world = mkDryRunWorld();
    const tip = plainMember(world, 'b1');
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });

    const exit = await pass(world);

    // The decisive evidence is that this train LANDED: a dry run on a train whose diff touches no landing
    // path could only refuse it (nothing runs at the derived CLI path) or requeue it (an infrastructure
    // fault of the probe), and neither happened. The last case in this file proves "no probe was even
    // called" against the real built train, with a probe that throws if it is reached.
    const settled = jobById(world, job.id);
    assert.strictEqual(settled.state, 'landed', JSON.stringify(settled));
    assert.strictEqual(settled.admission, 'merge_first');
    assert.strictEqual(settled.dryRunInconclusive, undefined, 'the dry run never looked at this train');
    assert.deepStrictEqual(probeRows(world), [], 'no probe was spawned');
    assert.deepStrictEqual(dryRunWorktrees(world), [], 'no dry-run worktree exists');
    assert.doesNotMatch(exit.err, /dry run/);
  });
});

// ==================================================================================================
// A HEALTHY landing-code train is admitted as before, read-only
// ==================================================================================================

describe('a healthy landing-code train is admitted exactly as before', () => {
  test('the train is probed, the probe answers healthy, and the member lands merge-first', async () => {
    const world = mkDryRunWorld();
    world.landingCode('healthy');
    const tip = cliMember(world, 'b1');
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });

    const exit = await pass(world);

    const settled = jobById(world, job.id);
    assert.strictEqual(settled.state, 'landed', JSON.stringify(settled));
    assert.strictEqual(settled.admission, 'merge_first', 'the dry run changed nothing about the admission');
    assert.strictEqual(settled.error, undefined, 'a healthy probe writes no error');
    assert.strictEqual(runOk(world.repo, ['show', 'main:b1.txt']), 'b1\n', 'the member’s content landed');
    assert.match(exit.err, /dry run is healthy/);
    const rows = probeRows(world);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].version, 'b1', 'the TRAIN’s copy answered');
    assert.deepStrictEqual(rows[0].argv, ['status', '--json', '--read-only']);
    assert.deepStrictEqual(dryRunWorktrees(world), [], 'the probe worktree was removed');
  });

  test('the probe runs from MAIN’s worktree while executing the train worktree’s script', async () => {
    const world = mkDryRunWorld();
    const tip = cliMember(world, 'b1');
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });

    await pass(world);

    const [row] = probeRows(world);
    assert.ok(row, 'the probe ran');
    assert.strictEqual(row.cwd, fs.realpathSync(git.mainWorktreeOf(world.repo)), 'code from the train, repo and queue the real ones');
    // The worktree the script lives in is the dry run's own, derived exactly as the caller derives it.
    const trainsRoot = train.trainsRoot(world.repo, git.commonDir(world.repo)).dir;
    assert.strictEqual(row.script, dryRun.trainLandScript(train.trainDirFor(trainsRoot, `dryrun-${job.id}`)));
  });
});

describe('the dry run writes nothing under the landing root', () => {
  // Every FILE under `target`, with its mtime. Directories are excluded: a directory's own mtime moves
  // when a record is written inside it, which is the runner's business, not the dry run's.
  function snapshotFiles(target) {
    const out = new Map();
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir).sort()) {
        const abs = path.join(dir, name);
        const stat = fs.lstatSync(abs);
        if (stat.isDirectory()) walk(abs);
        else out.set(path.relative(target, abs), stat.mtimeMs);
      }
    };
    walk(target);
    return out;
  }

  // The RUNNER's own records: the queue, the job files, the transition metrics, the logs, the lease, the
  // verdict store, the execution journal, the claims and the train directory. The dry run owns NONE of
  // them — it writes no record at all — so every path the run adds has to be one of these, and every
  // pre-existing path outside them is the run's to leave byte for byte (and mtime for mtime) alone.
  const RUNNER_OWNED = /^(claims|executions|jobs|logs|metrics|radar|runner|trains|verdicts)\//;
  // `queue-depth.json` is the runner's own
  // queue-depth sample stamp, written by `sampleQueueDepth` on the verifier tick
  // (`lib/landing/merge-first.js`). It sits at the landing ROOT, so the directory regex above does not
  // reach it and it must be named here. The dry run still contributes no path of its own.
  const RUNNER_FILES = new Set(['queue.json', 'window.json', 'fence-state.json', 'queue-depth.json']);
  const runnerOwned = (rel) => RUNNER_OWNED.test(rel) || RUNNER_FILES.has(rel);

  function readdirOrEmpty(dir) {
    try {
      return fs.readdirSync(dir).sort();
    } catch (error) {
      /* expected: a directory nothing has created yet is an empty one */
      return [];
    }
  }

  test('every path the run adds is a runner record, nothing else changes, and no train dir lands here', async () => {
    const world = mkDryRunWorld();
    world.landingCode('healthy');
    const tip = cliMember(world, 'b1');
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    seedJob(world, { branch: 'b1', tip });

    const before = snapshotFiles(landingDir(world));
    await pass(world);
    const after = snapshotFiles(landingDir(world));

    assert.strictEqual(probeRows(world).length, 1, 'this is a run the dry run DID make');
    // The run wrote its own records, so the comparison below is about something: and every one of them is
    // a record the RUNNER owns — the dry run contributes no path of its own.
    const added = [...after.keys()].filter((rel) => !before.has(rel));
    assert.ok(added.length > 0, 'the run wrote records of its own');
    for (const rel of added) assert.ok(runnerOwned(rel), `the run added ${rel}, which is not a runner record`);
    // Every pre-existing path outside those records is untouched — same file, same mtime.
    for (const [rel, mtime] of before) {
      if (runnerOwned(rel)) continue;
      assert.ok(after.has(rel), `${rel} was deleted`);
      assert.strictEqual(after.get(rel), mtime, `${rel} was rewritten`);
    }
    // The landing root's own `trains/` — where `train.trainDirFor` lands when a caller does NOT pass the
    // configured trains root — holds nothing: the dry run's worktree went to the repository's own
    // `.worktrees/` (the trains root `admitTrain` computed) and was removed.
    assert.deepStrictEqual(readdirOrEmpty(path.join(landingDir(world), 'trains')), [], 'no train worktree under the landing root');
    assert.deepStrictEqual([...after.keys()].filter((rel) => /dryrun|dry-run/.test(rel)), [], 'no dry-run artefact in the landing root');
    assert.deepStrictEqual(dryRunWorktrees(world), [], 'and no worktree left in the repository');
  });
});

// ==================================================================================================
// The kill switch
// ==================================================================================================

describe('LAND_ADMISSION_DRY_RUN=0 runs no dry run', () => {
  test('the same refusing train is admitted as today: no probe, no worktree, and the member lands', async () => {
    const world = mkDryRunWorld();
    world.landingCode('refuse');
    const tip = cliMember(world, 'b1');
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });

    const exit = await pass(world, { LAND_ADMISSION_DRY_RUN: '0' });

    const settled = jobById(world, job.id);
    assert.strictEqual(settled.state, 'landed', JSON.stringify(settled));
    assert.strictEqual(settled.admission, 'merge_first', 'the switch off is today’s admission, byte for byte');
    // The counter the earlier refund removes: an admitted member is left with its take.
    assert.deepStrictEqual(settled.starts, { tip, count: 1 });
    assert.deepStrictEqual(probeRows(world), [], 'the switch off means no probe child at all');
    assert.deepStrictEqual(dryRunWorktrees(world), [], 'and no checkout');
    assert.doesNotMatch(exit.err, /dry run/);
    assert.strictEqual(runOk(world.repo, ['show', 'main:b1.txt']), 'b1\n', 'tonight’s landing shape, with the switch off');
  });
});

// ==================================================================================================
// An infrastructure fault of the DRY RUN never fails a member
// ==================================================================================================

describe('a probe that cannot answer requeues the member, it never fails it', () => {
  test('a probe killed at its bound leaves the member queued with a counted reason and its start refunded', async () => {
    const world = mkDryRunWorld();
    world.landingCode('hang');
    const tip = cliMember(world, 'b1');
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });

    // The product's own bound (successor-health.js PROBE_TIMEOUT_MS_DEFAULT, 10 s), not a tighter one:
    // the probe row below is written only after the child node has started, so a 300 ms bound let a
    // loaded host kill the child before it wrote anything (a full-tree verification run, export
    // layout: probeRows [] with every other assertion green). The 'hang' CLI waits 600 s, so it is still
    // killed at the bound -- the timing out this case is about -- whatever the bound is.
    const exit = await pass(world);

    const settled = jobById(world, job.id);
    assert.strictEqual(settled.state, 'queued', JSON.stringify(settled));
    assert.strictEqual(settled.verdict, null, 'a requeue judges nobody');
    assert.strictEqual(settled.reason, null, 'an unattributable dry run is not a member’s failure');
    assert.strictEqual(settled.dryRunInconclusive, 1, 'the retry is COUNTED');
    assert.deepStrictEqual(settled.starts, { tip, count: 0 }, 'the take judged nothing: the start is refunded');
    assert.deepStrictEqual(requeueReasons(world, job.id), ['dry_run_inconclusive']);
    assert.deepStrictEqual(failedRows(world, job.id), [], 'never a terminal failure');
    assert.strictEqual(targetTip(world), moved, 'nothing landed');
    // The child WAS spawned and killed at the bound — this is the probe timing out, not a missing script.
    assert.strictEqual(probeRows(world).length, 1, JSON.stringify(probeRows(world)));
    assert.match(exit.err, /dry_run_inconclusive/);
    assert.doesNotMatch(exit.err, /landing_dry_run_failed/);
  });
});

// ==================================================================================================
// The switch, the path rule and the bound, as the values the runner reads
// ==================================================================================================

describe('the switch, the trigger paths and the bound', () => {
  test('isLandingCodePath names exactly the three landing-code shapes, derived never spelled', () => {
    for (const rel of [
      `${CTM_DIR}/${BIN_DIR}/land.js`,
      `${CTM_DIR}/lib/trusted-repos.js`,
      `${CTM_DIR}/lib/landing/git.js`,
      `${CTM_DIR}/lib/landing/queue/init/01.js`,
    ]) {
      assert.strictEqual(dryRun.isLandingCodePath(rel), true, rel);
    }
    for (const rel of [
      `${CTM_DIR}/lib/landing.js`,
      `${CTM_DIR}/server.js`,
      `${CTM_DIR}/${BIN_DIR}/land-guard.sh`,
      `${CTM_DIR}/lib/env-flags.js`,
      `${BIN_DIR}/land.js`,
      'count.txt',
      '',
    ]) {
      assert.strictEqual(dryRun.isLandingCodePath(rel), false, rel);
    }
    // The exported constants ARE the derived paths the module checks (a fixture never spells them).
    assert.strictEqual(dryRun.LAND_CLI, `${CTM_DIR}/${BIN_DIR}/land.js`);
    assert.strictEqual(dryRun.LANDING_LIB, `${CTM_DIR}/lib/landing/`);
    assert.strictEqual(dryRun.TRUST_MODULE, `${CTM_DIR}/lib/trusted-repos.js`);
  });

  test('the switch is ON in source and OFF only for a falsy token', () => {
    const saved = process.env.LAND_ADMISSION_DRY_RUN;
    delete process.env.LAND_ADMISSION_DRY_RUN;
    try {
      assert.strictEqual(dryRun.dryRunEnabled(), true);
      process.env.LAND_ADMISSION_DRY_RUN = '0';
      assert.strictEqual(dryRun.dryRunEnabled(), false);
      process.env.LAND_ADMISSION_DRY_RUN = 'false';
      assert.strictEqual(dryRun.dryRunEnabled(), false);
      process.env.LAND_ADMISSION_DRY_RUN = '1';
      assert.strictEqual(dryRun.dryRunEnabled(), true);
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_DRY_RUN;
      else process.env.LAND_ADMISSION_DRY_RUN = saved;
    }
  });

  test('the unattributable retry counter is bounded like lint_inconclusive', () => {
    assert.strictEqual(dryRun.dryRunInconclusiveCount({}), 0);
    assert.strictEqual(dryRun.dryRunInconclusiveCount({ dryRunInconclusive: 0 }), 0);
    assert.strictEqual(dryRun.dryRunInconclusiveCount({ dryRunInconclusive: 1 }), 1);
    assert.strictEqual(dryRun.dryRunExhausted({ dryRunInconclusive: 1 }), false);
    assert.strictEqual(dryRun.dryRunExhausted({ dryRunInconclusive: 2 }), true, 'the bound is merge-first-tests’ INCONCLUSIVE_LIMIT');
  });

  test('a train that touches no landing path returns before any checkout and never reaches the probe', async () => {
    const world = mkDryRunWorld();
    const tip = plainMember(world, 'b1');
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = seedJob(world, { branch: 'b1', tip });
    const progress = [];
    // Called exactly as `merge-first.js#admitTrain` calls it, against the REAL built train, with a probe
    // that would throw the moment it is reached.
    const built = train.buildBatchTrain(world.repo, 'main', [job]);
    const result = await dryRun.gate({
      ctx: { root: landingDir(world), cwd: world.repo },
      deps: { progress: (line) => progress.push(line), probe: () => { throw new Error('the probe must not be reached'); } },
      config: { target: 'main', cachePaths: [] },
      workdir: world.repo,
      base: built.base,
      builtTrain: built,
      inTrain: [{ job }],
      rest: [],
      trainsRoot: train.trainsRoot(world.repo, git.commonDir(world.repo)).dir,
      jobId: job.id,
    });
    assert.strictEqual(result, null, 'nothing to refuse: the train touches no landing path');
    assert.deepStrictEqual(progress, [], 'and it never even said so');
    assert.deepStrictEqual(worktreeNames(world).filter((name) => name.startsWith('land-dryrun-')), [], 'no checkout was made');
  });
});

// ==================================================================================================
// The layout walk — a CTM-PROJECT script, never the repo root's script directory
// ==================================================================================================

describe('the CLI path names the CTM project’s own script directory, not the repo root’s', () => {
  // The export's path map is a first-match PREFIX rewrite: its bin-dir pair
  // matches only a path whose FIRST segment is the bin dir — a repo-root path — while a path under the
  // project keeps its own script directory, because the export's project pair
  // (`packages/ctm/` -> `packages/ctm/`) moves the project directory and nothing inside it.
  // The export therefore really carries this CLI inside the project's own script directory, and the
  // ROOT's script directory is the OTHER candidate of the resolver's own list (BIN_DIR_CANDIDATES) —
  // the name the export gives the repository root. Both names below are DERIVED from the resolvers, so
  // this file spells no layout name in either spelling (tools/layout-literal-lint.js's export view is
  // exactly the check that a destination-spelled literal here would fail).
  const PROJECT_SCRIPT_DIR = projectBinDirName(CTM_PROJECT_DIR);
  const ROOT_SCRIPT_DIR = BIN_DIR_CANDIDATES.find((name) => name !== PROJECT_SCRIPT_DIR);

  // A tree in which the ROOT's script directory and the PROJECT's own are DIFFERENT names — the shape
  // the export has, and the shape in which the old root-scoped derivation names a file that is not
  // there. The root's directory carries the resolver's probe script, so `binDirName(..., { root })`
  // answers it; the project's carries the CLI.
  function mkSplitScriptDirTree() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-script-dir-'));
    fs.mkdirSync(path.join(root, ROOT_SCRIPT_DIR), { recursive: true });
    fs.writeFileSync(path.join(root, ROOT_SCRIPT_DIR, 'bounded.js'), '');
    const project = path.join(root, CTM_DIR);
    fs.mkdirSync(path.join(project, PROJECT_SCRIPT_DIR), { recursive: true });
    fs.writeFileSync(path.join(project, PROJECT_SCRIPT_DIR, 'land.js'), '// the CLI that ships\n');
    return { root, project };
  }

  test('the root-scoped derivation names a missing file, the project-scoped one the CLI that ships', () => {
    assert.ok(ROOT_SCRIPT_DIR && ROOT_SCRIPT_DIR !== PROJECT_SCRIPT_DIR,
      `two distinct candidate script-directory names: ${ROOT_SCRIPT_DIR} / ${PROJECT_SCRIPT_DIR}`);
    const { root, project } = mkSplitScriptDirTree();
    try {
      const fromDir = path.join(project, 'lib', 'landing');
      // What admission-dry-run.js derived BEFORE this change: the REPO ROOT's script directory.
      assert.strictEqual(binDirName(fromDir, { root }), ROOT_SCRIPT_DIR, 'the root resolver answers the ROOT dir');
      const rootScoped = `${CTM_DIR}/${ROOT_SCRIPT_DIR}/land.js`;
      assert.strictEqual(fs.existsSync(path.join(root, rootScoped)), false, `${rootScoped} is not carried here`);
      // The project-scoped derivation answers the PROJECT's own script directory — the file that ships.
      assert.strictEqual(projectBinDirName(project), PROJECT_SCRIPT_DIR);
      const projectScoped = `${CTM_DIR}/${PROJECT_SCRIPT_DIR}/land.js`;
      assert.strictEqual(fs.existsSync(path.join(root, projectScoped)), true, `${projectScoped} is the CLI that ships`);
      assert.notStrictEqual(rootScoped, projectScoped, 'the two derivations name different files — the whole defect');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('the module’s own constants come from the project-scoped walk of THIS tree', () => {
    assert.strictEqual(BIN_DIR, PROJECT_SCRIPT_DIR);
    assert.strictEqual(dryRun.LAND_CLI, `${CTM_DIR}/${PROJECT_SCRIPT_DIR}/land.js`);
    assert.strictEqual(dryRun.trainLandScript('/a/train/worktree'),
      path.join('/a/train/worktree', CTM_DIR, PROJECT_SCRIPT_DIR, 'land.js'));
    // The scripts a train must touch to be probed: the project's OWN CLI is one, by the module's own
    // derived path (the derivation itself is the case above).
    assert.strictEqual(dryRun.isLandingCodePath(`${CTM_DIR}/${PROJECT_SCRIPT_DIR}/land.js`), true);
  });
});
