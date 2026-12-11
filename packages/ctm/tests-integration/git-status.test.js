'use strict';
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { getGitStatus, _clearCache } = require('../lib/git-status');
const { parseStatusPorcelainV2 } = require('../lib/git-status-v2')(() => Promise.resolve(''));

// CRITICAL: every git invocation must use a scrubbed env so a
// leaked ambient GIT_DIR can't redirect this file's git init/config/commit onto the
// real repo. See tools/git-test-env.js.
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');

// A `git` shim on PATH that records each argv (one line) and execs the real git,
// so a test can assert what a read-only wrapper really spawned.
function installGitArgvShim(t, tmpPrefix) {
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  const log = path.join(dir, 'argv.log');
  // Record in plain sh (tab-separated, one line per call, emitted as ONE write so concurrent calls never interleave): a `node -e` recorder costs a process
  // start per git call, which under host load exceeds the wrapper's own 3 s timeout and kills the
  // call before it is recorded.
  fs.writeFileSync(path.join(dir, 'git'),
    '#!/bin/sh\nl=; for a in "$@"; do l="$l$a\t"; done\nprintf \'%s\\n\' "$l" >> "' + log + '"\nexec "' + realGit + '" "$@"\n',
    { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = dir + path.delimiter + savedPath;
  t.after(() => { process.env.PATH = savedPath; fs.rmSync(dir, { recursive: true, force: true }); });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/\t$/, '').split('\t')) : []);
}

const _dirs = [];
function mkRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-git-'));
  _dirs.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'user.email', 'ctm@test'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'user.name', 'CTM Test'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'init.defaultBranch', 'main'], { cwd: d, env: sanitizedGitEnv() });
  return d;
}
function gitSync(d, args) { return execFileSync('git', args, { cwd: d, stdio: 'pipe', env: sanitizedGitEnv() }).toString().trim(); }

afterEach(() => { _clearCache(); for (const d of _dirs) fs.rmSync(d, { recursive: true, force: true }); _dirs.length = 0; });

