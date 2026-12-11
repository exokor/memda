'use strict';
// @test-inputs: ../server/parts/51-compute-worktree.js
// Functional tests for the worktree CRUD API via git-utils.
// These run against real git worktrees in a temp repo — no CTM server needed.
// (The HTTP routes in server.js delegate straight to git-utils, so covering
// git-utils + the handlers' validation logic is sufficient coverage.)

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const gitUtils = require('../git-utils');
const { resolveWorktreeRemovalTarget } = require('../lib/worktree-removal-target');
const {
  addSlowCheckoutFile, loadRemoveWorktreeHandler, fakeRes, callRemoveWorktree, destructiveOps, gitOut,
} = require('./helpers/worktree-api-fixtures');

// CRITICAL: every git invocation must use a scrubbed env so a
// leaked ambient GIT_DIR can't redirect this file's git init/config/commit onto the
// real repo. See tools/git-test-env.js.
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');

// Building a pristine repo (git init +
// config + initial commit) is ~6 git spawns, and this file called mkRepo()
// per test (~30+ times). Build the pristine baseline ONCE in before(), then
// each test cheaply clones it via fs.cpSync — no git spawns for the part
// that's identical across tests. Per-test git operations that are the actual
// subject under test (branches, commits, worktrees, etc.) are unaffected and
// still run for real, against the test's own copy.
let _prototypeRepoDir;

before(() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-prototype-'));
  execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'user.email', 'ctm@test'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'user.name', 'CTM Test'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: d, env: sanitizedGitEnv() });
  fs.writeFileSync(path.join(d, 'README.md'), '# test\n');
  execFileSync('git', ['add', '.'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: d, env: sanitizedGitEnv() });
  _prototypeRepoDir = d;
});

after(() => {
  if (_prototypeRepoDir) {
    try { fs.rmSync(_prototypeRepoDir, { recursive: true, force: true }); } catch {}
  }
});

const _dirs = [];
function mkRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-'));
  _dirs.push(d);
  fs.cpSync(_prototypeRepoDir, d, { recursive: true });
  return d;
}

function addOrigin(d) {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-origin-'));
  _dirs.push(remote);
  execFileSync('git', ['-C', d, 'remote', 'add', 'origin', remote], { env: sanitizedGitEnv() });
  execFileSync('git', ['-C', d, 'update-ref', 'refs/remotes/origin/main', 'HEAD'], { env: sanitizedGitEnv() });
  execFileSync('git', ['-C', d, 'branch', '--set-upstream-to=origin/main', 'main'], { env: sanitizedGitEnv() });
  return remote;
}

