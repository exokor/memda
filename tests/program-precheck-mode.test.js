'use strict';

// The pre-check mode decision tools/program-precheck-mode.js answers for tools/pre-commit-hook.sh, and the
// hook's own wiring of it.
//
// A commit on a lane branch with a matching marker selects pre-check mode and produces the
//         receipt `<git-dir>/ctm-program-precheck/<tree>.json` (the helper unit-tests the decision and
//         the receipt, and a real hook run over a throwaway git repo proves the bash wiring).
// The same marker on main, a marker naming a different branch, and no marker at all all run
//         the FULL commit gate, through the unchanged path.
// No file in this change carries the flag that skips hooks (asserted with a grep below).
//
// The helper tests are pure fs + a throwaway `git init` repo under os.tmpdir(); the hook test copies
// the REAL tools/pre-commit-hook.sh into a fixture repo with a stub tools/test-gate.sh (the same fixture
// shape tests-integration/pre-commit-index-state.test.js uses), so it never runs the real gate and
// never touches this checkout's git state. Every git spawn goes through the shared sanitizedGitEnv()
// (a GIT_DIR leak).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { REQUIRED_FILES } = require('../tools/test-broker-protocol');
const precheck = require('../tools/program-precheck-mode');

const REPO_ROOT = path.resolve(__dirname, '..');
const REAL_BIN = require('../packages/shared/repo-root').resolveBinDir(__dirname, { root: REPO_ROOT });
const REAL_HOOK = path.join(REAL_BIN, 'pre-commit-hook.sh');
const REAL_HELPER = path.join(REAL_BIN, 'program-precheck-mode.js');
// The bin directory's NAME, spelled ONCE and derived from this tree (the export path-literal pass
// re-points the literal `tools/` to `tools/` in the export, and it re-points only SOME spellings, so a
// fixture that mixes a derived name with a spelled one ends up with two directories). Every fixture
// path, copy destination and spawn below uses this name, so `<fixture>/<bin>/` is ONE directory in
// both trees.
const BIN_DIR_NAME = path.basename(REAL_BIN);
// The CTM workspace directory, off the layout table -- never spelled here, so a legacy checkout's
// own name comes from the one legacy source: the file list below names repository-relative
// sources.
const CTM_DIR = require('../tools/lib-repo-layout').projectDirs().ctm;

const LANE_BRANCH = 'prog-one-lane-alpha';
const OTHER_LANE_BRANCH = 'prog-one-lane-beta';
const PROGRAM = 'prog_0123456789abcdef';
const TICKET = 'lane_0123456789abcdef';
const TREE = 'a'.repeat(40);

function git(cwd, args, env) {
  return execFileSync('git', args, { cwd, env: env || sanitizedGitEnv(), encoding: 'utf8' });
}

/** A throwaway repo, checked out on `branch`, with one commit so HEAD is a real commit. */
function makeRepo(t, { branch = LANE_BRANCH } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precheck-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  if (branch !== 'main') git(root, ['checkout', '-q', '-b', branch]);
  return root;
}

function gitDirOf(root) {
  const raw = git(root, ['rev-parse', '--git-dir']).trim();
  return path.resolve(root, raw);
}