describe('git-status.getGitStatus', () => {
  test('returns null for non-path', async () => {
    assert.strictEqual(await getGitStatus(null), null);
    assert.strictEqual(await getGitStatus(''), null);
  });

  test('non-git dir returns empty branch', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-nongit-'));
    _dirs.push(d);
    const r = await getGitStatus(d);
    assert.ok(r);
    assert.strictEqual(r.branch, '');
  });

  test('empty repo (no commits yet) → empty branch/diff', async () => {
    const d = mkRepo();
    const r = await getGitStatus(d);
    // With no commits, HEAD is unborn — branch query returns 'HEAD' or fails.
    assert.ok(r);
    assert.ok(r.ahead === 0 || typeof r.ahead === 'number');
  });

  test('detects branch + parent (main)', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\n');
    gitSync(d, ['checkout', '-b', 'main']);
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'init']);
    gitSync(d, ['checkout', '-q', '-b', 'feature/foo']);
    fs.writeFileSync(path.join(d, 'b.txt'), 'two\n');
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'feat 1']);
    fs.writeFileSync(path.join(d, 'c.txt'), 'three\n');
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'feat 2']);

    const r = await getGitStatus(d);
    assert.strictEqual(r.branch, 'feature/foo');
    assert.strictEqual(r.parent, 'main');
    assert.strictEqual(r.ahead, 2);
    assert.strictEqual(r.behind, 0);
  });

  test('reports behind when parent has newer commits', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\n');
    gitSync(d, ['checkout', '-b', 'main']);
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'init']);
    gitSync(d, ['checkout', '-q', '-b', 'feature/x']);
    gitSync(d, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(d, 'new.txt'), 'main ahead\n');
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'main 2']);
    gitSync(d, ['checkout', '-q', 'feature/x']);

    const r = await getGitStatus(d);
    assert.strictEqual(r.branch, 'feature/x');
    assert.strictEqual(r.parent, 'main');
    assert.strictEqual(r.ahead, 0);
    assert.strictEqual(r.behind, 1);
  });

  test('reads worktreeConfig for parent override', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\n');
    gitSync(d, ['checkout', '-b', 'main']);
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'init']);
    gitSync(d, ['checkout', '-q', '-b', 'develop']);
    fs.writeFileSync(path.join(d, 'd.txt'), 'develop\n');
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'dev 1']);
    gitSync(d, ['checkout', '-q', '-b', 'feat']);
    fs.writeFileSync(path.join(d, 'f.txt'), 'feat\n');
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'feat 1']);

    fs.mkdirSync(path.join(d, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(d, '.claude', 'worktrees.json'),
      JSON.stringify({ worktrees: { feat: { parent: 'develop' } } })
    );

    const r = await getGitStatus(d, { force: true });
    assert.strictEqual(r.branch, 'feat');
    assert.strictEqual(r.parent, 'develop');
    assert.strictEqual(r.ahead, 1); // feat is 1 commit ahead of develop
  });

  test('counts diff lines in working tree', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo\nthree\n');
    gitSync(d, ['checkout', '-b', 'main']);
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'init']);
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo\nmodified\nfour\n'); // +2 -1
    const r = await getGitStatus(d, { force: true });
    assert.ok(r.diffLines.added >= 1);
    assert.ok(r.diffLines.removed >= 1);
  });

  test('cache hit returns same object', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\n');
    gitSync(d, ['checkout', '-b', 'main']);
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'init']);
    const r1 = await getGitStatus(d);
    const r2 = await getGitStatus(d);
    assert.strictEqual(r1, r2);
  });

  test('force: true bypasses cache', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\n');
    gitSync(d, ['checkout', '-b', 'main']);
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'init']);
    const r1 = await getGitStatus(d);
    const r2 = await getGitStatus(d, { force: true });
    assert.notStrictEqual(r1, r2);
    assert.strictEqual(r1.branch, r2.branch); // but same values
  });

  test('every spawned git argv starts with --no-optional-locks (diff --numstat HEAD included)', async (t) => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\n');
    gitSync(d, ['checkout', '-b', 'main']);
    gitSync(d, ['add', '.']);
    gitSync(d, ['commit', '-q', '-m', 'init']);
    const readArgv = installGitArgvShim(t, 'ctm-gs-shim-');
    await getGitStatus(d, { force: true });
    const argvs = readArgv();
    assert.ok(argvs.some((a) => a.includes('diff') && a.includes('--numstat')), JSON.stringify(argvs));
    for (const a of argvs) assert.equal(a[0], '--no-optional-locks', JSON.stringify(a));
  });
});

test('porcelain v2 parser preserves branch identity and consumes rename origins verbatim', () => {
  const parsed = parseStatusPorcelainV2([
    '# branch.oid abcdef0123456789',
    '# branch.head topic/space name',
    '2 R. N... 100644 100644 100644 abcdef abcdef R100 renamed path',
    '1 origin that resembles a record',
    'u UU N... 100644 100644 100644 100644 abcdef abcdef abcdef conflicted path',
  ].join('\0') + '\0');

  assert.equal(parsed.checkout.kind, 'branch');
  assert.equal(parsed.checkout.branch, 'topic/space name');
  assert.equal(parsed.checkout.oid, 'abcdef0123456789');
  assert.equal(parsed.changed, 2);
  assert.equal(parsed.conflicts, 1);
  assert.equal(parsed.entries[0].path, 'renamed path');
  assert.equal(parsed.entries[0].origPath, '1 origin that resembles a record');
});

// The '? ' untracked branch, its 200-path cap, and wtSig stability.
// These are the unit tests assigned to this file.
test('porcelain v2 parser counts and lists untracked (? ) records without touching tracked counts', () => {
  const parsed = parseStatusPorcelainV2(
    '# branch.oid x\0# branch.head main\0' +
    '1 .M N... 100644 100644 100644 a a t.txt\0? n1.txt\0? d/n2.txt\0'
  );
  assert.equal(parsed.changed, 1, 'the single tracked record is the only "changed" file');
  assert.equal(parsed.untracked, 2);
  assert.deepEqual(parsed.untrackedPaths, ['n1.txt', 'd/n2.txt']);
  assert.equal(parsed.entries.length, 1, 'untracked paths must not become tracked entries');
  assert.equal(parsed.staged, 0);
  assert.equal(parsed.unstaged, 1);
});

