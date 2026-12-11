'use strict';
// @test-inputs: ../tools/install-hooks.sh ../tools/pre-commit-shim.sh ../tools/commit-msg-shim.sh ../tools/test-broker-hook-bootstrap.sh ../tools/test-broker-protocol.js ../tools/test-broker-context.js ../tools/test-broker-protocol.manifest.json ../tools/derived-merge.js ../tools/fetch-gitleaks.js ../tools/git-test-env.js ../packages/shared/repo-root.js
//
// Two independent defects in the pre-commit bootstrap, both of
// which turned a landing into a fleet-wide commit outage:
//
//  (a)   `tools/test-broker-protocol.manifest.json` is a DERIVED file: `.gitattributes` routes it to
//        `merge=derived` (tools/derived-merge.js), which deliberately keeps OURS and only RECORDS the
//        path, because a landing refresh pass regenerates it (`node tools/test-broker-protocol.js
//        --write-manifest`). A worktree that integrates a landing which changed a pinned file (e.g.
//        tools/test-gate.sh) therefore holds the TARGET's file with its own pre-merge manifest blob,
//        and `assertCompatible` refused every commit with `CLIENT_PROTOCOL_OLD ... broker protocol
//        digest mismatch for test-gate.sh`. The check now admits a pinned file that matches the
//        LANDING TARGET's committed manifest as well as its own, while still refusing a candidate
//        whose protocol is genuinely incompatible.
//
//  (b)   `tools/install-hooks.sh` compared HEAD against the landing target's LOCAL ref, and a shared
//        clone's local `main` is never fast-forwarded, so landed work read as unlanded. The landed
//        tree check now resolves the target on the remote `.ctm.json` names (`landing.publish.remote`,
//        default `origin`) and fetches it without moving any local branch.
//
// Every case runs inside a throwaway repo under a temp dir: never this checkout, never its shared
// .git common dir (tools/install-hooks.sh writes into whichever repo it is run from).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');
const protocol = require('../tools/test-broker-protocol.js');

const REPO_ROOT = path.join(__dirname, '..');
const BIN = binDirName(__dirname);
const SOURCE_BIN = path.join(REPO_ROOT, BIN);

// Same two-step as tests-integration/install-hooks-guard.test.js: install-hooks.sh runs
// tools/fetch-gitleaks.js first and exits non-zero when the pinned 8.30.1 cannot be fetched, so the
// fixture gets a no-op fetcher AND a cache path that already holds the pin (hermetic gate children
// point XDG_CACHE_HOME at their per-run cache; otherwise the OS user's ~/.cache).
const PINNED_GITLEAKS_CACHE = process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim() !== ''
  ? process.env.XDG_CACHE_HOME
  : path.join(os.homedir(), '.cache');

const INSTALLER_INPUTS = [
  'install-hooks.sh',
  'pre-commit-shim.sh',
  'commit-msg-shim.sh',
  'test-broker-hook-bootstrap.sh',
  'test-broker-protocol.js',
  'test-broker-context.js',
  'derived-merge.js',
];

const scratchDirs = [];
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchWorld() {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-target-'));
  scratchDirs.push(world);
  return world;
}

// Every broker variable the test runner (or a gate child) exports describes THIS run's broker. The
// fixture's hooks must not inherit it: test-broker-context.js#inheritedContext refuses a context
// whose brokerDir is not the one its own CTM_TEST_BROKER_DIR names, and the refusal is an ordinary
// commit failure inside the fixture (the same list tests-integration/pre-commit-index-state.test.js
// strips as PRIVATE_ENV_KEYS).
const PRIVATE_ENV_KEYS = Object.freeze([
  'CTM_TEST_BROKER_CONTEXT',
  'CTM_TEST_BROKER_DIR',
  'CTM_TEST_BROKER_PROTOCOL_VERSION',
  'CTM_TEST_SLOT_RESERVATION',
  'CTM_TEST_PARENT_PROCESS_REGISTRY',
]);

