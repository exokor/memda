// @test-inputs: ../lib/landing/triage.js ../lib/landing/train.js ../lib/landing/merge-first.js ../lib/landing/failure-identity.js helpers/landing-world.js

'use strict';

// Acceptance: an unfinished base rerun is INCONCLUSIVE — never base-red, never new.
//
// The site is `lib/landing/train.js`'s `if (res.status === 0 || res.error) continue;`. A
// launcher that hit its ceiling and a launcher that passed were the same event to the classifier: both
// left the file out of `failedOnBase`. The dangerous half of that is not the silent skip but its
// mirror image — the runner's partial transcript still carries its own `killed after 300000ms
// (possible synchronous spin)` row, which `failedFilesFromLog` reads as a FAILED block, so a file the
// base rerun never judged could be certified as "main is already red on it" and the fence could advance
// over a tip whose base comparison was cut short. This change gives the rerun a third per-file outcome
// (`inconclusiveOnBase: [{file, why}]`, `why` ∈ `timed_out` | `spawn_error`) and makes it flow through
// `triageFailures` (excluded from BOTH `baseRed` and `newFailing`) into the fence's own classification,
// where it is reported as UNMEASURED so the decision is `hold`, never `advance_no_new`.
//
// Everything runs on a scratch repository under os.tmpdir() (tests/helpers/landing-world.js) whose BASE
// commit carries a TOY CTM launcher, placed exactly where `train.js` will run it (see LAUNCHER_REL), and
// a toy test file, so the real `train.rerunOnBase` runs a real launcher inside a real base worktree.
// "The bound fired" is read
// from a marker the launcher never reached, never from elapsed wall clock (test-timing-lint: a
// loaded box can fail a budget assertion while a missing marker is causal and load cannot fake it).
//
// Tier: integration-shaped, but a single file — a real git repository, real worktrees, the real runner.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const triage = require('../lib/landing/triage');
const train = require('../lib/landing/train');
const mergeFirst = require('../lib/landing/merge-first');
const failureIdentity = require('../lib/landing/failure-identity');
// Layout names come from the layout itself (layout-literal-lint): a test may not spell a project
// directory or the bin directory.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { createWorldRegistry } = require('./helpers/landing-world');

// The scratch repository below is shaped like THIS repo but carries no `bin/`/`tools/` dir of its own, so
// the product's repo-root resolver (`@memda/shared/repo-root`#binScript/resolveBinDir) would fall back to
// the host's `MEMDA_CORE_DIR` checkout and read a DIFFERENT tree's `tools/test-runner-adapter.js` as
// canonical — `replayVerdict` then answers `unproven`, so `rerunOnBase` reports every file unproven
// instead of the fixture's own reds. `helpers/landing-world.js` drops the same variable for the git
// children a scratch world spawns, but the product reads it IN-PROCESS here, so this suite drops it for
// its run (in `before()`, never at module scope). The runner spawns one process per test file.
before(() => { delete process.env.MEMDA_CORE_DIR; });

const CTM_DIR = projectDirs().ctm;
const TOY_TEST = `${CTM_DIR}/tests/ac3-toy.test.js`;
const ADDED_TEST = `${CTM_DIR}/tests/ac3-added.test.js`;

// Where the world's toy launcher goes: `<CTM_DIR>/<the launcher's own script>`, read off `train.js`
// (`launcherFor` is the routing `rerunOnBase` itself dispatches through), never derived from
// `binDirName()` — that answers the REPOSITORY bin directory, whose name is NOT the project's (`bin`
// in tools, `tools` in the oss export, where `bin/` moves to `tools/` while the CTM project keeps its
// own `bin/` beside its own `lib/`). Built from the root name, the world wrote its launcher at
// `<CTM_DIR>/tools/run-test-suite.js`, the rerun then died `Cannot find module
// …/packages/ctm/bin/run-test-suite.js`, and the seven cases below went red in the
// export while `failedOnBase`/`inconclusiveOnBase` stayed empty — the fixture's path, not the code's.
const CTM_LAUNCHER = train.launcherFor(TOY_TEST).launcher;
const LAUNCHER_REL = path.join(CTM_LAUNCHER.dir, CTM_LAUNCHER.argv([])[0]);

