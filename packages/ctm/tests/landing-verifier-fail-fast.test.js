'use strict';
// FAIL-FAST on a clean V, and the rule that a CUT run never advances the fence.
//
//   clean V   `validatedClean` is true for a fence that was certified by `advance`/`advance_cached` — read
//             from fence-state.json (`validatedClean`) or, for a state written before that field, from the verify
//             metrics row whose advance put V in place (bound to the last 7 daily files). `wantsFailFast`
//             follows it. The gate command gains `--fail-fast` exactly once, only for a `tools/test-gate.sh`
//             command that lacks it; `noFailFast` wins when both are asked for.
//   cut run   `holdForCut` turns any decision into a `hold` with a NON-NULL reason and
//             `tipRerunAllowed: false` when the log carries the fail-fast cut, so `advance_no_new` /
//             `advance_flaky` are unreachable for a cut run; `cutRun` matches both spellings the gate and
//             the summary writer print (triage's own regex).
//   switch    `LAND_VERIFIER_FAIL_FAST=0` restores today's behaviour: `wantsFailFast` is false.
//
// No repository, gate or network: the state/metrics files are written into a scratch directory under
// os.tmpdir(), and the command rewriter is exercised as the pure function it is. A final case reads
// `merge-first.js` to pin the wiring (the same source-assertion seam
// `tests/landing-verifier-hold-probe.test.js` uses for its wiring pins).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const failFast = require('../lib/landing/verifier-fail-fast');
const fenceStatus = require('../lib/landing/fence-status');
const gate = require('../lib/landing/gate');
const triage = require('../lib/landing/triage');
// The identity layers the verifier reads before the fence decides.
const failureIdentity = require('../lib/landing/failure-identity');
const failureAttribution = require('../lib/landing/failure-attribution');

// The d2 fixtures (below) write CTM test-file paths into synthetic gate logs. Both the TOOLS spelling
// and the OSS export spelling are read off the ONE layout table (tools/lib-repo-layout.js), so no layout
// name is spelled here: `projectDirs()` is this tree's directory, and the table
// also carries the export's workspace spelling (`packages/ctm`) as a key mapping to the same project.
// (The export's own transform is tools-only -- the export tool itself is not exported -- so it cannot be required
// here; the table's key is the same fact.)
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const CTM_PROJECT_ID = NAME_TO_PROJECT.get('@memda/ctm');
const CTM_TEST_DIR = projectDirs()[CTM_PROJECT_ID];
const CTM_EXPORT_DIR = [...NAME_TO_PROJECT.keys()]
  .find((name) => !name.startsWith('@') && name.includes('/') && NAME_TO_PROJECT.get(name) === CTM_PROJECT_ID);

// --- scratch worlds -------------------------------------------------------------------------------

const DIRS = [];
const V = 'a'.repeat(40);

// A landing root under os.tmpdir() with a `metrics/` directory (the writer's own layout).
function scratchRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-fail-fast-'));
  DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
  return dir;
}

