'use strict';

// The observation must cost 7 git children cold, 3 when the
// (baseRef, baseOid, checkout oid) triple is already known, refuse when the stat key moves under
// it, and never grow its integration memo past `integrationMemoSize`. Fake git records argv; no
// real repository is needed beyond the identity directories the fs fence stat()s.
//
// Merge note (git-chip-accuracy x the export tool): this test names an explicit base ref, and the merged
// rule (lib/integration-base.js) counts an explicitly named ref LITERALLY — it resolves local-vs-
// upstream only when no ref is named. Main's version spent an 8th/4th child on `for-each-ref`
// (lib/comparison-base.js) even for the explicit ref; that call is gone, so the real counts are 7
// cold / 3 warm (2 rev-list + base tree + merge-tree on the cold pass).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createWorktreeGitObservation = require('../lib/worktree-git-observation');
// The fixture feeds the fake Git output to the REAL porcelain-v2 parser (the same
// `parseStatusPorcelainV2` git-utils.js re-exports and worktree-worker.js injects), never to a
// regex stand-in. Records on the wire are NUL-separated and NUL is not whitespace, so a `\S+`
// field capture would keep the separator ('feat\0'); the production parser splits on NUL exactly
// as Git delimits.
const { parseStatusPorcelainV2 } = require('../lib/git-status-v2')(() => Promise.resolve(''));

const created = [];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

const oid = (char) => char.repeat(40);

function createCheckout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-observe-cost-'));
  created.push(base);
  const root = path.join(base, 'checkout');
  const gitDir = path.join(base, 'admin');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  // back-reference: <gitDir>/gitdir holds the bare path of <root>/.git (Git writes the
  // `gitdir: ` prefix into <root>/.git itself, not here), so identity verification passes.
  fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(root, '.git')}\n`);
  return { base, root, gitDir };
}

function createGit({ root, gitDir, state }) {
  const git = async (_cwd, args) => {
    const argv = args.join(' ');
    git.calls.push(argv);
    if (argv.includes('--show-toplevel')) {
      // One spawn, three lines, argv order — the identity contract.
      return `${root}\n${gitDir}\n${gitDir}\n`;
    }
    if (argv.includes('status --porcelain=v2')) {
      return `# branch.oid ${state.checkoutOid}\0# branch.head feat\0`;
    }
    if (argv.includes('rev-parse --verify --quiet')) return `${state.baseOid}\n`;
    if (argv.includes('rev-list --count --cherry-mark')) return '0\t3\n';
    if (argv.includes('rev-list --left-right --count')) return '0\t3\n';
    if (argv.includes('^{tree}')) return `${oid('c')}\n`;
    if (argv.includes('merge-tree')) return `${oid('d')}\n`;
    // The OPTIONAL origin-remote read. `state.remoteUrl === undefined` is the real Git
    // failure mode for an unset key (exit 1), which the observer must absorb.
    if (argv.includes('config --local --get remote.origin.url')) {
      if (state.remoteUrl === undefined) throw Object.assign(new Error('git exited with 1'), { code: 1 });
      return `${state.remoteUrl}\n`;
    }
    throw new Error(`unexpected argv: ${argv}`);
  };
  git.calls = [];
  return git;
}

function createObserver(git, overrides = {}) {
  let resolveCalls = 0;
  const observer = createWorktreeGitObservation({
    git,
    gitStrict: git,
    parseStatusPorcelainV2,
    resolveMainBranch: async () => { resolveCalls += 1; return 'main'; },
    statKey: async () => 'constant-key',
    ...overrides,
  });
  return { observer, resolveCalls: () => resolveCalls };
}

test('a cold observation spawns 7 git children; the same commit pair spawns 3', async () => {
  const { root, gitDir } = createCheckout();
  const git = createGit({ root, gitDir, state: { checkoutOid: oid('a'), baseOid: oid('b') } });
  const { observer, resolveCalls } = createObserver(git);

  const first = await observer.observeWorktree(root, 'main');
  assert.equal(first.integration.rawAhead, 3);
  assert.equal(first.integration.state, 'known');
  assert.equal(first.integration.mergeEffect, 'changes');
  assert.equal(git.calls.length, 7, `cold observation argv: ${git.calls.join(' ; ')}`);
  assert.equal(resolveCalls(), 0, 'an explicit base ref must not need resolveMainBranch');
  assert.ok(
    git.calls.includes('--no-optional-locks rev-parse --show-toplevel --absolute-git-dir --git-common-dir'),
    'identity is one spawn carrying all three queries',
  );

  const second = await observer.observeWorktree(root, 'main');
  assert.equal(git.calls.length - 7, 3, `warm observation argv: ${git.calls.slice(7).join(' ; ')}`);
  assert.match(git.calls[7], /--show-toplevel/);
  assert.match(git.calls[8], /status --porcelain=v2/);
  assert.match(git.calls[9], /rev-parse --verify --quiet main\^\{commit\}/);
  assert.deepEqual(second.integration, first.integration);
});

