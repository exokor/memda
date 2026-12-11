'use strict';

// The fake box world shared by the two box-gate suites:
// tests/box-gate.test.js the unit tier: everything that fits 60 s
// tests-integration/box-gate-relay.test.js the integration tier: the two relay cases,
// which wait out a REAL 15 s client poll step by design and so cannot fit a
// tests/ file's 60 s budget
//
// tools/box-gate.sh ships the laptop's EXACT index tree plus its parents to a second
// Mac, commits it there through the real pre-commit hook, fetches the commit back,
// and moves the laptop branch only when the fetched commit's tree and parents are
// identical to what was shipped.
//
// Everything here runs against a FAKE ssh (BOX_GATE_SSH): no network, no second
// Mac. The fake ssh ignores the host argument and runs the remote command locally
// with HOME=<temp box home>, passing stdin through — so the "box" is a directory
// tree inside the calling test's temp dir:
//
// <boxHome>/src/project the box's own checkout (cloned FROM, never
// written to)
// <boxHome>/src/project-ci/gate-repo the gate clone `box-gate.sh setup` creates,
// with the stub "gate" hook installed as
// .git/hooks/pre-commit
//
// Test-injection surface (all documented in the script's usage): BOX_GATE_SSH,
// BOX_GATE_DOCTOR_SKIP, BOX_GATE_FAKE_FREE_KB, BOX_GATE_WAIT_MIN, the two test-only
// seams BOX_GATE_PRINT_WAIT / BOX_GATE_TEST_FORCE_TIMEOUT, and the --skip-node-modules
// flag. Nothing else in tools/box-gate.sh branches on the environment.
//
// The FAKE_SSH / TEST_HOOK fixtures below add three more seams, all FAKE-side only
// (tools/box-gate.sh neither knows nor branches on them):
// BOX_GATE_TEST_SSH_NO_WAIT=1 the fake ssh returns as soon as the remote command is
// dispatched instead of waiting for its background jobs,
// so a test can observe the box MID-RUN.
// Every other case keeps the blocking default, which is
// what keeps the commit-path cases fast.
// BOX_GATE_TEST_EARLY_FAIL* the stub hook prints the remote gate's
// `[test-gate] failing: phase=<p> rc=<n> at=…` line,
// holds BOX_GATE_TEST_EARLY_HOLD seconds, and only then
// exits 0 — the exact window the test asserts on.
// BOX_GATE_TEST_SSH_FAIL_TRANSFER=1 the fake ssh refuses the bundle transfer, so
// box-gate's `die` AFTER it started the run record
// (the last exit path) is reachable.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('../../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);

const { sanitizedGitEnv } = require('../../tools/git-test-env.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOX_GATE = binScript('box-gate.sh', __dirname, { root: REPO_ROOT });
// The project directories of THIS tree (the fixture lays out a miniature gate tree from them).
const { projectDirs, NAME_TO_PROJECT } = require('../../tools/lib-repo-layout.js');

// The real pinned node for THIS checkout: the fixture's tools/node-bin.sh stub prints
// this path, so the box resolves the same runtime the laptop does (the node check).
const PINNED_NODE = execFileSync('bash', [binScript('node-bin.sh', __dirname, { root: REPO_ROOT })], {
  encoding: 'utf8',
}).trim();

// Every git invocation, and box-gate.sh itself, runs through tools/git-test-env.js's
// sanitizedGitEnv(): git exports GIT_DIR/GIT_INDEX_FILE into hook processes, and a
// fixture git that inherits them writes to the REAL repository.
// On top of that, no global/system config and a fixed identity, so the box commit the
// test asserts on is reproducible. Each call site spreads sanitizedGitEnv() inline
// (not via a helper) so tools/tier-placement-lint.js's git-spawn rule sees it.
const TEST_GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Box Gate Test',
  GIT_AUTHOR_EMAIL: 'box-gate@example.invalid',
  GIT_COMMITTER_NAME: 'Box Gate Test',
  GIT_COMMITTER_EMAIL: 'box-gate@example.invalid',
};

function git(cwd, args, env = {}) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), ...TEST_GIT_ENV, ...env },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd} (rc=${r.status})\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout.trim();
}

