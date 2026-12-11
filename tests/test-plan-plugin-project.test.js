'use strict';
// @test-inputs: ../tools/test-plan.js ../tools/lib-repo-layout.js ../tools/test-plan-consumer.js ../tools/test-gate-coverage.js

// The self-hosted relay PLUGIN (`plugins/relay/`, project id `relay-plugin`) is a project of its own
// in THIS tree. This file pins: "a change to `plugins/relay/tests/*.test.js` runs the relay suite and
// does not widen to `all_phases`".
//
// Before the project existed, `plugins/relay/tests/*.test.js` sat in NO project's roots: `inventory()`
// could not see the 23 files, so the gate never ran them, and a changed one ran only through the
// self-select -- projected into the **`root`** lane (`tests/` + `tests-integration/`, 413 files).
// A `plugins/relay/src/client.js` change was worse: with no node in the impact graph it resolved
// through the declared `plugins/**` ownership row to the `root` COMPONENT fallback, which marks every
// root-project test file `scheduled-broad-lane` (406 of 413 in this tree). These cases pin the
// replacement: the plugin's own project, its own 23-file inventory, and its own gate lane.
//
// (a) a `plugins/relay/src/...` change is classified `relay-plugin` and selects the relay tests
// that reach it, with NO uncertainty row, NO component fallback and no root-lane widening;
// (b) a changed `plugins/relay/tests/*.test.js` self-selects as the relay plugin's own test (the
// first half) and is the file the gate's `relay-plugin-selected` lane is handed;
// (c) the plan's own Node obligation set -- the seam the gate's `project_node_files` projection
// reads (tools/test-gate-coverage.js `project`, which fails closed on an unknown id) -- accepts
// `--project relay-plugin`;
// (d) an unrelated change (a CTM lib file) does NOT schedule the relay-plugin lane;
// (e) a tree that does not carry the directory has no `relay-plugin` project at all (the export
// routes `plugins/relay/**` to the owner-only `personal` bucket and carries no such directory).
//
// (e) runs in both trees; (a)-(d) describe THIS tree's project and skip where the layout table does
// not resolve it.
//
// Everything runs against a throwaway git fixture under os.tmpdir(): no real home, no gate run, no
// service. The fixture root is asserted to sit under os.tmpdir() before the first write. Directory
// names come from the layout table and from binScript(), never from a literal
// (tools/layout-literal-lint.js).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binScript } = require('../packages/shared/repo-root');
const { projectDirs, NAME_TO_PROJECT, projectFor } = require('../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
// The script directory is named by packages/shared/repo-root.js, never spelled: the export renames it
// (tools/repo-root-join-lint.js).
const PLANNER = binScript('test-plan.js', __dirname);
const COVERAGE = binScript('test-gate-coverage.js', __dirname);
// The project directories come from THIS tree's own layout table, never from a literal: the export
// renames them (tools/layout-literal-lint.js).
const LAYOUT_DIRS = projectDirs(REPO_ROOT);
const CTM_DIR = LAYOUT_DIRS.ctm;
// THIS tree's relay-plugin project. A tree whose layout table does not resolve the id carries no
// `plugins/relay` directory at all (the export routes it to `personal`), so the cases below that need
// it skip there.
const RELAY_DIR = LAYOUT_DIRS['relay-plugin'];
const RELAY_SKIP = RELAY_DIR
  ? false
  : 'this tree carries no relay-plugin project: the export routes the relay plugin to the owner-only '
    + 'personal bucket and ships no directory for it';

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...sanitizedGitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout.trim();
}

// A throwaway git world holding the given files, committed as its base. The caller then edits a file
// and plans `--mode worktree --base HEAD`, exactly like a commit gate run.
function makeWorld(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-plugin-project-'));
 // The fixture must live under os.tmpdir(): assert it BEFORE the first write.
  assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()), `fixture root escaped os.tmpdir(): ${root}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);
  git(['init', '-q'], root);
  git(['config', 'user.email', 'fixture@example.com'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['add', '.'], root);
  git(['commit', '-qm', 'base'], root);
  return root;
}

function writeFile(root, rel, content) {
  const absolute = path.join(root, rel);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

function runPlanner(root) {
  const result = spawnSync(process.execPath, [PLANNER, '--root', root, '--base', 'HEAD', '--mode', 'worktree', '--json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(result.status, 0, `planner failed:\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

const dispositionOf = (plan, file) => plan.dispositions.find((row) => row.file === file);

// The fixture's relay source and the two tests under the plugin's own tests/ directory: one that
// reaches the source through the require graph, one that reaches nothing.
const RELAY_SOURCE = `${RELAY_DIR}/src/client.js`;
const RELAY_OWNER = `${RELAY_DIR}/tests/relay-client.test.js`;
const RELAY_STRANGER = `${RELAY_DIR}/tests/stranger.test.js`;
const CTM_SOURCE = `${CTM_DIR}/lib/ctm-only.js`;
const CTM_OWNER = `${CTM_DIR}/tests/ctm-only.test.js`;

