'use strict';

// This file holds the
// admission corpus test + the request-path spawn test for the new
// review_repos registry. Folded into ONE tests-integration file — the CTM tests/ (unit)
// tier is at its ratchet ceiling (1173/1173), and this file touches a real temp DB and real
// git fixtures on disk, which already places it in the integration tier per the repo's
// spawn/real-server tier rule.
//
// Never touches ~/.memda, ~/.claude, ~/.codex, or ports 3456/3457 — every fixture here is a
// fresh mkdtemp dir, closed/removed in `after()`.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { scanReviewRoots } = require('../lib/review-root-scan');

// This corpus owns admission, persistence and exact Git fan-out, not OS watch
// delivery (review-registry-watch.test.js retains that empirical coverage).
const fixtureWatchHandles = [];
let nativeWatchBoundaryCalls = 0;
const originalFsWatch = fs.watch;
function controlledFixtureWatch(dir, options, listener) {
  // The registry now attaches an 'error' listener to every
  // handle it creates (`.on('error', …)`), so a bare `{ close() }` fake would make the
  // production path throw a TypeError into its own best-effort catch instead of arming.
  const handle = { dir, persistent: options?.persistent, listener, closed: false, on() { return this; }, close() { this.closed = true; } };
  fixtureWatchHandles.push(handle);
  return handle;
}
function createFixtureRegistry(deps, opts = {}) {
  return createReviewRepoRegistry(deps, { ...opts, watch: controlledFixtureWatch });
}
before(() => {
  // Poison only this process-local boundary with counted inert handles. A
  // default native-watch call must fail the final assertion, not disappear in
  // the production owner's best-effort watcher error handling.
  fs.watch = (...args) => { nativeWatchBoundaryCalls += 1; return controlledFixtureWatch(...args); };
});
after(() => {
  fs.watch = originalFsWatch;
  assert.ok(fixtureWatchHandles.length > 0, 'the real registry must register watch handles');
  assert.ok(fixtureWatchHandles.every(handle => handle.persistent === false), 'all registry watches must remain non-persistent');
  assert.ok(fixtureWatchHandles.every(handle => typeof handle.listener === 'function'), 'every actual registration supplies its event callback');
  assert.ok(fixtureWatchHandles.every(handle => handle.closed), 'all registered fixture watch handles must be closed');
  assert.equal(nativeWatchBoundaryCalls, 0, `the admission/count corpus reached the native watch boundary ${nativeWatchBoundaryCalls} time(s)`);
});

const { admitReviewRepo, defaultAdmissionEnv } = require('../lib/review-repo-admission');

// review-repo-admission.js is now truly pure — it no longer ships default
// fs/git-backed realpath/gitFacts implementations. Tests MAY use sync fs/child_process APIs
// (only production main-thread code may not), so this file keeps its own tiny sync helpers
// and injects them into every admitReviewRepo() env built below.
function _syncRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null; /* expected: missing/unreadable path is a normal admission answer ('missing') */
  }
}
function _syncGitFacts(p) {
  try {
    const out = execFileSync('git', ['-C', p, 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], {
      env: sanitizedGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = String(out || '').trim().split('\n');
    // --git-common-dir is only absolute for a linked worktree; for a primary repo it's the
    // relative ".git", which must be resolved against cwd before comparing it to gitDir.
    const commonDir = lines[2] ? path.resolve(p, lines[2]) : null;
    return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
  } catch {
    return { toplevel: null, gitDir: null, commonDir: null }; /* expected: not-a-repo is a normal answer, not a failure */
  }
}

describe('review-repo-admission (admission corpus)', () => {
  const fixturePath = path.join(__dirname, '..', 'tests', 'fixtures', 'review-junk-paths.txt');
  const lines = fs.readFileSync(fixturePath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  // admitReviewRepo() now checks scratchRoot
  // then tmpRoots BEFORE home-containment, so 'temp'/'scratch' are reachable for paths
  // outside HOME too (the common case for real leaked mkdtemp cwds on macOS) --
  // 'outside-home' is now the reason only when a path is neither under scratch, under a
  // tmp root, nor under HOME. SCRATCH_ROOT is a synthetic ancestor of this fixture's 10
  // scratchpad lines; production never injects a real scratchRoot today (see
  // defaultAdmissionEnv()'s own comment -- 'scratch' stays a test-only reason), so this
  // value exists purely to exercise the scratch-before-tmp ordering.
  const SCRATCH_ROOT = '/private/tmp/claude-501';
  function fakeEnv() {
    return { ...defaultAdmissionEnv(), scratchRoot: SCRATCH_ROOT, realpath: (p) => p, gitFacts: _syncGitFacts, hidden: new Set() };
  }

  const home = os.homedir();
  const TMP_ROOTS = defaultAdmissionEnv().tmpRoots;
  function _underRoot(p, root) {
    return p === root || p.startsWith(root + path.sep);
  }
  function expectedJunkReason(p) {
    // Mirrors admitReviewRepo()'s own order: scratch (most specific) before the generic
    // tmp roots, before home-containment. `/private/tmp/claude-501/leftover-session-dir`
    // (one of the fixture's "4 /tmp and /private/tmp paths") is ALSO nested under
    // SCRATCH_ROOT, so it correctly comes out 'scratch', not 'temp' -- the same
    // more-specific-root-wins rule that gives the 10 scratchpad lines their reason.
    if (_underRoot(p, SCRATCH_ROOT)) return 'scratch';
    if (TMP_ROOTS.some((root) => _underRoot(p, root))) return 'temp';
    if (p === home || p.startsWith(home + path.sep)) {
      return p.includes('/node_modules/') ? 'dependency-dir' : 'temp';
    }
    return 'outside-home';
  }

  test('every junk-corpus line is rejected with the expected reason', () => {
    assert.equal(lines.length, 60, 'fixture should carry 60 synthetic junk paths');
    const env = fakeEnv();
    for (const line of lines) {
      const result = admitReviewRepo(line, env);
      assert.equal(result.ok, false, `expected ${line} to be rejected`);
      assert.equal(result.reason, expectedJunkReason(line), `wrong reason for ${line}`);
    }
  });

  test('every rejection reason in the corpus is one of the documented set', () => {
    const env = fakeEnv();
    const allowed = new Set(['temp', 'scratch', 'dependency-dir', 'outside-home']);
    for (const line of lines) {
      const result = admitReviewRepo(line, env);
      assert.ok(allowed.has(result.reason), `unexpected reason ${result.reason} for ${line}`);
    }
  });
});

describe('review-repo-admission (real git corpus: primary/worktree/hidden/not-git)', () => {
  let tmpRoot;
  let home;
  let repoA;
  let repoB;
  let worktreePath;
  let plainDir;
  let hiddenDir;
  let subInRepoA;
  let subInWorktree;

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  before(() => {
    // Realpath the mkdtemp root immediately: on macOS os.tmpdir() is a symlink
    // (/var/folders/... -> /private/var/folders/...), and admitReviewRepo compares
    // fs.realpathSync(candidate) against env.home literally, so env.home must already be
    // the resolved path or every candidate under it spuriously fails the home check.
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-admission-git-')));
    home = path.join(tmpRoot, 'home');
    fs.mkdirSync(home, { recursive: true });

    repoA = path.join(home, 'repoA');
    repoB = path.join(home, 'repoB');
    plainDir = path.join(home, 'plain-dir');
    hiddenDir = path.join(home, 'hidden-dir');
    fs.mkdirSync(repoA);
    fs.mkdirSync(repoB);
    fs.mkdirSync(plainDir);
    fs.mkdirSync(hiddenDir);

    git(repoA, ['init', '-q']);
    git(repoA, ['-c', 'user.email=review-hub@test.invalid', '-c', 'user.name=review-hub-test', 'commit', '--allow-empty', '-q', '-m', 'init']);
    git(repoB, ['init', '-q']);
    git(repoB, ['-c', 'user.email=review-hub@test.invalid', '-c', 'user.name=review-hub-test', 'commit', '--allow-empty', '-q', '-m', 'init']);

    worktreePath = path.join(home, 'repoA-worktree');
    git(repoA, ['worktree', 'add', '-q', '-b', 'wt-branch', worktreePath]);

    subInRepoA = path.join(repoA, 'nested', 'subdir');
    fs.mkdirSync(subInRepoA, { recursive: true });
    subInWorktree = path.join(worktreePath, 'nested-in-wt');
    fs.mkdirSync(subInWorktree, { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // Isolate the git-facts assertions from the tmp/scratch reject rules exercised above —
  // every mkdtemp fixture in this whole test process necessarily lives under os.tmpdir(),
  // so this env deliberately does not reject on tmpRoots/scratchRoot; only REJECT_SEGMENTS,
  // hidden, and the git-facts checks are in play here.
  function gitFactsEnv(hidden) {
    const base = defaultAdmissionEnv({ home });
    return { ...base, tmpRoots: [], scratchRoot: path.join(home, '__unused_scratch__'), hidden: hidden || new Set(), realpath: _syncRealpath, gitFacts: _syncGitFacts };
  }

  test('primary repo is admitted with kind primary and repoRoot == realpath', () => {
    const result = admitReviewRepo(repoA, gitFactsEnv());
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'primary');
    assert.equal(result.repoRoot, result.realpath);
    assert.equal(fs.realpathSync(repoA), result.realpath);
  });

  test('second primary repo is admitted independently', () => {
    const result = admitReviewRepo(repoB, gitFactsEnv());
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'primary');
  });

  test('linked worktree is admitted with kind worktree and repoRoot pointing at the main repo', () => {
    const result = admitReviewRepo(worktreePath, gitFactsEnv());
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'worktree');
    assert.equal(result.repoRoot, fs.realpathSync(repoA));
  });

  test('a hidden path is rejected with reason hidden', () => {
    const hiddenRealpath = fs.realpathSync(hiddenDir);
    const env = gitFactsEnv(new Set([hiddenRealpath]));
    const result = admitReviewRepo(hiddenDir, env);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'hidden');
  });

  test('a plain (non-git) directory is rejected with reason not-git', () => {
    const result = admitReviewRepo(plainDir, gitFactsEnv());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'not-git');
  });

  test('a missing path is rejected with reason missing', () => {
    const env = { ...gitFactsEnv(), realpath: () => null };
    const result = admitReviewRepo(path.join(home, 'does-not-exist'), env);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'missing');
  });

  // A subdirectory of a repo (e.g. ~/ws/project/memda inside the
  // ~/ws/project repo) is a routine session cwd and must resolve to its repo, not 'not-git'.
  test('a subdir of a primary repo is admitted as its toplevel, with viaSubdir true', () => {
    const result = admitReviewRepo(subInRepoA, gitFactsEnv());
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'primary');
    assert.equal(result.realpath, fs.realpathSync(repoA));
    assert.equal(result.repoRoot, fs.realpathSync(repoA));
    assert.equal(result.viaSubdir, true);
  });

  test('a subdir of a linked worktree resolves to the worktree path with kind worktree', () => {
    const result = admitReviewRepo(subInWorktree, gitFactsEnv());
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'worktree');
    assert.equal(result.realpath, fs.realpathSync(worktreePath));
    assert.equal(result.repoRoot, fs.realpathSync(repoA));
    assert.equal(result.viaSubdir, true);
  });

  // The pre-commit gate's mktemp worktree (`.worktrees/precommit-staged.XXXXXX`) is deleted
  // right after the commit; admitting it produced `statusV2 failed ... spawn git ENOENT` x47.
  test('a precommit-staged.* gate worktree is rejected as temp; a sibling feature worktree is admitted', () => {
    const gateWt = path.join(repoA, '.worktrees', 'precommit-staged.AbC123');
    const featureWt = path.join(repoA, '.worktrees', 'feature-x');
    git(repoA, ['worktree', 'add', '-q', '--detach', gateWt]);
    git(repoA, ['worktree', 'add', '-q', '-b', 'feature-x', featureWt]);
    assert.deepEqual(admitReviewRepo(gateWt, gitFactsEnv()), { ok: false, reason: 'temp' });
    const ok = admitReviewRepo(featureWt, gitFactsEnv());
    assert.equal(ok.ok, true);
    assert.equal(ok.kind, 'worktree');
  });

  test('a subdir candidate whose toplevel is a precommit-staged.* dir is rejected via the toplevel check', () => {
    const gateTop = path.join(home, '.worktrees', 'precommit-staged.Zz9');
    const env = { ...gitFactsEnv(), gitFacts: () => ({ toplevel: gateTop, gitDir: gateTop, commonDir: gateTop }) };
    assert.deepEqual(admitReviewRepo(subInRepoA, env), { ok: false, reason: 'temp' });
  });
});