const { mkWorld, mkTmp, runOk, landingDir, cleanup } = createWorldRegistry();

// The bound the launcher is given: `gateTimeoutMs` reads it off `config.gates`. Two values, deliberately
// far apart, because the two directions must not depend on how loaded the box is:
//   * the HANGING launchers are judged against `HANG_BOUND_SECONDS` — wide enough that a loaded host
//     still gets the launcher's own rows into the transcript before the bound fires (their absence is
//     load, their content is the case), and far below the hang itself, so the kill is always the kill;
//   * the launchers that FINISH get `FINISH_BOUND_SECONDS`, which is generous enough that "it reached
//     its last statement" is a statement about the launcher, never about the machine's load.
const HANG_BOUND_SECONDS = 2;
const HANG_BOUND_MS = HANG_BOUND_SECONDS * 1000;
const FINISH_BOUND_SECONDS = 30;

// --- the toy launchers ------------------------------------------------------------------------------

// (a) HANGS past the bound. It prints the runner's own ceiling-kill row FIRST — the exact bytes that
// failedFilesFromLog names — so the status quo reads the kill as a base-red file, and then never reaches its marker.
function hangingLauncher(marker) {
  return `'use strict';
process.stdout.write('[test-suite] FAILED (1 file(s)):\\n');
process.stdout.write('  - tests/ac3-toy.test.js: killed after ${HANG_BOUND_MS}ms (possible synchronous spin)\\n');
setTimeout(() => {
  require('fs').writeFileSync(${JSON.stringify(marker)}, 'finished\\n');
  process.exit(0);
}, 120000);
`;
}

// (a2) The same hang, but its partial transcript carries the FILE-level row only (no `: case` detail) —
// the shape in which the status quo certified the kill as base-red. `baseRedFiles` only keeps a file out
// of `baseRed` when the batch names a case base does not, so two case-less rows read as "base is at least
// as red as the batch". This is also why the third assertion is not vacuous here: the load-attributed
// spelling (`killed after Nms …` on both sides) is already `hold_load`, so the assertion has to be about
// this change's own addition — a timed-out launcher whose partial transcript looks base-red.
function hangingLauncherNoCase(marker) {
  return `'use strict';
process.stdout.write('[test-suite] FAILED (1 file(s)):\\n');
process.stdout.write('  - tests/ac3-toy.test.js\\n');
setTimeout(() => {
  require('fs').writeFileSync(${JSON.stringify(marker)}, 'finished\\n');
  process.exit(0);
}, 120000);
`;
}

// (b) FINISHES, naming the same file through the same FAILED block, and drops its marker.
function namingLauncher(marker) {
  return `'use strict';
process.stdout.write('[test-suite] FAILED (1 file(s)):\\n');
process.stdout.write('  - tests/ac3-toy.test.js: expected 1 to equal 2\\n');
require('fs').writeFileSync(${JSON.stringify(marker)}, 'finished\\n');
process.exit(1);
`;
}

// (c) FINISHES cleanly: no FAILED block at all.
function cleanLauncher(marker) {
  return `'use strict';
process.stdout.write('ok\\n');
require('fs').writeFileSync(${JSON.stringify(marker)}, 'finished\\n');
process.exit(0);
`;
}

// --- the world -------------------------------------------------------------------------------------

// A world whose BASE commit carries the toy launcher and the toy test file, so a rerun at `base` can
// really run the launcher (a `node <script> <file>` command, `LAUNCHER_REL`) inside the base worktree.
function rerunWorld(launcherBody) {
  const world = mkWorld();
  const launcher = path.join(world.repo, LAUNCHER_REL);
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, launcherBody);
  fs.mkdirSync(path.join(world.repo, CTM_DIR, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(world.repo, CTM_DIR, 'tests', 'ac3-toy.test.js'), "'use strict';\n");
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'ac3: toy launcher + toy test']);
  world.base = runOk(world.repo, ['rev-parse', 'HEAD']).trim();
  return world;
}

