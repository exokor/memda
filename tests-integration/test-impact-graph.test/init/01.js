'use strict';
const S = require('../state');
const pmkFixture = require('../parts/01-mk-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');



// Git-backed impact-graph
// integration contracts use synthetic fixture trees under os.tmpdir().






{ const __split_t = require('node:child_process'); S.spawnSync = __split_t.spawnSync; S.execFileSync = __split_t.execFileSync; }
{ const __split_t = require('../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../../../tools/test-plan'); S.isObservationalChangeSet = __split_t.isObservationalChangeSet; S.PROJECTS = __split_t.PROJECTS; S.componentFor = __split_t.componentFor; }
{ const __split_t = require('../../../tools/lib-test-env'); S.tierForFile = __split_t.tierForFile; S.fileTimeoutMsFor = __split_t.fileTimeoutMsFor; }
{ const __split_t = require('../../../packages/ctm/bin/test-cli-args'); S.parseCliArgs = __split_t.parseCliArgs; }
S.fixtureProjectDirs = require('../../../tools/lib-repo-layout').projectDirs(path.resolve(S.__dirname, '..')); // fixture paths spelled as THIS tree spells its projects (packages/... in the OSS export)
S.CTM_DIR = S.fixtureProjectDirs.ctm;
S.AGENT_DIR = S.fixtureProjectDirs['memda'];
S.INSTALLER_DIR = S.fixtureProjectDirs['create-memda'];
S.SHARED_DIR = S.fixtureProjectDirs['shared-storage'];
// The tree's OWN bin directory name ('bin' in tools, 'tools' in the OSS export): a fixture that models the
// repository at its root must lay its entry scripts out where the planner's roots look for them.
{ const __split_t = require('../../../packages/shared/repo-root'); S.binDirName = __split_t.binDirName; }
S.BIN_DIR = S.binDirName(S.__dirname);
S.TERMINAL_HELPER_INPUT = `${S.CTM_DIR}/tests/rendering/helpers/terminal-helpers.js`;
S.TERMINAL_HELPER_TESTS = [
  `${S.CTM_DIR}/tests/terminal-marker-buffer-probe.test.js`,
  `${S.CTM_DIR}/tests/rendering/scenarios/codex-durable-final.spec.js`,
  `${S.CTM_DIR}/tests/rendering/scenarios/session-status-typing.spec.js`,
];

