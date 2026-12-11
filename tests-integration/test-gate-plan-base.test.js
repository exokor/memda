'use strict';
// The `--plan-base` contract: ONE selection base for every commit/train
// shape.
//
// Today the commit lane hard-codes the selection base to `HEAD~1` in snapshot mode
// (tools/test-gate.sh PLAN_BASE/CHANGED_BASE/RENDER_EDITED_BASE). For an author's
// merge-of-main the snapshot's first parent is the BRANCH, so `HEAD~1...HEAD` is
// MAIN's delta -- the gate selected the wrong side (branch coverage 0/4..7/9) and
// usually fell back to broad. `--plan-base <rev>` names the TARGET side instead, and
// tools/pre-commit-hook.sh picks it from the snapshot's own parent list.
//
// Two fixtures, both throwaway git worlds under os.tmpdir(); neither touches this
// checkout's git state, its queue, or ports 3456/3457:
//
//   * gateFixture -- the REAL tools/test-gate.sh (copied bytes) in a repo whose HEAD is
//     an author's merge-of-main, driven `--commit --staged-snapshot` with every phase
//     replaced by a fast stub (`--phases-file`, the pattern
//     tests-integration/test-gate-classes.test.js established). The assertions are on
//     the PERSISTED plan (`tests/.results/plan-*.json`) and the
//     `--selection-out` record -- never on the gate's own wall-clock behavior.
//   * hookFixture -- the REAL tools/pre-commit-hook.sh (copied bytes) in a repo with a
//     STUB tools/test-gate.sh that records its argv (the pattern
//     tests-integration/pre-commit-index-state.test.js established, so this test never
//     spawns a real gate).
//
// The two halves are complementary: the hook half proves WHICH base is handed over for
// each commit shape, the gate half proves the base selects the right delta.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, resolveBinDir, binDirName } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
// The CTM workspace directory, off the layout table, never a literal: the fixtures below stage and
// commit repository-relative files.
const CTM_DIR = require('../tools/lib-repo-layout').projectDirs().ctm;
const REAL_HOOK = binScript('pre-commit-hook.sh', __dirname, { root: REPO_ROOT });
const REAL_BIN = resolveBinDir(__dirname, { root: REPO_ROOT });

const { isNodePhase, syntheticOverridePrefix, writeSyntheticScopes } = require('../tests/helpers/gate-synthetic-producer-fixture');
const { REQUIRED_FILES } = require('../tools/test-broker-protocol');
// The staged-delta reader ITSELF (the byte selection these tests assert on), not a
// reimplementation. The engine entry is required FIRST -- it initializes the scanner state the part
// reads, and exports the cache-path owner this file's fake gitleaks is placed through -- and the part
// is the module that owns and publishes `stagedEntries`.
const { gitleaksBinaryPath } = require('../tools/privacy/scan');
const { stagedEntries } = require('../tools/privacy/scan/parts/02-run-gitleaks');
const { sh, gitEnvFor } = require('../tests/helpers/deflake-fixture');
// A fixture-owned CLI child must retain its deliberately supplied GIT_INDEX_FILE. Remove only
// env-guard's preload; preserve network/tripwire/broker guards. Resolve the helper through the
// layout table; tests/dynamic-requires.json declares this computed dependency to the planner.
const { detachedFixtureNodeOptions } = require(path.join(REPO_ROOT, CTM_DIR, 'tests', 'helpers', 'detached-fixture-env.js'));

// A fixture repo's git identity and maintenance settings go into `.git/config` in ONE append
// instead of one `git config` spawn per setting (the pattern established for
// the export cohort-defer test). This file builds ~26 fixtures; the four-to-six spawns
// each one spent here cost seconds under the verifier's load for no behavioural difference --
// the appended entries are exactly what `git config` would have written.
//
// `gc.auto=0` / `maintenance.auto=false` are load-bearing, not hygiene: without them a fixture
// commit spawns a detached `git maintenance run --auto` writer that keeps repacking
// .git/objects after the commit returns, racing teardown's rmSync as ENOTEMPTY on
// .git/objects/info/packs (and the gate's staged-snapshot worktrees share this config).
function configureFixtureGit(fixtureRoot, { email, name }) {
  fs.appendFileSync(path.join(fixtureRoot, '.git', 'config'), [
    '[user]', `\temail = ${email}`, `\tname = ${name}`,
    '[commit]', '\tgpgsign = false',
    '[gc]', '\tauto = 0',
    '[maintenance]', '\tauto = false', '',
  ].join('\n'));
}

// Both fixture
// families take a REUSED root name instead of a fresh mkdtemp name per run.
const { acquireStableTempRoot } = require('../tests/helpers/stable-temp-root');
// writeFile/readPersistedPlan are fixture helpers shared with the lint-phase-ownership suite
// (tests/helpers/gate-phase-obligation-suite.js), which owns its own copy; import them here rather
// than duplicating the bodies.
const { writeFile, readPersistedPlan } = require('../tests/helpers/gate-phase-obligation-suite');
const phases = require('../tools/lib-precommit-phases');

// Whether the tree a fixture models carries the export-pipeline tooling the repo-root G0 lint phase
// below guards on, DERIVED from the public phase registry (tools/lib-precommit-phases.js) rather than
// spelled here: the registry is the one place that owns the tooling path, and a tree that ships
// without it (an OSS export) simply does not carry the phase's scripts.
const OSS_ISOLATION_PHASE = phases.GATE_LINT_PHASES.find((row) => row.name === 'oss-isolation-lint');
function carriesExportTooling(root) {
  return !!OSS_ISOLATION_PHASE
    && OSS_ISOLATION_PHASE.requires(root, phases.layoutFor(root)).some((script) => fs.existsSync(script));
}

// ---------------------------------------------------------------------------
// The fixture's shape: a branch with THREE files of its own, main with FORTY of its
// own, and one path both sides create differently (so the merge really resolves a
// conflict). `git diff --name-status main...HEAD` on the merge tip must list the
// branch's files (plus that resolution); `git diff --name-status HEAD~1...HEAD` lists
// main's forty -- the defect.
const BRANCH_FILES = [
  `${CTM_DIR}/tests/branch-a.test.js`,
  `${CTM_DIR}/tests/branch-b.test.js`,
  `${CTM_DIR}/tests/branch-c.test.js`,
];
const CONFLICTED_FILE = `${CTM_DIR}/tests/conflict.test.js`;
const MAIN_FILES = Array.from(
  { length: 40 },
  (_, index) => `${CTM_DIR}/tests/main-${String(index).padStart(2, '0')}.test.js`,
);
// What `--plan-base <main side>` must select: the branch's own files, plus the
// resolved conflict.
const BRANCH_SIDE = [...BRANCH_FILES, CONFLICTED_FILE].sort();

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function fixtureTestSource(name) {
  return `require('node:test')(${JSON.stringify(`fixture ${name}`)}, () => {});\n`;
}

function gitRevParse(cwd, gitEnv, rev) {
  return sh('git', ['rev-parse', '--verify', rev], cwd, gitEnv).trim();
}

// A split entry writes its sections to a LINKER that sits OUTSIDE the bin directory, so a
// fixture that copies only the bin directory carries the entry but not the module it loads. Copy the
// linker to the same relative place, DERIVED from this tree's layout table (never spelled); a tree
// without the split has no such file and needs none.
const SHARED_DIR = projectDirs(REPO_ROOT)['shared-storage'] || 'shared';
function copySplitLinker(fixtureRoot) {
  const linker = path.join(REPO_ROOT, SHARED_DIR, 'module-link.js');
  if (!fs.existsSync(linker)) return;
  const target = path.join(fixtureRoot, SHARED_DIR, 'module-link.js');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(linker, target);
}

// The directory that actually holds this tree's installed dependencies: node_modules is HOISTED to
// the repository root in a workspaces tree (the OSS export) and may sit per package here, so walk up
// from `from` to the nearest ancestor carrying one instead of spelling a package directory.
function installedNodeModules(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules');
    if (fs.existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) return null;
  }
}

// A fixture tree normally borrows the checkout's install through ONE link at its own root, which is
// what module resolution reaches from any package directory inside it (and from a nested worktree).
function linkInstalledModules(fixtureRoot) {
  const install = installedNodeModules(REPO_ROOT);
  if (install) fs.symlinkSync(install, path.join(fixtureRoot, 'node_modules'), 'dir');
}

