'use strict';
// @test-inputs: ../tools/ ../tools/lib/
// makeFixture copies these source trees into its isolated repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { waitFor } = require('../tools/wait-for');
const { copyFixtureClosure, commitFixtureTree } = require('../tests/helpers/fixture-tree');
const { acquireStableTempRoot } = require('../tests/helpers/stable-temp-root');
const receiptApi = require('../tools/nightly-receipt');
const { inspectReleaseSource } = require('../tools/test-browser-release');
const { CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV } = require('../tools/test-broker-context');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation');
// The release's own browser-preflight seams: the fixture seeds the cache the preflight
// resolves through the SAME functions it uses, so the derivation cannot drift.
const browserReleaseCore = require('../tools/browser-release-core');
// The ONE dependency-tree list every gate materializer reads (tools/lib-tree-subs.sh reads it too).
const { TREE_SUBS } = require('../tools/deps-doctor');
// The repository's bin-directory NAME, from the resolver itself ('bin' here, 'tools' in the
// memda-oss export). Every fixture below lays out `<fixture>/<BIN>/...` and passes `${BIN}/...`
// paths, so the scripts it copies find their siblings in either layout.
const { binDirName } = require('../packages/shared/repo-root');
const BIN = binDirName(__dirname);

const REPO_ROOT = path.join(__dirname, '..');
const NIGHTLY_SOURCE = path.join(REPO_ROOT, BIN, 'nightly-gate.sh');
// The CTM and installer tree directories, derived exactly as tools/deps-doctor.js#TREE_SUBS derives
// them, from the layout table (tools/lib-repo-layout.js). A literal `'<project>', 'node_modules'` join is NOT safe to export: the export's
// path-literal rewrite folds a project's node_modules into the hoisted ROOT node_modules, so the
// fixture would seed `<root>/node_modules` and the controlled-full fixture's own root link would
// die EEXIST (an export-layout run).
const CTM_SUB = path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'packages', 'ctm'));
const INSTALLER_SUB = path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'packages', 'installer'));

// One install cache per dependency tree, with per-tree bytes: reading those bytes THROUGH the
// worktree path is what proves the link (or mirror) resolves to THIS checkout's install rather than
// to another tree's or to live source.
const DEPENDENCY_BYTES_REL = path.join('node_modules', '.fixture-dep-bytes.txt');

function dependencyBytes(sub) {
  return `dependency bytes for ${sub === '' ? '(root)' : sub} from the source install\n`;
}

// tools/deps-doctor.js's TREE_SUBS is the ONE dependency-tree list every gate materializer reads
// (tools/lib-tree-subs.sh). A detached worktree carries TRACKED files only, and
// materializeWorktreeDeps skips a tree whose DIRECTORY is absent -- correct for a tree that really
// is not there, and the reason a fixture tree that exists only as an untracked node_modules
// silently loses its link. Seed a tracked directory + package metadata for each tree, and an
// (untracked, ignored) install cache beside it.
// Two phases because makeFixture commits with ONE fast-import over the working directory
// (commitFixtureTree, which knows nothing of .gitignore): the package metadata must be in that
// commit, and the install must stay untracked, exactly as `git add -A` left it.
function seedDependencyPackages(root, subs) {
  for (const sub of subs) {
    const treeDir = path.join(root, sub);
    fs.mkdirSync(treeDir, { recursive: true });
    fs.writeFileSync(path.join(treeDir, 'package.json'),
      `${JSON.stringify({ name: sub === '' ? 'fixture-root' : sub.replace(/\//g, '-'), version: '0.0.0', private: true }, null, 2)}\n`);
  }
}