function worldFiles() {
  return {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [RELAY_SOURCE]: "module.exports = { createRelayClient: () => 'v1' };\n",
    [RELAY_OWNER]: "const test = require('node:test');\nconst { createRelayClient } = require('../src/client.js');\ntest('client', () => { if (!createRelayClient) throw new Error('missing'); });\n",
    [RELAY_STRANGER]: "const test = require('node:test');\ntest('stranger', () => {});\n",
    [CTM_SOURCE]: "module.exports = { flag: 1 };\n",
    [CTM_OWNER]: "const test = require('node:test');\nconst { flag } = require('../lib/ctm-only');\ntest('flag', () => { if (!flag) throw new Error('missing'); });\n",
  };
}

test('a relay-plugin src change is a narrow relay-plugin plan: it selects its own owners, never the root lane', { skip: RELAY_SKIP }, (t) => {
  const root = makeWorld(t, worldFiles());
  writeFile(root, RELAY_SOURCE, "module.exports = { createRelayClient: () => 'v2' };\n");

  const plan = runPlanner(root);

  assert.equal(plan.fallback, false, `a relay src change must not fall back (uncertainty: ${JSON.stringify(plan.uncertainty)})`);
  assert.deepEqual(plan.uncertainty, [], 'no uncertainty row at all: the file is a graph node with a known owner');
  assert.equal(projectFor(RELAY_SOURCE), 'relay-plugin');
  assert.equal(dispositionOf(plan, RELAY_OWNER).disposition, 'run');
  assert.equal(dispositionOf(plan, RELAY_OWNER).project, 'relay-plugin', 'the relay owner runs in the relay lane, not the root lane');
  assert.equal(dispositionOf(plan, RELAY_STRANGER).disposition, 'not-impacted');
  assert.equal(dispositionOf(plan, CTM_OWNER).disposition, 'not-impacted', 'a CTM test is not widened by a relay change');
 // The root lane is NOT widened: no root-project test is marked `scheduled-broad-lane` (before the
 // project existed, every one of them was -- a 406-file ceiling).
  assert.deepEqual(
    plan.dispositions.filter((row) => row.project === 'root' && row.disposition === 'scheduled-broad-lane'),
    [],
    'no root-project test is scheduled by a relay change',
  );
  assert.equal(plan.selectedByProject.root, 0, 'the root project selects nothing for a relay change');

  const row = plan.inventories.find((project) => project.id === 'relay-plugin');
  assert.ok(row, 'the plan carries a relay-plugin project row');
  assert.deepEqual(row.roots, [`${RELAY_DIR}/tests`, `${RELAY_DIR}/tests-integration`, `${RELAY_DIR}/tests-e2e`]);
 // The plugin's e2e tier is a project root, so the relay's own end-to-end suite is selected.
  assert.ok(row.roots.includes(`${RELAY_DIR}/tests-e2e`), 'relay-plugin roots include the e2e tier');
  assert.equal(row.lane, 'relay-plugin');
 // Two segments deep, so the runner is `../../bin/with-test-slots.js` (every other project here is
 // one segment deep and uses `../tools...`).
  assert.equal(row.command, `cd ${RELAY_DIR} && node ../../bin/with-test-slots.js -- node --test`);
  assert.equal(plan.inventorySizes['relay-plugin'], 2, 'both relay tests are discovered');
  assert.equal(plan.selectedByProject['relay-plugin'], 1);
});