function writeMarker(root, marker) {
  const gitDir = gitDirOf(root);
  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify(marker, null, 2)}\n`);
  return gitDir;
}

function markerFor(branch, overrides = {}) {
  return { version: 1, programId: PROGRAM, ticketId: TICKET, branch, atMs: 1762387200000, ...overrides };
}

// --- The decision and the receipt ---------------------------------------------------------

test('a lane branch with a matching marker selects program-precheck and the tree-keyed receipt path', (t) => {
  const root = makeRepo(t);
  const gitDir = writeMarker(root, markerFor(LANE_BRANCH));

  const decision = precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH, landingTarget: 'main', tree: TREE });

  assert.equal(decision.mode, 'program-precheck');
  assert.equal(decision.reason, 'lane_branch');
  assert.equal(decision.programId, PROGRAM);
  assert.equal(decision.ticketId, TICKET);
  assert.equal(decision.branch, LANE_BRANCH);
  assert.equal(decision.receiptPath, path.join(gitDir, 'ctm-program-precheck', `${TREE}.json`));
  assert.equal(decision.receiptPath.startsWith(gitDir), true, 'the receipt lives inside the worktree git dir');
});

test('the receipt is written atomically, keyed by the staged tree, in the documented shape', (t) => {
  const root = makeRepo(t);
  const gitDir = writeMarker(root, markerFor(LANE_BRANCH));

  const receiptPath = precheck.writePrecheckReceipt({
    gitDir, tree: TREE, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: 1762387200123,
  });

  assert.equal(receiptPath, path.join(gitDir, 'ctm-program-precheck', `${TREE}.json`));
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.deepEqual(Object.keys(receipt).sort(), ['atMs', 'branch', 'command', 'mode', 'programId', 'ticketId', 'tree', 'verdict']);
  assert.equal(receipt.mode, 'program-precheck');
  assert.equal(receipt.programId, PROGRAM);
  assert.equal(receipt.ticketId, TICKET);
  assert.equal(receipt.branch, LANE_BRANCH);
  assert.equal(receipt.tree, TREE);
  assert.equal(receipt.verdict, 'PASS', 'the verdict program_handin accepts');
  assert.equal(receipt.command, 'bash tools/test-gate.sh --commit');
  assert.equal(receipt.atMs, 1762387200123);
  assert.deepEqual(fs.readdirSync(path.dirname(receiptPath)), [`${TREE}.json`], 'no tmp file survives the write');

  // A second run for the SAME tree overwrites (one receipt per tree), never accumulates.
  const again = precheck.writePrecheckReceipt({ gitDir, tree: TREE, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, verdict: 'FAIL' });
  assert.equal(again, receiptPath);
  assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).verdict, 'FAIL');
  assert.deepEqual(fs.readdirSync(path.dirname(receiptPath)), [`${TREE}.json`]);

  // The decision hands out exactly the path the writer just wrote.
  assert.equal(precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH, tree: TREE }).receiptPath, receiptPath);
});

test('the decision refuses to invent a receipt path before the tree is known', (t) => {
  const root = makeRepo(t);
  const gitDir = writeMarker(root, markerFor(LANE_BRANCH));
  const decision = precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH });
  assert.equal(decision.mode, 'program-precheck');
  assert.equal(decision.receiptPath, null);
});

// --- Every doubtful input keeps the full gate --------------------------------------------

test('the same marker on main is the full gate (a lane pre-check is never on main)', (t) => {
  const root = makeRepo(t, { branch: 'main' });
  // The marker names a lane branch, but this checkout is on main.
  const gitDir = writeMarker(root, markerFor(LANE_BRANCH));

  for (const branch of ['main', 'master']) {
    const decision = precheck.resolvePrecheckMode({ gitDir, branch, landingTarget: 'main', tree: TREE });
    assert.equal(decision.mode, 'full', branch);
    assert.equal(decision.reason, 'protected_branch');
    assert.equal(decision.receiptPath, null);
  }
});

test('the landing integration branch is protected too', (t) => {
  const root = makeRepo(t, { branch: 'integrate' });
  const gitDir = writeMarker(root, markerFor('integrate'));
  const decision = precheck.resolvePrecheckMode({ gitDir, branch: 'integrate', landingTarget: 'integrate', tree: TREE });
  assert.equal(decision.mode, 'full');
  assert.equal(decision.reason, 'protected_branch');
});

test('a marker that names ANOTHER branch is the full gate', (t) => {
  const root = makeRepo(t, { branch: OTHER_LANE_BRANCH });
  const gitDir = writeMarker(root, markerFor(LANE_BRANCH));

  const decision = precheck.resolvePrecheckMode({ gitDir, branch: OTHER_LANE_BRANCH, landingTarget: 'main', tree: TREE });
  assert.equal(decision.mode, 'full');
  assert.equal(decision.reason, 'branch_mismatch');
  assert.equal(decision.receiptPath, null);
});

test('no marker at all is the full gate', (t) => {
  const root = makeRepo(t);
  const gitDir = gitDirOf(root);
  assert.equal(fs.existsSync(path.join(gitDir, precheck.MARKER_FILENAME)), false);

  const decision = precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH, landingTarget: 'main', tree: TREE });
  assert.equal(decision.mode, 'full');
  assert.equal(decision.reason, 'no_marker');
  assert.equal(decision.receiptPath, null);
});

test('a corrupt, incomplete or absent git dir/marker never selects pre-check mode', (t) => {
  const root = makeRepo(t);
  const gitDir = gitDirOf(root);

  assert.equal(precheck.resolvePrecheckMode({ branch: LANE_BRANCH }).mode, 'full');
  assert.equal(precheck.resolvePrecheckMode({ branch: LANE_BRANCH }).reason, 'no_git_dir');
  assert.equal(precheck.resolvePrecheckMode({ gitDir, branch: '' }).reason, 'no_branch');
  assert.equal(precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH }).mode, 'full', 'detached HEAD');

  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), '{ not json');
  assert.equal(precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH }).reason, 'marker_unreadable');

  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), '["array"]\n');
  assert.equal(precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH }).reason, 'marker_unreadable');

  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify({ branch: LANE_BRANCH })}\n`);
  assert.equal(precheck.resolvePrecheckMode({ gitDir, branch: LANE_BRANCH }).reason, 'marker_incomplete');
});

