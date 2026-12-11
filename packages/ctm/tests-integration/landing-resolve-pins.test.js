'use strict';
// The resolver-tip pin check: `land resolve`
// runs the derived-pin check on the RESOLVER TIP with `regenerate: false` — a resolver regenerates
// nothing, it validates a hand-made merge commit — so a commit whose derived files are stale is
// refused BEFORE `queue.enqueue`, and the refusal carries the regenerate command for the red file.
//
// The world is a scratch repository under os.tmpdir(): a sync job whose two sides are `base` and
// `tip`, a `resolver` branch holding the real two-parent merge commit `{base, tip}`, and the pin
// fixture — a committed `landing.refresh` entry naming the broker manifest, its generator, and the
// check scripts themselves as stand-ins at the paths the module resolves. The broker check is the one
// that is red, so the case proves BOTH halves of the refusal, and the hint that names the entry.
//
// Tier: integration. No gate, no runner, no port, no service manager — `cmdResolve` refuses before it
// could start one.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const resolveCli = require('../lib/landing/resolve-cli');
const queue = require('../lib/landing/queue');
const { commonDir, toplevel } = require('../lib/landing/git');
const mergePinCheck = require('../lib/landing/merge-pin-check');
const { PIN_CHECKS } = require('../lib/landing/merge-pin-check');
// This file's scratch repositories carry a committed `.ctm.json` that the landing
// loaders read IN PROCESS, so the roots it makes below have to be trusted here. No `bin/land.js`
// child is spawned by this file (it drives `resolveCli.cmdResolve` directly), so `trustEnv()` is not
// needed — only the in-process reader pin.
const { trustRepos } = require('../tests/helpers/landing-world');
// The layout, resolved — never spelled (`binDirName` walks the same probe the runner does, so this file
// runs in the OSS export layout too).
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName, resolveAgentDir } = require('@memda/shared/repo-root.js');

const CTM_DIR = projectDirs().ctm;
const MEMDA_DIR = path.relative(REPO_ROOT, resolveAgentDir(__dirname));
const BIN_DIR = binDirName(__dirname);
const MANIFEST_REL = [BIN_DIR, 'test-broker-protocol.manifest.json'].join('/');

// The check the case is about is the BROKER one: `--root .` is red (a stale manifest), every other
// stand-in exits 0, so `reds` must be exactly that one row.
const RED_CHECK = 'test-broker-protocol';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Resolve Pins Test',
  GIT_AUTHOR_EMAIL: 'resolve-pins-test@example.com',
  GIT_COMMITTER_NAME: 'Resolve Pins Test',
  GIT_COMMITTER_EMAIL: 'resolve-pins-test@example.com',
};

