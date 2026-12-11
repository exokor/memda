'use strict';

// This file reads the REAL gate plus the fixture support set it copies into a
// throwaway repo; declare every one so the result-cache digest is never blind to
// a production file the fixture executes (tools/test-gate-coverage.js is the
// evidence-root validator the gate calls before the phase body, and its require
// closure is exactly the set below).
// @test-inputs: ../tools/test-gate.sh ../tools/test-broker-context.js ../tools/lib-tree-subs.sh ../tools/deps-doctor.js
// @test-inputs: ../tools/test-gate-coverage.js ../tools/test-plan-consumer.js ../tools/lib-repo-layout.js ../tools/test-result-schema.js ../tools/task-verdict.js
// @test-inputs: ../tools/git-test-env.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('../packages/shared/repo-root');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..');
const REAL_GATE_PATH = binScript('test-gate.sh', __dirname, { root: REPO_ROOT });
// The CTM, agent and shared-storage directories come from this tree's layout table, never
// spelled here: one expression names each project's directory in either layout. The agent id
// is reached through its package name because the export renames the id itself.
const PROJECT_DIRS = projectDirs(REPO_ROOT);
const CTM_DIR = PROJECT_DIRS.ctm;
const AGENT_DIR = PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/agent')];
const SHARED_DIR = PROJECT_DIRS['shared-storage'];

// The inner stub writes these fixed bytes into the caller's explicit evidence
// root; the outer test asserts them AFTER the temporary worktree is gone.
const TRANSPORT_WITNESS_TEXT = 'merged-tree forwarded evidence root (transport witness)';

// Fixture support: the merged-tree gate's own prologue calls
// tools/test-broker-context.js (broker registration) and tools/test-gate-coverage.js
// (prepare-evidence-root) before any phase runs, and the merged-tree linker reads
// its tree list from tools/deps-doctor.js (tools/lib-tree-subs.sh). test-gate-coverage's
// require closure is exactly the three files below it -- the same support set
// test-gate-summary's synthetic fixture copies.
const FIXTURE_SUPPORT_FILES = [
  'tools/test-broker-context.js',
  'tools/lib-tree-subs.sh',
  'tools/deps-doctor.js',
  'tools/test-gate-coverage.js',
  'tools/test-plan-consumer.js',
  'tools/lib-repo-layout.js',
  'tools/test-result-schema.js',
  'tools/task-verdict.js',
];

// git exports GIT_DIR/GIT_WORK_TREE/... into every child; sanitizing the FINAL
// merged environment (not process.env before the test-specific overrides are
// spread back over it) is what keeps a fixture `git init`/`commit` from ever
// operating on the real repository.
function sh(cmd, args, cwd, env) {
  return execFileSync(cmd, args, {
    cwd,
    env: sanitizedGitEnv({ ...process.env, ...env }),
    encoding: 'utf8',
  });
}

function copyFixtureSupport(fixtureRoot) {
  for (const file of FIXTURE_SUPPORT_FILES) {
    const destination = path.join(fixtureRoot, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, file), destination);
  }
}

