'use strict';
const S = require('./test-gate-classes.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
const writeFixture = require('./test-gate-classes.test/parts/01-write-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { projectDirs } = require('../tools/lib-repo-layout');


// @test-inputs: ../tools/ ../tools/lib/lint-mask.js ../tests/test-contracts.json
// @test-inputs: ../packages/ctm/package.json ../packages/ctm/tests/rendering/playwright.config.js
// Exercises the
// REAL tools/test-gate.sh, tools/lib-test-gate-classes.sh, tools/lib-test-gate-summary.sh
// and tools/pre-commit-hook.sh against a throwaway git fixture under os.tmpdir() --
// never against this checkout's own tree. Heavy phase commands (real project
// installs/test tiers) are replaced with fast stubs via `--phases-file <path>`
// (a test-only override hook the gate sources ONLY when that CLI argument is
// given -- no new environment flags).

{ const __split_t = require('node:test'); S.test = __split_t.test; }




{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; S.spawn = __split_t.spawn; }

S.REPO_ROOT = path.resolve(S.__dirname, '..');
S.GATE = binScript('test-gate.sh', __dirname, { root: S.REPO_ROOT });
S.LIB_SUMMARY = binScript('lib-test-gate-summary.sh', __dirname, { root: S.REPO_ROOT });
S.LIB_CLASSES = binScript('lib-test-gate-classes.sh', __dirname, { root: S.REPO_ROOT });
S.PRE_COMMIT_HOOK = binScript('pre-commit-hook.sh', __dirname, { root: S.REPO_ROOT });
S.TEST_PLAN = binScript('test-plan.js', __dirname, { root: S.REPO_ROOT });
S.TEST_IMPACT_GRAPH = binScript('test-impact-graph.js', __dirname, { root: S.REPO_ROOT });

// Workspace directory names come from the layout table, never a literal path: the OSS export
// re-spells `packages/ctm` / `packages/agent` / `packages/installer` (tools/lib-repo-layout.js).
const { ctm: CTM_DIR, memda: AGENT_DIR, 'create-memda': INSTALLER_DIR } = projectDirs(S.REPO_ROOT);
const CTM_SLOW_HELPER = `${CTM_DIR}/tests-slow/slow-fixture-helper.js`;
{ const __split_t = require('../tools/doc-status-lint'); S.commitReferencesExist = __split_t.commitReferencesExist; S.resolveCommitReferences = __split_t.resolveCommitReferences; }
{ const __split_t = require('../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../tools/wait-for'); S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../tests/helpers/gate-synthetic-producer-fixture'); S.isNodePhase = __split_t.isNodePhase; S.syntheticOverridePrefix = __split_t.syntheticOverridePrefix; S.writeSyntheticScopes = __split_t.writeSyntheticScopes; }
 // predates --commit entirely (no MODE_COMMIT)

// Host-wide lock dir the real gate uses (tools/test-gate.sh: "${TMPDIR:-/tmp}/ctm-memda-test-gate.lock").
S.LOCK_DIR = path.join(os.tmpdir(), 'ctm-memda-test-gate.lock');

{ const __split_t = require('../tests/helpers/deflake-fixture'); S.sh = __split_t.sh; S.gitEnvFor = __split_t.gitEnvFor; }

S.SYNTHETIC_SUPPORT_FILES = require('../tests/helpers/gate-synthetic-producer-fixture').SYNTHETIC_SUPPORT_FILES;

S.FAST_STUBS = {
  'doc-lint': 'echo MARK_DOCLINT',
  'ctm-lint': 'echo MARK_CTMLINT',
  'memda-lint': 'echo MARK_MEMDALINT',
  'release-contracts': 'echo MARK_RELEASECONTRACTS',
  'test-substrate': 'echo MARK_TESTSUBSTRATE',
  'create-memda-unit': 'echo MARK_CREATEMEMDAUNIT',
  'ctm-unit': 'echo MARK_CTMUNIT',
  'memda-unit': 'echo MARK_MEMDAUNIT',
  shared: 'echo MARK_SHARED',
  'ctm-changed': 'echo MARK_CTMCHANGED',
  'memda-changed': 'echo MARK_MEMDACHANGED',
  'root-selected': 'true',
  'shared-storage-selected': 'true',
  'create-memda-selected': 'true',
  'ctm-selected': 'echo MARK_CTMSELECTED',
  'memda-selected': 'echo MARK_MEMDASELECTED',
  'ctm-render-smoke-image': 'echo MARK_CTMRENDERIMAGE',
  'ctm-render-smoke-curated': 'echo MARK_CTMRENDERCURATED',
  'ctm-render-edited': 'echo MARK_CTMRENDEREDITED',
  // The two tree-wide phases whose command is not a Node lane. A fixture tree carries
  // neither the tools routing nor an isolation ledger, so they must be stubbed exactly like the
  // others. This matters where the REAL gate is invoked with --root pointing at a fixture (the
  // cross-tree case): there the gate's own tree DOES carry the privacy engine, and an
  // unstubbed privacy phase would scan a tree the fixture never intended to be policy-clean.
  'oss-isolation-lint': 'true',
  privacy: 'true',
};


// A changed module the
// graph PARSED but nothing requires used to produce NO row at all, so a plan that selected nothing
// fell through to the gate's zero-contract refusal -- a silence indistinguishable from "not
// impacted". That state is now named, so the module now carries an explicit `zeroInbound` row, the
// component lane it names runs, and the refusal is unreachable for this change set with or without
// observational evidence beside it. The previous refusal is still a contract of the FLAG-OFF path,
// so the same fixture pins
// it there rather than dropping it: every assertion this test made before still holds, in the world
// where it is still true, and the flag-on world pins the new contract at the same strength.
S.test('a known but unowned CTM module names its own component and runs the CTM lane, with or without observational evidence', (t) => {
  const unownedModule = `${CTM_DIR}/lib/unowned.js`;
  const { buildPlan } = require('../tools/test-plan');
  for (const additions of [
    {},
    { 'docs/evidence.md': '# retained evidence\n', [`${CTM_DIR}/tests/.deflake/sample.log`]: 'observational fixture\n' },
  ]) {
    const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
    t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
    writeFixture.commitChange(fixtureRoot, gitEnv, {
      [unownedModule]: 'module.exports = 1;\n',
    });
    writeFixture.commitChange(fixtureRoot, gitEnv, {
      [unownedModule]: 'module.exports = 2;\n',
      ...additions,
    });
    const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);
    const result = writeFixture.runGate(fixtureRoot, gitEnv,
      ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /MARK_CTMSELECTED/);
    assert.doesNotMatch(result.out, /planner selected zero contracts for a nonempty change set/);
    assert.doesNotMatch(result.out, /planner fallback: broad/);
    assert.deepEqual(
      buildPlan({ root: fixtureRoot, base: 'HEAD~1', mode: 'snapshot' }).uncertainty
        .filter((entry) => entry.file === unownedModule),
      [{ file: unownedModule, reason: 'zeroInbound', fallback: 'component', component: 'ctm' }],
      'the unowned module is named with its own reason and widens exactly its own component',
    );

    const off = writeFixture.runGate(fixtureRoot, gitEnv,
      ['--commit', '--staged-snapshot', '--phases-file', phasesFile], { PLAN_OWNERSHIP_DECLARED: '0' });
    assert.notEqual(off.status, 0, off.out);
    assert.match(off.out, /planner selected zero contracts for a nonempty change set/);
    assert.doesNotMatch(off.out, /planner fallback: broad/);
  }
});

// ---------------------------------------------------------------------------
// A changed tests-slow file is named by the change set, so the planner
// self-selects it while the inventory filter stays.
// ---------------------------------------------------------------------------



S.test('a commit changing only a ctm tests-slow file runs that file instead of refusing zero contracts', (t) => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const slowTest = `${CTM_DIR}/tests-slow/x.test.js`;
  writeFixture.commitChange(fixtureRoot, gitEnv, { [slowTest]: "require('node:test')('slow fixture', () => {});\n" });
  const result = writeFixture.runGate(fixtureRoot, gitEnv,
    ['--commit', '--staged-snapshot', '--phases-file', writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS)]);

  assert.doesNotMatch(result.out, /planner selected zero contracts/, result.out);
  assert.doesNotMatch(result.out, /observational-only changes: zero runnable contracts/, result.out);
  assert.match(result.out, /staged classes: tests \(1 file\) → phases: [^\n]*ctm-changed/, result.out);
  assert.match(result.out, /planner: 1 direct-impact contracts/, result.out);
  const planFile = fs.readdirSync(path.join(fixtureRoot, 'tests', '.results')).find((file) => file.startsWith('plan-'));
  const plan = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'tests', '.results', planFile), 'utf8'));
  assert.deepEqual(plan.dispositions.filter((entry) => entry.disposition === 'run'), [
    { file: slowTest, project: 'ctm', disposition: 'run', reasons: [{ changedSlowTest: true }] },
  ]);
  assert.equal(plan.selectedByProject.ctm, 1);
});