// `git merge` exits non-zero on a conflict, which is exactly the case this fixture
// wants (the author resolves it by hand); a spawnSync keeps the failure out of the
// test's own stack.
function gitMergeAllowingConflict(cwd, gitEnv, ref) {
  const result = spawnSync('git', ['merge', '--no-ff', '--no-commit', ref], {
    cwd, encoding: 'utf8', env: { ...process.env, ...gitEnv },
  });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

// ---------------------------------------------------------------------------
// Gate fixture: a real merge-of-main merge commit.
// ---------------------------------------------------------------------------

// Every phase replaced with a fast, deterministic stub; the Node phases go through the
// canonical synthetic producer so the run's own evidence validation still passes. This
// is tests-integration/test-gate-classes.test.js's FAST_STUBS shape.
const QUICK_STUBS = {
  'doc-lint': 'echo MARK_DOCLINT',
  'ctm-lint': 'echo MARK_CTMLINT',
  'memda-lint': 'echo MARK_MEMDALINT',
  'oss-isolation-lint': 'echo MARK_OSSISOLATION',
  'release-contracts': 'echo MARK_RELEASECONTRACTS',
  // The privacy phase is UNCONDITIONAL for --commit (tools/test-gate.sh), so a fixture that stubs every
  // other phase and leaves this one real runs the PRODUCTION scanner -- and a hermetic HOME carries no
  // pinned gitleaks, so it exits 2 for a reason that has nothing to do with what these cases measure
  // (gate selection and dependency materialization). Synthetic, exactly like the phases around it.
  privacy: 'echo MARK_PRIVACY',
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
};

// The phase file itself lives in the SOURCE fixture's .git (a linked `--root` tree has only a `.git`
// FILE, so it cannot hold the file). The synthetic evidence, however, belongs to the tree the gate
// actually gated: pass `evidenceRoot` = that tree so scopes and the override prefix bind to its own
// git metadata directory instead of the fixture's.
function writePhasesFile(fixtureRoot, overrides, evidenceRoot = fixtureRoot) {
  const file = path.join(fixtureRoot, '.git', 'phases.local.sh');
  const { scopePaths } = writeSyntheticScopes(evidenceRoot);
  const lines = Object.entries(overrides).map(([phase, command]) => {
    if (!isNodePhase(phase)) return `PHASE_CMD_${phase.replace(/-/g, '_')}=${JSON.stringify(command)}`;
    const prefix = syntheticOverridePrefix({ repoRoot: evidenceRoot, phase, scopeFilePath: scopePaths[phase] });
    return `PHASE_CMD_${phase.replace(/-/g, '_')}=${shQuote(prefix)}${JSON.stringify(command)}`;
  });
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function makeGateFixture(t) {
  const { root, release } = acquireStableTempRoot('ctm-plan-base-gate');
  const fixtureRoot = fs.realpathSync(root);
  t.after(() => release());
  const gitEnv = gitEnvFor(fixtureRoot);

  sh('git', ['init', '-q', '-b', 'main'], fixtureRoot, gitEnv);
  configureFixtureGit(fixtureRoot, { email: 'plan-base-gate@example.test', name: 'Plan Base Gate Fixture' });

  // Byte-for-byte copies of the gate and its libraries: the assertions below are about
  // the script this repository ships, not a reimplementation of it.
  fs.cpSync(resolveBinDir(__dirname, { root: REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
  copySplitLinker(fixtureRoot);
  fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), 0o755);
  fs.mkdirSync(path.join(fixtureRoot, 'lib'), { recursive: true });
  // The gate's own mask library, RESOLVED rather than spelled: `tools/lib/lint-mask.js` reaches `tools/lib/`
  // in the OSS export, and a join segment there carries the bin directory's name.
  fs.copyFileSync(require.resolve('../tools/lib/lint-mask.js'), path.join(fixtureRoot, 'lib', 'lint-mask.js'));
  fs.mkdirSync(path.join(fixtureRoot, 'tests', 'helpers'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'tests', 'helpers', 'gate-synthetic-producer-fixture.js'),
    path.join(fixtureRoot, 'tests', 'helpers', 'gate-synthetic-producer-fixture.js'),
  );
  // Resolve every project directory through the canonical layout instead of spelling it here.
  const ctmDir = path.join(fixtureRoot, CTM_DIR);
  const ctmServer = path.relative(fixtureRoot, path.join(ctmDir, 'server.js'));
  fs.mkdirSync(ctmDir, { recursive: true });
  linkInstalledModules(fixtureRoot);

  writeFile(fixtureRoot, '.gitignore', ['/node_modules', '/**/node_modules', '/tests/.results/', '/**/tests/.results/', '/tests/.timings.json', '/**/tests/.timings.json', '/tests/.quarantine-streaks.json', '/**/tests/.quarantine-streaks.json', '/.git/phases.local.sh', '/.git/gate-synthetic-scopes/', ''].join('\n'));
  writeFile(fixtureRoot, 'README.md', 'baseline\n');
  writeFile(fixtureRoot, ctmServer, 'module.exports = {};\n');
  writeFile(fixtureRoot, 'packages/ctm/tests-integration/server.test.js', "require('../server');\n");
  writeFile(fixtureRoot, 'tests/test-contracts.json', JSON.stringify({
    version: 1,
    contracts: [{
      id: 'ctm-server', component: 'ctm', inputs: ['packages/ctm/server.js'],
      tests: ['packages/ctm/tests-integration/server.test.js'], lane: 'ctm-integration', command: 'fixed runner',
    }],
  }));

  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'baseline'], fixtureRoot, gitEnv);

  // The branch's own three files, plus its side of the path main will also create.
  sh('git', ['checkout', '-q', '-b', 'subject'], fixtureRoot, gitEnv);
  for (const file of [...BRANCH_FILES, CONFLICTED_FILE]) writeFile(fixtureRoot, file, fixtureTestSource('branch'));
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'branch: three files plus the conflicted path'], fixtureRoot, gitEnv);
  const branchTip = gitRevParse(fixtureRoot, gitEnv, 'HEAD');

  // main's forty files (its own side of the conflicted path included).
  sh('git', ['checkout', '-q', 'main'], fixtureRoot, gitEnv);
  for (const file of MAIN_FILES) writeFile(fixtureRoot, file, fixtureTestSource('main'));
  writeFile(fixtureRoot, CONFLICTED_FILE, fixtureTestSource('main side'));
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main: forty files plus the conflicted path'], fixtureRoot, gitEnv);
  const mainTip = gitRevParse(fixtureRoot, gitEnv, 'main');

  // The author merges main into the branch and resolves the one conflict.
  sh('git', ['checkout', '-q', 'subject'], fixtureRoot, gitEnv);
  const merge = gitMergeAllowingConflict(fixtureRoot, gitEnv, 'main');
  assert.notEqual(merge.status, 0, `the fixture must really conflict (output:\n${merge.output})`);
  writeFile(fixtureRoot, CONFLICTED_FILE, fixtureTestSource('branch'));
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'merge main into subject'], fixtureRoot, gitEnv);
  const mergeTip = gitRevParse(fixtureRoot, gitEnv, 'HEAD');

  assert.equal(gitRevParse(fixtureRoot, gitEnv, 'HEAD~1'), branchTip, 'the merge tip\'s first parent is the branch side');
  assert.equal(gitRevParse(fixtureRoot, gitEnv, 'HEAD^2'), mainTip, 'the merge tip\'s second parent is the main side');
  assert.deepEqual(
    sh('git', ['diff', '--name-only', `${mainTip}...HEAD`], fixtureRoot, gitEnv).trim().split('\n').sort(),
    BRANCH_SIDE,
    'fixture sanity: the branch-side delta is the three branch files plus the resolution',
  );

  return { fixtureRoot, gitEnv, branchTip, mainTip, mergeTip };
}