test('porcelain v2 parser counts every ? record but caps untrackedPaths at 200', () => {
  const parsed = parseStatusPorcelainV2(
    Array.from({ length: 250 }, (_, i) => `? f${i}.txt`).join('\0') + '\0'
  );
  assert.equal(parsed.untracked, 250, 'the COUNT is unbounded — the card must stay truthy');
  assert.equal(parsed.untrackedPaths.length, 200, 'the path LIST is capped at 200 (MAX_UNTRACKED_DIFF_FILES)');
  assert.equal(parsed.untrackedPaths[0], 'f0.txt');
  assert.equal(parsed.untrackedPaths[199], 'f199.txt');
});

test('wtSig ignores # branch.* header records but changes when a ? record is added', () => {
  const base = '# branch.oid a\0# branch.head main\0? z.txt\0';
  const headerOnlyDiff = '# branch.oid b\0# branch.head other\0? z.txt\0';
  const oneMoreRecord = '# branch.oid a\0# branch.head main\0? z.txt\0? y.txt\0';
  assert.equal(
    parseStatusPorcelainV2(base).wtSig,
    parseStatusPorcelainV2(headerOnlyDiff).wtSig,
    'a branch/detached or branch.oid change alone is not a working-tree signal'
  );
  assert.notEqual(
    parseStatusPorcelainV2(base).wtSig,
    parseStatusPorcelainV2(oneMoreRecord).wtSig,
    'adding an untracked record must move wtSig — this is what the workTree refresh compares'
  );
});

test('porcelain v2 parser distinguishes detached and explicit unborn checkouts', () => {
  const detached = parseStatusPorcelainV2('# branch.oid deadbeef\0# branch.head (detached)\0');
  assert.deepEqual(detached.checkout, { kind: 'detached', ref: null, branch: null, oid: 'deadbeef' });

  const unborn = parseStatusPorcelainV2('# branch.oid (initial)\0# branch.head main\0');
  assert.deepEqual(unborn.checkout, { kind: 'unborn', ref: 'refs/heads/main', branch: 'main', oid: null });
  assert.equal(parseStatusPorcelainV2('# branch.ab +0 -0\0').checkout, null);
});

// Cleanup consumes the observer's installed summary; opening its preview must not
// start Git, even on a cold or failed observation. Process spies live in this tier.
test('cleanup presentation reads cached workspace facts without spawning or refreshing', (t) => {
  const cp = require('node:child_process');
  const forbidden = () => { throw new Error('unexpected metadata work'); };
  const spawn = t.mock.method(cp, 'spawn', forbidden);
  const exec = t.mock.method(cp, 'execFile', forbidden);
  const { createCleanupPresentation } = require('../lib/session-cleanup-presentation');
  const { projectSessionWorkspaceTracking } = require('../lib/session-workspace-projection');
  const { present } = require('../public/js/session-workspace-tracking');
  const workspaceKey = 'example';
  const workspaceIncarnation = 'v2:11:22';
  const tracking = { sessionEpoch: 1, selectionVersion: 1, selection: {
    workspaceKey, workspaceIncarnation, path: '/tmp/example', phase: 'observed',
  } };
  const git = { workspaceKey, workspaceIncarnation, state: 'known', freshness: 'fresh',
    checkout: { kind: 'branch', branch: 'feature/example', ref: 'refs/heads/feature/example' },
    tracked: { state: 'known', dirtyPaths: 3 },
    integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 2, rawAhead: 4 },
  };
  const runtime = { snapshot: () => tracking, gitSnapshot: () => git, landingView: () => null,
    refresh: t.mock.fn(forbidden), probeLanding: t.mock.fn(forbidden),
  };
  const read = createCleanupPresentation({ workspaceRuntime: runtime,
    projectTracking: projectSessionWorkspaceTracking, presentTracking: present,
    normalizeAgentType: value => value, detectAgentType: () => null,
    getOwnerMachine: () => ({ id: 'owner', name: 'Example box' }),
  });
  assert.strictEqual(read({ id: 'example', agentType: 'codex' }).workspace.trackedDirtyPaths, 3);
  for (const method of [spawn, exec, runtime.refresh, runtime.probeLanding]) assert.strictEqual(method.mock.callCount(), 0);
});