// The fake ssh. Its contract: ignore the host argument, run the
// remote command locally with the fake box's HOME, pass stdin through.
//
// It also keeps the connection open until the remote command's background jobs have
// finished (a real ssh connection lives for the whole run — the run itself is
// detached with `nohup … &`, so a drop cannot kill it). The command is eval'd in
// THIS shell so the detached job is a job of this shell and `wait` can see it.
//
// Why it matters: a case that keeps the blocking default would otherwise sit through
// one full 15 s poll step doing nothing for every commit-path case, because the box
// here finishes in well under a second — that is what the blocking default buys (and
// what keeps the unit-tier suite inside its 60 s per-file ceiling, AGENTS.md). The
// script's own bounded poll is still the only thing that reads the verdict out of
// run.log, and it is still what these cases exercise.
//
// One extra line, off by default: with BOX_GATE_TEST_SSH_MARKER set, every invocation
// appends a line to that file, so a refusal case can prove no ssh reached the box.
const FAKE_SSH = `#!/bin/bash
if [ -n "\${BOX_GATE_TEST_SSH_MARKER:-}" ]; then printf 'ssh invoked: %s\\n' "\$*" >> "\$BOX_GATE_TEST_SSH_MARKER"; fi
args=("$@")
count=\${#args[@]}
remote_cmd="\${args[$((count - 1))]}"
export HOME="$BOX_GATE_TEST_BOX_HOME"
if [ "\${BOX_GATE_TEST_SSH_FAIL_TRANSFER:-}" = "1" ]; then
  case "$remote_cmd" in *'tar -xf -'*) exit 9 ;; esac
fi
eval "$remote_cmd"
status=$?
if [ "\${BOX_GATE_TEST_SSH_NO_WAIT:-}" = "1" ]; then exit $status; fi
wait
exit $status
`;

// The box's "gate" hook — a stub of the real pre-commit hook. It always prints a
// verdict line, fails when the marker file named by BOX_GATE_TEST_FAIL_MARKER exists, and can
// stage a file in the LAPTOP repo to prove the laptop aborts when its own index moved while the
// box ran.
const TEST_HOOK = `#!/bin/bash
# A hook that stands in for a gate whose FIRST phase failed early (the real
# tools/test-gate.sh prints this line from gate_mark_failing) and then keeps running
# for a while, so the remote run.log holds the failing line with no EXIT= beside it.
if [ -n "\${BOX_GATE_TEST_EARLY_FAIL_PHASE:-}" ]; then
  printf '[test-gate] failing: phase=%s rc=%s at=2026-11-05T00:00:00Z\\n' \\
    "\$BOX_GATE_TEST_EARLY_FAIL_PHASE" "\${BOX_GATE_TEST_EARLY_FAIL_RC:-1}"
  sleep "\${BOX_GATE_TEST_EARLY_HOLD:-0}"
fi
if [ -n "\${BOX_GATE_TEST_FAIL_MARKER:-}" ] && [ -e "\${BOX_GATE_TEST_FAIL_MARKER}" ]; then
  echo "[test-gate] ctm-unit FAIL"
  echo "[test-gate] VERDICT: FAIL (ctm-unit)"
  exit 1
fi
if [ -n "\${BOX_GATE_TEST_MUTATE_LAPTOP:-}" ]; then
  echo "staged by the box hook" >> "\$BOX_GATE_TEST_MUTATE_LAPTOP/extra.txt"
  # git exports GIT_DIR/GIT_INDEX_FILE into hooks -- strip them or this would stage
  # into the BOX repo (which tools/pre-commit-hook.sh guards against).
  env -u GIT_DIR -u GIT_INDEX_FILE -u GIT_WORK_TREE -u GIT_PREFIX \\
    git -C "\$BOX_GATE_TEST_MUTATE_LAPTOP" add extra.txt
fi
echo "[test-gate] VERDICT: PASS"
exit 0
`;

// Stand-in for tools/install-hooks.sh: only hooks/pre-commit must exist in the
// gate clone and to fire on the box's commit. The real installer is out of scope.
const INSTALL_HOOKS_STUB = `#!/bin/bash
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
D="$(cd "$ROOT" && git rev-parse --git-common-dir)"
case "$D" in /*) : ;; *) D="$ROOT/$D" ;; esac
mkdir -p "$D/hooks"
cp "$ROOT/test-hook.sh" "$D/hooks/pre-commit"
chmod +x "$D/hooks/pre-commit"
echo "install-hooks: stub installed $D/hooks/pre-commit"
`;

const FAKE_NODE = `#!/bin/bash
case "\${1:-}" in
  -v) echo "v0.0.1" ;;
  *) echo "fake node" >&2; exit 1 ;;
esac
`;