function runGate(fixtureRoot, gitEnv, args) {
  try {
    const out = execFileSync('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), ...args], {
      cwd: fixtureRoot, encoding: 'utf8', env: { ...process.env, ...gitEnv }, maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, out };
  } catch (error) {
    return { status: error.status ?? 1, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

// ---------------------------------------------------------------------------
// Landing dependency bootstrap. The landing runner (gate.js) always passes
// LAND_TRAIN / LAND_JOB / LAND_TOKEN and can hand the gate a tree an OLDER materializer built --
// six cachePaths, no private trees. These cases drive the REAL tools/test-gate.sh (stub phases) and
// assert on the TREE, not on the script text.
// ---------------------------------------------------------------------------
function runGateAt(fixtureRoot, gitEnv, args, extraEnv = {}) {
  try {
    const out = execFileSync('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), ...args], {
      cwd: fixtureRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...gitEnv, ...extraEnv },
    });
    return { status: 0, out };
  } catch (error) {
    return { status: error.status ?? 1, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

function makeLandingBootstrapFixture(t) {
  const { root, release } = acquireStableTempRoot('ctm-landing-bootstrap');
  const fixtureRoot = fs.realpathSync(root);
  t.after(() => release());
  const gitEnv = gitEnvFor(fixtureRoot);

  sh('git', ['init', '-q', '-b', 'main'], fixtureRoot, gitEnv);
  configureFixtureGit(fixtureRoot, { email: 'bootstrap@example.test', name: 'Landing Bootstrap Fixture' });

  fs.cpSync(resolveBinDir(__dirname, { root: REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
  copySplitLinker(fixtureRoot);
  fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), 0o755);
  // The shared lib dir as THIS tree lays it out (`tools/lib/` here, `tools/lib/` in the export), so the
  // fixture holds lint-mask.js exactly where the copied bin scripts require it from.
  const libRel = path.relative(REPO_ROOT, path.dirname(require.resolve('../tools/lib/lint-mask.js')));
  fs.mkdirSync(path.join(fixtureRoot, libRel), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, libRel, 'lint-mask.js'), path.join(fixtureRoot, libRel, 'lint-mask.js'));
  // The gate's export-layout selection probe (a copied bin script) requires the repo-root helper; hold
  // it where THIS tree lays it out (`packages/shared/` here, `packages/shared/` in the export).
  const repoRootRel = path.relative(REPO_ROOT, require.resolve('../packages/shared/repo-root'));
  fs.mkdirSync(path.join(fixtureRoot, path.dirname(repoRootRel)), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, repoRootRel), path.join(fixtureRoot, repoRootRel));
  // The selection probe's own loader requires packages/shared/platform/procfs at LOAD time, and the
  // probe loads it; procfs.js requires only node built-ins.
  const procfsRel = path.join(path.dirname(repoRootRel), 'platform', 'procfs.js');
  fs.mkdirSync(path.join(fixtureRoot, path.dirname(procfsRel)), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, procfsRel), path.join(fixtureRoot, procfsRel));
  fs.mkdirSync(path.join(fixtureRoot, 'tests', 'helpers'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'tests', 'helpers', 'gate-synthetic-producer-fixture.js'),
    path.join(fixtureRoot, 'tests', 'helpers', 'gate-synthetic-producer-fixture.js'),
  );
  const ctmDir = path.join(fixtureRoot, CTM_DIR);
  const ctmServer = path.relative(fixtureRoot, path.join(ctmDir, 'server.js'));
  fs.mkdirSync(ctmDir, { recursive: true });
  linkInstalledModules(fixtureRoot);

  writeFile(fixtureRoot, '.gitignore', ['/node_modules', '/**/node_modules', '/tests/.results/', '/**/tests/.results/', '/.git/phases.local.sh', '/.git/gate-synthetic-scopes/', ''].join('\n'));
  writeFile(fixtureRoot, 'README.md', 'baseline\n');
  writeFile(fixtureRoot, ctmServer, 'module.exports = {};\n');
  writeFile(fixtureRoot, 'tests/test-contracts.json', `${JSON.stringify({ version: 1, contracts: [] }, null, 2)}\n`);

  // The copied bin dir carries the export tooling only in a source checkout, so only then does the
  // real gate admit the oss-isolation phase, which reads a baseline ledger. Give the fixture its OWN
  // synthetic ledger rather than importing one from this checkout; a tree that ships without the
  // tooling (an OSS export) skips it. The ledger is read only by a phase this fixture stubs, so its
  // content is inert -- the guard just keeps the fixture's shape identical to the tree it models.
  if (carriesExportTooling(fixtureRoot)) {
    writeFile(fixtureRoot, 'lint/oss-isolation-baseline.json', `${JSON.stringify({}, null, 2)}\n`);
  }

  // The private pair the old landing materializer never linked: a plugin whose manifest depends on an
  // in-repo runtime through `file:`, plus the runtime. Only the plugin's install exists, and only in
  // this checkout -- node_modules is untracked, so the train tree starts without either.
  writeFile(fixtureRoot, 'plugins/relay/package.json', `${JSON.stringify({ name: 'fixture-relay', private: true, dependencies: { ws: '8.18.0', '@fixture/runtime': 'file:../../relay-runtime' } }, null, 2)}\n`);
  writeFile(fixtureRoot, 'plugins/relay/src/deps.js', "module.exports = require('@fixture/runtime/protocol');\n");
  writeFile(fixtureRoot, 'relay-runtime/protocol.js', 'STAGED\n');
  // The deps check refuses an installed package with no `version`, so the fixture runtime carries one.
  writeFile(fixtureRoot, 'relay-runtime/package.json', `${JSON.stringify({ name: '@fixture/runtime', version: '1.0.0', main: 'protocol.js' }, null, 2)}\n`);
  writeFile(fixtureRoot, 'plugins/relay/node_modules/ws/package.json', `${JSON.stringify({ name: 'ws', version: '8.18.0' }, null, 2)}\n`);

  // Track the WHOLE fixture (copied tools/, tools/lib/, tests/helpers/, .gitignore): the train worktree is
  // checked out from this commit, so a partial `git add` would leave it without tools/test-gate.sh and
  // every "the gate ran" assertion below would pass vacuously. The fixture's own .gitignore keeps
  // node_modules out.
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'baseline'], fixtureRoot, gitEnv);

  // A SECOND commit: the default --staged-snapshot selection base is HEAD~1, which does not exist on a
  // single-commit fixture. This also models the real incoming-train parent.
  writeFile(fixtureRoot, 'README.md', 'candidate\n');
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'fixture candidate'], fixtureRoot, gitEnv);

  // The landing train tree: a detached worktree of this checkout, exactly what the queue hands over.
  const trainDir = path.join(fixtureRoot, '.worktrees', 'train');
  fs.mkdirSync(path.dirname(trainDir), { recursive: true });
  sh('git', ['worktree', 'add', '--detach', trainDir, 'HEAD'], fixtureRoot, gitEnv);
  return { fixtureRoot, gitEnv, trainDir, phasesFile: writePhasesFile(fixtureRoot, QUICK_STUBS, trainDir) };
}

function bootstrapArgs(trainDir, phasesFile) {
  return ['--commit', '--staged-snapshot', '--no-cache', '--phases-file', phasesFile, '--root', trainDir];
}

test('landing bootstrap repairs a tree the OLD landing materializer left without the private deps', (t) => {
  const { fixtureRoot, gitEnv, trainDir, phasesFile } = makeLandingBootstrapFixture(t);
  assert.equal(fs.existsSync(path.join(trainDir, 'plugins/relay/node_modules')), false, 'fixture sanity: the train tree carries no install');
  assert.equal(fs.existsSync(path.join(trainDir, 'relay-runtime/protocol.js')), true, 'fixture sanity: the in-repo runtime is tracked');

  const result = runGateAt(trainDir, gitEnv, bootstrapArgs(trainDir, phasesFile), {
    LAND_TRAIN: trainDir,
    LAND_JOB: 'job-bootstrap-1',
    LAND_TOKEN: 'token-that-must-never-be-logged',
  });

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /\[test-gate\] materializing .* dependencies from /, result.out);
  assert.doesNotMatch(result.out, /token-that-must-never-be-logged/, 'the landing token is never logged');
  // Only asserted when the copied bin dir actually ships the export tooling: the phase is stubbed in
  // this fixture, so this proves the bootstrap run reached the OSS-isolation phase, not that the real
  // scanner passed.
  if (carriesExportTooling(fixtureRoot)) {
    assert.match(result.out, /MARK_OSSISOLATION/, 'the OSS-isolation phase ran and is stubbed in this fixture');
  }
  // The same condition tools/test-gate.sh itself uses to admit the phase: a tree without the engine
  // skips it ("not run", never joining G0), so the marker can only be demanded where the phase can run.
  // Where it can, reaching MARK_PRIVACY proves this run's phase selection includes privacy and that it
  // resolved to the fixture's stub rather than the production scanner.
  if (fs.existsSync(path.join(fixtureRoot, REPO_BIN_DIR, 'privacy', 'cli.js'))) {
    assert.match(result.out, /MARK_PRIVACY/, 'the privacy phase ran and is stubbed in this fixture');
  }
  const nm = path.join(trainDir, 'plugins/relay/node_modules');
  assert.equal(fs.lstatSync(nm).isSymbolicLink(), false, 'the tree gets a rebinding mirror, not one link to the live install');
  assert.equal(fs.readFileSync(path.join(nm, '@fixture/runtime/protocol.js'), 'utf8'), 'STAGED\n');
  assert.equal(fs.realpathSync(path.join(nm, '@fixture/runtime')), fs.realpathSync(path.join(trainDir, 'relay-runtime')), 'the in-repo dependency resolves INSIDE the tree');
  assert.equal(fs.existsSync(path.join(nm, 'ws/package.json')), true, 'the external install is borrowed from the checkout');
  assert.equal(fs.lstatSync(path.join(fixtureRoot, 'plugins/relay/node_modules')).isSymbolicLink(), false, 'the checkout install is never replaced by a link');
  assert.equal(fs.existsSync(path.join(fixtureRoot, 'plugins/relay/node_modules/@fixture/runtime')), false, 'nothing is written into the checkout install');
});

test('without landing admission, --root on an ordinary worktree is never mutated', (t) => {
  const { gitEnv, trainDir, phasesFile } = makeLandingBootstrapFixture(t);
  // An ordinary feature worktree: --root names it, but no LAND_* admission is present.
  const result = runGateAt(trainDir, gitEnv, bootstrapArgs(trainDir, phasesFile), {});
  assert.match(result.out, /\[test-gate\]/, 'the real gate must have executed, so this is not a vacuous ENOENT pass');
  assert.doesNotMatch(result.out, /\[test-gate\] materializing/, 'no bootstrap without landing admission');
  assert.equal(fs.existsSync(path.join(trainDir, 'plugins/relay/node_modules')), false, 'an ordinary worktree keeps its own dependency state');
});

test('a landing-admitted tree whose git common dir cannot be resolved fails closed and never uses cwd', (t) => {
  const { fixtureRoot, gitEnv, phasesFile } = makeLandingBootstrapFixture(t);
  const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-landing-nongit-'));
  t.after(() => fs.rmSync(notARepo, { recursive: true, force: true }));

  const result = runGateAt(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--no-cache', '--phases-file', phasesFile, '--root', notARepo], {
    LAND_TRAIN: notARepo,
    LAND_JOB: 'job-bootstrap-2',
    LAND_TOKEN: 'token-2',
  });

  assert.notEqual(result.status, 0, result.out);
  assert.doesNotMatch(result.out, /\[test-gate\] materializing/, 'an unresolvable source must not fall back to the process cwd');
  assert.equal(fs.existsSync(path.join(notARepo, 'node_modules')), false, 'cwd is never used as the dependency source');
  assert.equal(fs.existsSync(path.join(notARepo, 'plugins')), false, 'nothing is created in an unresolvable tree');
});

function plannedFiles(plan) {
  return plan.changes.map((change) => change.to).filter(Boolean).sort();
}