after(() => {
  for (const dir of DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// One daily metrics file, exactly as `queue.appendMetric` writes it: one JSON object per line.
function writeMetrics(root, day, rows) {
  fs.writeFileSync(path.join(root, 'metrics', `${day}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function writeState(root, state) {
  fs.writeFileSync(path.join(root, 'fence-state.json'), `${JSON.stringify(state, null, 2)}\n`);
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

// ================================================================================================
// Cleanliness comes from the state, then from the metrics row that advanced the fence
// ================================================================================================

describe('validatedClean: the state first, the metrics row as the fallback for an older state', () => {
  test('a state that is about this fence answers from its own validatedClean (true AND false)', () => {
    const clean = scratchRoot();
    writeState(clean, { validated: V, tip: V, validatedClean: true });
    assert.strictEqual(failFast.validatedClean(clean, V), true);

    const dirty = scratchRoot();
    writeState(dirty, { validated: V, tip: V, validatedClean: false });
    assert.strictEqual(failFast.validatedClean(dirty, V), false, 'advance_no_new/advance_flaky are not clean');
  });

  test('a state about ANOTHER fence falls through to the metrics rows', () => {
    const root = scratchRoot();
    writeState(root, { validated: 'b'.repeat(40), tip: 'b'.repeat(40), validatedClean: false });
    writeMetrics(root, '2026-11-13', [{ event: 'verify', advanced: true, tip: V, fence: 'advance' }]);
    assert.strictEqual(failFast.validatedClean(root, V), true, 'the row for THIS V decides');
  });

  test('an older state (no validatedClean field) reads the advance row that put V in place', () => {
    const advance = scratchRoot();
    writeState(advance, { validated: V, tip: V });
    writeMetrics(advance, '2026-11-13', [{ event: 'verify', advanced: true, tip: V, fence: 'advance' }]);
    assert.strictEqual(failFast.validatedClean(advance, V), true);

    const cached = scratchRoot();
    writeState(cached, { validated: V, tip: V });
    writeMetrics(cached, '2026-11-13', [{ event: 'verify', advanced: true, tip: V, fence: 'advance_cached' }]);
    assert.strictEqual(failFast.validatedClean(cached, V), true, 'a cached PASS certified V too');
  });

  test('an advance that is NOT clean, an unmoved ref, another tip and no evidence are all false', () => {
    const notClean = scratchRoot();
    writeState(notClean, { validated: V, tip: V });
    writeMetrics(notClean, '2026-11-13', [
      { event: 'verify', advanced: true, tip: V, fence: 'advance_no_new' },
      { event: 'verify', advanced: true, tip: V, fence: 'advance_flaky' },
    ]);
    assert.strictEqual(failFast.validatedClean(notClean, V), false);

    const unmoved = scratchRoot();
    writeState(unmoved, { validated: V, tip: V });
    writeMetrics(unmoved, '2026-11-13', [{ event: 'verify', advanced: false, tip: V, fence: 'advance' }]);
    assert.strictEqual(failFast.validatedClean(unmoved, V), false, 'advanced must be truthy');

    const otherTip = scratchRoot();
    writeState(otherTip, { validated: V, tip: V });
    writeMetrics(otherTip, '2026-11-13', [{ event: 'verify', advanced: true, tip: 'c'.repeat(40), fence: 'advance' }]);
    assert.strictEqual(failFast.validatedClean(otherTip, V), false, 'another tip’s advance says nothing about V');

    const empty = scratchRoot();
    assert.strictEqual(failFast.validatedClean(empty, V), false, 'unknown is never clean');
    assert.strictEqual(failFast.validatedClean(empty, null), false);
    assert.strictEqual(failFast.validatedClean(null, V), false);
  });

  test('the scan is bounded to the last 7 daily files', () => {
    const cleanRow = { event: 'verify', advanced: true, tip: V, fence: 'advance' };
    const otherRow = { event: 'verify', advanced: true, tip: 'd'.repeat(40), fence: 'advance' };
    const withDays = (count, rowDay) => {
      const root = scratchRoot();
      writeState(root, { validated: V, tip: V });
      for (let day = 1; day <= count; day += 1) {
        writeMetrics(root, `2026-10-${String(day).padStart(2, '0')}`, [day === rowDay ? cleanRow : otherRow]);
      }
      return root;
    };

    assert.strictEqual(failFast.validatedClean(withDays(7, 1), V), true, 'the oldest of seven files is still read');
    assert.strictEqual(failFast.validatedClean(withDays(8, 1), V), false, 'an eighth file pushes it out of the window');
    assert.strictEqual(failFast.validatedClean(withDays(8, 8), V), true, 'the newest file is always read');
  });

  test('wantsFailFast follows the switch and the fence, never a missing run', async () => {
    const root = scratchRoot();
    writeState(root, { validated: V, tip: V, validatedClean: true });
    const due = { tip: 'c'.repeat(40), validated: V, target: 'main', config: null };
    // The source default is OFF (the verifier needs the full red set); the switch opts in.
    await withEnv('LAND_VERIFIER_FAIL_FAST', null, () => {
      assert.strictEqual(failFast.failFastEnabled(), false, 'the source default is off');
      assert.strictEqual(failFast.wantsFailFast({ root, due }), false, 'no cut by default, even on a clean V');
    });
    await withEnv('LAND_VERIFIER_FAIL_FAST', '1', () => {
      assert.strictEqual(failFast.failFastEnabled(), true, 'an operator can still opt in');
      assert.strictEqual(failFast.wantsFailFast({ root, due }), true);
      assert.strictEqual(failFast.wantsFailFast({ root, due: null }), false, 'no due facts, no run');
      assert.strictEqual(failFast.wantsFailFast({ root, due: { ...due, validated: null } }), false, 'a bootstrap run is not clean');
    });
    assert.strictEqual(process.env.LAND_VERIFIER_FAIL_FAST, undefined, 'and the flag is not left set');
  });
});

// ================================================================================================
// The command rewriter (pure)
// ================================================================================================

describe('the gate command gains --fail-fast exactly once, only where it belongs', () => {
  const TEST_GATE = 'bash tools/test-gate.sh --commit --staged-snapshot --root "$LAND_TRAIN"';
  const NON_GATE = '/bin/sh /scratch/sentinel/gate.sh --exit-code';

  test('a test-gate command without the flag gains exactly one', () => {
    const command = gate.gateCommand(TEST_GATE, { failFast: true });
    assert.strictEqual(command, `${TEST_GATE}${gate.FAIL_FAST_ARG}`);
    assert.strictEqual(command.split('--fail-fast').length - 1, 1, 'exactly one, never two');
  });

  test('a command that already carries it is unchanged byte for byte', () => {
    const already = `${TEST_GATE} --fail-fast`;
    assert.strictEqual(gate.gateCommand(already, { failFast: true }), already);
  });

  test('a non-test-gate command is unchanged — the flag is never handed to a single-phase gate', () => {
    assert.strictEqual(gate.gateCommand(NON_GATE, { failFast: true }), NON_GATE);
    assert.strictEqual(gate.gateCommand('node tools/lint-parallel.js --config lint/lint-chain.json', { failFast: true }),
      'node tools/lint-parallel.js --config lint/lint-chain.json');
  });

  test('with the flag unset (or false) the command is today’s, byte for byte', () => {
    assert.strictEqual(gate.gateCommand(TEST_GATE, {}), TEST_GATE);
    assert.strictEqual(gate.gateCommand(TEST_GATE, { failFast: false }), TEST_GATE);
  });

  test('noFailFast wins when both are asked for', () => {
    const both = `${TEST_GATE}${gate.FAIL_FAST_ARG}`;
    assert.strictEqual(gate.gateCommand(both, { noFailFast: true, failFast: true }), TEST_GATE,
      'removing the cut is the strictly safer request');
    assert.strictEqual(gate.gateCommand(both, { noFailFast: true, failFast: false }), TEST_GATE);
  });

  test('the runner reaches the rewriter through runGate (the log records the command that ran)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'gate.js'), 'utf8');
    assert.ok(source.includes('gateCommand(entry.run, { noFailFast: ctx.noFailFast, failFast: ctx.failFast })'),
      'runGate builds the command through the one helper');
    assert.ok(source.includes('write(`$ ${command}`)'), 'and the log prints THAT command');
  });
});

// ================================================================================================
// A cut run never advances
// ================================================================================================

describe('holdForCut and cutRun', () => {
  test('a cut run is ALWAYS a hold with a non-null reason and no tip rerun', () => {
    const held = failFast.holdForCut({ decision: 'advance_no_new', holdReason: null, cut: true });
    assert.strictEqual(held.decision, 'hold', 'advance_no_new is unreachable for a cut run');
    assert.strictEqual(held.holdReason, 'unclassified_fail', 'a hold with no reason is not a hold');
    assert.strictEqual(held.tipRerunAllowed, false, 'the tip rerun is never consulted');

    const flaky = failFast.holdForCut({ decision: 'advance_flaky', holdReason: 'new_failure', cut: true });
    assert.strictEqual(flaky.decision, 'hold');
    assert.strictEqual(flaky.holdReason, 'new_failure', 'the REASON it computed is kept');
    assert.strictEqual(flaky.tipRerunAllowed, false);
  });

  test('without a cut the inputs pass through unchanged and the rerun is allowed', () => {
    for (const decision of ['hold', 'advance_no_new', 'advance_flaky', null]) {
      const out = failFast.holdForCut({ decision, holdReason: 'new_failure', cut: false });
      assert.strictEqual(out.decision, decision);
      assert.strictEqual(out.holdReason, 'new_failure');
      assert.strictEqual(out.tipRerunAllowed, true);
    }
    assert.deepStrictEqual(failFast.holdForCut({}), { decision: null, holdReason: null, tipRerunAllowed: true });
    assert.deepStrictEqual(failFast.holdForCut(), { decision: null, holdReason: null, tipRerunAllowed: true });
  });

  test('cutRun matches BOTH spellings triage’s own regex knows, at the START of a real line', () => {
    // The gate prints exactly two spellings, both at column 0 of a real log line:
    //   [test-gate] fail-fast: <phase> FAILED; stopping <n> running phase(s)      (tools/test-gate.sh)
    //   [test-infra] producer-result-missing … reason=fail-fast after <p> FAILED  (lib-test-gate-summary.sh)
    assert.strictEqual(failFast.cutRun('[test-gate] fail-fast: ctm-unit FAILED; stopping 3 running phase(s)'), true);
    assert.strictEqual(failFast.cutRun('[test-infra] producer-result-missing phase=ctm-unit wait-status=NOT-RUN test-verdict=UNKNOWN reason=fail-fast after ctm-unit FAILED'), true);
    assert.strictEqual(failFast.cutRun('VERDICT: FAIL (interrupted by SIGTERM; already failed: oss-isolation-lint)'), false);
    assert.strictEqual(failFast.cutRun(undefined), false);
    assert.strictEqual(failFast.cutRun(null), false);
    assert.strictEqual(failFast.cutRun(''), false);
    // The marker set is triage's OWN (`FAIL_FAST_CUT`), so the two readers of the cut can never drift.
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'verifier-fail-fast.js'), 'utf8');
    assert.ok(source.includes('triage.FAIL_FAST_CUT.test('), 'cutRun delegates to triage’s regex');
    assert.strictEqual(triage.FAIL_FAST_CUT.test('[test-gate] fail-fast: x FAILED'), true);
    assert.strictEqual(triage.FAIL_FAST_CUT.test('[test-infra] producer-result-missing phase=lint wait-status=NOT-RUN test-verdict=UNKNOWN reason=fail-fast after unit FAILED'), true);
  });

  // D-A: an UNANCHORED marker would read a run whose log carries no real cut as one. TESTS that run
  // NESTED gates serialise the nested gate's output into a
  // TAP diagnostic line (`# {"kind":"nested-gate-failure-v1",…,"stdoutTail":"…\n[test-gate] fail-fast: …
  // \n"}`), so the nested `[test-gate] fail-fast:` / `reason=fail-fast` inside that escaped transcript
  // would match the regex anywhere on the line — making
  // `cutRun` true, `holdForCut` force `hold`/`unclassified_fail`, and the fence never advance on a
  // run that cut nothing.
  test('D-A: a nested gate transcript — escaped JSON or a TAP diagnostic line — is NOT this run’s cut', () => {
    // The nested gate's own cut and summary markers, both inside a JSON `stdoutTail`, escaped with the
    // two characters `\n` (never a real newline). The line itself is a `# ` TAP diagnostic.
    const nested = [
      '# {"kind":"nested-gate-failure-v1","label":"privacy-failure","status":1,"joined":true,'
        + '"stdoutTail":"…\\n[test-gate] fail-fast: doc-lint FAILED; stopping 2 running phase(s)\\n"}',
      '# {"kind":"nested-gate-failure-v1","label":"nested-case","status":1,"joined":true,'
        + '"stdoutTail":"… reason=fail-fast after ctm-unit FAILED"}',
    ].join('\n');
    assert.strictEqual(failFast.cutRun(nested), false, 'a nested gate’s escaped transcript is not this run’s cut');
    assert.strictEqual(triage.FAIL_FAST_CUT.test(nested), false, 'and the regex the reader delegates to agrees');
    // A REAL top-level cut line — the gate’s own prefix at column 0 — is still a cut.
    assert.strictEqual(failFast.cutRun('[test-gate] fail-fast: doc-lint FAILED; stopping 3 running phase(s)'), true);
    assert.strictEqual(failFast.cutRun('a lead line\n[test-gate] fail-fast: ctm-unit FAILED; stopping 1 running phase(s)\ntail'), true);
  });

  test('runVerifier applies the cut rule and guards the tip rerun with it', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'merge-first.js'), 'utf8');
    const start = source.indexOf('async function runVerifier(');
    assert.ok(start > 0, 'runVerifier is where the wiring expects it');
    const rest = source.slice(start);
    const end = rest.indexOf('\nasync function ', 1);
    const body = end === -1 ? rest : rest.slice(0, end);
    const cut = body.indexOf('verifierFailFast.holdForCut(');
    const rerun = body.indexOf('verifierTipRerun.rerunTipIdentities(');
    assert.ok(cut > 0, 'the cut rule is applied inside runVerifier');
    assert.ok(rerun > 0, 'and the tip rerun is still there');
    assert.ok(cut < rerun, 'the cut decision comes BEFORE the tip rerun');
    assert.ok(body.includes('tipRerunAllowed ? introduced : null'), 'a cut run hands the rerun nothing to act on');
    assert.ok(body.includes("cutHold.decision === 'advance_no_new'"), 'the advance rule reads the cut decision');
  });

  test('d2: runVerifier strips a vanished root\'s identities, skips classification and the settle, holds inconclusive', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'merge-first.js'), 'utf8');
    const rest = source.slice(source.indexOf('async function runVerifier('));
    const end = rest.indexOf('\nasync function ', 1);
    const body = end === -1 ? rest : rest.slice(0, end);
    assert.ok(body.includes('const infra = verifierFailFast.infraRun(logText)'), 'the run reads its own log for a vanished root');
    assert.ok(body.includes('verifierFailFast.stripInfraRunIdentities('), 'identities the vanished root never ran are dropped');
    assert.ok(body.includes('infra ? null : await classifiedNewIdentities('), 'an infra run classifies nothing');
    assert.ok(body.includes('verifierFailFast.holdForInfra({ ...verifierFailFast.holdForCut('), 'the infra hold composes after the cut');
    assert.ok(body.includes('infra ? null : await settleCulprit('), 'no quarantine or fix request: the fence recovery re-verifies');
  });
});