// ── The dependency-provisioning fixture ────────────────────────────────────
// Every world carries the two files the box script READS its tree list through, because it reads the
// list from the GATED TREE and treats an unreadable list as fatal (tools/box-gate.sh
// provision_tree_node_modules):
// tools/lib-tree-subs.sh a stand-in for the repository's loader (LIB_TREE_SUBS_STUB below) that
// carries the same ctm_load_tree_subs contract;
// tools/deps-doctor.js the tree's TREE_SUBS, a stub: the default world lists only the root (whose
// package.json has no lockfile, so nothing is ever installed).
// With `makeWorld(t, { deps: true })` the stub lists a plugin-shaped tree set (a linked-plugin-like
// and an in-repo-runtime-like lockfile dir, plus lockfile-LESS dirs that must be skipped) and the
// runtime is a FAKE one whose npm-cli.js records the package dirs `npm ci` ran in. The fake node
// delegates every other invocation (`-e`, `-v`) to the real pinned runtime, so the box script's
// lockfile sha, its node version and the doctor preflight are all the real thing; only `ci` is
// intercepted. Nothing here is a seam in tools/box-gate.sh -- the fake lives where npm_cli_for looks.
//
// The fixture spells no layout name of its own: the three project directories come from the layout
// table (projectDirs(), tools/lib-repo-layout.js), so the same fixture resolves in either tree
// (tools/layout-literal-lint.js).
const PROJECT_DIRS = projectDirs(REPO_ROOT);
// package name -> project id (NAME_TO_PROJECT) -> workspace directory, the idiom the layout lint
// documents, so this file spells no layout name of its own.
const CTM_DIR = PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/ctm')];
const AGENT_DIR = PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/agent')];
const INSTALLER_DIR = PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/installer')];
const DEPS_TREE_SUBS = ['.', CTM_DIR, AGENT_DIR, INSTALLER_DIR, 'plugins/relay', 'packages/shared/relay-runtime'];
// The subsets the case asserts on: dirs WITH a package-lock.json are provisioned (npm ci in them);
// dirs with only a package.json (and, in the real tree, a tree with no manifest at all) are skipped.
const DEPS_LOCK_DIRS = [CTM_DIR, 'plugins/relay', 'packages/shared/relay-runtime'];
const DEPS_MANIFEST_ONLY_DIRS = [AGENT_DIR, INSTALLER_DIR];

// The stub manifest + lockfile per tree. One `file:` dependency (the relay's own shape: npm writes
// it as a RELATIVE symlink, reproduced by the fake npm below), so the cache clone is exercised on a
// tree that really has an in-repo edge.
function depsTreeFiles(sub) {
  const files = {};
  const name = `@memda/${sub.replace(/\//g, '-')}`;
  const manifest = { name, version: '0.0.1', private: true };
  if (sub === 'plugins/relay') {
    manifest.dependencies = { '@memda/relay-runtime': 'file:../../shared/relay-runtime' };
  }
  files[`${sub}/package.json`] = `${JSON.stringify(manifest, null, 2)}\n`;
  if (DEPS_LOCK_DIRS.includes(sub)) {
    files[`${sub}/package-lock.json`] = `${JSON.stringify({
      name, version: '0.0.1', lockfileVersion: 3, requires: true, packages: { '': { name, version: '0.0.1' } },
    }, null, 2)}\n`;
  }
  return files;
}

// The runtime the fake node-bin.sh points at. npm_cli_for (tools/box-gate.sh) reads exactly two
// paths out of a node binary: two directories up, then `lib/node_modules/npm/bin/npm-cli.js` --
// npm's OWN layout below the runtime, spelled here as one relative path so the fixture invents no
// layout segment of this repository (tools/layout-literal-lint.js). The node binary therefore sits one
// directory down from the runtime root.
const FAKE_RUNTIME_NODE = (realNode) => `#!/bin/bash
exec ${JSON.stringify(realNode)} "$@"
`;

