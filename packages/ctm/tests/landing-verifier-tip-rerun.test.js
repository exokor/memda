'use strict';
// The VERIFIER TIP RERUN (docs: `lib/landing/verifier-tip-rerun.js`, module header): a would-be
// `new_failure` hold gets ONE isolated replay of each introduced identity on the tip the gate just
// failed, so a one-off flake does not hold the origin fence for hours.
//
//   - a fake test that fails in the gate and PASSES when re-run alone on the tip -> the fence is NOT
//     held: it ADVANCES onto the tip, one flake event per identity reaches the machine store, and the
//     run's row carries `fence: 'advance_flaky'`, the flaky identity and the rerun's results.
//   - a fake that fails AGAIN on the tip -> the hold stands (`new_failure`), and the row carries the
//     `tipRerun` results.
//   - a rerun that reaches no verdict (timeout/error) -> the hold stands; never advance on missing
//     evidence.
//   - `LAND_VERIFIER_TIP_RERUN=0` -> today's behaviour: no rerun at all, the fence holds.
//   - identities that are base-red only (`advance_no_new`) -> nothing is re-run.
//   - the `failing: phase=ctm-tests` line a real gate prints for EVERY failing phase is REDUNDANT when
//     a re-runnable identity in the same run names that phase -> the rerun still happens.
//   - an UNCOVERED `failing: phase=export-layout` line names a failure nothing can re-run -> hold.
//
// The worlds are scratch repositories (`tests/helpers/landing-world.js`) with a scripted gate and a
// scripted launcher — the fixture style of `tests-integration/landing-merge-first.test.js` — driven
// IN-PROCESS through `mergeFirst.verifierTick`, so nothing here spawns this repository's own suite.
// The flake store is pointed at a temp dir through the writer's own override (`XDG_CACHE_HOME`, read by
// `tools/test-result-cache.js#defaultCacheDir`), never at the machine's real `~/.cache`.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const tipRerun = require('../lib/landing/verifier-tip-rerun');
const failureIdentity = require('../lib/landing/failure-identity');
const triage = require('../lib/landing/triage');
const lintChainTree = require('../lib/landing/lint-chain-tree');
const train = require('../lib/landing/train');
const { binDirName } = require('@memda/shared/repo-root');

const {
  mkTmp, mkWorld, advanceTarget, commitFile, runOk, metricLines, cleanup, killChildren, initRepo,
} = require('./helpers/landing-world').createWorldRegistry();

// The layout, resolved — no case spells a project directory.
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];
const BIN_DIR = binDirName(__dirname);

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The ONE machine-level flake store, pointed at a temp dir for this file (in `before()`, restored in
// `after()`, never at module scope). `flakeStorePath()` resolves it on every call, so the run below reads
// the same env the writer does.
const SAVED_CACHE = Object.prototype.hasOwnProperty.call(process.env, 'XDG_CACHE_HOME') ? process.env.XDG_CACHE_HOME : null;
// The cases count the verifier's own runs on a hold (base classification, tip rerun). Land-first's
// `settleCulprit` adds a tip probe (`culprit.reproducesAt`) to that count, so this file runs the
// `LAND_FIRST=0` verifier it was written against.
const SAVED_LAND_FIRST = Object.prototype.hasOwnProperty.call(process.env, 'LAND_FIRST') ? process.env.LAND_FIRST : null;
// The scratch worlds below carry no `bin/`/`tools/` dir of their own, so the product's repo-root resolver
// (`@memda/shared/repo-root`#binScript/resolveBinDir) would fall back to the host's `MEMDA_CORE_DIR`
// checkout and read a DIFFERENT tree's `tools/test-runner-adapter.js` as canonical — `replayVerdict` then
// answers `unproven`, so the base/tip classifications advance the fence (`advance_no_new`) where the
// fixture's own reds must hold it. `helpers/landing-world.js` drops the same variable for the git children
// a scratch world spawns, but the product reads it IN-PROCESS here, so this suite drops it for its run.
const SAVED_MEMDA_CORE_DIR = Object.prototype.hasOwnProperty.call(process.env, 'MEMDA_CORE_DIR') ? process.env.MEMDA_CORE_DIR : null;
let cacheDir;
before(() => {
  cacheDir = mkTmp('verifier-tip-rerun-cache-');
  process.env.XDG_CACHE_HOME = cacheDir;
  process.env.LAND_FIRST = '0';
  delete process.env.MEMDA_CORE_DIR;
});
after(() => {
  if (SAVED_CACHE === null) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = SAVED_CACHE;
  if (SAVED_LAND_FIRST === null) delete process.env.LAND_FIRST;
  else process.env.LAND_FIRST = SAVED_LAND_FIRST;
  if (SAVED_MEMDA_CORE_DIR === null) delete process.env.MEMDA_CORE_DIR;
  else process.env.MEMDA_CORE_DIR = SAVED_MEMDA_CORE_DIR;
});

function flakeStorePath() {
  return path.join(cacheDir, 'ctm-memda-test-results', 'flake-events.jsonl');
}

function flakeRows() {
  let raw;
  try {
    raw = fs.readFileSync(flakeStorePath(), 'utf8');
  } catch (error) {
    /* expected: no flake has been recorded yet in this run */
    return [];
  }
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// The store is machine-level and shared by every case in this file (and by every worktree), so a case
// that asserts "exactly one event" / "no event" starts from a store this case owns.
function resetFlakeStore() {
  fs.rmSync(flakeStorePath(), { force: true });
}

// The switch is read from the environment on every call, so a case saves and restores it itself.
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// --- the fixture world ----------------------------------------------------------------------------

// The gate: FAILs, naming ONE test file and nothing else. `[test-gate] >>> <phase>` is what makes the
// `[test-suite] FAILED` block top-level for the identity parser, and there is deliberately no
// `failing: phase=…` line — that would be a `phase` identity, which this module refuses to re-run (see
// its header), so the fixture would then be testing the refusal instead of the rerun.
function failingTestGate() {
  const file = path.join(mkTmp('verifier-tip-rerun-gate-'), 'gate.sh');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# The tip-rerun fixture gate — never this repository’s own suite.',
    "printf '[test-gate] >>> ctm-tests\\n'",
    "printf '[test-suite] FAILED (1 file(s)):\\n'",
    "printf '  - tests/flaky.test.js\\n'",
    'exit 1',
    '',
  ].join('\n'));
  return file;
}

// The launcher `train.launcherFor` routes `packages/ctm/tests/flaky.test.js` to
// (`node bin/run-test-suite.js <file>`, run inside the project). It FAILs iff its own tree carries
// `tests/broken.marker` — so "fails again on the tip" is a property of the TIP COMMIT, not of the fake —
// and every run is recorded, so a case can count the reruns rather than trust them.
function failingMarkerLauncher() {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const dir = process.env.LAND_SENTINEL_DIR || '';",
    "if (dir) fs.appendFileSync(path.join(dir, 'test-runs.log'), 'cwd=' + process.cwd() + '\\n');",
    "if (fs.existsSync(path.join(process.cwd(), 'tests', 'broken.marker'))) {",
    "  process.stdout.write('[test-suite] FAILED (1 file(s)):\\n  - tests/flaky.test.js\\n');",
    '  process.exit(1);',
    '}',
    "process.stdout.write('[test-suite] PASS\\n');",
    '',
  ].join('\n');
}

// A scratch world whose main carries the test file and its launcher. `world.fence` is the commit the
// fence is left at, so a case moves main forward to get "the verifier is due on a newer tip".
function flakyWorld() {
  const world = mkWorld({ gateRun: `/bin/sh ${failingTestGate()}` });
  for (const [name, content] of Object.entries({
    [`${CTM_DIR}/tests/flaky.test.js`]: "'use strict';\n", // never executed: the launcher is scripted
    [`${CTM_DIR}/bin/run-test-suite.js`]: failingMarkerLauncher(),
  })) {
    fs.mkdirSync(path.dirname(path.join(world.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: the test file and its launcher']);
  world.fence = runOk(world.repo, ['rev-parse', 'main']).trim();
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.fence]);
  return world;
}

// The same world, with a gate that prints the lines a case hands it — the way `tools/test-gate.sh` prints
// them (a `[test-gate] >>> <phase>` header, the phase's own transcript, then the `failing: phase=…` line
// for every phase that failed). The world's tip moves past the fence, so a run is due on it.
function phaseGateWorld(lines) {
  const world = flakyWorld();
  const gate = path.join(world.dir, 'phase-gate.sh');
  fs.writeFileSync(gate, ['#!/bin/sh', '# The tip-rerun fixture gate — never this repository’s own suite.', ...lines, 'exit 1', ''].join('\n'));
  const config = path.join(world.repo, '.ctm.json');
  const parsed = JSON.parse(fs.readFileSync(config, 'utf8'));
  parsed.landing.gates = [{ name: 'sentinel', run: `/bin/sh ${gate}`, timeoutSeconds: 60 }];
  fs.writeFileSync(config, `${JSON.stringify(parsed, null, 2)}\n`);
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: a gate that names its failing phases']);
  world.fence = runOk(world.repo, ['rev-parse', 'main']).trim();
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.fence]);
  world.tip = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
  return world;
}