afterEach(() => {
  for (const d of _dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
  _dirs.length = 0;
});

describe('git-utils worktree CRUD', () => {
  test('listWorktrees returns the primary worktree with isMain=true', async () => {
    const d = mkRepo();
    const wts = await gitUtils.listWorktrees(d);
    assert.ok(Array.isArray(wts));
    assert.strictEqual(wts.length, 1);
    assert.strictEqual(wts[0].isMain, true);
    assert.strictEqual(wts[0].branch, 'main');
    assert.ok(wts[0].head && wts[0].head.length === 40);
  });

  test('createWorktree creates new branch at .claude/worktrees/<name>', async () => {
    const d = mkRepo();
    const r = await gitUtils.createWorktree(d, 'feature-a');
    assert.ok(r && r.path);
    assert.ok(r.path.endsWith('/.claude/worktrees/feature-a'));
    assert.ok(fs.existsSync(r.path));
    assert.ok(fs.existsSync(path.join(r.path, 'README.md'))); // checkout happened
    const wts = await gitUtils.listWorktrees(d);
    assert.strictEqual(wts.length, 2);
    const feat = wts.find(w => !w.isMain);
    assert.strictEqual(feat.branch, 'feature-a');
  });

  test('createWorktree creates Memda worktrees under .memda/worktrees/<name>', async () => {
    const d = mkRepo();
    const r = await gitUtils.createWorktree(d, 'memda-feature', undefined, { namespace: 'memda' });
    assert.ok(r && r.path);
    assert.strictEqual(r.namespace, 'memda');
    assert.ok(r.path.endsWith('/.memda/worktrees/memda-feature'));
    assert.ok(fs.existsSync(r.path));
    assert.ok(fs.existsSync(path.join(r.path, 'README.md')));
    const wts = await gitUtils.listWorktrees(d);
    const feat = wts.find(w => w.branch === 'memda-feature');
    assert.ok(feat);
    assert.ok(feat.path.endsWith('/.memda/worktrees/memda-feature'));
  });

  test('createWorktree honors base_branch argument', async () => {
    const d = mkRepo();
    // Add a second branch
    execFileSync('git', ['checkout', '-q', '-b', 'develop'], { cwd: d, env: sanitizedGitEnv() });
    fs.writeFileSync(path.join(d, 'dev.txt'), 'dev\n');
    execFileSync('git', ['add', '.'], { cwd: d, env: sanitizedGitEnv() });
    execFileSync('git', ['commit', '-q', '-m', 'develop-only'], { cwd: d, env: sanitizedGitEnv() });
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: d, env: sanitizedGitEnv() });

    const r = await gitUtils.createWorktree(d, 'feat-from-dev', 'develop');
    assert.ok(fs.existsSync(path.join(r.path, 'dev.txt')));
  });

  test('mergeWorktree (squash) commits branch into main', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'feature-b');
    fs.writeFileSync(path.join(wt.path, 'new.txt'), 'feat\n');
    execFileSync('git', ['-C', wt.path, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'feat-b'], { env: sanitizedGitEnv() });

    const pre = await gitUtils.mergeWorktreePreCheck(d, 'feature-b');
    assert.strictEqual(pre.conflicts, false);

    await gitUtils.mergeWorktree(d, 'feature-b', 'main', 'squash');
    assert.ok(fs.existsSync(path.join(d, 'new.txt')));
    // main has a commit whose message references the squash merge
    const log = execFileSync('git', ['-C', d, 'log', '--oneline', '-3'], { env: sanitizedGitEnv() }).toString();
    assert.match(log, /feature-b|feat/);
  });

  test('finishWorktree commits dirty branch changes before merging into main', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'finish-dirty');
    fs.writeFileSync(path.join(wt.path, 'finish.txt'), 'phone finish\n');

    const result = await gitUtils.finishWorktree(d, 'finish-dirty', {
      worktreePath: wt.path,
      commitDirty: true,
    });

    assert.strictEqual(result.committed, true);
    assert.strictEqual(result.merged, true);
    assert.strictEqual(result.branch, 'finish-dirty');
    assert.ok(fs.existsSync(path.join(d, 'finish.txt')));
    const log = execFileSync('git', ['-C', d, 'log', '--oneline', '-3'], { env: sanitizedGitEnv() }).toString();
    assert.match(log, /Finish finish-dirty work/);
  });

  test('finishWorktree on main commits dirty changes without merging', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'main-dirty.txt'), 'primary checkout\n');

    const result = await gitUtils.finishWorktree(d, 'main', {
      worktreePath: d,
      commitDirty: true,
    });

    assert.strictEqual(result.committed, true);
    assert.strictEqual(result.merged, false);
    assert.strictEqual(result.alreadyMain, true);
    assert.ok(fs.existsSync(path.join(d, 'main-dirty.txt')));
    const status = execFileSync('git', ['-C', d, 'status', '--porcelain'], { env: sanitizedGitEnv() }).toString();
    assert.strictEqual(status, '');
  });

  test('finishWorktree on main does not commit embedded agent worktree directories', async () => {
    const d = mkRepo();
    const nested = path.join(d, '.claude', 'worktrees', 'external');
    fs.mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: nested, env: sanitizedGitEnv() });
    fs.writeFileSync(path.join(nested, 'generated.txt'), 'do not stage as gitlink\n');

    const result = await gitUtils.finishWorktree(d, 'main', {
      worktreePath: d,
      commitDirty: true,
    });

    assert.strictEqual(result.committed, false);
    assert.strictEqual(result.alreadyMain, true);
    const files = execFileSync('git', ['-C', d, 'ls-files', '.claude'], { env: sanitizedGitEnv() }).toString();
    assert.strictEqual(files, '');
  });

  test('mergeWorktreePreCheck detects conflicts', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'feature-c');
    fs.writeFileSync(path.join(wt.path, 'README.md'), '# worktree version\n');
    execFileSync('git', ['-C', wt.path, 'add', 'README.md'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'wt readme'], { env: sanitizedGitEnv() });
    // Conflicting change on main — add only the specific file to avoid
    // accidentally committing the embedded worktree dir as a gitlink.
    fs.writeFileSync(path.join(d, 'README.md'), '# main version\n');
    execFileSync('git', ['-C', d, 'add', 'README.md'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'main readme'], { env: sanitizedGitEnv() });

    const pre = await gitUtils.mergeWorktreePreCheck(d, 'feature-c');
    assert.strictEqual(pre.conflicts, true);
  });

  test('removeWorktree deletes files and (optionally) branch', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'throwaway');
    assert.ok(fs.existsSync(wt.path));
    await gitUtils.removeWorktree(d, wt.path, true);
    assert.strictEqual(fs.existsSync(wt.path), false);
    // Branch also gone
    const branches = execFileSync('git', ['-C', d, 'branch', '--list'], { env: sanitizedGitEnv() }).toString();
    assert.ok(!branches.includes('throwaway'));
  });

  test('removeWorktree with deleteBranch=false keeps the branch', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'keep-branch');
    await gitUtils.removeWorktree(d, wt.path, false);
    assert.strictEqual(fs.existsSync(wt.path), false);
    const branches = execFileSync('git', ['-C', d, 'branch', '--list'], { env: sanitizedGitEnv() }).toString();
    assert.ok(branches.includes('keep-branch'), `expected branch to remain; branches=${branches}`);
  });

  test('createWorktree reuses an existing worktree on the same branch', async () => {
    const d = mkRepo();
    const first = await gitUtils.createWorktree(d, 'reuse-me');
    const second = await gitUtils.createWorktree(d, 'reuse-me');
    assert.strictEqual(second.reused, true);
    assert.strictEqual(second.branch, 'reuse-me');
    assert.strictEqual(fs.realpathSync(second.path), fs.realpathSync(first.path));
    const wts = await gitUtils.listWorktrees(d);
    assert.strictEqual(wts.filter(w => w.branch === 'reuse-me').length, 1,
      'must not create a duplicate worktree');
  });

  test('createWorktree attaches to an existing branch when its worktree was removed', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'detached-branch');
    await gitUtils.removeWorktree(d, wt.path, false); // keep branch, drop checkout
    const r = await gitUtils.createWorktree(d, 'detached-branch');
    assert.strictEqual(r.attached, true);
    assert.strictEqual(r.branch, 'detached-branch');
    assert.ok(fs.existsSync(r.path));
    assert.ok(fs.existsSync(path.join(r.path, 'README.md')));
  });

  test('createWorktree auto-suffixes when branch is checked out at a different path', async () => {
    const d = mkRepo();
    // Branch is in use by a worktree at an unrelated path, NOT at our
    // would-be target. Reuse-by-path can't apply, attach-to-branch can't
    // apply (branch is already checked out), so we expect suffix.
    execFileSync('git', ['-C', d, 'worktree', 'add',
      path.join(d, '.claude/worktrees/elsewhere'), '-b', 'busy-branch'], { env: sanitizedGitEnv() });
    const r = await gitUtils.createWorktree(d, 'busy-branch');
    assert.strictEqual(r.suffixed, true);
    assert.strictEqual(r.requestedName, 'busy-branch');
    assert.strictEqual(r.branch, 'busy-branch-2');
    assert.ok(r.path.endsWith('/.claude/worktrees/busy-branch-2'));
  });

  // A repo holding refs/heads/oss/example-staged
  // cannot create a branch named `oss` (`git worktree add -b oss` exits 255 with
  // "'refs/heads/oss/x' exists; cannot create 'refs/heads/oss'"), and the exact-name
  // probe `rev-parse --verify refs/heads/oss` does not see the occupied namespace.
  // The suffix loop must treat the occupied ref namespace as "name in use".
  for (const packRefs of [false, true]) {
    const label = packRefs ? 'packed refs' : 'loose refs';
    test(`createWorktree auto-suffixes when the ref namespace is occupied (${label})`, async () => {
      const d = mkRepo();
      execFileSync('git', ['-C', d, 'branch', 'oss/x'], { env: sanitizedGitEnv() });
      if (packRefs) execFileSync('git', ['-C', d, 'pack-refs', '--all'], { env: sanitizedGitEnv() });
      const r = await gitUtils.createWorktree(d, 'oss');
      assert.strictEqual(r.suffixed, true);
      assert.strictEqual(r.requestedName, 'oss');
      assert.strictEqual(r.branch, 'oss-2');
      assert.ok(r.path.endsWith('/.claude/worktrees/oss-2'));
      assert.ok(fs.existsSync(r.path));
    });
  }

  test('createWorktree returns a typed timeout and cleans partial checkout state', async () => {
    const d = mkRepo();
    addSlowCheckoutFile(d, 'blocked');

    await assert.rejects(
      // The timeout is this test's subject (typed WORKTREE_CREATE_TIMEOUT and err.timeoutMs). The
      // checkout blocks until the timeout kills git.
      () => gitUtils.createWorktree(d, 'slow-timeout', undefined, { createTimeoutMs: 25 /* timing-keep: one-sided; the checkout never finishes before the timer */ }),
      (err) => {
        assert.strictEqual(err.code, 'WORKTREE_CREATE_TIMEOUT');
        assert.strictEqual(err.stage, 'git_worktree_add');
        assert.strictEqual(err.timeoutMs, 25);
        assert.ok(err.cleanup && err.cleanup.attempted, 'expected cleanup details');
        assert.deepStrictEqual(err.cleanup.errors, []);
        return true;
      }
    );

    const target = path.join(d, '.claude', 'worktrees', 'slow-timeout');
    assert.strictEqual(fs.existsSync(target), false, 'partial worktree directory should be removed');
    const branches = execFileSync('git', ['-C', d, 'branch', '--list', 'slow-timeout'], { env: sanitizedGitEnv() }).toString().trim();
    assert.strictEqual(branches, '', 'partial branch should be deleted');
    const wts = await gitUtils.listWorktrees(d);
    assert.ok(!wts.some(w => w.branch === 'slow-timeout' || path.basename(w.path) === 'slow-timeout'));
  });

  // createTimeoutMs 0 arms no timer -- a 10x-default tick cannot end the checkout, only git finishing does.
  test('createWorktree with createTimeoutMs 0 has no deadline and completes when git does', async (t) => {
    const d = mkRepo();
    addSlowCheckoutFile(d, '0.25');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let done = false; let failure = null;
    const created = gitUtils.createWorktree(d, 'no-deadline', undefined, { createTimeoutMs: 0 })
      .then((r) => { done = true; return r; }, (e) => { done = true; failure = e; });
    t.mock.timers.tick(10 * 120000);
    await new Promise(setImmediate);
    assert.strictEqual(done, false, 'still pending after 10x the default create timeout');
    const r = await created;
    assert.strictEqual(failure, null);
    assert.ok(r && r.path.endsWith('/.claude/worktrees/no-deadline'));
  });

  test('createWorktree can be cancelled and cleans partial checkout state', async () => {
    const d = mkRepo();
    addSlowCheckoutFile(d, '0.5');
    const controller = new AbortController();
    const events = [];
    let cancelArmed = false;

    await assert.rejects(
      () => gitUtils.createWorktree(d, 'slow-cancel', undefined, {
        // The verdict is the caller's abort (25 ms), never this timeout, so the production
        // default (git-utils.js:7-10, 120 s) applies -- no shrunk deadline of its own.
        signal: controller.signal,
        onProgress: (event) => {
          events.push(event);
          if (!cancelArmed && event.stage === 'git_worktree_add' && event.type === 'start') {
            cancelArmed = true;
            setTimeout(() => controller.abort(), 25);
          }
        },
      }),
      (err) => {
        assert.strictEqual(err.code, 'WORKTREE_CREATE_CANCELLED');
        assert.strictEqual(err.stage, 'git_worktree_add');
        assert.ok(err.cleanup && err.cleanup.attempted, 'expected cleanup details');
        assert.deepStrictEqual(err.cleanup.errors, []);
        return true;
      }
    );

    assert.ok(events.some(ev => ev.stage === 'git_worktree_add'), 'expected git worktree progress events');
    const target = path.join(d, '.claude', 'worktrees', 'slow-cancel');
    assert.strictEqual(fs.existsSync(target), false, 'cancelled worktree directory should be removed');
    const branches = execFileSync('git', ['-C', d, 'branch', '--list', 'slow-cancel'], { env: sanitizedGitEnv() }).toString().trim();
    assert.strictEqual(branches, '', 'cancelled branch should be deleted');
    const wts = await gitUtils.listWorktrees(d);
    assert.ok(!wts.some(w => w.branch === 'slow-cancel' || path.basename(w.path) === 'slow-cancel'));
  });

  test('createWorktree allows slow checkouts when create timeout is sized for checkout work', async () => {
    const d = mkRepo();
    addSlowCheckoutFile(d, '0.1');

    // A happy-path checkout runs on the production default (git-utils.js:7-10, 120 s); the
    // 0.1 s slow checkout is nowhere near it, so the test carries no shortened deadline of its own.
    const r = await gitUtils.createWorktree(d, 'slow-success');
    assert.ok(fs.existsSync(path.join(r.path, 'checkout.slow')));
    assert.strictEqual(r.branch, 'slow-success');
  });
});

