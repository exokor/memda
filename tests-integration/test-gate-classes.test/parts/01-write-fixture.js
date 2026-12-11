'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binDirName, binScript, resolveBinDir } = require('../../../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const GHOST_LAUNCHER_PID = 999999999;



// A fixture repo's git identity goes into `.git/config` in ONE append rather than one `git config`
// spawn per setting (the pattern established for the export cohort-defer test).
// This suite builds ~26 fixtures; the two spawns each one spent here bought nothing -- the appended
// entries are exactly what the two `git config` calls wrote. a fixture's own config is the only
// place these can live: gitEnvFor() points GIT_CONFIG_GLOBAL at /dev/null and sets
// GIT_CONFIG_NOSYSTEM, so the repo-local file is the whole identity a fixture commit sees.
function configureFixtureGit(fixtureRoot, { email = 'fixture@example.com', name = 'Fixture' } = {}) {
  fs.appendFileSync(path.join(fixtureRoot, '.git', 'config'), [
    '[user]', `\temail = ${email}`, `\tname = ${name}`, '',
  ].join('\n'));
}

function copySyntheticSupport(fixtureRoot) {
  for (const source of S.SYNTHETIC_SUPPORT_FILES) {
    const destination = path.join(fixtureRoot, source);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(S.REPO_ROOT, source), destination);
  }
  const source = path.join(S.REPO_ROOT, 'tests/helpers/gate-synthetic-producer-fixture.js');
  const destination = path.join(fixtureRoot, 'tests/helpers/gate-synthetic-producer-fixture.js');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}

function writeFixtureGitignore(fixtureRoot) {
  const target = path.join(fixtureRoot, '.gitignore');
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  const common = [
    '/node_modules', '/**/node_modules',
    '/tests/.results/', '/**/tests/.results/',
    '/tests/.artifacts/', '/**/tests/.artifacts/',
    '/tests/.timings.json', '/**/tests/.timings.json',
    '/tests/.quarantine-streaks.json', '/**/tests/.quarantine-streaks.json',
    '/phases.local.sh', '/.git/gate-synthetic-scopes/',
  ];
  fs.writeFileSync(target, `${[...new Set([...existing, ...common])].join('\n')}\n`);
}