// ================================================================================================
// d2 — a phase whose run root vanished is INFRASTRUCTURE, never this tip's failure
// ================================================================================================
//
// When the export-layout phase's run root vanishes mid-run, its routed files fail with
// `Cannot find module '<root>/…/bin/run-test-suite.js'` and are reported as
// `export-layout: <file> fails in the export layout as … (pass 0, fail 0; counts from none; exit 1;
// tap no-plan)` — a TEST identity for a file the export never ran. Taken at face value, a verifier would
// hold with `new_failure`, quarantine them and write a fix request. The export-layout reader now makes the phase print ONE
// `[test-infra] INCONCLUSIVE <project>: … rootExists=false path=…` line instead; these cases pin the
// reader that turns that line into "no identities, the ordinary INCONCLUSIVE hold, a re-verify".

// An export-layout line (tools/test-runner-adapter/parts/02-read-delegated.js:951 shape) inside its
// own `[test-gate] >>> export-layout` section, with a DIFFERENT phase beside it to prove the scope.
function vanishedRootLog() {
  return [
    '[test-gate] >>> export-layout',
    `[test-infra] INCONCLUSIVE ctm: infrastructure failure, no test verdict: spawnErrorCode=ENOENT rootExists=false path=/tmp/ctm-export-layout-example file=${CTM_TEST_DIR}/tests-integration/api-machines.test.js neverStarted=28`,
    '[test-gate] FAIL  export-layout (exit 1, 100s wall, 200.0 cpu-s, 2.0 cores, idle@start 8.0, foreign-test-procs 0)',
    '',
    '[test-gate] >>> privacy',
    '[privacy] verdict clean',
    '[test-gate] PASS  privacy (4s wall, 3.6 cpu-s, 0.90 cores, idle@start 8.0, foreign-test-procs 0)',
  ].join('\n');
}

