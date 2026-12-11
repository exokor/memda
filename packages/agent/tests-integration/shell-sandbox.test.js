'use strict';

// OS sandbox for the coding agent's run_shell (MEMDA_SHELL_SANDBOX). Wraps the shell
// spawn with macOS Seatbelt (sandbox-exec) / Linux bubblewrap so an unlisted command
// runs CONTAINED (writes bounded to the workspace; read/exec/network allowed) instead
// of being headless-denied. These are the pure builder/detection helpers; the real
// containment is exercised in the gated tests at the bottom (bubblewrap on Linux, whose
// /dev/null mount points must not survive the run, and Seatbelt on macOS).

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const {
  detectBackend,
  sandboxAvailable,
  buildSeatbeltProfile,
  defaultWritableRoots,
  effectiveWritableRoots,
  resolveSandboxFilesystemPolicy,
  wrapShellArgv,
  acquireSandboxArgv,
  releaseSandboxArgv,
  runReleasing,
} = require('../coding/shell-sandbox');
const { classifySandboxDenial, executeLocalTool } = require('../tools/local-tools');
const outputBoundary = require('../coding/output-boundary');
const telemetry = require('../telemetry');
const shellSandboxModule = require('../coding/shell-sandbox');
const { cloneWorld } = require('../tests/helpers/coding-world');

