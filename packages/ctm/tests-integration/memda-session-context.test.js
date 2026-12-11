'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { resolveMemdaChatContext } = require('../lib/memda-session-context');
// The session-context module inventory: the route golden's generator (and the capability census
// that reads it) requires every lib/api/* module and calls its module-level register(), so the
// registration is asserted here, beside the other session-context module contracts. Nothing in
// this file registers a GitHub route before the test below does, on purpose.
const {
  createGithubSessionApi,
  register: registerGithubSessionInventory,
} = require('../lib/api/github-account-sessions');
const { listRegisteredRoutes } = require('../lib/api-router');
// The real, default `git remote get-url origin` probe the launch path falls back to, plus the
// shared sanitizedGitEnv() helper every test that spawns its own `git` must route through
const { defaultReadOrigin } = require('../lib/github-session-context');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

test('Memda chat context keeps the Memda session cwd as the tool project root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-root-'));
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-worktree-'));
  try {
    const result = resolveMemdaChatContext({
      session: { id: 'memda-1', label: 'Memda', cwd: root },
      contextSession: { id: 'agent-1', label: 'coding agent', cwd: root, worktree_path: worktree },
    });
    assert.equal(result.cwd, path.resolve(root));
    assert.equal(result.source, 'memda_session');
    assert.equal(result.contextSessionId, 'agent-1');
    assert.equal(result.contextSessionLabel, 'coding agent');
    assert.equal(result.contextCwd, path.resolve(worktree));
    assert.equal(result.ignoredContextCwd, path.resolve(worktree));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('Memda chat context falls back to the Memda session cwd when no context session exists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-root-'));
  try {
    const result = resolveMemdaChatContext({
      session: { id: 'memda-1', label: 'Memda', cwd: root },
      contextSession: null,
    });
    assert.equal(result.cwd, path.resolve(root));
    assert.equal(result.source, 'memda_session');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Memda chat context ignores divergent requested cwd when a session cwd exists', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-project-'));
  const ambient = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-ambient-'));
  try {
    const result = resolveMemdaChatContext({
      session: { id: 'memda-1', label: 'Memda', cwd: project },
      requestedCwd: ambient,
    });
    assert.equal(result.cwd, path.resolve(project));
    assert.equal(result.source, 'memda_session');
    assert.equal(result.ignoredRequestedCwd, path.resolve(ambient));
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(ambient, { recursive: true, force: true });
  }
});