// The shape an export-layout log carries when the run root vanishes: per-file `fails in the export
// layout as` openers, which `failure-attribution#exportLayoutUnits` mints as `test` identities for the
// phase. The phase is MIXED — the never-ran files (`counts from none; tap no-plan`) beside ONE genuine
// failure (`counts from footer; tap complete`, the genuine red).
//
// Both spellings of every file come off the layout table (CTM_TEST_DIR / CTM_EXPORT_DIR above), so this
// fixture names no layout of its own.
function perFileLayoutLog() {
  const neverRan = [
    `${CTM_TEST_DIR}/tests-integration/api-machines.test.js`,
    `${CTM_TEST_DIR}/tests-integration/api-projects-rows.test.js`,
  ];
  const genuine = `${CTM_TEST_DIR}/tests-e2e/memda-supervisor-deps-e2e.test.js`;
  const exportedAs = (file) => `${CTM_EXPORT_DIR}/${file.slice(CTM_TEST_DIR.length + 1)}`;
  const rows = ['[test-gate] >>> export-layout'];
  for (const file of neverRan) {
    rows.push(`export-layout: ${file} fails in the export layout as ${exportedAs(file)} (pass 0, fail 0; counts from none; exit 1; tap no-plan)`);
    rows.push(`export-layout:   stderr: Error: Cannot find module '/tmp/ctm-export-layout-example/export/${CTM_EXPORT_DIR}/bin/run-test-suite.js'`);
  }
  // The genuine failure the export DID reach — a red that must survive the strip.
  rows.push(`export-layout: ${genuine} fails in the export layout as ${CTM_EXPORT_DIR}/tests-e2e/memda-supervisor-deps-e2e.test.js (pass 0, fail 1; counts from footer; exit 1; tap complete)`);
  rows.push('export-layout:   not ok 1 - interrupted upgrade heals via ONE repair');
  rows.push('[test-gate] failing: phase=export-layout rc=1 at=2026-01-01T00:00:00Z');
  rows.push('[test-gate] FAIL  export-layout (exit 1, 100s wall, 200.0 cpu-s, 2.0 cores, idle@start 8.0, foreign-test-procs 0)');
  return rows.join('\n');
}

