'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { SideGitSnapshotStore } = require('../coding/side-git-snapshot');
const {
  SnapshotService,
  BoundaryStore,
  listSessionBoundaries,
  revertSessionBoundary,
} = require('../coding/snapshot-service');

function fakeBrain() {
  const kv = new Map();
  return {
    kv,
    getKv: (key) => kv.get(key) || '',
    setKv: (key, value) => { kv.set(key, value); },
  };
}

function makeWorld() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wt-'));
  const work = path.join(base, 'project');
  const snapshots = path.join(base, 'snapshots');
  fs.mkdirSync(work, { recursive: true });
  return {
    base,
    work,
    store: new SideGitSnapshotStore({ snapshotsDir: snapshots, now: () => '2026-06-10T00:00:00.000Z' }),
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('captureWorktree records shell-style mutations and restoreWorktree restores exact bytes', () => {
  const world = makeWorld();
  try {
    fs.writeFileSync(path.join(world.work, 'app.js'), 'original-content\n');
    const snap = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b1' });
    assert.ok(snap.commit);
    assert.equal(snap.reused, false);

    // Mutations the per-file snapshot path never sees (e.g. run_shell sed)
    fs.writeFileSync(path.join(world.work, 'app.js'), 'MUTATED\n');
    fs.writeFileSync(path.join(world.work, 'created-later.js'), 'new file\n');

    world.store.restoreWorktree({ cwd: world.work, commit: snap.commit });
    assert.equal(fs.readFileSync(path.join(world.work, 'app.js'), 'utf8'), 'original-content\n');
    // untracked-in-snapshot files survive a rewind (deliberate: never delete unseen files)
    assert.ok(fs.existsSync(path.join(world.work, 'created-later.js')));
  } finally {
    world.cleanup();
  }
});

test('internal snapshot commits never execute inherited Git hooks', () => {
  const world = makeWorld();
  try {
    fs.writeFileSync(path.join(world.work, 'app.js'), 'original-content\n');
    const repo = world.store._repo(world.work);
    world.store._ensureRepo(repo);
    const hookDir = path.join(world.base, 'host-hooks');
    const marker = path.join(world.base, 'hook-ran');
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, 'pre-commit');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    fs.chmodSync(hook, 0o755);
    execFileSync('git', ['--git-dir', repo.gitDir, 'config', 'core.hooksPath', hookDir], { env: sanitizedGitEnv() });

    const snapshot = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b1' });

    assert.ok(snapshot.commit);
    assert.equal(fs.existsSync(marker), false, 'private snapshot commit must not execute host hooks');
  } finally {
    world.cleanup();
  }
});

test('captureWorktree debounces: unchanged worktree reuses the previous commit', () => {
  const world = makeWorld();
  try {
    fs.writeFileSync(path.join(world.work, 'a.txt'), 'a');
    const first = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b1' });
    const second = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b2' });
    assert.equal(second.reused, true);
    assert.equal(second.commit, first.commit);

    fs.writeFileSync(path.join(world.work, 'a.txt'), 'changed');
    const third = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b3' });
    assert.equal(third.reused, false);
    assert.notEqual(third.commit, first.commit);
  } finally {
    world.cleanup();
  }
});

