'use strict';

// @test-inputs: ../lib/landing/merge-first.js ../lib/landing/merge-first-refresh.js

// The `.ctm.json#landing.refresh[]` pass on the MERGE-FIRST admission path (where merge-first can land
// a change that leaves a committed derived file stale against its source, turning a downstream job red),
// and — in
// the section at the bottom — the COMBINATION TEST PASS the same admission runs.
//
// Every GATED landing runs the refresh pass on its train before the gate. The MERGE-FIRST admission runs
// the same pass, and
// when it CHANGES an owned path, the admission continues ON THE REFRESHED TRAIN. The pass remade the
// train commit, its only differences from the merged train are the entries' declared paths, and that
// commit — not the stale merged tree — is what gets linted and landed, with the changed paths on the
// ADMITTED row as `refreshPaths`. These cases drive real `bin/land.js` processes in scratch repositories
// whose committed `.ctm.json` declares `landing.refresh` entries over derived files computed from source
// files, and pin the decisions:
//
//  a member that edits the SOURCE makes the derived file stale → ADMITTED merge-first on the
//         REFRESHED tree: `refreshPaths` names the derived file, main's copy is the regenerated one (not
//         stale), and no gate runs for the job;
//  (two members) two members whose ONE refresh pass regenerates the same derived file (the
//         shared-derived-file shape: each adds its own doc, one INDEX is generated from both) land TOGETHER,
//         merge-first, on that one refreshed train;
//  a member that touches nothing the refresh depends on changes nothing → merge-first, as today;
//  a refresh entry that exits non-zero → GATE_FIRST / refresh_failed, never a landing;
//  `LAND_MERGE_FIRST_REFRESH=0` restores today's decision on the same world.
//
// Tier: integration, on scratch repositories under os.tmpdir() with the shared sentinel gate — never
// this repository's own suite, never its `.ctm.json`, never a port.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
// The layout, resolved — never spelled (`binDirName`/`resolveAgentDir` walk the same probes the runner
// does, so the same file runs in the OSS export layout).
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');
const { binDirName, resolveAgentDir } = require('@memda/shared/repo-root');

const CTM_DIR = projectDirs().ctm;
const MEMDA_DIR = path.relative(REPO_ROOT, resolveAgentDir(__dirname));
const BIN_DIR = binDirName(__dirname);

