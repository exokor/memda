'use strict';
// @test-inputs: ../tools/test-plan.js ../tools/lib-plan-ownership.js ../tools/lib-repo-layout.js ../tools/test-plan-consumer.js ../tools/test-impact-graph.js

//
// The planner used to lose a changed file in two opposite ways, and this file pins both closed:
//
// LOUD a changed file with no graph node at all reached the repo-wide broad fallback
// and scheduled every lane in the repository. An out-of-inventory TEST now
// self-selects; anything else resolves through the declared ownership
// table to its own component -- never to the repository.
// SILENT a file the graph PARSED but for which it found no inbound require/read/exec
// edge produced no row at all (tools/test-impact-graph.js#assembleGraphFromRecords
// seeds every scanned file into edges/reverse, so `!graph.edges.has(file)` is
// false for it and neither predicate fired). It is now named explicitly.
//
// Everything runs IN PROCESS against throwaway roots under os.tmpdir(): `buildPlan` is called
// directly, exactly as the CLI calls it -- no gate run, no service, no port, no planner subprocess,
// no real home. Fixture roots are asserted to sit under os.tmpdir() before the first write. The
// fixture's directory names come from the layout table and from binDirName(), never from a literal
// (tools/layout-literal-lint.js), so the same test is meaningful in the OSS export.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');
const { componentFor, layoutFor, projectDirs } = require('../tools/lib-repo-layout');
const {
  PLAN_OWNERSHIP_DECLARED_DEFAULT, OWNERSHIP_FILE, planOwnershipDeclared,
  readOwnershipDeclarations, resolveOwnership,
} = require('../tools/lib-plan-ownership');
const { GATE_INFRASTRUCTURE_PATHS, buildPlan } = require('../tools/test-plan');
const { requiredPlanFiles, validatePlan } = require('../tools/test-plan-consumer');

const REPO_ROOT = path.resolve(__dirname, '..');
const LAYOUT_DIRS = projectDirs(REPO_ROOT);
// A graph root in this tree: the case needs a file the graph PARSED.
const CTM_DIR = LAYOUT_DIRS.ctm;
// The script directory's NAME in this tree ('bin' here, renamed by the export): a fixture that
// models the repository lays out `<fixture>/<binDirName()>/...`.
const BIN_DIR = binDirName(__dirname);
// A directory in NO project root and NO graph root: the exact shape these rules exist for. The layout
// table names it nowhere, so inventory() cannot see it and the graph never scans it.
//
// The name is DELIBERATELY SYNTHETIC. It used to be `plugins/relay`, which stopped being true the
// moment `plugins/relay` became a gate project of its own: the layout table
// then resolved it, inventory() discovered its tests, and those rules stopped testing the
// shape they exist for. A `plugins/<name>` that no NAME_TO_PROJECT key will ever carry keeps the
// same meaning through any future "make plugins/<other> a project" change.
const UNOWNED_DIR = 'plugins/unowned-fixture';

const UNOWNED_TEST = `${UNOWNED_DIR}/tests/unowned-owner.test.js`;
const UNOWNED_SOURCE = `${UNOWNED_DIR}/src/client.js`;
// The declared fixture's own prefix, DELIBERATELY synthetic for the same reason as UNOWNED_DIR: no
// path-map pair names it, so the export leaves both the glob and the file path exactly as written.
//
// It used to be `tools/lib/**` beside a fictional `lib/shared-helper.js`. `tools/lib/` IS a path-map source
// (`tools/lib/` -> `tools/lib/`), and the transform rewrites a GLOB under a source root unconditionally
// while a FILE path is only moved when the file EXISTS (`ctx.exists` -- the oracle that keeps an
// ordinary string from being mangled). So in the OSS export the row became `tools/lib/**` while the
// path stayed `lib/shared-helper.js`, and the row stopped matching its own file: cases 1 and 9 went
// red with `source: 'component'` where they expect `source: 'declared'`. The asymmetry is the
// transform's business, not this fixture's, and a prefix no path-map pair names cannot drift with
// it.
const DECLARED_DIR = 'fixtures/declared';
const DECLARED_SOURCE = `${DECLARED_DIR}/shared-helper.js`;
const IGNORED_SOURCE = 'tooling/generated-report.js';
const ZERO_INBOUND = `${CTM_DIR}/eval/zero-inbound-helper.js`;
const STRANGER_TEST = `${CTM_DIR}/tests/stranger.test.js`;