// A tree that DECLARES its workspaces (the OSS export: root package.json `workspaces`, one
// package.json per workspace directory) is classified by tools/lib-repo-layout.js from those
// manifests alone, so a fixture of it carries the same manifests and the copied planner reads the
// same layout as the real one. This checkout declares none and its fixtures stay manifest-free
// (classified by directory name, as the planner always did).
function writeWorkspaceManifests(fixtureRoot) {
  const layout = require('../../../tools/lib-repo-layout');
  if (!layout.workspaceDirectories(S.REPO_ROOT).declared) return;
  const rootManifest = layout.readPackageJson(S.REPO_ROOT);
  fs.writeFileSync(path.join(fixtureRoot, 'package.json'),
    `${JSON.stringify({ name: rootManifest.name, private: true, workspaces: rootManifest.workspaces }, null, 2)}\n`);
  for (const dir of layout.layoutFor(S.REPO_ROOT).keys()) {
    const target = path.join(fixtureRoot, dir, 'package.json');
    if (fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const { name } = layout.readPackageJson(path.join(S.REPO_ROOT, dir));
    fs.writeFileSync(target, `${JSON.stringify({ name, private: true }, null, 2)}\n`);
  }
}

// The CTM dependencies a fixture project resolves: the project's own node_modules where this
// checkout has one, and the hoisted root node_modules of a declared-workspace tree (npm installs a
// workspace's dependencies at the root). `ctmTarget` is the fixture's CTM node_modules path.
function linkDependencies(fixtureRoot, ctmTarget = null) {
  const layout = require('../../../tools/lib-repo-layout');
  const ctmDir = layout.projectDirs(S.REPO_ROOT).ctm;
  const target = ctmTarget || path.join(fixtureRoot, ctmDir, 'node_modules');
  const own = path.join(S.REPO_ROOT, ctmDir, 'node_modules');
  if (fs.existsSync(own)) fs.symlinkSync(own, target);
  const hoisted = path.join(S.REPO_ROOT, 'node_modules');
  const rootTarget = path.join(fixtureRoot, 'node_modules');
  if (layout.workspaceDirectories(S.REPO_ROOT).declared && fs.existsSync(hoisted) && !fs.existsSync(rootTarget)) {
    fs.symlinkSync(hoisted, rootTarget);
  }
}

function makeGateFixture() {
  const fixtureRoot = fs.realpathSync(require('../../../tests/helpers/stable-temp-root').acquireStableTempRoot('ctm-test-gate-fixture', { maxSlots: 256 }).root);
  const gitEnv = S.gitEnvFor(fixtureRoot);
  S.sh('git', ['init', '-q'], fixtureRoot, gitEnv);
  configureFixtureGit(fixtureRoot);

  fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
  fs.copyFileSync(S.GATE, path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'));
  fs.copyFileSync(S.LIB_SUMMARY, path.join(fixtureRoot, REPO_BIN_DIR, 'lib-test-gate-summary.sh'));
  fs.copyFileSync(S.LIB_CLASSES, path.join(fixtureRoot, REPO_BIN_DIR, 'lib-test-gate-classes.sh'));
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'landing-derived-paths.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'landing-derived-paths.js'));
  // landing-derived-paths.js reads the staged tree through the private index copy, so the
  // fixture carries that sibling too (it requires only node:fs/node:path, no further siblings).
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'lib-git-index-snapshot.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'lib-git-index-snapshot.js'));
  fs.copyFileSync(S.TEST_PLAN, path.join(fixtureRoot, REPO_BIN_DIR, 'test-plan.js'));
  // test-plan.js requires ./lib-plan-ownership, so the fixture carries that
  // sibling too. Without it every fixture-run gate dies with
  // `Cannot find module './lib-plan-ownership'` before it can classify anything.
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'lib-plan-ownership.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'lib-plan-ownership.js'));
  fs.copyFileSync(S.TEST_IMPACT_GRAPH, path.join(fixtureRoot, REPO_BIN_DIR, 'test-impact-graph.js'));
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'test-impact-graph-logical.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'test-impact-graph-logical.js')); // v15: the graph's logical-read module rides along
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'test-impact-graph-children.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'test-impact-graph-children.js')); // v17: the graph's child-entry module rides along
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'test-impact-graph-cache.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'test-impact-graph-cache.js'));
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'test-impact-graph-exec.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'test-impact-graph-exec.js')); // v17: the graph's child-entry module rides along
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'test-impact-graph-core-path.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'test-impact-graph-core-path.js')); // v20: the corePath() edge reader rides along
  fs.copyFileSync(path.join(S.REPO_ROOT, REPO_BIN_DIR, 'impact-cache-prune.js'), path.join(fixtureRoot, REPO_BIN_DIR, 'impact-cache-prune.js')); // v19: the graph's cache-prune policy module rides along (lazily required on a cache write)
  // The copied gate runs `node tools/render-edited-select.js --staged` for
  // its ctm-render-edited phase, so the fixture tree must carry the selector too.
  fs.copyFileSync(binScript('render-edited-select.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'render-edited-select.js'));
  // render-edited-select.js now reads the CTM quarantine ledger and the machine flake
  // store, requiring ./quarantine-lib.js and ./flaky-ledger-lib.js at module top level (so a plain
  // `--staged` selection needs them before any receipt is written). flaky-ledger-lib.js requires
  // ./test-result-cache.js in turn. A fixture without these dies with `Cannot find module
  // './quarantine-lib.js'`, which the gate reports as "render selection failed" -> INCONCLUSIVE for
  // every commit that selects ctm-render-edited. The closure's own leaves (./lib-repo-layout.js,
  // ./test-result-schema.js, ./task-verdict.js) already ride in via SYNTHETIC_SUPPORT_FILES.
  fs.copyFileSync(binScript('quarantine-lib.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'quarantine-lib.js'));
  fs.copyFileSync(binScript('flaky-ledger-lib.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'flaky-ledger-lib.js'));
  fs.copyFileSync(binScript('test-result-cache.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'test-result-cache.js'));
  fs.copyFileSync(binScript('curated-browser-membership.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'curated-browser-membership.js'));
  fs.copyFileSync(binScript('test-broker-context.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'test-broker-context.js'));
  fs.copyFileSync(binScript('test-gate-progress.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate-progress.js'));
  fs.copyFileSync(binScript('deps-doctor.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'deps-doctor.js'));
  copySyntheticSupport(fixtureRoot);
  // A4 split entries link their section dirs through packages/shared/module-link.js.
  fs.cpSync(path.join(resolveBinDir(__dirname, { root: S.REPO_ROOT }), 'test-impact-graph'), path.join(fixtureRoot, REPO_BIN_DIR, 'test-impact-graph'), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, 'packages', 'shared'), { recursive: true });
  fs.copyFileSync(path.join(S.REPO_ROOT, 'packages', 'shared', 'module-link.js'), path.join(fixtureRoot, 'packages', 'shared', 'module-link.js'));
  fs.copyFileSync(binScript('signal-witness.pl', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'signal-witness.pl'));
  // model-facts-lint fires from test-gate.sh on any packages/agent/ or
  // packages/ctm/{lib,server.js,workers} change, so the fixture gate needs the
  // lint script and its library directory (tools/lib/, holding lint-mask.js here) present like the real
  // tree. The directory is RESOLVED, never spelled: it is the repository root's `tools/lib/` here but
  // `tools/lib/` in the OSS export, which moves the root `tools/lib/` under its bin directory (`tools/` ->
  // `tools/`, routing.json pathMap), so a literal `path.join(S.REPO_ROOT, 'lib', ...)` names a
  // directory the exported tree does not carry (ENOENT). require.resolve names the real module in
  // either tree -- its specifier is path-mapped with the file -- and its path relative to the
  // repository root is exactly the mirror path the copied lint-model-facts.js resolves its own
  // dependency through (`../lib/lint-mask` here, `./lib/lint-mask` in the export). Both ends are
  // realpath'd because require.resolve answers a real path while S.REPO_ROOT keeps this tree's own
  // spelling. The WHOLE directory is copied: a destination's lint-model-facts.js may load more than
  // the mask from it (the OSS export's A4 copy also reads `./lib/a4-virtual`), and a one-file copy
  // leaves that script unloadable in the fixture.
  fs.copyFileSync(binScript('lint-model-facts.js', __dirname, { root: S.REPO_ROOT }), path.join(fixtureRoot, REPO_BIN_DIR, 'lint-model-facts.js'));
  const lintMaskSourceDir = path.dirname(fs.realpathSync(require.resolve('../../../tools/lib/lint-mask')));
  const lintMaskDir = path.relative(fs.realpathSync(S.REPO_ROOT), lintMaskSourceDir);
  fs.cpSync(lintMaskSourceDir, path.join(fixtureRoot, lintMaskDir), { recursive: true });
  // model-roles-lint's allow-list names real packages/agent/ paths a minimal fixture tree lacks (stale check), so the
  // fixture gate gets a no-op stand-in; the lint itself is covered by tests/lint-model-facts.test.js.
  fs.writeFileSync(path.join(fixtureRoot, 'tools', 'lint-model-roles.js'), 'process.exit(0);\n');
  fs.chmodSync(path.join(fixtureRoot, 'tools', 'test-gate.sh'), 0o755);

  // The fixture tree is a copy of THIS repo's layout, so its directories come from the one layout
  // table (tools/lib-repo-layout.js projectDirs). A literal directory name is true in one tree and
  // names nothing in the other.
  const dirs = require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT);
  fs.mkdirSync(path.join(fixtureRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'test-contracts.json'), JSON.stringify({ version: 1, contracts: [{ id: 'ctm-server', component: 'ctm', inputs: [`${dirs.ctm}/server.js`], tests: [`${dirs.ctm}/tests-integration/server.test.js`], lane: 'ctm-integration', command: 'fixed runner' }] }));
  fs.mkdirSync(path.join(fixtureRoot, dirs.ctm, 'tests-integration'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, dirs.ctm, 'tests-integration', 'server.test.js'), "require('../server');\n");
  fs.writeFileSync(path.join(fixtureRoot, dirs.ctm, 'server.js'), 'module.exports = {};\n');
  fs.mkdirSync(path.join(fixtureRoot, dirs.ctm), { recursive: true });
  linkDependencies(fixtureRoot);
  writeWorkspaceManifests(fixtureRoot);
  fs.writeFileSync(path.join(fixtureRoot, 'README.md'), 'baseline\n');
  writeFixtureGitignore(fixtureRoot);
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'baseline'], fixtureRoot, gitEnv);

  return { fixtureRoot, gitEnv };
}

// The mocked browser child uses the same full-project discovery/observation identity contract
// as the real reporter. This is declared fixture execution, not a browser qualification run.
function selectedDiscovery(projectRoot, selected) {
  return { errors: [], config: { rootDir: fs.realpathSync(path.join(projectRoot, 'tests', 'rendering')) }, suites: [{
    specs: [{ id: 'selected-fixture', title: 'selected fixture', file: selected.slice('tests/rendering/'.length), line: 1, column: 1,
      tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [] }] }], suites: [],
  }] };
}

function writeSelectedSummary(options, report, status = 'passed') {
  const expectedCases = report.suites.flatMap(suite => suite.specs.map(spec => ({
    id: `full:${spec.id}`, file: `tests/rendering/${spec.file}`, name: spec.title, project: 'full',
  })));
  const observedCases = expectedCases.map(row => ({ ...row, status, retry: 0 }));
  fs.writeFileSync(path.join(options.env.CTM_RENDER_OUTPUT_DIR, 'run-summary.json'), JSON.stringify({
    schema: 1, runStatus: status, finalStatus: status, observed: observedCases.length, expectedCases, observedCases,
    counts: { passed: status === 'passed' ? observedCases.length : 0, failed: status === 'failed' ? observedCases.length : 0,
      timedOut: 0, interrupted: 0, skipped: 0 },
    unquarantinedFailures: status === 'failed' ? observedCases.map(({ id, file, name, status: outcome }) => ({ id, file, name, status: outcome })) : [],
    quarantinedFailures: 0, reporterErrors: [],
  }));
}

// commitChange: writes+commits the given {relPath: content} map as ONE new
// commit on top of HEAD, so `git diff HEAD~1...HEAD` (what --commit classifies)
// is exactly this change -- mirrors how pre-commit-hook.sh's staged-index
// snapshot makes HEAD~1...HEAD equal the staged delta.
function commitChange(fixtureRoot, gitEnv, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(fixtureRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'change'], fixtureRoot, gitEnv);
}

function makeForwardingGateFixture(t) {
  const fixture = makeGateFixture();
  const { fixtureRoot, gitEnv } = fixture;
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  // These narrow recorders are installed only for the forwarding regression;
  // its copied gate still builds and invokes all default command argv itself.
  const recorder = (kind) => `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.GATE_ARGV_CAPTURE) fs.appendFileSync(process.env.GATE_ARGV_CAPTURE, JSON.stringify({ kind: ${JSON.stringify(kind)}, args }) + '\\n');
const publisher = require(${JSON.stringify(path.join(fixtureRoot, 'tests/helpers/gate-synthetic-producer-fixture.js'))});
const scopes = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(fixtureRoot, '.git/gate-synthetic-scopes/phase-map.json'))}, 'utf8'));
const separator = args.indexOf('--');
const transportArgs = ${JSON.stringify(kind)} === 'slots' && separator >= 0 ? args.slice(0, separator) : args;
function transportFlag(name) {
  const values = [];
  for (let index = 0; index < transportArgs.length; index += 1) {
    const arg = transportArgs[index];
    if (arg === name) {
      const value = transportArgs[index + 1];
      if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) throw new Error('invalid transport value');
      values.push(value);
      index += 1;
    } else if (arg.startsWith(name + '=')) {
      const value = arg.slice(name.length + 1);
      if (!value.trim() || value.startsWith('--')) throw new Error('invalid transport value');
      values.push(value);
    }
  }
  if (new Set(values).size > 1) throw new Error('conflicting transport values');
  return { present: values.length > 0, value: values[0] };
}
try {
  const invocationFlag = transportFlag('--gate-invocation');
  const planFlag = transportFlag('--plan');
  if (planFlag.present && !invocationFlag.present) throw new Error('plan without prepared invocation');
  const invocation = invocationFlag.present ? invocationFlag.value : null;
  const plan = planFlag.present ? planFlag.value : null;
  const phaseFlag = transportFlag('--phase');
  const phase = invocation
    ? JSON.parse(fs.readFileSync(path.join(invocation, 'request.json'), 'utf8')).phase
    : (${JSON.stringify(kind)} === 'slots' && phaseFlag.present ? phaseFlag.value : null);
  if (invocation !== null) {
    if (!phase || !scopes[phase]) throw new Error('unregistered prepared synthetic phase');
    publisher.publishSyntheticInvocation({ directory: invocation, repoRoot: ${JSON.stringify(fixtureRoot)}, scopeFilePath: scopes[phase], nativeExit: 0, planPath: plan });
  } else if (${JSON.stringify(kind)} !== 'slots' || (phase && scopes[phase])) throw new Error('missing prepared synthetic authority');
} catch {
  process.stderr.write('[gate-synthetic-producer-fixture] evidence publication failed\\n');
  process.exitCode = 3;
}
`;
  fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'with-test-slots.js'), recorder('slots'));
  // Every workspace directory below comes from the ONE layout table (tools/lib-repo-layout.js
  // projectDirs). The table owns every directory spelling, so no literal name is written here.
  const dirs = require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT);
  fs.mkdirSync(path.join(fixtureRoot, dirs.ctm, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, dirs.ctm, 'bin', 'run-test-suite.js'), recorder('ctm-runner'));
  fs.mkdirSync(path.join(fixtureRoot, dirs['memda'], 'tests'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, dirs['memda'], 'tests', 'run-hermetic.js'), recorder('memda-hermetic'));
  fs.writeFileSync(path.join(fixtureRoot, dirs['memda'], 'tests', 'run-changed.js'), recorder('memda-changed'));
  fs.mkdirSync(path.join(fixtureRoot, dirs['create-memda']), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, dirs['shared-storage']), { recursive: true });
  for (const script of ['release-manifest-lint.js', 'capability-manifest-lint.js', 'stabilization-lint.js', 'gate-width-lint.js', 'test-inputs-lint.js', 'file-size-lint.js', 'fsevents-precondition-lint.js', 'layout-literal-lint.js']) {
    fs.writeFileSync(path.join(fixtureRoot, 'tools', script), 'process.exit(0);\n');
  }
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'forwarding-extra.test.js'), "require('node:test')('forwarding extra', () => {});\n");
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'forwarding fixture runners'], fixtureRoot, gitEnv);
  return fixture;
}

function writePhasesFile(fixtureRoot, overrides) {
  const p = path.join(fixtureRoot, '.git', 'phases.local.sh');
  const { scopePaths } = S.writeSyntheticScopes(fixtureRoot);
  const lines = Object.entries(overrides).map(([k, v]) => {
    if (!S.isNodePhase(k)) return `PHASE_CMD_${k.replace(/-/g, '_')}=${JSON.stringify(v)}`;
    const prefix = S.syntheticOverridePrefix({ repoRoot: fixtureRoot, phase: k, scopeFilePath: scopePaths[k] });
    return `PHASE_CMD_${k.replace(/-/g, '_')}=${shellQuote(prefix)}${JSON.stringify(v)}`;
  });
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function runGate(fixtureRoot, gitEnv, args, extraEnv) {
  try {
    const out = S.execFileSync('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), ...args], {
      cwd: fixtureRoot,
      env: { ...process.env, ...gitEnv, ...extraEnv },
      encoding: 'utf8',
    });
    return { status: 0, out };
  } catch (err) {
    return { status: err.status ?? 1, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

function assertSyntheticCoverage(result, fixtureRoot, expectedFiles, phase) {
  const lines = result.out.split(/\r?\n/).filter((line) => line.startsWith('[test-gate] node coverage report: '));
  assert.equal(lines.length, 1, 'one explicit node-coverage report is published');
  const reportPath = lines[0].slice('[test-gate] node coverage report: '.length);
  assert.ok(path.isAbsolute(reportPath));
  assert.ok(reportPath.startsWith(path.join(fixtureRoot, 'tests', '.results') + path.sep));
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.coverageStatus, 'COMPLETE');
  assert.deepEqual(report.requiredFiles, expectedFiles);
  assert.deepEqual(report.coveredFiles, expectedFiles);
  assert.deepEqual(report.missingFiles, []);

  const producers = report.invocationDirs.map((directory) => {
    const request = JSON.parse(fs.readFileSync(path.join(directory, 'request.json'), 'utf8'));
    return { directory, request };
  }).filter((entry) => entry.request.phase === phase);
  assert.equal(producers.length, 1, `${phase} has one explicit synthetic producer`);
  const { directory } = producers[0];
  const started = JSON.parse(fs.readFileSync(path.join(directory, 'started.json'), 'utf8'));
  const completed = JSON.parse(fs.readFileSync(path.join(directory, 'completed.json'), 'utf8'));
  assert.deepEqual(started.requestedFiles, expectedFiles);
  assert.equal(completed.state, 'completed');
  const receipt = JSON.parse(fs.readFileSync(completed.receiptPath, 'utf8'));
  assert.equal(require('../../../tools/test-result-schema').validateTestResult(receipt).ok, true);
  assert.equal(receipt.lane, 'SYNTHETIC-routing-fixture');
  assert.deepEqual(receipt.tests.map((row) => row.file), expectedFiles);
  assert.ok(receipt.tests.every((row) => row.verdict === 'PASS' && row.attempts.length === 1));
  return report;
}

function cleanLockDir() {
  fs.rmSync(S.LOCK_DIR, { recursive: true, force: true });
}

function readArgvCapture(capture) {
  return fs.existsSync(capture)
    ? fs.readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
}

function writeFixtureFile(fixtureRoot, relPath, content) {
  const absolute = path.join(fixtureRoot, relPath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

// A fixture slow test that requires one non-test module, so a dependency-only
// change set can prove no widening against the same graph shape as the
// real tier.
function writeSlowFixture(fixtureRoot, slowTest, depRelPath) {
  writeFixtureFile(fixtureRoot, slowTest, [
    "require('node:test')('slow fixture', () => {});",
    `require(${JSON.stringify(depRelPath)});`,
  ].join('\n') + '\n');
}

// The portable document-commit-provenance contract,
// the doc-lint's citation check is the portable resolver -- two preflight
// probes (graft file, shallow repository), ONE HEAD traversal and ONE local object batch
// per corpus, with prefix identity decided on the deduplicated union of HEAD ancestry
// and archived full IDs. The injected execFile is the only Git the resolver sees, so a
// deterministic prefix collision, SHA-256 widths, a shallow answer and a Git failure are
// all expressible without a real fixture.
function portableGitStub({ ancestry = [], objectTypes = {}, failure = null, shallow = false } = {}) {
  const calls = [];
  const execFile = (command, args, options) => {
    calls.push({ command, args, options });
    if (failure && failure.verb === args[0]) throw new Error(failure.message);
    if (args[0] === 'rev-parse' && args.includes('--is-shallow-repository')) return `${shallow}\n`;
    if (args[0] === 'rev-parse') return '/repo/.git/info/grafts\n';
    if (args[0] === 'rev-list') return ancestry.map((oid) => `${oid}\n`).join('');
    if (args[0] === 'cat-file') {
      return options.input.split('\n').filter(Boolean)
        .map((spelling) => objectTypes[spelling] || `${spelling} missing`)
        .join('\n') + '\n';
    }
    throw new Error(`unexpected Git invocation: ${args.join(' ')}`);
  };
  return { calls, execFile };
}

function makeBlogDemoStopWorld(t, { launcherVerdict, stillAlive = false, persistListener = false } = {}) {
  const world = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blog-demo-stop-')));
  t.after(() => fs.rmSync(world, { recursive: true, force: true }));

  const root = path.join(world, 'run');
  const dirs = {
    root,
    devDir: path.join(world, 'dev'),
    home: path.join(world, 'home'),
    bin: path.join(root, REPO_BIN_DIR),
    script: path.join(root, 'scripts', 'blog-demo'),
    stubs: path.join(world, 'stub-bin'),
    psOut: path.join(world, 'ps-out'),
    lsofOut: path.join(world, 'lsof-out'),
    lsofSeen: path.join(world, 'lsof-seen'),
    tmp: path.join(world, 'tmp'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  // The agent project's directory, from the one layout table: `memda` here, `packages/agent` in
  // the OSS export (tools/lib-repo-layout.js projectDirs).
  const agentDir = require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT)['memda'];
  fs.mkdirSync(path.join(root, agentDir, 'workers'), { recursive: true });
  fs.writeFileSync(path.join(root, agentDir, 'workers', 'mcp-gateway-process.js'), '// fixture stand-in\n');

  const ports = { ctm: 4246, memda: 4247, oauth: 4248, native: 4249, gateway: 4250 };
  const calls = path.join(world, 'cleanup-calls.log');
  const kills = path.join(world, 'kill-calls.log');

  fs.copyFileSync(S.BLOG_DEMO_STOP, path.join(dirs.script, 'stop.sh'));
  fs.writeFileSync(path.join(dirs.bin, 'node-bin.sh'), '#!/bin/bash\nprintf \'%s\\n\' "$BLOG_DEMO_TEST_NODE"\n', { mode: 0o755 });
  // The canonical dev cleanup is the port-based teardown under test: recorded, never executed.
  fs.writeFileSync(path.join(dirs.bin, 'ctm-dev-cleanup.js'),
    `require('node:fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');\n`);
  // sandbox.js --inspect is the identity verdict stop.sh reads (and refuses on when it fails).
  const inspect = JSON.stringify({
    runId: 'fixture-run',
    root,
    home: dirs.home,
    devDir: dirs.devDir,
    ports,
    launcher: { pid: GHOST_LAUNCHER_PID, verdict: launcherVerdict },
  });
  fs.writeFileSync(path.join(dirs.script, 'sandbox.js'), `process.stdout.write(${JSON.stringify(inspect)} + '\\n');\n`);

  fs.writeFileSync(path.join(dirs.stubs, 'ps'), [
    '#!/bin/bash',
    'pid=""',
    'while [[ $# -gt 0 ]]; do [[ "$1" == "-p" ]] && pid="$2"; shift; done',
    '[ -n "$pid" ] && [ -f "$BLOG_DEMO_TEST_PS_OUT/$pid" ] && cat "$BLOG_DEMO_TEST_PS_OUT/$pid"',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  // A listener is reported once per port: the teardown is expected to stop it, so a port with no
  // listener left at the readback is the honest "it exited" outcome. BLOG_DEMO_TEST_LSOF_PERSIST
  // models a process that ignores the signal instead.
  fs.writeFileSync(path.join(dirs.stubs, 'lsof'), [
    '#!/bin/bash',
    'port=""',
    'for a in "$@"; do case "$a" in -iTCP:*) port="${a#-iTCP:}";; esac; done',
    '[ -n "$port" ] || exit 0',
    '[ -f "$BLOG_DEMO_TEST_LSOF_OUT/$port" ] || exit 0',
    '[ -z "${BLOG_DEMO_TEST_LSOF_PERSIST:-}" ] && [ -f "$BLOG_DEMO_TEST_LSOF_SEEN/$port" ] && exit 0',
    ': > "$BLOG_DEMO_TEST_LSOF_SEEN/$port"',
    'cat "$BLOG_DEMO_TEST_LSOF_OUT/$port"',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(dirs.stubs, 'kill'), [
    '#!/bin/bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(kills)}`,
    'if [ "${1:-}" = "-0" ]; then',
    '  [ -n "${BLOG_DEMO_TEST_STILL_ALIVE:-}" ] && exit 0',
    '  exit 1',
    'fi',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  // Only the bounded waits' pacing: stop.sh decides on `kill -0`, and the test asserts that.
  fs.writeFileSync(path.join(dirs.stubs, 'sleep'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  // bash brings `kill` back as a builtin in every shell it starts, so a PATH stub is only used
  // when the shell that RUNS stop.sh has it disabled: BASH_ENV is that shell's startup file (an
  // `exec bash …` wrapper would not do, because the exec'd shell has the builtin again).
  fs.writeFileSync(path.join(world, 'bashenv'), 'enable -n kill\n');

  const env = {
    ...process.env,
    PATH: `${dirs.stubs}:${process.env.PATH}`,
    TMPDIR: dirs.tmp,
    BASH_ENV: path.join(world, 'bashenv'),
    BLOG_DEMO_TEST_NODE: process.execPath,
    BLOG_DEMO_TEST_PS_OUT: dirs.psOut,
    BLOG_DEMO_TEST_LSOF_OUT: dirs.lsofOut,
    BLOG_DEMO_TEST_LSOF_SEEN: dirs.lsofSeen,
  };
  if (stillAlive) env.BLOG_DEMO_TEST_STILL_ALIVE = '1';
  if (persistListener) env.BLOG_DEMO_TEST_LSOF_PERSIST = '1';

  return { world, root, dirs, ports, calls, kills, env };
}

function writeProcessCommand(world, pid, command) {
  fs.writeFileSync(path.join(world.dirs.psOut, String(pid)), `${command}\n`);
}

function writeListeners(world, listeners) {
  for (const [port, pids] of Object.entries(listeners)) {
    fs.writeFileSync(path.join(world.dirs.lsofOut, String(port)), `${pids.join('\n')}\n`);
  }
}

function readCallLog(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function runBlogDemoStop(world) {
  try {
    const out = S.execFileSync('bash', [path.join(world.dirs.script, 'stop.sh')], {
      cwd: world.root,
      env: world.env,
      encoding: 'utf8',
    });
    return { status: 0, out };
  } catch (err) {
    return { status: err.status ?? 1, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}
exports.copySyntheticSupport = copySyntheticSupport;
exports.configureFixtureGit = configureFixtureGit;
exports.writeFixtureGitignore = writeFixtureGitignore;
exports.writeWorkspaceManifests = writeWorkspaceManifests;
exports.linkDependencies = linkDependencies;
exports.makeGateFixture = makeGateFixture;
exports.selectedDiscovery = selectedDiscovery;
exports.writeSelectedSummary = writeSelectedSummary;
exports.commitChange = commitChange;
exports.makeForwardingGateFixture = makeForwardingGateFixture;
exports.writePhasesFile = writePhasesFile;
exports.shellQuote = shellQuote;
exports.runGate = runGate;
exports.assertSyntheticCoverage = assertSyntheticCoverage;
exports.cleanLockDir = cleanLockDir;
exports.readArgvCapture = readArgvCapture;
exports.writeFixtureFile = writeFixtureFile;
exports.writeSlowFixture = writeSlowFixture;
exports.portableGitStub = portableGitStub;
exports.makeBlogDemoStopWorld = makeBlogDemoStopWorld;
exports.writeProcessCommand = writeProcessCommand;
exports.writeListeners = writeListeners;
exports.readCallLog = readCallLog;
exports.runBlogDemoStop = runBlogDemoStop;