test('terminal helper repair requires its exact finite owners and all curated browser files', () => {
  const { applyBrowserRepairPolicy, TERMINAL_HELPER_OWNER, CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  assert.deepEqual(TERMINAL_HELPER_OWNER, { input: S.TERMINAL_HELPER_INPUT, tests: S.TERMINAL_HELPER_TESTS });
  assert.ok(Object.isFrozen(TERMINAL_HELPER_OWNER) && Object.isFrozen(TERMINAL_HELPER_OWNER.tests));
  const other = `${S.CTM_DIR}/tests/rendering/scenarios/other.spec.js`;
  const owned = [...S.TERMINAL_HELPER_TESTS, ...CURATED_FULL_FILE_MEMBERS];
  const rows = [...owned, other].map(file => ({ file, project: file.endsWith('.spec.js') ? 'browser' : 'ctm', disposition: 'not-impacted', reasons: [] }));
  const opts = { inventory: [...owned, other], releaseReady: true, knownComponents: S.PROJECTS.map(project => project.id) };
  const selected = applyBrowserRepairPolicy(rows, [S.TERMINAL_HELPER_INPUT], opts);
  for (const file of owned) assert.equal(selected.find(row => row.file === file).disposition, 'run', file);
  assert.equal(selected.find(row => row.file === other).disposition, 'not-impacted');
  for (const file of owned) {
    assert.throws(() => applyBrowserRepairPolicy(rows, [S.TERMINAL_HELPER_INPUT], { ...opts, inventory: opts.inventory.filter(item => item !== file) }), /owner/, file);
  }
  assert.throws(() => applyBrowserRepairPolicy(rows, [S.TERMINAL_HELPER_INPUT], { ...opts, releaseReady: false }), /release/);
  assert.strictEqual(applyBrowserRepairPolicy(rows, [S.TERMINAL_HELPER_INPUT.replace('terminal-helpers', 'other-helper')], opts), rows);
});

test('terminal helper deferral preserves only explicit positive-depth helper and existing repair causes', () => {
  const { applyBrowserRepairPolicy, DEV_SERVER_OWNER, SERVED_SHELL_OWNER, CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  const html = `${S.CTM_DIR}/public/index.html`;
  const other = `${S.CTM_DIR}/tests/rendering/scenarios/other.spec.js`;
  const reason = { via: S.TERMINAL_HELPER_INPUT, depth: 2 };
  const dev = { via: DEV_SERVER_OWNER.input }; // Existing absent-depth compatibility.
  const shell = { manifest: SERVED_SHELL_OWNER.id, via: html };
  const row = reasons => ({ file: other, project: 'browser', disposition: 'run', reasons });
  const opts = { inventory: [...S.TERMINAL_HELPER_TESTS, ...CURATED_FULL_FILE_MEMBERS, ...DEV_SERVER_OWNER.tests, other], releaseReady: true, knownComponents: S.PROJECTS.map(project => project.id),
    repairContracts: [{ ...SERVED_SHELL_OWNER, repairCoverage: 'full-release-obligation' }], matches: require('../../../tools/test-plan').matches };
  const inputs = [S.TERMINAL_HELPER_INPUT, DEV_SERVER_OWNER.input, html];
  for (const reasons of [[reason], [{ ...reason, depth: 1 }], [Object.assign(Object.create(null), reason)], [reason, dev, shell], [shell, dev, reason]]) {
    const result = applyBrowserRepairPolicy([row(reasons)], inputs, opts)[0];
    assert.equal(result.disposition, 'deferred-full-release');
    assert.equal(result.obligation, 'complete-non-soak-browser-release');
    assert.strictEqual(result.reasons, reasons, 'deferral preserves the original reasons');
  }
  const independent = [null, {}, { via: other }, { via: `${S.CTM_DIR}/public/producer.js`, depth: 1 },
    { via: `${S.CTM_DIR}/tests/rendering/helpers/unrelated.js`, depth: 1 }, { selfDynamic: true },
    { manifest: 'other-owner', via: S.TERMINAL_HELPER_INPUT }, { via: S.TERMINAL_HELPER_INPUT, depth: 1, read: true },
    { ...reason, manifest: SERVED_SHELL_OWNER.id }, { ...reason, unexpected: true }, { via: S.TERMINAL_HELPER_INPUT },
    Object.assign(Object.create({ depth: 1 }), { via: S.TERMINAL_HELPER_INPUT }),
    Object.assign(Object.create({ via: S.TERMINAL_HELPER_INPUT }), { depth: 1 }),
    Object.create({ via: S.TERMINAL_HELPER_INPUT, depth: 1 }),
    Object.assign(Object.create({ read: true }), reason),
    Object.assign(Object.create({ selfDynamic: true }), reason),
    Object.defineProperty({ ...reason }, 'read', { value: true }),
    Object.defineProperty({ ...reason }, 'unexpected', { value: false }),
    Object.defineProperty({ ...reason }, 'via', { value: S.TERMINAL_HELPER_INPUT, enumerable: false }),
    Object.defineProperty({ ...reason }, 'depth', { value: 1, enumerable: false }),
    { ...reason, [Symbol('independent-selection-cause')]: true },
    ...[0, -1, 1.5, Infinity, NaN, '1', null, undefined, Number.MAX_SAFE_INTEGER + 1].map(depth => ({ via: S.TERMINAL_HELPER_INPUT, depth }))];
  for (const cause of independent) {
    for (const reasons of [[reason, cause], [cause, reason]]) assert.equal(applyBrowserRepairPolicy([row(reasons)], inputs, opts)[0].disposition, 'run');
  }
  assert.equal(applyBrowserRepairPolicy([row([])], inputs, opts)[0].disposition, 'run');
  assert.equal(applyBrowserRepairPolicy([row([reason, shell])], [S.TERMINAL_HELPER_INPUT], opts)[0].disposition, 'run', 'unactivated shell reason is independent');
  assert.equal(applyBrowserRepairPolicy([row([reason, dev])], [S.TERMINAL_HELPER_INPUT], opts)[0].disposition, 'run', 'unchanged dev helper is independent');
});

test('terminal helper repair keeps coverage required under browser, broad or unknown uncertainty', () => {
  const { applyBrowserRepairPolicy, CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  const OTHER_COMPONENT = S.componentFor(S.AGENT_DIR); // the agent project's component id ('memda' in tools, 'memda' in the OSS export)
  const rows = [{ file: `${S.CTM_DIR}/tests/rendering/scenarios/other.spec.js`, project: 'browser', disposition: 'run', reasons: [{ via: S.TERMINAL_HELPER_INPUT, depth: 1 }] },
    ...[...S.TERMINAL_HELPER_TESTS, ...CURATED_FULL_FILE_MEMBERS].map(file => ({ file, project: file.endsWith('.spec.js') ? 'browser' : 'ctm', disposition: 'not-impacted', reasons: [] }))];
  const opts = { inventory: [...S.TERMINAL_HELPER_TESTS, ...CURATED_FULL_FILE_MEMBERS], releaseReady: true, knownComponents: S.PROJECTS.map(project => project.id) };
  for (const uncertainty of [[{ fallback: 'broad' }], [{ fallback: 'component', component: 'browser' }], [{ component: 'browser' }], [{ reason: 'unknown' }], [null],
    ...[`${OTHER_COMPONENT}-unsanctioned`, 'unknown', '', 1, true, [], {}, null, undefined].map(component => [{ fallback: 'component', component }])]) {
    const selected = applyBrowserRepairPolicy(rows, [S.TERMINAL_HELPER_INPUT], { ...opts, uncertainty });
    assert.equal(selected[0].disposition, 'run');
    for (const row of selected.slice(1)) assert.equal(row.disposition, 'run', 'uncertainty disables deferral while retaining terminal owners');
  }
  const unrelated = [{ fallback: 'component', component: OTHER_COMPONENT }];
  assert.equal(applyBrowserRepairPolicy(rows, [S.TERMINAL_HELPER_INPUT], { ...opts, uncertainty: unrelated })[0].disposition, 'deferred-full-release');
  for (const knownComponents of [undefined, [], null, OTHER_COMPONENT, {}]) {
    assert.equal(applyBrowserRepairPolicy(rows, [S.TERMINAL_HELPER_INPUT], { ...opts, knownComponents, uncertainty: unrelated })[0].disposition, 'run', 'uncertainty needs known component proof');
  }
});

test('exact dev-server repair ownership preserves every independent selection cause', () => {
  const { applyBrowserRepairPolicy, DEV_SERVER_OWNER } = require('../../../tools/curated-browser-membership');
  const helper = `${S.CTM_DIR}/tests/rendering/helpers/dev-server.js`;
  const production = `${S.CTM_DIR}/public/app.js`;
  const spec = `${S.CTM_DIR}/tests/rendering/scenarios/other.spec.js`;
  const row = (reasons) => ({ file: spec, project: 'browser', disposition: 'run', reasons });
  const opts = { inventory: [...DEV_SERVER_OWNER.tests, spec], releaseReady: true, uncertainty: [] };
  assert.equal(applyBrowserRepairPolicy([row([{ via: helper }])], [helper], opts)[0].disposition, 'deferred-full-release');
  for (const reasons of [[{via:helper},{via:production}], [{via:production},{via:helper}], [{via:helper},{via:spec}], [{via:helper},{selfDynamic:true}], [{via:'mystery-helper.js'}]]) {
    assert.equal(applyBrowserRepairPolicy([row(reasons)], [helper, production], opts)[0].disposition, 'run');
  }
  assert.throws(() => applyBrowserRepairPolicy([row([{via:helper}])], [helper], {...opts, inventory:[spec]}), /owner/);
  assert.throws(() => applyBrowserRepairPolicy([row([{via:helper}])], [helper], {...opts, releaseReady:false}), /release/);
  assert.equal(applyBrowserRepairPolicy([row([{via:helper}])], [helper], {...opts, uncertainty:[{fallback:'broad'}]})[0].disposition, 'run');
});

test('real browser projection retains all uncurated broad obligations', () => {
  const {selectUncuratedBrowserFiles,CURATED_FULL_FILE_MEMBERS}=require('../../../tools/curated-browser-membership');
  const rows=[{file:'unknown.spec.js',project:'browser',disposition:'scheduled-broad-lane'},{file:'incomplete.spec.js',project:'browser',disposition:'not-impacted'},{file:CURATED_FULL_FILE_MEMBERS[0],project:'browser',disposition:'scheduled-broad-lane'}];
  assert.deepEqual(selectUncuratedBrowserFiles(rows,{broad:true}),['unknown.spec.js','incomplete.spec.js']);
  assert.deepEqual(selectUncuratedBrowserFiles(rows),[]);
});

test('unified browser policy validates the exact wildcard and preserves all independent causes in either order', () => {
  const { applyBrowserRepairPolicy, validateRepairCoverage, SERVED_SHELL_OWNER, DEV_SERVER_OWNER, CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  const declaration = { ...SERVED_SHELL_OWNER, repairCoverage: 'full-release-obligation' };
  const html = `${S.CTM_DIR}/public/index.html`;
  const spec = `${S.CTM_DIR}/tests/rendering/scenarios/other.spec.js`;
  const wildcard = { manifest: declaration.id, via: html };
  const helper = { via: DEV_SERVER_OWNER.input };
  const row = reasons => ({ file: spec, project: 'browser', disposition: 'run', reasons });
  const opts = { inventory: [...CURATED_FULL_FILE_MEMBERS, ...DEV_SERVER_OWNER.tests, spec], releaseReady: true, repairContracts: [declaration], matches: require('../../../tools/test-plan').matches };
  const inputs = [html, DEV_SERVER_OWNER.input];
  for (const reasons of [[wildcard], [helper, wildcard], [wildcard, helper],
    [{ ...helper, depth: 1 }, wildcard], [wildcard, { ...helper, depth: 2 }]]) {
    const result = applyBrowserRepairPolicy([row(reasons)], inputs, opts)[0];
    assert.equal(result.disposition, 'deferred-full-release');
    assert.deepEqual(result.reasons, reasons);
  }
  for (const cause of [{ via: spec }, { via: `${S.CTM_DIR}/public/app.js` },
    { manifest: 'other-owner', via: html }, { selfDynamic: true }, { fallback: 'broad' },
    { manifest: declaration.id }, null, { via: DEV_SERVER_OWNER.input, unexpected: true },
    { ...helper, depth: 0 }, { ...helper, depth: 1.5 }, { ...helper, depth: Infinity }, { ...helper, depth: '1' }]) {
    for (const reasons of [[wildcard, cause], [cause, wildcard]]) {
      assert.equal(applyBrowserRepairPolicy([row(reasons)], inputs, opts)[0].disposition, 'run');
    }
  }
  for (const uncertainty of [[{ fallback: 'broad' }], [{ component: 'browser' }], [{ reason: 'unknown' }], [null]]) {
    assert.equal(applyBrowserRepairPolicy([row([wildcard])], inputs, { ...opts, uncertainty })[0].disposition, 'run');
  }
  assert.throws(() => applyBrowserRepairPolicy([row([wildcard])], inputs, { ...opts, inventory: [spec] }), /owner/);
  assert.throws(() => applyBrowserRepairPolicy([row([wildcard])], inputs, { ...opts, releaseReady: false }), /release/);
  assert.equal(validateRepairCoverage({ ...SERVED_SHELL_OWNER }), false);
  for (const mutation of [{ repairCoverage: null }, { repairCoverage: 'repair' }, { id: 'renamed' },
    { component: 'other' }, { lane: 'root' }, { inputs: [...declaration.inputs, '**'] },
    { tests: ['**'] }, { command: 'other command' }]) {
    assert.throws(() => validateRepairCoverage({ ...declaration, ...mutation }), /repairCoverage/);
  }
});

test('execution plan consumer validates plan authority and projects stable project selections', async (t) => {
  const { loadExecutionPlan, plannedTestsForProject, mergePlannedTests, requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  const root = fs.mkdtempSync(path.join(S.tempRoot, 'execution-plan-consumer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  const writePlan = (value) => {
    const file = path.join(root, `plan-${sequence++}.json`);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const row = (file, project, disposition = 'run', obligation) => ({
    file, project, disposition, ...(obligation === undefined ? {} : { obligation }),
  });
  const emptyPlan = { version: 1, changes: [], dispositions: [], uncertainty: [] };

  await t.test('load accepts null, empty inventory and all matching project/path pairs', () => {
    assert.equal(loadExecutionPlan(undefined), null);
    assert.equal(loadExecutionPlan(null), null);
    const projectRows = [
      row('tests-integration/root.test.js', 'root'),
      row('packages/shared/tests/shared.test.js', 'shared-storage'),
      row(`${S.CTM_DIR}/tests/ctm.test.js`, 'ctm'),
      row(`${S.AGENT_DIR}/tests/memda.test.js`, 'memda'),
      row(`${S.INSTALLER_DIR}/tests/plan-fixture.test.js`, 'create-memda'),
      row(`${S.CTM_DIR}/tests/rendering/sample.spec.js`, 'browser'),
    ];
    const plan = loadExecutionPlan(writePlan({
      ...emptyPlan,
      dispositions: projectRows,
      uncertainty: [{ file: `${S.CTM_DIR}/tests/rendering/helpers/owner.js`, reason: 'component-owner', fallback: 'component', component: 'browser' }],
    }));
    assert.equal(plan.version, 1);
    assert.deepEqual(plan.dispositions, projectRows);
    assert.deepEqual(loadExecutionPlan(writePlan(emptyPlan)).dispositions, []);
  });

  await t.test('load rejects missing, unreadable, malformed and structurally unsafe plans', () => {
    assert.throws(() => loadExecutionPlan(42));
    assert.throws(() => loadExecutionPlan(''));
    assert.throws(() => loadExecutionPlan(path.join(root, 'missing.json')));
    assert.throws(() => loadExecutionPlan(writePlan('{not json')));

    const invalidPlans = [
      { ...emptyPlan, version: 2 },
      { ...emptyPlan, changes: null },
      { ...emptyPlan, dispositions: null },
      { ...emptyPlan, uncertainty: null },
      { ...emptyPlan, dispositions: [row('/absolute.test.js', 'ctm')] },
      ...['', 'a//b.test.js', 'a/./b.test.js', 'a/../b.test.js', 'a\\b.test.js', 'C:/absolute.test.js', 'bad\0path.test.js']
        .map((file) => ({ ...emptyPlan, dispositions: [row(file, 'root')] })),
      { ...emptyPlan, dispositions: [row(`${S.AGENT_DIR}/tests/x.test.js`, 'ctm')] },
      { ...emptyPlan, dispositions: [row(`${S.CTM_DIR}/tests/x.test.js`, 'unknown')] },
      { ...emptyPlan, dispositions: [row(`${S.CTM_DIR}/tests/x.test.js`, 'ctm', 'deleted')] },
      { ...emptyPlan, dispositions: [row(`${S.CTM_DIR}/tests/x.test.js`, 'ctm'), row(`${S.CTM_DIR}/tests/x.test.js`, 'ctm')] },
      { ...emptyPlan, uncertainty: [{ fallback: 'component', component: 'unknown' }] },
    ];
    for (const invalid of invalidPlans) assert.throws(() => loadExecutionPlan(writePlan(invalid)));
  });

  await t.test('project projection keeps only exact discovered owners and component fallback', () => {
    const allTests = [
      'tests/b.test.js', 'tests/a.test.js', 'tests/unit-c.test.js',
      'tests-integration/integration.test.js', 'tests-e2e/e2e.test.js',
      'tests/not-impacted.test.js', 'tests/scheduled.test.js',
    ];
    const dispositions = [
      row(`${S.CTM_DIR}/tests/b.test.js`, 'ctm'),
      row(`${S.CTM_DIR}/tests/a.test.js`, 'ctm'),
      row(`${S.CTM_DIR}/tests/unit-c.test.js`, 'ctm', 'not-impacted'),
      row(`${S.CTM_DIR}/tests-integration/integration.test.js`, 'ctm'),
      row(`${S.CTM_DIR}/tests-e2e/e2e.test.js`, 'ctm'),
      row(`${S.CTM_DIR}/tests/not-impacted.test.js`, 'ctm', 'not-impacted'),
      row(`${S.CTM_DIR}/tests/scheduled.test.js`, 'ctm', 'scheduled-broad-lane'),
      row(`${S.AGENT_DIR}/tests/foreign.test.js`, 'memda'),
      row(`${S.AGENT_DIR}/tests/scheduled.test.js`, 'memda', 'scheduled-broad-lane'),
      row(`${S.CTM_DIR}/tests/rendering/foreign.spec.js`, 'browser'),
      row(`${S.CTM_DIR}/tests/rendering/deferred.spec.js`, 'browser', 'deferred-full-release', 'complete-non-soak-browser-release'),
    ];
    const plan = { ...emptyPlan, dispositions, uncertainty: [{ fallback: 'broad' }] };
    assert.deepEqual(plannedTestsForProject(plan, { project: 'ctm', projectDir: 'packages/ctm', allTests }), [
      'tests/b.test.js', 'tests/a.test.js', 'tests-integration/integration.test.js', 'tests-e2e/e2e.test.js', 'tests/scheduled.test.js',
    ]);
    const shellClassOnly = { ...plan, dispositions: dispositions.filter((item) => item.disposition === 'not-impacted'), uncertainty: [] };
    assert.deepEqual(plannedTestsForProject(shellClassOnly, { project: 'ctm', projectDir: 'packages/ctm', allTests }), [],
      'shell class widening alone does not synthesize planned rows or expand an unrelated project inventory');
    assert.deepEqual(plannedTestsForProject(null, { project: 'ctm', projectDir: 'packages/ctm', allTests }), []);
    assert.deepEqual(plannedTestsForProject({ ...plan, dispositions: dispositions.filter((item) => item.project === 'ctm') }, {
      project: 'memda', projectDir: 'packages/agent', allTests: [],
    }), []);
    assert.throws(() => plannedTestsForProject(plan, { project: 'browser', projectDir: 'packages/ctm', allTests }));
    assert.throws(() => plannedTestsForProject(plan, { project: 'ctm', projectDir: 'packages/agent', allTests }));
    assert.throws(() => plannedTestsForProject({ ...emptyPlan, dispositions: [row(`${S.CTM_DIR}/tests-integration/missing.test.js`, 'ctm')] }, {
      project: 'ctm', projectDir: 'packages/ctm', allTests: ['tests/missing.test.js'],
    }), (error) => error instanceof Error,
    'a required plan owner must match a discovered path exactly, not by basename');

    const fallback = { ...plan, uncertainty: [{ file: `${S.CTM_DIR}/server.js`, reason: 'unmapped', fallback: 'component', component: 'ctm' }] };
    assert.deepEqual(plannedTestsForProject(fallback, { project: 'ctm', projectDir: 'packages/ctm', allTests }), [
      'tests/b.test.js', 'tests/a.test.js', 'tests/unit-c.test.js',
      'tests-integration/integration.test.js', 'tests-e2e/e2e.test.js',
      'tests/not-impacted.test.js', 'tests/scheduled.test.js',
    ]);
    const required = requiredPlanFiles(fallback)
      .filter((file) => file.startsWith(`${S.CTM_DIR}/`))
      .map((file) => file.slice(`${S.CTM_DIR}/`.length));
    assert.deepEqual(plannedTestsForProject(fallback, { project: 'ctm', projectDir: 'packages/ctm', allTests }), required,
      'project projection must share the required-row predicate');
  });

  await t.test('required files cover all Node projects, planner-wide scheduled rows and component fallback', () => {
    const plan = {
      ...emptyPlan,
      dispositions: [
        row(`${S.CTM_DIR}/tests/run.test.js`, 'ctm'),
        row(`${S.CTM_DIR}/tests/scheduled.test.js`, 'ctm', 'scheduled-broad-lane'),
        row(`${S.CTM_DIR}/tests/not-impacted.test.js`, 'ctm', 'not-impacted'),
        row('tests-integration/root.test.js', 'root'),
        row('tests/not-impacted.test.js', 'root', 'not-impacted'),
        row('packages/shared/storage/tests/store.test.js', 'shared-storage', 'scheduled-broad-lane'),
        row(`${S.AGENT_DIR}/tests/run.test.js`, 'memda'),
        row(`${S.AGENT_DIR}/tests/scheduled.test.js`, 'memda', 'scheduled-broad-lane'),
        row(`${S.AGENT_DIR}/tests/not-impacted.test.js`, 'memda', 'not-impacted'),
        row(`${S.INSTALLER_DIR}/tests/plan-fixture.test.js`, 'create-memda', 'scheduled-broad-lane'),
        row(`${S.CTM_DIR}/tests/rendering/visual.spec.js`, 'browser'),
        row(`${S.CTM_DIR}/tests/rendering/deferred.spec.js`, 'browser', 'deferred-full-release', 'complete-non-soak-browser-release'),
      ],
      uncertainty: [
        { file: `${S.AGENT_DIR}/lib/changed.js`, reason: 'component-owner', fallback: 'component', component: 'memda' },
        { file: `${S.CTM_DIR}/tests/rendering/helpers/owned.js`, reason: 'browser-helper', fallback: 'component', component: 'browser' },
        { reason: 'planner broad selection', fallback: 'broad' },
      ],
    };
    assert.deepEqual(requiredPlanFiles(null), []);
    assert.deepEqual(requiredPlanFiles(plan), [
      `${S.CTM_DIR}/tests/run.test.js`,
      `${S.CTM_DIR}/tests/scheduled.test.js`,
      'tests-integration/root.test.js',
      'packages/shared/storage/tests/store.test.js',
      `${S.AGENT_DIR}/tests/run.test.js`,
      `${S.AGENT_DIR}/tests/scheduled.test.js`,
      `${S.AGENT_DIR}/tests/not-impacted.test.js`,
      `${S.INSTALLER_DIR}/tests/plan-fixture.test.js`,
    ]);
  });

  await t.test('merge preserves stable legacy extras and partitions only tests/ in commit mode', () => {
    const legacyFiles = ['tests/a.test.js', 'tests/legacy.test.js', 'tests-integration/legacy.test.js', 'tests-e2e/legacy.test.js'];
    const plannedFiles = ['tests/a.test.js', 'tests/planned-unit.test.js', 'tests-integration/planned.test.js', 'tests-e2e/planned.test.js'];
    const merged = [
      'tests/a.test.js', 'tests/legacy.test.js', 'tests-integration/legacy.test.js', 'tests-e2e/legacy.test.js',
      'tests/planned-unit.test.js', 'tests-integration/planned.test.js', 'tests-e2e/planned.test.js',
    ];
    assert.deepEqual(mergePlannedTests({ legacyFiles, plannedFiles }), { selected: merged, unitCovered: [] });
    assert.deepEqual(mergePlannedTests({ legacyFiles, plannedFiles, commitMode: true }), {
      selected: ['tests-integration/legacy.test.js', 'tests-e2e/legacy.test.js', 'tests-integration/planned.test.js', 'tests-e2e/planned.test.js'],
      unitCovered: ['tests/a.test.js', 'tests/legacy.test.js', 'tests/planned-unit.test.js'],
    });
  });
});

test('execution plan consumer refuses Node release deferrals', (t) => {
  const { loadExecutionPlan, requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  const root = fs.mkdtempSync(path.join(S.tempRoot, 'execution-plan-deferral-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const emptyPlan = { version: 1, changes: [], dispositions: [], uncertainty: [] };
  const row = (file, project, disposition, obligation) => ({ file, project, disposition, obligation });
  let sequence = 0;
  const load = (plan) => {
    const file = path.join(root, `plan-${sequence++}.json`);
    fs.writeFileSync(file, JSON.stringify(plan));
    return loadExecutionPlan(file);
  };
  const nodeDeferredRows = [
    row('tests-integration/root.test.js', 'root', 'deferred-full-release', 'complete-non-soak-browser-release'),
    row('packages/shared/tests/shared.test.js', 'shared-storage', 'deferred-full-release', 'complete-non-soak-browser-release'),
    row(`${S.CTM_DIR}/tests/ctm.test.js`, 'ctm', 'deferred-full-release', 'complete-non-soak-browser-release'),
    row(`${S.AGENT_DIR}/tests/memda.test.js`, 'memda', 'deferred-full-release', 'complete-non-soak-browser-release'),
    row(`${S.INSTALLER_DIR}/tests/plan-fixture.test.js`, 'create-memda', 'deferred-full-release', 'complete-non-soak-browser-release'),
  ];
  for (const deferred of nodeDeferredRows) {
    const plan = { ...emptyPlan, dispositions: [deferred] };
    assert.throws(() => load(plan), /defer|obligation|invalid/i, deferred.project);
    assert.throws(() => requiredPlanFiles(plan), /defer|obligation|invalid/i, `requiredPlanFiles: ${deferred.project}`);
  }

  const nodeRun = { ...emptyPlan, dispositions: [row(`${S.CTM_DIR}/tests/ctm.test.js`, 'ctm', 'run')] };
  assert.equal(load(nodeRun).dispositions[0].disposition, 'run');
  assert.deepEqual(requiredPlanFiles(nodeRun), [`${S.CTM_DIR}/tests/ctm.test.js`]);

  const browserDeferred = {
    ...emptyPlan,
    dispositions: [row(`${S.CTM_DIR}/tests/rendering/deferred.spec.js`, 'browser', 'deferred-full-release', 'complete-non-soak-browser-release')],
  };
  assert.equal(load(browserDeferred).dispositions[0].obligation, 'complete-non-soak-browser-release');
  assert.deepEqual(requiredPlanFiles(browserDeferred), [], 'the valid browser release deferral is excluded from Node requirements');
  for (const obligation of [undefined, 'unknown-obligation']) {
    const invalidBrowser = {
      ...emptyPlan,
      dispositions: [row(`${S.CTM_DIR}/tests/rendering/deferred.spec.js`, 'browser', 'deferred-full-release', obligation)],
    };
    assert.throws(() => load(invalidBrowser), /defer|obligation|invalid/i);
    assert.throws(() => requiredPlanFiles(invalidBrowser), /defer|obligation|invalid/i);
  }
});

test('execution plan consumer rejects malformed CTM plan arguments', () => {
  assert.equal(S.parseCliArgs(['--plan', '/tmp/execution-plan.json']).plan, '/tmp/execution-plan.json');
  assert.equal(S.parseCliArgs(['--plan=/tmp/execution-plan.json']).plan, '/tmp/execution-plan.json');
  for (const argv of [['--plan'], ['--plan', ''], ['--plan', '--changed'], ['--plan=']]) {
    assert.throws(() => S.parseCliArgs(argv), (error) => error instanceof Error,
      `invalid plan argument form: ${argv.join(' ')}`);
  }
});

test('execution plan consumer Memda CLI unions owners and forwards the plan', (t) => {
  const fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(S.tempRoot, 'memda-plan-cli-')));
  const repo = path.join(fixtureRoot, 'repo');
  const memdaRoot = path.join(repo, S.AGENT_DIR);
  const capturePath = path.join(fixtureRoot, 'run-hermetic-argv.json');
  fs.mkdirSync(repo, { recursive: true });
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

  const git = (args) => S.execFileSync('git', args, { cwd: repo, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  const emptyHooks = path.join(fixtureRoot, 'empty-hooks');
  fs.mkdirSync(emptyHooks);
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Plan Consumer Test']);
  git(['config', 'user.email', 'plan-consumer@example.test']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.hooksPath', emptyHooks]);

  fs.symlinkSync(path.resolve(S.__dirname, '..', S.BIN_DIR), path.join(repo, S.BIN_DIR), 'dir');
  // The copied packages/agent/tests/run-changed.js requires '../../shared/repo-root.js', so the fixture repo must carry the shared project dir like its sibling linkDir below does.
  // The shared project dir is one segment in tools (`packages/shared/`) but two in the OSS export (`packages/shared/`), so its parent may not exist yet -- the mkdir loop below is too late for `repo/packages`.
  fs.mkdirSync(path.dirname(path.join(repo, S.SHARED_DIR)), { recursive: true });
  fs.symlinkSync(path.resolve(S.__dirname, '..', S.SHARED_DIR), path.join(repo, S.SHARED_DIR), 'dir');
  assert.ok(fs.lstatSync(path.join(repo, S.SHARED_DIR)).isSymbolicLink(), 'the fixture repo carries the shared project dir symmetrically in every layout');
  // The copied runner is a transform of packages/agent/tests/run-changed.js: tools resolves packages/shared/repo-root.js
  // RELATIVELY (through the symlink above), but the OSS export keeps that cross-package edge as the package
  // name (`@memda/shared/repo-root.js`, routing.json keepRelativeRequires), which resolves only through a
  // node_modules dir. Put it at the fixture ROOT (outside `repo`) so the walk-up from repo/<agent>/tests
  // finds it without adding a node_modules entry to the fixture repo's Git index.
  const sourceRoot = path.resolve(S.__dirname, '..');
  if (fs.existsSync(path.join(sourceRoot, 'node_modules'))) {
    fs.symlinkSync(path.join(sourceRoot, 'node_modules'), path.join(fixtureRoot, 'node_modules'), 'dir');
  }
  for (const relative of [`${S.AGENT_DIR}/tests`, `${S.AGENT_DIR}/tests-integration`, `${S.AGENT_DIR}/tests-e2e`]) {
    fs.mkdirSync(path.join(repo, relative), { recursive: true });
  }
  fs.writeFileSync(path.join(memdaRoot, 'tests', 'test-groups.json'), JSON.stringify({ groups: {} }));

  const runnerSource = path.resolve(S.__dirname, '..', 'packages', 'agent', 'tests', 'run-changed.js');
  const copiedRunner = path.join(memdaRoot, 'tests', 'run-changed.js');
  fs.copyFileSync(runnerSource, copiedRunner);
  const hermeticStub = path.join(memdaRoot, 'tests', 'run-hermetic.js');
  fs.writeFileSync(hermeticStub, [
    "'use strict';",
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(process.argv.slice(2)));`,
    '',
  ].join('\n'));

  const legacyPath = path.join(memdaRoot, 'tests-integration', 'legacy.test.js');
  const declaredPath = path.join(memdaRoot, 'tests-e2e', 'declared.test.js');
  const unitPath = path.join(memdaRoot, 'tests', 'unit.test.js');
  fs.writeFileSync(legacyPath, "const test = require('node:test'); test('legacy baseline', () => {});\n");
  fs.writeFileSync(declaredPath, "const test = require('node:test'); test('plan-owned e2e', () => {});\n");
  fs.writeFileSync(unitPath, "const test = require('node:test'); test('plan-owned unit', () => {});\n");
  git(['add', '.']);
  git(['commit', '-qm', 'mini Memda baseline']);

  fs.writeFileSync(legacyPath, "const test = require('node:test'); test('legacy changed', () => {});\n");
  const planPath = path.join(fixtureRoot, 'execution-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    version: 1,
    changes: [{ status: 'M', from: `${S.AGENT_DIR}/tests-integration/legacy.test.js`, to: `${S.AGENT_DIR}/tests-integration/legacy.test.js` }],
    dispositions: [
      { file: `${S.AGENT_DIR}/tests-integration/legacy.test.js`, project: 'memda', disposition: 'run' },
      { file: `${S.AGENT_DIR}/tests-e2e/declared.test.js`, project: 'memda', disposition: 'run' },
      { file: `${S.AGENT_DIR}/tests/unit.test.js`, project: 'memda', disposition: 'run' },
    ],
    uncertainty: [],
  }));

  const testImpactGraph = require('../../../tools/test-impact-graph');
  const { CHANGED_RUNNER_GRAPH_ROOTS } = require('../../../packages/agent/tests/run-changed');
  const cachePath = testImpactGraph.defaultCachePath(repo, CHANGED_RUNNER_GRAPH_ROOTS);
  t.after(() => fs.rmSync(cachePath, { force: true }));
  const childEnv = S.sanitizedGitEnv();
  delete childEnv.NODE_TEST_CONTEXT;
  childEnv.PATH = [path.dirname(process.execPath), childEnv.PATH || ''].filter(Boolean).join(path.delimiter);
  const invoke = (args, cwd = memdaRoot) => {
    const result = S.spawnSync(process.execPath, [copiedRunner, ...args], {
      cwd,
      env: childEnv,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
    return JSON.parse(fs.readFileSync(capturePath, 'utf8'));
  };

  assert.deepEqual(invoke(['HEAD', '--commit-mode', '--no-cache']), [
    'tests-integration/legacy.test.js', '--no-cache',
  ], 'without a plan, standalone changed selection remains legacy-only');
  assert.deepEqual(invoke(['HEAD', '--commit-mode', '--plan', planPath, '--no-cache']), [
    'tests-integration/legacy.test.js', 'tests-e2e/declared.test.js', '--plan', planPath, '--no-cache',
  ], 'the plan adds its e2e owner while commit-mode unit coverage stays with the unit lane');
  const relativePlanPath = path.relative(repo, planPath);
  assert.deepEqual(invoke(['HEAD', '--commit-mode', '--plan', relativePlanPath, '--no-cache'], repo), [
    'tests-integration/legacy.test.js', 'tests-e2e/declared.test.js', '--plan', planPath, '--no-cache',
  ], 'a relative plan is resolved from the caller cwd and forwarded with that same absolute identity');
});

test('gate project transport: copied CTM and Memda runners publish real producer evidence', (t) => {
  const coverage = require('../../../tools/test-gate-coverage');
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(S.tempRoot, 'gate-project-transport-')));
  const repo = path.join(repoRoot, 'repo');
  const ctmRoot = path.join(repo, S.CTM_DIR);
  const memdaRoot = path.join(repo, S.AGENT_DIR);
  const gateRoot = path.join(repoRoot, 'gate');
  const counters = path.join(repoRoot, 'counters');
  const emptyHooks = path.join(repoRoot, 'empty-hooks');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(gateRoot, { mode: 0o700 });
  fs.mkdirSync(counters);
  fs.mkdirSync(emptyHooks);
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const sourceRoot = path.resolve(S.__dirname, '..');
  const sourceBin = path.join(sourceRoot, S.BIN_DIR);
  const git = (args) => S.execFileSync('git', args, { cwd: repo, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Gate Transport Fixture']);
  git(['config', 'user.email', 'gate-transport@example.test']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.hooksPath', emptyHooks]);

  const mkdir = (relative) => fs.mkdirSync(path.join(repo, relative), { recursive: true });
  const linkDir = (source, destination) => fs.symlinkSync(source, destination, 'dir');
  mkdir(`${S.CTM_DIR}/bin`);
  linkDir(sourceBin, path.join(repo, S.BIN_DIR));
  linkDir(path.join(sourceRoot, S.SHARED_DIR), path.join(repo, S.SHARED_DIR));
  // The scripts' shared helpers: a root `tools/lib/` in the tools tree, but INSIDE the script directory in the
  // oss export (`tools/lib/`, already linked above), so a root `tools/lib/` is linked only where one exists.
  const rootLibDir = 'lib';
  const sourceLib = path.join(sourceRoot, rootLibDir);
  if (fs.existsSync(sourceLib)) linkDir(sourceLib, path.join(repo, rootLibDir));
  for (const project of [S.CTM_DIR, S.AGENT_DIR]) {
    for (const tier of ['tests', 'tests-integration', 'tests-e2e', 'tests-slow']) mkdir(`${project}/${tier}`);
    fs.writeFileSync(path.join(repo, project, 'package.json'), fs.readFileSync(path.join(sourceRoot, project, 'package.json')));
    fs.writeFileSync(path.join(repo, project, 'tests', 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
    fs.writeFileSync(path.join(repo, project, 'tests', 'quarantine.json'), JSON.stringify({ entries: [] }));
    linkDir(path.join(sourceRoot, project, 'node_modules'), path.join(repo, project, 'node_modules'));
  }
  // The repository-root node_modules too: an npm-workspace tree (the OSS export) hoists every
  // project's dependencies there and keeps little or nothing under `<project>/node_modules`, so the
  // copied runners' dependency preflight (`require.resolve(dep, { paths: [<project>] })`, which walks
  // up) would find better-sqlite3 / node-pty only through it. A per-project tree resolves its own
  // node_modules first, so the extra link changes nothing there.
  if (fs.existsSync(path.join(sourceRoot, 'node_modules'))) linkDir(path.join(sourceRoot, 'node_modules'), path.join(repo, 'node_modules'));
  fs.writeFileSync(path.join(repo, 'package.json'), fs.readFileSync(path.join(sourceRoot, 'package.json')));
  fs.writeFileSync(path.join(repo, '.node-version'), fs.readFileSync(path.join(sourceRoot, '.node-version')));
  linkDir(path.join(sourceRoot, 'packages', 'ctm', 'lib'), path.join(ctmRoot, 'lib'));
  for (const relative of [
    `${S.CTM_DIR}/tests/helpers`,
    `${S.AGENT_DIR}/tests`,
  ]) mkdir(relative);

  const copy = (from, to) => fs.copyFileSync(path.join(sourceRoot, from), path.join(repo, to));
  // run-test-suite.js requires ./run-first-file at LOAD time: a narrow tree that copies
  // the runner alone must carry its load-time sibling, else the run dies with MODULE_NOT_FOUND.
  // The CTM runner's `--changed` branch, which requires ./lib/changed-shards.js; the
  // module's own repo-root `../../../tools...` requires resolve through the repo-root tools/ symlink
  // above, so only the CTM-bin-local file (under its bin/lib/ subdirectory) must ride along.
  mkdir(`${S.CTM_DIR}/bin/lib`);
  for (const file of ['bin/run-test-suite.js', 'bin/run-first-file.js', 'bin/test-cli-args.js', 'bin/lib/changed-shards.js']) {
    copy(`packages/ctm/${file}`, `packages/ctm/${file}`);
  }
  copy(`${S.CTM_DIR}/tests/env-guard.js`, `${S.CTM_DIR}/tests/env-guard.js`);
  copy(`${S.CTM_DIR}/tests/helpers/reap-stuck-spawn-helpers.js`, `${S.CTM_DIR}/tests/helpers/reap-stuck-spawn-helpers.js`);
  for (const file of ['run-changed.js', 'run-hermetic.js', 'run-hermetic-lib.js']) {
    copy(`packages/agent/tests/${file}`, `packages/agent/tests/${file}`);
  }
  fs.writeFileSync(path.join(repo, '.gitignore'), [
    `${S.CTM_DIR}/tests/.results/`, `${S.CTM_DIR}/tests/.timings.json`,
    `${S.CTM_DIR}/tests/.streaks.json`, `${S.CTM_DIR}/tests/.flaky-ledger.jsonl`,
    `${S.AGENT_DIR}/tests/.results/`, `${S.AGENT_DIR}/tests/.timings.json`, `${S.AGENT_DIR}/tests/.streaks.json`,
    `${S.AGENT_DIR}/tests/.flaky-ledger.jsonl`,
  ].join('\n') + '\n');
  mkdir('tests');
  fs.writeFileSync(path.join(repo, 'tests', 'dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));

  const counterBody = (name) => [
    "'use strict';",
    "const fs = require('node:fs');",
    `const file = ${JSON.stringify(path.join(counters, name))};`,
    "fs.appendFileSync(file, 'x');",
    "require('node:test')('fixture body', () => {});",
    '',
  ].join('\n');
  const ctmFile = `${S.CTM_DIR}/tests-integration/ctm-owner.test.js`;
  const memdaFile = `${S.AGENT_DIR}/tests-integration/memda-owner.test.js`;
  const ctmUnitFile = `${S.CTM_DIR}/tests/ctm-unit-owner.test.js`;
  const memdaUnitFile = `${S.AGENT_DIR}/tests/transport-unit-owner.test.js`;
  fs.writeFileSync(path.join(repo, ctmFile), counterBody('ctm'));
  fs.writeFileSync(path.join(repo, memdaFile), counterBody('memda'));
  fs.writeFileSync(path.join(repo, ctmUnitFile), counterBody('ctm-unit'));
  fs.writeFileSync(path.join(repo, memdaUnitFile), counterBody('memda-unit'));
  git(['add', '.']);
  git(['commit', '-qm', 'tiny project CLI fixture']);
  const tree = git(['rev-parse', 'HEAD^{tree}']).toString('utf8').trim();
  const planPath = path.join(repoRoot, 'execution-plan.json');
  const plan = {
    version: 1,
    changes: [{ status: 'M', from: ctmFile, to: ctmFile }],
    dispositions: [
      { file: ctmFile, project: 'ctm', disposition: 'run' },
      { file: ctmUnitFile, project: 'ctm', disposition: 'run' },
      { file: memdaFile, project: 'memda', disposition: 'run' },
      { file: memdaUnitFile, project: 'memda', disposition: 'run' },
    ],
    uncertainty: [],
  };
  fs.writeFileSync(planPath, JSON.stringify(plan));
  const request = (name, phase, boundPlanPath = planPath) => {
    const directory = path.join(gateRoot, name);
    coverage.prepareGateInvocation(directory, { phase, repoRoot: repo, tree, planPath: boundPlanPath });
    return directory;
  };
  const env = S.sanitizedGitEnv();
  delete env.NODE_TEST_CONTEXT;
  env.PATH = [path.dirname(process.execPath), env.PATH || ''].filter(Boolean).join(path.delimiter);
  env.MEMDA_HERMETIC_FAKE_HOME = '1';
  env.CTM_TEST_CONCURRENCY = '1';
  env.MEMDA_TEST_CONCURRENCY = '1';
  // A private broker world: the copied runners admit against this
  // fixture's own slot directory, never the host's -- on a loaded host the Memda routes
  // (run-hermetic/run-changed take no --no-broker here) expired admission and exited 3 --
  // and never enrol as delegates of the outer runner's process registry, whose links to
  // their since-deleted tmp registries read as an UNKNOWN descendant closure.
  for (const key of ['CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_PROTOCOL_VERSION', 'CTM_TEST_SLOT_RESERVATION', 'CTM_TEST_PARENT_PROCESS_REGISTRY']) delete env[key];
  env.CTM_TEST_BROKER_DIR = path.join(repoRoot, 'broker');
  const run = (entry, args, cwd, extraEnv = {}) => {
    const result = S.spawnSync(process.execPath, [entry, ...args], {
      cwd, env: { ...env, ...extraEnv }, encoding: 'utf8',
    });
    assert.equal(result.error, undefined, `spawn must succeed: ${result.error?.message || ''}`);
    assert.equal(result.signal, null, 'runner must exit normally, not by signal');
    assert.ok(Number.isSafeInteger(result.status), `runner must report a numeric exit status: ${result.status}`);
    return { status: result.status, signal: result.signal, output: `${result.stdout || ''}\n${result.stderr || ''}`.slice(-12000) };
  };
  const assertSuccessful = (result, label) => assert.equal(result.status, 0, `${label}: ${result.output}`);
  const assertCounters = (expected, label) => {
    for (const [name, count] of Object.entries(expected)) {
      assert.equal(fs.readFileSync(path.join(counters, name), 'utf8'), 'x'.repeat(count), `${label}: ${name} body count`);
    }
  };

  const ctmStandalone = run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    ctmFile.slice(`${S.CTM_DIR}/`.length), '--no-cache', '--no-broker',
  ], ctmRoot);
  assertSuccessful(ctmStandalone, 'CTM standalone explicit-file baseline without gate transport');
  assert.equal(fs.readFileSync(path.join(counters, 'ctm'), 'utf8'), 'x');

  const ctmInvocation = request('ctm-default', 'unit');
  const ctm = run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    '--plan', planPath, '--gate-invocation', ctmInvocation, '--no-cache', '--no-broker',
  ], ctmRoot);
  assertSuccessful(ctm, 'CTM default runner route');
  const ctmReceipt = coverage.collectGateCoverage({ invocationDirs: [ctmInvocation], repoRoot: repo, tree, planPath });
  assert.deepEqual(ctmReceipt.coveredFiles.sort(), [ctmFile, ctmUnitFile].sort());
  assert.equal(fs.readFileSync(path.join(counters, 'ctm'), 'utf8'), 'xx');
  assert.equal(fs.readFileSync(path.join(counters, 'ctm-unit'), 'utf8'), 'x');

  const ctmChangedInvocation = request('ctm-changed', 'changed');
  fs.writeFileSync(path.join(repo, ctmFile), `${counterBody('ctm')}\n// changed input\n`);
  assertSuccessful(run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    '--changed', '--base', 'HEAD', '--commit-mode', '--plan', planPath, '--gate-invocation', ctmChangedInvocation, '--no-cache', '--no-broker',
  ], ctmRoot), 'CTM changed route');
  assert.deepEqual(coverage.collectGateCoverage({ invocationDirs: [ctmChangedInvocation], repoRoot: repo, tree, planPath }).coveredFiles, [ctmFile]);
  assert.equal(fs.readFileSync(path.join(counters, 'ctm-unit'), 'utf8'), 'x', 'commit-mode changed routing leaves the earlier unit partition untouched');

  const ctmTierInvocation = request('ctm-tier', 'unit');
  assertSuccessful(run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    '--tier', 'integration', '--plan', planPath, '--gate-invocation', ctmTierInvocation, '--no-cache', '--no-broker',
  ], ctmRoot), 'CTM tier route');
  assert.deepEqual(coverage.collectGateCoverage({ invocationDirs: [ctmTierInvocation], repoRoot: repo, tree, planPath }).coveredFiles, [ctmFile]);

  const ctmExplicitInvocation = request('ctm-explicit', 'integration');
  assertSuccessful(run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    ctmFile.slice(`${S.CTM_DIR}/`.length), '--plan', path.relative(repoRoot, planPath),
    '--gate-invocation', path.relative(repoRoot, ctmExplicitInvocation), '--no-cache', '--no-broker',
  ], repoRoot), 'CTM explicit-file route with caller-relative transport paths');
  assert.deepEqual(coverage.collectGateCoverage({ invocationDirs: [ctmExplicitInvocation], repoRoot: repo, tree, planPath }).coveredFiles, [ctmFile]);

  const ctmUnitInvocation = request('ctm-unit-tier', 'unit');
  assertSuccessful(run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    '--tier', 'unit', '--plan', planPath, '--gate-invocation', ctmUnitInvocation, '--no-cache', '--no-broker',
  ], ctmRoot), 'CTM unit-tier route');
  assert.deepEqual(coverage.collectGateCoverage({ invocationDirs: [ctmUnitInvocation], repoRoot: repo, tree, planPath }).coveredFiles, [ctmUnitFile]);

  const memdaStandalone = run(path.join(memdaRoot, 'tests', 'run-hermetic.js'), [
    memdaFile.slice(`${S.AGENT_DIR}/`.length), '--no-cache',
  ], memdaRoot);
  assertSuccessful(memdaStandalone, 'Memda standalone explicit-file baseline without gate transport');
  assert.equal(fs.readFileSync(path.join(counters, 'memda'), 'utf8'), 'x');

  const memdaInvocation = request('memdaxplicit', 'integration');
  const memda = run(path.join(memdaRoot, 'tests', 'run-hermetic.js'), [
    memdaFile.slice(`${S.AGENT_DIR}/`.length), '--plan', path.relative(repoRoot, planPath),
    '--gate-invocation', path.relative(repoRoot, memdaInvocation), '--no-cache',
  ], repoRoot, { MEMDA_TEST_CONCURRENCY: '1' });
  assertSuccessful(memda, 'Memda explicit runner route from caller cwd');
  const memdaReceipt = coverage.collectGateCoverage({ invocationDirs: [memdaInvocation], repoRoot: repo, tree, planPath });
  assert.deepEqual(memdaReceipt.coveredFiles, [memdaFile]);
  assert.equal(fs.readFileSync(path.join(counters, 'memda'), 'utf8'), 'xx');

  const memdaTierInvocation = request('memda-tier', 'unit');
  const memdaUnit = run(path.join(memdaRoot, 'tests', 'run-hermetic.js'), [
    '--tier', 'unit', '--plan', planPath, '--gate-invocation', path.relative(repoRoot, memdaTierInvocation), '--no-cache',
  ], repoRoot);
  assertSuccessful(memdaUnit, 'Memda unit-tier route from caller cwd');
  assert.deepEqual(coverage.collectGateCoverage({ invocationDirs: [memdaTierInvocation], repoRoot: repo, tree, planPath }).coveredFiles, [memdaUnitFile]);

  const memdaDefaultInvocation = request('memda-default', 'default');
  const memdaDefault = run(path.join(memdaRoot, 'tests', 'run-hermetic.js'), [
    '--plan', planPath, '--gate-invocation', path.relative(repoRoot, memdaDefaultInvocation), '--no-cache',
  ], repoRoot);
  assertSuccessful(memdaDefault, 'Memda default route from caller cwd');
  assert.deepEqual(coverage.collectGateCoverage({ invocationDirs: [memdaDefaultInvocation], repoRoot: repo, tree, planPath }).coveredFiles.sort(), [memdaFile, memdaUnitFile].sort());

  const changedMemdaFile = path.join(repo, memdaFile);
  fs.writeFileSync(changedMemdaFile, `${counterBody('memda')}\n// changed input\n`);
  const memdaUnitCountBeforeChanged = fs.readFileSync(path.join(counters, 'memda-unit'), 'utf8');
  const memdaChangedInvocation = request('memda-changed', 'changed');
  const memdaChanged = run(path.join(memdaRoot, 'tests', 'run-changed.js'), [
    'HEAD', '--commit-mode', '--plan', path.relative(repoRoot, planPath), '--gate-invocation', path.relative(repoRoot, memdaChangedInvocation), '--no-cache',
  ], repoRoot);
  assertSuccessful(memdaChanged, 'Memda changed route from caller cwd');
  assert.deepEqual(coverage.collectGateCoverage({ invocationDirs: [memdaChangedInvocation], repoRoot: repo, tree, planPath }).coveredFiles, [memdaFile]);
  assert.equal(fs.readFileSync(path.join(counters, 'memda-unit'), 'utf8'), memdaUnitCountBeforeChanged,
    'commit-mode changed routing leaves the earlier unit partition untouched');
  const allNonemptyRouteCounts = { ctm: 5, 'ctm-unit': 2, memda: 4, 'memda-unit': 2 };
  assertCounters(allNonemptyRouteCounts, 'all nonempty CTM and Memda routes');

  fs.writeFileSync(path.join(repo, ctmFile), counterBody('ctm'));
  fs.writeFileSync(changedMemdaFile, counterBody('memda'));
  const emptyPlanPath = path.join(repoRoot, 'empty-plan.json');
  fs.writeFileSync(emptyPlanPath, JSON.stringify({ version: 1, changes: [], dispositions: [], uncertainty: [] }));
  const ctmEmptyInvocation = request('ctm-empty', 'changed-empty', emptyPlanPath);
  assertSuccessful(run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    '--changed', '--base', 'HEAD', '--plan', emptyPlanPath, '--gate-invocation', ctmEmptyInvocation, '--no-cache', '--no-broker',
  ], ctmRoot), 'CTM changed-empty route');
  const ctmEmptyRecord = JSON.parse(fs.readFileSync(path.join(ctmEmptyInvocation, 'completed.json'), 'utf8'));
  assert.equal(ctmEmptyRecord.state, 'empty');
  assert.equal(ctmEmptyRecord.receiptPath, null);
  assert.deepEqual(coverage.reconcileGateCoverage({ invocationDirs: [ctmEmptyInvocation], repoRoot: repo, tree, planPath: emptyPlanPath }).coveredFiles, []);

  const wallClockEmptyInvocation = request('wall-clock-empty', 'changed-empty', emptyPlanPath);
  assertSuccessful(run(path.join(memdaRoot, 'tests', 'run-changed.js'), [
    'HEAD', '--plan', emptyPlanPath, '--gate-invocation', wallClockEmptyInvocation, '--no-cache',
  ], memdaRoot), 'Memda changed-empty route');
  const wallClockEmptyRecord = JSON.parse(fs.readFileSync(path.join(wallClockEmptyInvocation, 'completed.json'), 'utf8'));
  assert.equal(wallClockEmptyRecord.state, 'empty');
  assert.equal(wallClockEmptyRecord.receiptPath, null);
  assert.deepEqual(coverage.reconcileGateCoverage({ invocationDirs: [wallClockEmptyInvocation], repoRoot: repo, tree, planPath: emptyPlanPath }).coveredFiles, []);
  assertCounters(allNonemptyRouteCounts, 'both successful empty controls');

  const ctmUnknown = path.join(ctmRoot, 'tests-slow', 'unowned-new.js');
  fs.writeFileSync(ctmUnknown, 'module.exports = true;\n');
  git(['add', '-N', `${S.CTM_DIR}/tests-slow/unowned-new.js`]);
  const ctmUnknownInvocation = request('ctm-unknown-js', 'changed', emptyPlanPath);
  const ctmUnknownResult = run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    '--changed', '--base', 'HEAD', '--plan', emptyPlanPath, '--gate-invocation', ctmUnknownInvocation, '--no-cache', '--no-broker',
  ], ctmRoot);
  assert.equal(ctmUnknownResult.status, 1, `CTM unknown-JS refusal status: ${ctmUnknownResult.output}`);
  assert.match(ctmUnknownResult.output, /zero selection for a JS change/, 'CTM must report the actual unknown-JS guard');
  assert.equal(fs.existsSync(path.join(ctmUnknownInvocation, 'completed.json')), false);
  fs.unlinkSync(ctmUnknown);

  const memdaUnknown = path.join(memdaRoot, 'tests-slow', 'unowned-new.js');
  fs.writeFileSync(memdaUnknown, 'module.exports = true;\n');
  git(['add', '-N', `${S.AGENT_DIR}/tests-slow/unowned-new.js`]);
  const memdaUnknownInvocation = request('memda-unknown-js', 'changed', emptyPlanPath);
  const memdaUnknownResult = run(path.join(memdaRoot, 'tests', 'run-changed.js'), [
    'HEAD', '--plan', emptyPlanPath, '--gate-invocation', memdaUnknownInvocation, '--no-cache',
  ], memdaRoot);
  assert.equal(memdaUnknownResult.status, 1, `Memda unknown-JS refusal status: ${memdaUnknownResult.output}`);
  assert.match(memdaUnknownResult.output, /zero selection for a JS change/, 'Memda must report the actual unknown-JS guard');
  assert.equal(fs.existsSync(path.join(memdaUnknownInvocation, 'completed.json')), false);
  fs.unlinkSync(memdaUnknown);

  const malformedPlanPath = path.join(repoRoot, 'malformed-plan.json');
  fs.writeFileSync(malformedPlanPath, JSON.stringify(plan));
  const malformedInvocation = path.join(gateRoot, 'ctm-malformed-plan');
  coverage.prepareGateInvocation(malformedInvocation, { phase: 'explicit-invalid', repoRoot: repo, tree, planPath: malformedPlanPath });
  fs.writeFileSync(malformedPlanPath, '{"version":1,"dispositions":"bad"}');
  const ctmCountBeforeMalformedPlan = fs.readFileSync(path.join(counters, 'ctm'), 'utf8');
  const malformed = run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    ctmFile.slice(`${S.CTM_DIR}/`.length), '--plan', malformedPlanPath,
    '--gate-invocation', malformedInvocation, '--no-cache', '--no-broker',
  ], ctmRoot);
  assert.equal(malformed.status, 3, `CTM malformed plan must refuse with evidence status: ${malformed.output}`);
  assert.equal(fs.existsSync(path.join(malformedInvocation, 'completed.json')), false);
  assert.equal(fs.readFileSync(path.join(counters, 'ctm'), 'utf8'), ctmCountBeforeMalformedPlan,
    'malformed plan refusal must happen before a fixture body runs');

  const memdaCountBeforeInvalidArgs = fs.readFileSync(path.join(counters, 'memda'), 'utf8');
  const missing = run(path.join(memdaRoot, 'tests', 'run-hermetic.js'), [
    memdaFile.slice(`${S.AGENT_DIR}/`.length), '--gate-invocation',
  ], memdaRoot);
  assert.notEqual(missing.status, 0, `Memda missing gate path must fail before success: ${missing.output}`);
  assert.equal(fs.readFileSync(path.join(counters, 'memda'), 'utf8'), memdaCountBeforeInvalidArgs,
    'missing transport is rejected before any test body executes');
  assertCounters(allNonemptyRouteCounts, 'all negative controls');

  const stalePlanFor = (file, project) => JSON.stringify({
    version: 1,
    changes: [{ status: 'M', from: ctmFile, to: ctmFile }],
    dispositions: [{ file, project, disposition: 'run' }],
    uncertainty: [],
  });
  const staleCtmPlanPath = path.join(repoRoot, 'stale-ctm-owner-plan.json');
  fs.writeFileSync(staleCtmPlanPath, stalePlanFor(`${S.CTM_DIR}/tests-integration/not-discovered.test.js`, 'ctm'));
  const staleCtmInvocation = request('ctm-stale-owner', 'changed', staleCtmPlanPath);
  const staleCtmResult = run(path.join(ctmRoot, 'bin', 'run-test-suite.js'), [
    '--changed', '--base', 'HEAD', '--commit-mode', '--plan', staleCtmPlanPath,
    '--gate-invocation', staleCtmInvocation, '--no-cache', '--no-broker',
  ], ctmRoot);

  const staleMemdaPlanPath = path.join(repoRoot, 'stale-memda-owner-plan.json');
  fs.writeFileSync(staleMemdaPlanPath, stalePlanFor(`${S.AGENT_DIR}/tests-integration/not-discovered.test.js`, 'memda'));
  const staleMemdaInvocation = request('memda-stale-owner', 'changed', staleMemdaPlanPath);
  const staleMemdaResult = run(path.join(memdaRoot, 'tests', 'run-changed.js'), [
    'HEAD', '--commit-mode', '--plan', staleMemdaPlanPath, '--gate-invocation', staleMemdaInvocation, '--no-cache',
  ], memdaRoot);

  assert.deepEqual([staleCtmResult.status, staleMemdaResult.status], [3, 3],
    `gate-bound plans with undiscovered project owners must fail as invalid authority; CTM: ${staleCtmResult.output}; Memda: ${staleMemdaResult.output}`);
  for (const directory of [staleCtmInvocation, staleMemdaInvocation]) {
    assert.equal(fs.existsSync(path.join(directory, 'started.json')), false, 'invalid owner plan must not publish producer start');
    assert.equal(fs.existsSync(path.join(directory, 'completed.json')), false, 'invalid owner plan must not publish completion');
  }
  assertCounters(allNonemptyRouteCounts, 'undiscovered owner-plan controls');

  const missingGatePathInvocation = request('memda-missing-gate-path', 'explicit-invalid');
  const missingGatePathResult = run(path.join(memdaRoot, 'tests', 'run-hermetic.js'), [
    memdaFile.slice(`${S.AGENT_DIR}/`.length), '--plan', planPath,
    '--gate-invocation', '--no-cache', missingGatePathInvocation,
  ], memdaRoot);

  const missingPlanPathInvocation = request('memda-missing-plan-path', 'explicit-invalid');
  const missingPlanPathResult = run(path.join(memdaRoot, 'tests', 'run-hermetic.js'), [
    memdaFile.slice(`${S.AGENT_DIR}/`.length), '--gate-invocation', missingPlanPathInvocation,
    '--plan', '--no-cache', planPath,
  ], memdaRoot);

  assert.deepEqual(
    [missingGatePathResult.status, missingPlanPathResult.status].map((status) => Number.isSafeInteger(status) && status !== 0),
    [true, true],
    `transport parsers must reject paths hidden by legacy flags; gate: ${missingGatePathResult.output}; plan: ${missingPlanPathResult.output}`,
  );
  for (const directory of [missingGatePathInvocation, missingPlanPathInvocation]) {
    assert.equal(fs.existsSync(path.join(directory, 'started.json')), false, 'malformed transport argv must not publish producer start');
    assert.equal(fs.existsSync(path.join(directory, 'completed.json')), false, 'malformed transport argv must not publish completion');
  }
  assertCounters(allNonemptyRouteCounts, 'malformed transport-argument controls');
});