function makeFixture(t) {
  const outerRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-merged-tree-deps-')));
  const fixtureRoot = path.join(outerRoot, '.claude', 'worktrees', 'permission');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  t.after(() => fs.rmSync(outerRoot, { recursive: true, force: true }));

  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: outerRoot,
    CTM_FIXTURE_SOURCE_ROOT: fixtureRoot,
  };

  sh('git', ['init', '-q', '-b', 'main'], fixtureRoot, gitEnv);
  sh('git', ['config', 'user.email', 'fixture@example.com'], fixtureRoot, gitEnv);
  sh('git', ['config', 'user.name', 'Fixture'], fixtureRoot, gitEnv);

  fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
  const realGate = fs.readFileSync(REAL_GATE_PATH, 'utf8');
  const fastGateMarker = '\nPHASE_NAMES=()\n';
  const fastGateIndex = realGate.indexOf(fastGateMarker);
  assert.notEqual(fastGateIndex, -1, 'fixture must preserve the real --merged-tree implementation');

  const innerStub = [
    '',
    'PHASE_NAMES=()',
    'case "$ROOT" in',
    '  "$CTM_FIXTURE_SOURCE_ROOT"/.worktrees/*) ;;',
    '  *) echo "[inner-stub] merged tree escaped source .worktrees: $ROOT" >&2; exit 43 ;;',
    'esac',
    `for SUB in ${CTM_DIR} ${AGENT_DIR}; do`,
    '  DST="$ROOT${SUB:+/$SUB}/node_modules"',
    '  EXPECTED="$CTM_FIXTURE_SOURCE_ROOT${SUB:+/$SUB}/node_modules"',
    '  if [ ! -L "$DST" ]; then',
    '    echo "[inner-stub] missing dependency link: $DST" >&2',
    '    exit 41',
    '  fi',
    '  ACTUAL="$(readlink "$DST")"',
    '  if [ "$ACTUAL" != "$EXPECTED" ]; then',
    '    echo "[inner-stub] wrong dependency link: $DST -> $ACTUAL (expected $EXPECTED)" >&2',
    '    exit 42',
    '  fi',
    'done',
    `node "$ROOT/${SHARED_DIR}/storage/ancestor-probe.js"`,
    'echo "[inner-stub] dependency links and ancestor resolution ok"',
    // Transparent reporting only: the stub echoes the two argument-derived
    // values the inner gate resolved, so an outer test can prove which options
    // were forwarded. It still certifies nothing about native/browser bodies.
    'echo "[inner-stub] evidence-root=${EVIDENCE_ROOT_OVERRIDE:-<unset>}"',
    'echo "[inner-stub] no-cache=${NO_CACHE:-<unset>}"',
    // TRANSPORT witness (not a receipt, not TAP): fixed bytes the inner gate
    // leaves in the CALLER's explicit evidence root. The caller checks them
    // after this gate's own temporary worktree has been removed, so the file's
    // survival is custody evidence for the forwarded external directory only.
    'if [ -n "${EVIDENCE_ROOT_OVERRIDE:-}" ]; then',
    `  if printf '%s\\n' '${TRANSPORT_WITNESS_TEXT}' > "$EVIDENCE_ROOT_OVERRIDE/forwarding-witness.txt"; then`,
    '    echo "[inner-stub] witness write ok: $EVIDENCE_ROOT_OVERRIDE/forwarding-witness.txt"',
    '  else',
    '    echo "[inner-stub] witness write failed: $EVIDENCE_ROOT_OVERRIDE" >&2',
    '    exit 44',
    '  fi',
    'fi',
    'exit 0',
    '',
  ].join('\n');

  const fixtureGate = realGate.slice(0, fastGateIndex) + innerStub;
  fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), fixtureGate);
  copyFixtureSupport(fixtureRoot);
  fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), 0o755);
  fs.mkdirSync(path.join(fixtureRoot, SHARED_DIR, 'storage'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, SHARED_DIR, 'storage', 'ancestor-probe.js'), "require('ancestor-probe');\n");
  fs.writeFileSync(path.join(fixtureRoot, 'README.md'), 'fixture\n');

  // The two trees the merged gate links. Their DIRECTORIES must be TRACKED: a detached worktree
  // carries tracked files only, and the real materializer skips a tree whose directory is absent
  // (target-absent) -- right for a tree that genuinely is not in the tree under test, and the reason
  // metadata left untracked silently unlinks the fixture's install.
  const linkedTrees = [CTM_DIR, AGENT_DIR];
  const trackedFiles = [`${REPO_BIN_DIR}/test-gate.sh`, ...FIXTURE_SUPPORT_FILES, `${SHARED_DIR}/storage/ancestor-probe.js`, 'README.md'];
  for (const sub of linkedTrees) {
    const manifest = path.join(sub, 'package.json');
    fs.mkdirSync(path.join(fixtureRoot, sub), { recursive: true });
    fs.writeFileSync(path.join(fixtureRoot, manifest), `${JSON.stringify({ name: sub, version: '0.0.0', private: true }, null, 2)}\n`);
    trackedFiles.push(manifest);
  }

  sh('git', ['add', ...trackedFiles], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'seed fixture'], fixtureRoot, gitEnv);

  // The INSTALLS stay untracked (the checkout's own node_modules), which is what makes the link
  // itself -- resolving to THIS checkout -- the thing under test.
  for (const sub of linkedTrees) {
    const modulesDir = path.join(fixtureRoot, sub, 'node_modules');
    fs.mkdirSync(modulesDir, { recursive: true });
    fs.writeFileSync(path.join(modulesDir, '.fixture-dependency'), 'present\n');
  }
  const ancestorModuleDir = path.join(outerRoot, 'node_modules', 'ancestor-probe');
  fs.mkdirSync(ancestorModuleDir, { recursive: true });
  fs.writeFileSync(path.join(ancestorModuleDir, 'index.js'), 'module.exports = true;\n');

  sh('git', ['switch', '-q', '-c', 'feature'], fixtureRoot, gitEnv);
  fs.writeFileSync(path.join(fixtureRoot, 'feature.txt'), 'feature\n');
  sh('git', ['add', 'feature.txt'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'feature'], fixtureRoot, gitEnv);

  return { fixtureRoot, gitEnv };
}