describe('d2 — infraRun recognises a vanished run root, and only a real one', () => {
  test('the INCONCLUSIVE line, the bare tokens and today’s per-file shape are recognised', () => {
    assert.strictEqual(failFast.infraRun(vanishedRootLog()), true);
    assert.strictEqual(failFast.infraRun('some lead line\nTEST_INFRA_ROOT_MISSING phase=export-layout\ntail'), true);
    assert.strictEqual(failFast.infraRun('ROOT_MISSING path=/tmp/ctm-export-layout-x'), true);
    assert.strictEqual(failFast.infraRun(perFileLayoutLog()), true, 'the per-file shape');
    assert.strictEqual(failFast.INFRA_ROOT_MISSING instanceof RegExp, true);
  });

  test('a clean log, an empty log and an ESCAPED nested transcript are NOT an infra run', () => {
    assert.strictEqual(failFast.infraRun('[test-gate] >>> privacy\n[privacy] verdict clean'), false);
    assert.strictEqual(failFast.infraRun(''), false);
    assert.strictEqual(failFast.infraRun(undefined), false);
    assert.strictEqual(failFast.infraRun(null), false);
    // D-A shape: the nested gate's line is serialised into a TAP diagnostic with its newline escaped
    // (`\\n`, two characters), so it never sits at column 0 of its own line.
    const nested = '# {"kind":"nested-gate-failure-v1","stdoutTail":"…\\n[test-infra] INCONCLUSIVE ctm: … rootExists=false path=/tmp/x\\n"}';
    assert.strictEqual(failFast.infraRun(nested), false, 'an escaped transcript is not this run’s infra line');
  });
});