// `ci`, and only `ci`, is intercepted: record the package dir, then leave the side effects the box
// script's own use of the install reads back -- a node_modules/ directory, node_modules/.bin/playwright
// (the SETUP path runs it once, after provisioning), and one relative symlink per in-repo `file:`
// dependency (npm writes the linked plugin's as a relative link into the shared runtime).
function npmRecorderSource(logPath) {
  return `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const pkgDir = process.cwd();
fs.appendFileSync(${JSON.stringify(logPath)}, pkgDir + '\\n');
const nm = path.join(pkgDir, 'node_modules');
fs.mkdirSync(nm, { recursive: true });
fs.mkdirSync(path.join(nm, '.bin'), { recursive: true });
fs.writeFileSync(path.join(nm, '.bin', 'playwright'), '#!/usr/bin/env node\\nprocess.exit(0);\\n', { mode: 0o755 });
let manifest = {};
try { manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')); } catch (error) { /* no manifest: nothing to link */ }
for (const [name, spec] of Object.entries(manifest.dependencies || {})) {
  if (!String(spec).startsWith('file:')) continue;
  const link = path.join(nm, name);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  const target = path.resolve(pkgDir, String(spec).slice('file:'.length));
  try { fs.unlinkSync(link); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  fs.symlinkSync(path.relative(path.dirname(link), target), link);
}
`;
}

// The dependency-tree loader the fixture TREE carries: the same contract as the repository's own
// tools/lib-tree-subs.sh -- `ctm_load_tree_subs <tree>` fills CTM_TREE_SUBS from
// `<tree>/bin/deps-doctor.js` TREE_SUBS and returns non-zero (array empty) when the list cannot be
// read. WRITTEN, not copied: a fixture that read the product source itself would be an undeclared
// read for the impact graph, and every other fixture file here (install-hooks.sh, test-hook.sh,
// node-bin.sh) is a stand-in for the same reason. The tree the box is handed carries the real one.
// The bin directory is REPO_BIN_DIR everywhere in it (path AND body): the oss export renames tools/ to
// tools/ but does not rewrite a path inside this JS template literal, so a literal "bin" here made the
// exported world look for <tree>/bin/deps-doctor.js next to a stub written at <tree>/tools/
// (export-layout phase).
const LIB_TREE_SUBS_STUB = `#!/bin/bash
ctm_load_tree_subs() {
  CTM_TREE_SUBS=()
  local out sub ROOT="$1"
  out="$(node -e 'for (const s of require(process.argv[1]).TREE_SUBS) console.log(s || ".")' "$ROOT/${REPO_BIN_DIR}/deps-doctor.js")" || return 1
  while IFS= read -r sub; do
    [ -n "$sub" ] || continue
    [ "$sub" = . ] && sub=""
    CTM_TREE_SUBS+=("$sub")
  done <<< "$out"
  [ "\${#CTM_TREE_SUBS[@]}" -gt 0 ]
}
`;

function writeSeedFiles(seed, deps) {
  const write = (rel, body, mode) => {
    const p = path.join(seed, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body, mode ? { mode } : undefined);
  };
  write('tools/node-bin.sh', `#!/bin/bash\nprintf '%s\\n' "${deps ? deps.fakeNode : PINNED_NODE}"\n`);
  write('tools/install-hooks.sh', INSTALL_HOOKS_STUB);
  write(`${REPO_BIN_DIR}/lib-tree-subs.sh`, LIB_TREE_SUBS_STUB);
  write(`${REPO_BIN_DIR}/deps-doctor.js`, `'use strict';\nmodule.exports = { TREE_SUBS: ${JSON.stringify(deps ? DEPS_TREE_SUBS : ['.'])} };\n`);
  write('test-hook.sh', TEST_HOOK);
  write('a.txt', 'seed\n');
  write('package.json', '{"name":"box-gate-fixture","version":"0.0.0"}\n');
  if (deps) {
    for (const sub of DEPS_TREE_SUBS) {
      if (!sub || sub === '.') continue;
      for (const [rel, body] of Object.entries(depsTreeFiles(sub))) write(rel, body);
    }
  }
}

// Every world this helper hands out is removed when the test process ends:
// the host TMPDIR has no sweep, and the suites below a gate run allocate one world per case. A caller
// that passes its own test context gets the tighter `t.after` instead; the callers in this tree pass
// nothing, so the process-exit sweep is what actually runs there.
const WORLD_ROOTS = [];
let worldSweepInstalled = false;

function trackWorld(root, t) {
  if (t && typeof t.after === 'function') {
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return;
  }
  WORLD_ROOTS.push(root);
  if (worldSweepInstalled) return;
  worldSweepInstalled = true;
  process.once('exit', () => {
    for (const dir of WORLD_ROOTS) fs.rmSync(dir, { recursive: true, force: true });
  });
}

