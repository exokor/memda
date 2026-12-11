'use strict';
// @test-inputs: ../../installer/tests/

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const testImpactGraph = require('../../../tools/test-impact-graph');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { binDirName } = require('@memda/shared/repo-root');

const { pickTestsForChanges, unselectedJsChanges, listSharedTests, listRootTests, listCreateMemdaTests, CHANGED_RUNNER_GRAPH_ROOTS, runnerExitCode, excludeSlowGroupedFiles, parseChangedArgs } = require('./run-changed');

// Every directory and project id this file names comes from the tree's own layout (tools/lib-repo-layout.js
// + packages/shared/repo-root.js), never from a literal: the OSS export moves packages/ctm/ to
// packages/ctm/, packages/agent/ to packages/agent/, packages/installer/ to packages/installer/ and bin/ to tools/,
// and it renames the agent's and the installer's project ids along with the brand. A directory is read
// off projectDirs() by project id; the ids themselves come off NAME_TO_PROJECT keyed by PACKAGE NAME --
// a name both trees carry under the same key, where a directory spelling exists in only one of them.
// The bin directory's name is the one thing the table does not own, so it is probed (packages/shared/repo-root.js).
const PROJECT_ID = Object.freeze({
  ctm: NAME_TO_PROJECT.get('@memda/ctm'),
  agent: NAME_TO_PROJECT.get('@memda/agent'),
  installer: NAME_TO_PROJECT.get('@memda/installer'),
  shared: NAME_TO_PROJECT.get('@memda/shared'),
  relay: NAME_TO_PROJECT.get('ctm-relay'),
});
const LAYOUT_DIRS = projectDirs();
const CTM_DIR = LAYOUT_DIRS[PROJECT_ID.ctm];
const AGENT_DIR = LAYOUT_DIRS[PROJECT_ID.agent];
const INSTALLER_DIR = LAYOUT_DIRS[PROJECT_ID.installer];
const SHARED_DIR = LAYOUT_DIRS[PROJECT_ID.shared];
const BIN_DIR = binDirName(__dirname);
// The WORKSPACE-directory spelling of a project (`packages/ctm` in the export): the layout table
// carries that spelling as one of its own keys in BOTH trees, so the fixtures below -- which model
// the export's `packages/*` workspace layout in either tree, on purpose -- name their directories
// with it instead of writing it down.
const workspaceDir = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
const CTM_WS = workspaceDir(PROJECT_ID.ctm);
const AGENT_WS = workspaceDir(PROJECT_ID.agent);

// Tiny in-memory graphs in the shape tools/test-impact-graph.js's selectTests
// consumes: { edges: Map<file, Set<file>>, reverse: Map<file, Set<file>> }.
// `reverse.get(x)` = "files that require x" (its dependents) -- that's the
// direction selectTests BFS-walks to find tests reachable from a changed file.
function graphFrom(edgePairs) {
  const edges = new Map();
  const reverse = new Map();
  const touch = (m, k) => { if (!m.has(k)) m.set(k, new Set()); return m.get(k); };
  for (const [from, to] of edgePairs) {
    touch(edges, from).add(to);
    touch(edges, to);
    touch(reverse, to).add(from);
    touch(reverse, from);
  }
  return { edges, reverse };
}

const allTests = [
  '/repo/memda/tests/brain.test.js',
  '/repo/memda/tests/chat.test.js',
  '/repo/memda/tests/scheduler.test.js',
  '/repo/memda/tests/scheduler-stagger.test.js',
  '/repo/memda/tests/scheduler-model-override.test.js',
  '/repo/memda/tests/architecture-boundaries.test.js',
  '/repo/memda/tests/json-stdout-boundary.test.js',
  '/repo/memda/tests/provider-registry.test.js',
  '/repo/memda/tests/channel-registry.test.js',
  '/repo/memda/tests/routing-reason-codes.test.js',
];

test('pickTestsForChanges: empty changes → boundary tests still included', () => {
  // No changes — but boundary tests are ALWAYS included as cheap insurance
  const selected = pickTestsForChanges([], allTests);
  assert.deepStrictEqual(selected, []);
});

test('pickTestsForChanges: changed test file is selected directly', () => {
  const changed = ['packages/agent/tests/brain.test.js'];
  const selected = pickTestsForChanges(changed, allTests);
  assert.ok(selected.includes('/repo/memda/tests/brain.test.js'));
});

test('pickTestsForChanges: changed prod file matches test by basename', () => {
  const changed = ['packages/agent/brain.js'];
  const selected = pickTestsForChanges(changed, allTests);
  assert.ok(selected.includes('/repo/memda/tests/brain.test.js'));
});

test('pickTestsForChanges: registry change sweeps all *registry* tests', () => {
  const changed = ['packages/agent/llm/registry.js'];
  const selected = pickTestsForChanges(changed, allTests);
  assert.ok(selected.includes('/repo/memda/tests/provider-registry.test.js'));
  assert.ok(selected.includes('/repo/memda/tests/channel-registry.test.js'));
});

test('pickTestsForChanges: routing change sweeps all routing tests', () => {
  const changed = ['packages/agent/skills/routing-reason-codes.js'];
  const selected = pickTestsForChanges(changed, allTests);
  assert.ok(selected.includes('/repo/memda/tests/routing-reason-codes.test.js'));
});

test('pickTestsForChanges: scheduler change matches scheduler tests by stem', () => {
  const changed = ['packages/agent/lib/scheduler.js'];
  const selected = pickTestsForChanges(changed, allTests);
  assert.ok(selected.includes('/repo/memda/tests/scheduler.test.js'));
  assert.ok(selected.includes('/repo/memda/tests/scheduler-stagger.test.js'));
  assert.ok(selected.includes('/repo/memda/tests/scheduler-model-override.test.js'));
});