S.test('a change to a module a fixture slow test requires still selects no tests-slow file', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const slowTest = `${CTM_DIR}/tests-slow/dependent.test.js`;
  const slowDep = `${CTM_DIR}/lib/slow-dep.js`;
  writeFixture.writeSlowFixture(fixtureRoot, slowTest, path.posix.relative(path.posix.dirname(slowTest), slowDep));
  writeFixture.writeFixtureFile(fixtureRoot, slowDep, 'module.exports = 1;\n');
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'slow fixture baseline'], fixtureRoot, gitEnv);
  writeFixture.writeFixtureFile(fixtureRoot, slowDep, 'module.exports = 2;\n');

  const { buildPlan } = require('../tools/test-plan');
  const plan = buildPlan({ root: fixtureRoot, base: 'HEAD', mode: 'worktree' });

  assert.deepEqual([...new Set(plan.changes.map((change) => change.to).filter(Boolean))], [slowDep]);
  assert.deepEqual(plan.dispositions.filter((entry) => entry.file.includes('/tests-slow/')), []);
  assert.equal(plan.selectedByProject.ctm, 0);
  assert.equal(plan.fallback, false);
});

S.test('a ctm module plus a changed ctm slow test yields exactly one run row for the slow file and a valid plan', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const slowTest = `${CTM_DIR}/tests-slow/x.test.js`;
  const slowDep = `${CTM_DIR}/db.js`;
  writeFixture.writeSlowFixture(fixtureRoot, slowTest, '../db.js');
  writeFixture.writeFixtureFile(fixtureRoot, slowDep, 'module.exports = 1;\n');
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'slow fixture baseline'], fixtureRoot, gitEnv);
  writeFixture.writeFixtureFile(fixtureRoot, slowDep, 'module.exports = 2;\n');
  writeFixture.writeFixtureFile(fixtureRoot, slowTest, [
    "require('node:test')('slow fixture', () => {});",
    "require('../db.js');",
    '// changed in the same change set',
  ].join('\n') + '\n');

  const { buildPlan } = require('../tools/test-plan');
  const { loadExecutionPlan } = require('../tools/test-plan-consumer');
  const plan = buildPlan({ root: fixtureRoot, base: 'HEAD', mode: 'worktree' });

  const slowRows = plan.dispositions.filter((entry) => entry.file === slowTest);
  assert.deepEqual(slowRows, [{ file: slowTest, project: 'ctm', disposition: 'run', reasons: [{ changedSlowTest: true }] }]);
  assert.equal(plan.selectedByProject.ctm, 1);
  // tools/test-plan-consumer.js#validatePlan runs on load (duplicate disposition files
  // and owner/project mismatches throw); the gate reads the plan through it.
  const planPath = path.join(fixtureRoot, 'plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan)}\n`);
  assert.equal(loadExecutionPlan(planPath).dispositions.filter((entry) => entry.file === slowTest).length, 1);
});

