'use strict';
// @test-inputs: ../tools/install-hooks.sh ../tools/pre-commit-shim.sh ../tools/commit-msg-shim.sh ../tools/test-broker-hook-bootstrap.sh ../tools/test-broker-protocol.js ../tools/test-broker-context.js ../tools/test-broker-protocol.manifest.json ../tools/fetch-gitleaks.js ../tools/git-test-env.js
//
// The merge-first batch-landing contract: tools/install-hooks.sh
// writes into the SHARED common git dir, so it must install only from a LANDED tree. An
// incident: a sibling worktree ran the installer from an unlanded branch,
// re-pinned its test-broker-* files into the common `ctm-test-broker-bootstrap/`, and every
// other worktree (main included) was then refused admission with `CLIENT_PROTOCOL_OLD ...
// lacks ... pid-scope-v1` until an emergency landing.
//
// Every case here runs the REAL installer inside a throwaway repo (temp dirs only — never
// this checkout, never its shared .git): the refusal is exit 2 with the refusal text and
// leaves every file byte-identical; a landed HEAD installs as before; and
// `--from-unlanded "<reason>"` proceeds with the warning.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');
const BIN = binDirName(__dirname);

const REPO_ROOT = path.join(__dirname, '..');
const SOURCE_BIN = path.join(REPO_ROOT, BIN);

// tools/install-hooks.sh fetches the pinned gitleaks BEFORE it installs the hooks and exits
// non-zero when that fetch cannot complete (tests/privacy-hooks.test.js pins the fail-closed
// behaviour), so a fixture that runs the real installer must copy tools/fetch-gitleaks.js AND hand it a
// cache that already holds the pinned 8.30.1 binary -- otherwise the private HOME below makes the pin
// unreachable and a no-op fetch turns into a real download inside a unit test. Same two-step as
// tests-integration/pre-commit-index-state.test.js: the caller's own XDG_CACHE_HOME (a hermetic gate
// child points it at its per-run cache, where tools/lib-test-env.js links the host pin in) and the OS
// user's ~/.cache otherwise.
const PINNED_GITLEAKS_CACHE = process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim() !== ''
  ? process.env.XDG_CACHE_HOME
  : path.join(os.homedir(), '.cache');

// Everything the installer reads from the bin directory it is invoked from: itself, the two
// shims it installs, the four bootstrap files it pins into the common git dir and the pinned
// gitleaks fetcher it runs first.
const INSTALLER_INPUTS = [
  'install-hooks.sh',
  'pre-commit-shim.sh',
  'commit-msg-shim.sh',
  'fetch-gitleaks.js',
  'test-broker-hook-bootstrap.sh',
  'test-broker-protocol.js',
  'test-broker-context.js',
  'test-broker-protocol.manifest.json',
];
const BOOTSTRAP_FILES = [
  'test-broker-hook-bootstrap.sh',
  'test-broker-protocol.js',
  'test-broker-context.js',
  'test-broker-protocol.manifest.json',
];

// Scratch writes stay OUT of the tree and are released in `after`.
const scratchDirs = [];
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchWorld() {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'install-hooks-guard-'));
  scratchDirs.push(world);
  return world;
}

