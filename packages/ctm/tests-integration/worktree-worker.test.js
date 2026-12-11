'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const gitUtils = require('../git-utils');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');
const createWorktreeGitObservation = require('../lib/worktree-git-observation');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor } = require('../../../tools/wait-for');

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-worker-'));
  roots.push(root);
  const git = (args) => execFileSync('git', ['-C', root, ...args], { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'one\n');
  git(['add', 'tracked.txt']);
  git(['commit', '-q', '-m', 'initial']);
  return { root, git };
}

function unbornRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-unborn-'));
  roots.push(root);
  const git = (args) => execFileSync('git', ['-C', root, ...args], { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'unborn-topic']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  return { root, git };
}

function addSlowCheckoutFile(root, git, seconds = '0.5') {
  git(['config', 'filter.ctm-slow.smudge', `sh -c "sleep ${seconds}; cat"`]);
  git(['config', 'filter.ctm-slow.clean', 'cat']);
  fs.writeFileSync(path.join(root, '.gitattributes'), '*.slow filter=ctm-slow\n');
  fs.writeFileSync(path.join(root, 'checkout.slow'), 'slow checkout\n');
  git(['add', '.gitattributes', 'checkout.slow']);
  git(['commit', '-q', '-m', 'add slow checkout']);
}

test('bounded worktree mapper never exceeds the configured probe limit', async () => {
  let active = 0;
  let peak = 0;
  const values = Array.from({ length: 250 }, (_, index) => index);
  const output = await gitUtils._mapWorktreesBounded(values, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active -= 1;
    return value * 2;
  }, { concurrency: 4 });
  assert.equal(peak, 4);
  assert.deepEqual(output, values.map(value => value * 2));
});

test('worker returns bounded reference inventory with match kinds', async () => {
  const { root } = repo();
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'worker-link.html'), '<h1>link</h1>');
  const client = createWorktreeWorkerClient();
  try {
    const result = await client.request('resolveFileReference', { cwd: root, requestedPath: 'docs/worker-link.html' });
    assert.equal(result.complete, true);
    assert.ok(result.candidates.some(row => row.path === 'docs/worker-link.html' && row.matchKind === 'exact'));
  } finally { await client.close(); }
});

test('absolute reference authorizes its owning worktree beyond the maxRoots cut', async () => {
  const { root, git } = repo();
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-abs-'));
  roots.push(extra);
  const linked = [];
  for (let i = 0; i < 4; i += 1) {
    const dir = path.join(extra, `wt${i}`);
    git(['worktree', 'add', '-q', '-b', `abs-${i}`, dir]);
    linked.push(dir);
  }
  const nested = path.join(root, 'nested-wt');
  git(['worktree', 'add', '-q', '-b', 'abs-nested', nested]);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const real = (p) => fs.realpathSync(p);
  const client = createWorktreeWorkerClient();
  try {
    const main = await client.request('resolveFileReference', {
      cwd: linked[0], requestedPath: path.join(root, 'docs', 'x.html'), maxRoots: 2,
    });
    assert.equal(main.complete, true);
    assert.deepEqual(main.authorizedScopes.map(real), [real(root)]);

    const outside = await client.request('resolveFileReference', {
      cwd: linked[0], requestedPath: path.join(os.tmpdir(), 'ctm-not-a-worktree-xyz', 'x.html'), maxRoots: 2,
    });
    assert.deepEqual(outside.authorizedScopes, []);
    assert.deepEqual(outside.searchedScopes, []);

    const inNested = await client.request('resolveFileReference', {
      cwd: linked[0], requestedPath: path.join(nested, 'tracked.txt'), maxRoots: 2,
    });
    assert.deepEqual(inNested.authorizedScopes.map(real), [real(nested)]);

    const relative = await client.request('resolveFileReference', {
      cwd: linked[0], requestedPath: 'tracked.txt', maxRoots: 2,
    });
    assert.ok(relative.candidates.some(row => row.path === 'tracked.txt' && row.matchKind === 'exact'));
  } finally { await client.close(); }
});

test('dedicated worker handles inventory and review probes off main', async () => {
  const { root } = repo();
  const client = createWorktreeWorkerClient();
  try {
    const inventory = await client.request('listRichWorktrees', { cwd: root });
    assert.equal(inventory.worktrees.length, 1);
    assert.equal(inventory.worktrees[0].branch, 'main');
    assert.ok(inventory.metrics.peakGitProbes <= 4);

    const branch = await client.request('resolveMainBranch', { cwd: root });
    assert.equal(branch.mainBranch, 'main');
    const review = await client.request('getDefaultReviewBase', { cwd: root });
    assert.equal(review.reviewBase.mainBranch, 'main');
    const diff = await client.request('getDefaultDiffStat', { cwd: root });
    assert.deepEqual(diff.diffStat.files, []);

    const resolved = await client.request('resolveRef', { cwd: root, ref: 'HEAD' });
    assert.match(resolved.sha, /^[0-9a-f]{40}$/);
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(root, 'untracked.txt'), 'private untracked content\n');
    const comparison = await client.request('bestOfDiff', { cwd: root, ref: resolved.sha });
    assert.match(comparison.diff, /\+two/);
    assert.match(comparison.diff, /new untracked file \(content omitted until added\)/);
    assert.doesNotMatch(comparison.diff, /private untracked content/);
    assert.ok(comparison.files.some(file => file.path === 'tracked.txt'));
    assert.ok(comparison.files.some(file => file.path === 'untracked.txt' && file.untracked === true));

    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'proposal.html'), '<h1>proposal</h1>');
    fs.writeFileSync(path.join(root, 'docs', 'proposal.md'), '# proposal\n');
    const html = await client.request('findHtmlInWorktrees', { cwd: root, relPath: 'docs/proposal.html' });
    assert.equal(fs.realpathSync(html.found), fs.realpathSync(path.join(root, 'docs', 'proposal.html')));
    const documents = await client.request('listReviewDocuments', { cwd: root });
    assert.ok(documents.documents.some(row => row.path === 'docs/proposal.md'));
    assert.ok(documents.total >= 2, 'markdown and tracked text files are both reviewable');
  } finally {
    await client.close();
  }
});