describe('d2 — infraPhases attributes the line to its own section', () => {
  test('the phase whose section carries the line is named; a clean phase is not', () => {
    assert.deepStrictEqual([...failFast.infraPhases(vanishedRootLog())], ['export-layout']);
    assert.deepStrictEqual([...failFast.infraPhases(perFileLayoutLog())], ['export-layout'], 'today’s per-file shape too');
    assert.deepStrictEqual([...failFast.infraPhases('[test-gate] >>> doc-lint\n[doc-status-lint] OK')], []);
  });
});

describe('d2 — no test identities for the files a vanished root never ran', () => {
  test('today’s per-file shape mints them; only the never-ran files are dropped, the real red survives', () => {
    const log = perFileLayoutLog();
    const raw = failureAttribution.attributePhaseIdentities(
      failureIdentity.identitiesFromLog(log).identities, log,
    );
    const exportTests = raw.filter((identity) => identity.kind === 'test' && identity.phase === 'export-layout');
    assert.ok(exportTests.length >= 3, 'the per-file openers ARE minted as test identities (the bug)');

    const stripped = failFast.stripInfraRunIdentities(raw, log);
    const kept = stripped.filter((identity) => identity.phase === 'export-layout').map((identity) => identity.key).sort();
    assert.deepStrictEqual(kept, [`${CTM_TEST_DIR}/tests-e2e/memda-supervisor-deps-e2e.test.js`],
      'the never-ran files are dropped; the genuine `tap complete` failure is kept');
    assert.ok(stripped.length < raw.length, 'and this is a strict narrowing');

    // The genuine failure still yields a unit (so never-block can act on the REAL red) …
    const { units } = failureAttribution.unitsFromFailure(stripped, log);
    const unitFiles = units.flatMap((unit) => unit.paths || unit.file || []);
    assert.ok(!unitFiles.includes(`${CTM_TEST_DIR}/tests-integration/api-machines.test.js`),
      'no unit for a file the export never ran');
  });

  test('the phase-level INCONCLUSIVE shape drops EVERY identity of the phase', () => {
    const log = perFileLayoutLog();
    const raw = failureAttribution.attributePhaseIdentities(
      failureIdentity.identitiesFromLog(log).identities, log,
    );
    // The phase ALSO printed the runner’s own root-gone line in a later attempt of the same phase.
    const withInfra = `${log}\n[test-gate] >>> export-layout\n[test-infra] INCONCLUSIVE ctm: infrastructure failure, no test verdict: spawnErrorCode=ENOENT rootExists=false path=/tmp/ctm-export-layout-example neverStarted=28\n`;
    const stripped = failFast.stripInfraRunIdentities(raw, withInfra);
    assert.deepStrictEqual(
      stripped.filter((identity) => identity.phase === 'export-layout'), [],
      'a phase that said the root is gone yields NO identities at all',
    );
    // And no units of any kind, so never-block has nothing to quarantine (its step 3a needs a test unit).
    const { units, unattributable } = failureAttribution.unitsFromFailure(stripped, withInfra);
    assert.deepStrictEqual(units.filter((unit) => unit.phase === 'export-layout'), []);
    assert.ok(unattributable.length === 0 || !unattributable.some((key) => String(key).includes('export-layout')),
      'and no export-layout identity is left unattributable either');
  });

  test('a run with no root-missing evidence is returned byte-identical (no behaviour change)', () => {
    const log = '[test-gate] >>> ctm-unit\n  - tests/x.test.js: boom\n[test-gate] FAIL  ctm-unit (exit 1)';
    const raw = failureIdentity.identitiesFromLog(log).identities;
    const stripped = failFast.stripInfraRunIdentities(raw, log);
    assert.strictEqual(stripped, raw, 'the SAME array (nothing to strip)');
  });

  test('an ESCAPED per-file transcript is not evidence of a vanished root', () => {
    const escaped = '[test-gate] >>> ctm-unit\n# {"stdoutTail":"…\\nexport-layout: a/b.test.js fails in the export layout as x (counts from none; tap no-plan)\\nCannot find module \'/tmp/x/bin/run-test-suite.js\'\\n"}';
    assert.strictEqual(failFast.infraRun(escaped), false, 'both markers are escaped, so neither is at column 0');
  });
});