// ---------------------------------------------------------------------------
// The hook-equivalent invocation plans the BRANCH's files, not main's.
// ---------------------------------------------------------------------------

test('--commit --staged-snapshot --plan-base <main> plans the branch side of a merge-of-main', (t) => {
  const { fixtureRoot, gitEnv, mainTip } = makeGateFixture(t);
  const phasesFile = writePhasesFile(fixtureRoot, QUICK_STUBS);
  const selectionOut = path.join(fixtureRoot, '.git', 'selection.json');

  const result = runGate(fixtureRoot, gitEnv, [
    '--commit', '--staged-snapshot', '--no-cache', '--phases-file', phasesFile,
    '--plan-base', mainTip, '--selection-out', selectionOut,
  ]);
  assert.notEqual(result.status, 2, `--plan-base must be accepted: ${result.out.slice(-2000)}`);
  assert.match(result.out, new RegExp(`\\[test-gate\\] plan base: ${mainTip.slice(0, 7)}[0-9a-f]* \\(--plan-base\\)`), result.out.slice(-2000));

  assert.deepEqual(plannedFiles(readPersistedPlan(fixtureRoot)), BRANCH_SIDE);
  assert.equal(JSON.parse(fs.readFileSync(selectionOut, 'utf8')).planBase, mainTip);
});

// ---------------------------------------------------------------------------
// The same merge tip, gated the way the landing train gates it (--root), with
// and without the flag -- the defect and the fix in one place.
// ---------------------------------------------------------------------------

test('an ff-train-style --root gate selects the branch side with --plan-base and main\'s forty without it', (t) => {
  const { fixtureRoot, gitEnv, mainTip } = makeGateFixture(t);
  const phasesFile = writePhasesFile(fixtureRoot, QUICK_STUBS);

  const defect = runGate(fixtureRoot, gitEnv, [
    '--commit', '--staged-snapshot', '--no-cache', '--phases-file', phasesFile, '--root', fixtureRoot,
  ]);
  assert.notEqual(defect.status, 2, defect.out.slice(-2000));
  const defectPlan = plannedFiles(readPersistedPlan(fixtureRoot));
  assert.deepEqual(defectPlan, [...MAIN_FILES].sort(), `without --plan-base the gate selects MAIN's delta:\n${defect.out.slice(-2000)}`);
  assert.equal(defectPlan.length, 40);

  // A second run in the same fixture: the persisted plan directory would then hold two
  // plans, so clear it first (each run must be read on its own).
  fs.rmSync(path.join(fixtureRoot, 'tests', '.results'), { recursive: true, force: true });

  const fixed = runGate(fixtureRoot, gitEnv, [
    '--commit', '--staged-snapshot', '--no-cache', '--phases-file', phasesFile, '--root', fixtureRoot, '--plan-base', mainTip,
  ]);
  assert.notEqual(fixed.status, 2, `--plan-base must be accepted: ${fixed.out.slice(-2000)}`);
  assert.deepEqual(plannedFiles(readPersistedPlan(fixtureRoot)), BRANCH_SIDE);
});

// ---------------------------------------------------------------------------
// An ordinary (non-merge) commit is untouched: no flag, HEAD~1 base.
// ---------------------------------------------------------------------------

test('a non-merge commit keeps the HEAD~1 base and prints no plan base', (t) => {
  const { fixtureRoot, gitEnv } = makeGateFixture(t);
  // One more ordinary commit on top of the merge tip: its own delta is one file.
  const ordinary = 'packages/ctm/tests/ordinary.test.js';
  writeFile(fixtureRoot, ordinary, fixtureTestSource('ordinary'));
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'ordinary follow-up'], fixtureRoot, gitEnv);
  const phasesFile = writePhasesFile(fixtureRoot, QUICK_STUBS);

  const result = runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--no-cache', '--phases-file', phasesFile]);
  assert.notEqual(result.status, 2, result.out.slice(-2000));
  assert.doesNotMatch(result.out, /\[test-gate\] plan base:/, 'the flag-free gate must not print a plan base');
  assert.deepEqual(plannedFiles(readPersistedPlan(fixtureRoot)), [ordinary], 'HEAD~1 is this commit\'s own parent');
});

// ---------------------------------------------------------------------------
// Usage errors.
// ---------------------------------------------------------------------------

test('--plan-base with a non-ancestor exits 2 with the documented message', (t) => {
  const { fixtureRoot, gitEnv } = makeGateFixture(t);
  // A commit on main made AFTER the merge, then back to the merge tip: that commit is
  // not an ancestor of HEAD (a commit IS an ancestor of itself, so the check has to run
  // from the branch side).
  sh('git', ['checkout', '-q', 'main'], fixtureRoot, gitEnv);
  writeFile(fixtureRoot, 'packages/ctm/tests/later.test.js', fixtureTestSource('later'));
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main moves on'], fixtureRoot, gitEnv);
  const nonAncestor = gitRevParse(fixtureRoot, gitEnv, 'main');
  sh('git', ['checkout', '-q', 'subject'], fixtureRoot, gitEnv);
  assert.notEqual(
    spawnSync('git', ['merge-base', '--is-ancestor', nonAncestor, 'HEAD'], { cwd: fixtureRoot, env: { ...process.env, ...gitEnv } }).status,
    0,
    'fixture sanity: the rev really is not an ancestor of HEAD',
  );

  const result = runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--plan-base', nonAncestor]);
  assert.equal(result.status, 2, result.out);
  assert.match(result.out, new RegExp(`\\[test-gate\\] --plan-base ${nonAncestor} is not an ancestor of HEAD`));
  assert.equal(fs.existsSync(path.join(fixtureRoot, 'tests', '.results')), false, 'a refused base runs no phase and persists no plan');
});

test('--plan-base is a usage error without --commit, and without a value', (t) => {
  const { fixtureRoot, gitEnv, mainTip } = makeGateFixture(t);

  const noCommit = runGate(fixtureRoot, gitEnv, ['--fast', '--plan-base', mainTip]);
  assert.equal(noCommit.status, 2, noCommit.out);
  assert.match(noCommit.out, /\[test-gate\] --plan-base requires --commit or --full/);

  const noValue = runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--plan-base', '']);
  assert.equal(noValue.status, 2, noValue.out);
  assert.match(noValue.out, /\[test-gate\] --plan-base requires a <rev> argument/);
});

// ---------------------------------------------------------------------------
// --only-phase <name>: the culprit bisect
// (packages/ctm/lib/landing/phase-bisect.js#probeCommand) runs ONE phase per candidate
// commit, in a clean scratch worktree, as
//   bash tools/test-gate.sh --only-phase <phase> --commit --plan-base <parent>
// A clean worktree diffs EMPTY against HEAD, so the range phase (export-layout) must be selected
// from `<--plan-base>..HEAD` itself -- its own OSS-routing probe would not select it for a
// fixture delta. Without the flag every bisect ended `unrunnable`.
// ---------------------------------------------------------------------------

test('--only-phase export-layout judged against --plan-base HEAD~1 registers the phase alone', (t) => {
  // The phase is tools-only: the OSS export does not carry its script, so this tree's gate drops the
  // registration (the export gate-phases module) and `--only-phase export-layout` is an unknown
  // phase there. Skip when the tree's OWN gate script does not register it (never in tools).
  if (!gateRegisters('export-layout')) {
    return t.skip(`export-layout is not registered by this tree's gate (${path.join(REPO_BIN_DIR, 'test-gate.sh')})`);
  }
  const { fixtureRoot, gitEnv, branchTip } = makeGateFixture(t);
  // `--plan-base HEAD~1` on the merge tip is the branch side (fixture sanity pins it at the top):
  // the range phase must read this delta, not the empty worktree diff a clean checkout presents.
  assert.equal(gitRevParse(fixtureRoot, gitEnv, 'HEAD~1'), branchTip, 'fixture sanity: HEAD~1 is the branch side');

  const result = runGate(fixtureRoot, gitEnv, [
    '--commit', '--plan-base', 'HEAD~1', '--only-phase', 'export-layout', '--print-phases',
  ]);

  assert.equal(result.status, 0, result.out.slice(-2000));
  assert.match(result.out, /^\[test-gate\] print-phases: export-layout$/m, result.out);
});

test('--only-phase export-layout runs only that phase (every other phase is not run)', (t) => {
  // Same tools-only phase (see the sibling case): skip where this tree's gate does not register it.
  if (!gateRegisters('export-layout')) {
    return t.skip(`export-layout is not registered by this tree's gate (${path.join(REPO_BIN_DIR, 'test-gate.sh')})`);
  }
  const { fixtureRoot, gitEnv } = makeGateFixture(t);
  const phasesFile = writePhasesFile(fixtureRoot, FULL_STUBS);

  const result = runGate(fixtureRoot, gitEnv, [
    '--commit', '--no-cache', '--phases-file', phasesFile,
    '--plan-base', 'HEAD~1', '--only-phase', 'export-layout',
  ]);

  assert.equal(result.status, 0, `expected PASS; tail:\n${result.out.slice(-2000)}`);
  // The named phase ran...
  assert.match(result.out, /MARK_EXPORTLAYOUT/, result.out);
  // ...and no sibling phase did: not the unconditional release-contracts/privacy, not the
  // always-run G0 lints, not a project lint lane.
  for (const other of ['MARK_RELEASECONTRACTS', 'MARK_PRIVACY', 'MARK_DOCLINT', 'MARK_CTMLINT', 'MARK_MEMDALINT']) {
    assert.doesNotMatch(result.out, new RegExp(other), `only export-layout may run:\n${result.out.slice(-2000)}`);
  }
});