{ const __split_t = require('../../../tools/test-impact-graph'); S.DEFAULT_ROOTS = __split_t.DEFAULT_ROOTS; S.buildGraph = __split_t.buildGraph; S.listRootFiles = __split_t.listRootFiles; S.selectTests = __split_t.selectTests; S.discoverTestFiles = __split_t.discoverTestFiles; S.loadOrBuildGraph = __split_t.loadOrBuildGraph; S.defaultCachePath = __split_t.defaultCachePath; S.GRAPH_ALGORITHM_VERSION = __split_t.GRAPH_ALGORITHM_VERSION; S.isExecutablePath = __split_t.isExecutablePath; }

// The bounded cache-namespace/sweep contracts live in a helper (this file owns the
// graph's cache contracts and stays inside its line ceiling): one literal require + call.
require('../../../tests/helpers/impact-graph-cache-contracts').registerContracts(test);

// ONE file-level temp root, removed in after(). Every fixture tree this file
// builds (mkFixture/gitFixture and the hand-rolled roots below) is a directory INSIDE it, so a run
// adds a single $TMPDIR entry, and a killed runner leaves one disposable directory rather than a
// dozen half-cleaned trees. Every explicit cachePath below lives in it too: a flat
// `impact-graph-*.json` in the host tmp dir was 5.8k entries nothing ever removed.
S.tempRoot = undefined;
test.before(() => {
  S.tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-graph-test-'));
});
test.after(() => {
  fs.rmSync(S.tempRoot, { recursive: true, force: true });
});