const TEST_SOURCE = "const test = require('node:test');\ntest('fixture', () => {});\n";
const SOURCE = "module.exports = { value: 'v1' };\n";

// The declared ownership table the fixture worlds below carry: one `project:` row (the shape this
// tree's own seed uses for the shared lint mask), one `phase:` row and one `ignore` row.
const DECLARATIONS = Object.freeze([
  { glob: `${DECLARED_DIR}/**`, owns: 'project:root', reason: 'the shared helpers are run by the root lane' },
  { glob: 'tooling/**', owns: 'ignore', reason: 'generated tooling output has no test owner' },
  { glob: `${UNOWNED_DIR}/src/**`, owns: 'project:root', reason: "the unowned fixture's client is run by the root lane" },
]);

function tmpRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()), `fixture root escaped os.tmpdir(): ${root}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFile(root, rel, content) {
  const absolute = path.join(root, rel);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

// A bare root carrying only the declaration table: enough for resolveOwnership / readOwnershipDeclarations.
function tableRoot(t, raw) {
  const root = tmpRoot(t, 'plan-ownership-table-');
  if (raw !== undefined) fs.writeFileSync(path.join(root, OWNERSHIP_FILE), raw);
  return root;
}

// `maxBuffer` is explicit because `git ls-files` over THIS tree is past spawnSync's 1 MiB
// default: the child is killed with ENOBUFS, `result.status` is null and `result.stderr` is
// empty, so the assertion failed with a bare `null !== 0` and no diagnosis. The tracked listing is
// ~1 MiB today and only grows; the cap is the same wide,
// repo-wide value the neighbouring whole-tree listings use (the export source-pins test,
// tests/env-name-collisions.test.js). The spawn error is reported too: an empty `failed:` line
// is exactly what made this unreadable the first time.
function git(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...sanitizedGitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${result.stderr}${result.error ? `\n${result.error.code}: ${result.error.message}` : ''}`);
  return result.stdout.trim();
}

// A throwaway git world holding the given files, committed as its base. The caller edits a file and
// plans `--mode worktree --base HEAD`: the planner CLI's own invocation, called in process.
function makeWorld(t, files) {
  const root = tmpRoot(t, 'plan-ownership-world-');
  for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);
  git(['init', '-q'], root);
  git(['config', 'user.email', 'fixture@example.com'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['add', '.'], root);
  git(['commit', '-qm', 'base'], root);
  return root;
}

function planWorld(root) {
  return buildPlan({ root, base: 'HEAD', mode: 'worktree' });
}

function edit(root, rel) {
  const absolute = path.join(root, rel);
  fs.writeFileSync(absolute, `${fs.readFileSync(absolute, 'utf8')}\n// changed\n`);
}

// The planner reads PLAN_OWNERSHIP_DECLARED at CALL time, so a case can set it for its own plan.
function withFlag(value, run) {
  const envVar = 'PLAN_OWNERSHIP_DECLARED';
  const existed = Object.hasOwn(process.env, envVar);
  const prior = process.env[envVar];
  if (value === undefined) delete process.env[envVar]; else process.env[envVar] = value;
  try { return run(); } finally { if (existed) process.env[envVar] = prior; else delete process.env[envVar]; }
}

const uncertaintyFor = (plan, file) => plan.uncertainty.filter((row) => row.file === file);
const ownershipFor = (plan, file) => (plan.ownership || []).filter((row) => row.file === file);
const dispositionOf = (plan, file) => plan.dispositions.find((row) => row.file === file);
const broadRows = (plan) => plan.uncertainty.filter((row) => row.fallback === 'broad');

function worldFiles(declarations = DECLARATIONS) {
  return {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    ...(declarations && { [OWNERSHIP_FILE]: JSON.stringify({ planning: { ownership: declarations } }) }),
    [UNOWNED_TEST]: TEST_SOURCE,
    [UNOWNED_SOURCE]: SOURCE,
    [DECLARED_SOURCE]: SOURCE,
    [IGNORED_SOURCE]: SOURCE,
    [ZERO_INBOUND]: SOURCE,
    [STRANGER_TEST]: TEST_SOURCE,
  };
}

// ── the resolver ───────────────────────────────────────────────────