function seedDependencyInstalls(root, subs) {
  for (const sub of subs) {
    fs.mkdirSync(path.join(root, sub, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(root, sub, DEPENDENCY_BYTES_REL), dependencyBytes(sub));
  }
}

function git(root, args) {
  return execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', root, ...args], { encoding: 'utf8', env: sanitizedGitEnv() });
}

// The fseventsd-runaway recurrence contract:
// the fixture copies only what its nightly actually reads -- never all 1,032 files of tools/
// (one run of this file minted 131,414 unique temp paths, two thirds of fseventsd's table).
// `entries` are the Node programs tools/nightly-gate.sh runs: their relative-require closure
// follows ./ and ../ specifiers out of tools/ (reaching ../tools/lib/, e.g. classify-test-groups ->
// lint-mask), so no second hand-maintained file list is needed. `include` carries what is
// reached by shell or by shasum rather than by require: the sourced tree-subs list, and tools/lib.
//
// Keep this list equal to `grep -nE 'node .*\.js' tools/nightly-gate.sh`. A program added to the
// nightly but left out here is a MODULE_NOT_FOUND in the owned worktree, and the ones the verdict
// reads (tools/bounded.js feeds RENDER_STATUS) turn the fixture's controlled night into a FAIL:
//   - tools/bounded.js          -- the rendering inventory's deadline wrapper (fatal: RENDER_STATUS)
//   - the export tool           -- the advisory export parity phase
//   - tools/test-cache-retention.js -- the trailing retention sweep (non-fatal)
const FIXTURE_TREE_ENTRIES = [
  `${BIN}/bounded.js`,
  `${BIN}/browser-release-core.js`,
  `${BIN}/deps-doctor.js`,
  `${BIN}/flaky-ledger-lib.js`,
  `${BIN}/flaky-report.js`,
  `${BIN}/nightly-receipt.js`,
  `${BIN}/export.js`,
  `${BIN}/test-browser-release.js`,
  `${BIN}/test-cache-retention.js`,
  `${BIN}/test-result-cache.js`,
  `${BIN}/wait-for.js`,
  `${BIN}/with-test-slots.js`,
];
// `tools/lib/` is a repo-root sibling of `tools/` in tools, but the export nests it one level deeper,
// under the renamed bin dir (`tools/lib/` -- routing.json pathMap `tools/lib/` -> `tools/lib/`), so it
// is not a sibling of `${BIN}` there the way it is here. Probe both candidates, same shape as
// `binDirName`/`resolveBinDir` above: the tools spelling wins when both exist (it never does).
const LIB_DIR_CANDIDATES = ['lib', path.posix.join(BIN, 'lib')];
const LIB_REL = LIB_DIR_CANDIDATES.find((candidate) => fs.existsSync(path.join(REPO_ROOT, candidate)));
if (!LIB_REL) throw new Error(`LIB_DIR_NOT_FOUND: tried ${LIB_DIR_CANDIDATES.map((c) => path.join(REPO_ROOT, c)).join(', ')}`);
const FIXTURE_TREE_INCLUDE = [`${BIN}/lib-tree-subs.sh`, LIB_REL];

// The release preflight (tools/browser-release-core.js#browserPreflight) resolves the ONE browser
// the pinned Playwright launches from the installed playwright-core's own browsers.json, then checks
// its build directory under the cache Playwright itself resolves (PLAYWRIGHT_BROWSERS_PATH, else
// HOME/.cache/ms-playwright) BEFORE any bin runs. A missing cache is an ENVIRONMENT fault (exit 3,
// no artifact root), which the nightly's render loop reads as "never admitted" and re-requests every
// CTM_NIGHTLY_RENDER_ADMISSION_PAUSE_MS until the render deadline -- see tools/nightly-gate.sh
// ~line 600-652 and tools/browser-release-core.js#releaseResumeDecision. The fixture's HOME is a
// fresh directory, so a controlled full run aborts with `chromium-headless-shell is not installed`
// on every attempt. Seed the build directory the preflight names,
// deriving name/revision the SAME way it does (the resolved playwright-core browsers.json, never a
// hard-coded revision) and an executable basename it accepts (playwright-core EXECUTABLE_PATHS).
// `env` is the exact environment the controlled nightly runs under, so the cache path is the one the
// release resolves (`XDG_CACHE_HOME` is pinned there, which is what playwrightRegistryDirectory reads).
function seedPlaywrightBrowserCache(root, env) {
  const coreDir = path.dirname(require.resolve('playwright-core/package.json', { paths: [path.join(root, CTM_SUB)] }));
  const descriptors = JSON.parse(fs.readFileSync(path.join(coreDir, 'browsers.json'), 'utf8')).browsers;
  const cacheDirectory = browserReleaseCore.playwrightRegistryDirectory({ env });
  if (!cacheDirectory) return null; // PLAYWRIGHT_BROWSERS_PATH=0 (in-package browsers): the preflight reports checked:false and never blocks.
  const browser = browserReleaseCore.selectRequiredBrowser(descriptors, cacheDirectory);
  if (!browser) return null; // the pin names no required browser: the preflight reports checked:false and never blocks.
  const executableName = process.platform === 'win32' ? 'chrome-headless-shell.exe'
    : process.platform === 'darwin' ? 'chrome-headless-shell' : 'headless_shell';
  fs.mkdirSync(browser.directory, { recursive: true });
  fs.writeFileSync(path.join(browser.directory, executableName), '#!/bin/sh\nexit 0\n',
    process.platform === 'win32' ? undefined : { mode: 0o755 });
  return browser.directory;
}

// `allDependencyTrees` also seeds the ROOT tree's install (this checkout's own node_modules), so a
// scenario can prove EVERY TREE_SUBS entry, root included. It is opt-in because
// makeControlledFullFixture links this checkout's real node_modules at the root itself.
function makeFixture(t, { allDependencyTrees = false } = {}) {
  const dependencySubs = allDependencyTrees ? TREE_SUBS : TREE_SUBS.filter((sub) => sub !== '');
  // REUSED root name (stable-temp-root.js), not one fresh mkdtemp name per fixture: with
  // 17 fixtures per run an extra random prefix is 17x the distinct paths for the same bytes.
  const { root, release } = acquireStableTempRoot('nightly-worktree-lifecycle');
  t.after(() => release());
  copyFixtureClosure({ sourceRoot: REPO_ROOT, destRoot: root, entries: FIXTURE_TREE_ENTRIES, include: FIXTURE_TREE_INCLUDE });
  // The fixture's browser release reads a FIXED NORMAL kernel memory-pressure level. The real CLI waits up to
  // 20 min per bin for the host's kern.memorystatus level to read NORMAL; the host's memory
  // pressure is not under test here, and on a pressured host (level 2) that wait outlived the 300 s file budget
  // (killed after 300000ms inside the nightly's browser phase). Everything else is real.
  const releaseCli = path.join(root, binDirName(__dirname), 'test-browser-release.js');
  const releaseSource = fs.readFileSync(releaseCli, 'utf8');
  assert.equal(releaseSource.split('{ ...options, readPressure: readMemoryPressureLevel }').length, 2, 'the release CLI wires its kernel pressure reader in exactly one place');
  fs.writeFileSync(releaseCli, releaseSource.replace('{ ...options, readPressure: readMemoryPressureLevel }', '{ ...options, readPressure: () => 1 }'));
  fs.mkdirSync(path.join(root, 'packages', 'ctm', 'tests', 'rendering'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'ctm', 'tests', 'rendering', 'playwright.config.js'), 'module.exports = {};\n');
  // Every tree tools/deps-doctor.js checks needs its directory and package metadata TRACKED: the
  // nightly's worktree carries tracked files only, so an untracked tree is invisible there and its
  // install is never linked. The installs themselves are written after the commit below.
  seedDependencyPackages(root, dependencySubs);
  const home = path.join(root, 'home'); fs.mkdirSync(path.join(home, '.cache'), { recursive: true, mode: 0o700 });
  const nightlySourceBytes = fs.readFileSync(NIGHTLY_SOURCE);
  fs.writeFileSync(path.join(root, BIN, 'nightly-gate.sh'), nightlySourceBytes);
  fs.chmodSync(path.join(root, BIN, 'nightly-gate.sh'), 0o755);
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), `#!/bin/bash
set -eu
branch="$(git symbolic-ref -q HEAD || true)"; [ -n "$branch" ] || branch=DETACHED
printf '%s\\t%s\\t%s\\t%s\\n' "$PWD" "$(git rev-parse HEAD)" "$branch" "$( [ -L "$PWD/${INSTALLER_SUB}/node_modules" ] && echo linked || echo absent )" >> "$NIGHTLY_OBSERVATIONS"
# Dependency-link observation for EVERY tree tools/deps-doctor.js checks, resolved through the real
# caller list (tools/lib-tree-subs.sh reads TREE_SUBS). The nightly removes its worktree before the
# caller can look at it, so the run carries its own evidence: per tree, whether node_modules is a
# link or a mirror, and the sha256 of the dependency bytes read through the worktree path and
# through the source install.
if [ -n "\${NIGHTLY_DEP_TREES:-}" ] && . "$PWD/${BIN}/lib-tree-subs.sh" && ctm_load_tree_subs "$PWD"; then
  node -e '
  const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
  const [worktree, source, out, ...subs] = process.argv.slice(1);
  const sha = (file) => { try { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch (error) { return null; } };
  for (const sub of subs) {
    const dst = path.join(worktree, sub, "node_modules"), src = path.join(source, sub, "node_modules");
    let stat = null; try { stat = fs.lstatSync(dst); } catch (error) { stat = null; }
    let mode = "absent", target = null;
    if (stat && stat.isSymbolicLink()) { mode = "link"; target = fs.readlinkSync(dst); }
    else if (stat && stat.isDirectory()) { mode = "mirror"; target = dst; }
    fs.appendFileSync(out, JSON.stringify({ worktree: worktree, sub: sub || ".", mode: mode, target: target, srcSha: sha(path.join(src, ".fixture-dep-bytes.txt")), dstSha: sha(path.join(dst, ".fixture-dep-bytes.txt")) }) + "\\n");
  }
  ' "$PWD" "$CTM_FIXTURE_SOURCE_ROOT" "$NIGHTLY_DEP_TREES" "\${CTM_TREE_SUBS[@]}"
fi
echo "[test-gate] VERDICT: PASS"
`);
  fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'tracked baseline\n');
  // node_modules must be ignored by the fixture itself: the host may or may not
  // ignore the real directory (core.excludesFile), and the nightly symlinks
  // node_modules into its worktree, where only a tracked ignore rule without a
  // trailing slash matches the symlink.
  fs.writeFileSync(path.join(root, '.gitignore'), '.worktrees/\nhome/\n.test-output/\nnode_modules\n');
  git(root, ['init', '--quiet', '-b', 'main']);
  git(root, ['config', 'user.email', 'nightly-test@example.invalid']);
  git(root, ['config', 'user.name', 'nightly-test']);
  // One `git fast-import` over the working tree (34 .git entries), not
  // `git add -A` + `git commit` (a loose object per blob). Written BEFORE the node_modules
  // installs below because commitFixtureTree describes the working directory and knows
  // nothing of .gitignore: these trees must stay UNTRACKED, exactly as `git add -A` left
  // them, or the nightly's `[ ! -e "$DST" ]` link guard would find them already checked out
  // and the pinned-worktree observation would read 'absent' instead of 'linked'.
  commitFixtureTree(root, { message: 'fixture' });
  fs.mkdirSync(path.join(root, CTM_SUB, 'node_modules', 'playwright'), { recursive: true });
  // create-memda is one of the trees tools/deps-doctor.js checks (TREE_SUBS), and
  // main later gave it real dependencies. It must be linked into the
  // nightly worktree exactly like the other trees, so the fixture installs one
  // here and the controlled gate observes the link (see the pinned-worktree test).
  fs.mkdirSync(path.join(root, INSTALLER_SUB, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, INSTALLER_SUB, 'node_modules', '.package-lock.json'), '{}\n');
  fs.writeFileSync(path.join(root, CTM_SUB, 'node_modules', 'playwright', 'package.json'), JSON.stringify({ name: 'playwright', version: '1.0.0', bin: 'cli.js' }));
  fs.writeFileSync(path.join(root, CTM_SUB, 'node_modules', 'playwright', 'cli.js'), '// controlled metadata\n');
  seedDependencyInstalls(root, dependencySubs);

  const dedicated = path.join(root, '.worktrees', 'nightly-gate');
  fs.mkdirSync(path.dirname(dedicated), { recursive: true });
  git(root, ['worktree', 'add', '--detach', dedicated, 'HEAD']);
  fs.writeFileSync(path.join(dedicated, 'staged.txt'), 'staged baseline\n');
  git(dedicated, ['add', 'staged.txt']);
  git(dedicated, ['commit', '--quiet', '-m', 'staged baseline']);
  fs.writeFileSync(path.join(dedicated, 'staged.txt'), 'staged sentinel\n');
  git(dedicated, ['add', 'staged.txt']);
  fs.writeFileSync(path.join(dedicated, 'tracked.txt'), 'tracked unstaged sentinel\n');
  fs.writeFileSync(path.join(dedicated, 'untracked.txt'), 'untracked sentinel\n');
  return {
    root,
    home,
    dedicated,
    mainOid: git(root, ['rev-parse', 'refs/heads/main^{commit}']).trim(),
    stagedTree: git(dedicated, ['write-tree']).trim(),
    nightlySourceBytes,
  };
}