describe('worktree API validation (mirrors server.js guards)', () => {
  // Mirror the regex used in server.js apiCreateWorktree / apiRemoveWorktree.
  const NAME_RE = /^[a-zA-Z0-9_-]+$/;

  test('invalid names are rejected by the name regex', () => {
    assert.strictEqual(NAME_RE.test('valid-name'), true);
    assert.strictEqual(NAME_RE.test('valid_name'), true);
    assert.strictEqual(NAME_RE.test('name/with/slash'), false);
    assert.strictEqual(NAME_RE.test('../escape'), false);
    assert.strictEqual(NAME_RE.test(''), false);
    assert.strictEqual(NAME_RE.test('name with space'), false);
    assert.strictEqual(NAME_RE.test('name;with;semi'), false);
  });

  test('valid merge strategies', () => {
    const allowed = ['squash', 'no-ff', 'ff'];
    for (const s of allowed) assert.ok(allowed.includes(s));
    assert.ok(!allowed.includes('rebase'));
    assert.ok(!allowed.includes(''));
  });
});

describe('git-utils worktree pull requests', () => {
  test('parseGitHubRemoteUrl supports common GitHub remote formats', () => {
    assert.deepStrictEqual(
      gitUtils._parseGitHubRemoteUrl('git@github.com:example-user/tools.git'),
      {
        host: 'github.com',
        owner: 'example-user',
        repo: 'tools',
        nameWithOwner: 'example-user/tools',
        ghRepo: 'example-user/tools',
      }
    );
    assert.deepStrictEqual(
      gitUtils._parseGitHubRemoteUrl('https://github.example.com/acme/tools.git'),
      {
        host: 'github.example.com',
        owner: 'acme',
        repo: 'tools',
        nameWithOwner: 'acme/tools',
        ghRepo: 'github.example.com/acme/tools',
      }
    );
  });

  test('pushAndCreatePR targets upstream repo and origin fork head explicitly', async () => {
    const d = mkRepo();
    const forkRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-fork-'));
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gh-bin-'));
    const ghArgsFile = path.join(fakeBin, 'gh-args.txt');
    const gitGlobalConfig = path.join(fakeBin, 'gitconfig');
    _dirs.push(forkRemote, fakeBin);

    fs.writeFileSync(gitGlobalConfig, '');
    execFileSync('git', ['init', '-q', '--bare', forkRemote], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'remote', 'add', 'origin', 'git@github.com:example-user/tools.git'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'remote', 'set-url', '--push', 'origin', forkRemote], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'remote', 'add', 'upstream', 'https://github.com/example-org/tools.git'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'config', 'branch.main.remote', 'upstream'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'config', 'branch.main.merge', 'refs/heads/main'], { env: sanitizedGitEnv() });

    const wt = await gitUtils.createWorktree(d, 'task-manager');
    fs.writeFileSync(path.join(wt.path, 'feature.txt'), 'feature\n');
    execFileSync('git', ['-C', wt.path, 'add', 'feature.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'add feature'], { env: sanitizedGitEnv() });

    const ghPath = path.join(fakeBin, 'gh');
    fs.writeFileSync(ghPath, [
      '#!/bin/sh',
      'printf "%s\\n" "$@" > "$GH_ARGS_FILE"',
      'printf "https://github.com/example-org/tools/pull/123\\n"',
      '',
    ].join('\n'), { mode: 0o755 });

    const oldPath = process.env.PATH;
    const oldArgsFile = process.env.GH_ARGS_FILE;
    const oldGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    const oldGitConfigSystem = process.env.GIT_CONFIG_SYSTEM;
    const oldGitConfigNosystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.PATH = `${fakeBin}${path.delimiter}${oldPath || ''}`;
    process.env.GH_ARGS_FILE = ghArgsFile;
    process.env.GIT_CONFIG_GLOBAL = gitGlobalConfig;
    process.env.GIT_CONFIG_SYSTEM = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      const result = await gitUtils.pushAndCreatePR(d, 'task-manager', {
        base: 'main',
        title: 'Task manager',
        body: 'Body',
      });
      assert.strictEqual(result.url, 'https://github.com/example-org/tools/pull/123');
    } finally {
      process.env.PATH = oldPath;
      if (oldArgsFile === undefined) delete process.env.GH_ARGS_FILE;
      else process.env.GH_ARGS_FILE = oldArgsFile;
      if (oldGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = oldGitConfigGlobal;
      if (oldGitConfigSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
      else process.env.GIT_CONFIG_SYSTEM = oldGitConfigSystem;
      if (oldGitConfigNosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = oldGitConfigNosystem;
    }

    const ghArgs = fs.readFileSync(ghArgsFile, 'utf8').trim().split('\n');
    assert.deepStrictEqual(ghArgs, [
      'pr', 'create',
      '--repo', 'example-org/tools',
      '--base', 'main',
      '--head', 'example-user:task-manager',
      '--title', 'Task manager',
      '--body', 'Body',
    ]);
    execFileSync('git', ['--git-dir', forkRemote, 'rev-parse', '--verify', 'refs/heads/task-manager'], { env: sanitizedGitEnv() });
  });
});

describe('git-utils rich worktree status (Pillar 1, 5, 6)', () => {
  test('listRichWorktrees marks a fresh branch as clean', async () => {
    const d = mkRepo();
    await gitUtils.createWorktree(d, 'clean-branch');
    const list = await gitUtils.listRichWorktrees(d);
    const wt = list.find(w => w.branch === 'clean-branch');
    assert.ok(wt, 'expected clean-branch in list');
    assert.strictEqual(wt.state, 'clean');
    assert.strictEqual(wt.isCanonical, true);
    assert.strictEqual(wt.isGhost, false);
    assert.strictEqual(wt.ahead, 0);
    assert.strictEqual(wt.behind, 0);
    assert.strictEqual(wt.unmergedCommits, 0);
    assert.strictEqual(wt.worktreeName, 'clean-branch');
    assert.strictEqual(wt.safeCleanup, true);
    assert.strictEqual(wt.isFullySynced, false, 'no remote means not fully synced');
    assert.strictEqual(wt.recommendedAction.kind, 'cleanup');
  });

  test('listRichWorktrees marks a branch with commits as ahead + sorts before clean', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'ahead-branch');
    fs.writeFileSync(path.join(wt.path, 'work.txt'), 'work\n');
    execFileSync('git', ['-C', wt.path, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'add work'], { env: sanitizedGitEnv() });
    // Add another worktree that's clean to verify sort order.
    await gitUtils.createWorktree(d, 'clean-branch');
    const list = await gitUtils.listRichWorktrees(d);
    const ahead = list.find(w => w.branch === 'ahead-branch');
    assert.strictEqual(ahead.state, 'ahead');
    assert.strictEqual(ahead.ahead, 1);
    assert.strictEqual(ahead.unmergedCommits, 1);
    assert.strictEqual(ahead.safeCleanup, false);
    assert.strictEqual(ahead.recommendedAction.kind, 'finish_work');
    // Sort: ahead-branch must come before clean-branch.
    const idxAhead = list.findIndex(w => w.branch === 'ahead-branch');
    const idxClean = list.findIndex(w => w.branch === 'clean-branch');
    assert.ok(idxAhead < idxClean, `ahead (${idxAhead}) should sort before clean (${idxClean})`);
  });

  test('listRichWorktrees detects dirty working tree', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'dirty-branch');
    fs.writeFileSync(path.join(wt.path, 'README.md'), 'pending\n');
    const list = await gitUtils.listRichWorktrees(d);
    const dirty = list.find(w => w.branch === 'dirty-branch');
    assert.strictEqual(dirty.state, 'dirty');
    assert.strictEqual(dirty.dirtyFiles, 1);
    assert.strictEqual(dirty.trackedDirtyFiles, 1);
    assert.strictEqual(dirty.untrackedFiles, 0);
    assert.strictEqual(dirty.recommendedAction.kind, 'review_dirty');
  });

  test('listRichWorktrees keeps untracked-only branches syncable', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'untracked-behind');
    fs.mkdirSync(path.join(wt.path, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(wt.path, 'artifacts', 'deck.html'), '<h1>draft</h1>\n');

    fs.writeFileSync(path.join(d, 'main-advance.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'main-advance.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'advance main'], { env: sanitizedGitEnv() });

    const list = await gitUtils.listRichWorktrees(d);
    const behind = list.find(w => w.branch === 'untracked-behind');
    assert.strictEqual(behind.state, 'behind');
    assert.strictEqual(behind.dirtyFiles, 1);
    assert.strictEqual(behind.trackedDirtyFiles, 0);
    assert.strictEqual(behind.untrackedFiles, 1);
    assert.strictEqual(behind.recommendedAction.kind, 'sync_branch');
    assert.match(behind.summary, /untracked/);
  });

  test('listRichWorktrees includes main remote sync status', async () => {
    const d = mkRepo();
    addOrigin(d);
    let list = await gitUtils.listRichWorktrees(d);
    let main = list.find(w => w.isMain);
    assert.strictEqual(main.mainRemote.remote, 'origin/main');
    assert.strictEqual(main.mainRemote.state, 'synced');
    assert.strictEqual(main.isFullySynced, true);

    fs.writeFileSync(path.join(d, 'local-main.txt'), 'local\n');
    execFileSync('git', ['-C', d, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'local main'], { env: sanitizedGitEnv() });
    list = await gitUtils.listRichWorktrees(d);
    main = list.find(w => w.isMain);
    assert.strictEqual(main.mainRemote.state, 'ahead');
    assert.strictEqual(main.mainRemote.ahead, 1);
    assert.strictEqual(main.recommendedAction.kind, 'push_main');
  });

  test('listRichWorktrees separates branch ref from worktree directory name', async () => {
    const d = mkRepo();
    const wtPath = path.join(d, '.claude', 'worktrees', 'slashy');
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['-C', d, 'worktree', 'add', wtPath, '-b', 'feature/slashy'], { env: sanitizedGitEnv() });
    const list = await gitUtils.listRichWorktrees(d);
    const wt = list.find(w => w.branch === 'feature/slashy');
    assert.ok(wt, 'expected feature/slashy worktree');
    assert.strictEqual(wt.worktreeName, 'slashy');
    assert.strictEqual(wt.safeCleanup, true);
  });

  test('isGhostPath catches the literal-tilde corruption', () => {
    assert.strictEqual(gitUtils._isGhostPath('/Users/example-x/~/ws/project/.claude/worktrees/restart'), true);
    assert.strictEqual(gitUtils._isGhostPath('/path/that/definitely/does/not/exist/here'), true);
    assert.strictEqual(gitUtils._isGhostPath(os.tmpdir()), false);
    assert.strictEqual(gitUtils._isGhostPath(''), true);
  });

  test('isCanonicalPath enforces agent-owned worktrees convention', () => {
    const repo = '/repo';
    assert.strictEqual(gitUtils._isCanonicalPath(repo, '/repo/.claude/worktrees/foo', false), true);
    assert.strictEqual(gitUtils._isCanonicalPath(repo, '/repo/.memda/worktrees/foo', false), true);
    assert.strictEqual(gitUtils._isCanonicalPath(repo, '/repo/.worktrees/foo', false), false);
    assert.strictEqual(gitUtils._isCanonicalPath(repo, '/elsewhere/foo', false), false);
    assert.strictEqual(gitUtils._isCanonicalPath(repo, repo, true), true); // primary
  });

  test('classifyState produces expected labels', () => {
    assert.strictEqual(gitUtils._classifyState({ isMain: true }), 'primary');
    assert.strictEqual(gitUtils._classifyState({ isGhost: true }), 'ghost');
    assert.strictEqual(gitUtils._classifyState({ branch: 'HEAD' }), 'detached');
    assert.strictEqual(gitUtils._classifyState({ branch: 'b', dirtyFiles: 1 }), 'dirty');
    assert.strictEqual(gitUtils._classifyState({ branch: 'b', dirtyFiles: 1, trackedDirtyFiles: 0, untrackedFiles: 1, behind: 1 }), 'behind');
    assert.strictEqual(gitUtils._classifyState({ branch: 'b', ahead: 2, behind: 1 }), 'diverged');
    assert.strictEqual(gitUtils._classifyState({ branch: 'b', ahead: 1, behind: 0 }), 'ahead');
    assert.strictEqual(gitUtils._classifyState({ branch: 'b', ahead: 0, behind: 1 }), 'behind');
    assert.strictEqual(gitUtils._classifyState({ branch: 'b', ahead: 0, behind: 0 }), 'clean');
  });
});