// A marker outside every worktree (`rerunOnBase` removes its own worktree in the `finally`), created by
// the launcher's LAST statement — so its absence proves the bound fired before the launcher finished.
const MARKERS = mkTmp('land-ac3-markers-');
function markerFor(name) {
  return path.join(MARKERS, name);
}

function ctxOf(world) {
  return { cwd: world.repo, top: world.repo, common: path.join(world.repo, '.git'), root: landingDir(world) };
}

function triageConfig(timeoutSeconds = HANG_BOUND_SECONDS) {
  return { triage: { maxFiles: 8 }, cachePaths: [], gates: [{ name: 'toy', run: '/bin/sh -c true', timeoutSeconds }] };
}

// The gate transcript that named the file. The reason is a PLAIN ASSERTION, deliberately: a
// load-attributed reason would already be `hold_load`, and the assertion has to be about this change's own
// contribution. Phase `ac3-selected` is carried by the `test-suite` label, so the row normalises to the
// CTM project directory exactly as a real gate's does.
const GATE_LOG = [
  '[test-gate] >>> ac3-selected',
  '[test-suite] FAILED (1 file(s)):',
  `  - tests/ac3-toy.test.js: expected 1 to equal 2`,
  '',
].join('\n');

// The same transcript with the reason the runner prints for a ceiling kill — that one is load-attributed,
// so the fence must hold on EITHER reading.
const GATE_LOG_CEILING = [
  '[test-gate] >>> ac3-selected',
  '[test-suite] FAILED (1 file(s)):',
  `  - tests/ac3-toy.test.js: killed after ${HANG_BOUND_MS}ms (possible synchronous spin)`,
  '',
].join('\n');

// …and one naming the added file too.
const GATE_LOG_TWO = [
  '[test-gate] >>> ac3-selected',
  '[test-suite] FAILED (2 file(s)):',
  `  - tests/ac3-toy.test.js: expected 1 to equal 2`,
  `  - tests/ac3-added.test.js: expected 3 to equal 4`,
  '',
].join('\n');

const V = 'a'.repeat(40);

async function readLog(world, jobId) {
  return fs.readFileSync(path.join(landingDir(world), 'logs', `${jobId}.log`), 'utf8');
}

after(async () => {
  await cleanup();
});

// ==================================================================================================
// A launcher that times out is INCONCLUSIVE for its file: neither base-red nor new
// ==================================================================================================

