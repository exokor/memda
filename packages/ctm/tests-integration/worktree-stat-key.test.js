'use strict';

// the stat key must move on every git action measured
// and stay still for an edit made without git. Real git, real fs, temp dirs only.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { workspaceStatKey } = require('../lib/worktree-stat-key');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const created = [];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function hermeticEnv(home) {
  return {
    ...sanitizedGitEnv(),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, 'no-such-global-config'),
    GIT_AUTHOR_NAME: 'Stat Key Test',
    GIT_AUTHOR_EMAIL: 'stat-key@example.invalid',
    GIT_COMMITTER_NAME: 'Stat Key Test',
    GIT_COMMITTER_EMAIL: 'stat-key@example.invalid',
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
  };
}

function createFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stat-key-'));
  created.push(base);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const env = hermeticEnv(home);
  const raw = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { env: sanitizedGitEnv(env), encoding: 'utf8' });
  const run = (cwd, args) => raw(cwd, args).trim();
  const primary = path.join(base, 'primary');
  fs.mkdirSync(primary);
  run(primary, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(primary, 'tracked.txt'), 'one\n');
  run(primary, ['add', 'tracked.txt']);
  run(primary, ['commit', '-q', '-m', 'initial']);
  const worktree = path.join(base, 'feat-wt');
  run(primary, ['worktree', 'add', '-q', '-b', 'feat', worktree]);
  return { base, primary, worktree, run, raw };
}

function identityOf(fixture, cwd) {
  const lines = fixture.raw(cwd, [
    '--no-optional-locks', 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir',
  ]).split('\n');
  const commonDir = lines[2];
  return {
    root: lines[0],
    gitDir: lines[1],
    commonDir: path.isAbsolute(commonDir) ? commonDir : path.resolve(cwd, commonDir),
  };
}

async function keyFor(fixture, baseRef = 'main') {
  return workspaceStatKey({ ...identityOf(fixture, fixture.worktree), baseRef });
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('workspaceStatKey moves on every git action and stays still for an edit-only change', async () => {
  const fixture = createFixture();
  const { primary, worktree, run } = fixture;

  let before = await keyFor(fixture);
  assert.equal(await keyFor(fixture), before, 'two readings with nothing in between must agree');
  assert.equal(before.split('|').length, 11, 'the key is the 11 documented parts joined by |');

  // 15 ms between the previous reading and each action so mtimes always differ; the reading is
  // taken immediately after the action.
  const record = async (label, expectation, action) => {
    await sleep(15);
    await action();
    const after = await keyFor(fixture);
    assert.equal(after !== before, expectation === 'changed', `${label}: expected the key to be ${expectation}`);
    before = after;
  };

  await record('edit a tracked file', 'unchanged', () => {
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'two\n');
  });
  await record('git add', 'changed', () => {
    run(worktree, ['add', 'tracked.txt']);
  });
  await record('git commit', 'changed', () => {
    run(worktree, ['commit', '-q', '-m', 'feat one']);
  });
  await record('commit on main in the primary', 'changed', () => {
    fs.writeFileSync(path.join(primary, 'main.txt'), 'main\n');
    run(primary, ['add', 'main.txt']);
    run(primary, ['commit', '-q', '-m', 'main one']);
  });
  await record('git pack-refs --all', 'changed', () => {
    run(worktree, ['pack-refs', '--all']);
  });
  await record('commit after pack', 'changed', () => {
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'three\n');
    run(worktree, ['add', 'tracked.txt']);
    run(worktree, ['commit', '-q', '-m', 'feat two']);
  });
  await record('git reset --hard HEAD~1', 'changed', () => {
    run(worktree, ['reset', '--hard', 'HEAD~1']);
  });
  await record('git switch -c other', 'changed', () => {
    run(worktree, ['switch', '-c', 'other']);
  });
  await record('edit only', 'unchanged', () => {
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'four\n');
  });
  // the portable-scope observation reads `remote.origin.url` out of the shared config, so a
  // config mutation must move the key that gates the NEXT observation.
  await record('git config core.notesRef', 'changed', () => {
    run(worktree, ['config', 'core.notesRef', 'refs/notes/stat-key']);
  });
  await record('git remote add origin', 'changed', () => {
    run(worktree, ['remote', 'add', 'origin', 'git@example.invalid:Example/Stat-Key.git']);
  });
});

test('the key stamps the shared and worktree-local Git config files', async () => {
  const fixture = createFixture();
  const { primary, worktree, run } = fixture;
  const identity = identityOf(fixture, worktree);
  const parts = (await workspaceStatKey({ ...identity, baseRef: 'main' })).split('|');

  const stat = (file) => {
    const info = fs.statSync(file);
    return `${info.ino}:${info.size}:${info.mtimeMs}`;
  };
  assert.equal(parts[8], stat(path.join(identity.commonDir, 'config')), 'the shared config is stamped');
  // `config.worktree` exists only once the worktree config extension is used; absent is a signal too.
  assert.equal(parts[9], '-', 'an absent worktree-local config reads as MISSING');
  run(primary, ['config', 'extensions.worktreeConfig', 'true']);
  run(worktree, ['config', '--worktree', 'core.notesRef', 'refs/notes/wt']);
  const after = (await workspaceStatKey({ ...identity, baseRef: 'main' })).split('|');
  assert.notEqual(after[9], '-', 'the worktree config exists after --worktree writes it');
  assert.equal(
    after[9],
    stat(path.join(identity.gitDir, 'config.worktree')),
    'the worktree-local config is stamped',
  );
});

