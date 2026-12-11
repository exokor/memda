'use strict';

const { after, afterEach, before, beforeEach, describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const {
  resolveWorktreeRepoRoot,
  resolveWorktreeRepoRootWithFallback,
  expandHomeCwd,
  _fail,
} = require('../lib/worktree-cwd');
// The HTTP face of the refusal. A
// fake `res` is enough here — the resolver writes the whole body itself (writeHead + end),
// so no server boot is needed to observe the status and the JSON.
const papiCapabilities = require('../server/parts/50-api-capabilities');

const CWD_NOT_A_GIT_WORK_TREE = 'cwd_not_a_git_work_tree';

function fakeRes() {
  return {
    status: 0,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
    end(body) { this.body = body === undefined ? null : JSON.parse(body); return this; },
  };
}

// The wrapper resolves its dependencies off the shared state object, which server/init/12.js
// attaches at boot (`S.resolveWorktreeRepoRoot = …`). A bare require leaves them undefined, so
// this file reproduces that ONE boot seam with the real resolver functions — the code under
// test is the production wrapper and the production resolver, nothing is stubbed.
const S = require('../server/state');
let _savedStateResolvers = null;

before(() => {
  _savedStateResolvers = {
    resolveWorktreeRepoRoot: S.resolveWorktreeRepoRoot,
    resolveWorktreeRepoRootWithFallback: S.resolveWorktreeRepoRootWithFallback,
  };
  S.resolveWorktreeRepoRoot = resolveWorktreeRepoRoot;
  S.resolveWorktreeRepoRootWithFallback = resolveWorktreeRepoRootWithFallback;
});

after(() => {
  if (!_savedStateResolvers) return;
  S.resolveWorktreeRepoRoot = _savedStateResolvers.resolveWorktreeRepoRoot;
  S.resolveWorktreeRepoRootWithFallback = _savedStateResolvers.resolveWorktreeRepoRootWithFallback;
  _savedStateResolvers = null;
});

async function resolveThroughApi(reqCwd, options = {}) {
  const res = fakeRes();
  const result = await papiCapabilities._resolveWorktreeApiCwdResult(res, reqCwd, undefined, options);
  return { res, result };
}

// A fixture that is NOT a repository, by its own boundary (a `.git` FILE that is not a
// `gitdir:` pointer) rather than by the host temp topology above it — same rule as the
// existing "rejects non-Git directories" test.
function mkNonRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-fx0-not-git-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, '.git'), 'invalid marker: this fixture is deliberately not a repository\n');
  return dir;
}

const dirs = [];

function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-cwd-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q', '--initial-branch=main'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['config', 'user.email', 'ctm@example.com'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['config', 'user.name', 'CTM Test'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { env: sanitizedGitEnv(), cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  execFileSync('git', ['add', '.'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { env: sanitizedGitEnv(), cwd: dir });
  return fs.realpathSync(dir);
}

afterEach(() => {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  dirs.length = 0;
});