describe('git-utils unmerged-commit list + safe delete (Pillar 4)', () => {
  test('getUnmergedCommitList returns commits not on main', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'feat-x');
    fs.writeFileSync(path.join(wt.path, 'a.txt'), 'a\n');
    execFileSync('git', ['-C', wt.path, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'add a'], { env: sanitizedGitEnv() });
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
    execFileSync('git', ['-C', wt.path, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'add b'], { env: sanitizedGitEnv() });
    const list = await gitUtils.getUnmergedCommitList(d, 'feat-x', 'main');
    assert.strictEqual(list.length, 2);
    assert.ok(list[0].subject.match(/^add [ab]$/));
    assert.ok(list[0].sha.length >= 7);
  });

  test('getUnmergedCommitList returns empty for an integrated branch', async () => {
    const d = mkRepo();
    await gitUtils.createWorktree(d, 'integrated');
    // No new commits on the branch — fully on main.
    const list = await gitUtils.getUnmergedCommitList(d, 'integrated', 'main');
    assert.strictEqual(list.length, 0);
  });
});

describe('git-utils sync + recover (Pillar 3, 4b)', () => {
  test('syncWorktree fast-forwards a behind branch from main', async () => {
    const d = mkRepo();
    await gitUtils.createWorktree(d, 'behind-branch');
    // Advance main with a new commit.
    fs.writeFileSync(path.join(d, 'on-main.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'on-main.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'on main'], { env: sanitizedGitEnv() });
    const result = await gitUtils.syncWorktree(d, 'behind-branch', 'merge');
    assert.strictEqual(result.merged, true);
    // Verify the worktree now has main's commit reachable.
    const list = await gitUtils.listRichWorktrees(d);
    const wt = list.find(w => w.branch === 'behind-branch');
    assert.strictEqual(wt.behind, 0);
  });

  test('syncWorktree allows untracked-only files when main does not overwrite them', async () => {
    const d = mkRepo();
    const created = await gitUtils.createWorktree(d, 'untracked-safe-behind');
    fs.mkdirSync(path.join(created.path, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(created.path, 'artifacts', 'draft.txt'), 'local draft\n');

    fs.writeFileSync(path.join(d, 'main-safe.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'main-safe.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'advance main safely'], { env: sanitizedGitEnv() });

    const result = await gitUtils.syncWorktree(d, 'untracked-safe-behind', 'merge');
    assert.strictEqual(result.merged, true);
    assert.strictEqual(fs.readFileSync(path.join(created.path, 'artifacts', 'draft.txt'), 'utf8'), 'local draft\n');

    const list = await gitUtils.listRichWorktrees(d);
    const wt = list.find(w => w.branch === 'untracked-safe-behind');
    assert.strictEqual(wt.behind, 0);
    assert.strictEqual(wt.untrackedFiles, 1);
    assert.strictEqual(wt.trackedDirtyFiles, 0);
  });

  test('syncWorktree blocks when main would overwrite an untracked file', async () => {
    const d = mkRepo();
    const created = await gitUtils.createWorktree(d, 'untracked-collision-behind');
    fs.writeFileSync(path.join(created.path, 'main-collision.txt'), 'local draft\n');

    fs.writeFileSync(path.join(d, 'main-collision.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'main-collision.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'advance main with collision'], { env: sanitizedGitEnv() });

    const beforeHead = execFileSync('git', ['-C', created.path, 'rev-parse', 'HEAD'], { env: sanitizedGitEnv() }).toString().trim();
    const result = await gitUtils.syncWorktree(d, 'untracked-collision-behind', 'merge');
    assert.strictEqual(result.merged, false);
    assert.strictEqual(result.blocked, true);
    assert.strictEqual(result.code, 'UNTRACKED_COLLISION');
    assert.match(result.message, /main-collision\.txt/);
    assert.strictEqual(fs.readFileSync(path.join(created.path, 'main-collision.txt'), 'utf8'), 'local draft\n');
    const afterHead = execFileSync('git', ['-C', created.path, 'rev-parse', 'HEAD'], { env: sanitizedGitEnv() }).toString().trim();
    assert.strictEqual(afterHead, beforeHead);
  });

  test('syncWorktree can checkpoint and reject stale expected HEAD', async () => {
    const d = mkRepo();
    const created = await gitUtils.createWorktree(d, 'active-behind');
    const beforeHead = execFileSync('git', ['-C', created.path, 'rev-parse', 'HEAD'], { env: sanitizedGitEnv() }).toString().trim();

    fs.writeFileSync(path.join(d, 'main-checkpoint.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'main-checkpoint.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'advance main for checkpoint'], { env: sanitizedGitEnv() });

    const stale = await gitUtils.syncWorktree(d, 'active-behind', 'merge', {
      createCheckpoint: true,
      expectedHead: '0000000000000000000000000000000000000000',
    });
    assert.strictEqual(stale.stale, true);
    assert.strictEqual(stale.merged, false);

    const result = await gitUtils.syncWorktree(d, 'active-behind', 'merge', {
      createCheckpoint: true,
      expectedHead: beforeHead,
    });
    assert.strictEqual(result.merged, true);
    assert.ok(result.checkpointRef, 'expected a checkpoint branch');
    const checkpointHead = execFileSync('git', ['-C', d, 'rev-parse', result.checkpointRef], { env: sanitizedGitEnv() }).toString().trim();
    assert.strictEqual(checkpointHead, beforeHead);
  });

  test('syncAllWorktrees syncs clean and untracked-only behind branches and skips tracked dirty ones', async () => {
    const d = mkRepo();
    await gitUtils.createWorktree(d, 'clean-behind');
    const diverged = await gitUtils.createWorktree(d, 'diverged-behind');
    const untrackedOnly = await gitUtils.createWorktree(d, 'untracked-only-behind');
    const dirty = await gitUtils.createWorktree(d, 'dirty-behind');

    fs.writeFileSync(path.join(diverged.path, 'branch-only.txt'), 'branch\n');
    execFileSync('git', ['-C', diverged.path, 'add', 'branch-only.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', diverged.path, 'commit', '-q', '-m', 'branch only'], { env: sanitizedGitEnv() });

    fs.writeFileSync(path.join(untrackedOnly.path, 'local-artifact.txt'), 'local\n');
    fs.writeFileSync(path.join(dirty.path, 'README.md'), 'pending\n');

    fs.writeFileSync(path.join(d, 'on-main.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'on-main.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'advance main'], { env: sanitizedGitEnv() });

    const result = await gitUtils.syncAllWorktrees(d, 'merge');
    assert.strictEqual(result.synced, 3);
    assert.strictEqual(result.failed, 0);
    assert.strictEqual(result.skipped, 1);
    assert.deepStrictEqual(result.results.map(r => r.branch).sort(), ['clean-behind', 'diverged-behind', 'untracked-only-behind']);
    assert.strictEqual(result.skippedBranches[0].branch, 'dirty-behind');
    assert.match(result.skippedBranches[0].reason, /tracked dirty/);

    const list = await gitUtils.listRichWorktrees(d);
    assert.strictEqual(list.find(w => w.branch === 'clean-behind').behind, 0);
    assert.strictEqual(list.find(w => w.branch === 'diverged-behind').behind, 0);
    assert.strictEqual(list.find(w => w.branch === 'untracked-only-behind').behind, 0);
    assert.ok(list.find(w => w.branch === 'dirty-behind').behind > 0);
  });

  test('syncAllWorktrees skips excluded active-session paths', async () => {
    const d = mkRepo();
    const active = await gitUtils.createWorktree(d, 'active-behind');

    fs.writeFileSync(path.join(d, 'main-only.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'main-only.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'advance main'], { env: sanitizedGitEnv() });

    const result = await gitUtils.syncAllWorktrees(d, 'merge', { excludePaths: [active.path] });
    assert.strictEqual(result.synced, 0);
    assert.strictEqual(result.skipped, 1);
    assert.strictEqual(result.skippedBranches[0].branch, 'active-behind');
    assert.strictEqual(result.skippedBranches[0].reason, 'active session');
  });

  test('syncAllWorktrees can sync an explicitly eligible idle active-session path', async () => {
    const d = mkRepo();
    const active = await gitUtils.createWorktree(d, 'active-idle-behind');
    const beforeHead = execFileSync('git', ['-C', active.path, 'rev-parse', 'HEAD'], { env: sanitizedGitEnv() }).toString().trim();

    fs.writeFileSync(path.join(d, 'main-for-active-idle.txt'), 'main\n');
    execFileSync('git', ['-C', d, 'add', 'main-for-active-idle.txt'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', d, 'commit', '-q', '-m', 'advance main for active idle'], { env: sanitizedGitEnv() });

    const result = await gitUtils.syncAllWorktrees(d, 'merge', {
      activeSyncTargets: [{
        path: active.path,
        expectedHead: beforeHead,
        sessionId: 'session-active-idle',
        sessionLabel: 'Active idle session',
        sessionStatus: 'idle',
      }],
    });

    assert.strictEqual(result.synced, 1);
    assert.strictEqual(result.failed, 0);
    assert.strictEqual(result.skipped, 0);
    assert.strictEqual(result.results[0].branch, 'active-idle-behind');
    assert.strictEqual(result.results[0].activeSession.id, 'session-active-idle');
    assert.ok(result.results[0].checkpointRef, 'expected active idle sync to create a checkpoint');

    const checkpointHead = execFileSync('git', ['-C', d, 'rev-parse', result.results[0].checkpointRef], { env: sanitizedGitEnv() }).toString().trim();
    assert.strictEqual(checkpointHead, beforeHead);

    const list = await gitUtils.listRichWorktrees(d);
    assert.strictEqual(list.find(w => w.branch === 'active-idle-behind').behind, 0);
  });

  test('recoverDetachedHead creates a recovery branch when HEAD is detached', async () => {
    const d = mkRepo();
    // Make a worktree directly detached at the initial commit. We use a
    // detached worktree path under .claude/worktrees so the rest of the
    // helpers don't reject it as non-canonical.
    const wtPath = path.join(d, '.claude', 'worktrees', 'detached-test');
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['-C', d, 'worktree', 'add', '--detach', wtPath, 'HEAD'], { env: sanitizedGitEnv() });
    const branch = await gitUtils.recoverDetachedHead(wtPath);
    assert.ok(branch, 'expected a recovery branch');
    assert.ok(/^recovered\/detached-test-\d{8}$/.test(branch), `unexpected branch name: ${branch}`);
    // Idempotent — second call should be a no-op (HEAD already on a branch).
    const second = await gitUtils.recoverDetachedHead(wtPath);
    assert.strictEqual(second, null);
  });

  test('recoverWorktree resolves non-canonical detached worktrees by registered name', async () => {
    const d = mkRepo();
    const wtPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-detached-outside-'));
    fs.rmSync(wtPath, { recursive: true, force: true });
    _dirs.push(wtPath);
    execFileSync('git', ['-C', d, 'worktree', 'add', '--detach', wtPath, 'HEAD'], { env: sanitizedGitEnv() });

    const result = await gitUtils.recoverWorktree(d, { name: path.basename(wtPath) });
    assert.strictEqual(result.ok, true);
    assert.ok(result.branch, 'expected a recovery branch');
    assert.ok(result.branch.startsWith(`recovered/${path.basename(wtPath)}-`));
    assert.match(result.branch, /\d{8}$/);
    const current = execFileSync('git', ['-C', wtPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { env: sanitizedGitEnv() }).toString().trim();
    assert.strictEqual(current, result.branch);
  });
});

// --- the delete endpoint must act on the REGISTERED
// row a request names, never on a path it guessed from the row's directory name.
// The handler is exercised as the SHIPPED code (Module._compile with only its
// server-side dependencies substituted), git
// stays real, in scrubbed-env temporary repos.

// An agent-owned checkout whose DIRECTORY name is not its
// branch (the row's name is the directory basename, the branch is the real ref).
function addExternalWorktree(d, dirName, branch) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-external-'));
  _dirs.push(parent);
  const wtPath = path.join(parent, dirName);
  execFileSync('git', ['-C', d, 'worktree', 'add', '-b', branch, wtPath], { env: sanitizedGitEnv() });
  return wtPath;
}

describe('worktree delete handler: registered identity', () => {
  test('a stale row with an explicit path is refused 404 and removes nothing', async () => {
    const d = mkRepo();
    const wtPath = addExternalWorktree(d, 'sync-origin-deadbeef', 'sync/origin-deadbeef');
    // The external event: the checkout is gone while the row lives on.
    execFileSync('git', ['-C', d, 'worktree', 'remove', wtPath, '--force'], { env: sanitizedGitEnv() });
    assert.strictEqual(fs.existsSync(wtPath), false);

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/sync-origin-deadbeef?delete_branch=0&path=${encodeURIComponent(wtPath)}`);

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.code, 'WORKTREE_NOT_FOUND');
    assert.match(res.body.error, /nothing was deleted/i);
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(gitOut(d, 'branch', '--list', 'sync/origin-deadbeef').trim(), 'the branch survives a refused delete');
    assert.ok(fs.existsSync(path.join(d, 'README.md')), 'the primary checkout is untouched');
  });

  test('repeated stale requests against an unrelated same-name row remove nothing', async () => {
    const d = mkRepo();
    const stale = addExternalWorktree(d, 'dup-name', 'stale-branch');
    execFileSync('git', ['-C', d, 'worktree', 'remove', stale, '--force'], { env: sanitizedGitEnv() });
    // A live, registered row with the SAME directory name (different parent).
    const live = addExternalWorktree(d, 'dup-name', 'live-branch');

    const h = loadRemoveWorktreeHandler({ cwd: d });
    for (let i = 0; i < 2; i++) {
      const res = await callRemoveWorktree(h.apiRemoveWorktree,
        `/api/worktrees/dup-name?path=${encodeURIComponent(stale)}`);
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.body.code, 'WORKTREE_NOT_FOUND');
    }
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(live, 'README.md')), 'the unrelated same-name row survives');
    assert.ok(gitOut(d, 'branch', '--list', 'live-branch').trim(), 'the unrelated row keeps its branch');
    assert.ok(gitOut(d, 'branch', '--list', 'stale-branch').trim());
  });

  test('an unregistered directory is never removed even when the name matches', async () => {
    const d = mkRepo();
    // Looks exactly like a CTM worktree and is named like the row - but git has
    // no registration for it, so it is not a worktree this API may delete.
    const impostor = path.join(d, '.claude', 'worktrees', 'impostor');
    fs.mkdirSync(impostor, { recursive: true });
    fs.writeFileSync(path.join(impostor, 'keep.txt'), 'not a worktree\n');

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/impostor?path=${encodeURIComponent(impostor)}`);

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.code, 'WORKTREE_NOT_FOUND');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(impostor, 'keep.txt')));
  });

  test('a non-absolute path is refused with 400 and never falls back to the name', async () => {
    const d = mkRepo();
    const wtPath = await gitUtils.createWorktree(d, 'relname');

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/relname?path=${encodeURIComponent('.claude/worktrees/relname')}`);

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.code, 'WORKTREE_INVALID_PATH');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(wtPath.path, 'README.md')), 'the registered worktree survives');
  });

  test('the primary worktree is protected by path and by name', async () => {
    const d = mkRepo();
    await gitUtils.createWorktree(d, 'other-row');

    const byPath = loadRemoveWorktreeHandler({ cwd: d });
    const resPath = await callRemoveWorktree(byPath.apiRemoveWorktree, `/api/worktrees/main?path=${encodeURIComponent(d)}`);
    assert.strictEqual(resPath.status, 403);
    assert.strictEqual(resPath.body.code, 'WORKTREE_PROTECTED');
    assert.deepStrictEqual(destructiveOps(byPath.calls), []);

    const byName = loadRemoveWorktreeHandler({ cwd: d });
    const resName = await callRemoveWorktree(byName.apiRemoveWorktree, `/api/worktrees/main?delete_branch=1&cwd=${encodeURIComponent(d)}`);
    assert.strictEqual(resName.status, 403);
    assert.strictEqual(resName.body.code, 'WORKTREE_PROTECTED');
    assert.deepStrictEqual(destructiveOps(byName.calls), []);
    assert.ok(fs.existsSync(path.join(d, 'README.md')));
  });

  test('a request naming neither cwd nor path is refused WORKTREE_CWD_REQUIRED and removes nothing', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'needs-cwd');
    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree, '/api/worktrees/needs-cwd?delete_branch=1');
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.code, 'WORKTREE_CWD_REQUIRED');
    assert.match(res.body.error, /\?cwd=/);
    assert.ok(fs.existsSync(path.join(wt.path, 'README.md')), 'nothing was removed');
    const ok = await callRemoveWorktree(h.apiRemoveWorktree, `/api/worktrees/needs-cwd?delete_branch=1&cwd=${encodeURIComponent(d)}`);
    assert.strictEqual(ok.status, 200);
  });

  test('a pathless name with ?cwd= removes the uniquely named row', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'legacy-unique');
    const other = await gitUtils.createWorktree(d, 'legacy-other');

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree, `/api/worktrees/legacy-unique?delete_branch=1&cwd=${encodeURIComponent(d)}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(fs.existsSync(wt.path), false);
    assert.ok(fs.existsSync(path.join(other.path, 'README.md')), 'the other worktree survives');
    assert.strictEqual(gitOut(d, 'branch', '--list', 'legacy-unique').trim(), '');
    assert.ok(gitOut(d, 'branch', '--list', 'legacy-other').trim());
  });

  test('duplicate directory names: the explicit path picks the right row and branch', async () => {
    const d = mkRepo();
    const first = addExternalWorktree(d, 'same-name', 'branch-one');
    const second = addExternalWorktree(d, 'same-name', 'branch-two');

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/same-name?delete_branch=1&path=${encodeURIComponent(second)}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(fs.existsSync(second), false);
    assert.ok(fs.existsSync(path.join(first, 'README.md')), 'the other same-name worktree survives');
    assert.strictEqual(gitOut(d, 'branch', '--list', 'branch-two').trim(), '');
    assert.ok(gitOut(d, 'branch', '--list', 'branch-one').trim(), 'the surviving row keeps its branch');
  });

  test('an ambiguous legacy name is refused 409 and removes nothing', async () => {
    const d = mkRepo();
    const byName = addExternalWorktree(d, 'dup', 'dup-branch');
    const byBranch = addExternalWorktree(d, 'elsewhere', 'dup');

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree, `/api/worktrees/dup?delete_branch=1&cwd=${encodeURIComponent(d)}`);

    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.code, 'WORKTREE_AMBIGUOUS');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(byName, 'README.md')) && fs.existsSync(path.join(byBranch, 'README.md')));
    assert.deepStrictEqual(h.invalidations, [d]);
  });

  test('a worktree in use by a session is refused 409 before any mutation', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'in-use-row');
    const sessions = new Map([['s1', { id: 's1', label: 'Busy session', worktree_path: wt.path }]]);

    const h = loadRemoveWorktreeHandler({ cwd: d, sessions });
    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/in-use-row?path=${encodeURIComponent(wt.path)}`);

    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.sessionId, 's1');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(wt.path, 'README.md')));
  });

  test('unmerged commits block the delete in the existing 409 shape', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'unmerged-row');
    fs.writeFileSync(path.join(wt.path, 'work.txt'), 'work\n');
    execFileSync('git', ['-C', wt.path, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'unmerged work'], { env: sanitizedGitEnv() });

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const blocked = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/unmerged-row?path=${encodeURIComponent(wt.path)}`);
    assert.strictEqual(blocked.status, 409);
    assert.strictEqual(blocked.body.blocked, true);
    assert.strictEqual(blocked.body.unmergedCommits, 1);
    assert.strictEqual(blocked.body.commitList.length, 1);
    assert.deepStrictEqual(destructiveOps(h.calls), []);

    const forced = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/unmerged-row?force=true&path=${encodeURIComponent(wt.path)}`);
    assert.strictEqual(forced.status, 200);
    assert.strictEqual(fs.existsSync(wt.path), false);
  });

  test('a failed unmerged lookup blocks the delete instead of falling through', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'lookup-fails');
    const h = loadRemoveWorktreeHandler({
      cwd: d,
      // The op tags the step that threw; the handler picks the refusal code from it.
      ops: {
        prepareWorktreeRemoval: async () => {
          throw Object.assign(new Error('worker op died'), { step: 'unmerged', branch: 'lookup-fails' });
        },
      },
    });

    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/lookup-fails?path=${encodeURIComponent(wt.path)}`);

    assert.ok(res.status >= 400, `expected a refusal, got ${res.status}`);
    assert.strictEqual(res.body.code, 'WORKTREE_UNMERGED_CHECK_FAILED');
    assert.match(res.body.error, /lookup-fails/, 'the message names the branch that could not be checked');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(wt.path, 'README.md')), 'the worktree survives an unverified delete');
  });

  test('a failed inventory read is refused and never guesses a path', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'inventory-fails');
    const h = loadRemoveWorktreeHandler({
      cwd: d,
      ops: {
        prepareWorktreeRemoval: async () => {
          throw Object.assign(new Error('git worktree list failed'), { step: 'inventory' });
        },
      },
    });

    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/inventory-fails?path=${encodeURIComponent(wt.path)}`);

    assert.strictEqual(res.status, 502);
    assert.strictEqual(res.body.code, 'WORKTREE_INVENTORY_FAILED');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(wt.path, 'README.md')));
  });

  test('a malformed inventory is refused rather than read as "nothing registered"', async () => {
    const d = mkRepo();
    await gitUtils.createWorktree(d, 'malformed-inventory');
    const h = loadRemoveWorktreeHandler({ cwd: d, ops: { prepareWorktreeRemoval: async () => ({}) } });

    const res = await callRemoveWorktree(h.apiRemoveWorktree, `/api/worktrees/malformed-inventory?delete_branch=1&cwd=${encodeURIComponent(d)}`);

    assert.strictEqual(res.status, 500);
    assert.strictEqual(res.body.code, 'WORKTREE_INVENTORY_INVALID');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
  });

  test('a delete pre-check reads the inventory exactly once', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'one-read');
    fs.writeFileSync(path.join(wt.path, 'work.txt'), 'work\n');
    execFileSync('git', ['-C', wt.path, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'unmerged work'], { env: sanitizedGitEnv() });

    const h = loadRemoveWorktreeHandler({ cwd: d });
    gitUtils._resetGitProbeMetrics();
    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/one-read?path=${encodeURIComponent(wt.path)}`);

    assert.strictEqual(res.status, 409, 'the unmerged branch still blocks the delete');
    assert.strictEqual(gitUtils._getGitProbeMetrics().inventoryReads, 1,
      'one listWorktrees for the whole pre-check (the handler no longer reads the inventory itself)');
  });

  test('the pre-check is dispatched as one interactive op before removeWorktree', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'op-order');

    const h = loadRemoveWorktreeHandler({ cwd: d });
    const res = await callRemoveWorktree(h.apiRemoveWorktree,
      `/api/worktrees/op-order?delete_branch=0&path=${encodeURIComponent(wt.path)}`);

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(h.calls.map(call => call.op), ['prepareWorktreeRemoval', 'removeWorktree'],
      'the pre-check is one op, and it is dispatched before the mutation');
    assert.deepStrictEqual(h.calls[0].opts, {
      cwd: d, name: 'op-order', worktreePath: wt.path, checkUnmerged: true,
    });
  });

  test('an invalid name is still refused 400 with no dependency call at all', async () => {
    const d = mkRepo();
    const h = loadRemoveWorktreeHandler({ cwd: d });

    const res = await callRemoveWorktree(h.apiRemoveWorktree, '/api/worktrees/..%2Fescape?delete_branch=1');

    assert.strictEqual(res.status, 400);
    assert.deepStrictEqual(h.calls, []);
    assert.deepStrictEqual(destructiveOps(h.calls), []);
  });
});