const tmpDirs = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  trustRepos(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args, extraEnv) {
  return spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv(extraEnv)), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function runOk(cwd, args, extraEnv) {
  const res = runGit(cwd, args, extraEnv);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function tipOf(repo, rev) {
  return runOk(repo, ['rev-parse', rev]).trim();
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// The resolver's own two sides: `base` (which carries every fixture file, so both the policy the target
// holds and the policy the worktree's own index answers agree) and `tip` (one extra commit).
function mkJobWorld(prefix, { baseFiles = {}, tipFiles = {} } = {}) {
  const dir = mkTmp(prefix);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  for (const [rel, content] of Object.entries(baseFiles)) writeFile(path.join(repo, rel), content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base: the landing policy and the pin fixtures']);
  const base = tipOf(repo, 'main');

  runOk(repo, ['checkout', '-q', '-b', 'tip', base]);
  for (const [rel, content] of Object.entries(tipFiles)) writeFile(path.join(repo, rel), content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'tip: the other side']);
  const tip = tipOf(repo, 'tip');

  // The resolver's own branch: the REAL two-parent merge of the two sides `resolutionCommit` demands.
  // The worktree is LEFT on it (the verb validates `job.base..HEAD` of the resolver's branch).
  runOk(repo, ['checkout', '-q', '-b', 'resolver', base]);
  runOk(repo, ['merge', '--no-ff', '-m', 'resolve: merge tip into base', 'tip']);
  const merged = tipOf(repo, 'resolver');
  return { dir, repo, base, tip, merged };
}

// Every `PIN_CHECKS` entry as a stand-in script, at the path the module resolves for it: a check the
// module names differently is a missing file, i.e. a red row, never a silent pass.
function pinScripts() {
  const files = {};
  for (const pin of PIN_CHECKS) {
    const rel = path.join(pin.cwdRel, pin.argv[1]).split(path.sep).join('/');
    files[rel] = pin.check === RED_CHECK
      ? "console.error('broker manifest is stale: run the write-manifest entry');\nprocess.exit(1);\n"
      : 'process.exit(0);\n';
  }
  files[path.join(CTM_DIR, 'lint', 'test-file-count-baseline.json').split(path.sep).join('/')] = JSON.stringify({ ceilings: { [path.basename(CTM_DIR)]: 0 } });
  files[path.join(MEMDA_DIR, 'lint', 'test-file-count-baseline.json').split(path.sep).join('/')] = JSON.stringify({ ceilings: { [path.basename(MEMDA_DIR)]: 0 } });
  return files;
}

// The ONE derived-file list: `landing.refresh[]`, whose entry names the manifest the red check
// measures, so the hint this module reports can only come from here.
const CTM_CONFIG = JSON.stringify({
  landing: {
    target: 'main',
    refresh: [{ paths: [MANIFEST_REL], run: `node ${BIN_DIR}/test-broker-protocol.js --write-manifest` }],
  },
}, null, 2);

// The "nothing to regenerate" policy: a valid `.ctm.json` whose `landing.refresh` is empty, so
// the pass has no entry to run (and no `paths[]` for the policy validator to match against a tracked
// file). This is the shape every scratch world has.
const CTM_CONFIG_BARE = JSON.stringify({ landing: { target: 'main' } }, null, 2);

function seedSyncJob(repo, { id, base, tip }) {
  const root = path.join(commonDir(repo), 'landing');
  queue.enqueue(root, {
    contract: 1,
    kind: 'sync',
    id,
    repo,
    branch: 'main',
    tip,
    title: `${id}: seeded sync job`,
    state: 'blocked',
    reason: 'conflict',
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    gateLog: null,
    timestamps: { queued: queue.nowIso() },
  });
  return id;
}

function optsFor(repo, jobId) {
  return { flags: new Set(), values: { worktree: repo }, positionals: [jobId] };
}

describe('land resolve: the derived-pin check on the resolver tip', () => {
  test('a red derived-pin check refuses before enqueue, and the hint names its regenerate command', async () => {
    const world = mkJobWorld('resolve-pins-', {
      baseFiles: { '.ctm.json': CTM_CONFIG, [MANIFEST_REL]: '{}\n', 'src.txt': 'base\n', ...pinScripts() },
      tipFiles: { 'tip.txt': 'tip\n' },
    });
    const job = seedSyncJob(world.repo, { id: queue.newJobId(), base: world.base, tip: world.tip });
    const root = path.join(commonDir(world.repo), 'landing');
    const orderBefore = queue.readQueue(root).order;

    resolveCli.configure({
      progress: () => {},
      emitJsonOrLine: () => {},
      context: (cwd) => ({ cwd, top: toplevel(cwd), common: commonDir(cwd), root: path.join(commonDir(cwd), 'landing') }),
      branchRef: (name) => `refs/heads/${name}`,
      CONTRACT: 1,
      WAIT_TIMEOUT_MS: 1000,
    });

    await assert.rejects(
      () => resolveCli.cmdResolve(optsFor(world.repo, job), world.repo),
      (error) => {
        assert.strictEqual(error.code, 'derived_pins_red', error.message);
        assert.match(error.message, /derived-pin check/);
        // The hint names the regenerate command, read from the `.ctm.json` refresh entries.
        assert.match(String(error.next_step), new RegExp(`node ${BIN_DIR}/test-broker-protocol\\.js --write-manifest`));
        assert.strictEqual(error.reds.length, 1);
        assert.strictEqual(error.reds[0].check, RED_CHECK);
        assert.strictEqual(error.reds[0].exit, 1);
        assert.match(error.reds[0].tail.join('\n'), /manifest is stale/);
        assert.strictEqual(error.reds[0].hint, `node ${BIN_DIR}/test-broker-protocol.js --write-manifest`);
        return true;
      },
    );

    // Refused BEFORE `queue.enqueue`: no resolve job was written and the order is untouched, so no
    // runner ever saw it.
    assert.deepStrictEqual(queue.readQueue(root).order, orderBefore, 'nothing was enqueued');
    assert.deepStrictEqual(
      queue.listJobs(root).filter((entry) => entry && entry.kind === 'resolve').map((entry) => entry.id),
      [],
      'no resolve job exists',
    );
  });

  test('the same world with the switch off enqueues as today', async () => {
    const world = mkJobWorld('resolve-pins-off-', {
      baseFiles: { '.ctm.json': CTM_CONFIG, [MANIFEST_REL]: '{}\n', 'src.txt': 'base\n', ...pinScripts() },
      tipFiles: { 'tip.txt': 'tip\n' },
    });
    const job = seedSyncJob(world.repo, { id: queue.newJobId(), base: world.base, tip: world.tip });
    const root = path.join(commonDir(world.repo), 'landing');
    // The runner start is stubbed OUT: this case is about the check not running, never about a runner
    // (the real one spawns a detached process). Restored in the `finally` below.
    const syncCli = require('../lib/landing/sync-cli');
    const realEnsure = syncCli.ensureRunner;
    let started = 0;
    syncCli.ensureRunner = () => { started += 1; return { runner: 'self', pid: null }; };
    resolveCli.configure({
      progress: () => {},
      emitJsonOrLine: () => {},
      context: (cwd) => ({ cwd, top: toplevel(cwd), common: commonDir(cwd), root: path.join(commonDir(cwd), 'landing') }),
      branchRef: (name) => `refs/heads/${name}`,
      CONTRACT: 1,
      WAIT_TIMEOUT_MS: 1000,
    });
    const previous = process.env.LAND_MERGE_PIN_CHECK;
    process.env.LAND_MERGE_PIN_CHECK = '0';
    let code;
    try {
      code = await resolveCli.cmdResolve(optsFor(world.repo, job), world.repo);
    } finally {
      syncCli.ensureRunner = realEnsure;
      if (previous === undefined) delete process.env.LAND_MERGE_PIN_CHECK;
      else process.env.LAND_MERGE_PIN_CHECK = previous;
    }

    assert.strictEqual(code, 0, 'the switch restores the pre-check behaviour exactly');
    assert.strictEqual(started, 1, 'the runner start is reached exactly as it was before the check existed');
    assert.strictEqual(
      queue.listJobs(root).filter((entry) => entry && entry.kind === 'resolve').length,
      1,
      'the resolve job is enqueued with the switch off',
    );
  });

  // A check whose SCRIPT the probe tree does not carry is NOT APPLICABLE to that tree. This is
  // the shape of every landing fixture (and of a fresh export): a scratch repository with a policy and
  // some files, and no `bin/` at all. Reading "the script is not here" as a red refused every resolve
  // in such a world, which is exactly the failure this guard exists to prevent.
  test('a probe tree that carries no check script is not refused: every pin is absent, none is red', async () => {
    const world = mkJobWorld('resolve-pins-absent-', {
      // `.ctm.json` with NO `landing.refresh` entries (nothing to regenerate — and nothing for the
      // policy validator to match against a tracked file) and NO pin scripts.
      baseFiles: { '.ctm.json': CTM_CONFIG_BARE, 'src.txt': 'base\n' },
      tipFiles: { 'tip.txt': 'tip\n' },
    });
    for (const pin of PIN_CHECKS) {
      assert.strictEqual(
        fs.existsSync(path.join(world.repo, pin.cwdRel, pin.argv[1])),
        false,
        `${pin.check}'s stand-in is deliberately absent from this world`,
      );
    }

    // The unit itself: `ok`, nothing refreshed, and one `{check, skipped:'absent'}` record per pin.
    const config = JSON.parse(CTM_CONFIG_BARE).landing;
    const result = await mergePinCheck.checkMergePins({
      cwd: world.repo,
      config,
      commit: world.merged,
      regenerate: false,
      jobId: queue.newJobId(),
    });
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(result.refreshed, []);
    assert.strictEqual(result.flagOff, undefined);
    assert.deepStrictEqual(
      result.skipped,
      PIN_CHECKS.map((pin) => ({ check: pin.check, skipped: 'absent' })),
      'every pin is recorded as not applicable, in the order',
    );

    // ... and through the verb: the resolver enqueues, exactly as it did before the check existed.
    const job = seedSyncJob(world.repo, { id: queue.newJobId(), base: world.base, tip: world.tip });
    const root = path.join(commonDir(world.repo), 'landing');
    const syncCli = require('../lib/landing/sync-cli');
    const realEnsure = syncCli.ensureRunner;
    let started = 0;
    syncCli.ensureRunner = () => { started += 1; return { runner: 'self', pid: null }; };
    resolveCli.configure({
      progress: () => {},
      emitJsonOrLine: () => {},
      context: (cwd) => ({ cwd, top: toplevel(cwd), common: commonDir(cwd), root: path.join(commonDir(cwd), 'landing') }),
      branchRef: (name) => `refs/heads/${name}`,
      CONTRACT: 1,
      WAIT_TIMEOUT_MS: 1000,
    });
    let code;
    try {
      code = await resolveCli.cmdResolve(optsFor(world.repo, job), world.repo);
    } finally {
      syncCli.ensureRunner = realEnsure;
    }
    assert.strictEqual(code, 0, 'nothing is refused in a tree the checks do not apply to');
    assert.strictEqual(started, 1, 'the runner start is reached');
    assert.strictEqual(
      queue.listJobs(root).filter((entry) => entry && entry.kind === 'resolve').length,
      1,
      'the resolve job is enqueued',
    );
  });
});