describe('resolveWorktreeRepoRoot', () => {
  test('accepts an external Git repo and returns its canonical root', async () => {
    const repo = mkRepo();
    const result = await resolveWorktreeRepoRoot(repo);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.cwd, repo);
  });

  test('normalizes a nested project cwd to the repository root', async () => {
    const repo = mkRepo();
    const nested = path.join(repo, 'src', 'app');
    fs.mkdirSync(nested, { recursive: true });
    const result = await resolveWorktreeRepoRoot(nested);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.cwd, repo);
  });

  test('normalizes a linked worktree cwd back to the primary worktree root', async () => {
    const repo = mkRepo();
    const linked = path.join(repo, '.claude', 'worktrees', 'feature-a');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature-a', linked], { env: sanitizedGitEnv(), cwd: repo });
    const nested = path.join(linked, 'docs');
    fs.mkdirSync(nested);
    const result = await resolveWorktreeRepoRoot(nested);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.cwd, repo);
    assert.strictEqual(result.worktreeRoot, fs.realpathSync(linked));
    assert.strictEqual(result.requestedCwd, fs.realpathSync(nested));
    const copiedMarker = fs.readFileSync(path.join(linked, '.git'), 'utf8');
    const preserved = linked + '-preserved';
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-forged-marker-'));
    fs.renameSync(linked, preserved);
    fs.writeFileSync(path.join(outside, '.git'), copiedMarker);
    fs.symlinkSync(outside, linked);
    try {
      const forged = await resolveWorktreeRepoRoot(linked, { fresh: true, strictRegistration: true });
      assert.strictEqual(forged.ok, false);
    } finally {
      fs.unlinkSync(linked);
      fs.renameSync(preserved, linked);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('rejects non-Git directories with a clear error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-not-git-'));
    dirs.push(dir);
    // an explicit INVALID `.git` FILE, so this fixture's "not a repository" verdict
    // comes from its own boundary rather than relying on the host temp topology above it.
    fs.writeFileSync(path.join(dir, '.git'), 'invalid marker: this fixture is deliberately not a repository\n');
    const result = await resolveWorktreeRepoRoot(dir);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /Git work tree/);
  });

  test('falls back to a valid repo root for read-only list hints', async () => {
    const repo = mkRepo();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-not-git-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, '.git'), 'invalid marker: this fixture is deliberately not a repository\n');
    const result = await resolveWorktreeRepoRootWithFallback(dir, repo);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.cwd, repo);
    assert.strictEqual(result.fallbackUsed, true);
    assert.match(result.fallbackReason, /Git work tree/);
    assert.strictEqual(result.requestedCwd, dir);
  });

  test('rejects literal tilde cwd values before Git sees them', async () => {
    const result = await resolveWorktreeRepoRoot('~/ws/project');
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /absolute path/);
  });
  test('reports repository identity: commonDir and isPrimaryWorktree', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'sub'));
    const wt1 = path.join(path.dirname(repo), `${path.basename(repo)}-wt1`);
    dirs.push(wt1);
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt1', wt1], { env: sanitizedGitEnv(), cwd: repo });
    const opts = { fresh: true, strictRegistration: true };
    const primary = await resolveWorktreeRepoRoot(path.join(repo, 'sub'), opts);
    assert.strictEqual(primary.ok, true);
    assert.strictEqual(primary.isPrimaryWorktree, true);
    assert.strictEqual(primary.commonDir, fs.realpathSync(path.join(repo, '.git')));
    const linked = await resolveWorktreeRepoRoot(wt1, opts);
    assert.strictEqual(linked.ok, true);
    assert.strictEqual(linked.isPrimaryWorktree, false);
    assert.strictEqual(linked.commonDir, primary.commonDir);
  });

  test('a hand-written.git file pointing at a real worktree registration is rejected', async () => {
    const repo = mkRepo();
    const wt1 = path.join(path.dirname(repo), `${path.basename(repo)}-wt1b`);
    dirs.push(wt1);
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt1b', wt1], { env: sanitizedGitEnv(), cwd: repo });
    const forged = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-forged-'));
    dirs.push(forged);
    const registration = path.join(repo, '.git', 'worktrees', path.basename(wt1));
    fs.writeFileSync(path.join(forged, '.git'), `gitdir: ${registration}\n`);
    const result = await resolveWorktreeRepoRoot(forged, { fresh: true, strictRegistration: true });
    assert.strictEqual(result.ok, false);
  });
});