// A whole fake world: a bare origin, the laptop's checkout, a fake box HOME whose
// src/project is the box's own checkout, and the fake ssh.
//
// `opts.deps` swaps the pinned runtime for the FAKE one described above, which is what makes
// the provisioning path observable: every `npm ci` the box script runs lands in opts' npm-ci.log.
function makeWorld(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'box-gate-test-'));
  trackWorld(root, t);
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const laptop = path.join(root, 'laptop');
  const boxHome = path.join(root, 'box-home');
  const home = path.join(root, 'home');
  const boxTools = path.join(boxHome, 'src', 'tools');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.dirname(boxTools), { recursive: true });

  let deps = null;
  if (opts.deps) {
    const runtime = path.join(root, 'fake-runtime');
    const fakeNode = path.join(runtime, 'shim', 'node');
    const npmCli = path.join(runtime, 'lib/node_modules/npm/bin/npm-cli.js');
    fs.mkdirSync(path.dirname(fakeNode), { recursive: true });
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(fakeNode, FAKE_RUNTIME_NODE(PINNED_NODE), { mode: 0o755 });
    fs.writeFileSync(npmCli, npmRecorderSource(path.join(root, 'npm-ci.log')));
    deps = {
      fakeNode,
      npmCli,
      npmCiLog: path.join(root, 'npm-ci.log'),
      treeSubs: DEPS_TREE_SUBS,
      lockDirs: DEPS_LOCK_DIRS,
      manifestOnlyDirs: DEPS_MANIFEST_ONLY_DIRS,
    };
  }

  git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(root, ['init', '-q', '-b', 'main', seed]);
  writeSeedFiles(seed, deps);
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-qm', 'seed fixture']);
  git(seed, ['remote', 'add', 'origin', origin]);
  git(seed, ['push', '-q', 'origin', 'main']);
  git(root, ['clone', '-q', origin, laptop]);
  git(root, ['clone', '-q', origin, boxTools]);

  for (const repo of [laptop, boxTools]) {
    git(repo, ['config', 'user.name', 'Laptop Tester']);
    git(repo, ['config', 'user.email', 'laptop@example.invalid']);
  }

  const fakeSsh = path.join(root, 'fakebin', 'ssh');
  fs.mkdirSync(path.dirname(fakeSsh), { recursive: true });
  fs.writeFileSync(fakeSsh, FAKE_SSH, { mode: 0o755 });

  return { root, origin, seed, laptop, boxHome, home, boxTools, fakeSsh, deps, gateRepo: path.join(boxHome, 'src', 'tools-ci', 'gate-repo') };
}

// The package dirs the box script ran `npm ci` in, as paths relative to the tree it provisioned, in
// the order they ran (the fake npm appends its cwd). The commit path installs into
// <tools-ci>/gate-wt/<run-id>/... and the setup path into <tools-ci>/gate-repo/..., so the prefix of
// either shape is dropped. Empty when the fake never ran.
function npmCiDirs(world) {
  const log = world.deps && world.deps.npmCiLog;
  if (!log || !fs.existsSync(log)) return [];
 // npm reports a RESOLVED cwd (/private/var/... on macOS) while the world keeps the os.tmpdir()
 // spelling (/var/...), so the root is resolved too; the cwd itself is gone once the box run removes
 // its worktree, so it is used as logged.
  const toolsCi = fs.realpathSync(path.join(world.boxHome, 'src', 'tools-ci'));
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((cwd) => {
    const segs = path.relative(toolsCi, cwd).split(path.sep);
    return segs.slice(segs[0] === 'gate-repo' ? 1 : 2).join('/');
  });
}

// Every lockfile-sha-keyed cache entry the box accumulated, as { sha, nodeModules }.
function nmCacheEntries(world) {
  const root = path.join(world.boxHome, 'src', 'tools-ci', 'nm-cache');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).map((sha) => ({ sha, nodeModules: path.join(root, sha, 'node_modules') }));
}

// One event-loop turn. A case that runs box-gate through spawnSync blocks the loop, so
// without a turn between them no TAP record reaches the reporter until that case ends
// (~30 s of silence with a real 15 s poll step in the file). The land runner reads a
// silence past 45 s as a hang (EXIT-HANG). Yielding lets each finished test's record reach the
// runner as it completes. Not a wait: setImmediate fires on the next turn.
const yieldToReporter = () => new Promise((resolve) => setImmediate(resolve));