describe('d2 — the run is classified infra and re-verified (the existing INCONCLUSIVE hold)', () => {
  test('holdForInfra forces hold/inconclusive/no-tip-rerun; without an infra line it passes through', () => {
    const held = failFast.holdForInfra({ decision: 'advance_no_new', holdReason: null, infra: true });
    assert.strictEqual(held.decision, 'hold', 'a run that judged nothing never advances');
    assert.strictEqual(held.holdReason, 'inconclusive', 'the EXISTING inconclusive hold — no new hold kind');
    assert.strictEqual(held.tipRerunAllowed, false, 'the vanished root’s identities are never replayed');
    assert.ok(fenceDecisionHoldReasons().includes(held.holdReason), 'the word is one fence-decision.js already knows');

    for (const decision of ['advance_no_new', 'hold', null]) {
      const out = failFast.holdForInfra({ decision, holdReason: 'new_failure', infra: false });
      assert.strictEqual(out.decision, decision);
      assert.strictEqual(out.holdReason, 'new_failure');
      assert.strictEqual(out.tipRerunAllowed, true);
    }
    assert.deepStrictEqual(failFast.holdForInfra({}), { decision: null, holdReason: null, tipRerunAllowed: true });
  });

  test('composes after holdForCut: an infra run holds inconclusive, not unclassified_fail', () => {
    const cut = failFast.holdForCut({ decision: 'hold', holdReason: null, cut: true });
    // The caller chains the two: `holdForCut`'s answer, spread back in, with `infra` from the log. The
    // infra reason WINS over the cut's `unclassified_fail` — an unmeasured run is the stronger statement.
    const both = failFast.holdForInfra({ decision: cut.decision, holdReason: cut.holdReason, infra: true });
    assert.strictEqual(both.decision, 'hold');
    assert.strictEqual(both.holdReason, 'inconclusive');
    assert.strictEqual(both.tipRerunAllowed, false);
  });

  test('composes after holdForCut: a cut run with NO infra line keeps tipRerunAllowed false', () => {
    // merge-first.js spreads holdForCut's whole answer in; a non-infra pass-through must not re-enable
    // the tip rerun a fail-fast cut forbade.
    const cut = failFast.holdForCut({ decision: 'hold', holdReason: null, cut: true });
    const both = failFast.holdForInfra({ ...cut, infra: false });
    assert.deepStrictEqual(both, { decision: 'hold', holdReason: 'unclassified_fail', tipRerunAllowed: false });
  });
});