// Every cwd
// refusal names its class. The status stays 400, the human `error` string is unchanged,
// and the body gains `code` (+ `cwd`, and `hint` for the one class that is not a user
// error). Five codes and no others.
describe('cwd refusal codes', () => {
  test('a non-git cwd is 400 with code cwd_not_a_git_work_tree, the unchanged error, cwd and a hint', async () => {
    const dir = mkNonRepo();
    const { res } = await resolveThroughApi(dir);
    assert.strictEqual(res.status, 400);
    // The human string is a compatibility surface: anything string-matching it keeps working.
    assert.strictEqual(res.body.error, 'cwd must be inside a Git work tree');
    assert.strictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    assert.strictEqual(res.body.cwd, dir);
    assert.strictEqual(typeof res.body.hint, 'string');
    assert.ok(res.body.hint.length > 0, 'hint must be non-empty');
  });

  test('a relative cwd is 400 with its own code, never cwd_not_a_git_work_tree', async () => {
    const { res } = await resolveThroughApi('relative/path');
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'cwd must be an absolute path');
    assert.strictEqual(res.body.code, 'cwd_not_absolute');
    assert.notStrictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    assert.strictEqual(res.body.cwd, 'relative/path');
    assert.strictEqual(res.body.hint, undefined, 'a genuine input error gets no hint');
  });

  test('a literal-tilde cwd is 400 with cwd_not_absolute', async () => {
    const { res } = await resolveThroughApi('~/ws/project');
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /absolute path with no `~`/);
    assert.strictEqual(res.body.code, 'cwd_not_absolute');
    assert.notStrictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    assert.strictEqual(res.body.cwd, '~/ws/project');
    assert.strictEqual(res.body.hint, undefined);
  });

  test('a missing path is 400 with cwd_missing', async () => {
    const missing = path.join(os.tmpdir(), `ctm-wt-fx0-missing-${process.pid}-${Date.now()}`);
    const { res } = await resolveThroughApi(missing);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'cwd does not exist');
    assert.strictEqual(res.body.code, 'cwd_missing');
    assert.notStrictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    assert.strictEqual(res.body.cwd, missing);
    assert.strictEqual(res.body.hint, undefined);
  });

  test('an existing file (not a directory) is 400 with cwd_not_a_directory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-fx0-file-'));
    dirs.push(dir);
    const file = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(file, 'x\n');
    // A literal-tilde-free absolute path that exists but is not a directory: the resolver
    // stat()s the path as given, so a `.git`-free file reaches the isDirectory check.
    const { res } = await resolveThroughApi(file);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'cwd must be a directory');
    assert.strictEqual(res.body.code, 'cwd_not_a_directory');
    assert.notStrictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    assert.strictEqual(res.body.cwd, file);
    assert.strictEqual(res.body.hint, undefined);
  });

  test('no cwd at all is 400 with cwd_required (the resolver leg the wrapper re-emits)', async () => {
    // _resolveWorktreeApiCwdResult substitutes S._projectRoot when reqCwd is falsy, so the
    // wrapper itself cannot produce this class; the status it would forward is the resolver's.
    for (const empty of ['', '   ']) {
      const result = await resolveWorktreeRepoRoot(empty);
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.status, 400);
      assert.strictEqual(result.error, 'cwd is required');
      assert.strictEqual(result.code, 'cwd_required');
      assert.notStrictEqual(result.code, CWD_NOT_A_GIT_WORK_TREE);
    }
  });

  test('fail() requires its code — omitting it throws a TypeError', () => {
    assert.strictEqual(typeof _fail, 'function', 'fail() must be exported for direct assertion');
    assert.throws(() => _fail('cwd does not exist'), TypeError);
    assert.throws(() => _fail('cwd does not exist', 400), TypeError);
    assert.throws(() => _fail('cwd does not exist', 400, ''), TypeError);
    assert.throws(() => _fail('cwd does not exist', 400, null), TypeError);
    const ok = _fail('cwd does not exist', 400, 'cwd_missing');
    assert.strictEqual(ok.code, 'cwd_missing');
    assert.strictEqual(ok.status, 400);
  });

  test('_worktreeErrorPayload carries a resolver-shaped code through (sync/async shapes agree)', () => {
    const payload = papiCapabilities._worktreeErrorPayload({ code: 'cwd_missing', message: 'cwd does not exist' }, 'branch');
    assert.strictEqual(payload.error, 'cwd does not exist');
    assert.strictEqual(payload.code, 'cwd_missing');
  });
});

