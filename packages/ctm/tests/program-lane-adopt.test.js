'use strict';

// @test-inputs: ../lib/program/lane-workspace.js ../lib/program/lane-create.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/api/programs.js ../lib/api/programs/

// `adopt` — an EM hands a
// HALF-DONE item to a lane in one call.
//
//   adopt.worktree  the lane runs in a worktree that already exists; an in-progress merge and
//                   uncommitted changes are KEPT (nothing resets, stashes or re-merges anything).
//   adopt.branch    the lane runs in the worktree that branch is checked out in, or in one CTM
//                   ATTACHES to it (`git worktree add <path> <branch>`, never `-b`).
//
// Tier: unit, but over the REAL filesystem and REAL git — the properties under test are git's own
// (MERGE_HEAD surviving, a branch being attached rather than re-cut), so the fixture is a real
// repository with a real conflicting merge in a real worktree. Only the launch, the git writer, the
// marker writer and the clock are spies, exactly as tests/program-lane-workspace.test.js does it.
//
// Fixture ids are invented; no home path and no machine name appears here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const gitUtils = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { prepareLaneWorkspace } = require('../lib/program/lane-workspace');
const { ProgramError } = require('../lib/program/staffing');
const programsApi = require('../lib/api/programs');
// `laneRefusalStatus` is exported by the handle-post part (not re-exported on the programs API), and this
// require resolves to the SAME module instance lib/api/programs.js loaded, so it is the live map.
const { laneRefusalStatus } = require('../lib/api/programs/parts/02-handle-post');

const AT = '2026-11-19T00:00:00.000Z';
const PROGRAM = 'prg_00000000000000a1';
const TICKET = 'lane_00000000000000a1';
const EM = 'sess-em';

const TEMP_DIRS = [];
test.after(() => {
  for (const dir of TEMP_DIRS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } }
});

/** The `refuse` the callers pass: the module's own ProgramError factory (lane-create.js#refuse). */
function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

/** Real `git`, real temp folder, a sanitized env (never the ambient GIT_DIR — see tools/git-test-env.js). */
async function runGit(cwd, args) {
  return gitUtils.git(cwd, args, undefined, { env: sanitizedGitEnv() });
}

/** `git rev-parse <ref>` in `cwd`, or '' when it does not resolve. */
async function revParse(cwd, ref) {
  try {
    return String(await runGit(cwd, ['rev-parse', ref])).trim();
  } catch {
    return '';
  }
}