test('captureWorktree seeds a Git worktree from its existing object store instead of rehashing the repository', () => {
  const world = makeWorld();
  try {
    execFileSync('git', ['init', world.work], { env: sanitizedGitEnv(), stdio: 'ignore' });
    fs.writeFileSync(path.join(world.work, 'tracked.txt'), 'tracked\n');
    execFileSync('git', ['-C', world.work, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'add', 'tracked.txt'], { env: sanitizedGitEnv(), stdio: 'ignore' });
    execFileSync('git', ['-C', world.work, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-m', 'initial'], { env: sanitizedGitEnv(), stdio: 'ignore' });
    const sourceHead = execFileSync('git', ['-C', world.work, 'rev-parse', 'HEAD'], { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();

    const snapshot = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b1' });
    const repo = world.store._repo(world.work);
    const alternates = fs.readFileSync(path.join(repo.gitDir, 'objects', 'info', 'alternates'), 'utf8').trim();

    assert.equal(snapshot.commit, sourceHead);
    assert.equal(snapshot.reused, true);
    assert.equal(path.basename(alternates), 'objects');
    assert.equal(fs.existsSync(path.join(alternates, sourceHead.slice(0, 2), sourceHead.slice(2))), true,
      'the seed commit is resolved from the source repository object store');
  } finally {
    world.cleanup();
  }
});

test('Git-backed snapshots stage only changed candidates instead of rescanning the whole worktree', () => {
  const world = makeWorld();
  try {
    execFileSync('git', ['init', world.work], { env: sanitizedGitEnv(), stdio: 'ignore' });
    // SHRINK_CORPUS: the assertions below only check WHICH git args were
    // called (not a full-tree `add -A .`) and that the two touched files show
    // up in the commit — any N>1 unchanged files proves the same "changed
    // candidates only" property as 120 did, just with far less setup cost.
    const cleanFileCount = 10;
    for (let i = 0; i < cleanFileCount; i++) fs.writeFileSync(path.join(world.work, `clean-${i}.txt`), `clean ${i}\n`);
    execFileSync('git', ['-C', world.work, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'add', '.'], { env: sanitizedGitEnv(), stdio: 'ignore' });
    execFileSync('git', ['-C', world.work, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-m', 'initial'], { env: sanitizedGitEnv(), stdio: 'ignore' });
    const baseline = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b1' });
    assert.equal(baseline.reused, true);

    fs.writeFileSync(path.join(world.work, 'clean-5.txt'), 'changed\n');
    fs.writeFileSync(path.join(world.work, 'new.txt'), 'new\n');
    const calls = [];
    const originalGit = world.store._git.bind(world.store);
    world.store._git = (repo, args, options) => {
      calls.push(args.slice());
      return originalGit(repo, args, options);
    };
    const changed = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b2' });
    assert.equal(changed.reused, false);
    assert.equal(calls.some((args) => args[0] === 'add' && args[1] === '-A' && args[2] === '.'), false,
      'Git-backed worktrees must not fall back to a full-tree git add');
    const listed = world.store._git(world.store._repo(world.work), ['show', '--pretty=', '--name-only', changed.commit]);
    assert.match(listed, /clean-5\.txt/);
    assert.match(listed, /new\.txt/);
  } finally {
    world.cleanup();
  }
});

test('captureWorktree seeds a nested Git project from the committed subtree with project-relative paths', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wt-nested-'));
  try {
    const repoRoot = path.join(base, 'repository');
    const project = path.join(repoRoot, 'packages', 'app');
    const snapshots = path.join(base, 'snapshots');
    fs.mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', repoRoot], { env: sanitizedGitEnv(), stdio: 'ignore' });
    fs.writeFileSync(path.join(repoRoot, 'root.txt'), 'outside project\n');
    fs.writeFileSync(path.join(project, 'app.js'), 'inside project\n');
    execFileSync('git', ['-C', repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'add', '.'], { env: sanitizedGitEnv(), stdio: 'ignore' });
    execFileSync('git', ['-C', repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-m', 'initial'], { env: sanitizedGitEnv(), stdio: 'ignore' });

    const store = new SideGitSnapshotStore({ snapshotsDir: snapshots });
    const snapshot = store.captureWorktree({ cwd: project, sessionId: 'nested', boundaryId: 'b1' });
    const listed = store._git(store._repo(project), ['ls-tree', '-r', '--name-only', snapshot.commit]);
    assert.equal(snapshot.reused, true);
    assert.match(listed, /^app\.js$/m);
    assert.doesNotMatch(listed, /root\.txt|packages\/app/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('captureTurnDiff returns a bounded structured diff for edits and shell-created files', () => {
  const world = makeWorld();
  try {
    fs.writeFileSync(path.join(world.work, 'a.txt'), 'before\n');
    const baseline = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b1' });
    fs.writeFileSync(path.join(world.work, 'a.txt'), 'after\n');
    fs.writeFileSync(path.join(world.work, 'created.txt'), 'new\n');
    // This direct primitive test validates the structured patch. Leave enough
    // watchdog headroom for heavily contended CI/macOS filesystems; the
    // SnapshotService integration below separately exercises its 100ms budget
    // and coarse fallback contract.
    const timeoutMs = 15_000;
    const captured = world.store.captureTurnDiff({ cwd: world.work, fromCommit: baseline.commit, timeoutMs });
    const { summarizeUnifiedDiff } = require('../coding/turn-diff');
    const summary = summarizeUnifiedDiff(captured.patch);
    assert.deepEqual(summary.filePaths, ['a.txt', 'created.txt']);
    assert.equal(summary.totalAdditions, 2);
    assert.equal(summary.totalDeletions, 1);
    assert.ok(captured.elapsedMs <= timeoutMs);
  } finally {
    world.cleanup();
  }
});

test('captureWorktree skips node_modules, gitignored paths, and >2MB files', () => {
  const world = makeWorld();
  try {
    fs.writeFileSync(path.join(world.work, '.gitignore'), 'secret.env\n');
    fs.writeFileSync(path.join(world.work, 'secret.env'), 'TOKEN=x');
    fs.mkdirSync(path.join(world.work, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(world.work, 'node_modules', 'pkg', 'index.js'), 'x');
    fs.writeFileSync(path.join(world.work, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 1));
    fs.writeFileSync(path.join(world.work, 'kept.js'), 'kept');

    const snap = world.store.captureWorktree({ cwd: world.work, sessionId: 's1', boundaryId: 'b1' });
    const listed = world.store._git(world.store._repo(world.work), ['ls-tree', '-r', '--name-only', snap.commit]);
    assert.match(listed, /kept\.js/);
    assert.doesNotMatch(listed, /node_modules/);
    assert.doesNotMatch(listed, /secret\.env/);
    assert.doesNotMatch(listed, /big\.bin/);
  } finally {
    world.cleanup();
  }
});

test('SnapshotService persists boundaries and revertToBoundary restores via the worktree commit', async () => {
  const world = makeWorld();
  try {
    const brain = fakeBrain();
    const service = new SnapshotService({
      cwd: world.work,
      sideGitSnapshot: world.store,
      boundaryStore: new BoundaryStore({ brain }),
      worktreeSnapshots: true,
    });

    fs.writeFileSync(path.join(world.work, 'main.py'), 'v1\n');
    const boundary = await service.captureStepStart({ sessionId: 'sess-1', messageId: 'm1' });

    fs.writeFileSync(path.join(world.work, 'main.py'), 'v2-broken\n');
    fs.writeFileSync(path.join(world.work, 'created-by-shell.txt'), 'remove on rewind\n');
    // Keep this integration test focused on persistence and rewind. The
    // bounded git diff and its coarse path lookup have dedicated coverage;
    // inject their known result here so host scheduling cannot change the
    // expected finish payload.
    const originalCaptureTurnDiff = world.store.captureTurnDiff;
    const originalListChangedPaths = world.store.listChangedPaths;
    world.store.captureTurnDiff = () => ({
      patch: [
        'diff --git a/created-by-shell.txt b/created-by-shell.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/created-by-shell.txt',
        '@@ -0,0 +1 @@',
        '+remove on rewind',
        'diff --git a/main.py b/main.py',
        '--- a/main.py',
        '+++ b/main.py',
        '@@ -1 +1 @@',
        '-v1',
        '+v2-broken',
        '',
      ].join('\n'),
      elapsedMs: 1,
      excludedPaths: [],
    });
    world.store.listChangedPaths = async () => ['created-by-shell.txt', 'main.py'];
    const finish = await service.captureStepFinish({ sessionId: 'sess-1', messageId: 'm1' });
    world.store.captureTurnDiff = originalCaptureTurnDiff;
    world.store.listChangedPaths = originalListChangedPaths;
    assert.deepEqual(finish.turnDiff.filePaths, ['created-by-shell.txt', 'main.py']);
    assert.equal(typeof finish.turnDiff.coarse, 'boolean');
    const reverted = await service.revertToBoundary(boundary.boundaryId);
    assert.ok(reverted.worktree.commit);
    assert.equal(fs.readFileSync(path.join(world.work, 'main.py'), 'utf8'), 'v1\n');
    assert.equal(fs.existsSync(path.join(world.work, 'created-by-shell.txt')), false);

    // Persisted: a FRESH process (new store instances) can list and rewind
    const listed = await listSessionBoundaries('sess-1', { brain });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].boundaryId, boundary.boundaryId);
    assert.ok(listed[0].worktree.commit);
    assert.deepEqual(listed[0].capturedFiles, ['created-by-shell.txt', 'main.py']);

    fs.writeFileSync(path.join(world.work, 'main.py'), 'v3-broken-again\n');
    const result = await revertSessionBoundary({
      sessionId: 'sess-1',
      boundaryId: boundary.boundaryId,
      brain,
      sideGitSnapshot: world.store,
    });
    assert.ok(result.worktree.commit);
    assert.equal(fs.readFileSync(path.join(world.work, 'main.py'), 'utf8'), 'v1\n');
  } finally {
    world.cleanup();
  }
});

test('bounded diff and coarse path timeouts make rewind fail before changing the worktree', async () => {
  const world = makeWorld();
  try {
    const service = new SnapshotService({
      cwd: world.work,
      sideGitSnapshot: world.store,
      boundaryStore: new BoundaryStore({ brain: fakeBrain() }),
      worktreeSnapshots: true,
    });
    fs.writeFileSync(path.join(world.work, 'main.js'), 'before\n');
    const boundary = await service.captureStepStart({ sessionId: 'coarse', messageId: 'turn-1' });
    fs.writeFileSync(path.join(world.work, 'main.js'), 'after\n');
    fs.writeFileSync(path.join(world.work, 'created.js'), 'created\n');
    const originalCapture = world.store.captureTurnDiff;
    world.store.captureTurnDiff = () => {
      const error = new Error('turn diff timed out');
      error.code = 'TURN_DIFF_TIMEOUT';
      throw error;
    };
    // Both bounded diff collection and its coarse path lookup can time out
    // under load. Model that condition deterministically, then let rewind
    // perform its own required path enumeration before mutating the worktree.
    const originalListChangedPaths = world.store.listChangedPaths;
    world.store.listChangedPaths = async () => {
      throw new Error('coarse path lookup timed out');
    };

    const finish = await service.captureStepFinish({ sessionId: 'coarse', messageId: 'turn-1' });
    world.store.captureTurnDiff = originalCapture;
    world.store.listChangedPaths = originalListChangedPaths;
    assert.equal(finish.turnDiff.coarse, true);
    assert.deepEqual(finish.turnDiff.filePaths, []);

    await assert.rejects(service.revertToBoundary(boundary.boundaryId), /Cannot safely rewind uncaptured worktree additions: created\.js/);
    assert.equal(fs.readFileSync(path.join(world.work, 'main.js'), 'utf8'), 'after\n');
    assert.equal(fs.existsSync(path.join(world.work, 'created.js')), true);
  } finally {
    world.cleanup();
  }
});

test('coarse rewind never deletes a pre-existing large file excluded from the boundary', async () => {
  const world = makeWorld();
  try {
    const service = new SnapshotService({
      cwd: world.work,
      sideGitSnapshot: world.store,
      boundaryStore: new BoundaryStore({ brain: fakeBrain() }),
      worktreeSnapshots: true,
    });
    const largePath = path.join(world.work, 'pre-existing-large.bin');
    fs.writeFileSync(largePath, Buffer.alloc(3 * 1024 * 1024, 7));
    const boundary = await service.captureStepStart({ sessionId: 'coarse-large', messageId: 'turn-1' });
    assert.deepEqual(boundary.worktree.excludedPaths, ['pre-existing-large.bin']);
    fs.writeFileSync(path.join(world.work, 'created.js'), 'created\n');
    const originalCapture = world.store.captureTurnDiff;
    world.store.captureTurnDiff = () => {
      const error = new Error('turn diff timed out');
      error.code = 'TURN_DIFF_TIMEOUT';
      throw error;
    };
    // Same fix as the sibling coarse-fallback test above: stub the real
    // listChangedPaths git call instead of relying on its hardcoded timeout
    // racing host scheduling.
    const originalListChangedPaths = world.store.listChangedPaths;
    world.store.listChangedPaths = async () => ['created.js'];

    const finish = await service.captureStepFinish({ sessionId: 'coarse-large', messageId: 'turn-1' });
    world.store.captureTurnDiff = originalCapture;
    world.store.listChangedPaths = originalListChangedPaths;
    assert.deepEqual(finish.turnDiff.filePaths, ['created.js']);
    await service.revertToBoundary(boundary.boundaryId);
    assert.equal(fs.existsSync(largePath), true);
    assert.equal(fs.statSync(largePath).size, 3 * 1024 * 1024);
    assert.equal(fs.existsSync(path.join(world.work, 'created.js')), false);
  } finally {
    world.cleanup();
  }
});

test('BoundaryStore caps persisted boundaries per session', async () => {
  const brain = fakeBrain();
  const store = new BoundaryStore({ brain });
  for (let i = 0; i < 60; i++) {
    await store.save({ sessionId: 's', boundaryId: `b${i}`, cwd: '/tmp', timestamp: String(i) });
  }
  const list = await store.list('s');
  assert.equal(list.length, 50);
  assert.equal(list[0].boundaryId, 'b10', 'oldest entries dropped');
  assert.equal(list[49].boundaryId, 'b59');
});

test('worktree snapshots default OFF so embedded constructions stay cheap', async () => {
  const world = makeWorld();
  try {
    const service = new SnapshotService({ cwd: world.work, sideGitSnapshot: world.store });
    fs.writeFileSync(path.join(world.work, 'x.txt'), 'x');
    const boundary = await service.captureStepStart({ sessionId: 's', messageId: 'm' });
    assert.equal(boundary.worktree, null);
  } finally {
    world.cleanup();
  }
});