test('resolveOwnership: a declaration names the owner, the first matching row wins, and rule is the glob', (t) => {
  const root = tableRoot(t, JSON.stringify({
    planning: {
      ownership: [
        { glob: `${UNOWNED_DIR}/src/client.js`, owns: 'phase:fixture-lint', reason: "the unowned fixture's client is checked by the fixture lint phase" },
        { glob: `${UNOWNED_DIR}/**`, owns: 'project:root', reason: "the unowned fixture's package is run by the root lane" },
        { glob: `${DECLARED_DIR}/**`, owns: 'project:root', reason: 'shared helpers' },
      ],
    },
  }));
  assert.deepEqual(resolveOwnership(UNOWNED_SOURCE, root), { owns: 'phase:fixture-lint', source: 'declared', rule: `${UNOWNED_DIR}/src/client.js` });
  assert.deepEqual(resolveOwnership(`${UNOWNED_DIR}/src/other.js`, root), { owns: 'project:root', source: 'declared', rule: `${UNOWNED_DIR}/**` });
  assert.deepEqual(resolveOwnership(DECLARED_SOURCE, root), { owns: 'project:root', source: 'declared', rule: `${DECLARED_DIR}/**` });
});

test('resolveOwnership: an undeclared path resolves to its own component, and null is never returned', (t) => {
  const root = tableRoot(t, JSON.stringify({ planning: { ownership: DECLARATIONS } }));
  const table = layoutFor(root);
 // DECLARATIONS matches tools/lib/**, tooling/** and the unowned fixture's client: none of the files below is one of
 // them, so every answer here is the fallback, not a declared row.
  for (const file of [`${UNOWNED_DIR}/tests/unowned-owner.test.js`, `${CTM_DIR}/lib/only-known-by-layout.js`, `${LAYOUT_DIRS['memda']}/lib/agent.js`, 'README.md']) {
    const resolved = resolveOwnership(file, root);
    assert.deepEqual(resolved, { owns: `project:${componentFor(file, table)}`, source: 'component', rule: null });
    assert.equal(typeof resolved.owns, 'string');
    assert.notEqual(resolved.owns, null);
  }
});

test('readOwnershipDeclarations: an absent file, an absent section and an absent key all declare nothing', (t) => {
  const absent = tableRoot(t, undefined);
  assert.deepEqual(readOwnershipDeclarations(absent), []);
  const noSection = tableRoot(t, JSON.stringify({ landing: { target: 'main' } }));
  assert.deepEqual(readOwnershipDeclarations(noSection), []);
  const noKey = tableRoot(t, JSON.stringify({ planning: { gates: [] } }));
  assert.deepEqual(readOwnershipDeclarations(noKey), []);
  const empty = tableRoot(t, JSON.stringify({ planning: { ownership: [] } }));
  assert.deepEqual(readOwnershipDeclarations(empty), []);
  assert.deepEqual(resolveOwnership(UNOWNED_SOURCE, empty), {
    owns: `project:${componentFor(UNOWNED_SOURCE, layoutFor(empty))}`, source: 'component', rule: null,
  });
});

test('readOwnershipDeclarations: a malformed row is refused loudly, naming the row', (t) => {
  const row = { glob: 'tools/lib/**', owns: 'project:root', reason: 'ok' };
  const cases = [
    [[{ glob: 'tools/lib/**', owns: 'project:root' }], /\[0\] must carry exactly glob, owns, reason/],
    [[{ ...row, note: 'extra' }], /\[0\] must carry exactly glob, owns, reason/],
    [[{ ...row, reason: '   ' }], /\[0\] reason must be a non-empty string/],
    [[{ ...row, reason: 7 }], /\[0\] reason must be a non-empty string/],
    [[{ ...row, owns: 'broad' }], /\[0\] owns must be "project:<id>", "phase:<name>" or "ignore"/],
    [[{ ...row, owns: 'project:' }], /\[0\] owns must be "project:<id>", "phase:<name>" or "ignore"/],
    [[{ ...row, owns: 'Project:root' }], /\[0\] owns must be "project:<id>", "phase:<name>" or "ignore"/],
    [[{ ...row, owns: null }], /\[0\] owns must be "project:<id>", "phase:<name>" or "ignore"/],
    [[{ ...row, glob: '' }], /\[0\] glob must be a repo-relative pattern/],
    [[{ ...row, glob: '/abs/**' }], /\[0\] glob must be a repo-relative pattern/],
    [[{ ...row, glob: '../escape.js' }], /\[0\] glob must be a repo-relative pattern/],
    [[{ ...row, glob: 'lib/./x.js' }], /\[0\] glob must be a repo-relative pattern/],
    [[{ ...row, glob: 'lib\\**' }], /\[0\] glob must be a repo-relative pattern/],
    [[{ ...row, glob: 3 }], /\[0\] glob must be a repo-relative pattern/],
    [[row, 'not-an-object'], /\[1\] must be an object/],
    ['tools/lib/**', /planning\.ownership must be an array/],
    [null, /planning\.ownership must be an array/],
  ];
  for (const [ownership, expected] of cases) {
    const root = tableRoot(t, JSON.stringify({ planning: { ownership } }));
    assert.throws(() => readOwnershipDeclarations(root), (error) => {
      assert.match(error.message, new RegExp(`^${OWNERSHIP_FILE.replace('.', '\\.')} `));
      assert.match(error.message, expected);
      return true;
    }, `expected ${JSON.stringify(ownership)} to be refused`);
  }
  const notObject = tableRoot(t, '[]');
  assert.throws(() => readOwnershipDeclarations(notObject), /must be a JSON object/);
  const notJson = tableRoot(t, '{ not json');
  assert.throws(() => readOwnershipDeclarations(notJson), /is not readable JSON/);
  const sectionNotObject = tableRoot(t, JSON.stringify({ planning: [] }));
  assert.throws(() => readOwnershipDeclarations(sectionNotObject), /planning must be an object/);
});