const {
  mkWorld, mkTmp, makeBranch, addWorktree, recordProofFor, advanceTarget, seedJob, seedWindow, landAsync,
  startLand, payloadOf, metricLines, readSentinel, gateFields, runOk, waitUntil, waitTerminal,
  waitAllTerminal, trainDirFor, jobs, killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const SOURCE = 'src.txt';
const DERIVED = 'derived.txt';

// --- the world -----------------------------------------------------------------------------------

// `mkWorld`'s sentinel-gated repository, plus the one thing these cases are about: a committed
// `landing.refresh` entry that DERIVES `derived.txt` from `src.txt`. At `base` the two agree, so a
// member that edits the source leaves the merge tree's derived file stale — exactly the stale-pair
// shape — and only the refresh pass can put it right.
//
// `files` commits extra source files at base (a multi-source generator), and `derived` is what the entry
// produces for them at base — the world has to be CONSISTENT at base, or the entry would fail there for a
// reason no case is about.
function mkRefreshWorld({ run = `cp ${SOURCE} ${DERIVED}`, files = null, derived = 'source-base\n' } = {}) {
  const world = mkWorld();
  const file = path.join(world.repo, '.ctm.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.landing.refresh = [{ paths: [DERIVED], run }];
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  fs.writeFileSync(path.join(world.repo, SOURCE), 'source-base\n');
  fs.writeFileSync(path.join(world.repo, DERIVED), derived);
  for (const [name, content] of Object.entries(files || {})) {
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: the refresh entry and the file it derives']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  return world;
}

// The world shape, reused: a PROVEN tip, and then the target moves AFTER the proof — so
// admission (not the existing fast path) is what decides, and the member is admitted merge-first
// unless something refuses it.
function provenMember(world, branch, files) {
  const tip = makeBranch(world.repo, branch, files, `${branch}: work`);
  recordProofFor(world, tip, `${tip}^`);
  const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
  const wt = addWorktree(world.repo, path.join(world.dir, `wt-${branch}`), branch);
  return { tip, moved, wt };
}

async function submit(world, wt, env) {
  const result = await landAsync(world, wt, ['submit', '--json'], env);
  assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
  const jobId = payloadOf(result).jobId;
  const job = await waitTerminal(world, jobId);
  return { jobId, job };
}

// --- readers -------------------------------------------------------------------------------------

function targetTip(world) {
  return runOk(world.repo, ['rev-parse', 'main']).trim();
}

function gateRows(world) {
  return readSentinel(world, 'gates.log').split('\n').filter(Boolean).map(gateFields);
}

// A gate run CHARGED to this job. The merge-first verifier is its own job (`verify-<target>-<tip12>`),
// so a row with this job's id is exactly "a full gate ran for this job".
function jobGateRows(world, id) {
  return gateRows(world).filter((row) => row.job === id);
}

function admissionRows(world, jobId) {
  return metricLines(world).filter((row) => row.event === 'admission' && row.jobId === jobId);
}

// The admission row is written by the RUNNER process, so wait for it rather than race the write.
function waitAdmissionRow(world, jobId) {
  return waitUntil(() => {
    const rows = admissionRows(world, jobId);
    return rows.length ? rows : null;
  }, 30000, `the admission row for ${jobId}`);
}

function show(world, rev, file) {
  return runOk(world.repo, ['show', `${rev}:${file}`]);
}

// ==================================================================================================
// A source edit that stales the derived file lands MERGE-FIRST on the refreshed tree
// ==================================================================================================

describe('a refresh entry whose owned path changes continues the merge-first admission on the refreshed train', () => {
  test('the member is ADMITTED with refreshPaths, main carries the regenerated derived file, and no gate runs', async () => {
    const world = mkRefreshWorld();
    const { wt } = provenMember(world, 'b1', { [SOURCE]: 'source-b\n' });

    const { jobId, job } = await submit(world, wt);

    // The admission made no refusal: the refreshed train is the one that landed, and the row says so.
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.admission, 'merge_first', JSON.stringify(job));
    assert.strictEqual(job.reason, 'merge_first');
    assert.deepStrictEqual(jobGateRows(world, jobId), [], 'the admission ran no gate for this job');
    assert.strictEqual(targetTip(world), job.train, 'the target is the refreshed train the admission landed');

    const rows = await waitAdmissionRow(world, jobId);
    assert.strictEqual(rows.length, 1, `one admission decision for this job: ${JSON.stringify(rows)}`);
    assert.strictEqual(rows[0].verdict, 'ADMITTED', JSON.stringify(rows[0]));
    assert.strictEqual(rows[0].reason, null, 'an admitted member carries no refusal reason');
    assert.deepStrictEqual(rows[0].refreshPaths, [DERIVED], 'the row names the path the pass regenerated');
    assert.strictEqual(rows[0].train, job.train, 'the row names the refreshed train that landed');

    // The tree that landed carries the DERIVED file the pass rewrote, consistent with its source: the
    // stale pair is exactly what must not reach main.
    assert.strictEqual(show(world, 'main', SOURCE), 'source-b\n');
    assert.strictEqual(show(world, 'main', DERIVED), 'source-b\n', 'main carries the regenerated derived file, not the stale one');
    // The probe's own worktree is not left behind (the pass removed it; the landing works from the commit).
    assert.ok(!fs.existsSync(trainDirFor(world, jobId)), 'no train worktree survives the landing');
  });
});

// ==================================================================================================
// (two members) — the shared-derived-file shape: TWO members, ONE refresh pass, the same derived file
// ==================================================================================================

describe('(two members): two members whose refresh regenerates the same derived file land together merge-first', () => {
  test('one train carries both, `refreshPaths` names the derived file on both rows, and no gate runs for either', async () => {
    // The failure mode in miniature: each member adds its OWN source file, and the one derived file is
    // computed from all of them — so the merged train's copy is stale however the two are ordered, and
    // each member alone would still not explain it.
    const world = mkRefreshWorld({
      run: `cat src-a.txt src-b.txt > ${DERIVED}`,
      files: { 'src-a.txt': 'a0\n', 'src-b.txt': 'b0\n' },
      derived: 'a0\nb0\n',
    });
    seedWindow(world, 2);

    // Member 1 is SEEDED, so both are in the queue before the runner's first take (a batch of two needs
    // both to be there when it looks) — the same idiom `landing-batch-attribution.test.js` uses.
    const firstTip = makeBranch(world.repo, 'm1', { 'src-a.txt': 'a1\n' }, 'm1: src-a');
    recordProofFor(world, firstTip, `${firstTip}^`);
    advanceTarget(world, 'moved-1.txt', 'moved\n', 'main: somebody else landed');
    const first = seedJob(world, { id: 'refreshpair000001', branch: 'm1', tip: firstTip, atMs: Date.now() - 20000 });
    // Member 2 is a real `land submit`, which is what starts the runner.
    const second = provenMember(world, 'm2', { 'src-b.txt': 'b1\n' });
    const submitted = await landAsync(world, second.wt, ['submit', '--json']);
    assert.strictEqual(submitted.code, 0, `${submitted.out}${submitted.err}`);
    const secondId = payloadOf(submitted).jobId;

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    for (const job of all) assert.strictEqual(job.state, 'landed', `${job.id} ended ${job.state}`);

    const firstJob = all.find((job) => job.id === first.id);
    const secondJob = all.find((job) => job.id === secondId);
    assert.ok(firstJob && secondJob, JSON.stringify(all.map((job) => job.id)));
    // ONE train: both members landed on the same commit, which is what "land together" means here.
    assert.strictEqual(firstJob.train, secondJob.train, 'both members landed on ONE train commit');
    assert.strictEqual(targetTip(world), firstJob.train, 'and main is that train');
    assert.strictEqual(firstJob.admission, 'merge_first', JSON.stringify(firstJob));
    assert.strictEqual(secondJob.admission, 'merge_first', JSON.stringify(secondJob));
    assert.deepStrictEqual(jobGateRows(world, first.id), [], 'no gate ran for the first member');
    assert.deepStrictEqual(jobGateRows(world, secondId), [], 'no gate ran for the second member');

    // The ONE pass rewrote the ONE derived file, and both rows carry it.
    for (const id of [first.id, secondId]) {
      const rows = await waitAdmissionRow(world, id);
      assert.strictEqual(rows.length, 1, `${id}: ${JSON.stringify(rows)}`);
      assert.strictEqual(rows[0].verdict, 'ADMITTED', `${id}: ${JSON.stringify(rows[0])}`);
      assert.deepStrictEqual(rows[0].refreshPaths, [DERIVED], `${id} names the regenerated path`);
    }
    // ...and main's derived file is the one computed from BOTH members' sources — the stale
    // generated index is exactly this, one regeneration behind.
    assert.strictEqual(show(world, 'main', 'src-a.txt'), 'a1\n');
    assert.strictEqual(show(world, 'main', 'src-b.txt'), 'b1\n');
    assert.strictEqual(show(world, 'main', DERIVED), 'a1\nb1\n', 'the derived file was regenerated from both sources');
  });
});

// ==================================================================================================
// Nothing the refresh depends on changed: today's merge-first landing, unchanged
// ==================================================================================================

describe('a member that touches nothing the refresh depends on still lands merge-first', () => {
  test('the refresh changes no owned path, so the admission stands and no gate starts for the job', async () => {
    const world = mkRefreshWorld();
    const { wt } = provenMember(world, 'b1', { 'count.txt': 'one\n' });

    const { jobId, job } = await submit(world, wt);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.admission, 'merge_first', JSON.stringify(job));
    assert.strictEqual(job.reason, 'merge_first');
    assert.deepStrictEqual(jobGateRows(world, jobId), [], 'the admission ran no gate for this job');
    assert.strictEqual(targetTip(world), job.train, 'the target is the proven train the admission built');

    const rows = await waitAdmissionRow(world, jobId);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'ADMITTED', JSON.stringify(rows[0]));
    assert.strictEqual(rows[0].reason, null, 'an admitted member carries no refusal reason');
    assert.strictEqual(rows[0].refreshPaths, undefined, 'a pass that changed nothing names no path');

    // The entry ran and was a no-op: the derived file still agrees with the source, and the source is
    // main's own — the run changed nothing about the tree the proof covers.
    assert.strictEqual(show(world, 'main', SOURCE), 'source-base\n');
    assert.strictEqual(show(world, 'main', DERIVED), 'source-base\n');
    // ...and the probe left no worktree behind, exactly as a merge-first landing did before.
    assert.ok(!fs.existsSync(trainDirFor(world, jobId)), 'the refresh probe leaves no worktree');
  });
});