function gitEnvFor(world, fixtureRoot) {
  // Not this host's global/system config (a managed core.hooksPath or identity would leak in);
  // HOME points at the world so nothing can reach the real user's ~/.gitconfig either.
  // XDG_CACHE_HOME is the installer's gitleaks fetch cache (the ONLY path it reads): pointing it at
  // the pinned cache keeps the fetch a no-op here, since the fixture's private HOME holds no pin.
  return { ...sanitizedGitEnv(), HOME: world, XDG_CACHE_HOME: PINNED_GITLEAKS_CACHE, GIT_CONFIG_GLOBAL: path.join(world, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null', CTM_TEST_BROKER_DIR: path.join(world, 'broker') };
}

// A throwaway repo shaped like this one: `tools/` holds the real installer and its inputs, and
// `.ctm.json` declares the landing target. One commit on `main`, so HEAD resolves.
function makeFixture({ ctmJson = { landing: { target: 'main', mode: 'serial' } }, commit = true } = {}) {
  const world = scratchWorld();
  const fixtureRoot = path.join(world, 'repo');
  fs.mkdirSync(path.join(fixtureRoot, BIN), { recursive: true });
  const env = gitEnvFor(world, fixtureRoot);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: fixtureRoot, env, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  for (const file of INSTALLER_INPUTS) fs.copyFileSync(path.join(SOURCE_BIN, file), path.join(fixtureRoot, BIN, file));
  // install-hooks.sh exits 1 when the pinned gitleaks cannot be fetched (fail closed). This guard's
  // subject is the landing guard, not the fetch: a stub fetcher that succeeds offline keeps the
  // fixture off the network while the real installer still runs end to end.
  fs.writeFileSync(path.join(fixtureRoot, BIN, 'fetch-gitleaks.js'), 'process.exit(0);\n');
  if (ctmJson !== null) fs.writeFileSync(path.join(fixtureRoot, '.ctm.json'), `${JSON.stringify(ctmJson, null, 2)}\n`);
  if (commit) {
    git('add', '-A');
    git('commit', '-q', '-m', 'fixture seed');
  }
  const commonDir = git('rev-parse', '--git-common-dir').trim();
  return {
    world,
    fixtureRoot,
    env,
    git,
    bootstrapDir: path.join(path.resolve(fixtureRoot, commonDir), 'ctm-test-broker-bootstrap'),
    hooksDir: path.join(path.resolve(fixtureRoot, commonDir), 'hooks'),
    lockDir: path.join(path.resolve(fixtureRoot, commonDir), 'ctm-install-hooks.lock'),
  };
}

function install(fixture, args = []) {
  return spawnSync('bash', [path.join(fixture.fixtureRoot, BIN, 'install-hooks.sh'), ...args], {
    cwd: fixture.fixtureRoot,
    env: fixture.env,
    encoding: 'utf8',
  });
}

// sha256 of every regular file (or the target of every symlink) below `dir`, keyed by relative
// path — the "not one byte moved" evidence.
function snapshotTree(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const entryAbs = path.join(abs, entry.name);
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(entryAbs, entryRel);
      else if (entry.isSymbolicLink()) out[entryRel] = `symlink:${fs.readlinkSync(entryAbs)}`;
      else out[entryRel] = `sha256:${crypto.createHash('sha256').update(fs.readFileSync(entryAbs)).digest('hex')}`;
    }
  };
  walk(dir, '');
  return out;
}

function snapshotInstalled(fixture) {
  return { bootstrap: snapshotTree(fixture.bootstrapDir), hooks: snapshotTree(fixture.hooksDir) };
}