S.test('changedSlowTestFiles names only a changed ctm/memda tests-slow *.test.js', () => {
  const { changedSlowTestFiles } = require('../tools/test-plan');
  // Order-insensitive: the planner emits change-set order, which is directory-name order, and a
  // legacy checkout's own directory names sort differently from the export's packages/* names.
  assert.deepEqual([...changedSlowTestFiles([
    { status: 'M', to: `${CTM_DIR}/tests-slow/one.test.js` },
    { status: 'M', to: `${CTM_DIR}/tests-slow/one.test.js` },
    { status: 'A', to: `${AGENT_DIR}/tests-slow/deep/two.test.js` },
    { status: 'D', from: `${CTM_DIR}/tests-slow/deleted.test.js` },
    { status: 'R', from: `${CTM_DIR}/tests-slow/moved.test.js`, to: `${AGENT_DIR}/tests-slow/moved.test.js` },
    { status: 'R', from: `${CTM_DIR}/tests-slow/out.test.js`, to: `${CTM_DIR}/lib/out.js` },
    { status: 'M', to: `${INSTALLER_DIR}/tests-slow/three.test.js` },
    { status: 'M', to: CTM_SLOW_HELPER },
    { status: 'M', to: `${CTM_DIR}/db.js` },
  ])].sort(), [
    `${CTM_DIR}/tests-slow/one.test.js`,
    `${AGENT_DIR}/tests-slow/deep/two.test.js`,
    `${AGENT_DIR}/tests-slow/moved.test.js`,
  ].sort());
  assert.deepEqual(changedSlowTestFiles(undefined), []);
  assert.deepEqual(changedSlowTestFiles([]), []);
});