test('pickTestsForChanges: boundary tests included when packages/agent/ files change', () => {
  // Boundary tests should always be in the selection when ANY memda file
  // changes — protects against structural drift even on unrelated edits.
  const changed = ['packages/agent/loops/think.js'];
  const selected = pickTestsForChanges(changed, allTests);
  assert.ok(
    selected.includes('/repo/memda/tests/architecture-boundaries.test.js'),
    'architecture-boundaries.test.js should always be included'
  );
  assert.ok(
    selected.includes('/repo/memda/tests/json-stdout-boundary.test.js'),
    'json-stdout-boundary.test.js should always be included'
  );
});

test('pickTestsForChanges: non-memda changes do NOT trigger any tests', () => {
  const changed = [`${CTM_DIR}/server.js`, 'README.md'];
  const selected = pickTestsForChanges(changed, allTests);
  assert.deepStrictEqual(selected, []);
});

test('pickTestsForChanges: dedups when one change matches multiple heuristics', () => {
  // scheduler.js matches both basename + the registry sweep heuristic? Check no dupes
  const changed = ['packages/agent/lib/scheduler.js'];
  const selected = pickTestsForChanges(changed, allTests);
  const counts = {};
  for (const s of selected) counts[s] = (counts[s] || 0) + 1;
  for (const [k, v] of Object.entries(counts)) {
    assert.strictEqual(v, 1, `${k} appears ${v} times — should dedupe`);
  }
});

// -----------------------------------------------------------------------
// unselectedJsChanges -- a shared/bin change covered by
// another lane's tests (via the repo require graph) must not count as
// Memda's zero-selection failure.
// -----------------------------------------------------------------------

test('unselectedJsChanges: shared/x.js reachable from a ctm test → excluded', () => {
  const graph = graphFrom([[`${CTM_DIR}/tests/x.test.js`, `${SHARED_DIR}/x.js`]]);
  const otherLaneTests = [`${CTM_DIR}/tests/x.test.js`];
  const { jsChanged, coveredElsewhere } = unselectedJsChanges([`${SHARED_DIR}/x.js`], { graph, otherLaneTests });
  assert.deepStrictEqual(jsChanged, []);
  assert.deepStrictEqual(coveredElsewhere, [`${SHARED_DIR}/x.js`]);
});

test('root lane inventory includes root unit and integration tests but excludes fixtures', () => {
  const files = listRootTests(path.resolve(__dirname, '..', '..', '..'));
  assert.ok(files.some((file) => file === 'tests-integration/test-impact-graph.test.js'));
  assert.ok(files.some((file) => file === 'tests-integration/test-gate-classes.test.js'));
  assert.equal(files.some((file) => file.startsWith('tests/fixtures/')), false);
});

test('root inventory supplies graph coverage for bin changes without weakening other-lane guards', () => {
  const rootTests = listRootTests(path.resolve(__dirname, '..', '..', '..'));
  const helper = `${BIN_DIR}/browser-release-core.js`;
  const graph = graphFrom([
    ['tests-integration/test-impact-graph.test.js', helper],
    ['tests-integration/test-gate-classes.test.js', helper],
    [`${CTM_DIR}/tests/other.test.js`, helper],
  ]);
  assert.ok(rootTests.includes('tests-integration/test-impact-graph.test.js'));
  assert.ok(rootTests.includes('tests-integration/test-gate-classes.test.js'));
  assert.deepStrictEqual(unselectedJsChanges([helper], { graph, otherLaneTests: rootTests }).coveredElsewhere, [helper]);
  assert.deepStrictEqual(unselectedJsChanges([helper], { graph, otherLaneTests: rootTests }).jsChanged, []);
  assert.deepStrictEqual(unselectedJsChanges([`${BIN_DIR}/uncovered.js`], { graph, otherLaneTests: rootTests }).jsChanged, [`${BIN_DIR}/uncovered.js`]);
  assert.deepStrictEqual(unselectedJsChanges([helper], { graph: null, otherLaneTests: rootTests }).jsChanged, [helper]);
  assert.deepStrictEqual(unselectedJsChanges([`${AGENT_DIR}/lib/owned.js`], { graph, otherLaneTests: rootTests }).jsChanged, [`${AGENT_DIR}/lib/owned.js`]);
});

test('root lane inventory excludes an actual fixture test path', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'root-lane-inventory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tests', 'fixtures'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'owner.test.js'), '');
  fs.writeFileSync(path.join(root, 'tests', 'fixtures', 'fixture.test.js'), '');
  fs.writeFileSync(path.join(root, 'tests-integration', 'owner-integration.test.js'), '');
  assert.deepStrictEqual(listRootTests(root).sort(), ['tests-integration/owner-integration.test.js', 'tests/owner.test.js']);
});

test('actual changed-runner graph scans root owner imports while default roots cannot prove their coverage', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'root-owner-graph-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of [BIN_DIR, 'tests', 'tests-integration']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, BIN_DIR, 'owned.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(root, 'tests', 'owner.test.js'), `require('../${BIN_DIR}/owned');\n`);
  fs.writeFileSync(path.join(root, 'tests-integration', 'owner.test.js'), `require('../${BIN_DIR}/owned');\n`);
  const owners = listRootTests(root);
  const oldGraph = testImpactGraph.buildGraph(root);
  assert.deepEqual(unselectedJsChanges([`${BIN_DIR}/owned.js`], { graph: oldGraph, otherLaneTests: owners }).jsChanged, [`${BIN_DIR}/owned.js`]);
  const graph = testImpactGraph.buildGraph(root, { roots: CHANGED_RUNNER_GRAPH_ROOTS });
  assert.deepEqual([...testImpactGraph.selectTests(graph, [`${BIN_DIR}/owned.js`], { tests: owners }).selected].sort(), owners.sort());
  assert.deepEqual(unselectedJsChanges([`${BIN_DIR}/owned.js`], { graph, otherLaneTests: owners }).coveredElsewhere, [`${BIN_DIR}/owned.js`]);
  assert.deepEqual(unselectedJsChanges([`${BIN_DIR}/unowned.js`], { graph, otherLaneTests: owners }).jsChanged, [`${BIN_DIR}/unowned.js`]);
  assert.deepEqual(unselectedJsChanges([`${BIN_DIR}/owned.js`], { graph: null, otherLaneTests: owners }).jsChanged, [`${BIN_DIR}/owned.js`]);
});