describe('a base rerun whose launcher times out yields inconclusiveOnBase', () => {
  test('train.rerunOnBase reports the third outcome and never base-red, even though its output named the file', async () => {
    const marker = markerFor('rerun-timeout');
    const world = rerunWorld(hangingLauncher(marker));
    const rerun = await train.rerunOnBase(world.repo, {
      base: world.base, files: [TOY_TEST], root: landingDir(world), jobId: 'ac3-rerun',
      signal: new AbortController().signal, timeoutMs: HANG_BOUND_MS,
    });
    // The launcher's own last statement never ran: the bound killed it (causal, not a wall-clock claim).
    assert.strictEqual(fs.existsSync(marker), false, 'the bound killed the launcher before its own last statement');
    assert.deepStrictEqual(rerun.inconclusiveOnBase, [{ file: TOY_TEST, why: 'timed_out' }]);
    // The row the partial transcript printed (`killed after Nms …`) is the KILL, not a verdict about
    // base: the status quo read it as `failedOnBase` and let the fence advance on it.
    assert.deepStrictEqual(rerun.failedOnBase, [], 'a partial transcript is never a base-red reading');
    assert.deepStrictEqual(rerun.ranFiles, [TOY_TEST], 'it did run — the file is simply not judged');
    assert.strictEqual(rerun.aborted, false, 'a ceiling kill is not an abort');
    // …and the base half really is in the log, so the bucket describes a run that happened.
    const log = await readLog(world, 'ac3-rerun');
    assert.match(log, /\[triage\] rerun on base [0-9a-f]{12}/);
    assert.match(log, new RegExp(`killed after ${HANG_BOUND_MS}ms`));
  });

  test('triageFailures excludes the file from BOTH buckets and carries the why on the record', async () => {
    const marker = markerFor('triage-timeout');
    const world = rerunWorld(hangingLauncher(marker));
    const record = await triage.triageFailures({
      workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'ac3-triage',
      logText: GATE_LOG, config: triageConfig(), signal: new AbortController().signal,
    });
    assert.strictEqual(fs.existsSync(marker), false, 'the bound fired here too');
    assert.strictEqual(record.skipped, null, 'the pass ran and reached a verdict — one launcher just did not');
    assert.deepStrictEqual(record.inconclusiveOnBase, [{ file: TOY_TEST, why: 'timed_out' }]);
    assert.deepStrictEqual(record.baseRed, [], 'not main’s debt');
    assert.deepStrictEqual(record.newFailing, [], 'and not this train’s either');
    // The persisted diagnosis (`job.triage`) states why on the row, so `land inspect <job>` reads it.
    assert.deepStrictEqual(record.triage.inconclusive, [{ file: TOY_TEST, why: 'timed_out' }]);
    assert.deepStrictEqual(record.triage.failedOnBase, []);
  });

  test('a launcher that FINISHES is still read exactly as before (base-red, or clean)', async () => {
    const namedMarker = markerFor('rerun-named');
    const named = rerunWorld(namingLauncher(namedMarker));
    const baseRed = await train.rerunOnBase(named.repo, {
      base: named.base, files: [TOY_TEST], root: landingDir(named), jobId: 'ac3-named',
      signal: new AbortController().signal, timeoutMs: FINISH_BOUND_SECONDS * 1000,
    });
    assert.strictEqual(fs.existsSync(namedMarker), true, 'this launcher reached its own last statement');
    assert.deepStrictEqual(baseRed.failedOnBase, [TOY_TEST], 'a finished launcher that names the file is base-red');
    assert.deepStrictEqual(baseRed.inconclusiveOnBase, [], 'nothing is inconclusive about a run that finished');

    const cleanMarker = markerFor('rerun-clean');
    const clean = rerunWorld(cleanLauncher(cleanMarker));
    const passed = await train.rerunOnBase(clean.repo, {
      base: clean.base, files: [TOY_TEST], root: landingDir(clean), jobId: 'ac3-clean',
      signal: new AbortController().signal, timeoutMs: FINISH_BOUND_SECONDS * 1000,
    });
    assert.strictEqual(fs.existsSync(cleanMarker), true);
    assert.deepStrictEqual(passed.failedOnBase, []);
    assert.deepStrictEqual(passed.inconclusiveOnBase, [], 'exit 0 on base is a verdict, not a skip');
  });
});

// ==================================================================================================
// The fence decision for that run is hold (or hold_load), never advance_no_new
// ==================================================================================================

