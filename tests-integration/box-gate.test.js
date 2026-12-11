'use strict';

// Design: the secondary-gate-host contract for "tools/box-gate.sh".
//
// tools/box-gate.sh ships the laptop's EXACT index tree plus its parents to a second
// Mac, commits it there through the real pre-commit hook, fetches the commit back,
// and moves the laptop branch only when the fetched commit's tree and parents are
// identical to what was shipped.
//
// Everything below runs against a FAKE ssh (BOX_GATE_SSH): no network, no second
// Mac. The fake ssh ignores the host argument and runs the remote command locally
// with HOME=<temp box home>, passing stdin through — so the "box" is a directory
// tree inside this test's temp dir:
//
//   <boxHome>/src/project               the box's own checkout (cloned FROM, never
//                                     written to)
//   <boxHome>/src/project-ci/gate-repo  the gate clone `box-gate.sh setup` creates,
//                                    with the stub "gate" hook installed as
//                                    .git/hooks/pre-commit
//
// Test-injection surface (all documented in the script's usage): BOX_GATE_SSH,
// BOX_GATE_DOCTOR_SKIP, BOX_GATE_FAKE_FREE_KB, BOX_GATE_WAIT_MIN, the two test-only
// seams BOX_GATE_PRINT_WAIT / BOX_GATE_TEST_FORCE_TIMEOUT, and the --skip-node-modules
// flag. Nothing else in tools/box-gate.sh branches on the environment.
//
// The fake world itself (makeWorld), the fake ssh / stub hook fixtures and the run-dir
// readers live in tests/helpers/box-gate-world.js, shared with the integration-tier file
// tests-integration/box-gate-relay.test.js. That file holds the two relay cases
// that wait out a REAL 15 s client poll step of tools/box-gate.sh by
// design; the fake-side seams they use (BOX_GATE_TEST_SSH_NO_WAIT,
// BOX_GATE_TEST_EARLY_FAIL*, BOX_GATE_TEST_SSH_FAIL_TRANSFER) are documented beside them
// and implemented in the shared fixtures. Every case left in THIS file takes the fake
// ssh's blocking default; the runner owns the timeout for the file's current tier.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { sanitizedGitEnv } = require('../tools/git-test-env.js');
const { waitFor } = require('../tools/wait-for.js');
// The shared fake box world: the world builder, the fake ssh / stub hook fixtures, the
// box-gate env builder and the run-dir readers. Its header documents the world layout and
// every test-injection seam; nothing here is re-defined locally.
// Required through `../tests/…` rather than `./helpers/…`: this file sits in `tests/`
// locally and is relocated to `tests-integration/` on main, and both directories are one
// level below the repo root — so this one specifier resolves to the same real fixture in
// either location (the sibling integration-tier file already uses this form).
const {
  BOX_GATE, COMMIT_ENV, FAKE_NODE, REPO_BIN_DIR, TEST_GIT_ENV,
  boxGateEnv, boxGateRefs, boxRunDirs, git, localRunDirs, makeWorld, nmCacheEntries, normalizeRun,
  npmCiDirs, readJson, runBoxGate, setupBox, stage, stageMessage, boxToolsSnapshot, yieldToReporter,
} = require('../tests/helpers/box-gate-world.js');

// The box worktree root tools/box-gate.sh resolves from the box HOME, and the run-id
// directories a run left under it. A run removes its OWN worktree as it ends — PASS or
// FAIL — so this is empty after every finished run unless --keep (tools/box-gate.sh
// cmd_commit: the box script's failed-run removal, and box_wt_cleanup from the EXIT trap).
function boxWtRoot(world) {
  return path.join(world.boxHome, 'ws', 'tools-ci', 'gate-wt');
}

function boxWtDirs(world) {
  const root = boxWtRoot(world);
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
}

// ── static contract ──────────────────────────────────────────────────────────────