// --- request-path spawn test ---------------------------------------------------
// Wrap child_process.spawn/execFile (the async primitives git-utils.js destructures at
// module load) with counters BEFORE anything requires git-utils.js in this process, so the
// wrapped functions are the ones git-utils's own module-scope `const { execFile, spawn } =
// require('child_process')` captures. Fixture setup below deliberately uses execFileSync
// (a different underlying primitive, spawnSync) so it never touches these counters.
const childProcess = require('node:child_process');
const _originalSpawn = childProcess.spawn;
const _originalExecFile = childProcess.execFile;
let _spawnCount = 0;
// Classified counters for the exact-count test below. git-utils.js
// captures `execFile`/`spawn` ONCE at module load (destructured from child_process), so a
// later re-patch of childProcess.execFile from inside a test would never be seen by
// git-utils — these classified counters must live in THIS same top-of-file patch.
let _classifiedStatusSpawns = 0;
let _classifiedDiffSpawns = 0;
let _classifiedOtherSpawns = 0;
function _classifyGitSpawn(cmd, args) {
  if (cmd !== 'git' || !Array.isArray(args)) return;
  if (args.includes('status')) _classifiedStatusSpawns++;
  else if (args.includes('diff') || args.includes('diff-tree')) _classifiedDiffSpawns++;
  else _classifiedOtherSpawns++;
}
childProcess.spawn = function patchedSpawn(cmd, args, ...rest) {
  _spawnCount++;
  _classifyGitSpawn(cmd, args);
  return _originalSpawn.call(this, cmd, args, ...rest);
};
childProcess.execFile = function patchedExecFile(cmd, args, ...rest) {
  _spawnCount++;
  _classifyGitSpawn(cmd, args);
  return _originalExecFile.call(this, cmd, args, ...rest);
};

// Fixture-repo cloning (NOT the counted async primitives above, and not a git invocation at
// all): the system-scope git config (/etc/gitconfig core.hooksPath) runs a 4-hook chain on
// every fixture `git commit`, ~0.35-3 s each under host load — 70 of them, and
// that alone was the reason this file hit the 300 s gate timeout. Build ONE template
// repo per shape (one commit), then copy it per fixture: same on-disk repo, one commit total.
// Not a hook override: fewer commits, same git.
function cloneTemplateRepo(templatePath, destPath) {
  fs.cpSync(templatePath, destPath, { recursive: true });
}

const tempDb = require('../tests/helpers/temp-db');
const { createReviewRepoRegistry } = require('../lib/review-repo-registry');
const { createReviewReposStore } = require('../lib/storage/review-repos-store');
// Measured: default fs.watch opens 2 FSEvents watchers per real git repo and close() takes ~1.2 s each on macOS (124 s for 50 repos); these tests assert spawn counts, not watching (see review-registry-watch.test.js).
const noWatch = () => ({ close() {}, on() { return this; } });
const gitUtils = require('../git-utils'); // captured AFTER the monkey-patch above

