'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const {
  resolveOutputRoot,
  isInsideRoot,
  outsideRootRefusal,
  confineEnabled,
  shellWritableRoots,
  gitSandboxTopology,
} = require('../coding/output-boundary');
const { effectiveWritableRoots } = require('../coding/shell-sandbox');

function git(cwd, args, options = {}) {
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/usr/bin/false',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'commit.gpgSign',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'tag.gpgSign',
    GIT_CONFIG_VALUE_1: 'false',
  };
  return execFileSync('git', args, { cwd, stdio: 'ignore', env: sanitizedGitEnv(gitEnv), ...options });
}

function createWorktreeFixture(tmp, { bare = false, throughSymlink = false } = {}) {
  const repo = path.join(tmp, bare ? 'repo.git' : 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, bare ? ['init', '--bare'] : ['init']);

  let worktreeSource = repo;
  if (!bare) {
    git(repo, ['config', 'user.name', 'Memda Test']);
    git(repo, ['config', 'user.email', 'memda-test@example.invalid']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'base']);
    if (throughSymlink) {
      worktreeSource = path.join(tmp, 'repo-link');
      fs.symlinkSync(repo, worktreeSource, 'dir');
    }
  } else {
    const seed = path.join(tmp, 'seed');
    fs.mkdirSync(seed, { recursive: true });
    git(seed, ['init']);
    git(seed, ['config', 'user.name', 'Memda Test']);
    git(seed, ['config', 'user.email', 'memda-test@example.invalid']);
    fs.writeFileSync(path.join(seed, 'README.md'), 'base\n');
    git(seed, ['add', 'README.md']);
    git(seed, ['commit', '-m', 'base']);
    git(seed, ['remote', 'add', 'origin', repo]);
    git(seed, ['push', 'origin', 'HEAD:main']);
    git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  }

  const worktree = path.join(tmp, 'feature');
  git(worktreeSource, ['worktree', 'add', '-b', 'feature', worktree, bare ? 'main' : 'HEAD']);
  return { repo, worktree, dotGit: path.join(worktree, '.git') };
}

function pointerTarget(dotGit) {
  const match = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)\s*$/i);
  assert.ok(match, 'fixture uses pointer-form .git');
  return fs.realpathSync(path.isAbsolute(match[1]) ? match[1] : path.resolve(path.dirname(dotGit), match[1]));
}