test('observeWorktree returns pinned Git evidence and never treats a missing base as clean', async () => {
  const { root, git } = repo();
  git(['checkout', '-q', '-b', 'feature/observation']);
  fs.writeFileSync(path.join(root, 'feature.txt'), 'feature\n');
  git(['add', 'feature.txt']);
  git(['commit', '-q', '-m', 'feature']);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'dirty\n');
  const client = createWorktreeWorkerClient();
  try {
    const result = await client.request('observeWorktree', {
      cwd: root,
      integrationBaseRef: 'does-not-exist',
    });
    const observation = result.observation;
    assert.equal(observation.checkout.kind, 'branch');
    assert.equal(observation.checkout.branch, 'feature/observation');
    assert.match(observation.checkout.oid, /^[0-9a-f]{40}$/);
    assert.equal(observation.tracked.dirtyPaths, 1);
    assert.equal(observation.untracked.state, 'not-requested');
    assert.equal(observation.integration.state, 'unavailable');
    assert.equal(observation.integration.rawAhead, null);
    assert.match(observation.workspace.key, /\0/);
    // the durable incarnation is reboot-stable (`v2:<gitDir inode>:<root inode>`); the
    // full device/inode tuple stays observation-local as `filesystemFence`.
    const [gitDirInode, rootInode] = String(observation.workspace.incarnation).replace(/^v2:/, '').split(':');
    assert.match(observation.workspace.incarnation, /^v2:\d+:\d+$/);
    assert.equal(gitDirInode, String(fs.statSync(observation.workspace.gitDir).ino));
    assert.equal(rootInode, String(fs.statSync(observation.workspace.root).ino));
    assert.equal(observation.workspace.filesystemFence,
      `${fs.statSync(observation.workspace.gitDir).dev}:${gitDirInode}:${fs.statSync(observation.workspace.root).dev}:${rootInode}`);
    assert.equal(observation.workspace.linkedWorktreeVerified, true);
  } finally {
    await client.close();
  }
});

test('observeWorktree reports real detached and unborn checkout states', async () => {
  const detached = repo();
  detached.git(['checkout', '--detach', '-q', 'HEAD']);
  const unborn = unbornRepo();
  const client = createWorktreeWorkerClient();
  try {
    const detachedResult = await client.request('observeWorktree', { cwd: detached.root, integrationBaseRef: 'main' });
    assert.equal(detachedResult.observation.checkout.kind, 'detached');
    assert.equal(detachedResult.observation.checkout.branch, null);
    assert.match(detachedResult.observation.checkout.oid, /^[0-9a-f]{40}$/);

    const unbornResult = await client.request('observeWorktree', { cwd: unborn.root, integrationBaseRef: 'main' });
    assert.deepEqual(unbornResult.observation.checkout, {
      kind: 'unborn', ref: 'refs/heads/unborn-topic', branch: 'unborn-topic', oid: null,
    });
    assert.equal(unbornResult.observation.integration.state, 'unknown');
  } finally {
    await client.close();
  }
});

// Runtime merge-tree isolation (the landing `.merge_file_*` leak): git's external
// merge driver writes its %O/%A/%B inputs as RELATIVE `.merge_file_*` names in git's cwd and
// unlinks them only on a normal exit. Both CTM-runtime merge-tree call sites therefore run in the
// landing queue's scratch cwd (lib/landing/git.js `openMergeTreeScratch`). These fixtures pin the
// observable half of that: the driver still RUNS (mergeEffect is computed as before), its cwd is
// outside every worktree, and nothing is left in a repo root.
function mergeFilesIn(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith('.merge_file_')).sort();
  } catch (error) {
    return [`<unreadable: ${error.code}>`];
  }
}

function assertDriverRanOutside(cwdLog, dirs) {
  const seen = fs.readFileSync(cwdLog, 'utf8').split('\n').filter(Boolean);
  assert.ok(seen.length > 0, 'the merge driver should have run');
  for (const dir of dirs) {
    const real = fs.realpathSync(dir);
    for (const cwd of seen) {
      assert.ok(!(cwd === real || cwd.startsWith(`${real}${path.sep}`)), `the driver ran inside ${real}: ${cwd}`);
    }
  }
}

