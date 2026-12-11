'use strict';
const S = require('../state');
const pmkFixture = require('../parts/01-mk-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');



test('actual native legacy-cell contract selects its exact C owners while unowned C retains fallback', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const contracts = JSON.parse(fs.readFileSync(path.join(S.__dirname, '..', 'tests', 'test-contracts.json'), 'utf8')).contracts;
  const matching = contracts.filter(contract => contract.id === 'ctm-native-legacy-cell');
  assert.equal(matching.length, 1, 'actual production configuration must declare exactly one native legacy-cell owner');
  const declaration = matching[0];
  const productionC = `${S.CTM_DIR}/lib/native/legacy-cell-reader.c`;
  const harnessC = `${S.CTM_DIR}/tests/helpers/legacy-cell-native-harness.c`;
  const helper = `${S.CTM_DIR}/tests/helpers/legacy-cell-native.js`;
  const owner = `${S.CTM_DIR}/tests-integration/read-pool-output-bound.test.js`;
  const unrelated = `${S.CTM_DIR}/tests/unrelated-native.test.js`;
  const unknownC = `${S.CTM_DIR}/lib/native/unowned-reader.c`;
  assert.deepEqual(declaration, { id: 'ctm-native-legacy-cell', component: 'ctm',
    inputs: [productionC, harnessC, helper, owner], tests: [owner], lane: 'ctm-integration',
    command: `cd ${S.CTM_DIR} && node bin/run-test-suite.js tests-integration/read-pool-output-bound.test.js` });
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [declaration] }),
    [productionC]: 'int legacy_cell_reader(void) { return 1; }\n',
    [harnessC]: 'int legacy_cell_harness(void) { return 1; }\n',
    [unknownC]: 'int unowned_reader(void) { return 1; }\n',
    [helper]: 'module.exports = 1;\n',
    [owner]: "require('../tests/helpers/legacy-cell-native');\n",
    [unrelated]: 'module.exports = 1;\n',
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const input of [productionC, harnessC]) {
    fs.writeFileSync(path.join(root, input), files[input] + '/* owned native input edit */\n');
    const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
    assert.deepEqual(plan.changes.map(change => change.to), [input]);
    assert.deepEqual(plan.dispositions.filter(row => row.disposition === 'run').map(row => row.file), [owner], input);
    assert.equal(plan.dispositions.find(row => row.file === unrelated).disposition, 'not-impacted');
    assert.deepEqual(plan.uncertainty, [], 'an exactly declared native input adds no component or broad uncertainty');
    assert.equal(plan.fallback, false);
    assert.equal(plan.selectedByProject.ctm, 1);
    assert.equal(plan.inventorySizes.ctm, 2);
    assert.ok(plan.dispositions.find(row => row.file === owner).reasons.some(reason => reason.manifest === declaration.id && reason.via === input));
    process.stdout.write(`NATIVE_INPUT_OWNERSHIP ${JSON.stringify({ input, plan })}\n`);
    fs.writeFileSync(path.join(root, input), files[input]);
  }
  fs.writeFileSync(path.join(root, unknownC), files[unknownC] + '/* unowned native input edit */\n');
  const unknown = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(unknown.changes.map(change => change.to), [unknownC]);
  // An unowned non-test input no longer reaches the repo-wide `unmapped-executable-input`
  // tail -- it resolves through the declared ownership table (tools/lib-plan-ownership.js) and, in a
  // tree that declares no row for it, names its own component. The fallback is unchanged; the reason
  // is the one the current planner actually produces, and `ownership[]` records the owner it named.
  assert.deepEqual(unknown.uncertainty, [{ file: unknownC, reason: 'unowned-path', fallback: 'component', component: 'ctm' }]);
  assert.deepEqual(unknown.ownership, [{ file: unknownC, owns: 'project:ctm', source: 'component', rule: null }]);
  assert.equal(unknown.fallback, true);
  assert.equal(unknown.dispositions.find(row => row.file === unrelated).disposition, 'scheduled-broad-lane');
  assert.equal(unknown.inventorySizes.ctm, 2);
  process.stdout.write(`NATIVE_INPUT_OWNERSHIP ${JSON.stringify({ input: unknownC, plan: unknown })}\n`);
});

test('served-shell wildcard repair defers only its full-release obligation in a real Git plan', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const { CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  const { DEV_SERVER_OWNER } = require('../../../tools/curated-browser-membership');
  const declaration = JSON.parse(fs.readFileSync(path.join(S.__dirname, '..', 'tests', 'test-contracts.json'))).contracts.find(c => c.id === 'ctm-served-shell');
  const other = `${S.CTM_DIR}/tests/rendering/scenarios/unrelated.spec.js`;
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [{ ...declaration, repairCoverage: 'full-release-obligation' }] }),
    [`${S.CTM_DIR}/public/index.html`]: '<main>old</main>',
    [other]: "require('../helpers/bridge');\n",
    [`${S.CTM_DIR}/tests/rendering/helpers/bridge.js`]: "require('./dev-server');\n",
    [DEV_SERVER_OWNER.input]: 'module.exports = 1;\n',
    ...Object.fromEntries(DEV_SERVER_OWNER.tests.map(file => [file, ''])),
    'tools/check-release-ready.js': '', 'tools/nightly-gate.sh': '', 'tools/test-browser-release.js': '',
    ...Object.fromEntries(CURATED_FULL_FILE_MEMBERS.map(file => [file, ''])),
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/public/index.html`), '<main>new</main>');
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const deferred = plan.dispositions.find(row => row.file === other);
  assert.deepEqual(deferred.reasons, [{ manifest: 'ctm-served-shell', via: `${S.CTM_DIR}/public/index.html` }]);
  assert.equal(deferred.disposition, 'deferred-full-release', 'a wildcard-only repair does not run every release spec');
  assert.equal(deferred.obligation, 'complete-non-soak-browser-release');
  for (const file of CURATED_FULL_FILE_MEMBERS) assert.equal(plan.dispositions.find(row => row.file === file).disposition, 'run');
  pmkFixture.gitCommitAll(root, 'HTML repair');
  const snapshot = buildPlan({ root, base: 'HEAD~1', mode: 'snapshot' });
  assert.equal(snapshot.dispositions.find(row => row.file === other).disposition, 'run', 'snapshot coverage remains complete');
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/public/index.html`), '<main>next repair</main>');
  fs.writeFileSync(path.join(root, DEV_SERVER_OWNER.input), 'module.exports = 2;\n');
  const combined = buildPlan({ root, base: 'HEAD', mode: 'worktree' }).dispositions.find(row => row.file === other);
  assert.ok(combined.reasons.some(reason => reason.via === DEV_SERVER_OWNER.input && reason.depth === 2));
  assert.equal(combined.disposition, 'deferred-full-release', 'real transitive helper and wildcard causes combine without losing ownership');
  fs.writeFileSync(path.join(root, other), '// direct spec change');
  assert.equal(buildPlan({ root, base: 'HEAD', mode: 'worktree' }).dispositions.find(row => row.file === other).disposition, 'run');
  fs.unlinkSync(path.join(root, 'tools/test-browser-release.js'));
  assert.throws(() => buildPlan({ root, base: 'HEAD', mode: 'worktree' }), /release/);
  fs.writeFileSync(path.join(root, 'tools/test-browser-release.js'), '');
  fs.unlinkSync(path.join(root, CURATED_FULL_FILE_MEMBERS[0]));
  assert.throws(() => buildPlan({ root, base: 'HEAD', mode: 'worktree' }), /owner/);
});

