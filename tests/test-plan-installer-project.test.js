'use strict';
// @test-inputs: ../tools/test-plan.js ../tools/lib-repo-layout.js ../tools/test-plan-consumer.js ../tools/test-gate-coverage.js

// The data migrator (`packages/installer/`) is a project of its own in THIS tree.
//
// Before this project existed, `packages/installer/tests/*.test.js` sat in NO project's roots -- the gate
// never ran them -- and every `packages/installer/lib/**/*.js` change had no node in the impact graph, so it
// was an `unmapped-executable-input` with the repo-wide `fallback: 'broad'` (≈2700 CTM + ≈1000
// Memda + ≈260 browser files, hours on a loaded box). These cases pin four facts:
//
//   (a) an `packages/installer/lib...` change is classified `installer` and selects the installer tests that
//       reach it, with NO uncertainty row and NO broad fallback;
//   (b) the plan's own Node obligation set -- the seam the gate's `project_node_files` projection
//       reads (tools/test-gate-coverage.js `project`) -- schedules the installer lane for that plan;
//   (c) the OSS export's classification is UNCHANGED: there, the migrator's package (`create-memda`)
//       is the `create-memda` project, whose lane already runs the migrator's suite, and no
//       `installer` project exists;
//   (d) an unrelated change (a CTM lib file) does NOT schedule the installer lane.
//
// (a), (b) and (d) describe THIS tree's extra project, which the export does not carry (its migrator
// files ARE its `create-memda` package), so they skip there with that reason. (c) runs in both.
//
// Everything runs against a throwaway git fixture under os.tmpdir(): no real home, no gate run, no
// service. The fixture root is asserted to sit under os.tmpdir() before the first write.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binScript } = require('../packages/shared/repo-root');
const { projectDirs, NAME_TO_PROJECT, projectFor, projectOf } = require('../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
// The script directory is named by packages/shared/repo-root.js, never spelled: the export renames it
// (tools/repo-root-join-lint.js).
const PLANNER = binScript('test-plan.js', __dirname);
const COVERAGE = binScript('test-gate-coverage.js', __dirname);
// The project directories come from THIS tree's own layout table, never from a literal: the export
// renames them (tools/layout-literal-lint.js).
const LAYOUT_DIRS = projectDirs(REPO_ROOT);
const CTM_DIR = LAYOUT_DIRS.ctm;
// THIS tree's migrator project. The export has none -- its migrator files are its `create-memda`
// package (`packages/installer`, manifest name `create-memda`) -- so the cases below that need this
// directory skip there.
const INSTALLER_DIR = LAYOUT_DIRS.installer;
const INSTALLER_SKIP = INSTALLER_DIR
  ? false
  : 'this tree carries no installer project: its migrator files are its create-memda package '
    + `(${LAYOUT_DIRS[NAME_TO_PROJECT.get('@memda/installer')]})`;

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...sanitizedGitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout.trim();
}