// The PROBE must judge the folder the CREATE will
// use, and `lib/session-create/prepared.js:253` already expands a leading `~` against the server HOME
// for the launch cwd — so a probe that refused the literal tilde answered "not a repository" for a
// folder that IS one: a `cwd_not_absolute` (which the client's `_nsProbeFailed` reads as UNKNOWN and
// leaves "Use Worktree" ENABLED) or a `cwd_not_a_git_work_tree` for a folder that is a real repo.
// Only the READ path expands. The `resolveWorktreeRepoRoot` refusal pinned above still stands, so a
// worktree is never CREATED under a literal `~`.
describe('a `~` project folder gets the same verdict as its expanded path (temp HOME)', () => {
  let home;
  let savedHome;

  before(() => {
    savedHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-tilde-home-'));
    process.env.HOME = home;
  });
  after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (home) fs.rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  /**
   * A real repo INSIDE the temp HOME, so `~/<rel>` and its expansion name the same folder. `git init`
   * alone is a repository: `inspectGitMarker` proves identity from the `.git` marker's own HEAD /
   * objects / refs (lib/worktree-cwd.js:52-62), so no commit and no identity config are needed — and
   * none of the temp HOME's own git config is read.
   */
  function mkRepoUnder(rel) {
    const dir = path.join(home, rel);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '--initial-branch=main'], { env: sanitizedGitEnv(), cwd: dir });
    return fs.realpathSync(dir);
  }

  test('`~/<git repo>` answers a git verdict (the probe leg prepared.js:253 feeds)', async () => {
    const repo = mkRepoUnder(path.join('ws', 'tilde-repo'));
    const result = await resolveWorktreeRepoRootWithFallback('~/ws/tilde-repo', home, { home });
    assert.strictEqual(result.ok, true, `expected a git verdict, got ${JSON.stringify(result)}`);
    assert.strictEqual(result.fallbackUsed, false, 'the folder itself is the repository — no fallback');
    assert.strictEqual(result.cwd, repo, 'the verdict names the folder the create will use');
  });

  test('the list probe through the API answers for `~/<git repo>` too (real HOME expansion)', async () => {
    const repo = mkRepoUnder(path.join('ws', 'api-repo'));
    const { result } = await resolveThroughApi('~/ws/api-repo', { fallbackToProjectRoot: true });
    assert.ok(result, 'a git folder must not be refused');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.fallbackUsed, false);
    assert.strictEqual(result.cwd, repo);
  });

  test('`~/<non-git>` answers the not-a-git-work-tree class, never the tilde refusal', async () => {
    const plain = path.join(home, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, '.git'), 'invalid marker: this fixture is deliberately not a repository\n');
    const { res, result } = await resolveThroughApi('~/plain', { fallbackToProjectRoot: true });
    if (result) {
      // The probe re-rooted onto the server's own project (the read-only fallback): still the same class.
      assert.strictEqual(result.code, CWD_NOT_A_GIT_WORK_TREE);
    } else {
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    }
    assert.notStrictEqual(res.body && res.body.code, 'cwd_not_absolute');
  });

  test('an absolute cwd is unchanged, and the rule itself is exactly `~`, `~/`, `~\\`', () => {
    const repo = mkRepoUnder('abs-repo');
    assert.strictEqual(expandHomeCwd(repo, home), repo, 'a non-tilde path is returned untouched');
    assert.strictEqual(expandHomeCwd('~/ws/x', '/h'), '/h/ws/x');
    assert.strictEqual(expandHomeCwd('~', '/h'), '/h');
    assert.strictEqual(expandHomeCwd('~\\ws\\x', 'C:\\Users\\a'), 'C:\\Users\\a\\ws\\x');
    assert.strictEqual(expandHomeCwd('~other/x', '/h'), '~other/x', 'a bare `~word` is never a home reference');
    assert.strictEqual(expandHomeCwd('/abs/path', '/h'), '/abs/path');
    assert.strictEqual(expandHomeCwd(undefined, '/h'), undefined);
  });

  test('a non-tilde-absolute resolve is byte-for-byte what it was (no fallback, same root)', async () => {
    const repo = mkRepoUnder('plain-abs');
    const direct = await resolveWorktreeRepoRootWithFallback(repo, home, { home });
    assert.strictEqual(direct.ok, true);
    assert.strictEqual(direct.fallbackUsed, false);
    assert.strictEqual(direct.cwd, repo);
  });
});