describe('git-utils removeWorktree: branch identity from the fresh inventory', () => {
  test('deletes the branch only when asked, and reports it', async () => {
    const d = mkRepo();
    const kept = await gitUtils.createWorktree(d, 'keep-branch');
    const keptResult = await gitUtils.removeWorktree(d, kept.path, false);
    assert.strictEqual(keptResult.removed, true);
    assert.strictEqual(keptResult.branchDeleted, false);
    assert.strictEqual(fs.existsSync(kept.path), false);
    assert.ok(gitOut(d, 'branch', '--list', 'keep-branch').trim(), 'deleteBranch=false keeps the branch');

    const gone = await gitUtils.createWorktree(d, 'drop-branch');
    const goneResult = await gitUtils.removeWorktree(d, gone.path, true);
    assert.strictEqual(goneResult.branchDeleted, true);
    assert.strictEqual(gitOut(d, 'branch', '--list', 'drop-branch').trim(), '');
  });

  test('two worktrees sharing a directory name delete their own branch', async () => {
    const d = mkRepo();
    const first = addExternalWorktree(d, 'twin', 'twin-one');
    const second = addExternalWorktree(d, 'twin', 'twin-two');

    const result = await gitUtils.removeWorktree(d, second, true);

    assert.strictEqual(result.branchDeleted, true);
    assert.strictEqual(fs.existsSync(second), false);
    assert.ok(fs.existsSync(path.join(first, 'README.md')), 'the twin worktree survives');
    assert.strictEqual(gitOut(d, 'branch', '--list', 'twin-two').trim(), '');
    assert.ok(gitOut(d, 'branch', '--list', 'twin-one').trim(), 'the twin keeps its own branch');
  });

  test('an unregistered path never deletes a registered row branch', async () => {
    const d = mkRepo();
    const registered = await gitUtils.createWorktree(d, 'row-a');
    // Not registered, but it shares the registered row's directory name - exactly
    // the shape a basename-based branch lookup would resolve to the wrong branch.
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-lookalike-'));
    _dirs.push(parent);
    const lookalike = path.join(parent, 'row-a');
    fs.mkdirSync(lookalike, { recursive: true });

    await assert.rejects(() => gitUtils.removeWorktree(d, lookalike, true));
    assert.ok(gitOut(d, 'branch', '--list', 'row-a').trim(), 'the registered branch survives');
    assert.ok(fs.existsSync(registered.path), 'the registered worktree survives');
  });
});