function runNightly(root, observations, extraEnv = {}) {
  return spawnSync('bash', [path.join(root, BIN, 'nightly-gate.sh')], {
    cwd: root,
    encoding: 'utf8',
    env: sanitizedGitEnv({
      ...process.env, HOME: path.join(root, 'home'), CTM_NIGHTLY_TIER: 'fast',
      NIGHTLY_OBSERVATIONS: observations,
      // The controlled gate records every dependency tree's link/mirror here (see the stub above).
      NIGHTLY_DEP_TREES: path.join(root, 'deps-observed.jsonl'),
      CTM_FIXTURE_SOURCE_ROOT: root,
      ...extraEnv,
    }),
  });
}
function readExternalReceipt(root) {
  const paths = receiptApi.resolveNightlyPaths({ repoRoot: root, env: { HOME: path.join(root, 'home') } });
  const pointer = JSON.parse(fs.readFileSync(paths.lastRunPath, 'utf8'));
  const bytes = fs.readFileSync(path.join(paths.receiptsDir, pointer.receipt));
  const hash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  assert.equal(pointer.receiptSha256, hash);
  return JSON.parse(bytes.toString('utf8'));
}

function makeControlledFullFixture(t, gateSource) {
  const { root, home, dedicated, stagedTree } = makeFixture(t);
  const output = path.join(root, '.test-output'); fs.mkdirSync(output);
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  const acornPackage = require.resolve('acorn/package.json', { paths: [path.join(REPO_ROOT, 'packages/ctm')] });
  fs.symlinkSync(path.dirname(acornPackage), path.join(root, CTM_SUB, 'node_modules', 'acorn'), 'dir');
  const rendering = path.join(root, 'packages', 'ctm', 'tests', 'rendering');
  for (const file of ['helpers/release-run-preload.js', 'helpers/release-completion-reporter.js', 'helpers/run-watchdog.js', 'render-suite-budget.js']) {
    const target = path.join(rendering, file); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'packages', 'ctm', 'tests', 'rendering', file), target);
  }
  // The release resolves its Playwright CLI through tools/test-browser-release.js#resolvePlaywrightMetadataPath,
  // which prefers `@playwright/test` -- the package the render specs `require`, i.e. the runtime a
  // collection verdict describes -- and only falls back to `playwright`. packages/ctm declares
  // @playwright/test and this fixture links the checkout's install at the fixture root, so the REAL
  // @playwright/test would resolve from `<fixture>/packages/ctm` unless the fixture stubs it too; a
  // stub under `playwright/` alone is never reached (observed: the release ran the real CLI and its
  // discovery produced an empty inventory). Stub BOTH package names so the controlled CLI is the one
  // the release runs under either resolution branch.
  const controlledCli = `
const fs = require('node:fs'), path = require('node:path');
const testRoot = path.join(process.cwd(), 'tests', 'rendering');
const report = { config: { rootDir: testRoot }, errors: [], suites: [{ specs: [{
  id: 'controlled-case', file: 'controlled.spec.js', title: 'controlled case', line: 1, column: 1,
  tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [{ status: 'passed', retry: 0, errors: [] }] }]
}], suites: [] }] };
fs.appendFileSync(process.env.CONTROLLED_BROWSER_CALLS, JSON.stringify({ list: process.argv.includes('--list') }) + '\\n');
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(report));
if (!process.argv.includes('--list')) {
  const { ReleaseCompletionReporter } = require(path.join(testRoot, 'helpers', 'release-completion-reporter.js'));
  const context = JSON.parse(process.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT);
  const item = { id: 'controlled-case', parent: { project: () => ({ name: 'full' }) } };
  const reporter = new ReleaseCompletionReporter(context);
  reporter.onBegin({ rootDir: testRoot }, { allTests: () => [item] });
  reporter.onTestEnd(item, { status: 'passed', retry: 0 });
  reporter.onEnd({ status: 'passed' }); reporter.onExit();
}
`;
  for (const name of ['playwright', '@playwright/test']) {
    const pkgDir = path.join(root, CTM_SUB, 'node_modules', ...name.split('/'));
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', bin: 'cli.js' }));
    fs.writeFileSync(path.join(pkgDir, 'cli.js'), controlledCli);
  }
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), gateSource || `#!/bin/bash
set -eu
node -e 'require("node:fs").writeFileSync(process.env.CONTROLLED_GATE_FLAGS, JSON.stringify({args:process.argv.slice(1),renderOwned:process.env.CTM_NIGHTLY_RENDER_OWNED,ctmRelease:process.env.CTM_TEST_RELEASE_MODE,memdaRelease:process.env.MEMDA_TEST_RELEASE_MODE,ctmAttempts:process.env.CTM_TEST_RERUN_FAILED_ONCE,memdaAttempts:process.env.MEMDA_TEST_FILE_ATTEMPTS}))' -- "$@"
echo '[test-gate] VERDICT: PASS'
`);
  git(root, ['add', `${BIN}/test-gate.sh`, CTM_SUB]);
  git(root, ['commit', '--quiet', '-m', 'controlled full producer']);
  assert.equal(git(root, ['status', '--porcelain=v1']).trim(), '', 'controlled source setup must be clean before inspection');
  const source = inspectReleaseSource({ repoRoot: root });
  const beforeDedicated = git(dedicated, ['status', '--porcelain=v1']);
  const flags = path.join(output, 'flags.json'), calls = path.join(output, 'browser.jsonl');
  // A controlled render is expected to COMPLETE, never to cooperatively yield or to be re-admitted.
  // Pin XDG_CACHE_HOME into the fixture HOME so the release's browser cache is the directory this
  // fixture seeds (and not an ambient XDG_CACHE_HOME from the outer environment), and bound the
  // render loop so a FUTURE environment drift fails the test in seconds rather than looping on the
  // nightly's 60 s admission pause until its render deadline (a past run was seen to loop for hours).
  const env = sanitizedGitEnv({ ...process.env, HOME: home, CTM_NIGHTLY_TIER: 'full',
    XDG_CACHE_HOME: path.join(home, '.cache'),
    CTM_NIGHTLY_RENDER_ATTEMPTS: '3', CTM_NIGHTLY_RENDER_ADMISSION_PAUSE_MS: '250',
    CONTROLLED_GATE_FLAGS: flags, CONTROLLED_BROWSER_CALLS: calls, [DIR_ENV]: path.join(output, 'broker') });
  // The controlled invocation owns a private broker world, not the outer test's reservation.
  for (const key of [CONTEXT_ENV, PROTOCOL_ENV, DESCRIPTOR_ENV]) delete env[key];
  // The release resolves its browser relative to this project root, exactly as inspectReleaseSource
  // does (the CTM package dir under the fixture repo root). Seed after the fixture's node_modules
  // links exist so playwright-core resolves through THIS fixture install, not the host.
  seedPlaywrightBrowserCache(root, env);
  return { root, home, dedicated, stagedTree, output, source, beforeDedicated, flags, calls, env };
}