test('planOwnershipDeclared: default ON, read at call time, and only the literal 0 turns it off', () => {
  assert.equal(PLAN_OWNERSHIP_DECLARED_DEFAULT, true);
  assert.equal(planOwnershipDeclared({}), true);
  assert.equal(planOwnershipDeclared({ PLAN_OWNERSHIP_DECLARED: undefined }), true);
  assert.equal(planOwnershipDeclared({ PLAN_OWNERSHIP_DECLARED: '' }), true);
  assert.equal(planOwnershipDeclared({ PLAN_OWNERSHIP_DECLARED: '1' }), true);
  assert.equal(planOwnershipDeclared({ PLAN_OWNERSHIP_DECLARED: '0 ' }), true);
  assert.equal(planOwnershipDeclared({ PLAN_OWNERSHIP_DECLARED: 'false' }), true);
  assert.equal(planOwnershipDeclared({ PLAN_OWNERSHIP_DECLARED: '0' }), false);
  assert.equal(withFlag(undefined, () => planOwnershipDeclared()), true);
  assert.equal(withFlag('0', () => planOwnershipDeclared()), false);
});

test('this tree declares real owners: every row is well formed and the shared lint mask resolves to its own row', (t) => {
  const rows = readOwnershipDeclarations(REPO_ROOT);
  assert.ok(rows.length >= 1, 'seeds the table; the table fills it in');
  for (const row of rows) {
    assert.equal(typeof row.reason, 'string');
    assert.ok(row.reason.trim().length > 0, `every row carries a reason (${row.glob})`);
    assert.ok(!path.posix.isAbsolute(row.glob), `${row.glob} is repo-relative`);
    assert.ok(!row.glob.split('/').includes('..'), `${row.glob} does not escape the repository`);
    assert.match(row.owns, /^(?:project|phase):[a-z0-9][a-z0-9-]*$|^ignore$/, `${row.glob} owns in the declared vocabulary`);
  }
 // The seed's own example: the shared lint mask is required by the tools/ lints, which is why the
 // declaration exists. A file that resolves `declared` is what makes the row load-bearing.
  const mask = 'tools/lib/lint-mask.js';
  assert.ok(fs.existsSync(path.join(REPO_ROOT, mask)), `${mask} exists`);
  const resolved = resolveOwnership(mask, REPO_ROOT);
  assert.equal(resolved.source, 'declared', `${mask} is owned by a declared row (got ${JSON.stringify(resolved)})`);
  assert.equal(resolved.owns, 'project:root');
 // ...and an undeclared path still resolves to the layout's own component, which is what keeps a
 // plan readable by tools/test-plan-consumer.js (it refuses a row whose project is not the layout's).
  for (const file of [`${CTM_DIR}/eval/zero-inbound-helper.js`, `${LAYOUT_DIRS['memda']}/lib/agent.js`]) {
    assert.deepEqual(resolveOwnership(file, REPO_ROOT), {
      owns: `project:${componentFor(file, layoutFor(REPO_ROOT))}`, source: 'component', rule: null,
    });
  }
});