function ctxFor(world) {
  return {
    cwd: world.repo,
    root: path.join(world.repo, '.git', 'landing'),
    common: path.join(world.repo, '.git'),
  };
}

function testRuns(world) {
  try {
    return fs.readFileSync(path.join(world.sentinelDir, 'test-runs.log'), 'utf8').split('\n').filter(Boolean);
  } catch (error) {
    /* expected: no launcher has run yet */
    return [];
  }
}

function verifiedTip(world) {
  const res = fs.existsSync(path.join(world.repo, '.git', 'refs', 'landing', 'validated', 'main'))
    ? runOk(world.repo, ['rev-parse', 'refs/landing/validated/main']).trim()
    : null;
  return res;
}

// ONE verifier run, in-process, on the tip that is due — the run's own result plus the row it wrote.
async function runVerifierOnce(world, { env = {}, deps = {} } = {}) {
  mergeFirst.verifierReset();
  resetFlakeStore();
  const ctx = ctxFor(world);
  // The launchers the reruns spawn inherit this process's environment (`train.runShell`), so the world's
  // sentinel directory — where the fixture launcher records every run — is set here and restored below.
  const vars = { LAND_SENTINEL_DIR: world.sentinelDir, ...env };
  const saved = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
    process.env[name] = value;
  }
  try {
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due, 'the verifier is due on the world’s newer tip');
    mergeFirst.verifierTick(ctx, null, deps);
    const result = await mergeFirst.verifierSettled();
    return { result, due, rows: metricLines(world).filter((row) => row.event === 'verify') };
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === null) delete process.env[name]; else process.env[name] = value;
    }
  }
}

// ================================================================================================
// The flake: every introduced identity passes alone on the tip, so the fence ADVANCES
// ================================================================================================

describe('the verifier tip rerun — a flake does not hold the fence', () => {
  test('the identity passes alone on the tip: the fence advances, one flake event is written, the row says so', async () => {
    const world = flakyWorld();
    // Nothing in this world is red: the gate FAILs because the fixture says so, and no tree carries the
    // marker — so the base rerun at V passes, the tip rerun passes, and the failure is a flake.
    const tip = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const identity = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/flaky.test.js` });

    const { result, rows } = await runVerifierOnce(world, { deps: { afterValidated: async () => {} } });

    assert.strictEqual(result.verdict, 'FAIL', 'the gate really failed');
    assert.strictEqual(result.fence, 'advance_flaky', JSON.stringify(result));
    assert.strictEqual(result.advanced, true);
    assert.deepStrictEqual(result.flaky, [identity], 'the flaky identity is named');
    assert.strictEqual(verifiedTip(world), tip, 'the fence advanced onto the tip the gate gated');

    // The row: the flake verdict, the identity and the rerun's own evidence.
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    const row = rows[0];
    assert.strictEqual(row.fence, 'advance_flaky');
    assert.strictEqual(row.tip, tip);
    assert.strictEqual(row.previous, world.fence, 'the fence moved from V to the tip');
    assert.strictEqual(row.advanced, true);
    assert.deepStrictEqual(row.flaky, [identity]);
    assert.ok(row.tipRerun && Number.isFinite(row.tipRerun.seconds), JSON.stringify(row.tipRerun));
    assert.strictEqual(row.tipRerun.results.length, 1);
    assert.strictEqual(row.tipRerun.results[0].identity, identity);
    assert.strictEqual(row.tipRerun.results[0].passed, true);
    assert.ok(row.tipRerun.results[0].logPath, 'the rerun points at the log that produced it');

    // ONE flake event, in the machine store, carrying the source, the tip, the identity and the log.
    const flakes = flakeRows();
    assert.strictEqual(flakes.length, 1, JSON.stringify(flakes));
    assert.strictEqual(flakes[0].source, 'verifier-tip-rerun');
    assert.strictEqual(flakes[0].tip, tip);
    assert.strictEqual(flakes[0].identity, identity);
    assert.strictEqual(flakes[0].project, 'ctm');
    assert.strictEqual(flakes[0].file, `${CTM_DIR}/tests/flaky.test.js`);
    assert.ok(flakes[0].logPath && flakes[0].logPath.endsWith('.log'), JSON.stringify(flakes[0].logPath));
    assert.strictEqual(flakes[0].resultsPath, flakes[0].logPath);
    assert.ok(flakes[0].failureText, 'the first-attempt failure is carried');

    // The rerun ran ONCE, on the tip — the base rerun at V and the tip rerun (one aborted/one passed).
    assert.strictEqual(testRuns(world).length, 2, JSON.stringify(testRuns(world)));
  });
});

// ================================================================================================
// The `failing: phase=…` line every real gate prints: redundant when covered, blocking when
// not (tools/test-gate.sh + lib/landing/failure-identity.js)
// ================================================================================================

describe('the verifier tip rerun — phase identity coverage', () => {
  test('a REDUNDANT `failing: phase=ctm-tests` line does not block the rerun — the phase is covered', async () => {
    // The shape a REAL gate prints (tools/test-gate.sh): the phase header, the test failure block, then
    // `[test-gate] failing: phase=<name> rc=<n> at=<iso>` for the phase that failed. The `phase` identity
    // that line makes is redundant — the test identity under the same header already names the phase — so
    // the flaky test is re-run and the fence advances.
    const world = phaseGateWorld([
      "printf '[test-gate] >>> ctm-tests\\n'",
      "printf '[test-suite] FAILED (1 file(s)):\\n'",
      "printf '  - tests/flaky.test.js\\n'",
      "printf '[test-gate] failing: phase=ctm-tests rc=1 at=2026-11-13T00:00:00Z\\n'",
    ]);
    // `flaky`/`tipRerun` name the identities that were RE-RUN, which are the classified ones
    // (`classifiedNewIdentities` -> `triage`'s `newFailing`, a bare file list, exactly as
    // `merge-first.js`'s `holdIdentities` already spells it); the row's `identities` are the run's own,
    // under which the same file appears in phase `ctm-tests`.
    const rerun = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/flaky.test.js` });
    const named = failureIdentity.identityKey({ kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/flaky.test.js` });

    const { result, rows } = await runVerifierOnce(world, { deps: { afterValidated: async () => {} } });

    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(result.fence, 'advance_flaky', JSON.stringify(result));
    assert.deepStrictEqual(result.flaky, [rerun], 'only the re-runnable identity is named as flaky');
    assert.strictEqual(verifiedTip(world), world.tip, 'the fence advanced onto the tip the gate gated, with the phase covered');
    assert.strictEqual(rows[0].fence, 'advance_flaky');
    assert.deepStrictEqual(rows[0].identities, [named, failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests' })],
      'the run still NAMES both identities on the row, in log order');
    assert.strictEqual(rows[0].tipRerun.results.length, 1, 'the redundant phase identity is never re-run');
    assert.strictEqual(rows[0].tipRerun.results[0].passed, true);
    assert.strictEqual(flakeRows().length, 1, 'and the flake is recorded');
    assert.strictEqual(testRuns(world).length, 2, 'the base rerun at V, then the tip rerun');
  });

  test('an UNCOVERED `failing: phase=export-layout` line still holds — nothing can re-run it', async () => {
    // Two phases failed; only the ctm-tests one printed a test row. `export-layout` is named by nothing
    // this module can re-run, so the run holds as today: advancing on the one identity that happened to be
    // re-runnable would be evidence about part of the failure, not the failure.
    const world = phaseGateWorld([
      "printf '[test-gate] >>> ctm-tests\\n'",
      "printf '[test-suite] FAILED (1 file(s)):\\n'",
      "printf '  - tests/flaky.test.js\\n'",
      "printf '[test-gate] failing: phase=ctm-tests rc=1 at=2026-11-13T00:00:00Z\\n'",
      "printf '[test-gate] >>> export-layout\\n'",
      "printf '[test-gate] failing: phase=export-layout rc=1 at=2026-11-13T00:00:01Z\\n'",
    ]);
    const before = testRuns(world).length;

    // The never-block decision (`never-block.js`/`never-block-settle.js`): this case counts the verifier's own runs on
    // a hold and asserts the base classification is the only one. The never-block decision turns this same
    // hold into a `fix_forward`, whose ADVISORY scan (`culprit.reproducesAt`) is one more run, so the
    // case runs the earlier `settleCulprit` it was written against.
    const { result, rows } = await runVerifierOnce(world, {
      env: { LAND_NEVER_BLOCK: '0' },
      deps: { afterValidated: async () => {} },
    });

    assert.strictEqual(result.fence, 'hold', JSON.stringify(result));
    assert.strictEqual(verifiedTip(world), world.fence, 'the fence stays where it was');
    assert.strictEqual(testRuns(world).length, before + 1, 'only the base classification ran: no tip rerun');
    assert.strictEqual(rows[0].tipRerun, undefined, 'no rerun was due, so the row carries no rerun field');
    assert.deepStrictEqual(flakeRows(), [], 'and nothing was recorded as a flake');
  });
});

// ================================================================================================
// The failure reproduces on the tip: the hold stands, with the rerun's results on the row
// ================================================================================================

describe('the verifier tip rerun — a failure that reproduces on the tip still holds', () => {
  test('the identity fails again alone on the tip: `new_failure`, the fence holds, the row carries the results', async () => {
    const world = flakyWorld();
    // The marker is committed BETWEEN V and the tip: the base rerun at V passes, the tip rerun fails.
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/broken.marker`, 'broken\n', 'main: the regression');

    const { result, rows } = await runVerifierOnce(world, { deps: { afterValidated: async () => {} } });

    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(result.fence, 'hold', JSON.stringify(result));
    assert.notStrictEqual(result.advanced, true);
    assert.strictEqual(verifiedTip(world), world.fence, 'a reproducing failure never advances the fence');
    assert.strictEqual(rows[0].fence, 'hold');
    assert.strictEqual(rows[0].flaky, undefined, 'nothing was a flake');
    assert.ok(rows[0].tipRerun, JSON.stringify(rows[0]));
    assert.strictEqual(rows[0].tipRerun.inconclusive, undefined);
    assert.strictEqual(rows[0].tipRerun.results.length, 1);
    assert.strictEqual(rows[0].tipRerun.results[0].passed, false, 'it failed again on the tip');
    assert.strictEqual(rows[0].tip, tip);
    assert.deepStrictEqual(flakeRows(), [], 'a reproducing failure is not flake evidence');
  });
});