// ==================================================================================================
// A refresh entry that FAILS never lands
// ==================================================================================================

describe('a refresh entry that exits non-zero routes to gate-first and never lands', () => {
  test('the admission row says GATE_FIRST / refresh_failed and the job is failed, not landed', async () => {
    const world = mkRefreshWorld({ run: 'exit 3' });
    const { wt, moved } = provenMember(world, 'b1', { [SOURCE]: 'source-b\n' });

    const { jobId, job } = await submit(world, wt);

    const rows = await waitAdmissionRow(world, jobId);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'GATE_FIRST', JSON.stringify(rows[0]));
    assert.strictEqual(rows[0].reason, 'refresh_failed');
    assert.strictEqual(rows[0].refreshPaths, undefined, 'a failed pass names no changed path');

    // The gate-first path runs the same pass and its own failure is the job's failure: nothing lands.
    assert.strictEqual(job.state, 'failed', JSON.stringify(job));
    assert.strictEqual(job.error.code, 'refresh_failed', JSON.stringify(job.error));
    assert.strictEqual(job.admission, undefined);
    assert.deepStrictEqual(jobGateRows(world, jobId), [], 'the gate is never reached');
    assert.strictEqual(targetTip(world), moved, 'the target did not move');
    // No worktree assertion here: the one left under `land-<jobId>` is the GATE-FIRST path's own
    // (runJobInner adds it, and a refresh that throws skips the gate's `finally` removal) — the
    // pre-existing behaviour of the gated path, not this pass's, whose probe worktree is removed
    // before the caller decides anything.
  });
});

// ==================================================================================================
// The switch: `LAND_MERGE_FIRST_REFRESH=0` gives today's decision on the same world
// ==================================================================================================

describe('LAND_MERGE_FIRST_REFRESH=0 restores the pre-fix merge-first decision', () => {
  test('the same world lands merge-first with a STALE derived file — today’s behaviour, byte for byte', async () => {
    const world = mkRefreshWorld();
    const { wt } = provenMember(world, 'b1', { [SOURCE]: 'source-b\n' });

    const { jobId, job } = await submit(world, wt, { LAND_MERGE_FIRST_REFRESH: '0' });

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.admission, 'merge_first', 'the kill switch runs no refresh pass at all');
    assert.deepStrictEqual(jobGateRows(world, jobId), [], 'no gate is started for the job');

    const rows = await waitAdmissionRow(world, jobId);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'ADMITTED', JSON.stringify(rows[0]));
    // An ADMITTED row carries no `reason` (the verdict IS the reason); a refusal is what names one.
    assert.strictEqual(rows[0].reason, null);
    assert.strictEqual(rows[0].refreshPaths, undefined, 'no refusal, so no changed path to name');

    // The un-refreshed state, on purpose: main carries the member's SOURCE and a derived file still
    // computed from the OLD one. `LAND_MERGE_FIRST_REFRESH=0` is today's decision, goldened here.
    assert.strictEqual(show(world, 'main', SOURCE), 'source-b\n');
    assert.strictEqual(show(world, 'main', DERIVED), 'source-base\n', 'nothing regenerated the derived file');
    assert.ok(!fs.existsSync(trainDirFor(world, jobId)), 'the flag off runs no probe and leaves nothing');
  });
});

