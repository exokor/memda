'use strict';
const S = require('../state');
const writeFixture = require('../parts/01-write-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('../../../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { projectDirs } = require('../../../tools/lib-repo-layout');


// @test-inputs: ../../../tools/ ../../../tools/lib/lint-mask.js ../../../tests/test-contracts.json
// @test-inputs: ../../../packages/ctm/package.json ../../../packages/ctm/tests/rendering/playwright.config.js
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
{ const __split_t = require('../../../tools/doc-status-lint'); S.commitReferencesExist = __split_t.commitReferencesExist; S.resolveCommitReferences = __split_t.resolveCommitReferences; }
{ const __split_t = require('../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../../../tests/helpers/gate-synthetic-producer-fixture'); S.isNodePhase = __split_t.isNodePhase; S.syntheticOverridePrefix = __split_t.syntheticOverridePrefix; S.writeSyntheticScopes = __split_t.writeSyntheticScopes; }
 // predates --commit entirely (no MODE_COMMIT)

// Host-wide lock dir the real gate uses (tools/test-gate.sh: "${TMPDIR:-/tmp}/ctm-memda-test-gate.lock").
S.LOCK_DIR = path.join(os.tmpdir(), 'ctm-memda-test-gate.lock');

{ const __split_t = require('../../../tests/helpers/deflake-fixture'); S.sh = __split_t.sh; S.gitEnvFor = __split_t.gitEnvFor; }

S.SYNTHETIC_SUPPORT_FILES = require('../../../tests/helpers/gate-synthetic-producer-fixture').SYNTHETIC_SUPPORT_FILES;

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

S.test('copied gate forwards --no-cache through every broad and full Node lane', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeForwardingGateFixture(t);
  const capture = path.join(fixtureRoot, '.git', 'argv.jsonl');
  S.sh('git', ['branch', '-M', 'main'], fixtureRoot, gitEnv);
  S.sh('git', ['checkout', '-qb', 'subject'], fixtureRoot, gitEnv);
  // A bin change deliberately selects the broad static G1/G2/G3 route.
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${REPO_BIN_DIR}/test-local-policy.js`]: 'module.exports = 2;\n',
    'tests/forwarding-selected.test.js': "require('node:test')('selected', () => {});\n",
  });
  const quietOverrides = {
    'doc-lint': 'true', 'ctm-lint': 'true', 'memda-lint': 'true',
    'ctm-render-smoke-image': 'true', 'ctm-render-smoke-curated': 'true',
    // These whole-tree phases now register under
    // --full, and a copied fixture tree carries neither tools/lint-shared-copy-parity.js nor parity/cli.js.
    'model-facts-lint': 'true', 'model-roles-lint': 'true', 'shared-copy-parity-lint': 'true',
    'parity-catalogue-lint': 'true', 'derived-fresh': 'true',
  };
  const quiet = writeFixture.writePhasesFile(fixtureRoot, quietOverrides);
  const broad = writeFixture.runGate(fixtureRoot, gitEnv, ['--fast', '--changed', '--no-cache', '--phases-file', quiet], { GATE_ARGV_CAPTURE: capture });
  assert.equal(broad.status, 0, broad.out);
  const broadCalls = writeFixture.readArgvCapture(capture);
  for (const phase of ['release-contracts', 'test-substrate', 'create-memda-unit', 'shared', 'root-selected']) {
    const args = broadCalls.find((call) => call.kind === 'slots' && call.args[1] === phase)?.args;
    assert.ok(args, `missing ${phase}: ${JSON.stringify(broadCalls)}`);
    assert.equal(args.filter((arg) => arg === '--no-cache').length, 1, `${phase}: ${args}`);
    assert.ok(args.indexOf('--no-cache') < args.indexOf('--'), `${phase}: wrapper option must precede --`);
  }
  for (const kind of ['ctm-runner', 'memda-hermetic', 'memda-changed']) {
    const calls = broadCalls.filter((call) => call.kind === kind);
    assert.ok(calls.length, `missing ${kind}: ${JSON.stringify(broadCalls)}`);
    for (const call of calls) assert.equal(call.args.filter((arg) => arg === '--no-cache').length, 1, `${kind}: ${call.args}`);
  }

  fs.unlinkSync(capture);
  const defaultBroad = writeFixture.runGate(fixtureRoot, gitEnv, ['--fast', '--changed', '--phases-file', quiet], { GATE_ARGV_CAPTURE: capture });
  assert.equal(defaultBroad.status, 0, defaultBroad.out);
  const defaultCalls = writeFixture.readArgvCapture(capture);
  assert.ok(defaultCalls.length, 'default control must invoke copied default commands');
  for (const call of defaultCalls) assert.equal(call.args.includes('--no-cache'), false, `${call.kind}: ${call.args}`);

  fs.unlinkSync(capture);
  const full = writeFixture.runGate(fixtureRoot, gitEnv, ['--full', '--no-cache', '--phases-file', quiet], { GATE_ARGV_CAPTURE: capture });
  assert.equal(full.status, 0, full.out);
  const fullCalls = writeFixture.readArgvCapture(capture);
  const rootFull = fullCalls.find((call) => call.kind === 'slots' && call.args[1] === 'root-full')?.args;
  assert.ok(rootFull, `missing root-full: ${JSON.stringify(fullCalls)}`);
  assert.equal(rootFull.filter((arg) => arg === '--no-cache').length, 1, rootFull.join(' '));
  assert.ok(rootFull.indexOf('--no-cache') < rootFull.indexOf('--'), rootFull.join(' '));
  for (const kind of ['ctm-runner', 'memda-hermetic']) {
    const call = fullCalls.find((entry) => entry.kind === kind);
    assert.ok(call, `missing ${kind}: ${JSON.stringify(fullCalls)}`);
    assert.equal(call.args.filter((arg) => arg === '--no-cache').length, 1, `${kind}: ${call.args}`);
    assert.ok(call.args.includes('--tier'), `${kind}: ${call.args}`);
  }

  fs.unlinkSync(capture);
  writeFixture.commitChange(fixtureRoot, gitEnv, { 'packages/ctm/tests/forwarding-leaf.test.js': "require('node:test')('leaf', () => {});\n" });
  const refreshedQuiet = writeFixture.writePhasesFile(fixtureRoot, quietOverrides);
  const selective = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--no-cache', '--phases-file', refreshedQuiet], { GATE_ARGV_CAPTURE: capture });
  assert.equal(selective.status, 0, selective.out);
  const selectedRunner = writeFixture.readArgvCapture(capture).find((call) => call.kind === 'ctm-runner');
  assert.ok(selectedRunner, `missing ctm selected runner: ${JSON.stringify(writeFixture.readArgvCapture(capture))}`);
  assert.equal(selectedRunner.args.filter((arg) => arg === '--no-cache').length, 1, selectedRunner.args.join(' '));
});

// ---------------------------------------------------------------------------
// tests-slow/ classifies as the 'tests' change class, same as
// tests/tests-integration/tests-e2e -- a slow-tier file touched in a commit
// must route through the normal unit+changed phases, not fall through to
// 'other' (which would trigger the full ALL_PHASES fallback).
// ---------------------------------------------------------------------------

S.test('classify_one_path: a */tests-slow/* path classifies as tests', () => {
  const out = S.execFileSync('bash', ['-c', `
    source "${S.LIB_CLASSES}"
    classify_one_path "packages/ctm/tests-slow/restart-auto-resume.test.js"
    classify_one_path "packages/agent/tests-slow/mcp-gateway-survival-soak.test.js"
  `], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(out, ['tests', 'tests']);
});

// ---------------------------------------------------------------------------
// The gate-scales-with-change contract.
//
// A lockfile is a build INPUT for exactly one project's install, so it classifies
// as `lockfile` and selects the lanes that install backs. Before this change
// `package-lock.json` fell to the catch-all class `other`, whose phase list is
// EMPTY: the delta ran no lane through the class routing (a gate that passes while
// testing nothing). The fix must not overshoot the other way -- class `infra`
// widens to $ALL_PHASES, the whole legacy gate -- and it must not reclassify the
// manifest.
// ---------------------------------------------------------------------------

S.test('classify_one_path gives every lockfile class lockfile and keeps package.json infra', () => {
  // The four lockfile paths the acceptance criteria name: the repo root lockfile plus the three
  // per-project lockfiles this tree carries. Directory names come from the layout table, never a
  // literal, so the OSS export (which renames them) exercises the same rule.
  const layout = projectDirs(S.REPO_ROOT);
  const lockfiles = [
    'package-lock.json',
    `${layout.ctm}/package-lock.json`,
    `${layout['memda']}/package-lock.json`,
    `${layout['create-memda']}/package-lock.json`,
  ];
  // The planner's own GATE_INFRASTRUCTURE_PATHS is the source of truth for which
  // lockfiles the gate treats as infrastructure, so this pin must COVER it rather than restate a
  // list that could silently drift from it.
  const { GATE_INFRASTRUCTURE_PATHS } = require('../../../tools/test-plan');
  const infrastructureLockfiles = GATE_INFRASTRUCTURE_PATHS.filter((file) => file.endsWith('package-lock.json'));
  assert.ok(infrastructureLockfiles.length > 0, 'the planner must carry the lockfile paths it names');
  for (const file of infrastructureLockfiles) {
    assert.ok(lockfiles.includes(file), `${file} is gate infrastructure but is not pinned here`);
  }

  const paths = [...lockfiles, 'package.json'];
  const out = S.execFileSync('bash', [
    '-c', 'source "$1"; shift; for path do classify_one_path "$path"; done',
    'classify-one-path', S.LIB_CLASSES, ...paths,
  ], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(out, [...lockfiles.map(() => 'lockfile'), 'infra']);
});

S.test('a lockfile-only delta selects a non-empty Node lane, never nothing and never everything', () => {
  const layout = projectDirs(S.REPO_ROOT);
  const phasesFor = (file) => S.execFileSync('bash', [
    '-c', 'source "$1"; shift; compute_change_classes "$@"; printf "%s\\n" "${SELECTED_PHASES:-}"',
    'compute-change-classes', S.LIB_CLASSES, file,
  ], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean).sort();
  const rootGroup = ['create-memda-unit', 'release-contracts', 'test-substrate'];

  // The ROOT lockfile pins the root install, so it carries the root obligations -- not the
  // empty list `other` produced, and not the whole legacy gate `infra` produces.
  assert.deepEqual(phasesFor('package-lock.json'), rootGroup.slice().sort());
  // A project lockfile additionally carries that project's own unit/changed/lint lanes --
  // exactly the set its own source class already selected, so a lockfile edit is treated as what
  // it is: a change to that project's build inputs.
  assert.deepEqual(phasesFor(`${layout.ctm}/package-lock.json`),
    [...rootGroup, 'ctm-unit', 'ctm-changed', 'ctm-lint'].sort());
  assert.deepEqual(phasesFor(`${layout['memda']}/package-lock.json`),
    [...rootGroup, 'memda-unit', 'memda-changed', 'memda-lint'].sort());
  assert.deepEqual(phasesFor(`${layout['create-memda']}/package-lock.json`), rootGroup.slice().sort());

  // No lockfile route may reach the broad legacy list -- the direction this WP must not overshoot.
  for (const file of ['package-lock.json', `${layout.ctm}/package-lock.json`, `${layout['memda']}/package-lock.json`]) {
    const phases = phasesFor(file);
    assert.ok(phases.length > 0, `${file} must select at least one lane`);
    assert.ok(!phases.includes('shared'), `${file} must not widen to the whole legacy gate: ${phases.join(' ')}`);
    assert.ok(!phases.includes('ctm-render-edited'), `${file} must not widen to the whole legacy gate: ${phases.join(' ')}`);
  }
  // Guard rail: the manifest is untouched and still takes the broad `infra` route.
  const manifest = phasesFor('package.json');
  for (const marker of ['shared', 'ctm-unit', 'memda-unit']) {
    assert.ok(manifest.includes(marker), `package.json must keep the broad infra widening (missing ${marker}): ${manifest.join(' ')}`);
  }
});

// ---------------------------------------------------------------------------
// The gate-scales-with-change contract.
//
// Above gave a lockfile its own shell class. The planner still kept the lockfile
// paths in GATE_INFRASTRUCTURE_PATHS, whose row is `fallback: broad`: a one-line edit
// to a project lockfile widened SELECTED_PHASES to $ALL_PHASES, so the WHOLE legacy
// gate ran for one project's install input. The selection narrows exactly that family and
// nothing else -- a per-project lockfile plans its own project's lane, the ROOT
// lockfile keeps the repo-wide row (it is not one project's install: in a tree that
// declares workspaces npm hoists every install into it), and every other
// infrastructure path is untouched.
//
// These drive the gate's own read-only selection seam, `--print-phases` (the seam
// tests/gate-phase-selection.test.js drives): it reports the EFFECTIVE phase list --
// the exact predicate every phase block calls, after the planner has been consulted --
// and runs no phase command. It is a `--commit`-only seam.
// ---------------------------------------------------------------------------

const LOCKFILE_JSON = '{"lockfileVersion":3,"packages":{}}\n';

// The lanes that mean "the whole legacy gate": the shared lane, the OTHER project's lanes, the root
// install group, and the render/browser lanes. `ctm-unit`/`ctm-changed`/`create-memda-unit` are
// listed although `*`-unit/changed are this project's own lanes, because a NARROW plan suppresses
// them in favour of the planned `<project>-selected` group that carries the plan's own file list
// (tools/test-gate.sh#phase_selected) -- so their absence is the evidence that this delta is planned
// rather than widened.
const WIDENED_LANES = [
  'shared', 'ctm-unit', 'memda-unit', 'ctm-changed', 'memda-changed', 'memda-lint',
  'create-memda-unit', 'ctm-render-edited', 'ctm-render-selected', 'ctm-full', 'memda-full',
];

// One `--commit --print-phases` run against a throwaway fixture whose delta `mutate` stages.
function printPhases(t, mutate) {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  // The gate writes its durable run record under ${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/
  // gate-runs/. With HOME pointed at the fixture that record would land INSIDE the delta this case
  // classifies, so the state root is pinned outside the fixture (what the repo's own runners do).
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-classes-state-'));
  t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
  mutate(fixtureRoot);
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--print-phases'], { XDG_STATE_HOME: stateRoot });
  const match = result.out.match(/^\[test-gate\] print-phases:(.*)$/m);
  assert.ok(match, `the gate printed no [test-gate] print-phases line:\n${result.out}`);
  return { result, phases: match[1].trim().split(/\s+/).filter(Boolean) };
}

S.test('a project lockfile plans that project\'s lane and never the whole legacy gate', (t) => {
  const layout = projectDirs(S.REPO_ROOT);
  const lockfile = `${layout.ctm}/package-lock.json`;
  const { result, phases } = printPhases(t, (fixtureRoot) => writeFixture.writeFixtureFile(fixtureRoot, lockfile, LOCKFILE_JSON));

  // No repo-wide planner widening -- the bug was this row, not the class routing below it.
  assert.ok(!/\[test-gate\] planner fallback: broad/.test(result.out), result.out);
  assert.ok(!/\[test-gate\] shell fallback: broad/.test(result.out), result.out);
  // The project's own lane survives: its lint phase is selected by the lockfile class and is not
  // suppressed by the plan (the plan's own files travel through the planned `<project>-selected`
  // group the DAG builds after this seam).
  assert.ok(phases.includes('ctm-lint'), `the lockfile's own project keeps its lane: ${phases.join(' ')}`);
  assert.ok(phases.includes('release-contracts'), `the commit obligations are unconditional: ${phases.join(' ')}`);
  // ...and nothing else: not the shared lane, not the other project's lanes, not the root install
  // group (the plan names no root-owned file), and no render/browser/full lane.
  assert.deepEqual(phases.filter((phase) => WIDENED_LANES.includes(phase)), [],
    `a one-project install input must not select the whole legacy gate: ${phases.join(' ')}`);
});