test('designated wildcard owner rejects duplicate manifest identity before selection', (t) => {
  const { loadContracts } = require('../../../tools/test-plan');
  const { SERVED_SHELL_OWNER } = require('../../../tools/curated-browser-membership');
  const root = pmkFixture.mkFixture({ 'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [
    { ...SERVED_SHELL_OWNER, repairCoverage: 'full-release-obligation' },
    { ...SERVED_SHELL_OWNER },
  ] }) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => loadContracts(root), /ambiguous|duplicate/);
});

test('precise wheel and approval repair contracts keep their real Git production changes required', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const { CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  const wheel = `${S.CTM_DIR}/tests/rendering/scenarios/claude-composer-wheel-routing.spec.js`;
  const approval = `${S.CTM_DIR}/tests/rendering/scenarios/approval-delivery-blocked.spec.js`;
  const wheelInput = `${S.CTM_DIR}/public/js/state-sync-client.js`;
  const approvalInput = `${S.CTM_DIR}/public/js/app/approvals-ui.js`;
  const contracts = JSON.parse(fs.readFileSync(path.join(S.__dirname, '..', 'tests', 'test-contracts.json'))).contracts;
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: contracts.filter(c => ['ctm-served-shell', 'ctm-terminal-wheel-repair', 'ctm-approval-attention-repair'].includes(c.id)) }),
    [wheelInput]: 'module.exports = 1;', [approvalInput]: 'module.exports = 1;',
    [wheel]: '', [approval]: '',
    [`${S.CTM_DIR}/tests/rendering/scenarios/tui-wheel-down-unstrand.spec.js`]: '',
    [`${S.CTM_DIR}/tests/rendering/scenarios/approval-intervention-chip.spec.js`]: '',
    [`${S.CTM_DIR}/tests/rendering/scenarios/approval-manual-review-hold.spec.js`]: '',
    'tools/check-release-ready.js': '', 'tools/nightly-gate.sh': '', 'tools/test-browser-release.js': '',
    ...Object.fromEntries(CURATED_FULL_FILE_MEMBERS.map(file => [file, ''])),
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, wheelInput), 'module.exports = 2;');
  fs.writeFileSync(path.join(root, approvalInput), 'module.exports = 2;');
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  for (const id of ['ctm-terminal-wheel-repair', 'ctm-approval-attention-repair']) {
    const owner = contracts.find(c => c.id === id);
    assert.equal(Object.hasOwn(owner, 'repairCoverage'), false);
    for (const file of owner.tests) {
      assert.equal(plan.dispositions.find(entry => entry.file === file).disposition, 'run', `${id} retains every exact owner`);
    }
  }
  for (const [file, via, manifest] of [[wheel, wheelInput, 'ctm-terminal-wheel-repair'], [approval, approvalInput, 'ctm-approval-attention-repair']]) {
    const row = plan.dispositions.find(entry => entry.file === file);
    assert.equal(row.disposition, 'run', `${manifest} is required, not merely broad release ownership`);
    assert.ok(row.reasons.some(reason => reason.manifest === 'ctm-served-shell' && reason.via === via));
    assert.ok(row.reasons.some(reason => reason.manifest === manifest && reason.via === via));
  }
});

test('observational qualifier requires every old and new path to be documentary data', () => {
  const ctmLog = `${S.CTM_DIR}/tests/.deflake/sample.log`;
  const memdaLog = `${S.AGENT_DIR}/tests/.deflake/other.log`;

  assert.equal(typeof S.isObservationalChangeSet, 'function');
  assert.equal(S.isObservationalChangeSet([{ from: null, to: ctmLog }]), true, 'log additions are observational');
  assert.equal(S.isObservationalChangeSet([{ from: ctmLog, to: null }]), true, 'log deletions are observational');
  assert.equal(S.isObservationalChangeSet([{ from: ctmLog, to: memdaLog }]), true, 'metadata-only renames are observational');
  assert.equal(S.isObservationalChangeSet([{ from: 'docs/evidence.md', to: `${S.AGENT_DIR}/docs/evidence.html` }]), true, 'documentation renames are observational');
  assert.equal(S.isObservationalChangeSet([{ from: `${S.CTM_DIR}/lib/code.js`, to: ctmLog }]), false, 'source-to-log rename is not observational');
  assert.equal(S.isObservationalChangeSet([{ from: ctmLog, to: `${S.CTM_DIR}/lib/code.js` }]), false, 'log-to-source rename is not observational');

  for (const file of [
    `${S.CTM_DIR}/tests/.deflake/flaky-ledger.jsonl`,
    `${S.AGENT_DIR}/tests/.deflake/nested/sample.log`,
    'other/sample.log',
    `${S.CTM_DIR}/tests/ordinary.test.js`,
  ]) {
    assert.equal(S.isObservationalChangeSet([{ to: ctmLog }, { to: file }]), false, file);
  }
  for (const changes of [null, {}, [], Array(1), [undefined], [null], [[]], [{}], [{ from: null, to: null }], [{ to: '' }], [{ to: 3 }], [{ from: 3 }]]) {
    assert.equal(S.isObservationalChangeSet(changes), false, JSON.stringify(changes));
  }
});

test('listRootFiles permits an absent optional configured root', () => {
  const fsImpl = { readdirSync: () => { throw pmkFixture.fsError('ENOENT'); } };
  assert.deepEqual(S.listRootFiles('/repo', ['missing'], { fsImpl }), []);
});

test('listRootFiles fails closed when a configured root cannot be read', () => {
  const fsImpl = { readdirSync: () => { throw pmkFixture.fsError('EACCES'); } };
  assert.throws(() => S.listRootFiles('/repo', ['private'], { fsImpl }), /EACCES/);
});

test('listRootFiles fails closed when a discovered directory disappears', () => {
  const fsImpl = {
    readdirSync(dir) {
      if (dir === '/repo/root') return [pmkFixture.fakeEntry('nested', 'directory')];
      throw pmkFixture.fsError('ENOENT');
    },
  };
  assert.throws(() => S.listRootFiles('/repo', ['root'], { fsImpl }), /ENOENT/);
});