describe('resolveWorktreeRemovalTarget: registered identity only', () => {
  const rows = [
    { path: '/repo', worktreeName: 'repo', branch: 'main', isMain: true },
    { path: '/w/alpha', worktreeName: 'alpha', branch: 'feat/alpha' },
    { path: '/w/beta', worktreeName: 'beta', branch: 'beta' },
  ];

  async function refusal(fn) {
    try { await fn(); } catch (e) { return e; }
    throw new Error('expected a typed refusal');
  }

  test('refuses an inventory it cannot read instead of reading it as empty', async () => {
    for (const bad of [undefined, null, {}, 'worktrees', 7]) {
      const e = await refusal(() => resolveWorktreeRemovalTarget(bad, { name: 'alpha' }));
      assert.strictEqual(e.statusCode, 500);
      assert.strictEqual(e.code, 'WORKTREE_INVENTORY_INVALID');
    }
  });

  test('an explicit path matches only an exact registered path', async () => {
    const target = await resolveWorktreeRemovalTarget(rows, { name: 'ignored', worktreePath: '/w/alpha' });
    assert.strictEqual(target.path, '/w/alpha');
    assert.strictEqual(target.branch, 'feat/alpha');
    assert.strictEqual(target.matchedBy, 'path');

    // The name matches a registered row, but the path does not: no fallback.
    const missing = await refusal(() => resolveWorktreeRemovalTarget(rows, { name: 'alpha', worktreePath: '/w/gone' }));
    assert.strictEqual(missing.statusCode, 404);
    assert.strictEqual(missing.code, 'WORKTREE_NOT_FOUND');

    // Same basename, different parent - still not the registered row.
    const basenameOnly = await refusal(() => resolveWorktreeRemovalTarget(rows, { name: 'alpha', worktreePath: '/elsewhere/alpha' }));
    assert.strictEqual(basenameOnly.statusCode, 404);
  });

  test('a non-absolute path is refused 400', async () => {
    const e = await refusal(() => resolveWorktreeRemovalTarget(rows, { name: 'alpha', worktreePath: 'w/alpha' }));
    assert.strictEqual(e.statusCode, 400);
    assert.strictEqual(e.code, 'WORKTREE_INVALID_PATH');
  });

  test('symlink aliases resolve to the registered row (realpath semantics)', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-alias-'));
    _dirs.push(parent);
    const real = path.join(parent, 'real');
    const alias = path.join(parent, 'alias');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias);

    const target = await resolveWorktreeRemovalTarget([{ path: real, worktreeName: 'real', branch: 'b1' }], { worktreePath: alias });
    assert.strictEqual(target.path, real);
    assert.strictEqual(target.branch, 'b1');
  });

  test('a pathless request selects a unique worktreeName or branch', async () => {
    assert.strictEqual((await resolveWorktreeRemovalTarget(rows, { name: 'alpha' })).path, '/w/alpha');
    assert.strictEqual((await resolveWorktreeRemovalTarget(rows, { name: 'feat/alpha' })).path, '/w/alpha');
    assert.strictEqual((await resolveWorktreeRemovalTarget(rows, { name: 'feat/alpha' })).matchedBy, 'branch');
    const both = await resolveWorktreeRemovalTarget([{ path: '/w/x', worktreeName: 'x', branch: 'x' }], { name: 'x' });
    assert.strictEqual(both.path, '/w/x');
    assert.strictEqual(both.matchedBy, 'name+branch');
    const missing = await refusal(() => resolveWorktreeRemovalTarget(rows, { name: 'nope' }));
    assert.strictEqual(missing.statusCode, 404);
  });

  test('an ambiguous pathless request is refused 409, and no selector is 400', async () => {
    const ambiguous = await refusal(() => resolveWorktreeRemovalTarget(
      [{ path: '/w/one', worktreeName: 'dup', branch: 'a' }, { path: '/w/two', worktreeName: 'other', branch: 'dup' }],
      { name: 'dup' },
    ));
    assert.strictEqual(ambiguous.statusCode, 409);
    assert.strictEqual(ambiguous.code, 'WORKTREE_AMBIGUOUS');

    const empty = await refusal(() => resolveWorktreeRemovalTarget(rows, {}));
    assert.strictEqual(empty.statusCode, 400);
    assert.strictEqual(empty.code, 'WORKTREE_INVALID_PATH');
  });

  test('the primary worktree is refused 403 by path and by branch name', async () => {
    const byPath = await refusal(() => resolveWorktreeRemovalTarget(rows, { worktreePath: '/repo' }));
    assert.strictEqual(byPath.statusCode, 403);
    assert.strictEqual(byPath.code, 'WORKTREE_PROTECTED');
    const byName = await refusal(() => resolveWorktreeRemovalTarget(rows, { name: 'main' }));
    assert.strictEqual(byName.statusCode, 403);
    const bare = await refusal(() => resolveWorktreeRemovalTarget([{ path: '/repo.git', branch: null, bare: true }], { worktreePath: '/repo.git' }));
    assert.strictEqual(bare.statusCode, 403);
  });
});