// The probe's OWN answer for a folder the user spelled `~/…`.
// The New Session gate decides "the folder you typed IS the primary checkout" by comparing the
// server's `requestedCwdResolved` with its `cwd` (the repo root) — the typed field cannot be compared
// against the expanded root, and no client can expand `~`, because the folder's machine may be a box
// whose HOME the client does not know. So the probe must report the server-resolved
// `requestedCwdResolved` alongside `cwd`, or the same folder spelled absolutely and as `~/…`
// classifies differently.
describe('the probe payload names the server-resolved requested cwd', () => {
  const phandleKill = require('../server/parts/39-handle-kill');
  const computeWorktree = require('../server/parts/51-compute-worktree');
  let home;
  let savedHome;
  let savedRichWorktrees;

  before(() => {
    savedHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-scratch-home-'));
    process.env.HOME = home;
    // The payload's worktree LIST needs real git calls; the verdict under test does not, so the
    // off-main read is stubbed to an empty list (the same in-memory seam shape this file already uses
    // for `S.resolveWorktreeRepoRoot*`).
    savedRichWorktrees = phandleKill._cachedRichWorktrees;
    phandleKill._cachedRichWorktrees = async () => [];
  });
  after(() => {
    phandleKill._cachedRichWorktrees = savedRichWorktrees;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  /** The 200 payload `GET /api/worktrees?cwd=<value>` writes, with the real resolver and the real route. */
  async function listThroughApi(reqCwd) {
    const res = fakeRes();
    await computeWorktree.apiListWorktrees(
      { url: '/api/worktrees?cwd=' + encodeURIComponent(reqCwd) },
      res,
    );
    assert.strictEqual(res.status, 200, 'a resolvable folder is a 200');
    return res.body;
  }

  function mkRepoUnderHome(rel) {
    const dir = path.join(home, rel);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '--initial-branch=main'], { env: sanitizedGitEnv(), cwd: dir });
    return fs.realpathSync(dir);
  }

  test('`~/<repo>` answers the expanded folder as `requestedCwdResolved`, exactly like the absolute spelling', async () => {
    const repo = mkRepoUnderHome(path.join('ws', 'wt-repo'));

    const tilde = await listThroughApi('~/ws/wt-repo');
    assert.strictEqual(tilde.gitTracked, true);
    assert.strictEqual(tilde.cwd, repo, 'the verdict still names the folder the create will use');
    assert.strictEqual(tilde.requestedCwdResolved, repo, 'the gate compares THIS with `cwd`');

    const absolute = await listThroughApi(repo);
    assert.strictEqual(absolute.requestedCwdResolved, repo, 'the absolute spelling answers identically');
    assert.strictEqual(absolute.requestedCwdResolved, tilde.requestedCwdResolved, 'one folder, one answer');
  });

  test('a folder BELOW the repo root reports it as a subdirectory, not as the root', async () => {
    const repo = mkRepoUnderHome(path.join('ws', 'wt-sub'));
    const sub = path.join(repo, 'app');
    fs.mkdirSync(sub);
    const body = await listThroughApi('~/ws/wt-sub/app');
    assert.strictEqual(body.cwd, repo, 'the repository root is the repo root');
    assert.strictEqual(body.requestedCwdResolved, fs.realpathSync(sub), 'and the requested folder is itself');
  });
});