// The hold words `fence-decision.js#FENCE_HOLD_REASONS` declares, read from the module so the test
// never spells a second copy of the vocabulary.
function fenceDecisionHoldReasons() {
  return require('../lib/landing/fence-decision').FENCE_HOLD_REASONS;
}

// ================================================================================================
// The kill switch
// ================================================================================================

describe('LAND_VERIFIER_FAIL_FAST=0 restores today’s behaviour', () => {
  test('with the switch off wantsFailFast is false even on a clean V', async () => {
    const root = scratchRoot();
    writeState(root, { validated: V, tip: V, validatedClean: true });
    const due = { tip: 'c'.repeat(40), validated: V, target: 'main' };
    await withEnv('LAND_VERIFIER_FAIL_FAST', '1', () => {
      assert.strictEqual(failFast.wantsFailFast({ root, due }), true);
    });
    await withEnv('LAND_VERIFIER_FAIL_FAST', '0', () => {
      assert.strictEqual(failFast.failFastEnabled(), false);
      assert.strictEqual(failFast.wantsFailFast({ root, due }), false, 'the kill switch');
    });
    assert.strictEqual(process.env.LAND_VERIFIER_FAIL_FAST, undefined, 'and the flag is not left set');
  });
});

// ================================================================================================
// fence-status — the two new fields it writes
// ================================================================================================

describe('noteFenceObservation records validatedClean on an advance and the two hold lists', () => {
  test('an advance records validatedClean: <bool> and clears both hold lists', () => {
    const root = scratchRoot();
    fenceStatus.noteFenceObservation(root, {
      validated: null, tip: V, verdict: 'PASS', identities: [], advanced: true, validatedClean: true,
    });
    let state = fenceStatus.readFenceState(root);
    assert.strictEqual(state.validatedClean, true);
    assert.strictEqual(state.holdIdentities, null);
    assert.strictEqual(state.holdNewIdentities, null);

    // A caller that passes nothing on an advance is NOT clean: unknown is never a clean claim.
    fenceStatus.noteFenceObservation(root, { validated: null, tip: V, verdict: 'PASS', identities: [], advanced: true });
    state = fenceStatus.readFenceState(root);
    assert.strictEqual(state.validatedClean, false);
  });

  test('a hold persists holdNewIdentities beside holdIdentities, capped at 8, and null when nothing is passed', () => {
    const root = scratchRoot();
    const many = Array.from({ length: 10 }, (unused, index) => `k${index}`);
    fenceStatus.noteFenceObservation(root, {
      validated: V, tip: 'c'.repeat(40), verdict: 'FAIL', identities: ['k0'], advanced: false,
      holdReason: 'unclassified_fail', holdJobId: 'verify-main-1', holdIdentities: many, holdNewIdentities: many,
    });
    let state = fenceStatus.readFenceState(root);
    assert.strictEqual(state.holdReason, 'unclassified_fail');
    assert.deepStrictEqual(state.holdIdentities, many.slice(0, 8));
    assert.deepStrictEqual(state.holdNewIdentities, many.slice(0, 8));

    fenceStatus.noteFenceObservation(root, {
      validated: V, tip: 'c'.repeat(40), verdict: 'FAIL', identities: ['k0'], advanced: false,
      holdReason: 'new_failure', holdJobId: 'verify-main-2', holdIdentities: ['k0'],
    });
    state = fenceStatus.readFenceState(root);
    assert.strictEqual(state.holdNewIdentities, null, 'a caller that passes nothing stores null, never a stale list');
    assert.strictEqual(state.validatedClean, null, 'and a hold makes no cleanliness claim');
  });
});