S.test('the root lockfile keeps the repo-wide row and selects every project\'s lane', (t) => {
  const { result, phases } = printPhases(t, (fixtureRoot) => writeFixture.writeFixtureFile(fixtureRoot, 'package-lock.json', LOCKFILE_JSON));

  // The root lockfile is NOT one project's install: in a tree that declares workspaces npm hoists
  // every workspace into it, so no single project id answers for it and the broad row is correct.
  assert.match(result.out, /\[test-gate\] planner fallback: broad \(package-lock\.json\)/, result.out);
  for (const lane of ['shared', 'ctm-unit', 'memda-unit', 'ctm-changed', 'memda-changed', 'ctm-lint',
    'memda-lint', 'create-memda-unit', 'release-contracts', 'test-substrate']) {
    assert.ok(phases.includes(lane), `every installed workspace may be affected, so ${lane} stays selected: ${phases.join(' ')}`);
  }
  // Still a --commit run: the integration/full lanes are a different mode and the browser contracts
  // stay with the nightly owner (tools/test-gate.sh prints exactly that), so no full or browse-
  // selection lane may appear in the commit lane's list.
  assert.deepEqual(phases.filter((phase) => /-full$|^ctm-render-selected$/.test(phase)), [],
    `the root lockfile is not a full or browser run: ${phases.join(' ')}`);
});