test('tools/box-gate.sh parses, and every wait loop in it is bounded', () => {
  const syntax = spawnSync('bash', ['-n', BOX_GATE], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `bash -n failed:\n${syntax.stderr}`);

  const source = fs.readFileSync(BOX_GATE, 'utf8');
  // The detached-run poll: <= BOX_GATE_WAIT_MIN min at a fixed 15 s step, with the try
  // count derived as WAIT_MIN * 4 (never an unbounded watcher).
  assert.match(source, /for \(\(i = 0; i < POLL_TRIES; i\+\+\)\); do/);
  assert.match(source, /POLL_TRIES=\$\(\(WAIT_MIN \* 4\)\)/);
  // The transfer retry: 3 attempts, no more.
  assert.match(source, /for attempt in 1 2 3; do/);
  assert.doesNotMatch(source, /while true/);

  // The node_modules list is READ from the gated tree, never hand-kept.
  // Both box-side scripts call the ONE shared rule, and the rule loads the tree's own list.
  assert.doesNotMatch(source, /for pkg in \. packages\/ctm packages\/agent packages\/installer ctm-relay; do/);
  assert.doesNotMatch(source, /provision_node_modules\(\)/, 'the per-script copy of the rule is back');
  assert.match(source, /provision_tree_node_modules "\$WT" "\$NM_CACHE"/);
  assert.match(source, /provision_tree_node_modules "\$GATE_REPO" "\$HOME\/src\/project-ci\/nm-cache"/);
  assert.match(source, /ctm_load_tree_subs "\$tree"/);
  assert.match(source, /\. tools\/lib-tree-subs\.sh/);
  // ... and both scripts get it (setup and commit are separate heredocs; the string is prepended).
  assert.equal((source.match(/\$NODE_MODULES_FN"/g) || []).length, 2, 'the shared rule is not prepended to both box scripts');
});

// ── setup ────────────────────────────────────────────────────────────────────────

test('setup creates the gate clone with hooks installed, is idempotent, and never writes to the box checkout', () => {
  const world = makeWorld();
  const before = boxToolsSnapshot(world);

  setupBox(world);
  assert.ok(fs.existsSync(path.join(world.gateRepo, '.git')), 'gate clone missing');
  assert.ok(
    fs.existsSync(path.join(world.gateRepo, '.git', 'hooks', 'pre-commit')),
    'hooks/pre-commit not installed in the gate clone',
  );
  assert.equal(git(world.gateRepo, ['config', 'user.name']), 'Laptop Tester');
  assert.equal(git(world.gateRepo, ['config', 'user.email']), 'laptop@example.invalid');

  // Idempotent: a second run adds nothing and still succeeds.
  setupBox(world);

  assert.equal(boxToolsSnapshot(world), before, 'the box checkout <boxHome>/src/project was modified');
});

// ── node_modules provisioning covers the gate's OWN tree list ───────────────
// tools/box-gate.sh installed from a HAND-KEPT package list that had drifted from the list the gate's
// deps phase checks, so any commit touching a tree the hand-kept list omitted failed a deps phase it
// never had a chance to pass (the phase's `deps:` rows named a workspace whose `file:` dependency had
// not been installed):
//   deps: <tree> FAIL missing <pkg> (wanted file:../../shared/<pkg>), ws
//   deps: <runtime tree> FAIL missing <dep> (wanted <version>)
// The list now comes from the GATED TREE (tools/lib-tree-subs.sh -> tools/deps-doctor.js TREE_SUBS), and
// a tree whose list cannot be read FAILS the box run instead of provisioning nothing. Both cases
// below drive the real commit path with NO --skip-node-modules; the runtime is the world's fake one,
// whose npm-cli.js records every `ci` it runs.

test('the commit path runs npm ci in every lockfile-bearing TREE_SUBS tree of the gated tree', async () => {
  await yieldToReporter();
  const world = makeWorld(undefined, { deps: true });
  setupBox(world);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'deps.txt', 'deps\n');
  const message = stageMessage(world, 'Provision the gate tree list\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], COMMIT_ENV);
  assert.equal(r.status, 0, `commit exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  // The expectation is DERIVED from the fixture tree: every TREE_SUBS entry carrying a
  // package-lock.json. It is not the literal list the script used to keep.
  const expected = world.deps.treeSubs
    .map((sub) => sub || '.')
    .filter((rel) => fs.existsSync(path.join(world.seed, rel, 'package-lock.json')))
    .sort();
  assert.deepEqual(expected, world.deps.lockDirs.slice().sort(), 'the fixture no longer spans the relay edge');

  const ran = npmCiDirs(world).sort();
  assert.deepEqual(ran, expected, `npm ci ran in ${JSON.stringify(ran)}, expected ${JSON.stringify(expected)}`);

  // A manifest-only tree is SKIPPED (npm ci needs a lockfile; no `npm install` fallback), and so is
  // a tree with no manifest at all.
  for (const rel of world.deps.manifestOnlyDirs) {
    assert.equal(ran.includes(rel), false, `npm ci ran in the lockfile-less ${rel}`);
  }

  // One nm-cache entry per lockfile sha -- and the entry for the relay's in-repo `file:` dependency
  // still holds npm's RELATIVE symlink: the cache clone must not dereference it (dereferenced, the
  // absolute copy would be stale; rewritten to an absolute link, it would point into the cache).
  const entries = nmCacheEntries(world);
  assert.equal(entries.length, expected.length, `expected ${expected.length} nm-cache entries, got ${entries.length}`);
  const links = entries
    .map((entry) => path.join(entry.nodeModules, '@memda', 'relay-runtime'))
    .filter((p) => fs.lstatSync(p, { throwIfNoEntry: false }));
  assert.equal(links.length, 1, 'the plugins/relay install is missing from the nm-cache');
  assert.equal(fs.lstatSync(links[0]).isSymbolicLink(), true, 'the cache clone dereferenced the in-repo file: dependency');
  assert.equal(fs.readlinkSync(links[0]), '../../../../shared/relay-runtime', 'the cache clone rewrote the relative symlink');
});

test('setup provisions the same lockfile-bearing trees as the commit path', () => {
  const world = makeWorld(undefined, { deps: true });
  // No --skip-node-modules: this is the real provisioning path, cache rule included (the world's
  // nm-cache starts empty, so every tree installs once). Playwright is the fake npm's own stub.
  const r = runBoxGate(world, ['setup', '--host', 'box-test']);
  assert.equal(r.status, 0, `setup exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  const expected = world.deps.treeSubs
    .map((sub) => sub || '.')
    .filter((rel) => fs.existsSync(path.join(world.seed, rel, 'package-lock.json')))
    .sort();
  assert.deepEqual(npmCiDirs(world).sort(), expected, 'setup did not provision the gate tree\'s own list');
  assert.equal(nmCacheEntries(world).length, expected.length, 'setup did not leave one cache entry per lockfile');
});

test('a gated tree whose dependency list cannot be read fails the box run, loudly', async () => {
  await yieldToReporter();
  const world = makeWorld();
  setupBox(world);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  // A readable loader, an unreadable list: the gated tree's own TREE_SUBS source exits non-zero.
  stage(world, `${REPO_BIN_DIR}/deps-doctor.js`, "'use strict';\nprocess.exit(3);\n");
  git(world.laptop, ['commit', '-qm', 'break the dependency tree list']);
  const p1 = git(world.laptop, ['rev-parse', 'HEAD']);
  const message = stageMessage(world, 'Broken tree list\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], COMMIT_ENV);
  assert.equal(r.status, 1, `expected a box-gate FAIL (exit 1), got ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /^box-gate: box gate FAILED on box-test \(exit [1-9][0-9]*\); branch work unmoved$/m, r.stdout);

  const boxDirs = boxRunDirs(world);
  assert.equal(boxDirs.length, 1, `expected one remote run dir, got: ${boxDirs.join(', ')}`);
  const log = fs.readFileSync(path.join(boxDirs[0], 'run.log'), 'utf8');
  assert.match(log, /cannot read the dependency tree list/, `the box log does not name the failure:\n${log}`);
  assert.match(log, /lib-tree-subs/, log);
  assert.match(log, /TREE_SUBS/, log);

  // It died before its first install -- provisioning nothing silently is the failure mode this
  // guards -- and the branch is untouched (a box FAIL never moves it).
  assert.deepEqual(nmCacheEntries(world), [], 'a run with no readable tree list still provisioned something');
  assert.equal(git(world.laptop, ['rev-parse', 'work']), p1);
});

// ── 2-parent merge index ──────────────────────────────────────────────────

test('a 2-parent merge index commits through the box hook and moves the branch', () => {
  const world = makeWorld();
  setupBox(world);
  const toolsBefore = boxToolsSnapshot(world);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'laptop.txt', 'from the laptop\n');
  git(world.laptop, ['commit', '-qm', 'laptop side']);
  git(world.laptop, ['checkout', '-q', '-b', 'side', 'main']);
  stage(world, 'side.txt', 'from the side\n');
  git(world.laptop, ['commit', '-qm', 'side branch']);
  git(world.laptop, ['checkout', '-q', 'work']);
  git(world.laptop, ['merge', '--no-commit', 'side']);

  const tree = git(world.laptop, ['write-tree']);
  const p1 = git(world.laptop, ['rev-parse', 'HEAD']);
  const p2 = git(world.laptop, ['rev-parse', 'MERGE_HEAD']);
  const message = stageMessage(world, 'Merge side into work\n\nThe gate on the box decides.\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], COMMIT_ENV);
  assert.equal(r.status, 0, `commit exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /box-gate: committed [0-9a-f]{40} on box-test/);

  const head = git(world.laptop, ['rev-parse', 'HEAD']);
  assert.notEqual(head, p1, 'the laptop branch did not move');

  // tree == the tree that was staged, parents == (HEAD, MERGE_HEAD) in order.
  assert.equal(git(world.laptop, ['rev-parse', `${head}^{tree}`]), tree);
  assert.equal(git(world.laptop, ['rev-list', '--parents', '-n1', head]).split(' ').join(' '), `${head} ${p1} ${p2}`);

  // The pending merge is closed and the message carries the box's provenance trailer.
  assert.equal(fs.existsSync(git(world.laptop, ['rev-parse', '--git-path', 'MERGE_HEAD']).trim()), false, 'MERGE_HEAD still present');
  const body = git(world.laptop, ['log', '-1', '--format=%B', head]);
  assert.match(body, /^Gate-Host: host-[0-9a-f]{8} macOS \S+ node v\S+$/m, `no Gate-Host trailer in:\n${body}`);
  // The trailer never carries the box's own hostname (a Mac's default name embeds its owner's account).
  assert.equal(body.includes(os.hostname().split('.')[0]), false, `the Gate-Host trailer leaks the hostname:\n${body}`);
  assert.equal(body.trimEnd().split('\n').pop().startsWith('Gate-Host: '), true, 'the trailer is not the last line');
  assert.match(body, /The gate on the box decides/);

  // Success removes the throwaway worktree on the box (box_wt_cleanup, from the EXIT trap).
  assert.deepEqual(boxWtDirs(world), [], `box worktree not cleaned up: ${boxWtDirs(world)}`);

  assert.equal(boxToolsSnapshot(world), toolsBefore, 'the box checkout <boxHome>/src/project was modified');
});

// ── --keep ───────────────────────────────────────────────────────────────────────

test('--keep leaves the box worktree in place after a successful commit', () => {
  const world = makeWorld();
  setupBox(world);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'kept.txt', 'keep me\n');
  const message = stageMessage(world, 'Kept run\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message, '--keep'], COMMIT_ENV);
  assert.equal(r.status, 0, `commit exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  const dirs = boxWtDirs(world);
  assert.equal(dirs.length, 1, `expected one kept worktree, found: ${dirs.join(', ')}`);
  assert.equal(
    git(path.join(boxWtRoot(world), dirs[0]), ['rev-parse', 'HEAD']),
    git(world.laptop, ['rev-parse', 'HEAD']),
    'the kept worktree is not at the commit the laptop moved to',
  );
});

// ── index moves mid-run ───────────────────────────────────────────────────

test('the laptop index moving while the box runs aborts with exit 3 and keeps the box commit', () => {
  const world = makeWorld();
  setupBox(world);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'laptop.txt', 'staged by the laptop\n');
  const tree = git(world.laptop, ['write-tree']);
  const p1 = git(world.laptop, ['rev-parse', 'HEAD']);
  const message = stageMessage(world, 'Plain change\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], {
    ...COMMIT_ENV,
    BOX_GATE_TEST_MUTATE_LAPTOP: world.laptop,
  });
  assert.equal(r.status, 3, `expected exit 3, got ${r.status}\n${r.stdout}\n${r.stderr}`);

  // Branch unmoved, index still the one the laptop now has (the shipped tree is gone).
  assert.equal(git(world.laptop, ['rev-parse', 'work']), p1);
  assert.equal(git(world.laptop, ['rev-parse', 'HEAD']), p1);
  assert.notEqual(git(world.laptop, ['write-tree']), tree);

  // The box commit is kept for inspection.
  const resultRefs = boxGateRefs(world).split('\n').filter((line) => line.endsWith('-result'));
  assert.equal(resultRefs.length, 1, `expected one result ref, got: ${resultRefs.join(', ')}`);
  const boxCommit = git(world.laptop, ['rev-parse', resultRefs[0]]);
  assert.equal(git(world.laptop, ['rev-parse', `${boxCommit}^{tree}`]), tree, 'the kept box commit is not the shipped tree');

  // The result ref exists, so the worktree holds nothing a ref does not: exit 3 removes it.
  assert.deepEqual(boxWtDirs(world), [], 'the exit-3 path left a box worktree behind');
});

// ── hook FAIL on the box ──────────────────────────────────────────────────

test('a hook FAIL on the box gives exit 1, prints the verdict lines, and leaves the branch alone', () => {
  const world = makeWorld();
  setupBox(world);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'laptop.txt', 'staged by the laptop\n');
  const p1 = git(world.laptop, ['rev-parse', 'HEAD']);
  const message = stageMessage(world, 'Plain change\n');
  const failMarker = path.join(world.boxHome, 'gate-fails');
  fs.writeFileSync(failMarker, 'fail\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], {
    ...COMMIT_ENV,
    BOX_GATE_TEST_FAIL_MARKER: failMarker,
  });
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /^\[test-gate\] VERDICT: FAIL \(ctm-unit\)$/m);
  assert.match(r.stdout, /run\.log/);
  assert.equal(git(world.laptop, ['rev-parse', 'work']), p1, 'the branch moved on a box FAIL');
  assert.equal(git(world.laptop, ['rev-parse', 'HEAD']), p1);

  // The run removed its own failed-run worktree; the shipped tree survives at the run ref.
  const runDirs = boxRunDirs(world);
  assert.equal(runDirs.length, 1, `expected one remote run dir, got: ${runDirs.join(', ')}`);
  const runId = path.basename(runDirs[0]);
  assert.deepEqual(boxWtDirs(world), [], 'a FAILED run left its box worktree behind');
  assert.match(
    boxGateRefs(world),
    new RegExp(`^refs/box-gate/${escapeRe(runId)}$`, 'm'),
    'refs/box-gate/<run-id> must survive the failed-run worktree removal',
  );
  assert.match(r.stdout, /the box worktree was removed; to inspect the run, recreate it: git -C \S+ worktree add --detach \S+ refs\/box-gate\/\S+/);

  // The removal line is in the box log, and `^EXIT=` is still its LAST line.
  const log = fs.readFileSync(path.join(runDirs[0], 'run.log'), 'utf8');
  assert.match(log, /^box-gate: removed failed-run worktree .* \(tree kept at refs\/box-gate\/\S+\)$/m, log);
  assert.equal(log.trimEnd().split('\n').pop(), `EXIT=1`, `the EXIT= line is not last:\n${log}`);
});

test('--keep on a FAILED run keeps the box worktree for inspection', () => {
  const world = makeWorld();
  setupBox(world);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'laptop.txt', 'staged by the laptop\n');
  const message = stageMessage(world, 'Plain change\n');
  const failMarker = path.join(world.boxHome, 'gate-fails');
  fs.writeFileSync(failMarker, 'fail\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message, '--keep'], {
    ...COMMIT_ENV,
    BOX_GATE_TEST_FAIL_MARKER: failMarker,
  });
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /^box-gate: kept the box worktree \S+ \(--keep\)$/m);
  const dirs = boxWtDirs(world);
  assert.equal(dirs.length, 1, `expected one kept worktree, found: ${dirs.join(', ')}`);

  // KEEP was passed to the box script as its 10th arg, so the box logged NO removal.
  const log = fs.readFileSync(path.join(boxRunDirs(world)[0], 'run.log'), 'utf8');
  assert.doesNotMatch(log, /removed failed-run worktree/, log);
  assert.equal(log.trimEnd().split('\n').pop(), `EXIT=1`, `the EXIT= line is not last:\n${log}`);
});

// ── doctor environment checks ─────────────────────────────────────────────

test('doctor FAILs when the box node version differs from the laptop pin', () => {
  const world = makeWorld();
  setupBox(world);

  // A box whose tools/node-bin.sh resolves to a node reporting another version.
  const fakeNode = path.join(world.root, 'fake-node');
  fs.writeFileSync(fakeNode, FAKE_NODE, { mode: 0o755 });
  fs.writeFileSync(path.join(world.gateRepo, REPO_BIN_DIR, 'node-bin.sh'), `#!/bin/bash\nprintf '%s\\n' "${fakeNode}"\n`);

  const r = runBoxGate(world, ['doctor', '--host', 'box-test'], {
    BOX_GATE_DOCTOR_SKIP: 'ssh gate-repo npm-cli tmp-space playwright',
  });
  assert.notEqual(r.status, 0, `doctor should fail:\n${r.stdout}`);
  assert.match(r.stdout, /^FAIL node .*v0\.0\.1.*$/m);
});

test('doctor FAILs when the box tmpdir has less than 12 GiB free', () => {
  const world = makeWorld();
  setupBox(world);

  const r = runBoxGate(world, ['doctor', '--host', 'box-test'], {
    BOX_GATE_DOCTOR_SKIP: 'ssh gate-repo node npm-cli playwright',
    BOX_GATE_FAKE_FREE_KB: '100',
  });
  assert.notEqual(r.status, 0, `doctor should fail:\n${r.stdout}`);
  assert.match(r.stdout, /^FAIL tmp-space /m);

  // The same run is ok when the injected free space is above the bar.
  const ok = runBoxGate(world, ['doctor', '--host', 'box-test'], {
    BOX_GATE_DOCTOR_SKIP: 'ssh gate-repo node npm-cli playwright',
    BOX_GATE_FAKE_FREE_KB: '50331648',
  });
  assert.equal(ok.status, 0, `doctor should pass:\n${ok.stdout}\n${ok.stderr}`);
  assert.match(ok.stdout, /^ok tmp-space /m);
});

// ── refusals ─────────────────────────────────────────────────────────────────────

test('refuses unmerged paths and the integration branch before shipping anything', () => {
  const world = makeWorld();
  setupBox(world);
  const message = stageMessage(world, 'nope\n');

  // main is refused outright.
  const onMain = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], COMMIT_ENV);
  assert.equal(onMain.status, 2);
  assert.match(onMain.stderr, /refusing: box-gate does not commit the integration branch/);

  // A conflicted merge is refused too.
  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'conflict.txt', 'laptop\n');
  git(world.laptop, ['commit', '-qm', 'laptop side']);
  git(world.laptop, ['checkout', '-q', '-b', 'side', 'main']);
  stage(world, 'conflict.txt', 'side\n');
  git(world.laptop, ['commit', '-qm', 'side branch']);
  git(world.laptop, ['checkout', '-q', 'work']);
  const merge = spawnSync('git', ['merge', 'side'], {
    cwd: world.laptop,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), ...TEST_GIT_ENV },
  });
  assert.notEqual(merge.status, 0, 'expected a conflicted merge');

  const unmerged = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], COMMIT_ENV);
  assert.equal(unmerged.status, 2);
  assert.match(unmerged.stderr, /refusing: unmerged paths present/);
  assert.equal(boxGateRefs(world), '', 'a refusal must not create refs/box-gate/*');
});