test('controlled full producer uses real operator evidence and exact pinned tree with uncached release flags', (t) => {
  const { root, home, dedicated, stagedTree, source, beforeDedicated, flags, calls, env } = makeControlledFullFixture(t);
  const result = spawnSync('bash', [path.join(root, BIN, 'nightly-gate.sh')], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const recorded = JSON.parse(fs.readFileSync(flags, 'utf8'));
  // before: assert.deepEqual(recorded.args, ['--full', '--no-cache']);
  // The nightly commit-gate superset: the nightly now
  // resolves the range base its gate judges and hands it over. This fixture carries no
  // refs/landing/validated/main and no prior receipt, so the third candidate -- the pinned tip's
  // parent -- is the one that resolves, and the pin has to carry it.
  assert.deepEqual(recorded.args, ['--full', '--plan-base', git(root, ['rev-parse', 'refs/heads/main^{commit}~1']).trim(), '--no-cache']);
  assert.deepEqual([recorded.renderOwned, recorded.ctmRelease, recorded.memdaRelease, recorded.ctmAttempts, recorded.memdaAttempts], ['1', '1', '1', '0', '1']);
  const browserCalls = fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(browserCalls.map(item => item.list), [true, true, false]);
  const receipt = readExternalReceipt(root);
  assert.equal(receipt.verdict, 'PASS'); assert.equal(receipt.tier, 'full');
  assert.equal(receipt.headOid, source.headOid); assert.equal(receipt.sourceTree, source.sourceTree);
  assert.notEqual(receipt.headOid, receipt.sourceTree);
  const [nodePhase, renderPhase] = receipt.phases;
  assert.ok(nodePhase.finishedAtMs <= renderPhase.startedAtMs);
  const paths = receiptApi.resolveNightlyPaths({ repoRoot: root, env: { HOME: home } });
  const qualified = receiptApi.validateNightlyReceipt({ paths, expectedHeadOid: source.headOid,
    expectedSourceTree: source.sourceTree, expectedToolchain: source });
  assert.equal(qualified.ok, true, qualified.errors.join('; '));
  assert.equal(git(dedicated, ['status', '--porcelain=v1']), beforeDedicated);
  assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree);
  assert.doesNotMatch(git(root, ['worktree', 'list', '--porcelain']), /nightly-gate\.[A-Za-z0-9]+/);
});