// ── the plan ──────────────────────────────────────────────

test('a changed test outside every inventory root self-selects and never widens to broad', (t) => {
  const root = makeWorld(t, worldFiles(null));
  edit(root, UNOWNED_TEST);
  const plan = planWorld(root);

  assert.equal(dispositionOf(plan, UNOWNED_TEST).disposition, 'run');
  assert.deepEqual(dispositionOf(plan, UNOWNED_TEST).reasons, [{ unownedTestSelfSelect: true }]);
  assert.deepEqual(uncertaintyFor(plan, UNOWNED_TEST), [], 'the file is not uncertain: it is selected');
  assert.deepEqual(ownershipFor(plan, UNOWNED_TEST), [], 'the file is not an unowned path: the rule owns it');
  assert.deepEqual(broadRows(plan), []);
  assert.equal(plan.fallback, false, 'one out-of-inventory test does not schedule every lane in the tree');
  assert.equal(plan.dispositions.filter((row) => row.disposition === 'run').length, 1);
 // The gate's own obligation set names the file: it can never be silently dropped.
  assert.ok(requiredPlanFiles(plan).includes(UNOWNED_TEST), `requiredPlanFiles() names the self-selected test (got ${JSON.stringify(requiredPlanFiles(plan))})`);
  assert.doesNotThrow(() => validatePlan(plan));
});

test('a changed non-test file with no graph node names its owner, never the repository', (t) => {
  const root = makeWorld(t, worldFiles(null));
  edit(root, UNOWNED_SOURCE);
  const plan = planWorld(root);

  assert.deepEqual(uncertaintyFor(plan, UNOWNED_SOURCE), [{
    file: UNOWNED_SOURCE, reason: 'unowned-path', fallback: 'component', component: componentFor(UNOWNED_SOURCE, layoutFor(root)),
  }]);
  assert.deepEqual(ownershipFor(plan, UNOWNED_SOURCE), [{ file: UNOWNED_SOURCE, owns: 'project:root', source: 'component', rule: null }]);
  assert.deepEqual(broadRows(plan), [], 'adds no broad producer');
  assert.equal(plan.fallback, true, 'the fallback is the file component, not the repository');
  assert.ok(plan.uncertainty.every((row) => row.fallback === 'component'));
});

test('a declared row owns the path, and a declared ignore selects nothing and is printed', (t) => {
  const root = makeWorld(t, worldFiles());
  edit(root, DECLARED_SOURCE);
  edit(root, IGNORED_SOURCE);
  const plan = planWorld(root);

  assert.deepEqual(ownershipFor(plan, DECLARED_SOURCE), [{ file: DECLARED_SOURCE, owns: 'project:root', source: 'declared', rule: `${DECLARED_DIR}/**` }]);
  assert.deepEqual(uncertaintyFor(plan, DECLARED_SOURCE), [{
    file: DECLARED_SOURCE, reason: 'unowned-path', fallback: 'component', component: componentFor(DECLARED_SOURCE, layoutFor(root)),
  }]);
  assert.deepEqual(ownershipFor(plan, IGNORED_SOURCE), [{ file: IGNORED_SOURCE, owns: 'ignore', source: 'declared', rule: 'tooling/**' }]);
  assert.deepEqual(plan.declaredIgnored, [{ file: IGNORED_SOURCE, rule: 'tooling/**', reason: DECLARATIONS[1].reason }]);
  assert.deepEqual(uncertaintyFor(plan, IGNORED_SOURCE), [], 'a declared ignore selects nothing and claims nothing');
  assert.equal(dispositionOf(plan, IGNORED_SOURCE), undefined);
  assert.deepEqual(broadRows(plan), []);
  assert.doesNotThrow(() => validatePlan(plan));
});