// ---------------------------------------------------------------------------
// `--plan-base` becomes legal under --full (the nightly owns a range),
// and a --full run WITHOUT one says so in one line instead of silently judging nothing.
//
// The phases made reachable under --full are stubbed here as well: a fixture tree is not a
// clean checkout, so the real whole-tree lints would fail for reasons these cases do not measure.
// ---------------------------------------------------------------------------

const FULL_STUBS = {
  ...QUICK_STUBS,
  'model-facts-lint': 'echo MARK_MODELFACTS',
  'model-roles-lint': 'echo MARK_MODELROLES',
  'shared-copy-parity-lint': 'echo MARK_SHAREDCOPY',
  'parity-catalogue-lint': 'echo MARK_PARITYCATALOGUE',
  'derived-fresh': 'echo MARK_DERIVEDFRESH',
  'export-layout': 'echo MARK_EXPORTLAYOUT',
  'parity-ev1-core-alone': 'echo MARK_PARITYEV1',
  'root-full': 'echo MARK_ROOTFULL',
  'ctm-full': 'echo MARK_CTMFULL',
  'memda-full': 'echo MARK_MEMDAFULL',
};

// The warning line names the three range phases the gate REGISTERS. The OSS export drops the phases whose
// script it does not carry (the export gate-phases module removes the definition AND the name from
// every list, this echo included), so the expected line is derived from the gate under test: in the
// tools tree all three are registered and the line is the full one, byte for byte.
const REAL_GATE_SOURCE = fs.readFileSync(binScript('test-gate.sh', __dirname, { root: REPO_ROOT }), 'utf8');
const gateRegisters = (name) => REAL_GATE_SOURCE.includes(`_ARGS+=("${name}"`);
const RANGE_PHASES = ['privacy', 'export-layout', 'parity-ev1-core-alone'].filter(gateRegisters);
const RANGE_NOT_RUN_LINE = `[test-gate] full: range checks not run (no --plan-base): ${RANGE_PHASES.join(' ')}`;

test('--plan-base stays a usage error under --fast, and a bogus base is refused under --full', (t) => {
  const { fixtureRoot, gitEnv, mainTip } = makeGateFixture(t);

  const fast = runGate(fixtureRoot, gitEnv, ['--fast', '--plan-base', mainTip]);
  assert.equal(fast.status, 2, fast.out);
  assert.match(fast.out, /\[test-gate\] --plan-base requires --commit or --full/);

  // --full accepts the flag, but a base that does not resolve to a commit is still refused before any
  // phase starts -- an unreadable base must never be silently dropped and leave the caller believing
  // the range was judged.
  const bogus = runGate(fixtureRoot, gitEnv, ['--full', '--plan-base', 'not-a-rev']);
  assert.equal(bogus.status, 2, bogus.out);
  assert.match(bogus.out, /\[test-gate\] --plan-base not-a-rev is not an ancestor of HEAD/);
  assert.equal(fs.existsSync(path.join(fixtureRoot, 'tests', '.results')), false, 'a refused base runs no phase and persists no plan');
});

test('--full without a base prints the warning line once and registers none of the three range phases', (t) => {
  const { fixtureRoot, gitEnv } = makeGateFixture(t);
  const phasesFile = writePhasesFile(fixtureRoot, FULL_STUBS);

  const bare = runGate(fixtureRoot, gitEnv, ['--full', '--fail-fast', '--no-cache', '--phases-file', phasesFile]);
  const printed = bare.out.split('\n').filter((line) => line.includes(RANGE_NOT_RUN_LINE));
  assert.equal(printed.length, 1, `exactly one warning line, not a silent pass:\n${bare.out.slice(-3000)}`);
  assert.doesNotMatch(bare.out, /MARK_PRIVACY/, 'privacy must not be registered without a base');
  assert.doesNotMatch(bare.out, /MARK_EXPORTLAYOUT/, 'export-layout must not be registered without a base');
  assert.doesNotMatch(bare.out, /MARK_PARITYEV1/, 'parity-ev1-core-alone must not be registered without a base');

  // The whole-tree phases put under `--full` really RUN on a full
  // gate -- the runner banners every phase it executes as `[test-gate] >>> <name>` before its
  // command. This is the run-log half of the superset proof; the nightly's own log is the other
  // half (produced by the next real nightly, not by this fixture).
  for (const name of ['model-facts-lint', 'model-roles-lint', 'shared-copy-parity-lint', 'parity-catalogue-lint', 'derived-fresh'].filter(gateRegisters)) {
    assert.match(bare.out, new RegExp(`\\[test-gate\\] >>> ${name}\\b`), `${name} must run under --full`);
  }

  // ...and WITH a base, all three become reachable: the warning line disappears and privacy's stub runs.
  // The base is the tip itself on purpose: this fixture carries no OSS export tree, so a non-empty
  // range would send the gate's own export-layout SELECTION probe (`--select`, run before any phase,
  // and not replaceable through --phases-file) at a tree that cannot answer it. An empty range skips
  // the probe while still resolving a base, which is what these two assertions are about.
  const withBase = runGate(fixtureRoot, gitEnv, ['--full', '--fail-fast', '--no-cache', '--plan-base', 'HEAD', '--phases-file', phasesFile]);
  assert.doesNotMatch(withBase.out, /range checks not run/, `a resolved base runs the range:\n${withBase.out.slice(-3000)}`);
  assert.match(withBase.out, /\[test-gate\] plan base: [0-9a-f]{7,} \(--plan-base\)/);
  assert.match(withBase.out, /MARK_PRIVACY/, 'privacy registers once a base resolves the range');
});

// ---------------------------------------------------------------------------
// Hook fixture (which base the hook hands over).
// ---------------------------------------------------------------------------

const STUB_GATE_MARKERS = [
  '#!/bin/bash',
  '# MODE_COMMIT fixture marker',
  '# MODE_STAGED_SNAPSHOT fixture marker',
];

/**
 * The fixture's stand-in for `tools/privacy/cli.js`. `commit-base` is answered by the REAL helper
 * (copied in beside it, so the selection under test is production code, not a reimplementation) and
 * every other invocation -- the staged scan -- records its argv and exits clean, which is the part
 * this fixture deliberately does not run. A stub that answered `commit-base` with a canned value would
 * make the hook's hand-over untestable, and one that exits 0 silently would understate the new call.
 */
function writePrivacyCliStub(fixtureRoot) {
  const privacyDir = path.join(fixtureRoot, REPO_BIN_DIR, 'privacy');
  fs.mkdirSync(privacyDir, { recursive: true });
  for (const file of ['commit-base.js', 'git-plumbing.js']) {
    fs.copyFileSync(path.join(REAL_BIN, 'privacy', file), path.join(privacyDir, file));
  }
  const argsFile = path.join(fixtureRoot, 'privacy-args.txt');
  fs.writeFileSync(path.join(privacyDir, 'cli.js'), [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { resolveCommitBase } = require(path.join(__dirname, 'commit-base.js'));",
    'const argv = process.argv.slice(2);',
    "if (argv[0] === 'commit-base') {",
    "  const repo = argv[argv.indexOf('--repo') + 1];",
    "  process.stdout.write(`${resolveCommitBase(repo)}\\n`);",
    '  process.exit(0);',
    '}',
    `fs.appendFileSync(${JSON.stringify(argsFile)}, \`\${argv.join(' ')}\\n\`);`,
    'process.exit(0);',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(privacyDir, 'cli.js'), 0o755);
}

// The hook feature-detects both flags on whichever gate will run, so the stub's marker
// comments ARE the probe result.
function writeStubGate(fixtureRoot, { planBaseSupported }) {
  const lines = [...STUB_GATE_MARKERS];
  if (planBaseSupported) lines.push('# --plan-base fixture marker');
  lines.push(
    'set -uo pipefail',
    'ROOT="$(cd "$(dirname "$0")/.." && pwd)"',
    'echo "[test-gate-stub] args=$*"',
    'echo "[test-gate] VERDICT: PASS"',
    'exit 0',
    '',
  );
  const gate = path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh');
  fs.writeFileSync(gate, lines.join('\n'));
  fs.chmodSync(gate, 0o755);
}

function writeHookFixtureManifest(fixtureRoot, gitEnv) {
  sh(process.execPath, ['tools/test-broker-protocol.js', '--write-manifest'], fixtureRoot, gitEnv);
}

function makeHookFixture(t, { planBaseSupported = true, withCtmJson = true } = {}) {
  const { root, release } = acquireStableTempRoot('ctm-plan-base-hook');
  const fixtureRoot = fs.realpathSync(root);
  t.after(() => release());
  const gitEnv = gitEnvFor(fixtureRoot);

  sh('git', ['init', '-q', '-b', 'main'], fixtureRoot, gitEnv);
  configureFixtureGit(fixtureRoot, { email: 'plan-base-hook@example.test', name: 'Plan Base Hook Fixture' });

  fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
  fs.copyFileSync(REAL_HOOK, path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'));
  fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'), 0o755);
  for (const file of ['lib-tree-subs.sh', 'deps-doctor.js']) {
    fs.copyFileSync(path.join(REAL_BIN, file), path.join(fixtureRoot, REPO_BIN_DIR, file));
  }
  fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'check-isolated-commit.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  // The hook refuses a tree without its privacy CLI (fail-closed); the SCAN is not what this
  // fixture covers (a clean-scan stub stands in for it, like the isolated-commit stub above), but the base
  // SELECTION is: the stub answers `commit-base` with the REAL helper, copied beside it, and records
  // every other invocation's argv, so the hook's hand-over is what the assertions read.
  writePrivacyCliStub(fixtureRoot);
  for (const file of REQUIRED_FILES) {
    const target = path.resolve(fixtureRoot, REPO_BIN_DIR, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve(REAL_BIN, file), target);
  }
  writeStubGate(fixtureRoot, { planBaseSupported });
  if (withCtmJson) {
    writeFile(fixtureRoot, '.ctm.json', `${JSON.stringify({ landing: { target: 'main', gates: [] } }, null, 2)}\n`);
  }
  writeFile(fixtureRoot, 'marker.txt', 'GREEN\n');
  writeFile(fixtureRoot, '.gitignore', '/.worktrees/\n');
  writeHookFixtureManifest(fixtureRoot, gitEnv);

  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'hook fixture baseline'], fixtureRoot, gitEnv);
  return { fixtureRoot, gitEnv };
}