function runBoxGate(world, args, extraEnv = {}) {
  return spawnSync('bash', [BOX_GATE, ...args], {
    cwd: world.laptop,
    encoding: 'utf8',
 // Sanitized too: box-gate.sh runs `git write-tree`/`commit-tree` in this cwd, so a
 // leaked GIT_DIR/GIT_INDEX_FILE from the parent would retarget the fixture.
    env: boxGateEnv(world, extraEnv),
  });
}

// The run record's root is ${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/
// gate-runs, so every case pins XDG_STATE_HOME into the world. A test never writes a
// record into the real home, and the record a case asserts on has an address.
function boxGateEnv(world, extraEnv = {}) {
  return {
    ...sanitizedGitEnv(),
    ...TEST_GIT_ENV,
    HOME: world.home,
    BOX_GATE_SSH: world.fakeSsh,
    BOX_GATE_TEST_BOX_HOME: world.boxHome,
    XDG_STATE_HOME: stateDir(world),
    ...extraEnv,
  };
}

function stateDir(world) {
  return path.join(world.root, 'state');
}

function localRunDirs(world) {
  const root = path.join(stateDir(world), 'ctm-memda', 'gate-runs');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root)
    .filter((name) => /^[0-9a-f]{32}$/.test(name))
    .map((name) => path.join(root, name));
}

function boxRunDirs(world) {
  const root = path.join(world.boxHome, 'src', 'tools-ci', 'gate-runs');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).map((name) => path.join(root, name));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Two identical worlds produce different run ids, commit hashes and temp roots, so the scrubber
// replaces exactly those three things before comparing box-gate's stdout across them. Two
// doctor lines are folded as well, because they read the live host rather than the
// fixture: `info uptime` carries the wall clock and load average, and `ok tmp-space` is
// the box tmpdir's free space right now. Nothing else in the output is host-dependent.
function normalizeRun(stdout, world) {
  return stdout
    .split(world.root).join('<ROOT>')
    .replace(/\d{8}T\d{6}Z-\d+/g, '<runid>')
    .replace(/[0-9a-f]{40}/g, '<sha>')
    .replace(/^info uptime .*$/m, 'info uptime <uptime>')
    .replace(/^ok tmp-space .*$/m, 'ok tmp-space <space>');
}

function setupBox(world, extraEnv = {}) {
  const r = runBoxGate(world, ['setup', '--host', 'box-test', '--skip-node-modules'], extraEnv);
  assert.equal(r.status, 0, `setup exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  return r;
}

// The playwright cache check cannot hold in a temp HOME, so commit tests skip only
// that check; every other doctor check runs for real.
const COMMIT_ENV = { BOX_GATE_DOCTOR_SKIP: 'playwright' };

function stage(world, rel, body) {
  fs.writeFileSync(path.join(world.laptop, rel), body);
  git(world.laptop, ['add', rel]);
}

function stageMessage(world, text) {
  const file = path.join(world.root, 'commit-msg.txt');
  fs.writeFileSync(file, text);
  return file;
}

// The box's own checkout must be untouched, byte for byte.
function boxToolsSnapshot(world) {
  const root = world.boxTools;
  const lines = [`${root} ${fs.lstatSync(root).size} ${fs.lstatSync(root).mtimeMs}`];
  for (const rel of fs.readdirSync(root, { recursive: true })) {
    const st = fs.lstatSync(path.join(root, rel));
    lines.push(`${rel} ${st.size} ${st.mtimeMs}`);
  }
  return lines.sort().join('\n');
}

function boxGateRefs(world) {
  return git(world.laptop, ['for-each-ref', '--format=%(refname)', 'refs/box-gate']);
}

module.exports = {
  REPO_ROOT,
  BOX_GATE,
  REPO_BIN_DIR,
  PINNED_NODE,
  TEST_GIT_ENV,
  COMMIT_ENV,
  FAKE_SSH,
  TEST_HOOK,
  FAKE_NODE,
  DEPS_TREE_SUBS,
  DEPS_LOCK_DIRS,
  DEPS_MANIFEST_ONLY_DIRS,
  git,
  makeWorld,
  npmCiDirs,
  nmCacheEntries,
  yieldToReporter,
  runBoxGate,
  boxGateEnv,
  stateDir,
  localRunDirs,
  boxRunDirs,
  readJson,
  normalizeRun,
  setupBox,
  stage,
  stageMessage,
  boxToolsSnapshot,
  boxGateRefs,
};