// A repo whose `ledger.json` is routed to a custom driver, with BOTH `main` and the
// `feature/observation` branch editing it -- the only shape that makes git fork the driver
// (`ledger.json merge=ledger`, driver registered repo-locally, identical to the landing fixture).
function driverRepo(endBranch) {
  const driverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-driver-bin-'));
  roots.push(driverDir);
  const cwdLog = path.join(driverDir, 'driver-cwd.txt');
  const driver = path.join(driverDir, 'driver.js');
  fs.writeFileSync(driver, [
    "'use strict';",
    "const fs = require('node:fs');",
    `fs.appendFileSync(${JSON.stringify(cwdLog)}, process.cwd() + '\\n');`,
    "fs.writeFileSync(process.argv[3], '{\"a\":1,\"b\":2,\"c\":3}\\n');",
    '',
  ].join('\n'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-driver-repo-'));
  roots.push(root);
  const git = (args) => execFileSync('git', ['-C', root, ...args], { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'merge.ledger.name', 'ledger (test)']);
  git(['config', 'merge.ledger.driver', `node "${driver}" %O %A %B`]);
  fs.writeFileSync(path.join(root, '.gitattributes'), 'ledger.json merge=ledger\n');
  fs.writeFileSync(path.join(root, 'ledger.json'), '{"a":1}\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'base']);
  git(['checkout', '-q', '-b', 'feature/observation']);
  fs.writeFileSync(path.join(root, 'ledger.json'), '{"a":1,"b":2}\n');
  git(['commit', '-qam', 'feature edits ledger']);
  git(['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(root, 'ledger.json'), '{"a":1,"c":3}\n');
  git(['commit', '-qam', 'main edits ledger']);
  git(['checkout', '-q', endBranch]);
  return { root, git, cwdLog };
}

test('observeWorktree runs its merge-tree in a scratch cwd and still reports the driver merge effect', async () => {
  const { root, cwdLog } = driverRepo('feature/observation');
  const client = createWorktreeWorkerClient();
  try {
    const result = await client.request('observeWorktree', { cwd: root, integrationBaseRef: 'main' });
    const observation = result.observation;
    assert.equal(observation.checkout.branch, 'feature/observation');
    // The driver really ran: its composed content differs from `main`'s version of the file.
    assert.equal(observation.integration.mergeEffect, 'changes');
    assert.equal(observation.integration.rawAhead, 1);
    assertDriverRanOutside(cwdLog, [root]);
    assert.deepEqual(mergeFilesIn(root), []);
  } finally {
    await client.close();
  }
});

test('worktree divergence runs its merge-tree in a scratch cwd and still reports the driver merge effect', async () => {
  const { root, cwdLog } = driverRepo('main');
  const linked = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-divergent-')), 'wt');
  roots.push(path.dirname(linked));
  execFileSync('git', ['-C', root, 'worktree', 'add', '-q', linked, 'feature/observation'], { env: sanitizedGitEnv(), encoding: 'utf8' });
  const status = await gitUtils.richWorktreeStatusForPath(linked, { mainBranch: 'main' });
  assert.equal(status.branch, 'feature/observation');
  assert.equal(status.mergeEffect, 'changes');
  assert.equal(status.netContentDiffers, true);
  assertDriverRanOutside(cwdLog, [root, linked]);
  assert.deepEqual(mergeFilesIn(linked), []);
  assert.deepEqual(mergeFilesIn(root), []);
});

test('observation rejects a stale checkout snapshot from the actual injected runner module', async () => {
  const { root } = repo();
  const oidA = 'a'.repeat(40);
  const oidB = 'b'.repeat(40);
  const baseOid = 'c'.repeat(40);
  const fakeGit = async (_cwd, args) => {
    const key = args.join(' ');
    if (key.includes('--show-toplevel')) return `${root}\n`;
    if (key.includes('--absolute-git-dir')) return `${path.join(root, '.git')}\n`;
    if (key.includes('--git-common-dir')) return '.git\n';
    if (key.includes('status --porcelain=v2')) return `# branch.oid ${oidA}\0# branch.head main\0`;
    if (key.includes('rev-list --left-right --count')) {
      // the checkout moves mid-collection. A real write to HEAD's ref file is what the
      // stat-key re-read must notice (there is no second `status` any more).
      fs.writeFileSync(path.join(root, '.git', 'refs', 'heads', 'main'), `${oidB}\n`);
      return '0\t1\n';
    }
    if (key.includes('rev-list --count --cherry-mark')) return '0\t1\t0\n';
    if (key.includes('merge-tree')) return `${'d'.repeat(40)}\n`;
    if (key.includes('^{tree}')) return `${'e'.repeat(40)}\n`;
    if (key.includes('rev-parse --verify --quiet main^{commit}')) return `${baseOid}\n`;
    throw new Error(`unexpected argv: ${key}`);
  };
  const observer = createWorktreeGitObservation({
    git: fakeGit,
    gitStrict: fakeGit,
    parseStatusPorcelainV2: gitUtils.parseStatusPorcelainV2,
    resolveMainBranch: async () => 'main',
  });
  await assert.rejects(observer.observeWorktree(root, 'main'), error => error.code === 'GIT_OBSERVATION_STALE');
});

test('observation rejects when the pinned integration base ref moves before publication', async () => {
  const { root } = repo();
  const oid = 'a'.repeat(40);
  const firstBase = 'c'.repeat(40);
  const movedBase = 'd'.repeat(40);
  const trunkRef = path.join(root, '.git', 'refs', 'heads', 'trunk');
  fs.writeFileSync(trunkRef, `${firstBase}\n`);
  const fakeGit = async (_cwd, args) => {
    const key = args.join(' ');
    if (key.includes('--show-toplevel')) return `${root}\n`;
    if (key.includes('--absolute-git-dir')) return `${path.join(root, '.git')}\n`;
    if (key.includes('--git-common-dir')) return '.git\n';
    if (key.includes('status --porcelain=v2')) return `# branch.oid ${oid}\0# branch.head main\0`;
    if (key.includes('rev-list --left-right --count')) {
      // the pinned base moves mid-collection; the stat-key re-read must notice the write.
      fs.writeFileSync(trunkRef, `${movedBase}\n`);
      return '0\t1\n';
    }
    if (key.includes('rev-list --count --cherry-mark')) return '0\t1\t0\n';
    if (key.includes('merge-tree')) return `${'e'.repeat(40)}\n`;
    if (key.includes('^{tree}')) return `${'f'.repeat(40)}\n`;
    if (key.includes('rev-parse --verify --quiet trunk^{commit}')) {
      fakeGit.baseChecks += 1;
      return `${firstBase}\n`;
    }
    throw new Error(`unexpected argv: ${key}`);
  };
  fakeGit.baseChecks = 0;
  const observer = createWorktreeGitObservation({
    git: fakeGit,
    gitStrict: fakeGit,
    parseStatusPorcelainV2: gitUtils.parseStatusPorcelainV2,
    resolveMainBranch: async () => 'main',
  });
  await assert.rejects(observer.observeWorktree(root, 'trunk'), error => error.code === 'GIT_OBSERVATION_STALE');
  assert.equal(fakeGit.baseChecks, 1, 'the base is pinned once; the stat key, not a second rev-parse, proves it did not move');
});

test('dedicated worker owns mutating worktree commands, progress, and cancellation', async () => {
  const { root, git } = repo();
  addSlowCheckoutFile(root, git);
  const client = createWorktreeWorkerClient();
  const controller = new AbortController();
  const progress = [];
  try {
    await assert.rejects(client.request('createWorktree', {
      cwd: root,
      name: 'cancel-in-worker',
    }, {
      signal: controller.signal,
      onProgress: (event) => {
        progress.push(event);
        if (event.stage === 'git_worktree_add' && event.type === 'start') {
          setTimeout(() => controller.abort(), 25);
        }
      },
    }), error => {
      assert.equal(error.code, 'WORKTREE_CREATE_CANCELLED');
      assert.equal(error.stage, 'git_worktree_add');
      return true;
    });
    assert.ok(progress.some(event => event.stage === 'git_worktree_add'));
    assert.equal(fs.existsSync(path.join(root, '.claude', 'worktrees', 'cancel-in-worker')), false);

    const created = await client.request('createWorktree', { cwd: root, name: 'created-in-worker' });
    assert.equal(created.branch, 'created-in-worker');
    const removed = await client.request('removeWorktree', {
      cwd: root,
      worktreePath: created.path,
      deleteBranch: true,
    });
    assert.equal(removed.removed, true);

    await waitFor(() => client.getStatus().active === '', { label: 'worktree worker reports no active op after removeWorktree' });
    assert.equal(client.getStatus().active, '');
  } finally {
    await client.close();
  }
});

test('sync-all accepts one immutable inventory snapshot instead of rescanning', async () => {
  gitUtils._resetGitProbeMetrics();
  const result = await gitUtils.syncAllWorktrees('/definitely/not/a/repository', 'merge', {
    worktrees: Object.freeze([
      Object.freeze({ path: '/not/main', branch: 'main', head: 'main-head', isMain: true, state: 'primary' }),
      Object.freeze({ path: '/not/feature', branch: 'feature', head: 'feature-head', isMain: false, state: 'behind', behind: 1 }),
    ]),
    activeSyncTargets: [{ path: '/not/feature', expectedHead: 'stale-head', sessionId: 'session-1' }],
  });
  assert.equal(result.total, 1);
  assert.equal(result.results[0].headUnavailable, true);
  assert.equal(result.results[0].code, 'WORKTREE_HEAD_UNAVAILABLE');
  assert.equal(result.inventorySource, 'provided');
  assert.equal(gitUtils._getGitProbeMetrics().inventoryReads, 0);
});

test('sync re-reads live HEAD instead of trusting the supplied inventory snapshot', async () => {
  const { root, git } = repo();
  const created = await gitUtils.createWorktree(root, 'stale-snapshot');
  const snapshot = (await gitUtils.listWorktrees(root)).find(row => row.branch === 'stale-snapshot');
  assert.ok(snapshot?.head);

  fs.writeFileSync(path.join(created.path, 'tracked.txt'), 'changed after inventory\n');
  execFileSync('git', ['-C', created.path, 'add', 'tracked.txt'], { env: sanitizedGitEnv() });
  execFileSync('git', ['-C', created.path, 'commit', '-q', '-m', 'advance after inventory'], { env: sanitizedGitEnv() });
  const liveHead = execFileSync('git', ['-C', created.path, 'rev-parse', 'HEAD'], { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();

  const result = await gitUtils.syncWorktree(root, 'stale-snapshot', 'merge', {
    repoRoot: root,
    worktreeSnapshot: snapshot,
    expectedHead: snapshot.head,
  });
  assert.equal(result.stale, true);
  assert.equal(result.expectedHead, snapshot.head);
  assert.equal(result.beforeHead, liveHead);
});

test('server dispatches every worktree Git command to the worker and cwd resolution never blocks main', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const cwdSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'worktree-cwd.js'), 'utf8');
  const reviewsSource = fs.readFileSync(path.join(__dirname, '..', 'api-reviews.js'), 'utf8');
  const syncOne = source.slice(source.indexOf('function apiSyncWorktree('), source.indexOf('function apiSyncAllWorktrees('));
  const syncAll = source.slice(source.indexOf('function apiSyncAllWorktrees('), source.indexOf('function apiPruneWorktrees('));
  for (const body of [syncOne, syncAll]) {
    assert.match(body, /_runWorktreeWorkerOp\(/);
    assert.doesNotMatch(body, /gitUtilsWorktree\.(?:listRichWorktrees|syncWorktree|syncAllWorktrees)\(/);
  }
  assert.match(syncAll, /worktrees,/);
  assert.equal((syncAll.match(/_invalidateWorktreeCaches\(/g) || []).length, 1);
  assert.match(syncAll, /e\.statusCode \|\| 500/);
  assert.doesNotMatch(source, /gitUtilsWorktree\.(?:git|getBranch|listWorktrees|listRichWorktrees|richWorktreeStatusForPath|createWorktree|mergeWorktreePreCheck|mergeWorktree|finishWorktree|removeWorktree|deleteBranch|getUnmergedCommitList|pruneGhosts|recoverWorktree|pushAndCreatePR|syncWorktree|syncAllWorktrees)\s*\(/);
  assert.doesNotMatch(source, /require\(['"]\.\/git-utils['"]\)/);
  assert.doesNotMatch(cwdSource, /child_process|execFileSync|spawnSync/);
  assert.doesNotMatch(cwdSource, /(?:realpath|stat|readFile)Sync/);
  assert.match(cwdSource, /fs\.promises\.(?:realpath|stat|readFile)/);
  const workspaceDirectory = source.slice(
    source.indexOf('async function _existingWorkspaceDirectory('),
    source.indexOf('async function _workspaceGitFacts('),
  );
  assert.doesNotMatch(workspaceDirectory, /(?:realpath|stat)Sync/);
  const referenceServiceSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'file-reference-service.js'), 'utf8');
  assert.match(referenceServiceSource, /runGitRead\('resolveFileReference'/);
  // GET /api/reviews/documents moved out of api-reviews.js (at its
  // file-size-lint ceiling) into lib/review-documents-api.js — same extraction pattern as
  // lib/review-tree-api.js — so `runGitRead('listReviewDocuments'` now lives there instead.
  const reviewDocumentsApiSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'review-documents-api.js'), 'utf8');
  assert.match(reviewDocumentsApiSource, /runGitRead\('listReviewDocuments'/);
  assert.doesNotMatch(reviewDocumentsApiSource, /statSync|execFile|spawn/);
  assert.match(reviewsSource, /runGitRead\('getBranch'/);
  const gitRead = reviewsSource.slice(
    reviewsSource.indexOf('function runGitRead('),
    reviewsSource.indexOf('const REVIEW_SEVERITIES'),
  );
  assert.match(gitRead, /CTM_WORKTREE_WORKER_UNAVAILABLE/);
  assert.doesNotMatch(gitRead, /fallback|gitUtils/);
  assert.doesNotMatch(reviewsSource, /function (?:htmlWorktreeRoots|findHtmlInRoot|findHtmlInRepo)\(/);
  const workerHtmlValidation = reviewsSource.slice(
    reviewsSource.indexOf('async function safeWorkerHtmlResult('),
    reviewsSource.indexOf('function sendHtmlFileResponse('),
  );
  assert.doesNotMatch(workerHtmlValidation, /(?:realpath|exists)Sync/);
  const branchProbe = source.slice(
    source.indexOf('const _workspaceTrackingRuntime ='),
    source.indexOf('function _observeWorkspaceActivity('),
  );
  assert.match(branchProbe, /_runWorktreeWorkerOp\('observeWorktree'/);
  assert.doesNotMatch(branchProbe, /execFile|spawn|_offthreadRead|_getReadPoolClient/);
  const readPoolSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));
  assert.doesNotMatch(readPoolSource, /case '(?:listRichWorktrees|richWorktreeStatusForPath|revParseCurrentBranch)'/);
});

test('worker request timeout is typed and cannot invoke a main-thread fallback', async (t) => {
  // The request timer is the subject: fake the client's clock and fire the default
  // requestTimeoutMs (60 000, lib/worktree-worker-client.js:9,99) instead of shrinking it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-timeout-'));
  roots.push(root);
  const workerPath = path.join(root, 'hanging-worker.js');
  fs.writeFileSync(workerPath, [
    "'use strict';",
    // Same transport choice as workers/worktree-worker.js: parentPort as a worker_thread, the IPC
    // channel when forked as a process (CTM_WORKTREE_WORKER_PROCESS, the default).
    "const { parentPort: threadPort } = require('node:worker_threads');",
    "const parentPort = threadPort || { on: (e, f) => process.on(e, f), postMessage: (m) => process.send(m), close: () => process.disconnect() };",
    // Never answers a request (one-sided race: only the request timer can settle it); acks close.
    // Mirror workers/worktree-worker.js closeWhenIdle: ack, then close the port so the thread exits.
    "parentPort.on('message', (message) => { if (message?.type === 'close') { parentPort.postMessage({ type: 'closed' }); setImmediate(() => parentPort.close()); } });",
    "parentPort.postMessage({ type: 'ready', status: { active: '', queued: 0 } });",
  ].join('\n'));
  const client = createWorktreeWorkerClient({ workerPath });
  try {
    const rejected = assert.rejects(client.request('listRichWorktrees', { cwd: '/unused' }), error => {
      assert.equal(error.code, 'CTM_WORKTREE_WORKER_TIMEOUT');
      assert.doesNotMatch(error.message, /during startup/);
      return true;
    });
    // The worker's real ready message settles start(); the request then arms its timer.
    await client.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.getStatus().pending, 1, 'the request was dispatched to the hanging worker');
    t.mock.timers.tick(60_000);
    await rejected;
  } finally {
    await client.close();
  }
});

test('worker request timeout includes cold startup delay', async (t) => {
  // The startup race timer is armed synchronously in request() (lib/worktree-worker-client.js:85);
  // fire the default requestTimeoutMs (60 000, :9) with a fake clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-cold-start-'));
  roots.push(root);
  const workerPath = path.join(root, 'slow-start-worker.js');
  fs.writeFileSync(workerPath, [
    "'use strict';",
    // Same transport choice as workers/worktree-worker.js: parentPort as a worker_thread, the IPC
    // channel when forked as a process (CTM_WORKTREE_WORKER_PROCESS, the default).
    "const { parentPort: threadPort } = require('node:worker_threads');",
    "const parentPort = threadPort || { on: (e, f) => process.on(e, f), postMessage: (m) => process.send(m), close: () => process.disconnect() };",
    // Never becomes ready (one-sided race: only the startup timer can settle the request); acks close.
    // Mirror workers/worktree-worker.js closeWhenIdle: ack, then close the port so the thread exits.
    "parentPort.on('message', (message) => { if (message?.type === 'close') { parentPort.postMessage({ type: 'closed' }); setImmediate(() => parentPort.close()); } });",
  ].join('\n'));
  const client = createWorktreeWorkerClient({ workerPath });
  try {
    const rejected = assert.rejects(client.request('resolveFileReference', { cwd: '/unused' }), error => {
      assert.equal(error.code, 'CTM_WORKTREE_WORKER_TIMEOUT');
      assert.match(error.message, /during startup/);
      return true;
    });
    t.mock.timers.tick(60_000);
    await rejected;
  } finally {
    await client.close();
  }
});

test('diagnostic harnesses are explicit and never wired into server startup', () => {
  const cdp = fs.readFileSync(path.join(__dirname, '..', 'bin', 'client-health-cdp.js'), 'utf8');
  const scale = fs.readFileSync(path.join(__dirname, '..', 'bin', 'worktree-worker-scale-test.js'), 'utf8');
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(cdp, /--diagnostic/);
  assert.match(cdp, /pass --url explicitly/);
  assert.doesNotMatch(cdp, /localhost:3456/);
  assert.match(cdp, /non-loopback/);
  assert.match(scale, /Math\.max\(120/);
  assert.doesNotMatch(server, /client-health-cdp|worktree-worker-scale-test/);
});

// ──
// real linked-worktree identity. The worker publishes a reboot-stable `v2:<gitDir inode>:
// <root inode>` incarnation plus the observation-local device/inode fence, and verifies the
// registered linked-worktree back-reference before any identity is eligible for revalidation.
const Database = require('better-sqlite3');
const { createSessionWorkspaceActivityStore } = require('../lib/storage/session-workspace-activity-store');

function linkedWorktree(parent, name, branch) {
  const dir = path.join(parent.root, '.worktrees', name);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  parent.git(['worktree', 'add', '-q', '-b', branch, dir]);
  return dir;
}

function verifiedWorkspaceFrom(observation) {
  const parsed = require('@memda/shared/storage/session-workspace-activity').parseWorkspaceIncarnation(observation.workspace.incarnation);
  return { key: observation.workspace.key, incarnation: observation.workspace.incarnation,
    path: observation.workspace.root, gitDir: observation.workspace.gitDir, commonDir: observation.workspace.commonDir,
    gitDirInode: parsed.gitDirInode, rootInode: parsed.rootInode,
    filesystemFence: observation.workspace.filesystemFence,
    linkedWorktreeVerified: observation.workspace.linkedWorktreeVerified === true };
}

function workspaceStore() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE session_workspace_activity (
    session_id TEXT PRIMARY KEY, session_epoch INTEGER NOT NULL,
    state_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  return { db, store: createSessionWorkspaceActivityStore(() => db) };
}

test('a linked worktree resolves to its containing checkout and reports a verified v2 identity', async () => {
  const primary = repo();
  const linked = linkedWorktree(primary, 'feature-b', 'feature/b');
  const nested = path.join(linked, 'ctm');
  fs.mkdirSync(nested, { recursive: true });
  const client = createWorktreeWorkerClient();
  try {
    const primaryObservation = (await client.request('observeWorktree', { cwd: primary.root, integrationBaseRef: 'main' })).observation;
    // A nested subdirectory resolves to the containing worktree; the basename is never evidence.
    const linkedObservation = (await client.request('observeWorktree', { cwd: nested, integrationBaseRef: 'main' })).observation;
    assert.equal(linkedObservation.checkout.branch, 'feature/b');
    assert.equal(linkedObservation.workspace.root, fs.realpathSync(linked));
    assert.match(linkedObservation.workspace.incarnation, /^v2:\d+:\d+$/);
    assert.equal(linkedObservation.workspace.linkedWorktreeVerified, true, 'the gitdir back-reference is verified');
    assert.match(primaryObservation.workspace.incarnation, /^v2:\d+:\d+$/);
    assert.equal(primaryObservation.workspace.linkedWorktreeVerified, true, 'a primary worktree .git directory is supported');
    assert.notEqual(linkedObservation.workspace.incarnation, primaryObservation.workspace.incarnation, 'distinct checkouts have distinct identity');
    assert.equal(linkedObservation.workspace.key.split('\0')[0], primaryObservation.workspace.key.split('\0')[0], 'the canonical commonDir is shared');
    assert.notEqual(linkedObservation.workspace.key.split('\0')[1], primaryObservation.workspace.key.split('\0')[1], 'each checkout keeps its own gitDir in the key');
    // The durable identity is a pure function of the currently observed inode pair.
    for (const observation of [primaryObservation, linkedObservation]) {
      const [gitDirInode, rootInode] = observation.workspace.incarnation.slice(3).split(':');
      assert.equal(gitDirInode, String(fs.statSync(observation.workspace.gitDir).ino));
      assert.equal(rootInode, String(fs.statSync(observation.workspace.root).ino));
      assert.equal(observation.workspace.filesystemFence,
        `${fs.statSync(observation.workspace.gitDir).dev}:${gitDirInode}:${fs.statSync(observation.workspace.root).dev}:${rootInode}`);
    }
  } finally {
    await client.close();
  }
});

test('a checkout whose Git administrative back-reference is not registered to it is refused', async () => {
  const primary = repo();
  const linked = linkedWorktree(primary, 'corrupted', 'feature/corrupted');
  const gitDir = execFileSync('git', ['-C', linked, 'rev-parse', '--absolute-git-dir'],
    { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(primary.root, 'somewhere-else')}\n`);
  const client = createWorktreeWorkerClient();
  try {
    await assert.rejects(
      client.request('observeWorktree', { cwd: linked, integrationBaseRef: 'main' }),
      (error) => error.code === 'GIT_OBSERVATION_IDENTITY_UNVERIFIED',
      'inode numbers alone cannot prove the administrative directory belongs to this checkout');
  } finally {
    await client.close();
  }
});

test('a legacy device-only identity revalidates against the real observed inode pair, and an inode replacement does not', async () => {
  const primary = repo();
  const client = createWorktreeWorkerClient();
  try {
    const observation = (await client.request('observeWorktree', { cwd: primary.root, integrationBaseRef: 'main' })).observation;
    const verified = verifiedWorkspaceFrom(observation);
    // The saved device numbers differ from the current ones; the inode pair did not.
    const legacyIncarnation = `${Number(fs.statSync(observation.workspace.gitDir).dev) + 1}:${verified.gitDirInode}`
      + `:${Number(fs.statSync(observation.workspace.root).dev) + 1}:${verified.rootInode}`;
    const { db, store } = workspaceStore();
    store.beginSessionWorkspaceEpoch('s1');
    const seeded = store.applySessionWorkspaceActivity({
      eventId: 'legacy', sessionId: 's1', sessionEpoch: 1, actorId: 'foreground-1', actorRole: 'foreground',
      sourceId: `codex:${observation.workspace.key}`, sourceEpoch: 'g1', sourceSeq: 5, activitySeq: 5,
      workspace: { key: observation.workspace.key, path: observation.workspace.root, incarnation: legacyIncarnation },
      evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
      observedAt: '2026-10-07T20:45:08.593Z', phase: 'execution-completed',
      checkout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: 'a'.repeat(40) },
    });
    assert.equal(seeded.accepted, true, seeded.reason);
    // The CAS always names the CURRENT selector: version 1 / legacy before the conversion.
    const legacyInput = (patch) => ({ sessionId: 's1', sessionEpoch: 1, expectedSelectionVersion: 1,
      expectedWorkspaceKey: observation.workspace.key, expectedWorkspaceIncarnation: legacyIncarnation,
      verifiedWorkspace: { ...verified, ...patch } });
    // ...and version 2 / v2 after it, so a later refusal is an INODE-replacement refusal rather
    // than an earlier-CAS fence (the separate "older CAS loses" contract covers that case).
    const convertedInput = (patch) => ({ sessionId: 's1', sessionEpoch: 1, expectedSelectionVersion: 2,
      expectedWorkspaceKey: observation.workspace.key, expectedWorkspaceIncarnation: observation.workspace.incarnation,
      verifiedWorkspace: { ...verified, ...patch } });
    // The device-only change converts once, preserving activity recency.
    const converted = store.revalidateSessionWorkspaceSelection(legacyInput({}));
    assert.equal(converted.accepted, true, converted.reason);
    assert.equal(converted.state.selection.workspaceIncarnation, observation.workspace.incarnation);
    assert.equal(converted.state.selectionVersion, 2);
    assert.equal(converted.state.selection.activitySeq, 5);
    assert.equal(converted.state.selection.observedAt, '2026-10-07T20:45:08.593Z');
    assert.equal(store.readSessionWorkspaceTracking('s1').selection.workspaceIncarnation, observation.workspace.incarnation);
    // A replaced root inode (same device namespace) is never automatic rebinding.
    const replacedRoot = String(Number(verified.rootInode) + 1);
    const refused = store.revalidateSessionWorkspaceSelection(convertedInput({
      incarnation: `v2:${verified.gitDirInode}:${replacedRoot}`, rootInode: replacedRoot,
      filesystemFence: `${observation.workspace.filesystemFence.split(':')[0]}:${verified.gitDirInode}`
        + `:${observation.workspace.filesystemFence.split(':')[2]}:${replacedRoot}`,
    }));
    assert.equal(refused.accepted, false);
    assert.equal(refused.reason, 'workspace_identity_changed');
    assert.equal(store.readSessionWorkspaceTracking('s1').selection.workspaceIncarnation, observation.workspace.incarnation);
    db.close();
  } finally {
    await client.close();
  }
});

test('a checkout whose administrative pointer contains whitespace or a newline is resolved, never trimmed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-separate-'));
  roots.push(root);
  const separateGitDir = path.join(root, 'gi t\ndir');
  const checkout = path.join(root, 'checkout');
  execFileSync('git', ['init', '-q', '--separate-git-dir', separateGitDir, '-b', 'main', checkout],
    { env: sanitizedGitEnv(), encoding: 'utf8' });
  // Fixture precondition: a real git-generated `.git` FILE whose pointer path itself contains a
  // space and a newline. Only the literal `gitdir: ` prefix and ONE line terminator may be
  // removed — `trim()`/a line-anchored regex would corrupt or truncate this path.
  const pointer = fs.readFileSync(path.join(checkout, '.git'), 'utf8');
  assert.ok(pointer.startsWith('gitdir: '), `unexpected pointer shape: ${JSON.stringify(pointer)}`);
  assert.ok(pointer.slice(0, -1).includes('\n'), 'fixture must keep a newline inside the pointer path');
  assert.ok(pointer.slice(0, -1).includes(' '), 'fixture must keep a space inside the pointer path');
  const client = createWorktreeWorkerClient();
  try {
    const observation = (await client.request('observeWorktree', { cwd: checkout, integrationBaseRef: 'main' })).observation;
    assert.equal(observation.checkout.kind, 'unborn');
    assert.equal(observation.checkout.branch, 'main');
    assert.equal(observation.workspace.root, fs.realpathSync(checkout));
    assert.equal(observation.workspace.gitDir, fs.realpathSync(separateGitDir));
    assert.equal(observation.workspace.linkedWorktreeVerified, true,
      'the registered back-reference is parsed exactly, not trimmed or line-truncated');
    assert.match(observation.workspace.incarnation, /^v2:\d+:\d+$/);
    const gitDirStat = fs.statSync(observation.workspace.gitDir);
    const rootStat = fs.statSync(observation.workspace.root);
    assert.equal(observation.workspace.filesystemFence,
      `${gitDirStat.dev}:${gitDirStat.ino}:${rootStat.dev}:${rootStat.ino}`);
  } finally {
    await client.close();
  }
});

test('observation rejects an administrative directory replaced during collection even when HEAD is unchanged', async () => {
  const { root } = repo();
  const gitDir = path.join(root, '.git');
  const oid = 'a'.repeat(40);
  const fakeGit = async (_cwd, args) => {
    const key = args.join(' ');
    if (key.includes('--show-toplevel')) return `${root}\n`;
    if (key.includes('--absolute-git-dir')) return `${gitDir}\n`;
    if (key.includes('--git-common-dir')) return '.git\n';
    if (key.includes('status --porcelain=v2')) return `# branch.oid ${oid}\0# branch.head main\0`;
    if (key.includes('rev-list --left-right --count')) {
      // Swap the administrative directory in place mid-collection (there is no second
      // status read to hook); the HEAD ref/OID are identical across the replacement, so only
      // the inode fence can notice, and it must report that before the generic stale key.
      const replacement = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-replacement-'));
      roots.push(replacement);
      fs.renameSync(gitDir, `${gitDir}.replaced`);
      fs.renameSync(replacement, gitDir);
      return '0\t1\n';
    }
    if (key.includes('rev-list --count --cherry-mark')) return '0\t1\n';
    if (key.includes('^{tree}')) return `${'e'.repeat(40)}\n`;
    if (key.includes('rev-parse --verify --quiet main^{commit}')) return `${'c'.repeat(40)}\n`;
    throw new Error(`unexpected argv: ${key}`);
  };
  const observer = createWorktreeGitObservation({
    git: fakeGit,
    gitStrict: fakeGit,
    parseStatusPorcelainV2: gitUtils.parseStatusPorcelainV2,
    resolveMainBranch: async () => 'main',
  });
  await assert.rejects(observer.observeWorktree(root, 'main'),
    (error) => error.code === 'GIT_OBSERVATION_IDENTITY_UNVERIFIED');
});

test('observation refuses a checkout with no administrative registration at all, with the typed code', async () => {
  // The registration lookup is `<gitDir>/gitdir` first, then `<root>/.git` (directory, or a
  // `gitdir: …` file). Here BOTH are absent, so the second lstat REJECTS: the surrounding
  // try/catch is the only thing that converts that into the refusal, and the failure must
  // stay the typed identity code (not a raw ENOENT from the probe itself).
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-unregistered-'));
  roots.push(base);
  const root = path.join(base, 'checkout');
  const gitDir = path.join(base, 'admin');
  const commonDir = path.join(base, 'common');
  for (const dir of [root, gitDir, commonDir]) fs.mkdirSync(dir, { recursive: true });
  assert.ok(!fs.existsSync(path.join(root, '.git')), 'fixture precondition: no <root>/.git registration');
  assert.ok(!fs.existsSync(path.join(gitDir, 'gitdir')), 'fixture precondition: no <gitDir>/gitdir back-reference');
  const oid = 'a'.repeat(40);
  const fakeGit = async (_cwd, args) => {
    const key = args.join(' ');
    if (key.includes('--show-toplevel')) return `${root}\n`;
    if (key.includes('--absolute-git-dir')) return `${gitDir}\n`;
    if (key.includes('--git-common-dir')) return `${commonDir}\n`;
    if (key.includes('status --porcelain=v2')) return `# branch.oid ${oid}\0# branch.head main\0`;
    throw new Error(`unexpected argv: ${key}`);
  };
  const observer = createWorktreeGitObservation({
    git: fakeGit,
    gitStrict: fakeGit,
    parseStatusPorcelainV2: gitUtils.parseStatusPorcelainV2,
    resolveMainBranch: async () => 'main',
  });
  await assert.rejects(observer.observeWorktree(root, 'main'),
    (error) => error.code === 'GIT_OBSERVATION_IDENTITY_UNVERIFIED',
    'a missing registration must refuse with the typed identity code, never a raw ENOENT');
});

// --- The delete
// pre-check is ONE worker op — inventory, target resolution and unmerged lookup — dispatched on the
// interactive class, so it never queues behind a long background inventory.

test('prepareWorktreeRemoval resolves the registered target and its unmerged commits in one op', async () => {
  const { root } = repo();
  const created = await gitUtils.createWorktree(root, 'pre-check-unmerged');
  fs.writeFileSync(path.join(created.path, 'work.txt'), 'work\n');
  execFileSync('git', ['-C', created.path, 'add', 'work.txt'], { env: sanitizedGitEnv() });
  execFileSync('git', ['-C', created.path, 'commit', '-q', '-m', 'unmerged work'], { env: sanitizedGitEnv() });

  const client = createWorktreeWorkerClient();
  try {
    const prepared = await client.request('prepareWorktreeRemoval', {
      cwd: root, name: 'pre-check-unmerged', worktreePath: created.path, checkUnmerged: true,
    });

    assert.equal(fs.realpathSync(prepared.target.path), fs.realpathSync(created.path));
    assert.equal(prepared.target.branch, 'pre-check-unmerged');
    assert.equal(prepared.target.matchedBy, 'path');
    assert.equal(prepared.target.isMain, false);
    assert.equal(prepared.commits.length, 1);
    assert.match(prepared.commits[0].subject, /unmerged work/);
    // (— one inventory read per pre-check — is asserted in tests-integration/worktree-api.test.js:
    // this op runs in the worker thread, whose git-utils instance is not observable from here.)

    // ?force=true skips the unmerged read — the op says so with `commits: null` rather than
    // an empty list, which the handler would read as "nothing unmerged".
    const forced = await client.request('prepareWorktreeRemoval', {
      cwd: root, name: 'pre-check-unmerged', worktreePath: created.path, checkUnmerged: false,
    });
    assert.equal(fs.realpathSync(forced.target.path), fs.realpathSync(created.path));
    assert.equal(forced.commits, null);

    // status() keeps its keys and reports the inline slot separately.
    await waitFor(() => client.getStatus().active === '', { label: 'the worker reports no active op' });
    const status = client.getStatus();
    assert.equal(status.active, '');
    assert.equal(status.activeInline, '');
    assert.equal(typeof status.queued, 'number');
    assert.equal(typeof status.dropped, 'number');
  } finally { await client.close(); }
});

test('prepareWorktreeRemoval lets a typed resolver refusal cross the worker boundary untouched', async () => {
  const { root } = repo();
  await gitUtils.createWorktree(root, 'registered-row');

  const client = createWorktreeWorkerClient();
  try {
    await assert.rejects(client.request('prepareWorktreeRemoval', { cwd: root, name: 'no-such-row' }),
      (error) => {
        assert.equal(error.code, 'WORKTREE_NOT_FOUND');
        assert.equal(error.statusCode, 404);
        assert.equal(error.step, undefined, 'a resolver refusal carries no step, so the handler rethrows it');
        return true;
      });
    await assert.rejects(client.request('prepareWorktreeRemoval', { cwd: root, name: 'main' }),
      (error) => {
        assert.equal(error.code, 'WORKTREE_PROTECTED');
        assert.equal(error.statusCode, 403);
        assert.equal(error.step, undefined);
        return true;
      });
  } finally { await client.close(); }
});

test('prepareWorktreeRemoval tags the step that threw, across the worker boundary', async () => {
  const client = createWorktreeWorkerClient();
  const missingCwd = path.join(os.tmpdir(), `ctm-no-such-repo-${process.pid}-${Date.now()}`);
  try {
    // No git is spawned at all: the op refuses the missing folder before the spawn, and the
    // tag is what turns it into the handler's WORKTREE_INVENTORY_FAILED / WORKTREE_UNMERGED_CHECK_FAILED.
    await assert.rejects(client.request('prepareWorktreeRemoval', { cwd: missingCwd, name: 'anything' }),
      (error) => {
        assert.equal(error.step, 'inventory');
        assert.equal(error.code, 'ENOENT');
        return true;
      });
  } finally { await client.close(); }
});