test('Memda chat context can fall back to context session when session cwd is unavailable', () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-worktree-'));
  try {
    const result = resolveMemdaChatContext({
      session: { id: 'memda-1', label: 'Memda', cwd: '/path/that/does/not/exist' },
      contextSession: { id: 'agent-1', label: 'coding agent', worktree_path: worktree },
    });
    assert.equal(result.cwd, path.resolve(worktree));
    assert.equal(result.source, 'context_worktree');
    assert.equal(result.contextSessionId, 'agent-1');
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('inventory: the module-level register() publishes exactly the two routes production serves', () => {
  const rows = () => listRegisteredRoutes().filter((route) => route.group === 'github-account-sessions');
  // The route golden's generator (and the capability census that reads it) requires every lib/api/*
  // module and calls its module-level register() -- a factory-only module is silently invisible.
  assert.equal(typeof registerGithubSessionInventory, 'function');
  assert.deepEqual(rows(), [], 'requiring the module registers nothing');
  createGithubSessionApi({}); // an unconfigured factory is inert: building it registers nothing
  assert.deepEqual(rows(), []);
  registerGithubSessionInventory();
  assert.deepEqual(rows(), [
    { group: 'github-account-sessions', method: 'GET', kind: 'exact', spec: '/api/sessions/github-account' },
    { group: 'github-account-sessions', method: 'POST', kind: 'regex', spec: '^\\/api\\/sessions\\/([^/]+)\\/github-account$' },
  ]);
});

// ── The real, DEFAULT origin probe ────────────────────────────────────
// `defaultReadOrigin` is the ONE bounded read-only `git remote get-url origin` probe the launch
// path falls back to (lib/github-session-context.js). Every other case in this repo injects a fake
// `getOrigin`/`readOrigin`, which proves the caller's plumbing but NOTHING about the real probe:
// its shared Git execution authority, its scrubbed child environment, or the readonly argv
// contract. The cases below run it against REAL temp repositories.
//
// Hermetic by construction: the fixture `git` calls all route their env through the shared
// sanitizedGitEnv() helper (tools/git-test-env.js), HOME/XDG_CONFIG_HOME point inside the temp root
// and GIT_CONFIG_GLOBAL at a temp EMPTY config (with GIT_CONFIG_NOSYSTEM=1), so no real account or
// user/system config can be read and no real repository can be reached. GIT_CEILING_DIRECTORIES
// bounds upward discovery at the temp root, so "not a repo" cannot accidentally resolve to an
// ancestor checkout on a host whose TMPDIR happens to live inside one.

const ORIGIN_SELECTED = 'https://github.com/example-org/selected.git';
const ORIGIN_FOREIGN = 'https://github.com/example-org/foreign.git';

/**
 * One fixture `git` call against a temp repo. The env ALWAYS goes through the shared
 * sanitizedGitEnv() helper first, so the fixture can never inherit the host's GIT_DIR/GIT_WORK_TREE
 * or its system config; `overlay` is applied AFTER that on purpose, so a case that needs one
 * deliberately hostile variable gets exactly that one, pointed at a temp fixture. The process
 * outcome is asserted, so a fixture that failed to start or exited non-zero can never be mistaken
 * for a probe result.
 */
function fixtureGit(cwd, args, baseEnv, overlay = null) {
  const result = spawnSync('git', args, {
    cwd,
    env: { ...sanitizedGitEnv(baseEnv), ...(overlay || {}) },
    encoding: 'utf8',
  });
  assert.equal(result.error, undefined, `fixture git ${args.join(' ')} could not start: ${result.error && result.error.message}`);
  assert.equal(result.status, 0, `fixture git ${args.join(' ')} failed (${result.status}): ${String(result.stderr || '').trim()}`);
  return result.stdout;
}

test('the default origin probe reads the cwd repo through the shared authority and scrubs a hostile GIT_DIR', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-probe-'));
  try {
    const homeDir = path.join(tempRoot, 'home');
    const xdgDir = path.join(tempRoot, 'xdg');
    const emptyConfig = path.join(tempRoot, 'empty-gitconfig');
    fs.mkdirSync(homeDir);
    fs.mkdirSync(xdgDir);
    fs.writeFileSync(emptyConfig, '');
    const baseEnv = {
      ...process.env,
      HOME: homeDir,
      XDG_CONFIG_HOME: xdgDir,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: tempRoot,
    };

    const selected = path.join(tempRoot, 'selected');
    const foreign = path.join(tempRoot, 'foreign');
    fs.mkdirSync(selected);
    fs.mkdirSync(foreign);
    for (const [dir, url] of [[selected, ORIGIN_SELECTED], [foreign, ORIGIN_FOREIGN]]) {
      fixtureGit(dir, ['init', '-q', '-b', 'main', '.'], baseEnv);
      fixtureGit(dir, ['remote', 'add', 'origin', url], baseEnv);
      assert.equal(fixtureGit(dir, ['remote', 'get-url', 'origin'], baseEnv).trim(), url,
        'the fixture repo must name its own origin');
    }

    // The POSITIVE CONTROL: the same hostile pair, re-added after sanitizing, does change the answer
    // of a raw fixture-git read -- so the assertion below is the probe's scrubbing, not luck.
    assert.equal(fixtureGit(selected, ['remote', 'get-url', 'origin'], baseEnv, {
      GIT_DIR: path.join(foreign, '.git'),
      GIT_WORK_TREE: foreign,
    }).trim(), ORIGIN_FOREIGN, 'the hostile env really does point at the other repository');

    // THE REGRESSION: the inherited environment names the FOREIGN repository, and the probe must
    // still answer with the SELECTED repo's own origin -- the scrubbed child environment decides.
    const hostile = {
      ...baseEnv,
      GIT_DIR: path.join(foreign, '.git'),
      GIT_WORK_TREE: foreign,
    };
    assert.equal(await defaultReadOrigin(selected, hostile), ORIGIN_SELECTED);

    // The same read in a clean environment, and the readonly contract: nothing was written, and the
    // other repo was never retargeted.
    assert.equal(await defaultReadOrigin(selected, baseEnv), ORIGIN_SELECTED);
    assert.equal(fixtureGit(selected, ['status', '--porcelain'], baseEnv).trim(), '',
      'the probe must leave the selected repo untouched');
    assert.equal(fixtureGit(foreign, ['remote', 'get-url', 'origin'], baseEnv).trim(), ORIGIN_FOREIGN,
      'the probe must never retarget the other repo');

    // Every documented failure shape is null: a directory that is not a repository, a directory that
    // does not exist, and an empty/absent cwd.
    const nonRepo = path.join(tempRoot, 'not-a-repo');
    fs.mkdirSync(nonRepo);
    assert.equal(await defaultReadOrigin(nonRepo, baseEnv), null, 'a non-repository cwd reads as null');
    assert.equal(await defaultReadOrigin(path.join(tempRoot, 'missing-dir'), baseEnv), null, 'a missing cwd reads as null');
    assert.equal(await defaultReadOrigin('', baseEnv), null, 'an empty cwd reads as null');
    assert.equal(await defaultReadOrigin(null, baseEnv), null, 'an absent cwd reads as null');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