S.test('a literal deflake-log reader remains selected through the normal CTM selected phase', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${CTM_DIR}/tests-integration/log-reader.test.js`]: [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.readFileSync(path.join(__dirname, '..', 'tests', '.deflake', 'sample.log'), 'utf8');",
    ].join('\n'),
  });
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${CTM_DIR}/tests/.deflake/sample.log`]: 'observational fixture\n',
  });
  const result = writeFixture.runGate(fixtureRoot, gitEnv,
    ['--commit', '--staged-snapshot', '--phases-file', writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS)]);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /MARK_CTMSELECTED/);
  const planFile = fs.readdirSync(path.join(fixtureRoot, 'tests', '.results')).find((file) => file.startsWith('plan-'));
  const plan = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'tests', '.results', planFile), 'utf8'));
  assert.deepEqual(plan.dispositions.filter((entry) => entry.disposition === 'run').map((entry) => entry.file), [`${CTM_DIR}/tests-integration/log-reader.test.js`]);
});

S.test('an explicit deflake-log contract remains selected and its selected-runner failure propagates', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${CTM_DIR}/tests-integration/log-contract.test.js`]: "require('node:test')('log contract', () => {});\n",
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [
      { id: 'ctm-server', component: 'ctm', inputs: [`${CTM_DIR}/server.js`], tests: [`${CTM_DIR}/tests-integration/server.test.js`], lane: 'ctm-integration', command: 'fixed runner' },
      { id: 'ctm-deflake-log', component: 'ctm', inputs: [`${CTM_DIR}/tests/.deflake/sample.log`], tests: [`${CTM_DIR}/tests-integration/log-contract.test.js`], lane: 'ctm-integration', command: 'fixed runner' },
    ] }),
  });
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${CTM_DIR}/tests/.deflake/sample.log`]: 'observational fixture\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, { ...S.FAST_STUBS, 'ctm-selected': 'exit 23' });
  const result = writeFixture.runGate(fixtureRoot, gitEnv,
    ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /FAIL  ctm-selected/);
  assert.match(result.out, /VERDICT: FAIL/);
  assert.doesNotMatch(result.out, /observational-only changes: zero runnable contracts/);
  const planFile = fs.readdirSync(path.join(fixtureRoot, 'tests', '.results')).find((file) => file.startsWith('plan-'));
  const plan = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'tests', '.results', planFile), 'utf8'));
  assert.deepEqual(plan.dispositions.filter((entry) => entry.disposition === 'run').map((entry) => entry.file), [`${CTM_DIR}/tests-integration/log-contract.test.js`]);
});