test('listRootFiles fails closed when a discovered file disappears before stat', () => {
  const fsImpl = {
    readdirSync: () => [pmkFixture.fakeEntry('vanished.js', 'file')],
    statSync: () => { throw pmkFixture.fsError('ENOENT'); },
  };
  assert.throws(() => S.listRootFiles('/repo', ['root'], { fsImpl }), /ENOENT/);
});

test('listRootFiles uses Git discovery to include tracked and nonignored source while omitting ignored generated files', (t) => {
  const root = pmkFixture.gitFixture({
    '.gitignore': 'vendor/template/\n',
    'lib/tracked.js': 'module.exports = 1;\n',
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'lib', 'local.js'), 'module.exports = 2;\n');
  fs.mkdirSync(path.join(root, 'vendor', 'template'), { recursive: true });
  fs.writeFileSync(path.join(root, 'vendor', 'template', 'generated.js'), 'module.exports = require(process.argv[2]);\n');

  assert.deepEqual(
    S.listRootFiles(root, ['lib', 'vendor']).map((file) => file.relPath).sort(),
    ['lib/local.js', 'lib/tracked.js'],
  );
  assert.equal(
    S.buildGraph(root, { roots: ['lib', 'vendor'] }).dynamicCounts.has('vendor/template/generated.js'),
    false,
    'an ignored generated dynamic require must not enter the graph or dynamic-require lint scan',
  );
});

test('listRootFiles uses the physical walker for a nested non-Git fixture under an ignored Git parent', (t) => {
  const parent = pmkFixture.gitFixture({ '.gitignore': 'snapshot/\n' });
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const snapshot = path.join(parent, 'snapshot');
  fs.mkdirSync(path.join(snapshot, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'lib', 'source.js'), 'module.exports = 1;\n');

  assert.deepEqual(
    S.listRootFiles(snapshot, ['lib']).map((file) => file.relPath),
    ['lib/source.js'],
  );
});

