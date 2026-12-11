'use strict';

// 2026-11-12 fix: `POST /api/landing/submit { worktree }` names ANOTHER worktree of the CALLER
// SESSION's own repository for the submit to run in. Before this, an unknown `cwd`/`worktree` body
// key was dropped by the caller (memda_landing_submit) and the session's OWN worktree branch was
// queued instead. The route now resolves and BINDS the path to the session's repository:
//   * a real worktree of the same repository runs the CLI THERE (its branch and tip are queued);
//   * a worktree of a DIFFERENT repository is 400 `worktree_foreign_repo`;
//   * a path that does not exist (or is not a git worktree) is 400 `worktree_invalid`;
//   * a non-string value is 400 `worktree_invalid`;
//   * no `worktree` at all is byte-for-byte the old behaviour (the session's own worktree).
//
// The fixtures are throwaway temp repos (tests/helpers/git-repo-fixture.js -- the shared spawn
// owner, so this file stays unit-tier and never imports child_process itself). The CLI run
// dependency is injected, so these cases prove the ROUTING (which directory the CLI would run in)
// without spawning the real child; the branch/tip end-to-end case lives in
// tests-integration/landing-ctm-api.test.js.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeGitRepo, makeRepoTracker } = require('./helpers/git-repo-fixture');
const landingApi = require('../lib/api/landing');

const tracker = makeRepoTracker();
// The worktree roots live under os.tmpdir() (the hermetic runner redirects it per child); the repo
// dirs come from the shared fixture helper, which cleans up through the tracker.
const baseDirs = [];
after(() => {
  tracker.cleanup();
  for (const dir of baseDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpBase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-submit-wt-'));
  baseDirs.push(dir);
  return dir;
}

// A repository with a committed base and TWO linked worktrees, each on its own branch.
function makeRepoWithWorktrees() {
  const base = tmpBase();
  const repo = tracker.make({ branch: 'main' });
  const wtA = path.join(base, 'wt-a');
  const wtB = path.join(base, 'wt-b');
  repo.git('worktree', 'add', '-q', '-b', 'feat-a', wtA, 'main');
  repo.git('worktree', 'add', '-q', '-b', 'feat-b', wtB, 'main');
  return { repo: repo.dir, wtA: fs.realpathSync(wtA), wtB: fs.realpathSync(wtB) };
}

function fakeRes() {
  const res = { statusCode: null, headers: null, body: '' };
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.end = (body) => { res.body = body; };
  return res;
}

const bodyOf = (res) => JSON.parse(res.body);

function configure(overrides = {}) {
  const calls = { submit: [] };
  landingApi.configure({
    sendJsonResponse: (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); },
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody === undefined ? '{}' : req.rawBody),
    sessionById: () => null,
    worktreePathForSession: (session) => session.worktree_path || session.cwd || null,
    runLandSubmit: async (args) => { calls.submit.push(args); return { ok: true, payload: { ok: true, jobId: 'sub-1' } }; },
    ...overrides,
  });
  return calls;
}

function submit(rawBody) {
  const res = fakeRes();
  return landingApi.handleLandingSubmit({ rawBody: JSON.stringify(rawBody) }, res).then(() => res);
}