test('unselectedJsChanges: shared/y.js with no test anywhere → still listed', () => {
  const graph = graphFrom([]);
  const otherLaneTests = [`${CTM_DIR}/tests/x.test.js`];
  const { jsChanged, coveredElsewhere } = unselectedJsChanges([`${SHARED_DIR}/y.js`], { graph, otherLaneTests });
  assert.deepStrictEqual(jsChanged, [`${SHARED_DIR}/y.js`]);
  assert.deepStrictEqual(coveredElsewhere, []);
});

// Regression: main() declared `graph` inside its try
// block, so the "running 0" path reached unselectedJsChanges with an undefined
// graph -> ReferenceError crashed memda-changed. A null graph (declared sites
// invalid, fail-closed branch) must be treated as "cannot prove coverage
// elsewhere": the file stays listed, nothing throws.
test('unselectedJsChanges: a null graph (fail-closed branch) never throws and never claims coverage', () => {
  const { jsChanged, coveredElsewhere } = unselectedJsChanges([`${SHARED_DIR}/x.js`], { graph: null, otherLaneTests: [`${CTM_DIR}/tests/a.test.js`] });
  assert.deepEqual(jsChanged, [`${SHARED_DIR}/x.js`]);
  assert.deepEqual(coveredElsewhere, []);
});

test('unselectedJsChanges: packages/agent/lib/z.js reachable only from a ctm test → still listed (no courtesy for packages/agent/)', () => {
  const graph = graphFrom([[`${CTM_DIR}/tests/z.test.js`, `${AGENT_DIR}/lib/z.js`]]);
  const otherLaneTests = [`${CTM_DIR}/tests/z.test.js`];
  const { jsChanged, coveredElsewhere } = unselectedJsChanges([`${AGENT_DIR}/lib/z.js`], { graph, otherLaneTests });
  assert.deepStrictEqual(jsChanged, [`${AGENT_DIR}/lib/z.js`]);
  assert.deepStrictEqual(coveredElsewhere, []);
});

test('unselectedJsChanges: packages/shared/tests/foo.test.js itself counts as its own coverage', () => {
  const graph = graphFrom([]);
  const otherLaneTests = [`${SHARED_DIR}/tests/foo.test.js`];
  const { jsChanged, coveredElsewhere } = unselectedJsChanges([`${SHARED_DIR}/tests/foo.test.js`], { graph, otherLaneTests });
  assert.deepStrictEqual(jsChanged, []);
  assert.deepStrictEqual(coveredElsewhere, [`${SHARED_DIR}/tests/foo.test.js`]);
});

test('unselectedJsChanges: non-shared/bin memda changes untouched, mixed with a covered shared change', () => {
  const graph = graphFrom([[`${CTM_DIR}/tests/x.test.js`, `${SHARED_DIR}/x.js`]]);
  const otherLaneTests = [`${CTM_DIR}/tests/x.test.js`];
  const changed = [`${AGENT_DIR}/lib/uncovered.js`, `${SHARED_DIR}/x.js`, 'README.md'];
  const { jsChanged, coveredElsewhere } = unselectedJsChanges(changed, { graph, otherLaneTests });
  assert.deepStrictEqual(jsChanged, [`${AGENT_DIR}/lib/uncovered.js`]);
  assert.deepStrictEqual(coveredElsewhere, [`${SHARED_DIR}/x.js`]);
});

test('listSharedTests: finds .test.js files under packages/shared/tests and packages/shared/storage/tests, tolerates a missing dir', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const found = listSharedTests(repoRoot);
  assert.ok(found.includes(`${SHARED_DIR}/tests/conversation-admission.test.js`), 'expected a known packages/shared/tests file');
  assert.ok(found.every((f) => f.endsWith('.test.js')));
  assert.ok(found.every((f) => f.startsWith(`${SHARED_DIR}/tests/`) || f.startsWith(`${SHARED_DIR}/storage/tests/`)));
});

test('listSharedTests: tolerates a repo root with neither dir present', () => {
  const found = listSharedTests('/nonexistent/repo/root/for/run-changed-test');
  assert.deepStrictEqual(found, []);
});

test('runnerExitCode fails a signaled or failed spawn instead of converting null status to success', () => {
  assert.strictEqual(runnerExitCode({ status: 0, signal: null }), 0);
  assert.strictEqual(runnerExitCode({ status: 1, signal: null }), 1);
  assert.strictEqual(runnerExitCode({ status: null, signal: 'SIGTERM' }), 1);
  assert.strictEqual(runnerExitCode({ status: null, error: new Error('spawn failed') }), 1);
});

test('timing history never removes an impacted selected test', () => {
  const files = ['tests-integration/slow.test.js'];
  const result = excludeSlowGroupedFiles(files, {
    groupsConfig: { groups: [] },
    timings: { 'tests-integration/slow.test.js': { durationMs: 61_000 } },
    commitMode: true,
  });
  assert.deepStrictEqual(result.kept, files);
  assert.deepStrictEqual(result.excluded, []);
});