// A real Git tree whose complete RECURSIVE listing
// (`git ls-tree -r -z <tree>`) is larger than Node's 1 MiB default spawnSync stdout
// buffer. The tree is assembled from the fixture's own NON-recursive root records
// (`git ls-tree -z HEAD`, i.e. the top-level `tools/lib/` and `tests/` tree entries) plus
// 6,000 out-of-root padding leaves, so the two JS leaves stay byte-identical. ONLY this
// fixture measurement helper may use a bigger buffer -- the repository's existing 64 MiB
// metadata envelope (tools/deflake-source-snapshot.js:15-22). The production planner seam
// under test gets no such intervention.
S.FIXTURE_GIT_MAX_BUFFER = 64 * 1024 * 1024;


test('terminal helper repair plans defer transitive browser obligations in worktree but retain snapshot and independent coverage', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const { CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  const other = `${S.CTM_DIR}/tests/rendering/scenarios/other.spec.js`;
  const read = `${S.CTM_DIR}/tests/rendering/scenarios/read-helper.spec.js`;
  const dynamic = `${S.CTM_DIR}/tests/rendering/scenarios/dynamic.spec.js`;
  const bridge = `${S.CTM_DIR}/tests/rendering/helpers/bridge.js`;
  const producers = [`${S.CTM_DIR}/lib/aaa-producer.js`, `${S.CTM_DIR}/lib/zzz-producer.js`];
  const importHelper = "require('../helpers/terminal-helpers');\n";
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [S.TERMINAL_HELPER_INPUT]: 'module.exports = 1;\n',
    [bridge]: "require('./terminal-helpers');\n",
    [other]: "require('../helpers/bridge');\nrequire('../../../lib/aaa-producer');\nrequire('../../../lib/zzz-producer');\n",
    [read]: "const fs = require('node:fs'); const path = require('node:path');\nfs.readFileSync(path.join(__dirname, '..', 'helpers', 'terminal-helpers.js'), 'utf8');\n",
    [dynamic]: `${importHelper}require(process.argv[2]);\n`,
    ...Object.fromEntries(producers.map(file => [file, 'module.exports = 1;\n'])),
    ...Object.fromEntries([...S.TERMINAL_HELPER_TESTS, ...CURATED_FULL_FILE_MEMBERS].map(file => [file,
      file.endsWith('.spec.js') ? importHelper : "require('./rendering/helpers/terminal-helpers');\n"])),
    'tools/check-release-ready.js': '', 'tools/nightly-gate.sh': '', 'tools/test-browser-release.js': '',
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plan = () => buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  fs.writeFileSync(path.join(root, S.TERMINAL_HELPER_INPUT), 'module.exports = 2;\n');
  const worktree = plan();
  const deferred = worktree.dispositions.find(row => row.file === other);
  assert.equal(deferred.disposition, 'deferred-full-release');
  assert.equal(deferred.obligation, 'complete-non-soak-browser-release');
  assert.deepEqual(deferred.reasons, [{ via: S.TERMINAL_HELPER_INPUT, depth: 2 }]);
  for (const file of [...S.TERMINAL_HELPER_TESTS, ...CURATED_FULL_FILE_MEMBERS, read, dynamic]) {
    assert.equal(worktree.dispositions.find(row => row.file === file).disposition, 'run', file);
  }
  assert.ok(worktree.dispositions.find(row => row.file === read).reasons.some(reason => reason.read === true));
  assert.ok(worktree.dispositions.find(row => row.file === dynamic).reasons.some(reason => reason.selfDynamic === true));
  pmkFixture.gitCommitAll(root, 'terminal helper repair');
  const base = S.execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: root, encoding: 'utf8' }).trim();
  const snapshot = buildPlan({ root, base, mode: 'snapshot' });
  assert.equal(snapshot.dispositions.find(row => row.file === other).disposition, 'run');
  assert.deepEqual(snapshot.dispositions.find(row => row.file === other).reasons, deferred.reasons);
  fs.writeFileSync(path.join(root, S.TERMINAL_HELPER_INPUT), 'module.exports = 3;\n');
  for (const producer of producers) {
    fs.writeFileSync(path.join(root, producer), 'module.exports = 2;\n');
    const required = plan().dispositions.find(row => row.file === other);
    assert.equal(required.disposition, 'run');
    assert.ok(required.reasons.some(reason => reason.via === producer));
    assert.ok(required.reasons.some(reason => reason.via === S.TERMINAL_HELPER_INPUT));
    fs.writeFileSync(path.join(root, producer), files[producer]);
  }
  fs.writeFileSync(path.join(root, other), `${files[other]}// directly changed spec\n`);
  assert.equal(plan().dispositions.find(row => row.file === other).disposition, 'run');
  fs.writeFileSync(path.join(root, other), files[other]);
  fs.writeFileSync(path.join(root, bridge), `${files[bridge]}require(process.argv[2]);\n`);
  const uncertain = plan();
  assert.ok(uncertain.uncertainty.some(item => item.component === 'browser'));
  assert.equal(uncertain.dispositions.find(row => row.file === other).disposition, 'run');
  fs.writeFileSync(path.join(root, bridge), files[bridge]);
  for (const infrastructure of ['tools/check-release-ready.js', 'tools/nightly-gate.sh', 'tools/test-browser-release.js']) {
    fs.unlinkSync(path.join(root, infrastructure));
    assert.throws(plan, /release/, infrastructure);
    fs.writeFileSync(path.join(root, infrastructure), files[infrastructure]);
  }
  for (const owner of [S.TERMINAL_HELPER_TESTS[0], CURATED_FULL_FILE_MEMBERS[0]]) {
    fs.unlinkSync(path.join(root, owner));
    assert.throws(plan, /owner/, owner);
    fs.writeFileSync(path.join(root, owner), files[owner]);
  }
});