test('resolveOutputRoot prefers projectRoot, falls back to cwd, rejects over-broad roots', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-'));
  try {
    assert.equal(resolveOutputRoot({ projectRoot: tmp }), fs.realpathSync(tmp));
    assert.equal(resolveOutputRoot({ cwd: tmp }), fs.realpathSync(tmp));
    // Over-broad → null (confining to everything is no boundary)
    assert.equal(resolveOutputRoot({ projectRoot: '/' }), null);
    assert.equal(resolveOutputRoot({ projectRoot: os.homedir() }), null);
    assert.equal(resolveOutputRoot({}), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isInsideRoot allows in-tree paths and denies siblings/parents/out-of-tree', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-'));
  try {
    const root = path.join(tmp, 'site');
    fs.mkdirSync(root);
    assert.ok(isInsideRoot(root, root), 'the root itself');
    assert.ok(isInsideRoot(path.join(root, 'index.html'), root), 'a file inside');
    assert.ok(isInsideRoot(path.join(root, 'sub', 'deep', 'x.css'), root), 'a not-yet-created child');
    // The scatter targets — all OUTSIDE the root:
    assert.ok(!isInsideRoot(path.join(tmp, 'site-v2-fixed-163227'), root), 'sibling clone');
    assert.ok(!isInsideRoot(path.join(tmp, 'site-backup', 'index.html'), root), 'sibling backup');
    assert.ok(!isInsideRoot(tmp, root), 'the parent dir');
    assert.ok(!isInsideRoot('/etc/hosts', root), 'an unrelated absolute path');
    // A name that merely shares a prefix is NOT inside (site2 is not under site/)
    assert.ok(!isInsideRoot(path.join(tmp, 'site2', 'index.html'), root), 'prefix-sharing sibling');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('confineEnabled defaults on, off only when explicitly disabled', () => {
  assert.equal(confineEnabled({}), true);
  assert.equal(confineEnabled({ MEMDA_CODING_CONFINE_WRITES: '0' }), false);
  assert.equal(confineEnabled({ MEMDA_CODING_CONFINE_WRITES: 'off' }), false);
  assert.equal(confineEnabled({ MEMDA_CODING_CONFINE_WRITES: '1' }), true);
});

test('shellWritableRoots is the project root plus the system temp dir', () => {
  const roots = shellWritableRoots('/work/site');
  assert.ok(roots.includes('/work/site'));
  assert.ok(roots.includes(os.tmpdir()));
});

test('shellWritableRoots resolves linked-worktree gitdir and commondir without spawning git', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-git-'));
  try {
    const root = path.join(tmp, 'repo', 'worktrees', 'feature');
    const common = path.join(tmp, 'repo', '.git');
    const gitDir = path.join(common, 'worktrees', 'feature');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(path.join(common, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(common, 'refs'), { recursive: true });
    fs.mkdirSync(path.join(common, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature\n');
    fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');

    const topology = gitSandboxTopology(root);
    assert.equal(topology.gitDir, fs.realpathSync(gitDir));
    assert.equal(topology.commonDir, fs.realpathSync(common));
    assert.deepEqual(topology.protectedPaths, [
      path.join(fs.realpathSync(gitDir), 'hooks'),
      path.join(fs.realpathSync(common), 'hooks'),
      path.join(fs.realpathSync(gitDir), 'config'),
      path.join(fs.realpathSync(common), 'config'),
      path.join(fs.realpathSync(gitDir), 'config.worktree'),
      path.join(fs.realpathSync(gitDir), 'gitdir'),
      path.join(fs.realpathSync(gitDir), 'commondir'),
    ]);
    const roots = shellWritableRoots(root);
    assert.ok(roots.includes(fs.realpathSync(gitDir)));
    assert.ok(roots.includes(fs.realpathSync(common)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gitSandboxTopology recognizes real linked-worktree pointer shapes', async (t) => {
  await t.test('plain linked worktree', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-plain-'));
    try {
      const { worktree, dotGit } = createWorktreeFixture(tmp);
      const topology = gitSandboxTopology(worktree);
      assert.equal(topology.gitDir, pointerTarget(dotGit));
      assert.equal(topology.degraded, false);
      assert.ok(topology.commonDir.endsWith(`${path.sep}.git`));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await t.test('worktree created through symlinked repository root', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-symlink-owner-'));
    try {
      const { worktree, dotGit } = createWorktreeFixture(tmp, { throughSymlink: true });
      const topology = gitSandboxTopology(worktree);
      assert.equal(topology.gitDir, pointerTarget(dotGit));
      assert.equal(topology.degraded, false);
      assert.ok(topology.commonDir.endsWith(`${path.sep}.git`));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await t.test('relative and absolute gitdir pointers resolve identically', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-pointer-form-'));
    try {
      const { worktree, dotGit } = createWorktreeFixture(tmp);
      const absolute = pointerTarget(dotGit);
      const absoluteTopology = gitSandboxTopology(worktree);
      fs.writeFileSync(dotGit, `gitdir: ${path.relative(fs.realpathSync(path.dirname(dotGit)), absolute)}\n`);
      const relativeTopology = gitSandboxTopology(worktree);
      assert.equal(relativeTopology.gitDir, absoluteTopology.gitDir);
      assert.equal(relativeTopology.commonDir, absoluteTopology.commonDir);
      assert.equal(relativeTopology.degraded, false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await t.test('worktree attached to a bare repository', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-bare-'));
    try {
      const { repo, worktree, dotGit } = createWorktreeFixture(tmp, { bare: true });
      const topology = gitSandboxTopology(worktree);
      assert.equal(topology.gitDir, pointerTarget(dotGit));
      assert.equal(topology.commonDir, fs.realpathSync(repo));
      assert.equal(topology.degraded, false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

test('gitSandboxTopology only degrades after ownership is proven', async (t) => {
  await t.test('ownership failure emits telemetry but grants no metadata root', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-degraded-ownership-'));
    const events = [];
    const telemetryEvents = [];
    try {
      const { worktree, dotGit } = createWorktreeFixture(tmp);
      const gitDir = pointerTarget(dotGit);
      const commonDir = fs.realpathSync(path.join(gitDir, '..', '..'));
      fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(tmp, 'wrong', '.git')}\n`);

      const topology = gitSandboxTopology(worktree, {
        env: {},
        onEvent: (event) => events.push(event),
        telemetry: { track: (name, meta) => telemetryEvents.push({ name, meta }) },
      });
      assert.equal(topology, null);
      assert.equal(events[0].reason, 'ownership');
      assert.equal(events[0].fallback_applied, false);
      assert.equal(telemetryEvents[0].meta.fallback_applied, false);
      const roots = effectiveWritableRoots(worktree, [worktree], { env: {}, telemetry: { track() {} } });
      assert.ok(!roots.includes(gitDir));
      assert.ok(!roots.includes(commonDir));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await t.test('valid-shape failure with proven ownership grants only narrow gitDir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-degraded-valid-shape-'));
    const events = [];
    const telemetryEvents = [];
    try {
        const { worktree, dotGit } = createWorktreeFixture(tmp);
        const gitDir = pointerTarget(dotGit);
        fs.rmSync(path.join(gitDir, 'HEAD'));

        const topology = gitSandboxTopology(worktree, {
          env: {},
          onEvent: (event) => events.push(event),
          telemetry: { track: (name, meta) => telemetryEvents.push({ name, meta }) },
        });
        assert.equal(topology.gitDir, gitDir);
        assert.equal(topology.commonDir, undefined, 'wide shared metadata root is withheld');
        assert.equal(topology.degraded, true);
        assert.ok(topology.degradationReasons.includes('valid_shape'));
        assert.deepEqual(topology.protectedPaths, [
          path.join(gitDir, 'hooks'),
          path.join(gitDir, 'config'),
          path.join(gitDir, 'config.worktree'),
          path.join(gitDir, 'gitdir'),
          path.join(gitDir, 'commondir'),
        ]);
        assert.deepEqual(events.map((event) => event.type), ['sandbox_topology_degraded']);
        assert.equal(events[0].reason, 'valid_shape');
        assert.deepEqual(telemetryEvents.map((event) => event.name), ['sandbox_topology_degraded']);
        assert.equal(telemetryEvents[0].meta.fallback_applied, true);
        const telemetryJson = JSON.stringify(telemetryEvents[0]);
        assert.ok(!telemetryJson.includes(tmp), 'telemetry never includes repository paths');
        assert.ok(!telemetryJson.includes(gitDir), 'telemetry never includes git metadata paths');

        const roots = effectiveWritableRoots(worktree, [worktree], {
          env: {},
          telemetry: { track() {} },
        });
        assert.ok(roots.includes(gitDir), 'narrow per-worktree gitDir is writable');
        assert.ok(!roots.includes(fs.realpathSync(path.join(gitDir, '..', '..'))), 'shared commonDir is not writable');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

test('linked worktree with missing or broken commondir degrades narrowly after backlink ownership', async (t) => {
  for (const mode of ['missing', 'broken']) {
    await t.test(mode, () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `memda-ob-commondir-${mode}-`));
      try {
        const { worktree, dotGit } = createWorktreeFixture(tmp);
        const gitDir = pointerTarget(dotGit);
        if (mode === 'missing') fs.rmSync(path.join(gitDir, 'commondir'));
        else fs.writeFileSync(path.join(gitDir, 'commondir'), '../missing-common\n');
        const topology = gitSandboxTopology(worktree, { env: {}, telemetry: { track() {} } });
        assert.equal(topology.gitDir, gitDir);
        assert.equal(topology.commonDir, undefined);
        assert.equal(topology.degraded, true);
        assert.ok(topology.degradationReasons.includes('valid_shape'));
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    });
  }
});

test('ownership failure cannot pivot through an unrelated victim worktree', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-victim-pivot-'));
  try {
    const victim = createWorktreeFixture(path.join(tmp, 'victim'));
    const victimGitDir = pointerTarget(victim.dotGit);
    const victimCommon = fs.realpathSync(path.join(victimGitDir, '..', '..'));
    const attacker = path.join(tmp, 'attacker');
    fs.mkdirSync(attacker, { recursive: true });
    fs.writeFileSync(path.join(attacker, '.git'), `gitdir: ${victimGitDir}\n`);

    const stageOne = gitSandboxTopology(attacker, { env: {}, telemetry: { track() {} } });
    assert.equal(stageOne, null, 'victim backlink does not prove attacker ownership');
    const stageOneRoots = effectiveWritableRoots(attacker, [attacker], { env: {}, telemetry: { track() {} } });
    assert.ok(!stageOneRoots.includes(victimGitDir), 'stage one cannot rewrite victim backlink');
    assert.ok(!stageOneRoots.includes(victimCommon), 'stage one cannot write victim common metadata');

    const stageTwo = gitSandboxTopology(attacker, { env: {}, telemetry: { track() {} } });
    assert.equal(stageTwo, null, 'without backlink mutation, a second resolution still grants nothing');
    const stageTwoRoots = effectiveWritableRoots(attacker, [attacker], { env: {}, telemetry: { track() {} } });
    assert.ok(!stageTwoRoots.includes(victimGitDir));
    assert.ok(!stageTwoRoots.includes(victimCommon));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('hardlinked victim .git file does not establish pathname ownership', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-hardlink-pivot-'));
  try {
    const victim = createWorktreeFixture(path.join(tmp, 'victim'));
    const victimGitDir = pointerTarget(victim.dotGit);
    const victimCommon = fs.realpathSync(path.join(victimGitDir, '..', '..'));
    const attacker = path.join(tmp, 'attacker');
    fs.mkdirSync(attacker, { recursive: true });
    fs.linkSync(victim.dotGit, path.join(attacker, '.git'));
    assert.equal(fs.statSync(victim.dotGit).ino, fs.statSync(path.join(attacker, '.git')).ino,
      'fixture proves both names reference the same inode');

    assert.equal(gitSandboxTopology(attacker, { env: {}, telemetry: { track() {} } }), null,
      'a distinct canonical pathname is not the backlink owner even when hardlinked');
    const roots = effectiveWritableRoots(attacker, [attacker], { env: {}, telemetry: { track() {} } });
    assert.ok(!roots.includes(victimGitDir));
    assert.ok(!roots.includes(victimCommon));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('git topology fallback is default-on, kill-switchable, and leaves unrecognizable layouts null', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-fallback-'));
  try {
    const { worktree, dotGit } = createWorktreeFixture(tmp);
    const gitDir = pointerTarget(dotGit);
    fs.rmSync(path.join(gitDir, 'HEAD'));
    assert.equal(gitSandboxTopology(worktree, { env: {}, telemetry: { track() {} } }).gitDir, gitDir);
    const disabledEvents = [];
    assert.equal(gitSandboxTopology(worktree, {
      env: { MEMDA_GIT_TOPOLOGY_FALLBACK: 'off' },
      telemetry: { track: (name, meta) => disabledEvents.push({ name, meta }) },
    }), null);
    assert.deepEqual(disabledEvents.map((event) => event.name), ['sandbox_topology_degraded']);
    assert.equal(disabledEvents[0].meta.fallback_enabled, false);
    assert.equal(disabledEvents[0].meta.fallback_applied, false);

    const malformed = path.join(tmp, 'malformed');
    fs.mkdirSync(malformed);
    fs.writeFileSync(path.join(malformed, '.git'), 'not a gitdir pointer\n');
    assert.equal(gitSandboxTopology(malformed, { env: {}, telemetry: { track() {} } }), null);

    const missing = path.join(tmp, 'missing');
    fs.mkdirSync(missing);
    fs.writeFileSync(path.join(missing, '.git'), 'gitdir: ../does-not-exist\n');
    assert.equal(gitSandboxTopology(missing, { env: {}, telemetry: { track() {} } }), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('gitSandboxTopology accepts a real local submodule and owns its external gitdir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-submodule-'));
  try {
    const source = path.join(tmp, 'source');
    const parent = path.join(tmp, 'parent');
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(parent, { recursive: true });
    git(source, ['init']);
    git(source, ['config', 'user.name', 'Memda Test']);
    git(source, ['config', 'user.email', 'memda-test@example.invalid']);
    fs.writeFileSync(path.join(source, 'README.md'), 'submodule fixture\n');
    git(source, ['add', 'README.md']);
    git(source, ['commit', '-m', 'fixture']);
    git(parent, ['init']);
    git(parent, ['config', 'user.name', 'Memda Test']);
    git(parent, ['config', 'user.email', 'memda-test@example.invalid']);
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'modules/child']);

    const root = path.join(parent, 'modules', 'child');
    const expectedGitDir = fs.realpathSync(path.join(parent, '.git', 'modules', 'modules', 'child'));
    const topology = gitSandboxTopology(root);
    assert.ok(topology, 'real submodule topology is recognized');
    assert.equal(topology.projectRoot, fs.realpathSync(root));
    assert.equal(topology.gitDir, expectedGitDir);
    assert.equal(topology.commonDir, expectedGitDir);
    assert.ok(shellWritableRoots(root).includes(expectedGitDir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gitSandboxTopology rejects a forged .git pointer instead of widening sandbox roots', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-forged-git-'));
  try {
    const root = path.join(tmp, 'project');
    const unrelated = path.join(tmp, 'unrelated-writable-directory');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(unrelated, { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${unrelated}\n`);

    assert.equal(gitSandboxTopology(root), null);
    assert.equal(shellWritableRoots(root).includes(fs.realpathSync(unrelated)), false);

    const fakeCommon = path.join(tmp, 'fake-common');
    const craftedGitDir = path.join(tmp, 'metadata', 'feature');
    fs.mkdirSync(path.join(fakeCommon, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(fakeCommon, 'refs'), { recursive: true });
    fs.mkdirSync(craftedGitDir, { recursive: true });
    fs.writeFileSync(path.join(craftedGitDir, 'HEAD'), 'ref: refs/heads/feature\n');
    fs.writeFileSync(path.join(craftedGitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
    fs.writeFileSync(path.join(craftedGitDir, 'commondir'), `${fakeCommon}\n`);
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${craftedGitDir}\n`);
    assert.equal(gitSandboxTopology(root), null, 'non-worktrees metadata layout is not a narrow fallback');
    assert.equal(shellWritableRoots(root).includes(fs.realpathSync(craftedGitDir)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gitSandboxTopology ignores forged commondir and rejects symlinked metadata', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-forged-common-'));
  try {
    const unrelated = path.join(tmp, 'unrelated-writable-directory');
    fs.mkdirSync(unrelated, { recursive: true });

    const forgedCommonRoot = path.join(tmp, 'forged-common-project');
    fs.mkdirSync(path.join(forgedCommonRoot, '.git'), { recursive: true });
    fs.writeFileSync(path.join(forgedCommonRoot, '.git', 'commondir'), unrelated + '\n');
    const topology = gitSandboxTopology(forgedCommonRoot);
    assert.ok(topology);
    assert.equal(topology.commonDir, fs.realpathSync(path.join(forgedCommonRoot, '.git')));
    assert.equal(shellWritableRoots(forgedCommonRoot).includes(fs.realpathSync(unrelated)), false);

    const symlinkRoot = path.join(tmp, 'symlink-project');
    fs.mkdirSync(symlinkRoot, { recursive: true });
    fs.symlinkSync(unrelated, path.join(symlinkRoot, '.git'));
    assert.equal(gitSandboxTopology(symlinkRoot), null);
    assert.equal(shellWritableRoots(symlinkRoot).includes(fs.realpathSync(unrelated)), false);

    const legitimatePointer = path.join(tmp, 'legitimate-pointer');
    const legitimateGitDir = path.join(unrelated, 'worktrees', 'legitimate');
    fs.mkdirSync(legitimateGitDir, { recursive: true });
    fs.writeFileSync(legitimatePointer, `gitdir: ${legitimateGitDir}\n`);
    const symlinkFileRoot = path.join(tmp, 'symlink-file-project');
    fs.mkdirSync(symlinkFileRoot, { recursive: true });
    fs.symlinkSync(legitimatePointer, path.join(symlinkFileRoot, '.git'));
    assert.equal(gitSandboxTopology(symlinkFileRoot), null);
    assert.equal(shellWritableRoots(symlinkFileRoot).includes(fs.realpathSync(legitimateGitDir)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('outsideRootRefusal explains the boundary', () => {
  const msg = outsideRootRefusal('/work/site-v2', '/work/site');
  assert.match(msg, /Refusing to write outside/i);
  assert.match(msg, /project root: \/work\/site/);
});

test('writeFile refuses a write outside the output root but allows in-tree (boundary enforcement)', async () => {
  const { executeLocalTool } = require('../tools/local-tools');
  const { verifyLocalWitness } = require('../lib/goal-local-witness');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ob-wf-'));
  try {
    fs.mkdirSync(path.join(tmp, 'site'), { recursive: true });
    const root = fs.realpathSync(path.join(tmp, 'site'));
    const goalProofContext = {
      goalId: 'goal-output-boundary',
      contractVersion: 1,
      objectiveHash: 'a'.repeat(64),
      attemptNo: 1,
      providerRunId: 'run-output-boundary',
    };
    const ctx = {
      confineWrites: true,
      projectRoot: root,
      cwd: root,
      goalProofContext,
      toolCallId: 'tool-output-boundary',
    };
    // In-tree write succeeds, even into a NEW subdir.
    const ok = await executeLocalTool('write_file', { file_path: path.join(root, 'assets', 'x.css'), content: 'body{}' }, ctx);
    assert.equal(ok.written, true);
    assert.ok(fs.existsSync(path.join(root, 'assets', 'x.css')));
    assert.equal(verifyLocalWitness(ok.localWitness, {
      context: { ...goalProofContext, toolCallId: ctx.toolCallId, projectRoot: root, path: 'assets/x.css' },
    }).ok, true);
    // A sibling clone (outside the root) is refused — by LOCATION, no matter the name.
    await assert.rejects(
      executeLocalTool('write_file', { file_path: path.join(tmp, 'site-v2-fixed-163227', 'index.html'), content: 'x' }, ctx),
      /outside (?:project|this session)/i,
    );
    assert.ok(!fs.existsSync(path.join(tmp, 'site-v2-fixed-163227')), 'no sibling dir created');
    // Even a plainly-named sibling (no variant suffix) is refused — the boundary is location.
    await assert.rejects(
      executeLocalTool('write_file', { file_path: path.join(tmp, 'site2', 'index.html'), content: 'x' }, ctx),
      /outside (?:project|this session)/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