describe('an unfinished base comparison never certifies the tip', () => {
  test('the run’s classification through the pure function is hold, never advance_no_new', async () => {
    const marker = markerFor('fence-timeout');
    const world = rerunWorld(hangingLauncherNoCase(marker));
    const jobId = 'ac3-fence';
    const classified = await mergeFirst.newIdentities({
      ctx: ctxOf(world), config: triageConfig(), workdir: world.repo, base: world.base, logText: GATE_LOG, jobId,
    });
    const identities = failureIdentity.identitiesFromLog(GATE_LOG).identities;
    assert.strictEqual(identities.length, 1, 'the gate log named the file — the run is not identity-less');
    assert.strictEqual(identities[0].loadAttributed, false, 'and it is NOT attributed to load: this is the case');
    // The site reports the run as UNMEASURED, which is what the verifier's own reduction
    // (`merge-first.js`: `!classified.triaged.skipped ? classified.identities : null`) reads as null.
    const introduced = classified.triaged.skipped ? null : classified.identities;
    const decision = mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities: introduced, validated: V });
    assert.strictEqual(decision, 'hold', 'an unmeasured base comparison holds the fence');
    assert.notStrictEqual(decision, 'advance_no_new', 'never an advance');
    assert.strictEqual(introduced, null, 'an unfinished base rerun is UNMEASURED, not empty');
    assert.strictEqual(typeof classified.triaged.skipped, 'string', 'the run says WHY it could not classify');
    assert.match(String(classified.triaged.skipped), /did not finish for .*ac3-toy\.test\.js \(timed_out\)/);
    assert.deepStrictEqual(classified.identities, [], 'nobody is blamed for a file that was never measured');

    // The leak this closes, re-derived through the classifier's own helpers: `failedOnBase: [TOY_TEST]` is
    // what the status quo read off this partial transcript, and with that reading `baseRedFiles` calls the
    // file MAIN'S DEBT — the classification is then empty and MEASURED, and the fence advances past a tip
    // whose base comparison was cut short by the host.
    const baseText = await triage.baseOutputOf(path.join(landingDir(world), 'logs', `${jobId}.log`));
    assert.match(baseText, /ac3-toy\.test\.js/, 'the base half really named the file it was killed on');
    assert.deepStrictEqual(
      triage.baseRedFiles({ failing: [TOY_TEST], failedOnBase: [TOY_TEST], batchText: GATE_LOG, baseText }),
      [TOY_TEST],
    );
    assert.strictEqual(
      mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities: [], validated: V }),
      'advance_no_new',
    );
  });

  test('the load-attributed reading of the same run is hold_load — still never an advance', async () => {
    const marker = markerFor('fence-ceiling');
    const world = rerunWorld(hangingLauncher(marker));
    const classified = await mergeFirst.newIdentities({
      ctx: ctxOf(world), config: triageConfig(), workdir: world.repo, base: world.base,
      logText: GATE_LOG_CEILING, jobId: 'ac3-fence-ceiling',
    });
    assert.deepStrictEqual(classified.identities, []);
    const identities = failureIdentity.identitiesFromLog(GATE_LOG_CEILING).identities;
    assert.strictEqual(identities[0].loadAttributed, true, 'the runner’s own ceiling-kill row');
    const introduced = classified.triaged.skipped ? null : classified.identities;
    const decision = mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities: introduced, validated: V });
    assert.ok(decision === 'hold' || decision === 'hold_load', `hold or hold_load, got ${decision}`);
    assert.notStrictEqual(decision, 'advance_no_new');
  });

  test('a base rerun that FINISHED still lets the fence advance over main’s own debt', async () => {
    // The contrast that keeps this honest: a launcher that completes and reproduces the failure is
    // base-red, the classification is empty-but-MEASURED, and `advance_no_new` is exactly right.
    const marker = markerFor('fence-named');
    const world = rerunWorld(namingLauncher(marker));
    const classified = await mergeFirst.newIdentities({
      ctx: ctxOf(world), config: triageConfig(FINISH_BOUND_SECONDS), workdir: world.repo, base: world.base, logText: GATE_LOG, jobId: 'ac3-fence-named',
    });
    assert.strictEqual(classified.triaged.skipped, null);
    assert.deepStrictEqual(classified.identities, []);
    const identities = failureIdentity.identitiesFromLog(GATE_LOG).identities;
    assert.strictEqual(
      mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities: classified.identities, validated: V }),
      'advance_no_new',
    );
  });
});

// ==================================================================================================
// A file absent on base keeps its current disposition
// ==================================================================================================

describe('an added file is not base-broken and not reported as inconclusive', () => {
  test('the file the branch added is skipped by the rerun and stays NEW', async () => {
    const marker = markerFor('triage-added');
    const world = rerunWorld(namingLauncher(marker));
    const record = await triage.triageFailures({
      workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'ac3-added',
      logText: GATE_LOG_TWO, config: triageConfig(FINISH_BOUND_SECONDS), signal: new AbortController().signal,
    });
    assert.strictEqual(fs.existsSync(marker), true, 'the launcher ran for the file that IS on base');
    assert.deepStrictEqual(record.inconclusiveOnBase, [], 'a file that is not on base is not an unfinished run');
    assert.deepStrictEqual(record.baseRed, [TOY_TEST], 'only the file base actually reproduced');
    assert.deepStrictEqual(record.newFailing, [ADDED_TEST], 'the added file keeps its disposition: it is new');
    // The added file never reached a launcher — `ranFiles` is empty of it by construction.
    assert.ok(!record.triage.failedOnBase.includes(ADDED_TEST));
  });
});