function runHook(fixtureRoot, gitEnv) {
  try {
    const out = execFileSync('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh')], {
      cwd: fixtureRoot, encoding: 'utf8', env: { ...process.env, ...gitEnv }, maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, out };
  } catch (error) {
    return { status: error.status ?? 1, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

function stubArgs(out) {
  const match = /\[test-gate-stub\] args=([^\n]*)/.exec(out);
  return match ? match[1].trim().split(/\s+/) : null;
}

// A branch one commit ahead of main: HEAD is NOT an ancestor of refs/heads/main.
function commitOnSubject(fixtureRoot, gitEnv) {
  sh('git', ['checkout', '-q', '-b', 'subject'], fixtureRoot, gitEnv);
  writeFile(fixtureRoot, 'subject.txt', 'subject\n');
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'subject work'], fixtureRoot, gitEnv);
}

test('a non-merge commit is handed no --plan-base (HEAD is not an ancestor of main)', (t) => {
  const { fixtureRoot, gitEnv } = makeHookFixture(t);
  commitOnSubject(fixtureRoot, gitEnv);
  assert.notEqual(
    spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'refs/heads/main'], { cwd: fixtureRoot, env: { ...process.env, ...gitEnv } }).status,
    0,
    'fixture sanity: HEAD is not an ancestor of main',
  );

  const result = runHook(fixtureRoot, gitEnv);
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(stubArgs(result.out), ['--commit', '--staged-snapshot']);
});

test('a merge of main is handed --plan-base <main side>, the snapshot parent that is on the target', (t) => {
  const { fixtureRoot, gitEnv } = makeHookFixture(t);
  commitOnSubject(fixtureRoot, gitEnv);
  sh('git', ['checkout', '-q', 'main'], fixtureRoot, gitEnv);
  writeFile(fixtureRoot, 'main.txt', 'main\n');
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main work'], fixtureRoot, gitEnv);
  const mainTip = gitRevParse(fixtureRoot, gitEnv, 'refs/heads/main');
  sh('git', ['checkout', '-q', 'subject'], fixtureRoot, gitEnv);
  sh('git', ['merge', '--no-commit', '--no-ff', 'main'], fixtureRoot, gitEnv);

  const result = runHook(fixtureRoot, gitEnv);
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(stubArgs(result.out), ['--commit', '--staged-snapshot', '--plan-base', mainTip]);
});

test('an already-landed branch merging main up-to-date is handed --plan-base <main tip>, not the older <HEAD>', (t) => {
  const { fixtureRoot, gitEnv } = makeHookFixture(t);
  // The branch's own commit X is merged into main (fast-forward), so X is an ancestor of
  // refs/heads/main; main then moves on. Both candidates now qualify as target-side bases
  // -- HEAD (X, the older) and MERGE_HEAD (main's tip, the newer) -- and a first-wins loop
  // would pick X, selecting main's whole delta: the exact defect this rule exists to fix. Only
  // the newest qualifying candidate measures the merge's own delta.
  commitOnSubject(fixtureRoot, gitEnv); // subject = X
  const landedCommit = gitRevParse(fixtureRoot, gitEnv, 'HEAD');
  sh('git', ['checkout', '-q', 'main'], fixtureRoot, gitEnv);
  sh('git', ['merge', '-q', '--ff-only', 'subject'], fixtureRoot, gitEnv);
  writeFile(fixtureRoot, 'main.txt', 'main\n');
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main work'], fixtureRoot, gitEnv);
  const mainTip = gitRevParse(fixtureRoot, gitEnv, 'refs/heads/main');
  sh('git', ['checkout', '-q', 'subject'], fixtureRoot, gitEnv);

  assert.equal(gitRevParse(fixtureRoot, gitEnv, 'HEAD'), landedCommit, 'fixture sanity: the branch is still at the landed commit');
  assert.notEqual(mainTip, landedCommit, 'fixture sanity: main has moved past the landed commit');
  const isAncestor = (oid, ref) => spawnSync('git', ['merge-base', '--is-ancestor', oid, ref], { cwd: fixtureRoot, env: { ...process.env, ...gitEnv } }).status === 0;
  assert.ok(isAncestor(landedCommit, 'refs/heads/main'), 'fixture sanity: HEAD is an ancestor of main, so it qualifies too');
  assert.ok(isAncestor(mainTip, 'refs/heads/main'), 'fixture sanity: main tip qualifies');
  assert.ok(isAncestor(landedCommit, mainTip), 'fixture sanity: the two qualifying candidates are ordered');

  sh('git', ['merge', '--no-commit', '--no-ff', 'main'], fixtureRoot, gitEnv);

  const result = runHook(fixtureRoot, gitEnv);
  assert.equal(result.status, 0, result.out);
  const args = stubArgs(result.out);
  assert.deepEqual(args, ['--commit', '--staged-snapshot', '--plan-base', mainTip]);
  assert.ok(!args.includes(landedCommit), `never the older already-landed HEAD oid: ${result.out}`);
});

test('a staged gate that predates --plan-base is never handed the flag', (t) => {
  const { fixtureRoot, gitEnv } = makeHookFixture(t, { planBaseSupported: false });
  commitOnSubject(fixtureRoot, gitEnv);
  sh('git', ['checkout', '-q', 'main'], fixtureRoot, gitEnv);
  writeFile(fixtureRoot, 'main.txt', 'main\n');
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main work'], fixtureRoot, gitEnv);
  sh('git', ['checkout', '-q', 'subject'], fixtureRoot, gitEnv);
  sh('git', ['merge', '--no-commit', '--no-ff', 'main'], fixtureRoot, gitEnv);

  const result = runHook(fixtureRoot, gitEnv);
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(stubArgs(result.out), ['--commit', '--staged-snapshot']);
});

test('with no readable target .ctm.json the hook passes no plan base at all', (t) => {
  const { fixtureRoot, gitEnv } = makeHookFixture(t, { withCtmJson: false });
  commitOnSubject(fixtureRoot, gitEnv);

  const result = runHook(fixtureRoot, gitEnv);
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(stubArgs(result.out), ['--commit', '--staged-snapshot']);
});

test('the main-gate fallback receives the same plan base as the staged gate', (t) => {
  const { fixtureRoot, gitEnv } = makeHookFixture(t);
  // The COMMITTED staged gate predates --commit, so the hook falls back to the gate in
  // its own checkout ($HOOK_REPO_ROOT, i.e. this fixture) -- whose WORKING-TREE copy the
  // last step below upgrades to the current shape. The staged tree is `git write-tree` of
  // the INDEX, so the working-tree overwrite is deliberately never staged.
  fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), '#!/bin/bash\nset -uo pipefail\necho "[test-gate-stub] args=$*"\necho "[test-gate] VERDICT: PASS"\nexit 0\n');
  // The hook's broker-protocol check hashes the STAGED snapshot's tools/*, so the manifest
  // committed beside the old gate must describe that gate, not the one it replaces.
  writeHookFixtureManifest(fixtureRoot, gitEnv);
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'old staged gate'], fixtureRoot, gitEnv);

  commitOnSubject(fixtureRoot, gitEnv);
  sh('git', ['checkout', '-q', 'main'], fixtureRoot, gitEnv);
  writeFile(fixtureRoot, 'main.txt', 'main\n');
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main work'], fixtureRoot, gitEnv);
  const mainTip = gitRevParse(fixtureRoot, gitEnv, 'refs/heads/main');
  sh('git', ['checkout', '-q', 'subject'], fixtureRoot, gitEnv);
  sh('git', ['merge', '--no-commit', '--no-ff', 'main'], fixtureRoot, gitEnv);
  // Working tree ONLY: the staged snapshot must keep the gate that predates --commit.
  writeStubGate(fixtureRoot, { planBaseSupported: true });

  const result = runHook(fixtureRoot, gitEnv);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /staged gate predates --commit/, result.out);
  // The fallback invocation appends `--root <staged tree>` after the gate arguments.
  const args = stubArgs(result.out);
  assert.deepEqual(args.slice(0, 4), ['--commit', '--staged-snapshot', '--plan-base', mainTip]);
  assert.equal(args[4], '--root');
});

// ---------------------------------------------------------------------------
// This rule needs ONE
// target-side base for privacy admission AND test selection: without it a normal merge-of-main
// is refused BEFORE its tests, because the
// staged scan compared the index against the OLD branch tip -- every incoming main path looked like
// this branch's own new work (all byte-identical to main). The world below
// reproduces that shape. Every repository is a throwaway world under os.tmpdir() and every value is
// built at run time.
// ---------------------------------------------------------------------------