test('full producer rejects zero exit without the exact terminal Node PASS', (t) => {
  for (const lines of [
    '[test-gate] VERDICT: PASS\n[test-gate] VERDICT:FAIL',
    '[test-gate] VERDICT: PASS\n[test-gate] VERDICT: FAIL',
    '[test-gate] VERDICT: PASS\n[test-gate] VERDICT: INCONCLUSIVE',
    'ordinary diagnostic without verdict',
    '[test-gate] VERDICT: PASS-ish',
  ]) {
    const { root, dedicated, stagedTree, env } = makeControlledFullFixture(t,
      `#!/bin/bash\nprintf '%s\\n' '${lines}'\nexit 0\n`);
    const result = spawnSync('bash', [path.join(root, BIN, 'nightly-gate.sh')], { cwd: root, env, encoding: 'utf8' });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
    const receipt = readExternalReceipt(root);
    assert.equal(receipt.verdict, 'FAIL');
    assert.ok(receipt.failures.includes('node-terminal-pass-missing'));
    assert.equal(receipt.phases.find(row => row.name === 'node').verdict, 'FAIL');
    assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree);
  }
});

test('full producer accepts final exact Node PASS followed by ordinary diagnostics', (t) => {
  const { root, home, source, env } = makeControlledFullFixture(t,
    '#!/bin/bash\necho "[test-gate] VERDICT: INCONCLUSIVE"\necho "[test-gate] VERDICT: PASS"\necho "ordinary trailing diagnostic"\nexit 0\n');
  const result = spawnSync('bash', [path.join(root, BIN, 'nightly-gate.sh')], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readExternalReceipt(root).verdict, 'PASS');
  const paths = receiptApi.resolveNightlyPaths({ repoRoot: root, env: { HOME: home } });
  const qualified = receiptApi.validateNightlyReceipt({ paths, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: source });
  assert.equal(qualified.ok, true, qualified.errors.join('; '));
});

test('producer records a tee write failure instead of trusting its successful child', (t) => {
  const { root, dedicated, stagedTree } = makeFixture(t);
  const fakebin = path.join(root, 'fakebin'); fs.mkdirSync(fakebin);
  const realTee = execFileSync('which', ['tee'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(fakebin, 'tee'), '#!/bin/bash\n"$REAL_TEE" "$@"\nexit 1\n', { mode: 0o755 });
  const result = runNightly(root, path.join(root, 'observations.txt'), {
    PATH: fakebin + ':' + process.env.PATH, REAL_TEE: realTee,
  });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
  const receipt = readExternalReceipt(root);
  assert.equal(receipt.verdict, 'FAIL'); assert.ok(receipt.failures.includes('node-log-write'));
  assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree);
});

test('producer rejects dirty after-source even when the controlled gate exits successfully', (t) => {
  const { root, dedicated, stagedTree } = makeFixture(t);
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), '#!/bin/bash\necho changed >> tracked.txt\necho "[test-gate] VERDICT: PASS"\n');
  git(root, ['add', `${BIN}/test-gate.sh`]); git(root, ['commit', '--quiet', '-m', 'controlled source mutation']);
  const result = runNightly(root, path.join(root, 'observations.txt'));
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
  const receipt = readExternalReceipt(root);
  assert.equal(receipt.verdict, 'FAIL'); assert.ok(receipt.failures.includes('source-after-inspection'));
  assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree);
});