// --- the CLI contract the hook's read loop consumes ----------------------------------------------

test('the CLI prints key=value lines the hook reads, and --write-receipt prints the path it wrote', (t) => {
  const root = makeRepo(t);
  const gitDir = writeMarker(root, markerFor(LANE_BRANCH));
  const env = { ...sanitizedGitEnv(), PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` };

  const decide = spawnSync(process.execPath, [
    REAL_HELPER, '--git-dir', gitDir, '--branch', LANE_BRANCH, '--landing-target', 'main', '--tree', TREE,
  ], { env, encoding: 'utf8' });
  assert.equal(decide.status, 0, decide.stderr);
  const fields = Object.fromEntries(decide.stdout.trimEnd().split('\n').map((line) => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
  assert.equal(fields.mode, 'program-precheck');
  assert.equal(fields.reason, 'lane_branch');
  assert.equal(fields.program_id, PROGRAM);
  assert.equal(fields.ticket_id, TICKET);
  assert.equal(fields.branch, LANE_BRANCH);
  assert.equal(fields.receipt_path, path.join(gitDir, 'ctm-program-precheck', `${TREE}.json`));
  assert.equal(decide.stdout.endsWith('\n'), true);

  const json = spawnSync(process.execPath, [REAL_HELPER, '--json', '--git-dir', gitDir, '--branch', LANE_BRANCH, '--tree', TREE], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(json.stdout).mode, 'program-precheck');

  const record = spawnSync(process.execPath, [
    REAL_HELPER, '--write-receipt', '--git-dir', gitDir, '--tree', TREE,
    '--program-id', PROGRAM, '--ticket-id', TICKET, '--branch', LANE_BRANCH, '--verdict', 'PASS',
    '--command', 'bash tools/test-gate.sh --commit --staged-snapshot --plan-base ' + TREE,
  ], { env, encoding: 'utf8' });
  assert.equal(record.status, 0, record.stderr);
  const receiptPath = record.stdout.trim();
  assert.equal(receiptPath, path.join(gitDir, 'ctm-program-precheck', `${TREE}.json`));
  assert.equal(fs.existsSync(receiptPath), true);
  assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).command,
    'bash tools/test-gate.sh --commit --staged-snapshot --plan-base ' + TREE);

  const unknown = spawnSync(process.execPath, [REAL_HELPER, '--nope'], { env, encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument/);
});

// --- the hook itself: the same fixture shape tests-integration/pre-commit-index-state.test.js uses --

function sh(cwd, args, env) {
  return execFileSync(args[0], args.slice(1), { cwd, env, encoding: 'utf8' });
}

function writeGateStub(fixtureRoot) {
  // The verdict is driven by a STAGED file (`gate-mode`) so the snapshot's own copy decides: the hook
  // materializes the staged tree, so a test can flip the gate red without touching the manifest.
  const stub = [
    '#!/bin/bash',
    '# MODE_COMMIT MODE_STAGED_SNAPSHOT --plan-base: real hook feature probes.',
    'set -uo pipefail',
    'ROOT="$(cd "$(dirname "$0")/.." && pwd)"',
    'echo "[test-gate-stub] args=$*"',
    'echo "[test-gate-stub] root=$ROOT tree=$(git -C "$ROOT" rev-parse HEAD^{tree})"',
    // While this gate runs, snapshot the machine program batch gate slot as it stands,
    // so a test can prove the hook held it for the WHOLE gate (and not merely took and dropped it).
    // It lives INSIDE the stub body: lines appended after the stub's final `exit 0` never run.
    'if [ -n "${XDG_STATE_HOME:-}" ] && [ -d "$XDG_STATE_HOME/ctm-memda/program-gate-slot" ]; then',
    '  cp "$XDG_STATE_HOME/ctm-memda/program-gate-slot/holder.json" "$XDG_STATE_HOME/gate-slot-at-gate.json" 2>/dev/null || true',
    'fi',
    'mode="$(cat "$ROOT/gate-mode" 2>/dev/null || echo GREEN)"',
    'if [ "$mode" = "RED" ]; then',
    '  echo "[test-gate] VERDICT: FAIL (fixture gate-mode=RED)" >&2',
    '  exit 1',
    'fi',
    'echo "[test-gate] VERDICT: PASS"',
    'exit 0',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(fixtureRoot, BIN_DIR_NAME, 'test-gate.sh'), stub);
  fs.chmodSync(path.join(fixtureRoot, BIN_DIR_NAME, 'test-gate.sh'), 0o755);
}

/** A fixture repo holding the REAL hook + the REAL helper, with every shelled-out binary stubbed. */
function makeHookFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precheck-hook-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: root,
    // The machine-level slot and run stores are isolated per fixture, so no test can read
    // (or hold) the real machine's program gate slot.
    XDG_STATE_HOME: path.join(root, 'state'),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
  };
  sh(root, ['git', 'init', '-q', '-b', 'main'], env);
  sh(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  sh(root, ['git', 'config', 'user.name', 'Fixture'], env);
  fs.mkdirSync(path.join(root, BIN_DIR_NAME), { recursive: true });

  // The broker bootstrap + runner files the hook verifies before it will run a gate, copied from the
  // real checkout exactly like the existing hook test does.
  for (const file of REQUIRED_FILES) {
    const target = path.resolve(root, BIN_DIR_NAME, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve(REAL_BIN, file), target);
  }
  fs.copyFileSync(REAL_HOOK, path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh'));
  fs.copyFileSync(REAL_HELPER, path.join(root, BIN_DIR_NAME, 'program-precheck-mode.js'));
  // The gate-slot and dedupe scripts are both REAL script files the hook shells out to, so a
  // fixture that omits them would silently test the path without them.
  for (const file of ['program-gate-slot.js', 'gate-dedupe.js']) {
    fs.copyFileSync(path.join(REAL_BIN, file), path.join(root, BIN_DIR_NAME, file));
  }
  // The hook sources this, and reads TREE_SUBS through the other (same two files the existing
  // tests-integration/pre-commit-index-state.test.js fixture copies).
  for (const file of ['lib-tree-subs.sh', 'deps-doctor.js', 'lib-precommit-sentinel.sh']) {
    fs.copyFileSync(path.join(REAL_BIN, file), path.join(root, BIN_DIR_NAME, file));
  }
  fs.writeFileSync(path.join(root, BIN_DIR_NAME, 'check-isolated-commit.js'), '#!/usr/bin/env node\n// the isolated-commit check is not what this fixture covers.\nprocess.exit(0);\n');
  // The hook now refuses a tree without its privacy CLI (fail-closed). The privacy scan is
  // not what this fixture covers either: a clean-scan stub, exactly like the isolated-commit stub above.
  fs.mkdirSync(path.join(root, BIN_DIR_NAME, 'privacy'), { recursive: true });
  fs.writeFileSync(path.join(root, BIN_DIR_NAME, 'privacy', 'cli.js'), "#!/usr/bin/env node\n// Scanning stays stubbed; the real hook must receive an actual fixture plan base.\nif (process.argv[2] === 'commit-base') process.stdout.write(require('node:child_process').execFileSync('git', ['-C', process.argv[process.argv.indexOf('--repo') + 1], 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());\nprocess.exit(0);\n");
  writeGateStub(root);
  sh(root, [process.execPath, path.join(BIN_DIR_NAME, 'test-broker-protocol.js'), '--write-manifest'], env);

  fs.writeFileSync(path.join(root, 'marker.txt'), 'seed\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '-m', 'seed'], env);
  return { root, env, gitDir: path.join(root, '.git') };
}

function stageChange(root, env, content) {
  fs.writeFileSync(path.join(root, 'marker.txt'), content);
  sh(root, ['git', 'add', 'marker.txt'], env);
}

/** Flip the fixture gate's verdict for the NEXT run (staged, so the snapshot's stub reads it). */
function setGateMode(root, env, mode) {
  fs.writeFileSync(path.join(root, 'gate-mode'), `${mode}\n`);
  sh(root, ['git', 'add', 'gate-mode'], env);
}

function runHook(root, env) {
  try {
    const out = execFileSync('bash', [path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh')], { cwd: root, env, encoding: 'utf8' });
    return { status: 0, out };
  } catch (error) {
    return { status: error.status === undefined ? 1 : error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

test('(hook): a commit on the lane branch uses commit selection on the staged snapshot and records its actual command', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify(markerFor(LANE_BRANCH))}\n`);
  stageChange(root, env, 'lane change\n');

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  const planBase = sh(root, ['git', 'rev-parse', 'HEAD'], env).trim();
  assert.match(result.out, /program pre-check: .* on prog-one-lane-alpha \(lane_branch\) — running commit selection/);
  assert.equal((result.out.match(/test-gate-stub\] args=/g) || []).length, 1, 'exactly one selected gate invocation');
  assert.ok(result.out.includes(`test-gate-stub] args=--commit --staged-snapshot --plan-base ${planBase}`));
  assert.doesNotMatch(result.out, /args=--fast --changed/);
  const snapshot = result.out.match(/test-gate-stub\] root=(.*) tree=([a-f0-9]{40})/);
  assert.ok(snapshot, result.out);
  assert.notEqual(snapshot[1], root, 'the gate executes the materialized staged snapshot');
  assert.equal(fs.existsSync(snapshot[1]), false, 'the snapshot is removed after the hook');
  assert.doesNotMatch(result.out, /proof (recorded|not recorded)/, 'a pre-check is never the commit-gate proof');

  const tree = sh(root, ['git', 'write-tree'], env).trim();
  const receiptPath = path.join(gitDir, 'ctm-program-precheck', `${tree}.json`);
  assert.equal(fs.existsSync(receiptPath), true, `expected a receipt at ${receiptPath}: ${result.out}`);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.mode, 'program-precheck');
  assert.equal(receipt.programId, PROGRAM);
  assert.equal(receipt.ticketId, TICKET);
  assert.equal(receipt.branch, LANE_BRANCH);
  assert.equal(receipt.tree, tree);
  assert.equal(receipt.verdict, 'PASS');
  assert.equal(snapshot[2], tree, 'the executed snapshot holds exactly the staged tree');
  const expectedCommand = sh(root, ['bash', '-c', 'printf "%q " "$@"', 'fixture', 'bash',
    path.join(snapshot[1], BIN_DIR_NAME, 'test-gate.sh'), '--commit', '--staged-snapshot', '--plan-base', planBase], env).trimEnd();
  assert.equal(receipt.command, expectedCommand, 'receipt names the actual gate path and all selection arguments');
  assert.equal(typeof receipt.atMs, 'number');
  assert.equal(result.out.includes(`receipt: ${receiptPath}`), true);
});