test('a parsed file with zero inbound edges is named, and the mechanism it replaces is pinned', (t) => {
  const root = makeWorld(t, worldFiles(null));
  edit(root, ZERO_INBOUND);
  const plan = planWorld(root);

  assert.deepEqual(uncertaintyFor(plan, ZERO_INBOUND), [{
    file: ZERO_INBOUND, reason: 'zeroInbound', fallback: 'component', component: componentFor(ZERO_INBOUND, layoutFor(root)),
  }]);
  assert.deepEqual(ownershipFor(plan, ZERO_INBOUND), [], 'zeroInbound is its own state: it is not an unowned path');
  assert.deepEqual(broadRows(plan), []);

 // The mechanism, pinned rather than trusted: the graph SEEDS every parsed file into `edges` with
 // an empty set, so the older `!graph.edges.has(file)` test cannot see this file at all -- which is
 // why the row has to be decided from the inbound-edge maps instead.
  const graphLib = require('../tools/test-impact-graph');
  const { graph } = graphLib.loadOrBuildGraph(root, { roots: graphLib.DEFAULT_ROOTS });
  assert.equal(graph.edges.has(ZERO_INBOUND), true, 'the file IS a graph node, with no inbound require edge');
  assert.equal(graph.reverse.get(ZERO_INBOUND).size, 0);
  assert.equal(graph.readReverse?.get(ZERO_INBOUND)?.size ?? 0, 0);
  assert.equal(graph.execReverse?.get(ZERO_INBOUND)?.size ?? 0, 0);
});

test('a mixed change set names every unowned change exactly once, and no row is broad', (t) => {
  const root = makeWorld(t, worldFiles());
  edit(root, UNOWNED_TEST);
  edit(root, UNOWNED_SOURCE);
  edit(root, DECLARED_SOURCE);
  edit(root, IGNORED_SOURCE);
  edit(root, ZERO_INBOUND);
  const plan = planWorld(root);

 // One row per array per file: uncertainty[] carries the fallback, ownership[] the owner and
 // declaredIgnored[] the declared nil, so a declared file is deliberately in two of them. What must
 // never happen is a changed file missing from all of them, or named twice within one.
  const selfSelected = plan.dispositions.filter((row) => row.reasons.some((reason) => reason.unownedTestSelfSelect)).map((row) => row.file);
  for (const [label, files] of [['uncertainty', plan.uncertainty.map((row) => row.file)], ['ownership', plan.ownership.map((row) => row.file)], ['declaredIgnored', plan.declaredIgnored.map((row) => row.file)], ['self-selected', selfSelected]]) {
    assert.equal(new Set(files).size, files.length, `${label}[] names each file once (got ${JSON.stringify(files)})`);
  }
  const named = new Set([...plan.uncertainty.map((row) => row.file), ...plan.ownership.map((row) => row.file), ...plan.declaredIgnored.map((row) => row.file), ...selfSelected]);
  assert.deepEqual([...named].sort(), [UNOWNED_TEST, UNOWNED_SOURCE, DECLARED_SOURCE, IGNORED_SOURCE, ZERO_INBOUND].sort());
  assert.deepEqual(broadRows(plan), []);
  assert.deepEqual(plan.uncertainty.filter((row) => row.reason === 'zeroInbound').map((row) => row.file), [ZERO_INBOUND]);
  assert.deepEqual(plan.declaredIgnored.map((row) => row.file), [IGNORED_SOURCE]);
  assert.doesNotThrow(() => validatePlan(plan));
});

test('gate infrastructure is unchanged: it still pushes the repo-wide broad row and is given no owner', (t) => {
  const files = worldFiles(null);
  const gate = GATE_INFRASTRUCTURE_PATHS.find((entry) => entry.endsWith('.js') && !entry.startsWith('tests/'));
  files[gate] = SOURCE;
  const root = makeWorld(t, files);
  edit(root, gate);
  const plan = planWorld(root);

  assert.deepEqual(uncertaintyFor(plan, gate), [{ file: gate, reason: 'gate-infrastructure', fallback: 'broad' }]);
  assert.deepEqual(ownershipFor(plan, gate), [], 'the one class that must never narrow is never given a component owner');
  assert.deepEqual(plan.declaredIgnored, []);
  assert.equal(plan.fallback, true);
});