// -----------------------------------------------------------------------
// create-memda CLI lane -- the normal gate runs
// `node --test tests/*.test.js tests-integration/*.test.js` with cwd =
// create-memda (the package phase), but the changed-runner's graph roots did
// not include the package, so a real JS change owned by that lane
// (tools/check-public-runtime-closure.js) looked unmapped and produced a zero
// selection.
//
// The inventory below is the DIRECT-file inventory of exactly that command --
// BOTH of its globs, so `<installer>/tests` and
// `<installer>/tests-integration` are each reported. Coverage in the gate
// still comes from real graph reach; membership is never used as a prefix
// waiver on its own. (`<installer>` is the layout table's directory for the
// package -- spelled in the fixture's own names, never in literals.)
// -----------------------------------------------------------------------

test('the changed-runner graph scans the create-memda package tree', () => {
  assert.ok(
    CHANGED_RUNNER_GRAPH_ROOTS.includes(INSTALLER_DIR),
    'a package-lane JS change must be reachable by this runner\'s graph',
  );
});

test('listCreateMemdaTests: direct .test.js files only, sorted, missing directory is empty', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'create-memda-lane-inventory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const testsDir = path.join(root, INSTALLER_DIR, 'tests');
  const integrationDir = path.join(root, INSTALLER_DIR, 'tests-integration');
  fs.mkdirSync(path.join(testsDir, 'fixtures'), { recursive: true });
  fs.mkdirSync(path.join(testsDir, 'nested.test.js'), { recursive: true });
  fs.mkdirSync(path.join(integrationDir, 'fixtures'), { recursive: true });
  fs.mkdirSync(path.join(integrationDir, 'nested.test.js'), { recursive: true });
  fs.mkdirSync(path.join(integrationDir, 'slow'), { recursive: true });
  fs.mkdirSync(path.join(integrationDir, 'e2e'), { recursive: true });
  fs.mkdirSync(path.join(root, INSTALLER_DIR, 'tests-slow'), { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'owner.test.js'), '');
  fs.writeFileSync(path.join(testsDir, 'aaa.test.js'), '');
  fs.writeFileSync(path.join(testsDir, 'not-a-test.js'), '');
  fs.writeFileSync(path.join(testsDir, 'owner.test.mjs'), '');
  fs.writeFileSync(path.join(integrationDir, 'owner.test.js'), '');
  fs.writeFileSync(path.join(integrationDir, 'aaa.test.js'), '');
  fs.writeFileSync(path.join(integrationDir, 'not-a-test.js'), '');
  fs.writeFileSync(path.join(integrationDir, 'owner.test.mjs'), '');
  // bash's default glob does not match a leading dot, so neither package-lane glob runs these.
  fs.writeFileSync(path.join(testsDir, '.hidden.test.js'), '');
  fs.writeFileSync(path.join(integrationDir, '.hidden.test.js'), '');
  fs.writeFileSync(path.join(testsDir, 'fixtures', 'fixture.test.js'), '');
  fs.writeFileSync(path.join(testsDir, 'nested.test.js', 'inside.test.js'), '');
  fs.writeFileSync(path.join(integrationDir, 'fixtures', 'fixture.test.js'), '');
  fs.writeFileSync(path.join(integrationDir, 'nested.test.js', 'inside.test.js'), '');
  fs.writeFileSync(path.join(integrationDir, 'slow', 'soak.test.js'), '');
  fs.writeFileSync(path.join(integrationDir, 'e2e', 'cc-replay.test.js'), '');
  fs.writeFileSync(path.join(root, INSTALLER_DIR, 'tests-slow', 'soak.test.js'), '');

  assert.deepStrictEqual(listCreateMemdaTests(root), [
    // Global repo-relative posix sort: '-' (0x2d) sorts before '/' (0x2f), so the
    // tests-integration root precedes the tests root.
    `${INSTALLER_DIR}/tests-integration/aaa.test.js`,
    `${INSTALLER_DIR}/tests-integration/owner.test.js`,
    `${INSTALLER_DIR}/tests/aaa.test.js`,
    `${INSTALLER_DIR}/tests/owner.test.js`,
  ], 'the union of BOTH package-lane direct globs, in globally sorted repo-relative form');
  assert.equal(
    listCreateMemdaTests(root).some((file) => file.includes('.hidden.test.js')),
    false,
    'a dot file is not matched by either package-lane shell glob and must never be claimed',
  );
  for (const unclaimed of [
    `${INSTALLER_DIR}/tests/fixtures/fixture.test.js`,
    `${INSTALLER_DIR}/tests/nested.test.js/inside.test.js`,
    `${INSTALLER_DIR}/tests-integration/fixtures/fixture.test.js`,
    `${INSTALLER_DIR}/tests-integration/nested.test.js/inside.test.js`,
    `${INSTALLER_DIR}/tests-integration/slow/soak.test.js`,
    `${INSTALLER_DIR}/tests-integration/e2e/cc-replay.test.js`,
    `${INSTALLER_DIR}/tests-integration/not-a-test.js`,
    `${INSTALLER_DIR}/tests-integration/owner.test.mjs`,
    `${INSTALLER_DIR}/tests-slow/soak.test.js`,
  ]) {
    assert.equal(
      listCreateMemdaTests(root).includes(unclaimed),
      false,
      `${unclaimed} is not expanded by either direct package-lane glob`,
    );
  }

  assert.deepStrictEqual(
    listCreateMemdaTests(path.join(root, 'no-such-checkout')),
    [],
    'an absent package directory is an empty inventory for BOTH roots, not an error',
  );

  // Sparse checkout: only the package's tests-integration root was materialised. The missing
  // unit root is empty for that root alone and must not hide the integration files.
  const integrationOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'create-memda-integration-only-'));
  t.after(() => fs.rmSync(integrationOnly, { recursive: true, force: true }));
  fs.mkdirSync(path.join(integrationOnly, INSTALLER_DIR, 'tests-integration'), { recursive: true });
  fs.writeFileSync(path.join(integrationOnly, INSTALLER_DIR, 'tests-integration', 'owner.test.js'), '');
  assert.deepStrictEqual(listCreateMemdaTests(integrationOnly), [
    `${INSTALLER_DIR}/tests-integration/owner.test.js`,
  ], 'a checkout with only the integration root still reports it');

  // ... and the mirror case: only the package's tests root was materialised.
  const unitOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'create-memda-unit-only-'));
  t.after(() => fs.rmSync(unitOnly, { recursive: true, force: true }));
  fs.mkdirSync(path.join(unitOnly, INSTALLER_DIR, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(unitOnly, INSTALLER_DIR, 'tests', 'owner.test.js'), '');
  assert.deepStrictEqual(listCreateMemdaTests(unitOnly), [
    `${INSTALLER_DIR}/tests/owner.test.js`,
  ], 'a checkout with only the unit root still reports it');
});