test('a same-source new qualification replaces prior valid PASS with a blocker before interruption', async (t) => {
  const { root, home, output, source, env } = makeControlledFullFixture(t, `#!/bin/bash
if [ "\${CONTROLLED_HOLD:-}" = 1 ]; then
  node -e 'const fs=require("node:fs"); const {waitFor}=require("./${BIN}/wait-for"); fs.writeFileSync(process.env.CONTROLLED_READY,process.cwd()); waitFor(()=>fs.existsSync(process.env.CONTROLLED_RELEASE),{timeoutMs:10000,label:"controlled release"}).then(()=>fs.writeFileSync(process.env.CONTROLLED_DONE,"done"));'
fi
echo '[test-gate] VERDICT: PASS'
`);
  const first = spawnSync('bash', [path.join(root, BIN, 'nightly-gate.sh')], { cwd: root, env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const paths = receiptApi.resolveNightlyPaths({ repoRoot: root, env: { HOME: home } });
  const previousPointer = JSON.parse(fs.readFileSync(paths.lastRunPath));
  const previousPath = path.join(paths.receiptsDir, previousPointer.receipt);
  const previousBytes = fs.readFileSync(previousPath);
  assert.equal(receiptApi.validateNightlyReceipt({ paths, expectedHeadOid: source.headOid,
    expectedSourceTree: source.sourceTree, expectedToolchain: source }).ok, true);
  const ready = path.join(output, 'ready'), release = path.join(output, 'release'), done = path.join(output, 'done');
  const child = require('node:child_process').spawn('bash', [path.join(root, BIN, 'nightly-gate.sh')], {
    cwd: root, env: { ...env, CONTROLLED_HOLD: '1', CONTROLLED_READY: ready, CONTROLLED_RELEASE: release, CONTROLLED_DONE: done },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const ownedWt = await waitFor(() => fs.existsSync(ready) && fs.readFileSync(ready, 'utf8'), { label: 'pending qualification ready' });
    const pending = readExternalReceipt(root);
    assert.equal(pending.headOid, source.headOid); assert.equal(pending.verdict, 'INCONCLUSIVE');
    assert.ok(pending.failures.includes('qualification-in-progress'));
    assert.equal(receiptApi.validateNightlyReceipt({ paths, expectedHeadOid: source.headOid,
      expectedSourceTree: source.sourceTree, expectedToolchain: source }).ok, false);
    child.kill('SIGTERM'); await exited;
    assert.ok(fs.existsSync(ownedWt)); assert.equal(fs.existsSync(done), false);
  } finally { fs.writeFileSync(release, 'release'); await closed; }
  assert.match(stderr, /phase still active; preserving owned worktree/);
  assert.doesNotMatch(stdout, /\[nightly-gate\] VERDICT: PASS/);
  assert.equal(readExternalReceipt(root).verdict, 'INCONCLUSIVE');
  assert.deepEqual(fs.readFileSync(previousPath), previousBytes, 'previous immutable evidence is not rewritten');
});

test('nightly runs in fresh pinned worktrees without changing an existing dirty dedicated worktree', (t) => {
  const { root, dedicated, mainOid, stagedTree, nightlySourceBytes } = makeFixture(t, { allDependencyTrees: true });
  const observations = path.join(root, 'observations.txt');
  const depRecords = path.join(root, 'deps-observed.jsonl');
  const before = git(dedicated, ['status', '--porcelain=v1']);
    const first = runNightly(root, observations);
    const second = runNightly(root, observations);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.equal(git(dedicated, ['status', '--porcelain=v1']), before);
    assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree);
    assert.equal(fs.readFileSync(path.join(dedicated, 'staged.txt'), 'utf8'), 'staged sentinel\n');
    assert.equal(fs.readFileSync(path.join(dedicated, 'tracked.txt'), 'utf8'), 'tracked unstaged sentinel\n');
    assert.equal(fs.readFileSync(path.join(dedicated, 'untracked.txt'), 'utf8'), 'untracked sentinel\n');
    const runs = fs.readFileSync(observations, 'utf8').trim().split('\n').map((line) => line.split('\t'));
    assert.equal(runs.length, 2);
    assert.notEqual(runs[0][0], runs[1][0]);
    for (const [cwd, oid, branch, createMemdaLink] of runs) {
      assert.notEqual(cwd, dedicated);
      assert.equal(oid, mainOid);
      assert.equal(branch, 'DETACHED');
      assert.equal(createMemdaLink, 'linked', `nightly worktree ${cwd} must link every deps-doctor tree's node_modules`);
    }
    // The gate's own observation of EVERY tree tools/deps-doctor.js checks -- the executable form of
    // "every dependency-link loop covers every deps-doctor tree": a caller that drops a tree from
    // its loop shows up here as `absent`, and a caller that links the wrong install as a byte
    // mismatch, with no regex over the caller's spelling involved.
    const records = fs.readFileSync(depRecords, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const expectedSubs = TREE_SUBS.map((sub) => sub || '.').sort();
    assert.equal(records.length, runs.length * TREE_SUBS.length,
      'every nightly run must record one dependency-tree observation per TREE_SUBS entry');
    for (const [cwd] of runs) {
      const forRun = records.filter((record) => record.worktree === cwd);
      assert.deepEqual(forRun.map((record) => record.sub).sort(), expectedSubs,
        `nightly worktree ${cwd} must cover every deps-doctor tree`);
      for (const record of forRun) {
        const sub = record.sub === '.' ? '' : record.sub;
        const install = path.join(root, sub, 'node_modules');
        const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, sub, DEPENDENCY_BYTES_REL))).digest('hex');
        assert.equal(record.mode, 'link', `${cwd}: ${record.sub} node_modules must be a link, saw ${record.mode}`);
        assert.equal(fs.realpathSync(record.target), fs.realpathSync(install),
          `${cwd}: ${record.sub} must resolve to THIS checkout's install`);
        assert.equal(record.srcSha, sha, `${cwd}: ${record.sub} source install bytes changed`);
        assert.equal(record.dstSha, sha, `${cwd}: ${record.sub} dependency bytes must be read THROUGH the worktree link`);
      }
    }
    const worktrees = git(root, ['worktree', 'list', '--porcelain']);
    assert.ok(worktrees.includes(`worktree ${fs.realpathSync(dedicated)}`));
    assert.doesNotMatch(worktrees, /nightly-gate\.[A-Za-z0-9]+/);
    assert.deepEqual(fs.readFileSync(path.join(root, BIN, 'nightly-gate.sh')), nightlySourceBytes);
    assert.doesNotMatch(nightlySourceBytes.toString('utf8'), /git -C "\$WT_DIR" (?:reset|clean)/);
    assert.equal(fs.existsSync(path.join(root, 'packages', 'ctm', 'tests', '.nightly', 'last-run.json')), false,
      'nightly evidence must remain in the external receipt store');
});

test('nightly records cleanup failure before its verdict and preserves only that owned worktree', (t) => {
  const { root, dedicated } = makeFixture(t);
  const observations = path.join(root, 'observations.txt');
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin);
  const attempts = path.join(root, 'remove-attempts');
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/bash
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "remove" ]; then
  count=0; [ -r "$REMOVE_ATTEMPTS" ] && count=$(cat "$REMOVE_ATTEMPTS"); count=$((count + 1)); echo "$count" > "$REMOVE_ATTEMPTS"
  [ "$count" -eq 1 ] && exit 1
fi
exec "$REAL_GIT" "$@"
`);
  fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
  const result = runNightly(root, observations, {
      PATH: `${fakeBin}:${process.env.PATH}`,
      REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8', env: sanitizedGitEnv() }).trim(),
      REMOVE_ATTEMPTS: attempts,
    });
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
    const receipt = readExternalReceipt(root);
    assert.equal(receipt.verdict, 'FAIL');
    assert.ok(receipt.failures.includes('worktree-cleanup'));
    const match = result.stderr.match(/owned worktree cleanup failed: (.+)/);
    assert.ok(match, result.stderr);
    assert.ok(fs.existsSync(match[1]));
    assert.equal(fs.readFileSync(attempts, 'utf8').trim(), '1');
    assert.ok(fs.existsSync(path.join(dedicated, 'staged.txt')));
    assert.match(git(root, ['worktree', 'list', '--porcelain']), /nightly-gate\.[A-Za-z0-9]+/);
});

test('nightly treats cleanup failure as FAIL when the gate is otherwise inconclusive', (t) => {
  const { root } = makeFixture(t);
  const observations = path.join(root, 'observations.txt');
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/bash
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "remove" ]; then exit 1; fi
exec "$REAL_GIT" "$@"
`);
  fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), '#!/bin/bash\nexit 3\n');
    fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755);
    git(root, ['add', `${BIN}/test-gate.sh`]);
    git(root, ['commit', '--quiet', '-m', 'controlled inconclusive']);
    const result = runNightly(root, observations, {
      PATH: `${fakeBin}:${process.env.PATH}`,
      REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8', env: sanitizedGitEnv() }).trim(),
    });
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const receipt = readExternalReceipt(root);
    assert.equal(receipt.verdict, 'FAIL');
    assert.ok(receipt.failures.includes('worktree-cleanup'));
});