describe('/api/landing/submit worktree binding', () => {
  test('worktree = another worktree of the session repo runs the CLI THERE', async () => {
    const { wtA, wtB } = makeRepoWithWorktrees();
    const calls = configure({ sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: wtA } : null) });
    const res = await submit({ session: 'sa', worktree: wtB });
    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(calls.submit, [{ cwd: wtB, sessionId: 'sa' }]);
    assert.notStrictEqual(calls.submit[0].cwd, wtA, 'the session worktree is NOT used');
  });

  test('worktree combines with branch/priority: the CLI runs there and gets the flags', async () => {
    const { wtA, wtB } = makeRepoWithWorktrees();
    const calls = configure({ sessionById: () => ({ id: 'sa', worktree_path: wtA }) });
    const res = await submit({ session: 'sa', worktree: wtB, branch: 'feat-b', priority: 'high', reason: 'r' });
    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(calls.submit, [{ cwd: wtB, sessionId: 'sa', branch: 'feat-b', priority: 'high', reason: 'r' }]);
  });

  test('a worktree of a DIFFERENT repository is 400 worktree_foreign_repo and never runs the CLI', async () => {
    const { wtA } = makeRepoWithWorktrees();
    const foreign = tracker.make({ branch: 'main' });
    const calls = configure({ sessionById: () => ({ id: 'sa', worktree_path: wtA }) });
    const res = await submit({ session: 'sa', worktree: foreign.dir });
    assert.strictEqual(res.statusCode, 400, res.body);
    assert.strictEqual(bodyOf(res).error, 'worktree_foreign_repo');
    assert.deepStrictEqual(calls.submit, [], 'a foreign worktree never reaches the CLI');
  });

  test('a non-existent path is 400 worktree_invalid and never runs the CLI', async () => {
    const { wtA } = makeRepoWithWorktrees();
    const calls = configure({ sessionById: () => ({ id: 'sa', worktree_path: wtA }) });
    const res = await submit({ session: 'sa', worktree: path.join(wtA, '..', 'nope-does-not-exist') });
    assert.strictEqual(res.statusCode, 400, res.body);
    assert.strictEqual(bodyOf(res).error, 'worktree_invalid');
    assert.deepStrictEqual(calls.submit, []);
  });

  test('a plain directory that is not a git worktree is 400 worktree_invalid', async () => {
    const { wtA } = makeRepoWithWorktrees();
    const plain = tmpBase();
    const calls = configure({ sessionById: () => ({ id: 'sa', worktree_path: wtA }) });
    const res = await submit({ session: 'sa', worktree: plain });
    assert.strictEqual(res.statusCode, 400, res.body);
    assert.strictEqual(bodyOf(res).error, 'worktree_invalid');
    assert.deepStrictEqual(calls.submit, []);
  });

  test('a present non-string worktree is 400 worktree_invalid before any git child', async () => {
    const { wtA } = makeRepoWithWorktrees();
    const calls = configure({ sessionById: () => ({ id: 'sa', worktree_path: wtA }) });
    for (const bad of [2, { path: wtA }, [wtA], true]) {
      const res = await submit({ session: 'sa', worktree: bad });
      assert.strictEqual(res.statusCode, 400, `worktree ${JSON.stringify(bad)} must be refused`);
      assert.strictEqual(bodyOf(res).error, 'worktree_invalid');
    }
    assert.deepStrictEqual(calls.submit, []);
  });

  test('an explicit null or empty worktree is "not sent" — the session worktree is used', async () => {
    const { wtA } = makeRepoWithWorktrees();
    const calls = configure({ sessionById: () => ({ id: 'sa', worktree_path: wtA }) });
    for (const absent of [null, '']) {
      const res = await submit({ session: 'sa', worktree: absent });
      assert.strictEqual(res.statusCode, 200, res.body);
    }
    assert.deepStrictEqual(calls.submit, [{ cwd: wtA, sessionId: 'sa' }, { cwd: wtA, sessionId: 'sa' }]);
  });

  test('a body without worktree is byte-for-byte the old call (session worktree, no new key)', async () => {
    const { wtA } = makeRepoWithWorktrees();
    const calls = configure({ sessionById: () => ({ id: 'sa', worktree_path: wtA }) });
    const res = await submit({ session: 'sa' });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(calls.submit, [{ cwd: wtA, sessionId: 'sa' }]);
    assert.equal('worktree' in calls.submit[0], false, 'no worktree key is invented for the CLI call');
  });
});

describe('resolveSubmitWorktree', () => {
  test('returns the realpath of a worktree of the session repository', async () => {
    const { wtA, wtB } = makeRepoWithWorktrees();
    const resolved = await landingApi.resolveSubmitWorktree({ cwd: wtA, worktree: wtB });
    assert.strictEqual(resolved, wtB);
  });

  test('a missing path throws worktree_invalid', async () => {
    const { wtA } = makeRepoWithWorktrees();
    await assert.rejects(
      () => landingApi.resolveSubmitWorktree({ cwd: wtA, worktree: path.join(wtA, 'missing') }),
      (error) => error.worktreeCode === 'worktree_invalid',
    );
  });

  test('a foreign-repo worktree throws worktree_foreign_repo', async () => {
    const { wtA } = makeRepoWithWorktrees();
    const foreign = tracker.make({ branch: 'main' });
    await assert.rejects(
      () => landingApi.resolveSubmitWorktree({ cwd: wtA, worktree: foreign.dir }),
      (error) => error.worktreeCode === 'worktree_foreign_repo',
    );
  });
});
