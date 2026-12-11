'use strict';

// ---------------------------------------------------------------------------
// Lint-phase ownership (design: explicit lint-phase ownership for the CTM freeze
// ledger). A contract may declare `ownsPhase: { phase, kind: 'lint' }` with an
// empty `tests[]`. The planner then emits `plan.phaseObligations[]` instead of a
// `component` fallback for that input, and the gate must PROVE the obligated
// phase ran the canonical default command.
//
// Selection record contract asserted here:
// plan.phaseObligations[] = [{ file, contractId, phase, kind }]
// record.phaseObligations[] = the same identities, verbatim
// record.phases[name] = { verdict, seconds } (unchanged)
// record.phaseOccurrences[] = [{ name, verdict, seconds, resolvedCommandSha256,
// defaultCommandSha256, executedCommandSha256,
// overridden }] -- one row per occurrence, in
// run order, bound to THAT occurrence alone.
// Anything that cannot be computed is null -- never 0, never ''.
//
// Satisfaction rule: EVERY occurrence of the obligated phase is status 0 with
// `overridden === false` and `resolvedCommandSha256 === defaultCommandSha256`.
// An ACTIVE override fails the obligation EVEN IF its bytes equal the default:
// overridden is a fact about provenance, not about the text that ran.
//
// Format facts these fixtures rely on (read from the real consumers, not
// invented): tools/file-size-lint.js#readFreeze accepts exactly
// `{ version: 1, files: { '<rel>': <lines> } }`; the config keys are
// roots/include/exclude/maxFileLines/baselinePath/freezePath; "freeze values
// only move down" compares against `git show HEAD:./<rel>`; a ledger entry for a
// file that is not measured fails with "stale freeze entry (file does not
// exist)". tools/lib-test-gate-classes.sh classifies `packages/ctm/lint/**`
// as lint-config, which selects ctm-lint but leaves PLAN_NEEDED=0 -- the exact
// hole an obligation must survive.
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeGateNativeCounterFixture } = require('./gate-native-counter-fixture');
const { sanitizedGitEnv } = require('../../tools/git-test-env');

const FREEZE_CONTRACT_ID = 'ctm-file-size-freeze-ledger';
const SHA256_RE = /^[0-9a-f]{64}$/;

// Two plain fixture helpers the lint-phase-ownership cases share with the integration entry
// point that owns the fixture world (tests-integration/test-gate-plan-base.test.js): they live
// here, in the module that owns the world, instead of being duplicated into every entry. Plan-base
// imports them back; this suite closes over its own copy.
function writeFile(root, relative, contents, mode) {
  const target = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, mode === undefined ? undefined : { mode });
  return target;
}

// The plan the run persisted (tools/test-gate.sh PLAN_PERSISTED_FILE). Exactly one per run:
// the gate copies its planner output there before any phase can remove it.
function readPersistedPlan(fixtureRoot) {
  const resultsDir = path.join(fixtureRoot, 'tests', '.results');
  const files = fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir).filter((name) => name.startsWith('plan-') && name.endsWith('.json')) : [];
  assert.equal(files.length, 1, `expected exactly one persisted plan, found: ${files.join(', ') || '(none)'}`);
  return JSON.parse(fs.readFileSync(path.join(resultsDir, files[0]), 'utf8'));
}