test('nightly failure writes a FAIL receipt and removes only its created worktree', (t) => {
  const { root, dedicated } = makeFixture(t);
  const observations = path.join(root, 'observations.txt');
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), '#!/bin/bash\necho "[test-gate] FAIL  controlled (exit 1)"\nexit 1\n');
    fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755);
    git(root, ['add', `${BIN}/test-gate.sh`]);
    git(root, ['commit', '--quiet', '-m', 'controlled failure']);
    const result = runNightly(root, observations);
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const receipt = readExternalReceipt(root);
    assert.equal(receipt.verdict, 'FAIL');
    assert.ok(receipt.failures.includes('controlled'));
    assert.ok(fs.existsSync(path.join(dedicated, 'staged.txt')));
    assert.doesNotMatch(git(root, ['worktree', 'list', '--porcelain']), /nightly-gate\.[A-Za-z0-9]+/);
});

test('nightly preserves a nonempty partial add path and fabricates no PASS receipt', (t) => {
  const { root } = makeFixture(t);
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/bash
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "add" ]; then mkdir -p "$6/partial"; exit 1; fi
exec "$REAL_GIT" "$@"
`);
  fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
  const result = runNightly(root, path.join(root, 'observations.txt'), {
    PATH: `${fakeBin}:${process.env.PATH}`,
    REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8', env: sanitizedGitEnv() }).trim(),
  });
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
  const match = result.stderr.match(/uncreated nightly worktree path is nonempty; preserving: (.+)/);
  assert.ok(match, result.stderr);
  assert.ok(fs.existsSync(path.join(match[1], 'partial')));
  assert.ok(!fs.existsSync(path.join(root, 'packages', 'ctm', 'tests', '.nightly', 'last-run.json')));
});

test('nightly removes only an empty failed-add allocation and preserves the dedicated worktree', (t) => {
  const { root, dedicated, stagedTree } = makeFixture(t);
  const before = git(dedicated, ['status', '--porcelain=v1']);
  const fakeBin = path.join(root, 'fake-bin');
  const addPath = path.join(root, 'add-path');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/bash
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "add" ]; then echo "$6" > "$ADD_PATH"; mkdir -p "$6"; exit 1; fi
exec "$REAL_GIT" "$@"
`);
  fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
  const result = runNightly(root, path.join(root, 'observations.txt'), {
    PATH: `${fakeBin}:${process.env.PATH}`,
    REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8', env: sanitizedGitEnv() }).trim(),
    ADD_PATH: addPath,
  });
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
  assert.ok(!fs.existsSync(fs.readFileSync(addPath, 'utf8').trim()));
  assert.ok(!fs.existsSync(path.join(root, 'packages', 'ctm', 'tests', '.nightly', 'last-run.json')));
  assert.equal(git(dedicated, ['status', '--porcelain=v1']), before);
  assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree);
  assert.equal(fs.readFileSync(path.join(dedicated, 'tracked.txt'), 'utf8'), 'tracked unstaged sentinel\n');
  assert.equal(fs.readFileSync(path.join(dedicated, 'untracked.txt'), 'utf8'), 'untracked sentinel\n');
});