/** A real repository with one commit on `main` holding `file.txt`. */
async function initRepo() {
  const repo = mkTemp('ctm-adopt-repo-');
  await runGit(repo, ['init', '-q', '--initial-branch=main']);
  await runGit(repo, ['config', 'user.email', 'ctm@test']);
  await runGit(repo, ['config', 'user.name', 'CTM Test']);
  fs.writeFileSync(path.join(repo, 'file.txt'), 'base\n');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

/** A commit on a NEW branch off HEAD, rewriting `file.txt` — two of these conflict on merge. */
async function commitOnNewBranch(repo, branch, contents) {
  await runGit(repo, ['checkout', '-q', '-b', branch]);
  fs.writeFileSync(path.join(repo, 'file.txt'), contents);
  await runGit(repo, ['commit', '-q', '-am', branch]);
  return branch;
}

/** The number of registered worktrees of `repo` — the cheap proof that nothing was created/removed. */
async function worktreeCount(repo) {
  const listing = String(await runGit(repo, ['worktree', 'list', '--porcelain']));
  return listing.split('\n').filter((line) => line.startsWith('worktree ')).length;
}

/**
 * The fixture: a repo whose `holding` and `others` branches both rewrite `file.txt`, a worktree on
 * `holding` with `git merge others` STOPPED on the conflict (MERGE_HEAD present), and one uncommitted
 * file beside it.
 * @returns {Promise<{repo:string, worktree:string, dirtyFile:string, dirtyBytes:string}>}
 */
async function conflictingWorktree() {
  const repo = await initRepo();
  await commitOnNewBranch(repo, 'others', 'others\n');
  await runGit(repo, ['checkout', '-q', 'main']);
  await commitOnNewBranch(repo, 'holding', 'holding\n');
  // Back to `main` first: a branch can be checked out in exactly one worktree, and `holding` is about to
  // be checked out in the adopt fixture's own worktree.
  await runGit(repo, ['checkout', '-q', 'main']);
  const worktree = path.join(mkTemp('ctm-adopt-wt-'), 'wt');
  await runGit(repo, ['worktree', 'add', '-q', worktree, 'holding']);
  // A REAL conflict: `git merge` exits non-zero and leaves MERGE_HEAD behind. `git()` resolves stdout on
  // a non-zero exit (git-utils' allowStdoutOnError), but an empty-stdout failure would reject — either
  // way the conflict is the point, not an error here.
  try {
    await runGit(worktree, ['merge', '--no-edit', 'others']);
  } catch { /* expected: the merge conflicts */ }
  assert.notEqual(await revParse(worktree, 'MERGE_HEAD'), '', 'the fixture really is mid-merge');
  const dirtyFile = path.join(worktree, 'in-progress.txt');
  const dirtyBytes = 'half-written work\n';
  fs.writeFileSync(dirtyFile, dirtyBytes);
  return { repo, worktree, dirtyFile, dirtyBytes };
}

// --- the store/launch fixture world, shared with tests/program-lane-workspace.test.js ----------------

const Database = require('better-sqlite3');
const { createProgramStore } = require('../lib/storage/program-store');
const laneCreate = require('../lib/program/lane-create');
// The `program_adopt` door itself (its local half), driven over the same in-memory store.
const { adoptSession } = require('../lib/program/program-ops');
const { getLane, getMember } = require('../lib/program/store-read');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** A machine row shaped exactly as lib/program/placement.js reads it. */
function machine(overrides = {}) {
  return {
    id: '',
    healthy: true,
    harnesses: { 'claude-code': { installed: true, authed: true }, 'codex-cli': { installed: true, authed: true } },
    repos: [],
    sample: { load1: 1, cores: 10, memUsedBytes: 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 1 } },
    ...overrides,
  };
}

function staffingRow() {
  return {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null } },
    placement: { prefer_not: [] },
    set_by: [],
  };
}

/** One program (EM = `sess-em`) over the REAL store, with its own settings row for the staffing read. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const settings = { staffing_defaults: staffingRow() };
  const getSetting = (key, def) => (key in settings ? settings[key] : def);
  // The route door reads its store through a `dbModule` handle (lib/api/programs/parts/02-handle-post.js
  // #coreHandle / #programMutate), so the same in-memory db is exposed under both names it looks for.
  const dbModule = {
    db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting,
    flushWal: () => {},
  };
  return { db, programId, mutate, getSetting, dbModule };
}

function launchSpies() {
  const calls = { create: [], submit: [], records: [] };
  return {
    calls,
    createSession: async (msg) => { calls.create.push(msg); return { id: msg.id }; },
    submitPrompt: async (args) => { calls.submit.push(args); return { ok: true }; },
    recordBriefSubmission: async (args) => { calls.records.push(args); return { message_id: args.messageId }; },
  };
}

/** The lane-create args for THIS program, with the folder under test named explicitly. */
function laneArgs(programId, repoRoot, overrides = {}) {
  return {
    program_id: programId,
    caller_session_id: EM,
    slug: 'lane-alpha',
    lane_class: 'implementation',
    why_session: 'multi_wp',
    scope_md: 'Continue the half-done piece.',
    source_md: 'source bytes',
    repo_root: repoRoot,
    ...overrides,
  };
}

/** The same deps tests/program-lane-workspace.test.js injects: launch, worktree, marker, clock. */
function depsFor(w, spies, repo, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: w.getSetting, listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]) },
    machines: [machine({ repos: repo ? [repo] : [] })],
    launchDeps: {
      createSession: spies.createSession, submitPrompt: spies.submitPrompt,
      recordBriefSubmission: spies.recordBriefSubmission,
    },
    now: () => new Date(AT),
    // No git writer at all: an adopted workspace must never ask for one.
    ...overrides,
  };
}