// `mode:'both'` counts against BOTH `main` and `origin/main`, so the
// observation's gate must move when EITHER moves. The single `baseRef` name can only stamp one, and
// the label ("main or origin/main") names no ref at all — so the caller passes the resolved FULL refs.
test('with baseRefs, a move of EITHER base ref in mode both moves the key', async () => {
  const fixture = createFixture();
  const { primary, worktree, run } = fixture;
  const identity = identityOf(fixture, worktree);
  const baseRefs = ['refs/heads/main', 'refs/remotes/origin/main'];
  run(primary, ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
  const keyWith = () => workspaceStatKey({ ...identity, baseRefs });

  const before = await keyWith();
  // The merge with main added an 11th fixed part (`refs/remotes/origin/<base>`, main's
  // comparison-base fix); this branch appends one part per resolved `baseRefs[]` entry AFTER it, so
  // the two additions do not double-stat (the 11th part is `MISSING` whenever `baseRef` is absent and
  // only `baseRefs` is passed — which is exactly the resolved-base call). `baseRefs` with two refs is
  // 11 fixed + 2 appended = 13.
  assert.equal(before.split('|').length, 13, 'two extra parts (one per base ref) after the 11 fixed');
  assert.equal(before.split('|').slice(0, 10).length, 10, 'the legacy 10-part prefix keeps its indexes');
  // A caller that still passes the single name keeps the 11-part key byte-for-byte (10 legacy parts +
  // main's origin-upstream part).
  assert.equal((await workspaceStatKey({ ...identity, baseRef: 'main' })).split('|').length, 11);

  await sleep(15);
  fs.writeFileSync(path.join(primary, 'main2.txt'), 'm\n');
  run(primary, ['add', 'main2.txt']);
  run(primary, ['commit', '-q', '-m', 'main two']);
  const afterHeads = await keyWith();
  assert.notEqual(afterHeads, before, 'moving refs/heads/main moves the key');

  await sleep(15);
  run(primary, ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
  assert.notEqual(await keyWith(), afterHeads, 'moving refs/remotes/origin/main moves the key');
});

test('workspaceStatKey refuses a base ref that could escape the repository', async () => {
  const fixture = createFixture();

  for (const baseRef of [null, '', '../evil', '/etc/passwd', 42]) {
    const parts = (await keyFor(fixture, baseRef)).split('|');
    assert.equal(parts[3], '-', `base heads part for ${JSON.stringify(baseRef)}`);
    assert.equal(parts[4], '-', `base remotes part for ${JSON.stringify(baseRef)}`);
    assert.equal(parts[10], '-', `base origin-upstream part for ${JSON.stringify(baseRef)}`);
  }

  const real = (await keyFor(fixture, 'main')).split('|');
  assert.notEqual(real[3], '-', 'a real base ref is stamped');
  assert.equal(real[4], '-', 'a ref that does not exist as a remote is still "-"');
  assert.equal(real[10], '-', 'no origin/main yet');
});

// lib/comparison-base.js may compare against origin/<base>, so a fetch that writes it must move
// the key (otherwise a stale ↑N badge would survive the fetch).
test('workspaceStatKey moves when refs/remotes/origin/<base> is written', async () => {
  const fixture = createFixture();
  const before = await keyFor(fixture, 'main');
  await new Promise(resolve => setTimeout(resolve, 15));
  fixture.run(fixture.primary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const after = await keyFor(fixture, 'main');
  assert.notEqual(after, before);
  assert.notEqual(after.split('|')[10], '-', 'the origin upstream of the base is stamped');
});

// ---------------------------------------------------------------------------------------------
// lib/comparison-base.js: a local main strictly behind origin/main must not make commits already on
// origin/main count as unique (the session-row ↑12 badge). Real temp repos; no network.
const { execFile } = require('node:child_process');
const { newerUpstreamBase } = require('../lib/comparison-base');
const createWorktreeGitObservation = require('../lib/worktree-git-observation');
const createWorktreeDivergence = require('../lib/worktree-divergence');
const { parseStatusPorcelainV2 } = require('../lib/git-status-v2')(() => Promise.resolve(''));

const GIT_ENV = sanitizedGitEnv({
  ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
});


const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env: sanitizedGitEnv(GIT_ENV), encoding: 'utf8' }).trim();
const gitAsync = (cwd, args) => new Promise((resolve, reject) => {
  execFile('git', args, { cwd, env: sanitizedGitEnv(GIT_ENV) }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
});
const gitSafe = (cwd, args) => gitAsync(cwd, args).then((out) => out.trim(), () => null);

function commit(cwd, file) {
  fs.writeFileSync(path.join(cwd, file), `${file}\n`);
  sh(cwd, 'add', file);
  sh(cwd, 'commit', '-q', '-m', file);
}

// origin has main with 3 commits; the clone's local main is reset back 2, so origin/main is a
// strict descendant of local main (the memda-oss shape). `upstream` controls branch.main.merge.
function repoBehind(name, { upstream = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-comparison-base-'));
  created.push(tmp);
  const origin = path.join(tmp, `${name}-origin`);
  fs.mkdirSync(origin);
  sh(origin, 'init', '-q', '-b', 'main');
  for (const file of ['a', 'b', 'c']) commit(origin, file);
  const clone = path.join(tmp, `${name}-clone`);
  execFileSync('git', ['clone', '-q', origin, clone], { env: sanitizedGitEnv(GIT_ENV) });
  sh(clone, 'reset', '-q', '--hard', 'HEAD~2');
  if (!upstream) sh(clone, 'branch', '--unset-upstream', 'main');
  sh(clone, 'checkout', '-q', '--detach', 'origin/main');
  return clone;
}

function observer() {
  return createWorktreeGitObservation({
    git: gitAsync, gitStrict: gitAsync, parseStatusPorcelainV2,
    resolveMainBranch: async () => 'main',
  });
}

test('HEAD == origin/main, local main behind it → nothing counted as unique', async () => {
  const clone = repoBehind('c1');
  const observation = await observer().observeWorktree(clone, undefined);
  assert.equal(observation.integration.state, 'known');
  assert.equal(observation.integration.patchUniqueCommits, 0);
  assert.equal(observation.integration.rawAhead, 0);
  // The branch resolves the base through its upstream (no explicit ref is named here): the fresher of local
  // main and its upstream is the upstream, so the label the count stands on is `origin/main`.
  // `baseTarget` keeps the branch NAME (`main`) — the projection's isMain reads that, not `baseRef`.
  assert.equal(observation.integration.baseRef, 'origin/main');
  assert.equal(observation.integration.baseTarget, 'main');
  assert.equal(observation.integration.comparedRef, 'origin/main');
  assert.equal(observation.integration.baseOid, sh(clone, 'rev-parse', 'origin/main'));

  // No explicit base ref → the divergence helper resolves through too (the production path; a
  // caller-named ref is counted literally instead, see integration-base.test.js "explicit base").
  const divergence = await createWorktreeDivergence({ gitSafe, gitStrict: gitAsync, maximumAhead: 500 })(clone, 'HEAD');
  assert.equal(divergence.ahead, 0, 'the worktree cards use the same base rule');
});

test('one real commit on top of origin/main still counts 1', async () => {
  const clone = repoBehind('c2');
  commit(clone, 'mine');
  // No explicit base ref: resolves the fresher base (`origin/main` here), so the one real commit
  // past the upstream counts 1. (An explicitly named `main` is counted literally — integration-base.
  // test.js "explicit base" locks that — so this test names no base, matching the production caller.)
  const observation = await observer().observeWorktree(clone);
  assert.equal(observation.integration.patchUniqueCommits, 1);
  assert.equal(observation.integration.rawAhead, 1);

  const divergence = await createWorktreeDivergence({ gitSafe, gitStrict: gitAsync, maximumAhead: 500 })(clone, 'HEAD');
  assert.equal(divergence.ahead, 1);
});

test('no configured upstream: origin/<name> is used only when it strictly contains local', async () => {
  const clone = repoBehind('nou', { upstream: false });
  const localOid = sh(clone, 'rev-parse', 'main');
  const picked = await newerUpstreamBase((args) => gitSafe(clone, args), 'main', localOid);
  assert.deepEqual(picked, { oid: sh(clone, 'rev-parse', 'origin/main'), ref: 'origin/main' });

  // Local main gains its own commit → diverged → the local tip stays the base.
  sh(clone, 'checkout', '-q', 'main');
  commit(clone, 'local-only');
  const diverged = await newerUpstreamBase((args) => gitSafe(clone, args), 'main', sh(clone, 'rev-parse', 'main'));
  assert.equal(diverged, null);
});

test('local main ahead of its upstream keeps the local tip', async () => {
  const clone = repoBehind('ahead');
  sh(clone, 'checkout', '-q', 'main');
  sh(clone, 'reset', '-q', '--hard', 'origin/main');
  commit(clone, 'unpushed');
  assert.equal(await newerUpstreamBase((args) => gitSafe(clone, args), 'main', sh(clone, 'rev-parse', 'main')), null);
});

test('a non-branch base (remote ref, oid) is left alone without a spawn', async () => {
  let spawns = 0;
  const run = async () => { spawns += 1; return null; };
  assert.equal(await newerUpstreamBase(run, 'refs/remotes/origin/main', 'x'.repeat(40)), null);
  assert.equal(await newerUpstreamBase(run, 'a'.repeat(40), 'a'.repeat(40)), null);
  assert.equal(spawns, 0);
});