function unlandedHead(fixture) {
  fixture.git('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(fixture.fixtureRoot, 'feature.txt'), 'unlanded work\n');
  fixture.git('add', 'feature.txt');
  fixture.git('commit', '-q', '-m', 'unlanded feature work');
  return fixture.git('rev-parse', '--short=12', 'HEAD').trim();
}

function sha12(fixture) {
  return fixture.git('rev-parse', '--short=12', 'HEAD').trim();
}

// ── A landed HEAD installs exactly as today ───────────────────────────────────────────

test('install from a landed main pins the bootstrap and the hook shims', () => {
  const fixture = makeFixture();
  const installed = install(fixture);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.match(installed.stdout, /install-hooks: done\./);
  for (const file of BOOTSTRAP_FILES) {
    assert.ok(fs.existsSync(path.join(fixture.bootstrapDir, file)), `${file} not pinned`);
  }
  assert.ok(fs.existsSync(path.join(fixture.hooksDir, 'pre-commit')));
  assert.ok(fs.existsSync(path.join(fixture.hooksDir, 'commit-msg')));
  // The install lock is released on every path, refusal included.
  assert.equal(fs.existsSync(fixture.lockDir), false);
});

test('a repo with no landing ref to compare against still installs (fresh-init fixtures)', () => {
  const fixture = makeFixture({ commit: false });
  const installed = install(fixture);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.ok(fs.existsSync(path.join(fixture.bootstrapDir, 'test-broker-protocol.js')));
});

test('an absent or target-less .ctm.json defaults to main and installs from main', () => {
  const fixture = makeFixture({ ctmJson: { landing: { mode: 'serial' } } });
  const installed = install(fixture);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.ok(fs.existsSync(path.join(fixture.bootstrapDir, 'test-broker-protocol.js')));
});

// ── An unlanded HEAD is refused before the first copy ─────────────────────────────────

test('an unlanded HEAD is refused with exit 2 and moves no byte under bootstrap/ or hooks/', () => {
  const fixture = makeFixture();
  const seeded = install(fixture);
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  const sha = unlandedHead(fixture);
  const before = snapshotInstalled(fixture);
  assert.ok(Object.keys(before.bootstrap).length >= BOOTSTRAP_FILES.length, 'fixture must start from a real install');

  const refused = install(fixture);
  assert.equal(refused.status, 2, `expected exit 2, got ${refused.status}:\n${refused.stdout}\n${refused.stderr}`);
  assert.equal(
    refused.stderr.trim(),
    `[install-hooks] refused: source HEAD ${sha} is not on main; install from a landed tree (or pass --from-unlanded "<reason>")`,
  );
  assert.deepEqual(snapshotInstalled(fixture), before, 'a refused install must not touch the shared bootstrap or hooks dir');
  assert.equal(fs.existsSync(fixture.lockDir), false, 'the refusal releases the install lock');
});

test('a branch that diverged before the target tip (neither ancestor nor descendant) is refused', () => {
  const fixture = makeFixture();
  assert.equal(install(fixture).status, 0);
  // `side` forks at main's tip and main then advances: the ancestry test decides, not branch
  // identity, so neither "is an ancestor" nor "is a descendant" is assumed.
  fixture.git('checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(fixture.fixtureRoot, 'side.txt'), 'side\n');
  fixture.git('add', 'side.txt');
  fixture.git('commit', '-q', '-m', 'side work');
  fixture.git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(fixture.fixtureRoot, 'main-only.txt'), 'main\n');
  fixture.git('add', 'main-only.txt');
  fixture.git('commit', '-q', '-m', 'main advances');
  fixture.git('checkout', '-q', 'side');
  const before = snapshotInstalled(fixture);
  const refused = install(fixture);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /\[install-hooks\] refused: source HEAD [0-9a-f]{12} is not on main;/);
  assert.deepEqual(snapshotInstalled(fixture), before);
});

// ── Working tree: the installer copies WORKING-TREE files, so an uncommitted edit is ──
// ── just as damaging as an unlanded HEAD — that is the same shape ──────────────────────────────

test('(working tree): a modified tools/test-broker-protocol.js is refused and moves no byte', () => {
  const fixture = makeFixture();
  assert.equal(install(fixture).status, 0);
  const sha = sha12(fixture);
  const protocolFile = path.join(fixture.fixtureRoot, BIN, 'test-broker-protocol.js');
  fs.appendFileSync(protocolFile, '\n// uncommitted protocol drift\n');
  const before = snapshotInstalled(fixture);

  const refused = install(fixture);
  assert.equal(refused.status, 2, `expected exit 2, got ${refused.status}:\n${refused.stdout}\n${refused.stderr}`);
  assert.equal(
    refused.stderr.trim(),
    `[install-hooks] refused: tools/test-broker-protocol.js differ from HEAD ${sha}; commit and land them first (or pass --from-unlanded "<reason>")`,
  );
  assert.deepEqual(snapshotInstalled(fixture), before, 'a refused install must not re-pin the shared bootstrap');
  // The pinned copy is still the COMMITTED one, not the dirty worktree copy.
  assert.doesNotMatch(fs.readFileSync(path.join(fixture.bootstrapDir, 'test-broker-protocol.js'), 'utf8'), /uncommitted protocol drift/);
});

test('(working tree): an untracked copy of a pinned file is dirty too', () => {
  const fixture = makeFixture();
  assert.equal(install(fixture).status, 0);
  const sha = sha12(fixture);
  // tools/ledger-merge.js is copied into the common git dir when present and is not in HEAD.
  fs.writeFileSync(path.join(fixture.fixtureRoot, BIN, 'ledger-merge.js'), '// untracked driver\n');
  const before = snapshotInstalled(fixture);

  const refused = install(fixture);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.equal(
    refused.stderr.trim(),
    `[install-hooks] refused: tools/ledger-merge.js differ from HEAD ${sha}; commit and land them first (or pass --from-unlanded "<reason>")`,
  );
  assert.deepEqual(snapshotInstalled(fixture), before);
});