test('listRootFiles skips a tracked deletion still present in Git index discovery', (t) => {
  const root = pmkFixture.gitFixture({ 'lib/deleted.js': 'module.exports = 1;\n' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(path.join(root, 'lib', 'deleted.js'));

  assert.deepEqual(S.listRootFiles(root, ['lib']), []);
});

test('listRootFiles fails closed on an unmerged Git index instead of returning duplicate source paths', (t) => {
  const root = pmkFixture.gitFixture({ 'lib/conflict.js': 'module.exports = 1;\n' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hash = (source) => {
    const result = S.spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: source, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const ours = hash('module.exports = 2;\n');
  const theirs = hash('module.exports = 3;\n');
  const update = S.spawnSync('git', ['update-index', '--index-info'], {
    cwd: root,
    input: `100644 ${ours} 2\tlib/conflict.js\n100644 ${theirs} 3\tlib/conflict.js\n`,
    encoding: 'utf8',
  });
  assert.equal(update.status, 0, update.stderr);

  assert.throws(() => S.listRootFiles(root, ['lib']), /duplicate path.*unmerged index/);
});

test('(1) editing lib/x.js selects tests/y.test.js that requires it through a helper', () => {
  const root = pmkFixture.mkFixture({
    'lib/x.js': "module.exports = 1;\n",
    'tests/helpers/h.js': "const x = require('../../lib/x.js');\nmodule.exports = x;\n",
    'tests/y.test.js': "require('./helpers/h.js');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  const tests = ['tests/y.test.js'];
  const { selected, unmapped } = S.selectTests(graph, ['lib/x.js'], { tests });
  assert.ok(selected.has('tests/y.test.js'), `expected tests/y.test.js in ${[...selected]}`);
  assert.deepEqual(unmapped, []);
});

test('selection retains every changed-input cause without changing legacy first causes', () => {
  const graph = {
    edges: new Map([
      ['lib/production.js', new Set()],
      ['tests/helpers/render-helper.js', new Set(['lib/production.js'])],
      ['tests/browser.spec.js', new Set(['tests/helpers/render-helper.js'])],
      ['tests/read-source.spec.js', new Set()],
      ['tests/self.spec.js', new Set(['lib/production.js'])],
    ]),
    reverse: new Map([
      ['lib/production.js', new Set(['tests/helpers/render-helper.js', 'tests/self.spec.js'])],
      ['tests/helpers/render-helper.js', new Set(['tests/browser.spec.js'])],
    ]),
    readReverse: new Map([['lib/production.js', new Set(['tests/read-source.spec.js'])]]),
    dynamicCounts: new Map([['lib/legacy-dynamic.js', 1]]),
  };
  const tests = ['tests/browser.spec.js', 'tests/read-source.spec.js', 'tests/self.spec.js'];
  const expectedBrowserCauses = [
    { via: 'tests/helpers/render-helper.js', depth: 1 },
    { via: 'lib/production.js', depth: 2 },
  ];
  const forward = S.selectTests(graph, ['tests/helpers/render-helper.js', 'lib/production.js'], { tests });
  const reverse = S.selectTests(graph, ['lib/production.js', 'tests/helpers/render-helper.js'], { tests });
  const duplicate = S.selectTests(graph, ['tests/helpers/render-helper.js', 'lib/production.js', 'tests/helpers/render-helper.js'], { tests });
  const self = S.selectTests(graph, ['tests/self.spec.js', 'lib/production.js'], { tests });

  assert.deepEqual([...forward.selected].sort(), [...reverse.selected].sort(), 'input order must not change membership');
  assert.deepEqual(forward.byReason.get('tests/browser.spec.js'), expectedBrowserCauses[0], 'legacy map remains the first cause');
  assert.deepEqual([...forward.byReason.get('dynamic')], [['lib/legacy-dynamic.js', 1]], 'legacy dynamic metadata remains unchanged');
  assert.deepEqual(forward.byReasons.get('tests/browser.spec.js'), expectedBrowserCauses);
  assert.deepEqual([...reverse.byReasons.get('tests/browser.spec.js')].sort((a, b) => a.via.localeCompare(b.via)), [...expectedBrowserCauses].sort((a, b) => a.via.localeCompare(b.via)));
  assert.deepEqual(duplicate.byReasons.get('tests/browser.spec.js'), expectedBrowserCauses, 'repeated changed inputs must not duplicate causes');
  assert.ok(Object.isFrozen(forward.byReasons.get('tests/browser.spec.js')), 'cause arrays are immutable');
  assert.deepEqual(forward.byReasons.get('tests/read-source.spec.js'), [{ via: 'lib/production.js', depth: 0, read: true }], 'direct source reads retain read provenance');
  assert.deepEqual(self.byReasons.get('tests/self.spec.js'), [
    { via: 'tests/self.spec.js', depth: 0 },
    { via: 'lib/production.js', depth: 1 },
  ], 'direct self selection and a separate production cause both survive');
});

test('(2) a packages/shared/ edit selects tests in BOTH projects', () => {
  const spec = path.posix.relative(`${S.CTM_DIR}/tests`, `${S.SHARED_DIR}/util.js`); // both layouts keep the same depth here
  const root = pmkFixture.mkFixture({
    [`${S.SHARED_DIR}/util.js`]: "module.exports = {};\n",
    [`${S.CTM_DIR}/tests/a.test.js`]: `require('${spec}');\n`,
    [`${S.AGENT_DIR}/tests/b.test.js`]: `require('${spec}');\n`,
  });
  const graph = S.buildGraph(root, { roots: [S.SHARED_DIR, S.CTM_DIR, S.AGENT_DIR] });
  const tests = [`${S.CTM_DIR}/tests/a.test.js`, `${S.AGENT_DIR}/tests/b.test.js`];
  const { selected } = S.selectTests(graph, [`${S.SHARED_DIR}/util.js`], { tests });
  assert.ok(selected.has(`${S.CTM_DIR}/tests/a.test.js`));
  assert.ok(selected.has(`${S.AGENT_DIR}/tests/b.test.js`));
});

test('(3) a non-JS change is unmapped; stem rule (caller-side) still applies', () => {
  const root = pmkFixture.mkFixture({
    'lib/x.js': "module.exports = 1;\n",
    'tests/x.test.js': "require('../lib/x.js');\n",
    'public/index.html': '<html></html>',
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests', 'public'] });
  const tests = ['tests/x.test.js'];
  const { selected, unmapped } = S.selectTests(graph, ['public/index.html'], { tests });
  assert.deepEqual(unmapped, ['public/index.html']);
  assert.equal(selected.size, 0);
});

test('(4) a require cycle (a -> b -> a) terminates and selects correctly', () => {
  const root = pmkFixture.mkFixture({
    'lib/a.js': "module.exports = require('./b.js');\n",
    'lib/b.js': "module.exports = require('./a.js');\n",
    'tests/ab.test.js': "require('../lib/a.js');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  const tests = ['tests/ab.test.js'];
  const { selected } = S.selectTests(graph, ['lib/a.js'], { tests });
  assert.ok(selected.has('tests/ab.test.js'));
  // Also verify from the other side of the cycle.
  const { selected: selected2 } = S.selectTests(graph, ['lib/b.js'], { tests });
  assert.ok(selected2.has('tests/ab.test.js'));
});

test('a 13-edge dependency chain reaches its leaf test without a silent traversal cap', () => {
  const files = { 'src/source.js': 'module.exports = 1;\n' };
  for (let i = 0; i < 13; i += 1) {
    const from = i === 0 ? 'src/step-0.js' : `src/step-${i}.js`;
    const target = i === 0 ? './source.js' : `./step-${i - 1}.js`;
    files[from] = `module.exports = require('${target}');\n`;
  }
  files['tests/leaf.test.js'] = "require('../src/step-12.js');\n";
  const root = pmkFixture.mkFixture(files);
  const graph = S.buildGraph(root, { roots: ['src', 'tests'] });
  const { selected } = S.selectTests(graph, ['src/source.js'], { tests: ['tests/leaf.test.js'] });
  assert.deepEqual([...selected], ['tests/leaf.test.js']);
});

test('graph cache invalidates the touched file even when mtime is preserved (content, not mtime, is the identity)', () => {
  const root = pmkFixture.gitFixture({
    'lib/x.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/x.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-cache-${process.pid}-${Date.now()}.json`);
  const first = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(first.cacheHit, false);
  assert.equal(first.reparsed, 2);
  const target = path.join(root, 'lib/x.js');
  const before = fs.statSync(target);
  fs.writeFileSync(target, 'module.exports = 2;\n');
  fs.utimesSync(target, before.atime, before.mtime);
  const second = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(second.cacheHit, false, 'content change must invalidate the cache even with preserved mtime');
  assert.equal(second.reparsed, 1, 'only the touched file reparses, not the whole graph');
  assert.equal(second.fromCache, 1);
});

test('a second git worktree of the same repo shares the cache file and reparses nothing', () => {
  const main = pmkFixture.gitFixture({
    'src/a.js': 'module.exports = 1;\n',
    'tests/a.test.js': "require('../src/a.js');\n",
  });
  const wt = path.join(fs.mkdtempSync(path.join(S.tempRoot, 'impact-graph-wt-')), 'checkout');
  const added = S.spawnSync('git', ['worktree', 'add', '-q', '--detach', wt], { cwd: main, encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr);
  const roots = ['src', 'tests'];
  assert.equal(S.defaultCachePath(main, roots), S.defaultCachePath(wt, roots));
  assert.notEqual(S.defaultCachePath(main, roots), S.defaultCachePath(main, ['src']));
  const cachePath = S.defaultCachePath(main, roots);
  fs.rmSync(cachePath, { force: true });
  try {
    const first = S.loadOrBuildGraph(main, { roots });
    assert.equal(first.reparsed, 2);
    const second = S.loadOrBuildGraph(wt, { roots });
    assert.equal(second.reparsed, 0);
    assert.equal(second.fromCache, 2);
  } finally {
    fs.rmSync(cachePath, { force: true });
    S.spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: main, encoding: 'utf8' });
    fs.rmSync(path.dirname(wt), { recursive: true, force: true });
  }
  const plain = pmkFixture.mkFixture({ 'src/a.js': 'module.exports = 1;\n' });
  const plainPath = S.defaultCachePath(plain, ['src']);
  assert.match(path.basename(plainPath), /^ctm-memda-impact-graph-[0-9a-f]{16}\.json$/);
  assert.notEqual(plainPath, S.defaultCachePath(pmkFixture.mkFixture({ 'src/a.js': '1;\n' }), ['src']));
});

test('8 concurrent writers leave a parseable cache at the current algorithm version', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/a.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac4b-${process.pid}-${Date.now()}.json`);
  const code = `const {loadOrBuildGraph}=require(${JSON.stringify(path.join(S.__dirname, '..', 'tools', 'test-impact-graph'))});loadOrBuildGraph(${JSON.stringify(root)},{roots:['lib','tests'],cachePath:${JSON.stringify(cachePath)}});`;
  const { spawn } = require('node:child_process');
  return Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
    child.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`writer exited ${c}`))));
    child.on('error', reject);
  }))).then(() => {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(parsed.algorithmVersion, S.GRAPH_ALGORITHM_VERSION);
    fs.rmSync(cachePath, { force: true });
  });
});

// The incremental cache. `parsed` is filled by
// loadOrBuildGraph's onFileParsed hook, which fires exactly once per file that
// actually goes through buildFileRecord -- a real, injected parse count, never
// a wall-time measurement.
test('editing one file after a warm cache reparses exactly that file (injected parse counter)', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'lib/b.js': "require('./a.js');\n",
    'lib/c.js': "require('./b.js');\n",
    'tests/x.test.js': "require('../lib/c.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac6a-cache-${process.pid}-${Date.now()}.json`);

  const parsedCold = [];
  const cold = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath, onFileParsed: (relPath) => parsedCold.push(relPath) });
  assert.equal(cold.reparsed, 4);
  assert.equal(parsedCold.length, 4, 'a cold cache parses every discovered file');

  const parsedWarm = [];
  const warm = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath, onFileParsed: (relPath) => parsedWarm.push(relPath) });
  assert.equal(warm.reparsed, 0);
  assert.equal(warm.fromCache, 4);
  assert.equal(parsedWarm.length, 0, 'a fully warm cache parses nothing');

  fs.writeFileSync(path.join(root, 'lib/a.js'), 'module.exports = 2;\n');
  const parsedAfterEdit = [];
  const afterEdit = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath, onFileParsed: (relPath) => parsedAfterEdit.push(relPath) });
  assert.equal(afterEdit.reparsed, 1);
  assert.equal(afterEdit.fromCache, 3);
  assert.deepEqual(parsedAfterEdit, ['lib/a.js'], 'exactly the edited file is reparsed, per the injected counter');

  // The rebuilt-from-records graph must still be correct -- b.js and c.js came
  // from cached records (their raw specs), re-RESOLVED against the current
  // tree but never re-PARSED.
  const { selected } = S.selectTests(afterEdit.graph, ['lib/a.js'], { tests: ['tests/x.test.js'] });
  assert.deepEqual([...selected], ['tests/x.test.js']);
});

// Regression (found during development, on a buildPlan
// rename test): a record's raw specs must be RE-RESOLVED on every load, even
// a cache hit -- resolution can change without the requiring file's own
// content (and therefore its blobSha) changing at all, e.g. a sibling file a
// dangling require() names is created after the requiring file was last
// parsed. Caching the RESOLVED edge instead of the raw spec would leave that
// edge permanently missing.
test('a dangling require resolves once its target file appears, without the requiring file itself reparsing', () => {
  const root = pmkFixture.gitFixture({
    'lib/orphan.js': 'module.exports = 1;\n', // present from the start so the roots aren't empty
    'tests/x.test.js': "require('../lib/late.js');\n", // dangling: lib/late.js does not exist yet
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-dangling-${process.pid}-${Date.now()}.json`);

  const first = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.deepEqual([...(first.graph.edges.get('tests/x.test.js') || [])], [], 'lib/late.js does not exist yet -- no edge');

  fs.writeFileSync(path.join(root, 'lib', 'late.js'), 'module.exports = 2;\n');
  const parsed = [];
  const second = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath, onFileParsed: (relPath) => parsed.push(relPath) });
  assert.deepEqual(parsed, ['lib/late.js'], "only the NEW file parses -- x.test.js's own content never changed");
  assert.deepEqual([...second.graph.edges.get('tests/x.test.js')], ['lib/late.js'], 'the now-resolvable edge must appear even though x.test.js was served from cache');

  const { selected } = S.selectTests(second.graph, ['lib/late.js'], { tests: ['tests/x.test.js'] });
  assert.deepEqual([...selected], ['tests/x.test.js'], 'a change to the newly-created target must now select the previously-dangling test');
});

test('a change committed to git (not just dirty) is still detected via the new blob sha', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac6a-committed-${process.pid}-${Date.now()}.json`);
  const first = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(first.reparsed, 2);
  fs.writeFileSync(path.join(root, 'lib/a.js'), 'module.exports = 2;\n');
  pmkFixture.gitCommitAll(root, 'edit a.js');
  const second = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(second.reparsed, 1);
  assert.equal(second.fromCache, 1);
});

test('unrelated edits to tests/dynamic-requires.json alone reparse nothing', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac6a-declared-${process.pid}-${Date.now()}.json`);
  S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  fs.writeFileSync(path.join(root, 'tests', 'dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));
  const second = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(second.reparsed, 0, 'declared-sites are applied AFTER the cached parse -- editing them alone must not bust the cache');
  assert.equal(second.fromCache, 2);
});

// A cache from a stale algorithm version, or a
// recognisable-but-different body shape, is IGNORED, never crashed on.
test('a v4 whole-manifest cache (legacy shape) is ignored, not crashed on', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac6b-v4-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(cachePath, JSON.stringify({
    algorithmVersion: 4,
    inputManifest: { algorithmVersion: 4, roots: ['lib', 'tests'], entries: [] },
    inputDigest: 'deadbeef',
    edges: {}, dynamicCounts: {}, scanErrors: {},
  }));
  const result = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(result.reparsed, 2, 'a v4-shaped cache carries no usable records, so everything reparses');
  assert.equal(result.fromCache, 0);
  const { selected } = S.selectTests(result.graph, ['lib/a.js'], { tests: ['tests/x.test.js'] });
  assert.deepEqual([...selected], ['tests/x.test.js']);
});

test('a cache with an unrecognised algorithmVersion (e.g. 2) is ignored, not crashed on', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac6b-v2-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(cachePath, JSON.stringify({ algorithmVersion: 2, records: { 'lib/a.js': { blobSha: 'not-a-real-sha', specs: [], dynamicCount: 0, scanError: null } } }));
  const result = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(result.reparsed, 2);
  assert.equal(result.fromCache, 0);
});

test('a v11 cache (records without execSpecs) is rebuilt under the current algorithm, not trusted', () => {
  const { GRAPH_ALGORITHM_VERSION } = require('../../../tools/test-impact-graph');
  assert.equal(GRAPH_ALGORITHM_VERSION, 22);
  const root = pmkFixture.gitFixture({
    'bin/x.js': 'module.exports = 1;\n',
    'tests/x.test.js': "const { spawnSync } = require('node:child_process');\nspawnSync('node', ['bin/x.js']);\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-v11-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(cachePath, JSON.stringify({ algorithmVersion: 11, records: { 'tests/x.test.js': { blobSha: 'stale', specs: [], readSpecs: [], dynamicCount: 0, scanError: null } } }));
  const result = S.loadOrBuildGraph(root, { roots: ['bin', 'tests'], cachePath });
  assert.equal(result.fromCache, 0, 'a v11 cache must not be reused');
  assert.ok(S.selectTests(result.graph, ['bin/x.js'], { tests: ['tests/x.test.js'] }).selected.has('tests/x.test.js'));
  fs.rmSync(cachePath, { force: true });
});

test('exec-reference edges: path.join(ROOT,...), template, concatenation, and a plain array literal each select the spawning test with exec: true', () => {
  const root = pmkFixture.mkFixture({
    'bin/a.js': 'process.exit(0);\n',
    'bin/b.js': 'process.exit(0);\n',
    'bin/c.js': 'process.exit(0);\n',
    'bin/d.sh': 'exit 0\n',
    'tests/a.test.js': "const path = require('node:path');\nconst { spawnSync } = require('node:child_process');\nconst ROOT = path.join(__dirname, '..');\nspawnSync('node', [path.join(ROOT, 'bin', 'a.js')]);\n",
    'tests/b.test.js': "const path = require('node:path');\nconst { spawnSync } = require('node:child_process');\nconst ROOT = path.join(__dirname, '..');\nspawnSync('node', [`${ROOT}/bin/b.js`]);\n",
    'tests/c.test.js': "const path = require('node:path');\nconst { spawnSync } = require('node:child_process');\nconst ROOT = path.join(__dirname, '..');\nspawnSync('node', [ROOT + '/bin/c.js']);\n",
    'tests/d.test.js': "const { spawnSync } = require('node:child_process');\nspawnSync('bash', ['bin/d.sh']);\n",
    'tests/none.test.js': "const x = 'bin/missing.js'; const y = '../bin/nope.sh'; module.exports = [x, y];\n",
  });
  const graph = S.buildGraph(root, { roots: ['bin', 'tests'] });
  const tests = ['a', 'b', 'c', 'd', 'none'].map((n) => `tests/${n}.test.js`);
  for (const [changed, owner] of [['bin/a.js', 'a'], ['bin/b.js', 'b'], ['bin/c.js', 'c'], ['bin/d.sh', 'd']]) {
    const result = S.selectTests(graph, [changed], { tests });
    assert.deepEqual([...result.selected], [`tests/${owner}.test.js`], changed);
    assert.deepEqual(result.byReason.get(`tests/${owner}.test.js`), { via: changed, depth: 1, exec: true }, changed);
    assert.deepEqual(result.unmapped, [], changed);
  }
  assert.ok(!graph.execEdges.has('tests/none.test.js'), 'a literal naming a non-existent file is ignored');
  assert.equal(graph.dynamicCounts.size, 0, 'exec literals never inflate dynamicCount');
  assert.equal(graph.undeclaredSourceReads.size, 0);
});

test('exec-reference edges reach a test transitively through a helper that spawns the script, and survive serialize/deserialize', () => {
  const { serializeGraph, deserializeGraph } = require('../../../tools/test-impact-graph');
  const root = pmkFixture.mkFixture({
    'bin/run.js': 'process.exit(0);\n',
    'tests/helpers/spawn.js': "const path = require('node:path');\nmodule.exports = path.join(__dirname, '..', '..', 'bin', 'run.js');\n",
    'tests/t.test.js': "require('./helpers/spawn.js');\n",
  });
  const graph = S.buildGraph(root, { roots: ['bin', 'tests'] });
  for (const g of [graph, deserializeGraph(JSON.parse(JSON.stringify(serializeGraph(graph))))]) {
    const result = S.selectTests(g, ['bin/run.js'], { tests: ['tests/t.test.js'] });
    assert.ok(result.selected.has('tests/t.test.js'));
    assert.deepEqual(result.unmapped, []);
    assert.deepEqual([...g.execReverse.get('bin/run.js')], ['tests/helpers/spawn.js']);
  }
});

// Two spellings of "run this repo's lint" produced no exec
// edge, so the lint's contract test was never selected when the lint changed. `binScript` is
// the resolver repo-root-join-lint FORCES on new repo-root call sites; the nested path call is
// the inline spelling the same lint accepts. Both name a script in the tree's bin directory,
// whose directory NAME is the tree's own to choose, so the candidate is the layout-neutral
// `tools/<name>` and tools/test-impact-graph-children.js#resolveExecSpec decides which exists.
test('exec-reference edges: a binScript(name, dirname) spawn and a nested path call each select the spawning test', () => {
  const root = pmkFixture.mkFixture({
    [`${S.BIN_DIR}/foo-lint.js`]: 'process.exit(0);\n',
    [`${S.BIN_DIR}/nested-lint.js`]: 'process.exit(0);\n',
    'tests/bin-script.test.js': "const { binScript } = require('../shared/repo-root');\nconst { spawnSync } = require('node:child_process');\nspawnSync(process.execPath, [binScript('foo-lint.js', __dirname)]);\n",
    'tests/nested-call.test.js': `const path = require('node:path');\nconst { spawnSync } = require('node:child_process');\nconst LINT = path.join(path.resolve(__dirname, '..'), '${S.BIN_DIR}', 'nested-lint.js');\nspawnSync(process.execPath, [LINT]);\n`,
  });
  const graph = S.buildGraph(root, { roots: [S.BIN_DIR, 'tests'] });
  const tests = ['tests/bin-script.test.js', 'tests/nested-call.test.js'];
  for (const [changed, owner] of [[`${S.BIN_DIR}/foo-lint.js`, 'bin-script'], [`${S.BIN_DIR}/nested-lint.js`, 'nested-call']]) {
    const result = S.selectTests(graph, [changed], { tests });
    assert.deepEqual([...result.selected], [`tests/${owner}.test.js`], changed);
    assert.deepEqual(result.byReason.get(`tests/${owner}.test.js`), { via: changed, depth: 1, exec: true }, changed);
    assert.deepEqual(result.unmapped, [], changed);
  }
});

test('exec-reference edges: a binScript() name that is not a script, or is not a literal, is not an exec reference', () => {
  const root = pmkFixture.mkFixture({
    'bin/other-lint.js': 'process.exit(0);\n',
    'tests/no-edge.test.js': "const { binScript } = require('../shared/repo-root');\nconst NAME = 'other-lint.js';\nmodule.exports = [binScript('not-a-script.txt', __dirname), binScript(NAME, __dirname), binScript()];\n",
  });
  const graph = S.buildGraph(root, { roots: ['bin', 'tests'] });
  assert.equal(graph.execEdges.has('tests/no-edge.test.js'), false, 'a non-script name, a non-literal name and a bare call name no script');
  assert.equal(graph.childEdges.has('tests/no-edge.test.js'), false);
  assert.deepEqual([...S.selectTests(graph, ['bin/other-lint.js'], { tests: ['tests/no-edge.test.js'] }).selected], []);
});

test('planner: a spawned executable selects its test via exec; an executable with no inbound edge yields executable-unreached at component scope', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [`${S.BIN_DIR}/spawned.js`]: 'process.exit(0);\n',
    [`${S.CTM_DIR}/bin/lonely.js`]: 'process.exit(0);\n',
    [`${S.BIN_DIR}/lonely.sh`]: 'exit 0\n',
    [`${S.CTM_DIR}/tests-integration/spawn.test.js`]: `const path = require('node:path');\nconst { spawnSync } = require('node:child_process');\nspawnSync('node', [path.join(__dirname, ${path.posix.relative(`${S.CTM_DIR}/tests-integration`, S.BIN_DIR).split('/').map((seg) => `'${seg}'`).join(', ')}, 'spawned.js')]);\n`,
    [`${S.CTM_DIR}/tests/other.test.js`]: 'module.exports = 1;\n',
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, `${S.BIN_DIR}/spawned.js`), files[`${S.BIN_DIR}/spawned.js`] + '// edit\n');
  const spawned = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const row = spawned.dispositions.find((d) => d.file === `${S.CTM_DIR}/tests-integration/spawn.test.js`);
  assert.equal(row.disposition, 'run');
  assert.deepEqual(row.reasons, [{ via: `${S.BIN_DIR}/spawned.js`, depth: 1, exec: true }]);
  assert.deepEqual(spawned.uncertainty, []);
  fs.writeFileSync(path.join(root, `${S.BIN_DIR}/spawned.js`), files[`${S.BIN_DIR}/spawned.js`]);
  for (const [file, component] of [[`${S.CTM_DIR}/bin/lonely.js`, 'ctm'], [`${S.BIN_DIR}/lonely.sh`, 'root']]) {
    fs.writeFileSync(path.join(root, file), files[file] + (file.endsWith('.sh') ? '# edit\n' : '// edit\n'));
    const lonely = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
    assert.deepEqual(lonely.uncertainty, [{ file, reason: 'executable-unreached', fallback: 'component', component }], file);
    fs.writeFileSync(path.join(root, file), files[file]);
  }
});

test('a changed gate-infrastructure path yields exactly one named broad row, nothing else for that file', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    'tools/test-plan.js': 'module.exports = 1;\n',
    'bin/helper.js': 'module.exports = 1;\n',
    [`${S.CTM_DIR}/tests/uses-plan.test.js`]: "require('../../bin/test-plan');\n",
    [`${S.CTM_DIR}/tests/other.test.js`]: 'module.exports = 1;\n',
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'tools/test-plan.js'), files['tools/test-plan.js'] + '// edit\n');
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(plan.uncertainty, [{ file: 'tools/test-plan.js', reason: 'gate-infrastructure', fallback: 'broad' }]);
  assert.equal(plan.fallback, true);
  // A non-listed tools/*.js is still selected by graph reach, never broad by class.
  fs.writeFileSync(path.join(root, 'tools/test-plan.js'), files['tools/test-plan.js']);
  fs.writeFileSync(path.join(root, 'bin/helper.js'), files['bin/helper.js'] + '// edit\n');
  assert.ok(!buildPlan({ root, base: 'HEAD', mode: 'worktree' }).uncertainty.some((u) => u.fallback === 'broad' || u.reason === 'gate-infrastructure'));
});

test('a cache whose body is not a record map (e.g. an array) is ignored, not crashed on', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac6b-array-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(cachePath, JSON.stringify({ algorithmVersion: 5, records: [{ file: 'lib/a.js' }] }));
  const result = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(result.reparsed, 2);
  assert.equal(result.fromCache, 0);
});

test('a corrupt (non-JSON) cache file is ignored, not crashed on', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-ac6b-corrupt-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(cachePath, '{not valid json');
  const result = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(result.reparsed, 2);
  assert.equal(result.fromCache, 0);
});

test('a deleted file drops its record instead of being carried forward', () => {
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'lib/b.js': 'module.exports = 2;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-deleted-record-${process.pid}-${Date.now()}.json`);
  const first = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(first.reparsed, 3);
  fs.rmSync(path.join(root, 'lib/b.js'));
  const second = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath });
  assert.equal(second.reparsed, 0, 'no remaining file changed');
  assert.equal(second.fromCache, 2);
  assert.equal(second.graph.edges.has('lib/b.js'), false);
  const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal('lib/b.js' in raw.records, false, 'the merged records written back must drop the deleted file');
});

test('a non-git rootDir (blobShaMap unavailable) still reparses without crashing', () => {
  const root = pmkFixture.mkFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/x.test.js': "require('../lib/a.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-nongit-${process.pid}-${Date.now()}.json`);
  const failingBlobShaMap = () => { throw new Error('not a git repo'); };
  const first = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath, blobShaMapImpl: failingBlobShaMap });
  assert.equal(first.reparsed, 2);
  const second = S.loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath, blobShaMapImpl: failingBlobShaMap });
  assert.equal(second.reparsed, 2, 'without blob shas nothing can be proven unchanged, so every file reparses -- never a crash');
});

test('base graph cache identity includes the selected roots as well as the Git tree', () => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'left/a.js': 'module.exports = 1;\n',
    'right/b.js': 'module.exports = 2;\n',
  });
  const left = baseGraph(root, 'HEAD', ['left']);
  assert.ok(left.graph.edges.has('left/a.js'));
  assert.equal(left.graph.edges.has('right/b.js'), false);
  const right = baseGraph(root, 'HEAD', ['right']);
  assert.ok(right.graph.edges.has('right/b.js'), 'a same-tree cache built for left must not satisfy right');
  assert.equal(right.graph.edges.has('left/a.js'), false);
  const rightAgain = baseGraph(root, 'HEAD', ['right']);
  assert.equal(rightAgain.cacheHit, true, 'the same tree and roots reuse their own cache entry');
});

test('historical declaration applies the immutable base manifest to an argument site', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'lib/dynamic.js': "module.exports = require(process.argv[2]);\n",
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [
      { file: 'lib/dynamic.js', kind: 'argument' },
    ] }),
  });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-declaration-${process.pid}-${Date.now()}.json`);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  const result = baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath });
  assert.equal(result.graph.dynamicCounts.has('lib/dynamic.js'), false, 'the historical declaration removes declared uncertainty');
  assert.equal(result.graph.rawDynamicCounts.get('lib/dynamic.js'), 1, 'raw evidence is retained for self-dynamic selection');
});