/** Synthetic term, assembled here so no literal private-looking marker sits in this file. */
const PRIVACY_BASE_TERM = ['zz', 'merge', 'base', 'q9'].join('-');
const PRIVACY_BASE_CLI = binScript(path.join('privacy', 'cli.js'), __dirname, { root: REPO_ROOT });
// The three paths the merge world is built around: an incoming main blob the branch never touched, the
// branch's own addition, and the path both sides edit.
const INCOMING_PATH = `${CTM_DIR}/tests/incoming-unchanged.test.js`;
const BRANCH_PATH = `${CTM_DIR}/tests/branch-addition.test.js`;
const CONFLICT_PATH = `${CTM_DIR}/tests/conflict.test.js`;

/**
 * The policy this world is scanned under, written PUBLIC and GENERIC on purpose: the fixture carries
 * NO routing.json at all, so `--generic-only` is accepted and policy.js's own local denylist chain
 * (`.private-data-denylist` under the tools root) supplies the term -- id `local#0`, class `local`,
 * severity error. Nothing here names the private routing compiler, so a fixture import cannot become a
 * tools-only (personal) dependency of this file, and a scan still runs the SAME real engine and checks.
 * The file itself is never tracked, so it is not part of any staged delta.
 */
function writePrivacyDenylist(world) {
  const file = path.join(world, '.private-data-denylist');
  fs.writeFileSync(file, `${PRIVACY_BASE_TERM}\n`);
  return file;
}

/** A content-aware stand-in for the pinned gitleaks: it reports the planted term for every file it
 * FINDS it in, inside the tree the engine hands it -- unlike a canned report, it can only report what
 * it was given, so a run that selected the wrong bytes really does report the wrong paths. */
function writeScanningGitleaks(world) {
  const home = path.join(world, 'fixture-home');
  // The cache path is the ENGINE's own authority (the same resolver every scan uses), never a second
  // copy of its layout: the fake binary is placed exactly where this engine will look for it.
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, '.cache') };
  const bin = gitleaksBinaryPath({ env });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const TERM = ${JSON.stringify(PRIVACY_BASE_TERM)};`,
    'const argv = process.argv.slice(2);',
    "if (argv[0] === 'version') { process.stdout.write('8.30.1\\n'); process.exit(0); }",
    'const found = [];',
    'const walk = (dir) => {',
    '  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {',
    '    const abs = path.join(dir, entry.name);',
    '    if (entry.isDirectory()) { walk(abs); continue; }',
    "    if (!fs.readFileSync(abs, 'utf8').includes(TERM)) continue;",
    "    found.push({ RuleID: 'term:local#0', Description: 'term:local#0', File: path.relative('.', abs),",
    '      StartLine: 1, StartColumn: 1, EndColumn: 2, Match: "", Secret: TERM });',
    '  }',
    '};',
    "walk('.');",
    'process.stdout.write(JSON.stringify(found));',
    '',
  ].join('\n'));
  fs.chmodSync(bin, 0o755);
  return env;
}

/** base -> subject (its own file + its side of the conflict) -> main (an incoming file the branch never
 * touched + its side), leaving HEAD on `subject`, ready for the author's merge-of-main. `landFirst`
 * builds the other observed shape instead: the branch ALREADY landed and main moved on. */
function makePrivacyWorld(t, { withConfig = true, landFirst = false } = {}) {
  const { root, release } = acquireStableTempRoot('ctm-privacy-base');
  const world = fs.realpathSync(root);
  t.after(() => release());
  const gitEnv = gitEnvFor(world);
  sh('git', ['init', '-q', '-b', 'main'], world, gitEnv);
  configureFixtureGit(world, { email: 'privacy-base@example.test', name: 'Privacy Base Fixture' });
  writeFile(world, `${CTM_DIR}/tests/keep.test.js`, fixtureTestSource('keep'));
  writeFile(world, CONFLICT_PATH, 'const side = "base";\n');
  if (withConfig) writeFile(world, '.ctm.json', `${JSON.stringify({ landing: { target: 'main', gates: [] } }, null, 2)}\n`);
  sh('git', ['add', '-A'], world, gitEnv);
  sh('git', ['commit', '-q', '-m', 'privacy base fixture'], world, gitEnv);

  sh('git', ['checkout', '-q', '-b', 'subject'], world, gitEnv);
  writeFile(world, BRANCH_PATH, fixtureTestSource('branch addition'));
  writeFile(world, CONFLICT_PATH, 'const side = "subject";\n');
  sh('git', ['add', '-A'], world, gitEnv);
  sh('git', ['commit', '-q', '-m', 'subject work'], world, gitEnv);
  const subjectTip = gitRevParse(world, gitEnv, 'HEAD');

  sh('git', ['checkout', '-q', 'main'], world, gitEnv);
  if (landFirst) sh('git', ['merge', '-q', '--ff-only', 'subject'], world, gitEnv);
  else writeFile(world, INCOMING_PATH, `const incoming = '${PRIVACY_BASE_TERM}';\n`);
  writeFile(world, CONFLICT_PATH, 'const side = "main";\n');
  sh('git', ['add', '-A'], world, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main work'], world, gitEnv);
  const mainTip = gitRevParse(world, gitEnv, 'refs/heads/main');

  sh('git', ['checkout', '-q', 'subject'], world, gitEnv);
  return { world, gitEnv, subjectTip, mainTip };
}

/** The author's merge-of-main: HEAD is the branch, MERGE_HEAD is main, the conflict is left open. */
function startMergeOfMain(world, gitEnv) {
  return gitMergeAllowingConflict(world, gitEnv, 'main');
}

/** Resolve the conflicted path by hand, in the caller's index (never committed). */
function resolveConflict(world, gitEnv, text) {
  writeFile(world, CONFLICT_PATH, text);
  sh('git', ['add', '--', CONFLICT_PATH], world, gitEnv);
}

function privacyCli(args, { cwd, env = {} } = {}) {
  // These worlds are DESTINATION-shaped: no routing.json exists, so a SCAN runs the public generic
  // policy against the fixture's own denylist, through the same real engine and the same checks.
  // `commit-base` selects a Git base and takes no policy, so it is passed through unchanged.
  const argv = args[0] === 'scan' ? [...args, '--source', 'dest', '--generic-only'] : args;
  // This child is SYNCHRONOUS and fixture-owned: several cases below deliberately hand it the caller's
  // ALTERNATE Git index (`GIT_INDEX_FILE`) as the content under judgment. The env-guard preload that a
  // CTM test child inherits deletes exactly that variable at child start-up, so the scan would read
  // THIS checkout's index and miss the planted bytes. Drop only that one preload for this subprocess
  // (the network guard, the exit tripwire and the broker metadata stay; the inherited env otherwise
  // stands, and production code is untouched).
  const childEnv = { ...process.env, ...env };
  childEnv.NODE_OPTIONS = detachedFixtureNodeOptions(childEnv);
  const result = spawnSync(process.execPath, [PRIVACY_BASE_CLI, ...argv], {
    cwd: cwd || REPO_ROOT, encoding: 'utf8', env: childEnv,
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function commitBase(world, gitEnv) {
  return privacyCli(['commit-base', '--repo', world], { cwd: world, env: gitEnv });
}

test('HEAD on a branch that is NOT on the target proves no base, so the full staged scan stands', (t) => {
  const { world, gitEnv } = makePrivacyWorld(t);
  const result = commitBase(world, gitEnv);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.trim(), '', 'the branch tip is not an ancestor of the target: no base is proved');
});

test('a merge-of-main measures the branch delta, so main\'s incoming blob is not this commit\'s change', (t) => {
  const { world, gitEnv, mainTip } = makePrivacyWorld(t);
  startMergeOfMain(world, gitEnv);
  resolveConflict(world, gitEnv, 'const side = "resolved";\n');

  const result = commitBase(world, gitEnv);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.trim(), mainTip, 'the target-side parent (MERGE_HEAD), not the branch tip');

  const based = stagedEntries(world, { changedFrom: mainTip }).map((entry) => entry.path).sort();
  assert.deepEqual(based, [BRANCH_PATH, CONFLICT_PATH].sort(),
    'the branch addition and the resolution are this commit\'s change');
  assert.ok(!based.includes(INCOMING_PATH), 'main\'s unchanged incoming blob is not this branch\'s new work');

  const withoutBase = stagedEntries(world).map((entry) => entry.path).sort();
  assert.ok(withoutBase.includes(INCOMING_PATH), 'fixture sanity: without a base the incoming blob IS judged (the defect)');
  assert.ok(!withoutBase.includes(BRANCH_PATH), 'fixture sanity: without a base the branch addition is already in HEAD');
});

test('an already-landed HEAD and a newer merge target select the newer target side', (t) => {
  const { world, gitEnv, subjectTip, mainTip } = makePrivacyWorld(t, { landFirst: true });
  assert.notEqual(mainTip, subjectTip, 'fixture sanity: main has moved past the landed branch');
  startMergeOfMain(world, gitEnv);

  const result = commitBase(world, gitEnv);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.trim(), mainTip, 'the newer qualifying candidate, never the older landed HEAD');
});

test('an unprovable target config falls back, and a base the repository cannot resolve fails closed', (t) => {
  const noConfig = makePrivacyWorld(t, { withConfig: false });
  const missing = commitBase(noConfig.world, noConfig.gitEnv);
  assert.equal(missing.status, 0, `${missing.stdout}\n${missing.stderr}`);
  assert.equal(missing.stdout.trim(), '', 'no readable target config: nothing is proved, nothing is narrowed');

  const { world, gitEnv } = makePrivacyWorld(t);
  startMergeOfMain(world, gitEnv);
  resolveConflict(world, gitEnv, 'const side = "resolved";\n');
  writePrivacyDenylist(world);
  const env = writeScanningGitleaks(world);
  // A named base the repository cannot resolve is unmeasured (exit 2), never a clean zero-file run.
  const bogus = privacyCli(['scan', '--staged', '--repo', world, '--toolsRoot', world, '--checks', 'names,terms',
    '--changed-from', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'], { cwd: world, env });
  assert.equal(bogus.status, 2, `${bogus.stdout}\n${bogus.stderr}`);
  assert.match(bogus.stderr, /--changed-from names a base this repository cannot resolve/,
    'the refusal names the base resolution, not some later check');
  assert.doesNotMatch(bogus.stdout, /clean scanned=0/, 'an unresolvable base is never a clean zero-file pass');
});

test('malformed MERGE_HEAD fails closed with a fixed, value-free error', (t) => {
  const { world, gitEnv, mainTip } = makePrivacyWorld(t);
  startMergeOfMain(world, gitEnv);
  const mergeHead = path.join(world, '.git', 'MERGE_HEAD');
  fs.writeFileSync(mergeHead, 'not-a-commit-id\n');
  const malformed = commitBase(world, gitEnv);
  assert.equal(malformed.status, 2, `${malformed.stdout}\n${malformed.stderr}`);
  assert.match(malformed.stderr, /MERGE_HEAD contains an invalid commit id/);
  assert.doesNotMatch(malformed.stdout, /[0-9a-f]{40}/, 'a broken merge state is never reported as a base');
  assert.ok(!malformed.stdout.includes(mainTip), 'and never as a value it could not read');

  fs.writeFileSync(mergeHead, `${'f'.repeat(40)}\n`);
  const unknown = commitBase(world, gitEnv);
  assert.equal(unknown.status, 2, `${unknown.stdout}\n${unknown.stderr}`);
  assert.match(unknown.stderr, /MERGE_HEAD names an unknown commit/);
});

test('the staged bytes come from the CALLER\'s index, not from the working tree', (t) => {
  const { world, gitEnv, mainTip } = makePrivacyWorld(t);
  startMergeOfMain(world, gitEnv);
  resolveConflict(world, gitEnv, 'const side = "resolved in the real index";\n');
  writePrivacyDenylist(world);
  const env = writeScanningGitleaks(world);

  // A SECOND index, built from the target side and given its own divergent resolution: an alternate
  // index (`GIT_INDEX_FILE=<file> git commit`) is what `git commit -a`/`--only` and some hook runners
  // commit, so ITS bytes -- not the working tree's -- are the content under judgment.
  const altIndex = path.join(world, 'alternate.index');
  const altEnv = { ...gitEnv, GIT_INDEX_FILE: altIndex };
  sh('git', ['read-tree', mainTip], world, altEnv);
  writeFile(world, CONFLICT_PATH, `const side = 'alt-${PRIVACY_BASE_TERM}';\n`);
  sh('git', ['add', '--', CONFLICT_PATH], world, altEnv);
  // ... and then the working tree moves on again: neither index holds these bytes.
  writeFile(world, CONFLICT_PATH, 'const side = "working tree only";\n');

  const altEntries = stagedEntries(world, { indexFile: altIndex, changedFrom: mainTip });
  assert.deepEqual(altEntries.map((entry) => entry.path), [CONFLICT_PATH], 'the alternate index differs from the base in one path');
  assert.match(altEntries[0].data.toString(), /alt-/, 'the bytes are the alternate index\'s blob');
  assert.doesNotMatch(altEntries[0].data.toString(), /working tree only/, 'never the mutable working-tree content');

  const realEntries = stagedEntries(world, { changedFrom: mainTip }).map((entry) => entry.path).sort();
  assert.deepEqual(realEntries, [BRANCH_PATH, CONFLICT_PATH].sort(), 'this repo\'s own index keeps its own staged delta');

  // ... and the real CLI forwards BOTH the modifier and the caller's index, end to end.
  const report = path.join(world, 'alternate-report.json');
  const scanned = privacyCli(['scan', '--staged', '--repo', world, '--toolsRoot', world, '--checks', 'names,terms',
    '--changed-from', mainTip, '--json', report], { cwd: world, env: { ...altEnv, ...env } });
  assert.equal(scanned.status, 1, `${scanned.stdout}\n${scanned.stderr}`);
  assert.match(scanned.stdout, /^\[privacy\] terms leak scanned=1 findings=1 review=0$/m);
  assert.match(scanned.stdout, new RegExp(`^${CONFLICT_PATH}:1 terms term:local#0 local#0$`, 'm'));
  assert.doesNotMatch(scanned.stdout, /branch-addition/, 'the alternate index does not carry the branch-side delta');
  const parsed = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(parsed.bound.changedFrom, mainTip, 'the resolved base travels with the report');
  assert.equal(parsed.bound.rev, 'staged');
});