function hermeticGitEnv() {
  return {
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
}

test('detectBackend: darwin -> seatbelt when sandbox-exec present, else null', () => {
  assert.equal(detectBackend({ platform: 'darwin', hasBin: () => true }), 'seatbelt');
  assert.equal(detectBackend({ platform: 'darwin', hasBin: () => false }), null);
});

test('detectBackend: linux -> bubblewrap when bwrap present, else null', () => {
  assert.equal(detectBackend({ platform: 'linux', hasBin: (b) => b === 'bwrap' }), 'bubblewrap');
  assert.equal(detectBackend({ platform: 'linux', hasBin: () => false }), null);
});

test('detectBackend: other platforms -> null', () => {
  assert.equal(detectBackend({ platform: 'win32', hasBin: () => true }), null);
});

test('sandboxAvailable mirrors detectBackend', () => {
  assert.equal(sandboxAvailable({ platform: 'darwin', hasBin: () => true }), true);
  assert.equal(sandboxAvailable({ platform: 'linux', hasBin: () => false }), false);
});

test('default writable roots include both macOS temporary namespaces', () => {
  const roots = effectiveWritableRoots('/work/project', defaultWritableRoots('/work/project'), { topology: null });
  assert.ok(roots.includes('/tmp'));
  if (fs.existsSync('/private/tmp')) assert.ok(roots.includes(fs.realpathSync('/tmp')));
  assert.ok(roots.includes(path.resolve(os.tmpdir())));
});

test('buildSeatbeltProfile: allow-default, deny writes, allow writes only under the writable roots', () => {
  const p = buildSeatbeltProfile({ writableRoots: ['/work/proj', '/tmp/x'] });
  assert.match(p, /\(version 1\)/);
  assert.match(p, /\(allow default\)/);          // reads/exec/network allowed
  assert.match(p, /\(deny file-write\*\)/);        // writes denied by default
  assert.match(p, /\(subpath "\/work\/proj"\)/);   // ...except under each writable root
  assert.match(p, /\(subpath "\/tmp\/x"\)/);
});

test('buildSeatbeltProfile: escapes quotes/backslashes in paths (no profile injection)', () => {
  const p = buildSeatbeltProfile({ writableRoots: ['/weird/a"b\\c'] });
  // the literal quote/backslash must be escaped so the profile stays well-formed
  assert.match(p, /a\\"b\\\\c/);
});

test('buildSeatbeltProfile: git hooks and config denies follow metadata write allows', () => {
  const p = buildSeatbeltProfile({
    writableRoots: ['/repo/.git'],
    protectedPaths: ['/repo/.git/hooks', '/repo/.git/config'],
  });
  const allow = p.indexOf('(allow file-write* (subpath "/repo/.git"))');
  const denyHooks = p.indexOf('(deny file-write* (subpath "/repo/.git/hooks"))');
  const denyConfig = p.indexOf('(deny file-write* (literal "/repo/.git/config"))');
  assert.ok(allow >= 0 && denyHooks > allow && denyConfig > allow, 'last-match denies protect escalation paths');
});

test('bubblewrap overlays missing protected Git paths without creating host files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-bwrap-missing-'));
  try {
    const root = path.join(tmp, 'worktree');
    const common = path.join(tmp, '.git');
    const gitDir = path.join(common, 'worktrees', 'feature');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(path.join(common, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(common, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature\n');
    fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const realGitDir = fs.realpathSync(gitDir);
    const realCommon = fs.realpathSync(common);
    const argv = wrapShellArgv({
      command: 'git status', cwd: root, writableRoots: [root],
      platform: 'linux', hasBin: (bin) => bin === 'bwrap', telemetry: { track() {} },
    });
    const lastWritableBind = argv.reduce((last, value, index) => value === '--bind' ? index : last, -1);
    for (const hooks of [path.join(realGitDir, 'hooks'), path.join(realCommon, 'hooks')]) {
      const tmpfsIndex = argv.findIndex((value, i) => value === '--tmpfs' && argv[i + 1] === hooks);
      const readonlyIndex = argv.findIndex((value, i) => value === '--remount-ro' && argv[i + 1] === hooks);
      assert.ok(tmpfsIndex > lastWritableBind, 'protective tmpfs overlays the writable Git-root bind');
      assert.ok(readonlyIndex > tmpfsIndex, 'tmpfs is remounted read-only after creation');
      assert.ok(!fs.existsSync(hooks), 'argv construction never creates host hook directories');
    }
    for (const file of [
      path.join(realGitDir, 'config'), path.join(realCommon, 'config'), path.join(realGitDir, 'config.worktree'),
    ]) {
      const overlayIndex = argv.findIndex((value, i) => value === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === file);
      assert.ok(overlayIndex > lastWritableBind, 'read-only file overlay follows the writable Git-root bind');
      assert.ok(!fs.existsSync(file), 'argv construction never creates host config files');
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// Mirrors the producer contract in coding/shell-sandbox.js wrapShellArgv: the reapable
// mount-point paths ride on the argv as a NON-enumerable, frozen `placeholders` property.
function sandboxArgvWithPlaceholders(paths) {
  const argv = ['bwrap'];
  Object.defineProperty(argv, 'placeholders', { value: Object.freeze([...paths]), enumerable: false });
  return argv;
}

test('bubblewrap argv records protected-anchor placeholders without changing the argv shape', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-placeholders-'));
  try {
    const root = path.join(tmp, 'repo');
    const gitDir = path.join(root, '.git');
    fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(gitDir, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(gitDir, 'config'), '[core]\n');
    // A 0-byte commondir is exactly what a killed bubblewrap run leaves behind (git
    // never reads an empty one), so it must be reapable even though it exists.
    fs.writeFileSync(path.join(gitDir, 'commondir'), '');
    const realGitDir = fs.realpathSync(gitDir);

    const argv = wrapShellArgv({
      command: 'git status', cwd: root, writableRoots: [root],
      platform: 'linux', hasBin: (bin) => bin === 'bwrap', telemetry: { track() {} },
    });
    assert.equal(argv[0], 'bwrap');
    const placeholders = argv.placeholders;
    assert.ok(Array.isArray(placeholders), 'placeholders list is exposed on the argv');
    assert.ok(Object.isFrozen(placeholders), 'the list is frozen');
    assert.ok(placeholders.includes(path.join(realGitDir, 'commondir')), 'existing 0-byte commondir is a placeholder');
    assert.ok(placeholders.includes(path.join(realGitDir, 'gitdir')), 'absent gitdir is a placeholder');
    assert.ok(placeholders.includes(path.join(realGitDir, 'config.worktree')), 'absent config.worktree is a placeholder');
    assert.ok(!placeholders.includes(path.join(realGitDir, 'config')), 'a real config file is never a placeholder');
    assert.ok(!placeholders.includes(path.join(realGitDir, 'hooks')), 'the hooks tmpfs overlay is not a placeholder');

    // Non-enumerable: existing assert.deepEqual(argv, [...]) / Object.keys assertions and
    // callers that spread the argv keep seeing a plain array.
    assert.equal(argv.propertyIsEnumerable('placeholders'), false);
    assert.ok(!Object.keys(argv).includes('placeholders'));
    assert.deepEqual(argv, [...argv]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('releaseSandboxArgv reaps only empty leftovers, refcounted, and never throws', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-release-'));
  try {
    const empty = path.join(tmp, 'commondir');
    const content = path.join(tmp, 'config');
    const missing = path.join(tmp, 'gitdir');
    fs.writeFileSync(empty, '');
    fs.writeFileSync(content, 'x');
    const argv = sandboxArgvWithPlaceholders([empty, content, missing]);

    assert.equal(acquireSandboxArgv(argv), argv, 'acquire returns its input');
    acquireSandboxArgv(argv);
    releaseSandboxArgv(argv);
    assert.ok(fs.existsSync(empty), 'one in-flight holder keeps the mount point');
    releaseSandboxArgv(argv);
    assert.ok(!fs.existsSync(empty), 'last release removes the 0-byte placeholder');
    assert.ok(fs.existsSync(content), 'a file with real content is never removed');
    assert.equal(fs.readFileSync(content, 'utf8'), 'x');
    assert.doesNotThrow(() => releaseSandboxArgv(argv), 'a missing placeholder path is safe');

    // null-safety on both sides of the pair.
    assert.equal(acquireSandboxArgv(null), null);
    assert.equal(acquireSandboxArgv(undefined), undefined);
    assert.equal(releaseSandboxArgv(null), null);
    assert.equal(releaseSandboxArgv(undefined), undefined);

    // runReleasing keeps the placeholder for the duration of fn, including on rejection.
    const throwPath = path.join(tmp, 'config.worktree');
    fs.writeFileSync(throwPath, '');
    const argv2 = sandboxArgvWithPlaceholders([throwPath]);
    let presentDuringFn = null;
    await runReleasing(argv2, async () => { presentDuringFn = fs.existsSync(throwPath); });
    assert.equal(presentDuringFn, true, 'placeholder is still mounted while fn runs');
    assert.equal(fs.existsSync(throwPath), false, 'placeholder is released after fn resolves');

    fs.writeFileSync(throwPath, '');
    const argv3 = sandboxArgvWithPlaceholders([throwPath]);
    await assert.rejects(() => runReleasing(argv3, async () => { throw new Error('boom'); }), /boom/);
    assert.equal(fs.existsSync(throwPath), false, 'placeholder is released when fn rejects');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('wrapShellArgv: seatbelt argv wraps /bin/bash -c with the profile', () => {
  const argv = wrapShellArgv({ command: 'sips --help', cwd: '/work/proj', platform: 'darwin', hasBin: () => true });
  assert.equal(argv[0], 'sandbox-exec');
  assert.equal(argv[1], '-p');
  assert.match(argv[2], /\(deny file-write\*\)/);
  assert.deepEqual(argv.slice(3), ['/bin/bash', '-c', 'sips --help']);
  // the cwd is a writable root in the embedded profile
  assert.match(argv[2], /\(subpath "\/work\/proj"\)/);
});

test('wrapShellArgv: bubblewrap argv binds the cwd rw, shares net, runs bash -c', () => {
  const argv = wrapShellArgv({ command: 'echo hi', cwd: '/work/proj', platform: 'linux', hasBin: (b) => b === 'bwrap' });
  assert.equal(argv[0], 'bwrap');
  assert.ok(argv.includes('--share-net'), 'network allowed');
  // cwd bound read-write
  const i = argv.indexOf('--bind');
  assert.ok(i >= 0 && argv[i + 1] === '/work/proj' && argv[i + 2] === '/work/proj');
  assert.deepEqual(argv.slice(-3), ['/bin/bash', '-c', 'echo hi']);
});

test('wrapShellArgv: linked-worktree metadata is writable except hooks and config', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-git-'));
  try {
    const root = path.join(tmp, 'worktree');
    const common = path.join(tmp, '.git');
    const gitDir = path.join(common, 'worktrees', 'feature');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(common, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(common, 'refs'), { recursive: true });
    fs.mkdirSync(path.join(common, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(common, 'config'), '[core]\n');
    fs.writeFileSync(path.join(gitDir, 'config'), '[core]\n');
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature\n');
    fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const realGitDir = fs.realpathSync(gitDir);
    const realCommon = fs.realpathSync(common);

    const seatbelt = wrapShellArgv({ command: 'git status', cwd: root, writableRoots: [root], platform: 'darwin', hasBin: () => true });
    assert.match(seatbelt[2], new RegExp(`subpath "${realGitDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.match(seatbelt[2], new RegExp(`subpath "${realCommon.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.match(seatbelt[2], /deny file-write\*.*hooks/);
    assert.match(seatbelt[2], /deny file-write\*.*config/);

    const bwrap = wrapShellArgv({ command: 'git status', cwd: root, writableRoots: [root], platform: 'linux', hasBin: (b) => b === 'bwrap' });
    assert.ok(bwrap.some((value, i) => value === '--bind' && bwrap[i + 1] === realGitDir));
    assert.ok(bwrap.some((value, i) => value === '--bind' && bwrap[i + 1] === realCommon));
    assert.ok(bwrap.some((value, i) => value === '--ro-bind' && bwrap[i + 1] === path.join(realCommon, 'hooks')));
    assert.ok(bwrap.some((value, i) => value === '--ro-bind' && bwrap[i + 1] === path.join(realCommon, 'config')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('effectiveWritableRoots keeps degraded worktree access narrow and leaves caller input unchanged', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-degraded-'));
  try {
    const root = path.join(tmp, 'feature');
    const common = path.join(tmp, 'repo.git');
    const gitDir = path.join(common, 'worktrees', 'feature');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(common, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(common, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');

    const requested = [root];
    const roots = effectiveWritableRoots(root, requested, { env: {}, telemetry: { track() {} } });
    assert.deepEqual(requested, [root], 'deriving effective roots does not mutate caller policy');
    assert.ok(roots.includes(fs.realpathSync(gitDir)), 'per-worktree index metadata remains writable');
    assert.ok(!roots.includes(fs.realpathSync(common)), 'unvalidated shared objects/refs root stays read-only');

    const argv = wrapShellArgv({
      command: 'git status',
      cwd: root,
      writableRoots: [root],
      platform: 'darwin',
      hasBin: () => true,
      env: {},
      telemetry: { track() {} },
    });
    assert.match(argv[2], new RegExp(`subpath "${fs.realpathSync(gitDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.doesNotMatch(argv[2], new RegExp(`subpath "${fs.realpathSync(common).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    for (const anchor of ['gitdir', 'commondir', 'config.worktree']) {
      assert.match(argv[2], new RegExp(`deny file-write\\*.*${anchor.replace('.', '\\.')}`));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('one resolved sandbox policy emits one degraded topology event when reused by argv builder', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-policy-event-'));
  const tracked = [];
  try {
    const root = path.join(tmp, 'feature');
    const common = path.join(tmp, 'repo.git');
    const gitDir = path.join(common, 'worktrees', 'feature');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.join(common, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(common, 'refs'), { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const telemetry = { track: (name) => tracked.push(name) };
    const policy = resolveSandboxFilesystemPolicy(root, [root], { env: {}, telemetry });
    wrapShellArgv({
      command: 'git status', cwd: root, platform: 'darwin', hasBin: () => true,
      sandboxPolicy: policy, env: {}, telemetry,
    });
    assert.deepEqual(tracked, ['sandbox_topology_degraded']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('executeLocalTool resolves one root-scoped policy for a command cwd below the project root', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-subdir-policy-'));
  const originalResolve = shellSandboxModule.resolveSandboxFilesystemPolicy;
  const originalShellRoots = outputBoundary.shellWritableRoots;
  const originalTrack = telemetry.track;
  const policyCalls = [];
  const legacyRootCalls = [];
  const tracked = [];
  try {
    const root = path.join(tmp, 'project');
    const subdir = path.join(root, 'src');
    const common = path.join(tmp, 'repo.git');
    const gitDir = path.join(common, 'worktrees', 'feature');
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(path.join(common, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(common, 'refs'), { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');

    shellSandboxModule.resolveSandboxFilesystemPolicy = (policyRoot, roots, options) => {
      const policy = originalResolve(policyRoot, roots, options);
      policyCalls.push({ policyRoot: fs.realpathSync(policyRoot), policy });
      return policy;
    };
    outputBoundary.shellWritableRoots = (...args) => {
      legacyRootCalls.push(args);
      return originalShellRoots(...args);
    };
    telemetry.track = (name) => tracked.push(name);

    const hook = path.join(gitDir, 'hooks', 'post-commit');
    const command = process.platform === 'darwin' && sandboxAvailable()
      ? `mkdir -p '${path.dirname(hook)}' && touch '${hook}'`
      : 'pwd';
    await executeLocalTool('run_shell', { command, cwd: subdir }, {
      confineWrites: true,
      projectRoot: root,
      cwd: root,
    });

    assert.equal(legacyRootCalls.length, 0, 'dispatcher does not pre-resolve a second topology');
    assert.equal(policyCalls.length, 1, 'run_shell resolves exactly one sandbox policy');
    assert.equal(policyCalls[0].policyRoot, fs.realpathSync(root), 'policy is rooted at outputRoot, not command cwd');
    assert.ok(policyCalls[0].policy.protectedPaths.includes(path.join(fs.realpathSync(gitDir), 'hooks')));
    assert.deepEqual(tracked, ['sandbox_topology_degraded']);
    if (process.platform === 'darwin' && sandboxAvailable()) {
      assert.ok(!fs.existsSync(hook), 'subdirectory command cannot create a Git hook through the metadata write root');
    }
  } finally {
    shellSandboxModule.resolveSandboxFilesystemPolicy = originalResolve;
    outputBoundary.shellWritableRoots = originalShellRoots;
    telemetry.track = originalTrack;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wrapShellArgv: returns null when no sandbox backend is available', () => {
  assert.equal(wrapShellArgv({ command: 'echo hi', cwd: '/x', platform: 'darwin', hasBin: () => false }), null);
  assert.equal(wrapShellArgv({ command: 'echo hi', cwd: '/x', platform: 'win32', hasBin: () => true }), null);
});

test('classifySandboxDenial identifies an outside write and explains the actual sandbox', () => {
  const denial = classifySandboxDenial({
    stderr: "fatal: Unable to create '/outside/repo/index.lock': Operation not permitted",
    backend: 'seatbelt',
    writableRoots: ['/work/repo', '/tmp'],
  });
  assert.equal(denial.backend, 'seatbelt');
  assert.equal(denial.blocked_path, '/outside/repo/index.lock');
  assert.match(denial.message, /blocked by Memda's write sandbox \(seatbelt\), not the OS or file permissions/);
  assert.deepEqual(denial.approval_options.map((option) => option.action), [
    'retry_unsandboxed',
    'add_writable_root',
  ]);
  assert.equal(classifySandboxDenial({
    stderr: "touch: /work/repo/.git/hooks/x: Operation not permitted",
    backend: 'seatbelt',
    writableRoots: ['/work/repo'],
  }), null, 'protected paths inside a writable root never offer an unsandboxed escape');
});

// Gated real containment: prove bubblewrap's /dev/null mount points for absent git anchors
// do not survive the run. Before the fix, ONE sandboxed command left 0-byte
// .git/commondir + .git/gitdir + .git/config.worktree on the host and every later git
// command in that repo died with "failed to read .git/commondir", which made
// coding-orchestrator.getGitChangedFiles() return an empty deliverable set.
test('REAL bubblewrap containment: no 0-byte .git placeholders survive and git still works', async (t) => {
  if (process.platform !== 'linux' || detectBackend() !== 'bubblewrap' || !sandboxAvailable()) {
    t.skip('linux+bubblewrap-only: asserts bubblewrap mount-point cleanup on the host');
    return;
  }
  const world = cloneWorld();
  const gitDir = path.join(world.dir, '.git');
  try {
    const argv = wrapShellArgv({
      command: 'touch made.txt',
      cwd: world.dir,
      writableRoots: [world.dir],
      platform: 'linux',
      telemetry: { track() {} },
    });
    await runReleasing(argv, async () => {
      execFileSync(argv[0], argv.slice(1), { cwd: world.dir, stdio: 'pipe' });
    });

    assert.ok(fs.existsSync(path.join(world.dir, 'made.txt')), 'sandboxed command ran inside the workspace');
    for (const anchor of ['commondir', 'gitdir', 'config.worktree']) {
      assert.ok(
        !fs.existsSync(path.join(gitDir, anchor)),
        `.git/${anchor} mount-point placeholder was reaped on release`,
      );
    }
    const status = execFileSync('git', ['-C', world.dir, 'status', '--porcelain'], {
      encoding: 'utf8',
      env: sanitizedGitEnv(),
    });
    assert.match(status, /made\.txt/, 'git status still reads the repository after the sandboxed run');
  } finally { world.cleanup(); }
});

// Gated real containment: prove Seatbelt actually bounds writes to the workspace.
test('REAL Seatbelt containment: write inside cwd succeeds, write to $HOME is blocked', (t) => {
  if (process.platform !== 'darwin' || !sandboxAvailable()) {
    t.skip('darwin-only: asserts macOS Seatbelt (sandbox-exec) behaviour');
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-'));
  // Under the hermetic test env, HOME/os.homedir() is a
  // FAKE $HOME nested under the run's tmpRoot -- and buildSeatbeltProfile always
  // allows os.tmpdir() as a writable root (coding/shell-sandbox.js), so a fake $HOME
  // living inside tmpdir is never actually outside the sandbox's writable set. Use
  // the preserved REAL home (tools/lib-test-env.js) so this test still proves an
  // escape OUTSIDE the workspace is blocked, not just outside `work`.
  // The explicit fixture environment may preserve a "real home" that is still
  // nested under the run tmp root. Ask the OS account database for the actual
  // home so the escape target is provably outside defaultWritableRoots().
  const realHome = os.userInfo().homedir;
  const escape = path.join(realHome, `memda-sandbox-escape-${Date.now()}`);
  try {
    // inside the workspace: allowed
    const okArgv = wrapShellArgv({ command: `touch ${work}/ok.txt`, cwd: work });
    execFileSync(okArgv[0], okArgv.slice(1), { stdio: 'ignore' });
    assert.ok(fs.existsSync(path.join(work, 'ok.txt')), 'write inside cwd succeeded');

    // outside the workspace ($HOME): denied → command exits non-zero, file not created
    const badArgv = wrapShellArgv({ command: `touch ${escape}`, cwd: work });
    let threw = false;
    try { execFileSync(badArgv[0], badArgv.slice(1), { stdio: 'ignore' }); }
    catch { threw = true; }
    assert.ok(threw, 'write outside the workspace was blocked by the sandbox');
    assert.ok(!fs.existsSync(escape), 'escape file was NOT created');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    try { fs.rmSync(escape, { force: true }); } catch {}
  }
});

test('REAL Seatbelt rejects two-stage victim-worktree backlink pivot', (t) => {
  if (process.platform !== 'darwin' || !sandboxAvailable()) {
    t.skip('darwin-only: asserts macOS Seatbelt (sandbox-exec) behaviour');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-victim-pivot-'));
  const repo = path.join(tmp, 'victim-repo');
  const victim = path.join(tmp, 'victim-worktree');
  const attacker = path.join(tmp, 'attacker');
  const gitEnv = hermeticGitEnv();
  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(attacker, { recursive: true });
    execFileSync('git', ['init', '-q', repo], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Memda Test'], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'memda-test@example.invalid'], { env: sanitizedGitEnv(gitEnv) });
    fs.writeFileSync(path.join(repo, 'file.txt'), 'base\n');
    execFileSync('git', ['-C', repo, 'add', 'file.txt'], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'victim', victim], { env: sanitizedGitEnv(gitEnv) });
    const pointer = fs.readFileSync(path.join(victim, '.git'), 'utf8').match(/^gitdir:\s*(.+)\s*$/i);
    const victimGitDir = fs.realpathSync(pointer[1]);
    const victimCommon = fs.realpathSync(path.join(victimGitDir, '..', '..'));
    fs.writeFileSync(path.join(attacker, '.git'), `gitdir: ${victimGitDir}\n`);
    const originalBacklink = fs.readFileSync(path.join(victimGitDir, 'gitdir'), 'utf8');

    const argv = wrapShellArgv({
      command: `printf '%s\\n' '${path.join(attacker, '.git')}' > '${path.join(victimGitDir, 'gitdir')}'`,
      cwd: attacker,
      writableRoots: [attacker],
      telemetry: { track() {} },
    });
    assert.throws(() => execFileSync(argv[0], argv.slice(1), { cwd: attacker, stdio: 'pipe', env: gitEnv }));
    assert.equal(fs.readFileSync(path.join(victimGitDir, 'gitdir'), 'utf8'), originalBacklink);
    const policy = resolveSandboxFilesystemPolicy(attacker, [attacker], { telemetry: { track() {} } });
    assert.equal(policy.topology, null, 'stage two still cannot validate the victim metadata');
    assert.ok(!policy.writableRoots.includes(victimGitDir));
    assert.ok(!policy.writableRoots.includes(victimCommon));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('REAL Seatbelt linked worktree: add/commit/checkout/merge succeed while hooks and config stay protected', (t) => {
  if (process.platform !== 'darwin' || !sandboxAvailable()) {
    t.skip('darwin-only: asserts macOS Seatbelt (sandbox-exec) behaviour');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbx-worktree-'));
  const repo = path.join(tmp, 'repo');
  const worktree = path.join(tmp, 'feature');
  const gitEnv = hermeticGitEnv();
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Memda Test'], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'memda-test@example.invalid'], { env: sanitizedGitEnv(gitEnv) });
    fs.writeFileSync(path.join(repo, 'file.txt'), 'base\n');
    execFileSync('git', ['-C', repo, 'add', 'file.txt'], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'], { env: sanitizedGitEnv(gitEnv) });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'feature', worktree], { env: sanitizedGitEnv(gitEnv) });

    const commitArgv = wrapShellArgv({
      command: [
        'printf "feature\\n" >> file.txt',
        'git add file.txt',
        'git commit -q -m feature',
        'git checkout -q -b integration',
        'printf "integration\\n" > integration.txt',
        'git add integration.txt',
        'git commit -q -m integration',
        'git checkout -q feature',
        'git merge -q --no-edit integration',
      ].join(' && '),
      cwd: worktree,
      writableRoots: [worktree, os.tmpdir()],
    });
    execFileSync(commitArgv[0], commitArgv.slice(1), { cwd: worktree, stdio: 'pipe', env: gitEnv });
    assert.equal(execFileSync('git', ['-C', worktree, 'log', '-1', '--format=%s'], { encoding: 'utf8', env: sanitizedGitEnv(gitEnv) }).trim(), 'integration');
    assert.ok(fs.existsSync(path.join(worktree, 'integration.txt')), 'merged branch content is checked out');

    for (const command of [
      'touch "$(git rev-parse --git-common-dir)/hooks/post-commit"',
      'git config memda.sandbox-escape true',
    ]) {
      const argv = wrapShellArgv({ command, cwd: worktree, writableRoots: [worktree, os.tmpdir()] });
      assert.throws(() => execFileSync(argv[0], argv.slice(1), { cwd: worktree, stdio: 'pipe', env: gitEnv }));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