test('historical declaration retains base resolves edges across a cache hit', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'lib/bridge.js': "module.exports = require(process.env.DEP);\n",
    'lib/dep.js': 'module.exports = 1;\n',
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [
      { file: 'lib/bridge.js', kind: 'resolves', resolves: ['lib/dep.js'] },
    ] }),
  });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-resolves-${process.pid}-${Date.now()}.json`);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  const cold = baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath });
  const warm = baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath });
  assert.ok(cold.graph.edges.get('lib/bridge.js')?.has('lib/dep.js'));
  assert.equal(cold.graph.dynamicCounts.has('lib/bridge.js'), false);
  assert.equal(warm.cacheHit, true);
  assert.ok(warm.graph.edges.get('lib/bridge.js')?.has('lib/dep.js'));
  assert.equal(warm.graph.rawDynamicCounts.get('lib/bridge.js'), 1);
});

test('historical declaration snapshots out-of-root files and terminal text reads', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'lib/reader.js': "const fs = require('node:fs'); const path = require('node:path'); fs.readFileSync(path.join(__dirname, '../assets/input.html'), 'utf8');\n",
    'tests/reader.test.js': "require('../lib/reader');\n",
    'assets/input.html': '<main>historical input</main>\n',
    'outside/argument.txt': 'this is deliberately neither JS nor JSON\n',
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [
      { file: 'outside/argument.txt', kind: 'argument' },
    ] }),
  });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-closure-${process.pid}-${Date.now()}.json`);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  const graph = baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath }).graph;
  assert.ok(graph.readEdges.get('lib/reader.js')?.has('assets/input.html'));
  const selection = S.selectTests(graph, ['assets/input.html'], { tests: ['tests/reader.test.js'] });
  assert.ok(selection.selected.has('tests/reader.test.js'), 'a historical text input reaches its reader through a terminal read edge');
});