test('a changed relay test self-selects as a relay-plugin test, and the gate lane is handed it', { skip: RELAY_SKIP }, (t) => {
  const root = makeWorld(t, worldFiles());
  writeFile(root, RELAY_OWNER, `${fs.readFileSync(path.join(root, RELAY_OWNER), 'utf8')}\n// changed\n`);

  const plan = runPlanner(root);

  assert.equal(dispositionOf(plan, RELAY_OWNER).disposition, 'run', 'the changed relay test runs');
  assert.equal(dispositionOf(plan, RELAY_OWNER).project, 'relay-plugin', 'it runs in the relay plugin lane, not the root lane');
  assert.deepEqual(plan.uncertainty, [], 'a discovered test is not uncertain');
  assert.equal(plan.fallback, false, 'one changed relay test does not schedule every lane in the tree');
  assert.equal(dispositionOf(plan, RELAY_STRANGER).disposition, 'not-impacted');

 // The gate's own obligation set names the file, so it can never be silently dropped ...
  const { requiredPlanFiles, validatePlan } = require('../tools/test-plan-consumer');
  assert.ok(requiredPlanFiles(plan).includes(RELAY_OWNER), `requiredPlanFiles() names the relay test (got ${JSON.stringify(requiredPlanFiles(plan))})`);
  assert.doesNotThrow(() => validatePlan(plan));

 // ... and tools/test-gate.sh's project_node_files -> tools/test-gate-coverage.js `project` is the seam
 // that hands it to the `relay-plugin-selected` phase. An unknown project id fails closed there, so
 // this call is also the pin that `relay-plugin` was added to PARENT_CLI_PROJECTS.
  writeFile(root, 'plan.json', JSON.stringify(plan));
  const planPath = path.join(root, 'plan.json');
  const tree = git(['rev-parse', 'HEAD^{tree}'], root);
  const projected = spawnSync(process.execPath, [
    COVERAGE, 'project', '--project', 'relay-plugin', '--repo-root', root, '--tree', tree, '--plan', planPath,
  ], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(projected.status, 0, `coverage projection failed:\n${projected.stderr}`);
  const files = projected.stdout.split('\0').filter(Boolean);
  assert.deepEqual(files, [RELAY_OWNER], `the relay lane is handed exactly its outstanding owner (got ${JSON.stringify(files)})`);
});

test('a relay-plugin src change projects into the relay-plugin lane and into no other', { skip: RELAY_SKIP }, (t) => {
  const root = makeWorld(t, worldFiles());
  writeFile(root, RELAY_SOURCE, "module.exports = { createRelayClient: () => 'v3' };\n");
  const plan = runPlanner(root);

  const { plannedTestsForProject } = require('../tools/test-plan-consumer');
  assert.deepEqual(
    plannedTestsForProject(plan, {
      project: 'relay-plugin', projectDir: RELAY_DIR, allTests: ['tests/relay-client.test.js', 'tests/stranger.test.js'],
    }),
    ['tests/relay-client.test.js'],
  );
 // A relay change never reaches the root project's obligations.
  const { requiredPlanFiles } = require('../tools/test-plan-consumer');
  assert.equal(
    requiredPlanFiles(plan).some((file) => file.startsWith('tests/') && file !== RELAY_OWNER),
    false,
    `no root-project file is required by a relay change (got ${JSON.stringify(requiredPlanFiles(plan))})`,
  );
});

test('an unrelated change does not schedule the relay-plugin lane', { skip: RELAY_SKIP }, (t) => {
  const root = makeWorld(t, worldFiles());
  writeFile(root, CTM_SOURCE, "module.exports = { flag: 2 };\n");

  const plan = runPlanner(root);
  assert.equal(plan.fallback, false);
  assert.equal(dispositionOf(plan, CTM_OWNER).disposition, 'run');
  assert.equal(dispositionOf(plan, RELAY_OWNER).disposition, 'not-impacted');
  assert.equal(dispositionOf(plan, RELAY_STRANGER).disposition, 'not-impacted');
  assert.equal(plan.selectedByProject['relay-plugin'], 0);

  const { requiredPlanFiles } = require('../tools/test-plan-consumer');
  const required = requiredPlanFiles(plan);
  assert.equal(required.some((file) => file.startsWith(`${RELAY_DIR}/`)), false, `no relay-plugin file is scheduled (got ${JSON.stringify(required)})`);
});

test('a tree that does not carry plugins/relay has no relay-plugin project (the export ships none)', (t) => {
 // The layout table's own answer for this tree, and the export spelling the routing file uses.
  assert.equal(NAME_TO_PROJECT.get('plugins/relay'), 'relay-plugin');
  assert.notEqual(RELAY_DIR, CTM_DIR);

 // An export-shaped tree: one `packages/*` workspace root, brand-named manifests, and no
 // `plugins/relay` anywhere. `buildProjects` skips a project whose directory the tree lacks, so the
 // planner there never emits a row for it (this is why the id is harmless in the destination).
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-plugin-export-'));
  assert.equal(path.dirname(fs.realpathSync(exportRoot)), fs.realpathSync(os.tmpdir()));
  t.after(() => fs.rmSync(exportRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(exportRoot, 'package.json'), JSON.stringify({ name: 'root-package', workspaces: ['packages/*'] }));
  fs.mkdirSync(path.join(exportRoot, 'packages', 'ctm'), { recursive: true });
  fs.writeFileSync(path.join(exportRoot, 'packages', 'ctm', 'package.json'), JSON.stringify({ name: '@memda/ctm' }));

  const { projectsFor } = require('../tools/test-plan');
  assert.equal(projectsFor(exportRoot).some((project) => project.id === 'relay-plugin'), false, 'no relay-plugin project in a tree without the directory');
  assert.equal(projectDirs(exportRoot)['relay-plugin'], undefined);
});