test('with PLAN_OWNERSHIP_DECLARED=0 the plan is the pre-change plan, field for field', (t) => {
  const root = makeWorld(t, worldFiles(null));
  edit(root, UNOWNED_TEST);
  edit(root, UNOWNED_SOURCE);
  edit(root, ZERO_INBOUND);

  const before = planWorld(root);                       // flag ON (the default in source)
  const after = withFlag('0', () => planWorld(root));    // flag OFF: the pre-change planner

  assert.equal(Object.hasOwn(before, 'ownership'), true);
  assert.equal(Object.hasOwn(before, 'declaredIgnored'), true);
  assert.equal(Object.hasOwn(after, 'ownership'), false, 'flag off: no ownership[]');
  assert.equal(Object.hasOwn(after, 'declaredIgnored'), false, 'flag off: no declaredIgnored[]');
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).filter((key) => key !== 'ownership' && key !== 'declaredIgnored').sort());

 // The pre-change answers, exactly: an unowned `.js` is `unmapped-executable-input` + repo-wide
 // broad -- including the out-of-inventory test, which had no row of its own and never ran -- a
 // parsed zero-inbound file is silent, and nothing self-selects.
  assert.deepEqual(uncertaintyFor(after, UNOWNED_SOURCE), [{ file: UNOWNED_SOURCE, reason: 'unmapped-executable-input', fallback: 'broad' }]);
  assert.deepEqual(uncertaintyFor(after, UNOWNED_TEST), [{ file: UNOWNED_TEST, reason: 'unmapped-executable-input', fallback: 'broad' }]);
  assert.deepEqual(uncertaintyFor(after, ZERO_INBOUND), [], 'flag off: the silent state is silent');
  assert.deepEqual(broadRows(after).map((row) => row.file).sort(), [UNOWNED_SOURCE, UNOWNED_TEST].sort());
  assert.equal(dispositionOf(after, UNOWNED_TEST), undefined, 'flag off: the out-of-inventory test has no row at all -- it never runs');
  assert.equal(after.dispositions.some((row) => row.reasons.some((reason) => reason.unownedTestSelfSelect)), false);
  assert.equal(broadRows(before).length, 0);
});

// ── Every top-level directory is accounted for ───────
//
// The table above is only worth what it covers, so this case reads THIS tree -- not a fixture --
// and fails when a top-level directory is neither scanned by the graph nor named by a row. The
// enumeration comes from git, so no directory name is spelled here (tools/layout-literal-lint.js) and
// the case means the same thing in the OSS export, whose layout is `packages/*` + `tools/`.

// The graph roots the planner scans: tools/test-impact-graph.js#DEFAULT_ROOTS plus the extra roots
// spelled inline at tools/test-plan.js:669-670 (`tests`, `tests-integration`, `storage`, and each
// workspace project directory). The planner does not export that list, so it is restated here
// deliberately: this test is the pin, and adding a directory to the roots is exactly the move
// it exists to make visible rather than silent.
function plannerGraphRoots(root = REPO_ROOT) {
  const graphLib = require('../tools/test-impact-graph');
  return new Set([...graphLib.DEFAULT_ROOTS, 'tests', 'tests-integration', 'storage', ...Object.values(projectDirs(root))]);
}

// The tracked top-level directories of the tree -- the tree's own enumeration,
// `git ls-files | awk -F/ 'NF>1 {print $1}' | sort -u`, taken through git so the list is the
// tree's, not this file's. A vendored/installed directory (`node_modules`) is git-ignored, so it is
// never in this list and never a planner input: it is accounted for by exclusion at its source, not
// skipped silently here. Files at the repository root have no directory to declare.
function trackedTopLevelDirectories(root) {
  const dirs = new Set();
  for (const file of git(['ls-files'], root).split('\n')) {
    const slash = file.indexOf('/');
    if (slash > 0) dirs.add(file.slice(0, slash));
  }
  return [...dirs].sort();
}

// A directory is accounted for when the graph scans it -- as a root, or as a subdirectory of one,
// which is why the roots are compared by their leading path segment (the export nests them under a
// parent directory) -- or when a declaration row owns a file in it.
function unaccountedTopLevelDirectories(root, dirs) {
  const heads = new Set([...plannerGraphRoots(root)].map((dir) => dir.split('/')[0]));
  return dirs.filter((dir) => !heads.has(dir) && resolveOwnership(`${dir}/probe.js`, root).source !== 'declared');
}