test('historical declaration rejects an old raw-only cache and unsupported leaf types', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'module.exports = 1;\n' });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-old-cache-${process.pid}-${Date.now()}.json`);
  const tree = S.execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  fs.writeFileSync(cachePath, JSON.stringify({ tree, algorithmVersion: require('../../../tools/test-impact-graph').GRAPH_ALGORITHM_VERSION, graph: { edges: {}, dynamicCounts: {}, scanErrors: {}, readEdges: {} } }));
  const rebuilt = baseGraph(root, 'HEAD', ['lib'], { cachePath });
  assert.equal(rebuilt.cacheHit, false, 'the old envelope must not erase historical declaration evidence');
  assert.equal(baseGraph(root, 'HEAD', ['lib'], { cachePath }).cacheHit, true);
  fs.symlinkSync('/outside/the-repository', path.join(root, 'lib', 'outside-link'));
  pmkFixture.gitCommitAll(root, 'symlink');
  assert.throws(() => baseGraph(root, 'HEAD', ['lib'], { cachePath }), /unsupported leaf/);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
});

test('historical declaration isolates tracked spool/cache-name collisions from harness artifacts', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'cat-file.batch': 'historical file, not the transport spool\n',
    '.historical-parse-cache.json': '{"historical":true}\n',
  });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-collision-${process.pid}-${Date.now()}.json`);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  assert.ok(baseGraph(root, 'HEAD', ['lib'], { cachePath }).graph.edges.has('lib/a.js'));
});