test('(working tree): an unlanded HEAD AND a dirty file name the dirty file first', () => {
  const fixture = makeFixture();
  assert.equal(install(fixture).status, 0);
  const sha = unlandedHead(fixture);
  fs.appendFileSync(path.join(fixture.fixtureRoot, BIN, 'test-broker-context.js'), '\n// dirty\n');
  const before = snapshotInstalled(fixture);

  const refused = install(fixture);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.equal(
    refused.stderr.trim(),
    `[install-hooks] refused: tools/test-broker-context.js differ from HEAD ${sha}; commit and land them first (or pass --from-unlanded "<reason>")`,
  );
  assert.deepEqual(snapshotInstalled(fixture), before);
});

test('(working tree): --from-unlanded proceeds on a dirty tree and warns with the file list', () => {
  const fixture = makeFixture();
  assert.equal(install(fixture).status, 0);
  const sha = sha12(fixture);
  const protocolFile = path.join(fixture.fixtureRoot, BIN, 'test-broker-protocol.js');
  const dirtyText = `${fs.readFileSync(protocolFile, 'utf8')}\n// deliberate unlanded protocol edit\n`;
  fs.writeFileSync(protocolFile, dirtyText);

  const overridden = install(fixture, ['--from-unlanded', 'hotfixing the broker protocol']);
  assert.equal(overridden.status, 0, overridden.stdout + overridden.stderr);
  assert.match(overridden.stderr, new RegExp(`install-hooks: WARNING: the working tree differs from HEAD ${sha}: tools/test-broker-protocol\\.js`));
  assert.match(overridden.stderr, /install-hooks: WARNING: reason: hotfixing the broker protocol/);
  assert.match(overridden.stderr, /^worktree /m);
  // The override really does install the dirty copy (that is what it is for) ...
  assert.equal(fs.readFileSync(path.join(fixture.bootstrapDir, 'test-broker-protocol.js'), 'utf8'), dirtyText);
  // ... while a clean tree is still not warned about (even with the flag).
  fs.writeFileSync(protocolFile, fixture.git('show', 'HEAD:tools/test-broker-protocol.js'));
  assert.doesNotMatch(install(fixture, ['--from-unlanded', 'x']).stderr, /differs from HEAD/);
});

// ── The deliberate escape hatch ───────────────────────────────────────────────────────

test('--from-unlanded "<reason>" installs and warns with the sha, the reason and the worktrees', () => {
  const fixture = makeFixture();
  assert.equal(install(fixture).status, 0);
  const sha = unlandedHead(fixture);

  const overridden = install(fixture, ['--from-unlanded', 'acceptance run']);
  assert.equal(overridden.status, 0, overridden.stdout + overridden.stderr);
  assert.match(overridden.stderr, new RegExp(`install-hooks: WARNING: installing from an UNLANDED tree: HEAD ${sha} is not on main`));
  assert.match(overridden.stderr, /install-hooks: WARNING: reason: acceptance run/);
  assert.match(overridden.stderr, /worktree list --porcelain/);
  assert.match(overridden.stderr, /^worktree /m, 'the worktree list must be printed for awareness');
  assert.match(overridden.stdout, /install-hooks: done\./);
  for (const file of BOOTSTRAP_FILES) {
    assert.ok(fs.existsSync(path.join(fixture.bootstrapDir, file)), `${file} not pinned`);
  }
});

test('--from-unlanded requires a non-empty reason argument', () => {
  const fixture = makeFixture();
  const missing = install(fixture, ['--from-unlanded']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--from-unlanded requires a reason argument/);
  const blank = install(fixture, ['--from-unlanded', '   ']);
  assert.equal(blank.status, 2);
  assert.match(blank.stderr, /--from-unlanded requires a non-empty reason/);
  const unknown = install(fixture, ['--nope']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument: --nope/);
});