test('--merged-tree stays under the source checkout and preserves dependency resolution', (t) => {
  const { fixtureRoot, gitEnv } = makeFixture(t);
  let status = 0;
  let output = '';

  try {
    output = sh('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), '--merged-tree', 'main'], fixtureRoot, gitEnv);
  } catch (err) {
    status = err.status ?? 1;
    output = `${err.stdout || ''}${err.stderr || ''}`;
  }

  assert.equal(status, 0, `expected dependency-linked merged-tree gate; output:\n${output}`);
  assert.match(output, /\[inner-stub\] dependency links and ancestor resolution ok/);
});

test('--merged-tree invoked through a source-checkout alias keeps the same strict containment and link identity', (t) => {
  const { fixtureRoot, gitEnv } = makeFixture(t);
  const aliasRoot = path.join(path.dirname(fixtureRoot), 'source-alias');
  fs.symlinkSync(fixtureRoot, aliasRoot, 'dir');

  let status = 0;
  let output = '';

  try {
    output = sh('bash', [path.join(aliasRoot, REPO_BIN_DIR, 'test-gate.sh'), '--merged-tree', 'main'], aliasRoot, gitEnv);
  } catch (err) {
    status = err.status ?? 1;
    output = `${err.stdout || ''}${err.stderr || ''}`;
  }

  assert.equal(status, 0, `expected dependency-linked merged-tree gate via a source-checkout alias; output:\n${output}`);
  assert.match(output, /\[inner-stub\] dependency links and ancestor resolution ok/);
});

function innerStubValue(output, key) {
  const prefix = `[inner-stub] ${key}=`;
  const line = output.split('\n').find((candidate) => candidate.startsWith(prefix));
  return line === undefined ? undefined : line.slice(prefix.length);
}

test('--merged-tree forwards an explicit evidence root into its inner gate', (t) => {
  const { fixtureRoot, gitEnv } = makeFixture(t);
  // The gate's evidence-root contract rejects relative paths, symlink leaves,
  // foreign owners and non-0700 modes, so the caller hands it an already
  // canonical private directory OUTSIDE the source checkout -- with a space and
  // an apostrophe in the name, so a lost quote cannot pass as "forwarded".
  const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ctm merged evidence 'root "));
  fs.chmodSync(externalRoot, 0o700);
  t.after(() => fs.rmSync(externalRoot, { recursive: true, force: true }));
  const canonicalExternal = fs.realpathSync(externalRoot);
  assert.equal(fs.statSync(canonicalExternal).mode & 0o777, 0o700, 'fixture precondition: canonical 0700 evidence root');
  assert.equal(path.relative(fixtureRoot, canonicalExternal).startsWith('..'), true, 'fixture precondition: evidence root lives outside the source fixture');

  let status = 0;
  let output = '';

  try {
    output = sh('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), '--merged-tree', 'main', '--evidence-root', canonicalExternal], fixtureRoot, gitEnv);
  } catch (err) {
    status = err.status ?? 1;
    output = `${err.stdout || ''}${err.stderr || ''}`;
  }

  assert.equal(status, 0, `expected the merged-tree gate to forward its evidence root; output:\n${output}`);
  assert.match(output, /\[inner-stub\] dependency links and ancestor resolution ok/);
  assert.equal(innerStubValue(output, 'evidence-root'), canonicalExternal, `inner gate did not receive the canonical external evidence root; output:\n${output}`);
  // TRANSPORT witness custody: fixed bytes the inner gate wrote into the external
  // root must still be there, byte-for-byte, after the gate removed its OWN
  // temporary worktree -- proof the directory the inner gate really used was the
  // caller's external one, not a path inside the checkout being deleted.
  assert.match(output, /\[inner-stub\] witness write ok: /);
  const witnessPath = path.join(canonicalExternal, 'forwarding-witness.txt');
  assert.equal(fs.readFileSync(witnessPath, 'utf8'), `${TRANSPORT_WITNESS_TEXT}\n`, `transport witness bytes changed or missing; output:\n${output}`);
  const worktreeMatch = /\[test-gate\] --merged-tree main: creating detached worktree at (\S+)/.exec(output);
  assert.notEqual(worktreeMatch, null, `outer gate never reported its temporary worktree; output:\n${output}`);
  assert.equal(fs.existsSync(worktreeMatch[1]), false, `the temporary worktree ${worktreeMatch[1]} must be gone before the witness is trusted`);
  // The caller owns the directory: the merged-tree run deletes only its own
  // inner checkout, so the external root is still there for t.after to clean up.
  assert.equal(fs.existsSync(canonicalExternal), true, 'the external evidence root must survive the inner worktree cleanup');
});

test('--merged-tree preserves --no-cache in its inner gate', (t) => {
  const { fixtureRoot, gitEnv } = makeFixture(t);

  let status = 0;
  let output = '';

  try {
    output = sh('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), '--merged-tree', 'main', '--no-cache'], fixtureRoot, gitEnv);
  } catch (err) {
    status = err.status ?? 1;
    output = `${err.stdout || ''}${err.stderr || ''}`;
  }

  assert.equal(status, 0, `expected the merged-tree gate to run with --no-cache; output:\n${output}`);
  assert.match(output, /\[inner-stub\] dependency links and ancestor resolution ok/);
  assert.equal(innerStubValue(output, 'no-cache'), '1', `inner gate did not preserve --no-cache; output:\n${output}`);
});