describe('review-repo-registry request path (snapshot never spawns)', () => {
  let dir;
  let db;
  let store;
  let repos = []; // { path, changed }

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-request-path-'));
    db = require('../db');
    tempDb.cloneDb(dir, { dbModule: db });
    // The review_repos accessors moved out of db.js into their own store
    // module — db.js only still owns closeDb()/getDomainDb() here.
    store = createReviewReposStore(db.getDomainDb);

    const reposRoot = path.join(dir, 'repos');
    fs.mkdirSync(reposRoot, { recursive: true });

    // ONE template repo (a single `git commit`) cloned per fixture repo below — the template
    // lives next to `repos/`, is never upserted as a row, and is not itself a fixture repo.
    const templatePath = path.join(dir, 'template');
    fs.mkdirSync(templatePath, { recursive: true });
    git(templatePath, ['init', '-q']);
    git(templatePath, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);

    // 10 "changed" repos, each contributing 4 admitted rows (the repo root + 3 subdirectories
    // — a realistic stand-in for nested worktree/session cwds under the same repo).
    for (let i = 0; i < 10; i++) {
      const repoPath = path.join(reposRoot, `changed-${i}`);
      cloneTemplateRepo(templatePath, repoPath);
      fs.writeFileSync(path.join(repoPath, 'dirty.txt'), 'uncommitted change\n');
      const rowPaths = [repoPath];
      for (let j = 0; j < 3; j++) {
        const sub = path.join(repoPath, `sub${j}`);
        fs.mkdirSync(sub, { recursive: true });
        rowPaths.push(sub);
      }
      for (const p of rowPaths) repos.push({ path: p, changed: true });
    }

    // 10 "clean" repos, one admitted row each.
    for (let i = 0; i < 10; i++) {
      const repoPath = path.join(reposRoot, `clean-${i}`);
      cloneTemplateRepo(templatePath, repoPath);
      repos.push({ path: repoPath, changed: false });
    }

    assert.equal(repos.length, 50, 'fixture should build exactly 50 admitted rows');

    const nowIso = new Date().toISOString();
    for (const r of repos) {
      store.upsertReviewRepo({
        path: r.path,
        kind: 'primary',
        repo_root: r.path,
        git_dir: path.join(r.path, '.git'),
        source: 'sessions',
        admitted: 1,
        reject_reason: '',
        first_seen: nowIso,
        last_seen: nowIso,
        last_session_at: nowIso,
        status_key: '',
        status_json: '{}',
        status_at: 0,
      });
    }
  });

  after(() => {
    try { db.closeDb(); } catch { /* expected: best-effort close in test teardown — db may already be closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('20 sequential snapshot() calls spawn 0 processes', () => {
    async function gitRead(op, payload) {
      if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
      if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
      if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
      if (op === 'repoFacts') {
        const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
        const lines = String(out || '').trim().split('\n').filter(Boolean);
        const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
        return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
      }
      throw new Error(`unsupported gitRead op: ${op}`);
    }

    const registry = createFixtureRegistry({
      db: store,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch });

    // The real property under test is "0 spawns", not a wall-clock
    // budget — a <50ms figure is measured evidence for the report, not a test assertion.
    _spawnCount = 0;
    for (let i = 0; i < 20; i++) {
      const snap = registry.snapshot();
      assert.ok(Array.isArray(snap.projects) && snap.projects.length === 50, 'snapshot should return all 50 mirrored projects');
    }
    assert.equal(_spawnCount, 0, 'snapshot() must never spawn a child process');

    registry.close();
  });

  test('refresh({force:true}) spawns at least one git process', async () => {
    async function gitRead(op, payload) {
      if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
      if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
      if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
      if (op === 'repoFacts') {
        const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
        const lines = String(out || '').trim().split('\n').filter(Boolean);
        const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
        return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
      }
      throw new Error(`unsupported gitRead op: ${op}`);
    }

    const registry = createFixtureRegistry({
      db: store,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch });

    _spawnCount = 0;
    await registry.refresh({ force: true, reason: 'test' });
    assert.ok(_spawnCount > 0, 'refresh({force:true}) should spawn at least one git process (exact counts are covered by a later test in this file)');

    registry.close();
  });
});

// discover() must merge multiple session-feed entries that admit to
// the SAME toplevel path (a repo root entry + one of its subdirectory entries) into one card,
// concatenating sessions instead of the last-processed entry silently winning.
describe('review-repo-registry discover() merges same-repo feed entries', () => {
  let dir;
  let db2;
  let repoRoot;
  let subPath;
  let admissionEnv;
  let store2;

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-merge-')));
    // This fixture necessarily lives under os.tmpdir() (defaultAdmissionEnv()'s real tmpRoots
    // would reject it as 'temp'), and defaultAdmissionEnv() otherwise always uses the REAL
    // os.homedir() as env.home — same problem the admission corpus suite solves by calling
    // admitReviewRepo() directly with a custom env. Going through the registry's discover()
    // instead uses createReviewRepoRegistry's `opts.admissionEnv` test seam, which merges
    // these overrides on top of defaultAdmissionEnv()'s real values (production never passes
    // this option, so real behavior is unaffected).
    admissionEnv = { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') };

    db2 = require('../db');
    tempDb.cloneDb(dir, { dbModule: db2, name: 'merge-task-manager.db' });
    store2 = createReviewReposStore(db2.getDomainDb);

    repoRoot = path.join(dir, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    git(repoRoot, ['init', '-q']);
    git(repoRoot, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);
    subPath = path.join(repoRoot, 'subdir');
    fs.mkdirSync(subPath, { recursive: true });
  });

  after(() => {
    try { db2.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function gitRead(op, payload) {
    if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
    if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
    if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
    if (op === 'repoFacts') {
      const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
      const lines = String(out || '').trim().split('\n').filter(Boolean);
      const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
      return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
    }
    throw new Error(`unsupported gitRead op: ${op}`);
  }

  test('two feed entries (root + subdir) for one repo produce ONE card with both sessions merged', async () => {
    const registry = createFixtureRegistry({
      db: store2,
      gitRead,
      sessionFeed: async () => ({
        entries: [
          {
            cwd: repoRoot,
            mostRecent: '2026-01-01T00:00:00.000Z',
            sessions: [{ id: 'root-session', label: 'root', modifiedAt: '2026-01-01T00:00:00.000Z' }],
          },
          {
            cwd: subPath,
            mostRecent: '2026-01-02T00:00:00.000Z',
            sessions: [{ id: 'sub-session', label: 'sub', modifiedAt: '2026-01-02T00:00:00.000Z' }],
          },
        ],
        stale: false,
      }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch, admissionEnv });

    await registry.discover({ reason: 'test' });
    const snap = registry.snapshot();
    const realRepoRoot = fs.realpathSync(repoRoot);
    const cards = snap.projects.filter((p) => p.path === realRepoRoot);
    assert.equal(cards.length, 1, 'root + subdir entries must merge into exactly one card, not two');
    const card = cards[0];
    assert.deepEqual(card.sessions.map((s) => s.id).sort(), ['root-session', 'sub-session']);
    assert.equal(card.lastSessionAt, '2026-01-02T00:00:00.000Z', 'last_session_at should be the newest mostRecent across the merged entries');

    registry.close();
  });
});

// Untracked files in the card count + files list, and the no-change workTree tick's exact
// spawn/write/broadcast budget.
describe('review-repo-registry untracked files + workTree no-op tick', () => {
  let dir;
  let dbU;
  let storeU;
  let admissionEnvU;
  let repoPath;

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  // Counts only the ops this describe cares about; every spawn goes through gitUtils, whose
  // underlying execFile/spawn the top-of-file patch already classifies.
  function makeGitRead(readCounts) {
    return async function gitReadU(op, payload) {
      if (op === 'statusV2') { readCounts.statusV2++; return await gitUtils.statusPorcelainV2(payload.cwd); }
      if (op === 'getDefaultDiffStat') { readCounts.diffStat++; return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) }; }
      if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
      if (op === 'repoFacts') {
        const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
        const lines = String(out || '').trim().split('\n').filter(Boolean);
        const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
        return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
      }
      throw new Error(`unsupported gitRead op: ${op}`);
    };
  }

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-untracked-')));
    admissionEnvU = { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') };
    dbU = require('../db');
    tempDb.cloneDb(dir, { dbModule: dbU, name: 'untracked-task-manager.db' });
    storeU = createReviewReposStore(dbU.getDomainDb);
    repoPath = path.join(dir, 'repo');
    fs.mkdirSync(repoPath, { recursive: true });
    git(repoPath, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'v1\n');
    git(repoPath, ['add', 'tracked.txt']);
    git(repoPath, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'init']);
  });

  after(() => {
    try { dbU.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function seedRegistry() {
    const registry = createFixtureRegistry({
      db: storeU,
      gitRead: gitReadU,
      sessionFeed: async () => ({
        entries: [{ cwd: repoPath, mostRecent: '', sessions: [{ id: 'u1', modifiedAt: new Date().toISOString() }] }],
        stale: false,
      }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch, admissionEnv: admissionEnvU });
    await registry.discover({ reason: 'seed' });
    return registry;
  }
  const gitReadU = makeGitRead({ statusV2: 0, diffStat: 0 });

  // 1 tracked edit + 2 new files → fileCount 3, untracked 2, and the card's files
  // list carries both new paths (untracked:true) plus the edited path (no untracked flag).
  test('a tracked edit plus two new files gives fileCount 3, untracked 2, and lists both new paths', async () => {
    fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'v2 modified\n');
    fs.writeFileSync(path.join(repoPath, 'n1.txt'), 'new one\n');
    fs.writeFileSync(path.join(repoPath, 'n2.txt'), 'new two\n');

    const registry = await seedRegistry();
    await registry.refresh({ project: repoPath, force: true, reason: 'test' });

    const card = registry.snapshot().projects.find((p) => p.path === repoPath);
    assert.ok(card, 'the repo must be admitted');
    assert.equal(card.fileCount, 3, 'fileCount must include the 2 untracked files on top of the 1 tracked change');
    assert.equal(card.untracked, 2);

    const byPath = Object.fromEntries(card.files.map((f) => [f.path, f]));
    assert.ok(byPath['n1.txt'], 'the first new file must be in the card files list');
    assert.ok(byPath['n2.txt'], 'the second new file must be in the card files list');
    assert.equal(byPath['n1.txt'].untracked, true);
    assert.equal(byPath['n2.txt'].untracked, true);
    assert.ok(byPath['tracked.txt'], 'the edited tracked file must still be listed');
    assert.notEqual(byPath['tracked.txt'].untracked, true, 'the tracked row must win its own path, not be re-marked untracked');

    registry.close();
  });

  // Only new files, no tracked change → fileCount 2 (and NOT "Clean").
  test('a fixture with only 2 new files reports fileCount 2 (not Clean)', async () => {
    // Remove the tracked edit left by the previous fixture so this fixture is new-files-only.
    git(repoPath, ['checkout', '--', 'tracked.txt']);
    fs.rmSync(path.join(repoPath, 'n1.txt'), { force: true });
    fs.rmSync(path.join(repoPath, 'n2.txt'), { force: true });
    fs.writeFileSync(path.join(repoPath, 'only1.txt'), 'a\n');
    fs.writeFileSync(path.join(repoPath, 'only2.txt'), 'b\n');

    const registry = await seedRegistry();
    await registry.refresh({ project: repoPath, force: true, reason: 'test' });

    const card = registry.snapshot().projects.find((p) => p.path === repoPath);
    assert.ok(card);
    assert.equal(card.fileCount, 2, 'untracked files alone must produce a nonzero count');
    assert.equal(card.untracked, 2);
    assert.ok(card.fileCount > 0, 'a repo with only new files must not read as Clean');

    registry.close();
  });

  // Two back-to-back workTree refreshes with no change in between — the second runs
  // exactly 1 statusV2 spawn, 0 getDefaultDiffStat, writes no status row and broadcasts
  // nothing.
  test('the second workTree tick with no change spawns exactly 1 status, 0 diff, writes nothing, broadcasts nothing', async () => {
    const readCounts = { statusV2: 0, diffStat: 0 };
    let updateCalls = 0;
    const countingStore = {
      listReviewRepos: storeU.listReviewRepos,
      upsertReviewRepo: storeU.upsertReviewRepo,
      deleteReviewRepo: storeU.deleteReviewRepo,
      updateReviewRepoStatus: (p, patch) => { updateCalls++; return storeU.updateReviewRepoStatus(p, patch); },
    };
    const broadcastCalls = [];
    const registry = createFixtureRegistry({
      db: countingStore,
      gitRead: makeGitRead(readCounts),
      sessionFeed: async () => ({
        entries: [{ cwd: repoPath, mostRecent: '', sessions: [{ id: 'e1', modifiedAt: new Date().toISOString() }] }],
        stale: false,
      }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: (paths) => broadcastCalls.push(paths.slice()),
    }, { watch: noWatch, admissionEnv: admissionEnvU });
    await registry.discover({ reason: 'seed' });

    // First workTree tick: statusV2 once, numstat once (the only1/only2 files are still on
    // disk from the previous fixture), one DB write, one broadcast.
    readCounts.statusV2 = 0; readCounts.diffStat = 0; updateCalls = 0; broadcastCalls.length = 0;
    await registry.refresh({ project: repoPath, reason: 'sweep-30s', workTree: true });

    // Second tick, identical on-disk state: statusV2 once more (workTree bypasses the
    // git-dir key gate), but wtSig matches, so no numstat, no write, no broadcast.
    readCounts.statusV2 = 0; readCounts.diffStat = 0; updateCalls = 0; broadcastCalls.length = 0;
    const result = await registry.refresh({ project: repoPath, reason: 'sweep-30s', workTree: true });

    assert.equal(readCounts.statusV2, 1, 'a workTree tick must still run exactly one statusV2 to compute wtSig');
    assert.equal(readCounts.diffStat, 0, 'an unchanged wtSig must skip numstat entirely');
    assert.equal(updateCalls, 0, 'an unchanged wtSig must not write a status row');
    assert.deepEqual(broadcastCalls, [], 'an unchanged wtSig must broadcast nothing');
    assert.deepEqual(result.changed, [], 'the no-op tick reports no changed targets');

    registry.close();
  });
});

// --- statusV2 exact spawn counts -----------------------------------------
describe('review-repo-registry statusV2 exact spawn counts', () => {
  let dir;
  let db3;
  let store3;
  const repoPaths = []; // { path, dirty }

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-statusv2-'));
    db3 = require('../db');
    tempDb.cloneDb(dir, { dbModule: db3, name: 'statusv2-task-manager.db' });
    store3 = createReviewReposStore(db3.getDomainDb);

    const reposRoot = path.join(dir, 'repos');
    fs.mkdirSync(reposRoot, { recursive: true });

    // TWO template repos (one `git commit` each), cloned per fixture repo below. Both live
    // next to `repos/`, are never upserted as rows, and are not themselves admitted.
    const cleanTemplate = path.join(dir, 'template-clean');
    fs.mkdirSync(cleanTemplate, { recursive: true });
    git(cleanTemplate, ['init', '-q', '-b', 'main']);
    git(cleanTemplate, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);

    const dirtyTemplate = path.join(dir, 'template-dirty');
    fs.mkdirSync(dirtyTemplate, { recursive: true });
    git(dirtyTemplate, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dirtyTemplate, 'tracked.txt'), 'v1\n');
    git(dirtyTemplate, ['add', 'tracked.txt']);
    git(dirtyTemplate, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'init']);

    // 40 clean primary repos.
    for (let i = 0; i < 40; i++) {
      const repoPath = path.join(reposRoot, `clean-${i}`);
      cloneTemplateRepo(cleanTemplate, repoPath);
      repoPaths.push({ path: repoPath, dirty: false });
    }

    // 10 repos with a modified TRACKED file (unstaged) — the exact-count spec's "10 with a
    // modified tracked file". The status command was changed to
    // --untracked-files=all, so `? ` records are now counted too; this fixture has no
    // untracked files, so the status count (and the numstat gate) is unchanged here.
    for (let i = 0; i < 10; i++) {
      const repoPath = path.join(reposRoot, `dirty-${i}`);
      cloneTemplateRepo(dirtyTemplate, repoPath);
      fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'v2 modified\n');
      repoPaths.push({ path: repoPath, dirty: true });
    }

    assert.equal(repoPaths.length, 50, 'fixture should build exactly 50 admitted rows');

    const nowIso = new Date().toISOString();
    for (const r of repoPaths) {
      store3.upsertReviewRepo({
        path: r.path,
        kind: 'primary',
        repo_root: r.path,
        git_dir: path.join(r.path, '.git'),
        source: 'sessions',
        admitted: 1,
        reject_reason: '',
        first_seen: nowIso,
        last_seen: nowIso,
        last_session_at: nowIso,
        status_key: '',
        status_json: '{}',
        status_at: 0,
      });
    }
  });

  after(() => {
    try { db3.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function gitRead(op, payload) {
    if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
    if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
    if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
    if (op === 'repoFacts') {
      const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
      const lines = String(out || '').trim().split('\n').filter(Boolean);
      const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
      return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
    }
    throw new Error(`unsupported gitRead op: ${op}`);
  }

  test('refresh({force:true}) spawns exactly 50 status + 10 diff-related spawns for 10 dirty repos', async () => {
    const registry = createFixtureRegistry({
      db: store3,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch });

    // Classified counters live in the top-of-file patch (git-utils.js captures
    // execFile/spawn once at module load, so a per-test re-patch of childProcess.execFile
    // would never be seen by it) — reset, run, read.
    _classifiedStatusSpawns = 0;
    _classifiedDiffSpawns = 0;
    _classifiedOtherSpawns = 0;

    await registry.refresh({ force: true, reason: 'test' });

    assert.equal(_classifiedStatusSpawns, 50, 'exactly one statusV2 spawn per admitted repo');
    // Unchanged at 10. numstat is gated on `changed + untracked > 0`; this
    // fixture is 40 clean repos (changed 0, untracked 0) and 10 repos with ONE modified
    // tracked file each (changed 1, untracked 0), so the gate fires for exactly the same 10
    // repos as the old `changed > 0` condition — 40×0 + 10×1 = 10. A repo that ALSO had an
    // untracked file would raise this number; none here does.
    assert.equal(_classifiedDiffSpawns, 10, 'numstat only for the 10 repos statusV2 reports as changed (changed + untracked > 0)');
    assert.ok(_classifiedOtherSpawns <= 10 * 4, `otherSpawns (${_classifiedOtherSpawns}) should stay within the rev-parse/merge-base budget for 10 dirty repos`);

    registry.close();
  });
});

// --- scanRoots depth/exclusion corpus -----------------------------------------
describe('scanReviewRoots (depth-2 walk, node_modules/.cache excluded, worktree-parent dot-dirs are free hops)', () => {
  let tmpRoot;

  before(() => {
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-scanroots-')));
    // depth 1: <root>/depth1-repo/.git
    fs.mkdirSync(path.join(tmpRoot, 'depth1-repo', '.git'), { recursive: true });
    // depth 2: <root>/sub/depth2-repo/.git
    fs.mkdirSync(path.join(tmpRoot, 'sub', 'depth2-repo', '.git'), { recursive: true });
    // depth 3: <root>/sub/deeper/depth3-repo/.git — must NOT be found
    fs.mkdirSync(path.join(tmpRoot, 'sub', 'deeper', 'depth3-repo', '.git'), { recursive: true });
    // under node_modules — must NOT be found
    fs.mkdirSync(path.join(tmpRoot, 'node_modules', 'pkg-repo', '.git'), { recursive: true });
    // under .claude/worktrees — a "free hop" dot-dir pair, must be found
    fs.mkdirSync(path.join(tmpRoot, '.claude', 'worktrees', 'wt-repo', '.git'), { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('finds depth-1, depth-2, and .claude/worktrees repos; excludes depth-3 and node_modules', async () => {
    const candidates = await scanReviewRoots([tmpRoot], 2);
    const rel = (p) => path.relative(tmpRoot, p);
    const found = candidates.map(rel).sort();
    assert.deepEqual(found, [
      path.join('.claude', 'worktrees', 'wt-repo'),
      'depth1-repo',
      path.join('sub', 'depth2-repo'),
    ].sort());
  });

  test('caps at 500 candidates per root', async () => {
    const manyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'review-scanroots-many-'));
    try {
      for (let i = 0; i < 520; i++) {
        fs.mkdirSync(path.join(manyRoot, `repo-${i}`, '.git'), { recursive: true });
      }
      const candidates = await scanReviewRoots([manyRoot], 2);
      assert.equal(candidates.length, 500);
    } finally {
      fs.rmSync(manyRoot, { recursive: true, force: true });
    }
  });
});

// --- root feed + worktree feed through discover() ---------------------------
describe('review-repo-registry root feed + worktree feed', () => {
  let dir;
  let db4;
  let store4;
  let reposRoot;
  let primaryRepo;
  let worktreeA;
  let worktreeB;
  let admissionEnv4;

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-roots-')));
    admissionEnv4 = { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') };

    db4 = require('../db');
    tempDb.cloneDb(dir, { dbModule: db4, name: 'roots-task-manager.db' });
    store4 = createReviewReposStore(db4.getDomainDb);

    reposRoot = path.join(dir, 'repos');
    fs.mkdirSync(reposRoot, { recursive: true });
    primaryRepo = path.join(reposRoot, 'primary-repo');
    fs.mkdirSync(primaryRepo, { recursive: true });
    git(primaryRepo, ['init', '-q', '-b', 'main']);
    git(primaryRepo, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);

    worktreeA = path.join(dir, 'worktree-a');
    worktreeB = path.join(dir, 'worktree-b');
    git(primaryRepo, ['worktree', 'add', '-q', '-b', 'wt-a', worktreeA]);
    git(primaryRepo, ['worktree', 'add', '-q', '-b', 'wt-b', worktreeB]);
  });

  after(() => {
    try { db4.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function gitRead(op, payload) {
    if (op === 'scanRoots') return { candidates: await scanReviewRoots(payload.roots, payload.depth) };
    if (op === 'listWorktrees') return { worktrees: await gitUtils.listWorktrees(payload.cwd) };
    if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
    if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
    if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
    if (op === 'repoFacts') {
      const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
      const lines = String(out || '').trim().split('\n').filter(Boolean);
      const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
      return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
    }
    throw new Error(`unsupported gitRead op: ${op}`);
  }

  test('a configured root admits the primary and BOTH its linked worktrees, all sharing repoRoot', async () => {
    const registry = createFixtureRegistry({
      db: store4,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [reposRoot], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch, admissionEnv: admissionEnv4 });

    await registry.discover({ reason: 'test' });
    const snap = registry.snapshot();

    const realPrimary = fs.realpathSync(primaryRepo);
    const realWtA = fs.realpathSync(worktreeA);
    const realWtB = fs.realpathSync(worktreeB);

    const cards = snap.projects.filter((p) => [realPrimary, realWtA, realWtB].includes(p.path));
    assert.equal(cards.length, 3, `expected primary + 2 worktrees, got ${JSON.stringify(snap.projects.map((p) => p.path))}`);
    const primaryCard = cards.find((p) => p.path === realPrimary);
    assert.equal(primaryCard.kind, 'primary');
    assert.equal(primaryCard.source, 'root');
    for (const wtCard of cards.filter((p) => p.path !== realPrimary)) {
      assert.equal(wtCard.kind, 'worktree');
      assert.equal(wtCard.source, 'worktree');
      assert.equal(wtCard.repoRoot, realPrimary, 'a linked worktree must share repoRoot with its primary');
    }
    assert.equal(snap.sources.fromRoots, 1);
    assert.equal(snap.sources.fromWorktrees, 2);

    registry.close();
  });

  test('removing the root drops all 3 rows (none reachable from sessions)', async () => {
    const registry = createFixtureRegistry({
      db: store4,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [reposRoot], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch, admissionEnv: admissionEnv4 });

    await registry.discover({ reason: 'test' });
    assert.ok(registry.snapshot().projects.length >= 3, 'sanity: the root feed admitted its rows');

    await registry.setSources({ removeRoot: reposRoot });
    await registry.discover({ reason: 'test' });

    const realPrimary = fs.realpathSync(primaryRepo);
    const realWtA = fs.realpathSync(worktreeA);
    const realWtB = fs.realpathSync(worktreeB);
    const remaining = registry.snapshot().projects.filter((p) => [realPrimary, realWtA, realWtB].includes(p.path));
    assert.equal(remaining.length, 0, 'rows produced only by the removed root must be gone once no feed reproduces them');

    registry.close();
  });
});

// bin/quarantine-review-junk-transcripts.js -- the junk-transcript
// finder/quarantine tool. Folded into this file rather than a new tests-integration file:
// the tests-integration/ tier is at its file-count ceiling (test-file-count-lint), and this
// tool is built directly on top of review-repo-admission.js, already required above.
//
// Every fixture here lives under a fresh mkdtemp dir, removed in after() -- never touches
// ~/.memda, ~/.claude, ~/.codex, or ports 3456/3457 (no in-tree writes from tests).
describe('quarantine-review-junk-transcripts', () => {
  const {
    parseArgs: qParseArgs,
    selectCandidates: qSelectCandidates,
    summarizeByPrefix: qSummarizeByPrefix,
    mkdtempPrefix: qMkdtempPrefix,
    buildReferencedIdChecker: qBuildReferencedIdChecker,
    readFirstLineSync: qReadFirstLineSync,
    runDryRun: qRunDryRun,
    runApply: qRunApply,
  } = require('../bin/quarantine-review-junk-transcripts');

  let qRoot;
  let qSessionsDir;
  let qDbDir;
  let qDbPath;

  function qWriteJsonlFirstLine(filePath, firstLineObjOrString) {
    const line = typeof firstLineObjOrString === 'string' ? firstLineObjOrString : JSON.stringify(firstLineObjOrString);
    fs.writeFileSync(filePath, `${line}\n{"type":"progress","note":"second line, never read"}\n`);
  }

  const qJunkCwdA = () => path.join(qRoot, 'tmp-like', 'coding-turn-continue-ABC123');
  const qJunkCwdB = () => path.join(qRoot, 'tmp-like', 'memda-completion-audit-softaccept-XYZ789');
  const qScratchCwd = () => path.join(qRoot, 'scratch-like', 'session-QWE456');
  const qRealCwd = () => path.join(qRoot, 'real-repo');

  function qFakeAdmissionEnv() {
    return {
      home: qRoot,
      tmpRoots: [path.join(qRoot, 'tmp-like')],
      scratchRoot: path.join(qRoot, 'scratch-like'),
      hidden: new Set(),
      realpath: (p) => p,
      gitFacts: () => ({ toplevel: null, gitDir: null, commonDir: null }),
    };
  }

  before(() => {
    qRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-junk-'));
    qSessionsDir = path.join(qRoot, 'sessions');
    fs.mkdirSync(qSessionsDir, { recursive: true });

    // 8 fixture transcripts covering every branch of the predicate.
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-all-true-1.jsonl'), {
      type: 'session_meta', sessionId: 'sess-all-true-1', cwd: qJunkCwdA(), modelId: 'fake-model',
    }); // SELECTED
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-tmp-real-model.jsonl'), {
      type: 'session_meta', sessionId: 'sess-tmp-real-model', cwd: qJunkCwdA(), modelId: 'real-model',
    }); // excluded: modelNotFake
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-fake-real-cwd.jsonl'), {
      type: 'session_meta', sessionId: 'sess-fake-real-cwd', cwd: qRealCwd(), modelId: 'fake',
    }); // excluded: cwdNotJunk
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-referenced.jsonl'), {
      type: 'session_meta', sessionId: 'sess-referenced', cwd: qJunkCwdA(), modelId: 'fake',
    }); // excluded: referenced (row inserted into fixture CTM db below)
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-malformed.jsonl'), '{not valid json');
    // excluded: malformed
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-non-meta.jsonl'), {
      type: 'progress', sessionId: 'sess-non-meta', cwd: qJunkCwdA(), modelId: 'fake',
    }); // excluded: notSessionMeta
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-scratch-true.jsonl'), {
      type: 'session_meta', sessionId: 'sess-scratch-true', cwd: qScratchCwd(), modelId: 'fake-2',
    }); // SELECTED (scratch reason)
    qWriteJsonlFirstLine(path.join(qSessionsDir, 'sess-all-true-2.jsonl'), {
      type: 'session_meta', sessionId: 'sess-all-true-2', cwd: qJunkCwdB(), modelId: 'fake-model',
    }); // SELECTED

    // Fixture CTM DB (cloned, real schema) with one row referencing sess-referenced.
    qDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-junk-db-'));
    const qDbModule = require('../db');
    tempDb.cloneDb(qDbDir, { name: 'task-manager.db', dbModule: qDbModule });
    qDbPath = path.join(qDbDir, 'task-manager.db');
    const qCore = qDbModule.getDomainDb('core');
    qCore.prepare(`
      INSERT INTO ctm_sessions (id, provider, project_path, cwd)
      VALUES (?, 'memda', '', '')
    `).run('ctm-referenced-1');
    qCore.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, jsonl_path)
      VALUES (?, ?, 'memda', '', '')
    `).run('sess-referenced', 'ctm-referenced-1');
    qDbModule.closeDb();
  });

  after(() => {
    fs.rmSync(qRoot, { recursive: true, force: true });
    fs.rmSync(qDbDir, { recursive: true, force: true });
  });

  test('mkdtempPrefix strips the trailing random suffix and keeps any subpath', () => {
    assert.equal(qMkdtempPrefix('/private/var/folders/x/T/coding-turn-continue-tUBssL'), 'coding-turn-continue');
    assert.equal(qMkdtempPrefix('/private/var/folders/x/T/memda-coding-provider-error-bJmTPS/repo'), 'memda-coding-provider-error/repo');
    assert.equal(qMkdtempPrefix(''), '(no-cwd)');
  });

  test('selectCandidates: each predicate excludes exactly the file that violates it', async () => {
    const files = fs.readdirSync(qSessionsDir).map((n) => path.join(qSessionsDir, n)).sort();
    const referencedChecker = qBuildReferencedIdChecker(qDbPath);
    try {
      const result = await qSelectCandidates({
        files,
        readFirstLine: (p) => qReadFirstLineSync(p),
        admitReviewRepo,
        admissionEnv: qFakeAdmissionEnv(),
        isReferenced: referencedChecker.isReferenced,
      });
      assert.equal(result.total, 8);
      assert.equal(result.excluded.malformed, 1);
      assert.equal(result.excluded.notSessionMeta, 1);
      assert.equal(result.excluded.cwdNotJunk, 1);
      assert.equal(result.excluded.modelNotFake, 1);
      assert.equal(result.excluded.referenced, 1);
      const ids = result.candidates.map((c) => c.sessionId).sort();
      assert.deepEqual(ids, ['sess-all-true-1', 'sess-all-true-2', 'sess-scratch-true']);

      const summary = qSummarizeByPrefix(result.candidates);
      assert.equal(summary.total, 3);
      assert.equal(summary.byPrefix['coding-turn-continue'], 1);
      assert.equal(summary.byPrefix['memda-completion-audit-softaccept'], 1);
      assert.equal(summary.byPrefix[qMkdtempPrefix(qScratchCwd())], 1);
    } finally {
      referencedChecker.close();
    }
  });

  test('parseArgs: --apply without both --from-list and --i-approved is rejected', () => {
    assert.throws(() => qParseArgs(['--apply']), /APPLY_REQUIRES_APPROVAL|--from-list/);
    assert.throws(() => qParseArgs(['--apply', '--from-list', '/x']), /APPLY_REQUIRES_APPROVAL|--i-approved/);
    assert.throws(() => qParseArgs(['--apply', '--i-approved']), /APPLY_REQUIRES_APPROVAL|--from-list/);
    const ok = qParseArgs(['--apply', '--from-list', '/x', '--i-approved']);
    assert.equal(ok.mode, 'apply');
  });

  test('dry-run writes the candidate list and moves nothing', async () => {
    const outFile = path.join(qRoot, 'candidates.txt');
    const args = qParseArgs(['--sessions-dir', qSessionsDir, '--ctm-db', qDbPath, '--out', outFile]);
    const beforeCount = fs.readdirSync(qSessionsDir).length;
    const referencedChecker = qBuildReferencedIdChecker(args.ctmDb);
    let report;
    try {
      report = await qRunDryRun(args, qFakeAdmissionEnv(), referencedChecker);
    } finally {
      referencedChecker.close();
    }
    assert.equal(report.candidateCount, 3);
    assert.equal(fs.readdirSync(qSessionsDir).length, beforeCount, 'dry-run must not remove/move any file');
    const written = fs.readFileSync(outFile, 'utf8');
    assert.match(written, /sess-all-true-1\.jsonl/);
    assert.match(written, /sess-all-true-2\.jsonl/);
    assert.match(written, /sess-scratch-true\.jsonl/);
    assert.doesNotMatch(written, /sess-referenced\.jsonl/);
    assert.doesNotMatch(written, /sess-tmp-real-model\.jsonl/);
  });

  test('apply moves exactly the selected files into the trash root with a manifest, and never calls unlink/rm directly', async () => {
    const outFile = path.join(qRoot, 'candidates-for-apply.txt');
    const dryArgs = qParseArgs(['--sessions-dir', qSessionsDir, '--ctm-db', qDbPath, '--out', outFile]);
    const referencedChecker1 = qBuildReferencedIdChecker(dryArgs.ctmDb);
    try {
      await qRunDryRun(dryArgs, qFakeAdmissionEnv(), referencedChecker1);
    } finally {
      referencedChecker1.close();
    }

    const applyArgs = qParseArgs(['--apply', '--sessions-dir', qSessionsDir, '--ctm-db', qDbPath, '--from-list', outFile, '--i-approved']);
    const referencedChecker2 = qBuildReferencedIdChecker(applyArgs.ctmDb);

    // Spy on the real fs module -- bin/quarantine-review-junk-transcripts.js and
    // lib/session-transcript-trash.js both `require('fs')`, a Node module singleton, so
    // patching methods on that shared object catches every call either module makes.
    // Only trashSessionArtifacts's fs.promises.rename (the ONE sanctioned move) is
    // expected to fire; unlink/rm/rmSync/unlinkSync must never be called by this tool.
    const realFs = require('fs');
    const calls = { unlink: 0, rm: 0, rmSync: 0, unlinkSync: 0, rename: 0 };
    const originals = {
      unlink: realFs.promises.unlink,
      rm: realFs.promises.rm,
      rmSync: realFs.rmSync,
      unlinkSync: realFs.unlinkSync,
      rename: realFs.promises.rename,
    };
    realFs.promises.unlink = () => { calls.unlink++; throw new Error('unlink must never be called by this tool'); };
    realFs.promises.rm = () => { calls.rm++; throw new Error('rm must never be called by this tool'); };
    realFs.rmSync = () => { calls.rmSync++; throw new Error('rmSync must never be called by this tool'); };
    realFs.unlinkSync = () => { calls.unlinkSync++; throw new Error('unlinkSync must never be called by this tool'); };
    realFs.promises.rename = (...a) => { calls.rename++; return originals.rename.apply(realFs.promises, a); };

    let report;
    try {
      report = await qRunApply(applyArgs, qFakeAdmissionEnv(), referencedChecker2);
    } finally {
      referencedChecker2.close();
      realFs.promises.unlink = originals.unlink;
      realFs.promises.rm = originals.rm;
      realFs.rmSync = originals.rmSync;
      realFs.unlinkSync = originals.unlinkSync;
      realFs.promises.rename = originals.rename;
    }

    assert.equal(calls.unlink, 0);
    assert.equal(calls.rm, 0);
    assert.equal(calls.rmSync, 0);
    assert.equal(calls.unlinkSync, 0);
    assert.ok(calls.rename >= 3, 'trashSessionArtifacts should have renamed the 3 selected files');

    assert.equal(report.trashed, 3);
    assert.equal(report.kept, 0);
    assert.equal(report.skippedStale.length, 0);
    // Parity with server.js's SESSION_TRANSCRIPT_TRASH_ROOT: the trash root is derived
    // from the CTM DB path (qDbPath here, a fixture inside qDbDir), not from sessionsDirs.
    assert.equal(report.trashRoot, path.join(path.dirname(qDbPath), 'transcript-trash'));

    for (const id of ['sess-all-true-1', 'sess-all-true-2', 'sess-scratch-true']) {
      assert.equal(fs.existsSync(path.join(qSessionsDir, `${id}.jsonl`)), false, `${id}.jsonl should have moved out of qSessionsDir`);
    }
    for (const id of ['sess-tmp-real-model', 'sess-fake-real-cwd', 'sess-referenced', 'sess-malformed', 'sess-non-meta']) {
      assert.equal(fs.existsSync(path.join(qSessionsDir, `${id}.jsonl`)), true, `${id}.jsonl should NOT have moved`);
    }

    const manifestDirs = fs.readdirSync(report.trashRoot);
    assert.equal(manifestDirs.length, 1);
    const manifestPath = path.join(report.trashRoot, manifestDirs[0], 'manifest.json');
    assert.equal(fs.existsSync(manifestPath), true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.entries.length, 3);
    assert.equal(manifest.reason, 'review-hub-junk-quarantine');
  });

  // Sidecars (`.jsonl.cursor.json`, `.jsonl.append-lock.sqlite`) and the `<id>/` session
  // dir next to a selected transcript must move alongside it; sidecars of a non-selected
  // transcript must stay untouched. Uses its own sessions dir so the shared qSessionsDir
  // fixture (and the "moves exactly 3" test above) is unaffected.
  test('apply moves sidecars (.cursor.json, .append-lock.sqlite) and the session dir alongside a selected transcript; non-selected sidecars stay', async () => {
    const sideRoot = fs.mkdtempSync(path.join(qRoot, 'sidecar-'));
    const sideSessionsDir = path.join(sideRoot, 'sessions');
    fs.mkdirSync(sideSessionsDir, { recursive: true });

    qWriteJsonlFirstLine(path.join(sideSessionsDir, 'sess-side-selected.jsonl'), {
      type: 'session_meta', sessionId: 'sess-side-selected', cwd: qJunkCwdA(), modelId: 'fake-model',
    });
    fs.writeFileSync(path.join(sideSessionsDir, 'sess-side-selected.jsonl.cursor.json'), '{}');
    fs.writeFileSync(path.join(sideSessionsDir, 'sess-side-selected.jsonl.append-lock.sqlite'), '');
    fs.mkdirSync(path.join(sideSessionsDir, 'sess-side-selected'), { recursive: true });
    fs.writeFileSync(path.join(sideSessionsDir, 'sess-side-selected', 'note.txt'), 'x');

    // A non-selected transcript (real model) with its own sidecar -- must be left alone.
    qWriteJsonlFirstLine(path.join(sideSessionsDir, 'sess-side-not-selected.jsonl'), {
      type: 'session_meta', sessionId: 'sess-side-not-selected', cwd: qJunkCwdA(), modelId: 'real-model',
    });
    fs.writeFileSync(path.join(sideSessionsDir, 'sess-side-not-selected.jsonl.cursor.json'), '{}');

    const outFile = path.join(sideRoot, 'candidates.txt');
    const dryArgs = qParseArgs(['--sessions-dir', sideSessionsDir, '--ctm-db', qDbPath, '--out', outFile]);
    const referencedChecker1 = qBuildReferencedIdChecker(dryArgs.ctmDb);
    let dryReport;
    try {
      dryReport = await qRunDryRun(dryArgs, qFakeAdmissionEnv(), referencedChecker1);
    } finally {
      referencedChecker1.close();
    }
    // The dry-run report counts sidecars separately from candidates.
    assert.equal(dryReport.candidateCount, 1);
    assert.equal(dryReport.sidecars, 3, 'dry-run must count the .cursor.json + .append-lock.sqlite sidecars plus the session dir');

    const applyArgs = qParseArgs(['--apply', '--sessions-dir', sideSessionsDir, '--ctm-db', qDbPath, '--from-list', outFile, '--i-approved']);
    const referencedChecker2 = qBuildReferencedIdChecker(applyArgs.ctmDb);
    let report;
    try {
      report = await qRunApply(applyArgs, qFakeAdmissionEnv(), referencedChecker2);
    } finally {
      referencedChecker2.close();
    }

    assert.equal(report.trashed, 4, 'the transcript + .cursor.json + .append-lock.sqlite + the session dir');
    assert.equal(report.kept, 0);

    assert.equal(fs.existsSync(path.join(sideSessionsDir, 'sess-side-selected.jsonl')), false);
    assert.equal(fs.existsSync(path.join(sideSessionsDir, 'sess-side-selected.jsonl.cursor.json')), false);
    assert.equal(fs.existsSync(path.join(sideSessionsDir, 'sess-side-selected.jsonl.append-lock.sqlite')), false);
    assert.equal(fs.existsSync(path.join(sideSessionsDir, 'sess-side-selected')), false);

    // The non-selected transcript's own sidecar must be untouched.
    assert.equal(fs.existsSync(path.join(sideSessionsDir, 'sess-side-not-selected.jsonl')), true);
    assert.equal(fs.existsSync(path.join(sideSessionsDir, 'sess-side-not-selected.jsonl.cursor.json')), true);
  });
});

// --- An inconclusive repoFacts admission preserves the existing row ------------
describe('review-repo-registry: inconclusive repoFacts preserves a previously admitted row', () => {
  let dir;
  let dbF1;
  let storeF1;
  let repoPath;
  let subdirPath;
  let admissionEnvF1;

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-inconclusive-')));
    admissionEnvF1 = { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') };

    dbF1 = require('../db');
    tempDb.cloneDb(dir, { dbModule: dbF1, name: 'inconclusive-task-manager.db' });
    storeF1 = createReviewReposStore(dbF1.getDomainDb);

    repoPath = path.join(dir, 'repo');
    fs.mkdirSync(repoPath, { recursive: true });
    git(repoPath, ['init', '-q', '-b', 'main']);
    git(repoPath, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);

    // A SUBDIR of the toplevel (e.g. ~/ws/project/memda when the mirror key is
    // ~/ws/project) — the common shape for a session cwd. Its realpath is what
    // preservedPaths ends up holding when its own repoFacts call is what fails.
    subdirPath = path.join(repoPath, 'nested', 'memda');
    fs.mkdirSync(subdirPath, { recursive: true });
  });

  after(() => {
    try { dbF1.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('repoFacts rejecting for one previously admitted path preserves it (no delete/unwatch/broadcast); recovers on the next working pass', async () => {
    let repoFactsShouldFail = false;
    async function flakyGitRead(op, payload) {
      if (op === 'repoFacts') {
        if (repoFactsShouldFail) throw new Error('worker restart (simulated)');
        const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
        const lines = String(out || '').trim().split('\n').filter(Boolean);
        const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
        return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
      }
      if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
      if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
      if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
      throw new Error(`unsupported gitRead op: ${op}`);
    }

    let deleteCalls = 0;
    const countingStore = {
      listReviewRepos: storeF1.listReviewRepos,
      upsertReviewRepo: storeF1.upsertReviewRepo,
      updateReviewRepoStatus: storeF1.updateReviewRepoStatus,
      deleteReviewRepo: (p) => { deleteCalls += 1; return storeF1.deleteReviewRepo(p); },
    };

    let sessionFeedCwd = repoPath;
    const broadcastCalls = [];
    const registry = createFixtureRegistry({
      db: countingStore,
      gitRead: flakyGitRead,
      sessionFeed: async () => ({
        entries: [{ cwd: sessionFeedCwd, mostRecent: '', sessions: [{ id: 's1', modifiedAt: new Date().toISOString() }] }],
        stale: false,
      }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: (paths) => broadcastCalls.push(paths.slice()),
    }, { watch: noWatch, admissionEnv: admissionEnvF1 });

    // Seed pass: normally admitted.
    await registry.discover({ reason: 'seed' });
    let snap = registry.snapshot();
    const seeded = snap.projects.find((p) => p.path === repoPath);
    assert.ok(seeded, 'the repo must be admitted on the seed pass');

    // Inconclusive pass: repoFacts rejects — the row must survive untouched, no delete, no
    // broadcast naming this path.
    repoFactsShouldFail = true;
    deleteCalls = 0;
    broadcastCalls.length = 0;
    await registry.discover({ reason: 'inconclusive' });
    snap = registry.snapshot();
    assert.ok(snap.projects.some((p) => p.path === repoPath), 'the row must survive an inconclusive repoFacts pass');
    assert.equal(deleteCalls, 0, 'an inconclusive admission must never delete the existing row');
    for (const paths of broadcastCalls) {
      assert.ok(!paths.includes(repoPath), 'an inconclusive path must never be broadcast');
    }

    // Recovery pass: repoFacts works again — normal admission behavior resumes.
    repoFactsShouldFail = false;
    await registry.discover({ reason: 'recovered' });
    snap = registry.snapshot();
    const recovered = snap.projects.find((p) => p.path === repoPath);
    assert.ok(recovered, 'the repo must still be present after recovery');
    assert.equal(recovered.source, 'sessions');

    // The session feed now reports the SUBDIR cwd, not the toplevel —
    // the realistic shape (a session cwd nested under an admitted repo root). repoFacts
    // rejects for THIS candidate; `preservedPaths` ends up holding the subdir's realpath, not
    // the mirror key (repoPath) itself. The toplevel row must still survive: a preserved path
    // nested under a mirror key counts as preserving that key's row.
    sessionFeedCwd = subdirPath;
    repoFactsShouldFail = true;
    deleteCalls = 0;
    broadcastCalls.length = 0;
    await registry.discover({ reason: 'inconclusive-subdir' });
    snap = registry.snapshot();
    assert.ok(snap.projects.some((p) => p.path === repoPath), 'the toplevel row must survive when only a SUBDIR cwd got an inconclusive repoFacts answer');
    assert.equal(deleteCalls, 0, 'a subdir-cwd inconclusive admission must not delete the toplevel row it belongs to');
    for (const paths of broadcastCalls) {
      assert.ok(!paths.includes(repoPath), 'the toplevel row must never be broadcast while only a subdir cwd is inconclusive');
    }

    registry.close();
  });
});

// --- subdir-cwd refresh resolves to the toplevel mirror key; zero-target ---
// refresh() is a true no-op (matched:false, generatedAt untouched).
describe('review-repo-registry: refresh({project}) resolves a subdir cwd to its toplevel row', () => {
  let dir;
  let dbF7;
  let storeF7;
  let repoPath;
  let subdirPath;
  let admissionEnvF7;

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  async function gitReadF7(op, payload) {
    if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
    if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
    if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
    if (op === 'repoFacts') {
      const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
      const lines = String(out || '').trim().split('\n').filter(Boolean);
      const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
      return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
    }
    throw new Error(`unsupported gitRead op: ${op}`);
  }

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-subdir-refresh-')));
    admissionEnvF7 = { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') };

    dbF7 = require('../db');
    tempDb.cloneDb(dir, { dbModule: dbF7, name: 'subdir-refresh-task-manager.db' });
    storeF7 = createReviewReposStore(dbF7.getDomainDb);

    repoPath = path.join(dir, 'repo');
    subdirPath = path.join(repoPath, 'nested', 'memda');
    fs.mkdirSync(subdirPath, { recursive: true });
    git(repoPath, ['init', '-q', '-b', 'main']);
    git(repoPath, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);
  });

  after(() => {
    try { dbF7.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a subdir cwd refresh hits the toplevel row (matched:true); an unresolvable cwd leaves generatedAt unchanged (matched:false)', async () => {
    const registry = createFixtureRegistry({
      db: storeF7,
      gitRead: gitReadF7,
      sessionFeed: async () => ({
        entries: [{ cwd: repoPath, mostRecent: '', sessions: [{ id: 's1', modifiedAt: new Date().toISOString() }] }],
        stale: false,
      }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch, admissionEnv: admissionEnvF7 });

    await registry.discover({ reason: 'seed' });
    assert.ok(registry.snapshot().projects.some((p) => p.path === repoPath), 'sanity: the repo must be admitted');

    // Subdir cwd (e.g. a session cwd nested under the admitted toplevel) must resolve.
    const result = await registry.refresh({ project: subdirPath, reason: 'sweep-30s' });
    assert.equal(result.matched, true, 'a subdir of an admitted toplevel must resolve to a matched mirror key');
    // server.js's 30s sweep looks up the snapshot card by matchedKey (falling back to
    // `project`), because the card is only ever keyed by the mirror's toplevel path — a bare
    // `project` lookup for a subdir cwd never finds it.
    assert.equal(result.matchedKey, repoPath, 'refresh({project: subdir}) must report matchedKey === toplevel');

    // A cwd that matches no mirror row at all (e.g. discover() hasn't admitted it yet) is a
    // true no-op: matched:false, and generatedAt must not be bumped for it.
    const before = registry.snapshot().generatedAt;
    const unrelated = path.join(dir, 'not-a-tracked-repo', 'subdir');
    const noopResult = await registry.refresh({ project: unrelated, reason: 'sweep-30s' });
    assert.equal(noopResult.matched, false, 'an unresolvable cwd must report matched:false');
    assert.equal(noopResult.matchedKey, null, 'an unresolvable cwd must report matchedKey:null');
    assert.equal(registry.snapshot().generatedAt, before, 'a zero-target refresh must not bump generatedAt');

    registry.close();
  });

  test('a no-op discover() pass does not broadcast; an admit or a removal broadcasts exactly its paths', async () => {
    let feedCwds = [];
    const fixedModifiedAt = new Date(Date.now() - 60 * 1000).toISOString(); // stable across passes, else the row itself changes
    const broadcastCalls = [];
    const registry = createFixtureRegistry({
      db: storeF7,
      gitRead: gitReadF7,
      sessionFeed: async () => ({
        entries: feedCwds.map((cwd) => ({ cwd, mostRecent: '', sessions: [{ id: 's1', modifiedAt: fixedModifiedAt }] })),
        stale: false,
      }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: (paths) => broadcastCalls.push(paths.slice()),
    }, { watch: noWatch, admissionEnv: admissionEnvF7 });

    // Settle: an empty feed leaves nothing to change (drops any row the earlier test left).
    await registry.discover({ reason: 'settle' });

    // Nothing admitted, nothing removed: a true no-op pass must not broadcast an empty list.
    broadcastCalls.length = 0;
    const noop = await registry.discover({ reason: 'noop' });
    assert.deepEqual(noop.changed, [], 'a pass over an empty feed changes nothing');
    assert.equal(broadcastCalls.length, 0, 'a no-op discover() must not broadcast an empty changed list');

    // Admit: broadcasts exactly the admitted path.
    feedCwds = [repoPath];
    await registry.discover({ reason: 'admit' });
    assert.deepEqual(broadcastCalls, [[repoPath]], 'an admission pass must broadcast exactly the admitted path');

    // Feed drops the repo: the removal is broadcast exactly once, naming that path.
    feedCwds = [];
    broadcastCalls.length = 0;
    await registry.discover({ reason: 'removed' });
    assert.deepEqual(broadcastCalls, [[repoPath]], 'a removal pass must broadcast exactly the removed path');

    registry.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('review-repo-registry: statusV2-null guard, warn-once, close() guards', () => {
  let dir;
  let dbR2;
  let storeR2;
  let repoPath;
  let admissionEnvR2;

  function git(cwd, args) {
    return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  async function gitReadRepoFacts(payload) {
    const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
    const lines = String(out || '').trim().split('\n').filter(Boolean);
    const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
    return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
  }

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-guards-')));
    admissionEnvR2 = { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') };
    dbR2 = require('../db');
    tempDb.cloneDb(dir, { dbModule: dbR2, name: 'guards-task-manager.db' });
    storeR2 = createReviewReposStore(dbR2.getDomainDb);
    repoPath = path.join(dir, 'repo');
    fs.mkdirSync(repoPath, { recursive: true });
    git(repoPath, ['init', '-q', '-b', 'main']);
    git(repoPath, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);
  });

  after(() => {
    try { dbR2.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('statusV2 resolving null does not throw and refresh() reports no change; previous status is kept', async () => {
    const registry = createFixtureRegistry({
      db: storeR2,
      gitRead: async (op, payload) => {
        if (op === 'repoFacts') return gitReadRepoFacts(payload);
        if (op === 'statusV2') return null; // worker resolved empty instead of rejecting
        throw new Error(`unsupported gitRead op: ${op}`);
      },
      sessionFeed: async () => ({
        entries: [{ cwd: repoPath, mostRecent: '', sessions: [{ id: 's1', modifiedAt: new Date().toISOString() }] }],
        stale: false,
      }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { watch: noWatch, admissionEnv: admissionEnvR2 });

    await registry.discover({ reason: 'seed' });
    const before = registry.snapshot().projects.find((p) => p.path === repoPath);
    assert.ok(before, 'sanity: the repo must be admitted');

    await assert.doesNotReject(() => registry.refresh({ project: repoPath, force: true, reason: 'test' }));
    const after = registry.snapshot().projects.find((p) => p.path === repoPath);
    assert.deepEqual(after.files, before.files, 'a null statusV2 must not overwrite the previous status');

    registry.close();
  });

  test('discover()/refresh() after close() resolve with reason "closed" and never broadcast', async () => {
    let broadcastCount = 0;
    const registry = createFixtureRegistry({
      db: storeR2,
      gitRead: async (op, payload) => {
        if (op === 'repoFacts') return gitReadRepoFacts(payload);
        if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
        if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
        throw new Error(`unsupported gitRead op: ${op}`);
      },
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => { broadcastCount++; },
    }, { watch: noWatch, admissionEnv: admissionEnvR2 });

    registry.close();
    const discoverResult = await registry.discover({ reason: 'after-close' });
    assert.equal(discoverResult.reason, 'closed', 'discover() after close() must resolve with reason "closed"');
    const refreshResult = await registry.refresh({ project: repoPath, reason: 'after-close' });
    assert.equal(refreshResult.reason, 'closed', 'refresh() after close() must resolve with reason "closed"');
    assert.equal(refreshResult.matched, false);
    assert.equal(refreshResult.matchedKey, null);
    assert.equal(broadcastCount, 0, 'no discover()/refresh() pass after close() may call broadcast');
  });
});