// The New Session "Use Worktree" gate and the worktree
// panel share `GET /api/worktrees`, but only the panel wants the LISTING. The gate wants the
// VERDICT — `gitTracked` / `code` / `hint` — which `_resolveWorktreeApiCwdResult` has already
// resolved from the filesystem before any Git process runs. On a non-git folder the listing below
// it describes a DIFFERENT folder (the fallback project root), so a gate probe that waits on
// it is pure starvation: on a checkout holding thousands of worktrees that cold fan-out costs tens of
// seconds, and a browser case can time out on its own expect rather than ever
// reading it. `?verdict=1` is the gate's lane: a non-git folder answers from the fact already
// known, and EVERY other caller — the panel, and the gate on a folder that IS a work tree, whose
// recommendation still reads `worktrees` — is untouched.
//
// The listing is injected here through the same in-memory module seam the cwd-probe block above uses.
// The gate-lane stub THROWS instead of hanging, so the pre-fix behaviour is a named assertion
// failure ("the verdict lane consulted the rich listing") rather than a silent timeout.
describe('the availability probe answers the verdict without the rich listing', () => {
  const phandleKill = require('../server/parts/39-handle-kill');
  const computeWorktree = require('../server/parts/51-compute-worktree');
  let savedRichWorktrees;
  let savedProjectRoot;
  let savedSessions;
  let richCalls;

  beforeEach(() => {
    savedRichWorktrees = phandleKill._cachedRichWorktrees;
    savedProjectRoot = S._projectRoot;
    savedSessions = S.sessions;
    richCalls = 0;
    // The fallback leg resolves `S._projectRoot` as a real repository, and the decoration loop
    // reads `S.sessions`; neither is attached by a bare require (the cwd-probe block above relies on the
    // same seam for the resolvers).
    S.sessions = new Map();
  });

  afterEach(() => {
    phandleKill._cachedRichWorktrees = savedRichWorktrees;
    S._projectRoot = savedProjectRoot;
    S.sessions = savedSessions;
  });

  /** One real route call, through the shipped handler, with a fake `res`. */
  async function listRaw(url) {
    const res = fakeRes();
    await computeWorktree.apiListWorktrees({ url }, res);
    return res;
  }

  test('a non-git folder on the gate lane answers while the listing is never consulted', async () => {
    S._projectRoot = mkRepo();
    const folder = mkNonRepo();
    phandleKill._cachedRichWorktrees = () => {
      richCalls += 1;
      throw new Error('the gate lane consulted the rich listing');
    };

    const res = await listRaw('/api/worktrees?cwd=' + encodeURIComponent(folder) + '&verdict=1');

    assert.strictEqual(res.status, 200, 'a usable non-repo folder is a 200');
    assert.strictEqual(res.body.gitTracked, false, 'the verdict is the folder the user typed');
    assert.strictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    assert.strictEqual(typeof res.body.hint, 'string');
    assert.ok(res.body.hint.length > 0, 'the hint the client renders is still non-empty');
    assert.strictEqual(res.body.fallbackCwd, S._projectRoot, 'the fallback root is still named');
    assert.strictEqual(res.body.cwdWarning.requestedCwd, folder, 'the warning still names the typed folder');
    assert.strictEqual(res.body.requestedCwdResolved, undefined,
      'the fallback answer never claims the requested folder was resolved as a work tree');
    assert.ok(Array.isArray(res.body.worktrees), 'the payload keeps the field the panel reads');
    assert.strictEqual(richCalls, 0, 'the gate lane never consulted the rich listing');
  });

  test('the same non-git folder WITHOUT the flag still carries the fallback listing (the panel lane)', async () => {
    S._projectRoot = mkRepo();
    const folder = mkNonRepo();
    phandleKill._cachedRichWorktrees = async () => { richCalls += 1; return []; };

    const res = await listRaw('/api/worktrees?cwd=' + encodeURIComponent(folder));

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.gitTracked, false);
    assert.strictEqual(res.body.code, CWD_NOT_A_GIT_WORK_TREE);
    assert.ok(Array.isArray(res.body.worktrees), 'the panel payload is still there');
    assert.strictEqual(richCalls, 1, 'the panel lane still asks for the listing');
  });

  test('a folder that IS a work tree keeps its listing on the gate lane (the recommendation reads it)', async () => {
    const repo = mkRepo();
    S._projectRoot = repo;
    phandleKill._cachedRichWorktrees = async () => { richCalls += 1; return []; };

    const res = await listRaw('/api/worktrees?cwd=' + encodeURIComponent(repo) + '&verdict=1');

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.gitTracked, true);
    assert.strictEqual(res.body.requestedCwdResolved, repo, 'the comparison input is still published');
    assert.ok(Array.isArray(res.body.worktrees), 'a git folder answers with the listing the gate recommends from');
    assert.strictEqual(richCalls, 1, 'only the non-git branch short-circuits');
  });
});
