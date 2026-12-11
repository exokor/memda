'use strict';
// @test-inputs: ../tools/pre-commit-hook.sh ../tools/test-gate.sh ../tools/nightly-gate.sh ../tools/lib-tree-subs.sh ../tools/deps-doctor.js
// The two dependency
// materializers must hand tools/deps-doctor.js BOTH sources, and the deps phase must name
// a remedy the reader can still reach.
//
// 1. `--fallback-source "$(ctm_dep_fallback <root>)"` next to every
// `--source "$(ctm_dep_source <root>)"`: a committing tree that carries installs for only
// SOME TREE_SUBS trees then borrows the rest from the canonical checkout per project, instead
// of skipping them with `source-absent` and failing the deps phase when only part of the
// workspace was linked. This file pins that the call sites actually pass the tool.
// 2. `--remedy-root "$(gate_run_origin_worktree)"` on the gate's deps `--tree` call: under
// --staged-snapshot $ROOT is the hook's throwaway snapshot under /tmp, so the printed
// `npm ci --prefix <snapshot>/<sub>` named a directory that no longer existed by the time the
// agent read the line.
//
// The wiring half runs the REAL scripts: a throwaway git fixture as the canonical checkout, a
// `git worktree add` linked worktree carrying an install for only one of two TREE_SUBS trees, and
// the fixture's own copies of tools/lib-tree-subs.sh + tools/deps-doctor.js driven through the very
// command line tools/pre-commit-hook.sh runs. Every fixture lives under os.tmpdir() and is removed in
// after(); nothing is written into this checkout. The sub-project directory NAMES come from
// tools/deps-doctor.js's own TREE_SUBS rather than being spelled, so this file passes
// tools/layout-literal-lint.js in the tools tree and in the OSS export, where those directories are
// renamed and moved.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { binScript, binDirName } = require('../packages/shared/repo-root');
const { TREE_SUBS } = require('../tools/deps-doctor.js');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..');
const REPO_BIN_DIR = binDirName(__dirname);
const LIB = binScript('lib-tree-subs.sh', __dirname, { root: REPO_ROOT });
const DOCTOR = binScript('deps-doctor.js', __dirname, { root: REPO_ROOT });
const HOOK = binScript('pre-commit-hook.sh', __dirname, { root: REPO_ROOT });
const GATE = binScript('test-gate.sh', __dirname, { root: REPO_ROOT });
const NIGHTLY = binScript('nightly-gate.sh', __dirname, { root: REPO_ROOT });

// Two real sub-projects, in the layout's own order, taken from the module that defines the list.
// TREE_SUBS[0] is the checkout root (''), which carries no package.json in these fixtures.
const SUBS = TREE_SUBS.filter((sub) => sub !== '').slice(0, 2);

const roots = new Set();