test('nightly keeps the resolved main OID when main moves before worktree creation', (t) => {
  const { root, mainOid } = makeFixture(t);
  const movedOid = git(root, ['commit-tree', `${mainOid}^{tree}`, '-p', mainOid, '-m', 'moved main']).trim();
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/bash
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "add" ]; then "$REAL_GIT" -C "$2" update-ref refs/heads/main "$MOVED_TIP"; fi
exec "$REAL_GIT" "$@"
`);
  fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
  const observations = path.join(root, 'observations.txt');
  const result = runNightly(root, observations, {
    PATH: `${fakeBin}:${process.env.PATH}`,
    REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8', env: sanitizedGitEnv() }).trim(),
    MOVED_TIP: movedOid,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(git(root, ['rev-parse', 'refs/heads/main']).trim(), movedOid);
  assert.equal(fs.readFileSync(observations, 'utf8').trim().split('\t')[1], mainOid);
});

test('fast diagnostic binds its node window to the controlled gate interval', (t) => {
  const { root } = makeFixture(t); const observations = path.join(root, 'observations.txt'); const marker = path.join(root, 'marker.json');
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), '#!/bin/bash\nnode -e \'const fs=require("node:fs"); const s=Date.now(); const f=Date.now(); fs.writeFileSync(process.env.MARKER,JSON.stringify({s,f})); console.log("[test-gate] VERDICT: PASS")\'\n');
  fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755); git(root, ['add', `${BIN}/test-gate.sh`]); git(root, ['commit', '--quiet', '-m', 'marker gate']);
  assert.equal(runNightly(root, observations, { MARKER: marker }).status, 0);
  const receipt = readExternalReceipt(root); const node = receipt.phases.find((phase) => phase.name === 'node'); const interval = JSON.parse(fs.readFileSync(marker));
  assert.equal(receipt.tier, 'fast'); assert.ok(receipt.startedAtMs <= node.startedAtMs && node.finishedAtMs <= receipt.finishedAtMs); assert.ok(node.startedAtMs <= interval.s && interval.f <= node.finishedAtMs); assert.ok(node.finishedAtMs < receipt.finishedAtMs);
});

test('a pure node admission exit is INCONCLUSIVE with an inconclusive node phase', (t) => {
  const { root } = makeFixture(t); const observations = path.join(root, 'observations.txt');
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), '#!/bin/bash\nexit 3\n'); fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755); git(root, ['add', `${BIN}/test-gate.sh`]); git(root, ['commit', '--quiet', '-m', 'admission']);
  const result = runNightly(root, observations); assert.notEqual(result.status, 0); const receipt = readExternalReceipt(root);
  assert.equal(receipt.verdict, 'INCONCLUSIVE'); assert.equal(receipt.phases.find((phase) => phase.name === 'node').verdict, 'INCONCLUSIVE');
});

test('helper drift after preparation fails externally without touching the dedicated worktree', (t) => {
  const { root, dedicated, stagedTree } = makeFixture(t); const observations = path.join(root, 'observations.txt');
  const before = git(dedicated, ['status', '--porcelain=v1']);
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), '#!/bin/bash\nprintf "\\n// controlled helper drift\\n" >> "$HELPER_MUTATION"\necho "[test-gate] VERDICT: PASS"\n');
  fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755); git(root, ['add', `${BIN}/test-gate.sh`]); git(root, ['commit', '--quiet', '-m', 'helper drift']);
  const result = runNightly(root, observations, { HELPER_MUTATION: path.join(root, BIN, 'browser-release-core.js') });
  assert.notEqual(result.status, 0); assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
  const receipt = readExternalReceipt(root); assert.equal(receipt.verdict, 'INCONCLUSIVE'); assert.ok(receipt.failures.includes('qualification-in-progress'));
  assert.equal(git(dedicated, ['status', '--porcelain=v1']), before); assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree);
  assert.equal(fs.readFileSync(path.join(dedicated, 'staged.txt'), 'utf8'), 'staged sentinel\n');
});

test('pending receipt write fault stops before the controlled gate', (t) => {
  const { root, dedicated, stagedTree } = makeFixture(t); const observations = path.join(root, 'observations.txt'); const marker = path.join(root, 'gate-marker');
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), '#!/bin/bash\ntouch "$GATE_MARKER"\necho "[test-gate] VERDICT: PASS"\n'); fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755); git(root, ['add', `${BIN}/test-gate.sh`]); git(root, ['commit', '--quiet', '-m', 'marker']);
  const preload = path.join(root, 'pending-fault.cjs'); fs.writeFileSync(preload, 'const fs=require("node:fs"),p=require("node:path"),w=fs.writeFileSync;fs.writeFileSync=(f,...a)=>{if(p.basename(String(f))==="pending.json"){const e=new Error("controlled pending fault");e.code="EIO";throw e}return w(f,...a)};');
  const result = runNightly(root, observations, { GATE_MARKER: marker, NODE_OPTIONS: `--require=${preload}` });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /pending receipt write failed/); assert.equal(fs.existsSync(marker), false); assert.doesNotMatch(result.stdout, /VERDICT: PASS/);
  assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree); assert.equal(fs.readFileSync(path.join(dedicated, 'staged.txt'), 'utf8'), 'staged sentinel\n');
});

test('final receipt candidate write fault retains the pending blocker', (t) => {
  const { root, dedicated, stagedTree } = makeFixture(t); const observations = path.join(root, 'observations.txt');
  const preload = path.join(root, 'final-fault.cjs'); fs.writeFileSync(preload, 'const fs=require("node:fs"),p=require("node:path"),w=fs.writeFileSync;fs.writeFileSync=(f,...a)=>{if(p.basename(String(f))==="final.json"){const e=new Error("controlled final fault");e.code="EIO";throw e}return w(f,...a)};');
  const result = runNightly(root, observations, { NODE_OPTIONS: `--require=${preload}` });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /final receipt candidate write failed/); assert.doesNotMatch(result.stdout, /\[nightly-gate\] VERDICT: PASS/);
  const receipt = readExternalReceipt(root); assert.equal(receipt.verdict, 'INCONCLUSIVE'); assert.ok(receipt.failures.includes('qualification-in-progress'));
  assert.equal(git(dedicated, ['write-tree']).trim(), stagedTree); assert.equal(fs.readFileSync(path.join(dedicated, 'staged.txt'), 'utf8'), 'staged sentinel\n');
});

test('SIGTERM during an active gate preserves the owned worktree until its child finishes', async (t) => {
  const { root } = makeFixture(t);
  const ready = path.join(root, 'ready');
  const childDone = path.join(root, 'child-done');
  const release = path.join(root, 'release');
  fs.copyFileSync(path.join(REPO_ROOT, BIN, 'wait-for.js'), path.join(root, BIN, 'wait-for.js'));
  fs.writeFileSync(path.join(root, BIN, 'controlled-child.js'), `
const fs = require('node:fs');
const { waitFor } = require('./wait-for');
fs.writeFileSync(process.env.READY, process.cwd());
waitFor(() => fs.existsSync(process.env.RELEASE), { timeoutMs: 10_000, label: 'release file' })
  .then(() => fs.writeFileSync(process.env.CHILD_DONE, 'done'));
`);
  fs.writeFileSync(path.join(root, BIN, 'test-gate.sh'), `#!/bin/bash
node ${BIN}/controlled-child.js
`);
  fs.chmodSync(path.join(root, BIN, 'test-gate.sh'), 0o755);
  git(root, ['add', `${BIN}/test-gate.sh`, `${BIN}/controlled-child.js`, `${BIN}/wait-for.js`]);
  git(root, ['commit', '--quiet', '-m', 'controlled active child']);
  const child = require('node:child_process').spawn('bash', [path.join(root, BIN, 'nightly-gate.sh')], {
    cwd: root,
    env: sanitizedGitEnv({ ...process.env, HOME: path.join(root, 'home'), CTM_NIGHTLY_TIER: 'fast', READY: ready, CHILD_DONE: childDone, RELEASE: release }),
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    const ownedWt = await waitFor(() => {
      const value = fs.existsSync(ready) ? fs.readFileSync(ready, 'utf8').trim() : '';
      return value || false;
    }, { label: 'controlled gate ready marker' });
    child.kill('SIGTERM');
    await exited;
    assert.ok(fs.existsSync(ownedWt));
    assert.ok(!fs.existsSync(childDone));
  } finally {
    fs.writeFileSync(release, 'release');
    await closed;
  }
  assert.match(stderr, /phase still active; preserving owned worktree:/);
  assert.doesNotMatch(stdout, /\[nightly-gate\] VERDICT: PASS/);
  assert.ok(fs.existsSync(childDone));
  assert.ok(!fs.existsSync(path.join(root, 'packages', 'ctm', 'tests', '.nightly', 'last-run.json')));
});