test('(hook): the same marker on main still runs the full commit gate', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  // The marker names a lane branch; this checkout is on main.
  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify(markerFor(LANE_BRANCH))}\n`);
  stageChange(root, env, 'main change\n');

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /test-gate-stub\] args=--commit/);
  assert.doesNotMatch(result.out, /--fast --changed/);
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-program-precheck')), false, 'no pre-check receipt on main');
});

test('(hook): a marker naming another branch runs the full commit gate and says so', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', OTHER_LANE_BRANCH], env);
  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify(markerFor(LANE_BRANCH))}\n`);
  stageChange(root, env, 'other lane change\n');

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /program lane marker present but not used \(branch_mismatch\)/);
  assert.match(result.out, /test-gate-stub\] args=--commit/);
  assert.doesNotMatch(result.out, /--fast --changed/);
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-program-precheck')), false);
});

test('(hook): no marker at all runs the full commit gate, with no extra chatter', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  stageChange(root, env, 'no marker\n');

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /test-gate-stub\] args=--commit/);
  assert.doesNotMatch(result.out, /program (pre-check|lane marker)/);
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-program-precheck')), false);
});

test('(hook): a FAILING pre-check blocks the commit and writes no receipt', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify(markerFor(LANE_BRANCH))}\n`);
  stageChange(root, env, 'red lane change\n');
  setGateMode(root, env, 'RED');

  const result = runHook(root, env);

  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /test-gate-stub\] args=--commit --staged-snapshot --plan-base [a-f0-9]{40}/);
  assert.match(result.out, /blocked: the program pre-check failed/);
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-program-precheck')), false, 'a FAILED pre-check leaves no receipt');
});

// --- The slot, the dedupe, through the REAL hook --------------------------

test('(hook): a tree that already has a PASS proof exits 0 and never runs the stubbed gate', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  stageChange(root, env, 'proven change\n');
  const tree = sh(root, ['git', 'write-tree'], env).trim();
  const verdicts = path.join(gitDir, 'landing', 'verdicts');
  fs.mkdirSync(verdicts, { recursive: true });
  fs.writeFileSync(path.join(verdicts, `${tree}.json`), `${JSON.stringify({ contract: 1, tree, verdict: 'PASS' })}\n`);

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, new RegExp(`proof exists for ${tree}; joining it`));
  assert.doesNotMatch(result.out, /test-gate-stub\] args=/, 'no gate ran for a proven tree');
  assert.doesNotMatch(result.out, /\[pre-commit\] ok\b/, 'the hook leaves through the join, not the gate tail');
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-program-precheck')), false, 'and writes no pre-check receipt');
  assert.equal(fs.existsSync(path.join(env.XDG_STATE_HOME, 'ctm-memda', 'program-gate-slot')), false, 'and takes no machine slot');
});

test('(hook): an ordinary commit with no proof still runs the full gate (the dedupe is not a bypass)', (t) => {
  const { root, env } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  stageChange(root, env, 'unproven change\n');

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /test-gate-stub\] args=--commit/);
  assert.doesNotMatch(result.out, /joining it/);
});

test('(hook): a program batch commit holds the machine slot for its full gate and releases it after', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  stageChange(root, env, 'batch change\n');
  const tree = sh(root, ['git', 'write-tree'], env).trim();

  const result = runHook(root, { ...env, CTM_PROGRAM_BATCH_GATE: 'bat_0123456789abcdef' });

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /program batch gate bat_0123456789abcdef holds the machine slot/);
  assert.match(result.out, /test-gate-stub\] args=--commit/);
  // The gate itself saw the slot held, by this hook's own pid (not the helper's).
  const during = JSON.parse(fs.readFileSync(path.join(env.XDG_STATE_HOME, 'gate-slot-at-gate.json'), 'utf8'));
  assert.equal(during.batchId, 'bat_0123456789abcdef');
  assert.equal(during.tree, tree);
  assert.equal(Number.isInteger(during.pid) && during.pid > 0, true);
  assert.notEqual(during.pid, process.pid, 'the holder is the hook process, never the test runner');
  // ...and the EXIT trap released it, so the next batch is not blocked by a finished run.
  assert.equal(fs.existsSync(path.join(env.XDG_STATE_HOME, 'ctm-memda', 'program-gate-slot')), false);
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-program-precheck')), false);
});

test('(hook): a lane pre-check waits for a batch gate holding the machine slot and refuses on timeout', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify(markerFor(LANE_BRANCH))}\n`);
  stageChange(root, env, 'lane change under a busy machine\n');

  // A LIVE holder this test owns: pid = the test process, which is definitely alive.
  const slotDir = path.join(env.XDG_STATE_HOME, 'ctm-memda', 'program-gate-slot');
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'holder.json'), `${JSON.stringify({ pid: process.pid, batchId: 'bat_busy', tree: 'f'.repeat(40), startedAtMs: 1 })}\n`);

  const result = runHook(root, { ...env, PRECHECK_SLOT_WAIT_MS: '300' });

  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /the program batch gate holds the machine slot: batch=bat_busy/);
  assert.match(result.out, /blocked: a program batch gate holds the machine slot/);
  assert.doesNotMatch(result.out, /test-gate-stub\] args=/, 'the lane pre-check never ran beside the batch gate');
  assert.equal(fs.existsSync(path.join(gitDir, 'ctm-program-precheck')), false);
});