test('terminal parsed-buffer owner follows every dynamically composed dashboard input', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const declaration = JSON.parse(fs.readFileSync(path.join(S.__dirname, '..', 'tests', 'test-contracts.json')))
    .contracts.find(contract => contract.id === 'ctm-terminal-runtime-node-contract');
  const owner = `${S.CTM_DIR}/tests/terminal-marker-buffer-probe.test.js`;
  const inputs = {
    [`${S.CTM_DIR}/public/index.html`]: ['<main>base</main>', '<main>changed</main>'],
    [`${S.CTM_DIR}/public/js/terminal/runtime-15.js`]: ['function write() {}', 'function write() { return 1; }'],
    [`${S.CTM_DIR}/public/js/core/session-commands.js`]: ['function command() {}', 'function command() { return 1; }'],
    [`${S.CTM_DIR}/public/js/core/session-selectors.js`]: ['function select() {}', 'function select() { return 1; }'],
    [`${S.CTM_DIR}/public/js/dashboard-client-function-order.json`]: ['{"functions":[]}', '{"functions":["write"]}'],
  };
  assert.ok(declaration && declaration.tests.includes(owner));
  assert.equal(declaration.lane, 'ctm-unit');
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [declaration] }),
    ...Object.fromEntries(Object.entries(inputs).map(([file, contents]) => [file, contents[0]])),
    ...Object.fromEntries(declaration.tests.map(file => [file, "require('node:test')('owner', () => {});\n"])),
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hasOwnerReason = (plan, input) => plan.dispositions.find(row => row.file === owner)?.reasons
    .some(reason => reason.manifest === declaration.id && reason.via === input);
  // One plan per input (x2, declared and declaration-without-the-owner) cost
  // ten plans ~= 460 process spawns. Each plan's inventory scans every configured
  // project root again, while the claim is per input: the owner must carry the
  // declaration reason for every composed input, and no reason at all once the
  // declaration stops naming it. Both are asserted exhaustively below on two plans.
  for (const [input, [, after]] of Object.entries(inputs)) fs.writeFileSync(path.join(root, input), after);
  const declaredPlan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(declaredPlan.dispositions.find(row => row.file === owner)?.disposition, 'run');
  for (const input of Object.keys(inputs)) assert.ok(hasOwnerReason(declaredPlan, input), `${input} must reach the actual parsed-buffer owner`);
  const old = { ...declaration, tests: declaration.tests.filter(file => file !== owner) };
  fs.writeFileSync(path.join(root, 'tests/test-contracts.json'), JSON.stringify({ version: 1, contracts: [old] }));
  const undeclaredPlan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  for (const input of Object.keys(inputs)) {
    assert.equal(Boolean(hasOwnerReason(undeclaredPlan, input)), false,
      `removing the owner reproduces the missing explicit input edge (${input})`);
  }
  assert.notEqual(undeclaredPlan.dispositions.find(row => row.file === owner)?.disposition, 'run', 'the undeclared owner must not run');
  fs.writeFileSync(path.join(root, 'tests/test-contracts.json'), files['tests/test-contracts.json']);
  for (const [input, [before]] of Object.entries(inputs)) fs.writeFileSync(path.join(root, input), before);
});