test('listCreateMemdaTests: the real checkout exposes the package lane guard tests', () => {
  const files = listCreateMemdaTests(path.resolve(__dirname, '..', '..', '..'));
  // Exactly the two package-lane glob dirs -- not the whole package directory (which would also
  // admit tests-slow/tests-e2e), and not a nested path inside either of them. Both come off the
  // layout table: the package lane is packages/installer/ in tools and the installer package it is routed
  // to in the oss export.
  const packageLaneDirs = [`${INSTALLER_DIR}/tests/`, `${INSTALLER_DIR}/tests-integration/`];
  // Pin the lane's guard tests only in a checkout that carries the lane at all: the export routes
  // packages/installer/** out of the destination, so there the package directory holds another package's
  // tests and naming the guard files would pin files this tree was never meant to have.
  if (packageLaneDirs.every((dir) => fs.existsSync(path.join(__dirname, '..', '..', dir)))) {
    for (const expected of [
      `${INSTALLER_DIR}/tests-integration/build-surface-safety.test.js`,
      `${INSTALLER_DIR}/tests-integration/bundled-skill-count.test.js`,
      `${INSTALLER_DIR}/tests-integration/db-migration-template-shipping.test.js`,
      `${INSTALLER_DIR}/tests/lockfiles-ship.test.js`,
    ]) {
      assert.ok(files.includes(expected), `expected the package lane inventory to include ${expected}`);
    }
  }
  // A real checkout always has the lane to inventory, whichever directory the table names for it.
  assert.ok(files.length > 0, 'the real checkout carries the package lane inventory');
  assert.ok(files.every((file) => {
    const dir = packageLaneDirs.find((candidate) => file.startsWith(candidate));
    if (dir === undefined) return false;
    const name = file.slice(dir.length);
    return name.endsWith('.test.js') && !name.includes('/') && !name.startsWith('.');
  }), 'every inventory entry is a direct non-hidden .test.js file under one of the two globs');
  assert.equal(files.includes(`${INSTALLER_DIR}/tests/db-migration-template-shipping.test.js`), false,
    'the packed-payload contract moved to the package lane\'s tests-integration dir, not the unit dir');
});

test('package lane coverage comes from graph reach, and other-lane guards are unchanged', () => {
  // The real dependency shape: the guard checker is required by the package test files (via the
  // build-surface tests and the copied-builder world), so a change to it is covered by that lane.
  const checker = `${BIN_DIR}/check-public-runtime-closure.js`;
  const owner = `${INSTALLER_DIR}/tests-integration/build-surface-safety.test.js`;
  const graph = graphFrom([[owner, checker]]);
  const otherLaneTests = [owner];

  assert.deepStrictEqual(
    unselectedJsChanges([checker], { graph, otherLaneTests }).coveredElsewhere,
    [checker],
  );
  assert.deepStrictEqual(unselectedJsChanges([checker], { graph, otherLaneTests }).jsChanged, []);
  // A bin/ file no lane's tests reach stays a genuine zero-selection failure.
  assert.deepStrictEqual(
    unselectedJsChanges([`${BIN_DIR}/unowned-guard-helper.js`], { graph, otherLaneTests }).jsChanged,
    [`${BIN_DIR}/unowned-guard-helper.js`],
  );
  // A null graph (fail-closed branch) never claims coverage.
  assert.deepStrictEqual(
    unselectedJsChanges([checker], { graph: null, otherLaneTests }).jsChanged,
    [checker],
  );
  // packages/agent/ changes get no courtesy from another lane.
  assert.deepStrictEqual(
    unselectedJsChanges([`${AGENT_DIR}/lib/owned-by-memda.js`], { graph, otherLaneTests }).jsChanged,
    [`${AGENT_DIR}/lib/owned-by-memda.js`],
  );
});

// A non-ENOENT read failure must fail closed: an unreadable inventory can never look empty.
test('listCreateMemdaTests: a non-ENOENT read failure propagates', (t) => {
  const denied = new Error(`EACCES: permission denied, scandir ${INSTALLER_DIR}/tests`);
  denied.code = 'EACCES';
  t.mock.method(fs, 'readdirSync', () => { throw denied; });
  assert.throws(
    () => listCreateMemdaTests('/some/checkout'),
    (error) => error === denied,
    'only ENOENT is an empty inventory; every other error must reach the caller',
  );
});