// ================================================================================================
// A rerun that reaches no verdict holds, whatever it was that went wrong
// ================================================================================================

describe('the verifier tip rerun — a rerun without a verdict holds', () => {
  for (const failure of [
    { name: 'the rerun timed out', result: { identity: 'x', key: 'x', file: 'x', seconds: 0.1, inconclusive: 'the tip rerun was stopped' } },
    { name: 'the rerun threw (infra)', result: { identity: 'x', key: 'x', file: 'x', seconds: 0.1, inconclusive: 'tip rerun failed: ENOSPC' } },
    { name: 'the file is not on the tip tree', result: { identity: 'x', key: 'x', file: 'x', seconds: 0.1, inconclusive: 'x is not on the tip tree' } },
  ]) {
    test(`${failure.name}: the hold stands and the row says why`, async () => {
      const world = flakyWorld();
      advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');

      const { result, rows } = await runVerifierOnce(world, {
        deps: { afterValidated: async () => {}, rerunIdentity: async () => failure.result },
      });

      assert.strictEqual(result.fence, 'hold', JSON.stringify(result));
      assert.strictEqual(verifiedTip(world), world.fence, 'never advance on missing evidence');
      assert.strictEqual(rows[0].fence, 'hold');
      assert.strictEqual(rows[0].tipRerun.inconclusive, true, JSON.stringify(rows[0].tipRerun));
      assert.strictEqual(rows[0].tipRerun.reason, failure.result.inconclusive);
      assert.deepStrictEqual(flakeRows(), [], 'an inconclusive rerun writes no flake event');
    });
  }
});

// ================================================================================================
// The switch: `LAND_VERIFIER_TIP_RERUN=0` is today's behaviour, byte for byte
// ================================================================================================

describe('the verifier tip rerun — the switch', () => {
  test('the flag is on in source and off only on request, read per call', () => {
    return withEnv('LAND_VERIFIER_TIP_RERUN', null, async () => {
      assert.strictEqual(tipRerun.tipRerunEnabled(), true, 'the source default');
      await withEnv('LAND_VERIFIER_TIP_RERUN', '1', async () => {
        assert.strictEqual(tipRerun.tipRerunEnabled(), true);
      });
      await withEnv('LAND_VERIFIER_TIP_RERUN', '0', async () => {
        assert.strictEqual(tipRerun.tipRerunEnabled(), false);
        assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [{ kind: 'test', key: 'a' }], introduced: [{ kind: 'test', key: 'a' }] }), false);
      });
      assert.strictEqual(process.env.LAND_VERIFIER_TIP_RERUN, undefined, 'and the flag is not left set');
    });
  });

  test('with the flag OFF a flake holds the fence exactly as before: no rerun, no flake event', async () => {
    const world = flakyWorld();
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');

    const { result, rows } = await runVerifierOnce(world, {
      env: { LAND_VERIFIER_TIP_RERUN: '0' },
      deps: { afterValidated: async () => {} },
    });

    assert.strictEqual(result.fence, 'hold', JSON.stringify(result));
    assert.strictEqual(verifiedTip(world), world.fence, 'the fence does not move');
    assert.strictEqual(rows[0].tipRerun, undefined, 'no rerun ran, so the row carries no rerun field');
    assert.strictEqual(testRuns(world).length, 1, 'only the base classification ran');
    assert.deepStrictEqual(flakeRows(), [], 'and nothing was recorded as a flake');
  });
});

// ================================================================================================
// Nothing to rerun is not a reason to rerun
// ================================================================================================