S.test('main-thread exemption ledger has exactly its two CTM integration owners without suppressing independent unknown-input fallback', (t) => {
  const ownerTests = [
    `${CTM_DIR}/tests-integration/main-thread-lint.test.js`,
    `${CTM_DIR}/tests-integration/main-thread-db-burndown.test.js`,
  ];
  const ledger = `${CTM_DIR}/lib/main-thread-lint-exemptions.json`;
  const actualLedgerContract = JSON.parse(fs.readFileSync(path.join(S.REPO_ROOT, 'tests', 'test-contracts.json'), 'utf8')).contracts
    .find((contract) => contract.inputs.includes(ledger));

  function makeLedgerFixture() {
    const fixture = writeFixture.makeGateFixture();
    t.after(() => fs.rmSync(fixture.fixtureRoot, { recursive: true, force: true }));
    const contractsPath = path.join(fixture.fixtureRoot, 'tests', 'test-contracts.json');
    const contracts = JSON.parse(fs.readFileSync(contractsPath, 'utf8'));
    if (actualLedgerContract) contracts.contracts.push(actualLedgerContract);
    fs.writeFileSync(contractsPath, JSON.stringify(contracts));
    for (const file of ownerTests) {
      const abs = path.join(fixture.fixtureRoot, file);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "require('node:test')('ledger owner', () => {});\n");
    }
    // The ledger path is layout-mapped by the export, so its directory is derived from it, never hardcoded.
    fs.mkdirSync(path.dirname(path.join(fixture.fixtureRoot, ledger)), { recursive: true });
    fs.writeFileSync(path.join(fixture.fixtureRoot, ledger), '{"version":1,"entries":[]}\n');
    S.sh('git', ['add', '-A'], fixture.fixtureRoot, fixture.gitEnv);
    S.sh('git', ['commit', '-q', '-m', 'ledger fixture'], fixture.fixtureRoot, fixture.gitEnv);
    return fixture;
  }

  for (const changes of [
    {
      [ledger]: '{"version":1,"entries":[{"site":"a"}]}\n',
    },
    {
      [`${CTM_DIR}/server.js`]: 'module.exports = { changed: true };\n',
      [ledger]: '{"version":1,"entries":[{"site":"a"}]}\n',
    },
    {
      [ledger]: '{"version":1,"entries":[{"site":"a"}]}\n',
      [`${CTM_DIR}/server.js`]: 'module.exports = { changed: true };\n',
    },
  ]) {
    const { fixtureRoot, gitEnv } = makeLedgerFixture();
    writeFixture.commitChange(fixtureRoot, gitEnv, changes);

    const { buildPlan } = require('../tools/test-plan');
    const plan = buildPlan({ root: fixtureRoot, base: 'HEAD~1', mode: 'snapshot' });
    const selectedOwners = plan.dispositions
      .filter((entry) => entry.disposition === 'run' && ownerTests.includes(entry.file))
      .map((entry) => entry.file)
      .sort();
    assert.deepEqual(selectedOwners, [...ownerTests].sort());
    assert.deepEqual(actualLedgerContract.inputs, [ledger]);
    assert.deepEqual([...actualLedgerContract.tests].sort(), [...ownerTests].sort());
    assert.deepEqual(
      plan.uncertainty.filter((entry) => entry.file === `${CTM_DIR}/lib/main-thread-lint-exemptions.json`),
      [],
      'the declared ledger must not retain an unmapped CTM fallback',
    );
    assert.ok(plan.dispositions.some((entry) => entry.file === `${CTM_DIR}/tests-integration/server.test.js` && entry.disposition === 'run') === (`${CTM_DIR}/server.js` in changes));
    if (!(`${CTM_DIR}/server.js` in changes)) {
      assert.deepEqual(plan.dispositions.filter((entry) => entry.disposition === 'run').map((entry) => entry.file).sort(), [...ownerTests].sort());
    }
    assert.deepEqual(plan.uncertainty, []);
  }

  const { fixtureRoot, gitEnv } = makeLedgerFixture();
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'test-contracts.json'), JSON.stringify({ version: 1, contracts: [
    { id: 'broken-ledger-owner', component: 'ctm', inputs: [`${CTM_DIR}/lib/main-thread-lint-exemptions.json`], tests: [`${CTM_DIR}/tests-integration/missing-owner.test.js`], lane: 'ctm-integration', command: 'fixed runner' },
  ] }));
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'broken ledger contract'], fixtureRoot, gitEnv);
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [ledger]: '{"version":1,"entries":[{"site":"a"}]}\n',
  });
  const { buildPlan } = require('../tools/test-plan');
  assert.throws(() => buildPlan({ root: fixtureRoot, base: 'HEAD~1', mode: 'snapshot' }), /broken-ledger-owner matched .* owns zero discovered runnable tests/);

  const unknown = makeLedgerFixture();
  writeFixture.commitChange(unknown.fixtureRoot, unknown.gitEnv, {
    [ledger]: '{"version":1,"entries":[{"site":"a"}]}\n',
    [`${CTM_DIR}/lib/nearby-unowned.json`]: '{"changed":true}\n',
  });
  const unknownPlan = buildPlan({ root: unknown.fixtureRoot, base: 'HEAD~1', mode: 'snapshot' });
  // An unowned path no longer reaches the repository-wide tail -- it resolves through the
  // declared ownership table (tools/lib-plan-ownership.js) and, in a fixture that declares nothing, names
  // its own component. The conservatism is unchanged (still its own component lane, still no
  // repository-wide broadening); the reason is the one the current planner actually produces.
  assert.ok(unknownPlan.uncertainty.some((entry) => entry.file === `${CTM_DIR}/lib/nearby-unowned.json`
    && entry.reason === 'unowned-path' && entry.fallback === 'component' && entry.component === 'ctm'),
  'a nearby unknown JSON remains conservative independently of the ledger contract');
});