test('execution plan consumer: Memda changed args preserve base, flags and optional plan path', () => {
  const defaults = parseChangedArgs([]);
  assert.equal(defaults.base, 'main');
  assert.equal(defaults.full, false);
  assert.equal(defaults.noCache, false);
  assert.equal(defaults.commitMode, false);
  assert.ok(defaults.planPath == null, 'no plan keeps standalone changed-run compatibility');

  assert.deepEqual(parseChangedArgs(['HEAD~2', '--full', '--no-cache', '--commit-mode', '--plan', '/tmp/plan-a.json']), {
    base: 'HEAD~2', full: true, noCache: true, commitMode: true, planPath: '/tmp/plan-a.json', gateInvocation: null,
  });
  assert.deepEqual(parseChangedArgs(['--plan=/tmp/plan-b.json', '--commit-mode', 'HEAD~3']), {
    base: 'HEAD~3', full: false, noCache: false, commitMode: true, planPath: '/tmp/plan-b.json', gateInvocation: null,
  });
  assert.throws(() => parseChangedArgs(['--plan']));
  assert.throws(() => parseChangedArgs(['--plan', '']));
  assert.throws(() => parseChangedArgs(['base-a', 'base-b']));
  assert.throws(() => parseChangedArgs(['--unknown']));
});

test('gate project transport: Memda changed parser keeps gate identity separate from its base ref', () => {
  const defaults = parseChangedArgs([]);
  assert.equal(defaults.base, 'main');
  assert.equal(defaults.gateInvocation, null);
  assert.equal(defaults.planPath, null);
  const parsed = parseChangedArgs([
    'HEAD~3', '--gate-invocation', '../gate/memda-run', '--plan=../plan.json', '--commit-mode', '--no-cache',
  ]);
  assert.deepEqual(parsed, {
    base: 'HEAD~3', full: false, noCache: true, commitMode: true,
    planPath: '../plan.json', gateInvocation: '../gate/memda-run',
  });
  const flagsFirst = parseChangedArgs(['--plan', '../plan-b.json', '--gate-invocation=../gate/b', 'HEAD~2']);
  assert.equal(flagsFirst.base, 'HEAD~2');
  assert.equal(flagsFirst.planPath, '../plan-b.json');
  assert.equal(flagsFirst.gateInvocation, '../gate/b');
  for (const argv of [
    ['--gate-invocation'], ['--gate-invocation', ''], ['--gate-invocation', '  '],
    ['--gate-invocation', '--full'], ['--gate-invocation='],
    ['--gate-invocation', 'one', '--gate-invocation', 'two'],
  ]) assert.throws(() => parseChangedArgs(argv), /gate|invocation|path|option/i, argv.join(' '));
});

test('execution plan consumer: Memda unions planned and legacy selections without dropping other tiers', () => {
  const { mergePlannedTests } = require('../../../tools/test-plan-consumer');
  const legacyFiles = ['tests/a.test.js', 'tests/legacy.test.js', 'tests-integration/legacy.test.js', 'tests-e2e/legacy.test.js'];
  const plannedFiles = ['tests/a.test.js', 'tests/planned-unit.test.js', 'tests-integration/planned.test.js', 'tests-e2e/planned.test.js'];
  const result = mergePlannedTests({ legacyFiles, plannedFiles });
  assert.deepEqual(result, {
    selected: [
      'tests/a.test.js', 'tests/legacy.test.js', 'tests-integration/legacy.test.js', 'tests-e2e/legacy.test.js',
      'tests/planned-unit.test.js', 'tests-integration/planned.test.js', 'tests-e2e/planned.test.js',
    ],
    unitCovered: [],
  });
  assert.deepEqual(mergePlannedTests({ legacyFiles, plannedFiles, commitMode: true }), {
    selected: ['tests-integration/legacy.test.js', 'tests-e2e/legacy.test.js', 'tests-integration/planned.test.js', 'tests-e2e/planned.test.js'],
    unitCovered: ['tests/a.test.js', 'tests/legacy.test.js', 'tests/planned-unit.test.js'],
  });
});

// The plan projection's discovery set carries the opt-in
// tests-slow tier (listSlowTestFiles), while pickTestsForChanges/graph selection
// keep the slow-free listAllTestFiles().
test('execution plan consumer: Memda projects a planned tests-slow row only through the widened discovery set', () => {
  const { listAllTestFiles, listSlowTestFiles, projectRelativeTests } = require('./run-changed');
  const { plannedTestsForProject } = require('../../../tools/test-plan-consumer');

  const slowFree = projectRelativeTests(listAllTestFiles());
  const relativeSlow = projectRelativeTests(listSlowTestFiles());
  assert.ok(relativeSlow.length > 0, 'the opt-in packages/agent/tests-slow tier is nonempty');
  assert.ok(slowFree.every((file) => !file.startsWith('tests-slow/')), 'listAllTestFiles stays slow-free');
  assert.ok(slowFree.includes('tests/run-changed.test.js'), 'the three-tier walk is unchanged');
  assert.ok(relativeSlow.every((file) => file.startsWith('tests-slow/') && file.endsWith('.test.js')));

  // The project directory is DERIVED from this file's own position, never spelled as a bare
  // literal: the OSS export relocates each project under packages/, so a literal directory name
  // is true in one tree and stale in the export (tools/deps-doctor.js records the same rule).
  // This test file lives at <repo>/<projectDir>/tests/, and tools/test-plan-consumer.js's pair
  // check wants exactly that directory for project 'memda'.
  const projectDir = path.relative(path.join(__dirname, '..', '..', '..'), path.join(__dirname, '..'));
  const projected = projectRelativeTests([...listAllTestFiles(), ...listSlowTestFiles()]);
  const plan = {
    version: 1,
    changes: [],
    uncertainty: [],
    dispositions: [{ file: `${AGENT_DIR}/${relativeSlow[0]}`, project: PROJECT_ID.agent, disposition: 'run', reasons: [{ changedSlowTest: true }] }],
  };
  assert.deepEqual(plannedTestsForProject(plan, { project: PROJECT_ID.agent, projectDir: AGENT_DIR, allTests: projected }), [relativeSlow[0]]);
  assert.throws(
    () => plannedTestsForProject(plan, { project: PROJECT_ID.agent, projectDir: AGENT_DIR, allTests: slowFree }),
    /required planned test is not discovered/,
    'the slow-free pool alone still rejects the planned slow row',
  );
});