test('the target-side base excludes main\'s incoming blob and still rejects a resolution term', (t) => {
  const { world, gitEnv, mainTip } = makePrivacyWorld(t);
  startMergeOfMain(world, gitEnv);
  resolveConflict(world, gitEnv, `const side = 'resolved-${PRIVACY_BASE_TERM}';\n`);
  writePrivacyDenylist(world);
  const env = writeScanningGitleaks(world);

  const based = privacyCli(['scan', '--staged', '--repo', world, '--toolsRoot', world, '--checks', 'names,terms',
    '--changed-from', mainTip], { cwd: world, env });
  assert.equal(based.status, 1, `${based.stdout}\n${based.stderr}`);
  assert.match(based.stdout, /^\[privacy\] terms leak scanned=2 findings=1 review=0$/m,
    'the branch addition and the resolution -- and nothing main already carried');
  assert.match(based.stdout, new RegExp(`^${CONFLICT_PATH}:1 terms term:local#0 local#0$`, 'm'),
    'a term in the conflict RESOLUTION is still this commit\'s leak');
  assert.doesNotMatch(based.stdout, /incoming-unchanged/,
    'main\'s unchanged incoming blob is byte-identical to main, so it is not this commit\'s new work');

  const full = privacyCli(['scan', '--staged', '--repo', world, '--toolsRoot', world, '--checks', 'names,terms'],
    { cwd: world, env });
  assert.equal(full.status, 1, `${full.stdout}\n${full.stderr}`);
  assert.match(full.stdout, /^\[privacy\] terms leak scanned=2 findings=1 review=0$/m,
    'without the base the staged mask (lines new vs HEAD AND every MERGE_HEAD, retirement) still drops the incoming blob');
  assert.doesNotMatch(full.stdout, /incoming-unchanged/);
});

test('the hook hands privacy and the gate the SAME base, and only when one is proved', (t) => {
  const { fixtureRoot, gitEnv } = makeHookFixture(t);
  commitOnSubject(fixtureRoot, gitEnv);
  sh('git', ['checkout', '-q', 'main'], fixtureRoot, gitEnv);
  writeFile(fixtureRoot, 'main.txt', 'main\n');
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'main work'], fixtureRoot, gitEnv);
  const mainTip = gitRevParse(fixtureRoot, gitEnv, 'refs/heads/main');
  sh('git', ['checkout', '-q', 'subject'], fixtureRoot, gitEnv);

  // An ordinary commit on the branch: its tip is not on the target, so privacy scans the whole staged
  // delta exactly as it always did.
  const plain = runHook(fixtureRoot, gitEnv);
  assert.equal(plain.status, 0, plain.out);
  const plainArgs = privacyArgs(fixtureRoot, { last: true });
  assert.equal(plainArgs[0], 'scan', plain.out);
  assert.ok(!plainArgs.includes('--changed-from'), `an unproved base leaves the privacy argv unchanged (${plainArgs.join(' ')})`);

  sh('git', ['merge', '--no-commit', '--no-ff', 'main'], fixtureRoot, gitEnv);
  const merged = runHook(fixtureRoot, gitEnv);
  assert.equal(merged.status, 0, merged.out);
  const mergedArgs = privacyArgs(fixtureRoot, { last: true });
  const at = mergedArgs.indexOf('--changed-from');
  assert.ok(at !== -1, `the staged delta is measured from the target side (${mergedArgs.join(' ')})`);
  assert.equal(mergedArgs[at + 1], mainTip);
  assert.deepEqual(stubArgs(merged.out), ['--commit', '--staged-snapshot', '--plan-base', mainTip],
    'and the gate is handed the SAME value, never a second selection');
});

/** The privacy argv the fixture's CLI stub recorded, one line per non-`commit-base` invocation. */
function privacyArgs(fixtureRoot, { last = false } = {}) {
  const file = path.join(fixtureRoot, 'privacy-args.txt');
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split(' '));
  return last ? lines[lines.length - 1] : lines[0];
}

// The lint-phase-ownership cases (the design notes)
// moved to their own integration entry, tests-integration/test-gate-phase-obligations.test.js, which
// registers them from tests/helpers/gate-phase-obligation-suite.js. The move changed no test name and
// no assertion.