describe('the verifier tip rerun — the applicability rule', () => {
  const identity = { kind: 'test', phase: '', key: `${CTM_DIR}/tests/x.test.js` };
  const lint = { kind: 'lint', phase: 'ctm-lint', key: 'node tools/lint-parallel.js', project: CTM_DIR };
  const phase = { kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests', project: null };

  test('an advance (no new identity) never reruns: there is nothing to rerun', () => {
    for (const decision of ['advance', 'advance_no_new', 'advance_cached']) {
      assert.strictEqual(tipRerun.tipRerunApplies({ decision, holdReason: null, identities: [identity], introduced: [] }), false, decision);
    }
    // …and a hold for any reason OTHER than `new_failure` is untouched too.
    for (const reason of ['inconclusive', 'no_new_failures_off', 'no_validated_base', 'unclassified_fail']) {
      assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: reason, identities: [identity], introduced: [identity] }), false, reason);
    }
  });

  test('a `new_failure` hold with an introduced identity reruns; an unmeasured one does not', () => {
    assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [identity], introduced: [identity] }), true);
    assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [identity], introduced: [] }), false, 'advance_no_new would have been the decision');
    assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [identity], introduced: null }), false, 'an unclassified FAIL is not a list of nothing');
    assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [], introduced: [identity] }), false, 'a run that named no identity has no evidence to re-run');
  });

  test('a run that named an UNCOVERED phase identity is not re-run; a covered one is', () => {
    const covered = { kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests', project: null };
    const ditto = { kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/x.test.js` };
    const uncovered = { kind: 'phase', phase: 'export-layout', key: 'export-layout', project: null };
    assert.strictEqual(tipRerun.rerunnable(identity), true);
    assert.strictEqual(tipRerun.rerunnable(lint), true);
    assert.strictEqual(tipRerun.rerunnable(covered), false, 'a phase identity names no command and no directory');
    assert.strictEqual(tipRerun.rerunnable({ kind: 'lint', phase: 'nonsense', key: 'x' }), false, 'an unknown phase is never guessed at');
    assert.strictEqual(tipRerun.rerunnable(null), false);

    // Coverage is by PHASE: `tools/test-gate.sh` prints the `failing:` line for every failing phase, and the
    // phase header puts the test rows under that same phase.
    assert.strictEqual(tipRerun.phaseCovered(covered, [ditto, covered]), true);
    assert.strictEqual(tipRerun.phaseCovered(covered, [lint, covered]), false, 'ctm-lint does not cover ctm-tests');
    assert.strictEqual(tipRerun.phaseCovered(uncovered, [ditto, covered, uncovered]), false);
    assert.strictEqual(tipRerun.phaseCovered(ditto, [ditto]), false, 'only a `phase` identity is ever covered');
    assert.strictEqual(tipRerun.phaseCovered({ kind: 'phase', phase: '', key: '' }, [ditto]), false, 'a nameless phase covers nothing');

    assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [ditto, covered], introduced: [ditto] }), true);
    assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [ditto, covered, uncovered], introduced: [ditto] }), false);
    assert.strictEqual(tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [uncovered], introduced: [ditto] }), false);
  });

  // The incident's OWN shape, which the case above does not
  // reach — a TEST identity under the `export-layout` phase, not merely the phase's `failing:` line.
  // The phase runs the file inside an EXPORTED tree (`packages/ctm/tests/…`, `npm ci`'d apart), so a
  // native replay of that identity answers a different question. Before this fix the test identity WAS
  // re-runnable, which covered its own phase, so `tipRerunApplies` said true: the run re-ran natively,
  // came back green, and the fence advanced past a red that exists only in the export.
  test('a TEST identity under `export-layout` covers nothing — the run holds for the full gate', () => {
    const exported = { kind: 'test', phase: 'export-layout', key: `${CTM_DIR}/tests/landing-fence-recovery-wiring.test.js` };
    const exportedPhase = { kind: 'phase', phase: 'export-layout', key: 'export-layout', project: null };

    assert.strictEqual(tipRerun.rerunnable(exported), false, 'this module cannot faithfully replay it');
    assert.strictEqual(tipRerun.phaseCovered(exportedPhase, [exported, exportedPhase]), false,
      'an identity that cannot be re-run covers nothing');
    assert.strictEqual(
      tipRerun.tipRerunApplies({ decision: 'hold', holdReason: 'new_failure', identities: [exported, exportedPhase], introduced: [exported] }),
      false,
      'the incident shape: hold, and let the full gate decide',
    );

    // Controls — the same file under a phase this module DOES run natively, and an unphased identity
    // (the ordinary pre-gate shape), both stay re-runnable: the rule is per-phase, not per-file.
    assert.strictEqual(tipRerun.rerunnable({ kind: 'test', phase: 'ctm-tests', key: exported.key }), true);
    assert.strictEqual(tipRerun.rerunnable({ kind: 'test', phase: '', key: exported.key }), true);
    // …and a phase whose command is not the node test runner is refused on the same rule.
    assert.strictEqual(tipRerun.rerunnable({ kind: 'test', phase: 'ctm-render-edited', key: exported.key }), false);
  });

  test('nothing is run when the rule says no — the rerun is never even entered', async () => {
    let calls = 0;
    const out = await tipRerun.rerunTipIdentities({
      ctx: { root: '/scratch' },
      due: { tip: 'a'.repeat(40), config: {} },
      workdir: '/scratch',
      jobId: 'verify-main-aaaaaaaaaaaa',
      identities: [identity],
      introduced: [],
      decision: 'advance_no_new',
      holdReason: null,
      deps: { rerunIdentity: async () => { calls += 1; return { passed: true }; } },
    });
    assert.deepStrictEqual(out, { applies: false, ran: false, advance: false, flaky: null, row: null });
    assert.strictEqual(calls, 0);
  });

  test('ONE flake event per identity, and a rerun that fails again stops the replay there', async () => {
    const second = { kind: 'test', phase: '', key: `${CTM_DIR}/tests/other.test.js` };
    const due = { tip: 'c'.repeat(40), config: {} };
    const call = (introduced, results) => {
      let index = 0;
      return tipRerun.rerunTipIdentities({
        ctx: { root: '/scratch' },
        due,
        workdir: '/scratch',
        jobId: 'verify-main-cccccccccccc',
        identities: [identity, second],
        introduced,
        decision: 'hold',
        holdReason: 'new_failure',
        deps: {
          rerunIdentity: async ({ identity: subject }) => ({ identity: failureIdentity.identityKey(subject), key: subject.key, file: subject.key, kind: 'test', seconds: 0.1, passed: results[index++] }),
          appendFlakeRecords: (records) => { captured.push(...records); },
        },
      });
    };
    let captured = [];
    const all = await call([identity, second], [true, true]);
    assert.strictEqual(all.advance, true);
    assert.strictEqual(all.row.results.length, 2);
    assert.strictEqual(captured.length, 2, 'one event per identity, never one for the run');
    assert.deepStrictEqual(captured.map((record) => record.identity), [failureIdentity.identityKey(identity), failureIdentity.identityKey(second)]);
    assert.ok(captured.every((record) => record.source === 'verifier-tip-rerun' && record.tip === due.tip));

    // One identity that fails again is the whole verdict: the rest is not spent, and nothing is recorded.
    captured = [];
    const stopped = await call([identity, second], [false, true]);
    assert.strictEqual(stopped.advance, false);
    assert.strictEqual(stopped.row.results.length, 1, 'the replay stopped at the identity that failed again');
    assert.deepStrictEqual(stopped.row.results[0].passed, false);
    assert.deepStrictEqual(captured, [], 'a hold records no flake');
  });

  test('a lint identity that PASSES on the tip advances exactly like a test one', async () => {
    let captured = null;
    const out = await tipRerun.rerunTipIdentities({
      ctx: { root: '/scratch' },
      due: { tip: 'b'.repeat(40), config: {} },
      workdir: '/scratch',
      jobId: 'verify-main-bbbbbbbbbbbb',
      logText: '  - node tools/lint-parallel.js\n',
      identities: [lint],
      introduced: [lint],
      decision: 'hold',
      holdReason: 'new_failure',
      deps: {
        rerunIdentity: async ({ identity: subject }) => ({ identity: failureIdentity.identityKey(subject), key: subject.key, file: subject.key, kind: 'lint', seconds: 0.5, passed: true, logPath: '/scratch/logs/x.log' }),
        appendFlakeRecords: (records) => { captured = records; },
      },
    });
    assert.strictEqual(out.applies, true);
    assert.strictEqual(out.advance, true);
    assert.deepStrictEqual(out.flaky, [failureIdentity.identityKey(lint)]);
    assert.deepStrictEqual(out.row.results.map((result) => result.passed), [true]);
    assert.strictEqual(captured.length, 1, JSON.stringify(captured));
    assert.strictEqual(captured[0].source, 'verifier-tip-rerun');
    assert.strictEqual(captured[0].tip, 'b'.repeat(40));
    assert.strictEqual(captured[0].identity, failureIdentity.identityKey(lint));
    assert.strictEqual(captured[0].file, lint.key);
    assert.strictEqual(captured[0].project, 'ctm');
    assert.strictEqual(captured[0].logPath, '/scratch/logs/x.log');
  });
});

// ================================================================================================
// A lint identity is re-run AS ITS LINT, never as a file path.
// ================================================================================================

describe('the verifier tip rerun — a lint identity is a command, never a path', () => {
  // The probe log's own shape: the gate
  // named `tests/egress-fence.test.js` under `oss-isolation-lint`, and the probe SHELLED the path —
  // `/bin/sh: 1: tests/egress-fence.test.js: not found`. That phase is the isolation ratchet:
  // the `npm run lint` chain does not carry it, but the GATE really runs it, so the identity resolves to
  // the gate's own command (`GATE_LINT_COMMANDS` in `triage.js`, read from `tools/test-gate.sh:3559-3561`)
  // and the probe finally reaches a verdict.
  const egressFence = { kind: 'lint', phase: 'oss-isolation-lint', project: null, key: 'tests/egress-fence.test.js' };
  // The gate's command for that phase, in the tree's own spelling (relative to the project dir `PHASE_PROJECT`
  // gives the phase, which is the tree root) — pinned, so a re-spelling of the gate's ratchet is a test failure.
  const OSS_ISOLATION_CMD = 'node tools/export.js routes --check --ratchet lint/oss-isolation-baseline.json --repo . --rev HEAD';

  // A tree that CARRIES what the phase's command reads: the tooling the gate skips the phase on, and the
  // oss-isolation baseline ledger it fails on when absent. Both are the gate's own two guards, reproduced here as files —
  // in a real repository, because the probe's own worktree preparation (`train.baseWorktreeDir`) runs git.
  function ratchetTree() {
    const tree = mkTmp('tip-rerun-c3-oss-');
    initRepo(tree);
    for (const rel of ['tools/export.js', 'lint/oss-isolation-baseline.json']) {
      fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
      fs.writeFileSync(path.join(tree, rel), '// fixture: the ratchet’s own tooling and ledger — never executed here\n');
    }
    runOk(tree, ['add', '-A']);
    runOk(tree, ['commit', '-qm', 'fixture: the oss-isolation ratchet’s tooling and ledger']);
    return tree;
  }

  test('the egress-fence identity resolves to the GATE’s oss-isolation command, not to the path', async () => {
    const tree = ratchetTree();
    const plan = await triage.lintRerunPlan(egressFence, tree);
    assert.deepStrictEqual(plan, { phase: 'oss-isolation-lint', dir: '.', cmd: OSS_ISOLATION_CMD });
    assert.notStrictEqual(plan.cmd, egressFence.key, 'the path is never the command');
    assert.ok(!plan.cmd.includes(egressFence.key), 'and the path is not inside it either');
    for (const flag of ['--check', '--ratchet', '--repo .', '--rev HEAD']) {
      assert.ok(plan.cmd.includes(flag), `the gate’s own spelling: ${flag}`);
    }
  });

  test('the probe RUNS that command — the identity reaches a verdict instead of shelling the file', async () => {
    const tree = ratchetTree();
    const real = triage.rerunLintsInWorktree;
    const calls = [];
    triage.rerunLintsInWorktree = async (cwd, opts) => {
      calls.push({ cwd, opts });
      const run = { status: 0, lines: [], timedOut: false, error: null };
      return { runs: new Map(opts.lints.map((lint) => [lint.phase, run])), aborted: false, seconds: 0, logPath: null };
    };
    let result;
    try {
      result = await tipRerun.rerunIdentityAtTip({
        workdir: tree,
        tip: 'd'.repeat(40),
        identity: egressFence,
        root: path.join(tree, 'landing'),
        jobId: 'verify-main-dddddddddddd',
        config: {},
        signal: null,
        timeoutMs: null,
      });
    } finally {
      triage.rerunLintsInWorktree = real;
    }
    assert.strictEqual(calls.length, 1, 'exactly one probe');
    assert.strictEqual(calls[0].opts.lints.length, 1);
    assert.strictEqual(calls[0].opts.lints[0].phase, 'oss-isolation-lint');
    assert.strictEqual(calls[0].opts.lints[0].cmd, OSS_ISOLATION_CMD, 'the lint, never the file');
    assert.notStrictEqual(calls[0].opts.lints[0].cmd, egressFence.key);
    assert.strictEqual(result.passed, true, 'the command’s own exit is the verdict (status 0 here)');
    assert.strictEqual(result.inconclusive, undefined);
  });

  test('a tree that CANNOT run the phase stays INCONCLUSIVE, and the reason names what is missing', async () => {
    // Neither the ratchet script nor the baseline ledger: exactly the tree the gate itself refuses to run the
    // phase on. There is no honest command to run, so the rerun judges NOTHING — never a pass, never a
    // false red.
    const workdir = mkTmp('tip-rerun-c3-');
    const root = path.join(workdir, 'landing');
    const result = await tipRerun.rerunIdentityAtTip({
      workdir,
      tip: 'd'.repeat(40),
      identity: egressFence,
      root,
      jobId: 'verify-main-dddddddddddd',
      config: {},
      signal: null,
      timeoutMs: null,
    });
    assert.strictEqual(result.passed, undefined, 'a rerun with no command is never a pass');
    assert.match(result.inconclusive, /oss-isolation-lint/, 'the reason names the phase');
    assert.match(result.inconclusive, /tools\/export\.js/, 'and the tooling the tree does not carry');
    assert.match(result.inconclusive, /lint\/oss-isolation-baseline\.json/, 'and the ledger it does not carry');
    assert.strictEqual(fs.existsSync(path.join(root, 'logs')), false, 'nothing was shelled: no probe log exists');
    assert.deepStrictEqual(await fs.promises.readdir(workdir), [], 'not one byte was written under the workdir');
  });

  test('the whole rerun takes the hold when the tree cannot run the phase: advance is false, the row says why', async () => {
    const workdir = mkTmp('tip-rerun-c3-');
    const out = await tipRerun.rerunTipIdentities({
      ctx: { root: path.join(workdir, 'landing') },
      due: { tip: 'e'.repeat(40), config: {} },
      workdir,
      jobId: 'verify-main-eeeeeeeeeeee',
      identities: [egressFence],
      introduced: [egressFence],
      decision: 'hold',
      holdReason: 'new_failure',
    });
    assert.strictEqual(out.applies, true);
    assert.strictEqual(out.ran, true);
    assert.strictEqual(out.advance, false, 'no verdict is never an advance');
    assert.strictEqual(out.flaky, null, 'an unjudged identity is not a flake');
    assert.strictEqual(out.row.inconclusive, true);
    assert.match(out.row.reason, /oss-isolation-lint/);
    assert.strictEqual(out.row.results[0].passed, undefined);
  });

  test('a path key under a CHAINED phase resolves to the chain’s own command', async () => {
    const tree = mkTmp('tip-rerun-c3-chain-');
    fs.mkdirSync(path.join(tree, CTM_DIR, 'lint'), { recursive: true });
    fs.writeFileSync(path.join(tree, CTM_DIR, 'lint', 'lint-chain.json'), '{}\n');
    const chain = await lintChainTree.lintChain(tree);
    assert.strictEqual(chain.length, 1, 'this tree carries exactly the ctm chain');

    const pathKey = `${CTM_DIR}/tests/egress-fence.test.js`;
    const plan = await triage.lintRerunPlan({ kind: 'lint', phase: 'ctm-lint', project: CTM_DIR, key: pathKey }, tree);
    assert.deepStrictEqual(plan, chain[0], 'the phase’s real command, from the one mapping (`lint-chain-tree`)');
    assert.notStrictEqual(plan.cmd, pathKey, 'the path is never the command');

    // …and a key that IS a command runs verbatim (the ~1.4 s check this exists for).
    assert.deepStrictEqual(
      await triage.lintRerunPlan({ kind: 'lint', phase: 'ctm-lint', key: 'node ../bin/x-lint.js' }, tree),
      { phase: 'ctm-lint', dir: CTM_DIR, cmd: 'node ../bin/x-lint.js' },
    );
    // A phase nothing knows is never guessed at; a phase reader's phase is not a gate lint phase either.
    assert.strictEqual(await triage.lintRerunPlan({ kind: 'lint', phase: 'nonsense', key: 'x' }, tree), null);
    assert.strictEqual(await triage.lintRerunPlan({ kind: 'lint', phase: 'export-layout', key: 'x/y.txt' }, tree), null);
    assert.strictEqual(await triage.lintRerunPlan({ kind: 'lint', phase: 'ctm-lint', key: '' }, tree), null);
    // The gate phase is only resolvable where the tree can run it — this tree carries no such tooling.
    assert.strictEqual(await triage.lintRerunPlan(egressFence, tree), null);
    assert.match(await triage.lintUnresolvedReason(egressFence, tree), /cannot run its command/);
  });
});

// ================================================================================================
// The fence advances only on a FULL accounting
// ================================================================================================
//
// The rule, verbatim: "the fence may advance only when every identity in the FAIL is
// accounted for. Each one must be replayed and pass, be quarantined with evidence, or be proven
// pre-existing against V. Anything else keeps the hold."
//
// The RERUN SET is now the ACCOUNTING SET (`tipReplaySet`): `introduced` is its SEED, and the run's other
// re-runnable, not-base-red identities are appended, so the two lists coincide. These cases drive
// `rerunTipIdentities` directly with the two lists deliberately DIFFERENT — the incident's own shape —
// and a stubbed replay whose verdict for the APPENDED rows is the case's to choose; the accounting rule is
// the only thing under test. (The old narrow-set behaviour is what `LAND_VERIFIER_TIP_RERUN_MAX` restores;
// the verifier-load cases below pin the cap.)

describe('the verifier tip rerun — every identity of the run must account', () => {
  const FLIP = `${CTM_DIR}/tests/flaky.test.js`;
  // The run's own row for the file (what the gate log spells: the file under its gate phase) and the
  // RERUN row for the same file (`newIdentities` mints `phase: ''` — merge-first.js).
  const RUN_TEST = { kind: 'test', phase: 'ctm-tests', key: FLIP, project: CTM_DIR, file: FLIP, cases: [], loadAttributed: false };
  const RERUN_TEST = { kind: 'test', phase: '', key: FLIP, project: CTM_DIR, file: FLIP, cases: [], loadAttributed: false };
  // The incident's two extra rows: the `lint` row the gate printed for `oss-isolation-lint`, and the
  // `failing: phase=oss-isolation-lint` line beside it. Neither is in the classified rerun set.
  const RUN_PHASE = { kind: 'phase', phase: 'oss-isolation-lint', key: 'oss-isolation-lint', project: null, detail: [], loadAttributed: false };
  const RUN_LINT = { kind: 'lint', phase: 'oss-isolation-lint', key: 'tests/egress-fence.test.js', project: '.', detail: [], loadAttributed: false };
  const CTRL_PHASE = { kind: 'phase', phase: 'ctm-tests', key: 'ctm-tests', project: null, detail: [], loadAttributed: false };

  const greenReplay = async ({ identity }) => ({
    identity: failureIdentity.identityKey(identity),
    key: identity.key,
    file: identity.key,
    kind: identity.kind,
    seconds: 0.01,
    passed: true,
  });

  function rerunOnce({ identities, introduced, classified, rerunIdentity = greenReplay }) {
    return tipRerun.rerunTipIdentities({
      ctx: { root: mkTmp('tip-rerun-dt-root-') },
      due: { tip: 'f'.repeat(40), config: {} },
      workdir: mkTmp('tip-rerun-dt-work-'),
      jobId: 'verify-main-ffffffffffff',
      identities,
      introduced,
      classified,
      decision: 'hold',
      holdReason: 'new_failure',
      deps: { rerunIdentity, appendFlakeRecords: () => {} },
    });
  }

  test('the incident, fixed: the run’s other rows ARE replayed — a RED one keeps the hold', async () => {
    // The incident's two never-measured rows are now replayed too (`tipReplaySet`), so the hold can no
    // longer come from "never replayed": it comes from a replay that came back RED. The mock passes the
    // classified row and fails the lint row.
    const seen = [];
    const redLint = async ({ identity }) => {
      seen.push(failureIdentity.identityKey(identity));
      return {
        identity: failureIdentity.identityKey(identity),
        key: identity.key,
        file: identity.key,
        kind: identity.kind,
        seconds: 0.01,
        passed: identity.kind !== 'lint',
      };
    };
    const out = await rerunOnce({
      identities: [RUN_TEST, RUN_PHASE, RUN_LINT],
      introduced: [RERUN_TEST],
      classified: { triaged: { skipped: null, baseRed: [], lintBaseRed: [] } },
      rerunIdentity: redLint,
    });

    assert.strictEqual(out.applies, true);
    assert.strictEqual(out.ran, true, 'the rerun really ran');
    assert.strictEqual(out.advance, false, 'a RED replay of the run’s other row keeps the hold');
    assert.strictEqual(out.flaky, null, 'nothing is a flake while a row is red');
    assert.deepStrictEqual(out.unaccounted, [failureIdentity.identityKey(RUN_PHASE), failureIdentity.identityKey(RUN_LINT)],
      'the phase row and the lint row, in the run’s own order');
    assert.deepStrictEqual(out.row.unaccounted, out.unaccounted, 'and the run’s row says so');
    assert.strictEqual(out.row.replayed, 2, 'both re-runnable rows of the run were replayed');
    assert.strictEqual(out.row.results.length, 2);
    assert.strictEqual(out.row.results[0].passed, true);
    assert.strictEqual(out.row.results[1].passed, false, 'the run’s own lint row was replayed, and came back red');
    assert.deepStrictEqual(seen, [failureIdentity.identityKey(RERUN_TEST), failureIdentity.identityKey(RUN_LINT)],
      'the classified row first, then the run’s other re-runnable row');
  });

  test('control: the same shape with every replay GREEN advances (the incident can no longer hold on “never replayed”)', async () => {
    const out = await rerunOnce({
      identities: [RUN_TEST, RUN_PHASE, RUN_LINT],
      introduced: [RERUN_TEST],
      classified: { triaged: { skipped: null, baseRed: [], lintBaseRed: [] } },
    });
    assert.strictEqual(out.advance, true, JSON.stringify(out));
    assert.deepStrictEqual(out.unaccounted, []);
    assert.strictEqual(out.row.replayed, 2);
    assert.deepStrictEqual(out.flaky, [failureIdentity.identityKey(RERUN_TEST), failureIdentity.identityKey(RUN_LINT)]);
  });

  test('the same two rows PROVEN red on V -> `advance:true` (base debt does not block)', async () => {
    const out = await rerunOnce({
      identities: [RUN_TEST, RUN_PHASE, RUN_LINT],
      introduced: [RERUN_TEST],
      classified: { triaged: { skipped: null, baseRed: [], lintBaseRed: [RUN_LINT.key] } },
    });

    assert.deepStrictEqual(out.unaccounted, [], 'the base rerun measured the lint row red at V, and the phase rides on it');
    assert.strictEqual(out.advance, true, JSON.stringify(out));
    assert.deepStrictEqual(out.flaky, [failureIdentity.identityKey(RERUN_TEST)], 'the replayed identity is the flake');
  });

  test('a phase covered by a GREEN replay of the same phase -> `advance:true`', async () => {
    const out = await rerunOnce({
      identities: [RUN_TEST, CTRL_PHASE],
      introduced: [RERUN_TEST],
      classified: { triaged: { skipped: null, baseRed: [], lintBaseRed: [] } },
    });

    assert.deepStrictEqual(out.unaccounted, []);
    assert.strictEqual(out.advance, true, JSON.stringify(out));
  });

  test('a base rerun that never reached a verdict is not "base is clean": the run’s other rows are replayed, and a RED one holds', async () => {
    // An unmeasured base excuses nothing, so the run's lint row is APPENDED to the replay set (it is not
    // dropped as base-red — the proven-red case above is the contrast, where `lintBaseRed` carries it and it is never replayed).
    // The replay itself decides, and here it comes back red.
    const seen = [];
    const redLint = async ({ identity }) => {
      seen.push(failureIdentity.identityKey(identity));
      return { identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.01, passed: identity.kind !== 'lint' };
    };
    const out = await rerunOnce({
      identities: [RUN_TEST, RUN_PHASE, RUN_LINT],
      introduced: [RERUN_TEST],
      classified: { triaged: { skipped: 'the base rerun did not finish for tests/egress-fence.test.js' } },
      rerunIdentity: redLint,
    });

    assert.strictEqual(out.advance, false, 'an unmeasured base is never "base is clean"; the red replay holds');
    assert.strictEqual(out.row.replayed, 2, 'with no base verdict, the run’s other re-runnable row is replayed like any other');
    assert.ok(seen.includes(failureIdentity.identityKey(RUN_LINT)), 'the base could not judge it, so the tip replay must');
    assert.deepStrictEqual(out.unaccounted, [failureIdentity.identityKey(RUN_PHASE), failureIdentity.identityKey(RUN_LINT)]);
  });

  test('a row the base rerun could not JUDGE is replayed at the tip, and a RED replay is never excused', async () => {
    const UNKNOWN_TEST = { kind: 'test', phase: 'ctm-tests', key: `${CTM_DIR}/tests/other.test.js`, project: CTM_DIR, file: `${CTM_DIR}/tests/other.test.js`, cases: [], loadAttributed: false };
    const redOther = async ({ identity }) => ({
      identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.01, passed: identity.key !== UNKNOWN_TEST.key,
    });
    const out = await rerunOnce({
      identities: [RUN_TEST, UNKNOWN_TEST],
      introduced: [RERUN_TEST],
      classified: { triaged: { skipped: null, baseRed: [], lintBaseRed: [] } },
      rerunIdentity: redOther,
    });

    assert.strictEqual(out.advance, false, 'only a MEASURED base-red row is excused; an unjudged row must be green at the tip');
    assert.strictEqual(out.row.replayed, 2, 'the unjudged row is replayed, not silently excused');
    assert.deepStrictEqual(out.unaccounted, [failureIdentity.identityKey(UNKNOWN_TEST)]);
  });

  test('wiring: `runVerifier` hands the tip rerun the base classification, and merge-first.js stays at its cap', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'merge-first.js'), 'utf8');
    const start = source.indexOf('verifierTipRerun.rerunTipIdentities(');
    assert.ok(start > 0, 'the call site is where the wiring expects it');
    const rest = source.slice(start);
    const end = rest.indexOf('\n  });');
    const call = end === -1 ? rest : rest.slice(0, end);
    assert.match(call, /classified,/, 'the base-red facts travel on the existing call');
    assert.match(call, /identities: identitySet,/, 'and the run’s OWN list is the reference set, never the rerun set');
    assert.match(call, /unmeasured: unmeasuredPhases,/, 'the run\u2019s INCONCLUSIVE phases travel too');
    assert.ok(source.replace(/\n$/, '').split('\n').length <= 1500, 'merge-first.js is still within its frozen 1500-line cap');
  });
});

// ================================================================================================
// verifier-load lane — the replay set IS the accounting set
// ================================================================================================
//
// A run held the fence for hours because the run's three non-`new_failure` rows
// — `tests-integration/test-impact-graph.test.js` (`test-substrate`),
// the create-memda `linux-systemd-service.test.js` (`create-memda-unit`) and
// a `tests-integration` snapshot test (`root-selected`) — were green at V but never
// replayed at the tip, so they stayed `unaccounted` for ever. The tip rerun replays the SEED
// (`introduced`) plus every other re-runnable identity of the FAIL the base did not prove red at V
// (`tipReplaySet`), so the replay set and the accounting set are one list. These cases pin that rule.

describe('the verifier tip rerun — verifier-load: the replay set is the accounting set', () => {
  // The incident run's shape (its own identity list): four test files under three
  // phases, plus the run's own `failing: phase=` line for `test-substrate`. Only the first is in
  // `introduced`.
  const SPLIT = 'tests/split-ledger-lint.test.js';
  const IMPACT = 'tests-integration/test-impact-graph.test.js';
  const SYSTEMD = 'tests-integration/linux-systemd-service.test.js';
  const OSS_SYNC = 'tests-integration/export-head-snapshot.test.js';
  const runTest = (file, phase) => ({ kind: 'test', phase, key: file, project: '.', file, cases: [], loadAttributed: false });
  const RUN6 = [
    runTest(SPLIT, 'root-selected'),
    runTest(IMPACT, 'test-substrate'),
    runTest(SYSTEMD, 'create-memda-unit'),
    runTest(OSS_SYNC, 'root-selected'),
    { kind: 'phase', phase: 'test-substrate', key: 'test-substrate', project: null, detail: [], loadAttributed: false },
  ];
  // `newIdentities` mints the classified row with `phase: ''` (merge-first.js); `accountKey`
  // drops the phase, so it dedupes against the run's own `root-selected` row for the same file.
  const INTRODUCED = [runTest(SPLIT, '')];
  const PASS_ALL = async ({ identity }) => ({
    identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.01, passed: true,
  });

  function run6({ introduced = INTRODUCED, classified = { triaged: { skipped: null, baseRed: [], lintBaseRed: [] } }, rerunIdentity = PASS_ALL } = {}) {
    const seen = [];
    const record = async (args) => { seen.push(args.identity.key); return rerunIdentity(args); };
    return tipRerun.rerunTipIdentities({
      ctx: { root: mkTmp('tip-rerun-load-root-') },
      due: { tip: 'e'.repeat(40), config: {} },
      workdir: mkTmp('tip-rerun-load-work-'),
      jobId: 'verify-main-111111111111',
      identities: RUN6,
      introduced,
      classified,
      decision: 'hold_load',
      holdReason: 'load_attributed',
      deps: { rerunIdentity: record, appendFlakeRecords: () => {} },
    }).then((out) => ({ ...out, seen }));
  }

  test('the incident run: the three never-replayed rows are replayed too, all green -> advance, `replayed === 4`', async () => {
    const out = await run6();
    assert.strictEqual(out.applies, true);
    assert.strictEqual(out.advance, true, JSON.stringify(out));
    assert.deepStrictEqual(out.unaccounted, [], 'every identity of the FAIL accounted for itself');
    assert.strictEqual(out.row.replayed, 4, 'the four test files, the phase identity never replayed');
    assert.deepStrictEqual(out.seen, [SPLIT, IMPACT, SYSTEMD, OSS_SYNC], 'every test file, in the run’s order (introduced first, deduped)');
    assert.strictEqual(out.row.results.length, 4);
    assert.ok(out.row.results.every((result) => result.passed === true));
    assert.deepStrictEqual(out.flaky, [
      failureIdentity.identityKey(runTest(SPLIT, '')),
      failureIdentity.identityKey(runTest(IMPACT, 'test-substrate')),
      failureIdentity.identityKey(runTest(SYSTEMD, 'create-memda-unit')),
      failureIdentity.identityKey(runTest(OSS_SYNC, 'root-selected')),
    ], 'flaky is the REPLAY SET’s keys');
  });

  test('the incident run: one of the appended rows comes back RED -> the hold stands', async () => {
    const out = await run6({
      rerunIdentity: async ({ identity }) => ({
        identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind, seconds: 0.01, passed: identity.key !== OSS_SYNC,
      }),
    });
    assert.strictEqual(out.advance, false, 'a red replay keeps the hold');
    assert.strictEqual(out.flaky, null);
    assert.strictEqual(out.row.replayed, 4);
    assert.strictEqual(out.row.results.length, 4, 'the red row is the last one, so nothing was cut short');
    assert.strictEqual(out.row.results[3].passed, false, JSON.stringify(out.row.results[3]));
  });

  test('the incident run: a row PROVEN red at V is never replayed — and the run still advances', async () => {
    const out = await run6({
      classified: { triaged: { skipped: null, baseRed: [SYSTEMD], lintBaseRed: [] } },
    });
    assert.ok(!out.seen.includes(SYSTEMD), 'the base settled that row, so the tip does not spend a replay on it');
    assert.strictEqual(out.row.replayed, 3, 'the other three test files');
    assert.deepStrictEqual(out.unaccounted, []);
    assert.strictEqual(out.advance, true, JSON.stringify(out));
  });

  test('the cap: `LAND_VERIFIER_TIP_RERUN_MAX=2` falls back to `introduced` alone — `capped`, unaccounted, hold', async () => {
    await withEnv('LAND_VERIFIER_TIP_RERUN_MAX', '2', async () => {
      const out = await run6();
      assert.strictEqual(out.applies, true);
      assert.strictEqual(out.advance, false, 'over the cap the conservative path holds');
      assert.strictEqual(out.row.capped, true, 'the row says the cap was hit');
      assert.strictEqual(out.row.replayed, 1, 'only `introduced` is replayed');
      assert.deepStrictEqual(out.seen, [SPLIT], 'the appended rows are not replayed at all');
      assert.strictEqual(out.unaccounted.length, 4, 'the three appended test rows AND the phase they cover stay unaccounted');
    });
    // …and the default (24) replays the whole set again — the flag is read per call.
    assert.strictEqual(tipRerun.tipRerunMax(), 24);
  });

  test('no base verdict: `classified: null` replays every re-runnable identity; all green -> advance', async () => {
    const out = await run6({ classified: null });
    assert.strictEqual(out.advance, true, JSON.stringify(out));
    assert.strictEqual(out.row.replayed, 4, 'a base that never answered drops nothing from the set');
    assert.deepStrictEqual(out.seen, [SPLIT, IMPACT, SYSTEMD, OSS_SYNC]);
    assert.deepStrictEqual(out.unaccounted, []);
  });

  test('the pure helper: order is introduced-first, dedupe is by accountKey, a phase is never added', () => {
    const dedup = tipRerun.tipReplaySet({ identities: RUN6, introduced: INTRODUCED, baseRed: null, max: 24 });
    assert.deepStrictEqual(dedup, { set: [INTRODUCED[0], RUN6[1], RUN6[2], RUN6[3]], capped: false });
    // The run's own SPLIT row (phase `root-selected`) is the SAME accountKey as the classified row — one
    // entry, and the seed's own object stands.
    assert.strictEqual(dedup.set[0], INTRODUCED[0], 'the seed identity is kept, not the run’s phase-spelled twin');
    assert.ok(!dedup.set.includes(RUN6[4]), 'the `phase` identity is never in the set');

    // baseRed drops a row; a `null` baseRed drops nothing.
    const dropped = tipRerun.tipReplaySet({ identities: RUN6, introduced: INTRODUCED, baseRed: new Set([`test\u0000${SYSTEMD}`]), max: 24 });
    assert.deepStrictEqual(dropped.set.map((identity) => identity.key), [SPLIT, IMPACT, OSS_SYNC]);
    // The cap: over `max` the helper answers today's behaviour — the seed alone, `capped: true`.
    assert.deepStrictEqual(tipRerun.tipReplaySet({ identities: RUN6, introduced: INTRODUCED, baseRed: null, max: 3 }), { set: INTRODUCED, capped: true });
  });

  test('the pure helper: `tipRerunMax` is a positive integer, default 24, invalid/absent -> 24', async () => {
    assert.strictEqual(tipRerun.tipRerunMax(), 24, 'absent');
    for (const [value, expected] of [['7', 7], ['0', 24], ['-3', 24], ['2.5', 24], ['nonsense', 24]]) {
      await withEnv('LAND_VERIFIER_TIP_RERUN_MAX', value, async () => {
        assert.strictEqual(tipRerun.tipRerunMax(), expected, value);
      });
    }
  });
});

// ================================================================================================
// A phase the RUN never measured keeps the hold
// ================================================================================================
//
// The floor of a run's metrics row (`verdict:"FAIL"`): the run named two
// failing tests — `tests-integration/retire-move-private-since.test.js` and
// a `tests/` capabilities test — AND the phase `ctm-selected` (a real exit-126 FAIL),
// while the gate reported three more phases INCONCLUSIVE (`node-evidence-planned`, `node-evidence-final`,
// `ctm-render-edited`), which its transcript spells `[test-gate] INCONCLUSIVE  <name> (…)`. Reading only
// the FAIL rows let a replay of the two tests advance `validated` past a phase nobody measured at all.
// These cases drive `rerunTipIdentities` with the incident’s two lists plus the run’s own
// `inconclusivePhases` (`failure-identity.js#identitiesFromLog`), and a stubbed replay.

describe('the verifier tip rerun — an unmeasured phase of the run keeps the hold', () => {
  const F1 = `${CTM_DIR}/tests-integration/retire-move-private-since.test.js`;
  const F2 = `${CTM_DIR}/tests/export-personal-capabilities.test.js`;
  const runTest = (file) => ({ kind: 'test', phase: 'root-selected', key: file, project: CTM_DIR, file, cases: [], loadAttributed: false });
  const rerunTest = (file) => ({ kind: 'test', phase: '', key: file, project: CTM_DIR, file, cases: [], loadAttributed: false });
  const phase = (name) => ({ kind: 'phase', phase: name, key: name, project: null, detail: [], loadAttributed: false });
  // The gate’s own summary rows for the three phases the incident run never measured.
  const UNMEASURED = [phase('node-evidence-planned'), phase('node-evidence-final'), phase('ctm-render-edited')];

  const greenReplay = async ({ identity }) => ({
    identity: failureIdentity.identityKey(identity),
    key: identity.key,
    file: identity.key,
    kind: identity.kind,
    seconds: 0.01,
    passed: true,
  });

  function rerunOnce({ identities, introduced, unmeasured = null, rerunIdentity = greenReplay }) {
    return tipRerun.rerunTipIdentities({
      ctx: { root: mkTmp('tip-rerun-wp5b-root-') },
      due: { tip: 'f'.repeat(40), config: {} },
      workdir: mkTmp('tip-rerun-wp5b-work-'),
      jobId: 'verify-main-999999999999',
      identities,
      introduced,
      unmeasured,
      decision: 'hold_load',
      holdReason: 'load_attributed',
      deps: { rerunIdentity, appendFlakeRecords: () => {} },
    });
  }

  test('the incident: a load hold whose FAILED phase is uncovered never reruns', async () => {
    const out = await rerunOnce({
      identities: [runTest(F1), runTest(F2), phase('ctm-selected')],
      introduced: [rerunTest(F1), rerunTest(F2)],
      unmeasured: UNMEASURED,
    });
    assert.strictEqual(out.applies, false, 'a phase nobody measured is not a rerun the fence can advance on');
    assert.strictEqual(out.advance, false);
  });

  test('the unmeasured phase ALONE keeps the hold, however green the replay', async () => {
    // Every identity of the run is re-runnable or covered and the replay is green — this is the covered-phase shape,
    // which advanced before this with `ctm-render-edited` never run by anyone.
    const out = await rerunOnce({
      identities: [runTest(F1), phase('root-selected')],
      introduced: [rerunTest(F1)],
      unmeasured: [phase('ctm-render-edited')],
    });
    assert.strictEqual(out.applies, false, 'one INCONCLUSIVE phase stops the rerun before it starts');
    assert.strictEqual(out.ran, false);
    assert.strictEqual(out.advance, false);
  });

  test('positive control: the same run with NOTHING unmeasured still advances', async () => {
    const out = await rerunOnce({
      identities: [runTest(F1), phase('root-selected')],
      introduced: [rerunTest(F1)],
      unmeasured: [],
    });
    assert.strictEqual(out.applies, true);
    assert.strictEqual(out.advance, true, JSON.stringify(out));
    assert.deepStrictEqual(out.flaky, [failureIdentity.identityKey(rerunTest(F1))]);
  });

  test('`unaccountedIdentities` names every unmeasured phase, first-class', () => {
    const unaccounted = tipRerun.unaccountedIdentities({
      identities: [runTest(F1)],
      results: [{ kind: 'test', key: F1, file: F1, passed: true }],
      unmeasured: UNMEASURED,
    });
    assert.deepStrictEqual(unaccounted, UNMEASURED.map(failureIdentity.identityKey),
      'a replay proves nothing about a phase that never reached a verdict');
  });
});

// ================================================================================================
// A base replay is DIAGNOSTIC, never a release attempt
// ================================================================================================
//
// Without any gate run, the post-merge verifier can record `lastVerdict FAIL, holdReason new_failure`.
// The HOLD PROBE's replay was built with `bypassQuarantine: true`, which set
// `CTM_TEST_RELEASE_MODE=1`/`MEMDA_TEST_RELEASE_MODE=1`; release mode makes `tools/task-verdict.js` FAIL
// a case the ledger already QUARANTINED, so a two-case red the fix request had just quarantined re-read as
// a fresh red. Two rules close that, and these cases pin the first two of them to behaviour.

describe('a base replay forces DEVELOPMENT mode, whatever the caller passes', () => {
  const ROOT_FILE = 'tests/env-probe.test.js';

  // A toy ROOT launcher (committed where the root launcher's argv points, `train.js` RERUN_LAUNCHERS): it
  // reports the two release-mode vars it was ACTUALLY spawned with and exits non-zero, so the env reaches
  // the job log the caller reads back.
  function probeLauncher() {
    return [
      "'use strict';",
      "process.stdout.write('PROBE ctm=' + process.env.CTM_TEST_RELEASE_MODE"
        + " + ' memda=' + process.env.MEMDA_TEST_RELEASE_MODE + '\\n');",
      'process.exit(1);',
      '',
    ].join('\n');
  }

  test('a caller asking for release mode cannot turn it back on', async () => {
    const repo = mkTmp('verifier-tip-rerun-env-');
    initRepo(repo);
    const launcher = path.join(repo, BIN_DIR, 'with-test-slots.js');
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.writeFileSync(launcher, probeLauncher());
    const target = path.join(repo, ROOT_FILE);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '// fixture: the file the base launcher is handed\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'fixture: a base launcher that echoes its release-mode env']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();

    const root = mkTmp('verifier-tip-rerun-env-root-');
    // The caller asks for release mode (what the old probe did through `bypassQuarantine`); the replay
    // must force it off AFTER that spread, so a quarantined case is EXCUSED, not failed.
    const result = await train.rerunOnBase(repo, {
      base, files: [ROOT_FILE], root, jobId: 'tip-rerun-env',
      env: { CTM_TEST_RELEASE_MODE: '1', MEMDA_TEST_RELEASE_MODE: '1' },
      timeoutMs: 30000,
    });
    const log = fs.readFileSync(result.logPath, 'utf8');
    assert.match(log, /PROBE ctm=0 memda=0\b/,
      `the base replay forced development mode on BOTH launchers (log tail: ${log.slice(-400)})`);
    assert.strictEqual(result.aborted, false);
  });
});

describe('a QUARANTINED base receipt is its own disposition, never a pass and never a fail', () => {
  const FILE = `${CTM_DIR}/tests/one.test.js`;
  const failed = { status: 1, signal: null, timedOut: false, aborted: false, error: null };

  test('replayVerdict reads `quarantined` from a per-file QUARANTINED row (before the PASS/FAIL test)', () => {
    const receipt = { verdict: 'FAIL', tests: [{ file: FILE, verdict: 'QUARANTINED' }] };
    assert.strictEqual(train.replayVerdict(FILE, failed, { tests: [FILE] }, receipt, false), 'quarantined',
      'on the OLD code this same input fell through to the attempts check and read `unproven`');
  });

  test('a group receipt QUARANTINED for ANOTHER file never marks this file quarantined', () => {
    // A branch-new red that passes on base must not hide as base debt because a sibling was excused.
    const receipt = { verdict: 'QUARANTINED', tests: [{ file: FILE, verdict: 'PASS' }, { file: 'other.test.js', verdict: 'QUARANTINED' }] };
    assert.strictEqual(train.replayVerdict(FILE, { status: 0 }, { tests: [] }, receipt, false), 'unproven');
  });

  test('regression guard: the quarantine branch does not swallow a plain verdict disagreement', () => {
    // The pre-existing rule (a receipt verdict that disagrees with the exit code) is `unproven` — the new
    // branch must sit BEFORE it, never replace it.
    const receipt = { verdict: 'PASS', tests: [{ file: FILE, verdict: 'FAIL' }] };
    assert.strictEqual(train.replayVerdict(FILE, failed, { tests: [FILE] }, receipt, false), 'unproven');
  });
});