test('historical declaration rejects manifest paths outside the immutable tree', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'lib/a.js': 'module.exports = 1;\n',
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [
      { file: '../outside-tree.js', kind: 'argument' },
    ] }),
  });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-traversal-${process.pid}-${Date.now()}.json`);
  const originalStatSync = fs.statSync;
  let escapedStats = 0;
  t.mock.method(fs, 'statSync', (candidate, ...args) => {
    if (String(candidate).endsWith('/outside-tree.js')) {
      escapedStats += 1;
      return { isFile: () => true };
    }
    return originalStatSync(candidate, ...args);
  });
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  assert.throws(() => baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath }), /immutable tree/);
  assert.equal(escapedStats, 0, 'membership validation rejects before the declaration validator can stat an escaped path');
  assert.equal(fs.existsSync(cachePath), false);
});

test('historical declaration rejects a cache envelope with malformed scan-error records', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'module.exports = 1;\n' });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-malformed-scan-${process.pid}-${Date.now()}.json`);
  const tree = S.execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  fs.writeFileSync(cachePath, JSON.stringify({
    version: 2, tree, roots: ['lib'], algorithmVersion: require('../../../tools/test-impact-graph').GRAPH_ALGORITHM_VERSION,
    graph: { edges: { 'lib/a.js': [] }, dynamicCounts: {}, scanErrors: { 'lib/a.js': 7 }, readEdges: {} }, rawDynamicCounts: {},
  }));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  assert.equal(baseGraph(root, 'HEAD', ['lib'], { cachePath }).cacheHit, false, 'malformed scan-error data must rebuild rather than erase fallback evidence');
});