// ==================================================================================================
// A merged tree that FAILS the ctm-lint chain while
// memda's PASSES is never admitted merge-first
// ==================================================================================================
//
// The failure mode: the admission lint reported one project red alongside another green, and the
// job was ADMITTED merge-first because the lint cache recorded the two under one status-0 identity —
// the shared target then went red on the first project, which admission had read as passing.
//
// `triage.rerunLintsInWorktree` collected its runs in a map keyed by the lint COMMAND, and
// `merge-first.js#lintChain` gives ctm-lint and memda-lint the IDENTICAL command string (both
// projects sit one directory below the tree root), so the second run — the green one — overwrote the
// first. The world below commits BOTH projects' lint chains plus the one launcher they run, so the
// collision is reproduced for real, through `bin/land.js`'s own admission path.

// `mkWorld`'s sentinel-gated repository plus the two lint chains (one per project) and the single
// launcher they both run: `node ../<bin>/lint-parallel.js --config lint/lint-chain.json`. The launcher
// FAILs iff the tree it lints carries `<project>/lint/broken.marker`, so exactly one member can
// introduce the failure and exactly one phase can be red.
function mkLintChainWorld() {
  const world = mkWorld();
  for (const [name, content] of Object.entries({
    [`${CTM_DIR}/lint/lint-chain.json`]: `${JSON.stringify({ scripts: [] }, null, 2)}\n`,
    [`${MEMDA_DIR}/lint/lint-chain.json`]: `${JSON.stringify({ scripts: [] }, null, 2)}\n`,
    [`${BIN_DIR}/lint-parallel.js`]: [
      "'use strict';",
      "const fs = require('fs');",
      "const path = require('path');",
      'const cwd = process.cwd();',
      "const marker = path.join(cwd, 'lint', 'broken.marker');",
      'const red = fs.existsSync(marker);',
      '// Both phases run the SAME command with their own cwd, so the log is where the collision is visible.',
      "const sentinel = process.env.LAND_SENTINEL_DIR || '';",
      "if (sentinel) fs.appendFileSync(path.join(sentinel, 'lints.log'), 'cwd=' + cwd + ' status=' + (red ? 1 : 0) + '\\n');",
      'if (red) {',
      "  process.stdout.write('  - ' + path.basename(cwd) + ': ' + fs.readFileSync(marker, 'utf8').trim() + '\\n');",
      '  process.exit(1);',
      '}',
      "process.stdout.write('[lint-parallel] PASS\\n');",
      'process.exit(0);',
      '',
    ].join('\n'),
  })) {
    fs.mkdirSync(path.dirname(path.join(world.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: both lint chains and the launcher they share']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  return world;
}

function lintRunRows(world) {
  return readSentinel(world, 'lints.log').split('\n').filter(Boolean).map((line) => {
    const fields = {};
    for (const part of line.split(' ')) {
      const at = part.indexOf('=');
      if (at > 0) fields[part.slice(0, at)] = part.slice(at + 1);
    }
    return fields;
  });
}

describe('(lint run key): a merged tree red on ctm-lint is never admitted merge-first', () => {
  test('memda-lint’s PASS cannot stand in for ctm-lint’s FAIL — the member is EJECTED, never ADMITTED', async () => {
    const world = mkLintChainWorld();
    const { wt, moved } = provenMember(world, 'b1', { [`${CTM_DIR}/lint/broken.marker`]: 'member 1 introduced me\n' });

    const { jobId, job } = await submit(world, wt);

    // The fixture's own evidence: BOTH phases ran, with the ONE command string, each in its own project
    // directory — ctm-lint red, memda green. This is the exact shape.
    const runs = lintRunRows(world);
    assert.ok(runs.some((row) => row.cwd.endsWith(`/${CTM_DIR}`) && row.status === '1'), `ctm-lint ran and failed: ${JSON.stringify(runs)}`);
    assert.ok(runs.some((row) => row.cwd.endsWith(`/${MEMDA_DIR}`) && row.status === '0'), `memda-lint ran and passed: ${JSON.stringify(runs)}`);

    // ...and the decision is the one an existing ctm-lint failure gets: the member is EJECTED (the
    // queue holds it, like every attributed lint ejection), never admitted on the green phase's behalf.
    const rows = await waitAdmissionRow(world, jobId);
    assert.strictEqual(rows.length, 1, `one admission decision for this job: ${JSON.stringify(rows)}`);
    assert.strictEqual(rows[0].verdict, 'EJECTED', JSON.stringify(rows[0]));
    assert.notStrictEqual(rows[0].verdict, 'ADMITTED');
    assert.notStrictEqual(job.admission, 'merge_first', `never admitted merge-first: ${JSON.stringify(job)}`);
    assert.strictEqual(job.state, 'queued', JSON.stringify(job));
    assert.strictEqual(job.hold && job.hold.reason, 'gate_failed', JSON.stringify(job.hold));
    assert.strictEqual(job.verdict, null, 'the admission reached no PASS');
    assert.strictEqual(targetTip(world), moved, 'the red train never moved the target');
  });
});

// ==================================================================================================
// The COMBINATION
// TEST PASS: `mergedTreeTests` on the train commit, cache on, before anything is admitted
// ==================================================================================================
//
// Before this change the ONLY check of the combination was one lint pass: three lint-clean combinations
// reached main red. After it, the SAME landing gate the gate-first path runs executes
// on the train commit (with the test cache on, so only tests whose inputs changed run), and:
//
//  two proven members, each passing ALONE, whose combination breaks one test → the train is NOT
//          admitted, the breaking member is ejected, the other lands on its own re-run (the meta-test);
//  a clean combination → admitted merge-first, and the admission row shows the test pass ran
//          (with the gate's own cache counts when it wrote a `--selection-out` record);
//  an INCONCLUSIVE run (exit 3, a timeout, a stop, a gate that could not start) → every member
//          gate-first, nothing lands, nobody blamed;
//  `LAND_MERGE_FIRST_TESTS=0` → today's lint-only admission, byte for byte (the golden).
//
// The fixture's gate runs a REAL (toy) test command the way the landing gate runs its own phases — the
// phase header, then the runner's `[test-suite] FAILED (N file(s)):` block — so `failure-identity`, the
// eject and the prefix scan read a `kind: 'test'` identity out of it exactly as they read one out of
// `tools/test-gate.sh`, and the eject's rerun command is the launcher's own (`cd <project> && node
// bin/run-test-suite.js <file>`), which the prefix scan then re-runs in a prefix worktree.

const TOY_TEST = 'tests/combination.test.js';
// The identity key the parser derives: the row is printed project-relative (`- tests/combination.test.js`)
// and `failure-identity` places it under the project directory the phase/label resolves to.
const TOY_IDENTITY = `${CTM_DIR}/${TOY_TEST}`;

// The toy launcher, at the path `train.launcherFor` routes a `<project>/tests/*.test.js` file to:
// `<project>/bin/run-test-suite.js` (`lib/landing/train.js`'s RERUN_LAUNCHERS entry for this project —
// `{ dir: LAYOUT_DIRS.ctm, argv: (files) => ['bin/run-test-suite.js', ...files] }`). The launcher
// directory is the PROJECT's own `bin/`, so this file is `<project>/bin/run-test-suite.js`.
//
// It is deliberately NOT `${BIN_DIR}/run-test-suite.js`: `BIN_DIR` is the ROOT bin directory's name
// (`binDirName(__dirname)`, correct for the repo-root `lint-parallel.js` above), not the project's own.
// The gate below would still find
// it (it is spelled the same way), but the prefix scan would not: `culprit.js` -> `train.rerunOnBase`
// routes the identity through `RERUN_LAUNCHERS`, runs `<project>/bin/run-test-suite.js`, finds nothing,
// and reports `not_reproduced` — and `merge-first.admitTrain` then re-admits the draw ONE member at a
// time (`scan: false`), where the failure branch sends the breaker to the gate-first path instead of
// ejecting it by attribution.
const TOY_RUNNER_REL = 'bin/run-test-suite.js'; // relative to the PROJECT directory (the gate's own cwd)
const TOY_RUNNER = `${CTM_DIR}/${TOY_RUNNER_REL}`; // relative to the world repository

// The toy test file's launcher. `condition` decides what the toy test asserts: `both` (armed AND fired —
// the combination), `fired` (one marker — attributable).
function toyLauncher(condition) {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const dir = process.env.LAND_SENTINEL_DIR || '';",
    "if (dir) fs.appendFileSync(path.join(dir, 'test-runs.log'), process.cwd() + '\\n');",
    "const marker = (name) => fs.existsSync(path.join(process.cwd(), 'tests', name));",
    `const broken = ${condition === 'both' ? "marker('armed.marker') && marker('fired.marker')" : "marker('fired.marker')"};`,
    'if (broken) {',
    "  process.stdout.write('[test-suite] FAILED (1 file(s)):\\n  - tests/combination.test.js: the combination is broken\\n');",
    '  process.exit(1);',
    '}',
    "process.stdout.write('[test-suite] PASS\\n');",
    '',
  ].join('\n');
}

// The gate: the shared sentinel's own bookkeeping (`gate-count`, `gates.log` with `job=`/`train=`), plus
// the one thing this section is about — a real test command run on the tree it is handed, and the exit
// code that command earned. `gate-mode=inconclusive` makes it exit 3 (the gate's own INCONCLUSIVE verdict
// for a host/infrastructure abort, `lib/landing/gate.js`).
function combinationGate() {
  return [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    'set -u',
    'dir=${LAND_SENTINEL_DIR:?combination gate: LAND_SENTINEL_DIR is required}',
    'mkdir -p "$dir"',
    'n=$(cat "$dir/gate-count" 2>/dev/null || echo 0)',
    "case \"$n\" in '' | *[!0-9]*) n=0 ;; esac",
    'n=$((n + 1))',
    'printf \'%s\\n\' "$n" > "$dir/gate-count"',
    "printf 'job=%s train=%s base=%s tip=%s cwd=%s gate=%s\\n' \"$LAND_JOB\" \"$LAND_TRAIN\" \"$LAND_BASE\" \"$LAND_TIP\" \"$PWD\" \"$n\" >> \"$dir/gates.log\"",
    '# the gate\'s own selection record, which is where the admission row’s cache counts come from.',
    'if [ -n "${LAND_SELECTION_OUT:-}" ]; then',
    "  printf '%s' '{\"mode\":\"commit\",\"selected\":2,\"executed\":1,\"cached\":1}' > \"$LAND_SELECTION_OUT\"",
    'fi',
    'mode=$(cat "$dir/gate-mode" 2>/dev/null || echo auto)',
    "printf '\\n[test-gate] >>> ctm-unit\\n'",
    'if [ "$mode" = inconclusive ]; then',
    "  printf '[test-gate] ctm-unit: exited 3 (INCONCLUSIVE: host/infrastructure, no test verdict)\\n'",
    '  exit 3',
    'fi',
    `out=$(cd ${CTM_DIR} && node ${TOY_RUNNER_REL} ${TOY_TEST} 2>&1)`,
    'rc=$?',
    'printf \'%s\\n\' "$out"',
    'exit "$rc"',
    '',
  ].join('\n');
}

// `mkWorld()`'s repository plus the toy test and its launcher, committed on the base — so every prefix
// the scan builds carries them and the failure can only come from a member's own commit.
function mkCombinationWorld({ condition = 'both' } = {}) {
  const dir = mkTmp('landing-combination-');
  const gateFile = path.join(dir, 'gate.sh');
  fs.writeFileSync(gateFile, combinationGate());
  const world = mkWorld({ gateRun: `/bin/sh ${gateFile}` });
  for (const [name, content] of Object.entries({
    [`${CTM_DIR}/${TOY_TEST}`]: "'use strict';\n", // never executed: the launcher is scripted
    [TOY_RUNNER]: toyLauncher(condition),
  })) {
    fs.mkdirSync(path.dirname(path.join(world.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: the toy test and the launcher the gate runs']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  world.gateMode = (mode) => fs.writeFileSync(path.join(world.sentinelDir, 'gate-mode'), `${mode}\n`);
  return world;
}

// The gate runs the ADMISSION charged to itself (`admit-tests-<jobId>`), never to the member — so a
// member admitted merge-first still has no gate row of its own, which is what `jobGateRows` reads.
function admitTestRows(world) {
  return gateRows(world).filter((row) => row.job.startsWith('admit-tests-'));
}

function testRunDirs(world) {
  return readSentinel(world, 'test-runs.log').split('\n').filter(Boolean);
}

// Two PROVEN members in ONE draw. Both jobs are SEEDED so the draw order is the queue's own and nothing
// about it is guesswork: `sortOrder` breaks a priority tie by id, and `w3a…` < `w3b…`, so the BREAKER is
// always the first member of the train (which is what makes the prefix scan's answer checkable by hand).
// The target moves after the proofs, so both reach admission as MERGE trains — the case admission exists
// for — and `env` is passed to the runner start.
function combinationDraw(world, { breaker, innocent, env }) {
  seedWindow(world, 2);
  const breakerTip = makeBranch(world.repo, 'a1', breaker, 'a1: the breaking member');
  recordProofFor(world, breakerTip, `${breakerTip}^`);
  const innocentTip = makeBranch(world.repo, 'a2', innocent, 'a2: the innocent member');
  recordProofFor(world, innocentTip, `${innocentTip}^`);
  advanceTarget(world, 'moved-1.txt', 'moved\n', 'main: somebody else landed');
  const first = seedJob(world, { id: 'w3aaa0000000001', branch: 'a1', tip: breakerTip, atMs: Date.now() - 20000 });
  const second = seedJob(world, { id: 'w3bbb0000000002', branch: 'a2', tip: innocentTip, atMs: Date.now() - 19000 });
  const runner = combinationDrawStart(world, env);
  return { first, second, runner };
}

// Two draws can be needed (`run` without `--once`): a member the admission REQUEUES — the one left after
// an eject, or the members of a draw the scan could not attribute — is taken on the runner's next
// iteration, which is exactly what "the rest re-enter admission" means (init/02.js idiom).
// `LAND_TARGET_DIRTY_POLL_MS` is the runner's own wait poll: with it short, the loop reaches its decision
// in milliseconds instead of half a minute, and the process exits once the queue is empty.
function combinationDrawStart(world, env) {
  return startLand(world, world.repo, ['run'], { LAND_TARGET_DIRTY_POLL_MS: '100', ...(env || {}) });
}

// The runner's own progress, appended to whatever the wait timed out on: a fixture that hangs is a
// fixture bug, and the runner's stderr is where its decision sequence is readable.
async function settled(world, runner) {
  try {
    return await waitAllTerminal(world);
  } catch (error) {
    throw new Error(`${error.message}\n--- runner stderr ---\n${runner.sink.err}\n--- runner stdout ---\n${runner.sink.out}`);
  }
}

describe('a combination neither member fails alone is never admitted', () => {
  test('the train is not admitted, the breaking member is ejected, and the other lands on its own re-run', async () => {
    // The attributable shape, at two members. Member 1
    // arms the test and member 2 fires it, so the TRAIN is red; the membership's own evidence — the
    // commit-gate proof each tip carries, which is all admission reads — says both passed alone. The
    // gate on the train is the first real run of the combination, and the prefix scan then names the
    // member whose cumulative prefix reproduces it.
    const world = mkCombinationWorld({ condition: 'fired' });
    const { first, second, runner } = combinationDraw(world, {
      breaker: { [`${CTM_DIR}/tests/fired.marker`]: 'member 1 broke the combination\n' },
      innocent: { 'a2.txt': 'innocent\n' },
    });

    const all = await settled(world, runner);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const culprit = all.find((job) => job.id === first.id);
    const innocent = all.find((job) => job.id === second.id);
    assert.ok(culprit && innocent, JSON.stringify(all.map((job) => job.id)));

    // The breaking member is EJECTED with the test identity and the launcher's own rerun command — never
    // landed, never silently retried.
    assert.strictEqual(culprit.state, 'queued', JSON.stringify(culprit));
    assert.strictEqual(culprit.hold.reason, 'gate_failed', JSON.stringify(culprit.hold));
    assert.strictEqual(culprit.hold.by, 'attribution');
    assert.deepStrictEqual(culprit.attributed.failingFiles, [TOY_IDENTITY], JSON.stringify(culprit.attributed));
    assert.ok(culprit.attributed.wake.includes(`cd ${CTM_DIR} && node '${TOY_RUNNER_REL}' '${TOY_TEST}'`),
      `the wake names the exact rerun command: ${culprit.attributed.wake}`);
    assert.strictEqual(runOk(world.repo, ['ls-tree', '--name-only', 'main', '--', `${CTM_DIR}/tests/fired.marker`]), '',
      'the culprit’s marker never landed');

    // ...and the OTHER member landed merge-first on its own re-run, on its own train.
    assert.strictEqual(innocent.state, 'landed', JSON.stringify(innocent));
    assert.strictEqual(innocent.admission, 'merge_first');
    assert.strictEqual(targetTip(world), innocent.train, 'main is the member that landed, not the failed train');

    // The combination WAS tested: the admission ran the gate under its own run id, and the train that
    // failed it is not main — nothing lands on a failed run's results.
    const admissionGates = admitTestRows(world);
    assert.ok(admissionGates.length >= 2, `the admission ran the combination gate: ${JSON.stringify(gateRows(world))}`);
    assert.notStrictEqual(targetTip(world), admissionGates[0].train, 'the failed combination never became main');

    // The rows: one ADMITTED for the innocent member and one EJECTED for the culprit, carrying the test
    // identity and the test pass's own verdict.
    const ejected = await waitAdmissionRow(world, first.id);
    assert.strictEqual(ejected.length, 1, JSON.stringify(ejected));
    assert.strictEqual(ejected[0].verdict, 'EJECTED', JSON.stringify(ejected[0]));
    assert.strictEqual(ejected[0].reason, 'tests_new');
    assert.deepStrictEqual(ejected[0].identities, [`test\u0000ctm-unit\u0000${TOY_IDENTITY}`], JSON.stringify(ejected[0].identities));
    assert.strictEqual(ejected[0].tests.verdict, 'FAIL', JSON.stringify(ejected[0].tests));
    const admitted = await waitAdmissionRow(world, second.id);
    assert.strictEqual(admitted.length, 1, JSON.stringify(admitted));
    assert.strictEqual(admitted[0].verdict, 'ADMITTED', JSON.stringify(admitted[0]));

    // The scan re-ran the identity through the project's own launcher in a PREFIX worktree
    // (`land-<id>-base`), not merely the train's own gate run.
    const probe = testRunDirs(world).filter((cwd) => /\/land-.*-base\//.test(cwd));
    assert.ok(probe.length >= 1, `the prefix scan re-ran the test file: ${JSON.stringify(testRunDirs(world))}`);
  });

  test('a combination whose failure NO prefix reproduces is re-admitted one member at a time', async () => {
    // The other half: neither member's own tree reproduces the failure, so the scan
    // names nobody, nothing lands on the failed train, and the members are re-admitted one at a time —
    // the original per-member path, and the only one that can attribute a failure the search cannot.
    const world = mkCombinationWorld();
    const { first, second, runner } = combinationDraw(world, {
      breaker: { [`${CTM_DIR}/tests/armed.marker`]: 'armed\n' },
      innocent: { [`${CTM_DIR}/tests/fired.marker`]: 'fired\n' },
    });

    const all = await settled(world, runner);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const failed = admitTestRows(world)[0].train;
    assert.notStrictEqual(targetTip(world), failed, 'the failed combination never became main');
    // One member ends up landed (its own re-run is green) and the other one — whose re-run is the
    // COMBINATION — is failed by the gate, never landed.
    const landed = all.filter((job) => job.state === 'landed');
    const gated = all.filter((job) => job.state === 'failed');
    assert.deepStrictEqual([landed.length, gated.length], [1, 1], JSON.stringify(all.map((job) => [job.id, job.state])));
    assert.strictEqual(landed[0].admission, 'merge_first');
    assert.strictEqual(gated[0].id, second.id);
    assert.strictEqual(gated[0].reason, 'gate_failed', JSON.stringify(gated[0]));
    assert.strictEqual(targetTip(world), landed[0].train);
  });
});

describe('a clean combination is admitted merge-first, with the test pass on the row', () => {
  test('both members land on ONE train, and the admission row shows the tests that ran (and the cache counts)', async () => {
    const world = mkCombinationWorld();
    const { first, second, runner } = combinationDraw(world, { breaker: { 'a1.txt': '1\n' }, innocent: { 'a2.txt': '2\n' } });

    const all = await settled(world, runner);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.admission, 'merge_first', job.id);
    }
    assert.strictEqual(all[0].train, all[1].train, 'one train for the whole draw');
    assert.strictEqual(targetTip(world), all[0].train);

    // ONE combination test pass for the whole train, charged to the admission's own run id.
    const admissionGates = admitTestRows(world);
    assert.strictEqual(admissionGates.length, 1, JSON.stringify(gateRows(world)));
    assert.strictEqual(testRunDirs(world).filter((cwd) => cwd.includes('/land-admit-tests-')).length, 1,
      `the toy test ran once, in the admission’s own worktree: ${JSON.stringify(testRunDirs(world))}`);

    for (const id of [first.id, second.id]) {
      const rows = await waitAdmissionRow(world, id);
      assert.strictEqual(rows.length, 1, `${id}: ${JSON.stringify(rows)}`);
      assert.strictEqual(rows[0].verdict, 'ADMITTED', JSON.stringify(rows[0]));
      // The row shows the test pass ran, with the gate's own cache counts.
      assert.strictEqual(rows[0].tests.verdict, 'PASS', `${id}: ${JSON.stringify(rows[0].tests)}`);
      assert.ok(Number.isFinite(rows[0].tests.seconds), JSON.stringify(rows[0].tests));
      assert.strictEqual(rows[0].tests.cached, 1, JSON.stringify(rows[0].tests));
      assert.strictEqual(rows[0].tests.executed, 1, JSON.stringify(rows[0].tests));
    }
  });
});

describe('an INCONCLUSIVE run sends every member gate-first and lands nothing', () => {
  test('the gate aborts with exit 3: no member is admitted, none is ejected, and the target does not move', async () => {
    const world = mkCombinationWorld();
    world.gateMode('inconclusive');
    const { first, second } = combinationDraw(world, { breaker: { 'a1.txt': '1\n' }, innocent: { 'a2.txt': '2\n' } });
    const moved = runOk(world.repo, ['rev-parse', 'main']).trim();

    // The admission decided for BOTH members without landing anything: a row per member, GATE_FIRST under
    // the run's own reason, with the inconclusive test verdict recorded beside it.
    for (const id of [first.id, second.id]) {
      const rows = await waitAdmissionRow(world, id);
      assert.strictEqual(rows.length, 1, `${id}: ${JSON.stringify(rows)}`);
      assert.strictEqual(rows[0].verdict, 'GATE_FIRST', `${id}: ${JSON.stringify(rows[0])}`);
      assert.strictEqual(rows[0].reason, 'tests_inconclusive', JSON.stringify(rows[0]));
      assert.strictEqual(rows[0].tests.verdict, 'INCONCLUSIVE', JSON.stringify(rows[0].tests));
    }
    for (const job of jobs(world)) {
      assert.strictEqual(job.admission, undefined, `${job.id} landed: ${JSON.stringify(job)}`);
      assert.notStrictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
    }
    assert.strictEqual(targetTip(world), moved, 'the target did not move');
    assert.strictEqual(testRunDirs(world).length, 0, `no test command ran: ${JSON.stringify(testRunDirs(world))}`);
  });
});

describe('LAND_MERGE_FIRST_TESTS=0 restores the lint-only admission (golden)', () => {
  test('the same world lands merge-first with no test pass at all', async () => {
    const world = mkCombinationWorld();
    const { first, second, runner } = combinationDraw(world, {
      breaker: { 'a1.txt': '1\n' },
      innocent: { 'a2.txt': '2\n' },
      env: { LAND_MERGE_FIRST_TESTS: '0' },
    });

    const all = await settled(world, runner);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.admission, 'merge_first', job.id);
    }
    // Today's behaviour, byte for byte: no admission gate run, no `tests` block on the row. (The
    // merge-first VERIFIER still gates the landed tip — that is the pre-existing path, and its worktree is
    // `land-verify-main-<tip12>`, not the admission's own.)
    assert.deepStrictEqual(admitTestRows(world), [], JSON.stringify(gateRows(world)));
    assert.deepStrictEqual(testRunDirs(world).filter((cwd) => cwd.includes('/land-admit-tests-')), [],
      'the admission never tested the combination');
    for (const id of [first.id, second.id]) {
      const rows = await waitAdmissionRow(world, id);
      assert.strictEqual(rows.length, 1, `${id}: ${JSON.stringify(rows)}`);
      assert.strictEqual(rows[0].verdict, 'ADMITTED', JSON.stringify(rows[0]));
      assert.strictEqual(rows[0].tests, undefined, 'the flag off runs no test pass, so the row carries none');
    }
  });
});