// ── BOX_GATE_WAIT_MIN ────────────────────────────────────────────────────────────

// The client's poll budget: BOX_GATE_WAIT_MIN whole minutes at a FIXED 15 s step, so
// WAIT_MIN * 4 tries. It is validated once, before any ssh — a bad value is a usage
// error (64) and the fake ssh never runs. Two test-only seams keep this cheap:
// BOX_GATE_PRINT_WAIT=1 stops right after validation with "wait-min <n> polls <m>", and
// BOX_GATE_TEST_FORCE_TIMEOUT=1 makes the poll give up on its first read, so the timeout
// branch is reachable without waiting out the (default 115 min) budget.

// A file the fake ssh appends to when it is invoked, so "no ssh ran" is observable.
function sshMarkerPath(world) {
  return path.join(world.root, 'ssh-invoked.log');
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('BOX_GATE_WAIT_MIN defaults to 115 min / 460 tries, and the seam itself never sshs', () => {
  const world = makeWorld();
  const marker = sshMarkerPath(world);
  const r = runBoxGate(world, ['commit', '--host', 'box-test'], {
    BOX_GATE_PRINT_WAIT: '1',
    BOX_GATE_TEST_SSH_MARKER: marker,
  });
  assert.equal(r.status, 0, `exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /^box-gate: wait-min 115 polls 460$/m);
  assert.equal(fs.existsSync(marker), false, 'the wait seam must exit before any ssh');
});

test('a valid BOX_GATE_WAIT_MIN is accepted and the run proceeds exactly as before', () => {
  const world = makeWorld();
  setupBox(world);

  const seam = runBoxGate(world, ['commit', '--host', 'box-test'], {
    BOX_GATE_WAIT_MIN: '7',
    BOX_GATE_PRINT_WAIT: '1',
  });
  assert.equal(seam.status, 0, `seam exited ${seam.status}\n${seam.stdout}\n${seam.stderr}`);
  assert.match(seam.stdout, /^box-gate: wait-min 7 polls 28$/m);

  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'waited.txt', 'waited\n');
  const message = stageMessage(world, 'Waited run\n');
  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], {
    ...COMMIT_ENV,
    BOX_GATE_WAIT_MIN: '7',
  });
  assert.equal(r.status, 0, `commit exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /box-gate: committed [0-9a-f]{40} on box-test/);
});

test('an invalid BOX_GATE_WAIT_MIN is a usage error before any ssh', () => {
  for (const bad of ['', '0', '-5', '1.5', 'abc']) {
    const world = makeWorld();
    const marker = sshMarkerPath(world);
    const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', stageMessage(world, 'nope\n')], {
      BOX_GATE_WAIT_MIN: bad,
      BOX_GATE_TEST_SSH_MARKER: marker,
    });
    assert.equal(r.status, 64, `BOX_GATE_WAIT_MIN='${bad}' exited ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.match(
      r.stderr,
      new RegExp(`^box-gate: BOX_GATE_WAIT_MIN must be a positive whole number of minutes \\(got '${escapeRe(bad)}'\\)$`, 'm'),
      `stderr does not name BOX_GATE_WAIT_MIN and '${bad}':\n${r.stderr}`,
    );
    assert.match(r.stderr, /^Usage$/m, `usage was not printed for BOX_GATE_WAIT_MIN='${bad}'`);
    assert.equal(fs.existsSync(marker), false, `ssh ran for BOX_GATE_WAIT_MIN='${bad}'`);
    assert.equal(boxGateRefs(world), '', `BOX_GATE_WAIT_MIN='${bad}' created refs/box-gate/*`);
  }
});

test('--help documents BOX_GATE_WAIT_MIN and still prints the whole header', () => {
  const world = makeWorld();
  const r = runBoxGate(world, ['--help']);
  assert.equal(r.status, 0, `exited ${r.status}\n${r.stderr}`);
  assert.match(r.stdout, /^ {2}BOX_GATE_WAIT_MIN {2,}\S/m);
  // A stale usage() line range silently truncates the block: its LAST line must survive.
  assert.match(r.stdout, /^Never runs launchctl and never kills processes by pattern\.$/m);
});

test('a client timeout prints the resume recipe and exits 2 without moving the branch', () => {
  const world = makeWorld();
  setupBox(world);
  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'resume.txt', 'resume\n');
  const tree = git(world.laptop, ['write-tree']);
  const p1 = git(world.laptop, ['rev-parse', 'HEAD']);
  const message = stageMessage(world, 'Resume me\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], {
    ...COMMIT_ENV,
    BOX_GATE_TEST_FORCE_TIMEOUT: '1',
  });
  assert.equal(r.status, 2, `expected exit 2, got ${r.status}\n${r.stdout}\n${r.stderr}`);

  const started = r.stdout.match(/^box-gate: run (\S+): tree (\S+) parent (\S+)$/m);
  assert.ok(started, `no run line in:\n${r.stdout}`);
  const runId = started[1];
  assert.equal(started[2], tree);
  assert.equal(started[3], p1);

  const runDir = path.join(world.boxHome, 'ws', 'tools-ci', 'gate-runs', runId);
  assert.match(r.stderr, /^box-gate: TIMEOUT: the box gate keeps running on box-test - run \S+$/m);
  assert.ok(
    r.stderr.includes(`timed out after 115 min waiting for the box gate; log: box-test:${runDir}/run.log`),
    `no configured-minutes timeout message:\n${r.stderr}`,
  );
  assert.ok(r.stderr.includes(`grep -m1 '^EXIT=' ${runDir}/run.log`), `no wait-for-EXIT step:\n${r.stderr}`);
  assert.ok(r.stderr.includes(`refs/box-gate/${runId}-result`), `no result ref:\n${r.stderr}`);
  assert.ok(r.stderr.includes(`--not ${p1}`), `no bundle --not <p1>:\n${r.stderr}`);
  assert.ok(r.stderr.includes(`= ${tree}`), `the shipped tree is not printed:\n${r.stderr}`);
  assert.ok(r.stderr.includes(`git update-ref refs/heads/work "$c1" ${p1}`), `no branch move:\n${r.stderr}`);
  assert.ok(r.stderr.includes('git merge --quit'), `no merge step:\n${r.stderr}`);
  assert.ok(r.stderr.includes('second parent: none'), `the merge note is missing:\n${r.stderr}`);
  assert.ok(r.stderr.includes('EXIT=<anything else>: the gate FAILED - branch work stays'), `no failed-gate step:\n${r.stderr}`);

  assert.equal(git(world.laptop, ['rev-parse', 'work']), p1, 'the branch moved on a client timeout');
  assert.equal(git(world.laptop, ['rev-parse', 'HEAD']), p1);
});

test('a timeout on a 2-parent merge prints both parents in the resume recipe', () => {
  const world = makeWorld();
  setupBox(world);
  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'laptop.txt', 'from the laptop\n');
  git(world.laptop, ['commit', '-qm', 'laptop side']);
  git(world.laptop, ['checkout', '-q', '-b', 'side', 'main']);
  stage(world, 'side.txt', 'from the side\n');
  git(world.laptop, ['commit', '-qm', 'side branch']);
  git(world.laptop, ['checkout', '-q', 'work']);
  git(world.laptop, ['merge', '--no-commit', 'side']);
  const p1 = git(world.laptop, ['rev-parse', 'HEAD']);
  const p2 = git(world.laptop, ['rev-parse', 'MERGE_HEAD']);
  const message = stageMessage(world, 'Merge timeout\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], {
    ...COMMIT_ENV,
    BOX_GATE_TEST_FORCE_TIMEOUT: '1',
  });
  assert.equal(r.status, 2, `expected exit 2, got ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.ok(r.stderr.includes(`--not ${p1} ${p2}`), `bundle step lacks the second parent:\n${r.stderr}`);
  assert.ok(r.stderr.includes(`"$c1 ${p1} ${p2}"`), `parents check lacks the second parent:\n${r.stderr}`);
  assert.ok(r.stderr.includes(`git update-ref refs/heads/work "$c1" ${p1}`), `no branch move:\n${r.stderr}`);
  assert.ok(r.stderr.includes(`second parent: ${p2}`), `the merge note lacks p2:\n${r.stderr}`);
  assert.equal(git(world.laptop, ['rev-parse', 'work']), p1, 'the branch moved on a client timeout');
});

// ── The box relay + sender ledger ──────────────────────────────────────────
// Design: the box relay's early-verdict wake contract.
// A box run used to be invisible locally until its own EXIT= landed. The two cases that
// pin the early relay itself and completed.json on EVERY exit path each
// wait out a REAL 15 s client poll step of tools/box-gate.sh, so they live in the
// integration tier (tests-integration/box-gate-relay.test.js). The cases here pin the
// other two halves of the fix: the sender.json ledger entry, and that all of it
// is ADVISORY -- a record that cannot be written changes nothing about box-gate.

const SENDER_SESSION = 'sender-session-under-test';

// The sender ledger entry rides the transfer tar into the REMOTE run dir, so a
// box run records who sent it (the admission data).
test('the transferred run dir carries sender.json with the sender ledger fields', async () => {
  await yieldToReporter();
  const world = makeWorld();
  setupBox(world);
  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'sent.txt', 'sent\n');
  const message = stageMessage(world, 'Sender ledger\n');

  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], {
    ...COMMIT_ENV,
    CLAUDE_CODE_SESSION_ID: SENDER_SESSION,
  });
  assert.equal(r.status, 0, `commit exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  const boxDirs = boxRunDirs(world);
  assert.equal(boxDirs.length, 1, `expected one remote run dir, got: ${boxDirs.join(', ')}`);
  const file = path.join(boxDirs[0], 'sender.json');
  assert.equal(fs.lstatSync(file).mode & 0o777, 0o600, 'sender.json is not 0600');

  const sender = readJson(file);
  assert.equal(sender.schemaVersion, 1);
  assert.equal(sender.senderHost, os.hostname().split('.')[0], 'senderHost must be `hostname -s`');
  assert.equal(sender.senderSessionId, SENDER_SESSION);
  assert.equal(typeof sender.senderPid, 'number');
  assert.ok(Number.isInteger(sender.senderPid) && sender.senderPid > 0, `senderPid: ${sender.senderPid}`);
  assert.equal(typeof sender.sentAtMs, 'number');
  assert.ok(Number.isInteger(sender.sentAtMs) && sender.sentAtMs > 1_700_000_000_000, `sentAtMs: ${sender.sentAtMs}`);
});

// The record is ADVISORY. With tools/gate-run-record.js
// unable to write at all, box-gate's exit code and stdout are byte-for-byte what a
// healthy record produces.
test('an unwritable run-record root changes neither box-gate exit code nor stdout', async () => {
  await yieldToReporter();
  const makeCase = () => {
    const world = makeWorld();
    setupBox(world);
    git(world.laptop, ['checkout', '-q', '-b', 'work']);
    stage(world, 'same.txt', 'same\n');
    return { world, message: stageMessage(world, 'Same change\n') };
  };

  const broken = makeCase();
  // XDG_STATE_HOME naming a FILE: mkdir -p fails, so `start` cannot run at all.
  const blocked = path.join(broken.world.root, 'state-is-a-file');
  fs.writeFileSync(blocked, 'not a directory\n');
  const broke = runBoxGate(broken.world, ['commit', '--host', 'box-test', '-F', broken.message], {
    ...COMMIT_ENV,
    XDG_STATE_HOME: blocked,
  });

  const good = makeCase();
  const ok = runBoxGate(good.world, ['commit', '--host', 'box-test', '-F', good.message], COMMIT_ENV);

  assert.match(broke.stderr, /\[test-gate\] run-record: /, `the record was never exercised:\n${broke.stderr}`);
  assert.equal(broke.status, ok.status, `exit code changed: ${broke.status} vs ${ok.status}\n${broke.stdout}\n${broke.stderr}`);
  assert.equal(
    normalizeRun(broke.stdout, broken.world),
    normalizeRun(ok.stdout, good.world),
    'stdout changed when the run record could not be written',
  );
  assert.deepEqual(localRunDirs(broken.world), [], 'a broken record root produced a record anyway');
});

// ── cancel ───────────────────────────────────────────────────────────────────────
// `tools/box-gate.sh cancel <run-id>` stops a box run that is still in flight. A run is
// started as its OWN session (POSIX::setsid through perl -- macOS has no setsid(1)) and
// writes $RUNS_DIR/<run-id>/box.pid as its first statements: pid, pgid, and the
// `ps -o lstart=` identity the rest of this repo uses. cancel re-proves that identity
// (a reused pid is signalled not at all) and then signals EXACTLY the groups that run
// created -- the leader's own group plus the own group of every live descendant, which is
// the TERM path a gate started under tools/bounded.js sits behind. The box worktree and
// refs/box-gate/<run-id> are LEFT in place.
//
// The cases below run against fixture runs: a real process tree started the way cmd_commit
// starts one (nohup + perl's setsid, so the run's group holds this run alone), with a real
// box.pid. They never touch the network, never reached a real machine, and spawn nothing
// that outlives the case (`t.after` reaps, per pid, only what the process table still proves
// is this fixture -- see the reap-identity section below).

// cancel reads the process table -- `ps -o lstart= -p <pid>` for the identity, `ps -A -o
// pid=,ppid=,pgid=` for the tree it walks. A sandbox that refuses to exec ps (Codex CLI's
// seatbelt profile does: `/bin/ps: Operation not permitted`) can exercise neither, so the
// cases that assert on a real group declare the capability instead of passing or failing
// for the wrong reason (the same shape tests/durable-job.test.js uses for systemd).
const PS_SKIP = (() => {
  const probe = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return !probe.error && probe.status === 0 ? false : 'ps is not executable here: cancel needs the process table';
})();

// The fixture run's own script, in the real record format. `MODE` decides what the tree does
// with SIGTERM: 'term' records it in term.marker (so a KILL is distinguishable from a TERM),
// 'stubborn' ignores it outright (so nothing but the escalation can end that group).
const FIXTURE_BOX_SCRIPT = `#!/bin/bash
set -u
RUN_DIR=$1; HOLD=$2; MODE=$3
BOX_PID=$$
BOX_PGID="$(LC_ALL=C TZ=UTC ps -o pgid= -p "$$" 2>/dev/null | tr -d ' ')"
BOX_START="$(LC_ALL=C TZ=UTC ps -o lstart= -p "$$" 2>/dev/null | tr -s ' ' | sed -e 's/^ //' -e 's/ *$//')"
printf 'pid=%s\\npgid=%s\\nstart=%s\\n' "$BOX_PID" "$BOX_PGID" "$BOX_START" > "$RUN_DIR/box.pid.tmp.$$"
mv "$RUN_DIR/box.pid.tmp.$$" "$RUN_DIR/box.pid"
mkdir -p "$HOLD"
# A child in its OWN process group (its own session), which is where a bounded gate lives.
perl -MPOSIX -e 'POSIX::setsid() or die "setsid: $!"; if ($ARGV[1] eq "stubborn") { $SIG{TERM} = "IGNORE" } else { $SIG{TERM} = sub { open(my $m, ">", $ARGV[0]) or die $!; print $m "TERM\\n"; close $m; exit 0 } } sleep 300;' "$HOLD/term.marker" "$MODE" &
echo $! > "$HOLD/owngroup.pid"
# A grandchild in the LEADER's group (deliberately no setsid of its own).
sleep 300 &
echo $! > "$HOLD/samegroup.pid"
sleep 300
`;

function readKeyValues(file) {
  return Object.fromEntries(
    fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }),
  );
}

function isGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    throw error;
  }
}

// One identity-checked pid at a time. A process that exited between the snapshot and this
// call answers ESRCH and is simply gone; any other error (EPERM in particular) means the
// identity check selected the wrong process and is never swallowed.
function killQuietly(target) {
  try {
    process.kill(target, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

// ── reap identity ───────────────────────────────────────────────────────────────
// reap runs in `t.after`, after the case's own box-gate run. By then the fixture's pids may
// be recycled: the recorded pids were SIGKILLed after the run had
// already exited and one of them came back EPERM because another user now owned it. Had the
// new owner been this user, reap would have silently killed an unrelated process. The rule
// below is therefore: kill a process only while the process table PROVES it is still this
// fixture -- our uid, a recorded pid or a recorded group, a start no earlier than the
// LEADER's own recorded start (the run's only trustworthy lower bound; START_DRIFT_S of ps
// drift allowed), the recorded start (within that drift) for a recorded pid, and one of the fixture's own command lines. Group ids are never
// signalled: a group kill cannot be identity-checked.

// `ps -o lstart=` prints the fixed-width shape ("Mon Nov  9 15:53:06 2026"), so
// squeeze-and-trim makes a recorded start and a snapshot start directly comparable -- the
// same normalisation tools/box-gate.sh uses for its own identity check.
function normalizeStart(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

const LSTART_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Mon Nov 9 15:53:06 2026" -> "2026-11-09T15:53:06" (null when the shape is unknown).
// The weekday is dropped: only the instant matters, and a sortable key keeps the comparison
// independent of Date.parse's locale leniency. Unknown is never "old": it compares false.
function startKey(value) {
  const m = /^\S+ (\S+) (\d+) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(normalizeStart(value));
  if (!m) return null;
  const month = LSTART_MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  return `${m[6]}-${String(month + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}T${m[3]}:${m[4]}:${m[5]}`;
}

// Linux `ps -o lstart` computes a start from boot time plus clock ticks, so two reads of the
// SAME process can land a second apart on a loaded host. One second is drift; anything more is
// a different process. Unknown is still never "old" or "same".
const START_DRIFT_S = 1;

function startSeconds(value) {
  const key = startKey(value);
  if (key === null) return null;
  const ms = Date.parse(`${key}Z`);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function startAtOrAfter(start, floor) {
  const at = startSeconds(start);
  const floorAt = startSeconds(floor);
  return at !== null && floorAt !== null && at >= floorAt - START_DRIFT_S;
}

function sameStart(a, b) {
  const at = startSeconds(a);
  const bt = startSeconds(b);
  return at !== null && bt !== null && Math.abs(at - bt) <= START_DRIFT_S;
}

// One row of `ps -A -o pid=,pgid=,uid=,lstart=,command=`: lstart is five whitespace-
// separated fields, everything after them is the command. A row whose start is not a real
// lstart is dropped -- it can never be proven ours.
function parsePsRow(line) {
  const head = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
  if (!head) return null;
  const fields = head[4].split(/\s+/);
  if (fields.length < 6) return null;
  const start = fields.slice(0, 5).join(' ');
  if (startKey(start) === null) return null;
  return {
    pid: Number(head[1]),
    pgid: Number(head[2]),
    uid: Number(head[3]),
    start,
    command: fields.slice(5).join(' '),
  };
}

// ONE snapshot of the whole process table, in the columns the identity rules need, under the
// same LC_ALL=C TZ=UTC the run record uses. null when ps cannot run here (the capability
// PS_SKIP declares): with no process table nothing is provably ours, and reap kills nothing.
function psSnapshot() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,uid=,lstart=,command='], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return null;
  return r.stdout.split('\n').map(parsePsRow).filter(Boolean);
}

// The fixture's own command lines: the leader (`bash <script> ...`), the perl exec wrapper
// (it carries <script> too), the perl setsid child (its argv carries <hold>/term.marker), and
// the plain `sleep 300` the script backgrounds -- the one the fixture never records by pid.
function isFixtureCommand(command, identity) {
  if (command.includes(identity.scriptPath)) return true;
  if (command.includes(path.join(identity.holdDir, 'term.marker'))) return true;
  return command === 'sleep 300' || command.endsWith('/sleep 300');
}

// The pure selector: given ONE snapshot and the run's identity, the pids that are PROVABLY
// still this fixture. Everything else -- a reused pid, another user's process, a process from
// before the run, a process that merely shares a group id -- is left completely alone.
function fixtureVictims(snapshot, identity) {
  // The lower bound is the LEADER'S OWN recorded lstart (`box.pid`'s `start`), never a wall
  // clock read around spawn: the fixture writes box.pid only once it is already running, so a
  // `date` taken at spawn time can postdate the leader -- and a floor that postdates it
  // excludes the run's own live descendants, which then never get reaped (the hang: every
  // assertion passed while the fixture's child was still alive). An identity with
  // no provable leader start proves nothing about any row, so it selects nothing at all.
  const floor = identity && identity.leader ? identity.leader.start : null;
  if (startKey(floor) === null) return [];
  const recorded = [identity.leader, identity.ownGroup, identity.sameGroup].filter(Boolean);
  const groups = new Set(recorded.map((r) => r.pgid).filter((g) => Number.isInteger(g)));
  const victims = new Set();
  for (const row of snapshot) {
    if (row.uid !== identity.uid) continue;
    const rec = recorded.find((r) => r.pid === row.pid);
    if (!rec && !groups.has(row.pgid)) continue;
    if (!startAtOrAfter(row.start, floor)) continue;
    if (!isFixtureCommand(row.command, identity)) continue;
    // A recorded pid must still be the SAME process, not just one wearing its pid.
    if (rec && !sameStart(row.start, rec.start)) continue;
    victims.add(row.pid);
  }
  return [...victims].sort((a, b) => a - b);
}

// Start a fixture box run and wait until its tree is up. The pids come from the run's own
// box.pid and from the two files the tree writes, so nothing here guesses a process id.
async function startFixtureRun(world, mode) {
  const runId = '20260301T000000Z-1';
  const runDir = path.join(world.boxHome, 'ws', 'tools-ci', 'gate-runs', runId);
  const hold = path.join(world.root, 'hold');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(hold, { recursive: true });
  const script = path.join(world.root, 'fixture-box.sh');
  fs.writeFileSync(script, FIXTURE_BOX_SCRIPT, { mode: 0o755 });

  const log = fs.openSync(path.join(runDir, 'run.log'), 'a');
  const child = spawn(
    'perl',
    ['-MPOSIX', '-e', 'POSIX::setsid() or die "setsid: $!"; exec @ARGV', '--', 'bash', script, runDir, hold, mode],
    { cwd: world.root, env: boxGateEnv(world), stdio: ['ignore', log, log] },
  );
  fs.closeSync(log);
  // Registered the instant the child exists, so the event can never be missed (a listener
  // added later would hang on a child that had already closed). `close` -- not `exit` -- is
  // the causal proof that the process is gone AND its stdio is closed, which is what makes a
  // passed cleanup mean this case owns no live handle.
  const closed = new Promise((resolve) => child.once('close', resolve));

  await waitFor(
    () => fs.existsSync(path.join(runDir, 'box.pid')) && fs.existsSync(path.join(hold, 'samegroup.pid')),
    { intervalMs: 50, label: `the fixture run in ${runDir} writes box.pid and its process tree` },
  );
  const boxPid = readKeyValues(path.join(runDir, 'box.pid'));
  // The two trees' own identities, read from the live process table the moment the pid files
  // are there -- a null start (no process table here) is simply never provable, so it is
  // never a victim.
  const snapshot = psSnapshot();
  const liveIdentity = (pid, fallbackPgid) => {
    const row = snapshot ? snapshot.find((r) => r.pid === pid) : null;
    return { pid, pgid: row ? row.pgid : (fallbackPgid || null), start: row ? row.start : null };
  };
  const run = {
    runId,
    runDir,
    hold,
    child,
    leader: Number(boxPid.pid),
    ownGroup: Number(fs.readFileSync(path.join(hold, 'owngroup.pid'), 'utf8').trim()),
    sameGroup: Number(fs.readFileSync(path.join(hold, 'samegroup.pid'), 'utf8').trim()),
  };
  run.identity = {
    uid: process.getuid(),
    scriptPath: script,
    holdDir: hold,
    // The leader records its own pgid/start in box.pid; the two children are read live above.
    leader: { pid: run.leader, pgid: Number(boxPid.pgid) || run.leader, start: normalizeStart(boxPid.start) || null },
    ownGroup: liveIdentity(run.ownGroup, run.ownGroup),
    sameGroup: liveIdentity(run.sameGroup, Number(boxPid.pgid) || run.leader),
  };
  // Every case owns what it started, but only what it can PROVE is still its own: the
  // snapshot decides, by pid (never by group -- a group kill cannot be identity-checked, and
  // on darwin killpg() of a group whose only member was just SIGKILLed by pid (still exiting)
  // answers EPERM, not ESRCH — a load-dependent flake in the pid-then-group order that the
  // group-then-pid order does not show).
  // An EPERM here is not an accident to swallow: it means the identity check was wrong.
  // `reap` is async and ends by awaiting the child's own `close`: returning only after the
  // handle this case spawned has really closed is what makes a passed cleanup evidence that
  // nothing of this case is left running. `reapFixtureRun` ends the spawned leader through
  // node's own handle first, so `close` always settles; everything else it kills only on
  // snapshot-proven identity.
  run.reap = async () => {
    reapFixtureRun({ child, identity: run.identity, rows: psSnapshot() });
    await closed;
  };
  return run;
}

// The reap rule, separate from the fixture so it can be proven on its own:
//   1. the leader THIS case spawned is ended through node's own handle first. While node has not
//      reaped it its pid cannot be recycled, so this needs no snapshot -- and a live child left
//      behind is a ref'd handle that keeps the test process from ever exiting — a snapshot that
//      never selects the leader leaves the process hung until its phase times out);
//   2. everything else is killed one pid at a time, only while ONE snapshot proves it is still
//      this fixture (fixtureVictims). The spawned leader's pid is skipped there: alive, step 1
//      ended it; gone, the pid is already up for recycling. `rows` null (no process table)
//      means step 1 only.
function reapFixtureRun({ child, identity, rows }) {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  if (!rows) return;
  for (const pid of fixtureVictims(rows, identity)) {
    if (child && pid === child.pid) continue;
    killQuietly(pid);
  }
}

// ── reap identity (the red-first case) ───────────────────────────────────────────
// The fixture run above reaps itself through `fixtureVictims`: the pids and groups recorded
// at start are NOT authority to kill, only the process table is. These two snapshots are the
// two worlds that matter -- a loaded host where the pids came back as somebody else's
// processes, and the same run still alive -- fed to the selector as plain rows.
test('reap never kills a recycled pid', () => {
  const identity = {
    uid: process.getuid(),
    scriptPath: '/tmp/box-gate-fixture/fixture-box.sh',
    holdDir: '/tmp/box-gate-fixture/hold',
    // What a run records for itself: the leader's own `box.pid` lstart, plus the starts read
    // live for its two children -- all inside the same second, which is the normal shape (a
    // second of lstart resolution cannot separate them).
    leader: { pid: 4101, pgid: 4101, start: 'Mon Nov  9 15:53:07 2026' },
    ownGroup: { pid: 4102, pgid: 4102, start: 'Mon Nov  9 15:53:07 2026' },
    sameGroup: { pid: 4103, pgid: 4101, start: 'Mon Nov  9 15:53:07 2026' },
    // The wall clock an earlier revision read around spawn, deliberately ONE SECOND LATER
    // than every recorded start below. The fixture writes box.pid only once it is already
    // running, so `date` at spawn time postdates the leader; floored on that, the run's own
    // live tree was never selected and so never reaped (the hang). The selector
    // must not consult it: this field IS the regression, kept here as plain data.
    runStart: 'Mon Nov  9 15:53:08 2026',
  };
  const row = (pid, pgid, uid, start, command) => ({ pid, pgid, uid, start, command });
  const bashLeader = `bash ${identity.scriptPath} /runs/x ${identity.holdDir} term`;
  const perlChild = `perl -MPOSIX -e 'POSIX::setsid() or die; sleep 300;' `
    + `${path.join(identity.holdDir, 'term.marker')} term`;

  // The run exited; its pids came back. NOTHING here may be killed.
  const recycled = [
    // The recorded leader pid, now another user's process (a recycled pid came back EPERM).
    row(4101, 4101, identity.uid + 1, 'Mon Nov  9 15:53:07 2026', bashLeader),
    // The recorded sameGroup pid, our uid, but started AFTER the run recorded it and running
    // something else: a recycled `node server.js` sitting in the fixture's own group.
    row(4103, 4101, identity.uid, 'Mon Nov  9 16:02:44 2026', 'node server.js'),
    // The recorded own-group pid, recycled by a SECOND run of this same fixture: the same
    // command as our own child, our uid, inside this run's window. Only the exact recorded
    // start separates the two, so this one is excluded on that identity alone.
    row(4102, 4102, identity.uid, 'Mon Nov  9 15:53:09 2026', perlChild),
    // A process only in the leader's group, started during the run, with a stranger's command.
    row(4200, 4101, identity.uid, 'Mon Nov  9 15:53:10 2026', 'node server.js'),
    // Our uid, our group, but older than this run: also not ours.
    row(4201, 4101, identity.uid, 'Mon Nov  9 12:00:00 2026', 'sleep 300'),
    // Two seconds OLDER than the leader, in its group, wearing the fixture's own command: no
    // descendant can predate its leader by more than one second of ps drift (START_DRIFT_S),
    // so this is a recycled pid too and is excluded.
    row(4203, 4101, identity.uid, 'Mon Nov  9 15:53:05 2026', 'sleep 300'),
    // The fixture's own unrecorded background sleeper, still in the leader's group: OURS, and
    // the only victim here -- not recording it by pid is exactly why the group rule exists.
    row(4202, 4101, identity.uid, 'Mon Nov  9 15:53:08 2026', 'sleep 300'),
  ];
  assert.deepEqual(fixtureVictims(recycled, identity), [4202], 'a recycled pid was selected for SIGKILL');

  // The same run, still live: the identity rules spare nothing that really is the fixture.
  // This is the red-first half: every row sits at the LEADER's recorded start while the
  // legacy wall clock above is a second later, so a selector floored on the wall clock
  // selects nothing here and leaves the whole tree running.
  const live = [
    row(4101, 4101, identity.uid, 'Mon Nov  9 15:53:07 2026', bashLeader),
    row(4102, 4102, identity.uid, 'Mon Nov  9 15:53:07 2026', perlChild),
    row(4103, 4101, identity.uid, 'Mon Nov  9 15:53:07 2026', 'sleep 300'),
  ];
  assert.deepEqual(fixtureVictims(live, identity), [4101, 4102, 4103], 'a live fixture process was spared');

  // An identity with no provable leader start -- no leader at all, or a start that is not an
  // lstart -- proves nothing about anything: even rows that look exactly like this fixture
  // are left alone (the cleanup then hangs on its own handle, which the hang guard reports).
  for (const leader of [null, { pid: 4101, pgid: 4101, start: 'not-a-start' }, { pid: 4101, pgid: 4101, start: null }]) {
    assert.deepEqual(
      fixtureVictims(live, { ...identity, leader }),
      [],
      `an unprovable leader selected victims: ${JSON.stringify(leader)}`,
    );
  }
});

// Linux `ps -o lstart` derives a start from boot time plus ticks, so two reads of the SAME process
// can differ by a second under load — and a drifted leader that is never selected leaves its ref'd
// handle holding the test process open. One second of drift is still the same process; a recycled
// pid is minutes apart.
test('reap identity tolerates one second of ps start drift and nothing more', () => {
  const identity = {
    uid: process.getuid(),
    scriptPath: '/tmp/box-gate-fixture/fixture-box.sh',
    holdDir: '/tmp/box-gate-fixture/hold',
    leader: { pid: 4101, pgid: 4101, start: 'Mon Nov  9 15:53:07 2026' },
    ownGroup: { pid: 4102, pgid: 4102, start: 'Mon Nov  9 15:53:07 2026' },
    sameGroup: { pid: 4103, pgid: 4101, start: 'Mon Nov  9 15:53:07 2026' },
  };
  const bashLeader = `bash ${identity.scriptPath} /runs/x ${identity.holdDir} term`;
  const row = (pid, pgid, start, command) => ({ pid, pgid, uid: identity.uid, start, command });
  // The floor is the leader's own recorded start (15:53:07). The live leader read back one second
  // later, and a sleeper read one second before that floor: both are drift, both are ours.
  assert.deepEqual(fixtureVictims([
    row(4101, 4101, 'Mon Nov  9 15:53:08 2026', bashLeader),
    row(4202, 4101, 'Mon Nov  9 15:53:06 2026', 'sleep 300'),
  ], identity), [4101, 4202], 'a one-second ps drift hid a live fixture process');
  // Two seconds is no longer drift: a recorded pid two seconds off, or a process two seconds
  // older than the leader, is not provably ours.
  assert.deepEqual(fixtureVictims([
    row(4101, 4101, 'Mon Nov  9 15:53:09 2026', bashLeader),
    row(4202, 4101, 'Mon Nov  9 15:53:05 2026', 'sleep 300'),
  ], identity), [], 'drift tolerance widened past one second');
});

// The child this case spawned is the one process node can always prove is its own: its pid
// cannot be recycled until node reaps it. reap ends it through the handle FIRST, whatever the
// snapshot says -- a live child left behind is a ref'd handle and the test process never exits.
test('reap ends its own spawned child through the handle even when the snapshot proves nothing', async () => {
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  const identity = {
    uid: process.getuid() + 1, // nothing in any snapshot can match this identity
    runStart: null,
    scriptPath: '/nonexistent/fixture-box.sh',
    holdDir: '/nonexistent/hold',
    leader: { pid: child.pid, pgid: child.pid, start: null },
    ownGroup: { pid: null, pgid: null, start: null },
    sameGroup: { pid: null, pgid: null, start: null },
  };
  try {
    reapFixtureRun({ child, identity, rows: [] });
    await waitFor(() => child.exitCode !== null || child.signalCode !== null,
      { intervalMs: 20, label: 'the spawned fixture child exits after reap' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('cancel stops a live run through its TERM path and proves nothing is left', { skip: PS_SKIP }, async (t) => {
  const world = makeWorld();
  const run = await startFixtureRun(world, 'term');
  t.after(run.reap);

  const r = runBoxGate(world, ['cancel', run.runId, '--host', 'box-test'], { BOX_GATE_CANCEL_GRACE_S: '5' });
  assert.equal(r.status, 0, `cancel exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  const stopped = new RegExp(`^box-gate: cancel: run ${escapeRe(run.runId)} stopped \\(groups: ([0-9 ]+), TERM ok\\)$`, 'm').exec(r.stdout);
  assert.ok(stopped, `no "stopped ... TERM ok" line in:\n${r.stdout}`);
  // Both groups were targets: the leader's own group, and the own group of its descendant.
  assert.deepEqual(
    stopped[1].split(/\s+/).map(Number).sort((a, b) => a - b),
    [run.leader, run.ownGroup].sort((a, b) => a - b),
    'the target set is not the leader group plus the descendant group',
  );

  // The marker proves the TERM path: only a handler that ran could have written it.
  assert.ok(fs.existsSync(path.join(run.hold, 'term.marker')), 'the own-group child never received SIGTERM');

  // Nothing of either group survives (cancel's own proof is the exit code above; this is
  // the same claim observed from the test side).
  await waitFor(() => [run.leader, run.ownGroup, run.sameGroup].every(isGone), {
    intervalMs: 50,
    label: 'every process of the cancelled run is gone',
  });

  // The box side ended its own wait, and left a record of what was stopped.
  const log = fs.readFileSync(path.join(run.runDir, 'run.log'), 'utf8');
  assert.equal(log.trimEnd().split('\n').pop(), 'EXIT=130', `run.log does not end with EXIT=130:\n${log}`);
  assert.match(log, /^\[box-gate\] CANCELLED by \S+@\S+ at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m, log);
  const cancelled = readJson(path.join(run.runDir, 'cancelled.json'));
  assert.equal(cancelled.runId, run.runId);
  assert.equal(cancelled.identity, 'ok');
  assert.equal(cancelled.verdict, 'stopped');
  assert.deepEqual(cancelled.groups.slice().sort((a, b) => a - b), [run.leader, run.ownGroup].sort((a, b) => a - b));

  // The worktree and the ref are LEFT in place: cancel stops processes, it deletes no work.
  assert.match(r.stdout, /worktree \S+ and ref refs\/box-gate\/\S+ are left in place/);
});

test('cancel escalates to SIGKILL when a process group outlives the grace', { skip: PS_SKIP }, async (t) => {
  const world = makeWorld();
  const run = await startFixtureRun(world, 'stubborn');
  t.after(run.reap);

  const r = runBoxGate(world, ['cancel', run.runId, '--host', 'box-test'], { BOX_GATE_CANCEL_GRACE_S: '1' });
  assert.equal(r.status, 0, `cancel exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, new RegExp(`stopped \\(groups: [0-9 ]+, KILL needed for ${run.ownGroup}\\)$`, 'm'), r.stdout);

  // The stubborn child never ran a TERM handler, so the escalation is what ended it.
  assert.equal(fs.existsSync(path.join(run.hold, 'term.marker')), false, 'the stubborn child handled SIGTERM after all');
  await waitFor(() => [run.leader, run.ownGroup, run.sameGroup].every(isGone), {
    intervalMs: 50,
    label: 'every process of the escalated run is gone',
  });
  const cancelled = readJson(path.join(run.runDir, 'cancelled.json'));
  assert.equal(cancelled.verdict, 'stopped');
  assert.deepEqual(cancelled.killed, [run.ownGroup], 'the KILLed group is not the one that ignored TERM');
});

test('cancel signals nothing at all when the recorded pid is no longer that process', { skip: PS_SKIP }, async (t) => {
  const world = makeWorld();
  // An unrelated process in its own group, which a pid-reusing cancel would kill.
  const sleeper = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  sleeper.unref();
  t.after(() => killQuietly(-sleeper.pid));

  const runId = '20260301T000000Z-2';
  const runDir = path.join(world.boxHome, 'ws', 'tools-ci', 'gate-runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.log'), 'still starting\n');
  // The sleeper's pid, with a start that is not the sleeper's own: the identity must fail.
  fs.writeFileSync(
    path.join(runDir, 'box.pid'),
    `pid=${sleeper.pid}\npgid=${sleeper.pid}\nstart=Thu Jan  1 00:00:00 1970\n`,
  );

  const r = runBoxGate(world, ['cancel', runId, '--host', 'box-test']);
  assert.equal(r.status, 0, `cancel exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /was not signalled/, r.stdout);
  assert.match(r.stdout, /groups: <none>/, r.stdout);
  assert.equal(isGone(sleeper.pid), false, 'the unrelated sleeper was signalled by pid');
});

test('cancel on a run that already finished reports its EXIT and touches nothing', async (t) => {
  const world = makeWorld();
  const run = await startFixtureRun(world, 'term');
  t.after(run.reap);

  // A LIVE run whose log already carries a verdict: the ^EXIT= check runs BEFORE any
  // identity or signal work, so nothing may be signalled and the log may not change.
  fs.appendFileSync(path.join(run.runDir, 'run.log'), 'EXIT=0\n');
  const before = fs.readFileSync(path.join(run.runDir, 'run.log'), 'utf8');

  const r = runBoxGate(world, ['cancel', run.runId, '--host', 'box-test']);
  assert.equal(r.status, 0, `cancel exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, new RegExp(`^box-gate: cancel: run ${escapeRe(run.runId)} already finished \\(EXIT=0\\)$`, 'm'), r.stdout);

  assert.equal(fs.readFileSync(path.join(run.runDir, 'run.log'), 'utf8'), before, 'the run.log changed under a finished run');
  assert.equal(fs.existsSync(path.join(run.runDir, 'cancelled.json')), false, 'a finished run must not get a cancel record');
  assert.equal(isGone(run.leader), false, 'a finished run still had its leader signalled');
  assert.equal(isGone(run.sameGroup), false, 'a finished run still had a descendant signalled');
});

test('cancel refusals: bad run id and bad grace exit 64 before any ssh; no box.pid exits 3', () => {
  const world = makeWorld();
  const marker = sshMarkerPath(world);

  for (const args of [['cancel', 'not-a-run-id', '--host', 'box-test'], ['cancel', '--host', 'box-test'], ['cancel', '../escape', '--host', 'box-test', 'extra']]) {
    const r = runBoxGate(world, args, { BOX_GATE_TEST_SSH_MARKER: marker });
    assert.equal(r.status, 64, `${args.join(' ')} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /^Usage$/m, `usage was not printed for ${args.join(' ')}`);
  }

  for (const bad of ['', '0', '-1', '601', 'abc', '1.5']) {
    const r = runBoxGate(world, ['cancel', '20260301T000000Z-9', '--host', 'box-test'], {
      BOX_GATE_CANCEL_GRACE_S: bad,
      BOX_GATE_TEST_SSH_MARKER: marker,
    });
    assert.equal(r.status, 64, `BOX_GATE_CANCEL_GRACE_S='${bad}' exited ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /BOX_GATE_CANCEL_GRACE_S must be an integer number of seconds 1\.\.600/, r.stderr);
  }
  assert.equal(fs.existsSync(marker), false, 'a validation refusal must exit before any ssh');

  // A run dir the box has no box.pid for is exit 3 -- and nothing is signalled.
  const runId = '20260301T000000Z-3';
  fs.mkdirSync(path.join(world.boxHome, 'ws', 'tools-ci', 'gate-runs', runId), { recursive: true });
  const r = runBoxGate(world, ['cancel', runId, '--host', 'box-test']);
  assert.equal(r.status, 3, `cancel exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, new RegExp(`^box-gate: cancel: run ${escapeRe(runId)} has no box\\.pid \\(not started, or started by an older box-gate\\)$`, 'm'), r.stdout);
});

test('the commit path records box.pid with pid == pgid for the run', { skip: PS_SKIP }, async () => {
  const world = makeWorld();
  setupBox(world);
  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'pid.txt', 'pid\n');
  const message = stageMessage(world, 'Pid record\n');

  // Doctor's `node` check compares the BOX's pinned runtime with the LAPTOP's, and the
  // laptop side resolves through $HOME -- unrelated to the run record this case is about,
  // so it is skipped here to keep the case independent of where this host keeps its pin.
  const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message, '--keep'], {
    ...COMMIT_ENV,
    BOX_GATE_DOCTOR_SKIP: 'playwright node',
  });
  assert.equal(r.status, 0, `commit exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  const boxDirs = boxRunDirs(world);
  assert.equal(boxDirs.length, 1, `expected one remote run dir, got: ${boxDirs.join(', ')}`);
  const record = readKeyValues(path.join(boxDirs[0], 'box.pid'));
  assert.match(record.pid, /^[1-9][0-9]*$/, `box.pid has no pid: ${JSON.stringify(record)}`);
  assert.equal(record.pgid, record.pid, 'the run must be its own session leader, so pgid == pid');
  assert.match(record.start, /^\S/, `box.pid has no lstart identity: ${JSON.stringify(record)}`);
});