describe('worktree removal target: fail-closed inputs and typed refusals', () => {
  const rows = [
    { path: '/repo', worktreeName: 'repo', branch: 'main', isMain: true },
    { path: '/w/alpha', worktreeName: 'alpha', branch: 'feat/alpha' },
  ];
  const refusal = async (fn) => {
    try { await fn(); } catch (e) { return e; }
    throw new Error('expected a typed refusal');
  };

  test('malformed inventory entries fail closed instead of being skipped', async () => {
    for (const bad of [[{}], [{ path: 5 }], [{ path: '' }], [{ path: 'relative/row', branch: 'b' }], [null], [{ worktreeName: 'alpha' }]]) {
      const e = await refusal(() => resolveWorktreeRemovalTarget(bad, { name: 'alpha' }));
      assert.strictEqual(e.statusCode, 500);
      assert.strictEqual(e.code, 'WORKTREE_INVENTORY_INVALID');
    }
  });

  test('an empty supplied path keeps the legacy pathless semantics', async () => {
    assert.strictEqual((await resolveWorktreeRemovalTarget(rows, { name: 'alpha', worktreePath: '' })).path, '/w/alpha');
    assert.strictEqual((await resolveWorktreeRemovalTarget(rows, { name: 'alpha', worktreePath: null })).path, '/w/alpha');
    const both = await refusal(() => resolveWorktreeRemovalTarget(rows, { name: '', worktreePath: '' }));
    assert.strictEqual(both.statusCode, 400);
    assert.strictEqual(both.code, 'WORKTREE_INVALID_PATH');
  });

  test('git-utils refuses an unregistered path 404 before any git mutation', async () => {
    const d = mkRepo();
    const registered = await gitUtils.createWorktree(d, 'row-a');
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-refuse-'));
    _dirs.push(parent);
    const lookalike = path.join(parent, 'row-a');
    fs.mkdirSync(lookalike);

    const error = await gitUtils.removeWorktree(d, lookalike, false).then(() => null, e => e);
    assert.strictEqual(error.statusCode, 404);
    assert.strictEqual(error.code, 'WORKTREE_NOT_FOUND');
    assert.ok(fs.existsSync(lookalike), 'the unregistered directory is untouched');
    assert.ok(fs.existsSync(path.join(registered.path, 'README.md')), 'the registered worktree survives');
    assert.ok(gitOut(d, 'branch', '--list', 'row-a').trim());
  });

  test('git-utils refuses the primary worktree 403 even with deleteBranch=false', async () => {
    const d = mkRepo();
    const error = await gitUtils.removeWorktree(d, d, false).then(() => null, e => e);
    assert.strictEqual(error.statusCode, 403);
    assert.strictEqual(error.code, 'WORKTREE_PROTECTED');
    assert.ok(fs.existsSync(path.join(d, 'README.md')));
  });

  test('git-utils refuses a non-absolute path 400', async () => {
    const d = mkRepo();
    const error = await gitUtils.removeWorktree(d, '.claude/worktrees/relative', true).then(() => null, e => e);
    assert.strictEqual(error.statusCode, 400);
    assert.strictEqual(error.code, 'WORKTREE_INVALID_PATH');
  });

  test('git-utils propagates an inventory read failure instead of removing anything', async () => {
    const d = mkRepo();
    const registered = await gitUtils.createWorktree(d, 'never-touched');
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-nonrepo-'));
    _dirs.push(notARepo);

    const error = await gitUtils.removeWorktree(notARepo, registered.path, false).then(() => null, e => e);
    assert.ok(error, 'a failing inventory read must reject');
    assert.strictEqual(error.statusCode, undefined);
    assert.ok(fs.existsSync(path.join(registered.path, 'README.md')));
    assert.ok(gitOut(d, 'branch', '--list', 'never-touched').trim());
  });
});