function tmpRoot(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-dep-wiring-${tag}-`)));
  roots.add(dir);
  return dir;
}

function fixtureEnv(home) {
  return sanitizedGitEnv({
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
 // tools/lib-tree-subs.sh shells out to `node`; the fixture must find the one running this test.
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
  });
}

function git(args, cwd, env) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

/** The one declared dependency of the fixture package dir `sub`. */
function depName(sub) {
  return `${sub.replace(/[^a-z0-9]+/gi, '-')}-dep`;
}

/**
 * The TRACKED files of one fixture checkout: this repo's real tools/lib-tree-subs.sh and
 * tools/deps-doctor.js (byte copies), a .gitignore that keeps node_modules untracked, and one
 * package.json per sub declaring exactly one (external) dependency. No installs -- a caller adds
 * them, which is what makes the worktree below "partially linked".
 */
function seedFiles(root, subs) {
  const binDir = path.join(root, REPO_BIN_DIR);
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(LIB, path.join(binDir, path.basename(LIB)));
  fs.copyFileSync(DOCTOR, path.join(binDir, path.basename(DOCTOR)));
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n');
  for (const sub of subs) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
    const manifest = {
      name: `fixture-${sub === '' ? 'root' : sub}`,
      version: '0.0.0',
      private: true,
      dependencies: { [depName(sub)]: '^1.0.0' },
    };
    fs.writeFileSync(path.join(root, sub, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

/** A complete install for `sub`: node_modules/<dep>/package.json at the version the manifest wants. */
function install(root, sub) {
  const pkgDir = path.join(root, sub, 'node_modules', depName(sub));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), `${JSON.stringify({ name: depName(sub), version: '1.0.0' })}\n`);
}

/**
 * The observed shape: a canonical checkout with a COMPLETE install for every TREE_SUBS tree, a
 * `git worktree add` linked worktree that only ever got ONE of them linked by hand, and the staged
 * copy the hook materializes into (tracked files only, no installs).
 */
function buildFixture(tag) {
  assert.ok(SUBS.length >= 2, `TREE_SUBS names fewer than two sub-projects: ${JSON.stringify(TREE_SUBS)}`);
  const outer = tmpRoot(tag);
  const env = fixtureEnv(outer);
  const canonical = path.join(outer, 'canonical');
  fs.mkdirSync(canonical);
  seedFiles(canonical, SUBS);
  for (const sub of SUBS) install(canonical, sub);
  git(['init', '-q', '-b', 'main'], canonical, env);
  git(['config', 'user.email', 'fixture@example.com'], canonical, env);
  git(['config', 'user.name', 'Fixture'], canonical, env);
  git(['add', '-A'], canonical, env);
  git(['commit', '-q', '-m', 'seed'], canonical, env);

  const worktree = path.join(outer, 'linked');
  git(['worktree', 'add', '--detach', '--quiet', worktree, 'HEAD'], canonical, env);
  install(worktree, SUBS[0]);

  const staged = path.join(outer, 'staged');
  seedFiles(staged, SUBS);

  return {
    outer,
    canonical,
    worktree,
    staged,
    env,
    lib: path.join(canonical, REPO_BIN_DIR, path.basename(LIB)),
    doctor: path.join(canonical, REPO_BIN_DIR, path.basename(DOCTOR)),
  };
}

function treeStatus(doctor, root, extra = []) {
  const res = spawnSync(process.execPath, [doctor, '--tree', root, ...extra], { encoding: 'utf8' });
  return { status: res.status, output: `${res.stdout || ''}${res.stderr || ''}` };
}

// The REAL ctm_dep_source / ctm_dep_fallback out of the fixture's own lib copy, with paths
// travelling as argv so a space or apostrophe in a fixture name can never be mangled by quoting.
function depFn(fn, lib, root, env) {
  const res = spawnSync('bash', ['-c', `. "$1"; ${fn} "$2"`, 'ctm-dep-wiring', lib, root], { encoding: 'utf8', env });
  assert.strictEqual(res.status, 0, `${fn} exited ${res.status}: ${res.stderr}`);
  return res.stdout.trim();
}

/**
 * The command line tools/pre-commit-hook.sh runs, with the fixture's own real scripts: the lib is
 * sourced so ctm_dep_source/ctm_dep_fallback exist, then deps-doctor is handed both sources -- the
 * source resolved by `$(ctm_dep_source <root>)` for `root`, and `fallback` as its literal
 * `--fallback-source` value. `fallback: null` omits the flag entirely (an earlier caller), while
 * `fallback: ''` is the flag with nothing after it -- what the hook really passes when
 * `ctm_dep_fallback` prints nothing.
 */
function materializeArgv({ lib, doctor, root, target, fallback = null }) {
  const run =
    fallback === null
      ? 'node "$2" --materialize --source "$(ctm_dep_source "$3")" --target "$4"'
      : 'node "$2" --materialize --source "$(ctm_dep_source "$3")" --fallback-source "$4" --target "$5"';
  const tail = fallback === null ? [target] : [fallback, target];
  return ['-c', `. "$1" || exit 1\n${run}`, 'ctm-dep-wiring', lib, doctor, root, ...tail];
}

function runMaterialize(fixture, target, { fallback = null } = {}) {
  const res = spawnSync(
    'bash',
    materializeArgv({ lib: fixture.lib, doctor: fixture.doctor, root: fixture.worktree, target, fallback }),
    { encoding: 'utf8', env: fixture.env, cwd: fixture.worktree },
  );
  return { status: res.status, output: `${res.stdout || ''}${res.stderr || ''}` };
}

/** Every line of `file` that runs deps-doctor's materializer. */
function materializeLines(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => /deps-doctor\.js"\s+--materialize/.test(line));
}

after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
  roots.clear();
});

// ---------------------------------------------------------------------------
// The call sites themselves (text): every materializer passes BOTH sources
// ---------------------------------------------------------------------------

test('wiring: every deps-doctor --materialize call site carries --fallback-source', () => {
 // The OSS export ships the hook and the gate but not the nightly gate, so a script this tree does
 // not carry is skipped; the hook and the gate are required everywhere.
  for (const file of [HOOK, GATE, NIGHTLY]) {
    if (file === NIGHTLY && !fs.existsSync(file)) continue;
    const lines = materializeLines(file);
    assert.ok(lines.length > 0, `no deps-doctor --materialize line found in ${file}`);
    for (const line of lines) {
      assert.ok(
        line.includes('--fallback-source "$(ctm_dep_fallback "'),
        `${path.basename(file)} materializes without the per-project fallback source:\n${line}`,
      );
      assert.ok(line.includes('--source "'), `${path.basename(file)} materializes without a --source:\n${line}`);
      assert.ok(line.includes('--target "'), `${path.basename(file)} materializes without a --target:\n${line}`);
    }
  }
});

test('wiring: the hook passes the fallback for the tree it is committing, and the gate for its ROOT', () => {
  const [hookLine] = materializeLines(HOOK);
  assert.ok(
    hookLine.includes('--source "$(ctm_dep_source "$ROOT")"') &&
      hookLine.includes('--fallback-source "$(ctm_dep_fallback "$ROOT")"') &&
      hookLine.includes('--target "$STAGED_TMP"'),
    `pre-commit-hook.sh materialize line changed shape:\n${hookLine}`,
  );
  for (const line of materializeLines(GATE)) {
 // Either spelling of the source is fine (the landing bootstrap resolves it into
 // CANONICAL_SOURCE first); what this pins is that the fallback is the canonical checkout of
 // the SAME root.
    const source =
      line.includes('--source "$(ctm_dep_source "$ROOT")"') || line.includes('--source "$CANONICAL_SOURCE"');
    assert.ok(
      source && line.includes('--fallback-source "$(ctm_dep_fallback "$ROOT")"'),
      `test-gate.sh materialize line does not name the canonical checkout as the fallback:\n${line}`,
    );
  }
});

// ---------------------------------------------------------------------------
// A partially-linked tree really links the missing project from the canonical checkout
// ---------------------------------------------------------------------------

test('a worktree with one install borrows the other project from the canonical checkout', () => {
  const fixture = buildFixture('partial');
  const [linked, missing] = SUBS;

 // Premise, from the real functions: this worktree HAS an install (so ctm_dep_source keeps it),
 // and the canonical checkout is what ctm_dep_fallback offers.
  assert.strictEqual(depFn('ctm_dep_source', fixture.lib, fixture.worktree, fixture.env), fixture.worktree);
  assert.strictEqual(depFn('ctm_dep_fallback', fixture.lib, fixture.worktree, fixture.env), fixture.canonical);
  assert.ok(!fs.existsSync(path.join(fixture.worktree, missing, 'node_modules')));

  const run = runMaterialize(fixture, fixture.staged, { fallback: fixture.canonical });
  assert.strictEqual(run.status, 0, run.output);
  assert.ok(
    run.output.includes(
      `deps: materialize ${missing} borrow ${path.join(fixture.canonical, missing, 'node_modules')} (worktree copy incomplete: source-absent)`,
    ),
    run.output,
  );
  assert.ok(!run.output.includes(`deps: materialize ${missing} skipped`), run.output);
  assert.strictEqual(
    fs.realpathSync(path.join(fixture.staged, missing, 'node_modules')),
    fs.realpathSync(path.join(fixture.canonical, missing, 'node_modules')),
    'the missing project really is linked to the canonical checkout',
  );
  assert.strictEqual(
    fs.realpathSync(path.join(fixture.staged, linked, 'node_modules')),
    fs.realpathSync(path.join(fixture.worktree, linked, 'node_modules')),
    'the project this worktree does carry still comes from the worktree itself',
  );

  const tree = treeStatus(fixture.doctor, fixture.staged);
  assert.strictEqual(tree.status, 0, tree.output);
});

test('without --fallback-source the same fixture is still a deps FAIL (non-vacuous)', () => {
  const fixture = buildFixture('no-fallback');
  const missing = SUBS[1];

  const run = runMaterialize(fixture, fixture.staged);
  assert.strictEqual(run.status, 0, run.output);
  assert.ok(run.output.includes(`deps: materialize ${missing} skipped (source-absent)`), run.output);

  const tree = treeStatus(fixture.doctor, fixture.staged);
  assert.strictEqual(tree.status, 76, `expected the unlinked tree to FAIL, got ${tree.status}:\n${tree.output}`);
  assert.ok(tree.output.includes(`deps: ${missing} FAIL missing ${depName(missing)} (wanted ^1.0.0)`), tree.output);
});

test('an empty ctm_dep_fallback parses as --fallback-source "" and keeps today\'s plan', () => {
 // No canonical checkout to offer (a tree that is not a git worktree prints nothing): the flag must
 // be inert, not the literal string "null" and not a stray path -- so what the hook then runs is
 // bit-for-bit what a caller that passes no flag at all runs.
  const fixture = buildFixture('empty-fallback');
  const empty = runMaterialize(fixture, path.join(fixture.outer, 'staged-empty'), { fallback: '' });
  const today = runMaterialize(fixture, path.join(fixture.outer, 'staged-today'));
  assert.strictEqual(empty.status, 0, empty.output);
  assert.strictEqual(today.status, 0, today.output);
  assert.strictEqual(empty.output, today.output, 'an empty fallback must be the earlier plan exactly');
  assert.ok(empty.output.includes(`deps: materialize ${SUBS[1]} skipped (source-absent)`), empty.output);
});

// ---------------------------------------------------------------------------
// The remedy names a directory the reader can still reach
// ---------------------------------------------------------------------------

test('--tree --remedy-root names the originating worktree, not the throwaway staged copy', () => {
  const fixture = buildFixture('remedy');
  const missing = SUBS[1];
  const stagedPkg = path.join(fixture.staged, missing);
  const worktreePkg = path.join(fixture.worktree, missing);

  const plain = treeStatus(fixture.doctor, fixture.staged);
  assert.strictEqual(plain.status, 76, plain.output);
  assert.ok(plain.output.includes(`remedy: npm --prefix ${stagedPkg} install --no-save`), plain.output);

  const relocated = treeStatus(fixture.doctor, fixture.staged, ['--remedy-root', fixture.worktree]);
  assert.strictEqual(relocated.status, 76, relocated.output);
  assert.ok(relocated.output.includes(`remedy: npm --prefix ${worktreePkg} install --no-save`), relocated.output);
  assert.ok(
    !relocated.output.includes(`--prefix ${stagedPkg}`),
    `the throwaway staged dir is gone by the time the line is read:\n${relocated.output}`,
  );
});

test('the gate\'s deps phase passes --remedy-root, computed from the originating worktree', () => {
  const lines = fs.readFileSync(GATE, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith('DEPS_DOCTOR='));
  assert.ok(start >= 0, 'test-gate.sh no longer defines DEPS_DOCTOR');
  const block = lines.slice(start, start + 30).join('\n');

  assert.match(
    block,
    /DEPS_REMEDY_ROOT="\$\(gate_run_origin_worktree\)"/,
    'the remedy root is the originating worktree, not $ROOT',
  );
  assert.match(block, /\[ -n "\$DEPS_REMEDY_ROOT" \] \|\| DEPS_REMEDY_ROOT="\$ROOT"/, 'an empty origin falls back to $ROOT');
  assert.match(block, /DEPS_TREE_ARGS=\(--remedy-root "\$DEPS_REMEDY_ROOT"\)/, 'the flag is built only when it differs');

  const call = lines.slice(start, start + 30).find((line) => line.includes('"$DEPS_DOCTOR" --tree "$ROOT"'));
  assert.ok(call, 'the deps phase no longer runs deps-doctor --tree "$ROOT"');
  assert.match(call, /DEPS_TREE_ARGS/, `the --tree call does not pass --remedy-root:\n${call}`);
});