test('historical declaration keeps a deleted base resolves dependency selected after the target changes its manifest', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    'bin/bridge.js': "module.exports = require(process.env.DEP);\n",
    'bin/deleted.js': 'module.exports = 1;\n',
    'tests/owner.test.js': "require('../bin/bridge');\n",
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [{ file: 'bin/bridge.js', kind: 'resolves', resolves: ['bin/deleted.js'] }] }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(path.join(root, 'bin/deleted.js'));
  fs.writeFileSync(path.join(root, 'bin/bridge.js'), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(root, 'tests/dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));
  pmkFixture.gitCommitAll(root, 'target removes declaration and dependency');
  const plan = buildPlan({ root, base: 'HEAD~1', mode: 'snapshot' });
  assert.equal(plan.dispositions.find((row) => row.file === 'tests/owner.test.js').disposition, 'run');
  assert.equal(plan.uncertainty.some((entry) => /dynamic-dependencies/.test(entry.reason)), false, 'target declarations never replace historical declared coverage with uncertainty');
});

test('historical declaration keeps an argument site declared when the target literalizes it and another file is deleted', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    'bin/bridge.js': "module.exports = require(process.env.DEP);\n",
    'bin/gone.js': 'module.exports = 1;\n',
    'tests/owner.test.js': "require('../bin/bridge');\n",
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [{ file: 'bin/bridge.js', kind: 'argument' }] }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(path.join(root, 'bin/gone.js'));
  fs.writeFileSync(path.join(root, 'bin/live.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(root, 'bin/bridge.js'), "module.exports = require('./live');\n");
  fs.writeFileSync(path.join(root, 'tests/dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));
  pmkFixture.gitCommitAll(root, 'target literalizes argument');
  const plan = buildPlan({ root, base: 'HEAD~1', mode: 'snapshot' });
  assert.equal(plan.dispositions.find((row) => row.file === 'tests/owner.test.js').disposition, 'run');
  assert.equal(plan.uncertainty.some((entry) => /dynamic-dependencies/.test(entry.reason)), false);
});

test('historical declaration retains declared test raw counts for cold and warm self-dynamic selection', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    'bin/prod.js': 'module.exports = 1;\n', 'bin/gone.js': 'module.exports = 1;\n',
    'tests/dynamic.test.js': "require(process.argv[2]);\n",
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [{ file: 'tests/dynamic.test.js', kind: 'argument' }] }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(path.join(root, 'bin/gone.js')); fs.writeFileSync(path.join(root, 'bin/prod.js'), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(root, 'tests/dynamic.test.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(root, 'tests/dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));
  pmkFixture.gitCommitAll(root, 'production plus deletion');
  const cold = buildPlan({ root, base: 'HEAD~1', mode: 'snapshot' });
  const warm = buildPlan({ root, base: 'HEAD~1', mode: 'snapshot' });
  for (const plan of [cold, warm]) assert.ok(plan.dispositions.find((row) => row.file === 'tests/dynamic.test.js').reasons.some((reason) => reason.selfDynamic));
  assert.equal(warm.snapshot.baseGraph.cacheHit, true);
});