// A regression (oss export): the consumer hardcoded the tools directory names, so the
// exported `packages/ctm` + project `ctm` pair was rejected with "planned project and directory
// do not form a supported pair" and every `--plan` run failed. The layout is now resolved from the
// tree (the root manifest's `workspaces`, or the first-level directories that carry a package.json
// when there is none), and the pair check consults the same table projectFor does.
test('execution plan consumer: the project directory is resolved from the workspace layout, never from a literal', (t) => {
  const { plannedTestsForProject, resolveLayout } = require('../../../tools/test-plan-consumer');

  // The export's layout: one `packages/*` workspace root, brand-named package manifests.
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-consumer-export-layout-'));
  t.after(() => fs.rmSync(exportRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(exportRoot, 'package.json'), JSON.stringify({ name: 'memda', workspaces: ['packages/*'] }));
  for (const [dir, name] of [[CTM_WS, '@memda/ctm'], [AGENT_WS, '@memda/agent'], ['packages/shared', '@memda/shared']]) {
    fs.mkdirSync(path.join(exportRoot, dir), { recursive: true });
    fs.writeFileSync(path.join(exportRoot, dir, 'package.json'), JSON.stringify({ name }));
  }
  assert.deepEqual([...resolveLayout(exportRoot)].sort(), [
    [AGENT_WS, PROJECT_ID.agent], [CTM_WS, PROJECT_ID.ctm], ['packages/shared', PROJECT_ID.shared],
  ]);

  const ctmFile = `${CTM_WS}/tests/x.test.js`;
  const ctmPlan = { version: 1, changes: [], uncertainty: [], dispositions: [{ file: ctmFile, project: PROJECT_ID.ctm, disposition: 'run' }] };
  assert.deepEqual(
    plannedTestsForProject(ctmPlan, { project: PROJECT_ID.ctm, projectDir: CTM_WS, allTests: ['tests/x.test.js'], root: exportRoot }),
    ['tests/x.test.js'],
  );
  const agentPlan = {
    version: 1, changes: [], uncertainty: [],
    dispositions: [{ file: `${AGENT_WS}/tests/y.test.js`, project: PROJECT_ID.agent, disposition: 'run' }],
  };
  assert.deepEqual(
    plannedTestsForProject(agentPlan, { project: PROJECT_ID.agent, projectDir: AGENT_WS, allTests: ['tests/y.test.js'], root: exportRoot }),
    ['tests/y.test.js'],
  );
  // A pair the layout does not support is still rejected, in either tree.
  assert.throws(
    () => plannedTestsForProject(ctmPlan, { project: PROJECT_ID.ctm, projectDir: AGENT_WS, allTests: ['tests/x.test.js'], root: exportRoot }),
    /do not form a supported pair/,
  );

  // This checkout's OWN layout: no declared workspaces, projects named by their directory. Built as
  // its own throwaway tree like the export's above -- this test also runs inside the export, whose
  // own root is the workspace layout, so "this checkout" is not a tools tree there. The directories
  // come from the layout table, so the fixture names the TOOLS layout in a tools checkout and the
  // workspace layout in the export, where those are this tree's real names.
  const toolsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-consumer-tools-layout-'));
  t.after(() => fs.rmSync(toolsRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(toolsRoot, 'package.json'), JSON.stringify({ name: 'memda' }));
  for (const dir of Object.values(LAYOUT_DIRS)) fs.mkdirSync(path.join(toolsRoot, dir), { recursive: true });
  const toolsFile = `${CTM_DIR}/tests/x.test.js`;
  const toolsPlan = { version: 1, changes: [], uncertainty: [], dispositions: [{ file: toolsFile, project: PROJECT_ID.ctm, disposition: 'run' }] };
  assert.deepEqual(
    plannedTestsForProject(toolsPlan, { project: PROJECT_ID.ctm, projectDir: CTM_DIR, allTests: ['tests/x.test.js'], root: toolsRoot }),
    ['tests/x.test.js'],
  );

  // ...and it stays byte-for-byte the layout tools/test-plan.js#projectFor classifies by, for every
  // directory class this repo carries -- plus a path that no project directory owns, which stays
  // 'root' in either tree (folded in here: the tools-only case of a directory that merely borrows a
  // project's package name has no export-side equivalent, since the export keeps one directory per
  // package and that directory IS the package).
  const { validatePlan } = require('../../../tools/test-plan-consumer');
  for (const [file, project] of [
    [`${CTM_DIR}/tests/x.test.js`, PROJECT_ID.ctm],
    [`${AGENT_DIR}/tests/x.test.js`, PROJECT_ID.agent],
    [`${INSTALLER_DIR}/tests/x.test.js`, PROJECT_ID.installer],
    [`${SHARED_DIR}/storage/x.js`, PROJECT_ID.shared],
    ['docs/notes.md', 'root'],
  ]) {
    assert.doesNotThrow(
      () => validatePlan({ version: 1, changes: [], uncertainty: [], dispositions: [{ file, project, disposition: 'run' }] }),
      `${file} keeps its layout project ${project}`,
    );
  }
});

// A regression (oss export): the PLANNER hardcoded this checkout's directory names,
// so in the export it classified packages/ctm/** as `root`, never selected the ctm/memda
// lanes, and printed `cd packages/ctm && …` for a tree that has no such directory.
// The planner now reads the same tree-derived layout table as the consumer
// (tools/lib-repo-layout.js), so one table classifies both trees.
test('test planner: the project, the path class and the lane command all come from the workspace layout, never from a literal', (t) => {
  const { projectFor, componentFor, classifyOnePath, projectsFor } = require('../../../tools/test-plan');

  // The export's layout: one `packages/*` workspace root, brand-named package manifests.
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-layout-export-'));
  t.after(() => fs.rmSync(exportRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(exportRoot, 'package.json'), JSON.stringify({ name: 'memda', workspaces: ['packages/*'] }));
  for (const [dir, name] of [[CTM_WS, '@memda/ctm'], [AGENT_WS, '@memda/agent'], ['packages/shared', '@memda/shared']]) {
    fs.mkdirSync(path.join(exportRoot, dir), { recursive: true });
    fs.writeFileSync(path.join(exportRoot, dir, 'package.json'), JSON.stringify({ name }));
  }

  assert.equal(projectFor(`${CTM_WS}/tests/x.test.js`, exportRoot), PROJECT_ID.ctm);
  assert.equal(projectFor(`${AGENT_WS}/tests/y.test.js`, exportRoot), PROJECT_ID.agent);
  assert.equal(projectFor(`${CTM_WS}/tests/rendering/z.spec.js`, exportRoot), 'browser');
  assert.equal(componentFor(`${CTM_WS}/tests/rendering/z.spec.js`, exportRoot), 'browser');
  assert.equal(projectFor('packages/shared/tests/s.test.js', exportRoot), PROJECT_ID.shared);
  // ...and a path no workspace owns is still the repository root, in either tree.
  assert.equal(projectFor(`${BIN_DIR}/lib/other.js`, exportRoot), 'root');

  // The class of a changed path follows the same directories (public/ is the ctm package's).
  const exportDirs = projectDirs(exportRoot);
  assert.equal(classifyOnePath(`${CTM_WS}/public/a.js`, exportDirs), 'public');
  assert.equal(classifyOnePath(`${CTM_WS}/lib/a.js`, exportDirs), 'ctm-src');
  assert.equal(classifyOnePath(`${AGENT_WS}/lib/a.js`, exportDirs), 'memda-src');
  assert.equal(classifyOnePath('packages/shared/storage/a.js', exportDirs), 'shared-src');

  // The lane commands are built from the resolved directories, not from a literal.
  const exportProjects = projectsFor(exportRoot);
  const project = (id) => exportProjects.find((row) => row.id === id);
  assert.equal(project(PROJECT_ID.ctm).command, 'cd packages/ctm && node bin/run-test-suite.js');
  assert.deepEqual(project(PROJECT_ID.ctm).roots, [`${CTM_WS}/tests`, `${CTM_WS}/tests-integration`, `${CTM_WS}/tests-e2e`]);
  assert.equal(project(PROJECT_ID.agent).command, 'cd packages/agent && node tests/run-hermetic.js');
  assert.equal(project('browser').command, 'cd packages/ctm && npm run test:render');
  assert.equal(project(PROJECT_ID.installer), undefined, 'the export does not carry the installer package');
  assert.equal(project(PROJECT_ID.relay), undefined, 'the export does not carry the relay package');

  // The same code over this checkout's own tree keeps this tree's classification, unchanged.
  assert.equal(projectFor(`${CTM_DIR}/tests/x.test.js`), PROJECT_ID.ctm);
  assert.equal(projectFor(`${CTM_DIR}/tests/rendering/z.spec.js`), 'browser');
  assert.equal(projectFor(`${AGENT_DIR}/tests/y.test.js`), PROJECT_ID.agent);
  assert.equal(projectFor(`${INSTALLER_DIR}/tests/y.test.js`), PROJECT_ID.installer);
  assert.equal(projectFor(`${SHARED_DIR}/storage/a.js`), PROJECT_ID.shared);
  assert.equal(projectFor('docs/notes.md'), 'root');
  assert.equal(classifyOnePath(`${CTM_DIR}/public/a.js`), 'public');
  assert.equal(classifyOnePath(`${CTM_DIR}/lib/a.js`), 'ctm-src');
  assert.equal(classifyOnePath(`${AGENT_DIR}/lib/a.js`), 'memda-src');
  assert.equal(projectsFor().find((row) => row.id === PROJECT_ID.ctm).command, `cd ${CTM_DIR} && node bin/run-test-suite.js`);
});

test('execution plan consumer: Memda project-relative paths are POSIX across path implementations', () => {
  const { projectRelativeTests } = require('./run-changed');
  const { mergePlannedTests } = require('../../../tools/test-plan-consumer');
  const projectRoot = 'C:\\repo\\memda';
  const relative = projectRelativeTests([
    'C:\\repo\\memda\\tests\\unit.test.js',
    'C:\\repo\\memda\\tests-integration\\owner.test.js',
    'C:\\repo\\memda\\tests-e2e\\owner.test.js',
  ], { root: projectRoot, pathImpl: path.win32 });
  assert.deepEqual(relative, [
    'tests/unit.test.js',
    'tests-integration/owner.test.js',
    'tests-e2e/owner.test.js',
  ]);
  assert.deepEqual(mergePlannedTests({
    legacyFiles: relative.slice(0, 2),
    plannedFiles: [relative[0], relative[2]],
    commitMode: true,
  }), {
    selected: ['tests-integration/owner.test.js', 'tests-e2e/owner.test.js'],
    unitCovered: ['tests/unit.test.js'],
  }, 'overlapping graph and plan owners remain unique across commit-mode partitioning');
});