function laneCountOf(w) {
  return w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n;
}

function laneRowOf(w, ticketId) {
  return w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

/** The brief the launch received (the last argv element, exactly as lane-launch builds it). */
function briefOf(spies) {
  const argv = spies.calls.create[0].args;
  return argv[argv.length - 1];
}

// --- Adopting a worktree mid-merge keeps everything ------------------------------------------

test('adopting a worktree with MERGE_HEAD and a dirty file runs the lane there and changes nothing', async () => {
  const { repo, worktree, dirtyFile, dirtyBytes } = await conflictingWorktree();
  const w = world();
  const spies = launchSpies();
  const worktrees = [];
  const worktreeReal = fs.realpathSync(worktree);
  const headBefore = await revParse(worktree, 'HEAD');
  const mergeHeadBefore = await revParse(worktree, 'MERGE_HEAD');
  const statusBefore = String(await runGit(worktree, ['status', '--porcelain']));

  const result = await laneCreate.createLane(
    laneArgs(w.programId, repo, { adopt: { worktree } }),
    depsFor(w, spies, repo, { createWorktree: async (request) => { worktrees.push(request); return { path: '/never' }; } }),
  );

  assert.equal(spies.calls.create.length, 1, 'the lane really launched');
  assert.deepEqual(worktrees, [], 'an adopted worktree is never created — no worktree creator was asked');
  assert.equal(spies.calls.create[0].cwd, worktreeReal, 'the session runs in the EM\'s worktree');
  assert.deepEqual(result.workspace, {
    kind: 'git', path: worktreeReal, branch: 'holding', adopted: true, merge_in_progress: true, dirty: true,
  });
  assert.equal(await revParse(worktree, 'MERGE_HEAD'), mergeHeadBefore, 'MERGE_HEAD is the same merge, untouched');
  assert.equal(await revParse(worktree, 'HEAD'), headBefore, 'HEAD was not moved');
  assert.equal(fs.readFileSync(dirtyFile, 'utf8'), dirtyBytes, 'the uncommitted file is byte-for-byte what the EM wrote');
  assert.equal(String(await runGit(worktree, ['status', '--porcelain'])), statusBefore, 'the index/worktree state is identical');
  assert.equal(laneRowOf(w, result.ticket_id).repo_root, repo, 'the row keeps the checkout, not the worktree');
  assert.deepEqual(JSON.parse(laneRowOf(w, result.ticket_id).placement_json).workspace, result.workspace,
    'the stored placement carries the adopted workspace');
});

test('a clean adopted worktree records merge_in_progress/dirty as false and writes no lane marker', async () => {
  const repo = await initRepo();
  await commitOnNewBranch(repo, 'clean-branch', 'clean\n');
  await runGit(repo, ['checkout', '-q', 'main']);
  const worktree = path.join(mkTemp('ctm-adopt-clean-'), 'wt');
  await runGit(repo, ['worktree', 'add', '-q', worktree, 'clean-branch']);
  const w = world();
  const spies = launchSpies();
  const markers = [];

  const result = await laneCreate.createLane(
    laneArgs(w.programId, repo, { adopt: { worktree } }),
    depsFor(w, spies, repo, { writeLaneMarker: async (request) => { markers.push(request); return { path: '/never' }; } }),
  );

  assert.equal(result.workspace.merge_in_progress, false);
  assert.equal(result.workspace.dirty, false);
  assert.equal(result.workspace.adopted, true);
  assert.deepEqual(markers, [], 'a worktree the EM already had is not marked as this lane\'s own');
});

// --- Adopting a branch -----------------------------------------------------------------------

test('adopt.branch with no worktree attaches one to that branch (never -b)', async () => {
  const repo = await initRepo();
  await commitOnNewBranch(repo, 'feat-b', 'feat b\n');
  await runGit(repo, ['checkout', '-q', 'main']);
  const branchBefore = await revParse(repo, 'refs/heads/feat-b');
  assert.notEqual(branchBefore, '', 'the branch exists before the lane is created');
  const w = world();
  const spies = launchSpies();

  const created = await laneCreate.createLane(
    laneArgs(w.programId, repo, { adopt: { branch: 'feat-b' } }), depsFor(w, spies, repo),
  );

  const attached = path.join(repo, '.claude', 'worktrees', 'feat-b');
  assert.equal(spies.calls.create[0].cwd, fs.realpathSync(attached), 'the cwd is the worktree CTM attached');
  assert.equal(String(await runGit(attached, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'feat-b',
    'the worktree is ON the adopted branch (a `-b` would have refused: the branch already existed)');
  assert.equal(await revParse(repo, 'refs/heads/feat-b'), branchBefore, 'the branch was attached, never re-cut');
  assert.equal(created.workspace.branch, 'feat-b');
  assert.equal(created.workspace.adopted, true);
});

test('adopt.branch reuses a worktree that already has the branch checked out', async () => {
  const repo = await initRepo();
  await commitOnNewBranch(repo, 'feat-c', 'feat c\n');
  await runGit(repo, ['checkout', '-q', 'main']);
  const existing = path.join(mkTemp('ctm-adopt-reuse-'), 'wt');
  await runGit(repo, ['worktree', 'add', '-q', existing, 'feat-c']);
  const before = await worktreeCount(repo);
  const w = world();
  const spies = launchSpies();

  const reused = await laneCreate.createLane(
    laneArgs(w.programId, repo, { adopt: { branch: 'feat-c' } }), depsFor(w, spies, repo),
  );

  assert.equal(spies.calls.create[0].cwd, fs.realpathSync(existing), 'the existing worktree is reused');
  assert.equal(reused.workspace.branch, 'feat-c');
  assert.equal(await worktreeCount(repo), before, 'no second worktree was created for the same branch');
});

// --- Each refusal code, for its case, before any write ----------------------------------------

test('each refusal is typed, names its detail, and writes no lane row and no worktree', async () => {
  const repo = await initRepo();
  await commitOnNewBranch(repo, 'feature', 'feature\n');
  await runGit(repo, ['checkout', '-q', 'main']);
  const plain = mkTemp('ctm-adopt-plain-');        // a folder that is not a checkout at all
  const notAWorktree = mkTemp('ctm-adopt-nowt-');  // a folder that is not a worktree OF repo

  const cases = [
    ['adopt_invalid', repo, { adopt: { worktree: notAWorktree, branch: 'feature' } }, (e) => assert.equal(e.field, 'adopt')],
    ['adopt_invalid', repo, { adopt: {} }, null],
    ['adopt_invalid', repo, { adopt: 'a-worktree' }, null],
    ['adopt_invalid', plain, { adopt: { worktree: notAWorktree } }, null],
    ['adopt_not_a_worktree', repo, { adopt: { worktree: notAWorktree } }, (e) => assert.equal(e.worktree, fs.realpathSync(notAWorktree))],
    ['adopt_is_repo_root', repo, { adopt: { worktree: repo } }, (e) => assert.equal(e.worktree, fs.realpathSync(repo))],
    ['adopt_branch_unknown', repo, { adopt: { branch: 'nope' } }, (e) => assert.equal(e.branch, 'nope')],
  ];

  for (const [code, repoRoot, extra, check] of cases) {
    const w = world();
    const spies = launchSpies();
    const worktrees = [];
    const before = await worktreeCount(repo);
    await assert.rejects(
      laneCreate.createLane(laneArgs(w.programId, repoRoot, extra), depsFor(w, spies, repo, {
        createWorktree: async (request) => { worktrees.push(request); return { path: '/never' }; },
      })),
      (error) => {
        assert.equal(error.code, code, `${JSON.stringify(extra)}: got ${error.code}: ${error.message}`);
        if (check) check(error);
        return true;
      },
    );
    assert.equal(laneCountOf(w), 0, `${code}: no lane row`);
    assert.equal(spies.calls.create.length, 0, `${code}: nothing launched`);
    assert.deepEqual(worktrees, [], `${code}: no worktree was created`);
    assert.equal(await worktreeCount(repo), before, `${code}: the worktree list is unchanged`);
  }
});

test('adopt_owned_by_lane names the live lane whose cwd it is, and leaves the store alone', async () => {
  const repo = await initRepo();
  const owned = path.join(mkTemp('ctm-adopt-owned-'), 'wt');
  await runGit(repo, ['worktree', 'add', '-q', '-b', 'owned-branch', owned]);
  const w = world();
  const ownerSpies = launchSpies();
  const ownerLane = await laneCreate.createLane(
    laneArgs(w.programId, repo, { slug: 'lane-owned', adopt: { worktree: owned } }), depsFor(w, ownerSpies, repo),
  );
  assert.equal(ownerLane.workspace.path, fs.realpathSync(owned), 'the live lane really runs in `owned`');

  const spies = launchSpies();
  const before = await worktreeCount(repo);
  await assert.rejects(
    laneCreate.createLane(laneArgs(w.programId, repo, { slug: 'lane-two', adopt: { worktree: owned } }), depsFor(w, spies, repo)),
    (error) => {
      assert.equal(error.code, 'adopt_owned_by_lane');
      assert.equal(error.lane_slug, 'lane-owned', 'the refusal names the lane that holds it');
      return true;
    },
  );
  assert.equal(laneCountOf(w), 1, 'the second adopt wrote no row');
  assert.equal(spies.calls.create.length, 0);
  assert.equal(await worktreeCount(repo), before);
});

test('adopt.branch on the branch the checkout itself holds is refused adopt_is_repo_root', async () => {
  const repo = await initRepo();
  const w = world();
  const spies = launchSpies();
  await assert.rejects(
    laneCreate.createLane(laneArgs(w.programId, repo, { adopt: { branch: 'main' } }), depsFor(w, spies, repo)),
    (error) => {
      assert.equal(error.code, 'adopt_is_repo_root', 'main is checked out in the shared checkout');
      return true;
    },
  );
  assert.equal(laneCountOf(w), 0);
});

// --- The brief --------------------------------------------------------------------------------

test('an adopted lane\'s brief carries exactly one extra line, with the state in words', async () => {
  const repo = await initRepo();
  await commitOnNewBranch(repo, 'brief-branch', 'brief\n');
  await runGit(repo, ['checkout', '-q', 'main']);
  const worktree = path.join(mkTemp('ctm-adopt-brief-'), 'wt');
  await runGit(repo, ['worktree', 'add', '-q', worktree, 'brief-branch']);
  const worktreeReal = fs.realpathSync(worktree);
  const w = world();
  const spies = launchSpies();

  await laneCreate.createLane(laneArgs(w.programId, repo, { adopt: { worktree } }), depsFor(w, spies, repo));

  const lines = briefOf(spies).split('\n');
  const expected = `Workspace adopted from the EM: ${worktreeReal} on brief-branch;`
    + ' merge in progress: no; uncommitted changes: no. Continue it; do not reset.';
  assert.equal(lines.filter((line) => line === expected).length, 1, 'EXACTLY one adopted line, worded once');
  assert.equal(lines.filter((line) => line.startsWith('Workspace')).length, 2,
    'the lane keeps its one Workspace: line and GAINS the adopted one (nothing else moved)');
});

test('the adopted line reports a merge in progress and uncommitted changes as yes', async () => {
  const { repo, worktree } = await conflictingWorktree();
  const worktreeReal = fs.realpathSync(worktree);
  const w = world();
  const spies = launchSpies();

  await laneCreate.createLane(laneArgs(w.programId, repo, { adopt: { worktree } }), depsFor(w, spies, repo));

  assert.equal(briefOf(spies).includes(`Workspace adopted from the EM: ${worktreeReal} on holding;`
    + ' merge in progress: yes; uncommitted changes: yes. Continue it; do not reset.'), true);
});

// --- the unit seam: prepareLaneWorkspace, driven directly ---------------------------------------------

test('prepareLaneWorkspace: adopt.branch with no worktree asks the injected writer for one, once', async () => {
  const adds = [];
  const markers = [];
  const result = await prepareLaneWorkspace({
    workspace: { kind: 'git', path: '/repo/prog' }, repoRoot: '/repo/prog', branch: 'lane-alpha-0a1b2c',
    programId: PROGRAM, ticketId: TICKET, placement: { chosen: '' },
    adopt: { kind: 'branch', branch: 'feat-b', worktree_path: null },
    mutate: async () => ({}), now: () => new Date(AT),
    deps: {
      // The only git answer this case needs: the branch the adopted worktree is on.
      git: async (cwd, args) => (args.includes('--abbrev-ref') ? { ok: true, stdout: 'feat-b\n' } : { ok: false, stdout: '' }),
      realpath: async (target) => target,
      addWorktree: async (request) => { adds.push(request); return { path: '/repo/prog/.claude/worktrees/feat-b' }; },
      writeLaneMarker: async (request) => { markers.push(request); return { path: '/marker' }; },
    },
    endLaneAfterFailure: async () => { throw new Error('never'); },
    refuse,
  });
  assert.deepEqual(adds, [{ repoRoot: '/repo/prog', branch: 'feat-b' }], 'git worktree add <path> <branch> — no -b');
  assert.equal(result.cwd, '/repo/prog/.claude/worktrees/feat-b');
  assert.equal(result.workspace.adopted, true);
  assert.deepEqual(markers, [{ worktreePath: '/repo/prog/.claude/worktrees/feat-b', programId: PROGRAM, ticketId: TICKET, branch: 'feat-b' }],
    'a worktree CTM created FOR the lane is marked; the lane\'s commits are its own');
});

test('the fixture ids used above are invented, not read from this machine', () => {
  assert.match(PROGRAM, /^prg_[0-9a-f]{16}$/);
  assert.match(TICKET, /^lane_[0-9a-f]{16}$/);
});

// --- Hop 3: the HTTP door (POST /api/programs/:id/lanes) forwards `adopt` -----------------------
//
// The route's own test file is tests/program-lane-create.test.js, which this change does NOT own, so the
// two route-level proofs live here. Both drive the REAL handler: a route that dropped `adopt` on the way
// into `createLane` would CREATE a lane and answer 200, so every assertion below fails if the field stops
// being forwarded (and the four refusal codes would fall through to a 500).

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

/** CTM_TOKEN (the runtime bearer) plus CTM_SUPER_AGENT, set for one call and restored. */
async function withRouteEnv(fn) {
  const previous = { token: process.env.CTM_TOKEN, agent: process.env.CTM_SUPER_AGENT };
  process.env.CTM_TOKEN = 'the-token';
  process.env.CTM_SUPER_AGENT = '1';
  try {
    return await fn();
  } finally {
    if (previous.token === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = previous.token;
    if (previous.agent === undefined) delete process.env.CTM_SUPER_AGENT; else process.env.CTM_SUPER_AGENT = previous.agent;
  }
}

/** The door's own configure surface, wired to THIS program's in-memory store and the launch spies. */
function configureRoute(w, spies, repo) {
  return programsApi.configure({
    dbModule: w.dbModule,
    getSetting: w.getSetting,
    listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
    machines: [machine({ repos: [repo] })],
    createSession: spies.createSession,
    submitPrompt: spies.submitPrompt,
    recordBriefSubmission: spies.recordBriefSubmission,
    now: () => new Date(AT),
  });
}

/** The POST body the door reads, `adopt` included when the case names one. */
function doorPayload(repo, adopt) {
  return {
    slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp',
    scope_md: 'Continue the half-done piece.', source_md: 'the owner\'s words', repo_root: repo,
    ...(adopt === undefined ? {} : { adopt }),
  };
}

test('hop 3: the lane door forwards `adopt` — a valid adopt answers 200 with the adopted workspace', async () => {
  const repo = await initRepo();
  await commitOnNewBranch(repo, 'door-branch', 'door\n');
  await runGit(repo, ['checkout', '-q', 'main']);
  const worktree = path.join(mkTemp('ctm-adopt-door-'), 'wt');
  await runGit(repo, ['worktree', 'add', '-q', worktree, 'door-branch']);
  const worktreeReal = fs.realpathSync(worktree);
  const w = world();
  const spies = launchSpies();
  configureRoute(w, spies, repo);
  const { handlePostLaneCreate } = programsApi._handlers();

  const res = responseRecorder();
  await withRouteEnv(async () => handlePostLaneCreate(
    jsonReq(doorPayload(repo, { worktree }), { bearer: 'the-token', sessionId: EM }), res, w.programId,
  ));

  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.workspace.path, worktreeReal, 'the lane runs in the worktree the EM handed over');
  assert.equal(body.workspace.branch, 'door-branch');
  assert.equal(body.workspace.adopted, true);
  assert.equal(body.workspace.merge_in_progress, false);
  assert.equal(body.workspace.dirty, false);
  assert.equal(await worktreeCount(repo), 2, 'the door created no extra worktree for an adopted one');
  assert.equal(briefOf(spies).includes(`Workspace adopted from the EM: ${worktreeReal} on door-branch;`
    + ' merge in progress: no; uncommitted changes: no. Continue it; do not reset.'), true);
});

test('hop 3: each adopt_* refusal maps to its HTTP status, and no lane row or worktree appears', async () => {
  const repo = await initRepo();
  const w = world();
  const spies = launchSpies();
  configureRoute(w, spies, repo);
  const { handlePostLaneCreate } = programsApi._handlers();

  const cases = [
    ['adopt_invalid', 400, { worktree: '/x', branch: 'y' }], // both named: the 400-class malformed one
    ['adopt_invalid', 400, {}], // neither named
    ['adopt_not_a_worktree', 409, { worktree: path.join(repo, 'not-a-worktree') }],
    ['adopt_branch_unknown', 409, { branch: 'no-such-branch' }],
  ];
  for (const [code, status, adopt] of cases) {
    const res = responseRecorder();
    await withRouteEnv(async () => handlePostLaneCreate(
      jsonReq(doorPayload(repo, adopt), { bearer: 'the-token', sessionId: EM }), res, w.programId,
    ));
    assert.equal(res.status, status, `${code} answers ${status}`);
    assert.equal(JSON.parse(res.body).code, code);
  }
  assert.equal(laneCountOf(w), 0, 'every refusal left no lane row');
  assert.equal(spies.calls.create.length, 0, 'and launched nothing');
  assert.equal(await worktreeCount(repo), 1, 'and created no worktree (the count is the checkout alone)');
});

test('hop 3: laneRefusalStatus maps the five adopt codes — adopt_invalid 400, the rest 409', () => {
  assert.equal(laneRefusalStatus('adopt_invalid'), 400);
  for (const code of ['adopt_not_a_worktree', 'adopt_is_repo_root', 'adopt_owned_by_lane', 'adopt_branch_unknown']) {
    assert.equal(laneRefusalStatus(code), 409, `${code} is a state conflict`);
  }
  // The map is a whitelist: a code it does not know is still a server fault, never a silent 400.
  assert.equal(laneRefusalStatus('adopt_something_new'), 500);
});

// --- Adopting a CODEX session ──────────────────────────────────────────────────
//
// "Adopt a Codex session" was UNTESTED: `adoptSession` (lib/program/program-adopt.js)
// has no harness allow-list, and nothing pinned that a session whose agent is `codex` adopts cleanly.
// This shape — a Codex session driven into a program by hand — is what the cases below pin.
// These two cases adopt a Codex session through the REAL `program_adopt` door over the in-memory store:
// the lane row (with the CODEX harness `lane-create.js#sessionModelOf` reads from `agent_sessions`), the
// membership row, and the ONE `lane.message` brief the adopted session receives.

/** The `agent_sessions` row `sessionModelOf` reads for a session's harness. `provider:'codex'` → 'codex-cli'. */
function withCodexSession(db, ctmSessionId, { model = 'gpt-5-codex' } = {}) {
  db.exec('CREATE TABLE IF NOT EXISTS agent_sessions (ctm_session_id TEXT, provider TEXT, model TEXT, model_selected TEXT)');
  db.prepare('INSERT INTO agent_sessions (ctm_session_id, provider, model, model_selected) VALUES (?, ?, ?, ?)')
    .run(ctmSessionId, 'codex', model, null);
}

test('adopting a Codex session (local) writes one lane row, one membership row and the brief lane.message', async () => {
  const w = world();
  const CODEX = 'sess-codex-local';
  withCodexSession(w.db, CODEX);

  const adopted = await adoptSession({
    callerSessionId: EM, ctm_session_id: CODEX, lane_slug: 'lane-codex', lane_class: 'implementation',
    scope_md: 'Continue the Codex piece.',
  }, { db: w.db, mutate: w.mutate, staffingDeps: { getSetting: () => null, listModelOptions: async () => [] }, now: () => new Date(AT) });

  // ONE lane row, bound to the Codex session, carrying the CODEX harness read from its own row.
  const lane = getLane(w.db, adopted.ticket_id);
  assert.equal(lane.ctmSessionId, CODEX);
  assert.equal(lane.title, 'lane-codex', 'an adopted lane is its own name — the program contributes no prefix');
  assert.equal(lane.harness, 'codex-cli', 'the harness is read from agent_sessions.provider, never guessed');
  assert.equal(laneRowOf(w, adopted.ticket_id).harness, 'codex-cli', 'and it is the stored column, not a read-time default');
  assert.equal(laneCountOf(w), 1);

  // …ONE membership row, role 'tl' …
  const member = getMember(w.db, CODEX);
  assert.equal(member.role, 'tl');
  assert.equal(member.ticketId, adopted.ticket_id);
  assert.equal(member.programId, w.programId);

  // …and EXACTLY one `lane.message` carrying the same brief a launched lane gets, naming the harness.
  const messages = w.db.prepare("SELECT * FROM program_events WHERE kind = 'lane.message'").all();
  assert.equal(messages.length, 1);
  const payload = JSON.parse(messages[0].payload_json);
  assert.equal(payload.from, EM, 'the adopting EM is named on the brief');
  assert.ok(payload.text.includes(`Lane: lane-codex (${adopted.ticket_id})`));
  assert.equal((payload.text.match(/^Machine: /gm) || []).length, 1, 'EXACTLY one Machine: line');
  assert.ok(payload.text.includes('Machine: unknown · harness: codex-cli'),
    'the brief names the Codex harness on its one Machine: line');
});

test('a Codex session with no readable agent row adopts with a null harness — never a guessed one', async () => {
  const w = world();
  const CODEX = 'sess-codex-bare';
  // No `agent_sessions` row at all: the harness is unknown, so the row is NULL and the brief says
  // `inherited` — never `claude-code`, and never a refusal on account of the session being Codex.
  const adopted = await adoptSession({
    callerSessionId: EM, ctm_session_id: CODEX, lane_slug: 'lane-codex-bare', lane_class: 'implementation', scope_md: 's',
  }, { db: w.db, mutate: w.mutate, staffingDeps: { getSetting: () => null, listModelOptions: async () => [] }, now: () => new Date(AT) });

  assert.equal(laneRowOf(w, adopted.ticket_id).harness, null);
  assert.equal(getMember(w.db, CODEX).role, 'tl', 'the session still joins — no harness allow-list refuses it');
  const payload = JSON.parse(w.db.prepare("SELECT payload_json FROM program_events WHERE kind = 'lane.message'").get().payload_json);
  assert.ok(payload.text.includes('Machine: unknown · harness: inherited'));
});