// The suite is registered from the integration entry point that owns this fixture world;
// every dependency it uses is handed in at registration, so the cases below are a pure
// move of the lint-phase-ownership section that used to end
// tests-integration/test-gate-plan-base.test.js.
function registerPhaseObligationSuite({
  test, assert, fs, path, spawnSync, sh, gitEnvFor, CTM_DIR, REPO_BIN_DIR,
}) {
  const FREEZE_LEDGER = path.posix.join(CTM_DIR, 'lint/file-size-freeze.json');
  const FREEZE_CONFIG = path.posix.join(CTM_DIR, 'lint/file-size.config.json');
  const FREEZE_LIB = path.posix.join(CTM_DIR, 'lint-fixture/tiny.js');

 // The production config's own shape. `roots` is narrowed to a directory the
 // fixture owns so the scan can never reach the world's borrowed node_modules
 // symlink (tools/file-size-lint.js#collectFiles throws on a root that escapes the
 // project root).
  function freezeLintConfig() {
    return {
      roots: ['lint-fixture'],
      include: ['*.js', '*.mjs', '*.cjs'],
      exclude: [],
      maxFileLines: 1500,
      baselinePath: 'file-size-baseline.json',
      freezePath: 'file-size-freeze.json',
    };
  }

  function freezeLedger(files) {
    return { version: 1, files };
  }

  function typedFreezeContract(phase) {
    return {
      id: FREEZE_CONTRACT_ID,
      component: 'ctm-file-size-lint',
      inputs: [FREEZE_LEDGER],
      tests: [],
      ownsPhase: { phase, kind: 'lint' },
      lane: 'lint',
      command: 'owned by the gate lint phase; the plan never executes it',
    };
  }

 // The real ctm-lint entry is `cd $ROOT/packages/ctm && $GATE_NPM run lint`.
 // This keeps that entry real -- npm, the COPIED PRODUCTION tools/file-size-lint.js --
 // while bounding it to the one linter under test.
  function freezeLintPackageJson() {
 // The bin directory's path FROM the ctm package directory is derived, never spelled, exactly the
 // relation the real ctm manifest's `lint` script uses.
    const lintScript = path.posix.join(path.relative(CTM_DIR, REPO_BIN_DIR), 'file-size-lint.js');
    return {
      name: 'ctm-freeze-lint-fixture',
      version: '0.0.0',
      private: true,
      scripts: { lint: `node ${lintScript} --config lint/file-size.config.json` },
    };
  }

 // Remove one phase's PHASE_CMD_<name> line so its real default runs. world.runGate
 // always appends --phases-file and the file is last-wins, so the line must be
 // deleted, not blanked.
  function withoutPhaseOverride(world, phase) {
    const key = `PHASE_CMD_${phase.replace(/-/g, '_')}=`;
    const kept = fs.readFileSync(world.phasesFile, 'utf8').split('\n').filter((line) => !line.startsWith(key));
    fs.writeFileSync(world.phasesFile, kept.join('\n'), { mode: 0o600 });
    assert.ok(!fs.readFileSync(world.phasesFile, 'utf8').includes(key), `fixture sanity: ${key} must not survive`);
  }

  function makeFreezeLintWorld(t, { phase = 'ctm-lint', changedLedger = freezeLedger({ 'lint-fixture/tiny.js': 49 }) } = {}) {
    const world = makeGateNativeCounterFixture(t, { planMode: true });
    const gitEnv = gitEnvFor(world.repoRoot);

    writeFile(world.repoRoot, FREEZE_LIB, 'module.exports = () => 1;\n');
    writeFile(world.repoRoot, FREEZE_CONFIG, `${JSON.stringify(freezeLintConfig(), null, 2)}\n`);
 // Baseline ledger committed at 50; the change lowers it to 49 -- a real diff that
 // "freeze values only move down" accepts.
    writeFile(world.repoRoot, FREEZE_LEDGER, `${JSON.stringify(freezeLedger({ 'lint-fixture/tiny.js': 50 }), null, 2)}\n`);
    writeFile(world.repoRoot, path.posix.join(CTM_DIR, 'package.json'), `${JSON.stringify(freezeLintPackageJson(), null, 2)}\n`);
    writeFile(world.repoRoot, 'tests/test-contracts.json', `${JSON.stringify({ version: 1, contracts: [typedFreezeContract(phase)] }, null, 2)}\n`);
    sh('git', ['add', '-A'], world.repoRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'fixture: typed lint-phase ownership world'], world.repoRoot, gitEnv);

 // The change under test is the ledger itself, left unstaged so the plan's change
 // set is exactly this one path.
    writeFile(world.repoRoot, FREEZE_LEDGER, `${JSON.stringify(changedLedger, null, 2)}\n`);
    withoutPhaseOverride(world, 'ctm-lint');
    return { world, gitEnv };
  }

 // world.runGate takes no extra environment; the inherited-env override channel is
 // a different channel from --phases-file and needs its own spawn.
  function runGateWithEnv(world, args, extraEnv) {
    const childEnv = {
      ...sanitizedGitEnv(),
      ...gitEnvFor(world.repoRoot),
      TMPDIR: world.tempRoot,
      XDG_CACHE_HOME: path.join(world.root, 'xdg-cache'),
      PATH: [path.dirname(process.execPath), process.env.PATH || ''].filter(Boolean).join(path.delimiter),
      ...extraEnv,
    };
 // gitEnvFor clears broker context for Git commands. This nested gate must retain the
 // nonce-validated ancestor reservation, exactly as world.runGate does.
    for (const key of [
      'CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_DIR', 'CTM_TEST_BROKER_PROTOCOL_VERSION',
      'CTM_TEST_SLOT_RESERVATION', 'CTM_TEST_PARENT_PROCESS_REGISTRY',
    ]) {
      if (process.env[key] !== undefined) childEnv[key] = process.env[key];
    }
 // Mirror the fixture's isolation: an artifact destination inherited from the OUTER run
 // must never become the path this nested gate writes.
    for (const prefix of ['CTM', 'MEMDA', 'ROOT']) {
      for (const suffix of ['_TEST_RESULT_PATH', '_TEST_TIMING_PATH', '_TEST_FLAKY_LEDGER_PATH', '_TEST_QUARANTINE_STREAKS_PATH']) {
        delete childEnv[`${prefix}${suffix}`];
      }
    }
    delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync('/bin/bash', [world.gateScript, ...args, '--phases-file', world.phasesFile], {
      cwd: world.repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: childEnv,
    });
    return { status: result.status === null ? 1 : result.status, out: `${result.stdout || ''}${result.stderr || ''}` };
  }

  function readSelection(file) {
    assert.ok(fs.existsSync(file), `expected the gate to write ${file}`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  function obligationFor(record, phase) {
    assert.ok(Array.isArray(record.phaseObligations), `record.phaseObligations must be an array; keys: ${JSON.stringify(Object.keys(record))}`);
    const entry = record.phaseObligations.find((o) => o.phase === phase);
    assert.ok(entry, `no obligation recorded for ${phase}: ${JSON.stringify(record.phaseObligations)}`);
    return entry;
  }

  function occurrencesFor(record, phase) {
    assert.ok(Array.isArray(record.phaseOccurrences), `record.phaseOccurrences must be an array; keys: ${JSON.stringify(Object.keys(record))}`);
    return record.phaseOccurrences.filter((row) => row.name === phase);
  }

 // The ONE terminal verdict line a run prints. More than one would mean a second
 // verdict path (an early exit plus the summary) reached the same run's stdout/stderr.
  function terminalVerdicts(out) {
    return out.split('\n').filter((line) => line.startsWith('[test-gate] VERDICT:'));
  }

  function assertSingleVerdict(out, pattern) {
    const verdicts = terminalVerdicts(out);
    assert.equal(verdicts.length, 1, `exactly one terminal verdict line:\n${verdicts.join('\n')}\n${out.slice(-4000)}`);
    assert.match(verdicts[0], pattern, verdicts[0]);
    return verdicts[0];
  }

  test('lint-phase ownership: the freeze ledger is a typed lint obligation and the gate runs the real unoverridden ctm-lint', async (t) => {
    const { world } = makeFreezeLintWorld(t, { phase: 'ctm-lint' });
    const selectionOut = path.join(world.outputRoot, 'obligation-valid.selection.json');

    const result = await world.runGate('obligation-valid', ['--commit', '--no-cache', '--selection-out', selectionOut]);
    assert.equal(
      result.status, 0,
      `the real unoverridden ctm-lint must pass on a valid ledger:\n${result.stdout.slice(-4000)}\n${result.stderr.slice(-2000)}`,
    );
    assert.match(result.stdout, /\[file-size-lint\] ok/, 'the copied production linter really ran');

    const plan = readPersistedPlan(world.repoRoot);
    assert.deepEqual(
      plan.uncertainty.filter((row) => row.file === FREEZE_LEDGER), [],
      'a typed lint owner replaces the component fallback for this input',
    );
    assert.deepEqual(plan.phaseObligations, [
      { file: FREEZE_LEDGER, contractId: FREEZE_CONTRACT_ID, phase: 'ctm-lint', kind: 'lint' },
    ]);

    const record = readSelection(selectionOut);
    assert.deepEqual(obligationFor(record, 'ctm-lint'), {
      file: FREEZE_LEDGER, contractId: FREEZE_CONTRACT_ID, phase: 'ctm-lint', kind: 'lint',
    });
    assert.equal(record.phases['ctm-lint'].verdict, 'PASS');

    const rows = occurrencesFor(record, 'ctm-lint');
    assert.ok(rows.length >= 1, 'the obligated phase must have at least one occurrence row');
    for (const row of rows) {
      assert.equal(row.verdict, 'PASS', JSON.stringify(row));
      assert.equal(row.overridden, false, `an unoverridden run records overridden:false: ${JSON.stringify(row)}`);
      assert.match(row.resolvedCommandSha256, SHA256_RE, JSON.stringify(row));
      assert.match(row.defaultCommandSha256, SHA256_RE, JSON.stringify(row));
      assert.match(row.executedCommandSha256, SHA256_RE, JSON.stringify(row));
      assert.equal(row.resolvedCommandSha256, row.defaultCommandSha256, 'the canonical default is the only accepted source');
      assert.equal(row.executedCommandSha256, row.resolvedCommandSha256, 'the string that ran is the string that was resolved');
    }
    world.cleanupSafe = true;
  });

  test('lint-phase ownership: a stale freeze ledger fails the real lint, not the obligation check', async (t) => {
    const { world } = makeFreezeLintWorld(t, { changedLedger: freezeLedger({ 'lint-fixture/gone.js': 10 }) });
 // The regression this case exists for. A comment-only change to the fixture's COPIED gate selects
 // the existing infrastructure lanes (release-contracts / test-substrate / shared), exactly as the
 // precedence case below already does, so independent real `node --test` owners are scheduled
 // BEHIND the failing obligated lint phase. In collect-all mode an ordinary G0 lint FAIL must not
 // cut the run: those owners really execute (their counters move), both results reach the record,
 // and the run still exits nonzero with exactly ONE terminal verdict line.
    fs.appendFileSync(world.gateScript, '\n# fixture: schedule the infrastructure lanes behind G0\n');
    assert.equal(world.readCounter('rootRelease'), 0, 'fixture sanity: the later owner has not run yet');
    assert.equal(world.readCounter('rootSubstrate'), 0, 'fixture sanity: the later owner has not run yet');
    const selectionOut = path.join(world.outputRoot, 'obligation-stale.selection.json');

    const result = await world.runGate('obligation-stale', ['--commit', '--no-cache', '--selection-out', selectionOut]);
    const out = `${result.stdout}${result.stderr}`;
    assert.notEqual(result.status, 0, 'a stale ledger must fail the run');
    assert.match(out, /stale freeze entry \(file does not exist\)/, out.slice(-3000));
    assert.match(out, /\[file-size-lint\] failed/, 'the failure comes from the copied production linter');
 // The independent Node owners behind the failing lint phase really ran.
    assert.equal(world.readCounter('rootRelease'), 1, `a later independent Node owner must still execute:\n${out.slice(-4000)}`);
    assert.equal(world.readCounter('rootSubstrate'), 1, `a second independent Node owner must still execute:\n${out.slice(-4000)}`);
    assert.equal(result.status, 1, `a real lint FAIL is exit 1, not a cut:\n${out.slice(-4000)}`);

 // Exactly one terminal verdict line, and it is the FAIL the run earned.
    assertSingleVerdict(out, /^\[test-gate\] VERDICT: FAIL/);

 // The record carries BOTH non-PASS results -- the phase's own FAIL and the deferred
 // obligation validation, which is a SUMMARY ROW only.
    const record = readSelection(selectionOut);
    assert.equal(record.phases['ctm-lint'].verdict, 'FAIL');
    assert.equal(record.phases['phase-obligations'].verdict, 'FAIL',
      `the deferred obligation validation needs its own non-PASS row: ${JSON.stringify(record.phases)}`);
    assert.equal(record.verdict, 'FAIL');
    assert.deepEqual(occurrencesFor(record, 'phase-obligations'), [],
      'the synthetic obligation row is a validation result, never a fabricated phase occurrence');
    const rows = occurrencesFor(record, 'ctm-lint');
    assert.equal(rows.length, 1, `the real occurrence evidence is retained: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].verdict, 'FAIL', JSON.stringify(rows[0]));
    world.cleanupSafe = true;
  });

  test('lint-phase ownership: an active --phases-file ctm-lint override is rejected even when it exits 0', async (t) => {
    const { world } = makeFreezeLintWorld(t);
    fs.appendFileSync(world.phasesFile, "\nPHASE_CMD_ctm_lint='true'\n");
    const selectionOut = path.join(world.outputRoot, 'obligation-override.selection.json');

    const result = await world.runGate('obligation-override', ['--commit', '--no-cache', '--selection-out', selectionOut]);
    const out = `${result.stdout}${result.stderr}`;
    assert.notEqual(result.status, 0, `a stubbed obligation phase must not satisfy the gate:\n${result.stdout.slice(-3000)}`);
    assert.match(out, /ctm-lint/, 'the failure must name the obligated phase');
 // An ACTIVE override is SEMANTIC: FAIL(1), never the INCONCLUSIVE an unproven/absent phase gets.
    assert.equal(result.status, 1, out.slice(-4000));
    assertSingleVerdict(out, /^\[test-gate\] VERDICT: FAIL/);
    const record = readSelection(selectionOut);
    assert.equal(record.phases['phase-obligations'].verdict, 'FAIL', JSON.stringify(record.phases));
    const rows = occurrencesFor(record, 'ctm-lint');
    assert.ok(rows.length >= 1, 'the stubbed occurrence is still recorded');
    assert.equal(rows[0].overridden, true, JSON.stringify(rows[0]));
    world.cleanupSafe = true;
  });

  test('lint-phase ownership: explicit fail-fast rejects an overridden obligation before independent Node work', async (t) => {
    const { world } = makeFreezeLintWorld(t);
 // G0 itself returns zero; only the obligation boundary can stop this run.
    fs.appendFileSync(world.phasesFile, "\nPHASE_CMD_ctm_lint='true'\n");
    fs.appendFileSync(world.gateScript, '\n# fixture: schedule later infrastructure owners\n');
    const selectionOut = path.join(world.outputRoot, 'obligation-diagnostic.selection.json');
    const result = await world.runGate('obligation-diagnostic', [
      '--commit', '--no-cache', '--fail-fast', '--selection-out', selectionOut,
    ]);
    const out = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, out.slice(-4000));
    assertSingleVerdict(out, /^\[test-gate\] VERDICT: FAIL \(phase obligation not proven:/);
    assert.equal(world.readCounter('rootRelease'), 0, 'explicit diagnostic mode stops before later owners');
    assert.equal(world.readCounter('rootSubstrate'), 0);
    const record = readSelection(selectionOut);
    assert.equal(record.phases['ctm-lint'].verdict, 'PASS', 'G0 command succeeded; provenance causes refusal');
    assert.equal(record.verdict, 'FAIL');
    assert.equal(occurrencesFor(record, 'ctm-lint')[0].overridden, true);
    world.cleanupSafe = true;
  });

  test('lint-phase ownership: an inherited PHASE_CMD_ctm_lint environment override is rejected too', async (t) => {
    const { world } = makeFreezeLintWorld(t);
    const selectionOut = path.join(world.outputRoot, 'obligation-env-override.selection.json');

    const result = runGateWithEnv(
      world, ['--commit', '--no-cache', '--selection-out', selectionOut],
      { PHASE_CMD_ctm_lint: 'true' },
    );
    assert.notEqual(result.status, 0, `the inherited env channel is an override too:\n${result.out.slice(-3000)}`);
    assert.match(result.out, /ctm-lint/, 'the failure must name the obligated phase');
    assert.equal(result.status, 1, 'an override is semantic: FAIL, not INCONCLUSIVE');
    assertSingleVerdict(result.out, /^\[test-gate\] VERDICT: FAIL/);
    const record = readSelection(selectionOut);
    assert.equal(record.phases['phase-obligations'].verdict, 'FAIL', JSON.stringify(record.phases));
    const rows = occurrencesFor(record, 'ctm-lint');
    assert.ok(rows.length >= 1, 'the inherited-env occurrence is still recorded');
    assert.equal(rows[0].overridden, true, JSON.stringify(rows[0]));
    world.cleanupSafe = true;
  });

  test('lint-phase ownership: a structurally valid but unproducible foo-lint obligation fails absence', async (t) => {
    const { world } = makeFreezeLintWorld(t, { phase: 'foo-lint' });
    const selectionOut = path.join(world.outputRoot, 'obligation-absent.selection.json');

    const result = await world.runGate('obligation-absent', ['--commit', '--no-cache', '--selection-out', selectionOut]);
    const out = `${result.stdout}${result.stderr}`;
    assert.notEqual(result.status, 0, `an obligated phase the gate never runs must fail closed:\n${out.slice(-3000)}`);
    assert.match(out, /foo-lint/, 'the failure must name the unproduced obligation');
    assert.match(out, /ctm-lint/, 'the gate must not substitute a different lint phase for the missing one');
 // ABSENT is not SEMANTIC: nothing failed, the obligation simply could not be proven, so the
 // outcome stays INCONCLUSIVE(3) -- and a different lint phase running green never clears it.
    assert.equal(result.status, 3, out.slice(-4000));
    assertSingleVerdict(out, /^\[test-gate\] VERDICT: INCONCLUSIVE \(phase-obligations\)/);
    const record = readSelection(selectionOut);
    assert.equal(record.phases['ctm-lint'].verdict, 'PASS', 'the substituted phase really passed');
    assert.equal(record.phases['phase-obligations'].verdict, 'INCONCLUSIVE', JSON.stringify(record.phases));
    world.cleanupSafe = true;
  });

  for (const [code, verdict] of [['exit 1', 'FAIL'], ['exit 3', 'INCONCLUSIVE']]) {
    test(`lint-phase ownership: ctm-lint ${code} never satisfies the obligation (${verdict})`, async (t) => {
      const { world } = makeFreezeLintWorld(t);
      fs.appendFileSync(world.phasesFile, `\nPHASE_CMD_ctm_lint='${code}'\n`);
      const selectionOut = path.join(world.outputRoot, `obligation-${verdict.toLowerCase()}.selection.json`);

      const result = await world.runGate(`obligation-${verdict.toLowerCase()}`, ['--commit', '--no-cache', '--selection-out', selectionOut]);
      assert.notEqual(result.status, 0, `${code} must never be normalised to PASS:\n${result.stdout.slice(-3000)}`);
      const record = readSelection(selectionOut);
      assert.equal(record.phases['ctm-lint'].verdict, verdict);
 // Both commands arrive through the PHASE_CMD_ctm_lint override channel, which is SEMANTIC: an
 // active override fails the obligation whatever it exits with -- including the rc-3 case whose
 // PHASE row is INCONCLUSIVE. So the deferred row and the run verdict are FAIL(1) either way,
 // and neither code is ever normalised to PASS.
      assert.equal(record.phases['phase-obligations'].verdict, 'FAIL', JSON.stringify(record.phases));
      assert.equal(record.verdict, 'FAIL');
      assert.equal(result.status, 1, `${code} through an override is exit 1:\n${result.stdout.slice(-3000)}`);
      assertSingleVerdict(`${result.stdout}${result.stderr}`, /^\[test-gate\] VERDICT: FAIL/);
      world.cleanupSafe = true;
    });
  }

  test('lint-phase ownership: a plan that was never built records phaseObligations null, never 0 or []', async (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: true });
 // The broker bootstrap fails before any phase can run -- the one fatal path that
 // writes its record inline.
    fs.rmSync(path.join(world.repoRoot, REPO_BIN_DIR, 'test-broker-context.js'), { force: true });
    const selectionOut = path.join(world.outputRoot, 'obligation-noplan.selection.json');

    const result = await world.runGate('obligation-noplan', ['--fast', '--no-cache', '--selection-out', selectionOut]);
    assert.equal(result.status, 1, result.stderr.slice(-800));
    const record = readSelection(selectionOut);
    assert.equal(record.phaseObligations, null, 'no plan was built, so there is no obligation identity to name');
    assert.deepEqual(record.phases, {}, 'no phase ran, so no phase is claimed');
    world.cleanupSafe = true;
  });

  test('lint-phase ownership: an ACTIVE override whose bytes equal the default still fails on provenance', async (t) => {
    const { world } = makeFreezeLintWorld(t);
 // The phases file is sourced by the gate AFTER GATE_NODE/GATE_NPM/ROOT are resolved, so
 // double-quoting reproduces the default ctm-lint command byte-for-byte while still SETTING the
 // variable. A hash comparison alone would accept this: only the provenance rule can refuse it.
    fs.appendFileSync(world.phasesFile, `\nPHASE_CMD_ctm_lint="cd '$ROOT/${CTM_DIR}' && $GATE_NPM run lint"\n`);
    const selectionOut = path.join(world.outputRoot, 'obligation-bytes-equal.selection.json');

    const result = await world.runGate('obligation-bytes-equal', ['--commit', '--no-cache', '--selection-out', selectionOut]);
    const out = `${result.stdout}${result.stderr}`;
 // Fixture sanity: the bytes really were the default, so the copied production linter ran.
    assert.match(result.stdout, /\[file-size-lint\] ok/, `the default command must have executed:\n${result.stdout.slice(-3000)}`);
    assert.notEqual(result.status, 0, `an active override is an override even when its bytes match the default:\n${out.slice(-3000)}`);
    assert.match(out, /^\[test-gate\] VERDICT: FAIL/m, 'the terminal line must be a FAIL naming the obligation');
    assert.equal(result.status, 1, 'provenance, not text: the override is semantic FAIL(1)');
    assertSingleVerdict(out, /^\[test-gate\] VERDICT: FAIL/);

    const record = readSelection(selectionOut);
    assert.equal(record.phases['phase-obligations'].verdict, 'FAIL', JSON.stringify(record.phases));
    const rows = occurrencesFor(record, 'ctm-lint');
    assert.ok(rows.length >= 1, 'the overridden occurrence is still recorded');
    const row = rows[0];
    assert.equal(row.overridden, true, JSON.stringify(row));
    assert.match(row.resolvedCommandSha256, SHA256_RE, JSON.stringify(row));
    assert.match(row.defaultCommandSha256, SHA256_RE, JSON.stringify(row));
    assert.equal(row.resolvedCommandSha256, row.defaultCommandSha256, 'fixture sanity: the override bytes ARE the default');
    world.cleanupSafe = true;
  });

  test('lint-phase ownership: a real unoverridden ctm-lint exiting 3 keeps INCONCLUSIVE, never FAIL', async (t) => {
    const { world, gitEnv } = makeFreezeLintWorld(t);
 // Controlled integration exit-3 injection into the fixture's OWN lint entry: no PHASE_CMD_*
 // override exists anywhere, and G0 still runs the real default npm command. Only the package
 // file is committed, so the plan's change set stays the single unstaged freeze-ledger edit.
    writeFile(world.repoRoot, `${CTM_DIR}/package.json`, `${JSON.stringify({
      ...freezeLintPackageJson(), scripts: { lint: 'node -e "process.exit(3)"' },
    }, null, 2)}\n`);
    sh('git', ['add', '--', `${CTM_DIR}/package.json`], world.repoRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'fixture: ctm lint exits 3'], world.repoRoot, gitEnv);
    assert.deepEqual(
      sh('git', ['diff', '--name-only'], world.repoRoot, gitEnv).trim().split('\n'), [FREEZE_LEDGER],
      'fixture sanity: the only unstaged change is still the freeze ledger',
    );

    const selectionOut = path.join(world.outputRoot, 'obligation-exit3.selection.json');
    const result = await world.runGate('obligation-exit3', ['--commit', '--no-cache', '--selection-out', selectionOut]);
    const out = `${result.stdout}${result.stderr}`;

 // AGENTS.md: rc 3 is an admission/infrastructure outcome. An unproven obligation may not
 // upgrade it to FAIL, and the record may not contradict its own phase row.
    assert.equal(result.status, 3, `rc 3 must stay INCONCLUSIVE, not become FAIL:\n${out.slice(-3000)}`);
    assert.doesNotMatch(out, /^\[test-gate\] VERDICT: FAIL/m, 'an unoverridden rc-3 obligation must not print a FAIL verdict');
 // Exactly one terminal line, and the deferred obligation row keeps the same
 // INCONCLUSIVE outcome as the phase row -- the row is recorded, never a fabricated occurrence.
    const verdict = assertSingleVerdict(out, /^\[test-gate\] VERDICT: INCONCLUSIVE \(/);
    assert.match(verdict, /ctm-lint/);
    assert.match(verdict, /phase-obligations/);

    const record = readSelection(selectionOut);
    assert.equal(record.verdict, 'INCONCLUSIVE');
    assert.equal(record.phases['ctm-lint'].verdict, 'INCONCLUSIVE');
    assert.equal(record.phases['phase-obligations'].verdict, 'INCONCLUSIVE', JSON.stringify(record.phases));
    assert.deepEqual(occurrencesFor(record, 'phase-obligations'), [],
      'the synthetic obligation row is a summary row, never a phase occurrence');

    const rows = occurrencesFor(record, 'ctm-lint');
    assert.ok(rows.length >= 1, 'the rc-3 occurrence is recorded');
    const row = rows[0];
    assert.equal(row.verdict, 'INCONCLUSIVE', JSON.stringify(row));
    assert.equal(row.overridden, false, 'no override was declared anywhere in this run');
    assert.match(row.resolvedCommandSha256, SHA256_RE, JSON.stringify(row));
    assert.match(row.defaultCommandSha256, SHA256_RE, JSON.stringify(row));
    assert.match(row.executedCommandSha256, SHA256_RE, JSON.stringify(row));
    assert.equal(row.executedCommandSha256, row.resolvedCommandSha256, 'the executed string is the resolved string');
    assert.equal(row.resolvedCommandSha256, row.defaultCommandSha256, 'the default command was the only construction');
    world.cleanupSafe = true;
  });


  test('lint-phase ownership: an existing G0 failure keeps FAIL when an obligation is inconclusive', async (t) => {
    const { world, gitEnv } = makeFreezeLintWorld(t);
    writeFile(world.repoRoot, path.posix.join(CTM_DIR, 'package.json'), `${JSON.stringify({
      ...freezeLintPackageJson(), scripts: { lint: 'node -e "process.exit(3)"' },
    }, null, 2)}\n`);
    sh('git', ['add', '--', path.posix.join(CTM_DIR, 'package.json')], world.repoRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'fixture: inconclusive ctm lint with a failing sibling'], world.repoRoot, gitEnv);
 // A comment-only change to the fixture's copied gate selects the existing infrastructure
 // lanes. G0's real CTM default and a failing Memda sibling then exercise verdict precedence,
 // and the infra selection (tools/lib-test-gate-classes.sh ALL_PHASES) is ALSO what gives this case
 // its later independent Node owners. It requires the complete failure inventory, not just G0's.
    fs.appendFileSync(world.gateScript, '\n# fixture: select all G0 phases for precedence\n');
    fs.appendFileSync(world.phasesFile, "\nPHASE_CMD_memda_lint='exit 1'\n");
    assert.equal(world.readCounter('rootRelease'), 0, 'fixture sanity: the later owner has not run yet');
    const selectionOut = path.join(world.outputRoot, 'obligation-existing-fail.selection.json');
    const result = await world.runGate('obligation-existing-fail', ['--commit', '--no-cache', '--selection-out', selectionOut]);
    const out = `${result.stdout}${result.stderr}`;
    const record = readSelection(selectionOut);
    assert.equal(record.phases['memda-lint'].verdict, 'FAIL', out.slice(-4000));
    assert.equal(result.status, 1, out.slice(-4000));
    assert.equal(record.verdict, 'FAIL');
    assert.match(out, /^\[test-gate\] VERDICT: FAIL/m);
    assert.doesNotMatch(out, /^\[test-gate\] VERDICT: INCONCLUSIVE/m,
      'the terminal message must preserve the failure already recorded by G0');
 // The independent Node owner scheduled after G0 really ran, despite G0 already being red.
    assert.equal(world.readCounter('rootRelease'), 1, `later independent Node work must still run:\n${out.slice(-4000)}`);
 // Exactly ONE terminal line for the whole run, failure inventory complete: the FAIL row, the
 // inconclusive phase, and the deferred obligation row are all named.
    const verdict = assertSingleVerdict(out, /^\[test-gate\] VERDICT: FAIL \(/);
    assert.match(verdict, /memda-lint/, 'the FAIL inventory names the failed phase');
    assert.match(verdict, /phase-obligations/, 'the FAIL inventory names the deferred obligation row');
    assert.match(verdict, /inconclusive: .*ctm-lint/, 'the terminal line keeps the inconclusive phase in the same inventory');
    assert.equal(record.phases['ctm-lint'].verdict, 'INCONCLUSIVE');
    assert.equal(record.phases['phase-obligations'].verdict, 'FAIL',
      `a real FAIL dominates the unproven obligation: ${JSON.stringify(record.phases)}`);
    world.cleanupSafe = true;
  });
}

module.exports = { registerPhaseObligationSuite, writeFile, readPersistedPlan };