test('(hook): the same lane pre-check proceeds once the slot is free', (t) => {
  const { root, env, gitDir } = makeHookFixture(t);
  sh(root, ['git', 'checkout', '-q', '-b', LANE_BRANCH], env);
  fs.writeFileSync(path.join(gitDir, precheck.MARKER_FILENAME), `${JSON.stringify(markerFor(LANE_BRANCH))}\n`);
  stageChange(root, env, 'lane change\n');

  const result = runHook(root, { ...env, PRECHECK_SLOT_WAIT_MS: '300' });

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /test-gate-stub\] args=--commit --staged-snapshot --plan-base [a-f0-9]{40}/);
});

// --- the skips-hooks guard -------------------------------------------------------------------------------------

test('no file in this change carries the flag that skips hooks', () => {
  // Built at runtime so this test file itself is not the thing it greps for.
  const flag = ['-', '-', 'no', '-', 'verify'].join('');
  const files = [
    'tools/pre-commit-hook.sh',
    'tools/program-precheck-mode.js',
    `${CTM_DIR}/lib/program/lane-marker.js`,
    `${CTM_DIR}/lib/program/lane-create.js`,
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.equal(source.includes(flag), false, `${file} must never carry ${flag}`);
    assert.equal(/no[\s-]?verify/i.test(source), false, `${file} must not even mention skipping hooks`);
  }
});