// ── the table must agree with the layout ────────────────────────────
//
// A declaration is only safe while it says what the layout already says. tools/test-plan-consumer.js
// #validatePlan rejects any plan whose component fallback disagrees with componentFor(file), so a
// declaration that has drifted out from under a layout change does not merely mis-route a file --
// it makes the gate REFUSE, for every unowned file under that glob. This was found the hard way:
// making plugins/relay a project silently invalidated the plugins/** row, and a relay lockfile
// change went from "runs nothing" to "planner output invalid", which is a hard failure.
//
// This pins the invariant at its source: every project directory the layout knows about must
// resolve, through the declared table, to that same project. A drift would have failed here.
test('every layout project directory resolves, through the declared table, to that same project', () => {
  const dirs = projectDirs(REPO_ROOT);
  const checked = [];
  for (const [id, dir] of Object.entries(dirs)) {
    if (!dir) continue; // the export drops projects this tree does not carry
    const probe = `${dir}/unowned-probe.js`;
    const resolved = resolveOwnership(probe, REPO_ROOT);
    assert.equal(resolved.owns, `project:${id}`,
      `${probe} resolves to ${resolved.owns} (source ${resolved.source}), but the layout resolves the directory to project:${id}; a plan that disagrees with componentFor is refused by test-plan-consumer`);
    checked.push(id);
  }
 // Non-vacuity, DERIVED from the tree instead of tuned to one: the loop above must have resolved
 // EVERY project directory this tree carries (a condition that swallowed one would hide it), and
 // the tree must carry more than one, so the agreement is exercised as a table rather than on a
 // single row. The floor is a lower bound only, never a count tuned to one particular tree.
  const carried = Object.entries(dirs).filter(([, dir]) => dir).map(([id]) => id);
  assert.deepEqual(checked, carried, `the check resolved every project directory this tree carries (${JSON.stringify(carried)})`);
  assert.ok(carried.length >= 2, `the check is not vacuous: covered ${JSON.stringify(checked)}`);
});

test('every top-level directory in this tree is a graph root, a project directory, or declared', () => {
  const dirs = trackedTopLevelDirectories(REPO_ROOT);
 // Non-vacuity, DERIVED from the tree instead of tuned to one: every top-level directory the
 // planner scans has to be in the enumeration (a listing that lost one -- a wrong cwd, a shallow
 // clone -- is red), and the tree has to carry more than one directory. The floor used to be 10 --
 // simply how many top-level directories one particular checkout happens to have, never a property
 // of the tree under test: another tree carries fewer, and this case was red there for that alone.
  const rootHeads = new Set([...plannerGraphRoots(REPO_ROOT)].map((dir) => dir.split('/')[0]));
  const missed = [...rootHeads].filter((head) => fs.existsSync(path.join(REPO_ROOT, head)) && !dirs.includes(head));
  assert.deepEqual(missed, [], `every planner root is a tracked top-level directory of this tree; missed: ${JSON.stringify(missed)}`);
  assert.ok(dirs.length >= 2, `the enumeration is not vacuous: it found ${JSON.stringify(dirs)}`);
  assert.equal(dirs.includes('node_modules'), false, 'a vendored/installed directory is git-ignored, so it is never a planner input');

 // Non-vacuity of the predicate itself: a directory that is neither a root nor declared IS red.
  const phantom = '__not-a-graph-root-or-declared-directory__';
  assert.deepEqual(unaccountedTopLevelDirectories(REPO_ROOT, [phantom]), [phantom], 'the check refuses an unaccounted directory');

 // One documented exception: `.github` ships to the OSS export through routing.json's own
 // `publish.allow` list as a destination-owned, hand-maintained CI-workflow directory -- tools
 // itself never creates one (confirmed: `git ls-files .github` is empty in this tree), so there is
 // no tools-side file to declare ownership FOR, and declaring one here would claim ownership tools
 // cannot exercise. This drops exactly that one name; a real unaccounted directory anywhere else,
 // or `.github` itself the moment tools starts tracking files under it, still fails loudly.
  const KNOWN_DESTINATION_OWNED_TOP_LEVEL_DIR = '.github';
  const unaccounted = unaccountedTopLevelDirectories(REPO_ROOT, dirs)
    .filter((dir) => dir !== KNOWN_DESTINATION_OWNED_TOP_LEVEL_DIR);
  assert.deepEqual(unaccounted, [], `every top-level directory is accounted for (except the documented destination-owned exemption above); unaccounted: ${JSON.stringify(unaccounted)}`);

 // ...and the table is load-bearing: at least one directory is accounted for by a ROW rather than
 // by a root, so this case cannot be satisfied by the roots alone (the pre-change state).
  const rootsOnly = new Set([...plannerGraphRoots(REPO_ROOT)].map((dir) => dir.split('/')[0]));
  const declaredHeads = new Set(readOwnershipDeclarations(REPO_ROOT).map((row) => row.glob.split('/')[0]));
  const declaredNonRoot = dirs.filter((dir) => declaredHeads.has(dir) && !rootsOnly.has(dir));
  assert.ok(declaredNonRoot.length > 0, `no non-root directory is declared: ${JSON.stringify([...declaredHeads])}`);
});