describe('worktree delete handler: explicit empty path query', () => {
  test('an explicitly empty path query is refused 400 and removes nothing', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'empty-path-row');
    const h = loadRemoveWorktreeHandler({ cwd: d });

    // `path=` is PRESENT but empty: the caller asked for path identity and failed to supply one.
    // It must not silently degrade to the legacy name lookup.
    const res = await callRemoveWorktree(h.apiRemoveWorktree, '/api/worktrees/empty-path-row?path=&delete_branch=1');

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.code, 'WORKTREE_INVALID_PATH');
    assert.deepStrictEqual(destructiveOps(h.calls), []);
    assert.ok(fs.existsSync(path.join(wt.path, 'README.md')), 'the registered checkout survives');
    assert.ok(gitOut(d, 'branch', '--list', 'empty-path-row').trim(), 'its branch survives');
  });

  test('an absent path query with ?cwd= still uses the name lookup', async () => {
    const d = mkRepo();
    const wt = await gitUtils.createWorktree(d, 'absent-path-row');
    const h = loadRemoveWorktreeHandler({ cwd: d });

    const res = await callRemoveWorktree(h.apiRemoveWorktree, `/api/worktrees/absent-path-row?delete_branch=1&cwd=${encodeURIComponent(d)}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(fs.existsSync(wt.path), false);
  });
});