test('a stat key that moves between the two readings refuses as stale', async () => {
  const { root, gitDir } = createCheckout();
  const git = createGit({ root, gitDir, state: { checkoutOid: oid('a'), baseOid: oid('b') } });
  let reads = 0;
  const { observer } = createObserver(git, { statKey: async () => `reading-${reads += 1}` });

  await assert.rejects(
    observer.observeWorktree(root, 'main'),
    (error) => error.code === 'GIT_OBSERVATION_STALE'
      && error.message === 'Checkout changed while Git observation was collected',
  );
  assert.equal(reads, 2, 'the key is read once before collection and once after');
});

test('the integration memo never grows past integrationMemoSize', async () => {
  const { root, gitDir } = createCheckout();
  const state = { checkoutOid: oid('a'), baseOid: oid('b') };
  const git = createGit({ root, gitDir, state });
  const { observer } = createObserver(git, { integrationMemoSize: 2 });
  const costOf = async (checkoutOid) => {
    state.checkoutOid = checkoutOid;
    const before = git.calls.length;
    const observation = await observer.observeWorktree(root, 'main');
    return { calls: git.calls.length - before, integration: observation.integration };
  };

  const first = await costOf(oid('a'));
  const second = await costOf(oid('e'));
  const third = await costOf(oid('f'));
  assert.deepEqual([first.calls, second.calls, third.calls], [7, 7, 7], 'three distinct pairs are three cold observations');

  const evicted = await costOf(oid('a'));
  assert.equal(evicted.calls, 7, 'the oldest pair was evicted, so it is recomputed');
  assert.deepEqual(evicted.integration, first.integration);

  const retained = await costOf(oid('f'));
  assert.equal(retained.calls, 3, 'the newest pair is still memoised');
  assert.deepEqual(retained.integration, third.integration);
});

// The portable-scope
// read is OPT-IN per observation. Off (the default, and what every older caller asks for) the
// child count and the published `workspace` shape are exactly what they were; on, it costs ONE extra
// Git command inside the same fence and publishes only the canonical remote key.
test('collectMemoryRemote is off by default and costs exactly one extra Git command when on', async () => {
  const { root, gitDir } = createCheckout();
  const state = { checkoutOid: oid('a'), baseOid: oid('b'), remoteUrl: 'git@github.com:Example/Tools.git' };
  const git = createGit({ root, gitDir, state });
  const { observer } = createObserver(git);

  const plain = await observer.observeWorktree(root, 'main');
  assert.equal(git.calls.length, 7, `default observation argv: ${git.calls.join(' ; ')}`);
  assert.equal(plain.workspace.memoryRemoteKey, undefined, 'the default shape carries no portable field');
  assert.ok(!git.calls.some((call) => call.includes('remote.origin.url')), 'no remote read without the flag');

  const before = git.calls.length;
  const withRemote = await observer.observeWorktree(root, 'main', { collectMemoryRemote: true });
  assert.equal(git.calls.length - before, 4, `warm observation with the flag argv: ${git.calls.slice(before).join(' ; ')}`);
  assert.ok(
    git.calls.includes('--no-optional-locks config --local --get remote.origin.url'),
    'the remote is read with the local config query, one spawn',
  );
  assert.equal(withRemote.workspace.memoryRemoteKey, 'github.com/Example/Tools');
  // Only the normalized key is published: the credential-bearing URL Git stores never leaves here.
  assert.doesNotMatch(JSON.stringify(withRemote), /git@github\.com|Example\/Tools\.git/);

  // A non-boolean flag is not "on": the observation stays the legacy one.
  const beforeCoerced = git.calls.length;
  const coerced = await observer.observeWorktree(root, 'main', { collectMemoryRemote: 'yes' });
  assert.equal(git.calls.length - beforeCoerced, 3);
  assert.equal(coerced.workspace.memoryRemoteKey, undefined);
});

test('an absent or unusable origin remote is null, never a failed observation', async () => {
  const { root, gitDir } = createCheckout();
  const state = { checkoutOid: oid('a'), baseOid: oid('b') };
  const git = createGit({ root, gitDir, state });
  const { observer } = createObserver(git);

  const missing = await observer.observeWorktree(root, 'main', { collectMemoryRemote: true });
  assert.equal(missing.workspace.memoryRemoteKey, null, 'no origin setting is a null key, not an error');
  assert.equal(missing.integration.state, 'known', 'ordinary Git observation is unaffected');
  assert.equal(missing.workspace.linkedWorktreeVerified, true);

  // A value that is not a remote (a local path, prose) normalizes to no key at all.
  for (const remoteUrl of ['', '/srv/portable/tools', 'not a remote']) {
    state.remoteUrl = remoteUrl;
    const observation = await observer.observeWorktree(root, 'main', { collectMemoryRemote: true });
    assert.equal(observation.workspace.memoryRemoteKey, null, `${JSON.stringify(remoteUrl)} is not a remote`);
    assert.equal(observation.checkout.branch, 'feat');
  }
});