function gitEnvFor(world) {
  // Never this host's global/system config and never the real ~/.gitconfig.
  const env = sanitizedGitEnv();
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  for (const key of PRIVATE_ENV_KEYS) delete env[key];
  return {
    ...env,
    HOME: world,
    XDG_CONFIG_HOME: path.join(world, '.config'),
    XDG_CACHE_HOME: PINNED_GITLEAKS_CACHE,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    CTM_TEST_BROKER_DIR: path.join(world, 'broker'),
  };
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// The manifest a tree commits: regenerated exactly the way `.ctm.json` landing.refresh does it.
function writeManifest(cwd, env) {
  const result = spawnSync('node', [path.join(cwd, BIN, 'test-broker-protocol.js'), '--write-manifest'], { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `--write-manifest failed in ${cwd}:\n${result.stdout}\n${result.stderr}`);
}

function readManifest(cwd) {
  return JSON.parse(fs.readFileSync(path.join(cwd, BIN, 'test-broker-protocol.manifest.json'), 'utf8'));
}

// A throwaway repo shaped like this one: `tools/` holds the real installer, its shims and every file
// the protocol manifest pins; `tools/pre-commit-hook.sh` and `tools/fetch-gitleaks.js` are stubs, so
// the hooks install and fire offline; `.gitattributes` routes the manifest to the derived driver.
function makeRepo({ ctmJson = { landing: { target: 'main', mode: 'serial' } } } = {}) {
  const world = scratchWorld();
  const root = path.join(world, 'repo');
  fs.mkdirSync(path.join(root, BIN), { recursive: true });
  const env = gitEnvFor(world);
  const gitAt = (cwd) => (...args) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} (in ${cwd}) failed:\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const git = gitAt(root);

  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');

  for (const file of INSTALLER_INPUTS) fs.copyFileSync(path.join(SOURCE_BIN, file), path.join(root, BIN, file));
  // Every pinned file, at the path the manifest names (some live outside tools/: `../packages/...`).
  for (const rel of protocol.REQUIRED_FILES) {
    const dest = path.resolve(root, BIN, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.resolve(SOURCE_BIN, rel), dest);
  }
  // The candidate hook only has to exist and carry the privacy step (the bootstrap greps for it).
  fs.writeFileSync(path.join(root, BIN, 'pre-commit-hook.sh'), '#!/bin/bash\n# privacy step: node tools/privacy/cli.js\nexit 0\n');
  fs.chmodSync(path.join(root, BIN, 'pre-commit-hook.sh'), 0o755);
  fs.mkdirSync(path.join(root, BIN, 'privacy'), { recursive: true });
  fs.writeFileSync(path.join(root, BIN, 'privacy', 'cli.js'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(root, BIN, 'fetch-gitleaks.js'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(root, '.gitattributes'), `${BIN}/test-broker-protocol.manifest.json merge=derived\n`);
  fs.writeFileSync(path.join(root, '.ctm.json'), `${JSON.stringify(ctmJson, null, 2)}\n`);

  writeManifest(root, env);
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'fixture seed');

  return {
    world,
    root,
    env,
    git,
    gitAt,
    bootstrapDir: path.join(root, '.git', 'ctm-test-broker-bootstrap'),
    hooksDir: path.join(root, '.git', 'hooks'),
  };
}

function install(fixture, args = []) {
  return spawnSync('bash', [path.join(fixture.root, BIN, 'install-hooks.sh'), ...args], { cwd: fixture.root, env: fixture.env, encoding: 'utf8' });
}

// A commit with the hooks ENABLED: this is the path the incident broke.
function commitIn(cwd, env, message) {
  return spawnSync('git', ['commit', '-q', '--allow-empty', '-m', message], { cwd, env, encoding: 'utf8' });
}

// ---------------------------------------------------------------------------------------------
// (a) a landed pinned-file change
// ---------------------------------------------------------------------------------------------
test('a landing that changes a pinned file does not block a sibling worktree (no install-hooks re-run)', () => {
  const fixture = makeRepo();
  const installed = install(fixture);
  assert.equal(installed.status, 0, `install-hooks.sh failed:\n${installed.stdout}\n${installed.stderr}`);
  assert.ok(fs.existsSync(path.join(fixture.bootstrapDir, 'test-broker-protocol.js')), 'bootstrap snapshot was pinned');
  const seed = fixture.git('rev-parse', 'HEAD').trim();

  // (1) A LANDING on the target changes a pinned file and regenerates its manifest digest.
  const pinnedRel = 'test-gate.sh';
  fs.appendFileSync(path.join(fixture.root, BIN, pinnedRel), '\n# landed change\n');
  writeManifest(fixture.root, fixture.env);
  fixture.git('add', '-A');
  fixture.git('commit', '-q', '--no-verify', '-m', 'landing: pinned file + manifest');
  const landed = fixture.git('rev-parse', 'HEAD').trim();
  const landedDigest = readManifest(fixture.root).files[pinnedRel];
  assert.equal(landedDigest, sha256(path.join(fixture.root, BIN, pinnedRel)), 'the landing manifest pins the landed file');
  const seedDigest = JSON.parse(fixture.git('show', `${seed}:${BIN}/test-broker-protocol.manifest.json`)).files[pinnedRel];
  assert.notEqual(seedDigest, landedDigest, 'the landing changed the pinned digest');

  // (2) A FRESH sibling worktree based on the new target commits with no install-hooks re-run.
  const fresh = path.join(fixture.world, 'wt-fresh');
  fixture.git('worktree', 'add', '--quiet', '--detach', fresh, landed);
  const freshCommit = commitIn(fresh, fixture.env, 'fresh sibling commit');
  assert.equal(freshCommit.status, 0, `a worktree at the landed target was refused:\n${freshCommit.stdout}\n${freshCommit.stderr}`);

  // (3) A sibling that INTEGRATED the landing: `merge=derived` keeps its own (pre-merge) manifest
  //     while the pinned file takes the target's content -- exactly the incident's drift.
  const sibling = path.join(fixture.world, 'wt-merge');
  fixture.git('worktree', 'add', '--quiet', '-b', 'sibling', sibling, seed);
  const siblingGit = fixture.gitAt(sibling);
  fs.appendFileSync(path.join(sibling, BIN, 'test-broker-hook-bootstrap.sh'), '\n# sibling edit\n');
  writeManifest(sibling, fixture.env);
  siblingGit('add', '-A');
  siblingGit('commit', '-q', '--no-verify', '-m', 'sibling work');
  const merged = spawnSync('git', ['merge', '--no-edit', '--no-verify', landed], { cwd: sibling, env: fixture.env, encoding: 'utf8' });
  assert.equal(merged.status, 0, `merging the landing into the sibling failed:\n${merged.stdout}\n${merged.stderr}`);

  const siblingManifest = readManifest(sibling).files[pinnedRel];
  const siblingActual = sha256(path.join(sibling, BIN, pinnedRel));
  assert.notEqual(siblingManifest, siblingActual, 'derived drift: the sibling manifest is stale for the pinned file');
  assert.equal(siblingActual, landedDigest, 'the sibling carries the landed content of the pinned file');

  const driftCommit = commitIn(sibling, fixture.env, 'commit on a drift-carrying worktree');
  assert.equal(driftCommit.status, 0, `a drift-carrying worktree was refused:\n${driftCommit.stdout}\n${driftCommit.stderr}`);
  assert.doesNotMatch(driftCommit.stderr, /CLIENT_PROTOCOL_OLD/);

  // (4) A candidate whose protocol is GENUINELY incompatible is still refused: a pinned file edited
  //     by hand, so it matches neither that tree's manifest nor the landing target's.
  const bad = path.join(fixture.world, 'wt-bad');
  fixture.git('worktree', 'add', '--quiet', '--detach', bad, landed);
  fs.appendFileSync(path.join(bad, BIN, 'test-broker-protocol.js'), '\n// hand edit, manifest not regenerated\n');
  const badCommit = commitIn(bad, fixture.env, 'incompatible commit');
  assert.notEqual(badCommit.status, 0, 'a hand-edited pinned file must still be refused');
  assert.match(badCommit.stderr, /CLIENT_PROTOCOL_OLD/);
  assert.match(badCommit.stderr, /broker protocol digest mismatch for test-broker-protocol\.js/);
  assert.match(badCommit.stderr, /blocked: candidate worktree is incompatible with fair broker protocol/);
});

// ---------------------------------------------------------------------------------------------
// (b) the landed-tree fence
// ---------------------------------------------------------------------------------------------
test('the landed-tree fence resolves the target on the remote, not the stale local ref', () => {
  const fixture = makeRepo({ ctmJson: { landing: { target: 'main', mode: 'serial', publish: { remote: 'origin' } } } });
  const bare = path.join(fixture.world, 'origin.git');
  assert.equal(spawnSync('git', ['init', '-q', '--bare', bare], { env: fixture.env, encoding: 'utf8' }).status, 0);
  fixture.git('remote', 'add', 'origin', bare);
  fixture.git('push', '-q', 'origin', 'main');
  const seed = fixture.git('rev-parse', 'HEAD').trim();

  // The landing target advances on the REMOTE; the shared clone's local `main` is then rewound, the
  // way a shared clone that is never fast-forwarded looks (`git fetch` moves only origin/main).
  fs.writeFileSync(path.join(fixture.root, 'README.md'), 'landed on the remote\n');
  fixture.git('add', '-A');
  fixture.git('commit', '-q', '--no-verify', '-m', 'landing on the remote target');
  const remoteTip = fixture.git('rev-parse', 'HEAD').trim();
  fixture.git('push', '-q', 'origin', 'main');
  fixture.git('reset', '-q', '--hard', seed);
  assert.equal(fixture.git('rev-parse', 'main').trim(), seed, 'local main is stale');
  assert.equal(fixture.git('rev-parse', 'refs/remotes/origin/main').trim(), remoteTip, 'origin/main holds the landing');

  // HEAD is the remote target's tip, which local main does not contain: landed, not unlanded.
  fixture.git('checkout', '-q', '-b', 'landed-checkout', remoteTip);
  const landed = install(fixture);
  assert.equal(landed.status, 0, `install-hooks refused a landed HEAD:\n${landed.stdout}\n${landed.stderr}`);
  assert.doesNotMatch(landed.stderr, /is not on /);
  assert.ok(fs.existsSync(path.join(fixture.hooksDir, 'pre-commit')), 'hooks were installed from the landed tree');

  // A commit that is NOT on the remote target is still refused without --from-unlanded.
  fs.writeFileSync(path.join(fixture.root, 'README.md'), 'never landed\n');
  fixture.git('add', '-A');
  fixture.git('commit', '-q', '--no-verify', '-m', 'unlanded work');
  const refused = install(fixture);
  assert.equal(refused.status, 2, `expected a refusal, got:\n${refused.stdout}\n${refused.stderr}`);
  assert.match(refused.stderr, /refused: source HEAD [0-9a-f]+ is not on origin\/main/);

  const excused = install(fixture, ['--from-unlanded', 'landed-tree fence fixture']);
  assert.equal(excused.status, 0, `--from-unlanded did not proceed:\n${excused.stdout}\n${excused.stderr}`);
  assert.match(excused.stderr, /WARNING: installing from an UNLANDED tree/);
});