// ==================================================================================================
// The lint half's timeoutIs behaviour is untouched
// ==================================================================================================

describe('the lint half is exactly as it was (timeoutIs default `new`)', () => {
  const trainLint = { phase: 'ctm-lint', cmd: 'node tc-lint.js', detail: ['  - a.txt: 11 lines exceeds its freeze 3 (frozen files only shrink)'] };
  const timedOut = { status: null, timedOut: true, error: null, output: '' };
  const errored = { status: null, timedOut: false, error: new Error('spawn ENOENT'), output: '' };

  test('the default reading is `new`, and the admission caller’s `inconclusive` opt-in is unchanged', () => {
    assert.strictEqual(triage.lintClassification(trainLint, null), 'new', 'a lint that never ran proves nothing');
    assert.strictEqual(triage.lintClassification(trainLint, timedOut), 'new');
    assert.strictEqual(triage.lintClassification(trainLint, errored), 'new');
    assert.strictEqual(triage.lintClassification(trainLint, timedOut, { timeoutIs: 'inconclusive' }), 'inconclusive');
    assert.strictEqual(triage.lintClassification(trainLint, errored, { timeoutIs: 'inconclusive' }), 'inconclusive');
  });

  test('a record built before the change (no inconclusiveOnBase key at all) is read as it always was', () => {
    // The additive field can never turn an existing caller’s record into a hold: `undefined` is not a
    // non-empty bucket, so `triageFailures`’ own readers and `decideAfterTriage` keep their meaning.
    const legacy = { skipped: null, failing: [TOY_TEST], baseRed: [TOY_TEST], newFailing: [], lint: false, phasesCut: false };
    assert.deepStrictEqual(triage.decideAfterTriage({ triage: legacy }), { action: 'land_base_red', baseRed: [TOY_TEST], lintBaseRed: [] });
  });
});

// ==================================================================================================
// The third bucket must not let the OTHER readers land (or blame) an unmeasured failure
// ==================================================================================================

describe('a partially measured record never claims the tip is clean', () => {
  const OTHER = `${CTM_DIR}/tests/ac3-other.test.js`;
  const record = (extra) => ({
    skipped: null, failing: [OTHER, TOY_TEST], baseRed: [OTHER], newFailing: [], lint: false, phasesCut: false,
    lintBaseRed: [], lintNew: [], ...extra,
  });

  test('`land_base_red` needs EVERY failing file measured — an inconclusive one reports as the gate found it', () => {
    // The dangerous record: one file genuinely base-red, one whose launcher never finished. Without the
    // third bucket in the decision this reaches `land_base_red` (the train LANDS over an unmeasured file).
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: record({ inconclusiveOnBase: [{ file: TOY_TEST, why: 'timed_out' }] }) }),
      { action: 'today', reason: 'triage_inconclusive' },
    );
    // …and, non-vacuously, the same record with nothing inconclusive still lands: the rule is about the
    // third bucket, never a general refusal to land main's debt.
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: record({}) }),
      { action: 'land_base_red', baseRed: [OTHER], lintBaseRed: [] },
    );
  });

  test('a file the rerun never started is not handed to attribution either', () => {
    const only = {
      skipped: null, failing: [TOY_TEST], baseRed: [], newFailing: [], lint: false, phasesCut: false,
      lintBaseRed: [], lintNew: [], inconclusiveOnBase: [{ file: TOY_TEST, why: 'spawn_error' }],
    };
    assert.deepStrictEqual(triage.decideAfterTriage({ triage: only }), { action: 'today', reason: 'triage_inconclusive' });
    // The two readings this change replaces: the launcher never started, so the status quo left the file in
    // `newFailing` and the singleton handed it to ATTRIBUTION — a submitter blamed for the host.
    const statusQuo = { ...only, inconclusiveOnBase: [], newFailing: [TOY_TEST] };
    assert.deepStrictEqual(triage.decideAfterTriage({ triage: statusQuo }), { action: 'attribute', newFailing: [TOY_TEST], lintNew: [] });
  });
});