S.test('a genuine gate script still plans the whole legacy phase list', (t) => {
  const gateScript = `${REPO_BIN_DIR}/test-gate.sh`;
  const { result, phases } = printPhases(t, (fixtureRoot) => {
    // APPEND: the fixture's copied gate is the script this run executes, so its content stays
    // runnable and only its digest changes.
    const target = path.join(fixtureRoot, gateScript);
    fs.writeFileSync(target, `${fs.readFileSync(target, 'utf8')}\n# probe: a gate script is gate infrastructure\n`);
  });

  // The reason names the path itself, so it is compared against the layout-derived spelling rather
  // than a regex carrying this tree's bin directory name (`bin` here, `tools` in the OSS export).
  const broadReason = (result.out.match(/^\[test-gate\] planner fallback: broad \((.*)\)$/m) || [])[1] || '';
  assert.equal(broadReason, gateScript, result.out);
  for (const lane of ['shared', 'ctm-unit', 'memda-unit', 'ctm-render-edited']) {
    assert.ok(phases.includes(lane), `a gate script keeps the whole legacy gate (missing ${lane}): ${phases.join(' ')}`);
  }
});

// The same two decisions one level down, in the plan the phase list above is built from: the
// uncertainty row a lockfile produces, and the file set that row requires. This is the planner
// contract itself (reason, fallback, component), so a future change to the row cannot hide behind
// the shell class routing already pinned.
S.test('the plan names the lockfile\'s own project, and only a per-project lockfile narrows', (t) => {
  const layout = projectDirs(S.REPO_ROOT);
  const { buildPlan } = require('../../../tools/test-plan');
  const { requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  const { fixtureRoot } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

  const planFor = (file) => {
    writeFixture.writeFixtureFile(fixtureRoot, file, LOCKFILE_JSON);
    const plan = buildPlan({ root: fixtureRoot, base: 'HEAD', mode: 'worktree' });
    fs.rmSync(path.join(fixtureRoot, file));
    return plan;
  };
  const lockfile = `${layout.ctm}/package-lock.json`;
  const projectPlan = planFor(lockfile);
  const rootPlan = planFor('package-lock.json');

  // The row is the layout table's answer for that directory, and it is a COMPONENT fallback --
  // the project's own lane -- with no repo-wide row anywhere in the plan.
  assert.deepEqual(projectPlan.uncertainty.filter((row) => row.file === lockfile),
    [{ file: lockfile, reason: 'lockfile', fallback: 'component', component: 'ctm' }]);
  assert.deepEqual(projectPlan.uncertainty.filter((row) => row.fallback === 'broad'), []);
  assert.equal(projectPlan.fallback, true);
  const projectRequired = requiredPlanFiles(projectPlan);
  assert.ok(projectRequired.length > 0, 'a component fallback requires its own project\'s inventory');
  assert.ok(projectRequired.every((file) => file.startsWith(`${layout.ctm}/`)),
    `only the lockfile\'s own project is required: ${projectRequired.join(' ')}`);

  // The ROOT lockfile is not one project's install (npm hoists every workspace into it in a
  // tree that declares workspaces), so it keeps the repo-wide row and nothing is narrowed.
  assert.deepEqual(rootPlan.uncertainty.filter((row) => row.file === 'package-lock.json'),
    [{ file: 'package-lock.json', reason: 'gate-infrastructure', fallback: 'broad' }]);
});

S.test('in a tree that declares workspaces no per-project lockfile entry exists to narrow', (t) => {
  const { workspaceDirectories, projectLockfiles, projectDirs: dirsFor, readPackageJson, NAME_TO_PROJECT } =
    require('../../../tools/lib-repo-layout');
  // A workspace-shaped tree (the OSS/Memda export): the root manifest declares a `packages/*` glob and
  // npm keeps ONE hoisted lockfile, so no per-project lockfile is ever written there. Every spelling
  // below comes from the layout table (its workspace-directory keys and its package names), never from
  // a literal -- the export renames this tree's directories and brands its package names.
  const workspaceDirOf = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
  const packageNameOf = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.startsWith('@'))[0];
  const workspaceDirs = { ctm: workspaceDirOf('ctm'), 'memda': workspaceDirOf('memda') };
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-classes-workspaces-'));
  t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));
  writeFixture.writeFixtureFile(wsRoot, 'package.json',
    `${JSON.stringify({ name: 'workspace-fixture', private: true, workspaces: [`${path.dirname(workspaceDirs.ctm)}/*`] }, null, 2)}\n`);
  for (const dir of Object.values(workspaceDirs)) {
    const project = Object.entries(workspaceDirs).find(([, value]) => value === dir)[0];
    writeFixture.writeFixtureFile(wsRoot, `${dir}/package.json`, `${JSON.stringify({ name: packageNameOf(project), private: true }, null, 2)}\n`);
  }

  assert.equal(workspaceDirectories(wsRoot).declared, true, 'the fixture is the declared-workspace shape');
  assert.deepEqual(dirsFor(wsRoot), workspaceDirs, 'and the layout resolves its workspace directories');
  // The mapping is still an answer about PATHS (so a deletion in a tree that carries one still
  // classifies), but the ROOT lockfile is never one of its entries in either tree: it is not one
  // project's install, which is why the planner keeps it as its own unconditional broad entry.
  const lockfiles = projectLockfiles(wsRoot);
  assert.equal(lockfiles.has('package-lock.json'), false);
  for (const dir of Object.values(workspaceDirs)) assert.equal(lockfiles.get(`${dir}/package-lock.json`) !== undefined, true, dir);
  const { GATE_INFRASTRUCTURE_PATHS } = require('../../../tools/test-plan');
  assert.deepEqual(GATE_INFRASTRUCTURE_PATHS.filter((file) => file.endsWith('package-lock.json')), ['package-lock.json'],
    'exactly one lockfile entry: the root one, in this tree and in the export it is copied into');
});

S.test('root integration routing: shell and planner classifiers agree on inventoried test paths', () => {
  const paths = [
    ['tests-integration/leaf.test.js', 'tests'],
    ['tests-integration/test-process-launcher.test.js', 'tests'],
    ['tests/root.test.js', 'tests'],
    ['packages/ctm/tests/leaf.test.js', 'tests'],
    ['packages/ctm/tests-slow/restart-auto-resume.test.js', 'tests'],
    ['packages/ctm/tests-integration/slow/leaf.test.js', 'tests'],
    ['tests-integration-other/leaf.test.js', 'other'],
    ['tests-e2e/leaf.test.js', 'other'],
    ['tools/test-plan.js', 'infra'],
    ['tests/test-contracts.json', 'tests'],
    ['tests/test-groups.json', 'tests'],
    ['package.json', 'infra'],
  ];
  const shellClasses = S.execFileSync('bash', [
    '-c', 'source "$1"; shift; for path do classify_one_path "$path"; done',
    'classify-one-path', S.LIB_CLASSES, ...paths.map(([file]) => file),
  ], { encoding: 'utf8' }).trim().split('\n');
  const { classifyOnePath } = require('../../../tools/test-plan');

  assert.deepEqual(shellClasses, paths.map(([, expected]) => expected));
  assert.deepEqual(paths.map(([file]) => classifyOnePath(file)), paths.map(([, expected]) => expected));
});

S.test('root integration routing: root integration paths carry root obligations', () => {
  for (const file of ['tests/leaf.test.js', 'tests-integration/leaf.test.js']) {
    const phases = S.execFileSync('bash', [
      '-c', 'source "$1"; shift; compute_change_classes "$@"; printf "%s\\n" "$CLASSES_SUMMARY" "$SELECTED_PHASES"',
      'compute-change-classes', S.LIB_CLASSES, file,
    ], { encoding: 'utf8' }).trim().split('\n');

    assert.equal(phases[0], 'tests (1 file)', file);
    assert.deepEqual((phases[1] || '').split(/\s+/).filter(Boolean).sort(), [
      'ctm-lint', 'release-contracts', 'test-substrate',
    ], file);
  }
});