// A throwaway git world holding the given files, committed as its base. The caller then edits a
// file and plans `--mode worktree --base HEAD`, exactly like a commit gate run.
function makeWorld(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-installer-project-'));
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

// The fixture's migrator source and the two tests under its own tests/ directory: one that reaches
// the source through the require graph, one that reaches nothing.
const INSTALLER_SOURCE = `${INSTALLER_DIR}/lib/migrate/volume.js`;
const INSTALLER_OWNER = `${INSTALLER_DIR}/tests/migrate-volume.test.js`;
const INSTALLER_STRANGER = `${INSTALLER_DIR}/tests/stranger.test.js`;
const CTM_SOURCE = `${CTM_DIR}/lib/ctm-only.js`;
const CTM_OWNER = `${CTM_DIR}/tests/ctm-only.test.js`;

function worldFiles() {
  return {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [INSTALLER_SOURCE]: "module.exports = { volume: 'v1' };\n",
    [INSTALLER_OWNER]: "const test = require('node:test');\nconst { volume } = require('../lib/migrate/volume');\ntest('volume', () => { if (!volume) throw new Error('missing'); });\n",
    [INSTALLER_STRANGER]: "const test = require('node:test');\ntest('stranger', () => {});\n",
    [CTM_SOURCE]: "module.exports = { flag: 1 };\n",
    [CTM_OWNER]: "const test = require('node:test');\nconst { flag } = require('../lib/ctm-only');\ntest('flag', () => { if (!flag) throw new Error('missing'); });\n",
  };
}

test('an packages/installer/lib change is a narrow installer plan: it selects its own owners and never falls back to broad', { skip: INSTALLER_SKIP }, (t) => {
  const root = makeWorld(t, worldFiles());
  writeFile(root, INSTALLER_SOURCE, "module.exports = { volume: 'v2' };\n");

  const plan = runPlanner(root);

  assert.equal(plan.fallback, false, `an installer lib change must not fall back (uncertainty: ${JSON.stringify(plan.uncertainty)})`);
  assert.deepEqual(plan.uncertainty, [], 'no uncertainty row at all: the file is a graph node with a known owner');
  assert.equal(projectFor(INSTALLER_SOURCE), 'installer');
  assert.equal(dispositionOf(plan, INSTALLER_OWNER).disposition, 'run');
  assert.equal(dispositionOf(plan, INSTALLER_OWNER).project, 'installer');
  assert.equal(dispositionOf(plan, INSTALLER_STRANGER).disposition, 'not-impacted');
  assert.equal(dispositionOf(plan, CTM_OWNER).disposition, 'not-impacted', 'a CTM test is not widened by an installer change');

  const row = plan.inventories.find((project) => project.id === 'installer');
  assert.ok(row, 'the plan carries an installer project row');
  // Both of the migrator's root directories, in PROJECT_TIERS order: `tests-integration` is the
  // heavyweight tier `migrate-big-file-e2e.test.js` was moved into (2.1 GiB of I/O is no unit test),
  // and it must be a root here or the file would belong to no project and quietly leave the gate.
  assert.deepEqual(row.roots, [`${INSTALLER_DIR}/tests`, `${INSTALLER_DIR}/tests-integration`]);
  assert.equal(row.lane, 'installer');
  assert.equal(row.command, `cd ${INSTALLER_DIR} && node ../bin/with-test-slots.js -- node --test`);
  assert.equal(plan.inventorySizes.installer, 2, 'both installer tests are discovered');
  assert.equal(plan.selectedByProject.installer, 1);
});

test('the gate schedules the installer lane for that plan (plan consumer projection + remaining-owner projection)', { skip: INSTALLER_SKIP }, (t) => {
  const root = makeWorld(t, worldFiles());
  writeFile(root, INSTALLER_SOURCE, "module.exports = { volume: 'v3' };\n");

  // The plan the gate persists, written where the coverage CLI can read it.
  writeFile(root, 'plan.json', JSON.stringify(runPlanner(root)));
  const planPath = path.join(root, 'plan.json');
  const tree = git(['rev-parse', 'HEAD^{tree}'], root);

  const { loadExecutionPlan, requiredPlanFiles, plannedTestsForProject } = require('../tools/test-plan-consumer');
  const plan = loadExecutionPlan(planPath);
  const required = requiredPlanFiles(plan);
  assert.ok(required.includes(INSTALLER_OWNER), `the installer owner is a required Node obligation (got ${JSON.stringify(required)})`);
  assert.deepEqual(
    plannedTestsForProject(plan, {
      project: 'installer', projectDir: INSTALLER_DIR, allTests: ['tests/migrate-volume.test.js', 'tests/stranger.test.js'],
    }),
    ['tests/migrate-volume.test.js'],
  );

  // tools/test-gate.sh's project_node_files -> tools/test-gate-coverage.js `project`: the exact file
  // list the `installer-selected` phase is handed (no invocation directory yet, so nothing is
  // covered and every required installer owner is still outstanding).
  const projected = spawnSync(process.execPath, [
    COVERAGE, 'project', '--project', 'installer', '--repo-root', root, '--tree', tree, '--plan', planPath,
  ], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(projected.status, 0, `coverage projection failed:\n${projected.stderr}`);
  const files = projected.stdout.split('\0').filter(Boolean);
  assert.deepEqual(files, [INSTALLER_OWNER], `the installer lane is handed exactly its outstanding owner (got ${JSON.stringify(files)})`);
});

test('the OSS export keeps its classification: the migrator package is the create-memda project, and no installer project exists there', (t) => {
  // The decision, pinned: both export spellings of the migrator package name the create-memda
  // project (which runs the migrator's suite from `packages/installer`), and neither is `installer`.
  const INSTALLER_EXPORT_MANIFEST = 'create-memda';
  const EXPORT_INSTALLER_PROJECT = NAME_TO_PROJECT.get('@memda/installer');
  assert.equal(NAME_TO_PROJECT.get(INSTALLER_EXPORT_MANIFEST), EXPORT_INSTALLER_PROJECT);
  assert.notEqual(EXPORT_INSTALLER_PROJECT, 'installer');

  // This tree: when the tree carries the migrator directory it is its own project, and the package
  // name it borrows (`packages/installer/package.json` is named `create-memda`) never re-spells it --
  // `packages/installer/` here is a DIFFERENT package and keeps its own project.
  const createMemdaDir = LAYOUT_DIRS[EXPORT_INSTALLER_PROJECT];
  assert.equal(projectFor(`${createMemdaDir}/tests/x.test.js`), EXPORT_INSTALLER_PROJECT);
  if (INSTALLER_DIR) {
    assert.equal(projectFor(`${INSTALLER_DIR}/tests/x.test.js`), 'installer');
    assert.equal(projectFor(`${INSTALLER_DIR}/lib/migrate/volume.js`), 'installer');
    assert.notEqual(INSTALLER_DIR, createMemdaDir);
  }

  // An export-shaped tree: one `packages/*` workspace root, brand-named manifests. The workspace
  // directory spellings and package names come from the name table, so this fixture is the same
  // test in either tree; the migrator package's OWN directory is deliberately not spelled -- the
  // layout-literal lint refuses a test that writes a destination directory name.
  const workspaceOf = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
  const manifestOf = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.startsWith('@'))[0];
  // Project ids are looked up through the name table too: `memda` is this tree's directory NAME and
  // the export renames the id along with it (tools/layout-literal-lint.js).
  const AGENT_PROJECT = NAME_TO_PROJECT.get('@memda/agent');
  const CTM_WS = workspaceOf('ctm');
  // The workspace parent (`packages`) is the ctm workspace's own parent, and a project whose table
  // spelling is not itself a workspace path keeps its basename under that parent -- the same string
  // in either tree.
  const WORKSPACE_PARENT = path.posix.dirname(CTM_WS);
  const workspaceDirFor = (project) => `${WORKSPACE_PARENT}/${path.posix.basename(LAYOUT_DIRS[project])}`;
  const MIGRATOR_PKG = `${WORKSPACE_PARENT}/migrator-pkg`;
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-installer-export-'));
  assert.equal(path.dirname(fs.realpathSync(exportRoot)), fs.realpathSync(os.tmpdir()));
  t.after(() => fs.rmSync(exportRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(exportRoot, 'package.json'), JSON.stringify({ name: 'root-package', workspaces: [`${WORKSPACE_PARENT}/*`] }));
  const spec = [[CTM_WS, manifestOf('ctm')], [workspaceOf(AGENT_PROJECT), manifestOf(AGENT_PROJECT)], [workspaceDirFor('shared-storage'), manifestOf('shared-storage')], [MIGRATOR_PKG, INSTALLER_EXPORT_MANIFEST]];
  for (const [dir, name] of spec) {
    fs.mkdirSync(path.join(exportRoot, dir), { recursive: true });
    fs.writeFileSync(path.join(exportRoot, dir, 'package.json'), JSON.stringify({ name }));
  }

  // The migrator's export package resolves through its manifest NAME, to the create-memda project.
  assert.equal(projectOf(`${MIGRATOR_PKG}/tests/x.test.js`, exportRoot), EXPORT_INSTALLER_PROJECT);
  assert.equal(projectOf(`${MIGRATOR_PKG}/lib/migrate/volume.js`, exportRoot), EXPORT_INSTALLER_PROJECT);

  // ...and the export carries no `installer` project: buildProjects skips a project this tree lacks.
  const { projectsFor } = require('../tools/test-plan');
  assert.equal(projectsFor(exportRoot).some((row) => row.id === 'installer'), false);
  const installerProject = projectsFor(exportRoot).find((row) => row.id === EXPORT_INSTALLER_PROJECT);
  assert.deepEqual(installerProject.roots, [MIGRATOR_PKG]);
  assert.equal(installerProject.command, `cd ${MIGRATOR_PKG} && npm test`);
});

test('an unrelated change does not schedule the installer lane', { skip: INSTALLER_SKIP }, (t) => {
  const root = makeWorld(t, worldFiles());
  writeFile(root, CTM_SOURCE, "module.exports = { flag: 2 };\n");

  const plan = runPlanner(root);
  assert.equal(plan.fallback, false);
  assert.equal(dispositionOf(plan, CTM_OWNER).disposition, 'run');
  assert.equal(dispositionOf(plan, INSTALLER_OWNER).disposition, 'not-impacted');
  assert.equal(dispositionOf(plan, INSTALLER_STRANGER).disposition, 'not-impacted');
  assert.equal(plan.selectedByProject.installer, 0);

  const { requiredPlanFiles } = require('../tools/test-plan-consumer');
  const required = requiredPlanFiles(plan);
  assert.equal(required.some((file) => file.startsWith(`${INSTALLER_DIR}/`)), false, `no installer file is scheduled (got ${JSON.stringify(required)})`);
});
